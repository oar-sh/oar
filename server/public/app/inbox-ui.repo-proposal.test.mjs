import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// A proposed repository line's card in the Inbox against the real index.html:
// Confirm, Edit's Confirm and Dismiss post the person's answer with the
// confirmed line the card was drawn with; the fields being edited stay open
// with what was typed over a re-render; a line changed meanwhile refreshes
// the Inbox.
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

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const OLD = { url: 'https://example.com/old.git', branch: 'dev' };
function repoItem(id, url, current = null) {
  return {
    id, kind: 'repo_proposal', status: 'pending', session: { id: 'conv-setup', title: 'Setup pass', startedBy: 'agent' },
    question: 'Use this repository for Walnut?', projectId: 'prj_walnut', projectKey: 'walnut', projectName: 'Walnut',
    url, branch: 'main', current, proposedByText: 'Setup pass',
    proposedBy: { relayId: 'relay-self', relayName: 'bench-relay', conversationId: 'conv-setup' }, createdAt: minutesAgo(3),
  };
}
let selfItems = [
  repoItem('rpo_confirm', 'https://example.com/walnut.git'),
  repoItem('rpo_edit', 'https://example.com/fork.git', OLD),
  repoItem('rpo_drop', 'https://example.com/other.git'),
];
let inboxReads = 0;
const posts = [];
const answers = {};
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET');
  let status = 200;
  let body = {};
  if (url.pathname.endsWith('/api/inbox')) {
    inboxReads += 1;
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
const card = (id) => messages.querySelector(`.inbox-repo[data-item-id="${id}"]`);
const settle = async () => { for (let i = 0; i < 5; i += 1) await wait(); };
const notice = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const answerPath = (id) => `/api/projects/prj_walnut/repo-proposals/${id}/answer`;
const decided = (id, decision) => () => {
  selfItems = selfItems.filter((item) => item.id !== id);
  return { status: 200, body: { ok: true, projectId: 'prj_walnut', proposalId: id, decision, version: 5 } };
};
const field = (id, name) => card(id).querySelector(`.inbox-repo-field[name="${name}"]`);

test('the Inbox shows each proposed repository as text with Confirm, Edit, Dismiss', async () => {
  ui.startInbox();
  await ui.toggleInboxView();
  const one = card('rpo_confirm');
  assert.ok(one, 'the card is drawn');
  assert.equal(one.querySelector('.inbox-repo-url').textContent, 'https://example.com/walnut.git');
  assert.equal(one.querySelector('a'), null);
  assert.deepEqual([...one.querySelectorAll('.inbox-repo-actions button')].map((node) => node.textContent), [tEn('common.action.confirm'), tEn('common.action.edit'), tEn('common.action.dismiss')]);
});

test('Confirm posts { decision: "confirm", current }: the line the card was drawn with; the card is gone and the page says so', async () => {
  answers[answerPath('rpo_confirm')] = decided('rpo_confirm', 'confirm');
  posts.length = 0;
  card('rpo_confirm').querySelector('.inbox-repo-confirm').click();
  await settle();
  assert.deepEqual(posts, [{ path: answerPath('rpo_confirm'), body: { decision: 'confirm', current: null } }]);
  assert.equal(card('rpo_confirm'), null);
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.repo.confirmed'))));
});

test('Edit opens the fields with the line as proposed; what is typed stays open over a re-render; Cancel puts the line back', async () => {
  card('rpo_edit').querySelector('.inbox-repo-edit-open').click();
  await settle();
  const box = () => card('rpo_edit').querySelector('div.inbox-repo-edit');
  assert.equal(box().hidden, false);
  assert.deepEqual([field('rpo_edit', 'url').value, field('rpo_edit', 'branch').value], ['https://example.com/fork.git', 'main']);
  field('rpo_edit', 'branch').value = 'release';
  field('rpo_edit', 'branch').dispatchEvent(new window.Event('input', { bubbles: true }));
  await ui.refreshInbox();
  await settle();
  assert.equal(box().hidden, false, 'still open after the Inbox was drawn again');
  assert.equal(field('rpo_edit', 'branch').value, 'release');
  card('rpo_edit').querySelector('.inbox-repo-edit-cancel').click();
  await settle();
  assert.equal(box().hidden, true);
  assert.equal(field('rpo_edit', 'branch').value, 'main');
  await ui.refreshInbox();
  await settle();
  assert.equal(box().hidden, true, 'a cancelled edit does not come back');
  assert.equal(posts.length, 1, 'nothing was sent');
});

test('Edit then Confirm posts { decision: "edit", url, branch, current }; an empty field sends nothing', async () => {
  card('rpo_edit').querySelector('.inbox-repo-edit-open').click();
  await settle();
  field('rpo_edit', 'branch').value = '  ';
  card('rpo_edit').querySelector('.inbox-repo-edit-confirm').click();
  await settle();
  assert.equal(posts.length, 1);
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.repo.typeFirst'))));
  answers[answerPath('rpo_edit')] = decided('rpo_edit', 'edit');
  posts.length = 0;
  field('rpo_edit', 'url').value = ' https://example.com/walnut.git ';
  field('rpo_edit', 'branch').value = 'release';
  card('rpo_edit').querySelector('.inbox-repo-edit-confirm').click();
  await settle();
  assert.deepEqual(posts, [{ path: answerPath('rpo_edit'), body: { decision: 'edit', current: OLD, url: 'https://example.com/walnut.git', branch: 'release' } }]);
  assert.equal(card('rpo_edit'), null);
});

test('a line changed meanwhile: the refusal shows and the Inbox reloads; then Dismiss posts { decision: "dismiss", current }', async () => {
  answers[answerPath('rpo_drop')] = () => ({ status: 409, body: { error: 'the repository line changed since this proposal was shown; look at it again', code: 'PROJECT_CONFLICT' } });
  posts.length = 0;
  const reads = inboxReads;
  card('rpo_drop').querySelector('.inbox-repo-dismiss').click();
  await settle();
  await wait(50);
  assert.match(notice(), /changed since this proposal was shown/);
  assert.ok(inboxReads > reads, 'the Inbox was read again');
  answers[answerPath('rpo_drop')] = decided('rpo_drop', 'dismiss');
  card('rpo_drop').querySelector('.inbox-repo-dismiss').click();
  await settle();
  assert.deepEqual(posts.map((post) => post.body), [{ decision: 'dismiss', current: null }, { decision: 'dismiss', current: null }]);
  assert.equal(card('rpo_drop'), null);
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.repo.dismissed'))));
});
