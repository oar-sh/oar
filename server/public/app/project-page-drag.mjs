// Drag and drop on a project's page: slices within their milestone, and
// milestones by their heads. The pure part says where a row lands; the
// pointer part follows conversation-list-drag.mjs (a mouse drag starts after a
// few pixels, a finger lifts a row with a long press and drags it once it
// moves). The page holds its repaints while a row is lifted or dragged
// (`onHold`) and does the call and the repaint (`onDrop`).
//
// The view marks what may move: `ol.project-slices[data-slice-drag]` and a
// milestone head's `summary[data-milestone-drag]`, "on" or "filtered" (a
// filter shows part of the list, so a drag would not know where a row goes:
// the press says so with `onRefused`). Nothing is marked on a read-only page
// or in a closed milestone.

import { autoScrollStep } from './conversation-group-drag.mjs';
import { bindLongPress, LONG_PRESS_SLOP_PX } from './context-menu.mjs';

const MOUSE_DRAG_THRESHOLD_PX = 4;
const CLICK_GUARD_MS = 400;
// The parts of a head that are controls of their own.
const NOT_A_HANDLE = 'a, input, textarea, select, .project-head-tools, .project-slice-tools, [data-page-action]';
const DROP_CLASSES = ['project-drop-before', 'project-drop-after'];

const toText = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * A milestone's slices in their new order after `dragged` is dropped on the
 * `edge` ('before' or 'after') of `target`: the full list, or null when the
 * drop changes nothing or names a slice that is not in the list.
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
 * `target`'s `edge`. Only the milestones shown (`visibleIds`) move among
 * themselves: those the page leaves out (the closed ones under Unfinished)
 * keep their places. The full list, or null when nothing changes.
 */
export function milestoneDropOrder(allIds, visibleIds, dragged, target, edge) {
  const all = (allIds || []).map(toText);
  const shown = new Set((visibleIds || []).map(toText));
  const visible = all.filter((id) => shown.has(id));
  const moved = sliceDropOrder(visible, dragged, target, edge);
  if (!moved) return null;
  let next = 0;
  return all.map((id) => (shown.has(id) ? moved[next++] : id));
}

/**
 * What a press on `target` would drag: `{ kind: 'slice', id, row, list,
 * milestoneId, state }` or `{ kind: 'milestone', id, row, head, state }`
 * (state "on" or "filtered"), or null for no handle (a button, link or the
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
  if (control) return null;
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
 * first press or drag on a filtered list. Returns `{ cancel, isActive }`.
 */
export function bindProjectPageDrag(host, {
  onHold = () => {},
  onDrop = () => {},
  onRefused = () => {},
  documentRef = document,
  windowRef = window,
  longPress = bindLongPress,
} = {}) {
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

  // The rows a drop may go between: the slices of the same list, or the
  // milestones shown.
  const rowsOf = (drag) => {
    if (drag.kind === 'slice') return [...drag.list.querySelectorAll(':scope > li.project-slice[data-slice-id]')];
    return [...host.querySelectorAll('.project-milestone-fold[data-milestone-id]')]
      .map((fold) => (fold.parentElement?.matches?.('.project-milestone') ? fold.parentElement : fold));
  };
  const idOf = (drag, row) => (drag.kind === 'slice' ? row.dataset.sliceId : (row.dataset.milestoneId || row.querySelector('.project-milestone-fold')?.dataset.milestoneId || ''));

  function clearMarks() {
    for (const name of DROP_CLASSES) for (const node of host.querySelectorAll(`.${name}`)) node.classList.remove(name);
  }

  // Where the pointer is: the row it is over and the half it is in; a drop
  // outside the rows' column (another milestone's list, say) lands nowhere.
  function dropAt(x, y) {
    const rows = rowsOf(session);
    const area = session.kind === 'slice' ? session.list.getBoundingClientRect() : host.getBoundingClientRect();
    if (x < area.left || x > area.right) return null;
    if (session.kind === 'slice' && (y < area.top - 4 || y > area.bottom + 4)) return null;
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
    for (const node of [ghost, ...ghost.querySelectorAll('[id], [data-slice-id], [data-milestone-id]')]) {
      node.removeAttribute('id');
      delete node.dataset.sliceId;
      delete node.dataset.milestoneId;
    }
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
      if (drop) onDrop({ kind: ended.kind, id: ended.id, milestoneId: ended.milestoneId || '', target: drop.target, edge: drop.edge, shown: ended.shown });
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
    const rows = drag.kind === 'slice'
      ? host.querySelectorAll('li.project-slice[data-slice-id]')
      : host.querySelectorAll('.project-milestone-fold[data-milestone-id]');
    for (const row of rows) {
      if ((drag.kind === 'slice' ? row.dataset.sliceId : row.dataset.milestoneId) !== drag.id) continue;
      const head = row.querySelector(drag.kind === 'slice' ? '.project-slice-head' : 'summary.project-milestone-head');
      const now = head ? dragHandleOf(host, head) : null;
      if (now && now.kind === drag.kind && now.id === drag.id && now.state) return now;
    }
    return null;
  };

  // A press on a filtered list says why nothing moves, once per press.
  const refuse = (drag) => {
    if (drag?.state === 'filtered') onRefused(drag.kind);
  };

  // Mouse: a press on a handle becomes a drag after a few pixels.
  host.addEventListener('pointerdown', (event) => {
    if (session || event.pointerType !== 'mouse' || event.button !== 0) return;
    const drag = dragHandleOf(host, event.target);
    mousePress = drag ? { drag, x: event.clientX, y: event.clientY, pointerId: event.pointerId } : null;
  });
  // The browser's own drag of selected text would cancel the press: a handle never starts one.
  host.addEventListener('dragstart', (event) => {
    if (dragHandleOf(host, event.target)) event.preventDefault();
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
    if (event.pointerType !== 'mouse') pressedHandle = dragHandleOf(host, event.target);
    if (session) return;
    if (event.pointerType !== 'mouse' && dragHandleOf(host, event.target)?.state === 'on') {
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
  longPress(host, '.project-slice-head, summary.project-milestone-head[data-milestone-drag]', (target) => {
    let drag = dragHandleOf(host, target);
    if (!drag && pressedHandle?.row.contains(target)) drag = handleNow(pressedHandle);
    refuse(drag);
  }, {
    lift: {
      canLift: (target) => dragHandleOf(host, target)?.state === 'on',
      onLift: (target) => {
        const drag = dragHandleOf(host, target);
        if (!drag) return;
        lifted = drag;
        hold(true);
        drag.row.classList.add('project-drag-lifted');
        windowRef.navigator?.vibrate?.(10);
      },
      onMove: (target, x, y, event) => {
        const drag = lifted || dragHandleOf(host, target);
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
