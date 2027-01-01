// The order of a project's release groups on its page: a group's head drags
// like a milestone's (project-page-drag.mjs, kind "release"), and its ⋮ has
// Move up and Move down for the keyboard. Either way one group goes after
// another (`after`: that group's id, "" for the top) with the group's
// version; the page shows the new order at once and reads the relay's
// after the answer. Moves made in a row queue. The folds go by group id, so they stay as they are.

import { t } from './i18n-core.mjs';
import { sliceDropOrder } from './project-page-drag.mjs';

const toText = (value) => (typeof value === 'string' ? value.trim() : '');
const idsOf = (groups) => (Array.isArray(groups) ? groups : []).map((group) => toText(group?.id)).filter(Boolean);

export const RELEASE_MOVE_UP = 'move-up';
export const RELEASE_MOVE_DOWN = 'move-down';
export const RELEASE_STALE_TEXT = t('projects.releaseOrder.stale', 'The release group changed meanwhile.');

/**
 * Where `dragged` goes when it is dropped on the `edge` ('before' or
 * 'after') of `target`, as the group it follows: an id of `ids` (the
 * groups in their order), "" for the top, or null when the drop changes
 * nothing (onto itself, its own place) or names a group that is not there.
 */
export function releaseDropAfter(ids, dragged, target, edge) {
  const order = sliceDropOrder(ids, dragged, target, edge);
  return order ? order[order.indexOf(dragged) - 1] || '' : null;
}

/**
 * The same for Move up and Move down (`step`): the group `id` follows the
 * one two above it ("" from the second place), or the one below it; null
 * for the first one up, the last one down and a group that is not there.
 * `hidden` (a Set of ids, the page filter's Releases) counts only the groups
 * shown: up goes before the shown one above (after whatever is just above
 * that one), down after the shown one below; a hidden group keeps its place.
 */
export function releaseStepAfter(ids, id, step, hidden = null) {
  const order = (ids || []).map(toText);
  const shown = hidden instanceof Set ? order.filter((each) => !hidden.has(each)) : order;
  const at = shown.indexOf(id);
  if (at < 0) return null;
  if (step === RELEASE_MOVE_UP) return at === 0 ? null : order[order.indexOf(shown[at - 1]) - 1] || '';
  if (step === RELEASE_MOVE_DOWN) return at === shown.length - 1 ? null : shown[at + 1];
  return null;
}

/**
 * A group's ⋮ entries (`items`, releaseMenuItems) with Move up and Move
 * down before Delete: each only where it moves the group among the shown
 * ones (`ids`: the groups in their order; `hidden` as for releaseStepAfter).
 */
export function withReleaseMoves(items, ids, id, hidden = null) {
  const moves = [
    { id: RELEASE_MOVE_UP, label: t('common.action.moveUp', 'Move up') },
    { id: RELEASE_MOVE_DOWN, label: t('common.action.moveDown', 'Move down') },
  ].filter((move) => releaseStepAfter(ids, id, move.id, hidden) !== null);
  const at = items.findIndex((item) => item.id === 'delete');
  return at < 0 ? [...items, ...moves] : [...items.slice(0, at), ...moves, ...items.slice(at)];
}

/**
 * Whether the page shows the groups sorted by version (the home relay's
 * Settings → General → Projects, the page's `releaseOrder`): then no drag and
 * no Move up or Move down; the order is the version's.
 */
export function releaseOrderSorted(order) {
  return order === 'newest' || order === 'oldest';
}

/** The line above sorted groups for who could move them; '' under Manual. */
export function releaseOrderHint(order) {
  if (!releaseOrderSorted(order)) return '';
  return order === 'newest'
    ? t('projects.releaseOrder.newestHint', 'Shown newest first by version. To drag them, set Release groups to Manual in Settings → General → Projects.')
    : t('projects.releaseOrder.oldestHint', 'Shown oldest first by version. To drag them, set Release groups to Manual in Settings → General → Projects.');
}

/**
 * Marks a group's head as a drag handle: for who may change the group
 * (`group.menu`, the owner's ⋮), while there is another group to pass and
 * the groups are not sorted by version (`sorted`).
 */
export function markReleaseDrag(head, group, groups, sorted = false) {
  if (!sorted && group?.menu === true && (groups || []).length > 1) head.dataset.releaseDrag = 'on';
}

/**
 * The page's side. `getPage()` and `setPage(page)`: the page as loaded;
 * `openId()`: the open project's id; `paint()`, `call(id, rest, { method,
 * body })` (the page's route call), `reload()`, `notice(text)` and
 * `refusalText(result)`; `mayMove()`: false where the groups are not the
 * page's to move (a paired relay's page); `hiddenIds()`: the groups the
 * page filter leaves out (a Set), which Move up and Move down pass. Returns `{ drop, step }`: a drop
 * of the drag (`{ id, target, edge }`) and a Move up or Move down, each the
 * call's promise, or null when nothing moves.
 *
 * Moves queue: each is shown at once and sent when the one before has its
 * answer, with the version that answer gave for its group (else the one the
 * page shows). The page is read again when the last one is answered.
 */
export function createReleaseOrder({ getPage, setPage, openId, paint, call, reload, notice, refusalText = () => '', mayMove = () => true, hiddenIds = () => null }) {
  const groupsNow = () => (Array.isArray(getPage()?.releaseGroups) ? getPage().releaseGroups : []);
  const find = (groups, id) => groups.find((each) => toText(each?.id) === id);
  const answered = new Map(); // Group id → the version its last move answered, until the page is read again.
  let queue = []; // The moves with no answer yet, the one on its way first.
  let tail = Promise.resolve();

  // Shows `moves` on the page as loaded (a read in between shows the relay's order again).
  function show(moves) {
    let groups = groupsNow();
    const before = idsOf(groups).join();
    for (const { id, after } of moves) {
      const group = find(groups, id);
      if (!group || (after && !find(groups, after))) continue;
      const rest = groups.filter((each) => each !== group);
      rest.splice(after ? rest.indexOf(find(rest, after)) + 1 : 0, 0, group);
      groups = rest;
    }
    if (idsOf(groups).join() === before) return;
    setPage({ ...getPage(), releaseGroups: groups });
    paint();
  }

  // Every move, dropped or stepped, comes through here.
  function place(id, after) {
    if (!mayMove() || after === null || !find(groupsNow(), id)) return null;
    const move = { id, after, project: openId() };
    queue.push(move);
    show([move]);
    const sent = tail.then(() => send(move));
    tail = sent.then(() => null, () => null);
    return sent;
  }

  function patch({ id, after, project }) {
    const shown = find(groupsNow(), id)?.version;
    const version = answered.has(id) ? answered.get(id) : (Number.isSafeInteger(shown) ? shown : null);
    return call(project, `/releases/${encodeURIComponent(id)}`, { method: 'PATCH', body: { after, version } });
  }

  // The page was left: its moves are gone with it.
  function left(move) {
    if (move.project === openId()) return false;
    queue = [];
    answered.clear();
    return true;
  }

  async function send(move) {
    if (!queue.includes(move) || left(move)) return null;
    show(queue);
    let result = await patch(move);
    if (left(move)) return result;
    if (!result.ok && result.code === 'PROJECT_CONFLICT') {
      // The group changed meanwhile: read it again and send the move once more, before anything is said.
      answered.clear();
      await reload();
      if (left(move)) return result;
      show(queue);
      result = await patch(move);
      if (left(move)) return result;
    }
    if (result.ok) {
      queue = queue.filter((each) => each !== move);
      if (Number.isSafeInteger(result.response?.version)) answered.set(move.id, result.response.version);
    } else {
      // Said once; the moves behind it went by an order that did not come about.
      queue = [];
      notice(result.code === 'PROJECT_CONFLICT' ? RELEASE_STALE_TEXT : (refusalText(result) || t('projects.releaseOrder.failed', 'The new order did not go through. Try again.')));
    }
    if (!queue.length) {
      await reload();
      answered.clear();
    }
    return result;
  }

  return {
    drop: ({ id, target, edge }) => place(id, releaseDropAfter(idsOf(groupsNow()), id, target, edge)),
    step: (id, step) => place(id, releaseStepAfter(idsOf(groupsNow()), id, step, hiddenIds())),
  };
}
