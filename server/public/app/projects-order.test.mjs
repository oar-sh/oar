import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import {
  nextOrderMode,
  orderKeyOf,
  orderModeText,
  orderRows,
  PROJECT_ORDER_KEY,
  PROJECT_ORDER_MAX_IDS,
  PROJECT_ORDER_MAX_SECTIONS,
  projectMoveOrder,
  projectMoveStep,
  projectsModel,
  readProjectOrder,
  renderProjects,
  writeProjectOrder,
} from './projects-view.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The Projects list's own order, kept in this browser: the entry, how rows
// are put in order, the moves, and what the view draws for each mode.

const { document: doc, localStorage: domStorage } = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' }).window;

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    get map() { return map; },
  };
}
const throwing = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('denied'); } };
const row = (key, name = key, id = `prj_${key}`) => ({ id, key, name });
const ids = (rows) => rows.map((item) => item.id);
const DEFAULT = { mode: 'manual', sections: {} };

test('the entry: written and read back; v1 with mode and per relay ids and when', () => {
  const storage = memoryStorage();
  const kept = writeProjectOrder(storage, { mode: 'name-desc', sections: { 'relay-a': { ids: ['prj_c', 'prj_a'], at: 5 } } });
  assert.deepEqual(kept, { mode: 'name-desc', sections: { 'relay-a': { ids: ['prj_c', 'prj_a'], at: 5 } } });
  assert.deepEqual(JSON.parse(storage.getItem(PROJECT_ORDER_KEY)), { v: 1, mode: 'name-desc', sections: { 'relay-a': { ids: ['prj_c', 'prj_a'], at: 5 } } });
  assert.deepEqual(readProjectOrder(storage), kept);
  writeProjectOrder(domStorage, kept);
  assert.deepEqual(readProjectOrder(domStorage), kept, 'a real Storage');
});

test('a missing, broken, later or wrong entry reads as manual with nothing kept, part by part, and never throws', () => {
  const read = (text) => readProjectOrder(memoryStorage(text === undefined ? {} : { [PROJECT_ORDER_KEY]: text }));
  assert.deepEqual(read(undefined), DEFAULT);
  assert.deepEqual(read('{x'), DEFAULT);
  assert.deepEqual(read('null'), DEFAULT);
  assert.deepEqual(read('[1]'), DEFAULT);
  assert.deepEqual(read(JSON.stringify({ v: 2, mode: 'name-asc', sections: { a: { ids: ['p'], at: 1 } } })), DEFAULT, 'a later version');
  assert.deepEqual(read(JSON.stringify({ mode: 'name-asc' })), DEFAULT, 'no version');
  assert.deepEqual(read(JSON.stringify({ v: 1, mode: 'by-size', sections: { a: { ids: ['p'], at: 1 } } })), { mode: 'manual', sections: { a: { ids: ['p'], at: 1 } } }, 'a bad mode alone falls back');
  assert.deepEqual(read(JSON.stringify({ v: 1, mode: 'name-asc', sections: {
    good: { ids: [' p1 ', 'p2', 'p1', ''], at: 'soon', extra: true },
    numbers: { ids: [1, 2] },
    none: { at: 3 },
    text: { ids: 'p1' },
    __proto__: null,
  }, unknown: 1 })), { mode: 'name-asc', sections: { good: { ids: ['p1', 'p2'], at: 0 } } }, 'bad sections drop, ids trimmed and unique');
  assert.deepEqual(read(JSON.stringify({ v: 1, mode: 'manual', sections: [] })), DEFAULT);
  assert.deepEqual(readProjectOrder(throwing), DEFAULT, 'storage that throws');
  assert.deepEqual(readProjectOrder(null), DEFAULT);
});

test('a "__proto__" section is never kept', () => {
  const storage = memoryStorage({ [PROJECT_ORDER_KEY]: '{"v":1,"mode":"manual","sections":{"__proto__":{"ids":["p"],"at":1}}}' });
  const order = readProjectOrder(storage);
  assert.deepEqual(Object.keys(order.sections), []);
  assert.equal(Object.getPrototypeOf(order.sections), Object.prototype);
});

test('storage that throws on write: the order is answered, nothing kept, no error', () => {
  const order = { mode: 'name-asc', sections: { a: { ids: ['p'], at: 1 } } };
  assert.deepEqual(writeProjectOrder(throwing, order), order);
  assert.deepEqual(writeProjectOrder(null, order), order);
});

test('the caps: ids per section from the bottom, sections least recently written first', () => {
  const many = Array.from({ length: PROJECT_ORDER_MAX_IDS + 5 }, (_, i) => `prj_${i}`);
  const sections = { big: { ids: many, at: 999 } };
  for (let i = 0; i < PROJECT_ORDER_MAX_SECTIONS + 3; i += 1) sections[`relay-${i}`] = { ids: ['p'], at: i };
  const storage = memoryStorage();
  const kept = writeProjectOrder(storage, { mode: 'manual', sections });
  assert.equal(kept.sections.big.ids.length, PROJECT_ORDER_MAX_IDS);
  assert.deepEqual(kept.sections.big.ids.slice(-1), [`prj_${PROJECT_ORDER_MAX_IDS - 1}`]);
  assert.equal(Object.keys(kept.sections).length, PROJECT_ORDER_MAX_SECTIONS);
  for (const gone of ['relay-0', 'relay-1', 'relay-2', 'relay-3']) assert.equal(kept.sections[gone], undefined, gone);
  assert.ok(kept.sections['relay-4'] && kept.sections[`relay-${PROJECT_ORDER_MAX_SECTIONS + 2}`]);
  assert.deepEqual(readProjectOrder(storage), kept);
});

test('the modes: Manual → A–Z → Z–A → Manual, with their words', () => {
  assert.equal(nextOrderMode('manual'), 'name-asc');
  assert.equal(nextOrderMode('name-asc'), 'name-desc');
  assert.equal(nextOrderMode('name-desc'), 'manual');
  assert.equal(nextOrderMode('junk'), 'manual');
  assert.deepEqual(['manual', 'name-asc', 'name-desc', 'x'].map(orderModeText), [tEn('projects.order.manual'), tEn('projects.order.nameAsc'), tEn('projects.order.nameDesc'), tEn('projects.order.manual')]);
});

test('manual order: the kept ids first, new ones at the bottom in the relay\'s order, unknown ids ignored', () => {
  const rows = [row('a'), row('b'), row('c'), row('d')];
  assert.deepEqual(ids(orderRows(rows, null, 'manual')), ['prj_a', 'prj_b', 'prj_c', 'prj_d'], 'nothing kept: the relay\'s order');
  assert.deepEqual(ids(orderRows(rows, [], 'manual')), ['prj_a', 'prj_b', 'prj_c', 'prj_d']);
  assert.deepEqual(ids(orderRows(rows, ['prj_c', 'prj_gone', 'prj_a'], 'manual')), ['prj_c', 'prj_a', 'prj_b', 'prj_d']);
  assert.deepEqual(ids(orderRows(rows, ['prj_d', 'prj_d', 'prj_b'])), ['prj_d', 'prj_b', 'prj_a', 'prj_c'], 'manual by default, a repeated id counts once');
  assert.deepEqual(ids(rows), ['prj_a', 'prj_b', 'prj_c', 'prj_d'], 'the rows are not changed');
});

test('A–Z and Z–A: by the shown name, case and accents alike, numbers as numbers, ties by key then id; Z–A the exact reverse', () => {
  const rows = [
    row('k10', 'Plot 10'), row('k2', 'plot 2'), row('ka', 'Émile'), row('kb', 'emile'), row('kc', 'apple'),
    row('same', 'Twin', 'prj_2'), row('same', 'Twin', 'prj_1'), row('beta', 'beta'),
  ];
  const asc = ids(orderRows(rows, ['prj_k10'], 'name-asc'));
  assert.deepEqual(asc, ['prj_kc', 'prj_beta', 'prj_ka', 'prj_kb', 'prj_k2', 'prj_k10', 'prj_1', 'prj_2']);
  assert.deepEqual(ids(orderRows(rows, [], 'name-desc')), [...asc].reverse());
});

test('a move: the kept list completed with the shown ones, the hidden ones keep their places, no change is null', () => {
  // Kept: a, x (archived, not shown), b; shown: a, b and the new c.
  assert.deepEqual(projectMoveOrder(['a', 'x', 'b'], ['a', 'b', 'c'], 'c', 'a', 'before'), ['c', 'x', 'a', 'b']);
  assert.deepEqual(projectMoveOrder([], ['a', 'b', 'c'], 'a', 'c', 'after'), ['b', 'c', 'a'], 'nothing kept yet');
  assert.deepEqual(projectMoveOrder(['b', 'a'], ['a', 'b', 'n1', 'n2'], 'n2', 'n1', 'before'), ['b', 'a', 'n2', 'n1'], 'new ones get a place');
  assert.equal(projectMoveOrder(['a', 'b'], ['a', 'b'], 'a', 'b', 'before'), null, 'where it was');
  assert.equal(projectMoveOrder(['a', 'b'], ['a', 'b'], 'x', 'a', 'before'), null, 'not shown');
  assert.equal(projectMoveOrder('junk', ['a', 'b'], 'b', 'a', 'before').join(), 'b,a', 'a broken kept list counts as none');
});

test('Move up, down, to the top and bottom; none at its end', () => {
  const order = ['a', 'b', 'c'];
  assert.deepEqual(projectMoveStep(order, 'b', 'up'), { target: 'a', edge: 'before' });
  assert.deepEqual(projectMoveStep(order, 'b', 'down'), { target: 'c', edge: 'after' });
  assert.deepEqual(projectMoveStep(order, 'c', 'top'), { target: 'a', edge: 'before' });
  assert.deepEqual(projectMoveStep(order, 'a', 'bottom'), { target: 'c', edge: 'after' });
  assert.equal(projectMoveStep(order, 'a', 'up'), null);
  assert.equal(projectMoveStep(order, 'a', 'top'), null);
  assert.equal(projectMoveStep(order, 'c', 'down'), null);
  assert.equal(projectMoveStep(order, 'c', 'bottom'), null);
  assert.equal(projectMoveStep(order, 'x', 'up'), null);
  assert.equal(projectMoveStep(order, 'b', 'sideways'), null);
});

test('a section\'s order is kept under its relay\'s id; this relay without one under "self"', () => {
  assert.equal(orderKeyOf({ self: true, id: 'self', relayId: 'relay-a' }), 'relay-a');
  assert.equal(orderKeyOf({ self: true, id: 'self', relayId: null }), 'self');
  assert.equal(orderKeyOf({ id: 'r-b', relayId: 'relay-b' }), 'relay-b');
  assert.equal(orderKeyOf({ id: 'r-old' }), 'paired:r-old', 'an older paired relay never shares "self"');
});

const project = (key, name = key) => ({ id: `prj_${key}`, key, name, state: 'active', archived: false, progress: null, groups: [] });
const relays = () => [
  { id: 'self', relayId: 'relay-a', name: 'relay A', self: true, reachable: true, projects: [project('apple', 'Apple'), project('birch', 'birch'), project('cedar', 'Cedar')] },
  { id: 'r-b', relayId: 'relay-b', name: 'relay B', url: 'https://relay-b.example.test/', reachable: true, projects: [project('dune', 'Dune'), project('elm', 'Elm')] },
  { id: 'r-c', relayId: 'relay-c', name: 'relay C', url: 'https://relay-c.example.test/', reachable: true, projects: [project('fig', 'Fig')] },
];

test('the model sorts each section by its own kept order or by name', () => {
  const order = { mode: 'manual', sections: { 'relay-a': { ids: ['prj_cedar', 'prj_apple'], at: 1 }, 'relay-b': { ids: ['prj_elm'], at: 1 } } };
  const manual = projectsModel({ relays: relays(), order });
  assert.deepEqual(manual.sections.map((section) => [section.orderKey, ids(section.rows)]), [
    ['relay-a', ['prj_cedar', 'prj_apple', 'prj_birch']],
    ['relay-b', ['prj_elm', 'prj_dune']],
    ['relay-c', ['prj_fig']],
  ]);
  const desc = projectsModel({ relays: relays(), order: { ...order, mode: 'name-desc' } });
  assert.deepEqual(ids(desc.sections[0].rows), ['prj_cedar', 'prj_birch', 'prj_apple']);
  assert.deepEqual(ids(projectsModel({ relays: relays() }).sections[0].rows), ['prj_apple', 'prj_birch', 'prj_cedar'], 'no order: as the relay lists them');
});

test('the view: the order button per mode, ⋮ only in manual order and with a row to move past, the list\'s marks, names as text', () => {
  const draw = (mode) => renderProjects(doc, { relays: relays(), order: { mode, sections: {} } });
  const manual = draw('manual');
  const button = manual.querySelector('.projects-toolbar > button.projects-order-toggle[data-projects-order]');
  assert.equal(button.textContent, 'Order: Manual');
  assert.equal(button.getAttribute('aria-label'), 'Project order: Manual. Change to A–Z.');
  assert.equal(button.nextElementSibling.matches('.projects-archived-toggle'), true, 'before Show archived');
  assert.deepEqual([...manual.querySelectorAll('ul.projects-list')].map((list) => [list.dataset.projectDrag, list.dataset.relayId]), [['on', 'relay-a'], ['on', 'relay-b'], ['on', 'relay-c']]);
  assert.equal(manual.querySelectorAll('li.project-row[tabindex="0"]').length, 6);
  assert.equal(manual.querySelectorAll('.project-row-menu').length, 5, 'relay C\'s one row has nowhere to move');
  const menu = manual.querySelector('li[data-project-id="prj_dune"] .project-row-menu');
  assert.equal(menu.type, 'button');
  assert.equal(menu.getAttribute('aria-label'), 'Move Dune');
  assert.equal(menu.previousElementSibling.matches('.projects-open-there'), true, 'after Open there, at the head\'s end');
  assert.equal(manual.querySelectorAll('.projects-live[aria-live="polite"]').length, 1);
  for (const [mode, text, next] of [['name-asc', tEn('projects.order.nameAsc'), tEn('projects.order.nameDesc')], ['name-desc', tEn('projects.order.nameDesc'), tEn('projects.order.manual')]]) {
    const view = draw(mode);
    const toggle = view.querySelector('[data-projects-order]');
    assert.equal(toggle.textContent, `Order: ${text}`);
    assert.equal(toggle.dataset.projectsOrder, mode);
    assert.equal(toggle.getAttribute('aria-label'), `Project order: ${text}. Change to ${next}.`);
    assert.equal(view.querySelector('.project-row-menu'), null, `no ⋮ in ${text}`);
    assert.deepEqual([...view.querySelectorAll('ul.projects-list')].map((list) => list.dataset.projectDrag), ['sorted', 'sorted', 'sorted']);
  }
  const hostile = '<img src=x onerror="window.hit=1">Plot';
  const text = renderProjects(doc, { relays: [{ id: 'self', relayId: 'relay-a', self: true, projects: [project('a', hostile), project('b')] }], order: { mode: 'name-asc', sections: {} } });
  assert.equal(text.querySelector('img'), null);
  assert.equal(text.querySelector('li[data-project-id="prj_a"] .project-name').textContent, hostile);
});
