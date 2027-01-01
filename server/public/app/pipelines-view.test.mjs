import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { escapeRe, tEn } from './i18n-test-helper.mjs';

import { PIPELINES_CHANGED_EVENT as SERVER_EVENT } from '../../routes/pipeline-routes.mjs';
import {
  PIPELINES_CHANGED_EVENT,
  actorText,
  conflictText,
  createControlFlips,
  diffLineKind,
  findingsByLine,
  isNewRevision,
  lineRange,
  maintainerWhoText,
  paintControlSwitches,
  pipelineLink,
  pipelineStateText,
  readPipelineDeepLink,
  renderAgentAccess,
  renderControlSwitches,
  renderEditorFrame,
  renderHistory,
  renderMaintainerLine,
  renderPipelineList,
  renderTextView,
} from './pipelines-view.mjs';

const { document: doc } = new JSDOM('<!doctype html><body></body>').window;

test('the socket event is the server\'s', () => {
  assert.equal(PIPELINES_CHANGED_EVENT, SERVER_EVENT);
});

test('the deep link: ?pipeline= read and taken out of the address', () => {
  assert.deepEqual(readPipelineDeepLink('https://relay.example.com/?pipeline=character&x=1#top'), { pipelineId: 'character', runId: '', canvas: false, cleanedPath: '/?x=1#top' });
  assert.deepEqual(readPipelineDeepLink('https://relay.example.com/?pipeline=ppl_1&run=run_2&x=1'), { pipelineId: 'ppl_1', runId: 'run_2', canvas: false, cleanedPath: '/?x=1' });
  assert.deepEqual(readPipelineDeepLink('https://relay.example.com/app'), { pipelineId: '', runId: '', canvas: false, cleanedPath: null });
  assert.deepEqual(readPipelineDeepLink('not a url'), { pipelineId: '', runId: '', canvas: false, cleanedPath: null });
  assert.equal(pipelineLink('https://relay.example.com/', 'ppl_1'), 'https://relay.example.com/?pipeline=ppl_1');
  assert.equal(pipelineLink('https://relay.example.com/', 'ppl_1', 'run_0042'), 'https://relay.example.com/?pipeline=ppl_1&run=run_0042');
});

test('a newer revision counts; the engine\'s run edges and other pipelines do not', () => {
  const open = { id: 'ppl_1', key: 'demo', version: 3 };
  assert.equal(isNewRevision({ pipelineId: 'ppl_1', key: 'demo', version: 4, action: 'update' }, open), true);
  assert.equal(isNewRevision({ pipelineId: 'ppl_1', version: 3, action: 'update' }, open), false);
  assert.equal(isNewRevision({ pipelineId: 'ppl_1', version: 9, action: 'run', runId: 'r1', change: 'step', state: 'running' }, open), false); // i18n-ignore: state and kind values are data
  assert.equal(isNewRevision({ pipelineId: 'ppl_2', version: 9, action: 'update' }, open), false);
  assert.equal(isNewRevision({ pipelineId: 'ppl_1', version: 4, action: 'control', controls: [] }, open), false, 'a flip is no revision');
  assert.equal(isNewRevision(null, open), false);
});

test('texts: state, actor, conflict', () => {
  assert.equal(pipelineStateText({ state: 'active', paused: true }), tEn('pipelines.view.statePaused', { state: tEn('pipelines.view.stateActive') })); // i18n-ignore: state and kind values are data
  assert.equal(pipelineStateText({}), tEn('pipelines.view.stateDraft'));
  assert.equal(actorText({ kind: 'person' }), tEn('pipelines.view.actorYou'));
  assert.equal(actorText({ kind: 'agent', conversationId: '0123456789abcdef', relayName: 'relay A' }), tEn('pipelines.view.actorSessionOn', { session: '01234567', relay: 'relay A' }));
  assert.equal(actorText(null), tEn('pipelines.view.actorSomeone'));
  assert.match(conflictText({ version: 5, by: { kind: 'agent', conversationId: 'abcdefghij' } }), /changed elsewhere by session abcdefgh; it is at revision 5 now\.$/);
  assert.equal(conflictText({}), tEn('pipelines.view.conflict'));
});

test('the list: rows with state, revision and problems; the new form; empty and failed', () => {
  const list = renderPipelineList(doc, {
    pipelines: [
      { id: 'ppl_1', key: 'demo', title: 'Demo', state: 'active', version: 4, problemCount: 0, updatedAt: '2026-12-01T08:00:00Z' }, // i18n-ignore: state and kind values are data
      { id: 'ppl_2', key: 'raw', title: '', state: 'draft', version: 1, problemCount: 2, mirror: { warning: { code: 'mirror_changed' } } }, // i18n-ignore: state and kind values are data
    ],
  });
  const rows = [...list.querySelectorAll('.pipeline-row')];
  assert.deepEqual(rows.map((row) => row.dataset.pipelineId), ['ppl_1', 'ppl_2']);
  assert.equal(rows[0].querySelector('.pipeline-name').textContent, 'Demo');
  assert.equal(rows[1].querySelector('.pipeline-name').textContent, 'raw');
  assert.deepEqual([...rows[1].querySelectorAll('.pipeline-warn-badge')].map((badge) => badge.textContent), [tEn('pipelines.view.problems', { count: 2 }), tEn('pipelines.shared.mirrorChanged')]);
  assert.ok(list.querySelector('[data-pipeline-new]'));
  const runs = renderPipelineList(doc, {
    pipelines: [
      { id: 'ppl_3', key: 'busy', state: 'active', version: 1, runs: { last: { seq: 7, state: 'running', at: '2026-12-18T08:00:00Z' }, queued: 3, queueCap: 3, full: true } }, // i18n-ignore: state and kind values are data
      { id: 'ppl_4', key: 'idle', state: 'active', version: 1, runs: { last: null, queued: 0, queueCap: null, full: false } }, // i18n-ignore: state and kind values are data
    ],
  });
  const [busy, idle] = runs.querySelectorAll('.pipeline-row-facts');
  assert.match(busy.textContent, /last run running .*3 runs queued/);
  assert.deepEqual([...busy.querySelectorAll('.pipeline-warn-badge')].map((badge) => badge.textContent), [tEn('pipelines.view.queueFull', { cap: 3 })]);
  assert.doesNotMatch(idle.textContent, /last run|queued/);
  assert.equal(idle.querySelector('.pipeline-warn-badge'), null);
  assert.equal(renderPipelineList(doc, { narrow: true }).querySelector('[data-pipeline-new]'), null, 'no New on a narrow screen');
  assert.match(renderPipelineList(doc, { narrow: true }).querySelector('.pipeline-banner')?.textContent || '', /turn your phone sideways or use a wider screen/, 'a narrow list says where New went');
  assert.equal(renderPipelineList(doc, {}).querySelector('.pipeline-banner'), null, 'no hint on a wide screen');
  const form = renderPipelineList(doc, { creating: { key: 'x', title: '' }, createError: 'taken' });
  assert.equal(form.querySelector('input[name="key"]').value, 'x');
  assert.equal(form.querySelector('.pipelines-problem').textContent, 'taken');
  assert.equal(renderPipelineList(doc, {}).querySelector('.pipelines-empty').textContent, tEn('pipelines.view.noPipelines'));
  assert.match(renderPipelineList(doc, { failed: 'HTTP 500' }).textContent, /could not be loaded: HTTP 500/);
});

test('every field has its visible name as its label: the new pipeline\'s key and title, the pipeline file', () => {
  const form = renderPipelineList(doc, { creating: { key: 'x', title: '' } });
  const text = renderTextView(doc, { text: 'a' });
  doc.body.append(form, text);
  try {
    const named = (control) => [...control.labels].map((label) => label.textContent.trim());
    assert.deepEqual(named(form.querySelector('input[name="key"]')), [tEn('pipelines.view.keyField')]);
    assert.deepEqual(named(form.querySelector('input[name="title"]')), [tEn('common.label.title')]);
    const area = text.querySelector('[data-pipeline-text]');
    assert.match(area.id, /^pipeline-text-area-\d+$/);
    assert.equal(text.querySelector(`label[for="${area.id}"]`).textContent, tEn('pipelines.view.textLabel'));
    assert.deepEqual(named(area), [tEn('pipelines.view.textLabel')]);
    assert.notEqual(renderTextView(doc, { text: 'a' }).querySelector('textarea').id, area.id, 'an id of its own each time');
    for (const control of [...form.querySelectorAll('input'), area]) assert.equal(control.getAttribute('aria-label'), null, 'the label is its name');
  } finally {
    form.remove();
    text.remove();
  }
});

test('the editor frame: the Paused switch shows with the organizer and before the list answers, not without it', () => {
  const pipeline = { id: 'ppl_1', key: 'demo', title: 'Demo', state: 'active', version: 2, paused: false, pausedBy: [] }; // i18n-ignore: state and kind values are data
  assert.ok(renderEditorFrame(doc, { pipeline }).querySelector('[data-pipeline-pause]'), 'unloaded: shown');
  assert.ok(renderEditorFrame(doc, { pipeline, organizer: true }).querySelector('[data-pipeline-pause]'));
  assert.equal(renderEditorFrame(doc, { pipeline, organizer: false }).querySelector('[data-pipeline-pause]'), null);
});

test('the editor frame: actions follow dirty, errors and problems; read-only has none', () => {
  const pipeline = { id: 'ppl_1', key: 'demo', title: 'Demo', state: 'draft', version: 2 }; // i18n-ignore: state and kind values are data
  const clean = renderEditorFrame(doc, { pipeline });
  assert.equal(clean.querySelector('[data-pipeline-save]').disabled, true);
  assert.equal(clean.querySelector('[data-pipeline-state]').dataset.pipelineState, 'active'); // i18n-ignore: state and kind values are data
  assert.equal(clean.querySelector('.pipeline-ok').textContent, tEn('pipelines.view.noProblems'));
  const dirty = renderEditorFrame(doc, { pipeline, dirty: true, counts: { errors: 0, problems: 2 } });
  assert.equal(dirty.querySelector('[data-pipeline-save]').disabled, false);
  assert.equal(dirty.querySelector('[data-pipeline-state]').disabled, true, 'not active with problems');
  assert.equal(dirty.querySelector('.pipeline-dirty').textContent, tEn('pipelines.view.unsaved'));
  const broken = renderEditorFrame(doc, { pipeline, dirty: true, counts: { errors: 1, problems: 0 } });
  assert.equal(broken.querySelector('[data-pipeline-save]').disabled, true);
  const narrow = renderEditorFrame(doc, { pipeline, readOnly: true, narrow: true, mirror: { warning: { code: 'mirror_changed', message: 'changed on disk' } } });
  assert.equal(narrow.querySelector('.pipeline-editor-actions'), null);
  assert.match(narrow.textContent, /Read-only on a narrow screen/);
  assert.equal(narrow.querySelector('[data-pipeline-mirror]'), null);
  const mirror = renderEditorFrame(doc, { pipeline, mirror: { warning: { code: 'mirror_changed', message: 'changed on disk' } } });
  assert.deepEqual([...mirror.querySelectorAll('[data-pipeline-mirror]')].map((b) => b.dataset.pipelineMirror), ['import', 'overwrite']);
  const conflict = renderEditorFrame(doc, { pipeline, conflict: { text: 'changed', keep: true } });
  assert.ok(conflict.querySelector('[data-pipeline-reload]') && conflict.querySelector('[data-pipeline-keep-mine]'));
  assert.deepEqual([...clean.querySelectorAll('[data-pipeline-tab]')].map((b) => [b.dataset.pipelineTab, b.getAttribute('aria-selected')]), [['canvas', 'true'], ['text', 'false'], ['scripts', 'false'], ['history', 'false'], ['triggers', 'false'], ['runs', 'false']]);
});

test('the editor frame: Run… runs an active pipeline, on a narrow screen too; the run form sits above the tabs', () => {
  const draft = renderEditorFrame(doc, { pipeline: { id: 'ppl_1', key: 'demo', state: 'draft' } }); // i18n-ignore: state and kind values are data
  assert.equal(draft.querySelector('[data-pipeline-run]').disabled, true);
  const active = { id: 'ppl_1', key: 'demo', state: 'active' }; // i18n-ignore: state and kind values are data
  const narrow = renderEditorFrame(doc, { pipeline: active, readOnly: true, narrow: true });
  assert.equal(narrow.querySelector('[data-pipeline-run]').disabled, false);
  const form = doc.createElement('form');
  form.className = 'run-form-here';
  const open = renderEditorFrame(doc, { pipeline: active, runForm: form });
  assert.equal(open.querySelector('[data-pipeline-run]').disabled, true, 'one form at a time');
  assert.ok(open.querySelector('.run-form-here').compareDocumentPosition(open.querySelector('.pipeline-tabs')) & 4, 'the form comes before the tabs');
});

test('the text view: errors and problems at their lines; a finding jumps to its line', () => {
  const text = 'a\nb\nc\nd';
  const view = renderTextView(doc, { text, errors: [{ line: 2, message: 'bad' }], problems: [{ line: 4, message: 'odd' }, { line: 4, message: 'odder' }] });
  const cells = [...view.querySelectorAll('.pipeline-text-line')];
  assert.equal(cells.length, 4);
  assert.deepEqual(cells.map((cell) => cell.className.replace('pipeline-text-line', '').trim()), ['', 'is-error', '', 'is-problem']);
  assert.equal(cells[3].title, 'odd\nodder');
  assert.equal(view.querySelector('[data-pipeline-text]').value, text);
  assert.deepEqual([...view.querySelectorAll('[data-pipeline-line]')].map((b) => b.dataset.pipelineLine), ['2', '4', '4']);
  assert.equal(renderTextView(doc, { text, readOnly: true }).querySelector('textarea').readOnly, true);
  // As tall as the text, however long (the frame scrolls; a capped textarea cut the lines off).
  assert.equal(renderTextView(doc, { text: 'x\n'.repeat(99) }).querySelector('textarea').rows, 101);
  assert.equal(renderTextView(doc, { text }).querySelector('textarea').rows, 12);
  assert.match(renderTextView(doc, { text }).textContent, /no problems/);
  assert.deepEqual(lineRange(text, 3), { start: 4, end: 5 });
  assert.deepEqual(lineRange(text, 99), { start: 6, end: 7 });
  assert.deepEqual([...findingsByLine([{ line: 1, message: 'x' }], []).keys()], [1]);
});

test('the history: rows, the open diff coloured, Revert only for an older revision', () => {
  const revisions = [
    { rev: 3, action: 'revert', actor: { kind: 'person' }, note: 'Reverted to revision 1', at: '2026-12-01T08:00:03Z' },
    { rev: 2, action: 'update', actor: { kind: 'agent', conversationId: 'conv-123456789' }, note: '', at: '2026-12-01T08:00:02Z' },
    { rev: 1, action: 'create', actor: { kind: 'person' }, note: '', at: '2026-12-01T08:00:01Z' },
  ];
  const diff = '--- demo (revision 1)\n+++ demo (revision 2)\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n';
  const view = renderHistory(doc, { revisions, version: 3, nextBefore: 1, open: { rev: 2, diff } });
  const heads = [...view.querySelectorAll('.pipeline-revision-head')].map((head) => head.textContent);
  assert.match(heads[0], /^#3reverted by you/);
  assert.match(heads[1], /^#2changed by session conv-123/);
  assert.equal(view.querySelector('.pipeline-revision-note').textContent, 'Reverted to revision 1');
  assert.deepEqual([...view.querySelectorAll('.pipeline-diff-line')].map((line) => line.className.split('is-')[1]), ['file', 'file', 'hunk', 'context', 'removed', 'added']); // i18n-ignore: state and kind values are data
  assert.equal(view.querySelector('[data-pipeline-revert]').dataset.pipelineRevert, '2');
  assert.equal(view.querySelector('[data-pipeline-older]').dataset.pipelineOlder, '1');
  assert.equal(renderHistory(doc, { revisions, version: 3, open: { rev: 3, diff } }).querySelector('[data-pipeline-revert]'), null, 'not the current one');
  assert.equal(renderHistory(doc, { revisions, version: 3, open: { rev: 2, diff }, readOnly: true }).querySelector('[data-pipeline-revert]'), null);
  // Opened from a switch-off card: the diff is from the card's base, and the row says so.
  const since = renderHistory(doc, { revisions, version: 3, open: { rev: 3, diff, from: 1 } });
  assert.equal(since.querySelector('.is-open .pipeline-revision-note:last-of-type').textContent, tEn('pipelines.history.since', { from: 1 }));
  assert.equal(renderHistory(doc, { revisions, version: 3, open: { rev: 2, diff } }).querySelector('.is-open .pipeline-revision-note'), null);
  assert.equal(diffLineKind('+x'), 'added');
});

// ─── The switches ────────────────────────────────────────────────────────────

const SWITCHES = () => [
  { key: 'window', type: 'switch', title: 'Maintenance window', default: 'off', value: 'off' },
  { key: 'reviewer', type: 'switch', title: '', default: 'on', value: 'on' },
];

test('the switches: real toggles named by their title; nothing without controls', () => {
  const line = renderControlSwitches(doc, { id: 'ppl_1', key: 'demo', title: 'Demo', controls: SWITCHES() });
  assert.equal(line.getAttribute('role'), 'group');
  assert.equal(line.getAttribute('aria-label'), tEn('pipelines.view.switchesOf', { name: 'Demo' }));
  assert.equal(renderControlSwitches(doc, { id: 'ppl_1', key: 'demo', controls: SWITCHES() }).getAttribute('aria-label'), tEn('pipelines.view.switchesOf', { name: 'demo' }));
  const items = [...line.querySelectorAll('.pipeline-switch')];
  assert.deepEqual(items.map((item) => [item.tagName, item.type, item.getAttribute('role'), item.getAttribute('aria-checked'), item.textContent, item.dataset.pipelineControl, item.dataset.pipelineControlOf]), [
    ['BUTTON', 'button', 'switch', 'false', 'Maintenance window', 'window', 'ppl_1'],
    ['BUTTON', 'button', 'switch', 'true', 'reviewer', 'reviewer', 'ppl_1'],
  ]);
  assert.equal(items[0].querySelector('.pipeline-switch-track').getAttribute('aria-hidden'), 'true');
  assert.equal(line.querySelector('input[type="checkbox"]'), null, 'no checkbox look');
  assert.equal(renderControlSwitches(doc, { id: 'ppl_2', controls: [] }), null);
  assert.equal(renderControlSwitches(doc, { id: 'ppl_3' }), null);
});

test('the switches in the list (under the row) and in the editor\'s head', () => {
  const list = renderPipelineList(doc, {
    pipelines: [
      { id: 'ppl_1', key: 'demo', state: 'active', version: 2, controls: SWITCHES() }, // i18n-ignore: state and kind values are data
      { id: 'ppl_2', key: 'plain', state: 'draft', version: 1 }, // i18n-ignore: state and kind values are data
    ],
  });
  const [withSwitches, without] = list.querySelectorAll('.pipeline-row');
  assert.equal(withSwitches.lastElementChild.className, 'pipeline-controls');
  assert.equal(withSwitches.querySelectorAll('[role="switch"]').length, 2);
  assert.equal(without.querySelector('.pipeline-controls'), null, 'nothing extra without controls');
  const frame = renderEditorFrame(doc, { pipeline: { id: 'ppl_1', key: 'demo', state: 'draft', version: 2, controls: SWITCHES() } }); // i18n-ignore: state and kind values are data
  assert.equal(frame.querySelectorAll('.pipeline-controls [role="switch"]').length, 2);
  const narrow = renderEditorFrame(doc, { pipeline: { id: 'ppl_1', key: 'demo', state: 'draft', version: 2, controls: SWITCHES() }, readOnly: true, narrow: true }); // i18n-ignore: state and kind values are data
  assert.equal(narrow.querySelectorAll('.pipeline-controls [role="switch"]').length, 2, 'a phone flips them too');
  assert.equal(narrow.querySelectorAll('[data-pipeline-agents-may-run][role="switch"]').length, 1, 'and the owner\'s agents switch');
});

test('Agents may run and control: a switch on the pipeline\'s page, its line, the script note, and who turned it off', () => {
  const off = renderAgentAccess(doc, { id: 'ppl_1', key: 'demo', agentsMayRun: false, model: { segments: { a: { type: 'agent' } } } });
  const item = off.querySelector('[data-pipeline-agents-may-run]');
  assert.equal(item.dataset.pipelineAgentsMayRun, 'ppl_1');
  assert.equal(item.getAttribute('role'), 'switch');
  assert.equal(item.getAttribute('aria-checked'), 'false');
  assert.equal(item.textContent, tEn('pipelines.view.agentsMayRunControl'));
  assert.equal(off.querySelectorAll('.pipeline-agent-access-note').length, 2, 'a line for each switch, no script note without scripts');
  assert.match(off.textContent, /without asking you/);
  const scripted = renderAgentAccess(doc, { id: 'ppl_1', agentsMayRun: true, model: { segments: { build: { type: 'script' }, review: { type: 'agent' }, test: { type: 'script' } } } });
  assert.equal(scripted.querySelector('[role="switch"]').getAttribute('aria-checked'), 'true');
  assert.match(scripted.textContent, /script segments \(build, test\): agents run its commands as they are/);
  const turnedOff = renderAgentAccess(doc, {
    id: 'ppl_1',
    agentsMayRun: false,
    agentsMayRunChange: { on: false, reason: 'agent_edit', at: '2026-12-20T10:00:00.000Z', by: { kind: 'agent', conversationId: 'conv-abcdefgh-1', relayName: 'relay A' } },
  });
  assert.match(turnedOff.textContent, /Turned off by a change from session conv-abc on relay A at \d{4}-\d{2}-\d{2} \d{2}:\d{2}\./);
  const ownerOff = renderAgentAccess(doc, { id: 'ppl_1', agentsMayRun: false, agentsMayRunChange: { on: false, reason: 'owner', at: '2026-12-20T10:00:00.000Z', by: { kind: 'person' } } });
  assert.doesNotMatch(ownerOff.textContent, /Turned off/);
  assert.equal(renderAgentAccess(doc, { id: 'ppl_1' }, { busy: true }).querySelector('button').disabled, true);
  assert.equal(renderAgentAccess(doc, null), null);
  assert.equal(isNewRevision({ action: 'agents_may_run', pipelineId: 'ppl_1', version: 9 }, { id: 'ppl_1', version: 2 }), false, 'the switch is no revision');
});

test('Agent edits keep agents may run: the owner\'s second switch, off by default, its line, and the Inbox card named while one is open', () => {
  const off = renderAgentAccess(doc, { id: 'ppl_1', key: 'demo', agentsMayRun: true });
  const keep = off.querySelector('[data-pipeline-agent-edits-keep]');
  assert.equal(keep.dataset.pipelineAgentEditsKeep, 'ppl_1');
  assert.equal(keep.getAttribute('role'), 'switch');
  assert.equal(keep.getAttribute('aria-checked'), 'false');
  assert.equal(keep.textContent, tEn('pipelines.view.agentEditsKeep'));
  assert.match(off.textContent, new RegExp(escapeRe(tEn('pipelines.view.agentEditsKeepNote'))));
  assert.match(off.textContent, /an agent's change turns this off\./);
  const on = renderAgentAccess(doc, { id: 'ppl_1', agentsMayRun: true, agentEditsKeep: true });
  assert.equal(on.querySelector('[data-pipeline-agent-edits-keep]').getAttribute('aria-checked'), 'true');
  assert.match(on.textContent, /turns this off unless the setting below keeps it\./);
  const change = { on: false, reason: 'agent_edit', at: '2026-12-20T10:00:00.000Z', by: { kind: 'agent', conversationId: 'conv-abcdefgh-1' } };
  assert.match(renderAgentAccess(doc, { id: 'ppl_1', agentsMayRun: false, agentsMayRunChange: change, agentsMayRunCard: true }).textContent, /\(card in your Inbox\)\./);
  assert.doesNotMatch(renderAgentAccess(doc, { id: 'ppl_1', agentsMayRun: false, agentsMayRunChange: change }).textContent, /card in your Inbox/);
  const busy = renderAgentAccess(doc, { id: 'ppl_1' }, { busy: true });
  assert.equal(busy.querySelector('[data-pipeline-agent-edits-keep]').disabled, true);
});

function flipsFixture(answers) {
  const listed = { id: 'ppl_1', controls: SWITCHES() };
  const open = { id: 'ppl_1', controls: SWITCHES() };
  const calls = [];
  const notices = [];
  const seen = [];
  let release = null;
  const flips = createControlFlips({
    request: (method, url, body) => {
      calls.push({ method, url, body });
      const answer = answers.shift();
      if (answer === 'hold') return new Promise((resolve) => { release = resolve; });
      if (answer instanceof Error) return Promise.reject(answer);
      return Promise.resolve(answer);
    },
    pipelineUrl: (id, rest) => `/api/pipelines/${id}${rest}`,
    pipelines: () => [listed, open, null],
    show: (pipeline) => seen.push(pipeline.controls[0].value),
    notice: (text) => notices.push(text),
  });
  return { flips, listed, open, calls, notices, seen, release: (answer) => release(answer) };
}

test('a flip: shown at once, sent, the relay\'s answer taken in the list and the editor', async () => {
  const relayControls = [{ ...SWITCHES()[0], value: 'on', updatedBy: 'owner' }, SWITCHES()[1]];
  const fx = flipsFixture([{ ok: true, body: { ok: true, controls: relayControls } }]);
  assert.equal(await fx.flips.flip('ppl_1', 'window'), true);
  assert.deepEqual(fx.calls, [{ method: 'POST', url: '/api/pipelines/ppl_1/controls', body: { key: 'window', value: 'on' } }]);
  assert.deepEqual(fx.seen, ['on', 'on'], 'on before the answer');
  assert.equal(fx.listed.controls[0].updatedBy, 'owner');
  assert.equal(fx.open.controls[0].value, 'on');
  assert.deepEqual(fx.notices, []);
  assert.equal(await fx.flips.flip('ppl_1', 'missing'), false);
  assert.equal(await fx.flips.flip('ppl_9', 'window'), false);
  assert.equal(fx.calls.length, 1, 'nothing sent for an unknown switch');
});

test('a refused flip goes back and says why; a failed request too', async () => {
  const fx = flipsFixture([{ ok: false, status: 403, error: 'This needs the pipeline\'s run grant.' }, new Error('network down')]);
  assert.equal(await fx.flips.flip('ppl_1', 'window'), false);
  assert.deepEqual(fx.seen, ['on', 'off']);
  assert.equal(fx.listed.controls[0].value, 'off');
  assert.equal(fx.open.controls[0].value, 'off');
  assert.deepEqual(fx.notices, [tEn('pipelines.view.switchStaysOff', { name: 'Maintenance window', error: 'This needs the pipeline\'s run grant.' })]);
  assert.equal(await fx.flips.flip('ppl_1', 'reviewer'), false);
  assert.equal(fx.listed.controls[1].value, 'on');
  assert.equal(fx.notices[1], tEn('pipelines.view.switchStaysOn', { name: 'reviewer', error: 'network down' }));
});

test('a second tap while the first is out does nothing; the socket\'s flip shows at once', async () => {
  const fx = flipsFixture(['hold']);
  const first = fx.flips.flip('ppl_1', 'window');
  assert.equal(await fx.flips.flip('ppl_1', 'window'), false);
  assert.equal(fx.calls.length, 1);
  fx.release({ ok: true, body: { controls: [{ ...SWITCHES()[0], value: 'on' }, SWITCHES()[1]] } });
  assert.equal(await first, true);
  assert.equal(fx.flips.noteChange({ action: 'update', pipelineId: 'ppl_1' }), false);
  assert.equal(fx.flips.noteChange({ action: 'control', pipelineId: 'ppl_1', version: 2, controls: [{ ...SWITCHES()[0], value: 'off' }, { ...SWITCHES()[1], value: 'off' }] }), true);
  assert.deepEqual([fx.listed, fx.open].map((pipeline) => pipeline.controls.map((control) => control.value)), [['off', 'off'], ['off', 'off']]);
  assert.equal(fx.seen.at(-1), 'off', 'the socket\'s flip is shown too');
});

test('a flip paints in place: the same nodes, the focused switch keeps focus, in the list and the editor\'s head', () => {
  const { document: page } = new JSDOM('<!doctype html><body></body>').window;
  const pipeline = { id: 'ppl_1', key: 'demo', state: 'active', version: 2, controls: SWITCHES() }; // i18n-ignore: state and kind values are data
  const root = page.createElement('div');
  root.append(renderPipelineList(page, { pipelines: [pipeline, { id: 'ppl_2', key: 'other', state: 'draft', version: 1, controls: SWITCHES() }] }), renderEditorFrame(page, { pipeline })); // i18n-ignore: state and kind values are data
  page.body.append(root);
  const switchesOf = (id, key) => [...root.querySelectorAll(`.pipeline-switch[data-pipeline-control-of="${id}"][data-pipeline-control="${key}"]`)];
  const [inList, inHead] = switchesOf('ppl_1', 'window');
  inList.focus();
  assert.equal(page.activeElement, inList);

  pipeline.controls = pipeline.controls.map((control) => (control.key === 'window' ? { ...control, value: 'on' } : control));
  assert.equal(paintControlSwitches(root, pipeline), true);
  assert.deepEqual(switchesOf('ppl_1', 'window'), [inList, inHead], 'the same nodes');
  assert.deepEqual([inList, inHead].map((node) => node.getAttribute('aria-checked')), ['true', 'true']);
  assert.equal(page.activeElement, inList, 'focus stays on the switch');
  assert.equal(switchesOf('ppl_2', 'window')[0].getAttribute('aria-checked'), 'false', 'another pipeline\'s switch is not touched');

  // Switches that no longer match the controls ask for a repaint and change nothing.
  assert.equal(paintControlSwitches(root, { ...pipeline, controls: [{ ...SWITCHES()[1], value: 'off' }] }), false);
  assert.equal(switchesOf('ppl_1', 'reviewer')[0].getAttribute('aria-checked'), 'true');
  assert.equal(paintControlSwitches(root, null), false);
});

test('the maintainer line in the editor\'s head: who, allowed, Allow pending, not allowed, problems; none without one', () => {
  const pipeline = { id: 'ppl_1', key: 'demo', state: 'draft', version: 1 }; // i18n-ignore: state and kind values are data
  assert.equal(renderMaintainerLine(doc, pipeline), null);
  assert.equal(renderEditorFrame(doc, { pipeline }).querySelector('.pipeline-maintainer'), null);
  assert.equal(maintainerWhoText({ kind: 'permanent', session: '0123456789abcdef' }), tEn('pipelines.view.actorSession', { session: '01234567' }));
  assert.equal(maintainerWhoText({ kind: 'spawned' }), tEn('pipelines.view.maintainerSpawned'));
  const line = (maintainer) => renderMaintainerLine(doc, { ...pipeline, maintainer });
  const parts = (node) => [...node.children].map((child) => child.textContent);
  assert.deepEqual(parts(line({ kind: 'spawned', state: 'allowed' })), [tEn('pipelines.view.maintainer', { who: tEn('pipelines.view.maintainerSpawned') }), tEn('pipelines.view.maintainerAllowed')]); // i18n-ignore: state and kind values are data
  const waiting = line({ kind: 'permanent', session: 'abcdef0123456789', state: 'waiting', message: 'maintainer waiting for the owner\'s Allow' }); // i18n-ignore: state and kind values are data
  assert.deepEqual(parts(waiting), [tEn('pipelines.view.maintainer', { who: tEn('pipelines.view.actorSession', { session: 'abcdef01' }) }), tEn('pipelines.view.maintainerWaiting'), tEn('pipelines.view.maintainerAllowNote')]);
  assert.equal(waiting.querySelector('.pipeline-maintainer-state').className, 'pipeline-maintainer-state is-waiting');
  assert.deepEqual(parts(line({ kind: 'spawned', state: 'denied', message: 'the owner said <b>no</b>' })), [tEn('pipelines.view.maintainer', { who: tEn('pipelines.view.maintainerSpawned') }), tEn('pipelines.view.maintainerDenied'), 'the owner said <b>no</b>']);
  assert.equal(line({ kind: 'spawned', state: 'denied', message: 'the owner said <b>no</b>' }).querySelector('b'), null, 'drawn as text');
  assert.deepEqual(parts(line({ kind: 'spawned', state: 'invalid', message: 'maintainer has problems' })).slice(1), [tEn('pipelines.view.maintainerInvalid'), 'maintainer has problems']);
  assert.equal(line({ kind: 'spawned', state: 'odd' }).querySelector('.pipeline-maintainer-state').textContent, tEn('pipelines.view.maintainerInvalid'), 'an unknown state is not called allowed');
  // The head shows it, after the owner's switch, before the tabs; a narrow screen too.
  const frame = renderEditorFrame(doc, { pipeline: { ...pipeline, maintainer: { kind: 'spawned', state: 'waiting' } }, readOnly: true, narrow: true }); // i18n-ignore: state and kind values are data
  assert.equal(frame.querySelector('.pipeline-maintainer-state').textContent, tEn('pipelines.view.maintainerWaiting'));
  assert.ok(frame.querySelector('.pipeline-maintainer').compareDocumentPosition(frame.querySelector('.pipeline-tabs')) & 4);
});

test('the maintainer line: an allowed maintainer shows no note, whatever its message says', () => {
  const pipeline = { id: 'ppl_1', key: 'demo', state: 'draft', version: 1 }; // i18n-ignore: state and kind values are data
  const allowed = renderMaintainerLine(doc, { ...pipeline, maintainer: { kind: 'permanent', session: 'abcdef0123456789', state: 'allowed', message: 'maintainer allowed by the owner' } }); // i18n-ignore: state and kind values are data
  assert.deepEqual([...allowed.children].map((child) => child.textContent), [tEn('pipelines.view.maintainer', { who: tEn('pipelines.view.actorSession', { session: 'abcdef01' }) }), tEn('pipelines.view.maintainerAllowed')]);
  assert.equal(allowed.querySelector('.pipeline-maintainer-note'), null);
});
