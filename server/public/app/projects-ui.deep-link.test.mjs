import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// A link to a project's page (`?project=<id>`, a paired relay's "Open
// there"): the app opens Projects at that page once it is up, the session
// open by then the way back; the parameter leaves the address. The real
// index.html; GET /api/projects and a project's page faked.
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
window.openConversation = async (id) => { opened.push(id); };
window.renderConvList = () => {};

const project = (id, key) => ({ id, key, name: key, state: 'active', archived: false, groups: [], progress: { verified: 0, total: 1, dropped: 0, pendingChecks: 0, label: '0 of 1 verified' } });
const PAGES = {
  'p-orchard': { status: 200, body: { project: { ...project('p-orchard', 'orchard'), milestones: [] }, history: { entries: [], more: false }, relays: [] } },
  'remote/inst-b/p-pond': { status: 200, body: { relay: { id: 'inst-b' }, homeRelayId: 'inst-b', project: { ...project('p-pond', 'pond'), milestones: [] }, history: { entries: [], more: false }, activity: [], home: { name: 'relay B', self: false, relayId: 'inst-b', url: 'https://relay-b.example.com/' }, remoteAllowed: { ops: [] } } },
  'p-gone': { status: 404, body: { ok: false, error: 'no such project', code: 'PROJECT_NOT_FOUND' } },
  'p-binned': { status: 404, body: { ok: false, error: 'the project was deleted', code: 'PROJECT_DELETED' } },
  'p-moved': { status: 409, body: { ok: false, error: 'the project moved to another relay', code: 'PROJECT_MOVED', details: { homeRelayId: 'r-b', relay: { name: 'relay B', url: 'https://relay-b.example.com/oar/' } } } },
};
globalThis.fetch = async (rawUrl) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  let status = 200;
  let body = { ok: true };
  // A path step in an id resolves as one: `/api/projects/.` is the list, `..` no route.
  if (url.pathname === '/api/') return new Response('Cannot GET /api/', { status: 404 });
  if (url.pathname === '/api/projects' || url.pathname === '/api/projects/') {
    body = { relays: [{ id: 'self', name: 'bench-relay', self: true, reachable: true, projects: [project('p-orchard', 'orchard')], totals: null }] };
  } else if (url.pathname.startsWith('/api/projects/')) {
    const page = PAGES[decodeURIComponent(url.pathname.slice('/api/projects/'.length))] || PAGES['p-gone'];
    ({ status, body } = page);
  }
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

const store = await import('./store.js');
const view = await import('./projects-view.mjs');
const { readConversationDeepLink } = await import('./conversation-deep-link.mjs');
const mainViews = await import('./main-views.js');
const ui = await import('./projects-ui.js');
const bootstrapSource = await read('./bootstrap.js');

const messages = document.getElementById('messages');
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
function address(href) {
  const replaced = [];
  return {
    location: { href },
    history: { state: { oarPos: 3 }, replaceState: (state, title, path) => replaced.push({ state, path }) },
    replaced,
  };
}
function shown() {
  return {
    active: ui.isProjectsViewActive(),
    list: !!messages.querySelector(':scope > .projects-view'),
    page: messages.querySelector(':scope > .project-page .project-page-name')?.textContent || (messages.querySelector(':scope > .project-page') ? '(no name)' : ''),
  };
}
async function closeView() {
  if (ui.isProjectsViewActive()) await window.toggleProjectsView();
  await wait();
}

mainViews.startProjectsView();
await wait();

test('the link: its id read, the address without it; a project\'s address on another relay', () => {
  assert.deepEqual(view.readProjectDeepLink('http://localhost/?conv=c-1&project=p-orchard#top'), { projectId: 'p-orchard', cleanedPath: '/?conv=c-1#top' });
  assert.deepEqual(view.readProjectDeepLink('http://localhost/oar/?project='), { projectId: '', cleanedPath: '/oar/' });
  assert.deepEqual(view.readProjectDeepLink('http://localhost/?conv=c-1'), { projectId: '', cleanedPath: null });
  assert.deepEqual(view.readProjectDeepLink('not a url'), { projectId: '', cleanedPath: null });
  // A link with the parameter twice: the first one counts, and both leave the address.
  assert.deepEqual(view.readProjectDeepLink('http://localhost/?project=p-orchard&conv=c-1&project=p-other'), { projectId: 'p-orchard', cleanedPath: '/?conv=c-1' });
  // `&relay=`: a paired relay's project, read here; it leaves the address too.
  assert.deepEqual(view.readProjectDeepLink('http://localhost/?relay=inst-b&conv=c-1&project=p-pond'), { projectId: 'p-pond', relayId: 'inst-b', cleanedPath: '/?conv=c-1' });
  assert.deepEqual(view.readProjectDeepLink('http://localhost/?project=p-pond&relay='), { projectId: 'p-pond', relayId: '', cleanedPath: '/' });
  assert.equal(view.projectThereUrl('https://relay-b.example.com/oar/', 'p-1'),'https://relay-b.example.com/oar/?project=p-1');
  assert.equal(view.projectThereUrl('https://relay-b.example.com', 'p 1&x'), 'https://relay-b.example.com/?project=p+1%26x');
  assert.equal(view.projectThereUrl('https://relay-b.example.com/', ''), 'https://relay-b.example.com/');
  assert.equal(view.projectThereUrl('javascript:alert(1)', 'p-1'), '');
});

test('a paired relay\'s rows each open their project there; the relay\'s own link only while it shows no row', () => {
  const relays = [
    { id: 'self', self: true, projects: [project('p-orchard', 'orchard')] },
    { id: 'r-b', name: 'relay B', url: 'https://relay-b.example.com/', reachable: true, projects: [project('p-pond', 'pond'), project('p-weir', 'weir')] },
    { id: 'r-c', name: 'relay C', url: 'https://relay-c.example.com/', reachable: true, projects: [] },
  ];
  const model = view.projectsModel({ relays });
  assert.deepEqual(model.sections.map((section) => section.url), ['', '', 'https://relay-c.example.com/']);
  assert.deepEqual(model.sections[0].rows.map((row) => row.url), ['']);
  assert.deepEqual(model.sections[1].rows.map((row) => row.url), ['https://relay-b.example.com/?project=p-pond', 'https://relay-b.example.com/?project=p-weir']);
  const root = view.renderProjects(document, { relays });
  const links = [...root.querySelectorAll('a.projects-open-there')].map((link) => [link.closest('.project-row')?.dataset.projectId || 'section', link.getAttribute('href'), link.getAttribute('aria-label'), link.target]);
  assert.deepEqual(links, [
    ['p-pond', 'https://relay-b.example.com/?project=p-pond', 'Open pond on relay B, its home, to edit it', '_blank'],
    ['p-weir', 'https://relay-b.example.com/?project=p-weir', 'Open weir on relay B, its home, to edit it', '_blank'],
    ['section', 'https://relay-c.example.com/', 'Open relay C', '_blank'],
  ]);
  assert.ok(root.querySelector('.project-row[data-project-id="p-pond"]').classList.contains('is-read-only'));
  assert.equal(root.querySelector('.project-row[data-project-id="p-orchard"] a'), null);
});

test('?project= with ?conv=: the page opens over the session, the address keeps conv only, and one tap goes back to it', async () => {
  store.setCurrentConv('c-1');
  const link = address('http://localhost/?conv=c-1&project=p-orchard');
  assert.equal(await ui.openProjectFromAddress(link), true);
  await wait();
  assert.deepEqual(link.replaced, [{ state: { oarPos: 3 }, path: '/?conv=c-1' }], 'the entry keeps its state');
  assert.deepEqual(shown(), { active: true, list: false, page: 'orchard' });
  assert.ok(document.body.classList.contains('project-page-open'));
  await closeView();
  assert.equal(opened.at(-1), 'c-1');
});

test('an unknown or deleted project: the list, with a short note, not an error page', async () => {
  const notHere = tEn('projects.link.notHere');
  for (const [id, note] of [['p-gone', notHere], ['p-binned', tEn('projects.link.deleted')], ['.', notHere], ['..', notHere]]) {
    await ui.openProjectFromAddress(address(`http://localhost/?project=${id}`));
    await wait();
    assert.deepEqual(shown(), { active: true, list: true, page: '' }, id);
    assert.equal(document.body.classList.contains('project-page-open'), false);
    assert.match(document.getElementById('relay-toast')?.textContent || '', new RegExp(note.replace('.', '\\.')));
    await closeView();
  }
});

test('already open at that project: it stays open, not toggled shut', async () => {
  await ui.openProjectFromAddress(address('http://localhost/?project=p-orchard'));
  await wait();
  const page = messages.querySelector(':scope > .project-page');
  await ui.openProjectFromAddress(address('http://localhost/?project=p-orchard'));
  await wait();
  assert.deepEqual(shown(), { active: true, list: false, page: 'orchard' });
  assert.equal(messages.querySelector(':scope > .project-page'), page, 'the same page');
  // From the list, the link opens the page too.
  window.closeProjectPageView();
  await wait();
  await ui.openProjectFromAddress(address('http://localhost/?project=p-orchard'));
  await wait();
  assert.deepEqual(shown(), { active: true, list: false, page: 'orchard' });
  await closeView();
});

test('a project that moved: its page links to it on the relay it went to', async () => {
  await ui.openProjectFromAddress(address('http://localhost/?project=p-moved'));
  await wait();
  assert.equal(messages.querySelector(':scope > .project-page .project-page-open-there')?.getAttribute('href'), 'https://relay-b.example.com/oar/?project=p-moved');
  await closeView();
});

test('?project=&relay=: a paired relay\'s page, read through this relay, kept as the project open last', async () => {
  const link = address('http://localhost/?project=p-pond&relay=inst-b');
  assert.equal(await ui.openProjectFromAddress(link), true);
  await wait();
  assert.deepEqual(link.replaced.map((entry) => entry.path), ['/']);
  assert.deepEqual(shown(), { active: true, list: false, page: 'pond' });
  assert.equal(messages.querySelector(':scope > .project-page a.project-page-home-link')?.getAttribute('href'), 'https://relay-b.example.com/?project=p-pond');
  assert.deepEqual(view.readLastProject(window.localStorage), { relayId: 'inst-b', projectId: 'p-pond', remote: true });
  await closeView();
  window.localStorage.removeItem(view.LAST_PROJECT_KEY);
});

test('no ?project=: nothing opens and the address stays', async () => {
  const link = address('http://localhost/?conv=c-1');
  assert.equal(await ui.openProjectFromAddress(link), false);
  assert.deepEqual(link.replaced, []);
  assert.equal(ui.isProjectsViewActive(), false);
});

test('a relay without the link reads no conversation from it: it opens its last session, as before', () => {
  assert.deepEqual(readConversationDeepLink('http://localhost/?project=p-orchard'), { conversationId: '', cleanedPath: null });
});

test('the boot opens the link last, after the session the address or the last visit names', () => {
  const start = bootstrapSource.indexOf('const pushConversationId = consumePushConversationDeepLink();');
  const push = bootstrapSource.indexOf('await openConversation(pushConversationId', start);
  const link = bootstrapSource.indexOf('void openProjectFromAddress();', start);
  assert.ok(start > 0 && push > start && link > push, 'after the conversation opens');
  assert.ok(bootstrapSource.indexOf('await loadConversations({ openLast: !pushConversationId });', start) < link);
});
