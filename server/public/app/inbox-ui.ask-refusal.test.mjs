import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// An ask card in the Inbox against the real index.html, whose answer this
// relay refuses (a plan stub of an archived or moving project): the person
// reads the relay's reason, the card stays open with its buttons, and its
// Dismiss still goes through.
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

const REFUSAL = 'This card is plan stub ps-0001 of project walnut, which is archived: unarchive the project to answer, or dismiss the card.';
const askItem = {
  id: 'rask_stub01', kind: 'ask', status: 'pending', session: { id: 'conv-plan', title: 'Planner', startedBy: 'agent' },
  question: 'Which mulch for the beds?', options: ['Bark', 'Straw'], createdAt: new Date(Date.now() - 3 * 60_000).toISOString(),
};
let selfItems = [askItem];
let inboxReads = 0;
const posts = [];
globalThis.fetch = async (rawUrl, opts = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = String(opts.method || 'GET');
  let status = 200;
  let body = {};
  if (url.pathname.endsWith('/api/inbox')) {
    inboxReads += 1;
    body = { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items: selfItems }] };
  } else if (method === 'POST') {
    posts.push(url.pathname);
    if (url.pathname.endsWith('/answer')) {
      status = 409;
      body = { error: REFUSAL, code: 'PROJECT_ARCHIVED', projectId: 'prj_walnut', sliceKey: 'ps-0001' };
    } else {
      selfItems = [];
      body = { ok: true, question: { ...askItem, status: 'dismissed' } };
    }
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./inbox-ui.js');
const messages = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async () => { for (let i = 0; i < 5; i += 1) await wait(); };
const card = () => messages.querySelector('.inbox-ask[data-item-id="rask_stub01"]');
const notice = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';

test('a refused answer shows the relay\'s reason; the card stays open, its buttons on; Dismiss then closes it', async () => {
  ui.startInbox();
  await ui.toggleInboxView();
  assert.ok(card(), 'the card is drawn');
  const readsBefore = inboxReads;
  [...card().querySelectorAll('.inbox-choice')].find((node) => node.textContent === 'Bark').click();
  await settle();
  assert.deepEqual(posts, ['/api/relay-question/rask_stub01/answer']);
  assert.match(notice(), /archived: unarchive the project to answer, or dismiss the card/);
  assert.ok(card(), 'the card is still there');
  assert.equal(card().dataset.status, 'pending');
  assert.ok([...card().querySelectorAll('button')].every((node) => !node.disabled), 'its buttons work again');
  assert.equal(inboxReads, readsBefore, 'nothing reloads: the card was not answered');
  card().querySelector('.inbox-dismiss').click();
  await settle();
  assert.deepEqual(posts.at(-1), '/api/relay-question/rask_stub01/dismiss');
  assert.equal(card(), null, 'dismissed: the Inbox reloads without it');
});
