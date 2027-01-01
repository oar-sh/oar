import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { SCRIPT_PROGRAM_ENDINGS as SHARED_ENDINGS, SCRIPT_PROGRAMS as SHARED_PROGRAMS } from '../../../shared/pipeline-local-segments.mjs';
import { pipelineSchema } from '../../routes/pipeline-routes.mjs';
import { renderPropertiesPanel } from './pipeline-properties-panel.mjs';
import { renderStepDetail, stepScript } from './pipeline-run-viewer.mjs';
import { PIPELINES_CSS, renderEditorFrame } from './pipelines-view.mjs';
import { tEn } from './i18n-test-helper.mjs';
import {
  PIPELINE_SCRIPTS_CSS,
  SCRIPT_COLOUR_LIMIT,
  SCRIPT_PROGRAM_ENDINGS,
  SCRIPT_PROGRAMS,
  applyEdit,
  automaticLabel,
  autoProgramOf,
  createScriptEditor,
  deleteRefusal,
  enterEdit,
  fitScrollPadding,
  indentEdit,
  paintScriptCode,
  renderScriptsTab,
  repaintAround,
  scriptFieldKey,
  scriptLanguage,
  scriptSegmentStart,
  usedByText,
} from './pipeline-script-editor.mjs';

const { window } = new JSDOM('<!doctype html><body></body>');
const doc = window.document;
const SCHEMA = JSON.parse(JSON.stringify(pipelineSchema()));
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A stand-in for the page's highlight.js: it knows python and bash, and marks what it coloured.
const fakeHljs = {
  getLanguage: (name) => (['python', 'bash'].includes(name) ? { name } : undefined),
  highlightElement(node) {
    const span = node.ownerDocument.createElement('span');
    span.className = 'hljs-keyword';
    span.textContent = node.textContent;
    node.replaceChildren(span);
    node.dataset.coloured = 'yes';
  },
};

const LIST = [
  { id: 'psc_a', name: 'room.py', version: 3, lines: 12, size: 200, empty: false, usedBy: ['room', 'hall'] },
  { id: 'psc_b', name: 'tidy.sh', version: 1, lines: 1, size: 0, empty: true, usedBy: [] },
];
const READ = {
  psc_a: { ...LIST[0], code: 'print("a")\n' },
  psc_b: { ...LIST[1], code: '' },
};

/** A controller over a fake relay: `answers` by "METHOD url", else the defaults below. */
function setup({ answers = {}, confirmed = true, pipelineDirty = false, narrow = false } = {}) {
  const calls = [];
  const asked = [];
  const changed = [];
  const assigned = [];
  const state = { editor: { id: 'ppl_1', dirty: pipelineDirty, pipeline: { id: 'ppl_1', version: 7, scripts: LIST } }, paints: 0 };
  const defaults = (method, url) => {
    if (method === 'GET' && url === '/api/pipelines/ppl_1/scripts?deleted=1') return { ok: true, body: { ok: true, scripts: LIST } };
    const one = /^\/api\/pipelines\/ppl_1\/scripts\/(psc_[a-z]+)$/.exec(url);
    if (method === 'GET' && one) return READ[one[1]] ? { ok: true, body: { ok: true, script: READ[one[1]] } } : { ok: false, status: 404, code: 'script_not_found', error: 'no such script' };
    return { ok: true, body: { ok: true } };
  };
  const editor = createScriptEditor({
    request: async (method, url, body) => {
      calls.push([method, url, body]);
      const answer = answers[`${method} ${url}`];
      return typeof answer === 'function' ? answer(body) : (answer || defaults(method, url));
    },
    pipelineUrl: (id, rest = '') => `/api/pipelines/${id}${rest}`,
    editor: () => state.editor,
    renderNow: () => { state.paints += 1; },
    scriptsChanged: (change) => changed.push(change),
    assignScript: (segment, name) => assigned.push([segment, name]),
    confirm: (text) => { asked.push(text); return confirmed; },
    doc: () => doc,
    hljs: () => fakeHljs,
    narrow: () => narrow,
  });
  const at = (selector, dataset = {}) => (wanted) => (wanted === selector ? { dataset } : null);
  const writes = () => calls.filter(([method]) => method !== 'GET');
  return { editor, calls, writes, asked, changed, assigned, state, at };
}

async function opened(options = {}) {
  const ctx = setup(options);
  await ctx.editor.load();
  ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: 'psc_a' }));
  await settle();
  return ctx;
}

/** Types into the open script's field as the browser would (the input event's target). */
function type(ctx, code) {
  const area = doc.createElement('textarea');
  area.dataset.scriptCode = '1';
  area.dataset.scriptId = ctx.state.editor.scripts.current.id;
  area.value = code;
  return ctx.editor.input(area);
}

// ─── Contracts ───────────────────────────────────────────────────────────────

test('the program names and endings are the shared ones', () => {
  assert.deepEqual([...SCRIPT_PROGRAMS], [...SHARED_PROGRAMS]);
  assert.deepEqual(JSON.parse(JSON.stringify(SCRIPT_PROGRAM_ENDINGS)), JSON.parse(JSON.stringify(SHARED_ENDINGS)));
  assert.equal(autoProgramOf('room.py'), 'python');
  assert.equal(autoProgramOf('x.MJS'), 'node');
  assert.equal(autoProgramOf('run.bat'), 'cmd');
  assert.equal(autoProgramOf('notes.txt'), '');
  assert.equal(autoProgramOf('Makefile'), '');
});

test('the program list: "Automatic (python3)" with what the relay finds, plain "Automatic" without the list', () => {
  const programs = { auto: { found: null }, python: { found: 'python3' }, bash: { found: 'bash' }, node: { found: 'node' }, powershell: { found: null }, cmd: { found: null } };
  assert.equal(automaticLabel('room.py', programs), 'Automatic (python3)');
  assert.equal(automaticLabel('tidy.sh', programs), 'Automatic (bash)');
  assert.equal(automaticLabel('setup.ps1', programs), 'Automatic (no PowerShell found)');
  assert.equal(automaticLabel('notes.txt', programs), tEn('pipelineEditor.program.auto'));
  // The route is not there (404) or the call failed: no list.
  assert.equal(automaticLabel('room.py', null), tEn('pipelineEditor.program.auto'));
  assert.equal(automaticLabel('room.py', {}), tEn('pipelineEditor.program.auto'));
  assert.equal(automaticLabel('', programs), tEn('pipelineEditor.program.auto'));
});

// ─── The tab ─────────────────────────────────────────────────────────────────

test('the tab: the list with lines and users or "not used", the open script with its own Save', async () => {
  const ctx = await opened();
  const tab = ctx.editor.body();
  const rows = [...tab.querySelectorAll('[data-script-pick]')];
  assert.deepEqual(rows.map((row) => row.dataset.scriptPick), ['psc_a', 'psc_b']);
  assert.match(rows[0].textContent, /room\.py.*12 lines.*used by room, hall/);
  assert.match(rows[1].textContent, /tidy\.sh.*1 line.*not used/);
  assert.equal(rows[0].getAttribute('aria-current'), 'true');
  assert.ok(tab.querySelector('[data-script-new]'));
  assert.ok(tab.querySelector('[data-script-rename]'));
  assert.ok(tab.querySelector('[data-script-delete]'));
  const area = tab.querySelector('textarea[data-script-code]');
  assert.equal(area.value, 'print("a")\n');
  assert.equal(area.readOnly, false);
  const save = tab.querySelector('[data-script-save]');
  assert.equal(save.disabled, true, 'nothing to save yet');
  assert.equal(tab.querySelector('.pipeline-dirty'), null);
  // The gutter counts the lines, the trailing empty one too.
  assert.equal(tab.querySelectorAll('.pipeline-text-gutter .pipeline-text-line').length, 2);
  assert.equal(usedByText(LIST[1]), tEn('pipelineEditor.scripts.unused'));
});

test('a narrow screen reads only: the list on top, no New, Rename, Delete or Save, the field read-only', async () => {
  const ctx = await opened({ narrow: true });
  const tab = ctx.editor.body({ readOnly: true });
  assert.ok(tab.classList.contains('is-narrow'));
  assert.equal(tab.firstElementChild.className, 'pipeline-scripts-list');
  for (const selector of ['[data-script-new]', '[data-script-rename]', '[data-script-delete]', '[data-script-save]']) assert.equal(tab.querySelector(selector), null, selector);
  assert.equal(tab.querySelector('textarea[data-script-code]').readOnly, true);
  assert.ok(tab.querySelector('[data-script-history]'), 'the history still reads');
  // A click that slipped through changes nothing.
  ctx.editor.click(ctx.at('[data-script-new]'));
  assert.equal(ctx.state.editor.scripts.creating, null);
});

test('colours by the file ending; an unknown ending or a script over the limit is plain text', () => {
  const state = (name, code) => ({ list: [], current: { id: 'psc_x', name, version: 1, code, draft: code, dirty: false }, view: 'code', history: {} });
  const coloured = (name, code) => renderScriptsTab(doc, state(name, code), { hljs: fakeHljs }).querySelector('.pipeline-script-hl');
  assert.equal(coloured('room.py', 'x = 1').dataset.coloured, 'yes');
  assert.ok(coloured('room.py', 'x = 1').classList.contains('language-python'));
  assert.equal(coloured('notes.txt', 'x = 1').dataset.coloured, undefined);
  assert.equal(coloured('room.js', 'x = 1').dataset.coloured, undefined, 'a language the build lacks is plain');
  const big = 'x'.repeat(SCRIPT_COLOUR_LIMIT + 1);
  assert.equal(coloured('room.py', big).dataset.coloured, undefined);
  assert.equal(scriptLanguage('a.sh', fakeHljs), 'bash');
  assert.equal(scriptLanguage('a.sh', null), '');
  // Text, never markup.
  const node = coloured('notes.txt', '<b>x</b>');
  assert.equal(node.querySelector('b'), null);
  assert.equal(node.textContent, '<b>x</b>');
});

test('typing marks the script unsaved in place, with no repaint (that would empty the browser\'s undo); the pipeline is not dirty', async () => {
  const ctx = await opened();
  document_body(ctx.editor.body());
  const area = doc.querySelector('textarea[data-script-code]');
  assert.deepEqual([area.selectionStart, area.selectionEnd], [0, 0], 'a fresh field has its caret at the start, so focus by key does not scroll to the end');
  const paints = ctx.state.paints;
  assert.equal(doc.querySelector('[data-script-save]').disabled, true);
  area.value = 'print("b")\nprint("c")\n';
  assert.equal(ctx.editor.input(area), true);
  assert.equal(ctx.state.editor.scripts.current.dirty, true);
  assert.equal(ctx.editor.dirty(), true);
  assert.equal(ctx.state.editor.dirty, false, 'the pipeline\'s own mark stays');
  assert.equal(ctx.state.paints, paints, 'no repaint when the mark flips');
  assert.deepEqual([...doc.querySelectorAll('.pipeline-dirty')].map((node) => node.textContent), [tEn('pipelineEditor.scripts.unsaved'), tEn('pipelineEditor.scripts.unsavedCode')]);
  assert.equal(doc.querySelector('[data-script-save]').disabled, false);
  assert.equal(doc.querySelector('.pipeline-script-hl').textContent, 'print("b")\nprint("c")\n ');
  assert.equal(doc.querySelectorAll('.pipeline-text-gutter .pipeline-text-line').length, 3);
  area.value += '#';
  ctx.editor.input(area);
  assert.equal(doc.querySelectorAll('.pipeline-dirty').length, 2, 'once each');
  area.value = 'print("a")\n';
  ctx.editor.input(area);
  assert.equal(doc.querySelectorAll('.pipeline-dirty').length, 0, 'back to the saved code');
  assert.equal(doc.querySelector('[data-script-save]').disabled, true);
  assert.equal(ctx.state.paints, paints);
  const tab = ctx.editor.body();
  assert.equal(tab.querySelector('.pipeline-dirty'), null);
});

function document_body(node) {
  doc.body.replaceChildren(node);
  return node;
}

// ─── Save and conflict ───────────────────────────────────────────────────────

test('own save: PATCH with the code, the version read and the note; the list and the pipeline read again', async () => {
  const ctx = await opened({ answers: { 'PATCH /api/pipelines/ppl_1/scripts/psc_a': { ok: true, body: { ok: true, scriptId: 'psc_a', name: 'room.py', version: 4, rev: 4 } } } });
  type(ctx, 'print("b")\n');
  const note = doc.createElement('input');
  note.dataset.scriptNote = '1';
  note.value = 'louder';
  ctx.editor.input(note);
  ctx.editor.click(ctx.at('[data-script-save]'));
  await settle();
  assert.deepEqual(ctx.writes(), [['PATCH', '/api/pipelines/ppl_1/scripts/psc_a', { code: 'print("b")\n', version: 3, note: 'louder' }]]);
  const current = ctx.state.editor.scripts.current;
  assert.equal(current.version, 4);
  assert.equal(current.dirty, false);
  assert.equal(current.note, '');
  assert.equal(current.notice, tEn('pipelineEditor.scripts.saved', { version: 4 }));
  assert.deepEqual(ctx.changed, [{ renamed: false }]);
  assert.equal(ctx.calls.filter(([method, url]) => method === 'GET' && url === '/api/pipelines/ppl_1/scripts?deleted=1').length, 2);
});

test('a conflict on save shows the script\'s own banner; Keep mine saves over the newest revision, Load theirs drops mine', async () => {
  const conflict = { ok: false, status: 409, code: 'PIPELINE_CONFLICT', error: 'changed', details: { scriptId: 'psc_a', name: 'room.py', version: 5, by: { kind: 'agent', conversationId: 'abcdef123456', relayName: 'relay A' } } };
  let theirs = { ...READ.psc_a, version: 5, code: 'theirs\n' };
  const ctx = await opened({ answers: { 'PATCH /api/pipelines/ppl_1/scripts/psc_a': conflict } });
  type(ctx, 'mine\n');
  ctx.editor.click(ctx.at('[data-script-save]'));
  await settle();
  const current = ctx.state.editor.scripts.current;
  assert.equal(current.conflict.text, tEn('pipelineEditor.conflict.byAt', { script: 'room.py', who: tEn('pipelineEditor.who.sessionOn', { session: 'abcdef12', relay: 'relay A' }), version: 5 }));
  assert.equal(current.dirty, true, 'mine is kept');
  assert.equal(current.draft, 'mine\n');
  const banner = ctx.editor.body().querySelector('.pipeline-banner.is-warn');
  assert.ok(banner.querySelector('[data-script-reload]') && banner.querySelector('[data-script-keep-mine]'));
  READ.psc_a_theirs = theirs;
  const original = READ.psc_a;
  READ.psc_a = theirs;
  try {
    ctx.editor.click(ctx.at('[data-script-keep-mine]'));
    await settle();
    assert.equal(ctx.state.editor.scripts.current.version, 5);
    assert.equal(ctx.state.editor.scripts.current.draft, 'mine\n');
    assert.equal(ctx.state.editor.scripts.current.conflict, null);
    ctx.state.editor.scripts.current.conflict = { text: 'again' };
    ctx.editor.click(ctx.at('[data-script-reload]'));
    await settle();
    assert.equal(ctx.state.editor.scripts.current.draft, 'theirs\n');
    assert.equal(ctx.state.editor.scripts.current.dirty, false);
    assert.equal(ctx.state.editor.scripts.current.conflict, null);
  } finally {
    READ.psc_a = original;
    delete READ.psc_a_theirs;
  }
  theirs = null;
});

test('a change elsewhere: loaded again when nothing is unsaved, the banner when the code is unsaved; our own version is no change', async () => {
  const ctx = await opened();
  const event = (version) => ({ action: 'script', pipelineId: 'ppl_1', version: 7, script: { id: 'psc_a', name: 'room.py', action: 'update', version } });
  ctx.editor.noteChange(event(3));
  await settle();
  assert.equal(ctx.state.editor.scripts.current.conflict, null);
  type(ctx, 'mine\n');
  ctx.editor.noteChange(event(4));
  await settle();
  assert.match(ctx.state.editor.scripts.current.conflict.text, /room\.py was changed elsewhere; it is at revision 4 now/);
  assert.equal(ctx.state.editor.scripts.current.draft, 'mine\n');
  ctx.state.editor.scripts.current.conflict = null;
  ctx.state.editor.scripts.current.dirty = false;
  const reads = ctx.calls.filter(([method, url]) => method === 'GET' && url.endsWith('/psc_a')).length;
  ctx.editor.noteChange(event(4));
  await settle();
  assert.equal(ctx.calls.filter(([method, url]) => method === 'GET' && url.endsWith('/psc_a')).length, reads + 1, 'read again');
  assert.equal(ctx.editor.noteChange({ action: 'update', pipelineId: 'ppl_1', version: 8 }), false);
  assert.equal(ctx.editor.noteChange({ ...event(9), pipelineId: 'ppl_2' }), false);
});

// ─── Leaving with unsaved code ───────────────────────────────────────────────

test('unsaved code asks before another script opens; No keeps it, Yes drops it', async () => {
  const ctx = await opened({ confirmed: false });
  type(ctx, 'mine\n');
  assert.equal(ctx.editor.mayLeave(), false);
  assert.deepEqual(ctx.asked, [tEn('pipelineEditor.scripts.leave', { name: 'room.py' })]);
  ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: 'psc_b' }));
  await settle();
  assert.equal(ctx.asked.length, 2);
  assert.equal(ctx.state.editor.scripts.current.id, 'psc_a');
  assert.equal(ctx.state.editor.scripts.current.draft, 'mine\n');
  // From a run's step too.
  assert.equal(await ctx.editor.openAt({ id: 'psc_b', rev: 1 }), false);
  assert.equal(ctx.state.editor.scripts.current.id, 'psc_a');
  const yes = await opened({ confirmed: true });
  type(yes, 'mine\n');
  yes.editor.click(yes.at('[data-script-pick]', { scriptPick: 'psc_b' }));
  await settle();
  assert.equal(yes.asked.length, 1);
  assert.equal(yes.state.editor.scripts.current.id, 'psc_b');
  assert.equal(yes.editor.dirty(), false);
});

test('nothing unsaved: no question', async () => {
  const ctx = await opened({ confirmed: false });
  assert.equal(ctx.editor.mayLeave(), true);
  assert.equal(ctx.editor.dirty(), false);
  ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: 'psc_b' }));
  await settle();
  assert.deepEqual(ctx.asked, []);
  assert.equal(ctx.state.editor.scripts.current.id, 'psc_b');
});

// ─── New, Rename, Delete ─────────────────────────────────────────────────────

test('New script makes it at once and opens it; from the panel it is set on the segment', async () => {
  const ctx = setup({ answers: { 'POST /api/pipelines/ppl_1/scripts': { ok: true, body: { ok: true, scriptId: 'psc_b', name: 'tidy.sh', version: 1 } } } });
  await ctx.editor.load();
  ctx.editor.startNew({ segment: 'clean' });
  const form = document_body(ctx.editor.body()).querySelector('[data-script-new-form]');
  form.elements.name.value = ' tidy.sh ';
  assert.equal(ctx.editor.submit(form), true);
  await settle();
  await settle();
  assert.deepEqual(ctx.writes(), [['POST', '/api/pipelines/ppl_1/scripts', { name: 'tidy.sh', code: '' }]]);
  assert.equal(ctx.state.editor.scripts.current.id, 'psc_b');
  assert.equal(ctx.state.editor.scripts.creating, null);
  assert.deepEqual(ctx.assigned, [['clean', 'tidy.sh']]);
  assert.deepEqual(ctx.changed, [{ renamed: false }]);
});

test('a refused name stays in the form with the reason', async () => {
  const ctx = setup({ answers: { 'POST /api/pipelines/ppl_1/scripts': { ok: false, status: 409, code: 'script_name_taken', error: 'the pipeline has a script Room.py already' } } });
  ctx.editor.click(ctx.at('[data-script-new]'));
  const form = document_body(ctx.editor.body()).querySelector('[data-script-new-form]');
  form.elements.name.value = 'room.py';
  ctx.editor.submit(form);
  await settle();
  assert.equal(ctx.state.editor.scripts.creating.error, 'the pipeline has a script Room.py already');
  assert.match(ctx.editor.body().querySelector('[data-script-new-form]').textContent, /already/);
});

test('rename with references: the pipeline\'s version goes along, and its new revision is ours', async () => {
  const ctx = await opened({ answers: { 'POST /api/pipelines/ppl_1/scripts/psc_a/rename': { ok: true, body: { ok: true, scriptId: 'psc_a', name: 'hall.py', version: 4, pipelineRev: 8 } } } });
  type(ctx, 'mine\n');
  ctx.editor.click(ctx.at('[data-script-rename]'));
  const form = document_body(ctx.editor.body()).querySelector('[data-script-rename-form]');
  assert.equal(form.elements.name.value, 'room.py');
  form.elements.name.value = 'hall.py';
  ctx.editor.submit(form);
  await settle();
  assert.deepEqual(ctx.writes(), [['POST', '/api/pipelines/ppl_1/scripts/psc_a/rename', { name: 'hall.py', version: 3, pipelineVersion: 7 }]]);
  const current = ctx.state.editor.scripts.current;
  assert.equal(current.name, 'hall.py');
  assert.equal(current.version, 4);
  assert.equal(current.draft, 'mine\n', 'the unsaved code stays');
  assert.equal(current.notice, tEn('pipelineEditor.scripts.renamedSteps', { name: 'hall.py' }));
  assert.deepEqual(ctx.changed, [{ renamed: true, pipelineVersion: 8 }]);
});

test('rename waits for the pipeline\'s text: off while it is unsaved, and refused before any request', async () => {
  const ctx = await opened({ pipelineDirty: true });
  const rename = ctx.editor.body().querySelector('[data-script-rename]');
  assert.equal(rename.disabled, true);
  assert.match(rename.title, /Save the pipeline first/);
  ctx.state.editor.scripts.renaming = { name: 'room.py', error: '' };
  const form = document_body(ctx.editor.body()).querySelector('[data-script-rename-form]');
  form.elements.name.value = 'hall.py';
  ctx.editor.submit(form);
  await settle();
  assert.deepEqual(ctx.writes(), []);
  assert.match(ctx.state.editor.scripts.renaming.error, /Save the pipeline first/);
});

test('delete of a used one says which segments use it and sends nothing', async () => {
  const ctx = await opened();
  ctx.editor.click(ctx.at('[data-script-delete]'));
  await settle();
  assert.deepEqual(ctx.writes(), []);
  assert.deepEqual(ctx.asked, []);
  assert.equal(ctx.state.editor.scripts.current.notice, tEn('pipelineEditor.scripts.inUse', { count: 2, name: 'room.py', segments: 'room, hall' }));
  assert.equal(deleteRefusal(LIST[1]), '');
});

test('delete of an unused one asks, then deletes; the relay\'s script_in_use is shown the same way', async () => {
  const ctx = setup();
  await ctx.editor.load();
  ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: 'psc_b' }));
  await settle();
  ctx.editor.click(ctx.at('[data-script-delete]'));
  await settle();
  assert.deepEqual(ctx.asked, [tEn('pipelineEditor.scripts.deleteConfirm', { name: 'tidy.sh' })]);
  assert.deepEqual(ctx.writes(), [['DELETE', '/api/pipelines/ppl_1/scripts/psc_b?version=1', undefined]]);
  assert.equal(ctx.state.editor.scripts.current, null);
  assert.equal(ctx.state.editor.scripts.notice, tEn('pipelineEditor.scripts.wasDeleted', { name: 'tidy.sh' }));
  assert.deepEqual(ctx.changed, [{ renamed: false }]);

  const stale = setup({ answers: { 'DELETE /api/pipelines/ppl_1/scripts/psc_b?version=1': { ok: false, status: 409, code: 'script_in_use', error: 'in use', details: { segments: ['late'] } } } }); // i18n-ignore: a server error text as data
  await stale.editor.load();
  stale.editor.click(stale.at('[data-script-pick]', { scriptPick: 'psc_b' }));
  await settle();
  stale.editor.click(stale.at('[data-script-delete]'));
  await settle();
  assert.equal(stale.state.editor.scripts.current.notice, tEn('pipelineEditor.scripts.inUse', { count: 1, name: 'tidy.sh', segments: 'late' }));
});

// ─── History ─────────────────────────────────────────────────────────────────

test('history: the revisions newest first with their diff, Revert to one; read through the pipeline\'s history builder', async () => {
  const revisions = [
    { rev: 3, action: 'update', name: 'room.py', actor: { kind: 'person' }, note: 'louder', at: '2026-12-20T10:00:00Z' },
    { rev: 2, action: 'rename', name: 'room.py', actor: { kind: 'person' }, note: '', at: '2026-12-19T10:00:00Z' },
    { rev: 1, action: 'create', name: 'old.py', actor: { kind: 'person' }, note: '', at: '2026-12-18T10:00:00Z' },
  ];
  const ctx = await opened({ answers: {
    'GET /api/pipelines/ppl_1/scripts/psc_a/revisions': { ok: true, body: { ok: true, revisions, nextBefore: null } },
    'GET /api/pipelines/ppl_1/scripts/psc_a/revisions/1': { ok: true, body: { ok: true, revision: { rev: 1, code: '', diff: '--- a\n+++ b\n@@ -0,0 +1 @@\n+x\n' } } },
    'POST /api/pipelines/ppl_1/scripts/psc_a/revert': { ok: true, body: { ok: true, version: 4 } },
  } });
  ctx.editor.click(ctx.at('[data-script-history]'));
  await settle();
  let tab = ctx.editor.body();
  assert.deepEqual([...tab.querySelectorAll('[data-script-rev]')].map((node) => node.dataset.scriptRev), ['3', '2', '1']);
  assert.match(tab.querySelector('[data-script-rev="2"]').textContent, /renamed by you/);
  assert.equal(tab.querySelector('[data-pipeline-rev]'), null, 'not the pipeline\'s buttons');
  ctx.editor.click(ctx.at('[data-script-rev]', { scriptRev: '1' }));
  await settle();
  tab = ctx.editor.body();
  assert.equal(tab.querySelectorAll('.pipeline-diff-line.is-added').length, 1);
  const revert = tab.querySelector('[data-script-revert="1"]');
  assert.ok(revert);
  ctx.editor.click(ctx.at('[data-script-revert]', { scriptRevert: '1' }));
  await settle();
  await settle();
  assert.deepEqual(ctx.writes(), [['POST', '/api/pipelines/ppl_1/scripts/psc_a/revert', { rev: 1, version: 3 }]]);
  assert.match(ctx.asked[0], /Revert room\.py to revision 1\?/);
});

test('a run\'s step opens the tab at the revision it used, by id; a deleted script says so and offers Restore', async () => {
  const deleted = { id: 'psc_z', name: 'gone.py', version: 5, lines: 1, usedBy: [], deletedAt: '2026-12-21T10:00:00Z', code: 'x\n' };
  const ctx = setup({ answers: {
    'GET /api/pipelines/ppl_1/scripts/psc_z': { ok: true, body: { ok: true, script: deleted } },
    'GET /api/pipelines/ppl_1/scripts/psc_z/revisions': { ok: true, body: { ok: true, revisions: [{ rev: 5, action: 'delete', actor: { kind: 'person' } }, { rev: 4, action: 'update', actor: { kind: 'person' } }], nextBefore: null } },
    'GET /api/pipelines/ppl_1/scripts/psc_z/revisions/4': { ok: true, body: { ok: true, revision: { rev: 4, code: 'x\n', diff: '+x' } } },
  } });
  assert.equal(await ctx.editor.openAt({ id: 'psc_z', rev: 4 }), true);
  const scripts = ctx.state.editor.scripts;
  assert.equal(scripts.view, 'history');
  assert.equal(scripts.history.open.rev, 4);
  const tab = ctx.editor.body();
  assert.match(tab.textContent, /This script was deleted/);
  assert.ok(tab.querySelector('[data-script-restore]'));
  assert.equal(tab.querySelector('[data-script-delete]'), null);
  assert.equal(tab.querySelector('[data-script-revert]'), null, 'a deleted script is restored first');
});

test('deleted scripts: a folded Deleted (n) at the list\'s end, only when there are any; one opens with Restore; a taken name shows the relay\'s refusal', async () => {
  const gone = { id: 'psc_z', name: 'room.py', version: 5, lines: 1, usedBy: [], deletedAt: '2026-12-21T10:00:00Z' };
  const none = setup();
  await none.editor.load();
  assert.equal(none.editor.body().querySelector('[data-script-deleted-toggle]'), null, 'no entry without deleted scripts');
  const ctx = setup({ answers: {
    'GET /api/pipelines/ppl_1/scripts?deleted=1': { ok: true, body: { ok: true, scripts: [...LIST, gone] } },
    'GET /api/pipelines/ppl_1/scripts/psc_z': { ok: true, body: { ok: true, script: { ...gone, code: 'x\n' } } },
    'POST /api/pipelines/ppl_1/scripts/psc_z/restore': { ok: false, status: 409, code: 'script_name_taken', error: 'the pipeline has a script room.py already' },
  } });
  await ctx.editor.load();
  assert.deepEqual(ctx.editor.list().map((entry) => entry.name), ['room.py', 'tidy.sh'], 'the panel knows the live ones only');
  let tab = ctx.editor.body();
  const toggle = tab.querySelector('[data-script-deleted-toggle]');
  assert.equal(toggle.textContent, '▸ Deleted (1)');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(tab.querySelectorAll('[data-script-pick]').length, 2, 'folded by default');
  ctx.editor.click(ctx.at('[data-script-deleted-toggle]'));
  tab = ctx.editor.body();
  assert.equal(tab.querySelector('[data-script-deleted-toggle]').getAttribute('aria-expanded'), 'true');
  const item = tab.querySelector('.pipeline-scripts-deleted [data-script-pick]');
  assert.equal(item.dataset.scriptPick, 'psc_z');
  assert.match(item.textContent, /deleted 2026-12-21/);
  ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: 'psc_z' }));
  await settle();
  tab = ctx.editor.body();
  assert.match(tab.textContent, /This script was deleted/);
  ctx.editor.click(ctx.at('[data-script-restore]'));
  await settle();
  assert.deepEqual(ctx.writes(), [['POST', '/api/pipelines/ppl_1/scripts/psc_z/restore', { version: 5 }]]);
  assert.equal(ctx.state.editor.scripts.current.notice, tEn('pipelineEditor.scripts.notRestored', { error: 'the pipeline has a script room.py already' }));
});

// ─── Keys ────────────────────────────────────────────────────────────────────

test('indent keys: Tab at the caret, Tab and Shift+Tab over the lines a selection touches', () => {
  assert.deepEqual(indentEdit('ab', 1, 1, { unit: '  ' }), { from: 1, to: 1, text: '  ', selStart: 3, selEnd: 3 });
  // Two lines selected from the middle of the first: both move, the selection with them.
  const text = 'one\ntwo\nthree';
  assert.deepEqual(indentEdit(text, 1, 6, { unit: '  ' }), { from: 0, to: 7, text: '  one\n  two', selStart: 3, selEnd: 10 });
  // A selection that ends at a line's start leaves that line.
  assert.deepEqual(indentEdit(text, 0, 8, { unit: '    ' }), { from: 0, to: 7, text: '    one\n    two', selStart: 0, selEnd: 16 });
  // Empty lines stay empty.
  assert.equal(indentEdit('a\n\nb', 0, 4, { unit: '  ' }).text, '  a\n\n  b');
  // Shift+Tab takes up to one unit (or one tab) away, also without a selection.
  assert.deepEqual(indentEdit('    x', 5, 5, { outdent: true, unit: '  ' }), { from: 0, to: 5, text: '  x', selStart: 3, selEnd: 3 });
  assert.equal(indentEdit('\tx\n y', 0, 5, { outdent: true, unit: '  ' }).text, 'x\ny');
  assert.equal(indentEdit('x', 1, 1, { outdent: true }), null, 'nothing to take away');
  // Enter keeps the indent of the line.
  assert.deepEqual(enterEdit('  if x:\n', 7, 7), { from: 7, to: 7, text: '\n  ', selStart: 10, selEnd: 10 });
  assert.equal(enterEdit('\tx', 2, 2).text, '\n\t');
});

/** A textarea with the browser's undo as it works for insertText: each insert one step. */
function undoableArea(value) {
  const area = doc.createElement('textarea');
  doc.body.replaceChildren(area);
  area.value = value;
  const undo = [];
  const fakeDoc = {
    execCommand(command, _ui, text) {
      if (command !== 'insertText') return false;
      const before = { value: area.value, start: area.selectionStart, end: area.selectionEnd };
      area.setRangeText(text, area.selectionStart, area.selectionEnd, 'end');
      undo.push(before);
      area.dispatchEvent(new window.Event('input', { bubbles: true }));
      return true;
    },
    defaultView: window,
  };
  return { area, fakeDoc, undo: () => { const step = undo.pop(); area.value = step.value; area.setSelectionRange(step.start, step.end); }, steps: () => undo.length };
}

test('the keys in the field: Tab, Shift+Tab, Enter; Escape then Tab leaves; each one undo step', () => {
  const { area, fakeDoc, undo, steps } = undoableArea('def f():\nreturn 1\n');
  const key = (init) => {
    const event = new window.KeyboardEvent('keydown', { key: init.key, shiftKey: !!init.shiftKey, cancelable: true });
    Object.defineProperty(event, 'target', { value: area });
    const own = scriptFieldKey(event, area, { name: 'f.py', doc: fakeDoc });
    return { own, prevented: event.defaultPrevented };
  };
  area.setSelectionRange(9, 9);
  assert.deepEqual(key({ key: 'Tab' }), { own: true, prevented: true });
  assert.equal(area.value, 'def f():\n    return 1\n');
  assert.equal(area.selectionStart, 13);
  // Undo after indent: the browser's own undo takes it back in one step.
  assert.equal(steps(), 1);
  undo();
  assert.equal(area.value, 'def f():\nreturn 1\n');
  area.setSelectionRange(0, area.value.length - 1);
  key({ key: 'Tab' });
  assert.equal(area.value, '    def f():\n    return 1\n');
  assert.equal(steps(), 1, 'a whole selection is one step');
  key({ key: 'Tab', shiftKey: true });
  assert.equal(area.value, 'def f():\nreturn 1\n');
  undo();
  assert.equal(area.value, '    def f():\n    return 1\n');
  area.setSelectionRange(12, 12);
  key({ key: 'Enter' });
  assert.equal(area.value, '    def f():\n    \n    return 1\n');
  assert.equal(area.selectionStart, 17);
  // Escape, then Tab: the browser's Tab (focus moves on), nothing typed.
  const before = area.value;
  assert.deepEqual(key({ key: 'Escape' }), { own: false, prevented: false });
  assert.deepEqual(key({ key: 'Tab' }), { own: false, prevented: false });
  assert.equal(area.value, before);
  // Armed once only.
  assert.equal(key({ key: 'Tab' }).own, true);
  area.readOnly = true;
  assert.equal(key({ key: 'Tab' }).own, false, 'a read-only field keeps the browser\'s Tab');
});

test('an edit never sets value: insertText, else setRangeText with an input event', () => {
  const area = doc.createElement('textarea');
  doc.body.replaceChildren(area);
  area.value = 'ab';
  let inputs = 0;
  area.addEventListener('input', () => { inputs += 1; });
  const noInsert = { execCommand: () => false, defaultView: window };
  applyEdit(area, { from: 1, to: 1, text: 'X', selStart: 2, selEnd: 2 }, noInsert);
  assert.equal(area.value, 'aXb');
  assert.equal(inputs, 1);
  assert.equal(area.selectionStart, 2);
});

// ─── Repaint ─────────────────────────────────────────────────────────────────

test('a repaint keeps the field: the same textarea, its caret and its scroll', async () => {
  const ctx = await opened();
  const host = doc.createElement('div');
  doc.body.replaceChildren(host);
  host.append(ctx.editor.body());
  const area = host.querySelector('textarea[data-script-code]');
  area.value = 'print("a")\nprint("b")\n';
  ctx.editor.input(area);
  area.focus();
  area.setSelectionRange(5, 8);
  const kept = ctx.editor.keep(host);
  host.replaceChildren(ctx.editor.body());
  ctx.editor.restore(host, kept);
  const now = host.querySelector('textarea[data-script-code]');
  assert.equal(now, area, 'the same element');
  assert.equal(doc.activeElement, area);
  assert.deepEqual([area.selectionStart, area.selectionEnd], [5, 8]);
  // Another script's field is never swapped in.
  const other = ctx.editor.keep(host);
  ctx.state.editor.scripts.current = { ...ctx.state.editor.scripts.current, id: 'psc_b', draft: '', code: '' };
  host.replaceChildren(ctx.editor.body());
  ctx.editor.restore(host, other);
  assert.notEqual(host.querySelector('textarea[data-script-code]'), area);
});

test('paintScriptCode repaints colours and the gutter without touching the textarea', () => {
  const state = { list: [], current: { id: 'psc_x', name: 'a.py', version: 1, code: 'a', draft: 'a', dirty: false }, view: 'code', history: {} };
  const tab = document_body(renderScriptsTab(doc, state, { hljs: fakeHljs }));
  const area = tab.querySelector('textarea');
  assert.equal(paintScriptCode(tab.querySelector('.pipeline-script-frame'), 'a\nb\nc', 'a.py', fakeHljs), true);
  assert.equal(tab.querySelector('textarea'), area);
  assert.equal(tab.querySelectorAll('.pipeline-text-gutter .pipeline-text-line').length, 3);
  assert.equal(tab.querySelector('.pipeline-script-hl').textContent, 'a\nb\nc');
});

// ─── The panel ───────────────────────────────────────────────────────────────

function panelFor(segment, options = {}) {
  const calls = [];
  const opened = [];
  const panel = renderPropertiesPanel(doc, {
    model: { pipeline: 'p', segments: { room: segment } },
    schema: SCHEMA,
    selection: { segment: 'room' },
    scripts: LIST,
    onChange: (path, value) => calls.push([path, value]),
    onNewScript: (key) => opened.push(['new', key]),
    onEditScript: (name) => opened.push(['edit', name]),
    ...options,
  });
  doc.body.replaceChildren(panel);
  return { panel, calls, opened };
}

test('the panel: a script segment starts with the choice, Script of this pipeline with its list, New and Edit', () => {
  const { panel, calls, opened } = panelFor({ type: 'script', script: 'room.py', args: ['--fast'] }, { scriptPrograms: { python: { found: 'python3' } } });
  const radios = [...panel.querySelectorAll('[data-script-choice]')];
  assert.deepEqual(radios.map((radio) => [radio.value, radio.checked]), [['script', true], ['command', false]]);
  assert.deepEqual([...panel.querySelectorAll('label.pipeline-props-radio')].map((label) => label.textContent), [tEn('pipelineEditor.script.ofPipeline'), tEn('pipelineEditor.script.onRelay')]);
  const pick = panel.querySelector('[data-kind="script"] select');
  assert.deepEqual([...pick.options].map((option) => option.textContent), [tEn('pipelineEditor.script.choose'), 'room.py', 'tidy.sh']);
  assert.equal(pick.value, 'room.py');
  pick.value = 'tidy.sh';
  pick.dispatchEvent(new window.Event('change'));
  assert.deepEqual(calls.at(-1), [['segments', 'room', 'script'], 'tidy.sh']);
  panel.querySelector('.pipeline-props-script-new').click();
  panel.querySelector('.pipeline-props-script-edit').click();
  assert.deepEqual(opened, [['new', 'room'], ['edit', 'room.py']]);
  const program = panel.querySelector('[data-kind="program"] select');
  assert.deepEqual([...program.options].map((option) => option.textContent), [`${tEn('pipelineEditor.program.auto')} (python3)`, 'Python', 'Bash', 'Node.js', 'PowerShell', tEn('pipelineEditor.program.cmd'), tEn('pipelineEditor.program.own')]);
  assert.equal(program.selectedOptions[0].textContent, 'Automatic (python3)');
  assert.ok(panel.querySelector('[data-path=\'["segments","room","args"]\'] textarea'), 'the arguments');
  assert.equal(panel.querySelector('[data-path=\'["segments","room","command"]\']'), null, 'no command beside a script');
  program.value = 'bash';
  program.dispatchEvent(new window.Event('change'));
  assert.deepEqual(calls.at(-1), [['segments', 'room', 'program'], 'bash']);
  program.value = '=own';
  program.dispatchEvent(new window.Event('change'));
  assert.deepEqual(calls.at(-1), [['segments', 'room', 'program'], ['program']]);
  // Switching to a program drops the script's fields in one change.
  radios[1].checked = true;
  radios[1].dispatchEvent(new window.Event('change'));
  assert.deepEqual(calls.at(-1), [['segments', 'room'], { type: 'script', command: ['command'] }]);
});

test('the panel: Automatic without the relay\'s list (404) is plain; Own shows its argument list', () => {
  const { panel } = panelFor({ type: 'script', script: 'room.py', program: ['python3', '-I'] });
  const program = panel.querySelector('[data-kind="program"] select');
  assert.equal(program.options[0].textContent, tEn('pipelineEditor.program.auto'));
  assert.equal(program.selectedOptions[0].textContent, tEn('pipelineEditor.program.own'));
  assert.equal(panel.querySelector('[data-kind="program"] textarea').value, 'python3\n-I');
});

test('the panel: Program on this relay shows the command; switching back takes the first script', () => {
  const { panel, calls } = panelFor({ type: 'script', command: ['python', 'mesh.py'], timeout_minutes: 4 });
  const radios = [...panel.querySelectorAll('[data-script-choice]')];
  assert.deepEqual(radios.map((radio) => radio.checked), [false, true]);
  assert.equal(panel.querySelector('[data-path=\'["segments","room","command"]\'] textarea').value, 'python\nmesh.py');
  assert.equal(panel.querySelector('[data-kind="program"]'), null);
  radios[0].checked = true;
  radios[0].dispatchEvent(new window.Event('change'));
  assert.deepEqual(calls.at(-1), [['segments', 'room'], { type: 'script', timeout_minutes: 4, script: 'room.py' }]);
});

test('a new script segment starts as a script of this pipeline', () => {
  assert.deepEqual(scriptSegmentStart({ type: 'script', command: ['command'] }, LIST), { type: 'script', script: 'room.py' });
  assert.deepEqual(scriptSegmentStart({ type: 'script', command: ['command'] }, []), { type: 'script' });
  assert.deepEqual(scriptSegmentStart({ type: 'agent' }, LIST), { type: 'agent' });
  // Neither yet: the panel shows the first choice.
  const { panel } = panelFor({ type: 'script' });
  assert.equal(panel.querySelector('[data-script-choice="script"]').checked, true);
});

// ─── The run view ────────────────────────────────────────────────────────────

test('the run view: a step\'s script with the revision the run kept, linked by id', () => {
  const run = { id: 'run_1', scripts: { 'room.py': { id: 'psc_a', rev: 4 } } };
  const model = { segments: { room: { type: 'script', script: 'room.py' }, plain: { type: 'script', command: ['ls'] } } };
  assert.deepEqual(stepScript(run, model, { segment: 'room' }), { name: 'room.py', id: 'psc_a', rev: 4 });
  assert.equal(stepScript(run, model, { segment: 'plain' }), null);
  assert.equal(stepScript({ id: 'run_2' }, model, { segment: 'room' }), null, 'a run without stored scripts');
  const detail = renderStepDetail(doc, { step: { id: 's1', segment: 'room', state: 'succeeded' }, segmentType: 'script', script: stepScript(run, model, { segment: 'room' }) });
  const link = detail.querySelector('[data-run-script]');
  assert.equal(link.textContent, 'room.py, rev 4');
  assert.equal(link.dataset.runScript, 'psc_a');
  assert.equal(link.dataset.runScriptRev, '4');
  assert.equal(renderStepDetail(doc, { step: { id: 's2', segment: 'plain' } }).querySelector('[data-run-script]'), null);
});

test('the code column is as wide as its longest line, so the dark background scrolls with it; the tabs wrap on a phone', () => {
  const rule = (css, selector) => css.split('\n').map((line) => line.trim()).filter((line) => line.startsWith(`${selector} {`));
  assert.ok(rule(PIPELINE_SCRIPTS_CSS, '.pipeline-script-frame').some((line) => /grid-template-columns:\s*auto minmax\(max-content, 1fr\)/.test(line)));
  assert.ok(rule(PIPELINES_CSS, '.pipeline-tabs').some((line) => /flex-wrap:\s*wrap/.test(line)));
});

// ─── Every way that replaces the open script ─────────────────────────────────

test('unsaved code: every way that replaces the open script asks first, or keeps it', async () => {
  const gone = { id: 'psc_z', name: 'gone.py', version: 5, lines: 1, usedBy: [], deletedAt: '2026-12-21T10:00:00Z' };
  const answers = {
    'GET /api/pipelines/ppl_1/scripts?deleted=1': { ok: true, body: { ok: true, scripts: [...LIST, gone] } },
    'POST /api/pipelines/ppl_1/scripts': { ok: true, body: { ok: true, scriptId: 'psc_b', name: 'tidy.sh', version: 1 } },
  };
  const ctx = await opened({ answers, confirmed: false });
  type(ctx, 'mine\n');
  const kept = () => {
    assert.equal(ctx.state.editor.scripts.current.id, 'psc_a');
    assert.equal(ctx.state.editor.scripts.current.draft, 'mine\n');
  };
  const ask = tEn('pipelineEditor.scripts.leave', { name: 'room.py' });
  // A pick in the list, a deleted one too.
  ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: 'psc_b' }));
  ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: 'psc_z' }));
  // The panel's Edit script, and a run's step.
  assert.equal(await ctx.editor.edit('tidy.sh'), false);
  assert.equal(await ctx.editor.openAt({ id: 'psc_b', rev: 1 }), false);
  await settle();
  assert.deepEqual(ctx.asked, [ask, ask, ask, ask]);
  kept();
  // New script, in the tab and from the panel: asked before anything is made.
  ctx.editor.click(ctx.at('[data-script-new]'));
  ctx.editor.submit({ matches: (selector) => selector === '[data-script-new-form]', elements: { name: { value: 'tidy.sh' } } });
  ctx.editor.startNew({ segment: 'clean' });
  ctx.editor.submit({ matches: (selector) => selector === '[data-script-new-form]', elements: { name: { value: 'tidy.sh' } } });
  await settle();
  assert.deepEqual(ctx.asked.slice(4), [ask, ask]);
  assert.deepEqual(ctx.writes(), [], 'nothing made');
  assert.deepEqual(ctx.assigned, []);
  kept();
  // Delete says the code is lost; No keeps it.
  ctx.state.editor.scripts.list = [{ ...LIST[0], usedBy: [] }, LIST[1]];
  ctx.editor.click(ctx.at('[data-script-delete]'));
  await settle();
  assert.equal(ctx.asked.at(-1), tEn('pipelineEditor.scripts.deleteDirty', { name: 'room.py' }));
  // Revert is refused while the code is unsaved (its button is off in the history).
  ctx.editor.click(ctx.at('[data-script-revert]', { scriptRevert: '1' }));
  await settle();
  assert.equal(ctx.asked.length, 7, 'refused before any question');
  assert.deepEqual(ctx.writes(), []);
  kept();
  // A change elsewhere shows the banner over it; Load theirs is that banner's own "drop mine".
  ctx.editor.noteChange({ action: 'script', pipelineId: 'ppl_1', script: { id: 'psc_a', version: 4 } });
  await settle();
  kept();
  assert.match(ctx.state.editor.scripts.current.conflict.text, /revision 4/);
  // Yes: the new script is made and opened.
  const yes = await opened({ answers, confirmed: true });
  type(yes, 'mine\n');
  yes.editor.startNew({ segment: 'clean' });
  yes.editor.submit({ matches: (selector) => selector === '[data-script-new-form]', elements: { name: { value: 'tidy.sh' } } });
  await settle();
  await settle();
  assert.deepEqual(yes.asked, [ask]);
  assert.equal(yes.state.editor.scripts.current.id, 'psc_b');
  assert.deepEqual(yes.assigned, [['clean', 'tidy.sh']]);
});

// ─── Own writes and their socket events ──────────────────────────────────────

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const scriptEvent = (version) => ({ action: 'script', pipelineId: 'ppl_1', version: 7, script: { id: 'psc_a', name: 'room.py', action: 'update', version } });

// Each own write: how it starts, its answer (revision 4), the relay's script after it, and what shows once it is in.
const OWN_WRITES = {
  'rename of a used script': {
    key: 'POST /api/pipelines/ppl_1/scripts/psc_a/rename',
    answer: { ok: true, body: { ok: true, scriptId: 'psc_a', name: 'hall.py', version: 4, pipelineRev: 8 } },
    after: { name: 'hall.py', code: 'print("a")\n' },
    start(ctx) {
      ctx.editor.click(ctx.at('[data-script-rename]'));
      ctx.editor.submit({ matches: (selector) => selector === '[data-script-rename-form]', elements: { name: { value: 'hall.py' } } });
    },
    shows(ctx) {
      const current = ctx.state.editor.scripts.current;
      assert.equal(current.name, 'hall.py');
      assert.equal(current.notice, tEn('pipelineEditor.scripts.renamedSteps', { name: 'hall.py' }));
      assert.deepEqual(ctx.changed, [{ renamed: true, pipelineVersion: 8 }], 'the pipeline is read again, at its new revision');
      // The next rename goes from revision 4.
      ctx.editor.click(ctx.at('[data-script-rename]'));
      ctx.editor.submit({ matches: (selector) => selector === '[data-script-rename-form]', elements: { name: { value: 'aula.py' } } });
      assert.deepEqual(ctx.writes().at(-1), ['POST', '/api/pipelines/ppl_1/scripts/psc_a/rename', { name: 'aula.py', version: 4, pipelineVersion: 7 }]);
    },
  },
  save: {
    key: 'PATCH /api/pipelines/ppl_1/scripts/psc_a',
    answer: { ok: true, body: { ok: true, scriptId: 'psc_a', name: 'room.py', version: 4, rev: 4 } },
    after: { name: 'room.py', code: 'mine\n' },
    start(ctx) {
      type(ctx, 'mine\n');
      ctx.editor.click(ctx.at('[data-script-save]'));
    },
    shows(ctx) {
      const current = ctx.state.editor.scripts.current;
      assert.equal(current.notice, tEn('pipelineEditor.scripts.saved', { version: 4 }));
      assert.equal(current.dirty, false);
      assert.deepEqual(ctx.changed, [{ renamed: false }]);
    },
  },
  revert: {
    key: 'POST /api/pipelines/ppl_1/scripts/psc_a/revert',
    answer: { ok: true, body: { ok: true, version: 4 } },
    after: { name: 'room.py', code: 'old\n' },
    start(ctx) {
      ctx.editor.click(ctx.at('[data-script-revert]', { scriptRevert: '1' }));
    },
    shows(ctx) {
      const scripts = ctx.state.editor.scripts;
      assert.equal(scripts.current.notice, tEn('pipelineEditor.scripts.reverted', { rev: 1, version: 4 }));
      assert.equal(scripts.view, 'history');
      assert.equal(scripts.current.draft, 'old\n');
      assert.deepEqual(ctx.changed, [{ renamed: false }]);
    },
  },
};

/** One own write over a relay whose script is `server` (changed by the write once answered). */
async function ownWrite(name) {
  const write = OWN_WRITES[name];
  const pending = deferred();
  const server = { ...READ.psc_a };
  const ctx = await opened({ answers: {
    [write.key]: () => pending.promise,
    'GET /api/pipelines/ppl_1/scripts/psc_a': () => ({ ok: true, body: { ok: true, script: { ...server } } }),
    'GET /api/pipelines/ppl_1/scripts/psc_a/revisions': { ok: true, body: { ok: true, revisions: [], nextBefore: null } },
  } });
  write.start(ctx);
  await settle();
  const answer = async () => {
    Object.assign(server, write.after, { version: 4 });
    pending.resolve(write.answer);
    await settle();
    await settle();
  };
  return { ctx, server, answer, write };
}

for (const name of Object.keys(OWN_WRITES)) {
  test(`${name}: its own event before the answer is no change from elsewhere`, async () => {
    const { ctx, answer, write } = await ownWrite(name);
    const current = ctx.state.editor.scripts.current;
    ctx.editor.noteChange(scriptEvent(4));
    await settle();
    assert.equal(ctx.state.editor.scripts.current, current, 'not read again under the write');
    assert.equal(current.conflict ?? null, null);
    await answer();
    assert.equal(ctx.state.editor.scripts.current.version, 4);
    assert.equal(ctx.state.editor.scripts.current.conflict, null);
    write.shows(ctx);
  });

  test(`${name}: its own event after the answer is no change from elsewhere`, async () => {
    const { ctx, answer, write } = await ownWrite(name);
    await answer();
    const reads = ctx.calls.filter(([method, url]) => method === 'GET' && url.endsWith('/psc_a')).length;
    ctx.editor.noteChange(scriptEvent(4));
    await settle();
    assert.equal(ctx.calls.filter(([method, url]) => method === 'GET' && url.endsWith('/psc_a')).length, reads, 'not read again');
    assert.equal(ctx.state.editor.scripts.current.version, 4);
    assert.equal(ctx.state.editor.scripts.current.conflict, null);
    write.shows(ctx);
  });

  test(`${name}: a change elsewhere during it is not lost`, async () => {
    const { ctx, server, answer } = await ownWrite(name);
    ctx.editor.noteChange(scriptEvent(4));
    ctx.editor.noteChange(scriptEvent(5));
    await settle();
    // The relay took the other change after ours.
    const theirs = () => Object.assign(server, { version: 5, code: 'theirs\n' });
    const resolveAnswer = answer();
    theirs();
    await resolveAnswer;
    await settle();
    const current = ctx.state.editor.scripts.current;
    assert.equal(current.version, 5, 'read again: theirs');
    assert.equal(current.draft, 'theirs\n');
    assert.equal(current.conflict, null);
  });
}

test('a change elsewhere during the rename of a script with unsaved code: the banner, mine kept', async () => {
  const { ctx, answer } = await ownWrite('rename of a used script');
  type(ctx, 'mine\n');
  ctx.editor.noteChange(scriptEvent(4));
  ctx.editor.noteChange(scriptEvent(5));
  await answer();
  const current = ctx.state.editor.scripts.current;
  assert.equal(current.name, 'hall.py');
  assert.equal(current.draft, 'mine\n');
  assert.match(current.conflict.text, /hall\.py was changed elsewhere; it is at revision 5 now/);
});

// A write of tidy.sh (unused, so each write is offered), or a restore of the
// deleted gone.py, then room.py opened while it is out: what it starts, its answer.
const SWITCH_GONE = { id: 'psc_z', name: 'gone.py', version: 5, lines: 1, usedBy: [], deletedAt: '2026-12-21T10:00:00Z' };
const SWITCH_WRITES = {
  save: {
    key: 'PATCH /api/pipelines/ppl_1/scripts/psc_b',
    answer: { ok: true, body: { ok: true, scriptId: 'psc_b', name: 'tidy.sh', version: 2, rev: 2 } },
    start(ctx) {
      type(ctx, 'echo mine\n');
      ctx.editor.click(ctx.at('[data-script-save]'));
    },
  },
  rename: {
    key: 'POST /api/pipelines/ppl_1/scripts/psc_b/rename',
    answer: { ok: true, body: { ok: true, scriptId: 'psc_b', name: 'clean.sh', version: 2 } },
    start(ctx) {
      ctx.editor.click(ctx.at('[data-script-rename]'));
      ctx.editor.submit({ matches: (selector) => selector === '[data-script-rename-form]', elements: { name: { value: 'clean.sh' } } });
    },
  },
  revert: {
    key: 'POST /api/pipelines/ppl_1/scripts/psc_b/revert',
    answer: { ok: true, body: { ok: true, version: 2 } },
    start(ctx) {
      ctx.editor.click(ctx.at('[data-script-revert]', { scriptRevert: '1' }));
    },
  },
  delete: {
    key: 'DELETE /api/pipelines/ppl_1/scripts/psc_b?version=1',
    answer: { ok: true, body: { ok: true, version: 2 } },
    start(ctx) {
      ctx.editor.click(ctx.at('[data-script-delete]'));
    },
  },
  restore: {
    from: 'psc_z',
    answers: {
      'GET /api/pipelines/ppl_1/scripts?deleted=1': { ok: true, body: { ok: true, scripts: [...LIST, SWITCH_GONE] } },
      'GET /api/pipelines/ppl_1/scripts/psc_z': { ok: true, body: { ok: true, script: { ...SWITCH_GONE, code: 'x\n' } } },
    },
    key: 'POST /api/pipelines/ppl_1/scripts/psc_z/restore',
    answer: { ok: true, body: { ok: true, scriptId: 'psc_z', name: 'gone.py', version: 6 } },
    start(ctx) {
      ctx.editor.click(ctx.at('[data-script-restore]'));
    },
  },
};

/** The relay's scripts as they are now; each write named here waits for its own `answer`. */
async function switchWorld(names, more = {}) {
  const server = { psc_a: { ...READ.psc_a }, psc_b: { ...READ.psc_b } };
  const pending = Object.fromEntries(names.map((name) => [name, deferred()]));
  const answers = {
    'GET /api/pipelines/ppl_1/scripts/psc_a': () => ({ ok: true, body: { ok: true, script: { ...server.psc_a } } }),
    'GET /api/pipelines/ppl_1/scripts/psc_b': () => ({ ok: true, body: { ok: true, script: { ...server.psc_b } } }),
  };
  for (const name of names) {
    Object.assign(answers, SWITCH_WRITES[name].answers);
    answers[SWITCH_WRITES[name].key] = () => pending[name].promise;
  }
  const ctx = setup({ answers: { ...answers, ...more } });
  await ctx.editor.load();
  const pick = async (id) => {
    ctx.editor.click(ctx.at('[data-script-pick]', { scriptPick: id }));
    await settle();
  };
  const elsewhere = (id, code) => {
    Object.assign(server[id], { version: server[id].version + 1, code });
    ctx.editor.noteChange({ action: 'script', pipelineId: 'ppl_1', version: 7, script: { id, name: server[id].name, action: 'update', version: server[id].version } });
  };
  const answer = async (name, answered = SWITCH_WRITES[name].answer) => {
    pending[name].resolve(answered);
    await settle();
    await settle();
  };
  return { ctx, server, pick, elsewhere, answer, current: () => ctx.state.editor.scripts.current };
}

for (const name of Object.keys(SWITCH_WRITES)) {
  test(`another script opened during a ${name}, changed elsewhere meanwhile, nothing typed: read again once the ${name} answers`, async () => {
    const world = await switchWorld([name]);
    await world.pick(SWITCH_WRITES[name].from || 'psc_b');
    SWITCH_WRITES[name].start(world.ctx);
    await settle();
    await world.pick('psc_a');
    assert.equal(world.current().version, 3);
    world.elsewhere('psc_a', 'theirs\n');
    await settle();
    assert.equal(world.current().version, 3, 'held while the write is out');
    await world.answer(name);
    assert.equal(world.current().id, 'psc_a');
    assert.equal(world.current().version, 4);
    assert.equal(world.current().draft, 'theirs\n');
    assert.equal(world.current().conflict, null);
  });

  test(`another script opened during a ${name}, changed elsewhere meanwhile, code typed into it: the banner, mine kept`, async () => {
    const world = await switchWorld([name]);
    await world.pick(SWITCH_WRITES[name].from || 'psc_b');
    SWITCH_WRITES[name].start(world.ctx);
    await settle();
    await world.pick('psc_a');
    type(world.ctx, 'mine a\n');
    world.elsewhere('psc_a', 'theirs\n');
    await world.answer(name);
    assert.equal(world.current().id, 'psc_a');
    assert.equal(world.current().draft, 'mine a\n');
    assert.equal(world.current().version, 3);
    assert.match(world.current().conflict.text, /room\.py was changed elsewhere; it is at revision 4 now/);
  });
}

for (const order of [['tidy.sh', 'room.py'], ['room.py', 'tidy.sh']]) {
  test(`two saves out at once, ${order[0]} answering first: a change elsewhere to the open one during both is not lost`, async () => {
    const room = deferred();
    const world = await switchWorld(['save'], { 'PATCH /api/pipelines/ppl_1/scripts/psc_a': () => room.promise });
    await world.pick('psc_b');
    SWITCH_WRITES.save.start(world.ctx);
    await settle();
    await world.pick('psc_a');
    type(world.ctx, 'mine a\n');
    world.ctx.editor.click(world.ctx.at('[data-script-save]'));
    await settle();
    // room.py's own save is revision 4, its event heard; then theirs, revision 5.
    Object.assign(world.server.psc_a, { version: 4, code: 'mine a\n' });
    world.ctx.editor.noteChange({ action: 'script', pipelineId: 'ppl_1', version: 7, script: { id: 'psc_a', name: 'room.py', action: 'update', version: 4 } });
    world.elsewhere('psc_a', 'theirs\n');
    for (const which of order) {
      if (which === 'tidy.sh') await world.answer('save');
      else {
        room.resolve({ ok: true, body: { ok: true, scriptId: 'psc_a', name: 'room.py', version: 4, rev: 4 } });
        await settle();
        await settle();
      }
    }
    assert.equal(world.current().id, 'psc_a');
    assert.equal(world.current().version, 5, 'read again: theirs');
    assert.equal(world.current().draft, 'theirs\n');
    assert.equal(world.current().conflict, null);
  });
}

// ─── The repaint around the field ────────────────────────────────────────────

test('a repaint goes in around the code field: the textarea never leaves the page, so its undo stays', async () => {
  const ctx = await opened();
  const host = doc.createElement('div');
  doc.body.replaceChildren(host);
  const frame = () => renderEditorFrame(doc, { pipeline: { id: 'ppl_1', key: 'demo', version: 7 }, tab: 'scripts', notice: ctx.state.editor.scripts.current.notice, body: ctx.editor.body() });
  host.append(frame());
  const area = host.querySelector('textarea[data-script-code]');
  area.value = 'mine\n';
  ctx.editor.input(area);
  area.focus();
  area.setSelectionRange(2, 3);
  const removed = [];
  const watch = new window.MutationObserver((records) => records.forEach((record) => removed.push(...record.removedNodes)));
  watch.observe(host, { childList: true, subtree: true });
  ctx.state.editor.scripts.current.notice = tEn('pipelineEditor.scripts.saved', { version: 4 });
  ctx.state.editor.scripts.current.saving = true;
  const kept = ctx.editor.keep(host);
  assert.equal(ctx.editor.repaint(host, frame(), kept), true);
  ctx.editor.restore(host, kept);
  watch.takeRecords().forEach((record) => removed.push(...record.removedNodes));
  watch.disconnect();
  assert.equal(host.querySelector('textarea[data-script-code]'), area);
  assert.ok(!removed.some((node) => node === area || node.contains?.(area)), 'never taken out, nor any node around it');
  assert.equal(doc.activeElement, area);
  assert.deepEqual([area.selectionStart, area.selectionEnd], [2, 3]);
  assert.match(host.textContent, /Saved as revision 4\./, 'the page around it is the new one');
  assert.equal(host.querySelectorAll('.pipeline-editor').length, 1);
  assert.equal(host.querySelectorAll('.pipeline-script-frame').length, 1);
  assert.equal(host.querySelectorAll('.pipeline-text-gutter').length, 1);
  // The same page, built anew, has the same nodes.
  const fresh = doc.createElement('div');
  fresh.append(frame());
  assert.equal(host.innerHTML.replace(/ style="[^"]*"/g, ''), fresh.innerHTML.replace(/ style="[^"]*"/g, ''));
  // Another script, or other code there: not around it.
  ctx.state.editor.scripts.current.draft = 'theirs\n';
  assert.equal(repaintAround(host, frame(), area), false);
  assert.equal(host.querySelector('textarea[data-script-code]'), area, 'nothing changed');
  assert.equal(ctx.editor.repaint(host, frame(), null), false);
});

// ─── The line numbers and Home ───────────────────────────────────────────────

test('the frame keeps the line numbers\' width clear when it scrolls to the caret, on every repaint and as lines are typed', async () => {
  const ctx = await opened();
  const host = document_body(doc.createElement('div'));
  host.append(ctx.editor.body());
  const width = (px) => {
    host.querySelector('.pipeline-text-gutter').getBoundingClientRect = () => ({ width: px, height: 100, left: 0, top: 0, right: px, bottom: 100 });
  };
  width(36.4);
  ctx.editor.restore(host, null);
  const frame = host.querySelector('.pipeline-script-frame');
  assert.equal(frame.style.scrollPaddingLeft, '37px');
  // More lines, a wider gutter (1000 lines and more).
  const area = host.querySelector('textarea[data-script-code]');
  width(52);
  area.value = 'x\n'.repeat(1200);
  ctx.editor.input(area);
  assert.equal(frame.style.scrollPaddingLeft, '52px');
  assert.equal(fitScrollPadding(null), false);
});

// ─── Banners and the Program list ────────────────────────────────────────────

test('the conflict banners, the script\'s and the pipeline\'s, are said at once (role alert)', async () => {
  const ctx = await opened();
  type(ctx, 'mine\n');
  ctx.editor.noteChange(scriptEvent(4));
  const banner = ctx.editor.body().querySelector('.pipeline-script-conflict');
  assert.equal(banner.getAttribute('role'), 'alert');
  const page = renderEditorFrame(doc, { pipeline: { id: 'ppl_1', key: 'demo', version: 7 }, conflict: { text: 'changed elsewhere', keep: true } });
  assert.equal(page.querySelectorAll('[role="alert"]').length, 1);
  assert.match(page.querySelector('[role="alert"]').textContent, /changed elsewhere/);
});

test('the program list on the relay\'s platform: on Windows auto never picks bash; cmd is Windows only', () => {
  const programs = { python: { found: 'python' }, bash: { found: 'C:\\Windows\\System32\\bash.exe' }, cmd: { found: 'cmd.exe' } };
  assert.equal(automaticLabel('tidy.sh', programs, 'win32'), tEn('pipelineEditor.program.noBashOnWindows', { auto: tEn('pipelineEditor.program.auto') }));
  assert.equal(automaticLabel('run.bat', programs, 'win32'), 'Automatic (cmd.exe)');
  assert.equal(automaticLabel('room.py', programs, 'win32'), 'Automatic (python)');
  assert.equal(automaticLabel('run.bat', programs, 'linux'), tEn('pipelineEditor.program.cmdWindowsOnly', { auto: tEn('pipelineEditor.program.auto') }));
  assert.equal(automaticLabel('tidy.sh', programs, 'linux'), 'Automatic (C:\\Windows\\System32\\bash.exe)');
  // The panel passes the relay's platform on.
  const { panel } = panelFor({ type: 'script', script: 'tidy.sh' }, { scriptPrograms: programs, scriptPlatform: 'win32' });
  assert.equal(panel.querySelector('[data-kind="program"] select').options[0].textContent, tEn('pipelineEditor.program.noBashOnWindows', { auto: tEn('pipelineEditor.program.auto') }));
});
