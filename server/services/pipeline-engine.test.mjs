import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import {
  PIPELINE_CARD_SYSTEM,
  PIPELINE_CHANGED_SOCKET_EVENT,
  PIPELINE_ENGINE_DEFAULTS,
  PIPELINE_ENGINE_LIMITS,
  PIPELINE_GATE_SYSTEM,
  PIPELINE_RUN_ERRORS,
  PipelineRunError,
  checkRunInputs,
  checkStepOutputs,
  createPipelineEngine,
  hasPermanentExecutor,
  stepRelayId,
} from './pipeline-engine.mjs';
import { scopeProperties } from '../../shared/pipeline-properties.mjs';
import { createPipelineActiveSessions } from './pipeline-active-sessions.mjs';

const OWNER = { kind: 'person' };

test('the engine defaults are the defaults the property table names', () => {
  const run = scopeProperties('run');
  const failure = scopeProperties('failure');
  assert.deepEqual(
    { autostart: run.autostart.default, parallel: run.parallel.default, queueCap: run.queue_cap.default, retries: failure.retries.default, then: failure.then.default, maxSendbacks: failure.max_sendbacks.default },
    { autostart: PIPELINE_ENGINE_DEFAULTS.autostart, parallel: PIPELINE_ENGINE_DEFAULTS.parallel, queueCap: PIPELINE_ENGINE_DEFAULTS.queueCap, retries: PIPELINE_ENGINE_DEFAULTS.retries, then: PIPELINE_ENGINE_DEFAULTS.then, maxSendbacks: PIPELINE_ENGINE_DEFAULTS.maxSendbacks },
  );
});
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const header = (key, ...body) => lines('---', `pipeline: ${key}`, 'version: 1', ...body, '---', '');

// max_steps 1: the tests on CHAIN are about sequencing
// one step at a time (side waits for a); under the default 4, side runs
// beside a, which the fan-out tests (pipeline-fanout.test.mjs) cover.
const CHAIN = header('chain',
  'run: { max_steps: 1 }',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: x, type: text }]',
  '  side:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: s, type: text }]',
  '  b:',
  '    type: agent',
  '    inputs: { x: a.x }',
  '    outputs: [{ name: y, type: number }]',
  '  c:',
  '    type: agent',
  '    inputs: { y: b.y }',
  '    outputs: [{ name: z, type: text }]',
  '    failure: { retries: 1, then: a, max_sendbacks: 1 }',
);

const GATED = header('gated',
  'segments:',
  '  design:',
  '    type: agent',
  '    outputs: [{ name: board, type: text }]',
  '  gate:',
  '    type: owner_gate',
  '    inputs: { board: design.board }',
  '    options: [approve, redo]',
  '    on: { redo: design }',
  '  after:',
  '    type: agent',
  '    inputs: { choice: gate.choice, board: design.board }',
);

const BRANCHED = header('branched',
  'inputs:',
  '  - { name: n, type: number }',
  'segments:',
  '  pick:',
  '    type: branch',
  '    inputs: { n: inputs.n }',
  '    when: [{ if: "n > 1", then: big }]',
  '    else: small',
  '  big:',
  '    type: agent',
  '    outputs: [{ name: r, type: text }]',
  '  small:',
  '    type: agent',
  '  tail:',
  '    type: agent',
  '    inputs: { r: big.r }',
);

const LOOP = header('loop',
  'segments:',
  '  a:',
  '    type: agent',
  '    outputs: [{ name: x, type: number }]',
  '  b:',
  '    type: branch',
  '    inputs: { x: a.x }',
  '    when: [{ if: "x == 1", then: a }]',
  '    else: c',
  '  c:',
  '    type: agent',
);

const TIMED = header('timed',
  'run: { autostart: false, parallel: 1, queue_cap: 1 }',
  'segments:',
  '  slow:',
  '    type: agent',
  '    timeout_minutes: 5',
);

function setup({ texts = [CHAIN], handlerTypes = ['agent', 'owner_gate', 'branch'], restore = true, cards = true, activityOf = () => null, isHeld = undefined } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-17T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  for (const text of texts) pipelines.create(OWNER, { text, state: 'active' });

  const due = [];
  const timers = {
    setTimeout: (fn, ms) => {
      const entry = { fn, at: clock + ms, done: false };
      due.push(entry);
      return entry;
    },
    clearTimeout: (entry) => { if (entry) entry.done = true; },
    setInterval: () => null,
    clearInterval: () => {},
  };
  const sockets = [];
  const changes = [];
  const raised = [];
  const withdrawn = [];
  const cardStatus = new Map();
  const h = {};
  const bus = createPipelineEventBus({ now: () => clock, logger: QUIET });
  const made = () => createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus,
    cards: cards ? {
      raise: (card) => {
        raised.push(card);
        return `ask_${raised.length}`;
      },
      withdraw: (id) => withdrawn.push(id),
      status: (id) => cardStatus.get(id) || { status: 'pending' },
      // The store's answer: a closed card is refused, else it closes and tells the engine.
      answer: (id, { choice = '', answer = '' } = {}) => {
        if (!/^ask_\d+$/.test(id)) throw Object.assign(new Error('no such card'), { code: 'notFound' });
        if ((cardStatus.get(id)?.status || 'pending') !== 'pending') throw Object.assign(new Error('closed'), { code: 'closed' });
        cardStatus.set(id, { status: 'answered', choice: choice || null, answer });
        h.engine.answerCard({ id, status: 'answered', choice: choice || null, answer });
        return { id, status: 'answered' };
      },
    } : null,
    emit: (event, payload) => sockets.push({ event, ...payload }),
    onChange: (detail, options) => changes.push({ ...detail, level: options.level }),
    liveConversationId: (id) => (id === 'conv-old' ? 'conv-new' : id),
    sessionActivity: activityOf,
    now: () => clock,
    randomId,
    timers,
    isHeld,
    logger: QUIET,
  });

  // A handler per type that records each start; the test finishes steps by hand.
  const started = [];
  const events = [];
  const cancelled = [];
  const restored = [];
  const handler = {
    start(ctx) { started.push(ctx); },
    onEvent(ctx, event) { events.push({ ctx, event }); },
    cancel(ctx) { cancelled.push(ctx.step.id); },
    ...(restore ? { restore(ctx) { restored.push(ctx); } } : {}),
  };
  const register = (target) => { for (const type of handlerTypes) target.registerHandler(type, handler); };
  Object.assign(h, { db, pipelines, made, register, bus, started, events, cancelled, restored, sockets, changes, raised, withdrawn, cardStatus });
  h.engine = made();
  register(h.engine);
  h.ctxOf = (segment) => [...started].reverse().find((ctx) => ctx.step.segment === segment);
  h.finish = async (segment, outputs = {}, options = {}) => {
    h.ctxOf(segment).complete(outputs, options);
    await h.engine.idle();
  };
  h.failNow = async (segment, error = { code: 'boom', message: 'it broke' }) => {
    h.ctxOf(segment).fail(error);
    await h.engine.idle();
  };
  h.run = (id) => h.engine.readRun(id);
  h.states = (id) => h.run(id).steps.map((step) => `${step.segment}#${step.attempt}:${step.state}${step.superseded ? '/sup' : ''}`);
  h.tick = async (ms) => {
    clock += ms;
    for (const entry of due) {
      if (!entry.done && entry.at <= clock) {
        entry.done = true;
        entry.fn();
      }
    }
    await h.engine.idle();
  };
  h.clock = () => clock;
  return h;
}

const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };

async function start(h, pipeline = 'chain', inputs = { id: 'one' }, source = MANUAL, extra = {}) {
  const answer = h.engine.trigger({ pipeline, source, inputs, ...extra });
  await h.engine.idle();
  return answer;
}

function refused(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PipelineRunError, `expected a PipelineRunError, got ${error?.stack || error}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  return assert.fail(`expected ${code}`);
}

test('a chain runs one step at a time in file order, with resolved inputs, and succeeds', async () => {
  const h = setup();
  const answer = await start(h);
  assert.equal(answer.ok, true);
  assert.equal(answer.state, 'running');
  assert.deepEqual(h.states(answer.runId), ['a#1:running', 'side#1:ready']);
  assert.deepEqual(h.ctxOf('a').inputs, { id: 'one' });
  assert.equal(h.ctxOf('a').step.rev, 1);
  await h.finish('a', { x: 'ax' });
  // side was ready before b: file order decides.
  assert.deepEqual(h.states(answer.runId), ['a#1:succeeded', 'side#1:running', 'b#1:ready']);
  await h.finish('side', { s: 'ss' });
  assert.deepEqual(h.ctxOf('b').inputs, { x: 'ax' });
  await h.finish('b', { y: 2 });
  await h.finish('c', { z: 'done' });
  const read = h.run(answer.runId);
  assert.equal(read.run.state, 'succeeded');
  assert.ok(read.run.endedAt);
  assert.deepEqual(read.steps.find((step) => step.segment === 'c').outputs, { z: 'done' });
  // The socket event is the pipelines service's, with the run's fields on it,
  // one per run per tick: the last one carries the end.
  const last = h.sockets.at(-1);
  assert.deepEqual({ event: last.event, pipelineId: last.pipelineId, key: last.key, version: last.version, action: last.action, rev: last.rev, change: last.change, runSeq: last.runSeq, rootRunId: last.rootRunId }, {
    event: PIPELINE_CHANGED_SOCKET_EVENT, pipelineId: 'ppl_0001', key: 'chain', version: 1, action: 'run', rev: 1, change: 'run_ended', runSeq: 1, rootRunId: answer.runId,
  });
  assert.ok(h.sockets.length < h.changes.length, 'socket edges are coalesced per tick');
  // Relay events: run-level and step-level, told apart.
  assert.deepEqual(h.changes.filter((change) => change.level === 'run').at(-1), {
    pipelineId: 'ppl_0001', pipelineKey: 'chain', runId: answer.runId, runSeq: 1, rootRunId: answer.runId, change: 'run_ended', from: 'running', to: 'succeeded', level: 'run',
  });
  // A run edge told with its step is still run level.
  assert.ok(h.changes.every((change) => change.level === (change.change.startsWith('step_') ? 'step' : 'run')));
  assert.ok(h.changes.some((change) => change.level === 'step' && change.change === 'step_started' && change.segment === 'b'));
});

test('on storage hold no step starts; a result is still taken, and poke() after the hold starts what waited', async () => {
  let held = false;
  const h = setup({ isHeld: () => held });
  const answer = await start(h);
  assert.deepEqual(h.states(answer.runId), ['a#1:running', 'side#1:ready']);
  held = true;
  await h.finish('a', { x: 'ax' });
  assert.deepEqual(h.states(answer.runId), ['a#1:succeeded', 'side#1:ready'], 'nothing started while held');
  held = false;
  h.engine.poke();
  await h.engine.idle();
  assert.deepEqual(h.states(answer.runId), ['a#1:succeeded', 'side#1:running', 'b#1:ready']);
});

test('triggers that cannot start a run land as skipped rows with the reason', async () => {
  const h = setup({ texts: [CHAIN, CHAIN.replace('pipeline: chain', 'pipeline: draft'), GATED], handlerTypes: ['agent'] });
  h.pipelines.update(OWNER, 'draft', { state: 'draft' });
  const missing = await start(h, 'chain', {});
  assert.deepEqual({ state: missing.state, code: missing.code, problems: missing.problems.map((problem) => problem.code) }, { state: 'skipped', code: 'input_check', problems: ['input_missing'] });
  assert.deepEqual((await start(h, 'chain', { id: 'x', extra: 1 })).problems.map((problem) => problem.code), ['input_unknown']);
  assert.equal((await start(h, 'draft')).code, 'pipeline_unusable');
  assert.equal(h.run(missing.runId).run.state, 'skipped');
  const noHandler = await start(h, 'gated', {});
  assert.deepEqual({ state: noHandler.state, code: noHandler.code, reason: noHandler.reason }, { state: 'skipped', code: 'no_handler', reason: 'segment type owner_gate cannot run on this relay yet' });
  // The owner's Run while paused is skipped too, reason "paused".
  h.pipelines.update(OWNER, 'chain', { text: CHAIN.replace('run: { max_steps: 1 }', 'run: { max_steps: 1, paused: true }') });
  const paused = await start(h);
  assert.deepEqual({ state: paused.state, reason: paused.reason }, { state: 'skipped', reason: 'paused' });
  // A skipped row keeps no dedupe key in its column; the key is in trigger_json.
  h.pipelines.update(OWNER, 'chain', { text: CHAIN });
  const keyed = await start(h, 'chain', {}, MANUAL, { dedupeKey: 'mail-1' });
  assert.equal(keyed.state, 'skipped');
  assert.equal(h.db.prepare('SELECT dedupe_key FROM pipeline_runs WHERE id = ?').get(keyed.runId).dedupe_key, null);
  assert.equal(h.run(keyed.runId).run.trigger.dedupeKey, 'mail-1');
  refused(() => h.engine.trigger({ pipeline: 'chain', source: { kind: 'telepathy' } }), PIPELINE_RUN_ERRORS.invalid);
});

test('a trigger the caller refused (an event loop) lands as a skipped row with its code and reason', async () => {
  const h = setup();
  const answer = await start(h, 'chain', { id: 'one' }, { kind: 'event', event: 'turn_end', chain: ['ppl_0001'] }, { skip: { code: 'trigger_loop', message: 'an event of a run this pipeline led to' } });
  assert.deepEqual({ ok: answer.ok, state: answer.state, code: answer.code, reason: answer.reason }, { ok: false, state: 'skipped', code: 'trigger_loop', reason: 'an event of a run this pipeline led to' });
  assert.deepEqual(h.started, []);
  const read = h.run(answer.runId).run;
  assert.equal(read.state, 'skipped');
  assert.deepEqual(read.trigger.chain, ['ppl_0001']);
  // The next trigger is not held up by it.
  assert.equal((await start(h)).state, 'running');
});

test('a dedupe key starts one run; a duplicate answers the existing run', async () => {
  const h = setup();
  const first = await start(h, 'chain', { id: 'one' }, { kind: 'webhook' }, { dedupeKey: 'update-7' });
  const again = await start(h, 'chain', { id: 'one' }, { kind: 'webhook' }, { dedupeKey: 'update-7' });
  assert.deepEqual(again, { ok: true, runId: first.runId, seq: first.seq, state: first.state, duplicate: true });
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pipeline_runs').get().n, 1);
});

test('a failed attempt from a handler: no retries left, the run holds with the owner\'s card; Retry starts a fresh activation', async () => {
  const h = setup();
  const { runId } = await start(h);
  await h.finish('a', { x: 'ax' });
  await h.finish('side', { s: 's' });
  await h.finish('b', { y: 'not a number' });
  // b has no failure policy: 0 retries, then stop -> holding with the owner's card.
  let read = h.run(runId);
  assert.equal(read.run.state, 'holding');
  assert.equal(read.run.waitReason, 'waiting for the owner');
  const failed = read.steps.find((step) => step.segment === 'b');
  assert.equal(failed.error.code, 'port_check');
  assert.match(failed.error.message, /output y: expected a number/);
  assert.equal(h.raised.length, 1);
  assert.deepEqual({ system: h.raised[0].system, conversationId: h.raised[0].conversationId, options: h.raised[0].options }, {
    system: PIPELINE_CARD_SYSTEM, conversationId: 'conv-owner', options: ['Retry b', 'Send back to a', 'Stop run'],
  });
  assert.deepEqual(read.run.holds.map((entry) => [entry.kind, entry.cardId]), [['failure', 'ask_1']]);
  // An answer to a card the run no longer holds does nothing.
  assert.equal(h.engine.answerCard({ id: 'ask_99', status: 'answered', choice: 'Stop run' }), false);
  h.engine.answerCard({ id: 'ask_1', status: 'answered', choice: 'Retry b' });
  await h.engine.idle();
  read = h.run(runId);
  assert.equal(read.run.state, 'running');
  assert.deepEqual(read.run.holds, []);
  assert.equal(h.ctxOf('b').step.attempt, 2);
  assert.deepEqual(h.ctxOf('b').feedback.map((entry) => [entry.segment, entry.attempt, entry.error.code]), [['b', 1, 'port_check']]);
  // The second attempt fails: the owner's Retry was a fresh activation, so it holds again (0 retries).
  await h.failNow('b');
  assert.equal(h.run(runId).run.state, 'holding');
  assert.deepEqual(checkStepOutputs({ outputs: [{ name: 'z', type: 'text' }] }, { q: 1 }).map((problem) => problem.code), ['port_unknown', 'port_missing']);
});

test('a send-back re-runs only the target and what depends on it, counted per segment and item', async () => {
  const h = setup();
  const { runId } = await start(h);
  await h.finish('a', { x: 'a1' });
  await h.finish('side', { s: 'kept' });
  await h.finish('b', { y: 1 });
  await h.failNow('c'); // attempt 1 fails: one retry
  assert.equal(h.ctxOf('c').step.attempt, 2);
  await h.failNow('c'); // retries spent: then a (send-back 1 of 1)
  assert.deepEqual(h.states(runId), [
    'a#1:succeeded/sup', 'side#1:succeeded', 'b#1:succeeded/sup', 'c#1:failed/sup', 'c#2:failed/sup', 'a#2:running',
  ]);
  assert.deepEqual(h.ctxOf('a').feedback.map((entry) => [entry.segment, entry.attempt]), [['c', 2]]);
  assert.deepEqual(h.run(runId).run.counters, { sendbacks: { 'c|': 1 }, routeLoops: 0 });
  await h.finish('a', { x: 'a2' });
  // side is not re-run: it does not depend on a.
  assert.equal(h.ctxOf('b').inputs.x, 'a2');
  await h.finish('b', { y: 2 });
  // c has a fresh retry budget after the send-back; its attempt numbers go on.
  await h.failNow('c');
  assert.equal(h.ctxOf('c').step.attempt, 4);
  await h.failNow('c');
  // max_sendbacks reached: the run holds.
  assert.deepEqual(h.run(runId).run.holds.map((entry) => entry.kind), ['failure']);
  h.engine.controlRun(runId, { action: 'stop', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.run(runId).run.state, 'failed');
  assert.deepEqual(h.withdrawn, ['ask_1']);
});

test('a placeholder error holds the run at once: no retry, no send-back, the budget untouched', async () => {
  for (const code of ['placeholder', 'executor_placeholder', 'executor_untrusted']) {
    const h = setup();
    const { runId } = await start(h);
    await h.finish('a', { x: 'a1' });
    await h.finish('side', { s: 's' });
    await h.finish('b', { y: 1 });
    // c has one retry and a send-back to a; a template error takes neither.
    await h.failNow('c', { code, message: '{{ inputs.base }} has no value in this run' });
    const read = h.run(runId);
    assert.deepEqual(h.states(runId), ['a#1:succeeded', 'side#1:succeeded', 'b#1:succeeded', 'c#1:failed'], code);
    assert.equal(read.run.state, 'holding');
    assert.deepEqual(read.run.holds.map((entry) => entry.kind), ['failure']);
    assert.equal(read.run.counters.sendbacks?.['c|'], undefined);
    assert.equal(read.steps.at(-1).error.code, code);
  }
  // failure.skip does not swallow it either: the step stays failed and the run holds.
  for (const failure of ['{ skip: true }', '{ skip: true, retries: 0 }']) {
    for (const code of ['placeholder', 'executor_placeholder']) {
      const h = setup({ texts: [CHAIN.replace('{ retries: 1, then: a, max_sendbacks: 1 }', failure)] });
      const { runId } = await start(h);
      await h.finish('a', { x: 'a1' });
      await h.finish('side', { s: 's' });
      await h.finish('b', { y: 1 });
      await h.failNow('c', { code, message: '{{ inputs.base }} has no value in this run' });
      const read = h.run(runId);
      assert.deepEqual(h.states(runId), ['a#1:succeeded', 'side#1:succeeded', 'b#1:succeeded', 'c#1:failed'], `${failure} ${code}`);
      assert.equal(read.run.state, 'holding');
      assert.deepEqual(read.run.holds.map((entry) => entry.kind), ['failure']);
      assert.equal(read.steps.at(-1).error.code, code);
    }
  }
});

test('ctx.count adds a step\'s spend to the run\'s counters; send-backs keep it, bad keys are refused', async () => {
  const h = setup();
  const { runId } = await start(h);
  const a = h.ctxOf('a');
  assert.equal(a.count('audio', { clips: 1, seconds: 2.5, usd: 0.0123 }), true);
  assert.equal(a.count('audio', { clips: 1, seconds: 1.25, usd: 0.0001, note: 'x', bad: Number.NaN }), true);
  assert.equal(a.count('sendbacks', { clips: 1 }), false, 'the engine\'s own counters are not a step\'s');
  assert.equal(a.count('Audio!', { clips: 1 }), false);
  assert.deepEqual(h.run(runId).run.counters.audio, { clips: 2, seconds: 3.75, usd: 0.0124 });
  await h.finish('a', { x: 'a1' });
  // Counted after the step ended too: a cancelled try was still spent.
  assert.equal(a.count('audio', { clips: 1, seconds: 0, usd: 0.001 }), true);
  await h.finish('side', { s: 'kept' });
  await h.finish('b', { y: 1 });
  await h.failNow('c');
  await h.failNow('c');
  assert.deepEqual(h.run(runId).run.counters, { audio: { clips: 3, seconds: 3.75, usd: 0.0134 }, sendbacks: { 'c|': 1 }, routeLoops: 0 });
});

test('routes: a gate routes back (a send-back, no loop count), a branch runs its chosen segment and skips the others', async () => {
  const h = setup({ texts: [GATED, BRANCHED] });
  const gated = await start(h, 'gated', {});
  await h.finish('design', { board: 'v1' });
  await h.finish('gate', { choice: 'redo' }, { route: 'design', note: 'darker' });
  assert.deepEqual(h.states(gated.runId), ['design#1:succeeded/sup', 'gate#1:succeeded/sup', 'design#2:running']);
  assert.deepEqual(h.ctxOf('design').feedback.map((entry) => [entry.segment, entry.route, entry.findings]), [['gate', 'design', ['darker']]]);
  // The owner's route is not counted: no loop, no send-back.
  const counted = h.run(gated.runId).run.counters;
  assert.deepEqual({ routeLoops: counted.routeLoops ?? 0, sendbacks: counted.sendbacks ?? {} }, { routeLoops: 0, sendbacks: {} });
  await h.finish('design', { board: 'v2' });
  await h.finish('gate', { choice: 'approve' });
  assert.deepEqual(h.ctxOf('after').inputs, { choice: 'approve', board: 'v2' });
  await h.finish('after');
  assert.equal(h.run(gated.runId).run.state, 'succeeded');

  const small = await start(h, 'branched', { n: 1 });
  await h.finish('pick', {}, { route: 'small' });
  assert.deepEqual(h.states(small.runId).sort(), ['big#1:skipped', 'pick#1:succeeded', 'small#1:running', 'tail#1:skipped']);
  await h.finish('small');
  assert.equal(h.run(small.runId).run.state, 'succeeded');
  const big = await start(h, 'branched', { n: 5 });
  await h.finish('pick', {}, { route: 'big' });
  await h.finish('big', { r: 'R' });
  assert.equal(h.ctxOf('tail').inputs.r, 'R');
  await h.finish('tail');
  assert.deepEqual(h.states(big.runId).sort(), ['big#1:succeeded', 'pick#1:succeeded', 'small#1:skipped', 'tail#1:succeeded']);
  // A route the segment does not name fails the step.
  const wrong = await start(h, 'branched', { n: 5 });
  await h.finish('pick', {}, { route: 'tail' });
  assert.equal(h.run(wrong.runId).steps[0].error.code, 'handler_error');
});

test('read_run compact: a failed step shows its error code and a clipped message, a routed step its route, an ok step nothing more', async () => {
  const h = setup({ texts: [BRANCHED] });
  const shown = await start(h, 'branched', { n: 1 });
  await h.finish('pick', {}, { route: 'small' });
  await h.failNow('small', { code: 'check_failed', message: 'the check found 2 problems', detail: { lines: [1, 2] } });
  const compact = h.engine.readRun(shown.runId, { view: 'compact' });
  const [pick, small] = ['pick', 'small'].map((segment) => compact.steps.find((step) => step.segment === segment));
  assert.deepEqual(pick, { id: pick.id, segment: 'pick', itemKey: '', attempt: 1, state: 'succeeded', waitReason: null, superseded: false, conversationId: null, route: 'small' });
  assert.deepEqual(small, { id: small.id, segment: 'small', itemKey: '', attempt: 1, state: 'failed', waitReason: null, superseded: false, conversationId: null, error: { code: 'check_failed', message: 'the check found 2 problems' } });
  // A long message is cut at 300 characters, visibly.
  const h2 = setup({ texts: [BRANCHED] });
  const long = await start(h2, 'branched', { n: 5 });
  await h2.finish('pick', {}, { route: 'big' });
  await h2.failNow('big', { code: 'boom', message: 'x'.repeat(1000) });
  const big = h2.engine.readRun(long.runId, { view: 'compact' }).steps.find((step) => step.segment === 'big');
  assert.deepEqual(big.error, { code: 'boom', message: `${'x'.repeat(300)}… [clipped, 1000 chars]` });
  // An ok step without a route carries no error or route field; the full view keeps the whole error.
  const h3 = setup({ texts: [BRANCHED] });
  const ok = await start(h3, 'branched', { n: 1 });
  await h3.finish('pick', {}, { route: 'small' });
  await h3.finish('small');
  const done = h3.engine.readRun(ok.runId, { view: 'compact' }).steps.find((step) => step.segment === 'small');
  assert.deepEqual(done, { id: done.id, segment: 'small', itemKey: '', attempt: 1, state: 'succeeded', waitReason: null, superseded: false, conversationId: null });
  assert.equal(h2.run(long.runId).steps.find((step) => step.segment === 'big').error.message, 'x'.repeat(1000));
});

test('a branch that keeps routing back holds after 20 loops; Continue gives 20 more', async () => {
  const h = setup({ texts: [LOOP] });
  const { runId } = await start(h, 'loop', {});
  for (let loop = 0; loop < PIPELINE_ENGINE_LIMITS.routeLoops; loop += 1) {
    await h.finish('a', { x: 1 });
    await h.finish('b', {}, { route: 'a' });
  }
  await h.finish('a', { x: 1 });
  await h.finish('b', {}, { route: 'a' });
  let read = h.run(runId);
  assert.equal(read.run.state, 'holding');
  assert.deepEqual(read.run.holds.map((entry) => entry.kind), ['route_loop']);
  assert.deepEqual(h.raised.at(-1).options, ['Continue (20 more)', 'Stop run']);
  h.engine.answerCard({ id: read.run.holds[0].cardId, status: 'answered', choice: 'Continue (20 more)' });
  await h.engine.idle();
  read = h.run(runId);
  assert.equal(read.run.state, 'running');
  assert.equal(read.run.counters.routeLoops, 1);
  await h.finish('a', { x: 2 });
  await h.finish('b', {}, { route: 'c' });
  await h.finish('c');
  assert.equal(h.run(runId).run.state, 'succeeded');
});

test('step_result: a port problem refuses the call and the agent fixes it in the same turn', async () => {
  const h = setup();
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const call = (extra) => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x: 'ok' }, caller: { relayId: 'self', conversationId: 'conv-step' }, ...extra });
  refused(() => call({ caller: { conversationId: 'conv-other' } }), PIPELINE_RUN_ERRORS.stepNotYours);
  refused(() => call({ caller: { relayId: 'relay-b', conversationId: 'conv-step' } }), PIPELINE_RUN_ERRORS.stepNotYours);
  refused(() => call({ outputs: ['x'] }), PIPELINE_RUN_ERRORS.invalid);
  refused(() => call({ outputs: { x: 'y'.repeat(70_000) } }), PIPELINE_RUN_ERRORS.stepTooBig);
  refused(() => call({ step: 'stp_none' }), PIPELINE_RUN_ERRORS.stepNotFound);
  refused(() => call({ run: 'run_none' }), PIPELINE_RUN_ERRORS.runNotFound);
  const error = refused(() => call({ outputs: { x: 5 } }), PIPELINE_RUN_ERRORS.stepOutputs);
  assert.match(error.details.problems[0].message, /output x: expected text/);
  // Nothing recorded: the step still runs, the problems are kept.
  assert.equal(h.run(runId).steps[0].state, 'running');
  assert.deepEqual(ctx.refusal().problems, ['output x: expected text, got number']);
  const good = call({});
  assert.deepEqual({ ok: good.ok, state: good.state, attempt: good.attempt }, { ok: true, state: 'succeeded', attempt: 1 });
  await h.engine.idle();
  // The same accepted result again answers the same success; another one is refused.
  assert.equal(call({}).state, 'succeeded');
  refused(() => call({ outputs: { x: 'other' } }), PIPELINE_RUN_ERRORS.stepNotRunning);
});

test('step_result: a turn that ends after a refusal is a failed attempt at once; without any call the handler decides', async () => {
  const h = setup();
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  // No call at all: the engine leaves it to the handler (the decision-13 reminder).
  assert.equal(ctx.turnEndedWithoutResult(), 'no_call');
  assert.equal(h.run(runId).steps[0].state, 'running');
  refused(() => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { nope: 1 }, caller: { conversationId: 'conv-step' } }), PIPELINE_RUN_ERRORS.stepOutputs);
  assert.equal(ctx.turnEndedWithoutResult(), 'failed');
  await h.engine.idle();
  const failed = h.run(runId).steps[0];
  assert.deepEqual({ state: failed.state, code: failed.error.code }, { state: 'failed', code: 'port_check' });
  assert.deepEqual(failed.error.findings, ['output nope: the segment has no such output port (ports: x)', 'output x is required']);
  // a has no retries: the run holds; the owner retries; the feedback carries the problems.
  h.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(h.ctxOf('a').feedback[0].findings, failed.error.findings);
  // status failed is a failed attempt at once; the answer names the next attempt when there is one.
  const next = h.ctxOf('a');
  next.setSession({ conversationId: 'conv-old' });
  const answer = h.engine.submitStepResult({ run: runId, step: next.step.id, status: 'failed', note: 'cannot', caller: { conversationId: 'conv-new' } });
  assert.deepEqual({ ok: answer.ok, state: answer.state, attempt: answer.attempt, nextStep: answer.nextStep }, { ok: false, state: 'failed', attempt: 2, nextStep: null });
});

test('step_result: status failed with outputs that fail the port check is a failed attempt at once, its outputs dropped', async () => {
  const h = setup();
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const answer = h.engine.submitStepResult({ run: runId, step: ctx.step.id, status: 'failed', outputs: {}, note: 'the repo is gone', caller: { conversationId: 'conv-step' } });
  assert.deepEqual({ ok: answer.ok, state: answer.state, findings: answer.findings }, { ok: false, state: 'failed', findings: [] });
  await h.engine.idle();
  const failed = h.run(runId).steps[0];
  assert.deepEqual({ state: failed.state, error: failed.error, outputs: failed.outputs }, { state: 'failed', error: { code: 'agent_failed', message: 'the repo is gone' }, outputs: null });
});

test('step_result: status failed with outputs that pass the port check keeps them for display', async () => {
  const h = setup();
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const answer = h.engine.submitStepResult({ run: runId, step: ctx.step.id, status: 'failed', outputs: { x: 'half done' }, note: 'the tests fail', caller: { conversationId: 'conv-step' } });
  assert.deepEqual({ ok: answer.ok, state: answer.state }, { ok: false, state: 'failed' });
  await h.engine.idle();
  const failed = h.run(runId).steps[0];
  assert.deepEqual({ state: failed.state, error: failed.error, outputs: failed.outputs }, { state: 'failed', error: { code: 'agent_failed', message: 'the tests fail' }, outputs: { x: 'half done' } });
  // Kept outputs are for display: nothing downstream starts from a failed step.
  assert.equal(h.run(runId).steps.filter((step) => step.segment === 'b').length, 0);
});

test('step_result: a refusal kept over a restart fails the attempt at the turn end; a late result is refused', async () => {
  const h = setup();
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const call = (outputs) => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs, caller: { conversationId: 'conv-step' } });
  refused(() => call({ x: 5 }), PIPELINE_RUN_ERRORS.stepOutputs);
  h.engine.close();
  const back = h.made();
  h.register(back);
  h.engine = back;
  back.recover();
  await back.idle();
  const restored = h.restored.find((entry) => entry.step.id === ctx.step.id);
  assert.ok(restored, 'the running step is restored');
  assert.deepEqual(restored.refusal().problems, ['output x: expected text, got number']);
  assert.equal(restored.refusal().count, 1);
  assert.equal(restored.turnEndedWithoutResult(), 'failed');
  await back.idle();
  const failed = h.run(runId).steps[0];
  assert.deepEqual({ state: failed.state, code: failed.error.code, findings: failed.error.findings }, { state: 'failed', code: 'port_check', findings: ['output x: expected text, got number'] });
  // A result that comes after the turn end (a slow paired link) is refused by name.
  const late = refused(() => call({ x: 'ok' }), PIPELINE_RUN_ERRORS.stepNotRunning);
  assert.equal(late.message, 'attempt 1 already failed after a refusal');
  // The owner's retry carries the kept problems in its feedback, with no reminder in between.
  h.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(h.ctxOf('a').feedback[0].findings, ['output x: expected text, got number']);
});

test('step_result: the fifth refusal of one attempt fails it at once; a deadline after a refusal hands the problems on', async () => {
  const h = setup();
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const call = () => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x: 5 }, caller: { conversationId: 'conv-step' } });
  for (let n = 1; n <= 4; n += 1) {
    const error = refused(call, PIPELINE_RUN_ERRORS.stepOutputs);
    assert.deepEqual({ refusals: error.details.refusals, left: error.details.refusalsLeft }, { refusals: n, left: 5 - n });
  }
  assert.equal(h.run(runId).steps[0].state, 'running');
  const fifth = call();
  assert.deepEqual({ ok: fifth.ok, state: fifth.state, attempt: fifth.attempt, findings: fifth.findings }, { ok: false, state: 'failed', attempt: 1, findings: ['output x: expected text, got number'] });
  await h.engine.idle();
  const failed = h.run(runId).steps[0];
  assert.deepEqual({ state: failed.state, code: failed.error.code, findings: failed.error.findings }, { state: 'failed', code: 'port_check', findings: ['output x: expected text, got number'] });

  // A deadline after a refusal: the timeout's failure carries the kept problems to the retry.
  const t = setup({ texts: [TIMED], handlerTypes: ['owner_gate', 'branch'] });
  t.engine.registerHandler('agent', { start(c) { t.started.push(c); } });
  const timed = await start(t, 'timed', {});
  const slow = t.ctxOf('slow');
  slow.setSession({ conversationId: 'conv-slow' });
  refused(() => t.engine.submitStepResult({ run: timed.runId, step: slow.step.id, outputs: { nope: 1 }, caller: { conversationId: 'conv-slow' } }), PIPELINE_RUN_ERRORS.stepOutputs);
  await t.tick(5 * 60_000 + 1);
  const timedOut = t.run(timed.runId).steps[0];
  assert.deepEqual({ state: timedOut.state, code: timedOut.error.code, findings: timedOut.error.findings }, { state: 'failed', code: 'timeout', findings: ['output nope: the segment has no such output port (ports: none)'] });
  t.engine.controlRun(timed.runId, { action: 'retry_step', actor: OWNER });
  await t.engine.idle();
  assert.deepEqual(t.ctxOf('slow').feedback[0].findings, timedOut.error.findings);
});

test('step_result follows a compacted session and moves the step to the live id', async () => {
  const h = setup();
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-old' });
  const answer = h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x: 'k' }, caller: { conversationId: 'conv-new' } });
  assert.equal(answer.state, 'succeeded');
  assert.equal(h.run(runId).steps[0].conversationId, 'conv-new');
});

test('queue: parallel 1, queue_cap, autostart off waits for a manual start, the owner\'s Run starts at once', async () => {
  const h = setup({ texts: [TIMED], handlerTypes: ['agent'] });
  const first = await start(h, 'timed', {});
  assert.equal(first.state, 'running');
  const agent = await start(h, 'timed', {}, { kind: 'agent', actor: { kind: 'agent', conversationId: 'conv-a' } });
  assert.equal(agent.state, 'queued');
  assert.deepEqual({ manual: h.run(agent.runId).run.manualStart, reason: h.run(agent.runId).run.waitReason }, { manual: true, reason: 'waiting for a manual start' });
  // queue_cap 1: the next one that would wait is skipped.
  const full = await start(h, 'timed', {}, { kind: 'schedule' });
  assert.deepEqual({ state: full.state, code: full.code }, { state: 'skipped', code: 'queue_full' });
  h.engine.startRun(agent.runId, OWNER);
  await h.engine.idle();
  assert.equal(h.run(agent.runId).run.state, 'queued');
  assert.match(h.run(agent.runId).run.waitReason, /in the queue \(1st in line\)/);
  await h.finish('slow');
  assert.equal(h.run(first.runId).run.state, 'succeeded');
  assert.equal(h.run(agent.runId).run.state, 'running');
  assert.equal(hasPermanentExecutor({ executor: { kind: 'permanent' } }), true);
  assert.equal(hasPermanentExecutor({ segments: { a: { executor: { kind: 'temporary' } } } }), false);
});

test('a queued run is re-pinned to the head when it starts; inputs that no longer fit fail it; an unusable head keeps it queued', async () => {
  const h = setup();
  const first = await start(h);
  const second = await start(h, 'chain', { id: 'two' });
  assert.deepEqual({ state: h.run(second.runId).run.state, rev: h.run(second.runId).run.rev }, { state: 'queued', rev: 1 });
  // The head gets a new revision with a stricter input.
  h.pipelines.update(OWNER, 'chain', { text: CHAIN.replace('{ name: id, type: text }', '{ name: id, type: text, constraints: { pattern: "^x" } }') });
  for (const segment of ['a', 'side', 'b', 'c']) await h.finish(segment, { a: { x: 'x' }, side: { s: 's' }, b: { y: 1 }, c: { z: 'z' } }[segment]);
  assert.equal(h.run(first.runId).run.state, 'succeeded');
  const read = h.run(second.runId).run;
  assert.deepEqual({ state: read.state, rev: read.rev, code: read.error.code }, { state: 'failed', rev: 2, code: 'input_check' });
  // A head that is a draft at start keeps the run queued.
  const third = await start(h, 'chain', { id: 'x1' });
  const fourth = await start(h, 'chain', { id: 'x2' });
  h.pipelines.update(OWNER, 'chain', { state: 'draft' });
  h.engine.controlRun(third.runId, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual({ state: h.run(fourth.runId).run.state, reason: h.run(fourth.runId).run.waitReason }, { state: 'queued', reason: 'pipeline not usable' });
  assert.deepEqual(checkRunInputs({ inputs: [{ name: 'n', type: 'number', default: 3 }] }, {}), { values: { n: 3 }, problems: [] });
});

test('run inputs: a number into text is kept as its text, "true"/"false" into a boolean as the boolean; dedupe_key inside inputs points to the field', () => {
  const model = { inputs: [{ name: 'id', type: 'text' }, { name: 'on', type: 'boolean', required: false }] };
  assert.deepEqual(checkRunInputs(model, { id: 42, on: 'true' }), { values: { id: '42', on: true }, problems: [] });
  assert.deepEqual(checkRunInputs(model, { id: 0.5, on: 'false' }), { values: { id: '0.5', on: false }, problems: [] });
  const messages = (given) => checkRunInputs(model, given).problems.map((problem) => problem.message);
  assert.deepEqual(messages({ id: 'a', on: 'yes' }), ['input on: expected true or false, got string']);
  for (const id of [Number.NaN, Number.POSITIVE_INFINITY, { a: 1 }, ['a']]) assert.match(messages({ id })[0], /^input id: expected text, got /, String(id));
  const dedupe = checkRunInputs(model, { id: 'a', dedupe_key: 'k1' }).problems;
  assert.deepEqual(dedupe.map((problem) => problem.code), ['input_unknown']);
  assert.equal(dedupe[0].message, 'input dedupe_key: the pipeline has no such input; pass it as the top-level dedupe_key of run_pipeline, not inside inputs');
  assert.deepEqual(messages({ id: 'a', other: 1 }), ['input other: the pipeline has no such input']);
});

const SIMPLE = header('simple',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
);
const STRICT = (text) => text.replace('{ name: id, type: text }', '{ name: id, type: text, constraints: { pattern: "^x" } }');

test('a queued run that fails its input check at start: the runs after it start once, from fresh rows (no double start, no queue note on a running run)', async () => {
  const runStarts = (h, runId) => h.changes.filter((change) => change.change === 'run_started' && change.runId === runId).length;
  const stepStarts = (h, runId) => h.started.filter((ctx) => ctx.step.runId === runId).length;

  // parallel 1, queue [A bad, B]: A fails at start; B starts, and no "in the queue" note lands on it.
  let h = setup({ texts: [SIMPLE], handlerTypes: ['agent'] });
  const first = await start(h, 'simple', { id: 'x0' });
  const bad = await start(h, 'simple', { id: 'nope' });
  const next = await start(h, 'simple', { id: 'x1' });
  assert.deepEqual([bad.state, next.state], ['queued', 'queued']);
  h.pipelines.update(OWNER, 'simple', { text: STRICT(SIMPLE) });
  await h.finish('a', {});
  assert.equal(h.run(first.runId).run.state, 'succeeded');
  assert.deepEqual({ state: h.run(bad.runId).run.state, code: h.run(bad.runId).run.error.code }, { state: 'failed', code: 'input_check' });
  assert.deepEqual({ state: h.run(next.runId).run.state, reason: h.run(next.runId).run.waitReason }, { state: 'running', reason: null });
  assert.deepEqual([runStarts(h, next.runId), stepStarts(h, next.runId)], [1, 1]);

  // A raised parallel frees two slots at once, queue [A bad, B, C]: B and C start once each.
  h = setup({ texts: [SIMPLE], handlerTypes: ['agent'] });
  await start(h, 'simple', { id: 'x0' });
  const queue = [];
  for (const id of ['nope', 'x1', 'x2']) queue.push(await start(h, 'simple', { id }));
  assert.deepEqual(queue.map((answer) => answer.state), ['queued', 'queued', 'queued']);
  h.pipelines.update(OWNER, 'simple', { text: STRICT(SIMPLE).replace('version: 1', 'version: 1\nrun: { parallel: 3 }') });
  h.engine.pipelineChanged({ pipelineId: h.pipelines.read('simple').id, action: 'update' });
  await h.engine.idle();
  const [a, b, c] = queue.map((answer) => h.run(answer.runId).run);
  assert.deepEqual([a.state, b.state, c.state], ['failed', 'running', 'running']);
  assert.deepEqual([b.waitReason, c.waitReason], [null, null]);
  assert.deepEqual([runStarts(h, b.id), runStarts(h, c.id)], [1, 1]);
  assert.deepEqual([stepStarts(h, b.id), stepStarts(h, c.id)], [1, 1]);
});

// The newest started step of `segment` in run `runId`.
const ctxIn = (h, runId, segment) => [...h.started].reverse().find((ctx) => ctx.step.runId === runId && ctx.step.segment === segment);
const GATE_CARD = { question: 'Approve the board?', options: ['approve', 'redo'] };

test('parallel: a run held only on its gate frees its slot at once; the answered gate goes on over the limit; new runs queue until it is back under', async () => {
  const h = setup({ texts: [GATED] });
  const a = await start(h, 'gated', {});
  const b = await start(h, 'gated', {});
  assert.deepEqual([a.state, b.state], ['running', 'queued']);
  await h.finish('design', { board: 'b1' });
  // The gate step runs but does not hold yet: the slot is still taken.
  assert.equal(h.run(b.runId).run.state, 'queued');
  ctxIn(h, a.runId, 'gate').hold(GATE_CARD);
  await h.engine.idle();
  // The hold itself moves the queue, no later event needed.
  assert.deepEqual([h.run(a.runId).run.state, h.run(b.runId).run.state], ['holding', 'running']);
  assert.equal(h.run(b.runId).run.waitReason, null);
  const c = await start(h, 'gated', {});
  assert.equal(c.state, 'queued');
  // The owner answers A's gate while B takes the one slot: A goes on at once, over the limit.
  ctxIn(h, a.runId, 'gate').complete({ choice: 'approve', note: '' });
  await h.engine.idle();
  assert.deepEqual(h.states(a.runId), ['design#1:succeeded', 'gate#1:succeeded', 'after#1:running']);
  assert.equal(h.run(c.runId).run.state, 'queued');
  assert.match(h.run(c.runId).run.waitReason, /in the queue \(1st in line\)/);
  // B reaches its gate, but A counts again: still at the limit, C waits.
  ctxIn(h, b.runId, 'design').complete({ board: 'b2' });
  await h.engine.idle();
  ctxIn(h, b.runId, 'gate').hold(GATE_CARD);
  await h.engine.idle();
  assert.equal(h.run(c.runId).run.state, 'queued');
  // A ends; B waits only on its gate: C starts.
  ctxIn(h, a.runId, 'after').complete({});
  await h.engine.idle();
  assert.equal(h.run(a.runId).run.state, 'succeeded');
  assert.deepEqual([h.run(b.runId).run.state, h.run(c.runId).run.state], ['holding', 'running']);
  // A trigger while the only other live runs wait on gates starts at once.
  ctxIn(h, c.runId, 'design').complete({ board: 'b3' });
  await h.engine.idle();
  ctxIn(h, c.runId, 'gate').hold(GATE_CARD);
  await h.engine.idle();
  assert.equal((await start(h, 'gated', {})).state, 'running');
});

test('parallel: other holds keep the slot (a step held on the owner that is no gate, a failure, a gate beside a running step, a permanent executor)', async () => {
  let h = setup({ texts: [GATED] });
  const a = await start(h, 'gated', {});
  const b = await start(h, 'gated', {});
  // An agent step held on the owner (ctx.hold) is no gate.
  ctxIn(h, a.runId, 'design').hold({ question: 'Which colour?', options: ['red', 'blue'] });
  await h.engine.idle();
  assert.deepEqual([h.run(a.runId).run.state, h.run(b.runId).run.state], ['holding', 'queued']);
  ctxIn(h, a.runId, 'design').resume();
  await h.engine.idle();
  // A failure hold (then: stop) keeps it too.
  ctxIn(h, a.runId, 'design').fail({ code: 'boom', message: 'it broke' });
  await h.engine.idle();
  assert.deepEqual([h.run(a.runId).run.state, h.run(a.runId).run.holds.map((entry) => entry.kind)], ['holding', ['failure']]);
  assert.equal(h.run(b.runId).run.state, 'queued');

  // A gate held while another step of the run still works: the run counts until that step ends.
  const SIDE_GATE = GATED.replace('pipeline: gated', 'pipeline: sidegate').replace('  after:', '  side:\n    type: agent\n  after:');
  h = setup({ texts: [SIDE_GATE] });
  const s1 = await start(h, 'sidegate', {});
  const s2 = await start(h, 'sidegate', {});
  await h.finish('design', { board: 'b1' });
  ctxIn(h, s1.runId, 'gate').hold(GATE_CARD);
  await h.engine.idle();
  assert.equal(ctxIn(h, s1.runId, 'side').step.state, 'running');
  assert.equal(h.run(s2.runId).run.state, 'queued');
  ctxIn(h, s1.runId, 'side').complete({});
  await h.engine.idle();
  assert.equal(h.run(s2.runId).run.state, 'running');

  // A permanent executor's runs share one session: a gate-only run keeps its slot there.
  const PERMANENT = GATED.replace('pipeline: gated', 'pipeline: perm').replace('    outputs: [{ name: board, type: text }]', '    outputs: [{ name: board, type: text }]\n    executor: { kind: permanent, session: conv-step }');
  h = setup({ texts: [PERMANENT] });
  const p1 = await start(h, 'perm', {});
  const p2 = await start(h, 'perm', {});
  await h.finish('design', { board: 'b1' });
  ctxIn(h, p1.runId, 'gate').hold(GATE_CARD);
  await h.engine.idle();
  assert.deepEqual([h.run(p1.runId).run.state, h.run(p2.runId).run.state], ['holding', 'queued']);
});

test('parallel: a run paused at its gate keeps its slot', async () => {
  // A pause asked while the gate step runs: the run holds on its gate and on the pause.
  const h = setup({ texts: [GATED] });
  const a = await start(h, 'gated', {});
  const b = await start(h, 'gated', {});
  await h.finish('design', { board: 'b1' });
  h.engine.controlRun(a.runId, { action: 'pause', actor: OWNER });
  ctxIn(h, a.runId, 'gate').hold(GATE_CARD);
  await h.engine.idle();
  const paused = h.run(a.runId).run;
  assert.equal(paused.state, 'holding');
  assert.ok(paused.holds.some((entry) => entry.kind === 'paused'), JSON.stringify(paused.holds));
  assert.ok(paused.holds.some((entry) => entry.kind === 'step'), JSON.stringify(paused.holds));
  assert.equal(h.run(b.runId).run.state, 'queued');
});

test('parallel: a run whose side step failed beside a waiting gate keeps its slot', async () => {
  // A side step that failed beside the held gate: its failure hold keeps the slot.
  const SIDE_GATE = GATED.replace('pipeline: gated', 'pipeline: sidegate').replace('  after:', '  side:\n    type: agent\n  after:');
  const h = setup({ texts: [SIDE_GATE] });
  const s1 = await start(h, 'sidegate', {});
  const s2 = await start(h, 'sidegate', {});
  await h.finish('design', { board: 'b1' });
  ctxIn(h, s1.runId, 'gate').hold(GATE_CARD);
  ctxIn(h, s1.runId, 'side').fail({ code: 'boom', message: 'it broke' });
  await h.engine.idle();
  const failed = h.run(s1.runId);
  assert.deepEqual(failed.steps.filter((step) => ['gate', 'side'].includes(step.segment)).map((step) => `${step.segment}:${step.state}`).sort(), ['gate:held', 'side:failed']);
  assert.ok(failed.run.holds.some((entry) => entry.kind === 'failure'), JSON.stringify(failed.run.holds));
  assert.equal(h.run(s2.runId).run.state, 'queued');
});

test('paused: a pause asked while a step runs is pending until the step boundary; unpausing resumes', async () => {
  const h = setup();
  const { runId } = await start(h);
  h.pipelines.update(OWNER, 'chain', { text: CHAIN.replace('run: { max_steps: 1 }', 'run: { max_steps: 1, paused: true }') });
  h.engine.pipelineChanged({ pipelineId: 'ppl_0001', action: 'update' });
  await h.engine.idle();
  let read = h.run(runId).run;
  assert.equal(read.state, 'running');
  assert.deepEqual(read.holds.map((entry) => [entry.kind, entry.pending]), [['pipeline_paused', true]]);
  await h.finish('a', { x: 'ax' });
  read = h.run(runId).run;
  assert.deepEqual({ state: read.state, reason: read.waitReason, pending: read.holds[0].pending }, { state: 'holding', reason: 'the pipeline is paused', pending: false });
  assert.deepEqual(h.states(runId), ['a#1:succeeded', 'side#1:ready', 'b#1:ready']);
  h.pipelines.update(OWNER, 'chain', { text: CHAIN });
  h.engine.pipelineChanged({ pipelineId: 'ppl_0001', action: 'update' });
  await h.engine.idle();
  assert.equal(h.run(runId).run.state, 'running');
  assert.equal(h.ctxOf('side').step.state, 'running');
  // The run's own pause and resume.
  h.engine.controlRun(runId, { action: 'pause', actor: OWNER });
  await h.finish('side', { s: 's' });
  assert.equal(h.run(runId).run.state, 'holding');
  refused(() => h.engine.controlRun(runId, { action: 'pause', actor: OWNER }), PIPELINE_RUN_ERRORS.runState);
  h.engine.controlRun(runId, { action: 'resume', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.ctxOf('b').step.state, 'running');
});

test('a step timeout fails the attempt; cancelling a run stops its step and withdraws its cards', async () => {
  const h = setup({ texts: [TIMED, CHAIN], handlerTypes: ['agent'] });
  const { runId } = await start(h, 'timed', {});
  const step = h.ctxOf('slow').step;
  assert.ok(h.run(runId).steps[0].startedAt);
  await h.tick(4 * 60_000);
  assert.equal(h.run(runId).steps[0].state, 'running');
  await h.tick(2 * 60_000);
  // The handler has onEvent: it is told and decides; here it fails the step.
  const timeout = h.events.find((entry) => entry.event.kind === 'timeout');
  assert.equal(timeout.event.stepId, step.id);
  timeout.ctx.fail({ code: 'timeout', message: 'too slow' });
  await h.engine.idle();
  assert.equal(h.run(runId).run.state, 'holding');
  h.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.run(runId).run.state, 'cancelled');
  assert.deepEqual(h.withdrawn, ['ask_1']);

  const chain = await start(h);
  h.engine.controlRun(chain.runId, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(h.cancelled, [h.run(chain.runId).steps[0].id]);
  assert.equal(h.run(chain.runId).steps[0].state, 'cancelled');
});

test('the bus: session events reach the session\'s steps; a compaction moves them; watches() names the live sessions', async () => {
  const h = setup();
  const { runId } = await start(h);
  h.ctxOf('a').setSession({ conversationId: 'conv-1' });
  assert.equal(h.engine.watches('conv-1'), true);
  assert.equal(h.engine.watches('conv-2'), false);
  h.bus.emit({ kind: 'turn_end', conversationId: 'conv-1', queueMessageId: 'q1', queueMessageIds: ['q1'], status: 'done' });
  await h.engine.idle();
  assert.deepEqual(h.events.map((entry) => [entry.event.kind, entry.event.runId, entry.event.data.queueMessageId]), [['turn_end', runId, 'q1']]);
  h.bus.emit({ kind: 'session_moved', conversationId: 'conv-1', to: 'conv-9' });
  await h.engine.idle();
  assert.equal(h.run(runId).steps[0].conversationId, 'conv-9');
  assert.equal(h.engine.watches('conv-9'), true);
  h.bus.emit({ kind: 'turn_end', conversationId: 'conv-unrelated' });
  await h.engine.idle();
  assert.equal(h.events.length, 2);
  await h.finish('a', { x: 'x' });
  assert.equal(h.engine.watches('conv-9'), false);
});

test('cards: a dismissed card keeps the hold; a cancelled one is raised at the next home', async () => {
  const h = setup();
  const { runId } = await start(h);
  h.ctxOf('a').setSession({ conversationId: 'conv-step' });
  await h.failNow('a');
  assert.equal(h.raised[0].conversationId, 'conv-step');
  h.engine.answerCard({ id: 'ask_1', status: 'dismissed' });
  await h.engine.idle();
  let read = h.run(runId).run;
  assert.deepEqual({ state: read.state, reason: read.waitReason, cardId: read.holds[0].cardId }, { state: 'holding', reason: 'waiting for the owner (card dismissed)', cardId: null });
  // The run view's controls still act.
  h.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
  await h.engine.idle();
  h.ctxOf('a').setSession({ conversationId: 'conv-step' });
  await h.failNow('a');
  assert.equal(h.raised.length, 2);
  h.engine.cardCancelled({ id: 'ask_2', conversationId: 'conv-step' });
  await h.engine.idle();
  assert.equal(h.raised[2].conversationId, 'conv-owner');
  read = h.run(runId).run;
  assert.equal(read.holds[0].cardId, 'ask_3');
});

// Run… by the person in the editor: no session started it.
const BY_HAND = { kind: 'manual', actor: { kind: 'person' } };

test('cards: with no home the card is an Inbox card of no session; the run view answers through it', async () => {
  const h = setup({ texts: [GATED] });
  const { runId } = await start(h, 'gated', {}, BY_HAND);
  await h.finish('design', { board: 'b1' });
  h.ctxOf('gate').hold({ question: 'Approve the board?', options: ['approve', 'redo'], detail: 'board: b1' });
  await h.engine.idle();
  assert.equal(h.raised.length, 1);
  assert.deepEqual({ conversationId: h.raised[0].conversationId, system: h.raised[0].system, question: h.raised[0].question }, { conversationId: null, system: PIPELINE_GATE_SYSTEM, question: 'Approve the board?' });
  let read = h.run(runId).run;
  const hold = read.holds[0];
  assert.equal(hold.cardId, 'ask_1');
  // The full view carries the card's words for the run view.
  assert.deepEqual(hold.ask, { question: 'Approve the board?', detail: 'board: b1', options: ['approve', 'redo'], typed: true });
  refused(() => h.engine.answerHold(runId, hold.id, { choice: 'maybe' }), PIPELINE_RUN_ERRORS.invalid);
  refused(() => h.engine.answerHold(runId, hold.id, {}), PIPELINE_RUN_ERRORS.invalid);
  assert.deepEqual(h.engine.answerHold(runId, hold.id, { choice: 'approve' }), { ok: true, runId, holdId: hold.id });
  await h.engine.idle();
  // Through the card: it is closed in the Inbox too, and the gate got the answer.
  assert.equal(h.cardStatus.get('ask_1').status, 'answered');
  const told = h.events.filter((entry) => entry.event.kind === 'card_answered');
  assert.deepEqual(told.map((entry) => entry.event.data.choice), ['approve']);
  // Until the gate takes it, a second answer is refused.
  refused(() => h.engine.answerHold(runId, hold.id, { choice: 'redo' }), PIPELINE_RUN_ERRORS.holdGone);
  assert.equal(h.run(runId).run.holds[0].ask, undefined);
  h.ctxOf('gate').complete({ choice: 'approve', note: '' });
  await h.engine.idle();
  read = h.run(runId).run;
  assert.deepEqual(read.holds, []);
  refused(() => h.engine.answerHold(runId, hold.id, { choice: 'approve' }), PIPELINE_RUN_ERRORS.holdGone);
});

test('cards: a card answered in the Inbox first refuses the run view\'s answer; a failure is answered as its card', async () => {
  const h = setup();
  const { runId } = await start(h, 'chain', { id: 'one' }, BY_HAND);
  await h.failNow('a');
  assert.equal(h.raised[0].conversationId, null);
  let hold = h.run(runId).run.holds[0];
  assert.deepEqual(hold.ask.options, ['Retry a', 'Stop run']);
  assert.equal(hold.ask.typed, false);
  // A failure takes an option only.
  refused(() => h.engine.answerHold(runId, hold.id, { answer: 'again please' }), PIPELINE_RUN_ERRORS.invalid);
  // Answered in the Inbox: the card store says closed, the run moves on.
  h.cardStatus.set('ask_1', { status: 'answered', choice: 'Retry a' });
  h.engine.answerCard({ id: 'ask_1', status: 'answered', choice: 'Retry a' });
  await h.engine.idle();
  refused(() => h.engine.answerHold(runId, hold.id, { choice: 'Stop run' }), PIPELINE_RUN_ERRORS.holdGone);
  assert.equal(h.ctxOf('a').step.attempt, 2);
  // A dismissed card leaves the hold without one: the run view answers it directly.
  await h.failNow('a');
  h.engine.answerCard({ id: 'ask_2', status: 'dismissed' });
  await h.engine.idle();
  hold = h.run(runId).run.holds[0];
  assert.deepEqual({ cardId: hold.cardId, dismissed: hold.dismissed }, { cardId: null, dismissed: true });
  h.engine.answerHold(runId, hold.id, { choice: 'Stop run' });
  await h.engine.idle();
  assert.deepEqual([h.run(runId).run.state, h.run(runId).run.error?.code], ['failed', 'stopped']);
  refused(() => h.engine.answerHold(runId, hold.id, { choice: 'Stop run' }), PIPELINE_RUN_ERRORS.holdGone);
  refused(() => h.engine.answerHold('run_nope', hold.id, { choice: 'Stop run' }), PIPELINE_RUN_ERRORS.runNotFound);
});

test('cards: a hold left without a card gets one at boot, once', async () => {
  const h = setup();
  const { runId } = await start(h, 'chain', { id: 'one' }, BY_HAND);
  await h.failNow('a');
  // A hold from before Inbox cards: no card, not deferred, not dismissed.
  const holds = h.run(runId).run.holds.map((entry) => ({ ...entry, cardId: null }));
  h.db.prepare('UPDATE pipeline_runs SET hold_json = ? WHERE id = ?').run(JSON.stringify(holds), runId);
  // Beside it, a dismissed one stays without a card.
  const dismissed = { id: 'hd1', kind: 'failure', stepId: holds[0].stepId, cardId: null, dismissed: true, options: holds[0].options, since: holds[0].since };
  h.db.prepare('UPDATE pipeline_runs SET hold_json = ? WHERE id = ?').run(JSON.stringify([...holds, dismissed]), runId);
  const before = h.raised.length;
  for (let boot = 0; boot < 2; boot += 1) {
    h.engine.close();
    h.engine = h.made();
    h.register(h.engine);
    h.engine.recover();
    await h.engine.idle();
  }
  assert.equal(h.raised.length, before + 1);
  assert.equal(h.raised.at(-1).conversationId, null);
  const read = h.run(runId).run;
  assert.deepEqual(read.holds.map((entry) => [entry.id, entry.cardId]), [[holds[0].id, `ask_${before + 1}`], ['hd1', null]]);
});

test('a stall hold entry is kept and shown but does not hold the run', async () => {
  const h = setup();
  const { runId } = await start(h);
  const stall = { id: 'hs1', kind: 'stall', stepId: h.ctxOf('a').step.id, cardId: 'ask_stall', since: '2026-12-17T00:00:00.000Z' };
  // A stale cache: the stored state says holding; recover recomputes it.
  h.db.prepare(`UPDATE pipeline_runs SET hold_json = ?, state = 'holding', wait_reason = 'waiting for the owner' WHERE id = ?`).run(JSON.stringify([stall]), runId);
  h.engine.close();
  const second = h.made();
  h.register(second);
  h.engine = second;
  h.engine.recover();
  await h.engine.idle();
  let read = h.run(runId).run;
  assert.equal(read.state, 'running');
  assert.equal(read.waitReason, null);
  assert.deepEqual(read.holds.map((entry) => entry.kind), ['stall']);

  // Beside a pause, the pause holds the run (at the step boundary) and names the reason;
  // the stall entry ends with its step, and its card is withdrawn.
  h.engine.controlRun(runId, { action: 'pause', actor: OWNER });
  h.restored.find((ctx) => ctx.step.segment === 'a').complete({ x: 'x' });
  await h.engine.idle();
  read = h.run(runId).run;
  assert.equal(read.state, 'holding');
  assert.equal(read.waitReason, 'paused');
  assert.deepEqual(read.holds.map((entry) => entry.kind), ['paused']);
  assert.ok(h.withdrawn.includes('ask_stall'));

  // A stall entry left over for a step that is no longer live never keeps the run open.
  h.engine.controlRun(runId, { action: 'resume', actor: OWNER });
  await h.engine.idle();
  const leftover = { ...stall, id: 'hs2', stepId: h.run(runId).steps[0].id, cardId: 'ask_leftover' };
  h.db.prepare(`UPDATE pipeline_runs SET hold_json = ? WHERE id = ?`).run(JSON.stringify([leftover]), runId);
  await h.finish('side', { s: 's' });
  await h.finish('b', { y: 1 });
  await h.finish('c', { z: 'z' });
  read = h.run(runId).run;
  assert.deepEqual({ state: read.state, holds: read.holds }, { state: 'succeeded', holds: [] });
  assert.ok(h.withdrawn.includes('ask_leftover'));
});

test('restart: running steps are restored, a step without restore gets a free re-attempt, live rows run no end hooks, cards are reconciled', async () => {
  const h = setup({ texts: [CHAIN, TIMED] });
  const { runId } = await start(h);
  h.ctxOf('a').setSession({ conversationId: 'conv-a' });
  await start(h, 'timed', {});
  h.engine.close();

  const second = h.made();
  h.register(second);
  const ended = [];
  second.use({ onStepEnded: (step) => ended.push(step.segment) });
  h.engine = second;
  h.engine.recover();
  await h.engine.idle();
  assert.deepEqual(h.restored.map((ctx) => ctx.step.segment).sort(), ['a', 'slow']);
  assert.equal(h.restored.find((ctx) => ctx.step.segment === 'a').step.conversationId, 'conv-a');
  assert.deepEqual(ended, []);

  // A relay without restore: lost_on_restart, a free re-attempt even with 0 retries.
  const third = h.made();
  const plain = { start(ctx) { h.started.push(ctx); } };
  third.registerHandler('agent', plain);
  h.engine.close();
  h.engine = third;
  h.engine.recover();
  await h.engine.idle();
  const steps = h.run(runId).steps;
  assert.deepEqual(steps.map((step) => `${step.segment}#${step.attempt}:${step.state}`).slice(0, 3), ['a#1:failed', 'side#1:ready', 'a#2:running']);
  assert.equal(steps[0].error.code, 'lost_on_restart');
  assert.equal(h.run(runId).run.state, 'running');

  // A card answered while the relay was down is applied at recover.
  const h2 = setup();
  const run2 = await start(h2);
  await h2.failNow('a');
  h2.engine.close();
  h2.cardStatus.set('ask_1', { status: 'answered', choice: 'Stop run' });
  const back = h2.made();
  h2.register(back);
  h2.engine = back;
  back.recover();
  await back.idle();
  assert.equal(h2.run(run2.runId).run.state, 'failed');
});

test('restart: an ended run and step whose end hooks did not run get them once at recover', async () => {
  const h = setup({ texts: [TIMED], handlerTypes: ['agent'] });
  const { runId } = await start(h, 'timed', {});
  await h.finish('slow');
  assert.equal(h.run(runId).run.state, 'succeeded');
  // The relay went down between the end and its hooks.
  h.db.prepare(`UPDATE pipeline_runs SET settled_at = NULL WHERE id = ?`).run(runId);
  h.db.prepare(`UPDATE pipeline_steps SET settled_at = NULL WHERE run_id = ?`).run(runId);
  h.engine.close();

  const runEnds = [];
  const stepEnds = [];
  const back = () => {
    const engine = h.made();
    h.register(engine);
    engine.use({ onRunEnded: (run) => runEnds.push(run.id), onStepEnded: (step) => stepEnds.push(step.segment) });
    h.engine = engine;
    return engine;
  };
  back().recover();
  await h.engine.idle();
  assert.deepEqual({ runs: runEnds, steps: stepEnds }, { runs: [runId], steps: ['slow'] });
  assert.equal(h.run(runId).run.state, 'succeeded');

  // Settled now: a second restart runs none again.
  h.engine.close();
  back().recover();
  await h.engine.idle();
  assert.deepEqual({ runs: runEnds, steps: stepEnds }, { runs: [runId], steps: ['slow'] });
});

test('hooks: a beforeStart marked last is asked after every other one, and only when they all let the step start', async () => {
  const h = setup();
  const asked = [];
  let capped = true;
  // Used first, but marked last: it stands for a hook that takes a resource.
  h.engine.use({ beforeStart: (step) => { asked.push(`last:${step.segment}`); return null; }, last: true });
  h.engine.use({ beforeStart: (step) => { asked.push(`cap:${step.segment}`); return capped && step.segment === 'a' ? { wait: 'session cap' } : null; } });
  const { runId } = await start(h);
  assert.equal(h.run(runId).steps[0].waitReason, 'session cap');
  assert.ok(asked.includes('cap:a') && !asked.includes('last:a'), 'never asked while another hook holds the step');
  capped = false;
  asked.length = 0;
  h.engine.poke();
  await h.engine.idle();
  assert.equal(h.ctxOf('a').step.state, 'running');
  assert.deepEqual(asked.filter((entry) => entry.endsWith(':a')), ['cap:a', 'last:a']);
});

// A wait on the step's paused project, as pipeline-executors.mjs words it (PIPELINE_PAUSED_WAIT).
const PAUSED_WAIT = { wait: 'project paused: "alpha" is paused, the step starts when the owner resumes it' };

test('hooks: a wait on a paused project takes no max_steps slot; once it lifts, the step is ready again and lines up', async () => {
  const h = setup();
  let paused = true;
  h.engine.use({ beforeStart: (step) => (paused && step.segment === 'a' ? PAUSED_WAIT : null) });
  const { runId } = await start(h);
  assert.deepEqual(h.states(runId), ['a#1:waiting', 'side#1:running'], 'max_steps 1: side takes the slot a does not');
  paused = false;
  h.engine.poke();
  await h.engine.idle();
  assert.deepEqual(h.states(runId), ['a#1:ready', 'side#1:running'], 'a waits for the slot side holds, no longer as paused');
  assert.equal(h.run(runId).steps[0].waitReason, null);
  const told = h.changes.filter((change) => change.segment === 'a' && change.change === 'step_ready');
  assert.deepEqual(told.map((change) => [change.from, change.to, change.level]), [['waiting', 'ready', 'step']], 'an open run view hears of it');
  assert.ok(h.sockets.some((entry) => entry.change === 'step_ready' && entry.segment === 'a' && entry.stepState === 'ready'), 'and its socket');
  await h.finish('side', { s: 's' });
  assert.equal(h.ctxOf('a').step.state, 'running');
});

const TRIO = header('trio', 'run: { max_steps: 1 }', 'segments:', '  a:', '    type: agent', '  b:', '    type: agent', '  c:', '    type: agent');

test('restart: a wait on a paused project still takes no slot after a restart; a pause lifted meanwhile starts one step, the others ready', async () => {
  const h = setup({ texts: [TRIO] });
  let paused = true;
  const hook = { beforeStart: () => (paused ? PAUSED_WAIT : null) };
  h.engine.use(hook);
  const { runId } = await start(h, 'trio', {});
  assert.deepEqual(h.states(runId), ['a#1:waiting', 'b#1:waiting', 'c#1:waiting']);
  h.engine.close();
  paused = false;
  const back = h.made();
  h.register(back);
  back.use(hook);
  h.engine = back;
  back.recover();
  await back.idle();
  assert.deepEqual(h.states(runId), ['a#1:running', 'b#1:ready', 'c#1:ready'], 'max_steps 1 holds across the restart');
});

test('hooks: beforeStart waits, beforeOwnerCard defers the card, onStall fires once, a re-pin leaves a running step on its revision', async () => {
  let activityMs = null;
  const h = setup({ activityOf: () => activityMs });
  let busy = true;
  h.engine.use({ beforeStart: (step) => (busy && step.segment === 'a' ? { wait: 'session cap' } : null) });
  const { runId } = await start(h);
  assert.deepEqual(h.states(runId), ['a#1:waiting', 'side#1:ready']);
  assert.equal(h.run(runId).steps[0].waitReason, 'session cap');
  busy = false;
  h.engine.poke();
  await h.engine.idle();
  assert.equal(h.ctxOf('a').step.state, 'running');

  // A re-pin: new attempts use it, the running step keeps its own.
  h.pipelines.update(OWNER, 'chain', { text: `${CHAIN}\n## a\n\nNew prompt.\n` });
  h.engine.repinRun(runId, 2, { kind: 'agent' });
  assert.equal(h.engine.runRevision(runId).rev, 2);
  assert.equal(h.run(runId).steps[0].rev, 1);

  // Stall: quiet past stallAfterMs, told once; a step with a wait_reason never stalls.
  const stalls = [];
  h.engine.use({ onStall: (step) => stalls.push(step.segment), stallAfterMs: () => 10 * 60_000 });
  await h.tick(11 * 60_000);
  assert.equal(h.engine.checkStalls(), 1);
  assert.equal(h.engine.checkStalls(), 0);
  assert.deepEqual(stalls, ['a']);
  h.ctxOf('a').touch();
  h.ctxOf('a').wait('child run 7 running', { children: true });
  await h.tick(30 * 60_000);
  assert.equal(h.engine.checkStalls(), 0);
  // A waiting-on-children step does not count against the limit: side starts.
  assert.equal(h.ctxOf('side').step.rev, 2);
  h.ctxOf('a').wait(null);
  activityMs = h.clock();
  await h.tick(5 * 60_000);
  assert.equal(h.engine.checkStalls(), 0, 'the session tracker\'s activity counts');

  // beforeOwnerCard defers the card; raiseOwnerCard raises it later.
  h.engine.use({ beforeOwnerCard: () => ({ defer: true, note: 'maintainer looks' }) });
  await h.failNow('side');
  let read = h.run(runId).run;
  assert.equal(h.raised.length, 0);
  assert.deepEqual(read.holds.map((entry) => [entry.kind, entry.cardDeferred]), [['failure', true]]);
  assert.equal(read.state, 'holding');
  h.engine.raiseOwnerCard(runId, null, { note: 'gave up' });
  read = h.run(runId).run;
  assert.equal(read.holds[0].cardId, 'ask_1');
  assert.match(h.raised[0].detail, /gave up/);
});

test('hooks: a beforeOwnerCard note without defer ends a long card detail that stays within 2000 characters', async () => {
  const h = setup();
  const { runId } = await start(h);
  const note = `x${'y'.repeat(38)}z`;
  h.engine.use({ beforeOwnerCard: () => ({ note }) });
  await h.failNow('a', { code: 'boom', message: 'm'.repeat(1990) });
  assert.equal(h.run(runId).run.state, 'holding');
  const { detail } = h.raised[0];
  assert.ok(detail.endsWith(`\n\n${note}`), 'the note is kept whole at the end');
  assert.ok(detail.length <= 2000, `${detail.length} characters`);
  assert.match(detail, /^boom: m+/);
});

test('owner_gate: its hold raises a pipeline_gate card that no beforeOwnerCard hook defers; the answer reaches the step', async () => {
  const h = setup({ texts: [GATED] });
  let asked = 0;
  h.engine.use({ beforeOwnerCard: () => { asked += 1; return { defer: true }; } });
  const { runId } = await start(h, 'gated', {});
  await h.finish('design', { board: 'v1' });
  const gate = h.ctxOf('gate');
  assert.equal(gate.hold({ question: 'Approve the board?', options: ['approve', 'redo'], detail: 'board: v1' }), true);
  await h.engine.idle();
  assert.equal(asked, 0);
  assert.deepEqual({ system: h.raised[0].system, stepId: h.raised[0].stepId, question: h.raised[0].question, options: h.raised[0].options }, {
    system: PIPELINE_GATE_SYSTEM, stepId: gate.step.id, question: 'Approve the board?', options: ['approve', 'redo'],
  });
  assert.deepEqual(h.run(runId).run.holds.map((entry) => [entry.kind, entry.gate, entry.cardId]), [['step', true, 'ask_1']]);
  assert.equal(h.engine.answerCard({ id: 'ask_1', status: 'answered', choice: 'approve', system: PIPELINE_GATE_SYSTEM }), true);
  await h.engine.idle();
  const heard = h.events.at(-1).event;
  assert.deepEqual({ kind: heard.kind, stepId: heard.stepId, choice: heard.data.choice }, { kind: 'card_answered', stepId: gate.step.id, choice: 'approve' });
  gate.resume();
  await h.finish('gate', { choice: 'approve' });
  // Any other hold's card is still the hooks' to defer.
  await h.failNow('after');
  assert.equal(asked, 1);
  assert.equal(h.raised.length, 1);
  assert.deepEqual(h.run(runId).run.holds.map((entry) => [entry.kind, entry.gate ?? null, entry.cardDeferred]), [['failure', null, true]]);
});

test('onResult: a handler takes the checked outputs and decides; a throw or no decision fails the attempt', async () => {
  const h = setup({ handlerTypes: [] });
  const seen = [];
  h.engine.registerHandler('agent', {
    start(ctx) { h.started.push(ctx); },
    onEvent() {},
    cancel() {},
    restore() {},
    onResult(ctx, outputs, { note }) {
      seen.push([outputs.x, note]);
      if (outputs.x === 'bad') ctx.fail({ code: 'check_failed', message: 'the check found 1 problem: too short', findings: ['too short'] });
      else if (outputs.x === 'throw') throw new Error('boom');
      else if (outputs.x === 'pass') return ctx.complete(outputs, { note });
      return 'ignored';
    },
  });
  const { runId } = await start(h);
  const call = (x, note = '') => {
    const ctx = h.ctxOf('a');
    ctx.setSession({ conversationId: 'conv-step' });
    return h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x }, note, caller: { conversationId: 'conv-step' } });
  };
  const retry = async () => {
    h.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
    await h.engine.idle();
  };
  // Outputs that do not fit the ports never reach onResult.
  refused(() => call(5), PIPELINE_RUN_ERRORS.stepOutputs);
  assert.deepEqual(seen, []);
  const bad = call('bad');
  assert.deepEqual({ ok: bad.ok, state: bad.state, attempt: bad.attempt, findings: bad.findings }, { ok: false, state: 'failed', attempt: 1, findings: ['too short'] });
  await h.engine.idle();
  assert.deepEqual(h.run(runId).steps[0].error, { code: 'check_failed', message: 'the check found 1 problem: too short', findings: ['too short'] });
  await retry();
  const thrown = call('throw');
  assert.deepEqual({ ok: thrown.ok, state: thrown.state, attempt: thrown.attempt }, { ok: false, state: 'failed', attempt: 2 });
  await h.engine.idle();
  assert.deepEqual(h.ctxOf('a').step.attempt, 2);
  assert.deepEqual(h.run(runId).steps.find((step) => step.attempt === 2).error, { code: 'handler_error', message: 'boom' });
  await retry();
  assert.equal(call('idle').state, 'failed');
  await h.engine.idle();
  assert.match(h.run(runId).steps.find((step) => step.attempt === 3).error.message, /neither completed nor failed/);
  await retry();
  const pass = call('pass', 'looks right');
  assert.deepEqual({ ok: pass.ok, state: pass.state, attempt: pass.attempt }, { ok: true, state: 'succeeded', attempt: 4 });
  await h.engine.idle();
  assert.deepEqual(seen, [['bad', ''], ['throw', ''], ['idle', ''], ['pass', 'looks right']]);
  assert.deepEqual(h.run(runId).steps.find((step) => step.attempt === 4).outputs, { x: 'pass' });
});

test('beforeResult: a hook fills the checked outputs or refuses them like a port check; the step view shows the refusal', async () => {
  const h = setup();
  const calls = [];
  h.engine.use({
    beforeResult: (step, outputs, { ports, run }) => {
      calls.push({ step: step.id, run: run.id, ports: ports.map((port) => port.name), x: outputs.x });
      if (outputs.x === 'refuse') return { problems: [{ code: 'file_refused', port: 'x', idx: 0, message: 'x: shot.png is outside the step\'s folders' }] };
      return { outputs: { x: `${outputs.x} (filled)` } };
    },
  });
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  // 'this' is this relay, like 'self' and its id.
  const call = (x) => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x }, caller: { relayId: 'this', conversationId: 'conv-step' } });
  refused(() => call(5), PIPELINE_RUN_ERRORS.stepOutputs);
  assert.deepEqual(calls, [], 'a port problem refuses before the hook');
  const error = refused(() => call('refuse'), PIPELINE_RUN_ERRORS.stepOutputs);
  assert.deepEqual({ code: error.details.problems[0].code, refusals: error.details.refusals }, { code: 'file_refused', refusals: 2 });
  const view = h.run(runId).steps[0];
  assert.deepEqual({ state: view.state, problems: view.refusal.problems, count: view.refusal.count }, { state: 'running', problems: ['x: shot.png is outside the step\'s folders'], count: 2 });
  const good = call('shot.png');
  assert.deepEqual({ ok: good.ok, state: good.state }, { ok: true, state: 'succeeded' });
  await h.engine.idle();
  assert.deepEqual(h.run(runId).steps[0].outputs, { x: 'shot.png (filled)' });
  assert.deepEqual(calls.at(-1), { step: ctx.step.id, run: runId, ports: ['x'], x: 'shot.png' });
  assert.deepEqual(['', 'self', 'this', 'relay-a', 'relay-b'].map((relay) => stepRelayId(relay, 'relay-a')), ['', '', '', '', 'relay-b']);
});

test('step_result sent again after a beforeResult fill: the sent outputs answer the same success, other ones are refused', async () => {
  const h = setup();
  h.engine.use({ beforeResult: (step, outputs) => ({ outputs: { x: `${outputs.x} (filled)` } }) });
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const call = (x) => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x }, caller: { conversationId: 'conv-step' } });
  assert.deepEqual({ ok: call('shot.png').ok }, { ok: true });
  await h.engine.idle();
  const again = call('shot.png');
  assert.deepEqual({ ok: again.ok, state: again.state, attempt: again.attempt }, { ok: true, state: 'succeeded', attempt: 1 });
  refused(() => call('other.png'), PIPELINE_RUN_ERRORS.stepNotRunning);
  assert.deepEqual(h.run(runId).steps[0].outputs, { x: 'shot.png (filled)' });
});

test('beforeResult: the ports are checked again on what the hooks filled in; step_result is refused, a completion fails with port_check', async () => {
  const h = setup();
  // The claim fits the port, what the hook measured does not.
  h.engine.use({ beforeResult: (step, outputs) => ({ outputs: { x: outputs.x === 'measured' ? 5 : outputs.x } }) });
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const error = refused(() => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x: 'measured' }, caller: { conversationId: 'conv-step' } }), PIPELINE_RUN_ERRORS.stepOutputs);
  assert.deepEqual(error.details.problems.map((problem) => problem.code), ['port_value']);
  assert.deepEqual({ state: h.run(runId).steps[0].state, count: h.run(runId).steps[0].refusal.count }, { state: 'running', count: 1 });
  const done = ctx.complete({ x: 'measured' });
  assert.deepEqual({ ok: done.ok, state: done.state }, { ok: false, state: 'failed' });
  await h.engine.idle();
  assert.equal(h.run(runId).steps[0].error.code, 'port_check');
  assert.equal(h.run(runId).steps[0].outputs, null);
});

test('step_result sent again after an onResult completion with other outputs: the same success, other ones are refused', async () => {
  const h = setup({ handlerTypes: [] });
  h.engine.registerHandler('agent', {
    start(ctx) { h.started.push(ctx); },
    onEvent() {},
    cancel() {},
    restore() {},
    onResult(ctx, outputs) { ctx.complete({ x: String(outputs.x).trim() }); },
  });
  const { runId } = await start(h);
  const ctx = h.ctxOf('a');
  ctx.setSession({ conversationId: 'conv-step' });
  const call = (x) => h.engine.submitStepResult({ run: runId, step: ctx.step.id, outputs: { x }, caller: { conversationId: 'conv-step' } });
  assert.equal(call('  done  ').state, 'succeeded');
  await h.engine.idle();
  assert.deepEqual(h.run(runId).steps[0].outputs, { x: 'done' });
  const again = call('  done  ');
  assert.deepEqual({ ok: again.ok, state: again.state, attempt: again.attempt }, { ok: true, state: 'succeeded', attempt: 1 });
  // The stored outputs themselves answer the same success, as before.
  assert.equal(call('done').ok, true);
  refused(() => call('  other  '), PIPELINE_RUN_ERRORS.stepNotRunning);
});

test('a call tree holds at most PIPELINE_ENGINE_LIMITS.runTree runs, the shallowest depths first, and says truncated past it', async () => {
  const h = setup();
  const { runId: rootId } = await start(h);
  const root = h.db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(rootId);
  const limit = PIPELINE_ENGINE_LIMITS.runTree;
  const columns = Object.keys(root);
  const insert = h.db.prepare(`INSERT INTO pipeline_runs (${columns.join(', ')}) VALUES (${columns.map((column) => `@${column}`).join(', ')})`);
  const idOf = (n) => `run_tree${String(n).padStart(4, '0')}`;
  const add = (n, depth, parent, createdAt = root.created_at) => insert.run({
    ...root, id: idOf(n), seq: root.seq + n, dedupe_key: null, parent_run_id: parent, parent_step_id: null, root_run_id: rootId, depth, created_at: createdAt,
  });
  // The root and `limit` runs under it: one past the limit. The one past it is
  // the deepest and the oldest, so only an order by depth leaves it out.
  h.db.transaction(() => {
    add(1, 1, rootId);
    add(2, 2, idOf(1));
    add(3, 3, idOf(2), '2026-12-17T07:00:00.000Z');
    for (let n = 4; n <= limit; n += 1) add(n, n % 2 ? 1 : 2, n % 2 ? rootId : idOf(1));
  })();

  const tree = h.engine.runTree(idOf(2));
  assert.equal(tree.rootRunId, rootId, 'a child run shows its root\'s tree');
  assert.equal(tree.runs.length, limit);
  assert.equal(tree.truncated, true);
  assert.equal(tree.runs[0].runId, rootId, 'the root first');
  assert.deepEqual(tree.runs[1], {
    runId: idOf(1), seq: root.seq + 1, pipelineId: root.pipeline_id, pipelineKey: 'chain', state: root.state, parentRunId: rootId, parentStepId: null, depth: 1,
  });
  assert.deepEqual([...new Set(tree.runs.map((run) => run.depth))], [0, 1, 2], 'the cut keeps the shallowest depths');
  assert.equal(tree.runs.some((run) => run.runId === idOf(3)), false, 'the deepest run is the one cut');

  h.db.prepare('DELETE FROM pipeline_runs WHERE id = ?').run(idOf(3));
  const whole = h.engine.runTree(rootId);
  assert.equal(whole.runs.length, limit);
  assert.equal(whole.truncated, false, 'a tree of exactly the limit is whole');
});

test('the sessions a run works in now: on the socket payloads and per session, moved with the step, gone when the run ends', async () => {
  const h = setup();
  const active = createPipelineActiveSessions(h.db);
  const lastOf = (runId) => h.sockets.filter((entry) => entry.runId === runId).at(-1);
  const { runId } = await start(h);
  assert.deepEqual(lastOf(runId).sessions, [], 'a step without a session yet');
  assert.equal(active.bySession().size, 0);

  // A session taken without an edge of its own still reaches the browsers.
  const before = h.sockets.length;
  h.ctxOf('a').setSession({ conversationId: 'conv-1' });
  await h.engine.idle();
  assert.equal(h.sockets.length, before + 1);
  assert.equal(lastOf(runId).change, 'step_session');
  assert.deepEqual(lastOf(runId).sessions, ['conv-1']);
  assert.equal(lastOf(runId).title, '');
  assert.deepEqual(active.bySession().get('conv-1'), [{ pipelineId: h.run(runId).run.pipelineId, pipelineKey: 'chain', title: '', runId, run: 1 }]);
  assert.equal(h.changes.filter((change) => change.change === 'step_session').length, 0, 'no relay event for it');

  // A compaction moves the step to the new session.
  h.bus.emit({ kind: 'session_moved', conversationId: 'conv-1', to: 'conv-9' });
  await h.engine.idle();
  assert.deepEqual(lastOf(runId).sessions, ['conv-9']);
  assert.deepEqual([...active.bySession().keys()], ['conv-9']);
  assert.deepEqual(active.ofRun(runId), ['conv-9']);

  // The step ends: the session works for the run no more; the next step has none yet.
  await h.finish('a', { x: 'x' });
  assert.deepEqual(lastOf(runId).sessions, []);
  assert.equal(active.bySession().size, 0);

  // Another step's session, then the run cancelled: gone with it.
  h.ctxOf('side').setSession({ conversationId: 'conv-2' });
  await h.engine.idle();
  assert.deepEqual([...active.bySession().keys()], ['conv-2']);
  h.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  assert.equal(lastOf(runId).change, 'run_ended');
  assert.deepEqual(lastOf(runId).sessions, []);
  assert.equal(active.bySession().size, 0);
  assert.deepEqual(active.ofRun(runId), []);
});

// -- the owner's card: its texts are cut with a marker, never blindly ---------

const CLIP_MARKER = /…\n\[clipped: \d+ of (\d+) characters shown\]$/;

test('owner card: a detail of exactly 2000 characters is whole; past it, and a question past 500, end with the clip marker', async () => {
  const h = setup({ texts: [GATED] });
  const { runId } = await start(h, 'gated', {});
  await h.finish('design', { board: 'v1' });
  const gate = h.ctxOf('gate');
  const exact = 'd'.repeat(2000);
  assert.equal(gate.hold({ question: `${'q'.repeat(600)}?`, options: ['approve', 'redo'], detail: exact }), true);
  await h.engine.idle();
  const [card] = h.raised;
  assert.equal(card.detail, exact, 'no marker at exactly 2000');
  assert.equal(card.question.length <= 500, true);
  assert.equal(card.question.match(CLIP_MARKER)?.[1], '601');
  assert.ok(card.question.startsWith('q'.repeat(400)));
  assert.equal(h.run(runId).run.holds[0].cardId, 'ask_1');

  // A failure card: the code before a 2000-character message takes it past 2000.
  const failing = setup({ texts: [GATED] });
  await start(failing, 'gated', {});
  await failing.failNow('design', { code: 'boom', message: 'm'.repeat(2000) });
  const failed = failing.raised.at(-1).detail;
  assert.equal(failed.length <= 2000, true);
  assert.equal(failed.match(CLIP_MARKER)?.[1], '2006');
  assert.ok(failed.startsWith(`boom: ${'m'.repeat(1500)}`));
});

test('owner card: a long note after a failure keeps its own marker; the error before it is cut to the room left, and the hold keeps the whole note', async () => {
  const h = setup({ texts: [GATED] });
  const { runId } = await start(h, 'gated', {});
  h.engine.use({ beforeOwnerCard: () => ({ defer: true }) });
  await h.failNow('design', { code: 'boom', message: 'm'.repeat(1900) });
  const note = `The maintainer gave up: ${'n'.repeat(1500)}`;
  h.engine.raiseOwnerCard(runId, null, { note });
  const detail = h.raised.at(-1).detail;
  assert.equal(detail.length <= 2000, true);
  const [error, shownNote] = detail.split('\n\n');
  assert.match(error, CLIP_MARKER);
  assert.ok(error.startsWith('boom: mmm'));
  assert.match(shownNote, CLIP_MARKER);
  assert.ok(shownNote.startsWith('The maintainer gave up: nnn'));
  assert.equal(shownNote.length, 498);
  assert.equal(h.run(runId).run.holds[0].deferNote, note, 'the run view keeps the whole note');
});

test('a pipeline saved before defaults with another filter in a prompt: still saved active, a warning only, and its run starts', async () => {
  const h = setup();
  const text = `${CHAIN}\n## a\n\nCheck {{ inputs.id | upper }} now.\n`;
  const saved = h.pipelines.update(OWNER, 'chain', { text });
  assert.equal(saved.state, 'active');
  assert.deepEqual(saved.problems ?? [], []);
  assert.deepEqual(saved.warnings.map((warning) => warning.code), ['placeholder_syntax']);
  const answer = await start(h);
  assert.equal(answer.state, 'running', JSON.stringify(answer));
  assert.deepEqual(h.states(answer.runId), ['a#1:running', 'side#1:ready']);
  assert.match(h.ctxOf('a').segment.prompt, /Check \{\{ inputs\.id \| upper \}\} now\./);
});
