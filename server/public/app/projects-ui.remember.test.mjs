import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// Projects opens again at the project whose page was open last in this
// browser: a link still wins, one that is gone, archived, moved or another
// relay's shows the list without a note and is forgotten, and "← Projects"
// or Back means the list next time. The real index.html; GET /api/projects
// and the project pages faked.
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
const project = (id, key, extra = {}) => ({ id, key, name: key, state: 'active', archived: false, groups: [], progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 0, label: '0 of 1 verified' }, ...extra });
const page = (id, key, extra = {}) => ({ status: 200, body: { relay: { id: RELAY }, project: project(id, key, extra), milestones: [], history: { entries: [], more: false }, ...(extra.archived ? { readOnly: true, readOnlyReason: 'archived' } : {}) } });
const PAGES = {
  'p-orchard': page('p-orchard', 'orchard'),
  'p-hedge': page('p-hedge', 'hedge'),
  // The relay finds a project by its key too.
  hedge: page('p-hedge', 'hedge'),
  'p-attic': page('p-attic', 'attic', { archived: true }),
  'p-gone': { status: 404, body: { ok: false, error: 'no such project', code: 'PROJECT_NOT_FOUND' } },
  'p-binned': { status: 404, body: { ok: false, error: 'the project was deleted', code: 'PROJECT_DELETED' } },
  'p-moved': { status: 409, body: { ok: false, error: 'the project moved to another relay', code: 'PROJECT_MOVED', details: { relay: { name: 'relay B', url: 'https://relay-b.example.com/' } } } },
  // No answer of the project: the network, a timeout, a 5xx, an offline relay.
  'p-unplugged': { throws: () => new TypeError('Failed to fetch') },
  'p-slow': { throws: () => new window.DOMException('The operation timed out.', 'TimeoutError') },
  'p-silent': { status: 502, body: {} },
  'p-dark': { status: 503, body: { ok: false, error: 'the relay is offline', code: 'REMOTE_RELAY_OFFLINE' } },
};
const pageReads = [];
globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  let status = 200;
  let body = { ok: true };
  if (url.pathname === '/api/projects') {
    body = { relays: [{ id: 'self', relayId: RELAY, name: 'bench-relay', self: true, reachable: true, projects: [project('p-orchard', 'orchard'), project('p-hedge', 'hedge')], totals: null }] };
  } else if (url.pathname.startsWith('/api/projects/')) {
    const id = decodeURIComponent(url.pathname.slice('/api/projects/'.length));
    pageReads.push(id);
    const answer = PAGES[id] || PAGES['p-gone'];
    if (answer.throws) throw answer.throws();
    ({ status, body } = answer);
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const store = await import('./store.js');
const { LAST_PROJECT_KEY } = await import('./projects-view.mjs');
const mainViews = await import('./main-views.js');
const ui = await import('./projects-ui.js');

const messages = document.getElementById('messages');
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const kept = () => JSON.parse(window.localStorage.getItem(LAST_PROJECT_KEY) || 'null');
const remember = (projectId, relayId = RELAY) => window.localStorage.setItem(LAST_PROJECT_KEY, JSON.stringify({ relayId, projectId, at: 1 }));
const toast = () => document.getElementById('relay-toast')?.textContent || '';
function shown() {
  return {
    active: ui.isProjectsViewActive(),
    list: !!messages.querySelector(':scope > .projects-view'),
    page: messages.querySelector(':scope > .project-page .project-page-name')?.textContent || (messages.querySelector(':scope > .project-page') ? '(no name)' : ''),
  };
}
// The Projects button: opens the view, or leaves it.
async function tap() {
  await window.toggleProjectsView();
  await wait();
}
async function leave() {
  if (ui.isProjectsViewActive()) await window.toggleProjectsView();
  await wait();
}
const address = (href) => ({ location: { href }, history: { state: null, replaceState() {} } });

mainViews.startProjectsView();
await wait();

test('a first visit: Projects opens at the list, and keeps nothing', async () => {
  window.localStorage.removeItem(LAST_PROJECT_KEY);
  store.setCurrentConv(null);
  await tap();
  assert.deepEqual(shown(), { active: true, list: true, page: '' });
  assert.equal(kept(), null);
  await leave();
});

test('a project opened from the list is kept with its relay; leaving Projects and opening it again shows that project', async () => {
  await tap();
  const row = messages.querySelector('.project-row[data-project-id="p-hedge"]');
  row.querySelector('.project-state').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.deepEqual(shown(), { active: true, list: false, page: 'hedge' });
  assert.deepEqual({ ...kept(), at: 0 }, { relayId: RELAY, projectId: 'p-hedge', at: 0 });
  await leave();
  assert.equal(shown().active, false);
  assert.equal(kept()?.projectId, 'p-hedge', 'leaving Projects keeps it');
  await tap();
  assert.deepEqual(shown(), { active: true, list: false, page: 'hedge' }, 'opened again at that project');
  assert.ok(document.body.classList.contains('project-page-open'), 'its page has its back entry');
  // Back from it goes to the list, at its row.
  window.closeProjectPageView();
  await wait();
  assert.equal(messages.querySelector('.project-row.is-focused')?.dataset.projectId, 'p-hedge');
  await leave();
});

test('a fresh page load (the app or the relay restarted): the kept project opens', async () => {
  remember('p-orchard');
  await tap();
  assert.deepEqual(shown(), { active: true, list: false, page: 'orchard' });
  assert.equal(kept()?.projectId, 'p-orchard');
  await leave();
});

test('a link (?project=) wins over the kept project, and is kept in its place', async () => {
  remember('p-orchard');
  await ui.openProjectFromAddress(address('http://localhost/?project=p-hedge'));
  await wait();
  assert.deepEqual(shown(), { active: true, list: false, page: 'hedge' });
  assert.equal(kept()?.projectId, 'p-hedge');
  await leave();
  // A group's project line in the sidebar names its project too.
  remember('p-orchard');
  await window.toggleProjectsView({ focus: 'p-hedge' });
  await wait();
  assert.deepEqual(shown(), { active: true, list: false, page: 'hedge' });
  await leave();
});

test('a link that names the project by its key keeps the project\'s id, not the key', async () => {
  remember('p-orchard');
  await ui.openProjectFromAddress(address('http://localhost/?project=hedge'));
  await wait();
  assert.deepEqual(shown(), { active: true, list: false, page: 'hedge' });
  assert.equal(kept()?.projectId, 'p-hedge');
  await leave();
  const reads = pageReads.length;
  await tap();
  assert.deepEqual(pageReads.slice(reads).filter((id) => id.endsWith('hedge')), ['p-hedge'], 'opened again by its id');
  assert.equal(shown().page, 'hedge');
  await leave();
});

test('"← Projects" means the list: the next open shows the list, not that project', async () => {
  remember('p-orchard');
  await tap();
  assert.equal(shown().page, 'orchard');
  messages.querySelector('[data-page-action="back"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait();
  assert.deepEqual(shown(), { active: true, list: true, page: '' });
  assert.equal(kept(), null, 'forgotten');
  await leave();
  await tap();
  assert.deepEqual(shown(), { active: true, list: true, page: '' }, 'the list');
  await leave();
});

test('Back goes the same way: the list next time', async () => {
  remember('p-orchard');
  await tap();
  assert.equal(shown().page, 'orchard');
  window.closeProjectPageView();
  await wait();
  assert.equal(kept(), null);
  await leave();
  await tap();
  assert.deepEqual(shown(), { active: true, list: true, page: '' });
  await leave();
});

test('a kept project that is gone, deleted, moved, archived, or another relay\'s: the list, no note, and it is forgotten', async () => {
  const cases = [['p-gone'], ['p-binned'], ['p-moved'], ['p-attic'], ['p-orchard', 'instance-elsewhere']];
  for (const [id, relayId] of cases) {
    const label = `${id}${relayId ? ` of ${relayId}` : ''}`;
    const toastNode = document.getElementById('relay-toast');
    if (toastNode) toastNode.textContent = '';
    remember(id, relayId);
    const reads = pageReads.length;
    await tap();
    assert.ok(pageReads.slice(reads).includes(id), `${label}: asked for`);
    assert.deepEqual(shown(), { active: true, list: true, page: '' }, label);
    assert.equal(document.body.classList.contains('project-page-open'), false, `${label}: no page entry left`);
    assert.equal(toast(), '', `${label}: no note`);
    assert.equal(kept(), null, `${label}: forgotten`);
    await leave();
    await tap();
    assert.deepEqual(shown(), { active: true, list: true, page: '' }, `${label}: the list again`);
    await leave();
  }
});

// No answer says nothing of the project: the list for this open, the project
// kept, and the next open asks again (and shows it once it answers).
async function keptThroughFailure(id) {
  remember(id);
  const reads = pageReads.length;
  await tap();
  assert.ok(pageReads.slice(reads).includes(id), 'asked for');
  assert.deepEqual(shown(), { active: true, list: true, page: '' }, 'the list');
  assert.equal(document.body.classList.contains('project-page-open'), false, 'no page entry left');
  assert.equal(kept()?.projectId, id, 'still kept');
  await leave();
  const failing = PAGES[id];
  const again = pageReads.length;
  try {
    PAGES[id] = page(id, `${id}-back`);
    await tap();
    assert.ok(pageReads.slice(again).includes(id), 'asked again');
    assert.deepEqual(shown(), { active: true, list: false, page: `${id}-back` }, 'opened once it answers');
    assert.equal(kept()?.projectId, id);
    await leave();
  } finally {
    PAGES[id] = failing;
    window.localStorage.removeItem(LAST_PROJECT_KEY);
  }
}

test('a kept project the relay cannot be reached for (a network error): the list, and it stays kept', () => keptThroughFailure('p-unplugged'));
test('a kept project whose answer times out: the list, and it stays kept', () => keptThroughFailure('p-slow'));
test('a kept project answered with a 5xx: the list, and it stays kept', () => keptThroughFailure('p-silent'));
test('a kept project while the relay is offline: the list, and it stays kept', () => keptThroughFailure('p-dark'));

test('a project opened by hand without an answer: its page tells so, and the one kept before stays kept', async () => {
  remember('p-orchard');
  await window.toggleProjectsView({ focus: 'p-silent' });
  await wait();
  assert.equal(ui.isProjectsViewActive(), true);
  assert.ok(messages.querySelector(':scope > .project-page'), 'its page, with today\'s error');
  assert.equal(kept()?.projectId, 'p-orchard');
  await leave();
  await tap();
  assert.equal(shown().page, 'orchard');
  await leave();
});

test('an archived project opened by hand shows its page, but is not kept, and the one kept before is forgotten', async () => {
  remember('p-orchard');
  await window.toggleProjectsView({ focus: 'p-attic' });
  await wait();
  assert.deepEqual(shown(), { active: true, list: false, page: 'attic' });
  assert.equal(kept(), null);
  await leave();
  await tap();
  assert.deepEqual(shown(), { active: true, list: true, page: '' });
  await leave();
});

test('a link to a project that is not here forgets the kept one too, and still says so', async () => {
  remember('p-orchard');
  await ui.openProjectFromAddress(address('http://localhost/?project=p-gone'));
  await wait();
  assert.deepEqual(shown(), { active: true, list: true, page: '' });
  assert.match(toast(), new RegExp(escapeRe(tEn('projects.link.notHere'))));
  assert.equal(kept(), null);
  await leave();
});

test('storage that throws for the kept project: Projects opens at the list, and a project still opens', async () => {
  const proto = Object.getPrototypeOf(window.localStorage);
  const saved = { getItem: proto.getItem, setItem: proto.setItem, removeItem: proto.removeItem };
  // Only this key: the rest of the app reads its own keys as before.
  const refuse = (name) => function guarded(key, ...rest) {
    if (key === LAST_PROJECT_KEY) throw new window.DOMException('quota', 'QuotaExceededError');
    return saved[name].call(this, key, ...rest);
  };
  try {
    Object.assign(proto, { getItem: refuse('getItem'), setItem: refuse('setItem'), removeItem: refuse('removeItem') });
    await tap();
    assert.deepEqual(shown(), { active: true, list: true, page: '' });
    await window.toggleProjectsView({ focus: 'p-hedge' });
    await wait();
    assert.deepEqual(shown(), { active: true, list: false, page: 'hedge' });
    await leave();
    await tap();
    assert.deepEqual(shown(), { active: true, list: true, page: '' });
    await leave();
  } finally {
    Object.assign(proto, saved);
  }
  window.localStorage.setItem(LAST_PROJECT_KEY, '{not json');
  await tap();
  assert.deepEqual(shown(), { active: true, list: true, page: '' }, 'broken data: the list');
  await leave();
});
