import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// A project import's card in the Inbox against the real index.html: Confirm
// and Discard post the decision, the card then says what happened and offers
// to archive the import session; a decided import refreshes the Inbox.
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
window.openConversation = async () => {};
window.renderConvList = () => {};
const projectViews = [];
window.toggleProjectsView = async (options) => { projectViews.push(options); };
let conversationRefreshes = 0;
window.refreshConversations = async () => { conversationRefreshes += 1; };
const confirms = [];
let confirmAnswer = true;
window.confirm = (text) => { confirms.push(text); return confirmAnswer; };

const ZERO = { milestones: 0, slices: 0, verified: 0, implemented: 0, in_progress: 0, ready: 0, planned: 0, dropped: 0 };
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
function importItem(id, key, extra = {}) {
  return {
    id: `project-import:${id}`, kind: 'project_import', projectId: id, key, name: key, conversationId: `conv-${key}`,
    counts: { ...ZERO, milestones: 1, slices: 2, planned: 2 }, proposed: true, createdAt: minutesAgo(5), ...extra,
  };
}
// The relay lists an import until it is decided; items come without a status.
let selfItems = [importItem('prj_walnut', 'walnut'), importItem('prj_pecan', 'pecan'), importItem('prj_hazel', 'hazel')];
const posts = [];
const answers = {};
let inboxLoads = 0;
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET');
  let status = 200;
  let body = {};
  if (url.pathname.endsWith('/api/inbox')) {
    inboxLoads += 1;
    body = { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items: selfItems }] };
  } else if (method === 'POST') {
    posts.push({ path: url.pathname, body: opts.body ? JSON.parse(opts.body) : null });
    const answer = answers[url.pathname];
    if (answer) ({ status, body } = answer());
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./inbox-ui.js');
const messages = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const card = (key) => messages.querySelector(`.inbox-import[data-item-id="project-import:prj_${key}"]`);
const settle = async () => { for (let i = 0; i < 5; i += 1) await wait(); };

test('the Inbox shows a listed import as waiting, with its buttons', async () => {
  ui.startInbox();
  await ui.toggleInboxView();
  const walnut = card('walnut');
  assert.ok(walnut, 'the card is drawn');
  assert.equal(walnut.dataset.status, 'pending');
  assert.equal(walnut.querySelector('.inbox-import-line').textContent, 'Import of walnut: 1 milestone, 2 slices (2 planned)');
  assert.deepEqual([...walnut.querySelectorAll('button')].filter((node) => node.dataset.inboxAction).map((node) => node.textContent),
    [tEn('inbox.import.open'), tEn('inbox.import.openSession'), tEn('common.action.confirm'), tEn('common.action.discard')]);
});

test('Open goes to the draft\'s project page', async () => {
  card('walnut').querySelector('.inbox-import-open').click();
  await settle();
  assert.deepEqual(projectViews.at(-1), { focus: 'prj_walnut' });
});

test('Confirm posts { decision: "confirm" }; the card says the project is active and offers Open and the archive', async () => {
  answers['/api/projects/prj_walnut/import/answer'] = () => {
    selfItems = selfItems.filter((item) => item.projectId !== 'prj_walnut');
    return { status: 200, body: { ok: true, decision: 'confirm', conversationId: 'conv-walnut', title: 'Import walnut' } };
  };
  posts.length = 0;
  card('walnut').querySelector('.inbox-import-confirm').click();
  await settle();
  assert.deepEqual(posts, [{ path: '/api/projects/prj_walnut/import/answer', body: { decision: 'confirm' } }]);
  const walnut = card('walnut');
  assert.ok(walnut, 'kept after the relay stops listing it');
  assert.equal(walnut.querySelector('.inbox-item-outcome').textContent, 'Confirmed: walnut is active.');
  assert.deepEqual([...walnut.querySelectorAll('.inbox-item-actions button')].map((node) => node.textContent), [tEn('inbox.import.open'), tEn('projects.import.archive')]);
});

test('Archive the import session archives it and says so', async () => {
  posts.length = 0;
  card('walnut').querySelector('.inbox-import-archive').click();
  await settle();
  assert.deepEqual(posts.map((post) => post.path), ['/api/conversation/conv-walnut/archive']);
  assert.equal(conversationRefreshes, 1);
  assert.equal(card('walnut').querySelector('.inbox-import-archive'), null);
  assert.equal(card('walnut').querySelector('.inbox-item-note').textContent, tEn('projects.import.archived'));
});

test('Discard asks first: no, and nothing is sent; yes, and the draft is gone', async () => {
  answers['/api/projects/prj_pecan/import/answer'] = () => {
    selfItems = selfItems.filter((item) => item.projectId !== 'prj_pecan');
    return { status: 200, body: { ok: true, decision: 'discard', conversationId: 'conv-pecan', title: 'Import pecan' } };
  };
  posts.length = 0;
  confirmAnswer = false;
  card('pecan').querySelector('.inbox-import-discard').click();
  await settle();
  assert.equal(posts.length, 0);
  assert.equal(confirms.at(-1), tEn('inbox.import.discardConfirm', { key: 'pecan' }));
  confirmAnswer = true;
  card('pecan').querySelector('.inbox-import-discard').click();
  await settle();
  assert.deepEqual(posts, [{ path: '/api/projects/prj_pecan/import/answer', body: { decision: 'discard' } }]);
  const pecan = card('pecan');
  assert.equal(pecan.querySelector('.inbox-item-outcome').textContent, 'Discarded: the draft pecan is deleted.');
  assert.deepEqual([...pecan.querySelectorAll('.inbox-item-actions button')].map((node) => node.textContent), [tEn('projects.import.archive')]);
});

test('already decided: the Inbox loads again and the card stays unanswered here', async () => {
  answers['/api/projects/prj_hazel/import/answer'] = () => {
    selfItems = selfItems.filter((item) => item.projectId !== 'prj_hazel');
    return { status: 409, body: { error: 'It was discarded.', code: 'PROJECT_IMPORT_DECIDED' } };
  };
  posts.length = 0;
  card('hazel').querySelector('.inbox-import-confirm').click();
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(card('hazel'), null, 'the relay no longer lists it and nothing was decided here');
});

test('a turn end of the import session loads the Inbox again: its card goes from working to stopped; another session\'s loads nothing', async () => {
  selfItems = [importItem('prj_almond', 'almond', { proposed: false, state: 'working' })];
  await ui.refreshInbox();
  await settle();
  const note = () => card('almond').querySelector('.inbox-item-note');
  assert.ok(note().classList.contains('inbox-import-working'));
  selfItems = [importItem('prj_almond', 'almond', { proposed: false, state: 'stopped' })];
  const before = inboxLoads;
  assert.equal(ui.noteImportTurnEnded('conv-other'), false);
  assert.equal(ui.noteImportTurnEnded(''), false);
  await wait(500);
  await settle();
  assert.equal(inboxLoads, before, 'no card of that session: nothing loads');
  assert.ok(note().classList.contains('inbox-import-working'));
  assert.equal(ui.noteImportTurnEnded('conv-almond'), true);
  await wait(500);
  await settle();
  assert.equal(inboxLoads, before + 1);
  assert.ok(note().classList.contains('inbox-import-stopped'), 'the card says it stopped, with no reload of the page');
});
