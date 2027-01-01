import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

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
// Slices after the first one's, for the tests of Fold all.
let moreSlices = [];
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
      ...moreSlices,
    ] }, ...moreMilestones],
    links: [],
    groups: [],
    verifications: [{ id: 'ver_1', status: 'pending', projectId: id, projectKey: 'walnut', sliceId: 'slc_s1', sliceKey: 's1', sliceTitle: 'Dig', version: 3, evidence: { note: 'done' }, session: { id: 'c-soil', title: 'Soil' }, createdAt: NOW }],
    activity: [{ id: 'self', self: true, reachable: true, sessions: [{ id: 'c-soil', title: 'Soil', sliceKey: 's1', working: true, lastActivityAt: NOW }], cards: [], claimers: ['c-hinge', 'c-hinge-next'] }],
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
let orderRefusal = null;
let importDraft = false;
// A held older-page request, for the switch-during-paging test.
let heldOlder = null;
// A held import answer, for the switch-during-Discard test.
let heldImport = null;
// A held page read, for the reopen-during-reload test.
let heldPage = null;
// A refusal the page's read with its usage (`?usage=1`, the 📈 modal) answers.
let usageRefusal = null;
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
  if (pageMatch && usageRefusal && url.searchParams.get('usage') === '1') {
    return new Response(JSON.stringify(usageRefusal.body), { status: usageRefusal.status, headers: { 'Content-Type': 'application/json' } });
  }
  if (pageMatch) {
    const asked = decodeURIComponent(pageMatch[1]);
    body = { ...pageBody(keyIds[asked] || asked), ...draft };
  }
  else if (url.pathname.endsWith('/check-again')) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    body = checkAnswer;
  } else if (url.pathname.endsWith('/move') && moveRefusal) {
    return new Response(JSON.stringify(moveRefusal.body), { status: moveRefusal.status, headers: { 'Content-Type': 'application/json' } });
  } else if (url.pathname.endsWith('/order') && orderRefusal) {
    return new Response(JSON.stringify(orderRefusal.body), { status: orderRefusal.status, headers: { 'Content-Type': 'application/json' } });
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

test('a turn of a session that claimed a slice of the page, linked to it or not, a compaction of it too: it reloads, locally', async () => {
  for (const id of ['c-hinge', 'c-hinge-next']) {
    clear();
    assert.equal(ui.noteProjectPageTurn(id), true);
    await wait(DEBOUNCE);
    assert.deepEqual(pageReads().map((request) => request.search), ['']);
  }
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

test('Check again answered by an older relay that checked another branch says so, not what it found there', async () => {
  for (const result of ['ok', 'not_on_target']) {
    clear();
    checkAnswer = { ok: true, result, applied: false, otherBranch: true };
    click('[data-page-action="check-again"]');
    await wait(80);
    const toast = document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
    assert.match(toast, /runs an older OAR and did not check this slice's branch\. Nothing was stored\./, result);
    assert.doesNotMatch(toast, /target branch\./, result);
  }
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
  sliceAction(tEn('project.sliceMenu.reopen'));
  const dialog = reopenDialog();
  assert.ok(dialog, 'the dialog is open');
  assert.equal(dialog.open || dialog.hasAttribute('open'), true);
  return dialog;
}
const submitReopen = (dialog) => dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

test('Reopen: in the slice\'s "…" menu; a dialog asks back to which state and why; Cancel sends nothing and gives focus back to the "…"', async () => {
  assert.deepEqual(sliceMenuLabels(), [tEn('project.sliceMenu.edit'), tEn('project.sliceMenu.reopen')]);
  const dialog = await openReopen();
  assert.equal(document.querySelectorAll('dialog.project-reopen-dialog').length, 1);
  assert.equal(dialog.querySelector('#project-reopen-title').textContent, 'Reopen s1');
  sliceAction(tEn('project.sliceMenu.reopen'));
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
  assert.equal(ui.reopenToldText([]), tEn('project.reopen.toldNone'));
  assert.equal(ui.reopenToldText(undefined), tEn('project.reopen.toldNone'));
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
const hasMove = () => sliceMenuLabels().includes(tEn('project.sliceMenu.move'));
const BEDS = { id: 'mil_b', key: 'beds', title: 'Raised beds', state: 'open', version: 5, progress: { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' }, slices: [
  { id: 'slc_t1', key: 't1', title: 'Frame', state: 'planned', version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: null },
] };
const SHED = { id: 'mil_p', key: 'shed', title: 'Shed', state: 'parked', version: 2, progress: { verified: 0, total: 0, dropped: 0, label: '0 of 0 verified' }, slices: [] };
const SHUT = { id: 'mil_c', key: 'shut', title: tEn('project.mark.done'), state: 'closed', version: 9, progress: { verified: 0, total: 0, dropped: 0, label: '0 of 0 verified' }, slices: [] };
async function withTargets() {
  moreMilestones = [BEDS, SHED, SHUT];
  click('[data-page-action="refresh"]');
  await wait(50);
}
async function openMove() {
  await wait(DEBOUNCE);
  clear();
  sliceAction(tEn('project.sliceMenu.move'));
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
  sliceAction(tEn('project.sliceMenu.move'));
  assert.equal(document.querySelectorAll('dialog.project-move-dialog').length, 1, 'one at a time');
  const options = (name) => [...dialog.querySelectorAll(`select[name="${name}"] option`)].map((option) => option.textContent);
  assert.deepEqual(options('milestone'), ['Raised beds', 'Shed (parked: counts nowhere)']);
  assert.deepEqual(options('after'), [tEn('project.move.atEnd'), 'After t1']);
  pick(dialog, 'milestone', 'mil_p');
  assert.deepEqual(options('after'), [tEn('project.move.atEnd')], 'the places follow the milestone');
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
  // The relay's word of the move reloads the page once more: the row drawn anew keeps the focus.
  ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
  await wait(DEBOUNCE);
  const redrawn = host.querySelector('[data-slice-id="slc_s1"]');
  assert.notEqual(redrawn, row, 'the reload drew the row anew');
  assert.equal(document.activeElement, redrawn, 'the row drawn anew has the focus');
  // So does the slice's "…" through a repaint.
  redrawn.querySelector('[data-page-action="slice-menu"]').focus();
  repaint();
  assert.equal(document.activeElement, host.querySelector('[data-slice-id="slc_s1"] [data-page-action="slice-menu"]'));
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

test('📈 reads this relay\'s page with its usage (?usage=1) only when it opens; a refusal says so in the modal, and the page stays', async () => {
  const usageDialog = () => document.querySelector('body > dialog.project-usage-dialog');
  const open = async () => {
    requests.length = 0;
    click('[data-page-action="usage"]');
    await wait(20);
    return usageDialog();
  };
  let dialog = await open();
  assert.deepEqual(pageReads().map((request) => request.search), ['?usage=1']);
  assert.equal(dialog.querySelector('[data-usage-tab="totals"]').textContent, tEn('projects.usage.inAll'));
  dialog.querySelector('.project-usage-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(usageDialog(), null);
  assert.equal(document.activeElement, host.querySelector('[data-page-action="usage"]'), 'focus back on 📈');

  usageRefusal = { status: 403, body: { ok: false, error: 'Usage is not shown to this person.', code: 'FORBIDDEN' } };
  dialog = await open();
  assert.equal(dialog.querySelector('[data-usage-tab]'), null);
  assert.equal(dialog.querySelector('.project-usage-message').textContent, 'Usage is not shown to this person.');
  dialog.querySelector('.project-usage-close').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  usageRefusal = null;
  assert.ok(host.querySelector(':scope > .project-page'), 'the page stays');
});

test('Back, Add milestone, the funnel, 📈 and 🔄 stay pinned at the top; an edge once the page has scrolled under them, kept through a reload', async () => {
  const toolbar = () => host.querySelector(':scope > .project-page > .project-page-toolbar');
  assert.deepEqual([...toolbar().querySelectorAll('button')].map((node) => node.dataset.pageAction), ['back', 'add-milestone', 'page-filter', 'usage', 'refresh'], 'no ⚙ where the project has no settings here');
  assert.equal(host.querySelector('.project-page .project-settings'), null, 'no settings fold on the page');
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
      assert.match(host.textContent, new RegExp(escapeRe(tEn('project.page.notHere'))), id);
      ui.closeProjectPage();
    }
    clear();
    const gone = await ui.openProjectPage('p-gone', { repaint });
    assert.deepEqual([gone.ok, gone.code], [false, 'PROJECT_NOT_FOUND']);
    assert.deepEqual(requests.map((request) => request.path), ['/api/projects/p-gone']);
    assert.match(host.textContent, new RegExp(escapeRe(tEn('project.page.notHere'))));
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

// ─── Fold all in a milestone's head ─────────────────────────────────────────

const FOLD_ALL = '[data-page-action="milestone-fold-all"][data-milestone-id="mil_1"]';
const foldAll = () => host.querySelector(FOLD_ALL);
const slicesShown = () => [...host.querySelectorAll('button.project-slice-head[data-slice-fold]')]
  .map((head) => [head.dataset.sliceFold, head.getAttribute('aria-expanded'), head.closest('.project-slice').querySelector(':scope > .project-slice-body').hidden]);
const foldAllSays = () => [foldAll().getAttribute('aria-expanded'), foldAll().title];

test('Fold all: unfolds every slice of its milestone while all are folded, folds them all while one is unfolded, one write per click and no request; a slice\'s own click turns its words; a re-render and a later visit keep it', async () => {
  window.localStorage.clear();
  moreSlices = [{ id: 'slc_s2', key: 's2', title: 'Rake', state: 'verified', version: 1, commitCheck: 'ok', claimed: null, awaitingOwner: false, verified: { commit: 'def5678', note: '', check: { result: 'ok' } } }];
  const proto = Object.getPrototypeOf(window.localStorage);
  const saved = { setItem: proto.setItem, removeItem: proto.removeItem };
  const writes = [];
  try {
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(slicesShown(), [['slc_s1', 'false', true], ['slc_s2', 'false', true]]);
    assert.deepEqual(foldAllSays(), ['false', tEn('project.milestone.unfoldAll')]);
    proto.setItem = function setItem(key, value) { writes.push(key); return saved.setItem.call(this, key, value); };
    proto.removeItem = function removeItem(key) { writes.push(key); return saved.removeItem.call(this, key); };
    clear();

    click(FOLD_ALL);
    assert.deepEqual(slicesShown(), [['slc_s1', 'true', false], ['slc_s2', 'true', false]]);
    assert.deepEqual(foldAllSays(), ['true', tEn('project.milestone.foldAll')]);
    assert.deepEqual(writes, [foldKey('prj_walnut')], 'one write for both');
    assert.deepEqual(JSON.parse(window.localStorage.getItem(foldKey('prj_walnut'))).open, ['slc_s1', 'slc_s2']);
    assert.deepEqual(requests, [], 'nothing sent to the relay');

    click('button.project-slice-head[data-slice-fold="slc_s1"]');
    assert.deepEqual(foldAllSays(), ['true', tEn('project.milestone.foldAll')], 'one still unfolded');
    click('button.project-slice-head[data-slice-fold="slc_s2"]');
    assert.deepEqual(foldAllSays(), ['false', tEn('project.milestone.unfoldAll')], 'all folded by hand');
    click('button.project-slice-head[data-slice-fold="slc_s1"]');
    assert.deepEqual(foldAllSays(), ['true', tEn('project.milestone.foldAll')]);

    writes.length = 0;
    click(FOLD_ALL);
    assert.deepEqual(slicesShown(), [['slc_s1', 'false', true], ['slc_s2', 'false', true]], 'one unfolded: all fold');
    assert.deepEqual(writes, [foldKey('prj_walnut')]);
    assert.equal(window.localStorage.getItem(foldKey('prj_walnut')), null, 'all folded: nothing kept');

    click(FOLD_ALL);
    repaint();
    assert.deepEqual(slicesShown(), [['slc_s1', 'true', false], ['slc_s2', 'true', false]], 'a re-render keeps it');
    assert.deepEqual(foldAllSays(), ['true', tEn('project.milestone.foldAll')]);
    ui.closeProjectPage();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(slicesShown(), [['slc_s1', 'true', false], ['slc_s2', 'true', false]], 'a later visit keeps it');
    assert.deepEqual(foldAllSays(), ['true', tEn('project.milestone.foldAll')]);
    assert.deepEqual(requests.filter((request) => request.method !== 'GET'), [], 'still nothing posted');
    ui.closeProjectPage();
  } finally {
    Object.assign(proto, saved);
    moreSlices = [];
    window.localStorage.clear();
  }
});

test('Fold all: a button in the tab order, named for its milestone, that keeps the focus through a repaint', async () => {
  window.localStorage.clear();
  await ui.openProjectPage('prj_walnut', { repaint });
  assert.equal(foldAll().tagName, 'BUTTON');
  assert.equal(foldAll().getAttribute('tabindex'), null);
  assert.equal(foldAll().getAttribute('aria-label'), 'Milestone Beds: unfold all slices');
  assert.equal(foldAll().getAttribute('aria-controls'), sliceBody().id);
  foldAll().focus();
  click(FOLD_ALL);
  assert.equal(foldAll().getAttribute('aria-label'), 'Milestone Beds: fold all slices');
  repaint();
  assert.equal(document.activeElement, foldAll(), 'the focus stays on it');
  ui.closeProjectPage();
  window.localStorage.clear();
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

// ─── The page funnel ─────────────────────────────────────────────────────────

const { HIDE_FINISHED_PREFIX } = await import('./project-page-view.mjs');
const hideKey = (projectId, relayId = SELF) => `${HIDE_FINISHED_PREFIX}${relayId}.${projectId}`;
const shownIds = () => Object.keys(milestonesOpen());
const funnel = () => host.querySelector(':scope > .project-page .project-page-toolbar [data-page-action="page-filter"]');
const popover = () => host.querySelector(':scope > .project-filter-popover');
const searchField = () => popover()?.querySelector('.project-filter-search') || null;
const openFunnel = () => funnel().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const funnelCount = () => funnel().querySelector('.project-funnel-count')?.textContent || '';
const checkedMode = () => popover().querySelector('.project-filter-option > input:checked')?.value || '';
function choose(mode) {
  const input = popover().querySelector(`.project-filter-option > input[value="${mode}"]`);
  input.checked = true;
  input.dispatchEvent(new window.Event('change', { bubbles: true }));
}
function typeSearch(text) {
  const field = searchField();
  field.value = text;
  field.setSelectionRange(text.length, text.length);
  field.dispatchEvent(new window.Event('input', { bubbles: true }));
}
const pressKey = (node, key) => node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
const press = (node) => node.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }));
// Closed, its verified slice reopenable; and an open one with every slice verified.
const MIL_DONE = { id: 'mil_done', key: 'm0', title: 'Fence', state: 'closed', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [
  { id: 'slc_f1', key: 'f1', title: 'Posts', state: 'verified', version: 2, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: { commit: 'fed4321', note: '', check: { result: 'ok' } } },
] };
const MIL_ALL_VERIFIED = { id: 'mil_ok', key: 'm9', title: 'Gate', state: 'open', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [
  { id: 'slc_g1', key: 'g1', title: 'Hinge', state: 'verified', version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: { commit: 'aaa1111', note: '', check: { result: 'ok' } } },
] };

test('page funnel: All by default; its popover opens beside the page with the focus in its search; Unfinished leaves out the closed milestone, lights the funnel with the count, and is kept per relay and project through a reload and a fresh page; All again drops the entry', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_DONE, MIL_ALL_VERIFIED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok'], 'All by default');
    assert.equal(funnel().getAttribute('aria-expanded'), 'false');
    assert.equal(popover(), null);
    assert.equal(host.querySelector('.project-page-head button.project-page-hide-finished'), null, 'no Hide finished in the head');
    clear();

    openFunnel();
    assert.ok(popover(), 'open, beside the page in the transcript');
    assert.equal(popover().previousElementSibling, host.querySelector(':scope > .project-page'));
    assert.equal(funnel().getAttribute('aria-expanded'), 'true');
    assert.equal(document.activeElement, searchField(), 'the focus is in its search');
    assert.equal(checkedMode(), 'all');
    assert.deepEqual([...popover().querySelectorAll('.project-filter-option-count')].map((node) => node.textContent), ['3', '2', '1']);

    const shown = popover();
    choose('unfinished');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'the closed one goes; the open one with every slice verified stays');
    assert.equal(popover(), shown, 'the popover stays as it is');
    assert.equal(checkedMode(), 'unfinished');
    assert.equal(funnel().classList.contains('is-filtered'), true);
    assert.equal(funnelCount(), '1');
    assert.equal(funnel().getAttribute('aria-expanded'), 'true', 'the redrawn funnel says it is open');
    assert.equal(JSON.parse(window.localStorage.getItem(hideKey('prj_walnut'))).mode, 'unfinished');
    assert.deepEqual(requests, [], 'view only: nothing is sent');

    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'a reload keeps it');
    assert.equal(popover(), shown, 'and the popover');
    pressKey(searchField(), 'Escape');
    assert.equal(popover(), null, 'Esc closes it');
    assert.equal(document.activeElement, funnel(), 'the focus goes back to the funnel');
    assert.equal(funnel().getAttribute('aria-expanded'), 'false');
    assert.equal(funnelCount(), '1', 'still filtered once closed');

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
    openFunnel();
    choose('finished');
    assert.deepEqual(shownIds(), ['mil_done']);
    choose('all');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok']);
    assert.equal(funnel().classList.contains('is-filtered'), false);
    assert.equal(window.localStorage.getItem(hideKey('prj_walnut')), null, 'All: the entry goes');
    ui.closeProjectPage();
    assert.equal(popover(), null, 'closing the page closes the popover');
  } finally {
    moreMilestones = [];
    pageRelay = SELF;
    window.localStorage.clear();
  }
});

test('page funnel: a second click on the funnel closes the popover; a press outside closes it and gives the focus back; a press inside or on the funnel does not', async () => {
  window.localStorage.clear();
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    openFunnel();
    press(searchField());
    press(popover().querySelector('.project-filter-option > input'));
    assert.ok(popover(), 'a press inside keeps it');
    press(funnel());
    assert.ok(popover(), 'a press on the funnel leaves it to the click');
    openFunnel();
    assert.equal(popover(), null, 'the funnel\'s second click closes it');
    assert.equal(document.activeElement, funnel());

    openFunnel();
    press(host.querySelector('.project-page-name'));
    assert.equal(popover(), null, 'a press outside closes it');
    assert.equal(document.activeElement, funnel());
    assert.equal(funnel().getAttribute('aria-expanded'), 'false');
    ui.closeProjectPage();
  } finally {
    window.localStorage.clear();
  }
});

test('page search: filters as it is typed and opens what it finds; a repaint and a reload keep its value, focus and caret; cleared, the folds are back as they were; never kept, and gone with another project', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_DONE, MIL_ALL_VERIFIED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_done: false, mil_ok: false });
    openFunnel();
    typeSearch('hin');
    assert.deepEqual(milestonesOpen(), { mil_ok: true }, 'only the milestone of the slice found, open');
    assert.equal(funnel().classList.contains('is-filtered'), true);
    assert.equal(funnelCount(), '2');

    const field = searchField();
    field.setSelectionRange(1, 1);
    repaint();
    assert.equal(searchField(), field, 'the same field');
    assert.deepEqual([field.value, field.selectionStart, document.activeElement === field], ['hin', 1, true]);
    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual([searchField().value, searchField().selectionStart, document.activeElement === field], ['hin', 1, true], 'a reload keeps it');
    assert.deepEqual(milestonesOpen(), { mil_ok: true });

    // Closed by hand during the search: so through its repaints.
    clickMilestone('mil_ok');
    host.querySelector('.project-milestone-fold[data-milestone-id="mil_ok"]').open = false;
    repaint();
    assert.deepEqual(milestonesOpen(), { mil_ok: false });

    typeSearch('');
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_done: false, mil_ok: false }, 'as before the search');
    assert.equal(funnel().classList.contains('is-filtered'), false);
    assert.ok(Object.keys(window.localStorage).every((key) => !String(window.localStorage.getItem(key)).includes('hin')), 'the search is not kept');

    typeSearch('beds');
    assert.deepEqual(shownIds(), ['mil_1']);
    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok'], 'a new visit starts without it');
    openFunnel();
    assert.equal(searchField().value, '');
    typeSearch('beds');
    await ui.openProjectPage('prj_other', { repaint });
    assert.equal(popover(), null, 'another project closes the popover');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok'], 'and clears the search');
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('page funnel: a Hide finished that was on reads as Unfinished; the Inbox\'s Reopen of a slice in a milestone it leaves out shows that milestone anyway, open, uncounted; choosing again hides it', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_DONE, MIL_ALL_VERIFIED];
  try {
    window.localStorage.setItem(hideKey('prj_walnut'), JSON.stringify({ on: true, at: 1 }));
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'the old choice is kept');
    assert.equal(ui.revealProjectPageSlice('slc_g1'), false, 'a slice in a shown milestone: nothing to show');
    clear();
    assert.equal(ui.openSliceReopen('slc_f1'), true);
    assert.ok(reopenDialog(), 'its dialog is open');
    assert.deepEqual(milestonesOpen(), { mil_1: true, mil_done: true, mil_ok: false }, 'shown anyway, and open');
    assert.equal(funnelCount(), '', 'not counted');
    assert.equal(funnel().classList.contains('is-filtered'), true);
    assert.deepEqual(requests, [], 'opening it sends nothing');
    reopenDialog().querySelector('.project-reopen-cancel').click();
    await wait(20);
    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok'], 'a reload keeps it shown');

    openFunnel();
    choose('all');
    choose('unfinished');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_ok'], 'chosen again: hidden by the rule');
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

test('page search: the Inbox\'s Reopen of a slice the search leaves out clears the search', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_DONE, MIL_ALL_VERIFIED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    openFunnel();
    typeSearch('hinge');
    assert.deepEqual(shownIds(), ['mil_ok']);
    assert.equal(ui.openSliceReopen('slc_s1'), true);
    assert.ok(reopenDialog());
    assert.equal(searchField().value, '', 'the field is cleared too');
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done', 'mil_ok']);
    assert.equal(milestonesOpen().mil_1, true);
    assert.equal(funnel().classList.contains('is-filtered'), false);
    reopenDialog().querySelector('.project-reopen-cancel').click();
    await wait(20);
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('page funnel in a browser that keeps nothing: the choice still filters, through a re-render', async () => {
  const proto = Object.getPrototypeOf(window.localStorage);
  const saved = { getItem: proto.getItem, setItem: proto.setItem, removeItem: proto.removeItem };
  const refuse = () => { throw new window.DOMException('quota', 'QuotaExceededError'); };
  moreMilestones = [MIL_DONE];
  try {
    Object.assign(proto, { getItem: refuse, setItem: refuse, removeItem: refuse });
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(shownIds(), ['mil_1', 'mil_done']);
    openFunnel();
    choose('unfinished');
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
    assert.equal(sinceText(), tEn('project.changes.nothingNew'));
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
    assert.equal(sinceText(), tEn('project.changes.nothingNew'));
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
    assert.equal(sinceText(), tEn('project.changes.nothingNew'));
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

// ─── A milestone's funnel ────────────────────────────────────────────────────

const { SLICE_STATES_PREFIX, MILESTONE_FILTER_POPOVER_ID } = await import('./project-page-view.mjs');
const statesKey = (projectId, relayId = SELF) => `${SLICE_STATES_PREFIX}${relayId}.${projectId}`;
const milestoneFunnel = (id) => host.querySelector(`:scope > .project-page [data-page-action="milestone-filter"][data-milestone-id="${id}"]`);
const milestonePopover = () => host.querySelector(`:scope > #${MILESTONE_FILTER_POPOVER_ID}`);
const milestoneSearch = () => milestonePopover()?.querySelector('.project-filter-search') || null;
const openMilestoneFunnel = (id) => milestoneFunnel(id).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const sliceIdsIn = (id) => [...host.querySelectorAll(`.project-milestone-fold[data-milestone-id="${id}"] .project-slice[data-slice-id]`)].map((row) => row.dataset.sliceId);
const milestoneCount = (id) => milestoneFunnel(id).querySelector('.project-funnel-count')?.textContent || '';
function chooseStates(states) {
  for (const input of milestonePopover().querySelectorAll('input[name="project-milestone-filter-state"]')) {
    const checked = states.includes(input.value);
    if (input.checked === checked) continue;
    input.checked = checked;
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  }
}
function typeMilestoneSearch(text) {
  const field = milestoneSearch();
  field.value = text;
  field.setSelectionRange(text.length, text.length);
  field.dispatchEvent(new window.Event('input', { bubbles: true }));
}
const milestoneAction = (action) => milestonePopover().querySelector(`[data-filter-action="${action}"]`).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
// An open milestone with a slice in each of four states, one claimed by a session here; and an empty one.
const MIL_MIXED = { id: 'mil_mix', key: 'm5', title: 'Orchard', state: 'open', progress: { verified: 1, total: 4, dropped: 0, label: '1 of 4 verified' }, slices: [
  { id: 'slc_o1', key: 'o1', title: 'Plant', state: 'planned', version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false },
  { id: 'slc_o2', key: 'o2', title: 'Water', state: 'in_progress', version: 2, commitCheck: 'none', claimed: { conversationId: 'c-rain', local: true, title: 'Rain' }, awaitingOwner: false },
  { id: 'slc_o3', key: 'o3', title: 'Prune', state: 'implemented', version: 3, commitCheck: 'none', claimed: null, awaitingOwner: false },
  { id: 'slc_o4', key: 'o4', title: 'Pick', state: 'verified', version: 4, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: { commit: 'bbb2222', note: '', check: { result: 'ok' } } },
] };
const MIL_EMPTY = { id: 'mil_empty', key: 'm6', title: 'Shed', state: 'open', progress: { verified: 0, total: 0, dropped: 0, label: '0 of 0 verified' }, slices: [] };

// Every state but Verified, as a milestone funnel keeps it; and a closed milestone with a verified slice.
const NO_VERIFIED = ['dropped', 'implemented', 'in_progress', 'planned', 'ready'];
const MIL_SHUT = { id: 'mil_shut', key: 'm7', title: 'Barn', state: 'closed', progress: { verified: 1, total: 1, dropped: 0, label: '1 of 1 verified' }, slices: [
  { id: 'slc_b1', key: 'b1', title: 'Roof', state: 'verified', version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, verified: { commit: 'ccc3333', note: '', check: { result: 'ok' } } },
] };
async function keptFunnelsAfterLoad() {
  window.localStorage.clear();
  window.localStorage.setItem(statesKey('prj_walnut'), JSON.stringify({ milestones: { mil_mix: NO_VERIFIED, mil_shut: NO_VERIFIED }, at: 5 }));
  moreMilestones = [MIL_MIXED, MIL_SHUT];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    return JSON.parse(window.localStorage.getItem(statesKey('prj_walnut')) || 'null')?.milestones || {};
  } finally {
    ui.closeProjectPage();
    moreMilestones = [];
    window.localStorage.clear();
  }
}

test('milestone funnel: a kept Verified-off funnel of a closed milestone (no funnel to reach) is gone once the page loads', async () => {
  assert.equal(Object.hasOwn(await keptFunnelsAfterLoad(), 'mil_shut'), false);
});

test('milestone funnel: a kept Verified-off funnel of an open milestone in view stays when the page loads', async () => {
  assert.deepEqual(Object.keys(await keptFunnelsAfterLoad()), ['mil_mix']);
});

test('milestone funnel: only on a milestone with slices; its popover opens beside the page with the focus in its search and the six states with counts; Esc, a second click and a press outside close it and give the focus back; one popover at a time', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_MIXED, MIL_EMPTY];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.ok(milestoneFunnel('mil_mix'));
    assert.equal(milestoneFunnel('mil_empty'), null, 'no slices: no funnel');
    assert.equal(milestoneFunnel('mil_mix').getAttribute('aria-expanded'), 'false');
    clear();

    openMilestoneFunnel('mil_mix');
    assert.ok(milestonePopover(), 'open, beside the page in the transcript');
    assert.equal(milestoneFunnel('mil_mix').getAttribute('aria-expanded'), 'true');
    assert.equal(document.activeElement, milestoneSearch(), 'the focus is in its search');
    assert.deepEqual([...milestonePopover().querySelectorAll('input[name="project-milestone-filter-state"]')].map((input) => [input.value, input.checked]),
      [['planned', true], ['ready', true], ['in_progress', true], ['implemented', true], ['verified', true], ['dropped', true]]);
    assert.deepEqual([...milestonePopover().querySelectorAll('.project-filter-option-count')].map((node) => node.textContent), ['1', '0', '1', '1', '1', '0']);
    assert.deepEqual([...milestonePopover().querySelectorAll('[data-filter-action]')].map((node) => node.textContent), [tEn('project.filter.all'), tEn('project.filter.none')]);
    press(milestoneSearch());
    assert.ok(milestonePopover(), 'a press inside keeps it');
    pressKey(milestoneSearch(), 'Escape');
    assert.equal(milestonePopover(), null, 'Esc closes it');
    assert.equal(document.activeElement, milestoneFunnel('mil_mix'), 'the focus goes back to its funnel');
    assert.equal(milestoneFunnel('mil_mix').getAttribute('aria-expanded'), 'false');

    openMilestoneFunnel('mil_mix');
    press(milestoneFunnel('mil_mix'));
    assert.ok(milestonePopover(), 'a press on the funnel leaves it to the click');
    openMilestoneFunnel('mil_mix');
    assert.equal(milestonePopover(), null, 'the funnel\'s second click closes it');
    assert.equal(document.activeElement, milestoneFunnel('mil_mix'));

    openMilestoneFunnel('mil_mix');
    press(host.querySelector('.project-page-name'));
    assert.equal(milestonePopover(), null, 'a press outside closes it');
    assert.equal(document.activeElement, milestoneFunnel('mil_mix'));

    openMilestoneFunnel('mil_mix');
    openFunnel();
    assert.equal(milestonePopover(), null, 'the page funnel closes it');
    assert.ok(popover(), 'and opens its own');
    openMilestoneFunnel('mil_mix');
    assert.equal(host.querySelectorAll(':scope > .project-filter-popover').length, 1, 'one at a time');
    assert.ok(milestonePopover());
    assert.deepEqual(requests, [], 'view only: nothing is sent');
    ui.closeProjectPage();
    assert.equal(milestonePopover(), null, 'closing the page closes it');
  } finally {
    ui.closeProjectPage();
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('milestone funnel: its popover sits under the funnel, right edges level, but never runs off the left of a narrow or zoomed screen', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_MIXED];
  const innerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  try {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 412 });
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    milestoneFunnel('mil_mix').getBoundingClientRect = () => ({ left: 300, top: 200, right: 352, bottom: 230, width: 52, height: 30 });
    openMilestoneFunnel('mil_mix');
    const place = (width) => {
      milestonePopover().getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: 300, width, height: 300 });
      window.dispatchEvent(new window.Event('resize'));
      return milestonePopover().style.right;
    };
    assert.equal(milestonePopover().style.top, '234px');
    assert.equal(place(280), '60px', 'room enough: its right edge at the funnel\'s');
    assert.equal(place(380), '24px', 'wider: moved right so its left edge stays 8 px in');
    assert.equal(place(396), '8px', 'as wide as the screen allows: 8 px from either side');
  } finally {
    ui.closeProjectPage();
    if (innerWidth) Object.defineProperty(window, 'innerWidth', innerWidth);
    else delete window.innerWidth;
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('milestone funnel: the states chosen filter its slices, light the funnel, leave its progress, and are kept per relay, project and milestone through a reload and a fresh page; None says no slice matches; All drops the entry', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_MIXED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o2', 'slc_o3', 'slc_o4']);
    const progress = host.querySelector('.project-milestone-fold[data-milestone-id="mil_mix"] .project-milestone-progress').textContent;
    openMilestoneFunnel('mil_mix');
    const shown = milestonePopover();
    chooseStates(['in_progress', 'implemented']);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o2', 'slc_o3']);
    assert.equal(milestonePopover(), shown, 'the popover stays as it is');
    assert.equal(milestoneFunnel('mil_mix').classList.contains('is-filtered'), true);
    assert.equal(milestoneCount('mil_mix'), '2', 'the slices left out');
    assert.equal(milestoneFunnel('mil_mix').getAttribute('aria-expanded'), 'true', 'the redrawn funnel says it is open');
    assert.equal(host.querySelector('.project-milestone-fold[data-milestone-id="mil_mix"] .project-milestone-progress').textContent, progress, 'its progress counts every slice');
    assert.deepEqual(sliceIdsIn('mil_1'), ['slc_s1'], 'another milestone: its own');
    assert.deepEqual(JSON.parse(window.localStorage.getItem(statesKey('prj_walnut'))).milestones, { mil_mix: ['in_progress', 'implemented'] });

    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o2', 'slc_o3'], 'a reload keeps it');
    assert.equal(milestonePopover(), shown, 'and the popover');
    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o2', 'slc_o3'], 'a fresh page keeps it');
    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_other', { repaint });
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o2', 'slc_o3', 'slc_o4'], 'another project: its own choice');
    ui.closeProjectPage();
    pageRelay = 'instance-elsewhere';
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o2', 'slc_o3', 'slc_o4'], 'another relay: its own choice');
    ui.closeProjectPage();
    pageRelay = SELF;

    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    openMilestoneFunnel('mil_mix');
    milestoneAction('none');
    assert.deepEqual(sliceIdsIn('mil_mix'), []);
    assert.equal(host.querySelector('.project-milestone-fold[data-milestone-id="mil_mix"] .project-milestone-no-match')?.textContent, tEn('project.slices.noMatch'));
    assert.equal(milestoneCount('mil_mix'), '4');
    milestoneAction('all');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o2', 'slc_o3', 'slc_o4']);
    assert.equal(host.querySelector('.project-milestone-no-match'), null);
    assert.equal(milestoneFunnel('mil_mix').classList.contains('is-filtered'), false);
    assert.equal(window.localStorage.getItem(statesKey('prj_walnut')), null, 'All: the entry goes');
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    moreMilestones = [];
    pageRelay = SELF;
    window.localStorage.clear();
  }
});

test('milestone funnel: its search finds by key, title or owner, keeps its value, focus and caret through a repaint and a reload, works with the states and the page search, and is never kept', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_MIXED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    openMilestoneFunnel('mil_mix');
    typeMilestoneSearch('rain');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o2'], 'by its owner');
    typeMilestoneSearch('o3');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o3'], 'by its key');
    typeMilestoneSearch('pi');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o4'], 'by its title');
    assert.equal(milestoneCount('mil_mix'), '3');

    const field = milestoneSearch();
    field.setSelectionRange(1, 1);
    repaint();
    assert.equal(milestoneSearch(), field, 'the same field');
    assert.deepEqual([field.value, field.selectionStart, document.activeElement === field], ['pi', 1, true]);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o4'], 'a repaint keeps it');
    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual([milestoneSearch().value, document.activeElement === field], ['pi', true], 'a reload keeps it');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o4']);

    typeMilestoneSearch('p');
    chooseStates(['planned', 'implemented']);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o3'], 'the search and the states both apply');
    assert.ok(Object.keys(window.localStorage).every((key) => !String(window.localStorage.getItem(key)).includes('"p"')), 'the search is not kept');

    openFunnel();
    typeSearch('o1');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1'], 'the page search applies too');
    typeSearch('');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o3']);

    ui.closeProjectPage();
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o3'], 'a new visit keeps the states, not the search');
    openMilestoneFunnel('mil_mix');
    assert.equal(milestoneSearch().value, '');
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('the strip beside a head: a press on it that misses its buttons folds nothing; a press on the title still does', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_MIXED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    const fold = () => host.querySelector('.project-milestone-fold[data-milestone-id="mil_mix"]');
    const strip = () => fold().parentElement.querySelector(':scope > .project-milestone-tools');
    assert.equal(fold().open, false);
    assert.ok(strip(), 'its funnel and menu in a strip');
    assert.equal(fold().contains(strip()), false, 'outside the summary');
    strip().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(fold().open, false, 'the strip folds nothing');
    clickMilestone('mil_mix');
    assert.equal(fold().open, true, 'the title does');

    const head = () => host.querySelector('button.project-slice-head[data-slice-fold="slc_o4"]');
    const sliceStrip = () => head().parentElement.querySelector(':scope > .project-slice-tools');
    assert.ok(sliceStrip(), 'the slice has its menu in a strip');
    assert.equal(head().contains(sliceStrip()), false, 'outside its head');
    assert.equal(head().getAttribute('aria-expanded'), 'false');
    sliceStrip().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(head().getAttribute('aria-expanded'), 'false', 'the strip unfolds nothing');
    head().dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(head().getAttribute('aria-expanded'), 'true', 'the title does');
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('milestone funnel: the Inbox\'s link to a slice it leaves out shows that slice anyway, uncounted; choosing again hides it', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_MIXED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    openMilestoneFunnel('mil_mix');
    chooseStates(['verified']);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o4']);
    assert.equal(ui.revealProjectPageSlice('slc_o4'), false, 'a slice shown: nothing to show');
    assert.equal(ui.revealProjectPageSlice('o2'), true, 'by its key');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o2', 'slc_o4'], 'shown anyway');
    assert.equal(milestoneCount('mil_mix'), '2', 'not counted');
    ui.noteProjectPageChanged({ projectId: 'prj_walnut' });
    await wait(DEBOUNCE);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o2', 'slc_o4'], 'a reload keeps it shown');
    chooseStates(['verified', 'planned']);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o4'], 'chosen again: hidden by the rule');
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    moreMilestones = [];
    window.localStorage.clear();
  }
});

// Drag and drop (project-page-drag.mjs): JSDOM lays nothing out, so the
// milestone's rows get boxes, 36 px tall, one every 40 px from y 100.
const BOX = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
function layOutSlices(milestoneId) {
  host.getBoundingClientRect = () => BOX(0, 0, 600, 4000);
  const list = host.querySelector(`ol.project-slices[data-milestone-id="${milestoneId}"]`);
  const rows = [...list.querySelectorAll(':scope > li.project-slice')];
  list.getBoundingClientRect = () => BOX(20, 100, 560, rows.length * 40);
  rows.forEach((row, i) => { row.getBoundingClientRect = () => BOX(20, 100 + i * 40, 560, 36); });
}
const pointer = (target, type, x, y) => target.dispatchEvent(new window.PointerEvent(type, {
  bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y,
}));
const sliceHeadOf = (id) => host.querySelector(`li[data-slice-id="${id}"] .project-slice-head`);
// o4 (the fourth row, y 220) dropped on the upper half of o1 (y 100).
function dragO4OnO1() {
  layOutSlices('mil_mix');
  pointer(sliceHeadOf('slc_o4'), 'pointerdown', 40, 230);
  pointer(sliceHeadOf('slc_o4'), 'pointermove', 40, 240);
  pointer(document, 'pointermove', 40, 105);
  pointer(document, 'pointerup', 40, 105);
}
const ORDER_PATH = '/api/projects/prj_walnut/milestones/mil_mix/slices/order';

test('drag a slice: the page holds its repaints while the row moves and paints once after the drop, with the new order at once; it sends the full order with the milestone\'s version and reloads; the click of the drop unfolds nothing', async () => {
  window.localStorage.clear();
  moreMilestones = [{ ...MIL_MIXED, version: 7 }];
  const frames = [window.requestAnimationFrame, window.cancelAnimationFrame];
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    assert.equal(host.querySelector('ol.project-slices[data-milestone-id="mil_mix"]').dataset.sliceDrag, 'on');
    const before = host.querySelector('.project-page');
    clear();
    layOutSlices('mil_mix');
    pointer(sliceHeadOf('slc_o4'), 'pointerdown', 40, 230);
    pointer(sliceHeadOf('slc_o4'), 'pointermove', 40, 240);
    repaint();
    assert.equal(host.querySelector('.project-page'), before, 'held: no repaint while the row moves');
    pointer(document, 'pointermove', 40, 105);
    assert.ok(host.querySelector('li[data-slice-id="slc_o1"]').classList.contains('project-drop-before'), 'the line above o1');
    pointer(document, 'pointerup', 40, 105);
    assert.notEqual(host.querySelector('.project-page'), before, 'one repaint after the drop');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o4', 'slc_o1', 'slc_o2', 'slc_o3'], 'the new order at once');
    assert.equal(host.querySelector('.project-drop-before, .project-drop-after, .project-drag-source'), null);

    const head = sliceHeadOf('slc_o4');
    head.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    assert.equal(head.getAttribute('aria-expanded'), 'false', 'the click of the drop unfolds nothing');

    await wait(30);
    assert.deepEqual(requests.map((request) => [request.method, request.path]), [['POST', ORDER_PATH], ['GET', '/api/projects/prj_walnut']]);
    assert.deepEqual(requests[0].body, { version: 7, order: ['slc_o4', 'slc_o1', 'slc_o2', 'slc_o3'] });
    pointer(sliceHeadOf('slc_o4'), 'pointerdown', 40, 230);
    pointer(sliceHeadOf('slc_o4'), 'pointerup', 40, 230);
    sliceHeadOf('slc_o4').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    assert.equal(sliceHeadOf('slc_o4').getAttribute('aria-expanded'), 'true', 'a later click does');
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    [window.requestAnimationFrame, window.cancelAnimationFrame] = frames;
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('drag a milestone under a search: it lands right next to its target, a hidden open one keeps its order, a closed one left out stays put', async () => {
  window.localStorage.clear();
  // Beds, Shed (parked), Raised beds, Done (closed).
  moreMilestones = [SHED, BEDS, SHUT];
  const frames = [window.requestAnimationFrame, window.cancelAnimationFrame];
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    openFunnel();
    choose('unfinished');
    typeSearch('be');
    await wait(DEBOUNCE + 20);
    const folds = () => [...host.querySelectorAll('.project-milestone-fold[data-milestone-id]')];
    assert.deepEqual(folds().map((fold) => fold.dataset.milestoneId), ['mil_1', 'mil_b'], 'Shed left out by the search, Done by Unfinished');
    host.getBoundingClientRect = () => BOX(0, 0, 600, 4000);
    folds().forEach((fold, i) => {
      const row = fold.parentElement.matches('.project-milestone') ? fold.parentElement : fold;
      row.getBoundingClientRect = () => BOX(0, 100 + i * 60, 600, 50);
    });
    const head = host.querySelector('.project-milestone-fold[data-milestone-id="mil_b"] > summary');
    assert.equal(head.dataset.milestoneDrag, 'on');
    clear();
    pointer(head, 'pointerdown', 40, 170);
    pointer(head, 'pointermove', 40, 180);
    pointer(document, 'pointermove', 40, 105);
    pointer(document, 'pointerup', 40, 105);
    await wait(30);
    const sent = requests.find((request) => request.path === '/api/projects/prj_walnut/milestones/order');
    assert.deepEqual(sent?.body.order, ['mil_b', 'mil_1', 'mil_p', 'mil_c']);
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    [window.requestAnimationFrame, window.cancelAnimationFrame] = frames;
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('drag a milestone with the closed ones shown: a closed one is a target like any other', async () => {
  window.localStorage.clear();
  // Beds, Done (closed), Raised beds; the funnel on All.
  moreMilestones = [SHUT, BEDS];
  const frames = [window.requestAnimationFrame, window.cancelAnimationFrame];
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    const folds = () => [...host.querySelectorAll('.project-milestone-fold[data-milestone-id]')];
    assert.deepEqual(folds().map((fold) => fold.dataset.milestoneId), ['mil_1', 'mil_c', 'mil_b']);
    host.getBoundingClientRect = () => BOX(0, 0, 600, 4000);
    folds().forEach((fold, i) => {
      const row = fold.parentElement.matches('.project-milestone') ? fold.parentElement : fold;
      row.getBoundingClientRect = () => BOX(0, 100 + i * 60, 600, 50);
    });
    const head = host.querySelector('.project-milestone-fold[data-milestone-id="mil_b"] > summary');
    clear();
    pointer(head, 'pointerdown', 40, 230);
    pointer(head, 'pointermove', 40, 240);
    pointer(document, 'pointermove', 40, 165);
    pointer(document, 'pointerup', 40, 165);
    await wait(30);
    const sent = requests.find((request) => request.path === '/api/projects/prj_walnut/milestones/order');
    assert.deepEqual(sent?.body.order, ['mil_1', 'mil_b', 'mil_c'], 'right before the closed one');
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    [window.requestAnimationFrame, window.cancelAnimationFrame] = frames;
    moreMilestones = [];
    window.localStorage.clear();
  }
});

test('drag a slice: a 409 says the milestone changed and reloads; another refusal says what it was and reloads; on a filtered list it lands next to its target with the hidden ones in their order', async () => {
  window.localStorage.clear();
  moreMilestones = [{ ...MIL_MIXED, version: 7 }];
  const frames = [window.requestAnimationFrame, window.cancelAnimationFrame];
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  const toast = () => document.getElementById('relay-toast')?.textContent || '';
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    orderRefusal = { status: 409, body: { ok: false, error: 'the milestone changed meanwhile', code: 'PROJECT_CONFLICT' } };
    clear();
    dragO4OnO1();
    await wait(30);
    assert.match(toast(), new RegExp(escapeRe(tEn('project.notice.milestoneChanged'))));
    assert.deepEqual(requests.map((request) => [request.method, request.path]), [['POST', ORDER_PATH], ['GET', '/api/projects/prj_walnut']]);
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o2', 'slc_o3', 'slc_o4'], 'the reload shows the relay\'s order');

    orderRefusal = { status: 400, body: { ok: false, error: 'the milestone is closed', code: 'PROJECT_MILESTONE_CLOSED' } };
    clear();
    dragO4OnO1();
    await wait(30);
    assert.match(toast(), /closed/);
    assert.deepEqual(requests.map((request) => request.method), ['POST', 'GET']);

    orderRefusal = null;
    openMilestoneFunnel('mil_mix');
    // In progress left out: o2 is hidden, o1, o3 and o4 are shown.
    chooseStates(['planned', 'implemented', 'verified']);
    assert.equal(host.querySelector('ol.project-slices[data-milestone-id="mil_mix"]').dataset.sliceDrag, 'on');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1', 'slc_o3', 'slc_o4']);
    clear();
    dragO4OnO1();
    await wait(30);
    assert.deepEqual(requests.map((request) => [request.method, request.path]), [['POST', ORDER_PATH], ['GET', '/api/projects/prj_walnut']]);
    assert.deepEqual(requests[0].body.order, ['slc_o4', 'slc_o1', 'slc_o2', 'slc_o3'], 'o4 right before o1; o2 keeps its place among the hidden');
    assert.doesNotMatch(toast(), /Clear the filter/);
    ui.closeProjectPage();
  } finally {
    ui.closeProjectPage();
    [window.requestAnimationFrame, window.cancelAnimationFrame] = frames;
    orderRefusal = null;
    moreMilestones = [];
    window.localStorage.clear();
  }
});

const rightClick = (node) => {
  const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
  node.dispatchEvent(event);
  return event.defaultPrevented;
};

test('a right click on a funnel that filters shows all again, as All and a cleared search do, and closes its popover; at the default it does nothing; Shift+Delete does the same; the browser menu stays elsewhere', async () => {
  window.localStorage.clear();
  moreMilestones = [MIL_DONE, MIL_MIXED];
  try {
    host.replaceChildren();
    await ui.openProjectPage('prj_walnut', { repaint });
    clear();
    const all = shownIds();
    const slices = ['slc_o1', 'slc_o2', 'slc_o3', 'slc_o4'];
    assert.equal(rightClick(funnel()), true, 'no browser menu on the funnel');
    assert.equal(rightClick(milestoneFunnel('mil_mix')), true, 'nor on a milestone funnel');
    assert.deepEqual([shownIds(), sliceIdsIn('mil_mix'), popover(), milestonePopover()], [all, slices, null, null], 'at the default: nothing opens or changes');
    assert.equal(rightClick(host.querySelector('.project-page-name')), false, 'elsewhere the browser menu stays');

    openFunnel();
    choose('unfinished');
    typeSearch('Orchard');
    assert.equal(funnel().classList.contains('is-filtered'), true);
    assert.notDeepEqual(shownIds(), all);
    assert.equal(rightClick(funnel().querySelector('.project-funnel-count') || funnel()), true, 'on its badge too');
    assert.equal(popover(), null, 'its popover closes');
    assert.deepEqual(shownIds(), all);
    assert.equal(funnel().classList.contains('is-filtered'), false);
    assert.equal(window.localStorage.getItem(hideKey('prj_walnut')), null, 'kept as All keeps it');
    openFunnel();
    assert.deepEqual([checkedMode(), searchField().value], ['all', ''], 'the popover opens at the default');
    pressKey(searchField(), 'Escape');

    openMilestoneFunnel('mil_mix');
    chooseStates(['planned', 'implemented']);
    typeMilestoneSearch('Plant');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o1']);
    assert.equal(rightClick(milestoneFunnel('mil_mix')), true);
    assert.equal(milestonePopover(), null, 'its popover closes');
    assert.deepEqual(sliceIdsIn('mil_mix'), slices);
    assert.equal(milestoneFunnel('mil_mix').classList.contains('is-filtered'), false);
    assert.equal(window.localStorage.getItem(statesKey('prj_walnut')), null, 'kept as All keeps it');

    openMilestoneFunnel('mil_mix');
    chooseStates(['verified']);
    pressKey(milestoneSearch(), 'Escape');
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o4']);
    pressKey(milestoneFunnel('mil_mix'), 'Delete'); // i18n-ignore: a KeyboardEvent key name
    assert.deepEqual(sliceIdsIn('mil_mix'), ['slc_o4'], 'Delete alone does nothing');
    milestoneFunnel('mil_mix').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete', shiftKey: true, bubbles: true, cancelable: true })); // i18n-ignore: a KeyboardEvent key name
    assert.deepEqual(sliceIdsIn('mil_mix'), slices, 'Shift+Delete resets it');
    assert.deepEqual(requests, [], 'view only: nothing is sent');
    ui.closeProjectPage();
  } finally {
    moreMilestones = [];
    window.localStorage.clear();
  }
});
