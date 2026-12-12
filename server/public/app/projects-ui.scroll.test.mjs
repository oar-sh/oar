import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Projects opens where it was left: a project's page at its own scroll
// position, put back once the page has painted with its answer (not at the
// "Loading…" paint), the list at the list's; a slice asked for from the
// Inbox wins over it. The real index.html; GET /api/projects and the project
// pages faked; #messages keeps its scrollTop, and scroll events are sent by hand.
const read = (relative) => readFile(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');
const dom = new JSDOM(await read('../index.html'), { url: 'http://localhost/' });
for (const name of ['document', 'Element', 'HTMLElement', 'Node', 'MutationObserver', 'NodeFilter', 'getComputedStyle', 'localStorage', 'sessionStorage']) {
  globalThis[name] = dom.window[name];
}
globalThis.window = dom.window;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });
window.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.requestAnimationFrame ??= (fn) => setTimeout(fn, 0);
window.openConversation = async () => {};
window.renderConvList = () => {};

const RELAY = 'instance-bench';
const project = (id, key) => ({ id, key, name: key, state: 'active', archived: false, groups: [], progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 0, label: '0 of 1 verified' } });
const slice = (id, key) => ({ id, key, title: key, state: 'ready', version: 1, claimed: null, awaitingOwner: false });
const page = (id, key, slices = []) => ({
  relay: { id: RELAY },
  project: project(id, key),
  milestones: [{ id: `mil_${key}`, key: 'm1', title: 'One', state: 'open', progress: { verified: 0, total: slices.length, dropped: 0, label: '' }, slices }],
  history: { entries: [], more: false },
});
const PAGES = {
  'p-orchard': page('p-orchard', 'orchard', [slice('slc_pear', 'pear'), slice('slc_plum', 'plum')]),
  'p-hedge': page('p-hedge', 'hedge'),
  // The relay finds a project by its key too.
  hedge: page('p-hedge', 'hedge'),
};
// While set, the project pages answer only once it resolves.
let gate = null;
globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  let status = 200;
  let body = { ok: true };
  if (url.pathname === '/api/projects') {
    body = { relays: [{ id: 'self', relayId: RELAY, name: 'bench-relay', self: true, reachable: true, projects: [project('p-orchard', 'orchard'), project('p-hedge', 'hedge')], totals: null }] };
  } else if (url.pathname.startsWith('/api/projects/')) {
    if (gate) await gate;
    const id = decodeURIComponent(url.pathname.slice('/api/projects/'.length));
    body = PAGES[id] || { ok: false, error: 'no such project', code: 'PROJECT_NOT_FOUND' };
    if (!PAGES[id]) status = 404;
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const store = await import('./store.js');
const { LIST_SCROLL_KEY, PAGE_SCROLL_PREFIX } = await import('./projects-view.mjs');
const mainViews = await import('./main-views.js');
const ui = await import('./projects-ui.js');

const messages = document.getElementById('messages');
let top = 0;
Object.defineProperty(messages, 'scrollTop', { configurable: true, get: () => top, set: (value) => { top = Math.max(0, Number(value) || 0); } });
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const scrollTo = (value) => {
  messages.scrollTop = value;
  messages.dispatchEvent(new window.Event('scroll'));
};
const keptPage = (id) => JSON.parse(window.localStorage.getItem(`${PAGE_SCROLL_PREFIX}${RELAY}.${id}`) || 'null')?.top ?? null;
const keptList = () => JSON.parse(window.localStorage.getItem(LIST_SCROLL_KEY) || 'null')?.top ?? null;
const pageShown = () => messages.querySelector(':scope > .project-page')?.dataset.projectId || '';
async function open(options) {
  await window.toggleProjectsView(options);
  await wait();
}
// A conversation opened: openConversation leaves the views, then draws the transcript.
function openConversation() {
  mainViews.leaveViewsForTranscript();
  messages.replaceChildren();
  top = 0;
}

mainViews.startProjectsView();
await wait();

test('a page scrolled, a conversation opened, Projects again: the page is where it was, put back after the paint with its answer', async () => {
  store.setCurrentConv(null);
  await open({ focus: 'p-orchard' });
  assert.equal(pageShown(), 'p-orchard');
  assert.equal(top, 0, 'never visited: at the top');
  scrollTo(640);
  openConversation();
  assert.equal(keptPage('p-orchard'), 640, 'kept when the view is left');

  let answer = () => {};
  gate = new Promise((resolve) => { answer = resolve; });
  const opening = window.toggleProjectsView();
  await wait();
  assert.ok(messages.querySelector(':scope > .project-page') && !pageShown(), 'the "Loading…" paint');
  assert.equal(top, 0, 'not at the "Loading…" paint');
  // A scroll event of that paint (the clamp) keeps nothing.
  messages.dispatchEvent(new window.Event('scroll'));
  answer();
  gate = null;
  await opening;
  await wait();
  assert.equal(pageShown(), 'p-orchard');
  assert.equal(top, 640, 'where it was');
  assert.equal(keptPage('p-orchard'), 640);
  openConversation();
  assert.equal(keptPage('p-orchard'), 640, 'the "Loading…" paint\'s scroll did not overwrite it');
});

test('two projects keep their own position; a repaint keeps the one on screen', async () => {
  await open({ focus: 'p-hedge' });
  assert.equal(top, 0);
  scrollTo(300);
  await open({ focus: 'p-orchard' });
  assert.equal(pageShown(), 'p-orchard');
  assert.equal(top, 640);
  assert.equal(keptPage('p-hedge'), 300, 'kept when another page opens');
  scrollTo(700);
  window.dispatchEvent(new window.CustomEvent('oar:relay-connected'));
  await wait(500);
  assert.equal(top, 700, 'a reload of the page in place keeps it');
  await open({ focus: 'hedge' });
  assert.equal(pageShown(), 'p-hedge', 'opened by its key');
  assert.equal(top, 300, 'the id\'s position');
  assert.equal(keptPage('p-orchard'), 700);
  openConversation();
});

test('back at the top, the entry goes; the app sent to the background keeps the position without a leave', async () => {
  await open({ focus: 'p-hedge' });
  assert.equal(top, 300);
  scrollTo(0);
  openConversation();
  assert.equal(keptPage('p-hedge'), null);
  await open({ focus: 'p-hedge' });
  scrollTo(120);
  window.dispatchEvent(new window.Event('pagehide'));
  assert.equal(keptPage('p-hedge'), 120, 'a reload or the app closed keeps it');
  assert.equal(ui.isProjectsViewActive(), true);
  openConversation();
});

test('a slice asked for (the Inbox\'s Reopen) shows that slice, not where the page was left', async () => {
  await open({ focus: 'p-orchard', slice: 'slc_plum' });
  assert.equal(pageShown(), 'p-orchard');
  assert.equal(top, 0, 'the kept position is not put back');
  const row = messages.querySelector('.project-slice[data-slice-id="slc_plum"]');
  assert.ok(row, 'the slice\'s row');
  row.scrollIntoView = () => { top = 410; };
  assert.equal(ui.scrollToProjectSlice('slc_plum'), true);
  assert.equal(top, 410);
  assert.equal(ui.scrollToProjectSlice('slc_gone'), false, 'a slice not on the page');
  openConversation();
  assert.equal(keptPage('p-orchard'), 410, 'where it was left is the slice now');
  await open({ focus: 'p-orchard' });
  assert.equal(top, 410);
  openConversation();
});

test('the Inbox\'s Reopen shows the slice even when no dialog opens (the slice changed meanwhile)', async () => {
  await open({ focus: 'p-orchard', slice: 'slc_pear' });
  assert.equal(top, 0, 'the kept position is not put back');
  const row = messages.querySelector('.project-slice[data-slice-id="slc_pear"]');
  row.scrollIntoView = () => { top = 260; };
  // Not verified: the page offers no Reopen for it, and says so to the Inbox.
  assert.equal(window.openProjectSliceReopen('slc_pear'), false);
  assert.equal(top, 260, 'scrolled to the slice anyway');
  openConversation();
  assert.equal(keptPage('p-orchard'), 260);
});

test('the list keeps its own position; back from a page it shows the project\'s row', async () => {
  await open({ focus: 'p-hedge' });
  messages.querySelector('[data-page-action="back"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.ok(messages.querySelector(':scope > .projects-view'), 'the list');
  assert.equal(keptPage('p-hedge'), 120, 'the page\'s position is kept on ← Projects');
  scrollTo(220);
  openConversation();
  assert.equal(keptList(), 220);
  await open();
  assert.ok(messages.querySelector(':scope > .projects-view'), 'opened at the list (← Projects forgot the page)');
  assert.equal(top, 220, 'where the list was');
  // From the list to a page and back: the page's own position, then the row.
  messages.querySelector('.project-row[data-project-id="p-orchard"] .project-state').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.equal(pageShown(), 'p-orchard');
  assert.equal(top, 260);
  assert.equal(keptList(), 220, 'the list\'s position kept when a page opens from it');
  window.closeProjectPageView();
  await wait();
  assert.equal(messages.querySelector('.project-row.is-focused')?.dataset.projectId, 'p-orchard');
  ui.leaveProjectsView();
});
