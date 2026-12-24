import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The Inbox opened before the page's start is through (startInbox not run
// yet, as while the start still waits on the relay): an ask's "open" still
// opens its session, with 📓 open at that ask.
const bootstrapSource = await readFile(fileURLToPath(new URL('./bootstrap.js', import.meta.url)), 'utf8');
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
globalThis.CSS ??= { escape: (value) => String(value).replace(/["\\]/g, '\\$&') };
window.renderConvList = () => {};

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const SESSION = { id: 'conv-wren', title: 'Wren count', startedBy: 'owner', group: null };
function ask(id) {
  return {
    id, kind: 'ask', status: 'pending', conversationId: SESSION.id, session: SESSION,
    question: `Question ${id}?`, options: ['Yes', 'No'], urgency: 'normal', createdAt: minutesAgo(5), updatedAt: minutesAgo(5),
  };
}
const asks = [ask('w1'), ask('w2')];
globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  let body = {};
  if (url.pathname.endsWith('/api/inbox')) body = { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items: asks }] };
  if (url.pathname.endsWith('/api/relay-asks')) body = { available: true, asks: url.searchParams.get('conversationId') === SESSION.id ? asks : [], pending: 0 };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const store = await import('./store.js');
const panel = await import('./questions-panel-ui.js');
const inbox = await import('./inbox-ui.js');
const opened = [];
window.openConversation = async (id) => {
  opened.push(id);
  store.setCurrentConv(id);
  panel.setQuestionsConversation(id);
};
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('the start sets up 📓 (the Inbox\'s hooks) before it first waits on the relay', () => {
  const start = bootstrapSource.indexOf('async function initApp()');
  const ownPage = bootstrapSource.indexOf('await initSharedConversationReader();', start);
  assert.ok(start >= 0 && ownPage > start);
  const firstWait = bootstrapSource.slice(ownPage).search(/\n[^\n]*\bawait /) + ownPage;
  const panelStart = bootstrapSource.indexOf('initQuestionsPanel();', ownPage);
  assert.ok(panelStart > ownPage && panelStart < firstWait, 'initQuestionsPanel() before the first await of the own page\'s start');
  assert.equal(bootstrapSource.indexOf('initQuestionsPanel();', panelStart + 1), -1, 'called once');
});

test('the Inbox opened before the start is through: an ask\'s "open" opens its session with 📓 at that ask', async () => {
  // As the start does before it waits; startInbox comes later.
  panel.initQuestionsPanel();
  await inbox.toggleInboxView();
  const messages = document.getElementById('messages');
  const open = messages.querySelector('.inbox-view .inbox-item[data-item-id="w2"] .inbox-open-session');
  assert.ok(open, 'the ask\'s card has its open button');
  open.click();
  for (let i = 0; i < 20 && !panel.isQuestionsPanelOpen(); i += 1) await wait(5);
  assert.deepEqual(opened, [SESSION.id]);
  assert.equal(inbox.isInboxViewActive(), false);
  assert.equal(panel.isQuestionsPanelOpen(), true);
  assert.ok(document.getElementById('questions-panel'));
});
