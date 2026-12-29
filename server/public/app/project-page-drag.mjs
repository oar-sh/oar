// Drag and drop on a project's page: slices within their milestone, and
// milestones and release groups by their heads. The pure part says where a row lands; the
// pointer part follows conversation-list-drag.mjs (a mouse drag starts after a
// few pixels, a finger lifts a row with a long press and drags it once it
// moves). The page holds its repaints while a row is lifted or dragged
// (`onHold`) and does the call and the repaint (`onDrop`).
//
// The view marks what may move: `ol.project-slices[data-slice-drag]` and a
// milestone head's `summary[data-milestone-drag]`, "on", also while a filter
// shows part of the list: a dropped row lands next to the row it was dropped
// at and the rows left out keep their order. Nothing is marked on a
// read-only page or in a closed milestone. A release group's head is
// `summary[data-release-drag]` (project-release-order.mjs marks it): its row
// `li.project-release[data-release-id]` moves among its list's.
//
// The Projects list uses the same code for its rows (kind "project"): a row
// `li.project-row[data-project-id]` of `ul.projects-list[data-project-drag]`
// is its own handle, "sorted" (a name order) refusing: the press says so
// with `onRefused`. Each binding takes the kinds it names (`kinds`), so the
// page's and the list's bindings on one host never both take a press.

import { autoScrollStep } from './conversation-group-drag.mjs';
import { bindLongPress, LONG_PRESS_SLOP_PX } from './context-menu.mjs';

const MOUSE_DRAG_THRESHOLD_PX = 4;
const CLICK_GUARD_MS = 400;
// The parts of a head that are controls of their own.
const NOT_A_HANDLE = 'a, input, textarea, select, .project-head-tools, .project-slice-tools, [data-page-action], .project-row-menu, .projects-open-there';
const PAGE_KINDS = Object.freeze(['slice', 'milestone', 'release']);
// What a long press lifts, per kind.
const LONG_PRESS_SELECTORS = Object.freeze({
  slice: '.project-slice-head',
  milestone: 'summary.project-milestone-head[data-milestone-drag]',
  release: 'summary.project-release-head[data-release-drag]',
  project: 'ul.projects-list[data-project-drag] > li.project-row[data-project-id]',
});
// A row found again after a repaint, per kind: its selector, its id's data
// name and its head inside it (none: the row is its own handle).
const ROWS_NOW = Object.freeze({
  slice: ['li.project-slice[data-slice-id]', 'sliceId', '.project-slice-head'],
  project: ['li.project-row[data-project-id]', 'projectId', ''],
  milestone: ['.project-milestone-fold[data-milestone-id]', 'milestoneId', 'summary.project-milestone-head'],
  release: ['li.project-release[data-release-id]', 'releaseId', 'summary.project-release-head'],
});
const DROP_CLASSES = ['project-drop-before', 'project-drop-after'];

const toText = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * A milestone's slices in their new order after `dragged` is dropped on the
 * `edge` ('before' or 'after') of `target`: the full list, or null when the
 * drop changes nothing or names a slice that is not in the list. `ids` is
 * the whole list, the slices a filter leaves out too: the dragged one goes
 * right before or after its target, the others keep their order.
 */
export function sliceDropOrder(ids, dragged, target, edge) {
  const order = (ids || []).map(toText);
  if (!order.includes(dragged) || !order.includes(target) || dragged === target) return null;
  const rest = order.filter((id) => id !== dragged);
  const at = rest.indexOf(target) + (edge === 'after' ? 1 : 0);
  rest.splice(at, 0, dragged);
  return rest.every((id, i) => id === order[i]) ? null : rest;
}

/**
 * The project's milestones in their new order after `dragged` is dropped on
 * `target`'s `edge`: it goes right before or after its target. The others,
 * the ones the page leaves out included, keep their order; the milestones in
 * `fixedIds` (the closed ones the page leaves out) never move themselves, and
 * a drop that only would pass one of them changes nothing. The full list, or
 * null when nothing changes.
 */
export function milestoneDropOrder(allIds, fixedIds, dragged, target, edge) {
  const all = (allIds || []).map(toText);
  const fixed = new Set((fixedIds || []).map(toText));
  if (fixed.has(dragged) || fixed.has(target)) return null;
  if (!sliceDropOrder(all.filter((id) => !fixed.has(id)), dragged, target, edge)) return null;
  return sliceDropOrder(all, dragged, target, edge);
}

/**
 * `allIds` after `dragged` is dropped on `target`'s `edge`, the ids in
 * `fixedIds` keeping their places: the others move among themselves in the
 * slots left. The full list, or null when nothing changes.
 */
export function dropOrderKeepingPlaces(allIds, fixedIds, dragged, target, edge) {
  const all = (allIds || []).map(toText);
  const fixed = new Set((fixedIds || []).map(toText));
  const moved = sliceDropOrder(all.filter((id) => !fixed.has(id)), dragged, target, edge);
  if (!moved) return null;
  let next = 0;
  return all.map((id) => (fixed.has(id) ? id : moved[next++]));
}

/**
 * What a press on `target` would drag: `{ kind: 'slice', id, row, list,
 * milestoneId, state }`, `{ kind: 'milestone', id, row, head, state }` (state
 * "on"), `{ kind: 'release', id, row, list, head, state }` (state "on") or `{ kind: 'project', id, row, list, relayId, state }`
 * (state "on" or "sorted"), or null for no handle (a button, link or the
 * tools strip, a closed milestone, a read-only page).
 */
export function dragHandleOf(host, target) {
  const node = target?.closest ? target : target?.parentElement;
  if (!node?.closest || !host.contains(node)) return null;
  const control = node.closest(NOT_A_HANDLE);
  const sliceHead = node.closest('.project-slice-head');
  if (sliceHead) {
    // The head of a folding slice is a button: it is the handle, its own inner controls are not.
    if (control && sliceHead.contains(control)) return null;
    const row = sliceHead.closest('li.project-slice[data-slice-id]');
    const list = row?.parentElement;
    const state = list?.matches?.('ol.project-slices[data-slice-drag]') ? list.dataset.sliceDrag : '';
    if (!row || !state || !host.contains(list)) return null;
    return { kind: 'slice', id: row.dataset.sliceId, row, list, milestoneId: list.dataset.milestoneId || '', state };
  }
  const projectRow = node.closest('li.project-row[data-project-id]');
  if (projectRow) {
    if (control && projectRow.contains(control)) return null;
    const list = projectRow.parentElement;
    const state = list?.matches?.('ul.projects-list[data-project-drag]') ? list.dataset.projectDrag : '';
    if (!state || !host.contains(list)) return null;
    return { kind: 'project', id: projectRow.dataset.projectId, row: projectRow, list, relayId: list.dataset.relayId || '', state };
  }
  if (control) return null;
  const releaseHead = node.closest('summary.project-release-head[data-release-drag]');
  if (releaseHead) {
    const row = releaseHead.closest('li.project-release[data-release-id]');
    const list = row?.parentElement;
    if (!row || !list?.matches?.('ul.project-release-list') || !host.contains(list)) return null;
    return { kind: 'release', id: row.dataset.releaseId, row, list, head: releaseHead, state: releaseHead.dataset.releaseDrag };
  }
  const head = node.closest('summary.project-milestone-head[data-milestone-drag]');
  if (!head || !host.contains(head)) return null;
  const fold = head.closest('.project-milestone-fold[data-milestone-id]');
  const row = fold?.parentElement?.matches?.('.project-milestone') ? fold.parentElement : fold;
  if (!row) return null;
  return { kind: 'milestone', id: fold.dataset.milestoneId, row, head, state: head.dataset.milestoneDrag };
}

/**
 * Binds the drag to the page's `host` (which is also what scrolls).
 * `onHold(on)` holds and lets go the page's repaints; `onDrop({ kind, id,
 * target, edge, milestoneId, shown })` gets a drop that lands (before the
 * hold is let go; `shown`: the ids of the rows on screen); `onRefused(kind)` the
 * first press or drag on a filtered (or sorted) list. `kinds`: what this
 * binding drags (default the page's slices, milestones and release groups; the Projects list
 * passes ['project']). Returns `{ cancel, isActive }`.
 */
export function bindProjectPageDrag(host, {
  onHold = () => {},
  onDrop = () => {},
  onRefused = () => {},
  documentRef = document,
  windowRef = window,
  longPress = bindLongPress,
  kinds = PAGE_KINDS,
} = {}) {
  const handleOf = (target) => {
    const drag = dragHandleOf(host, target);
    return drag && kinds.includes(drag.kind) ? drag : null;
  };
  let session = null;
  let mousePress = null;
  let lifted = null;
  let held = false;
  let swallowClicksUntil = 0;

  const hold = (on) => {
    if (held === on) return;
    held = on;
    onHold(on);
  };

  // The rows a drop may go between: the slices of the same list, the
  // projects of the same section, the release groups, or the milestones
  // shown in the same list (one release group's, or the ones in no group).
  const rowsOf = (drag) => {
    if (drag.kind === 'slice') return [...drag.list.querySelectorAll(':scope > li.project-slice[data-slice-id]')];
    if (drag.kind === 'project') return [...drag.list.querySelectorAll(':scope > li.project-row[data-project-id]')];
    if (drag.kind === 'release') return [...drag.list.querySelectorAll(':scope > li.project-release[data-release-id]')];
    return [...host.querySelectorAll('.project-milestone-fold[data-milestone-id]')]
      .map((fold) => (fold.parentElement?.matches?.('.project-milestone') ? fold.parentElement : fold))
      .filter((row) => row.parentElement === drag.row.parentElement);
  };
  const idOf = (drag, row) => {
    if (drag.kind === 'slice') return row.dataset.sliceId;
    if (drag.kind === 'project') return row.dataset.projectId;
    if (drag.kind === 'release') return row.dataset.releaseId;
    return row.dataset.milestoneId || row.querySelector('.project-milestone-fold')?.dataset.milestoneId || '';
  };

  function clearMarks() {
    for (const name of DROP_CLASSES) for (const node of host.querySelectorAll(`.${name}`)) node.classList.remove(name);
  }

  // Where the pointer is: the row it is over and the half it is in; a drop
  // outside the rows' column (another milestone's list, say) lands nowhere.
  function dropAt(x, y) {
    const rows = rowsOf(session);
    const inList = session.kind !== 'milestone';
    const area = inList ? session.list.getBoundingClientRect() : host.getBoundingClientRect();
    if (x < area.left || x > area.right) return null;
    if (inList && (y < area.top - 4 || y > area.bottom + 4)) return null;
    for (const row of rows) {
      const rect = row.getBoundingClientRect();
      if (y < rect.top) return { row, edge: 'before' };
      if (y <= rect.bottom) return { row, edge: y < rect.top + rect.height / 2 ? 'before' : 'after' };
    }
    const last = rows.at(-1);
    return last ? { row: last, edge: 'after' } : null;
  }

  function update(x, y) {
    if (!session) return;
    session.x = x;
    session.y = y;
    session.ghost.style.transform = `translate(${Math.round(x - session.offsetX)}px, ${Math.round(y - session.offsetY)}px)`;
    clearMarks();
    const at = dropAt(x, y);
    const target = at ? idOf(session, at.row) : '';
    session.drop = at && target && target !== session.id ? { target, edge: at.edge } : null;
    if (session.drop) at.row.classList.add(at.edge === 'before' ? 'project-drop-before' : 'project-drop-after');
  }

  function frame() {
    if (!session) return;
    const box = host.getBoundingClientRect();
    const step = autoScrollStep(session.y, box.top, box.bottom);
    if (step) {
      const before = host.scrollTop;
      host.scrollTop = before + step;
      if (host.scrollTop !== before) update(session.x, session.y);
    }
    if (session) session.frame = windowRef.requestAnimationFrame(frame);
  }

  function makeGhost(row, rect) {
    const ghost = row.cloneNode(true);
    for (const node of [ghost, ...ghost.querySelectorAll('[id], [data-slice-id], [data-milestone-id], [data-project-id], [data-release-id]')]) {
      node.removeAttribute('id');
      delete node.dataset.sliceId;
      delete node.dataset.milestoneId;
      delete node.dataset.projectId;
      delete node.dataset.releaseId;
    }
    ghost.removeAttribute('tabindex');
    for (const node of ghost.querySelectorAll('button:not(.project-slice-head), .project-head-tools')) node.remove();
    ghost.classList.remove('project-drag-lifted', 'project-drag-source', ...DROP_CLASSES);
    ghost.classList.add('project-drag-ghost');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.style.width = `${Math.round(rect.width)}px`;
    ghost.style.left = '0px';
    ghost.style.top = '0px';
    return ghost;
  }

  const onMove = (event) => {
    if (session && event.pointerId === session.pointerId) update(event.clientX, event.clientY);
  };
  const onUp = (event) => {
    if (session && event.pointerId === session.pointerId) end(true);
  };
  const onCancel = (event) => {
    if (session && event.pointerId === session.pointerId) end(false);
  };
  const onKey = (event) => {
    if (!session || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    end(false);
  };
  const onBlur = () => end(false);
  const blockTouchMove = (event) => {
    if ((session || lifted) && event.cancelable) event.preventDefault();
  };

  function begin(drag, startX, startY, event) {
    if (session || drag?.state !== 'on' || !drag.row.isConnected) return false;
    documentRef.getSelection?.()?.removeAllRanges();
    const rect = drag.row.getBoundingClientRect();
    const ghost = makeGhost(drag.row, rect);
    documentRef.body.append(ghost);
    session = {
      ...drag,
      // The rows shown when it began: a milestone lands among these only.
      shown: rowsOf(drag).map((row) => idOf(drag, row)),
      pointerId: event.pointerId,
      pointerType: event.pointerType || 'mouse',
      ghost,
      offsetX: startX - rect.left,
      offsetY: startY - rect.top,
      x: startX,
      y: startY,
      drop: null,
      frame: 0,
    };
    hold(true);
    if (lifted) lifted.row.classList.remove('project-drag-lifted');
    lifted = null;
    drag.row.classList.add('project-drag-source');
    host.classList.add('project-page-dragging');
    host.style.touchAction = 'none';
    try { host.setPointerCapture?.(event.pointerId); } catch {}
    documentRef.addEventListener('pointermove', onMove, true);
    documentRef.addEventListener('pointerup', onUp, true);
    documentRef.addEventListener('pointercancel', onCancel, true);
    documentRef.addEventListener('keydown', onKey, true);
    windowRef.addEventListener('blur', onBlur);
    update(event.clientX, event.clientY);
    if (session) session.frame = windowRef.requestAnimationFrame(frame);
    return true;
  }

  function end(commit) {
    const ended = session;
    if (!ended) return;
    session = null;
    if (ended.frame) windowRef.cancelAnimationFrame(ended.frame);
    documentRef.removeEventListener('pointermove', onMove, true);
    documentRef.removeEventListener('pointerup', onUp, true);
    documentRef.removeEventListener('pointercancel', onCancel, true);
    documentRef.removeEventListener('keydown', onKey, true);
    windowRef.removeEventListener('blur', onBlur);
    try { host.releasePointerCapture?.(ended.pointerId); } catch {}
    ended.ghost.remove();
    clearMarks();
    ended.row.classList.remove('project-drag-source');
    host.classList.remove('project-page-dragging');
    host.style.touchAction = '';
    // The click this release makes folds and opens nothing.
    swallowClicksUntil = Date.now() + CLICK_GUARD_MS;
    const drop = commit ? ended.drop : null;
    // The drop draws its new order while the page still holds, so the page
    // repaints once.
    try {
      if (drop) onDrop({ kind: ended.kind, id: ended.id, milestoneId: ended.milestoneId || '', ...(ended.kind === 'project' ? { relayId: ended.relayId || '' } : {}), target: drop.target, edge: drop.edge, shown: ended.shown });
    } finally {
      hold(false);
    }
  }

  // A repaint between the press and the drag puts a new row in the pressed
  // one's place: the drag takes that row, or nothing when it is gone. The
  // same id may also be shown elsewhere (a strip, a search): only a row that
  // drags as the same kind counts.
  const handleNow = (drag) => {
    if (drag.row.isConnected) return drag;
    const [rowSelector, idName, headSelector] = ROWS_NOW[drag.kind];
    for (const row of host.querySelectorAll(rowSelector)) {
      if (row.dataset[idName] !== drag.id) continue;
      const head = headSelector ? row.querySelector(headSelector) : row;
      const now = head ? handleOf(head) : null;
      if (now && now.kind === drag.kind && now.id === drag.id && now.state) return now;
    }
    return null;
  };

  // A press on a filtered (or sorted) list says why nothing moves, once per press.
  const refuse = (drag) => {
    if (drag?.state && drag.state !== 'on') onRefused(drag.kind);
  };

  // Mouse: a press on a handle becomes a drag after a few pixels.
  host.addEventListener('pointerdown', (event) => {
    if (session || event.pointerType !== 'mouse' || event.button !== 0) return;
    const drag = handleOf(event.target);
    mousePress = drag ? { drag, x: event.clientX, y: event.clientY, pointerId: event.pointerId } : null;
  });
  // The browser's own drag of selected text would cancel the press: a handle never starts one.
  host.addEventListener('dragstart', (event) => {
    if (handleOf(event.target)) event.preventDefault();
  });
  host.addEventListener('pointermove', (event) => {
    if (session || !mousePress || event.pointerId !== mousePress.pointerId) return;
    if ((event.buttons & 1) === 0) {
      mousePress = null;
      return;
    }
    if (Math.hypot(event.clientX - mousePress.x, event.clientY - mousePress.y) <= MOUSE_DRAG_THRESHOLD_PX) return;
    const press = mousePress;
    mousePress = null;
    const drag = handleNow(press.drag);
    if (!drag) return;
    if (drag.state !== 'on') {
      refuse(drag);
      // A list row's release would open its page: a refused drag opens nothing.
      if (drag.kind === 'project') swallowClicksUntil = Date.now() + CLICK_GUARD_MS;
      return;
    }
    // A row repainted since the press may sit elsewhere: the ghost stays on it.
    const box = drag.row.getBoundingClientRect();
    const x = Math.min(Math.max(press.x, box.left), box.right);
    const y = Math.min(Math.max(press.y, box.top), box.bottom);
    if (begin(drag, x, y, event)) event.preventDefault();
  });
  for (const name of ['pointerup', 'pointercancel']) host.addEventListener(name, () => { mousePress = null; });

  // Touch: the page holds its repaints from the press on a row that may move,
  // so the row the long press lifts is still the one pressed. A press that
  // ends without a lift lets go: the finger up or moved off, another press
  // elsewhere, the window left. A second press on such a row keeps the hold.
  let touchPress = null;
  // The handle under the latest touch press, whatever its state: a press on
  // a filtered list holds nothing, so a repaint may replace its row before
  // the long press ends.
  let pressedHandle = null;
  const letGoTouch = () => {
    touchPress = null;
    if (!lifted && !session) hold(false);
  };
  host.addEventListener('pointerdown', (event) => {
    if (event.pointerType !== 'mouse') pressedHandle = handleOf(event.target);
    if (session) return;
    if (event.pointerType !== 'mouse' && handleOf(event.target)?.state === 'on') {
      touchPress = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      hold(true);
    } else if (touchPress) {
      letGoTouch();
    }
  });
  host.addEventListener('pointermove', (event) => {
    if (!touchPress || event.pointerId !== touchPress.pointerId || lifted || session) return;
    if (Math.abs(event.clientX - touchPress.x) > LONG_PRESS_SLOP_PX || Math.abs(event.clientY - touchPress.y) > LONG_PRESS_SLOP_PX) letGoTouch();
  });
  for (const name of ['pointerup', 'pointercancel', 'pointerleave']) {
    host.addEventListener(name, (event) => {
      if (touchPress && event.pointerId === touchPress.pointerId) letGoTouch();
    });
  }
  windowRef.addEventListener('blur', () => {
    if (touchPress) letGoTouch();
  });

  // Touch: a long press lifts the row; a move then drags it. On a filtered
  // list the long press says why instead, also of a row repainted since the press.
  longPress(host, kinds.map((kind) => LONG_PRESS_SELECTORS[kind]).filter(Boolean).join(', '), (target) => {
    let drag = handleOf(target);
    if (!drag && pressedHandle?.row.contains(target)) drag = handleNow(pressedHandle);
    refuse(drag);
  }, {
    lift: {
      canLift: (target) => handleOf(target)?.state === 'on',
      onLift: (target) => {
        const drag = handleOf(target);
        if (!drag) return;
        lifted = drag;
        hold(true);
        drag.row.classList.add('project-drag-lifted');
        windowRef.navigator?.vibrate?.(10);
      },
      onMove: (target, x, y, event) => {
        const drag = lifted || handleOf(target);
        const began = begin(drag, x, y, event);
        if (began) touchPress = null;
        return began;
      },
      onEnd: () => {
        if (lifted) lifted.row.classList.remove('project-drag-lifted');
        lifted = null;
        // A new press on a row that may move holds on.
        if (!session && !touchPress) hold(false);
      },
    },
  });
  host.addEventListener('touchmove', blockTouchMove, { passive: false });

  // The click that ends a drag folds and opens nothing; the next press is the user's again.
  windowRef.addEventListener('pointerdown', () => { swallowClicksUntil = 0; }, true);
  windowRef.addEventListener('click', (event) => {
    if (event.detail === 0 || Date.now() >= swallowClicksUntil) return;
    swallowClicksUntil = 0;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  documentRef.addEventListener('visibilitychange', () => {
    if (!documentRef.hidden) return;
    end(false);
    if (lifted) lifted.row.classList.remove('project-drag-lifted');
    lifted = null;
    touchPress = null;
    hold(false);
  });

  return {
    cancel() { end(false); },
    isActive() { return !!session; },
  };
}
