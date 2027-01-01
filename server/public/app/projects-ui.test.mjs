import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// The Projects view, the sidebar's project lines and the group menu's
// project items against the real index.html, with GET /api/projects faked.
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

const SELF = 'instance-bench';
const HOSTILE = '<img src=x onerror="window.hit=1">Walnut';
const LONG = `Hedge ${'along the north wall '.repeat(5)}`;
function project(key, extra = {}) {
  return {
    id: `p-${key}`, key, name: key, state: 'active', pausedUntil: null, archived: false, currentMilestone: null,
    progress: { verified: 1, total: 2, dropped: 0, pendingChecks: 0, label: '1 of 2 verified' }, groups: [], ...extra,
  };
}
let selfProjects = [
  project('walnut', { name: HOSTILE, groups: [{ relayId: SELF, groupId: 'g-beds', addedAt: '2026-12-01T10:00:00.000Z' }] }),
  project('sketch', { groups: [{ relayId: SELF, groupId: 'g-beds', addedAt: '2026-12-02T10:00:00.000Z' }] }),
  project('hedge', { name: LONG }),
  // A draft: no line under the group, never in the picker.
  project('plan', { state: 'draft', progress: null, groups: [{ relayId: SELF, groupId: 'g-shed', addedAt: '2026-12-01T09:00:00.000Z' }] }),
];
const requests = [];
// This relay's groups on a paired relay's projects, and what the paired relay adds to its section.
let remoteGroupLinks = null;
let labExtra = {};
globalThis.fetch = async (rawUrl, options = {}) => {
  const url = new URL(String(rawUrl), 'http://localhost/');
  requests.push({ method: options.method || 'GET', path: url.pathname, search: url.search, body: options.body ? JSON.parse(options.body) : null });
  let body = { ok: true };
  if (url.pathname === '/api/projects') {
    const self = { id: 'self', relayId: SELF, name: 'bench-relay', self: true, reachable: true, projects: selfProjects, totals: null, ...(remoteGroupLinks ? { remoteGroupLinks } : {}) };
    body = url.searchParams.get('scope') === 'self'
      ? { relays: [self] }
      : { relays: [self, { id: 'r-lab', name: 'lab-relay', url: 'https://relay-b.example.test', reachable: true, projects: [project('fence')], ...labExtra }] };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const ui = await import('./projects-ui.js');
const messages = document.getElementById('messages');
const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const reads = () => requests.filter((request) => request.path === '/api/projects');

function sidebar() {
  const list = document.getElementById('conv-list');
  list.innerHTML = `
    <div class="conv-item conv-group-head" data-group-id="g-beds"><div class="conv-title">Beds</div></div>
    <div class="conv-item conv-group-head conv-group-synthetic" data-group-id="g-shed"><div class="conv-title">Shed</div></div>`;
  return list;
}

test('at boot the sidebar reads this relay only: ?scope=self, no paired relay asked', async () => {
  ui.startProjects();
  await wait(20);
  assert.deepEqual(reads().map((request) => request.search), ['?scope=self']);
});

test('a group with projects attached gets a line, the first attached and "+1"; one without, or on a draft only, gets none', async () => {
  const list = sidebar();
  ui.decorateGroupProjectLines(list);
  const line = list.querySelector('[data-group-id="g-beds"] .conv-project-line');
  assert.equal(line.dataset.projectId, 'p-walnut');
  assert.equal(line.querySelector('.conv-project-name').textContent, HOSTILE);
  assert.equal(line.querySelector('.conv-project-label').textContent, '1 of 2 verified');
  assert.equal(line.querySelector('.conv-project-more').textContent, '+1');
  assert.equal(list.querySelector('img'), null);
  assert.equal(list.querySelector('[data-group-id="g-shed"] .conv-project-line'), null);
  ui.decorateGroupProjectLines(list);
  assert.equal(list.querySelectorAll('.conv-project-line').length, 1, 'painted again: still one line');
});

test('a click on the line opens the Projects view at that project, not the row\'s own action', async () => {
  const list = sidebar();
  ui.decorateGroupProjectLines(list);
  let rowClicks = 0;
  list.querySelector('[data-group-id="g-beds"]').addEventListener('click', () => { rowClicks += 1; });
  const asked = [];
  window.toggleProjectsView = (options) => { asked.push(options); };
  list.querySelector('.conv-project-line').click();
  assert.deepEqual(asked, [{ focus: 'p-walnut' }]);
  assert.equal(rowClicks, 0);
});

test('the group menu: attach while a project can take the group, detach per attached project', () => {
  assert.deepEqual(ui.projectGroupMenuItems('g-beds').map((item) => [item.id, item.label]), [
    ['project-attach', tEn('projects.group.attach')],
    ['project-detach-p-walnut', `Detach from ${HOSTILE}`],
    ['project-detach-p-sketch', 'Detach from sketch'],
  ]);
  assert.deepEqual(ui.projectGroupMenuItems('g-shed').map((item) => item.id), ['project-attach']);
});

test('attaching from the picker and detaching send the routes, and the list reloads', async () => {
  const before = requests.length;
  ui.projectGroupMenuItems('g-shed')[0].onSelect();
  const choices = [...document.querySelectorAll('#summary-modal-body .projects-attach-choice')];
  assert.deepEqual(choices.map((button) => button.dataset.projectId), ['p-walnut', 'p-sketch', 'p-hedge']);
  assert.equal(document.querySelector('#summary-modal-body img'), null, 'a name is text in the picker too');
  assert.equal(choices[2].textContent, `${LONG.slice(0, 59)}… · Active`, 'a long name is clipped as in the menu');
  choices[2].click();
  await wait(20);
  ui.projectGroupMenuItems('g-beds').find((item) => item.id === 'project-detach-p-sketch').onSelect();
  await wait(20);
  const sent = requests.slice(before).filter((request) => request.method !== 'GET');
  assert.deepEqual(sent, [
    { method: 'POST', path: '/api/projects/p-hedge/groups', search: '', body: { groupId: 'g-shed' } },
    { method: 'DELETE', path: '/api/projects/p-sketch/groups/g-beds', search: '', body: null },
  ]);
  assert.ok(requests.slice(before).some((request) => request.path === '/api/projects'), 'reloaded');
});

test('the view: every relay, the name as text, the composer hidden; archived reloads with ?archived=1', async () => {
  await ui.toggleProjectsView();
  assert.equal(ui.isProjectsViewActive(), true);
  assert.ok(document.body.classList.contains('projects-view-active'));
  assert.ok(document.getElementById('input-area').hasAttribute('hidden'));
  assert.equal(reads().at(-1).search, '');
  assert.deepEqual([...messages.querySelectorAll('.projects-section')].map((node) => node.dataset.relayId), ['self', 'r-lab']);
  assert.equal(messages.querySelector('img'), null);
  assert.equal(messages.querySelector('.project-name').textContent, HOSTILE);
  assert.equal(document.getElementById('chat-title').textContent, tEn('projects.view.title'));
  const box = messages.querySelector('[data-projects-archived]');
  box.checked = true;
  box.dispatchEvent(new window.Event('change', { bubbles: true }));
  await wait(20);
  assert.equal(reads().at(-1).search, '?archived=1');
  assert.equal(messages.querySelector('[data-projects-archived]').checked, true);
});

test('projects_changed reloads once after a burst; a focus opens that project\'s page, and Back shows the list at its row', async () => {
  const count = reads().length;
  ui.noteProjectsChanged();
  ui.noteProjectsChanged();
  ui.noteProjectsChanged();
  await wait(500);
  assert.equal(reads().length, count + 1);
  await ui.toggleProjectsView({ focus: 'p-sketch' });
  assert.equal(ui.isProjectsViewActive(), true);
  assert.ok(messages.querySelector('.project-page'));
  assert.ok(requests.some((request) => request.path === '/api/projects/p-sketch'));
  messages.querySelector('[data-page-action="back"]').click();
  await wait(20);
  assert.equal(messages.querySelector('.project-page'), null);
  assert.equal(messages.querySelector('.project-row.is-focused').dataset.projectId, 'p-sketch');
});

test('leaving gives the composer back; closed, a change reloads only this relay\'s list', async () => {
  assert.equal(ui.leaveProjectsView(), true);
  assert.equal(ui.leaveProjectsView(), false);
  assert.ok(!document.body.classList.contains('projects-view-active'));
  assert.ok(!document.getElementById('input-area').hasAttribute('hidden'));
  await ui.refreshProjects();
  assert.equal(reads().at(-1).search, '?scope=self');
});

test('with no project on this relay the group menu stays as it was', async () => {
  selfProjects = [];
  await ui.refreshProjects();
  assert.deepEqual(ui.projectGroupMenuItems('g-beds'), []);
  const list = sidebar();
  ui.decorateGroupProjectLines(list);
  assert.equal(list.querySelector('.conv-project-line'), null);
});

test('a paired relay\'s project: its line opens its page from there, greyed it says why; attach and detach go to its owner write', async () => {
  const link = { homeRelayId: 'instance-lab', homeName: 'lab-relay', projectId: 'p-pear', projectKey: 'pear', projectName: 'Pear', groupId: 'g-beds', greyed: false };
  remoteGroupLinks = [link, { ...link, homeRelayId: 'instance-old', homeName: null, projectId: 'p-fig', projectName: 'Fig', groupId: 'g-shed', greyed: true }];
  labExtra = { relayId: 'instance-lab', projectsLevel: 5, remoteAllowed: { ops: ['group.attach', 'group.detach'] } };
  await ui.refreshProjects();
  const list = sidebar();
  ui.decorateGroupProjectLines(list);
  const asked = [];
  window.toggleProjectsView = (options) => { asked.push(options); };
  const pear = list.querySelector('[data-group-id="g-beds"] .conv-project-line');
  assert.equal(pear.querySelector('.conv-project-label').textContent, 'on lab-relay');
  pear.click();
  assert.deepEqual(asked, [{ focus: 'p-pear', relay: 'instance-lab', relayName: 'lab-relay' }]);
  const fig = list.querySelector('[data-group-id="g-shed"] .conv-project-line');
  assert.ok(fig.classList.contains('is-greyed'));
  fig.click();
  assert.equal(asked.length, 1, 'a greyed line opens nothing');

  // The menu: no detach of a greyed one; the paired relay's project once the full list named it.
  assert.deepEqual(ui.projectGroupMenuItems('g-shed'), []);
  assert.deepEqual(ui.projectGroupMenuItems('g-beds').map((item) => [item.id, item.label]), [['project-detach-p-pear', 'Detach from Pear (lab-relay)']]);
  const before = requests.length;
  ui.openAttachPicker('g-shed');
  await wait(20);
  const choices = [...document.querySelectorAll('#summary-modal-body .projects-attach-choice')];
  assert.deepEqual(choices.map((button) => [button.dataset.projectId, button.dataset.relayId, button.textContent]), [['p-fence', 'instance-lab', 'fence · on lab-relay · Active']]);
  assert.ok(requests.slice(before).some((request) => request.path === '/api/projects' && request.search === ''), 'the paired relays are asked for the picker');
  choices[0].click();
  await wait(20);
  ui.projectGroupMenuItems('g-beds').find((item) => item.id === 'project-detach-p-pear').onSelect();
  await wait(20);
  assert.deepEqual(requests.slice(before).filter((request) => request.method !== 'GET'), [
    { method: 'POST', path: '/api/projects/remote/instance-lab/p-fence/write', search: '', body: { op: 'group.attach', params: {}, body: { groupId: 'g-shed', relayId: SELF } } },
    { method: 'POST', path: '/api/projects/remote/instance-lab/p-pear/write', search: '', body: { op: 'group.detach', params: { groupId: 'g-beds', relayId: SELF }, body: {} } },
  ]);
  remoteGroupLinks = null;
  labExtra = {};
});

// ─── The list's own order ───────────────────────────────────────────────────

const ORDER_KEY = 'oar.projects.order';
const selfRows = () => [...messages.querySelectorAll('.projects-section.is-self li.project-row')];
const selfIds = () => selfRows().map((row) => row.dataset.projectId);
const kept = () => JSON.parse(localStorage.getItem(ORDER_KEY) || 'null');
const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });
// JSDOM lays nothing out: this relay's rows one every 40 px down a column.
function layOut() {
  const list = messages.querySelector('.projects-section.is-self ul.projects-list');
  selfRows().forEach((row, i) => { row.getBoundingClientRect = () => box(0, i * 40, 600, 36); });
  list.getBoundingClientRect = () => box(0, 0, 600, selfRows().length * 40);
  messages.getBoundingClientRect = () => box(0, -200, 600, 2000);
}
const press = (target, type, x, y) => target.dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));

test('the order button cycles Manual → A–Z → Z–A → Manual, keeps the mode in this browser and the focus on itself', async () => {
  selfProjects = [project('walnut'), project('apple'), project('hedge')];
  localStorage.removeItem(ORDER_KEY);
  await ui.toggleProjectsView();
  await wait(20);
  assert.deepEqual(selfIds(), ['p-walnut', 'p-apple', 'p-hedge'], 'as the relay lists them');
  const reading = reads().length;
  messages.querySelector('[data-projects-order]').click();
  assert.equal(messages.querySelector('[data-projects-order]').textContent, 'Order: A–Z');
  assert.equal(document.activeElement, messages.querySelector('[data-projects-order]'));
  assert.deepEqual(selfIds(), ['p-apple', 'p-hedge', 'p-walnut']);
  assert.equal(messages.querySelector('.project-row-menu'), null);
  assert.deepEqual(kept(), { v: 1, mode: 'name-asc', sections: {} });
  messages.querySelector('[data-projects-order]').click();
  assert.deepEqual(selfIds(), ['p-walnut', 'p-hedge', 'p-apple']);
  messages.querySelector('[data-projects-order]').click();
  assert.equal(kept().mode, 'manual');
  assert.deepEqual(selfIds(), ['p-walnut', 'p-apple', 'p-hedge']);
  assert.equal(reads().length, reading, 'painted from what it had: no reload');
});

test('Alt+↓ on a focused row moves it, keeps the focus on it and says where; Alt+↑ back; sorted, a note instead', async () => {
  const first = selfRows()[0];
  first.focus();
  first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
  assert.deepEqual(selfIds(), ['p-apple', 'p-walnut', 'p-hedge']);
  assert.equal(document.activeElement?.dataset.projectId, 'p-walnut', 'the focus stays on the moved row');
  assert.deepEqual(kept().sections[SELF].ids, ['p-apple', 'p-walnut', 'p-hedge']);
  await wait(80);
  assert.equal(messages.querySelector('.projects-live').textContent, 'Moved “walnut” to position 2 of 3');
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }));
  assert.deepEqual(selfIds(), ['p-walnut', 'p-apple', 'p-hedge']);
  // A–Z: Alt+↓ moves nothing.
  messages.querySelector('[data-projects-order]').click();
  const row = selfRows()[0];
  row.focus();
  row.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
  assert.deepEqual(selfIds(), ['p-apple', 'p-hedge', 'p-walnut']);
  assert.deepEqual(kept().sections[SELF].ids, ['p-walnut', 'p-apple', 'p-hedge'], 'the manual order waits unchanged');
  messages.querySelector('[data-projects-order]').click();
  messages.querySelector('[data-projects-order]').click();
  assert.deepEqual(selfIds(), ['p-walnut', 'p-apple', 'p-hedge']);
});

test('⋮ opens Move…, without the items that cannot apply, and Move to bottom moves the row', async () => {
  selfRows()[0].querySelector('.project-row-menu').click();
  const items = () => [...document.querySelectorAll('.context-menu [data-menu-item]')].map((item) => item.dataset.menuItem);
  assert.deepEqual(items(), ['project-move-down', 'project-move-bottom']);
  assert.equal(messages.querySelector('.project-page'), null, '⋮ opens no page');
  document.querySelector('.context-menu [data-menu-item="project-move-bottom"]').click();
  assert.deepEqual(selfIds(), ['p-apple', 'p-hedge', 'p-walnut']);
  assert.deepEqual(kept().sections[SELF].ids, ['p-apple', 'p-hedge', 'p-walnut']);
});

test('a drop keeps the order and paints once; a reload during the drag paints after it, a new project at the bottom', async () => {
  layOut();
  const [apple, , walnut] = selfRows();
  press(walnut, 'pointerdown', 30, 90);
  press(walnut, 'pointermove', 30, 98);
  assert.ok(document.querySelector('body > .project-drag-ghost'), 'dragging');
  selfProjects = [...selfProjects, project('quince')];
  await ui.refreshProjects();
  assert.equal(selfRows()[0], apple, 'held: the rows under the drag stay');
  assert.deepEqual(selfIds(), ['p-apple', 'p-hedge', 'p-walnut']);
  press(document, 'pointermove', 30, 5);
  press(document, 'pointerup', 30, 5);
  assert.equal(document.querySelector('.project-drag-ghost'), null);
  assert.deepEqual(selfIds(), ['p-walnut', 'p-apple', 'p-hedge', 'p-quince'], 'dropped above apple; the new one at the bottom');
  assert.deepEqual(kept().sections[SELF].ids, ['p-walnut', 'p-apple', 'p-hedge']);
  await wait(80);
  assert.equal(messages.querySelector('.projects-live').textContent, 'Moved “walnut” to position 1 of 3');
});

test('Enter on a focused row opens its page; another tab\'s order shows on the storage event', async () => {
  localStorage.setItem(ORDER_KEY, JSON.stringify({ v: 1, mode: 'manual', sections: { [SELF]: { ids: ['p-quince', 'p-hedge'], at: 1 } } }));
  window.dispatchEvent(new window.StorageEvent('storage', { key: ORDER_KEY }));
  assert.deepEqual(selfIds(), ['p-quince', 'p-hedge', 'p-walnut', 'p-apple'], 'the rest in the relay\'s order');
  const row = selfRows()[1];
  row.focus();
  row.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await wait(20);
  assert.ok(messages.querySelector('.project-page'), 'its page');
  assert.equal(requests.at(-1).path, '/api/projects/p-hedge');
  messages.querySelector('[data-page-action="back"]').click();
  await wait(20);
  ui.leaveProjectsView();
  localStorage.removeItem(ORDER_KEY);
});
