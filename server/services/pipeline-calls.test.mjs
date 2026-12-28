import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { CALL_ERRORS, CALL_PROBLEMS } from '../../shared/pipeline-calls.mjs';
import { callGuard, childMarkedOutputs, childMarksOf, createPipelineCalls } from './pipeline-calls.mjs';

const QUIET = { warn() {}, log() {} };
const AT = '2026-12-17T08:00:00.000Z';
const leaf = (more = {}) => ({ inputs: [{ name: 'topic', type: 'text' }], segments: { write: { type: 'agent', outputs: [{ name: 'draft', type: 'text' }] } }, outputs: [{ name: 'draft', type: 'text', from: 'write.draft' }], ...more });
const calls = (key, more = {}) => ({
  inputs: [{ name: 'topic', type: 'text' }],
  segments: { call: { type: 'pipeline', pipeline: key, inputs: { topic: 'inputs.topic' } }, after: { type: 'agent', inputs: { text: 'call.draft' } } },
  outputs: [{ name: 'draft', type: 'text', from: 'call.draft' }],
  ...more,
});
const codes = (problems) => problems.map((problem) => problem.code);

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const noted = [];
  const controlled = [];
  const triggered = [];
  const engine = {
    trigger(request) {
      triggered.push(request);
      if (h.triggerAnswer) return h.triggerAnswer(request);
      const run = h.addRun({ pipeline_id: request.pipeline, rev: request.rev, parent_run_id: request.parent.runId, parent_step_id: request.parent.stepId });
      return { ok: true, runId: run.id, seq: run.seq, state: run.state };
    },
    noteEvent: (event) => noted.push(event),
    controlRun: (runId, options) => controlled.push({ runId, ...options }),
    registerHandler: (type, handler) => { h.registered = { type, handler }; },
    use: (hooks) => { h.hooks = hooks; },
  };
  const h = { db, noted, controlled, triggered, engine };
  h.calls = createPipelineCalls({ db, engine: () => engine, now: () => Date.parse(AT), logger: QUIET });
  h.addPipeline = (key, model, { state = 'active', problems = [], version = 1, id = `ppl_${key}_${serial += 1}` } = {}) => {
    db.prepare(`INSERT INTO pipelines (id, key, text_md, model_json, problems_json, problems_version, state, version, created_at, updated_at)
      VALUES (?, ?, '', ?, ?, 5, ?, ?, ?, ?)`).run(id, key, JSON.stringify(model), JSON.stringify(problems), state, version, AT, AT);
    return id;
  };
  h.setModel = (id, model, state = 'active') => db.prepare('UPDATE pipelines SET model_json = ?, state = ?, version = version + 1 WHERE id = ?').run(JSON.stringify(model), state, id);
  h.remove = (id) => db.prepare('UPDATE pipelines SET deleted_at = ? WHERE id = ?').run(AT, id);
  h.problemsOf = (id) => JSON.parse(db.prepare('SELECT problems_json FROM pipelines WHERE id = ?').get(id).problems_json);
  h.addRun = ({ pipeline_id, rev = 1, state = 'running', parent_run_id = null, parent_step_id = null, pins = null, outputs = null, error = null } = {}) => {
    const parent = parent_run_id ? db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(parent_run_id) : null;
    const id = `run_${serial += 1}`;
    const seq = (db.prepare('SELECT MAX(seq) AS n FROM pipeline_runs WHERE pipeline_id = ?').get(pipeline_id).n || 0) + 1;
    db.prepare(`INSERT INTO pipeline_runs (id, pipeline_id, seq, rev, state, outputs_json, error_json, parent_run_id, parent_step_id, root_run_id, depth, pins_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, pipeline_id, seq, rev, state, outputs && JSON.stringify(outputs), error && JSON.stringify(error),
      parent_run_id, parent_step_id, parent ? (parent.root_run_id || parent.id) : null, parent ? parent.depth + 1 : 0,
      pins && JSON.stringify(pins), AT, AT,
    );
    return db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(id);
  };
  h.setRun = (id, patch) => {
    for (const [column, value] of Object.entries(patch)) db.prepare(`UPDATE pipeline_runs SET ${column} = ? WHERE id = ?`).run(value, id);
    return db.prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(id);
  };
  return h;
}

// A step context as the engine hands it to a handler, recording what the handler does.
function ctxOf(run, { segment = 'call', key = 'child', stepId = 'stp_1', inputs = { topic: 'cats' } } = {}) {
  let state = {};
  const did = [];
  return {
    did,
    run: { id: run.id },
    step: { id: stepId, segment },
    segment: { type: 'pipeline', pipeline: key },
    inputs,
    state: () => state,
    setState: (next) => { state = { ...state, ...next }; },
    wait: (reason, options) => did.push(['wait', reason, options]),
    complete: (outputs) => did.push(['complete', outputs]),
    fail: (error) => did.push(['fail', error]),
  };
}

// The run-time marks of a call (shared/pipeline-untrusted.mjs): read from the run, every port marked when it cannot be read.
const MARK_MODEL = { inputs: [{ name: 'topic', type: 'text' }], segments: { fetch: { type: 'http', url: 'https://api.example.com/x' }, call: { type: 'pipeline', pipeline: 'kid', inputs: { page: 'fetch.body', topic: 'inputs.topic', size: 3 } } } };
const markCtx = (inputs = MARK_MODEL.segments.call.inputs) => ({ model: MARK_MODEL, run: { id: 'run_p1', trigger: {} }, step: { id: 'stp_c1', segment: 'call', itemKey: '' }, segment: { ...MARK_MODEL.segments.call, inputs } });
const unreadable = () => { throw new Error('the run is gone'); };

test('childMarksOf: the call\'s inputs fed from a marked value; every input when the run cannot be read, none when it has none', () => {
  assert.deepEqual(childMarksOf(() => ({ steps: [] }), markCtx()), { untrusted: ['page'] });
  assert.deepEqual(childMarksOf(unreadable, markCtx()), { untrusted: ['page', 'topic', 'size'] });
  assert.deepEqual(childMarksOf(unreadable, markCtx({})), {});
  assert.deepEqual(childMarksOf(unreadable, { ...markCtx(), segment: { type: 'pipeline' } }), {});
});

test('childMarkedOutputs: the child\'s marked outputs as read_run says them; every output when the child cannot be read', () => {
  const outputs = { page: 'p', draft: 'd' };
  const asked = [];
  const read = (runId, options) => { asked.push([runId, options]); return { run: { untrusted: { inputs: [], outputs: ['page', 7] } } }; };
  assert.deepEqual(childMarkedOutputs(read, 'run_k1', outputs), ['page']);
  assert.deepEqual(asked, [['run_k1', { view: 'compact' }]]);
  assert.deepEqual(childMarkedOutputs(() => ({ run: {} }), 'run_k1', outputs), [], 'a child that marks nothing');
  assert.deepEqual(childMarkedOutputs(unreadable, 'run_k1', outputs), ['page', 'draft']);
  assert.deepEqual(childMarkedOutputs(unreadable, 'run_k1', null), []);
});

test('an active save that closes a cycle is refused; a draft save keeps it as a problem', () => {
  const h = setup();
  h.addPipeline('b', calls('a'));
  const active = h.calls.checkSave({ id: null, key: 'a', model: calls('b'), state: 'active' });
  assert.deepEqual(codes(active.refused), [CALL_PROBLEMS.cycle]);
  assert.match(active.refused[0].message, /a → b → a/);
  const draft = h.calls.checkSave({ id: null, key: 'a', model: calls('b'), state: 'draft' });
  assert.deepEqual(draft.refused, []);
  assert.ok(codes(draft.problems).includes(CALL_PROBLEMS.cycle));
});

test('an active save that makes a chain deeper than three levels is refused; exactly three passes', () => {
  const h = setup();
  h.addPipeline('c', leaf());
  h.addPipeline('b', calls('c'));
  assert.deepEqual(h.calls.checkSave({ key: 'a', model: calls('b'), state: 'active' }).refused, []);
  h.addPipeline('a', calls('b'));
  const deep = h.calls.checkSave({ key: 'top', model: calls('a'), state: 'active' });
  assert.deepEqual(codes(deep.refused), [CALL_PROBLEMS.tooDeep]);
  assert.match(deep.refused[0].message, /top → a → b → c has 4 levels/);
});

test('two saves that call each other: the second sees the first and is refused', () => {
  const h = setup();
  const a = h.addPipeline('a', leaf());
  const b = h.addPipeline('b', leaf());
  // Save 1 (a calls b) passes and is stored in its transaction; save 2 (b calls a) then sees it.
  const first = h.calls.checkSave({ id: a, key: 'a', model: calls('b'), state: 'active' });
  assert.deepEqual(first.refused, []);
  h.setModel(a, calls('b'));
  const second = h.calls.checkSave({ id: b, key: 'b', model: calls('a', { outputs: [] }), state: 'active' });
  assert.deepEqual(codes(second.refused), [CALL_PROBLEMS.cycle]);
});

test('a child save that breaks its callers\' ports goes through and rewrites the callers\' problems', () => {
  const h = setup();
  const child = h.addPipeline('child', leaf());
  const caller = h.addPipeline('caller', calls('child'), { problems: [{ code: 'wire_unknown_port', message: 'kept', path: ['x'], line: 3 }] });
  const clean = h.addPipeline('clean', calls('child'));
  const draft = h.addPipeline('drafted', calls('child'), { state: 'draft' });

  // The child drops its output `draft` and takes a number now.
  const changed = leaf({ inputs: [{ name: 'topic', type: 'number' }], outputs: [] });
  const save = h.calls.checkSave({ id: child, key: 'child', model: changed, state: 'active' });
  assert.deepEqual(save.refused, []);
  assert.deepEqual(save.callers.map((entry) => entry.key).sort(), ['caller', 'clean', 'drafted']);
  // Only the active caller that was usable is named to the saver.
  assert.deepEqual(save.warnings.map((entry) => entry.key), ['clean']);
  assert.match(save.warnings[0].message, /pipeline clean calls child and cannot run until it is fixed/);

  assert.equal(h.calls.writeCallers(save.callers), 3);
  const stored = h.problemsOf(caller);
  assert.equal(stored[0].message, 'kept');
  assert.ok(codes(stored).includes(CALL_PROBLEMS.inputType));
  assert.ok(codes(stored).includes(CALL_PROBLEMS.outputUnknown));
  assert.ok(codes(h.problemsOf(clean)).includes(CALL_PROBLEMS.inputType));
  assert.ok(codes(h.problemsOf(draft)).length > 0);

  // The child is put back: the callers' call problems go, the other problem stays.
  h.setModel(child, changed);
  const back = h.calls.checkSave({ id: child, key: 'child', model: leaf(), state: 'active' });
  h.calls.writeCallers(back.callers);
  assert.deepEqual(h.problemsOf(caller).map((problem) => problem.message), ['kept']);
  assert.deepEqual(h.problemsOf(clean), []);
});

test('deleting or drafting a child makes its callers\' problems say so', () => {
  const h = setup();
  const child = h.addPipeline('child', leaf());
  const caller = h.addPipeline('caller', calls('child'));
  const drafted = h.calls.checkSave({ id: child, key: 'child', model: leaf(), state: 'draft' });
  assert.deepEqual(codes(drafted.callers[0].problems), [CALL_PROBLEMS.childDraft]);
  const removed = h.calls.checkSave({ id: child, key: 'child', deleted: true });
  assert.deepEqual(codes(removed.callers[0].problems), [CALL_PROBLEMS.missing]);
  assert.equal(removed.callers[0].id, caller);
  assert.deepEqual(removed.problems, []);
});

test('a pipeline in use: its active callers and the live runs that pin it', () => {
  const h = setup();
  const child = h.addPipeline('child', leaf());
  const top = h.addPipeline('top', calls('child'));
  h.addPipeline('drafted', calls('child'), { state: 'draft' });
  assert.deepEqual(h.calls.inUse(child), { callers: ['top'], runs: [] });
  const live = h.addRun({ pipeline_id: top, pins: { pins: { [child]: 1 }, keys: { child } } });
  h.addRun({ pipeline_id: top, state: 'succeeded', pins: { pins: { [child]: 1 }, keys: { child } } });
  assert.deepEqual(h.calls.inUse(child).runs, [{ runId: live.id, seq: live.seq, pipelineKey: 'top' }]);
  assert.deepEqual(h.calls.callsOf('child', leaf()), { calls: [], calledBy: ['drafted', 'top'] });
  assert.deepEqual(h.calls.callsOf('top', calls('child')).calls, ['child']);
});

test('pins of a call tree: none without calls, every level once, and the reason a root waits', () => {
  const h = setup();
  assert.deepEqual(h.calls.pinTree(leaf()), { pins: null });
  const leafId = h.addPipeline('leafy', leaf(), { version: 4 });
  const mid = h.addPipeline('mid', calls('leafy'), { version: 2 });
  assert.deepEqual(h.calls.pinTree(calls('mid')), { pins: { pins: { [mid]: 2, [leafId]: 4 }, keys: { mid, leafy: leafId } } });

  h.setModel(leafId, leaf(), 'draft');
  assert.deepEqual(h.calls.pinTree(calls('mid')), { wait: 'pipeline not usable: leafy is a draft' });
  h.setModel(leafId, leaf({ inputs: [{ name: 'topic', type: 'number' }] }));
  assert.deepEqual(h.calls.pinTree(calls('mid')), { wait: 'pipeline not usable: leafy ports changed' });
  h.remove(leafId);
  assert.deepEqual(h.calls.pinTree(calls('mid')), { wait: 'pipeline not usable: leafy is deleted' });
  assert.deepEqual(h.calls.pinTree(calls('nobody')), { wait: 'pipeline not usable: nobody is missing' });
});

test('a child takes the root\'s pin, also after its key was deleted and used again', () => {
  const h = setup();
  const old = h.addPipeline('child', leaf(), { version: 3 });
  const top = h.addPipeline('top', calls('child'));
  const root = h.addRun({ pipeline_id: top, pins: { pins: { [old]: 3 }, keys: { child: old } } });
  const mid = h.addRun({ pipeline_id: old, parent_run_id: root.id, parent_step_id: 'stp_x' });
  h.remove(old);
  const fresh = h.addPipeline('child', leaf(), { version: 1 });
  assert.deepEqual(h.calls.childPin(root, 'child'), { pipelineId: old, rev: 3, pinned: true });
  assert.deepEqual(h.calls.childPin(mid, 'child'), { pipelineId: old, rev: 3, pinned: true });
  const unpinned = h.addRun({ pipeline_id: top });
  assert.deepEqual(h.calls.childPin(unpinned, 'child'), { pipelineId: fresh, rev: 1, pinned: false });
  assert.equal(h.calls.childPin(unpinned, 'nobody'), null);

  assert.equal(h.calls.updateRootPin(root.id, old, 5), true);
  assert.equal(h.calls.updateRootPin(root.id, old, 5), false);
  assert.equal(h.calls.updateRootPin(root.id, fresh, 2), false);
  assert.deepEqual(h.calls.childPin(root, 'child').rev, 5);
});

test('the run-time guard: three levels pass, a fourth is CALL_TOO_DEEP; a cycle and a full tree are refused', () => {
  const h = setup();
  const a = h.addPipeline('a', calls('b'));
  const b = h.addPipeline('b', calls('c'));
  const c = h.addPipeline('c', leaf());
  const root = h.addRun({ pipeline_id: a });
  const child = h.addRun({ pipeline_id: b, parent_run_id: root.id, parent_step_id: 'stp_a' });
  assert.equal(h.calls.guard(root, b), null);
  assert.equal(h.calls.guard(child, c), null);
  const grandchild = h.addRun({ pipeline_id: c, parent_run_id: child.id, parent_step_id: 'stp_b' });
  assert.equal(grandchild.depth, 2);
  assert.equal(h.calls.guard(grandchild, c).code, CALL_ERRORS.tooDeep);
  assert.equal(h.calls.guard(child, a).code, CALL_ERRORS.cycle);
  assert.equal(h.calls.guard(child, b).code, CALL_ERRORS.cycle);

  const full = { runById: () => null, treeSize: () => 999 };
  assert.equal(callGuard(full, root, b).code, CALL_ERRORS.treeFull);
  assert.equal(callGuard({ ...full, treeSize: () => 998 }, root, b), null);
});

test('the tree of a run: parent with its step, root, and children', () => {
  const h = setup();
  const a = h.addPipeline('a', calls('b'));
  const b = h.addPipeline('b', leaf());
  const root = h.addRun({ pipeline_id: a });
  const child = h.addRun({ pipeline_id: b, parent_run_id: root.id, parent_step_id: 'stp_a' });
  assert.deepEqual(h.calls.treeOf(root.id), {
    parent: null,
    root: null,
    children: [{ runId: child.id, seq: 1, pipelineId: b, pipelineKey: 'b', state: 'running', stepId: 'stp_a' }],
  });
  const tree = h.calls.treeOf(child.id);
  assert.deepEqual(tree.parent, { runId: root.id, seq: 1, pipelineId: a, pipelineKey: 'a', state: 'running', stepId: 'stp_a' });
  assert.equal(tree.root.runId, root.id);
  assert.deepEqual(tree.children, []);
  assert.deepEqual(h.calls.treeOf('nope'), { parent: null, root: null, children: [] });
  assert.deepEqual(h.calls.changeDetail(child.id), { parentRun: root.id });
  assert.deepEqual(h.calls.changeDetail(root.id), {});
});

test('the pipeline step: starts its child with the parent and waits for it as a container', () => {
  const h = setup();
  const child = h.addPipeline('child', leaf(), { version: 2 });
  const top = h.addPipeline('top', calls('child'));
  const root = h.addRun({ pipeline_id: top, pins: { pins: { [child]: 2 }, keys: { child } } });
  const ctx = ctxOf(root);
  h.calls.handler.start(ctx);
  assert.equal(h.triggered.length, 1);
  assert.deepEqual(h.triggered[0], {
    pipeline: child,
    source: { kind: 'pipeline', parentRunId: root.id, parentStepId: 'stp_1', segment: 'call' },
    inputs: { topic: 'cats' },
    parent: { runId: root.id, stepId: 'stp_1' },
  });
  const childRunId = ctx.state().childRunId;
  assert.ok(childRunId);
  assert.deepEqual(ctx.did, [['wait', 'child run 1 running', { children: true }]]);

  // A change of another run is ignored; the child's own changes update the wait; its success completes the step.
  h.calls.handler.onEvent(ctx, { kind: 'child_run_changed', data: { childRunId: 'run_other' } });
  h.setRun(childRunId, { state: 'holding' });
  h.calls.handler.onEvent(ctx, { kind: 'child_run_changed', data: { childRunId } });
  assert.deepEqual(ctx.did.at(-1), ['wait', 'child run 1 waiting for the owner', { children: true }]);
  h.calls.handler.onEvent(ctx, { kind: 'agent_reply', data: {} });
  assert.equal(ctx.did.length, 2);
  h.setRun(childRunId, { state: 'succeeded', outputs_json: JSON.stringify({ draft: 'done' }) });
  h.calls.handler.onEvent(ctx, { kind: 'child_run_ended', data: { childRunId } });
  assert.deepEqual(ctx.did.at(-1), ['complete', { draft: 'done' }]);
});

test('the pipeline step: a failed child fails it for retry; a child cancelled by hand fails it without retry', () => {
  const h = setup();
  const child = h.addPipeline('child', leaf());
  const top = h.addPipeline('top', calls('child'));
  const root = h.addRun({ pipeline_id: top });
  const failed = ctxOf(root, { stepId: 'stp_f' });
  h.calls.handler.start(failed);
  h.setRun(failed.state().childRunId, { state: 'failed', error_json: JSON.stringify({ code: 'boom', message: 'it broke' }) });
  h.calls.handler.onEvent(failed, { kind: 'child_run_ended', data: { childRunId: failed.state().childRunId } });
  assert.deepEqual(failed.did.at(-1), ['fail', { code: 'child_failed', message: 'child run 1 of child failed: it broke' }]);

  const cancelled = ctxOf(root, { stepId: 'stp_c' });
  h.calls.handler.start(cancelled);
  h.setRun(cancelled.state().childRunId, { state: 'cancelled' });
  h.calls.handler.onEvent(cancelled, { kind: 'child_run_ended', data: { childRunId: cancelled.state().childRunId } });
  assert.deepEqual(cancelled.did.at(-1), ['fail', { code: 'child_cancelled', message: 'child run 2 of child was cancelled', retry: false }]);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ?').get(child).n, 2);
});

test('the pipeline step: the guard and a skipped child fail it before it waits', () => {
  const h = setup();
  const a = h.addPipeline('a', calls('b'));
  const b = h.addPipeline('b', calls('c'));
  h.addPipeline('c', calls('d'));
  h.addPipeline('d', leaf());
  const root = h.addRun({ pipeline_id: a });
  const child = h.addRun({ pipeline_id: b, parent_run_id: root.id, parent_step_id: 'stp_a' });
  const grandchild = h.addRun({ pipeline_id: b, parent_run_id: child.id, parent_step_id: 'stp_b' });
  const deep = ctxOf(grandchild, { key: 'd' });
  h.calls.handler.start(deep);
  assert.equal(h.triggered.length, 0);
  assert.equal(deep.did[0][0], 'fail');
  assert.equal(deep.did[0][1].code, CALL_ERRORS.tooDeep);
  assert.equal(deep.did[0][1].retry, false);

  h.triggerAnswer = () => ({ ok: false, runId: 'run_s', seq: 9, state: 'skipped', code: 'paused', reason: 'paused' });
  const skipped = ctxOf(root, { key: 'b' });
  h.calls.handler.start(skipped);
  assert.deepEqual(skipped.did, [['fail', { code: 'paused', message: 'the child run of b did not start: paused' }]]);

  // The engine's own guard (a save raced the handler's) refuses without retry too.
  h.triggerAnswer = () => ({ ok: false, state: null, code: CALL_ERRORS.cycle, reason: 'the called pipeline is already among the calling runs' });
  const raced = ctxOf(root, { key: 'b' });
  h.calls.handler.start(raced);
  assert.deepEqual(raced.did, [['fail', { code: CALL_ERRORS.cycle, message: 'the child run of b did not start: the called pipeline is already among the calling runs', retry: false }]]);

  const missing = ctxOf(root, { key: 'nobody' });
  h.calls.handler.start(missing);
  assert.equal(missing.did[0][1].code, CALL_PROBLEMS.missing);
});

test('the pipeline step\'s end cancels its child, queued or running, and never an ended one', () => {
  const h = setup();
  h.addPipeline('child', leaf());
  const top = h.addPipeline('top', calls('child'));
  const root = h.addRun({ pipeline_id: top });
  const ctx = ctxOf(root);
  h.calls.handler.start(ctx);
  const childRunId = ctx.state().childRunId;
  h.setRun(childRunId, { state: 'queued' });
  h.calls.handler.cancel(ctx);
  assert.deepEqual(h.controlled, [{ runId: childRunId, action: 'cancel', actor: { kind: 'pipeline', runId: root.id, stepId: 'stp_1' } }]);
  h.setRun(childRunId, { state: 'cancelled' });
  h.calls.handler.cancel(ctx);
  assert.equal(h.controlled.length, 1);
});

test('the pipeline step after a restart: finds its child, settles an ended one, or starts again', () => {
  const h = setup();
  const child = h.addPipeline('child', leaf());
  const top = h.addPipeline('top', calls('child'));
  const root = h.addRun({ pipeline_id: top });
  const existing = h.addRun({ pipeline_id: child, parent_run_id: root.id, parent_step_id: 'stp_1' });
  const found = ctxOf(root);
  h.calls.handler.restore(found);
  assert.equal(found.state().childRunId, existing.id);
  assert.deepEqual(found.did, [['wait', 'child run 1 running', { children: true }]]);
  assert.equal(h.triggered.length, 0);

  h.setRun(existing.id, { state: 'succeeded', outputs_json: '{"draft":"x"}' });
  const ended = ctxOf(root);
  h.calls.handler.restore(ended);
  assert.deepEqual(ended.did, [['complete', { draft: 'x' }]]);

  const none = ctxOf(root, { stepId: 'stp_2' });
  h.calls.handler.restore(none);
  assert.equal(h.triggered.length, 1);
});

test('hooks: a child\'s end and its run changes go to the parent step; nothing else does', () => {
  const h = setup();
  const child = h.addPipeline('child', leaf());
  const top = h.addPipeline('top', calls('child'));
  const root = h.addRun({ pipeline_id: top });
  const run = h.addRun({ pipeline_id: child, parent_run_id: root.id, parent_step_id: 'stp_1' });
  h.calls.onRunEnded({ id: run.id, state: 'succeeded', parentStepId: 'stp_1' });
  h.calls.onRunEnded({ id: root.id, state: 'succeeded', parentStepId: null });
  assert.deepEqual(h.noted, [{ kind: 'child_run_ended', stepId: 'stp_1', childRunId: run.id, state: 'succeeded' }]);

  h.calls.onChange({ change: 'run_started', runId: run.id }, { level: 'run' });
  h.calls.onChange({ change: 'run_ended', runId: run.id }, { level: 'run' });
  h.calls.onChange({ change: 'step_started', runId: run.id }, { level: 'step' });
  h.calls.onChange({ change: 'run_started', runId: root.id }, { level: 'run' });
  assert.deepEqual(h.noted.slice(1), [{ kind: 'child_run_changed', stepId: 'stp_1', childRunId: run.id }]);
  // A child cancelled while queued has no onRunEnded: its run_ended stands in.
  h.calls.onChange({ change: 'run_ended', runId: run.id, from: 'queued', to: 'cancelled' }, { level: 'run' });
  assert.deepEqual(h.noted.slice(2), [{ kind: 'child_run_changed', stepId: 'stp_1', childRunId: run.id }]);

  h.calls.register();
  assert.equal(h.registered.type, 'pipeline');
  assert.equal(h.registered.handler, h.calls.handler);
  assert.equal(h.hooks.onRunEnded, h.calls.onRunEnded);
});

test('a maintainer\'s fix of a child: the child run and the root\'s pin move in one transaction; a root run moves alone', () => {
  const h = setup();
  const told = [];
  const asked = [];
  h.engine.repinRun = (runId, rev, actor, { inTx = false } = {}) => {
    asked.push({ runId, rev, actor: actor.kind, inTx });
    const from = h.db.prepare('SELECT rev FROM pipeline_runs WHERE id = ?').get(runId).rev;
    h.setRun(runId, { rev });
    const after = () => told.push([runId, from, rev]);
    if (!inTx) after();
    return { ok: true, runId, rev, from, ...(inTx ? { after } : {}) };
  };
  const child = h.addPipeline('child', leaf(), { version: 3 });
  const top = h.addPipeline('top', calls('child'));
  const root = h.addRun({ pipeline_id: top, pins: { pins: { [child]: 3 }, keys: { child } } });
  const kid = h.addRun({ pipeline_id: child, rev: 3, parent_run_id: root.id, parent_step_id: 'stp_call' });

  const moved = h.calls.repinCaseRun(kid.id, 4, { kind: 'maintainer' });
  assert.deepEqual(moved, { ok: true, runId: kid.id, rev: 4, from: 3, rootPin: true });
  assert.deepEqual(asked, [{ runId: kid.id, rev: 4, actor: 'maintainer', inTx: true }]);
  assert.equal(h.calls.childPin(root, 'child').rev, 4);
  // Told once, after the commit.
  assert.deepEqual(told, [[kid.id, 3, 4]]);

  // The root's pin cannot move (its scripts' pins throw): the child keeps its revision too.
  h.setRun(root.id, { pins_json: JSON.stringify({ pins: { [child]: 4 }, keys: { child }, scripts: {} }) });
  h.engine.treeScriptPins = () => { throw new Error('scripts gone'); };
  assert.throws(() => h.calls.repinCaseRun(kid.id, 5, { kind: 'maintainer' }), /scripts gone/);
  assert.equal(h.db.prepare('SELECT rev FROM pipeline_runs WHERE id = ?').get(kid.id).rev, 4);
  assert.equal(h.calls.childPin(root, 'child').rev, 4);
  assert.equal(told.length, 1);

  // A root run: the engine's own re-pin, no pins touched.
  const own = h.addRun({ pipeline_id: child, rev: 3 });
  assert.deepEqual(h.calls.repinCaseRun(own.id, 4, { kind: 'maintainer' }), { ok: true, runId: own.id, rev: 4, from: 3 });
  assert.equal(asked.at(-1).inTx, false);
  assert.deepEqual(told.at(-1), [own.id, 3, 4]);
});
