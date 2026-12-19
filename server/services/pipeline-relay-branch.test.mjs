import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { conditionRelayNames, evaluateCondition, parseCondition, parseRelayCondition, pickBranchRoute } from '../../shared/pipeline-conditions.mjs';
import { validatePipelineText } from '../../shared/pipeline-format.mjs';
import { PICK_NONE, pickCandidate } from '../../shared/pipeline-local-segments.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPickHandler } from './pipeline-pick.mjs';
import { createRelayNameCheck } from './pipeline-relay-names.mjs';
import { createRelayStates } from './pipeline-relay-offline.mjs';
import { branchHandler, createBranchHandler } from './pipeline-segments.mjs';
import { createPipelineService } from './pipeline-service.mjs';

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');

const flush = async (engine) => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await engine?.idle();
  }
};

// gate picks `far` while build-box is online, else `here`; neither reads an input.
const gateText = (condition = 'relay build-box online') => lines(
  '---',
  'pipeline: gate',
  'version: 1',
  'segments:',
  '  gate:',
  '    type: branch',
  '    when:',
  `      - { if: "${condition}", then: far }`,
  '    else: here',
  '  far:',
  '    type: agent',
  '  here:',
  '    type: agent',
  '---',
  '',
);

test('the relay condition: exactly `relay <name> online|offline`; a port named relay keeps every other op', () => {
  assert.deepEqual(parseRelayCondition('relay build-box online'), { relay: 'build-box', online: true });
  assert.deepEqual(parseRelayCondition('  relay relay-a.example.test   offline '), { relay: 'relay-a.example.test', online: false });
  assert.deepEqual(parseCondition('relay build-box offline'), { ok: true, condition: { op: 'relay', relay: 'build-box', online: false } });
  for (const port of ['relay == "online"', 'relay contains online', 'relay matches /online/', 'relay exists', 'relay.state == online']) {
    assert.notEqual(parseCondition(port).condition?.op, 'relay', port);
    assert.equal(parseCondition(port).ok, true, port);
  }
  assert.equal(parseRelayCondition('relay build-box up'), null);
  assert.equal(parseRelayCondition('relay build-box online now'), null);
  assert.deepEqual(conditionRelayNames(['relay build-box online', 'n > 1', 'relay BUILD-BOX offline', 'relay this online']), ['build-box', 'this']);
});

test('evaluating a relay condition takes the relay\'s state from relayOnline; without it the rule fails, not guesses', () => {
  const { condition } = parseCondition('relay build-box online');
  assert.equal(evaluateCondition(condition, {}, { relayOnline: () => true }), true);
  assert.equal(evaluateCondition(condition, {}, { relayOnline: () => false }), false);
  assert.equal(evaluateCondition(parseCondition('relay build-box offline').condition, {}, { relayOnline: () => false }), true);
  assert.throws(() => evaluateCondition(condition, {}), /state of relay build-box is not known/);
  const picked = pickBranchRoute([{ if: 'relay build-box online', then: 'far' }], 'here', {});
  assert.match(picked.error, /when 1: the state of relay build-box is not known here/);
});

function relay({ states = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', randomId, logger: QUIET });
  const bus = createPipelineEventBus({ logger: QUIET });
  const engine = createPipelineEngine({ db, pipelines, selfRelayId: 'relay-a', bus, cards: null, emit: () => {}, onChange: () => {}, randomId, logger: QUIET });
  engine.registerHandler('agent', { start: (ctx) => ctx.complete({}) });
  engine.registerHandler('branch', states ? createBranchHandler({ relayStates: states }) : branchHandler);
  return {
    db,
    pipelines,
    engine,
    async run(text) {
      try { pipelines.create(OWNER, { text, state: 'active' }); } catch (error) { if (!/exists already/.test(error.message)) throw error; }
      const answer = engine.trigger({ pipeline: 'gate', source: MANUAL, inputs: {} });
      await flush(engine);
      const read = engine.readRun(answer.runId);
      const state = (segment) => read.steps.find((step) => step.segment === segment)?.state;
      const gate = read.steps.find((step) => step.segment === 'gate');
      const handler = JSON.parse(db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(gate.id).handler_json || '{}');
      return { run: read.run, gate, far: state('far'), here: state('here'), relays: handler.relays };
    },
  };
}

function fakeRegistry() {
  const box = { id: 'rr_b', name: 'build-box', lastStatus: 'online', lastSeenAt: null };
  const probes = [];
  return {
    box,
    probes,
    resolve: (name) => (String(name).toLowerCase() === 'build-box' ? { relay: box } : { error: 'unknown' }),
    check: async (id) => { probes.push(id); return { ...box }; },
  };
}

test('a branch on `relay build-box online`: online takes its route, offline the else; the state it read is kept in the step', async () => {
  const registry = fakeRegistry();
  const states = () => createRelayStates({ registry, selfName: () => 'relay-a' });
  let r = relay({ states: states() });
  let got = await r.run(gateText());
  assert.deepEqual([got.run.state, got.gate.route, got.far, got.here], ['succeeded', 'far', 'succeeded', 'skipped']);
  assert.deepEqual(got.relays, [{ name: 'build-box', state: 'online', probed: true, lastSeenAt: null }]);
  assert.deepEqual(got.gate.relays, got.relays, 'read_run shows what the branch read');
  assert.deepEqual(registry.probes, ['rr_b'], 'not fresh: one probe');

  registry.box.lastStatus = 'offline';
  r = relay({ states: states() });
  got = await r.run(gateText());
  assert.deepEqual([got.gate.route, got.far, got.here], ['here', 'skipped', 'succeeded']);
  assert.deepEqual(got.gate.relays, [{ name: 'build-box', state: 'offline', probed: true, lastSeenAt: null }]);

  r = relay({ states: states() });
  got = await r.run(gateText('relay build-box offline'));
  assert.equal(got.gate.route, 'far');
});

test('a branch on this relay is always online; a pairing removed after the save reads offline, not a crash', async () => {
  const registry = fakeRegistry();
  const r = relay({ states: createRelayStates({ registry, selfName: () => 'relay-a' }) });
  const here = await r.run(gateText('relay this online'));
  assert.equal(here.gate.route, 'far');
  assert.deepEqual(here.gate.relays, [{ name: 'this', state: 'online', probed: false, lastSeenAt: null }]);
  const gone = relay({ states: createRelayStates({ registry: { resolve: () => ({ error: 'unknown' }) }, selfName: () => 'relay-a' }) });
  const got = await gone.run(gateText());
  assert.deepEqual([got.run.state, got.gate.route], ['succeeded', 'here']);
  assert.deepEqual(got.gate.relays, [{ name: 'build-box', state: 'unknown', probed: false, lastSeenAt: null }]);
  // A branch without relay rules shows none.
  assert.equal('relays' in (await relay().run(gateText('n > 1'))).gate, false);
});

test('the save: a relay condition parses; a name that is neither this relay nor paired is relay_unknown with its line; any case matches', () => {
  assert.deepEqual(validatePipelineText(gateText()).problems, []);
  const check = createRelayNameCheck({ selfName: () => 'relay-a', registry: fakeRegistry() });
  const problems = (condition) => {
    const text = gateText(condition);
    return check({ model: validatePipelineText(text).model, text }).problems.map((problem) => [problem.code, problem.line]);
  };
  assert.deepEqual(problems('relay build-box online'), []);
  assert.deepEqual(problems('relay Build-Box offline'), []);
  assert.deepEqual(problems('relay this online'), []);
  assert.deepEqual(problems('relay RELAY-A online'), []);
  assert.deepEqual(problems('relay nas.example.test online'), [['relay_unknown', 8]]);
  // Through the service: a draft keeps it, an active save is refused.
  const db = new Database(':memory:');
  applySchema(db);
  const service = createPipelineService({ db, selfRelayId: 'relay-a', logger: QUIET, relayCheck: check });
  assert.throws(() => service.create(OWNER, { text: gateText('relay nas.example.test online'), state: 'active' }), /not paired with this relay/);
});

// choose takes the box while build-box is online; the where reads no candidate field.
const pickText = (where = 'relay build-box online') => lines(
  '---',
  'pipeline: choose',
  'version: 1',
  'segments:',
  '  box:',
  '    type: resources',
  '  choose:',
  '    type: pick',
  '    inputs: { build-box: box.all, relay-a: box.all }',
  `    where: ${where}`,
  '---',
  '',
);

test('a pick\'s where takes `relay <name> online|offline`: every candidate or none passes, the state read is kept in the step, an unknown name is relay_unknown', async () => {
  const candidates = { 'build-box': { cpus: 2 }, 'relay-a': { cpus: 4 } };
  const names = ['build-box', 'relay-a'];
  const where = 'relay build-box online';
  assert.equal(pickCandidate({ names, candidates, where, relayOnline: () => true }).chosen, 'build-box');
  const off = pickCandidate({ names, candidates, where, relayOnline: () => false });
  assert.equal(off.chosen, PICK_NONE);
  assert.deepEqual(off.considered.map((entry) => entry.why), [`where ${where} does not hold`, `where ${where} does not hold`]);
  assert.equal(pickCandidate({ names, candidates, where: 'relay build-box offline', relayOnline: () => false }).chosen, 'build-box');
  assert.deepEqual(pickCandidate({ names, candidates, where }).considered.map((entry) => entry.why),
    ['where: the state of relay build-box is not known here', 'where: the state of relay build-box is not known here'], 'no state: left out, not guessed');

  // The handler asks the relay once and keeps what it read, as a branch does.
  const registry = fakeRegistry();
  const handler = createPickHandler({ relayStates: createRelayStates({ registry, selfName: () => 'relay-a' }) });
  const ctx = (segmentWhere) => {
    const got = { state: null, outputs: null };
    return {
      got,
      segment: { type: 'pick', inputs: { 'build-box': 'box.all', 'relay-a': 'box.all' }, where: segmentWhere },
      inputs: candidates,
      step: { state: 'running' },
      setState: (patch) => { got.state = patch; },
      complete: (outputs) => { got.outputs = outputs; },
    };
  };
  let run = ctx(where);
  await handler.start(run);
  assert.equal(run.got.outputs.chosen, 'build-box');
  assert.deepEqual(run.got.state, { relays: [{ name: 'build-box', state: 'online', probed: true, lastSeenAt: null }] });
  assert.deepEqual(registry.probes, ['rr_b']);
  registry.box.lastStatus = 'offline';
  run = ctx(where);
  await createPickHandler({ relayStates: createRelayStates({ registry, selfName: () => 'relay-a' }) }).start(run);
  assert.equal(run.got.outputs.chosen, PICK_NONE);
  assert.deepEqual(run.got.state.relays.map((read) => read.state), ['offline']);
  run = ctx('cpus >= 3');
  await handler.start(run);
  assert.deepEqual([run.got.outputs.chosen, run.got.state], ['relay-a', null], 'a field where asks no relay');

  // The save: the same names as a branch's.
  assert.deepEqual(validatePipelineText(pickText()).problems, []);
  const check = createRelayNameCheck({ selfName: () => 'relay-a', registry: fakeRegistry() });
  const problems = (text) => check({ model: validatePipelineText(text).model, text }).problems.map((problem) => [problem.code, problem.line]);
  assert.deepEqual(problems(pickText()), []);
  assert.deepEqual(problems(pickText('relay this offline')), []);
  assert.deepEqual(problems(pickText('relay nas.example.test online')), [['relay_unknown', 10]]);
});
