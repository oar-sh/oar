import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// A project's page against the real index.html, with the project routes
// faked: what loads it, from where, and what its buttons send.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
const opened = [];
window.openConversation = async (id) => { opened.push(id); };

const SELF = 'instance-bench';
const NOW = new Date().toISOString();
function pageBody(id) {
  return {
    ok: true,
    relay: { id: SELF },
    project: { id, key: 'walnut', name: 'Walnut', state: 'active', pausedUntil: null, archived: false },
    readOnly: false,
    readOnlyReason: null,
    progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 1, label: '0 of 1 verified' },
    currentMilestoneId: 'mil_1',
    milestones: [{ id: 'mil_1', key: 'm1', title: 'Beds', state: 'open', progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [
      { id: 'slc_s1', key: 's1', title: 'Dig', state: 'verified', version: 3, commitCheck: 'pending', claimed: null, awaitingOwner: false, verified: { commit: 'abc1234', note: '', check: { result: 'pending' } } },
    ] }],
    links: [],
    groups: [],
    verifications: [{ id: 'ver_1', status: 'pending', projectId: id, projectKey: 'walnut', sliceId: 'slc_s1', sliceKey: 's1', sliceTitle: 'Dig', version: 3, evidence: { note: 'done' }, session: { id: 'c-soil', title: 'Soil' }, createdAt: NOW }],
    activity: [{ id: 'self', self: true, reachable: true, sessions: [{ id: 'c-soil', title: 'Soil', sliceKey: 's1', working: true, lastActivityAt: NOW }], cards: [] }],
    history: { entries: [{ seq: 4, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s1', before: { state: 'implemented' }, after: { state: 'verified' } }], before: null, more: false },
    moveStuck: null,
  };
}

const requests = [];
let checkAnswer = { ok: true, result: 'ok' };
let verifyRefusal = null;
let reopenRefusal = null;
let importDraft = false;
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  requests.push({ method: options.method || 'GET', path: url.pathname, search: url.search, body: options.body ? JSON.parse(options.body) : null });
  let body = { ok: true };
  // A route that is not a project's: a plain 404, no code.
  if (url.pathname === '/api/projects/p-gone') return new Response('Cannot GET', { status: 404 });
  const pageMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  const draft = importDraft ? { readOnly: true, readOnlyReason: 'draft', importPending: true, importState: 'proposed' } : {};
  if (pageMatch) body = { ...pageBody(decodeURIComponent(pageMatch[1])), ...draft };
  else if (url.pathname.endsWith('/check-again')) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    body = checkAnswer;
  } else if (url.pathname.endsWith('/reopen') && reopenRefusal) {
    return new Response(JSON.stringify(reopenRefusal.body), { status: reopenRefusal.status, headers: { 'Content-Type': 'application/json' } });
  } else if (url.pathname.endsWith('/answer') && verifyRefusal) {
    return new Response(JSON.stringify(verifyRefusal), { status: 409, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./project-page-ui.js');
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const DEBOUNCE = 450;
const repaint = () => ui.renderProjectPageInto(host);
const pageReads = () => requests.filter((request) => /^\/api\/projects\/[^/]+$/.test(request.path));
const clear = () => { requests.length = 0; };
let backs = 0;
ui.bindProjectPageHost(host, { back: () => { backs += 1; } });
const click = (selector) => host.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

test('with no page open, a card asked or answered, or a project changed, loads nothing', async () => {
  assert.equal(ui.isProjectPageOpen(), false);
  ui.noteProjectPageCards();
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  assert.equal(ui.noteProjectPageTurn('c-soil'), false);
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
});

test('opening the page asks the paired relays as well; a card event then reloads from this relay only, once', async () => {
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.deepEqual(pageReads().map((request) => [request.path, request.search]), [['/api/projects/prj_walnut', '?paired=1']]);
  assert.equal(host.querySelector('.project-page').dataset.projectId, 'prj_walnut');
  clear();
  ui.noteProjectPageCards();
  ui.noteProjectPageCards();
  await wait(DEBOUNCE);
  assert.deepEqual(requests.map((request) => [request.path, request.search]), [['/api/projects/prj_walnut', '']]);
});

test('a change of another project leaves the page alone; a change of this one reloads it, locally', async () => {
  clear();
  ui.noteProjectPageChanged({ projectId: 'prj_other' });
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(DEBOUNCE);
  assert.deepEqual(pageReads().map((request) => request.search), ['']);
});

test('a turn of a session the page lists starts or ends: it reloads, locally; one of another session leaves it alone', async () => {
  clear();
  assert.equal(ui.noteProjectPageTurn('c-elsewhere'), false);
  assert.equal(ui.noteProjectPageTurn(''), false);
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
  assert.equal(ui.noteProjectPageTurn('c-soil'), true);
  await wait(DEBOUNCE);
  assert.deepEqual(pageReads().map((request) => request.search), ['']);
});

test('Refresh asks the paired relays again', async () => {
  clear();
  click('[data-page-action="refresh"]');
  await wait(20);
  assert.deepEqual(pageReads().map((request) => request.search), ['?paired=1']);
});

test('Check again posts once for a double click, says what the check found, and reloads', async () => {
  clear();
  checkAnswer = { ok: true, result: 'not_on_target' };
  click('[data-page-action="check-again"]');
  click('[data-page-action="check-again"]');
  await wait(80);
  const posts = requests.filter((request) => request.method === 'POST');
  assert.deepEqual(posts.map((request) => request.path), ['/api/projects/prj_walnut/slices/slc_s1/check-again']);
  assert.match(document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '', /not on the target branch/);
  assert.deepEqual(pageReads().map((request) => request.search), ['']);
});

test('Reject needs a note; Verify sends the decision with the card\'s version', async () => {
  clear();
  click('[data-inbox-action="reject"]');
  await wait(20);
  assert.deepEqual(requests, [], 'no note, no request');
  host.querySelector('.inbox-answer-text').value = 'looks right';
  click('[data-inbox-action="verify"]');
  await wait(20);
  const post = requests.find((request) => request.method === 'POST');
  assert.equal(post.path, '/api/projects/prj_walnut/verifications/ver_1/answer');
  assert.deepEqual(post.body, { decision: 'verify', note: 'looks right', version: 3 });
});

test('a Verify refused because the project is moving, or moved, reloads the page from this relay', async () => {
  for (const code of ['PROJECT_MOVING', 'PROJECT_MOVED']) {
    await wait(DEBOUNCE);
    clear();
    verifyRefusal = { ok: false, error: 'the project is moving to another relay', code };
    host.querySelector('.inbox-answer-text').value = 'looks right';
    click('[data-inbox-action="verify"]');
    await wait(50);
    assert.deepEqual(requests.map((request) => [request.method, request.path, request.search]), [
      ['POST', '/api/projects/prj_walnut/verifications/ver_1/answer', ''],
      ['GET', '/api/projects/prj_walnut', ''],
    ], code);
  }
  verifyRefusal = null;
});

test('an import\'s draft: Confirm posts the answer and reloads; Discard asks, posts and goes back to the list', async () => {
  importDraft = true;
  await wait(DEBOUNCE);
  click('[data-page-action="refresh"]');
  await wait(20);
  clear();
  click('[data-page-action="import-confirm"]');
  await wait(20);
  assert.deepEqual(requests.map((request) => [request.method, request.path, request.body]), [
    ['POST', '/api/projects/prj_walnut/import/answer', { decision: 'confirm' }],
    ['GET', '/api/projects/prj_walnut', null],
  ]);
  const asked = [];
  window.confirm = (text) => { asked.push(text); return asked.length > 1; };
  clear();
  click('[data-page-action="import-discard"]');
  await wait(20);
  assert.deepEqual(requests, [], 'Discard declined: nothing sent');
  const before = backs;
  click('[data-page-action="import-discard"]');
  await wait(20);
  assert.deepEqual(requests.map((request) => [request.method, request.path, request.body]), [
    ['POST', '/api/projects/prj_walnut/import/answer', { decision: 'discard' }],
  ]);
  assert.equal(backs, before + 1);
  backs = before;
  assert.match(asked[0], /^Discard the draft walnut\?/);
  importDraft = false;
  await wait(DEBOUNCE);
  click('[data-page-action="refresh"]');
  await wait(20);
});

// The Reopen dialog: outside the page, so a reload keeps it.
const reopenDialog = () => document.querySelector('body > dialog.project-reopen-dialog');
const reopenButton = () => host.querySelector('[data-page-action="reopen"]');
async function openReopen() {
  await wait(DEBOUNCE);
  clear();
  click('[data-page-action="reopen"]');
  const dialog = reopenDialog();
  assert.ok(dialog, 'the dialog is open');
  assert.equal(dialog.open || dialog.hasAttribute('open'), true);
  return dialog;
}
const submitReopen = (dialog) => dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

test('Reopen: a dialog asks back to which state and why; Cancel sends nothing and gives focus back to the button', async () => {
  const dialog = await openReopen();
  assert.equal(document.querySelectorAll('dialog.project-reopen-dialog').length, 1);
  assert.equal(dialog.querySelector('#project-reopen-title').textContent, 'Reopen s1');
  click('[data-page-action="reopen"]');
  assert.equal(document.querySelectorAll('dialog.project-reopen-dialog').length, 1, 'one at a time');
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(20);
  assert.equal(reopenDialog(), null);
  assert.equal(document.activeElement, reopenButton());
  assert.deepEqual(requests, []);
});

test('Reopen: no reason, no request; a reload while open keeps the reason; Reopen posts state, note and version and reloads; focus back on the page', async () => {
  const dialog = await openReopen();
  submitReopen(dialog);
  await wait(20);
  assert.deepEqual(requests, [], 'no reason, no request');
  const alert = dialog.querySelector('[role="alert"]');
  assert.equal(alert.hidden, false);
  assert.match(alert.textContent, /why/);
  dialog.querySelector('input[value="implemented"]').checked = true;
  dialog.querySelector('textarea').value = '  The import drops a row  ';
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(DEBOUNCE);
  assert.equal(reopenDialog(), dialog, 'a reload leaves the dialog');
  assert.equal(dialog.querySelector('textarea').value, '  The import drops a row  ');
  clear();
  submitReopen(dialog);
  await wait(50);
  assert.deepEqual(requests.map((request) => [request.method, request.path, request.body]), [
    ['POST', '/api/projects/prj_walnut/slices/slc_s1/reopen', { state: 'implemented', note: 'The import drops a row', version: 3 }],
    ['GET', '/api/projects/prj_walnut', null],
  ]);
  assert.equal(reopenDialog(), null);
  assert.equal(document.activeElement, reopenButton(), 'the slice drawn anew, its button has the focus');
});

test('Reopen: a refusal of the reason stays in the dialog; a stale version closes it, says so and reloads', async () => {
  let dialog = await openReopen();
  reopenRefusal = { status: 400, body: { ok: false, error: 'note is at most 4000 characters', code: 'PROJECT_TOO_LONG' } };
  dialog.querySelector('textarea').value = 'why';
  submitReopen(dialog);
  await wait(50);
  assert.equal(reopenDialog(), dialog);
  assert.match(dialog.querySelector('[role="alert"]').textContent, /4000/);
  assert.deepEqual(requests.map((request) => request.method), ['POST']);
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(20);
  for (const code of ['PROJECT_CONFLICT', 'PROJECT_NOT_VERIFIED']) {
    dialog = await openReopen();
    reopenRefusal = { status: 409, body: { ok: false, error: 'the slice changed meanwhile', code } };
    dialog.querySelector('textarea').value = 'why';
    submitReopen(dialog);
    await wait(50);
    assert.equal(reopenDialog(), null, code);
    assert.deepEqual(requests.map((request) => [request.method, request.search]), [['POST', ''], ['GET', '']], code);
    assert.match(document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '', /changed meanwhile/);
  }
  reopenRefusal = null;
});

test('Back and Refresh stay pinned at the top; an edge once the page has scrolled under them, kept through a reload', async () => {
  const toolbar = () => host.querySelector(':scope > .project-page > .project-page-toolbar');
  assert.deepEqual([...toolbar().querySelectorAll('button')].map((node) => node.dataset.pageAction), ['back', 'refresh']);
  const css = document.getElementById('project-page-style').textContent;
  assert.match(css, /\.project-page-toolbar \{[^}]*position: sticky;[^}]*background: var\(--bg\)/);
  const scrolled = (top) => { host.scrollTop = top; host.dispatchEvent(new window.Event('scroll')); return toolbar().classList.contains('is-scrolled'); };
  assert.equal(scrolled(0), false, 'at the top: no edge');
  assert.equal(scrolled(120), true, 'scrolled: the edge');
  repaint();
  assert.equal(toolbar().classList.contains('is-scrolled'), true, 'a reload keeps it');
  assert.equal(scrolled(0), false, 'back at the top');
});

test('a session opens in place; Back leaves the page to the list; a closed page loads nothing', async () => {
  click('.project-page-session');
  assert.deepEqual(opened, ['c-soil']);
  click('[data-page-action="back"]');
  assert.equal(backs, 1);
  ui.closeProjectPage();
  clear();
  ui.noteProjectPageCards();
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
});

test('a path step for an id (`.`, `..`) is asked for nowhere and is no project here; a 404 without a code says the same', async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    for (const id of ['.', '..']) {
      clear();
      const result = await ui.openProjectPage(id, { repaint });
      assert.deepEqual([result.ok, result.code], [false, 'PROJECT_NOT_FOUND'], id);
      assert.deepEqual(requests, [], `${id}: no request`);
      assert.match(host.textContent, /That project is not on this relay\./, id);
      ui.closeProjectPage();
    }
    clear();
    const gone = await ui.openProjectPage('p-gone', { repaint });
    assert.deepEqual([gone.ok, gone.code], [false, 'PROJECT_NOT_FOUND']);
    assert.deepEqual(requests.map((request) => request.path), ['/api/projects/p-gone']);
    assert.match(host.textContent, /That project is not on this relay\./);
    assert.doesNotMatch(host.textContent, /HTTP 404/);
  } finally {
    console.error = quiet;
    ui.closeProjectPage();
  }
});

// ─── A slice folds to its head and owner line ───────────────────────────────

const { SLICE_FOLDS_PREFIX } = await import('./project-page-view.mjs');
const foldKey = (projectId, relayId = SELF) => `${SLICE_FOLDS_PREFIX}${relayId}.${projectId}`;
const keptFolds = () => Object.keys(window.localStorage).filter((key) => key.startsWith(SLICE_FOLDS_PREFIX));
const sliceHead = () => host.querySelector('button.project-slice-head[data-slice-fold="slc_s1"]');
const sliceBody = () => host.querySelector('[data-slice-id="slc_s1"] > .project-slice-body');
const isOpen = () => [sliceHead().getAttribute('aria-expanded'), sliceBody().hidden];

test('a slice: folded by default; drawing the page writes nothing; a click unfolds it and this browser keeps that per relay and project, through a re-render, a reload and a later visit; a click folds it again and the entry goes', async () => {
  window.localStorage.clear();
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.deepEqual(isOpen(), ['false', true], 'no kept state: folded');
  assert.equal(sliceBody().id, sliceHead().getAttribute('aria-controls'));
  repaint();
  await wait(20);
  assert.deepEqual(keptFolds(), [], 'drawing the page, twice, keeps nothing');

  click('button.project-slice-head[data-slice-fold="slc_s1"]');
  assert.deepEqual(isOpen(), ['true', false]);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(foldKey('prj_walnut'))).open, ['slc_s1']);
  repaint();
  assert.deepEqual(isOpen(), ['true', false], 'a re-render keeps it');
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(DEBOUNCE);
  assert.deepEqual(isOpen(), ['true', false], 'a reload on a change keeps it');
  ui.closeProjectPage();
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.deepEqual(isOpen(), ['true', false], 'a later visit keeps it');

  ui.closeProjectPage();
  await ui.openProjectPage('prj_other', { repaint });
  assert.deepEqual(isOpen(), ['false', true], 'another project with the same slice ids: its own state');
  ui.closeProjectPage();
  window.localStorage.setItem(foldKey('prj_walnut', 'instance-elsewhere'), JSON.stringify({ open: ['slc_s1'], at: 1 }));
  window.localStorage.removeItem(foldKey('prj_walnut'));
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.deepEqual(isOpen(), ['false', true], 'another relay\'s entry for the same project id is not this one\'s');
  window.localStorage.removeItem(foldKey('prj_walnut', 'instance-elsewhere'));

  click('button.project-slice-head[data-slice-fold="slc_s1"]');
  click('button.project-slice-head[data-slice-fold="slc_s1"]');
  assert.deepEqual(isOpen(), ['false', true]);
  assert.equal(window.localStorage.getItem(foldKey('prj_walnut')), null, 'folded again: nothing kept');
  ui.closeProjectPage();
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.deepEqual(isOpen(), ['false', true]);
  ui.closeProjectPage();
});

test('a slice kept unfolded that is gone from the project is dropped when the page loads', async () => {
  window.localStorage.clear();
  window.localStorage.setItem(foldKey('prj_walnut'), JSON.stringify({ open: ['slc_gone', 'slc_s1'], at: 5 }));
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.deepEqual(isOpen(), ['true', false]);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(foldKey('prj_walnut'))), { open: ['slc_s1'], at: 5 });
  ui.closeProjectPage();
  window.localStorage.clear();
});

test('a browser that keeps nothing (storage refused, or every call throws): the page draws folded, a click still unfolds, and a re-render keeps what is on screen', async () => {
  const proto = Object.getPrototypeOf(window.localStorage);
  const saved = { getItem: proto.getItem, setItem: proto.setItem, removeItem: proto.removeItem };
  const refuse = () => { throw new window.DOMException('quota', 'QuotaExceededError'); };
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  try {
    for (const mode of ['throwing calls', 'no storage']) {
      if (mode === 'throwing calls') Object.assign(proto, { getItem: refuse, setItem: refuse, removeItem: refuse });
      else Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new window.DOMException('denied', 'SecurityError'); } });
      await ui.openProjectPage('prj_walnut', { repaint });
      assert.deepEqual(isOpen(), ['false', true], mode);
      click('button.project-slice-head[data-slice-fold="slc_s1"]');
      assert.deepEqual(isOpen(), ['true', false], mode);
      repaint();
      assert.deepEqual(isOpen(), ['true', false], `${mode}: a re-render keeps it`);
      ui.closeProjectPage();
    }
  } finally {
    Object.assign(proto, saved);
    if (descriptor) Object.defineProperty(window, 'localStorage', descriptor);
    else delete window.localStorage;
  }
  assert.equal(typeof window.localStorage.getItem, 'function');
});
