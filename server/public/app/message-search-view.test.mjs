import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

import { tEn } from './i18n-test-helper.mjs';
import { setActiveLocale } from './i18n-core.mjs';

// The result time below is compared at a fixed instant in UTC.
process.env.TZ = 'UTC';

// The search modal over the app's index.html in JSDOM, with the real
// socket.io connect handler on a fake client (harness as in
// socket-handlers.unarchive.test.mjs). Search answers wait until a test lets
// them through, so one can land late. Queries and titles are fictional.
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
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
globalThis.CSS = { escape: (value) => String(value).replace(/["\\]/g, '\\$&') };
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.scrollTo = () => {};
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};

// Each search request waits for release(answerRows); other requests answer {}.
const searches = [];
globalThis.fetch = async (url) => {
  const parsed = new URL(String(url), 'http://localhost');
  const respond = (answer) => ({ ok: true, status: 200, headers: new window.Headers(), json: async () => answer });
  if (parsed.pathname !== '/api/search/messages') return respond({});
  const entry = { q: parsed.searchParams.get('q'), offset: Number(parsed.searchParams.get('offset') || 0) };
  const answered = new Promise((resolve) => { entry.release = resolve; });
  searches.push(entry);
  return respond(await answered);
};
const page = (query, count, { from = 0, hasMore = false } = {}) => ({
  results: Array.from({ length: count }, (_, i) => ({
    conversationId: 'conv-notes',
    conversationTitle: 'Garden notes',
    messageId: `${query}-${from + i}`,
    role: 'user',
    snippet: `<mark>${query}</mark> row ${from + i}`,
  })),
  pageInfo: { hasMore, nextOffset: from + count },
});

const search = await import('./message-search-view.js');
search.initMessageSearchView({ openConversation: async () => {} });

const socketHandlers = new Map();
globalThis.io = () => ({
  connected: true,
  on: (event, handler) => socketHandlers.set(event, handler),
  emit() {},
  connect() {},
});
const { connectSocket } = await import('./socket-handlers.js');
await connectSocket({
  refreshCurrentView: async () => {},
  refreshSessionWorkerStatus: async () => {},
  refreshModelCatalog: async () => {},
  updateModelCatalogState: () => {},
  applyConversationWorkspaceRootUpdate: () => {},
  applyConversationTitleUpdate: () => {},
  syncChatTitleControls: () => {},
  applyConversationPreferencesForConversation: () => {},
});

const modal = document.getElementById('message-search-modal');
const input = document.getElementById('message-search-input');
const list = document.getElementById('message-search-results');
const status = document.getElementById('message-search-status');
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const DEBOUNCE_WAIT = 300;
const type = (text) => {
  input.value = text;
  input.dispatchEvent(new window.Event('input'));
};
const isOpen = () => modal.classList.contains('visible') && modal.getAttribute('aria-hidden') === 'false';
const hintShown = () => !!list.querySelector('.message-search-empty') && !/\bresults?\b/.test(list.textContent);

// Every test starts from a closed search with nothing in it.
async function startClosed() {
  search.openMessageSearchModal();
  document.getElementById('message-search-clear').click();
  await settle();
  searches.length = 0;
}

test('the first socket connect while the search is open keeps it open with its typed query, searched again', async () => {
  await startClosed();
  search.openMessageSearchModal();
  type('alpha');
  socketHandlers.get('connect')();
  assert.equal(isOpen(), true);
  assert.equal(input.value, 'alpha');
  await settle(DEBOUNCE_WAIT);
  // The connect ran the query at once; the debounce it replaced sent nothing.
  assert.deepEqual(searches.map((s) => s.q), ['alpha']);
  searches[0].release(page('alpha', 3));
  await settle();
  assert.equal(status.textContent, tEn('inbox.search.results', { count: 3 }));
  assert.equal(list.querySelectorAll('.message-search-result').length, 3);
});

test('a connect while the search is open drops the answer of the request still running', async () => {
  await startClosed();
  search.openMessageSearchModal();
  type('alpha');
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  assert.equal(searches.length, 1);
  socketHandlers.get('connect')();
  assert.equal(searches.length, 2);
  searches[0].release(page('stale', 5));
  await settle();
  assert.equal(list.querySelector('.message-search-result'), null);
  searches[1].release(page('alpha', 2));
  await settle();
  assert.equal(status.textContent, tEn('inbox.search.results', { count: 2 }));
  assert.match(list.textContent, /alpha row 0/);
  assert.doesNotMatch(list.textContent, /stale/);
  assert.equal(isOpen(), true);
});

test('a connect while the search is closed still starts it afresh', async () => {
  await startClosed();
  search.openMessageSearchModal();
  type('alpha');
  await settle(DEBOUNCE_WAIT);
  searches[0].release(page('alpha', 4));
  await settle();
  search.closeMessageSearchModal();
  socketHandlers.get('connect')();
  search.openMessageSearchModal();
  await settle();
  assert.equal(input.value, '');
  assert.equal(hintShown(), true);
  assert.equal(searches.length, 1);
});

test('closing and opening again shows the same query and results without a new request', async () => {
  await startClosed();
  search.openMessageSearchModal();
  type('alpha');
  await settle(DEBOUNCE_WAIT);
  searches[0].release(page('alpha', 4));
  await settle();
  search.closeMessageSearchModal();
  search.openMessageSearchModal();
  await settle();
  assert.equal(input.value, 'alpha');
  assert.equal(status.textContent, tEn('inbox.search.results', { count: 4 }));
  assert.equal(searches.length, 1);
});

test('clearing the field shows the hint and sends no request, not the last query again', async () => {
  await startClosed();
  search.openMessageSearchModal();
  type('alpha');
  await settle(DEBOUNCE_WAIT);
  searches[0].release(page('alpha', 40, { hasMore: true }));
  await settle();
  assert.equal(status.textContent, tEn('inbox.search.results', { count: 40 }));
  type('');
  await settle(DEBOUNCE_WAIT);
  assert.equal(searches.length, 1);
  assert.equal(hintShown(), true);
  assert.equal(list.querySelector('.message-search-result'), null);
  // Enter on the empty field neither.
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
  await settle();
  assert.equal(searches.length, 1);
  assert.equal(hintShown(), true);
});

test('an answer still on its way when the field is emptied is dropped', async () => {
  await startClosed();
  search.openMessageSearchModal();
  type('alpha');
  await settle(DEBOUNCE_WAIT);
  type('');
  await settle(DEBOUNCE_WAIT);
  searches[0].release(page('alpha', 40));
  await settle();
  assert.equal(searches.length, 1);
  assert.equal(hintShown(), true);
});

test('a further page continues the query its results are for, even with the field emptied meanwhile', async () => {
  await startClosed();
  search.openMessageSearchModal();
  type('alpha');
  await settle(DEBOUNCE_WAIT);
  searches[0].release(page('alpha', 40, { hasMore: true }));
  await settle();
  // Emptied, and scrolled to the end before the debounce ran.
  input.value = '';
  list.dispatchEvent(new window.Event('scroll'));
  assert.deepEqual(searches.map((s) => [s.q, s.offset]), [['alpha', 0], ['alpha', 40]]);
  searches[1].release(page('alpha', 5, { from: 40 }));
  await settle();
  assert.equal(status.textContent, tEn('inbox.search.results', { count: 45 }));
});

test('a result\'s time: an English UI writes it as RC3\'s toLocaleString() did in the browser\'s locale; a German UI in German', async () => {
  const instant = '2026-03-04T05:06:07.000Z';
  const resultTime = async () => {
    await startClosed();
    search.openMessageSearchModal();
    type('when');
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter' }));
    const rows = page('when', 1);
    rows.results[0].timestamp = instant;
    searches.at(-1).release(rows);
    await settle();
    return list.querySelector('.message-search-result-meta').textContent.split(' · ')[1];
  };
  const cases = [['en', 'en-US', 'en-US'], ['en', 'de-DE', 'de-DE'], ['de', 'en-US', 'de']];
  try {
    for (const [ui, browser, rc3Locale] of cases) {
      setActiveLocale(ui, {}, browser);
      assert.equal(await resultTime(), new Date(instant).toLocaleString(rc3Locale), `${ui} UI, ${browser} browser`);
    }
    setActiveLocale('en', {}, 'en-US');
    assert.equal((await resultTime()).replace(/\u202f/g, ' '), '3/4/2026, 5:06:07 AM');
    setActiveLocale('en', {}, 'de-DE');
    assert.equal(await resultTime(), '4.3.2026, 05:06:07');
  } finally {
    setActiveLocale('en');
  }
});
