// The Pipelines view with only a script's code unsaved: every way out of
// the editor asks (Back, reload, another pipeline, a run of another
// pipeline), and a pipeline revision heard during a script write is weighed
// once its answer is in. The page module itself, over a fake relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

import { pipelineSchema } from '../../routes/pipeline-routes.mjs';

const dom = new JSDOM('<!doctype html><html><head></head><body><div id="chat-title"></div><div id="messages"></div></body></html>', { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
globalThis.Element = window.Element;
globalThis.MutationObserver = window.MutationObserver;
// The page's window is the event target the module listens on (pointerup, beforeunload).
globalThis.addEventListener = window.addEventListener.bind(window);
globalThis.removeEventListener = window.removeEventListener.bind(window);
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });

const SCRIPT = { id: 'psc_a', name: 'room.py', version: 3, lines: 1, size: 11, empty: false, usedBy: [] };
const pipeline = (id, version = 7) => ({
  id, key: id.replace('ppl_', 'demo-'), title: id, version, text: '---\npipeline: demo\n---\n', model: null,
  errors: [], problems: [], state: 'draft', scripts: [SCRIPT], // i18n-ignore: pipeline state value as data
});

// The relay: by "METHOD path", a body or a function giving one; else a 404.
const routes = new Map();
const calls = [];
function route(key, answer) {
  routes.set(key, answer);
}
function resetRoutes() {
  routes.clear();
  route('GET /api/pipelines', { ok: true, pipelines: [] });
  route('GET /api/pipelines/schema', JSON.parse(JSON.stringify(pipelineSchema())));
  for (const id of ['ppl_1', 'ppl_2']) route(`GET /api/pipelines/${id}`, { ok: true, pipeline: pipeline(id) });
  route('GET /api/pipelines/ppl_1/scripts?deleted=1', { ok: true, scripts: [SCRIPT] });
  route('GET /api/pipelines/ppl_1/scripts/psc_a', { ok: true, script: { ...SCRIPT, code: 'print("a")\n' } });
}
globalThis.fetch = async (target, options = {}) => {
  const url = new URL(String(target), 'http://localhost/');
  const key = `${options.method || 'GET'} ${url.pathname}${url.search}`;
  calls.push(key);
  const found = routes.get(key);
  const body = typeof found === 'function' ? await found(options) : found;
  if (body === undefined) return { ok: false, status: 404, json: async () => ({ error: 'not here' }) };
  // A refusal: { status, refusal } with the relay's error body.
  if (body?.refusal) return { ok: false, status: body.status, json: async () => body.refusal };
  return { ok: true, status: 200, json: async () => body };
};
console.error = () => {};

const asked = [];
let answerYes = false;
globalThis.confirm = (text) => { asked.push(text); return answerYes; };
window.confirm = globalThis.confirm;

const ui = await import('./pipelines-ui.js');
ui.startPipelines();

const LEAVE = tEn('pipelines.editor.confirmLeave');
const ticks = async (count = 4) => { for (let at = 0; at < count; at += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const messages = () => document.getElementById('messages');
const openId = () => messages().querySelector('.pipeline-editor')?.dataset.pipelineId || '';
const click = (selector) => {
  const node = messages().querySelector(selector);
  assert.ok(node, `${selector} in ${messages().innerHTML.slice(0, 400)} after ${calls.join(', ')}`);
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
};

/** ppl_1's editor at the Scripts tab, room.py's code typed into and not saved; the pipeline itself unchanged. */
async function unsavedScript() {
  resetRoutes();
  answerYes = true;
  if (!ui.isPipelinesViewActive()) await ui.togglePipelinesView({ focus: 'ppl_1' });
  else await ui.openPipeline('ppl_1');
  await ticks();
  click('[data-pipeline-tab="scripts"]');
  await ticks();
  click('[data-script-pick="psc_a"]');
  await ticks();
  const area = messages().querySelector('textarea[data-script-code]');
  area.value = 'mine\n';
  area.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(openId(), 'ppl_1');
  assert.ok(![...messages().querySelectorAll('.pipeline-dirty')].some((mark) => mark.textContent === tEn('pipelines.view.unsaved')), 'the pipeline itself is not unsaved');
  asked.length = 0;
  calls.length = 0;
  answerYes = false;
  return area;
}

test('Back with only a script unsaved asks; No keeps the editor and the code', async () => {
  const area = await unsavedScript();
  ui.closePipelineEditor();
  click('[data-pipeline-back]');
  assert.deepEqual(asked, [LEAVE, LEAVE]);
  assert.equal(ui.isPipelineEditorOpen(), true);
  assert.equal(messages().querySelector('textarea[data-script-code]'), area);
  assert.equal(area.value, 'mine\n');
  answerYes = true;
  ui.closePipelineEditor();
  assert.equal(ui.isPipelineEditorOpen(), false);
});

test('reload or closing the page with only a script unsaved: the browser asks', async () => {
  await unsavedScript();
  const leaving = new window.Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  assert.equal(leaving.defaultPrevented, true);
});

test('another pipeline with only a script unsaved asks; No stays', async () => {
  await unsavedScript();
  assert.equal(ui.mayLeavePipelinesView(), false);
  assert.equal(await ui.togglePipelinesView({ focus: 'ppl_2' }), null);
  assert.deepEqual(asked, [LEAVE, LEAVE]);
  assert.equal(openId(), 'ppl_1');
  assert.ok(!calls.includes('GET /api/pipelines/ppl_2'), 'ppl_2 not even read');
  answerYes = true;
  await ui.togglePipelinesView({ focus: 'ppl_2' });
  await ticks();
  assert.equal(openId(), 'ppl_2');
});

test('a run of another pipeline, from the Runs tab, with only a script unsaved asks; No stays', async () => {
  await unsavedScript();
  click('[data-pipeline-tab="runs"]');
  await ticks();
  const link = document.createElement('button');
  link.dataset.runOpenRun = 'run_9';
  link.dataset.runOpenPipeline = 'ppl_2';
  messages().querySelector('.pipeline-editor').append(link);
  link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
  assert.deepEqual(asked, [LEAVE]);
  assert.equal(openId(), 'ppl_1');
  assert.ok(!calls.includes('GET /api/pipelines/ppl_2'));
  answerYes = true;
  messages().querySelector('.pipeline-editor').append(link);
  link.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
  assert.equal(openId(), 'ppl_2');
});

test('nothing unsaved: no question on the way out', async () => {
  await unsavedScript();
  const area = messages().querySelector('textarea[data-script-code]');
  area.value = 'print("a")\n';
  area.dispatchEvent(new window.Event('input', { bubbles: true }));
  const leaving = new window.Event('beforeunload', { cancelable: true });
  window.dispatchEvent(leaving);
  assert.equal(leaving.defaultPrevented, false);
  assert.equal(ui.mayLeavePipelinesView(), true);
  assert.deepEqual(asked, []);
});

test('a pipeline revision heard during a script save is from elsewhere once the answer is in: the banner over unsaved text', async () => {
  await unsavedScript();
  // The pipeline's own text unsaved too.
  click('[data-pipeline-tab="text"]');
  await ticks();
  const text = messages().querySelector('[data-pipeline-text]');
  text.value = `${text.value}# mine\n`;
  text.dispatchEvent(new window.Event('input', { bubbles: true }));
  click('[data-pipeline-tab="scripts"]');
  await ticks();
  let answer;
  route('PATCH /api/pipelines/ppl_1/scripts/psc_a', () => new Promise((resolve) => { answer = resolve; }));
  click('[data-script-save]');
  await ticks();
  ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
  assert.equal(messages().querySelector('.pipeline-editor > .pipeline-banner.is-warn'), null, 'not while the write runs');
  answer({ ok: true, scriptId: 'psc_a', name: 'room.py', version: 4, rev: 4, pipeline: { version: 8 } });
  await ticks();
  const banner = messages().querySelector('.pipeline-editor > .pipeline-banner.is-warn');
  assert.ok(banner, 'the pipeline\'s banner');
  assert.match(banner.textContent, /revision 8/);
  assert.equal(banner.getAttribute('role'), 'alert');
});

test('a rename\'s own pipeline revision heard during it is no change from elsewhere', async () => {
  await unsavedScript();
  answerYes = true;
  // Saved code, so the rename has nothing unsaved to keep.
  const area = messages().querySelector('textarea[data-script-code]');
  area.value = 'print("a")\n';
  area.dispatchEvent(new window.Event('input', { bubbles: true }));
  let answer;
  route('POST /api/pipelines/ppl_1/scripts/psc_a/rename', () => new Promise((resolve) => { answer = resolve; }));
  click('[data-script-rename]');
  await ticks();
  const form = messages().querySelector('[data-script-rename-form]');
  form.elements.name.value = 'hall.py';
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await ticks();
  ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
  ui.notePipelinesChanged({ action: 'script', pipelineId: 'ppl_1', version: 8, script: { id: 'psc_a', name: 'hall.py', action: 'rename', version: 4 } });
  route('GET /api/pipelines/ppl_1', { ok: true, pipeline: pipeline('ppl_1', 8) });
  route('GET /api/pipelines/ppl_1/scripts/psc_a', { ok: true, script: { ...SCRIPT, name: 'hall.py', version: 4, code: 'print("a")\n' } });
  calls.length = 0;
  answer({ ok: true, scriptId: 'psc_a', name: 'hall.py', version: 4, pipelineRev: 8 });
  await ticks();
  assert.equal(calls.filter((key) => key === 'GET /api/pipelines/ppl_1').length, 1, 'read once, for its new text');
  assert.ok(!calls.includes('GET /api/pipelines/ppl_1/scripts/psc_a'), 'the script not read again');
  assert.match(messages().textContent, /Renamed to hall\.py\.|the steps that use it now name hall\.py/);
  assert.equal(messages().querySelector('.pipeline-banner.is-warn'), null);
});

test('a repaint while code is typed (another script changed elsewhere) keeps the field in the page, so its undo stays', async () => {
  const area = await unsavedScript();
  area.focus();
  area.setSelectionRange(2, 2);
  // Its ancestors, kept: a field taken out and put back in a new page would have new ones.
  const above = [];
  for (let node = area.parentNode; node && node !== messages(); node = node.parentNode) above.push(node);
  const removed = [];
  const watch = new window.MutationObserver((records) => records.forEach((record) => removed.push(...record.removedNodes)));
  watch.observe(messages(), { childList: true, subtree: true });
  ui.notePipelinesChanged({ action: 'script', pipelineId: 'ppl_1', version: 7, script: { id: 'psc_b', name: 'tidy.sh', action: 'create', version: 1 } });
  await ticks();
  watch.takeRecords().forEach((record) => removed.push(...record.removedNodes));
  watch.disconnect();
  assert.ok(calls.includes('GET /api/pipelines/ppl_1/scripts?deleted=1'), 'the list was read again and painted');
  assert.ok(removed.length > 0, 'the page around it was repainted');
  assert.ok(!removed.includes(area), 'the field never left the page');
  assert.ok(above.every((node) => node.isConnected && node.contains(area)), 'nor did anything around it');
  assert.equal(messages().querySelector('textarea[data-script-code]'), area);
  assert.equal(document.activeElement, area);
  assert.equal(area.value, 'mine\n');
});

/** Unsaved pipeline text and a script save out; then the pipeline's own Save, held too. */
async function bothSavesOut() {
  await unsavedScript();
  click('[data-pipeline-tab="text"]');
  await ticks();
  const text = messages().querySelector('[data-pipeline-text]');
  text.value = `${text.value}# mine\n`;
  text.dispatchEvent(new window.Event('input', { bubbles: true }));
  click('[data-pipeline-tab="scripts"]');
  await ticks();
  const held = {};
  route('POST /api/pipelines/check', { ok: true, errors: [], problems: [], model: null });
  route('PATCH /api/pipelines/ppl_1/scripts/psc_a', () => new Promise((resolve) => { held.script = resolve; }));
  route('PATCH /api/pipelines/ppl_1', () => new Promise((resolve) => { held.pipeline = resolve; }));
  click('[data-script-save]');
  await ticks();
  click('[data-pipeline-save]');
  await ticks();
  assert.ok(held.script && held.pipeline, 'both writes are out');
  return held;
}
const pipelineBanner = () => messages().querySelector('.pipeline-editor > .pipeline-banner.is-warn');
const scriptAnswer = { ok: true, scriptId: 'psc_a', name: 'room.py', version: 4, rev: 4 };

test('the pipeline\'s Save during a script save: its own event is no change from elsewhere, whichever answers first', async () => {
  for (const first of ['script', 'pipeline']) {
    const held = await bothSavesOut();
    ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
    route('GET /api/pipelines/ppl_1', { ok: true, pipeline: pipeline('ppl_1', 8) });
    if (first === 'script') {
      held.script(scriptAnswer);
      await ticks();
      assert.equal(pipelineBanner(), null, `${first} first: no banner before the pipeline answers`);
      held.pipeline({ ok: true, version: 8, state: 'draft' }); // i18n-ignore: pipeline state value as data
    } else {
      held.pipeline({ ok: true, version: 8, state: 'draft' }); // i18n-ignore: pipeline state value as data
      await ticks();
      held.script(scriptAnswer);
    }
    await ticks(8);
    assert.equal(pipelineBanner(), null, `${first} first: no banner`);
    assert.match(messages().textContent, new RegExp(escapeRe(tEn('pipelines.editor.saved', { version: 8 }))));
  }
});

test('a revision from elsewhere after the pipeline\'s own, during both saves: read, not lost', async () => {
  const held = await bothSavesOut();
  ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
  ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 9 });
  held.script(scriptAnswer);
  await ticks();
  assert.equal(pipelineBanner(), null, 'not before the pipeline answers');
  route('GET /api/pipelines/ppl_1', { ok: true, pipeline: { ...pipeline('ppl_1', 9), text: '---\npipeline: demo\n---\n# theirs\n' } });
  calls.length = 0;
  held.pipeline({ ok: true, version: 8, state: 'draft' }); // i18n-ignore: pipeline state value as data
  await ticks(8);
  assert.ok(calls.includes('GET /api/pipelines/ppl_1'), 'revision 9 read');
  assert.match(messages().querySelector('[data-pipeline-version], .pipeline-editor').textContent, /revision 9/);
});

test('a revision from elsewhere before the pipeline\'s own, during both saves: the banner over the unsaved text', async () => {
  const held = await bothSavesOut();
  ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
  held.script(scriptAnswer);
  await ticks();
  held.pipeline({ status: 409, refusal: { code: 'PIPELINE_CONFLICT', error: 'changed elsewhere', details: { version: 8 } } });
  await ticks(8);
  const banner = pipelineBanner();
  assert.ok(banner, 'the banner');
  assert.match(banner.textContent, /revision 8/);
});

test('a revision from elsewhere during both saves, the pipeline\'s Save refused for another reason: the banner all the same, whichever answers first', async () => {
  for (const first of ['script', 'pipeline']) {
    const held = await bothSavesOut();
    ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
    const refused = { status: 500, refusal: { code: 'WRITE_FAILED', error: 'disk full' } };
    if (first === 'script') {
      held.script(scriptAnswer);
      await ticks();
      held.pipeline(refused);
    } else {
      held.pipeline(refused);
      await ticks();
      assert.equal(pipelineBanner(), null, 'pipeline first: not while the script save is out');
      held.script(scriptAnswer);
    }
    await ticks(8);
    const banner = pipelineBanner();
    assert.ok(banner, `${first} first: the banner`);
    assert.match(banner.textContent, /revision 8/);
  }
});

/** Unsaved pipeline text, a script save out, then Revert, a mirror action or Delete held too. */
async function scriptSaveAndOwnWriteOut(action) {
  await unsavedScript();
  click('[data-pipeline-tab="text"]');
  await ticks();
  const text = messages().querySelector('[data-pipeline-text]');
  text.value = `${text.value}# mine\n`;
  text.dispatchEvent(new window.Event('input', { bubbles: true }));
  click('[data-pipeline-tab="scripts"]');
  await ticks();
  const held = {};
  route('PATCH /api/pipelines/ppl_1/scripts/psc_a', () => new Promise((resolve) => { held.script = resolve; }));
  route(action.route, () => new Promise((resolve) => { held.own = resolve; }));
  click('[data-script-save]');
  await ticks();
  answerYes = true;
  const button = document.createElement('button');
  button.dataset[action.data] = action.value;
  messages().querySelector('.pipeline-editor').append(button);
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
  assert.ok(held.script && held.own, `both writes are out (${action.name})`);
  return held;
}
const OWN_WRITES = [
  { name: 'Revert', route: 'POST /api/pipelines/ppl_1/revert', data: 'pipelineRevert', value: '5' },
  { name: 'the mirror import', route: 'POST /api/pipelines/ppl_1/mirror/import', data: 'pipelineMirror', value: 'import' },
  { name: 'Delete', route: 'DELETE /api/pipelines/ppl_1?version=7', data: 'pipelineDelete', value: '' }, // i18n-ignore: names of the test cases, not page text
];

test('a revision from elsewhere during a script save that ends while Revert, the mirror or Delete is out, then refused: the banner over the unsaved text', async () => {
  for (const action of OWN_WRITES) {
    const held = await scriptSaveAndOwnWriteOut(action);
    ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
    held.script(scriptAnswer);
    await ticks();
    assert.equal(pipelineBanner(), null, `${action.name}: not while it is out`);
    held.own({ status: 500, refusal: { code: 'WRITE_FAILED', error: 'disk full' } });
    await ticks(8);
    const banner = pipelineBanner();
    assert.ok(banner, `${action.name}: the banner`);
    assert.match(banner.textContent, /revision 8/);
  }
});

test('Revert\'s own revision heard while it is out is no change from elsewhere', async () => {
  const held = await scriptSaveAndOwnWriteOut(OWN_WRITES[0]);
  ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
  held.script(scriptAnswer);
  await ticks();
  route('GET /api/pipelines/ppl_1', { ok: true, pipeline: pipeline('ppl_1', 8) });
  held.own({ ok: true, version: 8 });
  await ticks(8);
  assert.equal(pipelineBanner(), null);
  assert.match(messages().textContent, new RegExp(escapeRe(tEn('pipelines.editor.reverted', { rev: 5, version: 8 }))));
});

test('a revision from elsewhere while only the pipeline\'s Save is out, refused for another reason: the banner all the same', async () => {
  await unsavedScript();
  click('[data-pipeline-tab="text"]');
  await ticks();
  const text = messages().querySelector('[data-pipeline-text]');
  text.value = `${text.value}# mine\n`;
  text.dispatchEvent(new window.Event('input', { bubbles: true }));
  let answer;
  route('POST /api/pipelines/check', { ok: true, errors: [], problems: [], model: null });
  route('PATCH /api/pipelines/ppl_1', () => new Promise((resolve) => { answer = resolve; }));
  click('[data-pipeline-save]');
  await ticks();
  assert.ok(answer, 'the Save is out');
  ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
  assert.equal(pipelineBanner(), null, 'not while it is out');
  answer({ status: 500, refusal: { code: 'WRITE_FAILED', error: 'disk full' } });
  await ticks(8);
  const banner = pipelineBanner();
  assert.ok(banner, 'the banner');
  assert.match(banner.textContent, /revision 8/);
});

// A conflict refusal keeps its banner, whatever was heard while the write was
// out: a revision up to the server's number is that one, a later one is named
// in it. Keep mine stays where the refusal puts it (Save, Make active, Delete).
const REFUSED_WRITES = [
  { name: 'Save', route: 'PATCH /api/pipelines/ppl_1', data: 'pipelineSave', value: '1', keep: true }, // i18n-ignore: a case name
  { name: 'Make active', route: 'PATCH /api/pipelines/ppl_1', data: 'pipelineState', value: 'active', keep: true }, // i18n-ignore: names of the test cases, not page text
  { name: 'Revert', route: 'POST /api/pipelines/ppl_1/revert', data: 'pipelineRevert', value: '5', keep: false },
  { name: 'the mirror import', route: 'POST /api/pipelines/ppl_1/mirror/import', data: 'pipelineMirror', value: 'import', keep: false },
  { name: 'Delete', route: 'DELETE /api/pipelines/ppl_1?version=7', data: 'pipelineDelete', value: '', keep: true }, // i18n-ignore: names of the test cases, not page text
];

/** ppl_1 at revision 7, its text unsaved or not, and one of its writes out. */
async function ownWriteOut(action, { unsaved }) {
  await unsavedScript();
  click('[data-pipeline-tab="text"]');
  await ticks();
  if (unsaved) {
    const text = messages().querySelector('[data-pipeline-text]');
    text.value = `${text.value}# mine\n`;
    text.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  let answer;
  route('POST /api/pipelines/check', { ok: true, errors: [], problems: [], model: null });
  route(action.route, () => new Promise((resolve) => { answer = resolve; }));
  answerYes = true;
  const button = document.createElement('button');
  button.dataset[action.data] = action.value;
  messages().querySelector('.pipeline-editor').append(button);
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
  assert.ok(answer, `${action.name} is out`);
  return (body) => answer(body);
}
const conflictAt = (version) => ({ status: 409, refusal: { code: 'PIPELINE_CONFLICT', error: 'changed elsewhere', details: version === undefined ? {} : { version, by: { kind: 'agent' } } } });
const keepMine = () => pipelineBanner()?.querySelector('[data-pipeline-keep-mine]') || null;

test('a conflict refusal keeps its banner over a revision heard while it was out: lower, equal or higher than the server\'s, clean or unsaved', async () => {
  for (const action of REFUSED_WRITES) {
    for (const unsaved of [false, true]) {
      for (const heard of [8, 9, 10]) {
        const at = `${action.name}, ${unsaved ? 'unsaved' : 'clean'}, heard ${heard}`; // i18n-ignore: names of the test cases, not page text
        const answer = await ownWriteOut(action, { unsaved });
        ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: heard });
        assert.equal(pipelineBanner(), null, `${at}: not while it is out`);
        calls.length = 0;
        answer(conflictAt(9));
        await ticks(8);
        const banner = pipelineBanner();
        assert.ok(banner, `${at}: the banner`);
        assert.match(banner.textContent, heard > 9 ? /revision 10/ : /revision 9/, at);
        if (heard <= 9) assert.match(banner.textContent, /by an agent/, `${at}: the refusal's own words`);
        assert.equal(Boolean(keepMine()), action.keep, `${at}: Keep mine as before`);
        assert.ok(!calls.includes('GET /api/pipelines/ppl_1'), `${at}: not read again`);
        assert.equal(openId(), 'ppl_1');
      }
    }
  }
});

test('a conflict refusal without the server\'s number keeps its banner', async () => {
  for (const action of REFUSED_WRITES) {
    for (const unsaved of [false, true]) {
      const at = `${action.name}, ${unsaved ? 'unsaved' : 'clean'}`; // i18n-ignore: names of the test cases, not page text
      const answer = await ownWriteOut(action, { unsaved });
      ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
      calls.length = 0;
      answer(conflictAt(undefined));
      await ticks(8);
      const banner = pipelineBanner();
      assert.ok(banner, `${at}: the banner`);
      assert.doesNotMatch(banner.textContent, /revision 8/, at);
      assert.equal(Boolean(keepMine()), action.keep, `${at}: Keep mine as before`);
      assert.ok(!calls.includes('GET /api/pipelines/ppl_1'), `${at}: not read again`);
    }
  }
});

test('another refusal with a clean editor reads the heard revision, as before', async () => {
  for (const action of REFUSED_WRITES) {
    const answer = await ownWriteOut(action, { unsaved: false });
    ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 8 });
    route('GET /api/pipelines/ppl_1', { ok: true, pipeline: pipeline('ppl_1', 8) });
    calls.length = 0;
    answer({ status: 500, refusal: { code: 'WRITE_FAILED', error: 'disk full' } });
    await ticks(8);
    assert.ok(calls.includes('GET /api/pipelines/ppl_1'), `${action.name}: revision 8 read`);
    assert.equal(pipelineBanner(), null, action.name);
  }
});

test('a conflict refusal while a script save is out: its banner stays, and the newer revision is named once the script save answers', async () => {
  for (const action of OWN_WRITES) {
    const held = await scriptSaveAndOwnWriteOut(action);
    ui.notePipelinesChanged({ action: 'update', pipelineId: 'ppl_1', key: 'demo-1', version: 10 });
    held.own(conflictAt(9));
    await ticks(8);
    assert.match(pipelineBanner()?.textContent || '', /revision 9/, `${action.name}: the refusal's banner`);
    assert.doesNotMatch(pipelineBanner().textContent, /revision 10/, `${action.name}: not weighed while the script save is out`);
    held.script(scriptAnswer);
    await ticks(8);
    assert.match(pipelineBanner()?.textContent || '', /revision 10/, `${action.name}: named once it answers`);
    assert.equal(Boolean(keepMine()), action.name === 'Delete', `${action.name}: Keep mine as before`); // i18n-ignore: names of the test cases, not page text
  }
});

/** ppl_1 clean, its Revert, mirror import or Delete held; then ppl_2 opened with unsaved text. */
async function ownWriteOutThenOther(action) {
  resetRoutes();
  answerYes = true;
  if (!ui.isPipelinesViewActive()) await ui.togglePipelinesView({ focus: 'ppl_1' });
  else await ui.openPipeline('ppl_1');
  await ticks();
  assert.equal(openId(), 'ppl_1');
  const held = {};
  route(action.route, () => new Promise((resolve) => { held.own = resolve; }));
  const button = document.createElement('button');
  button.dataset[action.data] = action.value;
  messages().querySelector('.pipeline-editor').append(button);
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
  assert.ok(held.own, `${action.name} is out`);
  await ui.openPipeline('ppl_2', { tab: 'text' });
  await ticks();
  assert.equal(openId(), 'ppl_2');
  const text = messages().querySelector('[data-pipeline-text]');
  text.value = `${text.value}# mine\n`;
  text.dispatchEvent(new window.Event('input', { bubbles: true }));
  calls.length = 0;
  return held;
}
const OTHER_NOTICES = ['pipelines.editor.reverted', 'pipelines.editor.mirrorImported'].map((key) => tEn(key, { rev: 5, version: 8 }));

for (const action of OWN_WRITES) {
  test(`${action.name} of one pipeline answered after another was opened: the other's editor, text and banners stay`, async () => {
    const outcomes = [
      { name: 'done', answer: { ok: true, version: 8 } }, // i18n-ignore: names of the test cases, not page text
      { name: 'conflict', answer: conflictAt(9) }, // i18n-ignore: names of the test cases, not page text
    ];
    for (const outcome of outcomes) {
      const held = await ownWriteOutThenOther(action);
      held.own(outcome.answer);
      await ticks(8);
      const label = `${action.name}, ${outcome.name}`;
      assert.equal(ui.isPipelineEditorOpen(), true, `${label}: still open`);
      assert.equal(openId(), 'ppl_2', `${label}: still ppl_2`);
      assert.match(messages().querySelector('[data-pipeline-text]').value, /# mine\n$/, `${label}: the unsaved text stays`);
      assert.equal(pipelineBanner(), null, `${label}: no banner of ppl_1`);
      assert.ok(!calls.includes('GET /api/pipelines/ppl_2'), `${label}: ppl_2 not read again`);
      for (const notice of OTHER_NOTICES) assert.doesNotMatch(messages().textContent, new RegExp(escapeRe(notice)), `${label}: no notice of ppl_1`);
      if (action.name === 'Delete' && outcome.name === 'done') assert.ok(calls.includes('GET /api/pipelines'), 'the list is read again'); // i18n-ignore: names of the test cases, not page text
    }
  });
}

// Late answers reach only the editor that asked: not another pipeline opened
// meanwhile, nor the same one opened again (a new editor).
const unhandled = [];
process.on('unhandledRejection', (error) => { unhandled.push(error); });
const typeMine = () => {
  const text = messages().querySelector('[data-pipeline-text]');
  text.value = `${text.value}# mine\n`;
  text.dispatchEvent(new window.Event('input', { bubbles: true }));
};
const textOf = () => messages().querySelector('[data-pipeline-text]')?.value || '';

test('Keep mine on one pipeline answered after another was opened: the other keeps its own pipeline and text', async () => {
  const answer = await ownWriteOut(REFUSED_WRITES[0], { unsaved: true });
  answer(conflictAt(9));
  await ticks(8);
  let read;
  route('GET /api/pipelines/ppl_1', () => new Promise((resolve) => { read = resolve; }));
  messages().querySelector('[data-pipeline-keep-mine]').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
  await ticks();
  assert.ok(read, 'Keep mine reads ppl_1');
  route('GET /api/pipelines/ppl_1', { ok: true, pipeline: pipeline('ppl_1') });
  await ui.openPipeline('ppl_2', { tab: 'text' });
  await ticks();
  typeMine();
  read({ ok: true, pipeline: { ...pipeline('ppl_1', 9), title: 'ppl_1 theirs' } });
  await ticks(8);
  assert.equal(openId(), 'ppl_2');
  assert.doesNotMatch(messages().textContent, /ppl_1 theirs/, 'ppl_1 not shown in ppl_2\'s editor');
  assert.doesNotMatch(messages().textContent, new RegExp(escapeRe(tEn('pipelines.editor.keepMine', { version: 9 }))));
  assert.match(textOf(), /# mine\n$/);
});

test('Save of one pipeline whose check answers after another was opened: no "Not saved" on the other', async () => {
  resetRoutes();
  answerYes = true;
  await ui.openPipeline('ppl_1', { tab: 'text' });
  await ticks();
  typeMine();
  let checked;
  route('POST /api/pipelines/check', () => new Promise((resolve) => { checked = resolve; }));
  click('[data-pipeline-save]');
  await ticks();
  assert.ok(checked, 'the check is out');
  route('POST /api/pipelines/check', { ok: true, errors: [], problems: [], model: null });
  await ui.openPipeline('ppl_2', { tab: 'text' });
  await ticks();
  typeMine();
  calls.length = 0;
  checked({ ok: true, errors: [], problems: [], model: null });
  await ticks(8);
  assert.equal(openId(), 'ppl_2');
  assert.doesNotMatch(messages().textContent, new RegExp(escapeRe(tEn('pipelines.editor.notSavedBecause', { reason: '' }).trim())));
  assert.ok(!calls.some((key) => key.startsWith('PATCH ')), 'nothing saved');
  assert.match(textOf(), /# mine\n$/);
});

/** ppl_1's Revert, mirror import or Delete held; ppl_2 opened; then ppl_1 opened again (its read held when `loading`). */
async function ownWriteOutThenReopened(action, { loading = false } = {}) {
  const held = await ownWriteOutThenOther(action);
  if (loading) route('GET /api/pipelines/ppl_1', () => new Promise((resolve) => { held.read = resolve; }));
  held.opening = ui.openPipeline('ppl_1', { tab: 'text' });
  if (!loading) {
    await held.opening;
    await ticks();
    typeMine();
  }
  await ticks();
  calls.length = 0;
  return held;
}

for (const action of OWN_WRITES) {
  test(`${action.name} of a pipeline answered after it was left and opened again: the new editor is not touched (a Delete done closes it)`, async () => {
    for (const outcome of [{ name: 'done', answer: { ok: true, version: 8 } }, { name: 'conflict', answer: conflictAt(9) }]) { // i18n-ignore: names of the test cases, not page text
      const held = await ownWriteOutThenReopened(action);
      held.own(outcome.answer);
      await ticks(8);
      const label = `${action.name}, ${outcome.name}`;
      if (action.name === 'Delete' && outcome.name === 'done') { // i18n-ignore: names of the test cases, not page text
        assert.equal(ui.isPipelineEditorOpen(), false, `${label}: the deleted pipeline closes`);
        continue;
      }
      assert.equal(openId(), 'ppl_1', label);
      assert.match(textOf(), /# mine\n$/, `${label}: the text typed since stays`);
      assert.equal(pipelineBanner(), null, `${label}: no banner of the old editor`);
      assert.ok(!calls.includes('GET /api/pipelines/ppl_1'), `${label}: not read again`);
      for (const notice of OTHER_NOTICES) assert.doesNotMatch(messages().textContent, new RegExp(escapeRe(notice)), `${label}: no notice of the old editor`);
    }
  });
}

test('the mirror import answered while the same pipeline is being opened again: no error, and it opens as read', async () => {
  unhandled.length = 0;
  const held = await ownWriteOutThenReopened(OWN_WRITES[1], { loading: true });
  held.own({ ok: true, version: 8 });
  await ticks(8);
  held.read({ ok: true, pipeline: pipeline('ppl_1') });
  await held.opening;
  await ticks(8);
  assert.deepEqual(unhandled.map(String), []);
  assert.equal(openId(), 'ppl_1');
  assert.doesNotMatch(messages().textContent, new RegExp(escapeRe(tEn('pipelines.editor.mirrorImported'))));
});

test('New pipeline answered after another pipeline was opened: the other keeps its editor and text; the list is read', async () => {
  resetRoutes();
  answerYes = true;
  if (!ui.isPipelinesViewActive()) await ui.togglePipelinesView();
  ui.closePipelineEditor();
  await ticks();
  assert.equal(ui.isPipelineEditorOpen(), false);
  click('[data-pipeline-new]');
  await ticks();
  let created;
  route('POST /api/pipelines', () => new Promise((resolve) => { created = resolve; }));
  route('GET /api/pipelines/ppl_3', { ok: true, pipeline: pipeline('ppl_3') });
  const form = messages().querySelector('[data-pipeline-new-form]');
  form.elements.key.value = 'demo-3';
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await ticks();
  assert.ok(created, 'the create is out');
  await ui.openPipeline('ppl_2', { tab: 'text' });
  await ticks();
  typeMine();
  calls.length = 0;
  created({ ok: true, pipelineId: 'ppl_3' });
  await ticks(8);
  assert.equal(openId(), 'ppl_2');
  assert.match(textOf(), /# mine\n$/, 'the typed text stays');
  assert.ok(!calls.includes('GET /api/pipelines/ppl_3'), 'the new pipeline not opened over it');
  assert.ok(calls.includes('GET /api/pipelines'), 'the list is read again');
});
