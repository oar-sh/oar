import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Projects against the page coming back: the transcript's refresh with
// nothing open (the foreground recovery's and the socket reconnect's) leaves
// the view and its open project as they are, the Projects button follows what
// is on the screen, and Back walks a project's page, then the list. The real
// index.html, the real transcript renderer; GET /api/projects faked.
const read = (relative) => readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const dom = new JSDOM(await read('../index.html'), { url: 'http://localhost/' });
for (const name of ['document', 'Element', 'HTMLElement', 'Node', 'MutationObserver', 'NodeFilter', 'getComputedStyle', 'localStorage', 'sessionStorage']) {
  globalThis[name] = dom.window[name];
}
globalThis.window = dom.window;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
const opened = [];
window.openConversation = async (id, options) => { opened.push(id); };
window.renderConvList = () => {};

const requests = [];
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  requests.push({ method: options.method || 'GET', path: url.pathname });
  let body = { ok: true };
  if (url.pathname === '/api/projects') {
    const project = (key) => ({ id: `p-${key}`, key, name: key, state: 'active', archived: false, groups: [], progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 0, label: '0 of 1 verified' } });
    body = { relays: [{ id: 'self', relayId: 'bench', name: 'bench-relay', self: true, reachable: true, projects: [project('orchard'), project('hedge')], totals: null }] };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const store = await import('./store.js');
const { renderMessages, renderNoConversationState } = await import('./conversation-view.js');
const mainViews = await import('./main-views.js');
const ui = await import('./projects-ui.js');
const [bootstrapSource, socketSource, mainViewsSource, historySource] = await Promise.all(
  ['./bootstrap.js', './socket-handlers.js', './main-views.js', './session-history-ui.js'].map(read),
);

const messages = document.getElementById('messages');
const button = document.getElementById('projects-btn');
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const pageReads = (id) => requests.filter((request) => request.path === `/api/projects/${id}`).length;
const tap = async () => { await window.toggleProjectsView(); await wait(); };
// What the recovery and the reconnect run with nothing open (bootstrap.js refreshCurrentView).
function refreshTranscript() {
  renderMessages([]);
  renderNoConversationState();
}
function shown() {
  return {
    active: ui.isProjectsViewActive(),
    pressed: button.getAttribute('aria-pressed'),
    list: !!messages.querySelector(':scope > .projects-view'),
    page: !!messages.querySelector(':scope > .project-page'),
  };
}

mainViews.startProjectsView();
await wait();

test('the path: the recovery and the reconnect refresh the transcript, which with nothing open renders it empty', () => {
  assert.match(bootstrapSource, /\['current-view', \(\) => refreshCurrentView\(\)\]/);
  assert.match(bootstrapSource, /async function refreshCurrentView\(\) \{[\s\S]{0,400}if \(!currentId\) \{[\s\S]{0,80}renderMessages\(\[\]\);/);
  assert.match(socketSource, /function resyncAfterConnect\(attempt = 0\) \{[\s\S]{0,300}refreshCurrentView\(\)/);
});

test('a project open, the transcript\'s refresh leaves the view, the project\'s page and the button as they are', async () => {
  store.setCurrentConv('conv-origin');
  await window.toggleProjectsView({ focus: 'p-orchard' });
  await wait();
  const page = messages.querySelector(':scope > .project-page');
  assert.ok(page, 'the page is up');
  assert.equal(store.currentConvId, null);
  refreshTranscript();
  refreshTranscript();
  assert.equal(messages.querySelector(':scope > .project-page'), page, 'the same page, not a repaint');
  assert.equal(messages.querySelector('.empty-state'), null);
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: false, page: true });
});

test('back online, an open project\'s page reads again in place', async () => {
  const before = pageReads('p-orchard');
  window.dispatchEvent(new window.CustomEvent('oar:relay-connected'));
  await wait(500);
  assert.equal(pageReads('p-orchard'), before + 1);
  assert.ok(messages.querySelector(':scope > .project-page'));
});

test('Back on a project\'s page shows the list and keeps the view; the page has its own back entry', async () => {
  assert.ok(document.body.classList.contains('project-page-open'));
  window.closeProjectPageView();
  await wait();
  assert.equal(document.body.classList.contains('project-page-open'), false);
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false });
  assert.equal(messages.querySelector('.project-row.is-focused')?.dataset.projectId, 'p-orchard');
  // Above the view's own entry: back takes the page first, then the view.
  const order = [...historySource.matchAll(/\{ name: '([a-z-]+)'/g)].map((match) => match[1]);
  assert.equal(order.indexOf('project-page'), order.indexOf('projects') + 1);
  assert.match(historySource, /name: 'project-page', find: \(\) => document\.body, isOpen: \(el\) => !!el\?\.classList\?\.contains\('project-page-open'\), close: closers\.closeProjectPage \}/);
});

test('a tap anywhere on a project\'s row opens its page, but not on a control in it', async () => {
  const row = messages.querySelector('.project-row[data-project-id="p-hedge"]');
  row.querySelector('.project-state').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.equal(document.body.classList.contains('project-page-open'), true);
  window.closeProjectPageView();
  await wait();
  const box = messages.querySelector('[data-projects-archived]');
  box.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.equal(document.body.classList.contains('project-page-open'), false, 'the toolbar\'s box opens nothing');
});

test('a selection inside a row keeps the tap from opening it; one elsewhere does not', async () => {
  const row = () => messages.querySelector('.project-row[data-project-id="p-hedge"]');
  const select = (node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  };
  select(row().querySelector('.project-state'));
  row().querySelector('.project-state').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.equal(document.body.classList.contains('project-page-open'), false, 'selecting in the row');
  select(document.getElementById('chat-title'));
  row().querySelector('.project-state').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.equal(document.body.classList.contains('project-page-open'), true, 'a selection outside the row');
  window.getSelection().removeAllRanges();
  window.closeProjectPageView();
  await wait();
});

test('painted over by something else, one tap shows Projects again, and the next goes back where it came from', async () => {
  const other = document.createElement('div');
  other.className = 'empty-state';
  messages.replaceChildren(other);
  assert.equal(ui.isProjectsViewActive(), true);
  await wait();
  assert.equal(button.getAttribute('aria-pressed'), 'false', 'the button follows the screen');
  await tap();
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false });
  await tap();
  assert.equal(shown().active, false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(opened.at(-1), 'conv-origin');
});

test('every way out resets the button, and one tap opens the view again', async () => {
  const ways = {
    'a transcript opened': () => mainViews.leaveViewsForTranscript(),
    // What each button leaves (bootstrap.js's openers).
    'the Inbox': () => mainViews.leaveViews('media', 'projects'),
    'Status': () => mainViews.leaveViews('inbox', 'media', 'projects'),
    'Media': () => mainViews.leaveViews('inbox', 'status', 'projects'),
    'Back': () => mainViews.closeProjectsView(),
    'the Projects button': () => window.toggleProjectsView(),
  };
  for (const [way, leave] of Object.entries(ways)) {
    store.setCurrentConv(null);
    await tap();
    assert.equal(shown().list, true, `${way}: open`);
    await leave();
    await wait();
    assert.equal(ui.isProjectsViewActive(), false, way);
    assert.equal(button.getAttribute('aria-pressed'), 'false', way);
    assert.equal(document.body.classList.contains('projects-view-active'), false, way);
    assert.equal(document.body.classList.contains('project-page-open'), false, way);
    if (way !== 'the Projects button' && way !== 'Back') messages.replaceChildren();
    await tap();
    assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false }, `${way}: one tap opens it`);
    ui.leaveProjectsView();
  }
  // Not a way out: the recovery's refresh keeps it open, and one tap then closes it.
  messages.replaceChildren();
  store.setCurrentConv('conv-origin');
  await tap();
  refreshTranscript();
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false }, 'the refresh keeps it');
  await tap();
  assert.equal(shown().active, false);
  assert.equal(button.getAttribute('aria-pressed'), 'false');
  assert.equal(opened.at(-1), 'conv-origin');
  messages.replaceChildren();
  await tap();
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false }, 'and one tap opens it again');
  ui.leaveProjectsView();
});

test('a project\'s page left by its own ← Projects drops its back entry; on the list alone there is none', async () => {
  store.setCurrentConv(null);
  await window.toggleProjectsView({ focus: 'p-hedge' });
  await wait();
  assert.equal(document.body.classList.contains('project-page-open'), true);
  messages.querySelector('[data-page-action="back"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.equal(document.body.classList.contains('project-page-open'), false, 'no page entry left to trap Back');
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false });
  // Back's closer on the list alone changes nothing: the view's own entry leaves it.
  window.closeProjectPageView();
  await wait();
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false });
  ui.leaveProjectsView();
  window.closeProjectPageView();
  assert.equal(ui.isProjectsViewActive(), false, 'closed, the closer opens nothing');
});

test('opening a conversation still clears the transcript', async () => {
  store.setCurrentConv(null);
  messages.replaceChildren();
  await tap();
  assert.ok(messages.querySelector('.projects-view'));
  // openConversation (journal-view.js): leave the views, take the id, render.
  mainViews.leaveViewsForTranscript();
  store.setCurrentConv('conv-next');
  renderMessages([]);
  assert.equal(messages.querySelector('.projects-view'), null);
  // A session open, a stray class does not hold the place either.
  const marker = document.createElement('div');
  messages.replaceChildren(marker);
  document.body.classList.add('projects-view-active');
  renderMessages([{ id: 'row-next', role: 'user', content: 'next', timestamp: '2026-12-01T11:00:00.000Z' }]);
  assert.equal(marker.isConnected, false);
  document.body.classList.remove('projects-view-active');
});

test('left by its button, the session opens with the view still up, and its transcript takes the list\'s place', async () => {
  messages.replaceChildren();
  store.setCurrentConv('conv-origin');
  await tap();
  assert.ok(messages.querySelector(':scope > .projects-view'));
  const calls = [];
  const stub = window.openConversation;
  // openConversation's start (journal-view.js): leave the views, take the id,
  // and only if a view was left, render the transcript afresh.
  window.openConversation = async (id, options) => {
    calls.push({ id, options, active: ui.isProjectsViewActive(), classed: document.body.classList.contains('projects-view-active') });
    const left = mainViews.leaveViewsForTranscript();
    store.setCurrentConv(id);
    if (left) renderMessages([]);
  };
  try {
    await tap();
  } finally {
    window.openConversation = stub;
  }
  assert.deepEqual(calls, [{ id: 'conv-origin', options: { restoreScroll: true }, active: true, classed: true }]);
  assert.equal(shown().active, false);
  assert.equal(messages.querySelector(':scope > .projects-view, :scope > .project-page'), null, 'the list is not left in the transcript\'s place');
  store.setCurrentConv(null);
  messages.replaceChildren();
});

test('opened again while the session it left for still loads, the view stays open when that load ends', async () => {
  messages.replaceChildren();
  store.setCurrentConv('conv-origin');
  await tap();
  let loaded = () => {};
  const loading = new Promise((resolve) => { loaded = resolve; });
  const stub = window.openConversation;
  // openConversation: it leaves the views at once, then waits for the session's payload.
  window.openConversation = async (id) => {
    mainViews.leaveViewsForTranscript();
    store.setCurrentConv(id);
    await loading;
  };
  try {
    const leaving = window.toggleProjectsView();
    await wait();
    assert.equal(ui.isProjectsViewActive(), false, 'left at once');
    await tap();
    assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false }, 'opened again');
    loaded();
    await leaving;
    await wait();
  } finally {
    window.openConversation = stub;
  }
  assert.deepEqual(shown(), { active: true, pressed: 'true', list: true, page: false }, 'the load that ended does not leave it');
  assert.equal(document.body.classList.contains('projects-view-active'), true);
  ui.leaveProjectsView();
  store.setCurrentConv(null);
  messages.replaceChildren();
});

test('the Inbox and Status draw themselves, past the guard, and their own refresh still renders', async () => {
  const inbox = await import('./inbox-ui.js');
  const status = await import('./status-view.mjs');
  store.setCurrentConv(null);
  messages.replaceChildren();
  await inbox.toggleInboxView();
  await wait(50);
  const first = messages.querySelector(':scope > .inbox-view');
  assert.ok(first, 'the Inbox is drawn');
  refreshTranscript();
  assert.equal(messages.querySelector(':scope > .inbox-view'), first, 'the transcript\'s refresh keeps it');
  await inbox.refreshInbox();
  await wait(50);
  const again = messages.querySelector(':scope > .inbox-view');
  assert.ok(again && again !== first, 'its own refresh draws it again');
  inbox.leaveInboxView();
  messages.replaceChildren();
  await status.toggleStatusView();
  await wait(50);
  assert.ok(document.body.classList.contains('status-view-active'));
  const drawn = messages.innerHTML;
  assert.ok(drawn.length > 0, 'Status is drawn');
  refreshTranscript();
  assert.equal(messages.innerHTML, drawn, 'the transcript\'s refresh keeps it');
  status.leaveStatusView();
});

test('every view in the transcript\'s place is kept by the refresh while nothing is open, and none once a session is', () => {
  const leaveKeys = [...mainViewsSource.match(/const LEAVE = \{([\s\S]*?)\};/)[1].matchAll(/^\s*([a-z]+):/gm)].map((match) => match[1]);
  assert.deepEqual([...store.TRANSCRIPT_VIEWS].sort(), leaveKeys.sort(), 'store.js names main-views.js\'s views');
  for (const name of store.TRANSCRIPT_VIEWS) {
    const marker = document.createElement('div');
    marker.className = `${name}-marker`;
    messages.replaceChildren(marker);
    document.body.classList.add(`${name}-view-active`);
    store.setCurrentConv(null);
    refreshTranscript();
    // A row of its own, so no render is skipped as the same as the last.
    renderMessages([{ id: `row-${name}`, role: 'user', content: name, timestamp: '2026-12-01T10:00:00.000Z' }]);
    assert.equal(messages.firstElementChild, marker, `${name}: kept`);
    store.setCurrentConv('conv-open');
    assert.equal(store.transcriptViewHoldsPlace(), false, `${name}: a session open takes the place`);
    document.body.classList.remove(`${name}-view-active`);
  }
  store.setCurrentConv(null);
  messages.replaceChildren();
  assert.equal(store.transcriptViewHoldsPlace(), false);
  refreshTranscript();
  assert.ok(messages.querySelector('.empty-state'), 'with no view up the empty transcript is drawn as before');
});
