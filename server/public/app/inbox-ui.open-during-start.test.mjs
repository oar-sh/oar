import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The Inbox's Open on an ask while the page's start still runs, on the real
// index.html in JSDOM with the real opens (journal-view.js), the Inbox and
// 📓. The relay's answers are held until a case lets them through, in the
// order it chooses, as a slow start holds them. The start's own open of the
// last session is loadConversations(); the address's link is bootstrap.js's
// (tests/questions-panel.spec.mjs covers it in the browser). The start runs
// once per page: each case runs in a page (a process) of its own.
const CASE_ENV = 'OAR_INBOX_OPEN_DURING_START_CASE';
const CASE = process.env[CASE_ENV] || '';
const cases = new Map();
const scenario = (name, run) => {
  cases.set(name, run);
  if (CASE) return;
  test(name, () => {
    const env = { ...process.env, [CASE_ENV]: name };
    delete env.NODE_TEST_CONTEXT;
    const ran = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`.trim().split('\n').slice(0, 30).join('\n'));
  });
};

function setUpPage() {
  const nativeSetInterval = globalThis.setInterval;
  globalThis.setInterval = (...args) => {
    const timer = nativeSetInterval(...args);
    timer?.unref?.();
    return timer;
  };
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const { window } = dom;
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.Element = window.Element;
  globalThis.Node = window.Node;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.HTMLDetailsElement = window.HTMLDetailsElement;
  globalThis.NodeFilter = window.NodeFilter;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.getComputedStyle = window.getComputedStyle.bind(window);
  globalThis.localStorage = window.localStorage;
  globalThis.sessionStorage = window.sessionStorage;
  Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });
  globalThis.CSS = { escape: (value) => String(value).replace(/["\\]/g, '\\$&') };
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.scrollTo = () => {};
  window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};

}

const rows = [
  { id: 'conv-wren', title: 'Wren count' },
  { id: 'conv-heron', title: 'Heron nests' },
].map((row, index) => ({ ...row, messageCount: 2, updatedAt: `2031-02-0${3 - index}T10:00:00.000Z`, sdkSessionId: `sid-${row.id}` }));
const SESSION = { id: 'conv-wren', title: 'Wren count', startedBy: 'owner', group: null };
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const ask = (id) => ({
  id, kind: 'ask', status: 'pending', conversationId: SESSION.id, session: SESSION,
  question: `Question ${id}?`, options: ['Yes', 'No'], urgency: 'normal', createdAt: minutesAgo(5), updatedAt: minutesAgo(5),
});
const asks = [ask('w1'), ask('w2')];

const conversationPayload = (row) => ({
  id: row.id,
  title: row.title,
  sdkSessionId: row.sdkSessionId,
  draftText: '',
  draftUpdatedAt: null,
  messages: [
    { id: `${row.id}-q`, role: 'user', text: `First question in ${row.title}`, timestamp: '2031-02-01T09:00:00.000Z' },
    { id: `${row.id}-a`, role: 'assistant', text: `First answer in ${row.title}`, timestamp: '2031-02-01T09:00:01.000Z' },
  ],
});

// Held answers by kind ('list', 'questions', or a conversation id): released
// one at a time by the test. `failing` answers a conversation with HTTP 500.
let holding = new Set();
const held = [];
const failing = new Set();
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
const fakeFetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const answer = (kind, make) => (holding.has(kind)
    ? new Promise((resolve) => { held.push({ kind, release: () => resolve(make()) }); })
    : make());
  if (url.pathname === '/api/conversations') {
    return answer('list', () => json({ conversations: rows, knownConversationIds: rows.map((row) => row.id), pageInfo: { hasMore: false, nextCursor: null } }));
  }
  const conversation = url.pathname.match(/^\/api\/conversation\/([^/]+)$/);
  const row = conversation ? rows.find((candidate) => candidate.id === conversation[1]) : null;
  if (row) return answer(row.id, () => (failing.has(row.id) ? json({ error: 'busy' }, 500) : json(conversationPayload(row))));
  if (url.pathname === '/api/relay-questions') return answer('questions', () => json({ questions: [] }));
  if (url.pathname.endsWith('/api/inbox')) return json({ relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, items: asks }] });
  if (url.pathname.endsWith('/api/relay-asks')) return json({ available: true, asks: url.searchParams.get('conversationId') === SESSION.id ? asks : [], pending: 0 });
  return json({});
};

let store = null;
let journal = null;
let panel = null;
let inbox = null;

const settle = async () => {
  for (let round = 0; round < 30; round += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};
async function release(kind) {
  await settle();
  const index = held.findIndex((entry) => entry.kind === kind);
  assert.ok(index >= 0, `an answer for ${kind} is held`);
  held.splice(index, 1)[0].release();
  await settle();
}
async function releaseAll() {
  holding = new Set();
  while (held.length) held.shift().release();
  await settle();
}
async function clickOpen(askId) {
  if (!inbox.isInboxViewActive()) await inbox.toggleInboxView();
  const open = document.querySelector(`#messages .inbox-view .inbox-item[data-item-id="${askId}"] .inbox-open-session`);
  assert.ok(open, `the card of ${askId} has its open button`);
  open.click();
}
const focusedAsk = () => document.querySelector('#questions-panel .questions-card-focus')?.dataset.itemId || '';
const title = () => document.getElementById('chat-title').textContent;

// After the person's click the start loads nothing more: a load of its own
// would be held here (its open of the last session, which the click wrote).
function startOpenedNothing() {
  assert.deepEqual(held.map((entry) => entry.kind), [], 'the start opened nothing more');
}

// The start's list is held, the person clicks during it.
function startHeld(lastId, ...more) {
  holding = new Set(['list', ...more]);
  if (lastId) localStorage.setItem('copilot_last_conv', lastId);
  return journal.loadConversations();
}

scenario('the same session as the last one: the start does not open it again, 📓 opens at the ask', async () => {
  const start = startHeld('conv-wren', 'conv-wren');
  await clickOpen('w2');
  await release('list');
  await release('conv-wren');
  startOpenedNothing();
  await start;
  await settle();
  assert.equal(store.currentConvId, 'conv-wren');
  assert.equal(panel.isQuestionsPanelOpen(), true);
  assert.equal(focusedAsk(), 'w2');
});

scenario('the same session, the start\'s open already under way: the click\'s open waits for it, 📓 opens', async () => {
  // The list is through and the start's open of the last session waits on
  // its answer when the person clicks: the newer open is the click's.
  const start = startHeld('conv-heron', 'conv-heron', 'conv-wren');
  await release('list');
  await clickOpen('w1');
  await release('conv-heron');
  await release('conv-wren');
  await start;
  await settle();
  assert.equal(store.currentConvId, 'conv-wren');
  assert.equal(title(), 'Wren count');
  assert.equal(focusedAsk(), 'w1');
});

scenario('another session last time: the person\'s click wins, the start does not take them there', async () => {
  const start = startHeld('conv-heron', 'conv-wren');
  await clickOpen('w1');
  await release('list');
  await release('conv-wren');
  startOpenedNothing();
  await start;
  await settle();
  assert.equal(store.currentConvId, 'conv-wren');
  assert.equal(title(), 'Wren count');
  assert.equal(focusedAsk(), 'w1');
});

scenario('the open failed: no 📓, and the request does not fire on a later visit', async () => {
  const start = startHeld('', 'conv-wren');
  failing.add('conv-wren');
  await clickOpen('w2');
  await release('list');
  await release('conv-wren');
  startOpenedNothing();
  await start;
  await settle();
  assert.equal(panel.isQuestionsPanelOpen(), false);
  failing.clear();
  holding = new Set();
  await journal.openConversation('conv-heron');
  await journal.openConversation('conv-wren');
  await settle();
  assert.equal(store.currentConvId, 'conv-wren');
  assert.equal(panel.isQuestionsPanelOpen(), false, 'dropped, not kept for the next visit');
});

scenario('a second Open during the start, on the same session: 📓 opens at the second ask', async () => {
  const start = startHeld('', 'conv-wren');
  await clickOpen('w1');
  // Back to the Inbox and the other ask of the same session, before the first open answered.
  await clickOpen('w2');
  await release('list');
  await release('conv-wren');
  await release('conv-wren');
  startOpenedNothing();
  await start;
  await settle();
  assert.equal(store.currentConvId, 'conv-wren');
  assert.equal(focusedAsk(), 'w2');
});

scenario('the person goes on to another session before the open answered: 📓 stays closed there and later', async () => {
  const start = startHeld('', 'conv-wren', 'conv-heron');
  await clickOpen('w1');
  const other = journal.openConversation('conv-heron', { fromList: true });
  await release('list');
  await release('conv-wren');
  await release('conv-heron');
  startOpenedNothing();
  await Promise.all([start, other]);
  await settle();
  assert.equal(store.currentConvId, 'conv-heron');
  assert.equal(panel.isQuestionsPanelOpen(), false);
  holding = new Set();
  await journal.openConversation('conv-wren');
  await settle();
  assert.equal(panel.isQuestionsPanelOpen(), false, 'the request was dropped');
});

// An open overtaken by a newer open of the same session (a second click, a
// reopen of the session on screen) settles when that one has drawn it, at
// each of its waits: the Inbox's settle, after it, keeps 📓's request only if
// the session is on screen by then.
async function overtakenOpenWaits({ hold, beforeNewer = async () => {}, afterNewer }) {
  holding = new Set(hold);
  const settled = [];
  const first = journal.openConversation('conv-wren').then(() => settled.push('first'));
  await beforeNewer();
  const newer = journal.openConversation('conv-wren').then(() => settled.push('newer'));
  await afterNewer();
  assert.deepEqual(settled, [], 'the overtaken open waits for the newer one');
  await releaseAll();
  await Promise.all([first, newer]);
  assert.deepEqual(settled, ['newer', 'first']);
  assert.equal(title(), 'Wren count');
}

scenario('overtaken during its load: it settles when the newer open has drawn the session', () => overtakenOpenWaits({
  hold: ['conv-wren'],
  afterNewer: () => release('conv-wren'),
}));

scenario('overtaken during the reload of the end (the message read is gone): it settles with the newer open', () => {
  store.saveConversationReadingAnchor('conv-wren', { messageId: 'conv-wren-gone', offsetPx: 0, atTail: false });
  return overtakenOpenWaits({
    hold: ['conv-wren'],
    // Its first answer lacks the message read: it asks for the end (held).
    beforeNewer: () => release('conv-wren'),
    afterNewer: () => release('conv-wren'),
  });
});

scenario('overtaken during its questions\' load: it settles with the newer open', () => overtakenOpenWaits({
  hold: ['conv-wren', 'questions'],
  beforeNewer: () => release('conv-wren'),
  afterNewer: () => release('questions'),
}));

if (CASE) {
  setUpPage();
  globalThis.fetch = fakeFetch;
  store = await import('./store.js');
  journal = await import('./journal-view.js');
  panel = await import('./questions-panel-ui.js');
  inbox = await import('./inbox-ui.js');
  window.openConversation = journal.openConversation;
  panel.initQuestionsPanel();
  await cases.get(CASE)();
  await releaseAll();
  process.exit(0);
}
