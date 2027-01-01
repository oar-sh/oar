import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { tEn } from './i18n-test-helper.mjs';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { nodeSize } from './pipeline-canvas.mjs';
import { createRunViewer } from './pipeline-run-viewer-ui.mjs';

// The run viewer's controller over a fake relay: what it asks for, what it
// keeps, and what the Runs tab shows.

const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
globalThis.Element ??= window.Element;
const schema = JSON.parse(JSON.stringify(pipelineSchema()));
const runRef = (pipeline, seq) => tEn('pipelines.runView.runRef', { pipeline, seq });

const TEXT = (extra = '') => [
  '---',
  'pipeline: demo',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  design:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: board, type: text }]',
  extra,
  '---',
  '',
].filter((line) => line !== '').join('\n') + '\n';
const HEAD = { id: 'ppl_1', key: 'demo', version: 2, model: parsePipelineText(TEXT('  after:\n    type: agent\n    inputs: { board: design.board }')).model };
const OLD_MODEL = parsePipelineText(TEXT()).model;

const run = (seq, extra = {}) => ({ id: `run_${seq}`, pipelineId: 'ppl_1', pipelineKey: 'demo', seq, rev: 2, state: 'running', trigger: { kind: 'manual' }, inputs: { id: 'one' }, holds: [], ...extra }); // i18n-ignore: state and hold values are data
const step = (segment, attempt, state, extra = {}) => ({ id: `stp_${segment}_${attempt}`, runId: 'run_2', segment, itemKey: '', attempt, state, superseded: false, conversationId: `conv-${segment}`, inputs: { id: 'one' }, outputs: null, error: null, ...extra });

function setup({ steps = [step('design', 1, 'running')], runRev = 2, more = {}, onPaint = null, confirm = () => true } = {}) { // i18n-ignore: state and hold values are data
  const calls = [];
  const opened = [];
  const elsewhere = [];
  let paints = 0;
  const timers = { pending: [], setTimeout(fn) { this.pending.push(fn); return this.pending.length; }, clearTimeout() { this.pending.length = 0; } };
  const answers = {
    'GET /api/pipelines/ppl_1/runs': () => ({ runs: [run(2), run(1, { state: 'succeeded' })], nextBefore: 1 }),
    'GET /api/pipelines/ppl_1/runs?before=1': () => ({ runs: [run(0, { state: 'failed' })], nextBefore: null }), // i18n-ignore: state and hold values are data
    'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { rev: runRev }), steps }),
    'GET /api/pipelines/ppl_1/revisions/1': () => ({ revision: { rev: 1, text: TEXT() } }),
    'POST /api/pipelines/check': () => ({ model: OLD_MODEL }),
    'GET /api/pipelines/ppl_1/runs/run_2/steps/stp_design_1/log': () => ({ exists: true, text: 'working', hasMoreBefore: false }),
    ...more,
  };
  const request = async (method, url, body) => {
    calls.push(`${method} ${url}`);
    const answer = answers[`${method} ${url}`];
    return answer ? { ok: true, body: answer(body) } : { ok: false, status: 404, error: 'not here', code: 'NOPE' };
  };
  const viewer = createRunViewer({
    request,
    pipelineUrl: (id, rest = '') => `/api/pipelines/${encodeURIComponent(id)}${rest}`,
    repaint: () => { paints += 1; onPaint?.(); },
    openSession: (id) => opened.push(id),
    openPipelineRun: (pipelineId, runId) => elsewhere.push(`${pipelineId}/${runId}`),
    confirm,
    timers,
  });
  viewer.reset('ppl_1');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const draw = ({ narrow = false } = {}) => {
    const host = doc.createElement('div');
    host.append(viewer.body(doc, { pipeline: HEAD, schema, view: { x: 0, y: 0, k: 1 }, narrow }));
    return host;
  };
  const click = (host, selector) => viewer.handleClick(host.querySelector(selector), HEAD);
  return { viewer, calls, opened, elsewhere, timers, settle, draw, click, paints: () => paints };
}

// run_2 of demo is a child of main run 3 (step stp_call) and calls sub run 4 from its design step.
const ref = (runId, pipelineId, pipelineKey, seq, state, extra = {}) => ({ runId, seq, pipelineId, pipelineKey, state, parentRunId: null, parentStepId: null, depth: 0, ...extra });
const TREE = {
  rootRunId: 'run_m3',
  truncated: false,
  runs: [
    ref('run_m3', 'ppl_main', 'main', 3, 'running'), // i18n-ignore: state and hold values are data
    ref('run_2', 'ppl_1', 'demo', 2, 'running', { parentRunId: 'run_m3', parentStepId: 'stp_call', depth: 1 }), // i18n-ignore: state and hold values are data
    ref('run_s4', 'ppl_sub', 'sub', 4, 'queued', { parentRunId: 'run_2', parentStepId: 'stp_design_1', depth: 2 }), // i18n-ignore: state and hold values are data
    ref('run_1', 'ppl_1', 'demo', 1, 'succeeded', { parentRunId: 'run_m3', parentStepId: 'stp_call_old', depth: 1 }),
  ],
};
const CHILD_ANSWERS = {
  'GET /api/pipelines/ppl_1/runs': () => ({
    runs: [run(2, { parentRunId: 'run_m3', parentStepId: 'stp_call', parent: { runId: 'run_m3', seq: 3, pipelineId: 'ppl_main', pipelineKey: 'main', state: 'running', stepId: 'stp_call' } }), run(1, { state: 'succeeded' })], // i18n-ignore: state and hold values are data
    nextBefore: null,
  }),
  'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { parentRunId: 'run_m3', parentStepId: 'stp_call', rootRunId: 'run_m3', depth: 1 }), steps: [step('design', 1, 'running', { conversationId: null })], tree: TREE }), // i18n-ignore: state and hold values are data
  'GET /api/pipelines/ppl_1/runs/run_1': () => ({ run: run(1, { state: 'succeeded' }), steps: [], tree: TREE }),
};

test('a child run\'s row says whose child it is; its link opens the parent in that pipeline\'s editor', async () => {
  const t = setup({ more: CHILD_ANSWERS });
  t.viewer.show(HEAD);
  await t.settle();
  const host = t.draw();
  const link = host.querySelector('.pipeline-run-row[data-run-id="run_2"] [data-run-open-run]');
  assert.equal(link.textContent, tEn('pipelines.runView.childOf', { run: runRef('main', 3) }));
  assert.equal(link.dataset.runOpenPipeline, 'ppl_main');
  assert.equal(host.querySelector('.pipeline-run-row[data-run-id="run_1"] [data-run-open-run]'), null, 'a run of its own has no parent link');
  assert.equal(t.viewer.handleKey({ target: link, key: 'Enter', preventDefault() {} }, HEAD), false, 'Enter on the link is the link\'s');
  assert.equal(t.click(host, '.pipeline-run-row[data-run-id="run_2"] [data-run-open-run]'), true);
  assert.deepEqual(t.elsewhere, ['ppl_main/run_m3']);
  assert.equal(t.viewer.openRunId(), '', 'the row under the link did not open');
});

test('an open child run: its parent in the head, the call tree from the root, a step opens the child run it started', async () => {
  const t = setup({ more: CHILD_ANSWERS });
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  let host = t.draw();
  assert.equal(host.querySelector('.pipeline-run-head .pipeline-row-facts [data-run-open-run]').textContent, tEn('pipelines.runView.childOf', { run: runRef('main', 3) }));
  const tree = host.querySelector('.pipeline-run-head > .pipeline-run-values:last-child');
  assert.equal(tree.querySelector('h3').textContent, tEn('pipelines.runView.callTree'));
  assert.deepEqual([...tree.querySelectorAll('li')].map((item) => item.firstChild.textContent), [runRef('main', 3), tEn('pipelines.runView.thisRun', { run: runRef('demo', 2) }), runRef('sub', 4), runRef('demo', 1)]);
  assert.equal(tree.querySelector('li li li').firstChild.textContent, runRef('sub', 4), 'the grandchild sits under its parent');

  t.viewer.selectSegment('design');
  await t.settle();
  host = t.draw();
  const open = host.querySelector('.pipeline-step-detail [data-run-open-run]');
  assert.equal(open.textContent, tEn('pipelines.step.openChildRun', { run: runRef('sub', 4) }));
  assert.doesNotMatch(host.querySelector('.pipeline-step-detail').textContent, /This step has no session/);
  assert.equal(t.click(host, '.pipeline-step-detail [data-run-open-run]'), true);
  assert.deepEqual(t.elsewhere, ['ppl_sub/run_s4']);

  // A run of this pipeline in the tree opens here.
  assert.equal(t.click(t.draw(), '.pipeline-run-tree [data-run-open-run="run_1"]'), true);
  assert.equal(t.viewer.openRunId(), 'run_1');
  assert.deepEqual(t.elsewhere, ['ppl_sub/run_s4']);
});

test('an edge of a run in the open run\'s call tree reloads the open run, not the list; another tree\'s is ignored', async () => {
  const t = setup({ more: CHILD_ANSWERS });
  t.viewer.show(HEAD);
  await t.settle();
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  const before = t.calls.length;
  t.viewer.noteChange({ action: 'run', pipelineId: 'ppl_sub', runId: 'run_s9', rootRunId: 'run_other' }, HEAD);
  assert.equal(t.timers.pending.length, 0);
  t.viewer.noteChange({ action: 'run', pipelineId: 'ppl_sub', runId: 'run_s4', rootRunId: 'run_m3' }, HEAD);
  assert.equal(t.timers.pending.length, 1);
  t.timers.pending.shift()();
  await t.settle();
  assert.deepEqual(t.calls.slice(before), ['GET /api/pipelines/ppl_1/runs/run_2']);
});

test('the Runs tab: the list loads once, older runs on request', async () => {
  const t = setup();
  t.viewer.show(HEAD);
  await t.settle();
  let host = t.draw();
  assert.deepEqual([...host.querySelectorAll('.pipeline-run-row')].map((row) => row.dataset.runId), ['run_2', 'run_1']);
  t.viewer.show(HEAD);
  await t.settle();
  assert.equal(t.calls.filter((call) => call === 'GET /api/pipelines/ppl_1/runs').length, 1, 'shown again, not loaded again');
  assert.equal(t.click(host, '[data-run-older]'), true);
  await t.settle();
  host = t.draw();
  assert.deepEqual([...host.querySelectorAll('.pipeline-run-row')].map((row) => row.dataset.runId), ['run_2', 'run_1', 'run_0']);
  assert.equal(host.querySelector('[data-run-older]'), null);
});

test('a run opens on the canvas with its states, a segment picked shows its step with the log', async () => {
  const t = setup();
  t.viewer.show(HEAD);
  await t.settle();
  assert.equal(t.click(t.draw(), '.pipeline-run-row[data-run-id="run_2"]'), true);
  await t.settle();
  let host = t.draw();
  assert.equal(t.viewer.openRunId(), 'run_2');
  const node = host.querySelector('.pipeline-node[data-node="design"]');
  assert.ok(node.classList.contains('is-state-running'));
  assert.ok(host.querySelector('.pipeline-wire[data-wire="inputs.id>design.id"]').classList.contains('is-active'));
  assert.ok(host.querySelector('.pipeline-canvas.is-read-only'));
  assert.ok(host.querySelector('.pipeline-side .pipeline-step-list'));
  assert.ok(!t.calls.includes('POST /api/pipelines/check'), 'the head\'s own model, nothing read again');

  t.viewer.selectSegment('design');
  await t.settle();
  host = t.draw();
  assert.equal(host.querySelector('.pipeline-step-detail .pipeline-run-log').textContent, 'working');
  assert.ok(host.querySelector('.pipeline-node[data-node="design"]').classList.contains('is-selected'));
  assert.equal(t.click(host, '[data-run-open-session]'), true);
  assert.deepEqual(t.opened, ['conv-design']);
  assert.equal(t.click(host, '[data-run-step-back]'), true);
  host = t.draw();
  assert.equal(host.querySelector('.pipeline-step-detail'), null);
  assert.equal(t.click(host, '[data-run-back]'), true);
  assert.equal(t.viewer.openRunId(), '');
});

test('a run on an older revision is drawn from that revision', async () => {
  const t = setup({ runRev: 1 });
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  await t.settle();
  assert.ok(t.calls.includes('GET /api/pipelines/ppl_1/revisions/1'));
  assert.ok(t.calls.includes('POST /api/pipelines/check'));
  const host = t.draw();
  assert.equal(host.querySelector('.pipeline-node[data-node="after"]'), null, 'the head\'s later segment is not in revision 1');
  assert.ok(host.querySelector('.pipeline-node[data-node="design"]'));
  assert.match(host.querySelector('.pipeline-version').textContent, /revision 1 \(the pipeline is at 2 now\)/);
});

test('narrow: no canvas; the steps, then a step\'s detail with its back', async () => {
  const t = setup();
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  let host = t.draw({ narrow: true });
  assert.equal(host.querySelector('.pipeline-canvas'), null);
  assert.equal(t.click(host, '[data-run-step="stp_design_1"]'), true);
  await t.settle();
  host = t.draw({ narrow: true });
  assert.ok(host.querySelector('.pipeline-step-detail [data-run-step-back]'));
  assert.ok(t.calls.includes('GET /api/pipelines/ppl_1/runs/run_2/steps/stp_design_1/log'));
});

test('run edges of this pipeline reload the list and the open run, once per burst; others are ignored', async () => {
  const t = setup();
  t.viewer.show(HEAD);
  await t.settle();
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  const before = t.calls.length;
  t.viewer.noteChange({ action: 'run', pipelineId: 'ppl_9', runId: 'run_9' }, HEAD);
  t.viewer.noteChange({ action: 'update', pipelineId: 'ppl_1' }, HEAD);
  assert.equal(t.timers.pending.length, 0);
  t.viewer.noteChange({ action: 'run', pipelineId: 'ppl_1', runId: 'run_2' }, HEAD);
  t.viewer.noteChange({ action: 'run', pipelineId: 'ppl_1', runId: 'run_2' }, HEAD);
  assert.equal(t.timers.pending.length, 1, 'a burst is one reload');
  t.timers.pending.shift()();
  await t.settle();
  assert.deepEqual(t.calls.slice(before).filter((call) => !call.includes('/log')), ['GET /api/pipelines/ppl_1/runs', 'GET /api/pipelines/ppl_1/runs/run_2']);
});

test('a failed load says so; another pipeline\'s editor starts empty', async () => {
  const t = setup();
  t.viewer.openRun('run_404', HEAD);
  await t.settle();
  assert.match(t.draw().textContent, /The run could not be loaded: not here/);
  t.viewer.reset('ppl_2');
  assert.equal(t.viewer.openRunId(), '');
  t.viewer.show(HEAD);
  await t.settle();
  assert.match(t.draw().textContent, /The runs could not be loaded: not here/);
  assert.ok(t.paints() > 0);
});

test('Enter on a run\'s row opens it; other keys and other targets are not the viewer\'s', async () => {
  const t = setup();
  t.viewer.show(HEAD);
  await t.settle();
  const host = t.draw();
  const row = host.querySelector('.pipeline-run-row[data-run-id="run_1"]');
  let prevented = false;
  assert.equal(t.viewer.handleKey({ target: row, key: 'Enter', preventDefault: () => { prevented = true; } }, HEAD), true);
  assert.equal(prevented, true);
  assert.equal(t.viewer.openRunId(), 'run_1');
  assert.equal(t.viewer.handleKey({ target: row, key: 'a', preventDefault() {} }, HEAD), false);
  assert.equal(t.viewer.handleClick(doc.createElement('span'), HEAD), false);
});

test('a held run is answered in its head: an option posts its choice, a typed answer its text, a stale answer says so; the run loads again', async () => {
  const gate = { id: 'h1', kind: 'step', stepId: 'stp_design_1', cardId: 'ask_1', ask: { question: 'Approve?', detail: '', options: ['approve', 'redo'], typed: true } };
  let holds = [gate];
  const posted = [];
  let gone = false;
  const t = setup({
    more: {
      'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { state: holds.length ? 'holding' : 'running', holds }), steps: [step('design', 1, 'held')] }), // i18n-ignore: state and hold values are data
      'POST /api/pipelines/ppl_1/runs/run_2/holds/h1/answer': (body) => {
        posted.push(body);
        holds = [];
        return { ok: true, runId: 'run_2', holdId: 'h1' };
      },
    },
  });
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  let host = t.draw({ narrow: true });
  assert.deepEqual([...host.querySelectorAll('[data-run-hold-choice]')].map((node) => node.textContent), ['approve', 'redo']);
  // An empty typed answer is not sent.
  doc.body.replaceChildren(host);
  assert.equal(t.click(host, '[data-run-hold-typed]'), true);
  await t.settle();
  assert.deepEqual(posted, []);
  host = t.draw({ narrow: true });
  assert.equal(host.querySelector('[data-hold-id="h1"] .pipelines-problem').textContent, tEn('pipelines.runView.typeFirst'));
  // A typed answer, read from the page.
  doc.body.replaceChildren(host);
  host.querySelector('[data-run-hold-text="h1"]').value = 'looks good, ship it';
  assert.equal(t.click(host, '[data-run-hold-typed]'), true);
  await t.settle();
  await t.settle();
  assert.deepEqual(posted, [{ answer: 'looks good, ship it' }]);
  assert.equal(t.calls.filter((call) => call === 'GET /api/pipelines/ppl_1/runs/run_2').length, 2, 'the run loaded again');
  host = t.draw({ narrow: true });
  assert.equal(host.querySelector('.pipeline-hold-answer'), null, 'answered: the hold is gone');

  // A choice; answered meanwhile in the Inbox: the relay refuses, the view says so.
  holds = [{ ...gate, id: 'h2' }];
  const u = setup({
    more: {
      'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { state: 'holding', holds: gone ? [] : holds }), steps: [step('design', 1, 'held')] }), // i18n-ignore: state and hold values are data
    },
  });
  u.viewer.openRun('run_2', HEAD);
  await u.settle();
  host = u.draw();
  assert.equal(u.click(host, '[data-run-hold-choice="redo"]'), true);
  await u.settle();
  await u.settle();
  assert.ok(u.calls.includes('POST /api/pipelines/ppl_1/runs/run_2/holds/h2/answer'));
  host = u.draw();
  assert.match(host.querySelector('[data-hold-id="h2"] .pipelines-problem').textContent, /The answer was refused: not here/);
  gone = true;
});

test('a refresh while an answer is typed keeps the field\'s focus and caret (a phone keyboard stays open)', async () => {
  const gate = { id: 'h1', kind: 'step', stepId: 'stp_design_1', cardId: 'ask_1', ask: { question: 'Approve?', detail: '', options: [], typed: true } };
  let live = false;
  let t = null;
  t = setup({
    more: { 'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { state: 'holding', holds: [gate] }), steps: [step('design', 1, 'held')] }) }, // i18n-ignore: state and hold values are data
    // As the editor does: the Runs tab drawn again in place of the old one.
    onPaint: () => { if (live) doc.body.replaceChildren(t.draw({ narrow: true })); },
  });
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  live = true;
  doc.body.replaceChildren(t.draw({ narrow: true }));
  const field = doc.querySelector('[data-run-hold-text="h1"]');
  field.value = 'ship it today';
  field.focus();
  field.setSelectionRange(5, 7);
  // A run edge: the run loads again after a short while and is painted twice.
  t.viewer.noteChange({ action: 'run', pipelineId: 'ppl_1', runId: 'run_2' }, HEAD);
  t.timers.pending.shift()();
  await t.settle();
  await t.settle();
  const fresh = doc.querySelector('[data-run-hold-text="h1"]');
  assert.notEqual(fresh, field, 'the field was drawn again');
  assert.equal(fresh.value, 'ship it today');
  assert.equal(doc.activeElement, fresh, 'the new field has focus');
  assert.deepEqual([fresh.selectionStart, fresh.selectionEnd], [5, 7]);
  // A field without focus does not take it.
  fresh.blur();
  t.viewer.noteChange({ action: 'run', pipelineId: 'ppl_1', runId: 'run_2' }, HEAD);
  t.timers.pending.shift()();
  await t.settle();
  await t.settle();
  assert.equal(doc.activeElement, doc.body);
  live = false;
});

test('a run of a text without positions is laid out with the schema: tall cards do not overlap', async () => {
  const text = [
    '---',
    'pipeline: demo',
    'inputs:',
    '  - { name: id, type: text }',
    'segments:',
    '  a:',
    '    type: agent',
    '    inputs: { id: inputs.id }',
    '    outputs: [{ name: path, type: text }]',
    '  res:',
    '    type: resources',
    '    inputs: { path: a.path }',
    '  other:',
    '    type: script',
    '    command: [node, other.mjs]',
    '    inputs: { path: a.path }',
    '---',
    '',
  ].join('\n');
  const head = { ...HEAD, model: parsePipelineText(text).model };
  const t = setup({ steps: [step('a', 1, 'running')] }); // i18n-ignore: state and hold values are data
  t.viewer.openRun('run_2', head);
  await t.settle();
  doc.body.replaceChildren(t.viewer.body(doc, { pipeline: head, schema, view: { x: 0, y: 0, k: 1 } }));
  const model = t.viewer.canvasModel();
  const boxes = ['inputs', 'a', 'res', 'other'].map((node) => {
    const [x, y] = model.layout[node];
    return { node, x, y, ...nodeSize(model, schema, node) };
  });
  assert.ok(boxes.find((box) => box.node === 'res').height > 100, 'the resources card is tall: its outputs come from the schema');
  for (const [i, a] of boxes.entries()) {
    for (const b of boxes.slice(i + 1)) {
      const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
      assert.ok(apart, `${a.node} and ${b.node} overlap`);
    }
  }
  doc.body.replaceChildren();
});

test('the full run view names a maintainer gate\'s case by its step: the body hands the run\'s steps and model to the head', async () => {
  const gateHead = { ...HEAD, model: parsePipelineText(TEXT('  gate:\n    type: maintainer_gate\n    inputs: { board: design.board }\n    options: [approve, redo]')).model };
  const gate = { id: 'h1', kind: 'step', stepId: 'stp_gate_1', cardId: null, cardDeferred: true, since: '2026-12-18T08:00:00.000Z' };
  const t = setup({
    more: { 'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { state: 'holding', holds: [gate] }), steps: [step('design', 1, 'succeeded'), step('gate', 1, 'held')] }) }, // i18n-ignore: state and hold values are data
  });
  t.viewer.openRun('run_2', gateHead);
  await t.settle();
  const host = doc.createElement('div');
  host.append(t.viewer.body(doc, { pipeline: gateHead, schema, view: { x: 0, y: 0, k: 1 } }));
  assert.deepEqual([...host.querySelectorAll('.pipeline-case-line')].map((line) => line.textContent), [
    tEn('pipelines.runView.caseGateNamed', { segment: 'gate' }),
  ]);
});

test('the run head\'s controls: pause posts at once, stop and cancel ask first, a no sends nothing, a refusal shows under the buttons', async () => {
  const posted = [];
  const asked = [];
  let yes = false;
  let holds = [];
  const t = setup({
    confirm: (question) => { asked.push(question); return yes; },
    more: {
      'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { holds }), steps: [step('design', 1, 'running')] }), // i18n-ignore: state and hold values are data
      'POST /api/pipelines/ppl_1/runs/run_2/control': (body) => {
        posted.push(body);
        if (body.action === 'pause') holds = [{ id: 'h9', kind: 'paused', pending: true }]; // i18n-ignore: state and hold values are data
        return { ok: true, runId: 'run_2', action: body.action };
      },
    },
  });
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  let host = t.draw({ narrow: true });
  const shown = () => [...host.querySelectorAll('[data-run-control]')].map((node) => [node.dataset.runControl, node.textContent, node.disabled]);
  assert.deepEqual(shown(), [['pause', tEn('pipelines.shared.pause'), false], ['stop', tEn('common.action.stop'), false], ['cancel', tEn('common.action.cancel'), false]]);
  assert.equal(t.click(host, '[data-run-control="pause"]'), true);
  await t.settle();
  await t.settle();
  assert.deepEqual(posted, [{ action: 'pause' }]);
  assert.deepEqual(asked, []);
  host = t.draw({ narrow: true });
  assert.deepEqual(shown().map(([action]) => action), ['resume', 'stop', 'cancel']);
  // Stop asks; a no sends nothing.
  t.click(host, '[data-run-control="stop"]');
  await t.settle();
  assert.equal(asked.length, 1);
  assert.match(asked[0], /^Stop run 2\?/);
  assert.deepEqual(posted, [{ action: 'pause' }]);
  yes = true;
  t.click(host, '[data-run-control="cancel"]');
  await t.settle();
  await t.settle();
  assert.match(asked[1], /^Cancel run 2\?/);
  assert.deepEqual(posted, [{ action: 'pause' }, { action: 'cancel' }]);
  // A refusal: the relay's words under the buttons.
  const other = setup({
    more: { 'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2), steps: [step('design', 1, 'running')] }) }, // i18n-ignore: state and hold values are data
  });
  other.viewer.openRun('run_2', HEAD);
  await other.settle();
  other.click(other.draw({ narrow: true }), '[data-run-control="pause"]');
  await other.settle();
  await other.settle();
  assert.equal(other.draw({ narrow: true }).querySelector('.pipeline-run-controls .pipelines-problem').textContent, tEn('pipelines.runView.controlRefused', { error: 'not here' }));
});

test('a failed step the run holds for gets Retry with its step; an ended run has no controls', async () => {
  const posted = [];
  let state = 'holding';
  const t = setup({
    more: {
      'GET /api/pipelines/ppl_1/runs/run_2': () => ({ run: run(2, { state, holds: state === 'holding' ? [{ id: 'h2', kind: 'failure', stepId: 'stp_design_1' }] : [] }), steps: [step('design', 1, 'failed')] }), // i18n-ignore: state and hold values are data
      'POST /api/pipelines/ppl_1/runs/run_2/control': (body) => { posted.push(body); state = 'failed'; return { ok: true }; }, // i18n-ignore: state and hold values are data
    },
  });
  t.viewer.openRun('run_2', HEAD);
  await t.settle();
  let host = t.draw({ narrow: true });
  const retry = host.querySelector('[data-run-control="retry_step"]');
  assert.equal(retry.textContent, tEn('common.action.retry'));
  assert.equal(retry.dataset.runControlStep, 'stp_design_1');
  t.click(host, '[data-run-control="retry_step"]');
  await t.settle();
  await t.settle();
  assert.deepEqual(posted, [{ action: 'retry_step', step: 'stp_design_1' }]);
  host = t.draw({ narrow: true });
  assert.equal(host.querySelector('[data-run-control]'), null);
});
