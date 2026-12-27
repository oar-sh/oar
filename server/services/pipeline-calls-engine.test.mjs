import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { CALL_ERRORS, CALL_LIMITS } from '../../shared/pipeline-calls.mjs';
import { createPipelineCalls } from './pipeline-calls.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineService } from './pipeline-service.mjs';

// Engine tests of sub-pipelines with the real service, the
// real calls module and fake agent handlers.

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const header = (key, ...body) => ['---', `pipeline: ${key}`, 'version: 1', ...body, '---', ''].join('\n');

// The leaf: one agent step whose result is the pipeline's output.
const KID = (...run) => header('kid', ...run,
  'inputs:',
  '  - { name: topic, type: text }',
  'segments:',
  '  write: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: draft, type: text }] }',
  'outputs: [{ name: draft, type: text, from: write.draft }]',
);
// A caller: one `pipeline` step, its result handed on as the caller's output.
const CALLER = (key, child, ...run) => header(key, ...run,
  'inputs:',
  '  - { name: topic, type: text }',
  'segments:',
  `  call: { type: pipeline, pipeline: ${child}, inputs: { topic: inputs.topic }, failure: { retries: 1, then: stop } }`,
  'outputs: [{ name: draft, type: text, from: call.draft }]',
);
// A fan-out whose body calls the leaf once per item.
const FAN = header('fan',
  'run: { max_steps: 8 }',
  'inputs:',
  '  - { name: topics, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.topics }, max_parallel: 4 }',
  '  call: { type: pipeline, pipeline: kid, inputs: { topic: split.item } }',
  '  collect: { type: join, fanout: split, inputs: { drafts: call.draft } }',
);
// A branch that may skip the segment the pipeline's output reads.
const BRANCHED = header('branched',
  'inputs:',
  '  - { name: n, type: number }',
  'segments:',
  '  pick: { type: branch, inputs: { n: inputs.n }, when: [{ if: "n > 1", then: big }], else: small }',
  '  big: { type: agent, outputs: [{ name: r, type: text }] }',
  '  small: { type: agent }',
  'outputs: [{ name: r, type: text, from: big.r }]',
);

function setup(texts) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const h = { db, raised: [], changes: [], seen: [], cancelled: [] };
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET, onChange: (change) => h.engine?.pipelineChanged(change) });
  for (const text of texts) pipelines.create(OWNER, { text, state: 'active' });
  const bus = createPipelineEventBus({ now: () => clock, logger: QUIET });
  const timers = { setTimeout: () => ({}), clearTimeout() {}, setInterval: () => null, clearInterval() {} };
  const agent = {
    start(ctx) { h.seen.push(ctx); },
    cancel(ctx) { h.cancelled.push(ctx.step.id); },
    restore(ctx) { h.seen.push(ctx); },
  };
  const gate = {
    start(ctx) { h.seen.push(ctx); ctx.hold({ question: 'gate', options: ['ok'] }); },
    cancel() {},
    restore() {},
  };
  // An engine as pipeline-parts makes it: the calls module on its port, the handler and end hook registered.
  h.made = () => {
    let engine = null;
    const calls = createPipelineCalls({ db, engine: () => engine, now: () => clock, logger: QUIET });
    engine = createPipelineEngine({
      db,
      pipelines,
      selfRelayId: 'relay-a',
      bus,
      cards: { raise: (card) => { h.raised.push(card); return `ask_${h.raised.length}`; }, withdraw() {}, status: () => ({ status: 'pending' }) },
      onChange: (detail, options) => {
        h.changes.push(detail);
        calls.onChange(detail, options);
      },
      calls,
      now: () => clock,
      randomId,
      timers,
      logger: QUIET,
    });
    engine.registerHandler('agent', agent);
    engine.registerHandler('branch', agent);
    engine.registerHandler('owner_gate', gate);
    calls.register();
    return engine;
  };
  h.engine = h.made();
  h.pipelines = pipelines;
  h.update = async (key, text) => {
    pipelines.update(OWNER, key, { text });
    await h.engine.idle();
  };
  h.trigger = async (pipeline, inputs = { topic: 'cats' }) => {
    const answer = h.engine.trigger({ pipeline, source: MANUAL, inputs });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    await h.engine.idle();
    return answer.runId;
  };
  h.row = (runId) => db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(runId);
  h.read = (runId) => h.engine.readRun(runId);
  h.run = (runId) => h.read(runId).run;
  h.step = (runId, segment, itemKey = '') => [...h.read(runId).steps].reverse().find((step) => step.segment === segment && step.itemKey === itemKey && !step.superseded);
  h.children = (runId) => h.read(runId).children;
  h.child = (runId) => h.children(runId).at(-1)?.runId;
  h.runsOf = (key) => db.prepare('SELECT r.* FROM pipeline_runs r JOIN pipelines p ON p.id = r.pipeline_id WHERE p.key = ? ORDER BY r.seq').all(key);
  h.finish = async (runId, segment, outputs = {}, options = {}) => {
    const ctx = [...h.seen].reverse().find((entry) => entry.run.id === runId && entry.step.segment === segment);
    assert.ok(ctx, `no started step ${segment} in ${runId}`);
    ctx.complete(outputs, options);
    await h.engine.idle();
  };
  h.failNow = async (runId, segment) => {
    const ctx = [...h.seen].reverse().find((entry) => entry.run.id === runId && entry.step.segment === segment);
    ctx.fail({ code: 'boom', message: 'it broke' });
    await h.engine.idle();
  };
  h.control = async (runId, options) => {
    const answer = h.engine.controlRun(runId, options);
    await h.engine.idle();
    return answer;
  };
  return h;
}

test('three levels run: each child takes its root\'s pins, and the outputs come back up to the root', async () => {
  const h = setup([KID(), CALLER('mid', 'kid'), CALLER('top', 'mid')]);
  const root = await h.trigger('top');
  const pins = JSON.parse(h.row(root).pins_json);
  const kidId = h.pipelines.read('kid').id;
  const midId = h.pipelines.read('mid').id;
  assert.deepEqual(pins, { pins: { [midId]: 1, [kidId]: 1 }, keys: { mid: midId, kid: kidId } });

  const mid = h.child(root);
  const kid = h.child(mid);
  assert.deepEqual([h.row(mid).depth, h.row(kid).depth], [1, 2]);
  assert.deepEqual([h.row(kid).root_run_id, h.row(kid).parent_run_id, h.row(kid).pins_json], [root, mid, null]);
  assert.equal(h.step(root, 'call').waitReason, 'child run 1 running');
  const tree = h.read(kid);
  assert.deepEqual([tree.parent.runId, tree.parent.stepId, tree.root.runId, tree.children], [mid, h.step(mid, 'call').id, root, []]);
  assert.deepEqual(h.read(root).parent, null);
  const compact = h.engine.readRun(mid, { view: 'compact' });
  assert.deepEqual([compact.parent.runId, compact.parent.stepId, compact.root.runId, compact.children.map((entry) => entry.runId)], [root, h.step(root, 'call').id, root, [kid]]);
  assert.deepEqual([h.engine.readRun(root, { view: 'compact' }).parent, h.engine.readRun(root, { view: 'compact' }).children.map((entry) => entry.runId)], [null, [mid]]);

  await h.finish(kid, 'write', { draft: 'purr' });
  assert.deepEqual(h.run(kid).outputs, { draft: 'purr' });
  assert.deepEqual([h.run(mid).state, h.run(mid).outputs], ['succeeded', { draft: 'purr' }]);
  assert.deepEqual([h.run(root).state, h.run(root).outputs], ['succeeded', { draft: 'purr' }]);
  assert.deepEqual(h.step(root, 'call').outputs, { draft: 'purr' });
  // pipeline_changed carries the parent run of a child, and nothing on a root.
  assert.ok(h.changes.some((detail) => detail.runId === kid && detail.parentRun === mid));
  assert.ok(h.changes.filter((detail) => detail.runId === root).every((detail) => !('parentRun' in detail)));
});

test('the run-time guard refuses a fourth level and a cycle at trigger, and leaves no row', async () => {
  const h = setup([KID(), CALLER('top', 'kid')]);
  const root = await h.trigger('top');
  const kid = h.child(root);
  const before = h.runsOf('kid').length;
  const parentStep = h.step(root, 'call').id;
  // A cycle forced past the save check: kid's run calling kid.
  const cycle = h.engine.trigger({ pipeline: 'kid', source: { kind: 'pipeline' }, inputs: { topic: 'x' }, parent: { runId: kid, stepId: parentStep } });
  assert.deepEqual([cycle.ok, cycle.code], [false, CALL_ERRORS.cycle]);
  // A parent at depth 2 makes a fourth level.
  h.db.prepare('UPDATE pipeline_runs SET depth = 2 WHERE id = ?').run(kid);
  const deep = h.engine.trigger({ pipeline: 'top', source: { kind: 'pipeline' }, inputs: { topic: 'x' }, parent: { runId: kid, stepId: parentStep } });
  assert.deepEqual([deep.ok, deep.code], [false, CALL_ERRORS.tooDeep]);
  assert.equal(h.runsOf('kid').length, before);
  assert.equal(h.runsOf('top').length, 1);
});

test('a root whose call tree has a draft waits queued with the reason, and starts once it is active again', async () => {
  const h = setup([KID(), CALLER('mid', 'kid'), CALLER('top', 'mid')]);
  h.pipelines.update(OWNER, 'kid', { state: 'draft' });
  await h.engine.idle();
  assert.equal(h.pipelines.read('top').usable, true);
  const answer = h.engine.trigger({ pipeline: 'top', source: MANUAL, inputs: { topic: 'cats' } });
  await h.engine.idle();
  const root = h.row(answer.runId);
  assert.deepEqual([root.state, root.wait_reason, root.pins_json], ['queued', 'pipeline not usable: mid has problems', null]);

  h.pipelines.update(OWNER, 'kid', { state: 'active' });
  await h.engine.idle();
  assert.equal(h.run(answer.runId).state, 'running');
  assert.ok(h.child(answer.runId));
});

test('a child keeps its pin on retry after the child pipeline got a new revision; a child its owner stopped is a failed attempt (child_stopped)', async () => {
  const h = setup([KID(), CALLER('top', 'kid')]);
  const root = await h.trigger('top');
  const first = h.child(root);
  await h.update('kid', KID('run: { parallel: 2 }'));
  assert.equal(h.pipelines.read('kid').version, 2);
  await h.failNow(first, 'write');
  assert.equal(h.run(first).state, 'holding');
  await h.control(first, { action: 'stop' });
  assert.equal(h.run(first).state, 'failed');
  const call = h.read(root).steps.filter((step) => step.segment === 'call');
  assert.deepEqual(call.map((step) => [step.attempt, step.state]), [[1, 'failed'], [2, 'running']]);
  assert.equal(call[0].error.code, 'child_stopped');
  const second = h.child(root);
  assert.notEqual(second, first);
  assert.equal(h.run(second).rev, 1);
  await h.finish(second, 'write', { draft: 'again' });
  assert.equal(h.run(root).state, 'succeeded');
});

test('a child cancelled by hand is not started again: the step fails without retry and the run holds', async () => {
  const h = setup([KID(), CALLER('top', 'kid')]);
  const root = await h.trigger('top');
  const child = h.child(root);
  await h.control(child, { action: 'cancel', actor: { kind: 'person' } });
  const call = h.read(root).steps.filter((step) => step.segment === 'call');
  assert.deepEqual(call.map((step) => [step.state, step.error?.code]), [['failed', 'child_cancelled']]);
  assert.equal(h.run(root).state, 'holding');
  assert.equal(h.runsOf('kid').length, 1);
});

test('failure.skip: a failed child skips the call and the child stays failed; a child cancelled or stopped by hand holds the run', async () => {
  const SKIPPING = (key, child, inputs, port) => header(key,
    'inputs: [{ name: topic, type: text }]',
    'segments:',
    `  call: { type: pipeline, pipeline: ${child}, inputs: ${inputs}, failure: { skip: true } }`,
    `  after: { type: agent, inputs: { r: call.${port} } }`,
  );
  const h = setup([KID(), BRANCHED, SKIPPING('top', 'branched', '{ n: 1 }', 'r'), SKIPPING('other', 'kid', '{ topic: inputs.topic }', 'draft')]);
  const skipped = await h.trigger('top');
  const child = h.child(skipped);
  await h.finish(child, 'pick', {}, { route: 'small' });
  await h.finish(child, 'small');
  assert.deepEqual([h.run(child).state, h.run(child).error.code], ['failed', 'output_missing'], 'the child keeps its own end');
  const call = h.step(skipped, 'call');
  assert.deepEqual([call.state, call.error.code, call.error.after], ['skipped', 'child_failed', 'failure']);
  assert.deepEqual([h.step(skipped, 'after').state, h.run(skipped).state, h.run(skipped).skippedAfterFailure], ['skipped', 'succeeded', 1]);

  const stopped = await h.trigger('other');
  const kid = h.child(stopped);
  await h.failNow(kid, 'write');
  await h.control(kid, { action: 'stop', actor: OWNER });
  assert.deepEqual([h.step(stopped, 'call').state, h.step(stopped, 'call').error.code], ['failed', 'child_stopped'], 'stopped by its owner: holds');
  assert.equal(h.run(stopped).state, 'holding');
  await h.control(stopped, { action: 'stop', actor: OWNER });

  const cancelled = await h.trigger('other');
  await h.control(h.child(cancelled), { action: 'cancel', actor: { kind: 'agent' } });
  assert.deepEqual([h.step(cancelled, 'call').state, h.step(cancelled, 'call').error.code], ['failed', 'child_cancelled']);
  assert.equal(h.run(cancelled).state, 'holding');
});

test('a paused child stays queued and the parent step shows it; a queued child cancelled by hand fails the step', async () => {
  const h = setup([KID(), CALLER('top', 'kid')]);
  await h.update('kid', KID('run: { paused: true }'));
  const root = await h.trigger('top');
  const child = h.child(root);
  assert.deepEqual([h.run(child).state, h.run(child).waitReason], ['queued', 'child pipeline paused']);
  assert.equal(h.step(root, 'call').waitReason, 'child run 1 queued: child pipeline paused');

  await h.update('kid', KID('run: { paused: false }'));
  assert.equal(h.run(child).state, 'running');
  assert.equal(h.step(root, 'call').waitReason, 'child run 1 running');

  await h.update('kid', KID('run: { paused: true }'));
  await h.control(root, { action: 'cancel_step', step: h.step(root, 'call').id });
  // The cancelled step's running child is cancelled with it.
  assert.equal(h.run(child).state, 'cancelled');
  assert.ok(h.cancelled.includes(h.step(child, 'write').id));
  // The step's retry calls again; that child queues behind the pause and is cancelled by hand.
  const queued = h.child(root);
  assert.notEqual(queued, child);
  assert.equal(h.run(queued).state, 'queued');
  await h.control(queued, { action: 'cancel' });
  assert.equal(h.step(root, 'call').error.code, 'child_cancelled');
  assert.equal(h.run(root).state, 'holding');
});

test('a send-back before a running pipeline step supersedes it and cancels its child; the new attempt calls a new child', async () => {
  const PREPPED = header('top',
    'inputs:',
    '  - { name: topic, type: text }',
    'segments:',
    '  prep: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: topic, type: text }] }',
    '  call: { type: pipeline, pipeline: kid, inputs: { topic: prep.topic } }',
    'outputs: [{ name: draft, type: text, from: call.draft }]',
  );
  const h = setup([KID(), PREPPED]);
  const root = await h.trigger('top');
  await h.finish(root, 'prep', { topic: 'cats' });
  const first = h.child(root);
  assert.equal(h.run(first).state, 'running');
  const write = h.step(first, 'write').id;

  await h.control(root, { action: 'send_back', step: h.step(root, 'call').id, segment: 'prep' });
  // supersede → cancelStep → the pipeline handler's cancel: the child run is cancelled, its step with it.
  const calls = h.read(root).steps.filter((step) => step.segment === 'call');
  assert.deepEqual(calls.map((step) => [step.state, step.superseded]), [['cancelled', true]]);
  assert.equal(h.run(first).state, 'cancelled');
  assert.ok(h.cancelled.includes(write));
  assert.equal(h.runsOf('kid').length, 1);

  await h.finish(root, 'prep', { topic: 'dogs' });
  const second = h.child(root);
  assert.notEqual(second, first);
  assert.deepEqual([h.run(second).state, h.run(second).inputs], ['running', { topic: 'dogs' }]);
  await h.finish(second, 'write', { draft: 'woof' });
  assert.deepEqual([h.run(root).state, h.run(root).outputs], ['succeeded', { draft: 'woof' }]);
});

test('a call is not a trigger: autostart off still starts, queue_cap never refuses, and the child waits under its own parallel', async () => {
  const h = setup([KID('run: { autostart: false, parallel: 1, queue_cap: 1 }'), CALLER('top', 'kid', 'run: { parallel: 3 }')]);
  const roots = [await h.trigger('top'), await h.trigger('top'), await h.trigger('top')];
  const kids = roots.map((root) => h.run(h.child(root)));
  assert.deepEqual(kids.map((run) => run.state), ['running', 'queued', 'queued']);
  assert.deepEqual(kids.map((run) => run.manualStart), [false, false, false]);
  assert.equal(kids[1].waitReason, 'in the queue (1st in line)');
  await h.finish(kids[0].id, 'write', { draft: 'one' });
  assert.equal(h.run(kids[1].id).state, 'running');
  assert.equal(h.run(kids[1].id).rev, 1);
});

test('every end of the parent cancels its child, queued or running; a child\'s end never comes back to it', async () => {
  const h = setup([KID(), CALLER('top', 'kid')]);
  const root = await h.trigger('top');
  const child = h.child(root);
  await h.control(root, { action: 'cancel' });
  assert.deepEqual([h.run(root).state, h.run(child).state], ['cancelled', 'cancelled']);
  assert.ok(h.cancelled.includes(h.step(child, 'write').id));

  await h.update('kid', KID('run: { paused: true }'));
  const second = await h.trigger('top');
  const queued = h.child(second);
  assert.equal(h.run(queued).state, 'queued');
  await h.control(second, { action: 'stop' });
  assert.deepEqual([h.run(second).state, h.run(queued).state], ['failed', 'cancelled']);
  assert.equal(h.runsOf('kid').length, 2);
});

test('a child cancelled by its parent runs its own finally segment; the parent does not wait for it', async () => {
  const TIDY_KID = header('kid', 'finally: tidy',
    'inputs:',
    '  - { name: topic, type: text }',
    'segments:',
    '  write: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: draft, type: text }] }',
    '  tidy: { type: agent, inputs: { topic: inputs.topic, draft: { from: write.draft, required: false } } }',
    'outputs: [{ name: draft, type: text, from: write.draft }]',
  );
  const h = setup([TIDY_KID, CALLER('top', 'kid')]);
  const root = await h.trigger('top');
  const child = h.child(root);
  await h.control(root, { action: 'cancel', actor: OWNER });
  assert.equal(h.run(root).state, 'cancelled');
  assert.equal(h.run(child).state, 'running');
  assert.equal(h.run(child).waitReason, 'cancelled: running finally segment tidy');
  assert.ok(h.cancelled.includes(h.step(child, 'write').id));
  const tidy = [...h.seen].reverse().find((ctx) => ctx.run.id === child && ctx.step.segment === 'tidy');
  assert.deepEqual(tidy.inputs, { topic: 'cats' });

  await h.finish(child, 'tidy');
  assert.equal(h.run(child).state, 'cancelled');
  assert.equal(h.run(child).error.finally.state, 'succeeded');
  assert.equal(h.run(root).state, 'cancelled');
});

test('a hold card of a child step without a session goes up to the root\'s card home', async () => {
  const GATED = header('gated',
    'outputs: []',
    'segments:',
    '  ask: { type: owner_gate, options: [ok] }',
  );
  const CALLS_GATED = header('top', 'segments:', '  call: { type: pipeline, pipeline: gated }');
  const h = setup([GATED, CALLS_GATED]);
  const root = await h.trigger('top', {});
  const child = h.child(root);
  assert.equal(h.run(child).state, 'holding');
  assert.deepEqual(h.raised.map((card) => [card.runId, card.conversationId]), [[child, 'conv-owner']]);
});

test('a required output missing after a branch ends the run failed with its name', async () => {
  const h = setup([BRANCHED]);
  const small = await h.trigger('branched', { n: 1 });
  await h.finish(small, 'pick', {}, { route: 'small' });
  await h.finish(small, 'small');
  assert.deepEqual([h.run(small).state, h.run(small).error.code, h.run(small).error.message], ['failed', 'output_missing', 'output r missing']);
  const big = await h.trigger('branched', { n: 5 });
  await h.finish(big, 'pick', {}, { route: 'big' });
  await h.finish(big, 'big', { r: 'R' });
  assert.deepEqual([h.run(big).state, h.run(big).outputs], ['succeeded', { r: 'R' }]);
});

test('an output behind a branch marked required: false: the branch not taken leaves it out, and the call gets no value instead of failing', async () => {
  const MAYBE = BRANCHED.replace('pipeline: branched', 'pipeline: maybe').replace('from: big.r }]', 'from: big.r, required: false }]');
  const BROKER = header('broker',
    'segments:',
    '  call: { type: pipeline, pipeline: maybe, inputs: { n: 1 } }',
    'outputs: [{ name: r, type: text, from: call.r, required: false }]',
  );
  const h = setup([MAYBE, BROKER]);
  const root = await h.trigger('broker', {});
  const child = h.child(root);
  await h.finish(child, 'pick', {}, { route: 'small' });
  await h.finish(child, 'small');
  assert.deepEqual([h.run(child).state, h.run(child).outputs], ['succeeded', {}]);
  assert.deepEqual([h.step(root, 'call').state, h.step(root, 'call').outputs], ['succeeded', {}]);
  assert.deepEqual([h.run(root).state, h.run(root).outputs], ['succeeded', {}]);
});

test('an output its pipeline port refuses (narrower than the step port) ends the run failed with output_check and no outputs', async () => {
  const NARROW = header('kid',
    'inputs:',
    '  - { name: topic, type: text }',
    'segments:',
    '  write: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: draft, type: text }] }',
    'outputs: [{ name: draft, type: text, constraints: { maxLength: 3 }, from: write.draft }]',
  );
  const h = setup([NARROW]);
  const long = await h.trigger('kid');
  await h.finish(long, 'write', { draft: 'purr' });
  assert.equal(h.step(long, 'write').state, 'succeeded');
  assert.deepEqual([h.run(long).state, h.run(long).error.code], ['failed', 'output_check']);
  assert.match(h.run(long).error.message, /draft/);
  assert.equal(h.row(long).outputs_json, null);
  const fits = await h.trigger('kid');
  await h.finish(fits, 'write', { draft: 'mew' });
  assert.deepEqual([h.run(fits).state, h.run(fits).outputs], ['succeeded', { draft: 'mew' }]);
});

test('the tree limit reached across two levels: the middle run\'s call is refused CALL_TREE_FULL and starts no grandchild', async () => {
  const h = setup([KID(), CALLER('mid', 'kid', 'run: { paused: true }'), CALLER('top', 'mid')]);
  const root = await h.trigger('top');
  const mid = h.child(root);
  assert.equal(h.run(mid).state, 'queued');
  // The root's tree filled up to the limit with ended runs: the root and mid count, so CALL_LIMITS.treeRuns - 2 more.
  const columns = h.db.prepare('PRAGMA table_info(pipeline_runs)').all().map((column) => column.name)
    .filter((name) => !['id', 'seq', 'state', 'dedupe_key'].includes(name));
  const fill = h.db.prepare(`INSERT INTO pipeline_runs (id, seq, state, ${columns.join(', ')}) SELECT ?, ?, 'cancelled', ${columns.join(', ')} FROM pipeline_runs WHERE id = ?`);
  h.db.transaction(() => {
    for (let n = 0; n < CALL_LIMITS.treeRuns - 2; n += 1) fill.run(`run_fill${n}`, 100000 + n, mid);
  })();
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pipeline_runs WHERE root_run_id = ?').get(root).n + 1, CALL_LIMITS.treeRuns);
  await h.update('mid', CALLER('mid', 'kid'));
  assert.equal(h.run(mid).state, 'holding');
  const call = h.read(mid).steps.filter((step) => step.segment === 'call');
  assert.deepEqual(call.map((step) => [step.state, step.error?.code]), [['failed', CALL_ERRORS.treeFull]]);
  assert.equal(h.runsOf('kid').length, 0);
});

test('a restart with a parent waiting on a running child picks both up, and the child\'s end still reaches the parent', async () => {
  const h = setup([KID(), CALLER('top', 'kid')]);
  const root = await h.trigger('top');
  const child = h.child(root);
  h.engine.close();
  h.seen.length = 0;
  h.engine = h.made();
  h.engine.recover();
  await h.engine.idle();
  assert.equal(h.step(root, 'call').waitReason, 'child run 1 running');
  assert.equal(h.runsOf('kid').length, 1);
  await h.finish(child, 'write', { draft: 'after restart' });
  assert.deepEqual([h.run(root).state, h.run(root).outputs], ['succeeded', { draft: 'after restart' }]);
});

test('a fan-out calls the child once per item and joins their outputs', async () => {
  // Both children run at once (a child waits under its own parallel), so they can end out of order.
  const h = setup([KID('run: { parallel: 2 }'), FAN]);
  const root = await h.trigger('fan', { topics: ['a', 'b'] });
  const kids = h.children(root);
  assert.equal(kids.length, 2);
  assert.deepEqual(kids.map((kid) => h.read(kid.runId).run.inputs), [{ topic: 'a' }, { topic: 'b' }]);
  await h.finish(kids[1].runId, 'write', { draft: 'B' });
  await h.finish(kids[0].runId, 'write', { draft: 'A' });
  assert.equal(h.run(root).state, 'succeeded');
  assert.deepEqual(h.step(root, 'collect').outputs, { drafts: ['A', 'B'], dropped: [], skipped: [] });
});

// Two builders make a run's link ({ runId, seq, pipelineId, pipelineKey, state }): the calls
// module's for read_run's parent, root and children, the engine's for the run viewer's routes.
test('a run\'s link is the same from the calls tree (parent, root, children) and from the engine (runRef, runTree)', async () => {
  const h = setup([KID(), CALLER('mid', 'kid'), CALLER('top', 'mid')]);
  const root = await h.trigger('top');
  const mid = h.child(root);
  const kid = h.child(mid);
  const check = () => {
    const { stepId, ...parent } = h.read(kid).parent;
    assert.equal(stepId, h.step(mid, 'call').id);
    assert.deepEqual(parent, h.engine.runRef(mid));
    assert.deepEqual(h.read(kid).root, h.engine.runRef(root));
    assert.deepEqual(h.read(mid).children.map(({ stepId: _step, ...link }) => link), [h.engine.runRef(kid)]);
    const tree = h.engine.runTree(kid).runs.map(({ parentRunId: _parent, parentStepId: _step, depth: _depth, ...link }) => link);
    assert.deepEqual(tree, [root, mid, kid].map((runId) => h.engine.runRef(runId)));
  };
  assert.deepEqual(Object.keys(h.engine.runRef(kid)), ['runId', 'seq', 'pipelineId', 'pipelineKey', 'state']);
  assert.deepEqual(h.engine.runRef(kid).pipelineKey, 'kid');
  check();
  await h.finish(kid, 'write', { draft: 'purr' });
  assert.equal(h.engine.runRef(root).state, 'succeeded');
  check();
});
