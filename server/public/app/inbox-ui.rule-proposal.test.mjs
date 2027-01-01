import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// A proposed standing rule's card in the Inbox against the real index.html:
// Add, "Edit and add" and Dismiss post the person's answer; the box being
// edited stays open with what was typed over a re-render; a decided proposal
// refreshes the Inbox.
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
function ruleItem(id, text) {
  return {
    id, kind: 'rule_proposal', status: 'pending', session: { id: 'conv-docs', title: 'Docs pass', startedBy: 'agent' },
    question: 'Add a standing rule to Walnut?', projectId: 'prj_walnut', projectKey: 'walnut', projectName: 'Walnut', text,
    proposedBy: { relayId: 'relay-self', relayName: 'bench-relay', conversationId: 'conv-docs' }, createdAt: minutesAgo(3),
  };
}
let selfItems = [ruleItem('rpr_add', 'Run the tests first.'), ruleItem('rpr_edit', 'Never push.'), ruleItem('rpr_drop', 'Delete the logs.')];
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
const card = (id) => messages.querySelector(`.inbox-rule[data-item-id="${id}"]`);
const settle = async () => { for (let i = 0; i < 5; i += 1) await wait(); };
const notice = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const answerPath = (id) => `/api/projects/prj_walnut/rule-proposals/${id}/answer`;
const decided = (id, decision) => () => {
  selfItems = selfItems.filter((item) => item.id !== id);
  return { status: 200, body: { ok: true, projectId: 'prj_walnut', proposalId: id, decision, version: 5 } };
};

test('the Inbox shows each proposed rule with Add, Edit and add, Dismiss', async () => {
  ui.startInbox();
  await ui.toggleInboxView();
  const add = card('rpr_add');
  assert.ok(add, 'the card is drawn');
  assert.equal(add.querySelector('.inbox-rule-text').textContent, 'Run the tests first.');
  assert.deepEqual([...add.querySelectorAll('.inbox-rule-actions button')].map((node) => node.textContent), [tEn('common.action.add'), tEn('inbox.rule.editAndAdd'), tEn('common.action.dismiss')]);
});

test('Add posts { decision: "add" }; the card is gone and the page says so', async () => {
  answers[answerPath('rpr_add')] = decided('rpr_add', 'add');
  posts.length = 0;
  card('rpr_add').querySelector('.inbox-rule-add').click();
  await settle();
  assert.deepEqual(posts, [{ path: answerPath('rpr_add'), body: { decision: 'add' } }]);
  assert.equal(card('rpr_add'), null);
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.rule.added'))));
});

test('Edit and add opens the box with the rule; what is typed stays open over a re-render; Cancel closes it as it was', async () => {
  card('rpr_edit').querySelector('.inbox-rule-edit-open').click();
  await settle();
  const box = () => card('rpr_edit').querySelector('div.inbox-rule-edit');
  assert.equal(box().hidden, false);
  assert.equal(box().querySelector('textarea').value, 'Never push.');
  const field = box().querySelector('textarea');
  field.value = 'Never force-push to main.';
  field.dispatchEvent(new window.Event('input', { bubbles: true }));
  await ui.refreshInbox();
  await settle();
  assert.equal(box().hidden, false, 'still open after the Inbox was drawn again');
  assert.equal(box().querySelector('textarea').value, 'Never force-push to main.');
  // The counter counts the restored text, not the rule the box was drawn with.
  box().querySelector('textarea').value = 'x'.repeat(1000);
  box().querySelector('textarea').dispatchEvent(new window.Event('input', { bubbles: true }));
  await ui.refreshInbox();
  await settle();
  const count = card('rpr_edit').querySelector('.inbox-rule-count');
  assert.equal(count.textContent, tEn('inbox.rule.count', { count: '1,000', max: '1,000' }));
  assert.equal(count.dataset.band, 'at');
  card('rpr_edit').querySelector('.inbox-rule-edit-cancel').click();
  await settle();
  assert.equal(box().hidden, true);
  assert.equal(box().querySelector('textarea').value, 'Never push.');
  await ui.refreshInbox();
  await settle();
  assert.equal(box().hidden, true, 'a cancelled edit does not come back');
  assert.equal(posts.length, 1, 'nothing was sent');
});

test('Edit and add then Add posts { decision: "edit", text }; an empty box sends nothing', async () => {
  card('rpr_edit').querySelector('.inbox-rule-edit-open').click();
  await settle();
  const field = card('rpr_edit').querySelector('div.inbox-rule-edit textarea');
  field.value = '   ';
  card('rpr_edit').querySelector('.inbox-rule-edit-add').click();
  await settle();
  assert.equal(posts.length, 1);
  assert.match(notice(), new RegExp(escapeRe(tEn('inbox.rule.typeFirst'))));
  answers[answerPath('rpr_edit')] = decided('rpr_edit', 'edit');
  posts.length = 0;
  card('rpr_edit').querySelector('div.inbox-rule-edit textarea').value = ' Never force-push to main. ';
  card('rpr_edit').querySelector('.inbox-rule-edit-add').click();
  await settle();
  assert.deepEqual(posts, [{ path: answerPath('rpr_edit'), body: { decision: 'edit', text: 'Never force-push to main.' } }]);
  assert.equal(card('rpr_edit'), null);
});

test('a proposal decided meanwhile: the refusal shows and the Inbox reloads; then Dismiss posts { decision: "dismiss" }', async () => {
  answers[answerPath('rpr_drop')] = () => ({ status: 409, body: { error: 'This rule proposal was already decided; nothing changed.', code: 'PROJECT_ALREADY_DECIDED' } });
  posts.length = 0;
  const reads = inboxReads;
  card('rpr_drop').querySelector('.inbox-rule-dismiss').click();
  await settle();
  await wait(50);
  assert.match(notice(), /already decided/);
  assert.ok(inboxReads > reads, 'the Inbox was read again');
  answers[answerPath('rpr_drop')] = decided('rpr_drop', 'dismiss');
  card('rpr_drop').querySelector('.inbox-rule-dismiss').click();
  await settle();
  assert.deepEqual(posts.map((post) => post.body), [{ decision: 'dismiss' }, { decision: 'dismiss' }]);
  assert.equal(card('rpr_drop'), null);
});
