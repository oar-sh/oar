'use strict';

// Where a new milestone or slice goes when its add names no `after`: the
// relay's setting (app_settings project_new_items), for the service that
// places the row (project-service.mjs) and its Settings route. Each of
// `milestones` and `slices` is 'bottom' (the default) or 'top'. The relay
// that keeps the project places the row, so its setting counts, also for a
// write from a paired relay. An `after` always wins; a move keeps its end.
// The same setting keeps `releaseOrder`, how a project's page shows its
// release groups: 'manual' (the default: their stored order, dragged by
// hand), 'newest' or 'oldest' (by release version, project-release-display-order.mjs).

export const PROJECT_PLACEMENT_SETTING_KEY = 'project_new_items';
export const PROJECT_PLACEMENTS = Object.freeze(['bottom', 'top']);
export const RELEASE_ORDERS = Object.freeze(['manual', 'newest', 'oldest']);
export const DEFAULT_PROJECT_PLACEMENT = Object.freeze({ milestones: 'bottom', slices: 'bottom', releaseOrder: 'manual' });

const KINDS = Object.freeze(['milestones', 'slices']);
const ANY_ERROR = 'milestones and slices are bottom or top; releaseOrder is manual, newest or oldest';

const releaseOrderOf = (value) => (RELEASE_ORDERS.includes(value) ? value : 'manual');

function parsed(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw || ''));
  } catch {
    return null;
  }
}

/** The setting as stored (JSON text or an object), each kind 'bottom' unless it says 'top', releaseOrder 'manual' unless it names another. */
export function readProjectPlacement(raw) {
  const value = parsed(raw);
  return Object.freeze({
    ...Object.fromEntries(KINDS.map((kind) => [kind, value?.[kind] === 'top' ? 'top' : 'bottom'])),
    releaseOrder: releaseOrderOf(value?.releaseOrder),
  });
}

/** The release groups' order the setting `setting()` names; 'manual' when it cannot be read. */
export function releaseOrderSetting(setting) {
  if (typeof setting !== 'function') return 'manual';
  try {
    return readProjectPlacement(setting()).releaseOrder;
  } catch {
    return 'manual';
  }
}

/** A change from the Settings route: `{ milestones?, slices?, releaseOrder? }` over `current`; `{ ok, placement }` or `{ ok: false, error }`. */
export function parseProjectPlacementUpdate(body, current = DEFAULT_PROJECT_PLACEMENT) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: ANY_ERROR };
  const next = { ...readProjectPlacement(current) };
  let named = false;
  for (const kind of KINDS) {
    if (body[kind] === undefined) continue;
    if (!PROJECT_PLACEMENTS.includes(body[kind])) return { ok: false, error: `${kind} is bottom or top` };
    next[kind] = body[kind];
    named = true;
  }
  if (body.releaseOrder !== undefined) {
    if (!RELEASE_ORDERS.includes(body.releaseOrder)) return { ok: false, error: 'releaseOrder is manual, newest or oldest' };
    next.releaseOrder = body.releaseOrder;
    named = true;
  }
  if (!named) return { ok: false, error: ANY_ERROR };
  return { ok: true, placement: Object.freeze(next) };
}

/**
 * Whether a new row of `kind` goes on top: null (at the end) or `{ after }`.
 * `setting()` the relay's setting; an import (`actor.importFor`) writes its
 * draft in the order it read, so at the end. `opts.topAfter`, the one added
 * on top before it in the same call (project-peer.mjs, the pipeline mirror),
 * keeps a call's new rows one block in their given order: an id, or a
 * function of `scope` (the milestone id of a slice) giving one.
 */
export function newOnTop(setting, kind, actor, opts = {}, scope = null) {
  if (typeof setting !== 'function' || actor?.importFor) return null;
  let placement;
  try {
    placement = readProjectPlacement(setting());
  } catch {
    return null;
  }
  if (placement[kind] !== 'top') return null;
  const after = typeof opts?.topAfter === 'function' ? opts.topAfter(scope) : opts?.topAfter;
  return { after: after || null };
}

/** `rest` with `id` on top, or right after `onTop.after` while that is in it. */
export function placeOnTop(rest, id, onTop) {
  const index = onTop?.after ? rest.indexOf(onTop.after) : -1;
  return index < 0 ? [id, ...rest] : [...rest.slice(0, index + 1), id, ...rest.slice(index + 1)];
}
