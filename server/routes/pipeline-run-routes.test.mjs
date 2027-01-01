import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { routePolicyFor, ROUTE_ACCESS } from '../../shared/relay-route-policy.mjs';
import { applySchema } from '../db-schema.mjs';
import { createPipelineEngine } from '../services/pipeline-engine.mjs';
import { createPipelineEventBus } from '../services/pipeline-events.mjs';
import { createPipelineService } from '../services/pipeline-service.mjs';
import { agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { PIPELINE_RUN_ROUTE_PATHS as P, registerPipelineRunRoutes, stepLogPath, withRunFacts } from './pipeline-run-routes.mjs';

// The run viewer's routes: a pipeline's runs, one run with its steps and a
// step's log tail, over the real engine on an in-memory database.

const QUIET = { warn() {}, log() {} };
const OWNER = { kind: 'person' };
const lines = (...parts) => parts.join('\n');
const CHAIN = lines(
  '---',
  'pipeline: chain',
  'version: 1',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: x, type: text }]',
  '  b:',
  '    type: agent',
  '    inputs: { x: a.x }',
  '---',
  '',
);
const OTHER = CHAIN.replace('pipeline: chain', 'pipeline: other');

function setup({ executors = () => null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const clock = Date.parse('2026-12-18T08:00:00.000Z');
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  pipelines.create(OWNER, { text: CHAIN, state: 'active' });
  pipelines.create(OWNER, { text: OTHER, state: 'active' });
  const engine = createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus: createPipelineEventBus({ now: () => clock, logger: QUIET }),
    now: () => clock,
    randomId,
    timers: { setTimeout: () => null, clearTimeout() {}, setInterval: () => null, clearInterval() {} },
    logger: QUIET,
  });
  const started = [];
  engine.registerHandler('agent', { start(ctx) { started.push(ctx); }, restore() {} });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-run-routes-'));
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (route, ...handlers) => routes.set(`${method.toUpperCase()} ${route}`, handlers.at(-1));
  const warnings = [];
  registerPipelineRunRoutes(app, { auth: (_req, _res, next) => next(), engine: () => engine, executors, dataDir: () => dataDir, logger: { warn: (line) => warnings.push(line) } });
  async function call(route, { method = 'GET', params = {}, query = {}, body = {}, principal } = {}) {
    const handler = routes.get(`${method} ${route}`);
    assert.ok(handler, `${method} ${route} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params, query }, principal), res);
    return captured;
  }
  return { db, engine, pipelines, started, routes, call, dataDir, warnings, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) };
}

async function runOnce(t, pipeline = 'chain') {
  const answer = t.engine.trigger({ pipeline, source: { kind: 'manual', actor: { kind: 'person' } }, inputs: { id: 'one' } });
  await t.engine.idle();
  return answer;
}

test('the routes are registered and person-only in the route policy', () => {
  const t = setup();
  try {
    assert.deepEqual([...t.routes.keys()].sort(), [`GET ${P.runs}`, `GET ${P.run}`, `GET ${P.stepLog}`, `POST ${P.holdAnswer}`, `POST ${P.control}`].sort());
    for (const [key, route] of Object.entries(P)) {
      const policy = routePolicyFor(['holdAnswer', 'control'].includes(key) ? 'POST' : 'GET', route);
      assert.ok(policy, `${route} is in the route policy`);
      assert.equal(policy.agent, ROUTE_ACCESS.deny);
      assert.equal(policy.peer, ROUTE_ACCESS.deny);
    }
  } finally {
    t.done();
  }
});

test('the run list answers the engine\'s page, newest first, by id or key', async () => {
  const t = setup();
  try {
    const first = await runOnce(t);
    const second = await runOnce(t);
    const byKey = await t.call(P.runs, { params: { pipelineId: 'chain' } });
    assert.equal(byKey.status, 200);
    assert.equal(byKey.body.ok, true);
    assert.deepEqual(byKey.body.runs.map((run) => run.id), [second.runId, first.runId]);
    assert.deepEqual(byKey.body.runs.map((run) => run.state), ['queued', 'running']);
    assert.equal(byKey.body.nextBefore, null);
    const byId = await t.call(P.runs, { params: { pipelineId: byKey.body.pipelineId }, query: { limit: '1' } });
    assert.deepEqual(byId.body.runs.map((run) => run.id), [second.runId]);
    assert.equal(byId.body.nextBefore, second.seq);
    const older = await t.call(P.runs, { params: { pipelineId: 'chain' }, query: { before: String(second.seq) } });
    assert.deepEqual(older.body.runs.map((run) => run.id), [first.runId]);
    const running = await t.call(P.runs, { params: { pipelineId: 'chain' }, query: { states: 'running,holding' } });
    assert.deepEqual(running.body.runs.map((run) => run.id), [first.runId]);
    const missing = await t.call(P.runs, { params: { pipelineId: 'nope' } });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.ok, false);
  } finally {
    t.done();
  }
});

test('a run answers with its steps; a run of another pipeline is not found', async () => {
  const t = setup();
  try {
    const { runId } = await runOnce(t);
    t.started.at(-1).complete({ x: 'drawn' });
    await t.engine.idle();
    const answer = await t.call(P.run, { params: { pipelineId: 'chain', runId } });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.run.id, runId);
    assert.equal(answer.body.run.pipelineKey, 'chain');
    assert.deepEqual(answer.body.steps.map((step) => `${step.segment}#${step.attempt}:${step.state}`), ['a#1:succeeded', 'b#1:running']);
    assert.deepEqual(answer.body.steps[0].outputs, { x: 'drawn' });
    assert.deepEqual(answer.body.steps[1].inputs, { x: 'drawn' });
    const elsewhere = await t.call(P.run, { params: { pipelineId: 'other', runId } });
    assert.equal(elsewhere.status, 404);
    assert.equal(elsewhere.body.code, 'PIPELINE_RUN_NOT_FOUND');
    const none = await t.call(P.run, { params: { pipelineId: 'chain', runId: 'run_nope' } });
    assert.equal(none.status, 404);
    assert.equal(none.body.code, 'PIPELINE_RUN_NOT_FOUND');
  } finally {
    t.done();
  }
});

test('a child run\'s row names its parent run and step; one run carries the call tree from its root', async () => {
  const t = setup();
  try {
    const root = await runOnce(t);
    const rootStep = (await t.call(P.run, { params: { pipelineId: 'chain', runId: root.runId } })).body.steps[0].id;
    const callFrom = (run, stepId, pipeline) => t.engine.trigger({ pipeline, source: { kind: 'pipeline' }, inputs: { id: 'two' }, parent: { runId: run, stepId } });
    const child = callFrom(root.runId, rootStep, 'other');
    await t.engine.idle();
    const grandchild = callFrom(child.runId, 'stp_inner', 'chain');
    await t.engine.idle();

    const list = await t.call(P.runs, { params: { pipelineId: 'other' } });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.runs.map((run) => run.parent), [{ runId: root.runId, seq: root.seq, pipelineId: t.pipelines.read('chain').id, pipelineKey: 'chain', state: 'running', stepId: rootStep }]);
    const own = await t.call(P.runs, { params: { pipelineId: 'chain' } });
    const byId = Object.fromEntries(own.body.runs.map((run) => [run.id, run]));
    assert.equal('parent' in byId[root.runId], false, 'a top run has no parent');
    assert.equal(byId[grandchild.runId].parent.pipelineKey, 'other');
    assert.equal(byId[grandchild.runId].parent.stepId, 'stp_inner');

    const expected = [
      [root.runId, 'chain', null, null, 0],
      [child.runId, 'other', root.runId, rootStep, 1],
      [grandchild.runId, 'chain', child.runId, 'stp_inner', 2],
    ];
    for (const [runId, pipelineId] of [[root.runId, 'chain'], [child.runId, 'other'], [grandchild.runId, 'chain']]) {
      const { body } = await t.call(P.run, { params: { pipelineId, runId } });
      assert.equal(body.tree.rootRunId, root.runId, `${runId} shows its root's tree`);
      assert.equal(body.tree.truncated, false);
      assert.deepEqual(body.tree.runs.map((run) => [run.runId, run.pipelineKey, run.parentRunId, run.parentStepId, run.depth]), expected);
    }
    const alone = await runOnce(t, 'other');
    const { body } = await t.call(P.run, { params: { pipelineId: 'other', runId: alone.runId } });
    assert.deepEqual(body.tree.runs.map((run) => run.runId), [alone.runId], 'a run without calls is a tree of one');
  } finally {
    t.done();
  }
});

test('a step\'s log: its tail when the file is there, exists false while it is not', async () => {
  const t = setup();
  try {
    const { runId } = await runOnce(t);
    const { body } = await t.call(P.run, { params: { pipelineId: 'chain', runId } });
    const stepId = body.steps[0].id;
    const params = { pipelineId: 'chain', runId, stepId };
    const before = await t.call(P.stepLog, { params });
    assert.deepEqual(before.body, { ok: true, stepId, exists: false });
    const file = stepLogPath(t.dataDir, runId, stepId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    const tail = await t.call(P.stepLog, { params, query: { lines: '3' } });
    assert.equal(tail.body.exists, true);
    assert.equal(tail.body.text.trimEnd(), 'line 8\nline 9\nline 10');
    assert.equal(tail.body.hasMoreBefore, true);
    const token = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
    fs.appendFileSync(file, `using ${token} now\n`);
    const scrubbed = await t.call(P.stepLog, { params, query: { lines: '1' } });
    assert.equal(scrubbed.body.text.trimEnd(), 'using ghp_[redacted] now', 'the log is scrubbed of credentials');
    assert.equal(scrubbed.body.text.includes(token), false);
    const wrong = await t.call(P.stepLog, { params: { ...params, stepId: 'stp_nope' } });
    assert.equal(wrong.status, 404);
    assert.equal(wrong.body.code, 'PIPELINE_STEP_NOT_FOUND');
  } finally {
    t.done();
  }
});

test('the log path takes only the engine\'s ids', () => {
  assert.equal(stepLogPath('/data', 'run_1', 'stp_2'), path.join('/data', 'pipelines', 'runs', 'run_1', 'stp_2.log'));
  assert.equal(stepLogPath('/data', '../x', 'stp_2'), null);
  assert.equal(stepLogPath('/data', 'run_1', 'a/b'), null);
  assert.equal(stepLogPath('', 'run_1', 'stp_2'), null);
});

test('an agent token and another relay are refused', async () => {
  const t = setup();
  try {
    const { runId } = await runOnce(t);
    const stepId = (await t.call(P.run, { params: { pipelineId: 'chain', runId } })).body.steps[0].id;
    for (const principal of [agentPrincipal(), peerPrincipal()]) {
      for (const [route, params, method = 'GET'] of [[P.runs, { pipelineId: 'chain' }], [P.run, { pipelineId: 'chain', runId }], [P.stepLog, { pipelineId: 'chain', runId, stepId }], [P.holdAnswer, { pipelineId: 'chain', runId, holdId: 'h1' }, 'POST'], [P.control, { pipelineId: 'chain', runId }, 'POST']]) {
        const answer = await t.call(route, { method, params, principal, body: { choice: 'Stop run' } });
        assert.equal(answer.status, 403);
        assert.equal(answer.body.code, CODES.forbidden);
      }
    }
  } finally {
    t.done();
  }
});

test('the person answers a held run\'s hold: an option ends it; a second answer is 409; a run of another pipeline is not found', async () => {
  const t = setup();
  try {
    const { runId } = await runOnce(t);
    t.started[0].fail({ code: 'boom', message: 'it broke' });
    await t.engine.idle();
    const run = (await t.call(P.run, { params: { pipelineId: 'chain', runId } })).body.run;
    const hold = run.holds[0];
    assert.deepEqual(hold.ask.options, ['Retry a', 'Stop run']);
    const params = { pipelineId: 'chain', runId, holdId: hold.id };
    const wrong = await t.call(P.holdAnswer, { method: 'POST', params, body: { choice: 'Later' } });
    assert.deepEqual([wrong.status, wrong.body.code], [400, 'PIPELINE_RUN_INVALID']);
    const elsewhere = await t.call(P.holdAnswer, { method: 'POST', params: { ...params, pipelineId: 'other' }, body: { choice: 'Stop run' } });
    assert.deepEqual([elsewhere.status, elsewhere.body.code], [404, 'PIPELINE_RUN_NOT_FOUND']);
    const answer = await t.call(P.holdAnswer, { method: 'POST', params, body: { choice: 'Stop run' } });
    assert.deepEqual([answer.status, answer.body], [200, { ok: true, runId, holdId: hold.id }]);
    await t.engine.idle();
    assert.equal((await t.call(P.run, { params: { pipelineId: 'chain', runId } })).body.run.state, 'failed');
    const again = await t.call(P.holdAnswer, { method: 'POST', params, body: { choice: 'Stop run' } });
    assert.deepEqual([again.status, again.body.code], [409, 'PIPELINE_HOLD_GONE']);
  } finally {
    t.done();
  }
});

test('the person controls a run: pause and resume, retry the failed step, stop; other actions and ended runs are refused', async () => {
  const t = setup();
  try {
    const { runId } = await runOnce(t);
    const params = { pipelineId: 'chain', runId };
    const control = (body, at = params) => t.call(P.control, { method: 'POST', params: at, body });
    const runNow = async () => (await t.call(P.run, { params })).body;
    const sendBack = await control({ action: 'send_back', segment: 'a' });
    assert.deepEqual([sendBack.status, sendBack.body.code], [400, 'PIPELINE_RUN_INVALID']);
    const elsewhere = await control({ action: 'pause' }, { ...params, pipelineId: 'other' });
    assert.deepEqual([elsewhere.status, elsewhere.body.code], [404, 'PIPELINE_RUN_NOT_FOUND']);
    const pause = await control({ action: 'pause' });
    assert.deepEqual([pause.status, pause.body], [200, { ok: true, runId, action: 'pause' }]);
    assert.ok((await runNow()).run.holds.some((entry) => entry.kind === 'paused'));
    const twice = await control({ action: 'pause' });
    assert.deepEqual([twice.status, twice.body.code], [409, 'PIPELINE_RUN_STATE']);
    assert.equal((await control({ action: 'resume' })).status, 200);
    assert.equal((await runNow()).run.holds.some((entry) => entry.kind === 'paused'), false);
    t.started[0].fail({ code: 'boom', message: 'it broke' });
    await t.engine.idle();
    const failed = (await runNow()).steps.find((step) => step.state === 'failed');
    const retry = await control({ action: 'retry_step', step: failed.id });
    assert.deepEqual([retry.status, retry.body.action], [200, 'retry_step']);
    await t.engine.idle();
    assert.equal(t.started.length, 2);
    assert.equal((await control({ action: 'stop' })).status, 200);
    await t.engine.idle();
    assert.equal((await runNow()).run.state, 'failed');
    const ended = await control({ action: 'cancel' });
    assert.deepEqual([ended.status, ended.body.code], [409, 'PIPELINE_RUN_STATE']);
  } finally {
    t.done();
  }
});

test('the person sets a segment\'s model through the executors, as the person; without them it is refused', async () => {
  const calls = [];
  const t = setup({ executors: () => ({ setSegment: (runId, args) => { calls.push([runId, args]); return { segment: args.segment, override: { model: args.model }, appliesFrom: 'next start' }; } }) });
  try {
    const { runId } = await runOnce(t);
    const params = { pipelineId: 'chain', runId };
    const set = await t.call(P.control, { method: 'POST', params, body: { action: 'set_segment', segment: 'b', model: ' opus ', delete: 'yes' } });
    assert.deepEqual([set.status, set.body], [200, { ok: true, runId, action: 'set_segment', segment: 'b', override: { model: 'opus' }, appliesFrom: 'next start' }]);
    assert.deepEqual(calls, [[runId, { segment: 'b', model: 'opus', effort: undefined, delete: false, actor: { kind: 'person' } }]]);
  } finally {
    t.done();
  }
  const bare = setup();
  try {
    const { runId } = await runOnce(bare);
    const refused = await bare.call(P.control, { method: 'POST', params: { pipelineId: 'chain', runId }, body: { action: 'set_segment', segment: 'b', model: 'opus' } });
    assert.deepEqual([refused.status, refused.body.code], [400, 'PIPELINE_RUN_INVALID']);
  } finally {
    bare.done();
  }
});

test('an unexpected failure answers 500 without its message', async () => {
  const routes = new Map();
  const app = { get: (route, ...handlers) => routes.set(route, handlers.at(-1)), post() {} };
  const warnings = [];
  registerPipelineRunRoutes(app, { auth: () => {}, engine: () => { throw new Error('secret detail'); }, logger: { warn: (line) => warnings.push(line) } });
  const captured = {};
  const res = { status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
  await routes.get(P.runs)(withPrincipal({ params: { pipelineId: 'chain' }, query: {}, headers: {} }), res);
  assert.equal(captured.status, 500);
  assert.doesNotMatch(JSON.stringify(captured.body), /secret detail/);
  assert.deepEqual(warnings, ['[pipelines] runs failed: Error']);
});

test('a step id that is not the engine\'s never reaches a file', async () => {
  const routes = new Map();
  const app = { get: (route, ...handlers) => routes.set(route, handlers.at(-1)), post() {} };
  const reads = [];
  const fake = {
    readRun: () => ({ run: { id: 'run_1', pipelineId: 'pl_1', pipelineKey: 'chain' }, steps: [{ id: '../../secret' }, { id: 'stp_1' }] }),
  };
  registerPipelineRunRoutes(app, {
    auth: () => {},
    engine: () => fake,
    dataDir: () => '/data',
    readLogTail: async (file) => { reads.push(file); return { ok: false, code: 'missing' }; },
  });
  const call = async (stepId) => {
    const captured = {};
    const res = { status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await routes.get(P.stepLog)(withPrincipal({ params: { pipelineId: 'chain', runId: 'run_1', stepId }, query: { lines: '99999' }, headers: {} }), res);
    return captured;
  };
  assert.deepEqual((await call('../../secret')).body, { ok: true, stepId: '../../secret', exists: false });
  assert.deepEqual(reads, []);
  await call('stp_1');
  assert.deepEqual(reads, [path.join('/data', 'pipelines', 'runs', 'run_1', 'stp_1.log')]);
});

test('the editor\'s registration adds the run routes when it gets the engine', async () => {
  const { registerPipelineRoutes } = await import('./pipeline-routes.mjs');
  const register = (options) => {
    const keys = [];
    const app = {};
    for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (route) => keys.push(`${method.toUpperCase()} ${route}`);
    registerPipelineRoutes(app, { auth: () => {}, service: () => null, ...options });
    return keys;
  };
  const without = register({});
  const withEngine = register({ engine: () => null });
  assert.equal(without.some((key) => key.includes('/runs')), false);
  assert.deepEqual(withEngine.filter((key) => !without.includes(key)).sort(), [`GET ${P.runs}`, `GET ${P.run}`, `GET ${P.stepLog}`, `POST ${P.holdAnswer}`, `POST ${P.control}`].sort());
});

test('the editor\'s list carries each pipeline\'s run facts: its newest run, its queue against queue_cap', async () => {
  const t = setup();
  try {
    const { registerPipelineRoutes } = await import('./pipeline-routes.mjs');
    const routes = new Map();
    const app = {};
    for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (route, ...handlers) => routes.set(`${method.toUpperCase()} ${route}`, handlers.at(-1));
    registerPipelineRoutes(app, { auth: (_req, _res, next) => next(), service: () => t.pipelines, engine: () => t.engine, logger: QUIET });
    t.pipelines.create(OWNER, { text: CHAIN.replace('pipeline: chain', 'pipeline: capped').replace('inputs:', 'run: { queue_cap: 1 }\ninputs:'), state: 'active' });
    await runOnce(t);
    const queued = await runOnce(t);
    await runOnce(t, 'capped');
    await runOnce(t, 'capped');
    const captured = { body: null };
    await routes.get('GET /api/pipelines')(withPrincipal({ body: {}, headers: {}, params: {}, query: {} }), { setHeader() {}, status() { return this; }, json(body) { captured.body = body; return this; } });
    const facts = Object.fromEntries(captured.body.pipelines.map((row) => [row.key, row.runs]));
    assert.deepEqual(facts.chain, { last: { seq: queued.seq, state: 'queued', at: '2026-12-18T08:00:00.000Z' }, queued: 1, queueCap: 10, full: false });
    assert.deepEqual({ queued: facts.capped.queued, queueCap: facts.capped.queueCap, full: facts.capped.full }, { queued: 1, queueCap: 1, full: true });
    assert.deepEqual(facts.other, { last: null, queued: 0, queueCap: null, full: false });
  } finally {
    t.done();
  }
});

test('without the engine, or when its facts fail, the list stays as it is', () => {
  const rows = [{ id: 'ppl_1', key: 'demo' }];
  assert.equal(withRunFacts(rows, null), rows);
  const warnings = [];
  const failing = () => ({ runFacts() { throw Object.assign(new Error('secret detail'), { code: 'SQLITE_BUSY' }); } });
  assert.equal(withRunFacts(rows, failing, { warn: (line) => warnings.push(line) }), rows);
  assert.deepEqual(warnings, ['[pipelines] run facts failed: SQLITE_BUSY']);
});
