import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

import { parsePipelineText } from '../../../shared/pipeline-format.mjs';
import { RUN_STATE_CLASSES } from './pipeline-canvas.mjs';
import { withAutoLayout } from './pipeline-model-edit.mjs';
import {
  PIPELINE_RUN_VIEWER_CSS,
  RUN_STATE_TEXT,
  answerableHolds,
  caseLines,
  STEP_STATE_TEXT,
  activePathFor,
  activeWiresFor,
  childOfText,
  childRunsOf,
  durationText,
  holdText,
  isFileRef,
  isRunEdgeOf,
  newestSteps,
  pickStep,
  prettyJson,
  renderHoldAnswers,
  renderRunBody,
  renderRunHead,
  renderRunList,
  renderRunTree,
  renderStepDetail,
  refusedText,
  relayReadText,
  renderStepList,
  renderValues,
  renderRunControls,
  runControlConfirm,
  runControlsFor,
  runLabel,
  runRefText,
  runTime,
  stepStateText,
  stepStatesFor,
  useFileRefView,
} from './pipeline-run-viewer.mjs';

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;
const runRef = (pipeline, seq) => tEn('pipelines.runView.runRef', { pipeline, seq });
const caseStep = (segment) => tEn('pipelines.runView.caseStepNamed', { segment });
const caseGate = (segment) => tEn('pipelines.runView.caseGateNamed', { segment });

const MODEL = withAutoLayout(parsePipelineText([
  '---',
  'pipeline: demo',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  design:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: board, type: image }]',
  '  gate:',
  '    type: owner_gate',
  '    inputs: { board: design.board }',
  '    options: [approve, redo]',
  '    on: { redo: design }',
  '  after:',
  '    type: agent',
  '    inputs: { board: design.board }',
  '---',
  '',
].join('\n')).model);

const step = (segment, attempt, state, extra = {}) => ({
  id: `stp_${segment}_${attempt}`,
  runId: 'run_1',
  segment,
  itemKey: '',
  attempt,
  state,
  superseded: false,
  conversationId: null,
  inputs: null,
  outputs: null,
  error: null,
  feedback: null,
  ...extra,
});

const RUN = {
  id: 'run_1', pipelineId: 'ppl_1', pipelineKey: 'demo', seq: 7, rev: 3, state: 'holding', manualStart: false,
  trigger: { kind: 'manual' }, inputs: { id: 'one' }, outputs: null, error: null,
  holds: [{ kind: 'step', stepId: 'stp_gate_1', since: '2026-12-18T08:00:00.000Z' }],
  waitReason: null, createdAt: '2026-12-18T08:00:00.000Z', startedAt: '2026-12-18T08:00:01.000Z', endedAt: null,
};

test('the state words: ok for succeeded, held for a holding run, every engine state named', () => {
  assert.equal(RUN_STATE_TEXT.succeeded, tEn('pipelines.runView.state.succeeded'));
  assert.equal(RUN_STATE_TEXT.holding, tEn('common.state.held'));
  assert.equal(STEP_STATE_TEXT.succeeded, tEn('pipelines.step.state.succeeded'));
  for (const state of ['waiting', 'ready', 'running', 'succeeded', 'failed', 'skipped', 'held', 'cancelled']) { // i18n-ignore: state, hold and route values are data
    assert.ok(STEP_STATE_TEXT[state], state);
    assert.ok(RUN_STATE_CLASSES.includes(state), `the canvas has a class for ${state}`);
  }
  assert.equal(runLabel(RUN), tEn('pipelines.runView.runLabel', { seq: 7 }));
});

test('each segment\'s newest step: a later attempt wins, a superseded row gives way, items wait for part 2', () => {
  const steps = [
    step('design', 1, 'failed'), // i18n-ignore: state, hold and route values are data
    step('design', 2, 'succeeded'),
    step('gate', 1, 'succeeded', { superseded: true }),
    step('gate', 2, 'held'), // i18n-ignore: state, hold and route values are data
    step('after', 1, 'running', { itemKey: 'split#0' }), // i18n-ignore: state, hold and route values are data
  ];
  const newest = newestSteps(steps);
  assert.deepEqual([...newest].map(([segment, row]) => `${segment}#${row.attempt}`), ['design#2', 'gate#2']);
  const superseded = newestSteps([step('design', 2, 'succeeded', { superseded: true }), step('design', 1, 'failed')]); // i18n-ignore: state, hold and route values are data
  assert.equal(superseded.get('design').attempt, 1, 'a row that is not superseded wins over a newer superseded one');
});

test('the canvas hook: state, attempt and label per segment; a held gate says waiting', () => {
  const states = stepStatesFor(MODEL, [step('design', 2, 'succeeded'), step('gate', 1, 'held'), step('after', 1, 'cancelled')]); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(states.get('design'), { state: 'succeeded', attempt: 2, label: tEn('pipelines.step.state.succeeded') });
  assert.deepEqual(states.get('gate'), { state: 'held', attempt: 1, label: tEn('pipelines.step.state.waiting') }); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(states.get('after'), { state: 'cancelled', attempt: 1, label: tEn('pipelines.step.state.cancelled') }); // i18n-ignore: state, hold and route values are data
  const old = stepStatesFor(MODEL, [step('design', 1, 'succeeded', { superseded: true })]);
  assert.deepEqual(old.get('design'), { state: 'superseded', attempt: 1, label: tEn('pipelines.step.superseded') }); // i18n-ignore: state, hold and route values are data
});

test('the wires into a running step animate, and only those', () => {
  assert.deepEqual([...activeWiresFor(MODEL, [step('design', 1, 'running')])], ['inputs.id>design.id']); // i18n-ignore: state, hold and route values are data
  assert.deepEqual([...activeWiresFor(MODEL, [step('design', 1, 'succeeded'), step('after', 1, 'running')])], ['design.board>after.board']); // i18n-ignore: state, hold and route values are data
  assert.deepEqual([...activeWiresFor(MODEL, [step('gate', 1, 'held')])], []); // i18n-ignore: state, hold and route values are data
  assert.deepEqual([...activeWiresFor(null, [step('design', 1, 'running')])], []); // i18n-ignore: state, hold and route values are data
});

test('the path the run took: done, running, held and failed segments, the lines between them', () => {
  const at = (minute) => `2026-12-18T08:${String(minute).padStart(2, '0')}:00.000Z`;
  const steps = [
    step('design', 1, 'succeeded', { startedAt: at(1), endedAt: at(2) }),
    step('gate', 1, 'held', { startedAt: at(3) }), // i18n-ignore: state, hold and route values are data
  ];
  const path = activePathFor(MODEL, steps);
  assert.deepEqual([...path.nodes].sort(), ['design', 'gate', 'inputs']);
  assert.deepEqual([...path.wires].sort(), ['design.board>gate.board', 'inputs.id>design.id']);
  assert.deepEqual([...path.routes], [], 'the redo was not taken');
  // The gate said redo: design runs again after it, the route is on the path.
  const redo = activePathFor(MODEL, [
    step('design', 1, 'succeeded', { startedAt: at(1), endedAt: at(2), superseded: true }),
    step('gate', 1, 'succeeded', { startedAt: at(3), endedAt: at(4) }),
    step('design', 2, 'running', { startedAt: at(5) }), // i18n-ignore: state, hold and route values are data
  ]);
  assert.deepEqual([...redo.routes], ['gate>design']);
  assert.ok(!redo.wires.has('design.board>gate.board'), 'design runs again: its wire waits');
  // Waiting, skipped and superseded rows are off the path; no step, no path.
  assert.deepEqual([...activePathFor(MODEL, [step('design', 1, 'waiting')]).nodes], []); // i18n-ignore: state, hold and route values are data
  assert.deepEqual([...activePathFor(MODEL, [step('design', 1, 'failed'), step('after', 1, 'skipped')]).nodes].sort(), ['design', 'inputs']); // i18n-ignore: state, hold and route values are data
  assert.deepEqual([...activePathFor(null, []).wires], []);
});

test('the step shown: the one picked in the list, else the newest of the canvas pick', () => {
  const steps = [step('design', 1, 'failed'), step('design', 2, 'running')]; // i18n-ignore: state, hold and route values are data
  assert.equal(pickStep(steps, { stepId: 'stp_design_1' }).attempt, 1);
  assert.equal(pickStep(steps, { segment: 'design' }).attempt, 2);
  assert.equal(pickStep(steps, { stepId: 'stp_gone', segment: 'design' }).attempt, 2);
  assert.equal(pickStep(steps, {}), null);
});

test('small words: a step\'s state line, holds, durations, JSON, file refs, run edges', () => {
  assert.equal(stepStateText(step('gate', 1, 'held'), 'owner_gate'), tEn('pipelines.runView.waitingForOwner')); // i18n-ignore: state, hold and route values are data
  assert.equal(stepStateText(step('gate', 1, 'held'), 'maintainer_gate'), tEn('pipelines.step.waitingForMaintainer')); // i18n-ignore: state, hold and route values are data
  assert.equal(stepStateText(step('design', 1, 'waiting', { waitReason: 'session busy' })), tEn('pipelines.step.stateWhy', { state: tEn('pipelines.step.state.waiting'), reason: 'session busy' })); // i18n-ignore: state, hold and route values are data
  assert.equal(stepStateText(step('design', 1, 'succeeded', { superseded: true })), tEn('pipelines.step.superseded'));
  // failure.skip: the engine's marker says the step failed and was skipped; a branch skip stays "skipped".
  const afterFailure = step('design', 2, 'skipped', { error: { code: 'agent_failed', message: 'no luck', after: 'failure' } }); // i18n-ignore: state, hold and route values are data
  assert.equal(stepStateText(afterFailure), tEn('pipelines.step.skippedAfterFailure'));
  assert.equal(stepStateText(step('design', 1, 'skipped')), tEn('pipelines.step.state.skipped')); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(stepStatesFor(MODEL, [afterFailure]).get('design'), { state: 'skipped', attempt: 2, label: tEn('pipelines.step.skippedAfterFailure') }); // i18n-ignore: state, hold and route values are data
  const shown = renderStepDetail(doc, { step: afterFailure, log: { exists: false } }).querySelector('.pipeline-run-error strong').textContent;
  assert.equal(shown, tEn('pipelines.runView.errorCode', { title: tEn('pipelines.step.failedSkipped'), code: 'agent_failed' }));
  const head = renderRunHead(doc, { run: { ...RUN, state: 'succeeded', holds: [], skippedAfterFailure: 2 } }).textContent;
  assert.match(head, /2 steps skipped after failure/);
  assert.doesNotMatch(renderRunHead(doc, { run: { ...RUN, state: 'succeeded', holds: [] } }).textContent, /skipped after failure/);
  assert.equal(holdText(RUN), tEn('pipelines.runView.waitingForOwner'));
  assert.equal(holdText({ holds: [{ kind: 'paused', pending: true }] }), '', 'a pause still pending does not hold'); // i18n-ignore: state, hold and route values are data
  assert.equal(durationText('2026-12-18T08:00:00Z', '2026-12-18T08:00:42Z'), tEn('pipelines.runView.durationS', { s: 42 }));
  assert.equal(durationText('2026-12-18T08:00:00Z', '2026-12-18T08:03:05Z'), tEn('pipelines.runView.durationMS', { m: 3, s: 5 }));
  assert.equal(durationText('2026-12-18T08:00:00Z', '2026-12-18T10:04:00Z'), tEn('pipelines.runView.durationHM', { h: 2, m: 4 }));
  assert.equal(durationText('', '2026-12-18T10:04:00Z'), '');
  assert.equal(prettyJson({ a: [1, 2] }), '{\n  "a": [\n    1,\n    2\n  ]\n}');
  const loop = {};
  loop.self = loop;
  assert.equal(prettyJson(loop), tEn('pipelines.runView.notJson'));
  assert.equal(isFileRef({ relay: 'this', path: 'a.png', bytes: 3 }), true);
  assert.equal(isFileRef({ path: 'a.png' }), false);
  assert.equal(isRunEdgeOf({ action: 'run', pipelineId: 'ppl_1' }, 'ppl_1'), true);
  assert.equal(isRunEdgeOf({ action: 'update', pipelineId: 'ppl_1' }, 'ppl_1'), false);
  assert.equal(isRunEdgeOf({ action: 'run', pipelineId: 'ppl_2' }, 'ppl_1'), false);
});

test('the run list: number, state, how it started, older runs on request; empty and failed', () => {
  const root = renderRunList(doc, {
    runs: [
      { ...RUN, id: 'run_2', seq: 8, state: 'queued', manualStart: true, startedAt: null }, // i18n-ignore: state, hold and route values are data
      { ...RUN, state: 'failed', holds: [], endedAt: '2026-12-18T08:01:01.000Z', error: { code: 'boom', message: 'it broke' } }, // i18n-ignore: state, hold and route values are data
    ],
    nextBefore: 7,
  });
  const rows = [...root.querySelectorAll('.pipeline-run-row')];
  assert.deepEqual(rows.map((row) => row.dataset.runId), ['run_2', 'run_1']);
  assert.equal(rows[0].querySelector('.pipeline-name').textContent, tEn('pipelines.runView.runLabel', { seq: 8 }));
  assert.equal(rows[0].querySelector('.pipeline-run-state').textContent, tEn('pipelines.runView.state.queued'));
  assert.match(rows[0].textContent, new RegExp(escapeRe(tEn('pipelines.runView.waitsForStart'))));
  assert.match(rows[1].textContent, /started by hand/);
  assert.match(rows[1].textContent, /1 min/);
  assert.match(rows[1].querySelector('.pipeline-run-error-text').textContent, /it broke/);
  assert.equal(root.querySelector('[data-run-older]').dataset.runOlder, '7');
  assert.equal(renderRunList(doc, {}).querySelector('.pipelines-empty').textContent, tEn('pipelines.runView.noRuns'));
  assert.match(renderRunList(doc, { failed: 'no answer' }).textContent, /could not be loaded: no answer/);
});

test('the run head: state, pinned revision against the head, the hold, the inputs', () => {
  const head = renderRunHead(doc, { run: RUN, headVersion: 5 });
  assert.ok(head.querySelector('[data-run-back]'));
  assert.equal(head.querySelector('.pipeline-run-state').textContent, tEn('common.state.held'));
  assert.equal(head.querySelector('.pipeline-version').textContent, tEn('pipelines.runView.revisionBehind', { version: 3, head: 5 }));
  assert.match(head.querySelector('.pipeline-banner.is-warn').textContent, /waiting for the owner.*Inbox/);
  assert.equal(head.querySelector('.pipeline-run-ports dt').textContent, 'id');
  assert.equal(head.querySelector('.pipeline-run-ports dd .pipeline-json').textContent, '"one"');
  assert.equal(renderRunHead(doc, { run: RUN, headVersion: 3 }).querySelector('.pipeline-version').textContent, tEn('pipelines.shared.revision', { version: 3 }));
  assert.match(renderRunHead(doc, { run: null, loading: true }).textContent, /Loading/);
});

test('a held run\'s answers: a gate\'s question, detail, options and typed answer; a failure\'s options; none once ended', () => {
  const gate = { id: 'h1', kind: 'step', stepId: 'stp_g', cardId: 'ask_1', ask: { question: 'Approve <b>the</b> board?', detail: 'board: b1', options: ['approve', 'redo'], typed: true } };
  const failure = { id: 'h2', kind: 'failure', stepId: 'stp_a', cardId: null, dismissed: true, ask: { question: 'Step a failed. What now?', detail: 'boom: it broke', options: ['Retry a', 'Send back to design', 'Stop run'], typed: false } };
  const paused = { id: 'h3', kind: 'paused' }; // i18n-ignore: state, hold and route values are data
  const held = { ...RUN, state: 'holding', holds: [gate, failure, paused, { id: 'h4', kind: 'failure', pending: true, ask: failure.ask }] };
  assert.deepEqual(answerableHolds(held).map((entry) => entry.id), ['h1', 'h2']);
  assert.deepEqual(answerableHolds({ ...held, state: 'failed' }), []); // i18n-ignore: state, hold and route values are data
  const head = renderRunHead(doc, { run: held, answering: { drafts: { h1: 'half typed' } } });
  assert.match(head.querySelector('.pipeline-banner.is-warn').textContent, /Answer here or on its card in the Inbox/);
  const boxes = [...head.querySelectorAll('.pipeline-hold-answer')];
  assert.deepEqual(boxes.map((box) => box.dataset.holdId), ['h1', 'h2']);
  assert.equal(boxes[0].querySelector('.pipeline-hold-question').textContent, 'Approve <b>the</b> board?', 'drawn as text');
  const named = [...head.querySelectorAll('[id]')].find((node) => node.id === boxes[0].getAttribute('aria-labelledby'));
  assert.equal(named, boxes[0].querySelector('.pipeline-hold-question'), 'the section is named by its question');
  assert.equal(boxes[0].querySelector('b'), null);
  assert.equal(boxes[0].querySelector('.pipeline-hold-detail').textContent, 'board: b1');
  assert.deepEqual([...boxes[0].querySelectorAll('[data-run-hold-choice]')].map((node) => [node.dataset.runHoldAnswer, node.dataset.runHoldChoice]), [['h1', 'approve'], ['h1', 'redo']]);
  assert.equal(boxes[0].querySelector('[data-run-hold-text="h1"]').value, 'half typed', 'a typed answer survives a repaint');
  assert.ok(boxes[0].querySelector('[data-run-hold-typed]'));
  assert.deepEqual([...boxes[1].querySelectorAll('[data-run-hold-choice]')].map((node) => node.textContent), ['Retry a', 'Send back to design', 'Stop run']);
  assert.equal(boxes[1].querySelector('textarea'), null, 'a failure takes an option only');
  // While an answer is on its way its buttons wait; a refusal shows under its hold.
  const busy = renderHoldAnswers(doc, held, { busy: 'h2', notes: { h1: tEn('pipelines.runView.holdGone') } });
  assert.ok([...busy.querySelectorAll('[data-run-hold-answer="h2"]')].every((node) => node.disabled));
  assert.ok([...busy.querySelectorAll('[data-run-hold-answer="h1"]')].every((node) => !node.disabled));
  assert.equal(busy.querySelector('[data-hold-id="h1"] .pipelines-problem').textContent, tEn('pipelines.runView.holdGone'));
  const note = busy.querySelector('[data-hold-id="h1"] .pipelines-problem');
  assert.deepEqual([note.getAttribute('role'), note.getAttribute('aria-live')], ['status', 'polite']);
  // Without answerable holds (an older relay's run view, a pause) the banner points at the Inbox only.
  assert.match(renderRunHead(doc, { run: RUN }).querySelector('.pipeline-banner.is-warn').textContent, new RegExp(escapeRe(tEn('pipelines.runView.howInbox')) + '$'));
  assert.equal(renderHoldAnswers(doc, RUN), null);
  // The phone layout: touch-sized buttons that wrap.
  assert.match(PIPELINE_RUN_VIEWER_CSS, /\.pipeline-hold-choice, \.pipeline-hold-send \{ min-height: 44px/);
  assert.match(PIPELINE_RUN_VIEWER_CSS, /\.pipeline-hold-options, \.pipeline-hold-reply \{ display: flex; flex-wrap: wrap/);
});

test('the step list: every row with its attempt and state; a superseded row is marked', () => {
  const list = renderStepList(doc, { steps: [step('design', 1, 'succeeded', { superseded: true }), step('design', 2, 'running'), step('gate', 1, 'held')], model: MODEL, selectedId: 'stp_design_2' }); // i18n-ignore: state, hold and route values are data
  const rows = [...list.querySelectorAll('.pipeline-step-row')];
  assert.equal(rows.length, 3);
  assert.ok(rows[0].classList.contains('is-superseded'));
  assert.ok(rows[1].classList.contains('is-open'));
  assert.equal(rows[1].querySelector('[data-run-step]').dataset.runStep, 'stp_design_2');
  assert.match(rows[1].textContent, /attempt 2.*running/);
  assert.match(rows[2].textContent, /waiting for the owner/);
  assert.match(renderStepList(doc, {}).textContent, /No step has started yet/);
});

test('a gate a webhook settled: "settled by <hook>" on its row and in its detail; none on an owner\'s answer', () => {
  const settled = step('gate', 1, 'succeeded', { settledBy: { kind: 'hook', name: 'form' } });
  const list = renderStepList(doc, { steps: [settled, step('design', 1, 'succeeded')], model: MODEL });
  const badges = [...list.querySelectorAll('.pipeline-settled-by')];
  assert.deepEqual(badges.map((badge) => badge.textContent), [tEn('pipelines.step.settledBy', { name: 'form' })]);
  assert.ok(badges[0].closest('[data-run-step]').dataset.runStep.startsWith('stp_gate'));
  assert.equal(renderStepDetail(doc, { step: settled, log: { exists: false } }).querySelector('.pipeline-settled-by')?.textContent, tEn('pipelines.step.settledBy', { name: 'form' }));
  // The name is text, never markup.
  const odd = renderStepList(doc, { steps: [step('gate', 1, 'succeeded', { settledBy: { kind: 'hook', name: '<b>x</b>' } })], model: MODEL });
  assert.equal(odd.querySelector('.pipeline-settled-by b'), null);
  assert.equal(renderStepDetail(doc, { step: step('gate', 1, 'succeeded'), log: { exists: false } }).querySelector('.pipeline-settled-by'), null);
});

test('the step detail: Open session, the error with findings, inputs and outputs pretty-printed, the log', () => {
  const detail = renderStepDetail(doc, {
    step: step('design', 2, 'failed', { // i18n-ignore: state, hold and route values are data
      conversationId: 'conv-1234567890',
      inputs: { id: 'one' },
      outputs: { board: { relay: 'this', path: 'out/board.png', bytes: 2048 } },
      error: { code: 'STEP_OUTPUTS', message: 'board is missing', findings: ['draw the board'] },
      feedback: ['draw the board'],
      executor: { relay: 'gpu-relay' },
      startedAt: '2026-12-18T08:00:00Z',
      endedAt: '2026-12-18T08:00:42Z',
    }),
    segmentType: 'agent',
    log: { exists: true, text: 'one\ntwo', hasMoreBefore: true },
    back: true,
  });
  assert.ok(detail.querySelector('[data-run-step-back]'));
  assert.equal(detail.querySelector('[data-run-open-session]').dataset.runOpenSession, 'conv-1234567890');
  assert.match(detail.textContent, /attempt 2/);
  assert.match(detail.textContent, /on relay gpu-relay/);
  assert.match(detail.textContent, /after 42 s/);
  assert.match(detail.querySelector('.pipeline-run-error').textContent, /STEP_OUTPUTS.*board is missing.*draw the board/s);
  assert.match(detail.textContent, new RegExp(escapeRe(tEn('pipelines.step.feedback'))));
  const values = [...detail.querySelectorAll('.pipeline-run-ports dd .pipeline-json')].map((node) => node.textContent);
  assert.deepEqual(values, ['"one"', '{\n  "relay": "this",\n  "path": "out/board.png",\n  "bytes": 2048\n}']);
  assert.equal(detail.querySelector('.pipeline-run-log').textContent, 'one\ntwo');
  assert.equal(detail.querySelector('[data-run-log]').dataset.runLog, 'stp_design_2');

  const bare = renderStepDetail(doc, { step: step('design', 1, 'waiting', { waitReason: 'session cap' }), log: { exists: false } }); // i18n-ignore: state, hold and route values are data
  assert.equal(bare.querySelector('[data-run-open-session]'), null);
  assert.match(bare.textContent, /This step has no session/);
  assert.match(bare.textContent, /Waiting: session cap/);
  assert.match(bare.textContent, /not resolved yet/);
  assert.match(bare.textContent, /No run log for this step/);
  assert.match(renderStepDetail(doc, { step: step('design', 1, 'running'), log: { failed: 'gone' } }).textContent, /The log could not be read: gone/); // i18n-ignore: state, hold and route values are data
});

test('a refused result: "refused N×" on the step\'s row, its problems in the detail', () => {
  const refusal = { problems: ['output x: expected text, got number'], at: '2026-12-18T08:00:00Z', count: 2 };
  assert.equal(refusedText(refusal), tEn('pipelines.step.refusedCount', { count: 2 }));
  assert.equal(refusedText({}), tEn('pipelines.step.refusedCount', { count: 1 }));
  const list = renderStepList(doc, { steps: [step('design', 1, 'running', { refusal }), step('gate', 1, 'held')], model: MODEL }); // i18n-ignore: state, hold and route values are data
  const rows = [...list.querySelectorAll('.pipeline-step-row')];
  assert.match(rows[0].textContent, /refused 2×/);
  assert.doesNotMatch(rows[1].textContent, /refused/);
  const detail = renderStepDetail(doc, { step: step('design', 1, 'running', { refusal }), log: { exists: false } }); // i18n-ignore: state, hold and route values are data
  assert.match(detail.querySelector('.pipeline-run-error').textContent, /^Refused 2×The step's result did not fit its outputs \(last at .+\)\.output x: expected text, got number$/);
  assert.equal(renderStepDetail(doc, { step: step('design', 1, 'running'), log: { exists: false } }).querySelector('.pipeline-run-error'), null); // i18n-ignore: state, hold and route values are data
});

test('a branch on relay rules: the detail shows each relay it read, probed or not, and a name no pairing has', () => {
  const seen = '2026-12-18T08:00:00Z';
  assert.equal(relayReadText({ name: 'build-box', state: 'online', probed: true, lastSeenAt: null }), tEn('pipelines.step.relayOnlineHow', { name: 'build-box', how: tEn('pipelines.step.relayProbed') }));
  assert.equal(relayReadText({ name: 'build-box', state: 'offline', probed: false, lastSeenAt: seen }), tEn('pipelines.step.relayOfflineHow', { name: 'build-box', how: tEn('pipelines.step.relaySeen', { at: runTime(seen) }) }));
  assert.equal(relayReadText({ name: 'this', state: 'online', probed: false, lastSeenAt: null }), tEn('pipelines.step.relayOnline', { name: 'this' }));
  assert.equal(relayReadText({ name: 'relay-z', state: 'unknown', probed: false, lastSeenAt: null }), tEn('pipelines.step.relayNotPaired', { name: 'relay-z' }));
  const relays = [{ name: 'build-box', state: 'offline', probed: true, lastSeenAt: null }, { name: 'relay-z', state: 'unknown', probed: false, lastSeenAt: null }];
  const facts = [...renderStepDetail(doc, { step: step('gate', 1, 'succeeded', { route: 'here', relays }), log: { exists: false } }).querySelectorAll('.pipeline-row-facts span')].map((span) => span.textContent); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(facts.slice(facts.indexOf(tEn('pipelines.step.wentOnTo', { route: 'here' }))), [tEn('pipelines.step.wentOnTo', { route: 'here' }), tEn('pipelines.step.relayOfflineHow', { name: 'build-box', how: tEn('pipelines.step.relayProbed') }), tEn('pipelines.step.relayNotPaired', { name: 'relay-z' })]); // i18n-ignore: state, hold and route values are data
  assert.equal(renderStepDetail(doc, { step: step('gate', 1, 'succeeded', { route: 'here' }), log: { exists: false } }).textContent.includes('relay '), false); // i18n-ignore: state, hold and route values are data
});

test('the file hook: FILES-IMAGES draws file refs, everything else stays JSON', () => {
  const values = { board: { relay: 'this', path: 'out/board.png', bytes: 2048 }, note: 'x' };
  try {
    useFileRefView((d, ref, { port }) => {
      const node = d.createElement('a');
      node.className = 'file-ref';
      node.textContent = `${port}: ${ref.path}`;
      return node;
    });
    const root = renderValues(doc, tEn('pipelines.step.outputs'), values);
    assert.equal(root.querySelector('.file-ref').textContent, 'board: out/board.png');
    assert.equal(root.querySelector('.pipeline-json').textContent, '"x"');
  } finally {
    useFileRefView(null);
  }
  assert.equal(renderValues(doc, tEn('pipelines.step.outputs'), values).querySelector('.file-ref'), null);
});

test('untrusted ports say so: a tag beside the port name in a step\'s inputs and outputs, none on the others', () => {
  const tagged = (root) => [...root.querySelectorAll('dt')].filter((dt) => dt.querySelector('.pipeline-untrusted-tag')).map((dt) => dt.firstChild.textContent);
  assert.deepEqual(tagged(renderValues(doc, tEn('pipelines.step.outputs'), { page: 'x', n: 1 }, { marked: ['page'] })), ['page']);
  assert.deepEqual(tagged(renderValues(doc, tEn('pipelines.step.outputs'), { page: 'x', n: 1 })), []);
  const detail = renderStepDetail(doc, { step: step('read', 1, 'succeeded', { inputs: { page: 'x', n: 1 }, outputs: { sum: 's' }, untrusted: { inputs: ['page'], outputs: ['sum'] } }), log: { exists: false } });
  assert.deepEqual(tagged(detail), ['page', 'sum']);
});

test('an open run: wide puts the canvas beside the steps, narrow has no canvas; a picked step replaces the list', () => {
  const canvas = doc.createElement('div');
  canvas.className = 'pipeline-canvas';
  const steps = [step('design', 1, 'running')]; // i18n-ignore: state, hold and route values are data
  const wide = renderRunBody(doc, { run: RUN, steps, model: MODEL, canvas });
  assert.ok(wide.querySelector('.pipeline-canvas-split > .pipeline-canvas'));
  assert.ok(wide.querySelector('.pipeline-side .pipeline-step-list'));
  const picked = renderRunBody(doc, { run: RUN, steps, model: MODEL, canvas: canvas.cloneNode(), step: steps[0] });
  assert.ok(picked.querySelector('.pipeline-side .pipeline-step-detail'));
  assert.equal(picked.querySelector('.pipeline-step-list'), null);
  const narrow = renderRunBody(doc, { run: RUN, steps, model: MODEL, narrow: true });
  assert.equal(narrow.querySelector('.pipeline-canvas'), null);
  assert.ok(narrow.querySelector('.pipeline-step-list'));
  const narrowStep = renderRunBody(doc, { run: RUN, steps, model: MODEL, narrow: true, step: steps[0] });
  assert.ok(narrowStep.querySelector('.pipeline-step-detail [data-run-step-back]'));
  assert.equal(renderRunBody(doc, { run: null, loading: true }).querySelector('.pipeline-step-list'), null);
});

// run_1 of demo is a child of main run 2 (step stp_call); its design step called sub twice.
const node = (runId, pipelineId, pipelineKey, seq, state, parentRunId = null, parentStepId = null) => ({ runId, seq, pipelineId, pipelineKey, state, parentRunId, parentStepId, depth: 0 });
const TREE = {
  rootRunId: 'run_m2',
  truncated: false,
  runs: [
    node('run_m2', 'ppl_main', 'main', 2, 'running'), // i18n-ignore: state, hold and route values are data
    node('run_1', 'ppl_1', 'demo', 7, 'holding', 'run_m2', 'stp_call'),
    node('run_s1', 'ppl_sub', 'sub', 1, 'failed', 'run_1', 'stp_design_1'), // i18n-ignore: state, hold and route values are data
    node('run_s2', 'ppl_sub', 'sub', 2, 'running', 'run_1', 'stp_design_1'), // i18n-ignore: state, hold and route values are data
    node('run_x', 'ppl_x', 'x', 1, 'queued', 'run_1', 'stp_after_1'), // i18n-ignore: state, hold and route values are data
  ],
};
const CHILD = { ...RUN, parentRunId: 'run_m2', parentStepId: 'stp_call', rootRunId: 'run_m2', depth: 1 };

test('run refs: "<key> run <n>", "child of …"; a step\'s child runs newest first', () => {
  assert.equal(runRefText({ pipelineKey: 'render', seq: 4 }), runRef('render', 4));
  assert.equal(runRefText({}), runRef(tEn('pipelines.runView.aPipeline'), '?'));
  assert.equal(childOfText({ pipelineKey: 'main', seq: 2 }), tEn('pipelines.runView.childOf', { run: runRef('main', 2) }));
  assert.deepEqual(childRunsOf(TREE, 'run_1', 'stp_design_1').map((entry) => entry.runId), ['run_s2', 'run_s1']);
  assert.deepEqual(childRunsOf(TREE, 'run_1', 'stp_gate_1'), []);
  assert.deepEqual(childRunsOf(null, 'run_1', 'stp_design_1'), []);
});

test('a child run in the list: a link to its parent run, which names the parent\'s pipeline', () => {
  const parent = { runId: 'run_m2', seq: 2, pipelineId: 'ppl_main', pipelineKey: 'main', state: 'running', stepId: 'stp_call' }; // i18n-ignore: state, hold and route values are data
  const list = renderRunList(doc, { runs: [{ ...CHILD, parent }, { ...RUN, id: 'run_0', seq: 6 }] });
  const links = list.querySelectorAll('[data-run-open-run]');
  assert.equal(links.length, 1);
  assert.equal(links[0].closest('.pipeline-run-row').dataset.runId, 'run_1');
  assert.equal(links[0].textContent, tEn('pipelines.runView.childOf', { run: runRef('main', 2) }));
  assert.deepEqual({ ...links[0].dataset }, { runOpenRun: 'run_m2', runOpenPipeline: 'ppl_main' });
  assert.equal(links[0].title, tEn('pipelines.runView.openRun', { run: runRef('main', 2) }));
});

test('the head of a child run links its parent and shows the call tree from the root, this run marked', () => {
  const head = renderRunHead(doc, { run: CHILD, tree: TREE });
  assert.equal(head.querySelector('.pipeline-row-facts [data-run-open-run]').textContent, tEn('pipelines.runView.childOf', { run: runRef('main', 2) }));
  const tree = head.querySelector('.pipeline-run-values:last-child');
  assert.equal(tree.querySelector('h3').textContent, tEn('pipelines.runView.callTree'));
  const top = tree.querySelector(':scope > ul > li');
  assert.equal(top.firstChild.dataset.runOpenRun, 'run_m2');
  assert.equal(top.querySelector(':scope > ul > li > strong').textContent, tEn('pipelines.runView.thisRun', { run: runRef('demo', 7) }));
  assert.deepEqual([...top.querySelectorAll(':scope > ul > li > ul > li')].map((item) => item.firstChild.textContent), [runRef('sub', 1), runRef('sub', 2), runRef('x', 1)]);
  assert.equal(tree.querySelectorAll('li > .pipeline-run-state').length, 5, 'each run has its state');
  assert.equal(tree.querySelector('.pipelines-empty'), null);
  // Without the tree (an old answer) the head still says it is a child run.
  assert.match(renderRunHead(doc, { run: CHILD }).querySelector('.pipeline-row-facts').textContent, /a child run/);
  assert.equal(renderRunHead(doc, { run: RUN, tree: { rootRunId: 'run_1', runs: [node('run_1', 'ppl_1', 'demo', 7, 'holding')] } }).querySelector('.pipeline-run-tree'), null, 'a tree of one is no tree');
});

test('the call tree: a cut tree says so; a cycle in the rows still ends, each run drawn once', () => {
  const cut = renderRunTree(doc, { tree: { ...TREE, truncated: true }, runId: 'run_1' });
  assert.equal(cut.querySelector('.pipelines-empty').textContent, tEn('pipelines.runView.treeTruncated', { count: 5 }));
  const loop = {
    rootRunId: 'run_a',
    runs: [node('run_a', 'ppl_1', 'demo', 1, 'running', 'run_b', 's'), node('run_b', 'ppl_1', 'demo', 2, 'running', 'run_a', 's')], // i18n-ignore: state, hold and route values are data
  };
  const drawn = renderRunTree(doc, { tree: loop, runId: 'run_b' });
  assert.deepEqual([...drawn.querySelectorAll('li')].map((item) => item.firstChild.textContent), [runRef('demo', 1), tEn('pipelines.runView.thisRun', { run: runRef('demo', 2) })]);
});

test('a step that called pipelines links each child run; it is no session-less step then', () => {
  const detail = renderStepDetail(doc, { step: step('design', 1, 'running'), log: { exists: false }, children: childRunsOf(TREE, 'run_1', 'stp_design_1') }); // i18n-ignore: state, hold and route values are data
  assert.deepEqual([...detail.querySelectorAll('[data-run-open-run]')].map((link) => [link.textContent, link.dataset.runOpenPipeline]), [
    [tEn('pipelines.step.openChildRun', { run: runRef('sub', 2) }), 'ppl_sub'],
    [tEn('pipelines.step.openChildRun', { run: runRef('sub', 1) }), 'ppl_sub'],
  ]);
  assert.doesNotMatch(detail.textContent, /This step has no session/);
  const body = renderRunBody(doc, { run: CHILD, tree: TREE, steps: [step('design', 1, 'running')], model: MODEL, narrow: true, step: step('design', 1, 'running') }); // i18n-ignore: state, hold and route values are data
  assert.equal(body.querySelectorAll('.pipeline-step-detail [data-run-open-run]').length, 2, 'the open run\'s body hands the step its children');
});

test('texts from the run are drawn as text, never as markup', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const root = doc.createElement('div');
  const evilTree = { rootRunId: 'run_e', runs: [node('run_e', 'ppl_e', evil, 1, evil), node('run_f', 'ppl_f', evil, 2, evil, 'run_e', 'stp_design_1')] };
  root.append(
    renderRunList(doc, { runs: [{ ...RUN, parent: { runId: 'run_e', pipelineId: evil, pipelineKey: evil, seq: 1, state: evil } }] }),
    renderRunTree(doc, { tree: evilTree, runId: 'run_f' }),
    renderStepDetail(doc, { step: step('design', 1, 'running'), children: childRunsOf(evilTree, 'run_e', 'stp_design_1') }), // i18n-ignore: state, hold and route values are data
    renderRunList(doc, { runs: [{ ...RUN, waitReason: evil, holds: [] }] }),
    renderStepDetail(doc, { step: step(evil, 1, 'failed', { error: { message: evil, findings: [evil] }, inputs: { [evil]: evil } }), log: { exists: true, text: evil } }), // i18n-ignore: state, hold and route values are data
  );
  assert.equal(root.querySelector('img'), null);
  assert.match(PIPELINE_RUN_VIEWER_CSS, /\.pipeline-run-row/);
});

test('the maintainer\'s cases: a line per deferred hold, the gate named as the maintainer\'s; the banner says no card is in the Inbox', () => {
  const gateModel = { segments: { ...MODEL.segments, gate: { ...MODEL.segments.gate, type: 'maintainer_gate' } } };
  const steps = [step('design', 1, 'failed'), step('gate', 1, 'held')]; // i18n-ignore: state, hold and route values are data
  const failure = { id: 'h1', kind: 'failure', stepId: 'stp_design_1', cardId: null, cardDeferred: true, ask: { question: 'Step design failed. What now?', detail: '', options: ['Retry design', 'Stop run'], typed: false } };
  const gate = { id: 'h2', kind: 'step', stepId: 'stp_gate_1', cardId: null, cardDeferred: true };
  const held = { ...RUN, holds: [failure, gate] };
  assert.deepEqual(caseLines(held, { steps, model: gateModel }), [
    caseStep('design'),
    caseGate('gate'),
  ]);
  // Without the steps the line still says it; a raised, answered, pending or ended one has none.
  assert.deepEqual(caseLines({ ...RUN, holds: [failure] }), [tEn('pipelines.runView.caseStep')]);
  assert.deepEqual(caseLines({ ...RUN, holds: [{ ...failure, cardDeferred: false, cardId: 'ask_1' }, { ...gate, answeredAt: '2026-12-18T08:02:00.000Z' }, { ...gate, pending: true }] }), []);
  assert.deepEqual(caseLines({ ...held, state: 'failed' }), []); // i18n-ignore: state, hold and route values are data
  const head = renderRunHead(doc, { run: held, steps, model: gateModel });
  assert.deepEqual([...head.querySelectorAll('.pipeline-case-line')].map((line) => [line.getAttribute('role'), line.textContent.split(';')[0]]), [
    ['status', caseStep('design').split(';')[0]],
    ['status', caseGate('gate').split(';')[0]],
  ]);
  assert.match(head.querySelector('.pipeline-banner.is-warn').textContent, new RegExp(escapeRe(tEn('pipelines.runView.howMaintainerHere')) + '$'));
  assert.match(renderRunHead(doc, { run: { ...RUN, holds: [gate] }, steps, model: gateModel }).querySelector('.pipeline-banner.is-warn').textContent, new RegExp(escapeRe(tEn('pipelines.runView.howMaintainer')) + '$'));
  // One hold whose card is up: the Inbox has a card, so the banner says so.
  const mixed = renderRunHead(doc, { run: { ...RUN, holds: [gate, { id: 'h3', kind: 'route_loop', cardId: 'ask_2' }] }, steps, model: gateModel });
  assert.match(mixed.querySelector('.pipeline-banner.is-warn').textContent, new RegExp(escapeRe(tEn('pipelines.runView.howInbox')) + '$'));
  assert.equal(mixed.querySelectorAll('.pipeline-case-line').length, 1);
  // The run body hands its steps and model to the head.
  const body = renderRunBody(doc, { run: held, steps, model: gateModel });
  assert.equal(body.querySelectorAll('.pipeline-case-line').length, 2);
  assert.equal(renderRunHead(doc, { run: RUN }).querySelector('.pipeline-case-line'), null, 'no case, no line');
});

test('the maintainer\'s cases: a line only with a case, the step found by its id, drawn as text', () => {
  const gateModel = { segments: { ...MODEL.segments, gate: { ...MODEL.segments.gate, type: 'maintainer_gate' } } };
  const gate = { id: 'h2', kind: 'step', stepId: 'stp_gate_2', cardId: null, cardDeferred: true };
  // Other steps come first: the line names the hold's own step, found by its id.
  const steps = [step('after', 1, 'waiting'), step('design', 1, 'failed'), step('gate', 2, 'held')]; // i18n-ignore: state, hold and route values are data
  assert.deepEqual(caseLines({ ...RUN, holds: [gate] }, { steps, model: gateModel }), [caseGate('gate')]);
  assert.deepEqual(caseLines({ ...RUN, holds: [gate] }, { steps: [step('design', 1, 'failed')], model: gateModel }), [tEn('pipelines.runView.caseStep')]); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(caseLines({ ...RUN, holds: [gate] }, { steps: { 0: step('gate', 2, 'held') }, model: gateModel }), [tEn('pipelines.runView.caseStep')]); // i18n-ignore: state, hold and route values are data
  // A held run whose only deferred hold is answered has no case: the banner does not say the maintainer has it.
  const answered = renderRunHead(doc, { run: { ...RUN, holds: [{ ...gate, answeredAt: '2026-12-18T08:02:00.000Z' }] }, steps, model: gateModel });
  assert.equal(answered.querySelector('.pipeline-case-line'), null);
  assert.doesNotMatch(answered.querySelector('.pipeline-banner.is-warn').textContent, /maintainer/);
  assert.match(answered.querySelector('.pipeline-banner.is-warn').textContent, /in the Inbox\.$/);
  // A segment name from the run is text, never markup.
  const odd = [step('<img src=x>', 1, 'held')]; // i18n-ignore: state, hold and route values are data
  const head = renderRunHead(doc, { run: { ...RUN, holds: [{ ...gate, stepId: odd[0].id }] }, steps: odd, model: gateModel });
  assert.equal(head.querySelector('.pipeline-case-line img'), null);
  assert.equal(head.querySelector('.pipeline-case-line').textContent, caseStep('<img src=x>'));
});

test('the run controls follow control_run: queued only cancels, started pauses or resumes, retries each failed step held for, ended none', () => {
  const actions = (run, steps = []) => runControlsFor(run, steps).map((one) => (one.step ? `${one.action}:${one.step}` : one.action));
  assert.deepEqual(actions({ state: 'queued', holds: [] }), ['cancel']); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(actions({ state: 'running', holds: [] }), ['pause', 'stop', 'cancel']); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(actions({ state: 'running', holds: [{ kind: 'paused', pending: true }] }), ['resume', 'stop', 'cancel']); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(actions({ state: 'holding', holds: [{ kind: 'paused' }] }), ['resume', 'stop', 'cancel']); // i18n-ignore: state, hold and route values are data
  const failed = [step('a', 1, 'failed', { id: 'stp_a' }), step('b', 1, 'failed', { id: 'stp_b', superseded: true })]; // i18n-ignore: state, hold and route values are data
  assert.deepEqual(actions({ state: 'holding', holds: [{ kind: 'failure', stepId: 'stp_a' }, { kind: 'failure', stepId: 'stp_b' }, { kind: 'failure', stepId: 'stp_gone' }] }, failed), ['pause', 'retry_step:stp_a', 'stop', 'cancel']);
  const two = runControlsFor({ state: 'holding', holds: [{ kind: 'failure', stepId: 'stp_a' }, { kind: 'route_loop', stepId: 'stp_c' }] }, [failed[0], step('c', 2, 'failed', { id: 'stp_c' })]); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(two.filter((one) => one.action === 'retry_step').map((one) => one.text), [tEn('pipelines.runView.retrySegment', { segment: 'a' }), tEn('pipelines.runView.retrySegment', { segment: 'c' })]);
  for (const state of ['succeeded', 'failed', 'cancelled', 'skipped', 'odd']) assert.deepEqual(actions({ state, holds: [] }), []); // i18n-ignore: state, hold and route values are data
  assert.deepEqual(runControlsFor(null), []);
  assert.match(runControlConfirm('cancel', { seq: 4 }), /^Cancel run 4\? It ends as cancelled/);
  assert.match(runControlConfirm('stop', null), /^Stop the run\? It ends as failed/);
  assert.equal(runControlConfirm('pause', { seq: 4 }), '');
});

test('the run controls are drawn as buttons with their action and step; busy waits; a note is text', () => {
  const run = { state: 'holding', seq: 3, holds: [{ kind: 'failure', stepId: 'stp_a' }] };
  const root = renderRunControls(doc, run, [step('a', 1, 'failed', { id: 'stp_a' })], { busy: 'pause', note: '<b>no</b>' }); // i18n-ignore: state, hold and route values are data
  const buttons = [...root.querySelectorAll('button[data-run-control]')];
  assert.deepEqual(buttons.map((node) => [node.dataset.runControl, node.dataset.runControlStep || '', node.disabled]), [['pause', '', true], ['retry_step', 'stp_a', true], ['stop', '', true], ['cancel', '', true]]);
  assert.ok(buttons[2].classList.contains('is-danger'));
  const note = root.querySelector('.pipelines-problem');
  assert.equal(note.textContent, '<b>no</b>');
  assert.equal(note.querySelector('b'), null);
  assert.equal(renderRunControls(doc, { state: 'succeeded', holds: [] }), null);
  const head = renderRunHead(doc, { run: { ...RUN, state: 'running', holds: [] }, controls: {} }); // i18n-ignore: state, hold and route values are data
  assert.deepEqual([...head.querySelectorAll('[data-run-control]')].map((node) => node.textContent), [tEn('pipelines.shared.pause'), tEn('common.action.stop'), tEn('common.action.cancel')]);
  assert.match(PIPELINE_RUN_VIEWER_CSS, /\.pipeline-run-control \{ min-height: 44px/);
});

// The common.sep.* separators as the ja catalog has them, nothing else translated.
const SEP_JA = { 'common.sep.list': '{a}、{b}', 'common.sep.clauses': '{a}；{b}', 'common.sep.label': '{label}：{value}' };

test('holdText joins its holds through common.sep.clauses, RC3\'s \'; \' in en', (t) => {
  t.after(() => setActiveLocale('en'));
  const run = { holds: [{ kind: 'failure' }, { kind: 'stall' }] };
  const texts = [tEn('pipelines.runView.hold.failure'), tEn('pipelines.runView.hold.stall')];
  assert.equal(holdText(run), texts.join('; '));
  setActiveLocale('ja', SEP_JA);
  assert.equal(holdText(run), texts.join('；'));
});

test('the engine\'s English hold reasons show in the UI language; any other reason as it came', (t) => {
  t.after(() => setActiveLocale('en'));
  const reasons = ['the pipeline is paused', 'paused', 'waiting for the owner (card dismissed)', 'waiting for the owner', 'session cap']; // i18n-ignore: the engine's reasons are data
  const banner = (reason) => renderStepDetail(doc, { step: step('design', 1, 'waiting', { waitReason: reason }), log: { exists: false } }).querySelector('.pipeline-banner').textContent; // i18n-ignore: state, hold and route values are data
  const keys = ['pipelines.runView.hold.pipelinePaused', 'pipelines.runView.hold.paused', 'pipelines.runView.hold.ownerDismissed', 'pipelines.runView.waitingForOwner'];
  assert.deepEqual(reasons.map(banner), [...keys.map((key) => tEn(key)), 'session cap'].map((reason) => tEn('pipelines.shared.waiting', { reason })));
  assert.deepEqual(reasons.slice(0, 4), keys.map((key) => tEn(key)), 'the engine\'s words are the en text');
  setActiveLocale('ja', {
    'pipelines.shared.waiting': '待機中：{reason}',
    'pipelines.runView.hold.pipelinePaused': 'パイプラインは一時停止中',
    'pipelines.runView.hold.paused': '一時停止中',
    'pipelines.runView.hold.ownerDismissed': 'オーナー待ち（カードは閉じられました）',
    'pipelines.runView.waitingForOwner': 'オーナー待ち',
  });
  assert.deepEqual(reasons.map(banner), ['待機中：パイプラインは一時停止中', '待機中：一時停止中', '待機中：オーナー待ち（カードは閉じられました）', '待機中：オーナー待ち', '待機中：session cap']);
});
