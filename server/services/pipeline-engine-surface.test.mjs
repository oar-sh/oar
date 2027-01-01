// The pipeline engine's surface: its named exports, the keys of the object
// createPipelineEngine returns (in order), and the keys readRun answers in
// both views. It pins what moving code between the engine and its modules
// must leave as it is.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineCalls } from './pipeline-calls.mjs';
import * as engineModule from './pipeline-engine.mjs';
import * as checksModule from './pipeline-engine-checks.mjs';

const { createPipelineEngine } = engineModule;
const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const header = (key, ...body) => ['---', `pipeline: ${key}`, 'version: 1', ...body, '---', ''].join('\n');

// A fanout whose items fail and hold the run.
const FAN = header('fan',
  'run: { max_steps: 8 }',
  'inputs:',
  '  - { name: refs, type: list, items: { type: text } }',
  'segments:',
  '  split: { type: fanout, inputs: { items: inputs.refs }, max_parallel: 2 }',
  '  sheet: { type: agent, inputs: { ref: split.item }, outputs: [{ name: out, type: text }] }',
  '  collect: { type: join, fanout: split, inputs: { outs: sheet.out } }',
);

// One step that fails and holds the run; a finally segment for cancel.
const SOLO = header('solo',
  'run: { max_steps: 1 }',
  'finally: tidy',
  'segments:',
  '  build: { type: agent, outputs: [{ name: x, type: text }] }',
  '  tidy: { type: agent, inputs: { x: { from: build.x, required: false } } }',
);

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const clock = Date.parse('2026-12-20T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  for (const text of [FAN, SOLO]) {
    const made = pipelines.create(OWNER, { text, state: 'active' });
    assert.ok(made.ok !== false, JSON.stringify(made));
  }
  const timers = { setTimeout: () => null, clearTimeout: () => {}, setInterval: () => null, clearInterval: () => {} };
  const raised = [];
  const started = [];
  let engine = null;
  const calls = createPipelineCalls({ db, engine: () => engine, now: () => clock, logger: QUIET });
  engine = createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus: createPipelineEventBus({ now: () => clock, logger: QUIET }),
    cards: { raise: (card) => { raised.push(card); return `ask_${raised.length}`; }, withdraw() {}, status: () => ({ status: 'pending' }) },
    onChange: (detail, options) => calls.onChange(detail, options),
    calls,
    now: () => clock,
    randomId,
    timers,
    logger: QUIET,
  });
  engine.registerHandler('agent', { start(ctx) { started.push(ctx); }, cancel() {} });
  calls.register();
  const ctxOf = (segment, itemKey = '') => [...started].reverse().find((ctx) => ctx.step.segment === segment && ctx.step.itemKey === itemKey);
  const start = async (pipeline, inputs = {}) => {
    const answer = engine.trigger({ pipeline, source: MANUAL, inputs });
    await engine.idle();
    return answer.runId;
  };
  return { engine, raised, ctxOf, start };
}

const keysOf = (value) => Object.keys(value);

test('surface: the named exports of pipeline-engine.mjs', () => {
  assert.deepEqual(Object.keys(engineModule).sort(), [
    'PIPELINE_CARD_SYSTEM',
    'PIPELINE_CHANGED_SOCKET_EVENT',
    'PIPELINE_CONTROL_ACTIONS',
    'PIPELINE_ENGINE_DEFAULTS',
    'PIPELINE_ENGINE_LIMITS',
    'PIPELINE_GATE_SYSTEM',
    'PIPELINE_HOLD_KINDS',
    'PIPELINE_RUN_ERRORS',
    'PIPELINE_RUN_ID_PREFIX',
    'PIPELINE_STALL_SYSTEM',
    'PIPELINE_STEP_ID_PREFIX',
    'PIPELINE_TRIGGER_KINDS',
    'PipelineRunError',
    'checkRunInputs',
    'checkStepOutputs',
    'createPipelineEngine',
    'fileMeasure',
    'hasPermanentExecutor',
    'stepRelayId',
  ]);
  for (const name of ['checkRunInputs', 'checkStepOutputs', 'createPipelineEngine', 'fileMeasure', 'hasPermanentExecutor', 'stepRelayId']) {
    assert.equal(typeof engineModule[name], 'function', name);
  }
  // Each re-export is the very function of its module, under its own name.
  for (const name of ['checkRunInputs', 'checkStepOutputs', 'fileMeasure', 'hasPermanentExecutor', 'stepRelayId']) {
    assert.equal(engineModule[name], checksModule[name], name);
  }
});

test('surface: the keys createPipelineEngine returns, in order', () => {
  const { engine } = setup();
  assert.deepEqual(keysOf(engine), [
    'trigger', 'startRun', 'controlRun', 'submitStepResult', 'readRun', 'listRuns', 'runFacts', 'runRef', 'runTree',
    'runRevision', 'repinRun', 'nudgeTarget', 'treeScriptPins', 'stepSegment', 'scriptRevision', 'raiseOwnerCard', 'raiseStallCard',
    'noteActivity', 'noteSentMessage', 'noteCase', 'pipelineChanged', 'answerCard', 'cardCancelled', 'answerHold', 'cardOwnerOnly', 'noteEvent', 'watches',
    'poke', 'startsAllowedFor', 'recover', 'checkStalls', 'registerHandler', 'use', 'idle', 'close',
  ]);
  for (const [key, value] of Object.entries(engine)) assert.equal(typeof value, 'function', key);
  engine.close();
});

test('surface: readRun keys, full and compact, with a held item and a held step', async () => {
  const h = setup();
  const fan = await h.start('fan', { refs: ['a', 'b'] });
  h.ctxOf('sheet', 'split#0').fail({ code: 'boom', message: 'x'.repeat(400) });
  await h.engine.idle();

  const full = h.engine.readRun(fan);
  assert.deepEqual(keysOf(full), ['run', 'parent', 'root', 'children', 'steps']);
  assert.deepEqual(keysOf(full.run), [
    'id', 'pipelineId', 'pipelineKey', 'seq', 'rev', 'state', 'manualStart', 'trigger', 'inputs', 'outputs', 'error',
    'holds', 'waitReason', 'counters', 'parentRunId', 'parentStepId', 'rootRunId', 'depth', 'createdAt', 'startedAt', 'endedAt',
  ]);
  assert.deepEqual(keysOf(full.steps[0]), [
    'id', 'runId', 'segment', 'itemKey', 'attempt', 'rev', 'parentStepId', 'state', 'waitReason', 'executor',
    'conversationId', 'relay', 'inputs', 'outputs', 'error', 'feedback', 'refusal', 'route', 'superseded', 'supersededBy',
    'createdAt', 'startedAt', 'endedAt',
  ]);
  const hold = full.run.holds.find((entry) => entry.kind === 'failure');
  assert.ok(hold, JSON.stringify(full.run.holds));
  assert.deepEqual(keysOf(hold.ask), ['question', 'detail', 'options', 'typed']);
  // The item's card names its item.
  assert.match(hold.ask.question, /\[split item 1 of 2 \(index 0\)\]$/);
  assert.deepEqual(hold.ask.options, ['Retry this item', 'Drop this item and go on', 'Stop run']);
  assert.equal(h.raised.at(-1).question, hold.ask.question);

  const compact = h.engine.readRun(fan, { view: 'compact' });
  assert.deepEqual(keysOf(compact), ['run', 'parent', 'root', 'children', 'steps', 'items']);
  assert.deepEqual(keysOf(compact.run), keysOf(full.run));
  assert.deepEqual(compact.steps.map((step) => step.segment), ['split']);
  assert.deepEqual(keysOf(compact.steps[0]), ['id', 'segment', 'itemKey', 'attempt', 'state', 'waitReason', 'superseded', 'conversationId']);
  assert.deepEqual(compact.items, [{
    fanout: 'split', segment: 'sheet', items: 2, states: { failed: 1, running: 1 },
    failed: [{ itemKey: 'split#0', error: { code: 'boom', message: `${'x'.repeat(300)}… [clipped, 400 chars]` } }],
  }]);

  const solo = await h.start('solo');
  h.ctxOf('build').fail({ code: 'boom', message: 'y'.repeat(400) });
  await h.engine.idle();
  const step = h.engine.readRun(solo, { view: 'compact' }).steps.find((entry) => entry.segment === 'build');
  assert.deepEqual(keysOf(step), ['id', 'segment', 'itemKey', 'attempt', 'state', 'waitReason', 'superseded', 'conversationId', 'error']);
  assert.deepEqual(step.error, { code: 'boom', message: `${'y'.repeat(300)}… [clipped, 400 chars]` });
  h.engine.close();
});

test('surface: a cancelled run ends after its finally step, with the finally outcome in its error', async () => {
  const h = setup();
  const runId = await h.start('solo');
  h.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
  await h.engine.idle();
  const ending = h.engine.readRun(runId).run;
  assert.deepEqual([ending.state, ending.waitReason], ['running', 'cancelled: running finally segment tidy']);
  h.ctxOf('tidy').complete({});
  await h.engine.idle();
  const { run } = h.engine.readRun(runId);
  assert.equal(run.state, 'cancelled');
  assert.deepEqual(keysOf(run.error.finally), ['segment', 'step', 'state']);
  assert.deepEqual([run.error.finally.segment, run.error.finally.state], ['tidy', 'succeeded']);
  h.engine.close();
});
