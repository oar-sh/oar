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
// Milestones after the first, for the tests of their folds.
let moreMilestones = [];
// A key the relay resolves to its project's id (a link may name the key).
let keyIds = { walnut: 'prj_walnut' };
// The relay that answers the page.
let pageRelay = SELF;
// Older pages of the history, for the since-visit paging tests.
let olderBefore = null;
let olderMore = false;
// The seq of the history's one entry on the page's first page.
let pageSeq = 4;
function pageBody(id) {
  return {
    ok: true,
    relay: { id: pageRelay },
    project: { id, key: 'walnut', name: 'Walnut', state: 'active', pausedUntil: null, archived: false },
    readOnly: false,
    readOnlyReason: null,
    progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 1, label: '0 of 1 verified' },
    currentMilestoneId: 'mil_1',
    milestones: [{ id: 'mil_1', key: 'm1', title: 'Beds', state: 'open', progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [
      { id: 'slc_s1', key: 's1', title: 'Dig', state: 'verified', version: 3, commitCheck: 'pending', claimed: null, awaitingOwner: false, verified: { commit: 'abc1234', note: '', check: { result: 'pending' } } },
    ] }, ...moreMilestones],
    links: [],
    groups: [],
    verifications: [{ id: 'ver_1', status: 'pending', projectId: id, projectKey: 'walnut', sliceId: 'slc_s1', sliceKey: 's1', sliceTitle: 'Dig', version: 3, evidence: { note: 'done' }, session: { id: 'c-soil', title: 'Soil' }, createdAt: NOW }],
    activity: [{ id: 'self', self: true, reachable: true, sessions: [{ id: 'c-soil', title: 'Soil', sliceKey: 's1', working: true, lastActivityAt: NOW }], cards: [] }],
    history: { entries: [{ seq: pageSeq, at: NOW, action: 'slice.state', who: 'owner', sliceId: 'slc_s1', before: { state: 'implemented' }, after: { state: 'verified' } }], before: olderBefore, more: olderMore },
    moveStuck: null,
  };
}

const requests = [];
let checkAnswer = { ok: true, result: 'ok' };
let verifyRefusal = null;
let reopenRefusal = null;
let reopenAnswer = { ok: true };
let moveRefusal = null;
let importDraft = false;
// A held older-page request, for the switch-during-paging test.
let heldOlder = null;
// A held import answer, for the switch-during-Discard test.
let heldImport = null;
// A held page read, for the reopen-during-reload test.
let heldPage = null;
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  requests.push({ method: options.method || 'GET', path: url.pathname, search: url.search, body: options.body ? JSON.parse(options.body) : null });
  if (url.pathname.endsWith('/history') && heldOlder) return heldOlder.promise;
  if (url.pathname.endsWith('/import/answer') && heldImport) await heldImport.promise;
  if (/^\/api\/projects\/[^/]+$/.test(url.pathname) && heldPage) await heldPage.promise;
  let body = { ok: true };
  // A route that is not a project's: a plain 404, no code.
  if (url.pathname === '/api/projects/p-gone') return new Response('Cannot GET', { status: 404 });
  const pageMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
  const draft = importDraft ? { readOnly: true, readOnlyReason: 'draft', importPending: true, importState: 'proposed' } : {};
  if (pageMatch) {
    const asked = decodeURIComponent(pageMatch[1]);
    body = { ...pageBody(keyIds[asked] || asked), ...draft };
  }
  else if (url.pathname.endsWith('/check-again')) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    body = checkAnswer;
  } else if (url.pathname.endsWith('/move') && moveRefusal) {
    return new Response(JSON.stringify(moveRefusal.body), { status: moveRefusal.status, headers: { 'Content-Type': 'application/json' } });
  } else if (url.pathname.endsWith('/reopen') && reopenRefusal) {
    return new Response(JSON.stringify(reopenRefusal.body), { status: reopenRefusal.status, headers: { 'Content-Type': 'application/json' } });
  } else if (url.pathname.endsWith('/reopen')) {
    body = reopenAnswer;
  } else if (url.pathname.endsWith('/answer') && verifyRefusal) {
    return new Response(JSON.stringify(verifyRefusal), { status: 409, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./project-page-ui.js');
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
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

test('an import\'s draft: a Discard answered after the user switched to another project leaves that page open', async () => {
  importDraft = true;
  click('[data-page-action="refresh"]');
  await wait(20);
  window.confirm = () => true;
  heldImport = deferred();
  const before = backs;
  click('[data-page-action="import-discard"]');
  await wait(20);
  importDraft = false;
  await ui.openProjectPage('prj_other', { repaint });
  clear();
  heldImport.resolve();
  heldImport = null;
  await wait(20);
  assert.equal(backs, before, 'no Back for the other page');
  assert.equal(ui.openProjectPageId(), 'prj_other');
  assert.equal(host.querySelector('.project-page').dataset.projectId, 'prj_other');
  assert.deepEqual(pageReads(), [], 'and no reload of it either');
  await ui.openProjectPage('prj_walnut', { repaint });
});

// A slice's "…" menu (context-menu.mjs, outside the page): its entries, and one chosen.
const sliceMenuButton = (id = 'slc_s1') => host.querySelector(`[data-slice-id="${id}"] [data-page-action="slice-menu"]`);
function sliceMenuLabels(id = 'slc_s1') {
  sliceMenuButton(id).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const menu = document.querySelector('body > .context-menu');
  const labels = menu ? [...menu.querySelectorAll('button')].map((node) => node.textContent) : [];
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return labels;
}
function sliceAction(label, id = 'slc_s1') {
  sliceMenuButton(id).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  const item = [...document.querySelectorAll('body > .context-menu button')].find((node) => node.textContent === label);
  assert.ok(item, `${label} is in the slice's menu`);
  item.click();
}

// The Reopen dialog: outside the page, so a reload keeps it.
const reopenDialog = () => document.querySelector('body > dialog.project-reopen-dialog');
const reopenButton = () => sliceMenuButton();
async function openReopen() {
  await wait(DEBOUNCE);
  clear();
  sliceAction('Reopen…');
  const dialog = reopenDialog();
  assert.ok(dialog, 'the dialog is open');
  assert.equal(dialog.open || dialog.hasAttribute('open'), true);
  return dialog;
}
const submitReopen = (dialog) => dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

test('Reopen: in the slice\'s "…" menu; a dialog asks back to which state and why; Cancel sends nothing and gives focus back to the "…"', async () => {
  assert.deepEqual(sliceMenuLabels(), ['Edit…', 'Reopen…']);
  const dialog = await openReopen();
  assert.equal(document.querySelectorAll('dialog.project-reopen-dialog').length, 1);
  assert.equal(dialog.querySelector('#project-reopen-title').textContent, 'Reopen s1');
  sliceAction('Reopen…');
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
  reopenAnswer = { ok: true, told: [{ relay: 'this', conversationId: 'c-soil', outcome: 'told' }, { relay: 'paired', conversationId: 'c-lab', outcome: 'pending' }] };
  submitReopen(dialog);
  await wait(50);
  reopenAnswer = { ok: true };
  assert.deepEqual(requests.map((request) => [request.method, request.path, request.body]), [
    ['POST', '/api/projects/prj_walnut/slices/slc_s1/reopen', { state: 'implemented', note: 'The import drops a row', version: 3 }],
    ['GET', '/api/projects/prj_walnut', null],
  ]);
  assert.equal(reopenDialog(), null);
  assert.equal(document.activeElement, reopenButton(), 'the slice drawn anew, its "…" has the focus');
  assert.match(document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '',
    /Reopened: 1 session told; 1 session on a paired relay being told\./);
});

test('Reopen\'s notice says whom it told: here, on a paired relay, archived or gone; one session in two records counts once; none when no agent worked on it', () => {
  assert.equal(ui.reopenToldText([
    { relay: 'this', conversationId: 'c-a', outcome: 'told' },
    { relay: 'this', conversationId: 'c-b', outcome: 'told' },
    { relay: 'this', conversationId: 'c-c', outcome: 'skipped', reason: 'same_session' },
    { relay: 'this', conversationId: 'c-d', outcome: 'skipped', reason: 'gone' },
    { relay: 'paired', conversationId: 'c-e', outcome: 'pending' },
  ]), 'Reopened: 2 sessions told; 1 session on a paired relay being told; 1 session archived or gone, not told.');
  assert.equal(ui.reopenToldText([]), 'Reopened. No agent session worked on it, so none was told.');
  assert.equal(ui.reopenToldText(undefined), 'Reopened. No agent session worked on it, so none was told.');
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

// The Move dialog: the other open and parked milestones of the page as drawn.
const moveDialog = () => document.querySelector('body > dialog.project-move-dialog');
const hasMove = () => sliceMenuLabels().includes('Move to milestone…');
const BEDS = { id: 'mil_b', key: 'beds', title: 'Raised beds', state: 'open', version: 5, progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [
  { id: 'slc_t1', key: 't1', title: 'Frame', state: 'planned', version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: null },
] };
const SHED = { id: 'mil_p', key: 'shed', title: 'Shed', state: 'parked', version: 2, progress: { verified: 0, total: 0, dropped: 0, label: '0 of 0 verified' }, slices: [] };
const SHUT = { id: 'mil_c', key: 'shut', title: 'Done', state: 'closed', version: 9, progress: { verified: 0, total: 0, dropped: 0, label: '0 of 0 verified' }, slices: [] };
async function withTargets() {
  moreMilestones = [BEDS, SHED, SHUT];
  click('[data-page-action="refresh"]');
  await wait(50);
}
async function openMove() {
  await wait(DEBOUNCE);
  clear();
  sliceAction('Move to milestone…');
  const dialog = moveDialog();
  assert.ok(dialog, 'the dialog is open');
  assert.equal(dialog.open || dialog.hasAttribute('open'), true);
  return dialog;
}
const submitMove = (dialog) => dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
const pick = (dialog, name, value) => {
  const select = dialog.querySelector(`select[name="${name}"]`);
  select.value = value;
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
};

test('Move: not in the menu while every other milestone is closed; then a dialog with the other open and parked milestones and their places; Cancel sends nothing and gives focus back', async () => {
  moreMilestones = [SHUT];
  click('[data-page-action="refresh"]');
  await wait(50);
  assert.equal(hasMove(), false);
  await withTargets();
  assert.equal(hasMove(), true);
  const dialog = await openMove();
  assert.equal(dialog.querySelector('#project-move-title').textContent, 'Move s1 to milestone');
  sliceAction('Move to milestone…');
  assert.equal(document.querySelectorAll('dialog.project-move-dialog').length, 1, 'one at a time');
  const options = (name) => [...dialog.querySelectorAll(`select[name="${name}"] option`)].map((option) => option.textContent);
  assert.deepEqual(options('milestone'), ['Raised beds', 'Shed (parked: counts nowhere)']);
  assert.deepEqual(options('after'), ['At the end', 'After t1']);
  pick(dialog, 'milestone', 'mil_p');
  assert.deepEqual(options('after'), ['At the end'], 'the places follow the milestone');
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(20);
  assert.equal(moveDialog(), null);
  assert.equal(document.activeElement, sliceMenuButton());
  assert.deepEqual(requests, []);
});

test('Move: posts the target with the slice\'s and the milestone\'s versions as shown, opens the target milestone, keeps the slice unfolded, reloads and focuses the slice', async () => {
  const { MILESTONE_FOLDS_PREFIX: M, SLICE_FOLDS_PREFIX: S } = await import('./project-page-view.mjs');
  window.localStorage.removeItem(`${M}${SELF}.prj_walnut`);
  window.localStorage.removeItem(`${S}${SELF}.prj_walnut`);
  const fold = () => host.querySelector('.project-milestone-fold[data-milestone-id="mil_b"]');
  assert.equal(fold().open, false, 'the target is folded before');
  const dialog = await openMove();
  pick(dialog, 'after', 't1');
  submitMove(dialog);
  await wait(50);
  assert.deepEqual(requests.map((request) => [request.method, request.path, request.body]), [
    ['POST', '/api/projects/prj_walnut/slices/slc_s1/move', { milestone: 'mil_b', after: 't1', version: 3, milestoneVersion: 5 }],
    ['GET', '/api/projects/prj_walnut', null],
  ]);
  assert.equal(moveDialog(), null);
  assert.equal(fold().open, true, 'the target milestone is open after the reload');
  assert.deepEqual(JSON.parse(window.localStorage.getItem(`${M}${SELF}.prj_walnut`)).open, ['mil_b']);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(`${S}${SELF}.prj_walnut`)).open, ['slc_s1']);
  const row = host.querySelector('[data-slice-id="slc_s1"]');
  assert.equal(row.querySelector('button.project-slice-head').getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, row, 'the slice\'s row has the focus');
  // At the end, into the parked one: after is null.
  const again = await openMove();
  pick(again, 'milestone', 'mil_p');
  submitMove(again);
  await wait(50);
  assert.deepEqual(requests[0].body, { milestone: 'mil_p', after: null, version: 3, milestoneVersion: 2 });
  window.localStorage.removeItem(`${M}${SELF}.prj_walnut`);
  window.localStorage.removeItem(`${S}${SELF}.prj_walnut`);
});

test('Move: a refusal stays in the dialog; a stale answer closes it, says so and reloads, and opens nothing', async () => {
  let dialog = await openMove();
  moveRefusal = { status: 400, body: { ok: false, error: 'after names a slice of that milestone', code: 'PROJECT_INVALID' } };
  submitMove(dialog);
  await wait(50);
  assert.equal(moveDialog(), dialog);
  assert.match(dialog.querySelector('[role="alert"]').textContent, /after names a slice/);
  assert.deepEqual(requests.map((request) => request.method), ['POST']);
  dialog.querySelector('.project-reopen-cancel').click();
  await wait(20);
  const { MILESTONE_FOLDS_PREFIX: M } = await import('./project-page-view.mjs');
  for (const code of ['PROJECT_CONFLICT', 'PROJECT_MILESTONE_CLOSED', 'PROJECT_MILESTONE_NOT_FOUND', 'PROJECT_SLICE_NOT_FOUND']) {
    dialog = await openMove();
    moveRefusal = { status: 409, body: { ok: false, error: 'the project changed meanwhile', code } };
    submitMove(dialog);
    await wait(50);
    assert.equal(moveDialog(), null, code);
    assert.deepEqual(requests.map((request) => [request.method, request.search]), [['POST', ''], ['GET', '']], code);
    assert.match(document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '', /changed meanwhile/);
    assert.equal(window.localStorage.getItem(`${M}${SELF}.prj_walnut`), null, `${code}: no fold opened`);
    assert.equal(document.activeElement, sliceMenuButton(), code);
  }
  moveRefusal = null;
  moreMilestones = [];
  click('[data-page-action="refresh"]');
  await wait(50);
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

test('a slice unfolded or a milestone kept under the key that is gone from the project is pruned after the move to the id', async () => {
  const { MILESTONE_FOLDS_PREFIX: M } = await import('./project-page-view.mjs');
  window.localStorage.clear();
  window.localStorage.setItem(foldKey('walnut'), JSON.stringify({ open: ['slc_gone', 'slc_s1'], at: 5 }));
  window.localStorage.setItem(`${M}${SELF}.walnut`, JSON.stringify({ open: ['mil_gone'], closed: ['mil_1'], at: 5 }));
  await ui.openProjectPage('walnut', { repaint });
  assert.deepEqual(JSON.parse(window.localStorage.getItem(foldKey('prj_walnut'))), { open: ['slc_s1'], at: 5 });
  assert.deepEqual(JSON.parse(window.localStorage.getItem(`${M}${SELF}.prj_walnut`)), { open: [], closed: ['mil_1'], at: 5 });
  ui.closeProjectPage();
  window.localStorage.clear();
});

test('a page opened by its key reloads on a change of its project id; a change of another project leaves it alone', async () => {
  await ui.openProjectPage('walnut', { repaint });
  clear();
  ui.noteProjectPageChanged({ projectId: 'prj_other' });
  await wait(DEBOUNCE);
  assert.deepEqual(requests, []);
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(DEBOUNCE);
  assert.deepEqual(pageReads().map((request) => [request.path, request.search]), [['/api/projects/walnut', '']]);
  clear();
  ui.noteProjectPageChanged({});
  await wait(DEBOUNCE);
  assert.deepEqual(pageReads().map((request) => request.path), ['/api/projects/walnut'], 'a change that names no project reloads the open page');
  ui.closeProjectPage();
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

// ─── A milestone opened or closed by hand ───────────────────────────────────

const { MILESTONE_FOLDS_PREFIX } = await import('./project-page-view.mjs');
const milestoneKey = (projectId, relayId = SELF) => `${MILESTONE_FOLDS_PREFIX}${relayId}.${projectId}`;
const milestonesOpen = () => Object.fromEntries([...host.querySelectorAll('.project-milestone-fold[data-milestone-id]')].map((fold) => [fold.dataset.milestoneId, fold.open]));
const clickMilestone = (id) => click(`.project-milestone-fold[data-milestone-id="${id}"] > summary.project-milestone-head`);
const MIL_2 = { id: 'mil_2', key: 'm2', title: 'Paths', state: 'open', progress: { verified: 0, total: 0, dropped: 0, label: '0 of 0 verified' }, slices: [] };

test('a milestone: the current one open by default, drawing writes nothing; one closed or opened by hand stays so per relay and project, through a re-render, a reload, a fresh page and a later visit', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_2];
  try {
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_2: false }, 'today\'s default: the current milestone open');
    repaint();
    assert.equal(window.localStorage.getItem(milestoneKey('prj_walnut')), null, 'drawing the page keeps nothing');

    clickMilestone('mil_1');
    clickMilestone('mil_2');
    assert.deepEqual(milestonesOpen(), { mil_1: false, mil_2: true }, 'the browser toggles them');
    const { open, closed } = JSON.parse(window.localStorage.getItem(milestoneKey('prj_walnut')));
    assert.deepEqual({ open, closed }, { open: ['mil_2'], closed: ['mil_1'] });
    repaint();
    assert.deepEqual(milestonesOpen(), { mil_1: false, mil_2: true }, 'a re-render keeps them');
    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual(milestonesOpen(), { mil_1: false, mil_2: true }, 'a reload on a change keeps them');
    ui.closeProjectPage();
    // A fresh page (a reload of the app, a restart of the relay): nothing on screen to go by.
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(milestonesOpen(), { mil_1: false, mil_2: true }, 'a fresh page keeps them');

    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_other', { repaint });
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_2: false }, 'another project with the same milestone ids: its own state');
    ui.closeProjectPage();
    host.replaceChildren();
    const mine = window.localStorage.getItem(milestoneKey('prj_walnut'));
    window.localStorage.setItem(milestoneKey('prj_walnut', 'instance-elsewhere'), mine);
    window.localStorage.removeItem(milestoneKey('prj_walnut'));
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_2: false }, 'another relay\'s entry for the same project id is not this one\'s');
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('a milestone kept that is gone from the project is dropped when the page loads; a new one keeps the default', async () => {
  window.localStorage.clear();
  window.localStorage.setItem(milestoneKey('prj_walnut'), JSON.stringify({ open: ['mil_gone'], closed: ['mil_1'], at: 5 }));
  moreMilestones = [MIL_2];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(milestonesOpen(), { mil_1: false, mil_2: false });
    assert.deepEqual(JSON.parse(window.localStorage.getItem(milestoneKey('prj_walnut'))), { open: [], closed: ['mil_1'], at: 5 });
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('a milestone in a browser that keeps nothing: the click still opens or closes it, and a re-render keeps what is on screen', async () => {
  const proto = Object.getPrototypeOf(window.localStorage);
  const saved = { getItem: proto.getItem, setItem: proto.setItem, removeItem: proto.removeItem };
  const refuse = () => { throw new window.DOMException('quota', 'QuotaExceededError'); };
  try {
    Object.assign(proto, { getItem: refuse, setItem: refuse, removeItem: refuse });
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(milestonesOpen(), { mil_1: true });
    clickMilestone('mil_1');
    assert.deepEqual(milestonesOpen(), { mil_1: false });
    repaint();
    assert.deepEqual(milestonesOpen(), { mil_1: false }, 'a re-render keeps it');
    ui.closeProjectPage();
  } finally {
    Object.assign(proto, saved);
  }
});

test('the Inbox\'s Reopen of a slice: on the open page, its slice unfolded and the dialog open; nothing for a slice the page shows no Reopen for', async () => {
  try {
    host.replaceChildren();
    assert.equal(ui.openSliceReopen('slc_s1'), false, 'no page open');
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.equal(ui.openSliceReopen('slc_nope'), false);
    assert.equal(reopenDialog(), null);
    clear();
    assert.equal(ui.openSliceReopen('slc_s1'), true);
    const dialog = reopenDialog();
    assert.ok(dialog, 'the dialog is open');
    assert.equal(dialog.querySelector('#project-reopen-title').textContent, 'Reopen s1');
    assert.equal(host.querySelector('button.project-slice-head[data-slice-fold="slc_s1"]').getAttribute('aria-expanded'), 'true', 'its slice unfolded');
    assert.equal(host.querySelector('.project-milestone-fold[data-milestone-id="mil_1"]').open, true);
    assert.deepEqual(requests, [], 'opening it sends nothing');
    dialog.querySelector('.project-reopen-cancel').click();
    await wait(20);
    assert.equal(reopenDialog(), null);
    assert.equal(document.activeElement, reopenButton());
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

// ─── Finished milestones hidden ─────────────────────────────────────────────

const { HIDE_FINISHED_PREFIX } = await import('./project-page-view.mjs');
const hideKey = (projectId, relayId = SELF) => `${HIDE_FINISHED_PREFIX}${relayId}.${projectId}`;
const hideToggle = () => host.querySelector('.project-page-head > button.project-page-hide-finished');
const shownIds = () => Object.keys(milestonesOpen());
// Closed, its verified slice reopenable; and an open one with every slice verified.
const MIL_DONE = { id: 'mil_done', key: 'm0', title: 'Fence', state: 'closed', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [
  { id: 'slc_f1', key: 'f1', title: 'Posts', state: 'verified', version: 2, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: { commit: 'fed4321', note: '', check: { result: 'ok' } } },
] };
const MIL_ALL_VERIFIED = { id: 'mil_ok', key: 'm9', title: 'Gate', state: 'open', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [
  { id: 'slc_g1', key: 'g1', title: 'Hinge', state: 'verified', version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: { commit: 'aaa1111', note: '', check: { result: 'ok' } } },
] };

test('hide finished: off by default; the button hides the closed milestone, says how many, keeps the focus, and is kept per relay and project through a reload and a fresh page; again shows them and drops the entry', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_DONE, MIL_ALL_VERIFIED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok'], 'off by default');
    assert.equal(hideToggle().getAttribute('aria-pressed'), 'false');
    assert.equal(window.localStorage.getItem(hideKey('prj_walnut')), null, 'drawing the page keeps nothing');
    clear();

    hideToggle().focus();
    click('.project-page-head > button.project-page-hide-finished');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'the closed one goes; the open one with every slice verified stays');
    assert.equal(hideToggle().getAttribute('aria-pressed'), 'true');
    assert.equal(hideToggle().textContent, 'Hide finished · 1 hidden');
    assert.equal(document.activeElement, hideToggle(), 'the button keeps the focus');
    assert.equal(JSON.parse(window.localStorage.getItem(hideKey('prj_walnut'))).on, true);
    assert.deepEqual(requests, [], 'view only: nothing is sent');

    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'a reload keeps it');
    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'a fresh page keeps it');
    ui.closeProjectPage();

    host.replaceChildren();
    await ui.openProjectPage('prj_other', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok'], 'another project: its own choice');
    ui.closeProjectPage();
    window.localStorage.setItem(hideKey('prj_walnut', 'instance-elsewhere'), window.localStorage.getItem(hideKey('prj_walnut')));
    pageRelay = 'instance-elsewhere';
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'that relay\'s own entry');
    ui.closeProjectPage();
    pageRelay = SELF;

    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    click('.project-page-head > button.project-page-hide-finished');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok']);
    assert.equal(hideToggle().getAttribute('aria-pressed'), 'false');
    assert.equal(hideToggle().textContent, 'Hide finished');
    assert.equal(window.localStorage.getItem(hideKey('prj_walnut')), null, 'off: the entry goes');
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    pageRelay = SELF;
    window.localStorage.clear();
  }
});

test('hide finished: the Inbox\'s Reopen of a slice in a hidden milestone shows that milestone anyway, open, uncounted; Hide finished again hides it', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_DONE, MIL_ALL_VERIFIED];
  try {
    window.localStorage.setItem(hideKey('prj_walnut'), JSON.stringify({ on: true, at: 1 }));
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok']);
    assert.equal(ui.revealProjectPageSlice('slc_g1'), false, 'a slice in a shown milestone: nothing to show');
    clear();
    assert.equal(ui.openSliceReopen('slc_f1'), true);
    assert.ok(reopenDialog(), 'its dialog is open');
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_done: true, mil_ok: false }, 'shown anyway, and open');
    assert.equal(hideToggle().textContent, 'Hide finished · 0 hidden', 'not counted');
    assert.equal(hideToggle().getAttribute('aria-pressed'), 'true');
    assert.deepEqual(requests, [], 'opening it sends nothing');
    reopenDialog().querySelector('.project-reopen-cancel').click();
    await wait(20);
    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok'], 'a reload keeps it shown');

    click('.project-page-head > button.project-page-hide-finished');
    click('.project-page-head > button.project-page-hide-finished');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'off and on again: hidden by the rule');
    assert.equal(ui.revealProjectPageSlice('f1'), true, 'by its key');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok']);
    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'a new visit starts from the rule');
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('hide finished in a browser that keeps nothing: the button still hides and shows, through a re-render', async () => {
  const proto = Object.getPrototypeOf(window.localStorage);
  const saved = { getItem: proto.getItem, setItem: proto.setItem, removeItem: proto.removeItem };
  const refuse = () => { throw new window.DOMException('quota', 'QuotaExceededError'); };
  moreMilestones = [MIL_DONE];
  try {
    Object.assign(proto, { getItem: refuse, setItem: refuse, removeItem: refuse });
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done']);
    click('.project-page-head > button.project-page-hide-finished');
    assert.deepEqual(shownIds(), ['mil_1']);
    repaint();
    assert.deepEqual(shownIds(), ['mil_1'], 'a re-render keeps it');
    ui.closeProjectPage();
  } finally {
    Object.assign(proto, saved);
    moreMilestones = [];
  }
});

// ─── A page opened by the project's key ─────────────────────────────────────

const { LAST_SEEN_PREFIX } = await import('./project-page-view.mjs');
const seenKey = (projectId, relayId = SELF) => `${LAST_SEEN_PREFIX}${relayId}.${projectId}`;
const keptNames = () => Object.keys(window.localStorage).sort();
const sinceText = () => host.querySelector('.project-page')?.textContent.match(/(\d+ changes?|Nothing new) since your last visit/)?.[0] || '';
// What a page opened by the key `walnut` kept before it went by the id.
function keepUnderKey(relayId = SELF) {
  window.localStorage.setItem(milestoneKey('walnut', relayId), JSON.stringify({ open: ['mil_2'], closed: ['mil_1'], at: 5 }));
  window.localStorage.setItem(foldKey('walnut', relayId), JSON.stringify({ open: ['slc_s1'], at: 5 }));
  window.localStorage.setItem(seenKey('walnut', relayId), JSON.stringify({ seq: 2, at: 5 }));
}

test('opened by its key (a link), then by its id: what the key kept moves to the id once, and both pages show and keep the same', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_2];
  try {
    host.replaceChildren();
    keepUnderKey();
    await ui.openProjectPage('walnut', { repaint });
    assert.equal(ui.openProjectPageId(), 'walnut', 'the page still answers to what it was opened by');
    assert.deepEqual(milestonesOpen(), { mil_1: false, mil_2: true }, 'the milestones kept under the key');
    assert.deepEqual(isOpen(), ['true', false], 'the slice kept under the key');
    assert.equal(sinceText(), '1 change since your last visit', 'the last visit kept under the key');
    assert.deepEqual(keptNames(), [foldKey('prj_walnut'), milestoneKey('prj_walnut'), seenKey('prj_walnut')].sort(), 'all of it under the id now');
    assert.equal(JSON.parse(window.localStorage.getItem(seenKey('prj_walnut'))).seq, 4);

    clickMilestone('mil_1');
    click('button.project-slice-head[data-slice-fold="slc_s1"]');
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_2: true });
    assert.deepEqual(isOpen(), ['false', true]);
    assert.deepEqual(JSON.parse(window.localStorage.getItem(milestoneKey('prj_walnut'))).open, ['mil_2', 'mil_1'], 'a click keeps it under the id');
    assert.equal(window.localStorage.getItem(foldKey('prj_walnut')), null, 'folded again: the entry goes');
    click('button.project-slice-head[data-slice-fold="slc_s1"]');
    repaint();
    assert.deepEqual(isOpen(), ['true', false], 'a re-render keeps what is on screen');
    ui.noteProjectPageCards();
    await wait(DEBOUNCE);
    assert.deepEqual([milestonesOpen(), isOpen()], [{ mil_1: true, mil_2: true }, ['true', false]], 'a reload keeps it');
    assert.deepEqual(keptNames().filter((name) => name.endsWith('.walnut')), [], 'nothing under the key again');
    ui.closeProjectPage();

    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual([milestonesOpen(), isOpen()], [{ mil_1: true, mil_2: true }, ['true', false]], 'opened by the id: the same');
    assert.equal(sinceText(), 'Nothing new since your last visit');
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('opened by its key, which kept a last visit past the project\'s newest change: it counts up to that change, so the next one shows as new', async () => {
  window.localStorage.clear();
  try {
    host.replaceChildren();
    window.localStorage.setItem(seenKey('walnut'), JSON.stringify({ seq: 7, at: 5 }));
    await ui.openProjectPage('walnut', { repaint });
    assert.equal(sinceText(), 'Nothing new since your last visit');
    assert.equal(JSON.parse(window.localStorage.getItem(seenKey('prj_walnut'))).seq, 4, 'capped at the answer\'s newest change');
    ui.closeProjectPage();

    pageSeq = 5;
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.equal(sinceText(), '1 change since your last visit');
    ui.closeProjectPage();
  } finally {
    pageSeq = 4;
    window.localStorage.clear();
  }
});

test('opened by its id, then by its key: the key\'s page shows and keeps what the id\'s page kept, and nothing goes under the key', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_2];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    clickMilestone('mil_2');
    click('button.project-slice-head[data-slice-fold="slc_s1"]');
    ui.closeProjectPage();

    host.replaceChildren();
    await ui.openProjectPage('walnut', { repaint });
    assert.deepEqual([milestonesOpen(), isOpen()], [{ mil_1: true, mil_2: true }, ['true', false]]);
    assert.equal(sinceText(), 'Nothing new since your last visit');
    clickMilestone('mil_1');
    assert.deepEqual(JSON.parse(window.localStorage.getItem(milestoneKey('prj_walnut'))).closed, ['mil_1']);
    assert.deepEqual(keptNames().filter((name) => name.endsWith('.walnut')), [], 'nothing under the key');
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('a key renamed, then reused by another project, after the move: that project\'s page starts with its own, the first keeps its', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_2];
  try {
    host.replaceChildren();
    keepUnderKey();
    await ui.openProjectPage('walnut', { repaint });
    ui.closeProjectPage();
    const first = keptNames().map((name) => [name, window.localStorage.getItem(name)]);

    keyIds = { walnut: 'prj_hazel' };
    host.replaceChildren();
    await ui.openProjectPage('walnut', { repaint });
    assert.equal(host.querySelector('.project-page').dataset.projectId, 'prj_hazel');
    assert.deepEqual([milestonesOpen(), isOpen()], [{ mil_1: true, mil_2: false }, ['false', true]], 'the defaults');
    assert.equal(sinceText(), '', 'no last visit of its own');
    ui.closeProjectPage();
    for (const [name, value] of first) assert.equal(window.localStorage.getItem(name), value, `${name} stays`);
  } finally {
    keyIds = { walnut: 'prj_walnut' };
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('opened by its key in a browser that keeps nothing (storage refused, or every call throws): the page draws, a click still unfolds, and a re-render keeps what is on screen', async () => {
  const proto = Object.getPrototypeOf(window.localStorage);
  const saved = { getItem: proto.getItem, setItem: proto.setItem, removeItem: proto.removeItem, key: proto.key };
  const refuse = () => { throw new window.DOMException('quota', 'QuotaExceededError'); };
  const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
  window.localStorage.clear();
  keepUnderKey();
  try {
    for (const mode of ['throwing calls', 'no storage']) {
      if (mode === 'throwing calls') Object.assign(proto, { getItem: refuse, setItem: refuse, removeItem: refuse, key: refuse });
      else Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new window.DOMException('denied', 'SecurityError'); } });
      host.replaceChildren();
      await ui.openProjectPage('walnut', { repaint });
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
  assert.equal(window.localStorage.getItem(foldKey('walnut')), JSON.stringify({ open: ['slc_s1'], at: 5 }), 'what the key kept is still there');
  window.localStorage.clear();
});

test('a page another relay answers: the move and the clicks keep to that relay\'s entries', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_2];
  pageRelay = 'instance-elsewhere';
  try {
    keepUnderKey();
    keepUnderKey('instance-elsewhere');
    const mine = keptNames().filter((name) => name.includes(`${SELF}.`)).map((name) => [name, window.localStorage.getItem(name)]);
    host.replaceChildren();
    await ui.openProjectPage('walnut', { repaint });
    assert.deepEqual([milestonesOpen(), isOpen()], [{ mil_1: false, mil_2: true }, ['true', false]]);
    assert.deepEqual(keptNames().filter((name) => name.includes('instance-elsewhere.')), [
      foldKey('prj_walnut', 'instance-elsewhere'), milestoneKey('prj_walnut', 'instance-elsewhere'), seenKey('prj_walnut', 'instance-elsewhere'),
    ].sort());
    clickMilestone('mil_1');
    assert.deepEqual(JSON.parse(window.localStorage.getItem(milestoneKey('prj_walnut', 'instance-elsewhere'))).open, ['mil_2', 'mil_1']);
    ui.closeProjectPage();
    for (const [name, value] of mine) assert.equal(window.localStorage.getItem(name), value, `this relay's ${name} stays`);
    assert.equal(window.localStorage.getItem(milestoneKey('prj_walnut')), null);
  } finally {
    pageRelay = SELF;
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('switching the page while its older history is still loading lets the new page load, and writes nothing under the old project\'s last seen', async () => {
  window.localStorage.clear();
  olderMore = true;
  olderBefore = 3;
  heldOlder = deferred();
  try {
    host.replaceChildren();
    clear();
    // The first project was last visited up to change 2, so opening it pages back.
    window.localStorage.setItem(seenKey('prj_walnut'), JSON.stringify({ seq: 2, at: 5 }));
    const first = ui.openProjectPage('prj_walnut', { repaint });
    await wait(0);
    assert.ok(requests.some((request) => request.path.endsWith('/history')), 'the older page is asked and held');

    // Switch to another project while that older page is still loading.
    const second = ui.openProjectPage('prj_hazel', { repaint });

    // The held older page answers; the stale load must not throw, and the
    // coalesced refresh then loads the new page.
    heldOlder.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await first;
    await second;
    await wait(0);

    assert.equal(ui.openProjectPageId(), 'prj_hazel');
    assert.equal(host.querySelector('.project-page').dataset.projectId, 'prj_hazel', 'the new page is drawn');
    assert.equal(host.querySelector('.projects-message'), null, 'not stuck on loading');
    assert.deepEqual(JSON.parse(window.localStorage.getItem(seenKey('prj_walnut'))), { seq: 2, at: 5 }, 'nothing is written under the old project\'s last seen');
  } finally {
    olderMore = false;
    olderBefore = null;
    heldOlder = null;
    window.localStorage.clear();
  }
});

test('closing and opening the same project again while its older history is still loading lets the page load', async () => {
  window.localStorage.clear();
  olderMore = true;
  olderBefore = 3;
  heldOlder = deferred();
  try {
    host.replaceChildren();
    clear();
    window.localStorage.setItem(seenKey('prj_walnut'), JSON.stringify({ seq: 2, at: 5 }));
    const first = ui.openProjectPage('prj_walnut', { repaint });
    await wait(0);
    assert.ok(requests.some((request) => request.path.endsWith('/history')), 'the older page is asked and held');

    // Close the page and open the same project again while that older page
    // is still loading: the id is the same, but the page it paged is gone.
    ui.closeProjectPage();
    const again = ui.openProjectPage('prj_walnut', { repaint });
    const held = heldOlder;
    heldOlder = null;
    held.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await first;
    await again;
    await wait(0);

    assert.equal(ui.openProjectPageId(), 'prj_walnut');
    assert.equal(host.querySelector('.project-page').dataset.projectId, 'prj_walnut', 'the page opened again is drawn');
    assert.equal(host.querySelector('.projects-message'), null, 'not stuck on loading');
  } finally {
    olderMore = false;
    olderBefore = null;
    heldOlder = null;
    window.localStorage.clear();
  }
});

test('switching to another project and back while the older history is still loading lets the page load', async () => {
  window.localStorage.clear();
  olderMore = true;
  olderBefore = 3;
  heldOlder = deferred();
  try {
    // The test before leaves this project open: open it afresh.
    ui.closeProjectPage();
    host.replaceChildren();
    clear();
    window.localStorage.setItem(seenKey('prj_walnut'), JSON.stringify({ seq: 2, at: 5 }));
    const first = ui.openProjectPage('prj_walnut', { repaint });
    await wait(0);
    assert.ok(requests.some((request) => request.path.endsWith('/history')), 'the older page is asked and held');

    // Away to another project and back while that older page is still loading.
    ui.openProjectPage('prj_hazel', { repaint });
    const back = ui.openProjectPage('prj_walnut', { repaint });
    const held = heldOlder;
    heldOlder = null;
    held.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await first;
    await back;
    await wait(0);

    assert.equal(ui.openProjectPageId(), 'prj_walnut');
    assert.equal(host.querySelector('.project-page').dataset.projectId, 'prj_walnut', 'the page is drawn');
    assert.equal(host.querySelector('.projects-message'), null, 'not stuck on loading');
  } finally {
    olderMore = false;
    olderBefore = null;
    heldOlder = null;
    window.localStorage.clear();
  }
});

test('closing and opening the same project again while a reload is in flight keeps the "since your last visit" line', async () => {
  window.localStorage.clear();
  try {
    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.equal(JSON.parse(window.localStorage.getItem(seenKey('prj_walnut'))).seq, 4);

    // A change comes in; its reload is held while the page closes and opens again.
    pageSeq = 5;
    heldPage = deferred();
    clear();
    ui.noteProjectPageCards();
    await wait(DEBOUNCE);
    assert.equal(pageReads().length, 1, 'the reload is asked and held');
    ui.closeProjectPage();
    const again = ui.openProjectPage('prj_walnut', { repaint });
    const held = heldPage;
    heldPage = null;
    held.resolve();
    await again;
    await wait(0);

    assert.equal(sinceText(), '1 change since your last visit');
    assert.equal(JSON.parse(window.localStorage.getItem(seenKey('prj_walnut'))).seq, 5);
  } finally {
    pageSeq = 4;
    heldPage = null;
    window.localStorage.clear();
  }
});
