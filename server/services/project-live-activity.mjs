'use strict';

/**
 * Live activity of a project's sessions, on the relay that keeps the
 * project (its home): which project-linked sessions work on which slice or
 * milestone right now, on this relay and on the paired ones.
 *
 * Each relay sends the home a small entry whenever such a session changes
 * state (project-live-activity-push.mjs), over the event fetch the relays
 * already run (relay-event-link-service.mjs, the pull route). An entry is
 * state only, the fields of LIVE_ACTIVITY_ENTRY_FIELDS: ids, a role, a
 * model name, a state and a time. Anything else a relay sends is dropped
 * here, so no title, prompt, path, reply or tool output is kept or shown.
 *
 * Kept in memory only: a restart forgets it and the relays' next entries
 * fill it again. An entry without news for staleMs is stale (shown as
 * such, not counted as active), and is forgotten after forgetMs. An idle
 * entry removes the session.
 *
 * What a paired relay may send: entries under its own relay id (the one
 * its key proved), for sessions that are not this relay's and not held
 * for another relay, for a project kept here that is neither a draft nor
 * archived, and a slice or milestone of that project. The rest is refused,
 * each with a reason, and nothing of it is kept.
 */

import { remoteRelayPermissionAllows } from '../../shared/remote-relay-contract.mjs';
import { PROJECTS_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { currentPeerPairing, principalOf } from './relay-principal.mjs';

// The pull body's field with a relay's entries, and the answer's with what became of them.
export const LIVE_ACTIVITY_FIELD = 'projectActivity';
export const LIVE_ACTIVITY_STATES = Object.freeze(['working', 'waiting', 'idle']);
export const LIVE_ACTIVITY_ROLES = Object.freeze({ implementer: 'implementer', checker: 'checker', orchestrator: 'orchestrator', helper: 'helper' });
// Every field an entry has. A test holds this list against content fields.
export const LIVE_ACTIVITY_ENTRY_FIELDS = Object.freeze(['sessionId', 'rootId', 'relayId', 'projectId', 'sliceId', 'milestoneId', 'role', 'step', 'model', 'state', 'lastActivityAt']);
export const LIVE_ACTIVITY_LIMITS = Object.freeze({
  // Without news for this long an entry is stale; after forgetMs it is gone.
  staleMs: 120_000,
  forgetMs: 30 * 60_000,
  // Entries one push carries, one relay holds, and all relays together.
  pushMax: 200,
  perRelayMax: 400,
  totalMax: 2000,
  idMax: 200,
  roleMax: 80,
  modelMax: 100,
  timeMax: 40,
  // Refusals one answer lists.
  refusedMax: 20,
});
// The action whose permission stands for "this pairing shares projects".
const SHARING_ACTION = 'read_project';
const NAME_RE = /^[^\u0000-\u001f\u007f]+$/u;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * One entry as a relay sent it, cleaned: `{ entry }` with the fields of
 * LIVE_ACTIVITY_ENTRY_FIELDS only, or `{ refused }` with the reason
 * ("invalid" or "too_long").
 */
export function cleanLiveEntry(raw) {
  if (!isPlainObject(raw)) return { refused: 'invalid' };
  const limits = LIVE_ACTIVITY_LIMITS;
  const out = {};
  for (const [key, max, pattern] of [
    ['sessionId', limits.idMax], ['rootId', limits.idMax], ['relayId', limits.idMax], ['projectId', limits.idMax],
    ['sliceId', limits.idMax], ['milestoneId', limits.idMax], ['role', limits.roleMax, NAME_RE], ['step', limits.roleMax, NAME_RE],
    ['model', limits.modelMax, NAME_RE], ['state', 20], ['lastActivityAt', limits.timeMax],
  ]) {
    const value = raw[key];
    if (value === undefined || value === null || value === '') {
      out[key] = '';
      continue;
    }
    if (typeof value !== 'string') return { refused: 'invalid' };
    const cut = value.trim();
    if (cut.length > max) return { refused: 'too_long' };
    if (cut && pattern && !pattern.test(cut)) return { refused: 'invalid' };
    out[key] = cut;
  }
  if (!out.sessionId || !out.relayId || !out.projectId || !LIVE_ACTIVITY_STATES.includes(out.state)) return { refused: 'invalid' };
  if (out.sliceId && out.milestoneId) return { refused: 'invalid' };
  if (!out.sliceId && !out.milestoneId) return { refused: 'invalid' };
  const at = out.lastActivityAt ? Date.parse(out.lastActivityAt) : NaN;
  return {
    entry: {
      sessionId: out.sessionId,
      rootId: out.rootId || out.sessionId,
      relayId: out.relayId,
      projectId: out.projectId,
      sliceId: out.sliceId || null,
      milestoneId: out.milestoneId || null,
      role: out.role || LIVE_ACTIVITY_ROLES.helper,
      ...(out.step ? { step: out.step } : {}),
      model: out.model,
      state: out.state,
      lastActivityAt: Number.isFinite(at) ? new Date(at).toISOString() : null,
    },
  };
}

const STATE_ORDER = Object.freeze({ working: 0, waiting: 1, stale: 2 });

/**
 * `parts`: the project parts (the service, hasConversation, selfRelayId,
 * emit). `relays`: the relay registry (the pairings, the inbound switch).
 * `relayNameOf(relayId)` names a relay for the answers.
 */
export function createProjectLiveActivity({
  parts,
  relays = null,
  relayNameOf = () => '',
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer),
  limits = LIVE_ACTIVITY_LIMITS,
} = {}) {
  // `${relayId}\n${sessionId}` → entry with seenAt (ms, this relay's clock) and staleTold
  const entries = new Map();
  // sessionId → the relay it is held for
  const holders = new Map();
  let timer = null;

  const self = () => {
    try { return text(parts?.selfRelayId?.()); } catch { return ''; }
  };
  const keyOf = (relayId, sessionId) => `${relayId}\n${sessionId}`;

  function tell(projectIds) {
    for (const projectId of projectIds) {
      try { parts?.emit?.(PROJECTS_CHANGED_EVENT, { projectId }); } catch {}
    }
  }

  function remove(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    if (holders.get(entry.sessionId) === entry.relayId) holders.delete(entry.sessionId);
  }

  /** Marks what went stale, forgets what is old, tells the pages and sets the next timer. */
  function sweep() {
    const at = now();
    const changed = new Set();
    let next = Infinity;
    for (const [key, entry] of entries) {
      const age = at - entry.seenAt;
      if (age >= limits.forgetMs) {
        remove(key);
        changed.add(entry.projectId);
      } else if (age >= limits.staleMs) {
        if (!entry.staleTold) {
          entry.staleTold = true;
          changed.add(entry.projectId);
        }
        next = Math.min(next, entry.seenAt + limits.forgetMs);
      } else {
        next = Math.min(next, entry.seenAt + limits.staleMs);
      }
    }
    if (timer) clearTimer(timer);
    timer = null;
    if (Number.isFinite(next)) {
      timer = setTimer(() => {
        timer = null;
        sweep();
      }, Math.max(0, next - at));
    }
    tell(changed);
  }

  // The slices and milestones of a project entries may name, or null: a
  // project that is not kept here, a draft or an archived one.
  function shapeOf(projectId, cache) {
    if (cache.has(projectId)) return cache.get(projectId);
    let shape = null;
    try {
      const view = parts.service().readProject(projectId, { historyLimit: 0 });
      if (view?.project?.id === projectId && view.project.state !== 'draft' && !view.project.archived) {
        shape = { slices: new Set(), milestones: new Set() };
        for (const milestone of view.milestones || []) {
          shape.milestones.add(milestone.id);
          for (const slice of milestone.slices || []) shape.slices.add(slice.id);
        }
      }
    } catch {
      shape = null;
    }
    cache.set(projectId, shape);
    return shape;
  }

  function take(relayId, list, { own = false } = {}) {
    const result = { accepted: 0, refused: [] };
    const refuse = (raw, reason) => {
      if (result.refused.length >= limits.refusedMax) return;
      const session = text(isPlainObject(raw) ? raw.sessionId : '').slice(0, limits.idMax);
      result.refused.push({ ...(session ? { session } : {}), reason });
    };
    if (!relayId || !Array.isArray(list)) return result;
    const at = now();
    const changed = new Set();
    const shapes = new Map();
    let held = 0;
    for (const entry of entries.values()) if (entry.relayId === relayId) held += 1;
    list.forEach((raw, index) => {
      if (index >= limits.pushMax) return refuse(raw, 'too_many');
      const cleaned = cleanLiveEntry(raw);
      if (!cleaned.entry) return refuse(raw, cleaned.refused);
      const entry = cleaned.entry;
      // Only under the relay id the caller proved.
      if (entry.relayId !== relayId) return refuse(raw, 'relay');
      // Only its own sessions: not one of this relay's, not one held for another relay.
      let here = false;
      try { here = parts.hasConversation(entry.sessionId) === true; } catch { here = false; }
      if (own ? !here : here) return refuse(raw, 'session');
      const holder = holders.get(entry.sessionId);
      if (holder && holder !== relayId) return refuse(raw, 'session');
      const shape = shapeOf(entry.projectId, shapes);
      if (!shape) return refuse(raw, 'project');
      if (entry.sliceId && !shape.slices.has(entry.sliceId)) return refuse(raw, 'slice');
      if (entry.milestoneId && !shape.milestones.has(entry.milestoneId)) return refuse(raw, 'milestone');
      const key = keyOf(relayId, entry.sessionId);
      const before = entries.get(key) || null;
      if (entry.state === 'idle') {
        if (before) {
          remove(key);
          held -= 1;
          changed.add(before.projectId);
        }
        result.accepted += 1;
        return undefined;
      }
      if (!before && (held >= limits.perRelayMax || entries.size >= limits.totalMax)) return refuse(raw, 'full');
      if (!before) held += 1;
      entries.set(key, { ...entry, seenAt: at, staleTold: false });
      holders.set(entry.sessionId, relayId);
      const same = before && !before.staleTold && ['projectId', 'sliceId', 'milestoneId', 'role', 'step', 'model', 'state', 'rootId'].every((field) => (before[field] || '') === (entry[field] || ''));
      if (!same) {
        changed.add(entry.projectId);
        if (before && before.projectId !== entry.projectId) changed.add(before.projectId);
      }
      result.accepted += 1;
      return undefined;
    });
    sweep();
    tell(changed);
    return result;
  }

  /**
   * A paired relay's entries, from its event fetch (`req`): what was taken
   * and what was refused, `{ accepted, refused: [{ session?, reason }] }`.
   * Never throws.
   */
  function takeFrom(req, list) {
    try {
      const pairing = currentPeerPairing(relays, principalOf(req));
      if (!pairing || pairing.relayId === self()) return { accepted: 0, refused: [{ reason: 'pairing' }] };
      let open = false;
      try { open = relays?.getSelfSettings?.()?.inboundEnabled !== false; } catch { open = false; }
      if (!open || !remoteRelayPermissionAllows(pairing.entry?.permission, SHARING_ACTION)) return { accepted: 0, refused: [{ reason: 'permission' }] };
      return take(pairing.relayId, list);
    } catch {
      return { accepted: 0, refused: [{ reason: 'internal' }] };
    }
  }

  /** This relay's own sessions (its sender hands them over without a fetch). */
  function takeOwn(list) {
    try {
      return take(self(), list, { own: true });
    } catch {
      return { accepted: 0, refused: [{ reason: 'internal' }] };
    }
  }

  // The relays whose entries count now: this one and the ones paired at the moment.
  function countedRelays() {
    const ids = new Set([self()]);
    try {
      for (const entry of relays?.list?.() || []) if (text(entry?.relayId) && !entry.identityHold) ids.add(text(entry.relayId));
    } catch {}
    return ids;
  }

  /** A project's entries as they are now: state "stale" past staleMs, the forgotten ones left out. */
  function ofProject(projectId) {
    const at = now();
    const counted = countedRelays();
    const out = [];
    for (const entry of entries.values()) {
      if (entry.projectId !== projectId || !counted.has(entry.relayId)) continue;
      const age = at - entry.seenAt;
      if (age >= limits.forgetMs) continue;
      const { seenAt: _seenAt, staleTold: _staleTold, ...rest } = entry;
      out.push({ ...rest, state: age >= limits.staleMs ? 'stale' : entry.state });
    }
    return out;
  }

  // An entry as the page and read_project show it. A session the slice's
  // records know by another role than helper (project-contributors.mjs) has
  // that role; a step's segment is its step.
  function shown(entry, contributors) {
    const here = entry.relayId === self();
    let role = entry.role;
    let step = entry.step || '';
    if (!step) {
      const known = (Array.isArray(contributors) ? contributors : [])
        .find((who) => text(who?.relayId) === entry.relayId && text(who?.conversationId) === entry.rootId);
      const recorded = text(known?.role);
      if (recorded && recorded !== LIVE_ACTIVITY_ROLES.helper) {
        role = recorded;
        if (!Object.values(LIVE_ACTIVITY_ROLES).includes(recorded)) step = recorded;
      }
    }
    return {
      session: entry.sessionId,
      root: entry.rootId,
      relayId: entry.relayId,
      relay: text(relayNameOf(entry.relayId)),
      ...(here ? { here: true } : {}),
      role,
      ...(step ? { step } : {}),
      model: entry.model || null,
      state: entry.state,
      lastActivityAt: entry.lastActivityAt,
    };
  }

  const inOrder = (list) => list.sort((a, b) => (STATE_ORDER[a.state] - STATE_ORDER[b.state])
    || String(b.lastActivityAt || '').localeCompare(String(a.lastActivityAt || ''))
    || a.session.localeCompare(b.session));

  /**
   * `view` (a project as read_project has it) with the live activity: each
   * slice and milestone with sessions gets `activity`, each milestone with
   * active ones (not stale; its own and its slices') `agentsActive`.
   * Without any entry the view comes back as it is.
   */
  function attach(view) {
    let live = [];
    try {
      live = ofProject(text(view?.project?.id));
    } catch {
      live = [];
    }
    if (!live.length || !Array.isArray(view?.milestones)) return view;
    const bySlice = new Map();
    const byMilestone = new Map();
    for (const entry of live) {
      const [map, id] = entry.sliceId ? [bySlice, entry.sliceId] : [byMilestone, entry.milestoneId];
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(entry);
    }
    const active = (list) => list.filter((entry) => entry.state !== 'stale').length;
    return {
      ...view,
      milestones: view.milestones.map((milestone) => {
        let count = 0;
        const slices = (milestone.slices || []).map((slice) => {
          const list = bySlice.get(slice.id);
          if (!list) return slice;
          const activity = inOrder(list.map((entry) => shown(entry, slice.contributors)));
          count += active(activity);
          return { ...slice, activity };
        });
        const own = byMilestone.get(milestone.id);
        const activity = own ? inOrder(own.map((entry) => shown(entry, null))) : null;
        if (activity) count += active(activity);
        return { ...milestone, slices, ...(activity ? { activity } : {}), ...(count ? { agentsActive: count } : {}) };
      }),
    };
  }

  function stop() {
    if (timer) clearTimer(timer);
    timer = null;
  }

  return { takeFrom, takeOwn, ofProject, attach, sweep, stop, size: () => entries.size };
}
