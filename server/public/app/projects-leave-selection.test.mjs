import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// A selection on a view drawn in the transcript's place (a project's page)
// does not hold the transcript back when the view is left: the session it
// goes back to is drawn at once. A selection inside a real message still
// holds a rebuild until it is let go. The real index.html, the real
// transcript renderer and selection guard; GET /api/projects faked.
const read = (relative) => readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const dom = new JSDOM(await read('../index.html'), { url: 'http://localhost/' });
for (const name of ['document', 'Element', 'HTMLElement', 'Node', 'MutationObserver', 'NodeFilter', 'getComputedStyle', 'localStorage', 'sessionStorage']) {
  globalThis[name] = dom.window[name];
}
globalThis.window = dom.window;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);

globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  let body = { ok: true };
  if (url.pathname === '/api/projects') {
    const project = (key) => ({ id: `p-${key}`, key, name: key, state: 'active', archived: false, groups: [], progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 0, label: '0 of 1 verified' } });
    body = { relays: [{ id: 'self', relayId: 'bench', name: 'bench-relay', self: true, reachable: true, projects: [project('orchard')], totals: null }] };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const store = await import('./store.js');
const { renderMessages } = await import('./conversation-view.js');
const mainViews = await import('./main-views.js');
const { bindChatSelectionGuard, chatSelectionGuard, isChatInteractionHeld, selectionHoldsTranscript } = await import('./selection-guard.mjs');

const messages = document.getElementById('messages');
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (id, content) => ({ id, role: 'user', content, timestamp: '2026-12-01T10:00:00.000Z' });
// What openConversation (journal-view.js) does: leave the views, take the id,
// render. A row of its own each time, so no render is skipped as the same as the last.
let opens = 0;
window.openConversation = async (id) => {
  mainViews.leaveViewsForTranscript();
  store.setCurrentConv(id);
  opens += 1;
  renderMessages([row('row-origin', 'origin text'), row(`row-open-${opens}`, 'opened')]);
};
window.renderConvList = () => {};
// As the browser: the selection changes, then the guard hears of it.
function select(node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  window.getSelection().removeAllRanges();
  window.getSelection().addRange(range);
  document.dispatchEvent(new window.Event('selectionchange'));
}
function unselect() {
  window.getSelection().removeAllRanges();
  document.dispatchEvent(new window.Event('selectionchange'));
}

const drawn = (id) => messages.querySelector(`[data-message-id="${id}"]`);

bindChatSelectionGuard(document);
mainViews.startProjectsView();
await wait();

test('text selected on a project\'s page, closing Projects draws the session it goes back to', async () => {
  store.setCurrentConv('conv-origin');
  await window.toggleProjectsView({ focus: 'p-orchard' });
  await wait();
  const page = messages.querySelector(':scope > .project-page');
  assert.ok(page, 'the page is up');
  select(page);
  mainViews.closeProjectsView();
  await wait();
  assert.equal(messages.querySelector('.project-page'), null, 'the page is gone');
  assert.ok(drawn('row-origin'), 'the transcript is drawn');
  unselect();
});

test('a selection inside a real message still holds the rebuild until it is let go', async () => {
  unselect();
  store.setCurrentConv('conv-origin');
  renderMessages([row('row-origin', 'origin text')]);
  const held = drawn('row-origin');
  assert.ok(held, 'the message is drawn');
  select(held);
  assert.equal(isChatInteractionHeld(), true, 'the selection holds the chat');
  renderMessages([row('row-origin', 'origin text'), row('row-later', 'later text')]);
  assert.equal(drawn('row-later'), null, 'the rebuild waits');
  assert.equal(held.isConnected, true, 'the selected text stays');
  unselect();
  assert.equal(isChatInteractionHeld(), false, 'let go, it holds no more');
});

test('a hold set while a project\'s page was up is let go by where the selection lies, body classes aside', async () => {
  await window.toggleProjectsView({ focus: 'p-orchard' });
  await wait();
  const page = messages.querySelector(':scope > .project-page');
  assert.ok(page, 'the page is up');
  select(page);
  // As if set before the view came up, or judged against the wrong state.
  chatSelectionGuard.setSelectionHolds(['messages']);
  mainViews.closeProjectsView();
  await wait();
  assert.equal(messages.querySelector('.project-page'), null, 'the page is gone');
  assert.ok(drawn('row-origin'), 'the transcript is drawn');
  unselect();
});

test('a selection left in nodes that are gone holds nothing', () => {
  renderMessages([row('row-origin', 'origin text'), row('row-gone', 'gone text')]);
  const gone = drawn('row-gone');
  const range = document.createRange();
  range.selectNodeContents(gone);
  window.getSelection().removeAllRanges();
  window.getSelection().addRange(range);
  chatSelectionGuard.setSelectionHolds(['messages']);
  assert.equal(isChatInteractionHeld(), true, 'in a real message it holds');
  gone.remove();
  assert.equal(selectionHoldsTranscript(messages), false);
  assert.equal(isChatInteractionHeld(), false, 'its message gone, it holds no more');
  unselect();
});
