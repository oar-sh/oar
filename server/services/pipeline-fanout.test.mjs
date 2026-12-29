import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { gatherJoin, itemProgress, progressText } from './pipeline-fanout.mjs';
import { createPipelineResources, pipelineResourceHooks } from './pipeline-resources.mjs';
import { COMPACT_FAILED_ITEMS } from './pipeline-run-view.mjs';

// Engine tests of fan-out and join with fake handlers. The
// owner gate is a fake that holds (ctx.hold); SEGMENTS builds the real one.

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const header = (key, ...body) => ['---', `pipeline: ${key}`, 'version: 1', ...body, '---', ''].join('\n');
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };

const FAN = header('fan',
  'run: { max_steps: 16 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2, max_items: 5 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }], failure: { retries: 1, then: stop } }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
  '  pack: { type: agent, inputs: { outs: collect.outs }, outputs: [{ name: done, type: text }] }',
);

// Two body segments; the second reads the first and split.index (a nested lookup).
const NESTED = header('nested',
  'run: { max_steps: 16 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 4 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
  '  review: { type: agent, inputs: { s: sheet.out, at: split.index }, outputs: [{ name: ok, type: text }], failure: { retries: 0, then: sheet, max_sendbacks: 1 } }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out, oks: review.ok } }',
  '  pack: { type: agent, inputs: { outs: collect.outs }, failure: { retries: 0, then: split } }',
);

// A branch in the body: big is skipped in items whose number is 1 or less.
const BRANCHY = header('branchy',
  'run: { max_steps: 16 }',
  'inputs:',
  '  - { name: nums, type: list, items: { type: number } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.nums }, max_parallel: 8 }',
  '  pick: { type: branch, inputs: { n: split.item }, when: [{ if: "n > 1", then: big }], else: small }',
  '  big: { type: agent, inputs: { n: split.item }, outputs: [{ name: r, type: text }] }',
  '  small: { type: agent, inputs: { n: split.item } }',
  '  both: { type: agent, inputs: { at: split.index }, outputs: [{ name: s, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { bigs: big.r, alls: both.s } }',
);

// A gate in the body and an independent branch, one step slot.
const GATES = header('gates',
  'run: { max_steps: 1 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2 }',
  '  gate: { type: owner_gate, inputs: { ref: split.item }, options: [ok] }',
  '  collect: { type: join, fanout: split, inputs: { choices: gate.choice } }',
  '  other: { type: agent }',
);

// Independent segments and a one-chain pipeline, for max_steps.
const WIDE = header('wide',
  'run: { max_steps: 2 }',
  'segments:',
  '  a: { type: agent }',
  '  b: { type: agent }',
  '  c: { type: agent }',
);
const SIDE = header('side',
  'segments:',
  '  a: { type: agent, outputs: [{ name: x, type: text }] }',
  '  side: { type: agent }',
  '  b: { type: agent, inputs: { x: a.x } }',
);
const ONE_CHAIN = (key, limit) => header(key,
  `run: { max_steps: ${limit} }`,
  'segments:',
  '  a: { type: agent, outputs: [{ name: x, type: text }] }',
  '  b: { type: agent, inputs: { x: a.x }, outputs: [{ name: y, type: text }] }',
  '  c: { type: agent, inputs: { y: b.y } }',
);

function setup(texts) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  for (const text of texts) pipelines.create(OWNER, { text, state: 'active' });
  const raised = [];
  const withdrawn = [];
  const bus = createPipelineEventBus({ now: () => clock, logger: QUIET });
  const timers = { setTimeout: () => ({}), clearTimeout() {}, setInterval: () => null, clearInterval() {} };
  // The socket payloads and the relay-event records the engine sends.
  const emitted = [];
  const changes = [];
  const made = () => createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus,
    emit: (event, payload) => emitted.push({ event, ...payload }),
    onChange: (detail) => changes.push(detail),
    cards: { raise: (card) => { raised.push(card); return `ask_${raised.length}`; }, withdraw: (id) => withdrawn.push(id), status: () => ({ status: 'pending' }) },
    now: () => clock,
    randomId,
    timers,
    logger: QUIET,
  });
  const started = [];
  const restored = [];
  const cancelled = [];
  const agent = {
    start(ctx) { started.push(ctx); },
    cancel(ctx) { cancelled.push(ctx.step.id); },
    restore(ctx) { restored.push(ctx); },
  };
  const gate = {
    start(ctx) { started.push(ctx); ctx.hold({ question: `gate ${ctx.step.itemKey}`, options: ['ok'] }); },
    cancel(ctx) { cancelled.push(ctx.step.id); },
    restore() {},
  };
  const register = (engine) => {
    engine.registerHandler('agent', agent);
    engine.registerHandler('branch', agent);
    engine.registerHandler('owner_gate', gate);
  };
  const h = { db, pipelines, made, register, started, restored, cancelled, raised, withdrawn, emitted, changes };
  h.tick = (ms) => { clock += ms; };
  h.engine = made();
  register(h.engine);
  h.ctxAt = (segment, itemKey = '') => [...started].reverse().find((ctx) => ctx.step.segment === segment && ctx.step.itemKey === itemKey);
  h.finish = async (segment, itemKey, outputs = {}, options = {}) => {
    const ctx = h.ctxAt(segment, itemKey);
    assert.ok(ctx, `no started step ${segment} ${itemKey}`);
    ctx.complete(outputs, options);
    await h.engine.idle();
  };
  h.failNow = async (segment, itemKey) => {
    h.ctxAt(segment, itemKey).fail({ code: 'boom', message: 'it broke' });
    await h.engine.idle();
  };
  h.run = (id) => h.engine.readRun(id);
  h.live = (id) => h.run(id).steps.filter((step) => !step.superseded);
  h.states = (id, filter = () => true) => h.live(id).filter(filter).map((step) => `${step.segment}${step.itemKey ? `[${step.itemKey}]` : ''}#${step.attempt}:${step.state}`);
  h.running = (id) => h.live(id).filter((step) => step.state === 'running' && !step.waitReason).map((step) => `${step.segment}${step.itemKey ? `[${step.itemKey}]` : ''}`);
  h.step = (id, segment, itemKey = '') => [...h.live(id)].reverse().find((step) => step.segment === segment && step.itemKey === itemKey);
  return h;
}

async function start(h, pipeline, inputs = {}) {
  const answer = h.engine.trigger({ pipeline, source: MANUAL, inputs });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  await h.engine.idle();
  return answer.runId;
}

test('pure parts: progress text, and the join collector keeps item order and aligned lists', () => {
  const fanoutStep = { segment: 'split', handler_json: JSON.stringify({ __fanout: { count: 4, dropped: [3] } }) };
  const rows = {
    'a|split#0': { state: 'succeeded', outputs_json: '{"x":"a0"}' },
    'b|split#0': { state: 'succeeded', outputs_json: '{"y":"b0"}' },
    'a|split#1': { state: 'skipped' },
    'b|split#1': { state: 'succeeded', outputs_json: '{"y":"b1"}' },
    'a|split#2': { state: 'succeeded', outputs_json: '{"x":"a2"}' },
    'b|split#2': { state: 'succeeded', outputs_json: '{"y":"b2"}' },
    'a|split#3': { state: 'skipped' },
  };
  const current = (segment, key) => rows[`${segment}|${key}`] || null;
  // Item 1: only one input's source was skipped; it leaves every list. Item 3: dropped and skipped, so dropped only.
  assert.deepEqual(gatherJoin({ fanoutStep, sources: [{ name: 'xs', segment: 'a', port: 'x' }, { name: 'ys', segment: 'b', port: 'y' }], current }), {
    xs: ['a0', 'a2'], ys: ['b0', 'b2'], dropped: [3], skipped: [1],
  });
  const progress = itemProgress({ fanoutStep, body: ['a', 'b'], current });
  assert.deepEqual({ ...progress, inFlight: [...progress.inFlight] }, { count: 4, done: 3, failed: 0, skipped: 0, running: 0, dropped: 1, ended: true, inFlight: [] });
  assert.equal(progressText({ done: 3, count: 10, running: 1, failed: 1, dropped: 0 }), 'items 3/10 done, 1 running, 1 failed');
  // failure.skip: an item whose step failed and was skipped is done, and counted apart.
  rows['b|split#1'] = { state: 'skipped', error_json: JSON.stringify({ code: 'agent_failed', message: 'no', after: 'failure' }) };
  assert.equal(itemProgress({ fanoutStep, body: ['a', 'b'], current }).skipped, 1);
  assert.equal(progressText({ done: 3, count: 10, running: 0, failed: 0, skipped: 2, dropped: 0 }), 'items 3/10 done, 2 skipped after failure');
});

test('max_steps: independent segments run side by side; a third waits for a slot', async () => {
  const h = setup([WIDE, SIDE]);
  const run = await start(h, 'wide');
  assert.deepEqual(h.states(run), ['a#1:running', 'b#1:running', 'c#1:ready']);
  await h.finish('b', '');
  assert.deepEqual(h.states(run), ['a#1:running', 'b#1:succeeded', 'c#1:running']);
  // The default is 4: side runs beside a, b waits for a's output.
  const side = await start(h, 'side');
  assert.deepEqual(h.states(side), ['a#1:running', 'side#1:running']);
});

test('a one-chain pipeline gives the same step sequence at max_steps 4 as at 1', async () => {
  const sequence = async (limit) => {
    const h = setup([ONE_CHAIN('one', limit)]);
    const run = await start(h, 'one');
    const seen = [h.states(run).join(' ')];
    for (const [segment, outputs] of [['a', { x: '1' }], ['b', { y: '2' }], ['c', {}]]) {
      await h.finish(segment, '', outputs);
      seen.push(h.states(run).join(' '));
    }
    assert.equal(h.run(run).run.state, 'succeeded');
    return seen;
  };
  assert.deepEqual(await sequence(4), await sequence(1));
});

test('a resource wait counts against max_steps: two GPU steps leave no slot for a third', async () => {
  const h = setup([WIDE]);
  let gpuBusy = false;
  h.engine.use({
    beforeStart(step) {
      if (step.segment === 'c') return null;
      if (gpuBusy) return { wait: 'waiting for GPU (2nd in line)' };
      gpuBusy = true;
      return null;
    },
  });
  const run = await start(h, 'wide');
  assert.deepEqual(h.states(run), ['a#1:running', 'b#1:waiting', 'c#1:ready']);
  gpuBusy = false;
  await h.finish('a', '');
  assert.deepEqual(h.states(run), ['a#1:succeeded', 'b#1:running', 'c#1:running']);
});

// R3 (chk-scr): a gate, a step behind it, an independent step and three GPU steps.
const GPU_LINE = header('gpuline',
  'run: { max_steps: 4 }',
  'segments:',
  '  p: { type: owner_gate, options: [ok] }',
  '  r1: { type: agent, inputs: { c: p.choice } }',
  '  r2: { type: agent }',
  '  g1: { type: agent }',
  '  g2: { type: agent }',
  '  g3: { type: agent }',
);
const GPU_X = header('gpux', 'segments:', '  gx: { type: agent }');

test('max_steps: a ready step at the limit does not stop the pass; the head GPU waiter behind it gets the GPU once the other run frees it (R3)', async () => {
  const h = setup([GPU_LINE, GPU_X]);
  // One GPU: segments named g* need it; the first to ask while it is free gets it.
  const gpu = { holder: null };
  h.engine.use({
    beforeStart(step) {
      if (!step.segment.startsWith('g')) return null;
      if (gpu.holder === null || gpu.holder === step.id) {
        gpu.holder = step.id;
        return null;
      }
      return { wait: 'waiting for GPU' };
    },
    onStepEnded(step) {
      if (gpu.holder === step.id) gpu.holder = null;
    },
  });
  const other = await start(h, 'gpux');
  assert.equal(h.step(other, 'gx').state, 'running');
  const run = await start(h, 'gpuline');
  // p holds on the owner (no slot); r2 runs; g1..g3 wait for the GPU: 4 of 4 slots.
  assert.deepEqual(['p', 'r2', 'g1', 'g2', 'g3'].map((segment) => `${segment}:${h.step(run, segment).state}`),
    ['p:held', 'r2:running', 'g1:waiting', 'g2:waiting', 'g3:waiting']);
  // The owner answers p: r1 is ready but finds no slot, ahead of the GPU waiters in file order.
  await h.finish('p', '', { choice: 'ok' });
  assert.equal(h.step(run, 'r1').state, 'ready');
  // The other run ends and frees the GPU (the GPU line pokes the engine).
  await h.finish('gx', '');
  h.engine.poke();
  await h.engine.idle();
  assert.equal(h.step(run, 'g1').state, 'running', 'the head waiter took the GPU');
  assert.equal(gpu.holder, h.step(run, 'g1').id);
  assert.deepEqual(['g2', 'g3', 'r1'].map((segment) => h.step(run, segment).state), ['waiting', 'waiting', 'ready']);
  // r2 ends: its slot goes to r1; then each GPU step in turn.
  await h.finish('r2', '');
  assert.equal(h.step(run, 'r1').state, 'running');
  for (const [segment, next] of [['g1', 'g2'], ['g2', 'g3']]) {
    await h.finish(segment, '');
    assert.equal(h.step(run, next).state, 'running', `${next} after ${segment}`);
  }
  await h.finish('g3', '');
  await h.finish('r1', '');
  assert.equal(h.run(run).run.state, 'succeeded');
});

// chk-fan G3: a run that holds only on a step's gate is poked too.
const GPU_GATED = header('gpugated',
  'segments:',
  '  p: { type: owner_gate, options: [ok] }',
  '  g1: { type: agent }',
);

test('poke: a run holding only on a step gate is scheduled too; its GPU waiter takes the GPU the other run freed (chk-fan G3)', async () => {
  const h = setup([GPU_GATED, GPU_X]);
  const gpu = { holder: null };
  h.engine.use({
    beforeStart(step) {
      if (!step.segment.startsWith('g')) return null;
      if (gpu.holder === null || gpu.holder === step.id) {
        gpu.holder = step.id;
        return null;
      }
      return { wait: 'waiting for GPU' };
    },
    onStepEnded(step) {
      if (gpu.holder === step.id) gpu.holder = null;
    },
  });
  const other = await start(h, 'gpux');
  assert.equal(h.step(other, 'gx').state, 'running');
  const run = await start(h, 'gpugated');
  assert.deepEqual(['p', 'g1'].map((segment) => `${segment}:${h.step(run, segment).state}`), ['p:held', 'g1:waiting']);
  assert.equal(h.run(run).run.state, 'holding');
  // The other run frees the GPU; the line pokes the engine while p still holds.
  await h.finish('gx', '');
  h.engine.poke();
  await h.engine.idle();
  assert.equal(h.step(run, 'g1').state, 'running', 'the waiter of the holding run took the GPU');
  assert.equal(gpu.holder, h.step(run, 'g1').id);
  assert.equal(h.step(run, 'p').state, 'held');
  assert.equal(h.run(run).run.state, 'holding');
  await h.finish('g1', '');
  await h.finish('p', '', { choice: 'ok' });
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('the GPU line and the engine: a waiter of a run held only on a step gate is granted the freed GPU; a paused run\'s waiter ahead of it blocks no other run', async () => {
  // One pipeline per run: a second run of the same pipeline would queue behind the first.
  const h = setup([GPU_GATED, GPU_X, header('gpup', 'segments:', '  gp: { type: agent }'), header('gpuy', 'segments:', '  gy: { type: agent }')]);
  // The real line, wired as pipeline-parts wires it: the engine's rule says who may take it.
  const resources = createPipelineResources({
    db: h.db,
    canStart: (runId) => h.engine.startsAllowedFor(runId),
    onFreed: () => h.engine.poke(),
    logger: QUIET,
  });
  h.engine.use(pipelineResourceHooks({ resources, needsOf: (step) => (step.segment.startsWith('g') ? ['gpu'] : []) }));
  const finishIn = async (run, segment, outputs = {}) => {
    const ctx = h.started.find((entry) => entry.step.id === h.step(run, segment).id);
    assert.ok(ctx, `no started step ${segment} in ${run}`);
    ctx.complete(outputs);
    await h.engine.idle();
  };
  const holder = await start(h, 'gpux');
  assert.equal(h.step(holder, 'gx').state, 'running');
  // First in line: a run the owner paused (its starts are blocked).
  const paused = await start(h, 'gpup');
  h.engine.controlRun(paused, { action: 'pause', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.run(paused).run.state, 'holding');
  // Second: a run that holds only on its gate p. Third: a plain running run.
  const gated = await start(h, 'gpugated');
  assert.deepEqual(['p', 'g1'].map((segment) => `${segment}:${h.step(gated, segment).state}`), ['p:held', 'g1:waiting']);
  assert.equal(h.run(gated).run.state, 'holding');
  const plain = await start(h, 'gpuy');
  assert.deepEqual(resources.line().map((entry) => entry.runId), [holder, paused, gated, plain]);

  // The holder ends: the line frees the GPU and pokes the engine. The paused
  // run is passed over; the gate-held run's waiter takes it.
  await finishIn(holder, 'gx');
  assert.equal(h.step(gated, 'g1').state, 'running', 'the waiter of the gate-held run took the GPU');
  assert.equal(h.step(gated, 'p').state, 'held');
  assert.equal(h.run(gated).run.state, 'holding');
  assert.deepEqual(resources.line().filter((entry) => entry.granted).map((entry) => entry.runId), [gated]);
  assert.equal(h.step(paused, 'gp').state, 'waiting');
  assert.equal(h.step(plain, 'gy').state, 'waiting');
  assert.equal(h.run(plain).run.state, 'running');

  // g1 ends: the next run that may start gets it; the paused one still blocks nobody.
  await finishIn(gated, 'g1');
  assert.equal(h.step(plain, 'gy').state, 'running');
  assert.equal(h.step(paused, 'gp').state, 'waiting');
  await finishIn(plain, 'gy');
  assert.equal(h.run(plain).run.state, 'succeeded');
  assert.equal(h.step(paused, 'gp').state, 'waiting', 'nobody takes it while the only waiter is paused');
  assert.deepEqual(resources.line().filter((entry) => entry.granted), []);

  // Resume: the paused run's waiter takes the free GPU; the gate ends its run.
  h.engine.controlRun(paused, { action: 'resume', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.step(paused, 'gp').state, 'running');
  await finishIn(paused, 'gp');
  await finishIn(gated, 'p', { choice: 'ok' });
  assert.deepEqual([holder, paused, gated, plain].map((run) => h.run(run).run.state), ['succeeded', 'succeeded', 'succeeded', 'succeeded']);
  assert.deepEqual(resources.line(), []);
});

test('fan-out: max_parallel items at a time, lower index first; the join collects in item order, not finishing order', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1', 'r2', 'r3'] });
  assert.equal(h.step(run, 'split').state, 'running');
  assert.equal(h.step(run, 'split').waitReason, 'items 0/4 done, 2 running');
  assert.deepEqual(h.running(run), ['sheet[split#0]', 'sheet[split#1]']);
  assert.deepEqual(h.ctxAt('sheet', 'split#1').inputs, { ref: 'r1' });
  // Item 1 ends first; item 2 takes its place.
  await h.finish('sheet', 'split#1', { out: 'o1' });
  assert.deepEqual(h.running(run), ['sheet[split#0]', 'sheet[split#2]']);
  await h.finish('sheet', 'split#2', { out: 'o2' });
  await h.finish('sheet', 'split#3', { out: 'o3' });
  assert.equal(h.step(run, 'split').waitReason, 'items 3/4 done, 1 running');
  assert.equal(h.step(run, 'collect'), undefined);
  await h.finish('sheet', 'split#0', { out: 'o0' });
  assert.deepEqual(h.step(run, 'split').outputs, { count: 4 });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1', 'o2', 'o3'], dropped: [], skipped: [] });
  assert.deepEqual(h.ctxAt('pack').inputs, { outs: ['o0', 'o1', 'o2', 'o3'] });
  await h.finish('pack', '', { done: 'yes' });
  assert.equal(h.run(run).run.state, 'succeeded');
  // The compact view folds the items into counts; the fanout shows its result.
  const compact = h.engine.readRun(run, { view: 'compact' });
  assert.deepEqual(compact.steps.map((step) => step.segment), ['split', 'collect', 'pack']);
  assert.deepEqual(compact.steps[0].result, { count: 4 });
  assert.deepEqual(compact.items, [{ fanout: 'split', segment: 'sheet', items: 4, states: { succeeded: 4 } }]);
});

test('fan-out: the compact view gives a failed item its clipped error beside the counts; the full view is unchanged', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  await h.finish('sheet', 'split#1', { out: 'o1' });
  // failure.retries 1: the second failure holds the item.
  await h.failNow('sheet', 'split#0');
  await h.failNow('sheet', 'split#0');
  const compact = h.engine.readRun(run, { view: 'compact' });
  assert.deepEqual(compact.items, [{
    fanout: 'split', segment: 'sheet', items: 2, states: { failed: 1, succeeded: 1 },
    failed: [{ itemKey: 'split#0', error: { code: 'boom', message: 'it broke' } }],
  }]);
  const full = h.engine.readRun(run);
  assert.equal(full.items, undefined);
  assert.deepEqual(full.steps.filter((step) => step.itemKey).map((step) => `${step.itemKey}#${step.attempt}:${step.state}`), ['split#0#1:failed', 'split#1#1:succeeded', 'split#0#2:failed']);
  assert.deepEqual(full.steps.find((step) => step.itemKey === 'split#0' && step.attempt === 2).error, { code: 'boom', message: 'it broke' });

  // A long message is clipped at COMPACT_ERROR_CHARS (300) in compact, whole in full.
  const g = setup([FAN]);
  const long = await start(g, 'fan', { refs: ['r0', 'r1'] });
  await g.finish('sheet', 'split#0', { out: 'o0' });
  await g.failNow('sheet', 'split#1');
  g.ctxAt('sheet', 'split#1').fail({ code: 'boom', message: 'z'.repeat(400) });
  await g.engine.idle();
  assert.deepEqual(g.engine.readRun(long, { view: 'compact' }).items[0].failed, [
    { itemKey: 'split#1', error: { code: 'boom', message: `${'z'.repeat(300)}… [clipped, 400 chars]` } },
  ]);
  assert.equal(g.step(long, 'sheet', 'split#1').error.message, 'z'.repeat(400));
});

// A wide fan-out whose body fails and holds (WIDE_HOLD) or skips after failure (WIDE_SKIP).
const wideFan = (key, failure) => header(key,
  'run: { max_steps: 16 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 16, max_items: 30 }',
  `  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }], failure: ${failure} }`,
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
);
const WIDE_HOLD = wideFan('wide-hold', '{ retries: 0, then: stop }');
const WIDE_SKIP = wideFan('wide-skip', '{ retries: 0, skip: true }');
const refsOf = (count) => Array.from({ length: count }, (_, index) => `r${index}`);
const boomOf = (index) => ({ itemKey: `split#${index}`, error: { code: 'boom', message: 'it broke' } });

test('fan-out: the compact view lists at most COMPACT_FAILED_ITEMS failed items, then "+N more"; the full view lists all', async () => {
  assert.equal(COMPACT_FAILED_ITEMS, 20);
  const h = setup([WIDE_HOLD]);
  const run = await start(h, 'wide-hold', { refs: refsOf(25) });
  // A failure hold stops new starts, so at most max_parallel items fail
  // through the engine: the 25 items run, then their rows are made failed.
  for (let index = 0; index < 25; index += 1) {
    h.ctxAt('sheet', `split#${index}`).complete({ out: `o${index}` });
    await h.engine.idle();
  }
  h.db.prepare(`UPDATE pipeline_steps SET state = 'failed', outputs_json = NULL, error_json = ? WHERE run_id = ? AND segment = 'sheet'`)
    .run(JSON.stringify({ code: 'boom', message: 'it broke' }), run);
  const [entry] = h.engine.readRun(run, { view: 'compact' }).items;
  assert.deepEqual(entry.states, { failed: 25 });
  assert.deepEqual(entry.failed, [...refsOf(20).map((_, index) => boomOf(index)), '+5 more']);
  const full = h.engine.readRun(run).steps.filter((step) => step.itemKey);
  assert.equal(full.length, 25);
  assert.deepEqual(full.map((step) => step.error), refsOf(25).map(() => ({ code: 'boom', message: 'it broke' })));
  assert.equal(h.engine.readRun(run).items, undefined);

  // Three failed items: all listed, no count.
  const g = setup([WIDE_HOLD]);
  const few = await start(g, 'wide-hold', { refs: refsOf(3) });
  for (let index = 0; index < 3; index += 1) await g.failNow('sheet', `split#${index}`);
  assert.deepEqual(g.engine.readRun(few, { view: 'compact' }).items[0].failed, [boomOf(0), boomOf(1), boomOf(2)]);
});

test('fan-out: the compact view gives an item failure.skip ended as skipped its code and clipped message (skipped)', async () => {
  const h = setup([WIDE_SKIP]);
  const run = await start(h, 'wide-skip', { refs: refsOf(3) });
  await h.finish('sheet', 'split#0', { out: 'o0' });
  await h.failNow('sheet', 'split#1');
  h.ctxAt('sheet', 'split#2').fail({ code: 'boom', message: 'z'.repeat(400) });
  await h.engine.idle();
  const [entry] = h.engine.readRun(run, { view: 'compact' }).items;
  assert.deepEqual(entry, {
    fanout: 'split', segment: 'sheet', items: 3, states: { succeeded: 1, skipped: 2 },
    skipped: [boomOf(1), { itemKey: 'split#2', error: { code: 'boom', message: `${'z'.repeat(300)}… [clipped, 400 chars]` } }],
  });
  assert.equal(h.step(run, 'sheet', 'split#2').error.message, 'z'.repeat(400));

  // More than COMPACT_FAILED_ITEMS skipped items: the first ones, then "+N more".
  const g = setup([WIDE_SKIP]);
  const wide = await start(g, 'wide-skip', { refs: refsOf(22) });
  for (let index = 0; index < 22; index += 1) await g.failNow('sheet', `split#${index}`);
  assert.deepEqual(g.engine.readRun(wide, { view: 'compact' }).items[0].skipped, [...refsOf(20).map((_, index) => boomOf(index)), '+2 more']);
});

test('fan-out: an empty list runs no item and the join gives empty lists; more than max_items fails the fanout', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: [] });
  assert.deepEqual(h.step(run, 'split').outputs, { count: 0 });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: [], dropped: [], skipped: [] });
  assert.deepEqual(h.ctxAt('pack').inputs, { outs: [] });
  await h.finish('pack', '', { done: 'yes' });
  assert.equal(h.run(run).run.state, 'succeeded');
  const many = await start(h, 'fan', { refs: ['1', '2', '3', '4', '5', '6'] });
  const split = h.run(many).steps.find((step) => step.segment === 'split');
  assert.equal(split.state, 'failed');
  assert.equal(split.error.code, 'fanout_too_many');
  assert.equal(h.run(many).run.state, 'holding');
});

test('a nested lookup: a body segment reads another body segment and split.index', async () => {
  const h = setup([NESTED]);
  const run = await start(h, 'nested', { refs: ['a', 'b'] });
  await h.finish('sheet', 'split#1', { out: 's1' });
  assert.deepEqual(h.ctxAt('review', 'split#1').inputs, { s: 's1', at: 1 });
  assert.equal(h.ctxAt('review', 'split#0'), undefined);
});

test('a retry and a send-back inside an item stay in its scope', async () => {
  const h = setup([NESTED]);
  const run = await start(h, 'nested', { refs: ['a', 'b'] });
  await h.finish('sheet', 'split#0', { out: 's0' });
  await h.finish('sheet', 'split#1', { out: 's1' });
  // review of item 0 fails: its failure.then sends back to sheet, in item 0 only.
  await h.failNow('review', 'split#0');
  assert.deepEqual(h.states(run, (step) => step.itemKey === 'split#0'), ['sheet[split#0]#2:running']);
  assert.deepEqual(h.states(run, (step) => step.itemKey === 'split#1'), ['sheet[split#1]#1:succeeded', 'review[split#1]#1:running']);
  assert.deepEqual(h.run(run).run.counters.sendbacks, { 'review|split#0': 1 });
});

test('an item out of retries holds the run with a card naming it: retry this item, then drop another', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1', 'r2'] });
  await h.failNow('sheet', 'split#0');
  assert.equal(h.step(run, 'sheet', 'split#0').attempt, 2);
  await h.failNow('sheet', 'split#0');
  assert.equal(h.run(run).run.state, 'holding');
  const card = h.raised.at(-1);
  assert.match(card.question, /\[split item 1 of 3 \(index 0\)\]$/);
  assert.deepEqual(card.options, ['Retry this item', 'Drop this item and go on', 'Stop run']);
  // While it holds no new step starts; the running item finishes and records.
  await h.finish('sheet', 'split#1', { out: 'o1' });
  assert.equal(h.step(run, 'sheet', 'split#2').state, 'ready');
  assert.equal(h.step(run, 'split').waitReason, 'items 1/3 done, 1 failed');
  // Retry this item: a fresh activation of the failed step only.
  h.engine.controlRun(run, { action: 'retry_item', item: 'split#0', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.run(run).run.state, 'running');
  assert.equal(h.step(run, 'sheet', 'split#0').attempt, 3);
  assert.deepEqual(h.running(run).sort(), ['sheet[split#0]', 'sheet[split#2]']);
  // Item 2 fails twice: drop it from the card.
  await h.failNow('sheet', 'split#2');
  await h.failNow('sheet', 'split#2');
  h.engine.answerCard({ id: `ask_${h.raised.length}`, choice: 'Drop this item and go on', status: 'answered' });
  await h.engine.idle();
  await h.finish('sheet', 'split#0', { out: 'o0' });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1'], dropped: [2], skipped: [] });
  await h.finish('pack', '', { done: 'yes' });
  // The dropped item's failed step does not fail the run.
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('stop from an item\'s card ends the run; cancelling a run cancels every running item step', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  await h.failNow('sheet', 'split#0');
  await h.failNow('sheet', 'split#0');
  h.engine.answerCard({ id: `ask_${h.raised.length}`, choice: 'Stop run', status: 'answered' });
  await h.engine.idle();
  assert.equal(h.run(run).run.state, 'failed');
  assert.equal(h.step(run, 'sheet', 'split#1').state, 'cancelled');

  const other = await start(h, 'fan', { refs: ['r0', 'r1'] });
  h.engine.controlRun(other, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(h.states(other), ['split#1:cancelled', 'sheet[split#0]#1:cancelled', 'sheet[split#1]#1:cancelled']);
});

test('a send-back across the fanout supersedes it and its items and resets their send-back counts', async () => {
  const h = setup([NESTED]);
  const run = await start(h, 'nested', { refs: ['a'] });
  await h.finish('sheet', 'split#0', { out: 's0' });
  await h.failNow('review', 'split#0');
  assert.deepEqual(h.run(run).run.counters.sendbacks, { 'review|split#0': 1 });
  await h.finish('sheet', 'split#0', { out: 's0b' });
  await h.finish('review', 'split#0', { ok: 'y' });
  assert.equal(h.step(run, 'pack').state, 'running');
  // pack fails; failure.then: split sends the whole fan-out back.
  await h.failNow('pack', '');
  assert.deepEqual(h.run(run).run.counters.sendbacks, { 'pack|': 1 });
  const oldSplit = h.run(run).steps.find((step) => step.segment === 'split' && step.attempt === 1);
  assert.equal(oldSplit.superseded, true);
  const items = h.run(run).steps.filter((step) => step.parentStepId === oldSplit.id);
  assert.equal(items.length, 4);
  assert.ok(items.every((step) => step.superseded), JSON.stringify(items.map((step) => [step.segment, step.attempt, step.superseded])));
  assert.deepEqual(h.states(run), ['split#2:running', 'sheet[split#0]#3:running']);
});

test('a join input from a segment skipped in some items: skipped filled, lists aligned', async () => {
  const h = setup([BRANCHY]);
  const run = await start(h, 'branchy', { nums: [5, 0, 7] });
  for (const index of [0, 1, 2]) {
    const key = `split#${index}`;
    await h.finish('pick', key, {}, { route: index === 1 ? 'small' : 'big' });
    await h.finish('both', key, { s: `s${index}` });
    if (index === 1) await h.finish('small', key, {});
    else await h.finish('big', key, { r: `r${index}` });
  }
  assert.equal(h.step(run, 'big', 'split#1').state, 'skipped');
  assert.deepEqual(h.step(run, 'collect').outputs, { bigs: ['r0', 'r2'], alls: ['s0', 's2'], dropped: [], skipped: [1] });
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('a waiting gate takes no step slot: an independent branch runs, and at most max_parallel gate cards show', async () => {
  const h = setup([GATES]);
  const run = await start(h, 'gates', { refs: ['a', 'b', 'c', 'd'] });
  const gates = h.live(run).filter((step) => step.segment === 'gate');
  assert.deepEqual(gates.map((step) => `${step.itemKey}:${step.state}`), ['split#0:held', 'split#1:held', 'split#2:ready', 'split#3:ready']);
  assert.deepEqual(h.raised.map((card) => card.question), ['gate split#0 [split item 1 of 4 (index 0)]', 'gate split#1 [split item 2 of 4 (index 1)]']);
  // The run shows holding (as displayed), yet other got the one slot.
  assert.equal(h.run(run).run.state, 'holding');
  assert.equal(h.step(run, 'other').state, 'running');
});

// Per item a step, then a gate; parallel 1 (the default).
const GATEFAN = header('gatefan',
  'run: { max_steps: 16 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 4 }',
  '  prep: { type: agent, inputs: { ref: split.item }, outputs: [{ name: p, type: text }] }',
  '  gate: { type: owner_gate, inputs: { p: prep.p }, options: [ok] }',
  '  collect: { type: join, fanout: split, inputs: { choices: gate.choice } }',
);

test('parallel: a fanout run frees its slot only once every open item step is a gate hold', async () => {
  const h = setup([GATEFAN]);
  const first = await start(h, 'gatefan', { refs: ['a', 'b'] });
  const second = await start(h, 'gatefan', { refs: ['c'] });
  assert.equal(h.run(second).run.state, 'queued');
  await h.finish('prep', 'split#0', { p: 'p0' });
  assert.deepEqual(h.states(first, (step) => step.segment !== 'split'), ['prep[split#0]#1:succeeded', 'prep[split#1]#1:running', 'gate[split#0]#1:held']);
  // One item at its gate, the other still working: the run keeps its slot.
  assert.equal(h.run(second).run.state, 'queued');
  await h.finish('prep', 'split#1', { p: 'p1' });
  assert.deepEqual(h.states(first, (step) => step.segment === 'gate'), ['gate[split#0]#1:held', 'gate[split#1]#1:held']);
  assert.equal(h.run(second).run.state, 'running');
});

test('restart with several items running: each is re-attached and the fanout\'s progress comes back', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1', 'r2'] });
  await h.finish('sheet', 'split#1', { out: 'o1' });
  h.engine.close();
  const second = h.made();
  h.register(second);
  h.engine = second;
  second.recover();
  await second.idle();
  assert.deepEqual(h.restored.map((ctx) => `${ctx.step.segment}[${ctx.step.itemKey}]`).sort(), ['sheet[split#0]', 'sheet[split#2]']);
  assert.equal(h.step(run, 'split').state, 'running');
  assert.equal(h.step(run, 'split').waitReason, 'items 1/3 done, 2 running');
  h.restored.find((ctx) => ctx.step.itemKey === 'split#0').complete({ out: 'o0' });
  h.restored.find((ctx) => ctx.step.itemKey === 'split#2').complete({ out: 'o2' });
  await second.idle();
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1', 'o2'], dropped: [], skipped: [] });
});

test('drop with a sibling step running, then a restart: the sibling stays cancelled and the drop is kept', async () => {
  const h = setup([NESTED]);
  const run = await start(h, 'nested', { refs: ['a', 'b'] });
  await h.finish('sheet', 'split#0', { out: 's0' });
  h.engine.controlRun(run, { action: 'drop_item', item: 'split#0', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.step(run, 'review', 'split#0').state, 'cancelled');
  assert.ok(h.cancelled.includes(h.step(run, 'review', 'split#0').id));
  h.engine.close();
  const second = h.made();
  h.register(second);
  h.engine = second;
  second.recover();
  await second.idle();
  assert.deepEqual(h.restored.map((ctx) => `${ctx.step.segment}[${ctx.step.itemKey}]`), ['sheet[split#1]']);
  assert.equal(h.step(run, 'review', 'split#0').state, 'cancelled');
  h.restored[0].complete({ out: 's1' });
  await second.idle();
  await h.finish('review', 'split#1', { ok: 'y' });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['s1'], oks: ['y'], dropped: [0], skipped: [] });
});

test('cancel_step on a running fanout cancels its items; a send-back from an item to before the fanout works in the run\'s scope', async () => {
  const h = setup([FAN, NESTED]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  const split = h.run(run).steps.find((step) => step.segment === 'split' && step.attempt === 1);
  assert.equal(split.state, 'failed');
  assert.deepEqual(h.run(run).steps.filter((step) => step.parentStepId === split.id).map((step) => step.state), ['cancelled', 'cancelled']);

  const nested = await start(h, 'nested', { refs: ['a', 'b'] });
  const sheet = h.step(nested, 'sheet', 'split#1');
  h.engine.controlRun(nested, { action: 'send_back', step: sheet.id, segment: 'split', actor: OWNER });
  await h.engine.idle();
  const second = h.step(nested, 'split');
  assert.equal(second.attempt, 2);
  assert.equal(second.itemKey, '');
  assert.equal(second.parentStepId, null);
  assert.ok(h.run(nested).steps.filter((step) => step.itemKey && step.parentStepId !== second.id).every((step) => step.superseded));
});

// The fanout with its own retry, and three items for a pause while items run.
const FAN_RETRY = header('fanr',
  'run: { max_steps: 16 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2, max_items: 5, failure: { retries: 1, then: stop } }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
  '  pack: { type: agent, inputs: { outs: collect.outs }, outputs: [{ name: done, type: text }] }',
);

/** The live item rows under the current fanout step, as segment[item]#attempt:state. */
const itemsOf = (h, run) => {
  const split = h.step(run, 'split');
  return h.live(run).filter((step) => step.parentStepId === split.id).map((step) => `${step.segment}[${step.itemKey}]#${step.attempt}:${step.state}`);
};

test('cancel_step on a running fanout, then the owner\'s Retry: the new attempt starts its items afresh and the run ends', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  await h.finish('sheet', 'split#0', { out: 'old0' });
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  assert.equal(h.run(run).run.state, 'holding');
  // While the run holds, the old items keep their own states.
  assert.deepEqual(h.states(run, (step) => !!step.itemKey), ['sheet[split#0]#1:succeeded', 'sheet[split#1]#1:cancelled']);
  h.engine.controlRun(run, { action: 'retry_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  assert.equal(h.step(run, 'split').attempt, 2);
  // The new attempt supersedes them, the finished one included.
  const old = h.run(run).steps.filter((step) => step.itemKey && step.attempt === 1);
  assert.deepEqual(old.map((step) => [step.state, step.superseded, step.supersededBy]), [['succeeded', true, h.step(run, 'split').id], ['cancelled', true, h.step(run, 'split').id]]);
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running']);
  assert.equal(h.step(run, 'split').waitReason, 'items 0/2 done, 2 running');
  await h.finish('sheet', 'split#1', { out: 'o1' });
  await h.finish('sheet', 'split#0', { out: 'o0' });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1'], dropped: [], skipped: [] });
  await h.finish('pack', '', { done: 'ok' });
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('cancel_step on a fanout with failure.retries 1: the automatic retry starts its items afresh and the run ends', async () => {
  const h = setup([FAN_RETRY]);
  const run = await start(h, 'fanr', { refs: ['r0', 'r1'] });
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  const split = h.step(run, 'split');
  assert.equal(split.attempt, 2);
  assert.equal(split.state, 'running');
  assert.equal(h.run(run).run.state, 'running');
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running']);
  for (const index of [0, 1]) await h.finish('sheet', `split#${index}`, { out: `o${index}` });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1'], dropped: [], skipped: [] });
  await h.finish('pack', '', { done: 'ok' });
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('a cancelled fanout\'s items stay superseded over a restart; the Retry after it and a second restart re-attach only the new items', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  const restart = async () => {
    h.engine.close();
    h.restored.length = 0;
    h.engine = h.made();
    h.register(h.engine);
    h.engine.recover();
    await h.engine.idle();
  };
  await restart();
  assert.equal(h.run(run).run.state, 'holding');
  assert.deepEqual(h.restored, []);
  h.engine.controlRun(run, { action: 'retry_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running']);
  await restart();
  assert.deepEqual(h.restored.map((ctx) => `${ctx.step.segment}[${ctx.step.itemKey}]#${ctx.step.attempt}`).sort(), ['sheet[split#0]#2', 'sheet[split#1]#2']);
  assert.equal(h.step(run, 'split').waitReason, 'items 0/2 done, 2 running');
  for (const ctx of h.restored) ctx.complete({ out: `o${ctx.step.itemKey.slice(-1)}` });
  await h.engine.idle();
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1'], dropped: [], skipped: [] });
});

test('a pause asked while two steps run starts no third one when one ends; it holds once both ended, resume starts it', async () => {
  const h = setup([WIDE]);
  const run = await start(h, 'wide');
  assert.deepEqual(h.states(run), ['a#1:running', 'b#1:running', 'c#1:ready']);
  h.engine.controlRun(run, { action: 'pause', actor: OWNER });
  await h.engine.idle();
  await h.finish('b', '');
  assert.deepEqual(h.states(run), ['a#1:running', 'b#1:succeeded', 'c#1:ready']);
  assert.equal(h.run(run).run.state, 'running');
  await h.finish('a', '');
  assert.deepEqual(h.states(run), ['a#1:succeeded', 'b#1:succeeded', 'c#1:ready']);
  assert.equal(h.run(run).run.state, 'holding');
  h.engine.controlRun(run, { action: 'resume', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(h.states(run), ['a#1:succeeded', 'b#1:succeeded', 'c#1:running']);
});

// The item's step has no retry of its own: one failure holds the run.
const FAN_HOLD = header('fanh',
  'run: { max_steps: 16 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2, max_items: 5 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
  '  pack: { type: agent, inputs: { outs: collect.outs }, outputs: [{ name: done, type: text }] }',
);

/** Fails item 0 (no retry left), so the run holds for it; answers that hold's card id. */
async function holdOnItem(h, run) {
  await h.failNow('sheet', 'split#0');
  const hold = h.run(run).run.holds.find((entry) => entry.kind === 'failure' && entry.itemKey === 'split#0');
  assert.ok(hold, JSON.stringify(h.run(run).run.holds));
  assert.equal(h.run(run).run.state, 'holding');
  return hold.cardId;
}

/** No hold of a superseded row is left, and the item's card was withdrawn. */
function assertItemHoldGone(h, run, cardId) {
  const rows = new Map(h.run(run).steps.map((step) => [step.id, step]));
  assert.deepEqual(h.run(run).run.holds.filter((entry) => rows.get(entry.stepId)?.superseded), []);
  assert.ok(h.withdrawn.includes(cardId), `card ${cardId} not withdrawn: ${JSON.stringify(h.withdrawn)}`);
}

test('an item fails and holds, then cancel_step on the fanout, then Retry: the new items start and the join collects', async () => {
  const h = setup([FAN_HOLD]);
  const run = await start(h, 'fanh', { refs: ['r0', 'r1', 'r2'] });
  const cardId = await holdOnItem(h, run);
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  h.engine.controlRun(run, { action: 'retry_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  assert.equal(h.step(run, 'split').attempt, 2);
  assert.equal(h.step(run, 'split').state, 'running');
  assertItemHoldGone(h, run, cardId);
  assert.deepEqual(h.run(run).run.holds, []);
  assert.equal(h.run(run).run.state, 'running');
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running', 'sheet[split#2]#2:ready']);
  for (const index of [0, 1, 2]) await h.finish('sheet', `split#${index}`, { out: `o${index}` });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1', 'o2'], dropped: [], skipped: [] });
  await h.finish('pack', '', { done: 'ok' });
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('an item fails and holds, then cancel_step on a fanout with failure.retries 1: the new items start and the join collects', async () => {
  const h = setup([FAN_RETRY]);
  const run = await start(h, 'fanr', { refs: ['r0', 'r1', 'r2'] });
  const cardId = await holdOnItem(h, run);
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  assert.equal(h.step(run, 'split').attempt, 2);
  assert.equal(h.step(run, 'split').state, 'running');
  assertItemHoldGone(h, run, cardId);
  assert.deepEqual(h.run(run).run.holds, []);
  assert.equal(h.run(run).run.state, 'running');
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running', 'sheet[split#2]#2:ready']);
  for (const index of [0, 1, 2]) await h.finish('sheet', `split#${index}`, { out: `o${index}` });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1', 'o2'], dropped: [], skipped: [] });
  await h.finish('pack', '', { done: 'ok' });
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('a send-back over a fanout with a held item: the item\'s hold ends with it and the new items start', async () => {
  const h = setup([NESTED]);
  const run = await start(h, 'nested', { refs: ['a', 'b'] });
  const cardId = await holdOnItem(h, run);
  // The owner sends another item's step back to the fanout.
  h.engine.controlRun(run, { action: 'send_back', step: h.step(run, 'sheet', 'split#1').id, segment: 'split', actor: OWNER });
  await h.engine.idle();
  assert.equal(h.step(run, 'split').attempt, 2);
  assertItemHoldGone(h, run, cardId);
  assert.deepEqual(h.run(run).run.holds, []);
  assert.equal(h.run(run).run.state, 'running');
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running']);
  for (const index of [0, 1]) {
    await h.finish('sheet', `split#${index}`, { out: `s${index}` });
    await h.finish('review', `split#${index}`, { ok: 'y' });
  }
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['s0', 's1'], oks: ['y', 'y'], dropped: [], skipped: [] });
});

// b and c both read a; b has no retry, c sends back to a when it fails.
const TWO_READERS = header('readers',
  'segments:',
  '  a: { type: agent, outputs: [{ name: x, type: text }] }',
  '  b: { type: agent, inputs: { x: a.x } }',
  '  c: { type: agent, inputs: { x: a.x }, failure: { retries: 0, then: a } }',
);

test('a plain send-back supersedes a held step: its hold ends with it and the run goes on', async () => {
  const h = setup([TWO_READERS]);
  const run = await start(h, 'readers');
  await h.finish('a', '', { x: '1' });
  assert.deepEqual(h.states(run), ['a#1:succeeded', 'b#1:running', 'c#1:running']);
  await h.failNow('b', '');
  const hold = h.run(run).run.holds.find((entry) => entry.kind === 'failure');
  assert.ok(hold);
  assert.equal(h.run(run).run.state, 'holding');
  await h.failNow('c', '');
  const rows = new Map(h.run(run).steps.map((step) => [step.id, step]));
  assert.equal(rows.get(hold.stepId).superseded, true);
  assert.deepEqual(h.run(run).run.holds, []);
  assert.ok(h.withdrawn.includes(hold.cardId), `card ${hold.cardId} not withdrawn: ${JSON.stringify(h.withdrawn)}`);
  assert.equal(h.run(run).run.state, 'running');
  assert.deepEqual(h.states(run), ['a#2:running']);
  await h.finish('a', '', { x: '2' });
  await h.finish('b', '');
  await h.finish('c', '');
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('an item holds, the relay restarts, then cancel_step and Retry of the fanout: the hold is gone and the new items start', async () => {
  const h = setup([FAN_HOLD]);
  const run = await start(h, 'fanh', { refs: ['r0', 'r1'] });
  const cardId = await holdOnItem(h, run);
  h.engine.close();
  h.tick(10 * 60_000);
  h.restored.length = 0;
  h.engine = h.made();
  h.register(h.engine);
  h.engine.recover();
  await h.engine.idle();
  assert.equal(h.run(run).run.state, 'holding');
  h.tick(60_000);
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  h.engine.controlRun(run, { action: 'retry_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  assert.equal(h.step(run, 'split').attempt, 2);
  assertItemHoldGone(h, run, cardId);
  assert.deepEqual(h.run(run).run.holds, []);
  assert.equal(h.run(run).run.state, 'running');
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running']);
  for (const index of [0, 1]) await h.finish('sheet', `split#${index}`, { out: `o${index}` });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1'], dropped: [], skipped: [] });
});

test('max_steps 16: cancel, Retry, the new items start; a pause while they run starts no further item, resume does', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1', 'r2'] });
  h.engine.controlRun(run, { action: 'cancel_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  h.engine.controlRun(run, { action: 'retry_step', step: h.step(run, 'split').id, actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:running', 'sheet[split#1]#2:running', 'sheet[split#2]#2:ready']);
  h.engine.controlRun(run, { action: 'pause', actor: OWNER });
  await h.engine.idle();
  await h.finish('sheet', 'split#0', { out: 'o0' });
  // max_parallel 2 has a free slot now, but the pending pause holds item 2 back.
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#2:succeeded', 'sheet[split#1]#2:running', 'sheet[split#2]#2:ready']);
  assert.equal(h.run(run).run.state, 'running');
  await h.finish('sheet', 'split#1', { out: 'o1' });
  assert.equal(h.run(run).run.state, 'holding');
  assert.deepEqual(h.running(run), []);
  h.engine.controlRun(run, { action: 'resume', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual(h.running(run), ['sheet[split#2]']);
  await h.finish('sheet', 'split#2', { out: 'o2' });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1', 'o2'], dropped: [], skipped: [] });
});

// More fan-out cases: slots, retries and drops.

// Fewer step slots than items: max_parallel 4 over run.max_steps 2.
const NARROW = header('narrow',
  'run: { max_steps: 2 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 4 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
);

test('item steps count against run.max_steps: two of four items run, each one ending lets the next start', async () => {
  const h = setup([NARROW]);
  const run = await start(h, 'narrow', { refs: ['r0', 'r1', 'r2', 'r3'] });
  // The fanout waits on its items and takes no slot; the two slots go to items 0 and 1.
  assert.deepEqual(h.running(run), ['sheet[split#0]', 'sheet[split#1]']);
  assert.deepEqual(itemsOf(h, run), ['sheet[split#0]#1:running', 'sheet[split#1]#1:running', 'sheet[split#2]#1:ready', 'sheet[split#3]#1:ready']);
  await h.finish('sheet', 'split#1', { out: 'o1' });
  assert.deepEqual(h.running(run), ['sheet[split#0]', 'sheet[split#2]']);
  for (const index of [0, 2]) await h.finish('sheet', `split#${index}`, { out: `o${index}` });
  assert.deepEqual(h.running(run), ['sheet[split#3]']);
  await h.finish('sheet', 'split#3', { out: 'o3' });
  assert.deepEqual(h.step(run, 'collect').outputs, { outs: ['o0', 'o1', 'o2', 'o3'], dropped: [], skipped: [] });
});

// A body segment that also reads a segment of the run's own scope.
const SCOPED = header('scoped',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  brief: { type: agent, outputs: [{ name: text, type: text }] }',
  '  split: { type: fanout, inputs: { items: inputs.refs } }',
  '  sheet: { type: agent, inputs: { ref: split.item, at: split.index, brief: brief.text }, outputs: [{ name: out, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
);

test('scope fallback: an item step reads a run-scope segment through the enclosing scope', async () => {
  const h = setup([SCOPED]);
  const run = await start(h, 'scoped', { refs: ['r0', 'r1'] });
  // The items wait for brief, which runs once in the run's scope.
  assert.equal(h.ctxAt('sheet', 'split#0'), undefined);
  await h.finish('brief', '', { text: 'the brief' });
  assert.deepEqual(h.ctxAt('sheet', 'split#0').inputs, { ref: 'r0', at: 0, brief: 'the brief' });
  assert.deepEqual(h.ctxAt('sheet', 'split#1').inputs, { ref: 'r1', at: 1, brief: 'the brief' });
  assert.equal(h.live(run).filter((step) => step.segment === 'brief').length, 1);
});

test('the socket event and the relay event of an item step carry its item key; the fanout\'s own carry none', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  for (const index of [0, 1]) await h.finish('sheet', `split#${index}`, { out: `o${index}` });
  await h.finish('pack', '', { done: 'yes' });
  const sockets = h.emitted.filter((payload) => payload.runId === run && payload.stepId);
  const sheets = sockets.filter((payload) => payload.segment === 'sheet');
  assert.ok(sheets.length, JSON.stringify(sockets.map((payload) => [payload.segment, payload.change])));
  for (const payload of sheets) assert.match(payload.itemKey, /^split#[01]$/, JSON.stringify(payload));
  for (const payload of sockets.filter((entry) => entry.segment !== 'sheet')) assert.equal(payload.itemKey, '', JSON.stringify(payload));
  const records = h.changes.filter((detail) => detail.runId === run && detail.segment === 'sheet');
  assert.deepEqual([...new Set(records.map((detail) => detail.itemKey))].sort(), ['split#0', 'split#1']);
  assert.ok(h.changes.filter((detail) => detail.runId === run && detail.segment === 'split').every((detail) => detail.itemKey === ''));
});

test('R1: a fanout waiting on its items never stalls; its quiet item steps do', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  const stalls = [];
  h.engine.use({ onStall: (step) => stalls.push(`${step.segment}[${step.itemKey}]`), stallAfterMs: () => 10 * 60_000 });
  h.tick(60 * 60_000);
  h.engine.checkStalls();
  assert.equal(h.step(run, 'split').state, 'running');
  assert.ok(h.step(run, 'split').waitReason);
  assert.deepEqual(stalls.sort(), ['sheet[split#0]', 'sheet[split#1]']);
});

// A two-segment body under max_parallel 2.
const PAIRS = header('pairs',
  'run: { max_steps: 8 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
  '  review: { type: agent, inputs: { s: sheet.out }, outputs: [{ name: ok, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { oks: review.ok } }',
);

test('max_parallel counts items in flight, not steps: with a two-segment body the next item waits for a whole item to end', async () => {
  const h = setup([PAIRS]);
  const run = await start(h, 'pairs', { refs: ['r0', 'r1', 'r2', 'r3'] });
  assert.deepEqual(h.running(run), ['sheet[split#0]', 'sheet[split#1]']);
  // Item 0 is still in flight in its second segment: item 2 does not start.
  await h.finish('sheet', 'split#0', { out: 's0' });
  assert.deepEqual(h.running(run).sort(), ['review[split#0]', 'sheet[split#1]']);
  assert.equal(h.step(run, 'sheet', 'split#2').state, 'ready');
  await h.finish('review', 'split#0', { ok: 'y0' });
  assert.deepEqual(h.running(run).sort(), ['sheet[split#1]', 'sheet[split#2]']);
  for (const index of [1, 2, 3]) {
    await h.finish('sheet', `split#${index}`, { out: `s${index}` });
    await h.finish('review', `split#${index}`, { ok: `y${index}` });
  }
  assert.deepEqual(h.step(run, 'collect').outputs, { oks: ['y0', 'y1', 'y2', 'y3'], dropped: [], skipped: [] });
  assert.equal(h.run(run).run.state, 'succeeded');
});

test('item_dropped names the dropped item: its record and socket event carry split#0, on the fanout step', async () => {
  const h = setup([FAN]);
  const run = await start(h, 'fan', { refs: ['r0', 'r1'] });
  h.engine.controlRun(run, { action: 'drop_item', item: 'split#0', actor: OWNER });
  await h.engine.idle();
  const fanoutId = h.step(run, 'split').id;
  const records = h.changes.filter((detail) => detail.runId === run && detail.change === 'item_dropped');
  assert.deepEqual(records.map((detail) => [detail.stepId, detail.segment, detail.itemKey]), [[fanoutId, 'split', 'split#0']]);
  const sockets = h.emitted.filter((payload) => payload.runId === run && payload.change === 'item_dropped');
  assert.deepEqual(sockets.map((payload) => [payload.stepId, payload.segment, payload.itemKey]), [[fanoutId, 'split', 'split#0']]);
  // The fanout's own events still carry no item key.
  assert.ok(h.changes.filter((detail) => detail.runId === run && detail.segment === 'split' && detail.change !== 'item_dropped').every((detail) => detail.itemKey === ''));
});