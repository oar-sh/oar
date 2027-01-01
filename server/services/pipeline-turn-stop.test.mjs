// The running turn of a step the run no longer wants: cancel, stop and
// cancel_step ask its handler to stop it, and the run's finally segment (or
// anything else) starts only once that stop has answered.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');

// build -> deploy, tidy runs last (finally).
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
  '  tidy:',
  '    type: agent',
  '    inputs: { x: { from: build.x, required: false } }',
  '---', '');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = Date.parse('2026-12-20T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  pipelines.create(OWNER, { text: TIDY, state: 'active' });
  const logged = [];
  const changes = [];
  const engine = createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus: createPipelineEventBus({ now: () => clock, logger: QUIET }),
    cards: { raise: () => 'ask_1', withdraw() {}, status: () => ({ status: 'pending' }) },
    emit: () => {},
    onChange: (detail) => changes.push(detail),
    now: () => clock,
    randomId,
    timers: { setTimeout: () => null, clearTimeout: () => {}, setInterval: () => null, clearInterval: () => {} },
    logger: { log: (line) => logged.push(['log', line]), warn: (line) => logged.push(['warn', line]) },
  });
  // What happened, in order: a start, a stop asked, a stop answered, a cancel.
  const order = [];
  const started = [];
  // The stop each step's turn gets: a pending promise the test answers.
  const stops = new Map();
  engine.registerHandler('agent', {
    start(ctx) {
      started.push(ctx);
      order.push(`start ${ctx.step.segment}`);
      ctx.setSession({ conversationId: `conv-${ctx.step.segment}-${started.length}`, relay: 'relay-a' });
    },
    cancel(ctx) { order.push(`cancel ${ctx.step.segment}`); },
    stopTurn(ctx) {
      order.push(`stop ${ctx.step.segment}`);
      const answer = deferred();
      stops.set(ctx.step.segment, answer);
      return answer.promise.then((result) => { order.push(`stopped ${ctx.step.segment}`); return result; });
    },
  });
  const h = { engine, order, started, stops, logged, changes };
  // Lets the engine run what it can; a stop not answered yet keeps engine.idle() waiting, so this does not wait on it.
  h.flush = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  h.answer = async (segment, result) => { stops.get(segment).resolve(result); await engine.idle(); };
  h.read = (id) => engine.readRun(id);
  h.step = (id, segment) => [...h.read(id).steps].reverse().find((step) => step.segment === segment);
  h.states = (id) => h.read(id).steps.map((step) => `${step.segment}:${step.state}`);
  h.ctxOf = (segment) => [...started].reverse().find((ctx) => ctx.step.segment === segment);
  h.start = async () => {
    const answer = engine.trigger({ pipeline: 'tidy', source: { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } }, inputs: {} });
    await engine.idle();
    return answer.runId;
  };
  h.control = async (runId, action, extra = {}) => {
    const answer = engine.controlRun(runId, { action, actor: OWNER, ...extra });
    await h.flush();
    return answer;
  };
  return h;
}

for (const action of ['cancel', 'stop']) {
  test(`${action}: the running step's turn is stopped first, its finally segment starts only after the stop answered`, async () => {
    const h = setup();
    const runId = await h.start();
    h.ctxOf('build').complete({ x: 'built' });
    await h.engine.idle();
    assert.deepEqual(h.states(runId), ['build:succeeded', 'deploy:running', 'tidy:ready']);
    const deploy = h.step(runId, 'deploy');

    await h.control(runId, action);
    assert.deepEqual(h.order, ['start build', 'start deploy', 'stop deploy', 'cancel deploy']);
    assert.deepEqual(h.states(runId), ['build:succeeded', 'deploy:cancelled', 'tidy:ready'], 'finally waits on the stop');
    assert.equal(h.started.filter((ctx) => ctx.step.segment === 'tidy').length, 0);

    await h.answer('deploy', { outcome: 'stopped', acknowledgement: 'stop-queued' });
    assert.deepEqual(h.order.slice(-2), ['stopped deploy', 'start tidy'], 'finally after the stop');
    assert.deepEqual(h.states(runId), ['build:succeeded', 'deploy:cancelled', 'tidy:running']);
    const stopped = h.step(runId, 'deploy');
    assert.equal(stopped.id, deploy.id);
    assert.deepEqual({ ...stopped.turnStop, at: undefined }, { outcome: 'stopped', acknowledgement: 'stop-queued', at: undefined });
    assert.match(stopped.turnStop.at, /^2026-12-20T/);
    const said = h.logged.filter(([, line]) => line.includes('its session stopped its turn'));
    assert.equal(said.length, 1);
    assert.equal(said[0][0], 'log');
    assert.match(said[0][1], new RegExp(`step deploy \\(${deploy.id}\\): its session stopped its turn \\(session conv-deploy-2, stop-queued\\)`));
    assert.ok(h.changes.some((change) => change.change === 'step_turn_stop'));

    h.ctxOf('tidy').complete({});
    await h.engine.idle();
    assert.equal(h.read(runId).run.state, action === 'cancel' ? 'cancelled' : 'failed');
  });
}

test('a session that ignores the stop is a warning in the relay log and on the step; finally still runs', async () => {
  const h = setup();
  const runId = await h.start();
  await h.control(runId, 'cancel');
  assert.deepEqual(h.states(runId), ['build:cancelled', 'tidy:ready']);
  await h.answer('build', { outcome: 'ignored', acknowledgement: 'stop-queued', message: 'the turn still ran 10 s after the stop' });
  assert.deepEqual(h.states(runId), ['build:cancelled', 'tidy:running']);
  assert.equal(h.step(runId, 'build').turnStop.outcome, 'ignored');
  const warned = h.logged.filter(([level, line]) => level === 'warn' && line.includes('its session did not stop its turn'));
  assert.equal(warned.length, 1, JSON.stringify(h.logged));
  assert.match(warned[0][1], /\(session conv-build-1, stop-queued\): the turn still ran 10 s after the stop$/);
});

test('a stop that throws is recorded as failed and the run goes on', async () => {
  const h = setup();
  const runId = await h.start();
  h.engine.registerHandler('agent', {
    start(ctx) { h.started.push(ctx); ctx.setSession({ conversationId: 'conv-x', relay: 'relay-a' }); },
    cancel() {},
    async stopTurn() { throw new Error('no answer'); },
  });
  await h.control(runId, 'stop');
  await h.engine.idle();
  assert.equal(h.step(runId, 'build').turnStop.outcome, 'failed');
  assert.equal(h.step(runId, 'build').turnStop.message, 'no answer');
  assert.ok(h.logged.some(([level, line]) => level === 'warn' && /the stop of its turn failed .*: no answer$/.test(line)));
});

test('cancel_step on a running agent step stops its turn before the step\'s cancel; nothing else starts until it answered', async () => {
  const h = setup();
  const runId = await h.start();
  const build = h.step(runId, 'build');
  await h.control(runId, 'cancel_step', { step: build.id });
  assert.deepEqual(h.order, ['start build', 'stop build', 'cancel build']);
  assert.equal(h.step(runId, 'build').state, 'failed', 'cancel_step is a failed attempt');
  const before = h.states(runId);
  await h.answer('build', { outcome: 'stopped', acknowledgement: 'stop-queued' });
  assert.equal(h.step(runId, 'build').turnStop.outcome, 'stopped');
  assert.deepEqual(h.order.slice(0, 4), ['start build', 'stop build', 'cancel build', 'stopped build']);
  assert.ok(h.states(runId).length >= before.length);
});

test('stop while the finally segment runs: its turn is stopped too', async () => {
  const h = setup();
  const runId = await h.start();
  await h.control(runId, 'cancel');
  await h.answer('build', { outcome: 'idle', acknowledgement: 'already-finished' });
  assert.deepEqual(h.states(runId), ['build:cancelled', 'tidy:running']);
  await h.control(runId, 'stop');
  assert.ok(h.order.includes('stop tidy'), h.order.join(', '));
  assert.ok(h.order.indexOf('stop tidy') < h.order.indexOf('cancel tidy'), h.order.join(', '));
  await h.answer('tidy', { outcome: 'stopped', acknowledgement: 'stop-queued' });
  assert.equal(h.step(runId, 'tidy').turnStop.outcome, 'stopped');
  assert.notEqual(h.read(runId).run.state, 'running');
});

test('a step with no session, or a handler without stopTurn, asks no stop', async () => {
  const h = setup();
  h.engine.registerHandler('agent', { start(ctx) { h.started.push(ctx); }, cancel(ctx) { h.order.push(`cancel ${ctx.step.segment}`); }, stopTurn() { throw new Error('not asked'); } });
  const runId = await h.start();
  await h.control(runId, 'cancel');
  await h.engine.idle();
  assert.deepEqual(h.order, ['cancel build']);
  assert.equal(h.step(runId, 'build').turnStop, undefined);
});
