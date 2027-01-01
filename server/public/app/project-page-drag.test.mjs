import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { bindProjectPageDrag, dragHandleOf, milestoneDropOrder, sliceDropOrder } from './project-page-drag.mjs';
import { bindLongPress, LONG_PRESS_SLOP_PX } from './context-menu.mjs';
import { renderProjectPage } from './project-page-view.mjs';

// Drag and drop on a project's page: where a drop lands, what the view marks
// as movable, and the pointer side on a page drawn by the real view in JSDOM.
// JSDOM lays nothing out, so the rows get boxes (36 px tall, one every 40 px)
// and the host is a tall column at the viewport's corner. Names are invented.

const slice = (key, extra = {}) => ({ id: `slc_${key}`, key, title: key.toUpperCase(), state: 'planned', version: 1, commitCheck: 'none', claimed: null, awaitingOwner: false, ...extra });
const milestone = (id, state, keys, extra = {}) => ({
  id, key: id.replace('mil_', ''), title: id, state, version: 4,
  progress: { verified: 0, total: keys.length, dropped: 0, label: `0 of ${keys.length} verified` },
  slices: keys.map((key) => slice(key)), ...extra,
});
function page({ readOnly = false } = {}) {
  return {
    ok: true,
    relay: { id: 'relay-a' },
    project: { id: 'prj_orchard', key: 'orchard', name: 'Orchard', state: 'active', version: 12 },
    readOnly,
    readOnlyReason: readOnly ? 'remote' : null,
    progress: { verified: 0, total: 8, dropped: 0, label: '0 of 8 verified' },
    currentMilestoneId: 'mil_rows',
    milestones: [
      milestone('mil_rows', 'open', ['r1', 'r2', 'r3']),
      milestone('mil_done', 'closed', ['d1', 'd2']),
      milestone('mil_fence', 'open', ['f1', 'f2']),
      milestone('mil_later', 'parked', ['l1']),
    ],
    links: [],
    verifications: [],
    activity: [],
    history: { entries: [], before: null, more: false },
  };
}

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });

// The page drawn into the host, its folds open and every row given a box
// down one column.
function paint(host, data, options) {
  host.replaceChildren(renderProjectPage(host.ownerDocument, data, { now: Date.now(), ...options }));
  for (const fold of host.querySelectorAll('.project-milestone-fold')) fold.open = true;
  host.getBoundingClientRect = () => rect(0, 0, 600, 4000);
  let y = 0;
  for (const node of host.querySelectorAll('.project-milestone-fold[data-milestone-id]')) {
    const row = node.parentElement.matches('.project-milestone') ? node.parentElement : node;
    const top = y;
    const slices = [...node.querySelectorAll('li.project-slice')];
    y += 40;
    const list = node.querySelector('ol.project-slices');
    const listTop = y;
    for (const li of slices) {
      const at = y;
      li.getBoundingClientRect = () => rect(20, at, 560, 36);
      y += 40;
    }
    const bottom = y;
    if (list) list.getBoundingClientRect = () => rect(20, listTop, 560, bottom - listTop);
    row.getBoundingClientRect = () => rect(0, top, 600, bottom - top);
    y += 10;
  }
}

// A page drawn into a fresh document. `repaint` draws it anew, as a reload
// does; with `heldRepaints` it waits while the drag holds the page and comes
// when it is let go, as the page does.
function setup({ data = page(), options = {}, longPress, heldRepaints = false } = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="messages"></div></body>', { url: 'http://localhost/' });
  const { window } = dom;
  const { document } = window;
  const host = document.getElementById('messages');
  paint(host, data, options);
  let held = false;
  let waiting = null;
  const repaint = (next = data, nextOptions = options) => {
    if (heldRepaints && held) waiting = [next, nextOptions];
    else paint(host, next, nextOptions);
  };
  const frames = [];
  window.requestAnimationFrame = (fn) => { frames.push(fn); return frames.length; };
  window.cancelAnimationFrame = () => {};
  const calls = { hold: [], drops: [], refused: [] };
  const drag = bindProjectPageDrag(host, {
    onHold: (on) => {
      calls.hold.push(on);
      held = on;
      if (on || !waiting) return;
      const [next, nextOptions] = waiting;
      waiting = null;
      paint(host, next, nextOptions);
    },
    onDrop: (drop) => calls.drops.push(drop),
    onRefused: (kind) => calls.refused.push(kind),
    documentRef: document,
    windowRef: window,
    ...(longPress ? { longPress } : {}),
  });
  const pointer = (target, type, x, y, extra = {}) => target.dispatchEvent(new window.PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1, ...extra,
  }));
  const sliceHead = (key) => host.querySelector(`li[data-slice-id="slc_${key}"] .project-slice-head`);
  const milestoneHead = (id) => host.querySelector(`.project-milestone-fold[data-milestone-id="${id}"] > summary`);
  const centre = (node) => {
    const box = (node.closest('li.project-slice') || node.closest('.project-milestone') || node.closest('.project-milestone-fold')).getBoundingClientRect();
    return [box.left + 30, box.top + 10];
  };
  return { window, document, host, drag, calls, pointer, sliceHead, milestoneHead, centre, repaint };
}

// A mouse drag from a node to a point: press, a move past the threshold, the move, the release.
function mouseDrag(env, from, toX, toY) {
  const [x, y] = env.centre(from);
  env.pointer(from, 'pointerdown', x, y);
  env.pointer(from, 'pointermove', x, y + 6);
  env.pointer(env.document, 'pointermove', toX, toY);
  env.pointer(env.document, 'pointerup', toX, toY);
}

test('a slice dropped in its own list: the full new order, or null when nothing changes or a slice is unknown', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.deepEqual(sliceDropOrder(ids, 'a', 'c', 'after'), ['b', 'c', 'a', 'd']);
  assert.deepEqual(sliceDropOrder(ids, 'd', 'a', 'before'), ['d', 'a', 'b', 'c']);
  assert.deepEqual(sliceDropOrder(ids, 'b', 'd', 'after'), ['a', 'c', 'd', 'b']);
  assert.equal(sliceDropOrder(ids, 'b', 'c', 'before'), null, 'where it was');
  assert.equal(sliceDropOrder(ids, 'b', 'a', 'after'), null, 'where it was');
  assert.equal(sliceDropOrder(ids, 'b', 'b', 'after'), null, 'on itself');
  assert.equal(sliceDropOrder(ids, 'x', 'a', 'before'), null, 'a slice of another milestone');
  assert.equal(sliceDropOrder(ids, 'a', 'x', 'before'), null, 'a target of another milestone');
  assert.deepEqual(ids, ['a', 'b', 'c', 'd'], 'the list is not changed');
});

test('a milestone dropped: right next to its target, also past a closed one left out; those never move themselves', () => {
  const all = ['m1', 'shut1', 'm2', 'shut2', 'm3'];
  const fixed = ['shut1', 'shut2'];
  assert.deepEqual(milestoneDropOrder(all, fixed, 'm3', 'm1', 'before'), ['m3', 'm1', 'shut1', 'm2', 'shut2']);
  assert.deepEqual(milestoneDropOrder(all, fixed, 'm1', 'm2', 'after'), ['shut1', 'm2', 'm1', 'shut2', 'm3']);
  assert.deepEqual(milestoneDropOrder(all, fixed, 'm1', 'm3', 'after'), ['shut1', 'm2', 'shut2', 'm3', 'm1'], 'down past both: next to its target');
  assert.equal(milestoneDropOrder(all, fixed, 'm2', 'm3', 'before'), null, 'only past a closed one left out: where it was');
  assert.equal(milestoneDropOrder(all, fixed, 'm2', 'shut2', 'after'), null, 'a closed one left out is no target');
  assert.equal(milestoneDropOrder(all, fixed, 'm2', 'm1', 'after'), null, 'where it was');
  assert.equal(milestoneDropOrder(all, fixed, 'shut1', 'm1', 'before'), null, 'a closed one left out does not move');
  assert.deepEqual(milestoneDropOrder(all, [], 'm3', 'm1', 'before'), ['m3', 'm1', 'shut1', 'm2', 'shut2'], 'none fixed: all move');
});

// The rule while a filter shows part of a list: the dropped row stands right
// next to the shown row it was dropped at, the rows left out (h…) keep their
// order among themselves, none is lost. Slices take the whole list; so do
// milestones a search leaves out (closed ones left out never move themselves).
const FILTERED_DROPS = [
  // [why, whole list, dragged, target, edge, expected]
  ['hidden before: on top of the shown ones', ['h1', 'a', 'b', 'c'], 'c', 'a', 'before', ['h1', 'c', 'a', 'b']],
  ['hidden before: after the first shown', ['h1', 'a', 'b', 'c'], 'c', 'a', 'after', ['h1', 'a', 'c', 'b']],
  ['hidden between: before the next shown', ['a', 'h1', 'h2', 'b', 'c'], 'c', 'b', 'before', ['a', 'h1', 'h2', 'c', 'b']],
  ['hidden between: after the one above', ['a', 'h1', 'h2', 'b', 'c'], 'c', 'a', 'after', ['a', 'c', 'h1', 'h2', 'b']],
  ['hidden between: down past them', ['a', 'h1', 'b', 'h2', 'c'], 'a', 'b', 'after', ['h1', 'b', 'a', 'h2', 'c']],
  ['hidden after: at the end of the shown ones', ['a', 'b', 'c', 'h1', 'h2'], 'a', 'c', 'after', ['b', 'c', 'a', 'h1', 'h2']],
  ['hidden after: before the last shown', ['a', 'b', 'c', 'h1'], 'a', 'c', 'before', ['b', 'a', 'c', 'h1']],
  ['hidden all round', ['h1', 'a', 'h2', 'b', 'h3'], 'b', 'a', 'before', ['h1', 'b', 'a', 'h2', 'h3']],
];

test('a drop while a filter shows part of the list: the table (slices and milestones alike)', () => {
  for (const [why, ids, dragged, target, edge, expected] of FILTERED_DROPS) {
    assert.deepEqual(sliceDropOrder(ids, dragged, target, edge), expected, `slices: ${why}`);
    assert.deepEqual(milestoneDropOrder(ids, [], dragged, target, edge), expected, `milestones: ${why}`);
    const hidden = ids.filter((id) => id.startsWith('h'));
    assert.deepEqual(expected.filter((id) => id.startsWith('h')), hidden, `${why}: the hidden keep their order`);
    assert.equal(expected.length, ids.length, `${why}: none lost`);
  }
  // A search that also leaves out a closed milestone: the dropped one still lands next to its target.
  assert.deepEqual(milestoneDropOrder(['a', 'shut', 'h1', 'b'], ['shut'], 'b', 'a', 'before'), ['b', 'a', 'shut', 'h1']);
});

test('the view marks what may move: open and parked lists and heads, also under a filter; not a closed milestone or a read-only page', () => {
  const marks = (data, options = {}) => {
    const { host } = setup({ data, options });
    return {
      slices: Object.fromEntries([...host.querySelectorAll('ol.project-slices')].map((list) => [list.dataset.milestoneId, list.dataset.sliceDrag || ''])),
      heads: Object.fromEntries([...host.querySelectorAll('.project-milestone-fold')].map((fold) => [fold.dataset.milestoneId, fold.querySelector(':scope > summary').dataset.milestoneDrag || ''])),
    };
  };
  assert.deepEqual(marks(page()), {
    slices: { mil_rows: 'on', mil_done: '', mil_fence: 'on', mil_later: '' },
    heads: { mil_rows: 'on', mil_done: '', mil_fence: 'on', mil_later: 'on' },
  }, 'one slice has nothing to reorder');
  assert.deepEqual(marks(page({ readOnly: true })), {
    slices: { mil_rows: '', mil_done: '', mil_fence: '', mil_later: '' },
    heads: { mil_rows: '', mil_done: '', mil_fence: '', mil_later: '' },
  });
  assert.deepEqual(marks(page(), { filterMode: 'unfinished' }).heads, { mil_rows: 'on', mil_fence: 'on', mil_later: 'on' });
  assert.deepEqual(marks(page(), { search: 'r2' }), {
    slices: { mil_rows: 'on' },
    heads: { mil_rows: 'on' },
  }, 'a search: still moves');
  assert.deepEqual(marks(page(), { sliceFilters: new Map([['mil_fence', { states: ['planned'] }]]) }).slices.mil_fence, 'on');
  assert.deepEqual(marks(page(), { sliceFilters: new Map([['mil_fence', { search: 'f' }]]) }).slices, { mil_rows: 'on', mil_done: '', mil_fence: 'on', mil_later: '' });
  const finished = marks(page(), { filterMode: 'finished', shownAnyway: ['mil_rows'] });
  assert.equal(finished.heads.mil_rows, 'on', 'an open one shown under Finished moves among the shown');
  assert.equal(finished.slices.mil_rows, 'on', 'Finished filters milestones, not a shown one\'s slices');
  const lone = page();
  lone.milestones = [lone.milestones[0], lone.milestones[1]];
  assert.deepEqual(marks(lone).heads, { mil_rows: '', mil_done: '' }, 'one milestone that may move has nowhere to go');
});

test('the handles: a slice\'s head and a milestone\'s head; not their buttons, the tools strip or a closed milestone', () => {
  const { host, sliceHead, milestoneHead } = setup();
  assert.deepEqual((({ kind, id, milestoneId, state }) => ({ kind, id, milestoneId, state }))(dragHandleOf(host, sliceHead('r2'))), { kind: 'slice', id: 'slc_r2', milestoneId: 'mil_rows', state: 'on' });
  assert.deepEqual((({ kind, id, state }) => ({ kind, id, state }))(dragHandleOf(host, milestoneHead('mil_fence').querySelector('.project-milestone-title'))), { kind: 'milestone', id: 'mil_fence', state: 'on' });
  assert.equal(dragHandleOf(host, sliceHead('d1')), null, 'a closed milestone\'s slice');
  assert.equal(dragHandleOf(host, milestoneHead('mil_done')), null, 'a closed milestone');
  const sliceMenu = host.querySelector('li[data-slice-id="slc_r2"] [data-page-action]');
  assert.ok(sliceMenu, 'the slice has a menu');
  assert.equal(dragHandleOf(host, sliceMenu), null);
  const strip = host.querySelector('.project-milestone-fold[data-milestone-id="mil_rows"]').parentElement.querySelector('.project-milestone-tools');
  assert.ok(strip);
  assert.equal(dragHandleOf(host, strip), null);
  assert.equal(dragHandleOf(host, strip.querySelector('button')), null);
});

test('a mouse drag of a slice: holds the page, draws a ghost and a line, and drops within its own list', () => {
  const env = setup();
  const { calls, document, host } = env;
  const [x, y] = env.centre(env.sliceHead('r1'));
  env.pointer(env.sliceHead('r1'), 'pointerdown', x, y);
  env.pointer(env.sliceHead('r1'), 'pointermove', x, y + 3);
  assert.deepEqual(calls.hold, [], 'not past 4 px: no drag');
  env.pointer(env.sliceHead('r1'), 'pointermove', x, y + 6);
  assert.deepEqual(calls.hold, [true]);
  assert.equal(env.drag.isActive(), true);
  assert.ok(document.querySelector('body > .project-drag-ghost'), 'a ghost');
  // Over r3's lower half: the line under it.
  const r3 = host.querySelector('li[data-slice-id="slc_r3"]').getBoundingClientRect();
  env.pointer(document, 'pointermove', x, r3.top + 30);
  assert.ok(host.querySelector('li[data-slice-id="slc_r3"]').classList.contains('project-drop-after'));
  env.pointer(document, 'pointerup', x, r3.top + 30);
  assert.deepEqual(calls.drops, [{ kind: 'slice', id: 'slc_r1', milestoneId: 'mil_rows', target: 'slc_r3', edge: 'after', shown: ['slc_r1', 'slc_r2', 'slc_r3'] }]);
  assert.deepEqual(calls.hold, [true, false], 'let go once, after the drop');
  assert.equal(document.querySelector('.project-drag-ghost'), null);
  assert.equal(host.querySelector('.project-drop-after, .project-drop-before, .project-drag-source'), null);
});

test('a slice dropped on another milestone\'s list, or outside, lands nowhere; Esc cancels', () => {
  const env = setup();
  const f2 = env.host.querySelector('li[data-slice-id="slc_f2"]').getBoundingClientRect();
  mouseDrag(env, env.sliceHead('r1'), 60, f2.top + 10);
  assert.deepEqual(env.calls.drops, [], 'another milestone'); // i18n-ignore: an assertion message, not a text on screen
  mouseDrag(env, env.sliceHead('r1'), 590, 60);
  assert.deepEqual(env.calls.drops, [], 'beside the list');
  const [x, y] = env.centre(env.sliceHead('r1'));
  env.pointer(env.sliceHead('r1'), 'pointerdown', x, y);
  env.pointer(env.sliceHead('r1'), 'pointermove', x, y + 50);
  env.document.dispatchEvent(new env.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(env.drag.isActive(), false);
  env.pointer(env.document, 'pointerup', x, y + 50);
  assert.deepEqual(env.calls.drops, []);
  assert.deepEqual(env.calls.hold, [true, false, true, false, true, false]);
});

test('the click after a drop folds and opens nothing; a later one does', () => {
  const env = setup();
  let clicks = 0;
  env.host.addEventListener('click', () => { clicks += 1; });
  const r2 = env.host.querySelector('li[data-slice-id="slc_r2"]').getBoundingClientRect();
  mouseDrag(env, env.sliceHead('r1'), 60, r2.top + 30);
  assert.equal(env.calls.drops.length, 1);
  const clicked = env.sliceHead('r1').dispatchEvent(new env.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  assert.equal(clicked, false, 'the browser\'s own toggle is stopped too');
  assert.equal(clicks, 0);
  env.pointer(env.sliceHead('r1'), 'pointerdown', 10, 10);
  env.sliceHead('r1').dispatchEvent(new env.window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  assert.equal(clicks, 1);
});

// r2 ready, the rest planned: a funnel on Planned shows r1 and r3 only.
function mixedPage() {
  const data = page();
  data.milestones[0].slices[1].state = 'ready';
  return data;
}
const PLANNED_ONLY = { sliceFilters: new Map([['mil_rows', { states: ['planned'] }]]) };

test('on a filtered list a slice drags among the shown ones, and a milestone under a search; a closed milestone not', () => {
  const env = setup({ data: mixedPage(), options: PLANNED_ONLY });
  assert.equal(env.sliceHead('r2'), null, 'r2 left out');
  const r1 = env.host.querySelector('li[data-slice-id="slc_r1"]').getBoundingClientRect();
  mouseDrag(env, env.sliceHead('r3'), 60, r1.top + 5);
  assert.deepEqual(env.calls.drops.map(({ kind, id, target, edge, shown }) => [kind, id, target, edge, shown]), [['slice', 'slc_r3', 'slc_r1', 'before', ['slc_r1', 'slc_r3']]]);
  assert.deepEqual(env.calls.refused, []);
  const searched = setup({ options: { search: 'e' } });
  const fence = () => searched.host.querySelector('.project-milestone-fold[data-milestone-id="mil_fence"]').parentElement.getBoundingClientRect();
  assert.equal(searched.milestoneHead('mil_rows'), null, 'mil_rows left out by the search');
  mouseDrag(searched, searched.milestoneHead('mil_later'), 60, fence().top + 5);
  assert.deepEqual(searched.calls.drops.map(({ kind, id, target, edge }) => [kind, id, target, edge]), [['milestone', 'mil_later', 'mil_fence', 'before']]);
  const open = setup();
  mouseDrag(open, open.sliceHead('d1'), 60, 10);
  mouseDrag(open, open.milestoneHead('mil_done'), 60, 10);
  assert.deepEqual([open.calls.refused, open.calls.hold, open.calls.drops], [[], [], []]);
});

test('nested by release group: a milestone drags among its own list only, a group\'s or the ones in no group', () => {
  const data = page();
  data.releaseGroups = [{
    id: 'rel_a', key: '1.0.0', title: '', goal: '', state: 'open', position: 0, version: 1, milestones: ['mil_rows', 'mil_fence'], slices: [], keptOut: [], effective: [],
    progress: null, merged: { merged: 0, pending: 0, dropped: 0, total: 0 }, open: [], release: null, notesDraft: '',
  }];
  const env = setup({ data });
  const top = (id) => env.host.querySelector(`.project-milestone-fold[data-milestone-id="${id}"]`).parentElement.getBoundingClientRect().top;
  // Fence held over Later (in no group): its own group's end, where it is; no drop, never next to Later.
  mouseDrag(env, env.milestoneHead('mil_fence'), 60, top('mil_later') + 5);
  // Later held over Rows (in the group): among the ones in no group.
  mouseDrag(env, env.milestoneHead('mil_later'), 60, top('mil_rows') + 5);
  assert.deepEqual(env.calls.drops.map((drop) => [drop.id, drop.target, drop.shown]), [['mil_later', 'mil_done', ['mil_done', 'mil_later']]]);
});

// Three release groups, each with a box (50 px tall, one every 60 px from 1000, below the milestones).
function releasePage() {
  const data = page();
  const group = (id, key, extra = {}) => ({
    id, key, title: '', goal: '', state: 'open', position: 0, version: 1, milestones: [], slices: [], keptOut: [], effective: [],
    progress: null, merged: { merged: 0, pending: 0, dropped: 0, total: 0 }, open: [], release: null, notesDraft: '', ...extra,
  });
  data.releaseGroups = [group('rel_a', '1.0.0', { milestones: ['mil_rows'] }), group('rel_b', '1.1.0'), group('rel_c', '1.2.0')];
  return data;
}
function releaseBoxes(env) {
  const rows = [...env.host.querySelectorAll('ul.project-release-list > li.project-release[data-release-id]')];
  rows.forEach((row, index) => { row.getBoundingClientRect = () => rect(0, 1000 + index * 60, 600, 50); });
  rows[0].parentElement.getBoundingClientRect = () => rect(0, 1000, 600, rows.length * 60);
  const head = (id) => env.host.querySelector(`li.project-release[data-release-id="${id}"] summary.project-release-head`);
  return { rows, head };
}

test('a release group drags by its head among the groups: the line marks the place, the drop names target and edge; outside the list it is no drop', () => {
  const env = setup({ data: releasePage() });
  const { rows, head } = releaseBoxes(env);
  assert.deepEqual(rows.map((row) => row.dataset.releaseId), ['rel_a', 'rel_b', 'rel_c']);
  assert.equal(dragHandleOf(env.host, head('rel_c')).kind, 'release');
  assert.equal(dragHandleOf(env.host, head('rel_c').closest('li').querySelector('[data-page-action="release-menu"]')), null, 'the ⋮ starts nothing');
  // 1.2.0 held over the top half of 1.0.0.
  env.pointer(head('rel_c'), 'pointerdown', 40, 1130);
  env.pointer(head('rel_c'), 'pointermove', 40, 1136);
  assert.equal(env.drag.isActive(), true);
  assert.deepEqual(env.calls.hold, [true], 'the page holds its repaints');
  assert.ok(rows[2].classList.contains('project-drag-source'));
  const ghost = env.document.querySelector('.project-drag-ghost');
  assert.ok(ghost, 'the group follows the pointer');
  assert.equal(ghost.querySelector('[data-release-id]'), null, 'and is not a second row of that id');
  env.pointer(env.document, 'pointermove', 40, 1005);
  assert.ok(rows[0].classList.contains('project-drop-before'));
  env.pointer(env.document, 'pointermove', 40, 1100);
  assert.ok(rows[1].classList.contains('project-drop-after'));
  assert.equal(rows[0].classList.contains('project-drop-before'), false, 'one line at a time');
  env.pointer(env.document, 'pointerup', 40, 1100);
  assert.deepEqual(env.calls.drops.map(({ kind, id, target, edge }) => [kind, id, target, edge]), [['release', 'rel_c', 'rel_b', 'after']]);
  assert.equal(env.calls.hold.at(-1), false);
  assert.equal(env.document.querySelector('.project-drag-ghost'), null);
  // A milestone inside a group is no place for a group; over the milestones above the list it is no drop.
  env.pointer(head('rel_c'), 'pointerdown', 40, 1130);
  env.pointer(head('rel_c'), 'pointermove', 40, 1136);
  env.pointer(env.document, 'pointermove', 40, 500);
  assert.equal(env.host.querySelector('.project-drop-before, .project-drop-after'), null);
  env.pointer(env.document, 'pointerup', 40, 500);
  assert.equal(env.calls.drops.length, 1, 'nothing more');
  // A milestone's head inside a group still drags as a milestone.
  assert.equal(dragHandleOf(env.host, env.milestoneHead('mil_rows')).kind, 'milestone');
});

test('touch: a long press on a release group\'s head lifts the group and a move drags it', () => {
  const env = touchSetup({ data: releasePage() });
  const { rows, head } = releaseBoxes(env);
  env.pointer(head('rel_a'), 'pointerdown', 40, 1010, env.touch());
  assert.equal(env.drag.isActive(), false, 'a press alone is no drag');
  env.fire();
  assert.deepEqual(env.calls.hold, [true]);
  assert.ok(rows[0].classList.contains('project-drag-lifted'));
  env.pointer(head('rel_a'), 'pointermove', 40, 1160, env.touch());
  assert.equal(env.drag.isActive(), true);
  assert.ok(rows[2].classList.contains('project-drop-after'));
  env.pointer(env.document, 'pointerup', 40, 1160, env.touch());
  assert.deepEqual(env.calls.drops.map(({ kind, id, target, edge }) => [kind, id, target, edge]), [['release', 'rel_a', 'rel_c', 'after']]);
  assert.equal(env.calls.hold.at(-1), false);
});

test('a milestone dragged by its head under Unfinished lands among those shown', () => {
  const env = setup({ options: { filterMode: 'unfinished' } });
  const rows = (id) => env.host.querySelector(`.project-milestone-fold[data-milestone-id="${id}"]`).parentElement.getBoundingClientRect();
  mouseDrag(env, env.milestoneHead('mil_later'), 60, rows('mil_rows').top + 5);
  assert.deepEqual(env.calls.drops, [{ kind: 'milestone', id: 'mil_later', milestoneId: '', target: 'mil_rows', edge: 'before', shown: ['mil_rows', 'mil_fence', 'mil_later'] }]);
});

// A press, a repaint before the pointer has moved 4 px, then the drag.
function dragAcrossRepaint(env, head, repaint, toX, toY) {
  const [x, y] = env.centre(head());
  env.pointer(head(), 'pointerdown', x, y);
  repaint();
  const now = head();
  env.pointer(now || env.host, 'pointermove', x, y + 6);
  env.pointer(env.document, 'pointermove', toX, toY);
  env.pointer(env.document, 'pointerup', toX, toY);
}

test('a second drag pressed just before the first drop\'s repaint moves its slice', () => {
  const env = setup();
  const r3 = () => env.host.querySelector('li[data-slice-id="slc_r3"]').getBoundingClientRect();
  mouseDrag(env, env.sliceHead('r1'), 60, r3().top + 30);
  assert.equal(env.calls.drops.length, 1);
  const listHead = () => env.host.querySelector('ol.project-slices > li[data-slice-id="slc_r2"] .project-slice-head');
  const pressed = listHead();
  // The same id shown outside its list (a strip, say), ahead of it, is no handle.
  dragAcrossRepaint(env, listHead, () => {
    env.repaint();
    const strip = env.document.createElement('div');
    strip.append(listHead().closest('li').cloneNode(true));
    env.host.prepend(strip);
  }, 60, r3().top + 30);
  assert.ok(listHead() && listHead() !== pressed, 'the pressed row was drawn anew');
  assert.deepEqual(env.calls.drops.map(({ id, target, edge }) => [id, target, edge]), [['slc_r1', 'slc_r3', 'after'], ['slc_r2', 'slc_r3', 'after']]);
  assert.deepEqual(env.calls.hold, [true, false, true, false]);
  assert.equal(env.document.querySelector('.project-drag-ghost'), null);
});

test('a milestone pressed just before a repaint still drags', () => {
  const env = setup();
  const rows = env.host.querySelector('.project-milestone-fold[data-milestone-id="mil_rows"]').parentElement.getBoundingClientRect();
  dragAcrossRepaint(env, () => env.milestoneHead('mil_fence'), () => env.repaint(), 60, rows.top + 5);
  assert.deepEqual(env.calls.drops.map(({ kind, id, target, edge }) => [kind, id, target, edge]), [['milestone', 'mil_fence', 'mil_rows', 'before']]);
  assert.deepEqual(env.calls.hold, [true, false]);
});

test('a pressed slice the repaint took away drags nothing and says nothing', () => {
  const env = setup();
  const gone = page();
  gone.milestones[0].slices = gone.milestones[0].slices.filter((row) => row.key !== 'r2');
  assert.doesNotThrow(() => dragAcrossRepaint(env, () => env.sliceHead('r2'), () => env.repaint(gone), 60, 200));
  assert.equal(env.sliceHead('r2'), null);
  assert.deepEqual([env.calls.drops, env.calls.hold, env.calls.refused], [[], [], []]);
  assert.equal(env.drag.isActive(), false);
});

test('a pressed slice whose list the repaint filtered still drags among the rows shown', () => {
  const env = setup({ data: mixedPage() });
  const r1 = () => env.host.querySelector('li[data-slice-id="slc_r1"]').getBoundingClientRect();
  dragAcrossRepaint(env, () => env.sliceHead('r3'), () => env.repaint(mixedPage(), PLANNED_ONLY), 60, r1().top + 5);
  assert.deepEqual(env.calls.drops.map(({ id, target, edge }) => [id, target, edge]), [['slc_r3', 'slc_r1', 'before']]);
  assert.deepEqual(env.calls.refused, []);
});

test('touch: a long press lifts the slice and a move drags it, on a filtered list too', () => {
  let fire = null;
  const longPress = (root, selector, handler, options) => bindLongPress(root, selector, handler, { ...options, setTimeoutImpl: (fn) => { fire = fn; return 1; }, clearTimeoutImpl: () => {} });
  const env = setup({ longPress });
  const touch = { pointerType: 'touch', pointerId: 7 };
  const head = env.sliceHead('r3');
  const [x, y] = env.centre(head);
  env.pointer(head, 'pointerdown', x, y, touch);
  fire();
  assert.deepEqual(env.calls.hold, [true], 'lifted: the page holds');
  assert.ok(head.closest('li').classList.contains('project-drag-lifted'));
  const r1 = env.host.querySelector('li[data-slice-id="slc_r1"]').getBoundingClientRect();
  env.pointer(head, 'pointermove', x, r1.top + 5, touch);
  assert.equal(env.drag.isActive(), true);
  env.pointer(env.document, 'pointerup', x, r1.top + 5, touch);
  assert.deepEqual(env.calls.drops.map(({ id, target, edge }) => [id, target, edge]), [['slc_r3', 'slc_r1', 'before']]);
  assert.equal(env.calls.hold.at(-1), false);

  const filtered = setup({ longPress, data: mixedPage(), options: PLANNED_ONLY });
  const pressed = filtered.sliceHead('r3');
  const [px, py] = filtered.centre(pressed);
  filtered.pointer(pressed, 'pointerdown', px, py, touch);
  fire();
  assert.deepEqual(filtered.calls.hold, [true]);
  const top = filtered.host.querySelector('li[data-slice-id="slc_r1"]').getBoundingClientRect().top;
  filtered.pointer(pressed, 'pointermove', px, top + 5, touch);
  filtered.pointer(filtered.document, 'pointerup', px, top + 5, touch);
  assert.deepEqual(filtered.calls.drops.map(({ id, target, edge }) => [id, target, edge]), [['slc_r3', 'slc_r1', 'before']]);
  assert.deepEqual(filtered.calls.refused, []);
});

// Touch with the long press's delay in the test's hands: `fire()` ends it.
function touchSetup(extra = {}) {
  const timers = [];
  const longPress = (root, selector, handler, options) => bindLongPress(root, selector, handler, {
    ...options,
    setTimeoutImpl: (fn) => { timers.push(fn); return timers.length; },
    clearTimeoutImpl: (id) => { timers[id - 1] = null; },
  });
  const env = setup({ longPress, ...extra });
  env.fire = () => {
    const fn = timers.findLast(Boolean);
    timers.fill(null);
    fn?.();
  };
  env.touch = (pointerId = 7) => ({ pointerType: 'touch', pointerId });
  return env;
}

test('touch: a long press on a filtered list lifts its row, also when a repaint came before the delay ended', () => {
  const env = touchSetup({ heldRepaints: true, data: mixedPage(), options: PLANNED_ONLY });
  const head = env.sliceHead('r1');
  const [x, y] = env.centre(head);
  env.pointer(head, 'pointerdown', x, y, env.touch());
  // A reload lands while the finger is down: the page holds it, the row stays.
  env.repaint();
  assert.equal(head.isConnected, true);
  env.fire();
  assert.deepEqual(env.calls.refused, []);
  assert.deepEqual(env.calls.hold, [true]);
  assert.ok(head.closest('li').classList.contains('project-drag-lifted'));
  env.drag.cancel();
});

test('touch: the page holds from the press on a row that may move, so a repaint meanwhile does not take the row away', () => {
  const env = touchSetup({ heldRepaints: true });
  const head = env.sliceHead('r3');
  const [x, y] = env.centre(head);
  env.pointer(head, 'pointerdown', x, y, env.touch());
  assert.deepEqual(env.calls.hold, [true], 'held at the press, before the long press fires');
  env.repaint();
  assert.equal(env.sliceHead('r3'), head, 'the repaint waits');
  env.fire();
  assert.ok(head.closest('li').classList.contains('project-drag-lifted'));
  const r1 = env.host.querySelector('li[data-slice-id="slc_r1"]').getBoundingClientRect();
  env.pointer(head, 'pointermove', x, r1.top + 5, env.touch());
  assert.equal(env.drag.isActive(), true);
  env.pointer(env.document, 'pointerup', x, r1.top + 5, env.touch());
  assert.deepEqual(env.calls.drops.map(({ id, target, edge }) => [id, target, edge]), [['slc_r3', 'slc_r1', 'before']]);
  assert.deepEqual(env.calls.hold, [true, false]);
  assert.notEqual(env.sliceHead('r3'), head, 'the waiting repaint came once let go');
});

test('touch: a milestone head pressed before a repaint still lifts and drags', () => {
  const env = touchSetup({ heldRepaints: true });
  const head = env.milestoneHead('mil_fence');
  const [x, y] = env.centre(head);
  env.pointer(head, 'pointerdown', x, y, env.touch());
  env.repaint();
  env.fire();
  const rows = env.host.querySelector('.project-milestone-fold[data-milestone-id="mil_rows"]').parentElement.getBoundingClientRect();
  env.pointer(head, 'pointermove', x, rows.top + 5, env.touch());
  env.pointer(env.document, 'pointerup', x, rows.top + 5, env.touch());
  assert.deepEqual(env.calls.drops.map(({ kind, id, target, edge }) => [kind, id, target, edge]), [['milestone', 'mil_fence', 'mil_rows', 'before']]);
  assert.deepEqual(env.calls.hold, [true, false]);
});

test('touch: a press that ends without a lift lets the page go: up, cancel, leave, a move off, the window left, the page hidden', () => {
  const ends = {
    up: (env, head, x, y) => env.pointer(head, 'pointerup', x, y, env.touch()),
    cancel: (env, head, x, y) => env.pointer(head, 'pointercancel', x, y, env.touch()),
    leave: (env, head, x, y) => env.pointer(env.host, 'pointerleave', x, y, { ...env.touch(), bubbles: false }),
    move: (env, head, x, y) => env.pointer(head, 'pointermove', x, y + LONG_PRESS_SLOP_PX + 1, env.touch()),
    blur: (env) => env.window.dispatchEvent(new env.window.Event('blur')),
    hidden: (env) => {
      Object.defineProperty(env.document, 'hidden', { configurable: true, get: () => true });
      env.document.dispatchEvent(new env.window.Event('visibilitychange'));
    },
  };
  for (const [name, finish] of Object.entries(ends)) {
    const env = touchSetup();
    const head = env.sliceHead('r2');
    const [x, y] = env.centre(head);
    env.pointer(head, 'pointerdown', x, y, env.touch());
    finish(env, head, x, y);
    assert.deepEqual(env.calls.hold, [true, false], name);
    assert.deepEqual(env.calls.drops, [], name);
  }
  const still = touchSetup();
  const head = still.sliceHead('r2');
  const [x, y] = still.centre(head);
  still.pointer(head, 'pointerdown', x, y, still.touch());
  still.pointer(head, 'pointermove', x + LONG_PRESS_SLOP_PX, y - LONG_PRESS_SLOP_PX, still.touch());
  still.pointer(head, 'pointerup', x, y, still.touch(8));
  assert.deepEqual(still.calls.hold, [true], 'a move within the slop and another finger\'s release hold on');
});

test('touch: a second press on a row that may move keeps the hold; a press elsewhere lets go', () => {
  const env = touchSetup({ heldRepaints: true });
  const first = env.sliceHead('r1');
  const [x1, y1] = env.centre(first);
  env.pointer(first, 'pointerdown', x1, y1, env.touch(7));
  env.fire();
  env.repaint();
  const second = env.sliceHead('r3');
  assert.equal(second.isConnected, true);
  const [x, y] = env.centre(second);
  env.pointer(second, 'pointerdown', x, y, env.touch(8));
  assert.deepEqual(env.calls.hold, [true], 'no let-go in between');
  assert.equal(second.isConnected, true, 'the second pressed row is still the one shown');
  env.fire();
  assert.ok(second.closest('li').classList.contains('project-drag-lifted'));
  const r1 = env.host.querySelector('li[data-slice-id="slc_r1"]').getBoundingClientRect();
  env.pointer(second, 'pointermove', x, r1.top + 5, env.touch(8));
  env.pointer(env.document, 'pointerup', x, r1.top + 5, env.touch(8));
  assert.deepEqual(env.calls.drops.map(({ id, target, edge }) => [id, target, edge]), [['slc_r3', 'slc_r1', 'before']]);
  assert.deepEqual(env.calls.hold, [true, false]);

  const other = touchSetup();
  const head = other.sliceHead('r2');
  other.pointer(head, 'pointerdown', ...other.centre(head), other.touch(7));
  other.pointer(other.milestoneHead('mil_done'), 'pointerdown', 40, 10, other.touch(8));
  assert.deepEqual(other.calls.hold, [true, false], 'a press on a closed milestone lets go');
});

test('touch: a second long-press drag right after a drop moves its row once', () => {
  const env = touchSetup({ heldRepaints: true });
  const r1 = () => env.host.querySelector('li[data-slice-id="slc_r1"]').getBoundingClientRect();
  const longDrag = (key, pointerId) => {
    const head = env.sliceHead(key);
    const [x, y] = env.centre(head);
    env.pointer(head, 'pointerdown', x, y, env.touch(pointerId));
    return head;
  };
  // The first drop; its reload has not come back yet.
  const first = longDrag('r3', 7);
  env.fire();
  env.pointer(first, 'pointermove', 60, r1().top + 5, env.touch(7));
  env.pointer(env.document, 'pointerup', 60, r1().top + 5, env.touch(7));
  // The next press, then the reload's repaint, then the long press.
  const second = longDrag('r2', 8);
  env.repaint();
  env.fire();
  env.pointer(second, 'pointermove', 60, r1().top + 5, env.touch(8));
  env.pointer(env.document, 'pointerup', 60, r1().top + 5, env.touch(8));
  assert.deepEqual(env.calls.drops.map(({ id, target, edge }) => [id, target, edge]), [['slc_r3', 'slc_r1', 'before'], ['slc_r2', 'slc_r1', 'before']]);
  assert.deepEqual(env.calls.hold, [true, false, true, false]);
  assert.equal(env.document.querySelector('.project-drag-ghost'), null);
});

// The Projects list's rows (kind "project"): the row is its own handle.
async function projectList({ mode = 'manual', kinds = ['project'] } = {}) {
  const { renderProjects } = await import('./projects-view.mjs');
  const dom = new JSDOM('<!doctype html><body><div id="messages"></div></body>', { url: 'http://localhost/' });
  const { window } = dom;
  const { document } = window;
  const host = document.getElementById('messages');
  const row = (key) => ({ id: `prj_${key}`, key, name: key, state: 'active', archived: false, progress: null, groups: [] });
  host.replaceChildren(renderProjects(document, { order: { mode, sections: {} }, relays: [
    { id: 'self', relayId: 'relay-a', name: 'relay A', self: true, reachable: true, projects: [row('apple'), row('birch'), row('cedar')] },
    { id: 'r-b', relayId: 'relay-b', name: 'relay B', url: 'https://relay-b.example.test/', reachable: true, projects: [row('dune'), row('elm')] },
  ] }));
  host.getBoundingClientRect = () => rect(0, 0, 600, 4000);
  let y = 0;
  for (const list of host.querySelectorAll('ul.projects-list')) {
    const top = y;
    for (const li of list.querySelectorAll(':scope > li')) {
      const at = y;
      li.getBoundingClientRect = () => rect(0, at, 600, 36);
      y += 40;
    }
    const bottom = y;
    list.getBoundingClientRect = () => rect(0, top, 600, bottom - top);
    y += 60;
  }
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  const calls = { hold: [], drops: [], refused: [] };
  bindProjectPageDrag(host, { kinds, onHold: (on) => calls.hold.push(on), onDrop: (drop) => calls.drops.push(drop), onRefused: (kind) => calls.refused.push(kind), documentRef: document, windowRef: window });
  const pointer = (target, type, x, py) => target.dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', clientX: x, clientY: py, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
  const rowOf = (key) => host.querySelector(`li.project-row[data-project-id="prj_${key}"]`);
  return { window, document, host, calls, pointer, rowOf };
}

test('a project row of the list is its own handle; not its ⋮ or Open there; "sorted" is passed on', async () => {
  const { host, rowOf } = await projectList();
  const pick = (drag) => drag && (({ kind, id, relayId, state }) => ({ kind, id, relayId, state }))(drag);
  assert.deepEqual(pick(dragHandleOf(host, rowOf('birch').querySelector('.project-name'))), { kind: 'project', id: 'prj_birch', relayId: 'relay-a', state: 'on' });
  assert.deepEqual(pick(dragHandleOf(host, rowOf('elm'))), { kind: 'project', id: 'prj_elm', relayId: 'relay-b', state: 'on' }, 'a paired relay\'s read-only row moves too');
  assert.equal(dragHandleOf(host, rowOf('birch').querySelector('.project-row-menu')), null, 'its ⋮');
  assert.equal(dragHandleOf(host, rowOf('elm').querySelector('.projects-open-there')), null, 'its Open there');
  const sorted = await projectList({ mode: 'name-asc' });
  assert.deepEqual(pick(dragHandleOf(sorted.host, sorted.rowOf('apple'))), { kind: 'project', id: 'prj_apple', relayId: 'relay-a', state: 'sorted' });
});

test('a project row dragged: drops within its own section with its relay; another section lands nowhere; sorted refuses', async () => {
  const env = await projectList();
  const { calls, pointer, rowOf, document } = env;
  pointer(rowOf('cedar'), 'pointerdown', 30, 90);
  pointer(rowOf('cedar'), 'pointermove', 30, 96);
  assert.ok(document.querySelector('body > .project-drag-ghost'), 'a ghost');
  assert.equal(document.querySelector('body > .project-drag-ghost').dataset.projectId, undefined, 'the ghost carries no id');
  pointer(document, 'pointermove', 30, 5);
  assert.ok(rowOf('apple').classList.contains('project-drop-before'));
  pointer(document, 'pointerup', 30, 5);
  assert.deepEqual(calls.drops, [{ kind: 'project', id: 'prj_cedar', milestoneId: '', relayId: 'relay-a', target: 'prj_apple', edge: 'before', shown: ['prj_apple', 'prj_birch', 'prj_cedar'] }]);
  assert.deepEqual(calls.hold, [true, false]);
  // Onto relay B's rows: no mark, no drop.
  pointer(rowOf('apple'), 'pointerdown', 30, 10);
  pointer(rowOf('apple'), 'pointermove', 30, 16);
  pointer(document, 'pointermove', 30, 200);
  assert.equal(env.host.querySelector('.project-drop-before, .project-drop-after'), null);
  pointer(document, 'pointerup', 30, 200);
  assert.equal(calls.drops.length, 1);
  const sorted = await projectList({ mode: 'name-desc' });
  sorted.pointer(sorted.rowOf('apple'), 'pointerdown', 30, 90);
  sorted.pointer(sorted.rowOf('apple'), 'pointermove', 30, 100);
  assert.deepEqual(sorted.calls.refused, ['project']);
  assert.equal(sorted.document.querySelector('.project-drag-ghost'), null);
});

test('the page\'s own binding (slices and milestones) leaves the list\'s rows alone', async () => {
  const { calls, pointer, rowOf, document } = await projectList({ kinds: ['slice', 'milestone'] });
  pointer(rowOf('cedar'), 'pointerdown', 30, 90);
  pointer(rowOf('cedar'), 'pointermove', 30, 96);
  pointer(document, 'pointermove', 30, 5);
  pointer(document, 'pointerup', 30, 5);
  assert.deepEqual(calls, { hold: [], drops: [], refused: [] });
});
