import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import {
  activePipelineRuns,
  applyPipelineRunSessions,
  createEndedRuns,
  createPipelineEdges,
  openPipelineFromPill,
  pipelinePillHtml,
  pipelinePillModel,
} from './pipeline-active-pill.mjs';

const RUN_A = { pipelineId: 'ppl-1', pipelineKey: 'render', title: 'Render sheets', runId: 'run-1', run: 3 };
const RUN_B = { pipelineId: 'ppl-2', pipelineKey: 'review', title: '', runId: 'run-2', run: 1 };

test('the model: the first run\'s title, else its key; +N and a tooltip naming all', () => {
  const ended = createEndedRuns();
  assert.equal(pipelinePillModel({ pipelineActive: null }, { ended }), null);
  assert.equal(pipelinePillModel({}, { ended }), null);
  assert.deepEqual(pipelinePillModel({ pipelineActive: [RUN_A] }, { ended }), {
    text: 'Render sheets', more: 0, tooltip: tEn('pipelines.pill.lineKeyRun', { name: 'Render sheets', key: 'render', run: 3 }), pipelineId: 'ppl-1', runId: 'run-1',
  });
  const two = pipelinePillModel({ pipelineActive: [RUN_B, RUN_A] }, { ended });
  assert.equal(two.text, 'review');
  assert.equal(two.more, 1);
  assert.equal(two.tooltip, `${tEn('pipelines.pill.lineRun', { name: 'review', run: 1 })}\n${tEn('pipelines.pill.lineKeyRun', { name: 'Render sheets', key: 'render', run: 3 })}`);
  assert.equal(two.runId, 'run-2');
});

test('a run seen ending is left out, also when a list answer read before the end brings it back', () => {
  const ended = createEndedRuns();
  ended.add('run-1');
  assert.deepEqual(activePipelineRuns({ pipelineActive: [RUN_A, RUN_B] }, { ended }), [RUN_B]);
  assert.equal(pipelinePillModel({ pipelineActive: [RUN_A] }, { ended }), null);
  const few = createEndedRuns(2);
  for (const id of ['r1', 'r2', 'r3']) few.add(id);
  assert.equal(few.has('r1'), false, 'bounded');
  assert.equal(few.has('r3'), true);
});

test('the markup: a button with the pipeline and run, escaped, ellipsised text and an uncut +N', () => {
  const html = pipelinePillHtml(pipelinePillModel({ pipelineActive: [{ ...RUN_A, title: 'A <b>"x"</b>' }, RUN_B] }, { ended: createEndedRuns() }));
  const { window } = new JSDOM(`<div id="row">${html}</div>`);
  const button = window.document.querySelector('button.conv-pipeline-pill');
  assert.equal(button.type, 'button');
  assert.equal(button.dataset.pipelineId, 'ppl-1');
  assert.equal(button.dataset.runId, 'run-1');
  assert.equal(button.querySelector('.conv-pipeline-pill-text').textContent, 'A <b>"x"</b>');
  assert.equal(button.querySelector('.conv-pipeline-pill-more').textContent, ' +1');
  assert.equal(button.getAttribute('aria-label'), tEn('pipelines.pill.nameMore', { name: 'A <b>"x"</b>', more: 1 }));
  assert.match(button.title, new RegExp(escapeRe(tEn('pipelines.pill.lineRun', { name: 'review', run: 1 }))));
  assert.equal(button.getAttribute('onclick'), 'openPipelineFromPill(event,this)');
  assert.equal(pipelinePillHtml(null), '');
  const header = pipelinePillHtml(pipelinePillModel({ pipelineActive: [RUN_A] }, { ended: createEndedRuns() }), { className: 'conv-pipeline-pill chat-title-pipeline-pill' });
  assert.match(header, /class="conv-pipeline-pill chat-title-pipeline-pill"/);
  assert.doesNotMatch(header, /conv-pipeline-pill-more/);
});

test('a tap opens the pipeline\'s run and not the row under it', () => {
  const { window } = new JSDOM('<div id="row"></div>', { runScripts: 'outside-only' });
  const doc = window.document;
  const row = doc.getElementById('row');
  row.innerHTML = pipelinePillHtml(pipelinePillModel({ pipelineActive: [RUN_A] }, { ended: createEndedRuns() }));
  const opened = [];
  let rowOpened = 0;
  row.addEventListener('click', () => { rowOpened += 1; });
  window.openPipelineFromPill = (event, node) => openPipelineFromPill(event, node, { open: (args) => opened.push(args) });
  const button = row.querySelector('button');
  // The inline handler, as the page runs it.
  button.onclick = new window.Function('event', button.getAttribute('onclick'));
  button.click();
  assert.deepEqual(opened, [{ focus: 'ppl-1', run: 'run-1' }]);
  assert.equal(rowOpened, 0);
  assert.equal(openPipelineFromPill(null, { dataset: {} }, { open: () => assert.fail('no pipeline, no open') }), null);
});

test('a run edge moves the run between sessions; an ended run leaves all; other runs stay', () => {
  const ended = createEndedRuns();
  const conversations = {
    'conv-a': { id: 'conv-a', pipelineActive: [RUN_A, RUN_B] },
    'conv-b': { id: 'conv-b', pipelineActive: null },
    'conv-c': { id: 'conv-c' },
  };
  const edge = (extra) => ({ action: 'run', pipelineId: 'ppl-1', key: 'render', title: 'Render sheets', runId: 'run-1', runSeq: 3, state: 'running', ...extra }); // i18n-ignore: run state values are data
  // The step moved from conv-a to conv-b (a compaction, the next step's session).
  assert.deepEqual(applyPipelineRunSessions(conversations, edge({ sessions: ['conv-b'] }), { ended }), ['conv-a', 'conv-b']);
  assert.deepEqual(conversations['conv-a'].pipelineActive, [RUN_B]);
  assert.deepEqual(conversations['conv-b'].pipelineActive, [RUN_A]);
  // The same again changes nothing.
  assert.deepEqual(applyPipelineRunSessions(conversations, edge({ sessions: ['conv-b'] }), { ended }), []);
  // A renamed pipeline's title follows.
  assert.deepEqual(applyPipelineRunSessions(conversations, edge({ title: 'Sheets', sessions: ['conv-b'] }), { ended }), ['conv-b']);
  assert.equal(conversations['conv-b'].pipelineActive[0].title, 'Sheets');
  // Ended: gone everywhere, whatever sessions says, and remembered.
  assert.deepEqual(applyPipelineRunSessions(conversations, edge({ state: 'succeeded', sessions: ['conv-b'] }), { ended }), ['conv-b']);
  assert.equal(conversations['conv-b'].pipelineActive, null);
  assert.equal(ended.has('run-1'), true);
  assert.deepEqual(conversations['conv-a'].pipelineActive, [RUN_B]);
  // Not a run edge, or an older relay without sessions: nothing.
  assert.deepEqual(applyPipelineRunSessions(conversations, { action: 'saved', pipelineId: 'ppl-1' }, { ended }), []);
  assert.deepEqual(applyPipelineRunSessions(conversations, edge({ runId: 'run-2', sessions: undefined }), { ended }), []);
  // A session not in the store is not added.
  assert.deepEqual(applyPipelineRunSessions(conversations, edge({ runId: 'run-5', sessions: ['conv-z'] }), { ended }), []);
  assert.equal(Object.hasOwn(conversations, 'conv-z'), false);
});

test('a pill opening a run in place of an editor with unsaved changes asks first; Cancel changes nothing', async () => {
  const { readFile } = await import('node:fs/promises');
  const ui = await readFile(new URL('./pipelines-ui.js', import.meta.url), 'utf8');
  const views = await readFile(new URL('./main-views.js', import.meta.url), 'utf8');
  // The view's own toggle: the focused open is guarded like the plain leave.
  assert.match(ui, /if \(active && focusId\) \{[^}]*if \(!mayLeavePipelinesView\(\)\) return null;\s*return openPipeline\(focusId, \{ run: runId, \.\.\.at \}\);/);
  // The window wrapper asks before it leaves the other views, so a refusal leaves them as they were.
  assert.match(views, /window\.togglePipelinesView = \(\{ focus = '', run = ''[^}]*\} = \{\}\) => \{[^}]*?if \(isPipelinesViewActive\(\) && !mayLeavePipelinesView\(\)\) return null;\s*leaveViews\('inbox', 'media', 'projects'\);/);
});

test('a list answer asked before a session\'s run edge does not take its pill away', () => {
  const ended = createEndedRuns();
  const edges = createPipelineEdges();
  const conversations = { 's-1': { id: 's-1', pipelineActive: null }, 's-2': { id: 's-2', pipelineActive: null } };
  // The list is asked, then the session is taken by a run, then the answer arrives (read before the take).
  const asked = edges.now();
  const edge = { action: 'run', pipelineId: 'ppl-1', key: 'render', title: 'Render sheets', runId: 'run-1', runSeq: 3, state: 'running', sessions: ['s-1'] }; // i18n-ignore: run state values are data
  assert.deepEqual(applyPipelineRunSessions(conversations, edge, { ended, edges }), ['s-1']);
  const answer = [{ id: 's-1', title: 'a', pipelineActive: null }, { id: 's-2', title: 'b', pipelineActive: null }];
  edges.dropStale(answer, asked);
  assert.equal('pipelineActive' in answer[0], false, 'the older value of the moved session is dropped');
  assert.equal(answer[0].title, 'a');
  assert.equal('pipelineActive' in answer[1], true, 'a session the edge did not touch keeps the answer\'s value');
  // Merged as the store merges (spread): the edge's pill stays.
  const merged = { ...conversations['s-1'], ...answer[0] };
  assert.equal(merged.pipelineActive[0].runId, 'run-1');
  // An answer asked after the edge counts, also when it says the run is gone; one record (a detail) works too.
  const later = edges.now();
  const detail = { id: 's-1', pipelineActive: null };
  assert.equal(edges.dropStale(detail, later), detail);
  assert.equal(detail.pipelineActive, null);
});
