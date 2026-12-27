import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { validatePipelineText } from '../../shared/pipeline-format.mjs';
import { controlWaitText, declaredControls, switchValue } from '../../shared/pipeline-controls.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { PIPELINE_ERRORS, PipelineError } from './pipeline-service.mjs';

// A pipeline's controls (step 5): the switches its header declares, their
// values on the relay, the wiring `controls.<key>` and the wait_control gate.

const QUIET = { warn() {}, log() {} };
const OWNER = { kind: 'person' };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');

const CONTROLS = [
  'controls:',
  '  window:',
  '    type: switch',
  '    title: Maintenance window',
  '    default: off',
  '  reviewer:',
  '    type: switch',
  '    title: Reviewer present',
  '    default: on',
];

// One step at a time (max_steps 1): the gate must not take that slot.
const GATED = lines('---', 'pipeline: gated', 'version: 1', 'run: { max_steps: 1, parallel: 2 }', ...CONTROLS,
  'segments:',
  '  hold:',
  '    type: wait_control',
  '    control: window',
  '    wait_for: on',
  '  side:',
  '    type: agent',
  '    inputs: { present: controls.reviewer }',
  '  after:',
  '    type: agent',
  '    inputs: { open: hold.value, present: controls.reviewer }',
  '---', '');

function setup(texts = [GATED]) {
  const db = new Database(':memory:');
  applySchema(db);
  const sockets = [];
  const parts = createPipelineParts({
    db,
    selfRelayId: () => 'relay-a',
    emit: () => {},
    onPipelinesChanged: (change) => sockets.push(change),
    mirrorRoot: () => null,
    logger: QUIET,
  });
  const started = [];
  const cancelled = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel(ctx) { cancelled.push(ctx.step.segment); } });
  for (const text of texts) parts.service().create(OWNER, { text, state: 'active' });
  const h = { db, parts, sockets, started, cancelled };
  h.service = () => parts.service();
  h.engine = () => parts.engine();
  h.idle = () => parts.engine().idle();
  h.start = async (key = 'gated') => {
    const answer = h.engine().trigger({ pipeline: key, source: MANUAL, inputs: {} });
    await h.idle();
    return answer.runId;
  };
  h.steps = (runId) => Object.fromEntries(h.engine().readRun(runId).steps.map((step) => [step.segment, step]));
  h.states = (runId) => h.engine().readRun(runId).steps.map((step) => `${step.segment}:${step.state}`);
  h.ctxOf = (runId, segment) => [...started].reverse().find((ctx) => ctx.run.id === runId && ctx.step.segment === segment);
  h.flip = async (key, value, actor = OWNER, pipeline = 'gated') => {
    const answer = h.service().setControls(actor, pipeline, { [key]: value });
    await h.idle();
    return answer;
  };
  h.done = () => {
    parts.close();
    db.close();
  };
  return h;
}

const problemsOf = (text) => {
  const checked = validatePipelineText(text);
  return [...(checked.errors || []), ...(checked.problems || [])].map((problem) => ({ code: problem.code, line: problem.line, message: problem.message }));
};

// ─── the file ────────────────────────────────────────────────────────────────

test('the header declares switches: keys, types and defaults; a bad one is a problem with its line, not a crash', () => {
  assert.deepEqual(problemsOf(GATED), []);
  const model = validatePipelineText(GATED).model;
  assert.deepEqual(declaredControls(model).map(({ key, title, default: value }) => [key, title, value]), [
    ['window', 'Maintenance window', 'off'], ['reviewer', 'Reviewer present', 'off'],
  ]);

  // An unknown type (a later button or choice) is told, and the control is left out.
  const typed = GATED.replace('    type: switch\n    title: Maintenance window', '    type: button\n    title: Maintenance window');
  const typeProblems = problemsOf(typed);
  assert.deepEqual(typeProblems.map((problem) => [problem.line, problem.message]), [[7, 'controls.window.type must be one of switch']]);
  assert.deepEqual(declaredControls(validatePipelineText(typed).model).map((control) => control.key), ['reviewer']);

  // A key outside the segment-key rule; a default that is no switch value.
  const badKey = GATED.replace('  window:\n', '  "-window":\n').replace('control: window', 'control: reviewer');
  assert.ok(problemsOf(badKey).some((problem) => /must match/.test(problem.message)), JSON.stringify(problemsOf(badKey)));
  const badDefault = GATED.replace('default: off', 'default: maybe');
  assert.ok(problemsOf(badDefault).some((problem) => problem.line === 9), JSON.stringify(problemsOf(badDefault)));
  // `controls` is no segment key: the wiring reads it.
  const reserved = GATED.replace('  side:\n', '  controls:\n');
  assert.ok(problemsOf(reserved).length > 0);
});

test('the wiring: controls.<key> is a boolean input; an unknown key is a problem at its line, and so is a type that does not fit', () => {
  const unknownWire = GATED.replace('inputs: { present: controls.reviewer }', 'inputs: { present: controls.nobody }');
  const wire = problemsOf(unknownWire);
  assert.deepEqual(wire.map((problem) => [problem.code, problem.line]), [['wire_unknown_control', 21]]);
  assert.match(wire[0].message, /declares no control nobody under controls:/);

  const unknownGate = GATED.replace('control: window', 'control: nobody');
  const gate = problemsOf(unknownGate);
  assert.deepEqual(gate.map((problem) => [problem.code, problem.line]), [['control_unknown', 17]]);
  assert.match(gate[0].message, /no control of this pipeline \(controls: window, reviewer\)/);

  const noneDeclared = lines('---', 'pipeline: bare', 'version: 1', 'segments:', '  hold:', '    type: wait_control', '    control: window', '---', '');
  assert.match(problemsOf(noneDeclared)[0].message, /it declares none under controls:/);

  const mistyped = GATED.replace('inputs: { present: controls.reviewer }', 'inputs: { present: { from: controls.reviewer, type: number } }');
  assert.ok(problemsOf(mistyped).some((problem) => problem.line === 21 && /boolean/.test(problem.message)), JSON.stringify(problemsOf(mistyped)));

  const waitFor = GATED.replace('wait_for: on', 'wait_for: later');
  assert.ok(problemsOf(waitFor).some((problem) => problem.line === 18), JSON.stringify(problemsOf(waitFor)));
});

test('switch values and the wait text', () => {
  assert.deepEqual([true, false, 'ON', ' off ', 'yes', null].map(switchValue), ['on', 'off', 'on', 'off', null, null]);
  assert.equal(controlWaitText({ key: 'window', title: 'Maintenance window' }, 'off'), 'waiting: Maintenance window is off');
});

// ─── the values ──────────────────────────────────────────────────────────────

test('a control reads its default until set; each set that changes a value is one flip entry; a set to the same value writes nothing', async () => {
  const h = setup();
  try {
    const values = () => Object.fromEntries(h.service().read('gated').controls.map((control) => [control.key, control.value]));
    assert.deepEqual(values(), { window: 'off', reviewer: 'off' });
    assert.deepEqual(h.service().list()[0].controls.map((control) => control.value), ['off', 'off']);

    const set = await h.flip('window', 'on', { kind: 'person' });
    assert.deepEqual(set.changed, [{ key: 'window', title: 'Maintenance window', from: 'off', to: 'on', changed: true }]);
    assert.deepEqual(values(), { window: 'on', reviewer: 'off' });
    const told = h.sockets.filter((change) => change.action === 'control');
    assert.equal(told.length, 1);
    assert.deepEqual(told[0].flips.map(({ key, from, to, by }) => [key, from, to, by]), [['window', 'off', 'on', 'person']]);
    assert.deepEqual(told[0].controls.map((control) => control.value), ['on', 'off']);

    const same = await h.flip('window', true);
    assert.equal(same.changed[0].changed, false);
    assert.equal(h.sockets.filter((change) => change.action === 'control').length, 1, 'no change, no event');

    const history = h.service().revisions('gated');
    assert.deepEqual(history.flips.map(({ key, from, to, actor }) => [key, from, to, actor.kind]), [['window', 'off', 'on', 'person']]);
    // A flip is no revision of the text.
    assert.equal(h.service().read('gated').version, 1);
  } finally {
    h.done();
  }
});

test('a set is all or none: an unknown key or a value that is no switch refuses the whole set', async () => {
  const h = setup();
  try {
    assert.throws(() => h.service().setControls(OWNER, 'gated', { window: 'on', nobody: 'on' }),
      (error) => error instanceof PipelineError && error.code === PIPELINE_ERRORS.controlUnknown && /nobody/.test(error.message));
    assert.throws(() => h.service().setControls(OWNER, 'gated', { window: 'maybe' }),
      (error) => error instanceof PipelineError && error.code === PIPELINE_ERRORS.invalid);
    assert.equal(h.service().read('gated').controls[0].value, 'off');
    assert.deepEqual(h.service().revisions('gated').flips, []);
  } finally {
    h.done();
  }
});

test('a removed control is not read; a renamed one starts at its default', async () => {
  const h = setup();
  try {
    await h.flip('window', 'on');
    await h.flip('reviewer', 'off');
    const renamed = GATED.replace('  window:\n', '  slot:\n').replace('control: window', 'control: slot');
    h.service().update(OWNER, 'gated', { text: renamed, version: 1 });
    const after = h.service().read('gated').controls;
    assert.deepEqual(after.map((control) => [control.key, control.value]), [['slot', 'off'], ['reviewer', 'off']]);
    // Renamed back, the old value is gone: it starts at its default again.
    h.service().update(OWNER, 'gated', { text: GATED, version: 2 });
    assert.deepEqual(h.service().read('gated').controls.map((control) => [control.key, control.value]), [['window', 'off'], ['reviewer', 'off']]);
    assert.throws(() => h.service().setControls(OWNER, 'gated', { slot: 'on' }), (error) => error.code === PIPELINE_ERRORS.controlUnknown);
  } finally {
    h.done();
  }
});

// ─── the runs ────────────────────────────────────────────────────────────────

test('wait_control waits with its text, takes no step slot, and a flip wakes it at once; inputs read a control when their step starts', async () => {
  const h = setup();
  try {
    await h.flip('reviewer', 'on');
    const runId = await h.start();
    let steps = h.steps(runId);
    assert.equal(steps.hold.state, 'waiting');
    assert.equal(steps.hold.waitReason, 'waiting: Maintenance window is off');
    // max_steps 1: side runs beside the waiting gate.
    assert.equal(steps.side.state, 'running');
    assert.deepEqual(h.ctxOf(runId, 'side').inputs, { present: true });

    // A flip reaches no step that already runs; it is read by the next start.
    await h.flip('reviewer', 'off');
    assert.deepEqual(h.ctxOf(runId, 'side').inputs, { present: true });
    assert.equal(h.steps(runId).hold.state, 'waiting');

    await h.flip('window', 'on');
    steps = h.steps(runId);
    assert.equal(steps.hold.state, 'succeeded');
    assert.deepEqual(steps.hold.outputs, { value: true });
    // after waits for the one slot side holds.
    assert.equal(steps.after.state, 'ready');

    h.ctxOf(runId, 'side').complete({});
    await h.idle();
    assert.deepEqual(h.ctxOf(runId, 'after').inputs, { open: true, present: false });
    h.ctxOf(runId, 'after').complete({});
    await h.idle();
    assert.equal(h.engine().readRun(runId).run.state, 'succeeded');
  } finally {
    h.done();
  }
});

test('a gate waiting for off passes at once while its control is off', async () => {
  const h = setup([GATED.replace('wait_for: on', 'wait_for: off')]);
  try {
    const runId = await h.start();
    const hold = h.steps(runId).hold;
    assert.equal(hold.state, 'succeeded');
    assert.deepEqual(hold.outputs, { value: false });
  } finally {
    h.done();
  }
});

test('parallel: a run that waits only on its wait_control takes no slot; the flip lets it on over the limit; a step beside the gate keeps the slot', async () => {
  const ONE = GATED.replace('pipeline: gated', 'pipeline: one').replace('parallel: 2', 'parallel: 1');
  const ONLY = ONE.replace('pipeline: one', 'pipeline: only').replace('  side:\n    type: agent\n    inputs: { present: controls.reviewer }\n', '');
  const h = setup([ONE, ONLY]);
  try {
    const runState = (runId) => h.engine().readRun(runId).run.state;
    const a = await h.start('only');
    assert.deepEqual(h.states(a), ['hold:waiting']);
    // A waits only on its switch: B starts at once, and so does C.
    const b = await h.start('only');
    const c = await h.start('only');
    assert.deepEqual([runState(a), runState(b), runState(c)], ['running', 'running', 'running']);
    assert.deepEqual(h.states(c), ['hold:waiting']);
    // The flip lets all three on at once, over parallel 1; a new run queues.
    await h.flip('window', 'on', OWNER, 'only');
    for (const runId of [a, b, c]) assert.deepEqual(h.states(runId), ['hold:succeeded', 'after:running']);
    const d = await h.start('only');
    assert.equal(runState(d), 'queued');
    for (const runId of [a, b]) h.ctxOf(runId, 'after').complete({});
    await h.idle();
    assert.equal(runState(d), 'queued');
    h.ctxOf(c, 'after').complete({});
    await h.idle();
    assert.equal(runState(d), 'running');

    // A step that works beside the waiting gate keeps the slot until it ends.
    const s1 = await h.start('one');
    assert.deepEqual(h.states(s1), ['hold:waiting', 'side:running']);
    const s2 = await h.start('one');
    assert.equal(runState(s2), 'queued');
    h.ctxOf(s1, 'side').complete({});
    await h.idle();
    assert.equal(runState(s2), 'running');
  } finally {
    h.done();
  }
});

test('a save that removes or renames the control of a waiting gate fails that gate visibly; it does not wait forever', async () => {
  for (const edit of [
    (text) => text.replace('  window:\n    type: switch\n    title: Maintenance window\n    default: off\n', '').replace('control: window', 'control: reviewer'),
    (text) => text.replace('  window:\n', '  slot:\n').replace('control: window', 'control: slot'),
  ]) {
    const h = setup();
    try {
      const runId = await h.start();
      assert.equal(h.steps(runId).hold.state, 'waiting');
      // The run stays on its revision; the head no longer declares window.
      h.service().update(OWNER, 'gated', { text: edit(GATED), version: 1 });
      await h.idle();
      const hold = h.steps(runId).hold;
      assert.equal(hold.state, 'failed');
      assert.equal(hold.error.code, 'control_unknown');
      assert.match(hold.error.message, /control window was removed or renamed after this run started/);
    } finally {
      h.done();
    }
  }
});

test('a save that keeps the control leaves the gate waiting; a flip on the head opens it', async () => {
  const h = setup();
  try {
    const runId = await h.start();
    h.service().update(OWNER, 'gated', { text: GATED.replace('title: Maintenance window', 'title: Change window'), version: 1 });
    await h.idle();
    assert.equal(h.steps(runId).hold.state, 'waiting');
    await h.flip('window', 'on');
    assert.equal(h.steps(runId).hold.state, 'succeeded');
  } finally {
    h.done();
  }
});

test('cancel and stop work on a run whose gate waits; a flip afterwards starts nothing', async () => {
  const h = setup();
  try {
    const first = await h.start();
    const second = await h.start();
    h.engine().controlRun(first, { action: 'cancel', actor: OWNER });
    h.engine().controlRun(second, { action: 'stop', actor: OWNER });
    await h.idle();
    // stop ends the run as failed with code stopped.
    assert.equal(h.engine().readRun(second).run.error?.code, 'stopped');
    for (const runId of [first, second]) {
      const read = h.engine().readRun(runId);
      assert.equal(read.run.state, runId === first ? 'cancelled' : 'failed');
      assert.notEqual(read.steps.find((step) => step.segment === 'hold').state, 'waiting');
    }
    const before = h.started.length;
    await h.flip('window', 'on');
    assert.equal(h.started.length, before);
    assert.ok([first, second].every((runId) => h.steps(runId).hold.state !== 'succeeded'));
  } finally {
    h.done();
  }
});

test('two runs on one control: both wait, one flip lets both on', async () => {
  const h = setup();
  try {
    const first = await h.start();
    const second = await h.start();
    assert.deepEqual([first, second].map((runId) => h.steps(runId).hold.state), ['waiting', 'waiting']);
    await h.flip('window', 'on');
    assert.deepEqual([first, second].map((runId) => h.steps(runId).hold.state), ['succeeded', 'succeeded']);
  } finally {
    h.done();
  }
});
