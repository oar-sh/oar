import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The header's ✕ against the real index.html: hidden in a conversation,
// shown and labelled while Projects, the Inbox, Status or Media fills the
// transcript's place; a tap closes the view with Back's own closer (the
// session history's), so it goes back where Back would. Projects for real
// (GET /api/projects faked); the other views' closers are recorded.
const read = (relative) => readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const dom = new JSDOM(await read('../index.html'), { url: 'http://localhost/' });
for (const name of ['document', 'Element', 'HTMLElement', 'Node', 'MutationObserver', 'NodeFilter', 'getComputedStyle', 'localStorage', 'sessionStorage', 'CustomEvent']) {
  globalThis[name] = dom.window[name];
}
globalThis.window = dom.window;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
const opened = [];
window.openConversation = async (id, options) => { opened.push({ id, options }); };
window.renderConvList = () => {};
globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const body = url.pathname === '/api/projects'
    ? { relays: [{ id: 'self', relayId: 'instance-bench', name: 'bench-relay', self: true, reachable: true, projects: [], totals: null }] }
    : { ok: true };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const store = await import('./store.js');
const mainViews = await import('./main-views.js');
const history = await import('./session-history-ui.js');
const { HEADER_ACTIONS_CHANGE_EVENT } = await import('./header-priority-actions.mjs');
const { VIEW_CLOSE_VIEWS, viewInTranscriptPlace } = await import('./view-close-button.mjs');
const bootstrapSource = await read('./bootstrap.js');
const html = await read('../index.html');

const closed = [];
const record = (view) => ({ returnTo = '' } = {}) => {
  closed.push({ view, returnTo });
  document.body.classList.remove(`${view}-view-active`);
};
history.initSessionHistory({
  openConversation: window.openConversation,
  closeInboxView: record('inbox'),
  closeStatusView: record('status'),
  closeMediaView: record('media'),
  closeProjectsView: mainViews.closeProjectsView,
  closePipelinesView: record('pipelines'),
});
mainViews.startProjectsView();

const button = document.getElementById('view-close-btn');
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
let fits = 0;
window.addEventListener(HEADER_ACTIONS_CHANGE_EVENT, () => { fits += 1; });
const shown = () => ({ hidden: button.hidden, label: button.getAttribute('aria-label'), title: button.title });

test('the markup: ✕ in the header\'s actions, right before ︙, hidden until a view opens', () => {
  assert.match(html, /<button id="view-close-btn" class="header-icon-btn" type="button" title="Close" aria-label="Close" data-i18n-attr="title:common\.action\.close;aria-label:common\.action\.close" hidden>✕<\/button>\n\s*<div id="chat-actions-menu-wrap">/);
  assert.equal(button.parentElement.id, 'chat-header-actions');
  assert.deepEqual(VIEW_CLOSE_VIEWS.map((entry) => [entry.view, entry.label]), [
    ['projects', tEn('tasks.close.projects')], ['pipelines', tEn('tasks.close.pipelines')], ['inbox', tEn('tasks.close.inbox')], ['status', tEn('tasks.close.status')], ['media', tEn('tasks.close.media')],
  ]);
  assert.equal(viewInTranscriptPlace(null), null);
});

test('hidden in a conversation; shown with its label in each of the four views; a change asks the header for a fit', async () => {
  await wait();
  assert.equal(shown().hidden, true);
  for (const entry of VIEW_CLOSE_VIEWS) {
    const before = fits;
    document.body.classList.add(entry.bodyClass);
    await wait();
    assert.deepEqual(shown(), { hidden: false, label: entry.label, title: entry.label }, entry.view);
    assert.equal(button.dataset.view, entry.view);
    assert.ok(fits > before, `${entry.view}: a new fit`);
    document.body.classList.remove(entry.bodyClass);
    await wait();
    assert.equal(shown().hidden, true, `${entry.view} closed`);
  }
  // A class that is no view's changes nothing.
  const before = fits;
  document.body.classList.add('phone-typing');
  await wait();
  assert.equal(fits, before);
  document.body.classList.remove('phone-typing');
});

test('a tap closes the Inbox, Status, Media and Pipelines with Back\'s closer, back to the session history stands on', async () => {
  history.noteConversationShown('conv-origin', 'replace');
  for (const view of ['inbox', 'status', 'media', 'pipelines']) {
    closed.length = 0;
    document.body.classList.add(`${view}-view-active`);
    await wait();
    button.click();
    await wait();
    assert.deepEqual(closed, [{ view, returnTo: 'conv-origin' }], view);
    assert.equal(button.hidden, true, `${view}: gone with its view`);
  }
  assert.equal(history.closeTranscriptView('settings-modal'), false, 'not a view in the transcript\'s place');
});

test('Projects opened from a conversation: ✕ is "Close Projects", and a tap returns to that conversation at its place', async () => {
  store.setCurrentConv('conv-origin');
  await window.toggleProjectsView();
  await wait();
  assert.ok(document.getElementById('messages').querySelector(':scope > .projects-view'), 'the list is up');
  assert.deepEqual(shown(), { hidden: false, label: tEn('tasks.close.projects'), title: tEn('tasks.close.projects') });
  assert.equal(document.getElementById('projects-btn').getAttribute('aria-pressed'), 'true', '📁 pressed, still there');
  opened.length = 0;
  button.click();
  await wait();
  assert.deepEqual(opened, [{ id: 'conv-origin', options: { restoreScroll: true } }]);
  assert.equal(document.body.classList.contains('projects-view-active'), false);
  assert.equal(button.hidden, true);
});

test('the header fit: Projects keeps only 📁 (twins included), and the ✕ is reserved like ︙', () => {
  assert.match(bootstrapSource, /projectsView: document\.body\.classList\.contains\('projects-view-active'\),/);
  assert.match(bootstrapSource, /fixed: \[document\.getElementById\('view-close-btn'\)\?\.offsetWidth \|\| 0\],/);
  // 📁's twin opens Projects, as its button does.
  assert.match(bootstrapSource, /bindHeaderPriorityAction\('projects', \(\) => \{ void window\.toggleProjectsView\?\.\(\); \}, \{ inline: false \}\);/);
});
