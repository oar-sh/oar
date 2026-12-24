import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { REMOTE_RELAY_ACTION_ARGUMENTS, REMOTE_RELAY_ERROR_CODES as CODES, REMOTE_RELAY_LIMITS, validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';
import { agentPrincipal, asPeer, withPrincipal } from './relay-principal-test-harness.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createPipelineTool } from './pipeline-tool.mjs';
import { PEER_HOP_WAIT_MAX_SECONDS, PEER_READ_FIRST_MS, PEER_READ_MAX_MS, RUN_OUTPUTS_MAX_BYTES, createPipelineRunWaiter, runOutcome, unsettledStatus } from './pipeline-run-waiter.mjs';

// run_pipeline's wait_seconds: the run's end, its hold or pause at once, or
// queued / running when the wait runs out; on this relay through the
// engine's changes, on a paired relay a short hop there and reads after it.
// Fake clocks only: no test waits for real time.

const QUIET = { warn() {}, log() {} };
const header = (...body) => ['---', 'pipeline: one', 'version: 1', ...body, '---', ''].join('\n');
const ONE = header(
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a: { type: agent, inputs: { id: inputs.id }, outputs: [{ name: x, type: text }] }',
  'outputs: [{ name: x, type: text, from: a.x }]',
);
const QUEUED = ONE.replace('version: 1', 'version: 1\nrun: { autostart: false }');
const TWO = header(
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a: { type: agent, inputs: { id: inputs.id }, outputs: [{ name: x, type: text }] }',
  '  b: { type: agent, inputs: { x: a.x } }',
);
const FAN = header(
  'run: { max_steps: 8 }',
  'inputs:',
  '  - { name: topics, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.topics }, max_parallel: 4 }',
  '  work: { type: agent, inputs: { topic: split.item }, outputs: [{ name: r, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { rs: work.r } }',
);

function args(action, input = {}) {
  const checked = validateRemoteRelayToolInput({ action, ...input });
  assert.ok(checked.ok, JSON.stringify(checked));
  return checked.args;
}

/** Timers that fire only when the test says so. */
function fakeTimers() {
  const pending = new Map();
  let serial = 0;
  return {
    setTimeout: (fn, ms) => { serial += 1; pending.set(serial, { fn, ms }); return serial; },
    clearTimeout: (handle) => { pending.delete(handle); },
    fire() {
      const due = [...pending.values()];
      pending.clear();
      for (const { fn } of due) fn();
      return due.map(({ ms }) => ms);
    },
    count: () => pending.size,
  };
}

/** One relay whose agent steps the test ends: `steps` holds each started step's ctx. */
function makeRelay() {
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-a', 'conv-a', stamp, stamp);
  const timers = fakeTimers();
  const parts = createPipelineParts({
    db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null,
    requestApproval: async () => ({ approved: true, scope: 'session' }), runWaiterTimers: timers, logger: QUIET,
  });
  const steps = [];
  parts.engine().registerHandler('agent', { start(ctx) { steps.push(ctx); }, onEvent() {}, cancel() {} });
  // A paired relay that calls this one's peer route.
  const peerEntry = { id: 'entry-relay-b', relayId: 'relay-b', name: 'relay-b', permission: 'full', epoch: 0 };
  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    localTarget: async () => ({ name: 'relay-a' }),
    registry: { get: (id) => (id === peerEntry.id ? peerEntry : null), resolve: async () => null, list: async () => [peerEntry] },
    logger: QUIET,
  });
  const peer = (action, sent, { signal } = {}) => tool.peer({
    req: asPeer({ body: { action, args: sent, origin: { relayId: 'relay-b', relayName: 'relay-b', conversationId: 'conv-remote' }, grantLevels: ['run'] }, headers: {} }, peerEntry),
    inbound: { inboundEnabled: () => true },
    signal,
  });
  const call = (action, input = {}, { signal } = {}) => tool.run({
    conversationId: 'conv-a',
    action,
    args: args(action, input),
    req: withPrincipal({ body: {}, headers: {} }, agentPrincipal('conv-a')),
    signal,
  });
  const done = () => {
    parts.close();
    db.close();
  };
  return { db, parts, tool, steps, timers, call, peer, done };
}

async function withPipeline(text, body) {
  const relay = makeRelay();
  try {
    const made = await relay.call('update_pipeline', { create: true, text, state: 'active' });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    await body(relay);
  } finally {
    relay.done();
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Resolves once the relay's handler has started `count` steps.
async function started(relay, count = 1) {
  for (let i = 0; i < 200 && relay.steps.length < count; i += 1) await tick();
  assert.ok(relay.steps.length >= count, `${count} step(s) started`);
  return relay.steps[count - 1];
}

// Resolves once a run_pipeline call waits on its run.
async function waiting(relay) {
  for (let i = 0; i < 200 && !relay.parts.runWaiter().open(); i += 1) await tick();
  assert.equal(relay.parts.runWaiter().open(), 1, 'the call waits');
}

// ─── The outcome and the waiter ────────────────────────────────────────────

test('runOutcome: an ended run answers its status and outputs, a holding one every card, a paused one why; a live one null', () => {
  assert.deepEqual(runOutcome({ run: { state: 'succeeded', outputs: { x: '1' } } }), { status: 'ok', outputs: { x: '1' } });
  // Steps that failed and were skipped (failure.skip): counted, so ok with {} is told apart.
  assert.deepEqual(runOutcome({ run: { state: 'succeeded', outputs: {}, skippedAfterFailure: 2 } }), { status: 'ok', outputs: {}, skippedAfterFailure: 2 });
  assert.deepEqual(runOutcome({ run: { state: 'failed', outputs: null, error: { code: 'e' } } }), { status: 'failed', outputs: {}, error: { code: 'e' } });
  assert.deepEqual(runOutcome({ run: { state: 'cancelled' } }), { status: 'cancelled', outputs: {} });
  assert.deepEqual(runOutcome({ run: { state: 'skipped' } }), { status: 'skipped', outputs: {} });
  for (const state of ['queued', 'running']) assert.equal(runOutcome({ run: { state } }), null);
  const holds = [
    { id: 'h1', kind: 'paused' },
    { id: 'h2', cardId: 'ask-7', kind: 'failure', ask: { question: 'Step a failed. What now?', options: ['Retry a', 'Stop run'] } },
    { id: 'h3', kind: 'step', ask: { question: 'Ship it?', options: [] } },
  ];
  assert.deepEqual(runOutcome({ run: { state: 'holding', holds } }), {
    status: 'held',
    cards: [{ id: 'ask-7', text: 'Step a failed. What now?', options: ['Retry a', 'Stop run'] }, { id: 'h3', text: 'Ship it?' }],
  });
  assert.deepEqual(runOutcome({ run: { state: 'holding', holds: [{ kind: 'paused' }], waitReason: 'paused' } }), { status: 'paused', reason: 'paused' });
  assert.equal(runOutcome(null), null);
  assert.equal(unsettledStatus('queued'), 'queued');
  assert.equal(unsettledStatus('running'), 'running');
});

test('runOutcome: outputs past the cap are left out and say so; a file output is its ref as read_run has it', () => {
  const ref = { relay: 'this', path: '/home/dev/out/report.txt', fileId: 'fil_1' };
  assert.deepEqual(runOutcome({ run: { state: 'succeeded', outputs: { report: ref } } }).outputs, { report: ref });
  const big = runOutcome({ run: { state: 'succeeded', outputs: { x: 'y'.repeat(RUN_OUTPUTS_MAX_BYTES) } } });
  assert.equal(big.status, 'ok');
  assert.equal(big.outputs, null);
  assert.equal(big.outputsOmitted.max, RUN_OUTPUTS_MAX_BYTES);
  assert.ok(big.outputsOmitted.bytes > RUN_OUTPUTS_MAX_BYTES);
  assert.match(big.outputsOmitted.note, /read_run/);
});

test('the waiter answers on its run\'s change, not another\'s; the timeout answers null; nothing stays registered', async () => {
  const timers = fakeTimers();
  const waiter = createPipelineRunWaiter({ timers, logger: QUIET });
  let state = null;
  const pending = waiter.wait({ runId: 'run_1', seconds: 30, settled: () => state });
  assert.equal(waiter.open(), 1);
  assert.equal(timers.count(), 1);
  state = { status: 'ok' };
  waiter.notify({ runId: 'run_2' });
  await tick();
  assert.equal(waiter.open(), 1, 'another run\'s change is not heard');
  waiter.notify({ runId: 'run_1' });
  assert.deepEqual(await pending, { status: 'ok' });
  assert.equal(waiter.open(), 0);
  assert.equal(timers.count(), 0, 'the timer was cleared');

  const timedOut = waiter.wait({ runId: 'run_3', seconds: 5, settled: () => null });
  assert.deepEqual(timers.fire(), [5000]);
  assert.equal(await timedOut, null);
  assert.equal(waiter.open(), 0);

  // Settled at once: no timer at all; an aborted signal or a throwing read: null.
  assert.deepEqual(await waiter.wait({ runId: 'run_4', seconds: 5, settled: () => ({ status: 'held' }) }), { status: 'held' });
  assert.equal(timers.count(), 0);
  const controller = new AbortController();
  const aborted = waiter.wait({ runId: 'run_5', seconds: 5, settled: () => null, signal: controller.signal });
  controller.abort();
  assert.equal(await aborted, null);
  assert.equal(await waiter.wait({ runId: 'run_6', seconds: 5, settled: () => { throw new Error('gone'); } }), null);
  assert.equal(waiter.open(), 0);
  assert.equal(timers.count(), 0);
});

// ─── On this relay ─────────────────────────────────────────────────────────

test('run_pipeline without wait_seconds answers as before: the run, no status', async () => {
  await withPipeline(ONE, async (relay) => {
    const ran = await relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' } });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.deepEqual(Object.keys(ran.body).sort(), ['ok', 'pipeline', 'relay', 'run']);
    assert.equal(relay.parts.runWaiter().open(), 0);
    assert.equal(relay.timers.count(), 0);
  });
});

test('run_pipeline wait_seconds: a run that ends in the wait answers ok with its outputs, as read_run gives them', async () => {
  await withPipeline(ONE, async (relay) => {
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' }, wait_seconds: 30 });
    const step = await started(relay);
    await waiting(relay);
    step.complete({ x: 'done' });
    const ran = await pending;
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'ok');
    assert.deepEqual(ran.body.outputs, { x: 'done' });
    assert.equal(ran.body.run.state, 'succeeded');
    const read = await relay.call('read_run', { run: ran.body.run.id });
    assert.deepEqual(read.body.run.outputs, ran.body.outputs);
    assert.equal(relay.parts.runWaiter().open(), 0);
    assert.equal(relay.timers.count(), 0);
  });
});

test('run_pipeline wait_seconds: a failed step holds the run, answered at once as held with the hold card', async () => {
  await withPipeline(ONE, async (relay) => {
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' }, wait_seconds: 600 });
    const step = await started(relay);
    step.fail({ code: 'broken', message: 'it broke' });
    const ran = await pending;
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'held');
    assert.equal(ran.body.cards.length, 1);
    assert.match(ran.body.cards[0].text, /^Pipeline one, run 1: step a failed/);
    assert.ok(ran.body.cards[0].id);
    assert.ok(ran.body.cards[0].options.includes('Stop run'), JSON.stringify(ran.body.cards));
    assert.equal(ran.body.run.state, 'holding');
    assert.equal(relay.timers.count(), 0, 'not waited out');
    // The same words read_run's hold carries.
    const read = await relay.call('read_run', { run: ran.body.run.id });
    assert.equal(read.body.run.holds.find((entry) => entry.ask).ask.question, ran.body.cards[0].text);
  });
});

test('run_pipeline wait_seconds: a fanout holding on two items lists both cards', async () => {
  await withPipeline(FAN, async (relay) => {
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { topics: ['t1', 't2'] }, wait_seconds: 600 });
    await started(relay, 2);
    relay.steps[0].fail({ code: 'broken', message: 'item one broke' });
    relay.steps[1].fail({ code: 'broken', message: 'item two broke' });
    const ran = await pending;
    assert.equal(ran.body.status, 'held', JSON.stringify(ran.body));
    assert.equal(ran.body.cards.length, 2, JSON.stringify(ran.body.cards));
    assert.match(ran.body.cards[0].text, /split item 1 of 2/);
    assert.match(ran.body.cards[1].text, /split item 2 of 2/);
    assert.notEqual(ran.body.cards[0].id, ran.body.cards[1].id);
  });
});

test('run_pipeline wait_seconds: a run paused at a step boundary answers paused', async () => {
  await withPipeline(TWO, async (relay) => {
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' }, wait_seconds: 600 });
    const step = await started(relay);
    const runId = step.run.id;
    relay.parts.engine().controlRun(runId, { action: 'pause', actor: { kind: 'person' } });
    step.complete({ x: 'half' });
    const ran = await pending;
    assert.equal(ran.body.status, 'paused', JSON.stringify(ran.body));
    assert.equal(ran.body.reason, 'paused');
    assert.equal(ran.body.run.state, 'holding');
  });
});

test('run_pipeline wait_seconds: a run still going when the wait runs out answers running; a cancelled one cancelled', async () => {
  await withPipeline(ONE, async (relay) => {
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' }, wait_seconds: 45 });
    const step = await started(relay);
    await waiting(relay);
    assert.deepEqual(relay.timers.fire(), [45_000]);
    const ran = await pending;
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'running');
    assert.equal(ran.body.run.state, 'running');
    assert.equal('outputs' in ran.body, false);
    assert.equal(relay.parts.runWaiter().open(), 0);
    assert.equal(step.run.id, ran.body.run.id);
  });
});

test('run_pipeline wait_seconds: a run cancelled during the wait answers cancelled at once', async () => {
  await withPipeline(ONE, async (relay) => {
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' }, wait_seconds: 600 });
    const step = await started(relay);
    await waiting(relay);
    relay.parts.engine().controlRun(step.run.id, { action: 'cancel', actor: { kind: 'person' } });
    const ran = await pending;
    assert.equal(ran.body.status, 'cancelled', JSON.stringify(ran.body));
    assert.deepEqual(ran.body.outputs, {});
    assert.equal(ran.body.run.state, 'cancelled');
    assert.equal(relay.timers.count(), 0);
  });
});

test('run_pipeline wait_seconds: a queued run (autostart false) answers queued when the wait runs out', async () => {
  await withPipeline(QUEUED, async (relay) => {
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' }, wait_seconds: 30 });
    await waiting(relay);
    relay.timers.fire();
    const ran = await pending;
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'queued');
    assert.equal(ran.body.run.state, 'queued');
  });
});

test('run_pipeline wait_seconds: the caller hanging up ends the wait', async () => {
  await withPipeline(ONE, async (relay) => {
    const controller = new AbortController();
    const pending = relay.call('run_pipeline', { pipeline: 'one', inputs: { id: 'q' }, wait_seconds: 600 }, { signal: controller.signal });
    await started(relay);
    await waiting(relay);
    controller.abort();
    const ran = await pending;
    assert.equal(ran.body.status, 'running');
    assert.equal(relay.parts.runWaiter().open(), 0);
    assert.equal(relay.timers.count(), 0);
  });
});

// ─── The contract ──────────────────────────────────────────────────────────

test('the contract: run_pipeline takes wait_seconds, cut to the relay\'s longest wait as send\'s; 0 or none is no wait', () => {
  assert.ok(REMOTE_RELAY_ACTION_ARGUMENTS.run_pipeline.includes('wait_seconds'));
  const base = { action: 'run_pipeline', pipeline: 'one' };
  assert.equal(validateRemoteRelayToolInput(base).args.wait_seconds, undefined);
  assert.equal(validateRemoteRelayToolInput({ ...base, wait_seconds: 0 }).args.wait_seconds, undefined);
  assert.equal(validateRemoteRelayToolInput({ ...base, wait_seconds: '45' }).args.wait_seconds, 45);
  assert.equal(validateRemoteRelayToolInput({ ...base, wait_seconds: 12.7 }).args.wait_seconds, 12);
  assert.equal(validateRemoteRelayToolInput({ ...base, wait_seconds: 120 }).ignored, undefined);
  // The relay's setting (600 by default) cuts it and says from what.
  const cut = validateRemoteRelayToolInput({ ...base, wait_seconds: 900 }, { maxWaitSeconds: 600 });
  assert.equal(cut.args.wait_seconds, 600);
  assert.equal(cut.waitLimitedFrom, 900);
  const send = validateRemoteRelayToolInput({ action: 'send', relay: 'r', session: 's', text: 't', wait_seconds: 900 }, { maxWaitSeconds: 600 });
  assert.equal(send.args.wait_seconds, cut.args.wait_seconds, 'the same maximum as send');
  // Without the setting (a worker's check) only the ceiling cuts.
  assert.equal(validateRemoteRelayToolInput({ ...base, wait_seconds: 99999 }).args.wait_seconds, 3600);
  const bad = validateRemoteRelayToolInput({ ...base, wait_seconds: 'soon' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, CODES.invalidInput);
});

// ─── On a paired relay ─────────────────────────────────────────────────────

/**
 * A caller whose paired relay "relay-b" is a script: `answers[action](body)`
 * answers each post. The clock moves by the pauses only.
 */
function pairedCaller(answers) {
  const posts = [];
  let clock = 0;
  const pauses = [];
  const db = new Database(':memory:');
  applySchema(db);
  const stamp = '2026-12-01T10:00:00.000Z';
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('conv-a', 'conv-a', stamp, stamp);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, requestApproval: async () => ({ approved: true, scope: 'session' }), logger: QUIET });
  const entry = { id: 'entry-relay-b', relayId: 'relay-b', name: 'relay-b', permission: 'full', epoch: 0 };
  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    localTarget: async () => ({ name: 'relay-a' }),
    registry: { get: () => entry, resolve: async (query) => (query === 'relay-b' ? { relay: entry } : null), list: async () => [entry] },
    client: {
      request: async (relay, method, path, options) => {
        posts.push({ action: options.body.action, args: options.body.args, timeoutMs: options.timeoutMs, at: clock });
        return answers[options.body.action](options.body.args);
      },
    },
    relayAccess: () => ({ open: true }),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId }),
    now: () => clock,
    pause: async (ms) => { pauses.push(ms); clock += ms; },
    logger: QUIET,
  });
  const call = (input, { signal } = {}) => tool.run({
    conversationId: 'conv-a',
    action: 'run_pipeline',
    args: args('run_pipeline', { relay: 'relay-b', ...input }),
    req: withPrincipal({ body: {}, headers: {} }, agentPrincipal('conv-a')),
    signal,
  });
  const reads = () => posts.filter((entry) => entry.action === 'read_run');
  return { posts, pauses, reads, call, done: () => { parts.close(); db.close(); } };
}

const HEAD = () => ({ ok: true, pipeline: { id: 'pl_b', key: 'one', version: 1, segments: [{ key: 'a', type: 'agent' }] } });
const STARTED = (state = 'running') => () => ({ ok: true, pipeline: { id: 'pl_b', key: 'one' }, run: { id: 'run_b', seq: 1, state }, status: state });
const RUN = (state, more = {}) => ({ ok: true, run: { id: 'run_b', state, holds: [], ...more } });

test('a paired relay: the run starts there with a short hop inside the client\'s timeout; a run that ends in it answers at once', async () => {
  assert.ok(PEER_HOP_WAIT_MAX_SECONDS * 1000 < REMOTE_RELAY_LIMITS.requestTimeoutMs, 'the hop fits the peer request timeout');
  const caller = pairedCaller({
    read_pipeline: HEAD,
    run_pipeline: (sent) => ({ ok: true, pipeline: { id: 'pl_b', key: 'one' }, run: { id: 'run_b', seq: 1, state: 'succeeded' }, status: 'ok', outputs: { x: sent.wait_seconds } }),
  });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 40 });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'ok');
    assert.deepEqual(ran.body.outputs, { x: PEER_HOP_WAIT_MAX_SECONDS });
    assert.equal(ran.body.relay, 'relay-b');
    const post = caller.posts.find((entry) => entry.action === 'run_pipeline');
    assert.equal(post.timeoutMs, undefined, 'the client\'s own timeout');
    assert.equal(caller.reads().length, 0);
    const short = await caller.call({ pipeline: 'one', wait_seconds: 5 });
    assert.deepEqual(short.body.outputs, { x: 5 });
  } finally {
    caller.done();
  }
});

test('a paired relay: start, then reads backing off 2, 4, 8 s until the run ends: ok with its outputs and the run id', async () => {
  const caller = pairedCaller({
    read_pipeline: HEAD,
    run_pipeline: STARTED(),
    read_run: () => (caller.reads().length < 3 ? RUN('running') : RUN('succeeded', { outputs: { x: 'done there' } })),
  });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 600 });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'ok');
    assert.deepEqual(ran.body.outputs, { x: 'done there' });
    assert.equal(ran.body.run.id, 'run_b');
    assert.equal(ran.body.run.state, 'succeeded');
    assert.deepEqual(caller.pauses, [PEER_READ_FIRST_MS, 2 * PEER_READ_FIRST_MS, 4 * PEER_READ_FIRST_MS]);
    assert.ok(caller.reads().every((entry) => entry.args.run === 'run_b' && entry.args.view === 'compact'));
  } finally {
    caller.done();
  }
});

test('a paired relay: a run that holds during the reads answers held with its card (one full read)', async () => {
  const views = [];
  const caller = pairedCaller({
    read_pipeline: HEAD,
    run_pipeline: STARTED(),
    read_run: (sent) => {
      views.push(sent.view || 'full');
      if (views.filter((view) => view === 'compact').length < 2) return RUN('running');
      return RUN('holding', { holds: [{ kind: 'failure', ask: { question: 'Pipeline one, run 1: step a failed (attempt 1). What now?', options: ['Retry a', 'Stop run'] } }] });
    },
  });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 600 });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'held');
    assert.equal(ran.body.cards.length, 1);
    assert.match(ran.body.cards[0].text, /step a failed/);
    assert.equal(ran.body.run.state, 'holding');
    assert.deepEqual(views, ['compact', 'compact', 'full']);
  } finally {
    caller.done();
  }
});

test('a paired relay: a run still going at the deadline answers running with its run id; a 300 s wait is about 30 reads', async () => {
  const caller = pairedCaller({ read_pipeline: HEAD, run_pipeline: STARTED(), read_run: () => RUN('running') });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 300 });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'running');
    assert.equal(ran.body.run.id, 'run_b');
    assert.equal('unreachable' in ran.body, false);
    // 2 + 4 + 8 s, then 10 s each while one more fits in the 300 s.
    assert.equal(caller.reads().length, 31);
    assert.ok(caller.pauses.every((ms) => ms <= PEER_READ_MAX_MS));
    assert.ok(caller.pauses.reduce((sum, ms) => sum + ms, 0) <= 300_000);
  } finally {
    caller.done();
  }
});

test('a paired relay: one read that fails in the middle is tried again; the run\'s end still comes back', async () => {
  let reads = 0;
  const caller = pairedCaller({
    read_pipeline: HEAD,
    run_pipeline: STARTED(),
    read_run: () => {
      reads += 1;
      if (reads === 2) throw Object.assign(new Error('relay-b did not answer'), { code: 'REMOTE_RELAY_TIMEOUT' });
      return reads < 3 ? RUN('running') : RUN('failed', { error: 'step a failed', outputs: {} });
    },
  });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 600 });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'failed');
    assert.equal(ran.body.run.id, 'run_b');
    assert.equal('unreachable' in ran.body, false);
    assert.equal(reads, 3);
  } finally {
    caller.done();
  }
});

test('a paired relay that stops answering: the deadline answers the run as last seen, says so with the run id, never an error', async () => {
  let reads = 0;
  const caller = pairedCaller({
    read_pipeline: HEAD,
    run_pipeline: STARTED('queued'),
    read_run: () => {
      reads += 1;
      if (reads > 2) throw Object.assign(new Error('relay-b went away'), { code: 'REMOTE_RELAY_OFFLINE' });
      return RUN('queued');
    },
  });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 60 });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'queued');
    assert.equal(ran.body.run.id, 'run_b');
    assert.equal(ran.body.unreachable, true);
    assert.match(ran.body.note, /relay-b.*run_b.*REMOTE_RELAY_OFFLINE.*queued/);
    assert.ok(reads > 3, 'failed reads are tried again until the deadline');
  } finally {
    caller.done();
  }
});

test('a paired relay: the caller hanging up stops the reads', async () => {
  const controller = new AbortController();
  const caller = pairedCaller({
    read_pipeline: HEAD,
    run_pipeline: STARTED(),
    read_run: () => {
      if (caller.reads().length === 2) controller.abort();
      return RUN('running');
    },
  });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 600 }, { signal: controller.signal });
    assert.equal(ran.body.status, 'running');
    assert.equal(caller.reads().length, 2);
  } finally {
    caller.done();
  }
});

test('a paired relay that ignores wait_seconds (older OAR) answers as before: no status, no reads', async () => {
  const caller = pairedCaller({
    read_pipeline: HEAD,
    run_pipeline: () => ({ ok: true, pipeline: { id: 'pl_b', key: 'one' }, run: { id: 'run_b', seq: 1, state: 'running' } }),
  });
  try {
    const ran = await caller.call({ pipeline: 'one', wait_seconds: 600 });
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal('status' in ran.body, false);
    assert.equal(caller.reads().length, 0);
  } finally {
    caller.done();
  }
});

test('the home side of the peer route waits a short hop at most, and answers the run\'s end like a local call', async () => {
  await withPipeline(ONE, async (relay) => {
    const real = relay.parts.runWaiter();
    const asked = [];
    relay.parts.runWaiter = () => ({ ...real, wait: (options) => { asked.push(options.seconds); return real.wait(options); } });
    const pending = relay.peer('run_pipeline', { pipeline: 'one', inputs: { id: 'p' }, wait_seconds: 3000 });
    const step = await started(relay);
    step.complete({ x: 'there' });
    const ran = await pending;
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.deepEqual(asked, [PEER_HOP_WAIT_MAX_SECONDS]);
    assert.equal(ran.body.status, 'ok');
    assert.deepEqual(ran.body.outputs, { x: 'there' });
  });
});

test('the home side: a calling relay that hangs up ends the wait; an argument it does not take comes back in ignored', async () => {
  await withPipeline(ONE, async (relay) => {
    const controller = new AbortController();
    const pending = relay.peer('run_pipeline', { pipeline: 'one', inputs: { id: 'p' }, wait_seconds: 10 }, { signal: controller.signal });
    await started(relay);
    await waiting(relay);
    controller.abort();
    const ran = await pending;
    assert.equal(ran.status, 200, JSON.stringify(ran.body));
    assert.equal(ran.body.status, 'running');
    assert.equal(relay.parts.runWaiter().open(), 0);
    assert.equal(relay.timers.count(), 0);
    const listed = await relay.peer('list_pipelines', { someday: true });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.ignored, ['someday']);
  });
});
