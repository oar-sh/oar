import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import {
  createReleaseOrder, markReleaseDrag, releaseDropAfter, releaseOrderHint, releaseOrderSorted, releaseStepAfter, withReleaseMoves,
  RELEASE_MOVE_DOWN, RELEASE_MOVE_UP, RELEASE_STALE_TEXT,
} from './project-release-order.mjs';
import { dragHandleOf } from './project-page-drag.mjs';
import { renderProjectPage } from './project-page-view.mjs';
import { tEn } from './i18n-test-helper.mjs';

// The release menu's own Delete item, as project-page-view gives it.
const DELETE = tEn('project.releaseMenu.delete');

// The order of a project's release groups: where a drop and a Move up or
// Move down put a group (`after`), who gets the handle, and what the page's
// side sends, shows and says. Names are invented.

const IDS = ['rel_a', 'rel_b', 'rel_c'];

test('a drop maps to the group it follows: first, middle, last; onto itself and its own place move nothing', () => {
  assert.equal(releaseDropAfter(IDS, 'rel_c', 'rel_a', 'before'), '', 'first');
  assert.equal(releaseDropAfter(IDS, 'rel_c', 'rel_a', 'after'), 'rel_a', 'middle, from below');
  assert.equal(releaseDropAfter(IDS, 'rel_a', 'rel_c', 'before'), 'rel_b', 'middle, from above');
  assert.equal(releaseDropAfter(IDS, 'rel_a', 'rel_c', 'after'), 'rel_c', 'last');
  assert.equal(releaseDropAfter(IDS, 'rel_b', 'rel_b', 'before'), null, 'onto itself');
  assert.equal(releaseDropAfter(IDS, 'rel_b', 'rel_b', 'after'), null, 'onto itself');
  assert.equal(releaseDropAfter(IDS, 'rel_b', 'rel_a', 'after'), null, 'its own place');
  assert.equal(releaseDropAfter(IDS, 'rel_b', 'rel_c', 'before'), null, 'its own place');
  assert.equal(releaseDropAfter(IDS, 'rel_x', 'rel_a', 'before'), null, 'a group that is not there');
  assert.equal(releaseDropAfter(IDS, 'rel_a', 'rel_x', 'after'), null, 'a target that is not there');
});

test('Move up and Move down: one place each way, nothing at the ends', () => {
  assert.equal(releaseStepAfter(IDS, 'rel_a', RELEASE_MOVE_UP), null, 'the first one up');
  assert.equal(releaseStepAfter(IDS, 'rel_b', RELEASE_MOVE_UP), '');
  assert.equal(releaseStepAfter(IDS, 'rel_c', RELEASE_MOVE_UP), 'rel_a');
  assert.equal(releaseStepAfter(IDS, 'rel_a', RELEASE_MOVE_DOWN), 'rel_b');
  assert.equal(releaseStepAfter(IDS, 'rel_b', RELEASE_MOVE_DOWN), 'rel_c');
  assert.equal(releaseStepAfter(IDS, 'rel_c', RELEASE_MOVE_DOWN), null, 'the last one down');
  assert.equal(releaseStepAfter(IDS, 'rel_x', RELEASE_MOVE_DOWN), null);
  assert.equal(releaseStepAfter(IDS, 'rel_b', 'sideways'), null);
  assert.equal(releaseStepAfter(['rel_a'], 'rel_a', RELEASE_MOVE_UP), null);
  assert.equal(releaseStepAfter(['rel_a'], 'rel_a', RELEASE_MOVE_DOWN), null);
});

test('with groups the page filter leaves out, Move up and Move down count only the shown ones and pass the hidden in place', () => {
  const hidden = new Set(['rel_a']);
  assert.equal(releaseStepAfter(IDS, 'rel_b', RELEASE_MOVE_UP, hidden), null, 'the first shown one up');
  assert.equal(releaseStepAfter(IDS, 'rel_c', RELEASE_MOVE_UP, hidden), 'rel_a', 'before the shown one above, after the hidden one');
  assert.equal(releaseStepAfter(IDS, 'rel_b', RELEASE_MOVE_DOWN, hidden), 'rel_c');
  assert.equal(releaseStepAfter(IDS, 'rel_a', RELEASE_MOVE_DOWN, hidden), null, 'a hidden group has no moves');
  const middle = new Set(['rel_b']);
  assert.equal(releaseStepAfter(IDS, 'rel_c', RELEASE_MOVE_UP, middle), '', 'past the hidden one to the top');
  assert.equal(releaseStepAfter(IDS, 'rel_a', RELEASE_MOVE_DOWN, middle), 'rel_c', 'past the hidden one, after the shown one below');
  const last = new Set(['rel_c']);
  assert.equal(releaseStepAfter(IDS, 'rel_b', RELEASE_MOVE_DOWN, last), null, 'the last shown one down');
  assert.equal(releaseStepAfter(IDS, 'rel_b', RELEASE_MOVE_UP, new Set()), '', 'an empty set hides nothing');
  const items = [{ id: 'delete', label: DELETE }];
  assert.deepEqual(withReleaseMoves(items, IDS, 'rel_b', hidden).map((item) => item.label), [tEn('common.action.moveDown'), DELETE]);
  assert.deepEqual(withReleaseMoves(items, IDS, 'rel_c', hidden).map((item) => item.label), [tEn('common.action.moveUp'), DELETE]);
  assert.deepEqual(withReleaseMoves(items, IDS, 'rel_b', new Set(['rel_a', 'rel_c'])).map((item) => item.label), [DELETE], 'the only shown one');
});

test('the menu gets Move up and Move down before Delete, each only where it moves the group', () => {
  const items = [{ id: 'edit', label: 'Change…' }, { id: 'delete', label: DELETE }];
  const labels = (id, ids = IDS, from = items) => withReleaseMoves(from, ids, id).map((item) => item.label);
  assert.deepEqual(labels('rel_b'), ['Change…', tEn('common.action.moveUp'), tEn('common.action.moveDown'), DELETE]);
  assert.deepEqual(labels('rel_a'), ['Change…', tEn('common.action.moveDown'), DELETE]);
  assert.deepEqual(labels('rel_c'), ['Change…', tEn('common.action.moveUp'), DELETE]);
  assert.deepEqual(labels('rel_a', ['rel_a']), ['Change…', DELETE]);
  assert.deepEqual(labels('rel_b', IDS, [{ id: 'edit', label: 'Change…' }]), ['Change…', tEn('common.action.moveUp'), tEn('common.action.moveDown')], 'at the end without a Delete');
  assert.deepEqual(items.map((item) => item.id), ['edit', 'delete'], 'the list given is left as it is');
});

// ─── The page's side, with the page's parts faked ───

const group = (id, version) => ({ id, key: id.replace('rel_', ''), version });
function bench({ answer = { ok: true }, refusalText, mayMove, hiddenIds } = {}) {
  let page = { project: { id: 'prj_walnut' }, releaseGroups: [group('rel_a', 3), group('rel_b', 1), group('rel_c', 7)] };
  const log = [];
  const state = { open: 'prj_walnut', answer, relay: null };
  const shown = () => page.releaseGroups.map((each) => each.id);
  const order = createReleaseOrder({
    getPage: () => page,
    setPage: (next) => { page = next; },
    openId: () => state.open,
    paint: () => log.push(['paint', shown().join(' ')]),
    call: async (project, rest, options) => {
      log.push(['call', project, rest, options]);
      return state.answer;
    },
    reload: async () => {
      log.push(['reload']);
      if (state.relay) page = { ...page, releaseGroups: state.relay };
    },
    notice: (text) => log.push(['notice', text]),
    ...(refusalText ? { refusalText } : {}),
    ...(mayMove ? { mayMove } : {}),
    ...(hiddenIds ? { hiddenIds } : {}),
  });
  return { order, log, state, shown };
}

test('a drop shows the new order at once, sends the group it follows with the version shown, then reads the page', async () => {
  const { order, log, shown } = bench();
  const sent = order.drop({ id: 'rel_c', target: 'rel_a', edge: 'before' });
  assert.deepEqual(shown(), ['rel_c', 'rel_a', 'rel_b'], 'before the answer');
  assert.deepEqual(log[0], ['paint', 'rel_c rel_a rel_b']);
  assert.deepEqual(await sent, { ok: true });
  assert.deepEqual(log.slice(1), [
    ['call', 'prj_walnut', '/releases/rel_c', { method: 'PATCH', body: { after: '', version: 7 } }],
    ['reload'],
  ]);
});

test('Move down and Move up send the same call; a move that moves nothing sends none', async () => {
  const { order, log, shown } = bench();
  await order.step('rel_a', RELEASE_MOVE_DOWN);
  assert.deepEqual(shown(), ['rel_b', 'rel_a', 'rel_c']);
  await order.step('rel_c', RELEASE_MOVE_UP);
  assert.deepEqual(shown(), ['rel_b', 'rel_c', 'rel_a']);
  assert.deepEqual(log.filter(([what]) => what === 'call').map(([, , rest, options]) => [rest, options.body]), [
    ['/releases/rel_a', { after: 'rel_b', version: 3 }],
    ['/releases/rel_c', { after: 'rel_b', version: 7 }],
  ]);
  log.length = 0;
  assert.equal(order.step('rel_b', RELEASE_MOVE_UP), null, 'the first one up');
  assert.equal(order.step('rel_a', RELEASE_MOVE_DOWN), null, 'the last one down');
  assert.equal(order.drop({ id: 'rel_c', target: 'rel_c', edge: 'before' }), null, 'onto itself');
  assert.equal(order.drop({ id: 'rel_x', target: 'rel_a', edge: 'before' }), null, 'a group that is not there');
  assert.deepEqual(log, [], 'nothing drawn, sent or read');
});

test('with a group the page filter hides, the first shown one does not move up and the next one goes before it, the hidden one staying first', async () => {
  const { order, log, shown } = bench({ hiddenIds: () => new Set(['rel_a']) });
  assert.equal(order.step('rel_b', RELEASE_MOVE_UP), null, 'first on screen');
  assert.deepEqual(log, [], 'nothing drawn, sent or read');
  await order.step('rel_c', RELEASE_MOVE_UP);
  assert.deepEqual(shown(), ['rel_a', 'rel_c', 'rel_b']);
  assert.deepEqual(log.filter(([what]) => what === 'call').map(([, , rest, options]) => [rest, options.body]), [
    ['/releases/rel_c', { after: 'rel_a', version: 7 }],
  ]);
});

test('where the groups are not the page\'s to move (a paired relay\'s page), Move up, Move down and a drop move nothing; on the own page the same ones go', async () => {
  let own = false;
  const { order, log, shown } = bench({ mayMove: () => own });
  assert.equal(order.step('rel_b', RELEASE_MOVE_UP), null, tEn('common.action.moveUp'));
  assert.equal(order.step('rel_b', RELEASE_MOVE_DOWN), null, tEn('common.action.moveDown'));
  assert.equal(order.drop({ id: 'rel_c', target: 'rel_a', edge: 'before' }), null, 'a drop');
  assert.deepEqual(log, [], 'nothing drawn, sent or read');
  assert.deepEqual(shown(), ['rel_a', 'rel_b', 'rel_c']);
  own = true;
  await order.step('rel_b', RELEASE_MOVE_UP);
  await order.step('rel_b', RELEASE_MOVE_DOWN);
  await order.drop({ id: 'rel_c', target: 'rel_a', edge: 'before' });
  assert.deepEqual(log.filter(([what]) => what === 'call').map(([, , rest, options]) => [rest, options.body]), [
    ['/releases/rel_b', { after: '', version: 1 }],
    ['/releases/rel_b', { after: 'rel_a', version: 1 }],
    ['/releases/rel_c', { after: '', version: 7 }],
  ]);
  assert.deepEqual(shown(), ['rel_c', 'rel_a', 'rel_b']);
});

test('a version conflict: the page is read and the move sent once more; a second conflict is said and the page reads the order as it now stands', async () => {
  const { order, log, state, shown } = bench({ answer: { ok: false, status: 409, code: 'PROJECT_CONFLICT' } });
  state.relay = [group('rel_b', 2), group('rel_a', 4), group('rel_c', 8)];
  const result = await order.drop({ id: 'rel_c', target: 'rel_a', edge: 'before' });
  assert.equal(result.ok, false);
  assert.deepEqual(log.slice(1), [
    ['call', 'prj_walnut', '/releases/rel_c', { method: 'PATCH', body: { after: '', version: 7 } }],
    ['reload'],
    ['paint', 'rel_c rel_b rel_a'],
    ['call', 'prj_walnut', '/releases/rel_c', { method: 'PATCH', body: { after: '', version: 8 } }],
    ['notice', RELEASE_STALE_TEXT],
    ['reload'],
  ]);
  assert.deepEqual(shown(), ['rel_b', 'rel_a', 'rel_c'], 'the relay\'s order, not the dropped one');
});

// A relay that keeps the groups' order and versions: a move with the group's
// version lands and raises it by one, any other version is a conflict.
function relayBench(groups = [group('rel_a', 3), group('rel_b', 5), group('rel_c', 7)]) {
  let page = { project: { id: 'prj_walnut' }, releaseGroups: groups.map((each) => ({ ...each })) };
  let held = groups.map((each) => ({ ...each }));
  const log = [];
  const gates = [];
  const order = createReleaseOrder({
    getPage: () => page,
    setPage: (next) => { page = next; },
    openId: () => 'prj_walnut',
    paint: () => {},
    call: async (project, rest, { body }) => {
      log.push(['call', rest, body]);
      await new Promise((resolve) => { gates.push(resolve); });
      const id = rest.split('/').pop();
      const moved = held.find((each) => each.id === id);
      if (body.version !== moved.version) return { ok: false, status: 409, code: 'PROJECT_CONFLICT' };
      const others = held.filter((each) => each !== moved);
      const next = { ...moved, version: moved.version + 1 };
      others.splice(body.after ? others.findIndex((each) => each.id === body.after) + 1 : 0, 0, next);
      held = others;
      return { ok: true, response: { ok: true, releaseGroupId: id, version: next.version } };
    },
    reload: async () => {
      log.push(['reload']);
      page = { ...page, releaseGroups: held.map((each) => ({ ...each })) };
    },
    notice: (text) => log.push(['notice', text]),
  });
  // Lets the call on its way answer, once it is there.
  const answerOne = async () => {
    for (let turn = 0; turn < 50 && !gates.length; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    gates.shift()();
  };
  return {
    order, log, answerOne,
    shown: () => page.releaseGroups.map((each) => each.id),
    relay: () => held.map((each) => each.id),
    touch: (id) => { held = held.map((each) => (each.id === id ? { ...each, version: each.version + 1 } : each)); },
  };
}

test('three moves in a row queue: shown at once, sent one after the other with the version the one before answered, read once at the end, nothing said', async () => {
  const { order, log, answerOne, shown, relay } = relayBench();
  const sent = [
    order.step('rel_c', RELEASE_MOVE_UP),
    order.step('rel_c', RELEASE_MOVE_UP),
    order.drop({ id: 'rel_a', target: 'rel_b', edge: 'after' }),
  ];
  assert.deepEqual(shown(), ['rel_c', 'rel_b', 'rel_a'], 'all three shown before any answer');
  await answerOne();
  await answerOne();
  await answerOne();
  assert.deepEqual((await Promise.all(sent)).map((result) => result.ok), [true, true, true]);
  assert.deepEqual(log, [
    ['call', '/releases/rel_c', { after: 'rel_a', version: 7 }],
    ['call', '/releases/rel_c', { after: '', version: 8 }],
    ['call', '/releases/rel_a', { after: 'rel_b', version: 3 }],
    ['reload'],
  ]);
  assert.deepEqual(relay(), ['rel_c', 'rel_b', 'rel_a'], 'landed in order');
  assert.deepEqual(shown(), ['rel_c', 'rel_b', 'rel_a']);
});

test('a conflict in the queue: the page is read, the moves still waiting stay shown, that move goes once more and the rest follow; nothing said', async () => {
  const { order, log, answerOne, shown, relay, touch } = relayBench();
  touch('rel_c'); // changed elsewhere: 8 on the relay, 7 on the page
  const sent = [order.step('rel_c', RELEASE_MOVE_UP), order.step('rel_a', RELEASE_MOVE_DOWN)];
  assert.deepEqual(shown(), ['rel_c', 'rel_a', 'rel_b']);
  await answerOne();
  await answerOne();
  assert.deepEqual(shown(), ['rel_c', 'rel_a', 'rel_b'], 'both still shown after the read in between');
  await answerOne();
  assert.deepEqual((await Promise.all(sent)).map((result) => result.ok), [true, true]);
  assert.deepEqual(log, [
    ['call', '/releases/rel_c', { after: 'rel_a', version: 7 }],
    ['reload'],
    ['call', '/releases/rel_c', { after: 'rel_a', version: 8 }],
    ['call', '/releases/rel_a', { after: 'rel_c', version: 3 }],
    ['reload'],
  ]);
  assert.deepEqual(relay(), ['rel_c', 'rel_a', 'rel_b']);
  assert.deepEqual(shown(), relay());
});

test('a move refused in the queue is said once; the moves behind it are not sent and the page reads the relay\'s order', async () => {
  const { order, log, state, shown } = bench({ answer: { ok: false, status: 403, code: 'PROJECT_RIGHT_REQUIRED' }, refusalText: () => 'Not allowed here.' });
  state.relay = [group('rel_a', 3), group('rel_b', 5), group('rel_c', 7)];
  const sent = [order.step('rel_a', RELEASE_MOVE_DOWN), order.step('rel_a', RELEASE_MOVE_DOWN)];
  assert.deepEqual(shown(), ['rel_b', 'rel_c', 'rel_a']);
  const [first, second] = await Promise.all(sent);
  assert.equal(first.ok, false);
  assert.equal(second, null, 'not sent');
  assert.deepEqual(log.filter(([what]) => what !== 'paint').map(([what, , rest]) => (what === 'call' ? rest : what)), ['/releases/rel_a', 'notice', 'reload']);
  assert.deepEqual(shown(), ['rel_a', 'rel_b', 'rel_c']);
});

test('another refusal is said in its own words, or plainly; the page is read again either way', async () => {
  const said = bench({ answer: { ok: false, status: 403, code: 'PROJECT_RIGHT_REQUIRED' }, refusalText: () => 'Not allowed here.' });
  await said.order.step('rel_a', RELEASE_MOVE_DOWN);
  assert.deepEqual(said.log.slice(2), [['notice', 'Not allowed here.'], ['reload']]);
  const plain = bench({ answer: { ok: false, status: 500 } });
  await plain.order.step('rel_a', RELEASE_MOVE_DOWN);
  assert.deepEqual(plain.log.slice(2), [['notice', tEn('projects.releaseOrder.failed')], ['reload']]);
});

test('an answer for a page that was left in the meantime says and reads nothing', async () => {
  const { order, log, state } = bench({ answer: { ok: false, code: 'PROJECT_CONFLICT' } });
  const sent = order.drop({ id: 'rel_c', target: 'rel_a', edge: 'before' });
  await Promise.resolve(); // the call is on its way
  state.open = 'prj_other';
  await sent;
  assert.deepEqual(log.map(([what]) => what), ['paint', 'call']);
});

// ─── Who gets the handle: the page drawn by the real view ───

const progress = { verified: 0, total: 1, dropped: 0, label: '0 of 1 verified' };
const releaseGroup = (id, key, extra = {}) => ({
  id, key, title: '', goal: '', state: 'open', position: 0, version: 1, milestones: [], slices: [], keptOut: [], effective: [],
  progress: null, merged: { merged: 0, pending: 0, dropped: 0, total: 0 }, open: [], release: null, notesDraft: '', ...extra,
});
function drawn(groups, { readOnly = false } = {}) {
  const { document } = new JSDOM('<!doctype html><body><div id="messages"></div></body>', { url: 'http://localhost/' }).window;
  const host = document.getElementById('messages');
  host.replaceChildren(renderProjectPage(document, {
    ok: true,
    relay: { id: 'relay-a' },
    project: { id: 'prj_walnut', key: 'walnut', name: 'Walnut', state: 'active', version: 2 },
    readOnly,
    readOnlyReason: readOnly ? 'archived' : null,
    progress,
    currentMilestoneId: 'mil_b',
    milestones: [{ id: 'mil_b', key: 'beds', title: 'Raised beds', goal: '', state: 'open', version: 1, progress, slices: [] }],
    releaseGroups: groups,
    links: [],
    verifications: [],
    activity: [],
    history: { entries: [], before: null, more: false },
  }, { now: Date.now() }));
  const heads = [...host.querySelectorAll('li.project-release[data-release-id] > details > summary.project-release-head, li.project-release[data-release-id] summary.project-release-head')];
  return { host, heads: [...new Set(heads)] };
}

test('the handle: on every group\'s head for who may change the groups, released ones too; none on a read-only page or with one group', () => {
  const owner = drawn([releaseGroup('rel_a', '1.4.0'), releaseGroup('rel_s', '1.3.0', { state: 'released', release: { releaseVersion: '1.3.0', commit: 'a'.repeat(40), tag: '', notes: '' } })]);
  assert.equal(owner.heads.length, 2);
  assert.deepEqual(owner.heads.map((head) => head.dataset.releaseDrag), ['on', 'on']);
  const handle = dragHandleOf(owner.host, owner.heads[1]);
  assert.deepEqual([handle?.kind, handle?.id, handle?.state], ['release', owner.heads[1].closest('li.project-release').dataset.releaseId, 'on']);
  assert.equal(handle.list, owner.host.querySelector('ul.project-release-list'));

  const reader = drawn([releaseGroup('rel_a', '1.4.0'), releaseGroup('rel_b', '1.5.0')], { readOnly: true });
  assert.equal(reader.heads.length, 2);
  assert.deepEqual(reader.heads.map((head) => head.dataset.releaseDrag), [undefined, undefined]);
  assert.equal(dragHandleOf(reader.host, reader.heads[0]), null, 'no handle without the right');

  const single = drawn([releaseGroup('rel_a', '1.4.0')]);
  assert.equal(single.heads.length, 1);
  assert.equal(single.heads[0].dataset.releaseDrag, undefined, 'nothing to pass');
});

test('markReleaseDrag goes by the group\'s menu (who may change it) and the number of groups', () => {
  const head = () => ({ dataset: {} });
  const two = [{ id: 'rel_a' }, { id: 'rel_b' }];
  const marked = (one, groups) => { const node = head(); markReleaseDrag(node, one, groups); return node.dataset.releaseDrag; };
  assert.equal(marked({ menu: true }, two), 'on');
  assert.equal(marked({ menu: false }, two), undefined);
  assert.equal(marked({}, two), undefined);
  assert.equal(marked({ menu: true }, [two[0]]), undefined);
  // Sorted by version (Newest or Oldest first): no drag; Manual keeps it.
  const sortedMark = (sorted) => { const node = head(); markReleaseDrag(node, { menu: true }, two, sorted); return node.dataset.releaseDrag; };
  assert.equal(sortedMark(true), undefined);
  assert.equal(sortedMark(false), 'on');
});

test('releaseOrderSorted and releaseOrderHint: Newest and Oldest first are sorted and say so; Manual and anything else are not', () => {
  assert.equal(releaseOrderSorted('newest'), true);
  assert.equal(releaseOrderSorted('oldest'), true);
  assert.equal(releaseOrderSorted('manual'), false);
  assert.equal(releaseOrderSorted(undefined), false);
  assert.match(releaseOrderHint('oldest'), /^Shown oldest first by version\./);
  assert.equal(releaseOrderHint('manual'), '');
});
