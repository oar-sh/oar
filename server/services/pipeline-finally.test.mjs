// finally: the segment a cancelled or stopped run still runs, once, with the outputs there are so far.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { PIPELINE_RUN_ERRORS, PipelineRunError, createPipelineEngine } from './pipeline-engine.mjs';

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');

// build -> deploy; tidy reads build.x (required) and deploy.y (optional) and runs last in the graph.
const TIDY = lines('---', 'pipeline: tidy', 'version: 1',
  'run: { max_steps: 1 }',
  'finally: tidy',
  'segments:',
  '  build:',
  '    type: agent',
  '    outputs: [{ name: x, type: text }]',
  '  deploy:',
  '    type: agent',
  '    inputs: { x: build.x }',
  '    outputs: [{ name: y, type: text }]',
  '  tidy:',
  '    type: agent',
  '    inputs: { x: build.x, y: { from: deploy.y, required: false } }',
  '    failure: { retries: 2 }',
  '---', '');

function setup(texts = [TIDY]) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-20T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  for (const text of texts) {
    const made = pipelines.create(OWNER, { text, state: 'active' });
    assert.ok(made.ok !== false, JSON.stringify(made));
  }
  const timers = { setTimeout: () => null, clearTimeout: () => {}, setInterval: () => null, clearInterval: () => {} };
  const changes = [];
  const raised = [];
  const withdrawn = [];
  const engine = createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus: createPipelineEventBus({ now: () => clock, logger: QUIET }),
    cards: { raise: (card) => { raised.push(card); return `ask_${raised.length}`; }, withdraw: (id) => withdrawn.push(id), status: () => ({ status: 'pending' }) },
    emit: () => {},
    onChange: (detail) => changes.push(detail),
    now: () => clock,
    randomId,
    timers,
    logger: QUIET,
  });
  const started = [];
  const cancelled = [];
  engine.registerHandler('agent', { start(ctx) { started.push(ctx); }, cancel(ctx) { cancelled.push(ctx.step.segment); } });
  const h = { engine, started, cancelled, changes, raised, withdrawn };
  h.ctxOf = (segment) => [...started].reverse().find((ctx) => ctx.step.segment === segment);
  h.finish = async (segment, outputs = {}) => { h.ctxOf(segment).complete(outputs); await engine.idle(); };
  h.failNow = async (segment) => { h.ctxOf(segment).fail({ code: 'boom', message: 'it broke' }); await engine.idle(); };
  h.read = (id) => engine.readRun(id);
  h.states = (id) => h.read(id).steps.map((step) => `${step.segment}#${step.attempt}:${step.state}`);
  h.start = async () => {
    const answer = engine.trigger({ pipeline: 'tidy', source: { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } }, inputs: {} });
    await engine.idle();
    return answer.runId;
  };
  h.control = async (runId, action, extra = {}) => {
    const answer = engine.controlRun(runId, { action, actor: OWNER, ...extra });
    await engine.idle();
    return answer;
  };
  return h;
}

function refused(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PipelineRunError, String(error?.stack || error));
    assert.equal(error.code, code, error.message);
    return error;
  }
  return assert.fail(`expected ${code}`);
}

test('cancel runs the finally segment with the outputs there are so far; the run then ends cancelled with its outcome', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:running']);

  const answer = await h.control(runId, 'cancel');
  assert.equal(answer.state, 'running');
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:cancelled', 'tidy#1:running']);
  assert.deepEqual(h.cancelled, ['deploy']);
  assert.deepEqual(h.ctxOf('tidy').inputs, { x: 'built' }, 'deploy.y is optional and missing');
  const ending = h.read(runId).run;
  assert.equal(ending.waitReason, 'cancelled: running finally segment tidy');
  assert.ok(h.changes.some((change) => change.change === 'run_ending'));

  // While it runs, a second cancel (or pause) is refused: the finally segment runs once.
  for (const action of ['cancel', 'pause']) {
    assert.match(refused(() => h.engine.controlRun(runId, { action, actor: OWNER }), PIPELINE_RUN_ERRORS.runState).message, /is ending already: its finally segment tidy runs; stop cuts it short/);
  }

  await h.finish('tidy');
  const read = h.read(runId);
  assert.equal(read.run.state, 'cancelled');
  assert.deepEqual(read.run.error, {
    code: 'cancelled', message: 'the run was cancelled',
    finally: { segment: 'tidy', step: read.steps.at(-1).id, state: 'succeeded' },
  });
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:cancelled', 'tidy#1:succeeded']);
});

test('a required input that has no value yet skips the finally segment; the run ends cancelled at once', async () => {
  const h = setup();
  const runId = await h.start();
  assert.deepEqual(h.states(runId), ['build#1:running']);
  await h.control(runId, 'cancel');
  const read = h.read(runId);
  assert.equal(read.run.state, 'cancelled');
  assert.deepEqual(h.states(runId), ['build#1:cancelled', 'tidy#1:skipped']);
  assert.equal(h.started.filter((ctx) => ctx.step.segment === 'tidy').length, 0);
  assert.equal(read.steps.at(-1).error.code, 'input_missing');
  assert.equal(read.run.error.code, 'cancelled');
  assert.deepEqual({ ...read.run.error.finally, step: undefined, error: undefined }, { segment: 'tidy', step: undefined, state: 'skipped', error: undefined });
  assert.equal(read.run.error.finally.error.code, 'input_missing');
  assert.match(read.run.error.finally.error.message, /input x has no value/);
});

test('a finally step on a paused project is skipped, not waited for: the run ends cancelled at once; another wait still waits', async () => {
  const h = setup();
  let wait = 'project paused: "alpha" is paused until 2027-01-05, the step starts when the owner resumes it';
  h.engine.use({ beforeStart: (step) => (step.segment === 'tidy' ? { wait } : null) });
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(runId, 'cancel');
  const read = h.read(runId);
  assert.equal(read.run.state, 'cancelled');
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:cancelled', 'tidy#1:skipped']);
  assert.equal(h.started.filter((ctx) => ctx.step.segment === 'tidy').length, 0);
  assert.deepEqual(read.run.error.finally.error, { code: 'project_paused', message: 'finally segment skipped: project "alpha" is paused until 2027-01-05' });

  wait = 'session busy: another step works in this session';
  const next = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(next, 'cancel');
  assert.deepEqual([h.read(next).run.state, h.states(next).at(-1)], ['running', 'tidy#1:waiting']);
});

test('stop runs the finally segment the same way and ends the run failed with code stopped', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(runId, 'stop');
  assert.equal(h.read(runId).run.waitReason, 'stopped: running finally segment tidy');
  assert.deepEqual(h.ctxOf('tidy').inputs, { x: 'built' });
  await h.finish('tidy');
  const read = h.read(runId);
  assert.equal(read.run.state, 'failed');
  assert.equal(read.run.error.code, 'stopped');
  assert.equal(read.run.error.finally.state, 'succeeded');

  // Stopped before build had its output: skipped, the run ends at once.
  const early = await h.start();
  await h.control(early, 'stop');
  assert.equal(h.read(early).run.state, 'failed');
  assert.deepEqual(h.states(early), ['build#1:cancelled', 'tidy#1:skipped']);
});

test('a run that ends normally runs the finally segment once, where the graph puts it', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.finish('deploy', { y: 'live' });
  assert.deepEqual(h.ctxOf('tidy').inputs, { x: 'built', y: 'live' });
  await h.finish('tidy');
  assert.equal(h.read(runId).run.state, 'succeeded');
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:succeeded', 'tidy#1:succeeded']);
  assert.equal(h.read(runId).run.error, null);
});

test('a finally step that already runs in the graph is kept, not started again; its step ended means a plain end', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.finish('deploy', { y: 'live' });
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:succeeded', 'tidy#1:running']);
  await h.control(runId, 'cancel');
  assert.deepEqual(h.cancelled, [], 'the running tidy step is the cleanup');
  assert.equal(h.started.filter((ctx) => ctx.step.segment === 'tidy').length, 1);
  await h.finish('tidy');
  assert.equal(h.read(runId).run.state, 'cancelled');
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:succeeded', 'tidy#1:succeeded']);

  // tidy failed in the graph and the run holds: cancel does not run it a second time.
  const held = await h.start();
  await h.finish('build', { x: 'b' });
  await h.finish('deploy', { y: 'd' });
  for (let at = 0; at < 3; at += 1) await h.failNow('tidy');
  assert.equal(h.read(held).run.state, 'holding');
  const before = h.started.length;
  await h.control(held, 'cancel');
  assert.equal(h.started.length, before);
  assert.equal(h.read(held).run.state, 'cancelled');
  assert.equal(h.read(held).run.error.finally, undefined);
});

test('a failing finally segment neither retries nor holds the run: it ends cancelled with the failure shown', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  const holdsBefore = h.raised.length;
  await h.control(runId, 'cancel');
  await h.failNow('tidy');
  const read = h.read(runId);
  assert.equal(read.run.state, 'cancelled');
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:cancelled', 'tidy#1:failed'], 'failure.retries is not used');
  assert.deepEqual(read.run.error.finally.error, { code: 'boom', message: 'it broke' });
  assert.equal(read.run.error.finally.state, 'failed');
  assert.equal(h.raised.length, holdsBefore, 'no failure card');
});

test('cancel_step cuts a running finally segment short; the run then ends', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(runId, 'cancel');
  const tidy = h.ctxOf('tidy').step.id;
  await h.control(runId, 'cancel_step', { step: tidy });
  const read = h.read(runId);
  assert.equal(read.run.state, 'cancelled');
  assert.equal(read.run.error.finally.error.code, 'cancelled_by_control');
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:cancelled', 'tidy#1:failed']);
});

test('pause and cancel_step of another step never start the finally segment', async () => {
  const h = setup();
  const runId = await h.start();
  await h.control(runId, 'pause');
  assert.deepEqual(h.states(runId), ['build#1:running']);
  await h.control(runId, 'resume');
  // cancel_step on build: its own failure policy as before (no retries: the run holds), no finally.
  await h.control(runId, 'cancel_step', { step: h.ctxOf('build').step.id });
  assert.deepEqual(h.states(runId), ['build#1:failed']);
  assert.equal(h.read(runId).run.state, 'holding');
  assert.equal(h.read(runId).run.counters.ending, undefined);
});

test('cancel on a run that holds on a failure card withdraws the card, ends the hold (onHoldEnded told) and runs the finally segment', async () => {
  const h = setup();
  const ended = [];
  h.engine.use({ onHoldEnded: (hold, run) => ended.push([hold.kind, run.state]) });
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.failNow('deploy');
  assert.equal(h.read(runId).run.state, 'holding');
  const card = h.read(runId).run.holds.find((entry) => entry.kind === 'failure');
  assert.ok(card?.cardId, 'a failure card is up');

  await h.control(runId, 'cancel');
  assert.ok(h.withdrawn.includes(card.cardId), 'the failure card is withdrawn');
  assert.deepEqual(ended, [['failure', 'running']], 'the hook sees the run ending, not holding');
  assert.deepEqual(h.read(runId).run.holds, []);
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:failed', 'tidy#1:running']);
  assert.deepEqual(h.ctxOf('tidy').inputs, { x: 'built' });

  await h.finish('tidy');
  const read = h.read(runId);
  assert.equal(read.run.state, 'cancelled');
  assert.equal(read.run.error.finally.state, 'succeeded');
});

test('stop while the finally segment runs cuts it short: the step fails, its handler is told, the run ends as first asked', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(runId, 'cancel');
  await h.control(runId, 'stop');
  const read = h.read(runId);
  assert.equal(read.run.state, 'cancelled', 'the run ends as the cancel asked');
  assert.deepEqual(h.cancelled, ['deploy', 'tidy']);
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:cancelled', 'tidy#1:failed']);
  assert.equal(read.run.error.code, 'cancelled');
  assert.equal(read.run.error.finally.state, 'failed');
  assert.equal(read.run.error.finally.error.code, 'stopped_by_control');
});

// This passes with or without stopped_by_control in FAILURE_SKIP_EXEMPT_CODES: a run that is ending
// never skips (skipsAfterFailure). The exempt code's own pin is in pipeline-failure-skip.test.mjs.
test('a stop that cuts short a finally step with failure.skip fails it stopped_by_control, never skipped; the run ends stopped', async () => {
  const h = setup([TIDY.replace('failure: { retries: 2 }', 'failure: { skip: true, retries: 0 }')]);
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(runId, 'stop');
  assert.equal(h.read(runId).run.waitReason, 'stopped: running finally segment tidy');
  await h.control(runId, 'stop');
  const read = h.read(runId);
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:cancelled', 'tidy#1:failed']);
  assert.equal(read.run.state, 'failed');
  assert.equal(read.run.error.code, 'stopped');
  assert.equal(read.run.error.finally.state, 'failed');
  assert.equal(read.run.error.finally.error.code, 'stopped_by_control');
});

test('Stop run on the finally step\'s stall card works while the run ends, whether the card came up before or after the cancel', async () => {
  // Raised after the cancel.
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(runId, 'cancel');
  const tidy = h.ctxOf('tidy').step.id;
  const stall = h.engine.raiseStallCard(runId, tidy);
  assert.equal(stall.ok, true, JSON.stringify(stall));
  assert.ok(h.engine.answerCard({ id: stall.cardId, status: 'answered', choice: 'Stop run' }));
  await h.engine.idle();
  let read = h.read(runId);
  assert.equal(read.run.state, 'cancelled');
  assert.equal(read.run.error.finally.error.code, 'stopped_by_control');
  assert.deepEqual(read.run.holds, [], 'no stall hold left without a card');

  // Raised while tidy ran in the graph: a cancel then cuts the stalled step, it is not kept as the cleanup.
  const stalled = await h.start();
  await h.finish('build', { x: 'b' });
  await h.finish('deploy', { y: 'd' });
  const early = h.engine.raiseStallCard(stalled, h.ctxOf('tidy').step.id);
  assert.equal(early.ok, true, JSON.stringify(early));
  await h.control(stalled, 'cancel');
  read = h.read(stalled);
  assert.equal(read.run.state, 'cancelled');
  assert.ok(h.withdrawn.includes(early.cardId), 'its stall card goes');
  assert.deepEqual(h.states(stalled), ['build#1:succeeded', 'deploy#1:succeeded', 'tidy#1:failed']);
  assert.equal(read.run.error.finally.error.code, 'cancelled_by_control');
  assert.deepEqual(read.run.holds, []);

  // Its Stop run answered before any cancel: the stalled finally step is cut, its handler told; the run ends stopped.
  const direct = await h.start();
  await h.finish('build', { x: 'b' });
  await h.finish('deploy', { y: 'd' });
  const stalledStep = h.ctxOf('tidy').step.id;
  const card = h.engine.raiseStallCard(direct, stalledStep);
  const told = h.cancelled.length;
  assert.ok(h.engine.answerCard({ id: card.cardId, status: 'answered', choice: 'Stop run' }));
  await h.engine.idle();
  read = h.read(direct);
  assert.equal(read.run.state, 'failed');
  assert.equal(read.run.error.code, 'stopped');
  assert.equal(read.run.error.finally.state, 'failed');
  assert.equal(read.run.error.finally.error.code, 'stopped_by_control');
  assert.deepEqual(h.cancelled.slice(told), ['tidy']);
  assert.deepEqual(read.run.holds, []);
  assert.equal(h.engine.raiseStallCard(direct, stalledStep).ok, false);
});

test('a finally step held in the graph on a card whose Stop option stops the run is cut; the run ends stopped, not holding', async () => {
  const h = setup();
  // As the image/audio limit card and the auto-compact window card do: the handler drops its hold and stops the run.
  h.engine.registerHandler('agent', {
    start(ctx) { h.started.push(ctx); },
    cancel(ctx) { h.cancelled.push(ctx.step.segment); },
    onEvent(ctx, event) { if (event?.kind === 'card_answered') h.engine.controlRun(ctx.run.id, { action: 'stop', actor: OWNER }); },
  });
  const runId = await h.start();
  await h.finish('build', { x: 'b' });
  await h.finish('deploy', { y: 'd' });
  h.ctxOf('tidy').hold({ question: 'limit reached', options: ['Stop run'] });
  await h.engine.idle();
  const askId = h.read(runId).run.holds.find((entry) => entry.kind === 'step').cardId;
  assert.equal(h.read(runId).run.state, 'holding');
  assert.ok(h.engine.answerCard({ id: askId, status: 'answered', choice: 'Stop run' }));
  await h.engine.idle();
  const read = h.read(runId);
  assert.equal(read.run.state, 'failed');
  assert.equal(read.run.error.code, 'stopped');
  assert.equal(read.run.error.finally.error.code, 'stopped_by_control');
  assert.deepEqual(h.states(runId), ['build#1:succeeded', 'deploy#1:succeeded', 'tidy#1:failed']);
  assert.deepEqual(h.cancelled, ['tidy']);
  assert.deepEqual(read.run.holds, []);
  assert.equal(h.started.filter((ctx) => ctx.step.segment === 'tidy').length, 1, 'the finally segment does not run again');
});

test('a finally step that holds on its own card makes the ending run hold for the owner; its answer lets it run on', async () => {
  const h = setup();
  const runId = await h.start();
  await h.finish('build', { x: 'built' });
  await h.control(runId, 'cancel');
  const tidy = h.ctxOf('tidy');
  tidy.hold({ question: 'Remove the folder?', options: ['yes'] });
  await h.engine.idle();
  let run = h.read(runId).run;
  assert.equal(run.state, 'holding');
  assert.equal(run.waitReason, 'cancelled: running finally segment tidy; waiting for the owner');
  assert.ok(h.changes.some((change) => change.change === 'run_holding'));

  tidy.resume();
  await h.engine.idle();
  run = h.read(runId).run;
  assert.equal(run.state, 'running');
  assert.equal(run.waitReason, 'cancelled: running finally segment tidy');
  await h.finish('tidy');
  assert.equal(h.read(runId).run.state, 'cancelled');
});
