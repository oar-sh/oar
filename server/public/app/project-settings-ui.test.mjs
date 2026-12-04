import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// The settings fold on a project's page against the real index.html, with the
// project routes faked: what each button sends, and what the page does with
// the answer.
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
const confirms = [];
let confirmAnswer = true;
window.confirm = (text) => { confirms.push(text); return confirmAnswer; };

const SELF = 'instance-bench';
let project = null;
let pending = 0;
function resetProject() {
  project = { id: 'prj_walnut', key: 'walnut', name: 'Walnut', goal: 'Beds', state: 'active', version: 4, pausedUntil: null, pauseNote: null, archived: false, moving: false, repo: { url: 'https://git.example.test/walnut.git', branch: 'main' }, staleDays: 14 };
  pending = 0;
}
resetProject();
let move = null;
function pageBody() {
  return {
    ok: true,
    relay: { id: SELF },
    project,
    readOnly: project.archived || project.moving,
    readOnlyReason: project.moving ? 'moving' : project.archived ? 'archived' : null,
    progress: { verified: 0, total: 0, dropped: 0, pendingChecks: 0, label: '0 of 0 verified' },
    currentMilestoneId: null,
    milestones: [],
    links: [],
    groups: [],
    verifications: [],
    activity: [{ id: 'self', self: true, reachable: true, sessions: [], cards: [] }],
    history: { entries: [], before: null, more: false },
    moveStuck: null,
    home: { self: true, relayId: SELF },
    move: project.moving ? move : null,
    pendingVerifications: pending,
  };
}

const requests = [];
// path suffix → [status, body] for the next answer.
const answers = new Map();
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : null;
  requests.push({ method, path: url.pathname, body });
  const key = `${method} ${url.pathname}`;
  if (answers.has(key)) {
    const [status, answer] = answers.get(key);
    answers.delete(key);
    return new Response(JSON.stringify(answer), { status, headers: { 'Content-Type': 'application/json' } });
  }
  return new Response(JSON.stringify(method === 'GET' && /^\/api\/projects\/[^/]+$/.test(url.pathname) ? pageBody() : { ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./project-page-ui.js');
const host = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = () => wait(60);
const repaint = () => ui.renderProjectPageInto(host);
ui.bindProjectPageHost(host, { back: () => {} });
const click = (selector) => host.querySelector(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
const fold = () => host.querySelector('.project-page .project-settings');
const notice = () => document.getElementById('relay-toast')?.textContent || document.getElementById('model-banner')?.textContent || '';
const writes = () => requests.filter((request) => request.method !== 'GET');
const typeInto = (name, value) => { fold().querySelector(`[name="${name}"]`).value = value; };

async function openFresh() {
  resetProject();
  move = null;
  ui.closeProjectPage();
  await ui.openProjectPage('prj_walnut', { repaint });
  await settle();
  requests.length = 0;
  confirms.length = 0;
  confirmAnswer = true;
}

test('the fold sits on the page, folded, with the project\'s values', async () => {
  await openFresh();
  const node = fold();
  assert.ok(node);
  assert.equal(node.open, false);
  assert.equal(node.dataset.mode, 'edit');
  assert.equal(node.querySelector('[name="name"]').value, 'Walnut');
  assert.ok(document.getElementById('project-settings-style'));
});

test('Save sends only what changed, with the version shown, and keeps typed values over a repaint', async () => {
  await openFresh();
  fold().open = true;
  typeInto('name', 'Walnut two');
  repaint();
  assert.equal(fold().open, true);
  assert.equal(fold().querySelector('[name="name"]').value, 'Walnut two');
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', state: 'active', version: 5 }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'PATCH', path: '/api/projects/prj_walnut', body: { name: 'Walnut two', version: 4 } }]);
  assert.match(notice(), /Saved\./);
});

test('Save with nothing changed sends nothing', async () => {
  await openFresh();
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes(), []);
  assert.match(notice(), /Nothing changed/);
});

test('a project changed meanwhile: the page shows the new values and says so', async () => {
  await openFresh();
  typeInto('name', 'Mine');
  project = { ...project, name: 'Theirs', version: 5 };
  answers.set('PATCH /api/projects/prj_walnut', [409, { ok: false, error: 'The project changed.', code: 'PROJECT_CONFLICT' }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.match(notice(), /changed meanwhile: it shows the new values now/);
  assert.equal(fold().dataset.version, '5');
  assert.equal(fold().querySelector('[name="name"]').value, 'Theirs');
});

test('a new repository with Verify cards waiting asks first; No sends nothing', async () => {
  await openFresh();
  pending = 2;
  await ui.openProjectPage('prj_walnut', { repaint });
  await settle();
  requests.length = 0;
  typeInto('repoBranch', 'release');
  confirmAnswer = false;
  click('[data-page-action="settings-save"]');
  await settle();
  assert.equal(confirms.length, 1);
  assert.match(confirms[0], /2 Verify cards wait on you/);
  assert.deepEqual(writes(), []);
  confirmAnswer = true;
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', version: 5, verificationsWithdrawn: 2 }]);
  click('[data-page-action="settings-save"]');
  await settle();
  assert.deepEqual(writes()[0].body, { repo: { url: 'https://git.example.test/walnut.git', branch: 'release' }, version: 4 });
  assert.match(notice(), /Saved\. 2 Verify cards were withdrawn\./);
});

test('Archive asks first, then Unarchive brings it back', async () => {
  await openFresh();
  confirmAnswer = false;
  click('[data-page-action="settings-archive"]');
  await settle();
  assert.deepEqual(writes(), []);
  confirmAnswer = true;
  project = { ...project };
  answers.set('PATCH /api/projects/prj_walnut', [200, { ok: true, projectId: 'prj_walnut', version: 5 }]);
  project.archived = true;
  project.version = 5;
  click('[data-page-action="settings-archive"]');
  await settle();
  assert.deepEqual(writes()[0].body, { version: 4, archived: true });
  assert.equal(fold().dataset.mode, 'archived');
  requests.length = 0;
  project = { ...project, archived: false, version: 6 };
  click('[data-page-action="settings-unarchive"]');
  await settle();
  assert.deepEqual(writes()[0].body, { version: 5, archived: false });
  assert.equal(fold().dataset.mode, 'edit');
});

test('the picker asks the relays only when opened; Move asks first and sends the chosen relay', async () => {
  await openFresh();
  assert.equal(requests.filter((request) => request.path.endsWith('/move-targets')).length, 0);
  answers.set('GET /api/projects/prj_walnut/move-targets', [200, { ok: true, targets: [{ relayId: 'relay-elm', name: 'elm', offered: true }, { relayId: 'relay-fig', name: 'fig', offered: false, reason: 'it does not answer' }] }]);
  click('[data-page-action="settings-targets"]');
  await settle();
  assert.deepEqual(requests.map((request) => `${request.method} ${request.path}`), ['GET /api/projects/prj_walnut/move-targets']);
  assert.deepEqual([...fold().querySelectorAll('select[name="toRelayId"] option')].map((node) => node.value), ['relay-elm']);
  assert.match(fold().querySelector('.project-settings-others').textContent, /fig: it does not answer/);

  confirmAnswer = false;
  click('[data-page-action="settings-move"]');
  await settle();
  assert.match(confirms[0], /Move "walnut" to elm\?/);
  assert.equal(writes().length, 0);

  confirmAnswer = true;
  answers.set('POST /api/projects/prj_walnut/move', [200, { ok: true, state: 'moving', unresolved: true, projectId: 'prj_walnut', toRelayId: 'relay-elm' }]);
  project = { ...project, moving: true, version: 5 };
  move = { toRelayId: 'relay-elm', toRelayName: 'elm', since: new Date().toISOString(), stuck: null };
  click('[data-page-action="settings-move"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'POST', path: '/api/projects/prj_walnut/move', body: { toRelayId: 'relay-elm' } }]);
  assert.match(notice(), /has not answered yet/);
  assert.equal(fold().dataset.mode, 'moving');
  assert.equal(fold().open, true);
  assert.match(fold().textContent, /Moving to elm since /);

  requests.length = 0;
  answers.set('POST /api/projects/prj_walnut/move/resolve', [200, { ok: true, state: 'cancelled', projectId: 'prj_walnut', toRelayId: 'relay-elm', code: 'PROJECT_MOVE_UNRESOLVED' }]);
  project = { ...project, moving: false, version: 6 };
  click('[data-page-action="settings-resolve"]');
  await settle();
  assert.deepEqual(writes(), [{ method: 'POST', path: '/api/projects/prj_walnut/move/resolve', body: {} }]);
  assert.match(notice(), /Cancelled: the project stays here\./);
  assert.equal(fold().dataset.mode, 'edit');
});

test('a refused move says why, and the project stays', async () => {
  await openFresh();
  answers.set('GET /api/projects/prj_walnut/move-targets', [200, { ok: true, targets: [{ relayId: 'relay-elm', name: 'elm', offered: true }] }]);
  click('[data-page-action="settings-targets"]');
  await settle();
  answers.set('POST /api/projects/prj_walnut/move', [409, { ok: false, error: 'Refused.', code: 'PROJECT_MOVE_REFUSED', details: { reason: 'not_paired' } }]);
  click('[data-page-action="settings-move"]');
  await settle();
  assert.match(notice(), /Not moved: that relay is not paired with this one now\. The project stays here\./);
  assert.equal(fold().dataset.mode, 'edit');
});
