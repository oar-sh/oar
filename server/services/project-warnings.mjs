'use strict';

// Project warnings: computed when read, from what the project's relay holds,
// never stored as state (no migration). Ten kinds:
//
// - stale_in_progress: an in_progress slice with no activity for the
//   project's stale days. Activity: the slice's state changes, the claimer's
//   own notes and links, the claim, the last assistant message of this
//   relay's sessions that carry the slice (and of the claimer, when it is
//   here; a compacted session's successor counts), the paired relays' last
//   answers (their activity no later than when they answered). A turn running
//   now counts as now. The clock starts no earlier than the last resume and
//   than the import's confirm.
// - stale_implemented: an implemented slice not verified for the stale days
//   (from its implemented time). While a verification waits on the owner it
//   is shown and not told.
// - commit_check: a verified slice whose commit check is missing or
//   not_on_target, or a verification waiting on the owner whose check is
//   pending; only while the project has a repo. A pending one is told once
//   its first hourly re-check has passed. A verified slice whose check is
//   pending has it shown and not told for COMMIT_PENDING_AFTER_MS from the
//   verification (the home's clock), then has commit_pending instead.
// - commit_pending: a verified slice whose commit check is still pending
//   COMMIT_PENDING_AFTER_MS after the verification: nothing has confirmed the
//   commit is on the target branch. Told once; a slice already told as
//   commit_check counts it as told. Gone with a definitive check or when the
//   slice leaves verified.
// - commit_drift: a verified commit that later answered missing or
//   not_on_target (project-drift-watch.mjs). A warning only: the slice keeps
//   counting as verified.
// - unverified_dependency: an in_progress slice with a dependency, in any
//   milestone, that is neither verified nor dropped (a missing one is fine).
// - verified_before_dependency: a verified slice with a dependency, in any
//   milestone, that is neither verified nor dropped (a dropped one will never
//   be verified; a missing one is fine). Since the later of the slice's
//   verification and the last move of one of those dependencies off verified.
//   Gone once they are verified or dropped, or the edge is removed.
// - working_while_paused: this relay's sessions of a paused project, made
//   before the pause, that run a turn started after it which is not an
//   automated relay event or schedule. Paired relays' sessions are not seen.
// - reopened: the owner reopened the verified slice and it is not verified or
//   dropped since. Shown, not told.
// - usage_unattributed: a paired relay's last answer lists usage booked
//   under a project link it stored unchecked, whose slice this project does
//   not have, or whose project this relay does not keep
//   (project-usage-links.mjs). One for the project, naming ids, turn counts
//   and codes. Gone once that relay's link is checked or corrected and it
//   answers again. In every state but the ones that have none.
//
// The owner may dismiss (or mark confirmed) a commit_check, commit_pending or
// commit_drift warning with a note (project-warning-dismiss.mjs): it is left
// out of everything here (the read, the count, the Inbox, the told set and
// its events) while the slice's commit is the one dismissed. A new commit or
// another kind raises it again.
//
// None for a draft, an archived or a moving project; a paused project only
// has working_while_paused and usage_unattributed, a done project only
// usage_unattributed, commit_check, commit_pending,
// commit_drift, verified_before_dependency and reopened; a slice of a parked
// milestone is never stale; a dropped slice none.
//
// The sweep (start/stop) evaluates every project now and then and after each
// write (`evaluate`): a warning newly present is told once as a
// project_changed event (change `warning`, actor `relay`), at most
// WARNINGS_EVENTS_MAX per project and evaluation and one more with the
// `count` of the rest. A warning counts as gone after WARNINGS_HOLD_DOWN_MS
// absent, so one that comes and goes is told once. What was told is kept in
// one app setting; a project seen for the first time is taken in silently.
// Past the bound of projects, one without told warnings goes first, then the
// least recently evaluated.

import { RELAY_EVENT_LEAD } from '../../shared/relay-events.mjs';
import { RELAY_SCHEDULE_LEAD_PATTERN } from '../../shared/relay-schedules.mjs';
import { hasProjectRefColumn } from '../migrations/0045-session-project-ref.mjs';
import { USAGE_WARNING_KIND, unknownUsageLinks, usageWarning } from './project-usage-links.mjs';
import { DISMISSABLE_WARNING_KINDS, WARNING_DISMISS_ACTIONS, dismissalsFrom, isWarningDismissed, sliceWarningCommit } from './project-warning-dismiss.mjs';

export const WARNING_KINDS = Object.freeze([
  'stale_in_progress', 'stale_implemented', 'commit_check', 'commit_pending', 'commit_drift', 'unverified_dependency', 'working_while_paused',
  'reopened', 'verified_before_dependency', USAGE_WARNING_KIND,
]);
export const WARNINGS_HOLD_DOWN_MS = 60 * 60 * 1000;
export const WARNINGS_EVENTS_MAX = 5;
export const WARNINGS_SWEEP_FIRST_MS = 2 * 60 * 1000;
export const WARNINGS_SWEEP_EVERY_MS = 10 * 60 * 1000;
// A read reuses a project's warnings this long while its history is unchanged.
export const WARNINGS_CACHE_MS = 60 * 1000;
// The told set: at most this many projects, keys per project and bytes of
// the stored value; past a bound a project without told warnings goes, else
// the least recently evaluated (taken in silently again when next seen).
export const WARNINGS_TOLD_PROJECTS_MAX = 200;
export const WARNINGS_TOLD_KEYS_MAX = 200;
export const WARNINGS_TOLD_BYTES_MAX = 256 * 1024;
export const WARNINGS_TOLD_SETTING = 'project_warnings_told';
// A pending commit check is told once its first hourly re-check has passed.
const PENDING_TELL_AFTER_MS = 60 * 60 * 1000;
// A verified slice whose commit check is still pending this long after the
// verification has the warning commit_pending.
export const COMMIT_PENDING_AFTER_MS = 2 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const COMPACT_HOPS = 20;
// A dependency's state in a warning's text.
const STATE_WORDS = Object.freeze({ planned: 'planned', ready: 'ready', in_progress: 'in progress', implemented: 'implemented', dropped: 'dropped' });

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function ms(value) {
  const parsed = Date.parse(text(value));
  return Number.isNaN(parsed) ? null : parsed;
}

function latest(...values) {
  let out = null;
  for (const value of values) if (value != null && (out == null || value > out)) out = value;
  return out;
}

function parseJson(value, fallback = null) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

const iso = (value) => new Date(value).toISOString();
const days = (value) => `${value} day${value === 1 ? '' : 's'}`;

/** The text of the warning commit_pending; `reason` the check's pending reason. */
export function commitPendingText(reason) {
  const why = text(reason) ? ` (${text(reason)})` : '';
  return `Verified, but the commit check is still pending after ${COMMIT_PENDING_AFTER_MS / (60 * 60 * 1000)} hours${why}: nothing has confirmed the commit is on the target branch. `
    + 'The owner can Check again or Reopen; an agent in a checkout of the repo can book verified again to run the check.';
}

/**
 * The text of the warning reopened, by the slice's state now: an implemented
 * one waits for a checker, one in progress is not done.
 */
export function reopenedText(state) {
  if (state === 'implemented') return 'Reopened by the owner; waits for a checker.';
  if (state === 'in_progress') return 'Reopened by the owner; in progress again, its work is not done.';
  return `Reopened by the owner; ${STATE_WORDS[state] || text(state) || 'open'} again.`;
}

/**
 * Whether a dependency in this state no longer holds a slice back: verified,
 * or dropped (a dropped one will never be verified). openDependencies and
 * next_slice both go by it.
 */
export function dependencySatisfied(state) {
  return state === 'verified' || state === 'dropped';
}

/**
 * A slice's dependencies that are not verified, in its order: [{ id, key,
 * state }]. `find(ref)` answers the slice a dependency names (id or key), or
 * null: a missing one is left out, and so is a dropped one.
 */
export function openDependencies(dependsOn, find) {
  const open = [];
  for (const dep of Array.isArray(dependsOn) ? dependsOn : []) {
    const found = find(dep);
    if (!found || dependencySatisfied(found.state)) continue;
    if (!open.some((item) => item.id === found.id)) open.push({ id: found.id, key: found.key, state: found.state });
  }
  return open;
}

const dependencyList = (open) => open.map((dep) => `${dep.key} (${STATE_WORDS[dep.state] || dep.state})`).join(', ');

/** The text of the warning verified_before_dependency; `open` from openDependencies. */
export function verifiedBeforeDependencyText(open) {
  return `Verified while slices it depends on are not: ${dependencyList(open)}.`;
}

/** The note an update_slice verified answers with when dependencies are open. */
export function verifiedBeforeDependencyNote(open) {
  return `Verified, but slices it depends on are not verified: ${dependencyList(open)}. `
    + 'The project shows the warning verified_before_dependency on this slice until they are verified or dropped, or the dependency is removed. '
    + 'If the check relied on them, ask the owner to reopen this slice.';
}

/** The told set's key of a warning. */
export function warningKey(warning) {
  return `${warning.kind}:${warning.sliceId || ''}`;
}

/**
 * The warnings of one project. `view` is readProject's answer (milestones
 * with their slices, awaitingOwner on each); `pending` the verifications
 * waiting on the owner ({ sliceId, evidence }); `activity`:
 * { lastBySlice: Map(sliceId → ms), runningSlices: Set, resumedAt,
 *   confirmedAt, pausedAt (ms or null), workingWhilePaused (count),
 *   reopenedBySlice: Map(sliceId → ms of the owner's last Reopen not
 *   settled since), leftVerifiedBySlice: Map(sliceId → ms of its last move
 *   off verified), dismissals: Map(sliceId → Map(kind → dismissal)) from
 *   dismissalsFrom }.
 * Answers { project: [w], bySlice: Map(sliceId → [w]), all: [w], count,
 * dismissed: Map(sliceId → [dismissal on the slice's commit now]) };
 * w = { kind, sliceId?, sliceKey?, since, text, quiet? } (`quiet`: shown, not told).
 */
export function warningsOf({ view, pending = [], activity = {}, now = Date.now() } = {}) {
  const project = view?.project || {};
  const out = { project: [], bySlice: new Map(), all: [], count: 0, dismissed: new Map() };
  if (project.state === 'draft' || project.archived || project.moving) return out;
  const slices = (view.milestones || []).flatMap((milestone) => milestone.slices || []);
  // A parked milestone's slices are not stale: nobody is meant to work on them.
  const parked = new Set((view.milestones || []).filter((milestone) => milestone.state === 'parked')
    .flatMap((milestone) => (milestone.slices || []).map((slice) => slice.id)));
  const byId = new Map(slices.map((slice) => [slice.id, slice]));
  const byKey = new Map(slices.map((slice) => [String(slice.key).toLowerCase(), slice]));
  const find = (ref) => byId.get(ref) || byKey.get(String(ref).toLowerCase()) || null;
  const done = project.state === 'done';
  const paused = project.state === 'paused';
  const staleDays = Number.isInteger(project.staleDays) && project.staleDays > 0 ? project.staleDays : 3;
  const staleMs = staleDays * DAY_MS;
  const clockFrom = latest(activity.resumedAt ?? null, activity.confirmedAt ?? null);
  const waiting = new Map((pending || []).map((item) => [item.sliceId, item]));
  const add = (slice, warning) => {
    // The owner dismissed this kind on the slice's commit now.
    if (DISMISSABLE_WARNING_KINDS.includes(warning.kind) && isWarningDismissed(activity.dismissals, slice, warning.kind)) return;
    const made = { ...warning, sliceId: slice.id, sliceKey: slice.key };
    const list = out.bySlice.get(slice.id) || [];
    list.push(made);
    out.bySlice.set(slice.id, list);
    out.all.push(made);
  };
  for (const slice of slices) {
    const kept = [...(activity.dismissals?.get(slice.id)?.values() || [])].filter((item) => item.commit && item.commit === sliceWarningCommit(slice));
    if (kept.length) out.dismissed.set(slice.id, kept);
    // A paused project has only working_while_paused.
    if (slice.state === 'dropped' || paused) continue;
    const stale = !done && !parked.has(slice.id);
    if (stale && slice.state === 'in_progress' && !activity.runningSlices?.has(slice.id)) {
      const last = latest(activity.lastBySlice?.get(slice.id) ?? null, ms(slice.claimed?.at), clockFrom);
      if (last != null && now - last >= staleMs) {
        add(slice, { kind: 'stale_in_progress', since: iso(last + staleMs), text: `In progress with no activity for ${days(staleDays)} or more.` });
      }
    }
    if (stale && slice.state === 'implemented') {
      const from = latest(ms(slice.implemented?.at), clockFrom);
      if (from != null && now - from >= staleMs) {
        const owner = slice.awaitingOwner === true;
        add(slice, {
          kind: 'stale_implemented',
          since: iso(from + staleMs),
          text: `Implemented and not verified for ${days(staleDays)} or more${owner ? '; the verification waits on the owner' : ''}.`,
          ...(owner ? { quiet: true } : {}),
        });
      }
    }
    if (project.repo) {
      const check = slice.state === 'verified' ? slice.verified?.check || null
        : slice.state === 'implemented' ? waiting.get(slice.id)?.evidence?.check || null : null;
      const result = slice.state === 'verified' ? slice.commitCheck : check?.result;
      if (slice.state === 'verified' && result === 'pending') {
        // Pending since the verification, on the home's clock: a queued
        // write, an owner's decision or a slow clock make checkedAt older.
        const at = ms(slice.verified?.at) ?? ms(check?.checkedAt) ?? ms(slice.commitCheckedAt) ?? now;
        if (now - at < COMMIT_PENDING_AFTER_MS) {
          add(slice, { kind: 'commit_check', since: iso(at), text: 'The commit check is still pending.', quiet: true });
        } else {
          add(slice, { kind: 'commit_pending', since: iso(at + COMMIT_PENDING_AFTER_MS), text: commitPendingText(check?.reason) });
        }
      } else if (['pending', 'missing', 'not_on_target'].includes(result) && (slice.state === 'verified' || result === 'pending')) {
        const at = ms(check?.checkedAt) ?? ms(slice.commitCheckedAt) ?? ms(slice.verified?.at) ?? now;
        add(slice, {
          kind: 'commit_check',
          since: iso(at),
          text: result === 'pending' ? 'The commit check is still pending.' : result === 'missing' ? 'The commit check did not find the commit.' : 'The commit is not on the target branch.',
          ...(result === 'pending' && now - at < PENDING_TELL_AFTER_MS ? { quiet: true } : {}),
        });
      }
    }
    if (slice.state === 'verified' && slice.verified?.drift) {
      const drift = slice.verified.drift;
      add(slice, {
        kind: 'commit_drift',
        since: iso(ms(drift.checkedAt) ?? now),
        text: drift.result === 'missing' ? 'The verified commit is no longer found by a later check.' : 'The verified commit is no longer on the target branch.',
      });
    }
    // The owner reopened it and no one has verified it since: shown on the
    // slice, not told (its sessions had their own message, a project_changed
    // subscription the state change).
    const reopenedAt = slice.state !== 'verified' ? activity.reopenedBySlice?.get(slice.id) ?? null : null;
    if (reopenedAt != null) add(slice, { kind: 'reopened', since: iso(reopenedAt), text: reopenedText(slice.state), quiet: true });
    if (!done && slice.state === 'in_progress') {
      const open = openDependencies(slice.dependsOn, find);
      if (open.length) {
        add(slice, { kind: 'unverified_dependency', since: iso(ms(slice.claimed?.at) ?? now), text: `Depends on slices not verified: ${dependencyList(open)}.` });
      }
    }
    if (slice.state === 'verified') {
      const open = openDependencies(slice.dependsOn, find);
      if (open.length) {
        const from = latest(ms(slice.verified?.at), ...open.map((dep) => activity.leftVerifiedBySlice?.get(dep.id) ?? null)) ?? now;
        add(slice, { kind: 'verified_before_dependency', since: iso(from), text: verifiedBeforeDependencyText(open) });
      }
    }
  }
  if (paused && activity.workingWhilePaused > 0) {
    const count = activity.workingWhilePaused;
    const warning = {
      kind: 'working_while_paused',
      since: iso(activity.pausedAt ?? now),
      text: `${count} session${count === 1 ? '' : 's'} on this relay ${count === 1 ? 'runs' : 'run'} a turn while the project is paused.`,
    };
    out.project.push(warning);
    out.all.unshift(warning);
  }
  const usage = usageWarning(activity.usageLinks, { now, sliceKey: (link) => byId.get(link.sliceId)?.key || '', where: 'on paired relays' });
  if (usage) {
    out.project.push(usage);
    out.all.push(usage);
  }
  out.count = out.all.length;
  return out;
}

/**
 * The evaluator and its sweep. `parts` from createProjectParts (service,
 * selfRelayId, database); `record(detail)` writes one project_changed event;
 * `emit(projectId)` tells the browsers; `inbox(projectId)` tells them the
 * Inbox changed (a project's commit_pending warnings came or went);
 * `gather()` the paired relays' activity (project-activity.mjs), or null.
 */
export function createProjectWarnings({
  parts,
  record = () => 0,
  emit = () => {},
  inbox = () => {},
  gather = () => null,
  now = () => Date.now(),
  logger = console,
  firstMs = WARNINGS_SWEEP_FIRST_MS,
  everyMs = WARNINGS_SWEEP_EVERY_MS,
  setTimer = (fn, delay) => setTimeout(fn, delay),
  clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  const db = parts.database();
  let sql = null;
  // projectId → { seq, at, result }.
  const cache = new Map();
  // projectId → { lastBySlice: Map, byConversation: Map, usageLinks: [{ relayId, links }] } from the paired relays.
  const paired = new Map();
  // projectId → its commit_pending keys as the Inbox was last told.
  const inboxKeys = new Map();
  let told = null;
  let timer = null;
  let stopped = true;

  function prepare() {
    if (sql) return sql;
    const refs = hasProjectRefColumn(db);
    const ref = (field) => `CASE WHEN json_valid(project_ref_json) THEN json_extract(project_ref_json, '$.${field}') END`;
    sql = {
      seq: db.prepare('SELECT MAX(seq) AS seq FROM project_history WHERE project_id = ?'),
      states: db.prepare(`SELECT slice_id, MAX(at) AS at FROM project_history
        WHERE project_id = ? AND action = 'slice.state' AND slice_id IS NOT NULL GROUP BY slice_id`),
      // The owner's last move of each slice off verified, and the last row
      // that made one verified or dropped: by seq, the history's own order
      // (a moved project keeps the old home's times).
      reopens: db.prepare(`SELECT slice_id, MAX(seq) AS seq, at FROM project_history
        WHERE project_id = ? AND action = 'slice.state' AND slice_id IS NOT NULL
          AND json_valid(actor_json) AND json_valid(before_json) AND json_valid(after_json)
          AND json_extract(actor_json, '$.kind') = 'person' AND json_extract(before_json, '$.state') = 'verified'
          AND json_extract(after_json, '$.state') IN ('in_progress', 'implemented')
        GROUP BY slice_id`),
      // Each slice's last move off verified (a reopen), by seq.
      leftVerified: db.prepare(`SELECT slice_id, MAX(seq) AS seq, at FROM project_history
        WHERE project_id = ? AND action = 'slice.state' AND slice_id IS NOT NULL
          AND json_valid(before_json) AND json_valid(after_json)
          AND json_extract(before_json, '$.state') = 'verified' AND json_extract(after_json, '$.state') <> 'verified'
        GROUP BY slice_id`),
      settled: db.prepare(`SELECT slice_id, MAX(seq) AS seq FROM project_history
        WHERE project_id = ? AND action IN ('slice.state', 'slice.import') AND slice_id IS NOT NULL
          AND json_valid(after_json) AND json_extract(after_json, '$.state') IN ('verified', 'dropped')
        GROUP BY slice_id`),
      // The owner's dismissals and their undos, in order (project-warning-dismiss.mjs).
      dismissals: db.prepare(`SELECT seq, at, actor_json, action, slice_id, before_json, after_json FROM project_history
        WHERE project_id = ? AND action IN ('${WARNING_DISMISS_ACTIONS.dismiss}', '${WARNING_DISMISS_ACTIONS.undo}') AND slice_id IS NOT NULL ORDER BY seq`),
      own: db.prepare(`SELECT slice_id, json_extract(actor_json, '$.relayId') AS relay_id,
          json_extract(actor_json, '$.conversationId') AS conversation_id, MAX(at) AS at
        FROM project_history WHERE project_id = ? AND action IN ('slice.update', 'link.add')
          AND slice_id IS NOT NULL AND json_valid(actor_json)
        GROUP BY slice_id, relay_id, conversation_id`),
      projectRows: db.prepare(`SELECT at, before_json, after_json FROM project_history
        WHERE project_id = ? AND action = 'project.update' AND json_valid(after_json)
          AND json_type(after_json, '$.state') IS NOT NULL ORDER BY seq DESC LIMIT 100`),
      sessions: refs ? db.prepare(`SELECT id, created_at, ${ref('sliceId')} AS slice_id FROM conversations
        WHERE ${ref('homeRelayId')} = ? AND ${ref('projectId')} = ? AND status <> 'deleted' LIMIT 500`) : null,
      next: db.prepare('SELECT compacted_into FROM conversations WHERE id = ?'),
      lastAssistant: db.prepare(`SELECT MAX(timestamp) AS at FROM messages WHERE conversation_id = ? AND role = 'assistant'`),
      running: db.prepare(`SELECT processing_at, text FROM queue WHERE conversation_id = ? AND status = 'processing'`),
      getSetting: db.prepare('SELECT value FROM app_settings WHERE key = ?'),
      putSetting: db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`),
    };
    return sql;
  }

  // A session and its compacted successors, in order.
  function chain(q, id) {
    const out = [];
    let current = text(id);
    while (current && out.length < COMPACT_HOPS && !out.includes(current)) {
      out.push(current);
      current = text(q.next.get(current)?.compacted_into);
    }
    return out;
  }

  function sessionActivity(q, id) {
    let last = null;
    let running = [];
    for (const one of chain(q, id)) {
      last = latest(last, ms(q.lastAssistant.get(one)?.at));
      running = running.concat(q.running.all(one));
    }
    return { last, running };
  }

  function activityOf(view, self) {
    const q = prepare();
    const projectId = view.project.id;
    const at = now();
    const lastBySlice = new Map();
    const bump = (sliceId, value) => {
      if (sliceId && value != null) lastBySlice.set(sliceId, latest(lastBySlice.get(sliceId) ?? null, value));
    };
    for (const row of q.states.all(projectId)) bump(row.slice_id, ms(row.at));
    const slices = (view.milestones || []).flatMap((milestone) => milestone.slices || []);
    const claims = new Map(slices.filter((slice) => slice.claimed).map((slice) => [slice.id, slice.claimed]));
    // The claimer's notes and links; a claimer of this relay's compacted
    // successors count as it.
    const lineage = new Map();
    const claimer = (claim) => {
      const id = text(claim.conversationId);
      if (text(claim.relayId) !== self) return [id];
      if (!lineage.has(id)) lineage.set(id, chain(q, id));
      return lineage.get(id);
    };
    for (const row of q.own.all(projectId)) {
      const claim = claims.get(row.slice_id);
      if (claim && text(row.relay_id) === text(claim.relayId) && claimer(claim).includes(text(row.conversation_id))) bump(row.slice_id, ms(row.at));
    }
    let pausedAt = null;
    let resumedAt = null;
    let confirmedAt = null;
    for (const row of q.projectRows.all(projectId)) {
      const before = text(parseJson(row.before_json, {}).state);
      const after = text(parseJson(row.after_json, {}).state);
      if (pausedAt == null && after === 'paused' && before !== 'paused') pausedAt = ms(row.at);
      if (resumedAt == null && before === 'paused' && after && after !== 'paused') resumedAt = ms(row.at);
      if (confirmedAt == null && before === 'draft' && after && after !== 'draft') confirmedAt = ms(row.at);
    }
    const runningSlices = new Set();
    let workingWhilePaused = 0;
    const sessions = q.sessions ? q.sessions.all(self, projectId) : [];
    for (const session of sessions) {
      const seen = sessionActivity(q, session.id);
      const sliceId = text(session.slice_id);
      bump(sliceId, seen.last);
      if (sliceId && seen.running.length) runningSlices.add(sliceId);
      if (view.project.state === 'paused' && pausedAt != null && (ms(session.created_at) ?? at) < pausedAt) {
        const started = seen.running.some((row) => (ms(row.processing_at) ?? 0) > pausedAt
          && !text(row.text).startsWith(RELAY_EVENT_LEAD) && !RELAY_SCHEDULE_LEAD_PATTERN.test(text(row.text).split('\n')[0]));
        if (started) workingWhilePaused += 1;
      }
    }
    // The claimer, when it is a session of this relay that does not carry the slice.
    for (const [sliceId, claim] of claims) {
      if (text(claim.relayId) !== self) continue;
      const seen = sessionActivity(q, claim.conversationId);
      bump(sliceId, seen.last);
      if (seen.running.length) runningSlices.add(sliceId);
    }
    const remote = paired.get(projectId);
    if (remote) {
      for (const [sliceId, value] of remote.lastBySlice) bump(sliceId, value);
      for (const [sliceId, claim] of claims) bump(sliceId, remote.byConversation.get(text(claim.conversationId)) ?? null);
    }
    const settled = new Map(q.settled.all(projectId).map((row) => [row.slice_id, row.seq]));
    const reopenedBySlice = new Map();
    for (const row of q.reopens.all(projectId)) {
      if (row.seq > (settled.get(row.slice_id) ?? 0)) reopenedBySlice.set(row.slice_id, ms(row.at) ?? at);
    }
    const leftVerifiedBySlice = new Map(q.leftVerified.all(projectId).map((row) => [row.slice_id, ms(row.at) ?? at]));
    const dismissals = dismissalsFrom(q.dismissals.all(projectId));
    // A project this relay keeps is known; any other answers with its refusal's code.
    const codes = new Map();
    const projectCode = (id) => {
      if (!codes.has(id)) {
        let code = null;
        try {
          parts.service().readProject(id, { historyLimit: 0 });
        } catch (error) {
          code = text(error?.code) || 'PROJECT_NOT_FOUND';
        }
        codes.set(id, code);
      }
      return codes.get(id);
    };
    const usageLinks = (remote?.usageLinks || []).flatMap((entry) => unknownUsageLinks(entry.links, { view, relayId: entry.relayId, projectCode }));
    return { lastBySlice, runningSlices, pausedAt, resumedAt, confirmedAt, workingWhilePaused, reopenedBySlice, leftVerifiedBySlice, dismissals, usageLinks };
  }

  /** The paired relays' answers about a project (gather's), kept for the evaluation. */
  function notePaired(projectId, relays) {
    const lastBySlice = new Map();
    const byConversation = new Map();
    const usageLinks = [];
    for (const relay of Array.isArray(relays) ? relays : []) {
      const seen = ms(relay?.seenAt);
      if (seen == null) continue;
      if (Array.isArray(relay.usageLinks) && relay.usageLinks.length) usageLinks.push({ relayId: text(relay.relayId) || text(relay.id), links: relay.usageLinks });
      for (const session of Array.isArray(relay.sessions) ? relay.sessions : []) {
        // A turn keeps the session active up to the answer; a session that
        // works only on a background task (it names it in waitingOn; one
        // with a turn names none) counts by its last activity, as on this
        // relay (sessionActivity reads turns only).
        const inTurn = session.working === true && !session.waitingOn;
        const value = inTurn ? seen : Math.min(ms(session.lastActivityAt) ?? -Infinity, seen);
        if (!Number.isFinite(value)) continue;
        if (session.sliceId) lastBySlice.set(session.sliceId, latest(lastBySlice.get(session.sliceId) ?? null, value));
        byConversation.set(text(session.id), latest(byConversation.get(text(session.id)) ?? null, value));
      }
    }
    // The usage links are read at once: a cached result would hide a change.
    const before = JSON.stringify(paired.get(projectId)?.usageLinks || []);
    paired.set(projectId, { lastBySlice, byConversation, usageLinks });
    if (before !== JSON.stringify(usageLinks)) cache.delete(text(projectId));
    while (paired.size > WARNINGS_TOLD_PROJECTS_MAX) paired.delete(paired.keys().next().value);
  }

  /** The warnings of one project now (cached while its history is unchanged). */
  function compute(projectId, { fresh = false } = {}) {
    const q = prepare();
    const service = parts.service();
    const view = service.readProject(projectId, { historyLimit: 0 });
    const id = view.project.id;
    const seq = q.seq.get(id)?.seq ?? 0;
    const hit = cache.get(id);
    if (!fresh && hit && hit.seq === seq && now() - hit.at < WARNINGS_CACHE_MS) return { view, result: hit.result };
    const pending = service.pendingVerifications(id).verifications;
    const result = warningsOf({ view, pending, activity: activityOf(view, parts.selfRelayId()), now: now() });
    cache.delete(id);
    cache.set(id, { seq, at: now(), result, keys: result.all.map(warningKey).sort().join('\n') });
    while (cache.size > WARNINGS_TOLD_PROJECTS_MAX) cache.delete(cache.keys().next().value);
    return { view, result, previous: hit };
  }

  // ─── What was told ─────────────────────────────────────────────────────────

  function loadTold() {
    if (told) return told;
    told = new Map();
    try {
      const value = parseJson(prepare().getSetting.get(WARNINGS_TOLD_SETTING)?.value, {});
      for (const [projectId, keys] of Object.entries(value.projects || {})) {
        told.set(projectId, new Map(Object.entries(keys || {}).slice(0, WARNINGS_TOLD_KEYS_MAX).map(([key, entry]) => [key, { goneAt: Number(entry?.goneAt) || null }])));
      }
    } catch {}
    return told;
  }

  // Drops one project of the told set, not `keep`: one without told warnings
  // first, else the least recently evaluated.
  function evictOne(all, keep = '') {
    let first = '';
    for (const [projectId, keys] of all) {
      if (projectId === keep) continue;
      if (!keys.size) return all.delete(projectId);
      if (!first) first = projectId;
    }
    return first ? all.delete(first) : false;
  }

  function saveTold() {
    const all = loadTold();
    const encode = () => {
      const projects = {};
      for (const [projectId, keys] of all) {
        projects[projectId] = Object.fromEntries([...keys].map(([key, entry]) => [key, entry.goneAt ? { goneAt: entry.goneAt } : {}]));
      }
      return JSON.stringify({ v: 1, projects });
    };
    let value = encode();
    while (value.length > WARNINGS_TOLD_BYTES_MAX && evictOne(all, [...all.keys()].pop())) value = encode();
    try {
      prepare().putSetting.run(WARNINGS_TOLD_SETTING, value, iso(now()));
    } catch (error) {
      try { logger?.warn?.(`[projects] warnings not saved: ${error?.code || 'error'}`); } catch {}
    }
  }

  /** Drops what was told of a project (deleted, or moved to another relay). */
  function forget(projectId) {
    const id = text(projectId);
    cache.delete(id);
    paired.delete(id);
    if (inboxKeys.delete(id)) inbox(id);
    if (loadTold().delete(id)) saveTold();
  }

  // Updates the told set with the warnings now; answers the ones to tell.
  function settle(view, result) {
    const all = loadTold();
    const id = view.project.id;
    const at = now();
    const slices = new Map((view.milestones || []).flatMap((milestone) => milestone.slices || []).map((slice) => [slice.id, slice]));
    const current = new Map(result.all.filter((w) => !w.quiet).map((w) => [warningKey(w), w]));
    let keys = all.get(id);
    if (!keys) {
      // Seen for the first time: taken in silently.
      all.set(id, new Map([...current.keys()].slice(0, WARNINGS_TOLD_KEYS_MAX).map((key) => [key, { goneAt: null }])));
      while (all.size > WARNINGS_TOLD_PROJECTS_MAX && evictOne(all, id));
      return { fresh: [], changed: true };
    }
    all.delete(id);
    all.set(id, keys);
    let changed = false;
    const fresh = [];
    // A told commit_check stays told while its pending check is shown quiet,
    // and counts the commit_pending it turns into as told.
    const held = new Set(result.all.filter((w) => w.quiet && w.kind === 'commit_check').map(warningKey));
    for (const [key, warning] of current) {
      const entry = keys.get(key);
      if (entry) {
        if (entry.goneAt) { entry.goneAt = null; changed = true; }
      } else if (keys.size < WARNINGS_TOLD_KEYS_MAX) {
        keys.set(key, { goneAt: null });
        if (!(warning.kind === 'commit_pending' && keys.has(`commit_check:${warning.sliceId}`))) fresh.push(warning);
        changed = true;
      }
    }
    for (const [key, entry] of keys) {
      if (current.has(key)) continue;
      if (held.has(key)) {
        if (entry.goneAt) { entry.goneAt = null; changed = true; }
        continue;
      }
      const sliceId = key.slice(key.indexOf(':') + 1);
      const sliceGone = sliceId && (!slices.has(sliceId) || slices.get(sliceId).state === 'dropped');
      if (sliceGone || (entry.goneAt && at - entry.goneAt >= WARNINGS_HOLD_DOWN_MS)) {
        keys.delete(key);
        changed = true;
      } else if (!entry.goneAt) {
        entry.goneAt = at;
        changed = true;
      }
    }
    return { fresh, changed };
  }

  function tell(view, fresh) {
    const base = { projectId: view.project.id, projectKey: view.project.key };
    let made = 0;
    for (const warning of fresh.slice(0, WARNINGS_EVENTS_MAX)) {
      made += record({
        ...base,
        ...(warning.sliceId ? { sliceId: warning.sliceId, sliceKey: warning.sliceKey } : {}),
        change: 'warning',
        warning: warning.kind,
        actor: 'relay',
      }) ? 1 : 0;
    }
    const rest = fresh.length - WARNINGS_EVENTS_MAX;
    if (rest > 0) made += record({ ...base, change: 'warning', count: rest, actor: 'relay' }) ? 1 : 0;
    return made;
  }

  // The Inbox's commit_pending card follows the warnings: told when they change.
  function noteInbox(projectId, result) {
    const keys = result.all.filter((w) => w.kind === 'commit_pending').map(warningKey).sort().join('\n');
    if ((inboxKeys.get(projectId) || '') === keys) return;
    if (keys) inboxKeys.set(projectId, keys);
    else inboxKeys.delete(projectId);
    try { inbox(projectId); } catch {}
  }

  /**
   * Evaluates one project: tells its new warnings, and the browsers when its
   * warnings changed (unless `push` is false: a write told them already).
   * Never throws. Answers the warnings, or null.
   */
  function evaluate(projectId, { push = true } = {}) {
    try {
      const { view, result, previous } = compute(projectId, { fresh: true });
      const project = view.project;
      noteInbox(project.id, result);
      if (project.state === 'draft' || project.archived || project.moving) return result;
      const { fresh, changed } = settle(view, result);
      if (changed) saveTold();
      if (fresh.length) tell(view, fresh);
      const keys = cache.get(project.id)?.keys;
      if (push && (!previous || previous.keys !== keys)) emit(project.id);
      return result;
    } catch (error) {
      if (!['PROJECT_NOT_FOUND', 'PROJECT_DELETED', 'PROJECT_MOVED'].includes(error?.code)) {
        try { logger?.warn?.(`[projects] warnings not evaluated: ${error?.code || error?.message || 'error'}`); } catch {}
      }
      return null;
    }
  }

  /** The number of a project's warnings (a list row), or 0. */
  function countOf(projectId) {
    try {
      return compute(projectId).result.count;
    } catch {
      return 0;
    }
  }

  /**
   * The read shapes: `warnings` on the answer, and on each slice that has
   * any; `dismissedWarnings` on a slice whose commit now has the owner's
   * dismissals ({ kind, commit, mode, note, at, by }).
   */
  function attach(view) {
    let result = null;
    try {
      result = compute(view.project.id).result;
    } catch {
      result = null;
    }
    const shown = (w) => ({ kind: w.kind, ...(w.sliceId ? { sliceId: w.sliceId, sliceKey: w.sliceKey } : {}), since: w.since, text: w.text });
    return {
      ...view,
      milestones: (view.milestones || []).map((milestone) => ({
        ...milestone,
        slices: (milestone.slices || []).map((slice) => {
          const list = result?.bySlice.get(slice.id);
          const dismissed = result?.dismissed?.get(slice.id);
          return {
            ...slice,
            ...(list?.length ? { warnings: list.map(shown) } : {}),
            ...(dismissed?.length ? { dismissedWarnings: dismissed.map((item) => ({ ...item })) } : {}),
          };
        }),
      })),
      warnings: (result?.all || []).map(shown),
    };
  }

  // ─── The sweep ─────────────────────────────────────────────────────────────

  async function askPaired(projectId, ask) {
    const g = gather();
    if (!g) return;
    try {
      notePaired(projectId, await g.gather(projectId, { ask }));
    } catch {}
  }

  async function sweepOnce({ fromTimer = false } = {}) {
    let rows = [];
    try {
      // No relay id yet, no project: nothing to sweep, and no id made for it.
      if (parts.hasSelfRelayId && !parts.hasSelfRelayId()) return;
      rows = parts.service().listProjects().projects;
    } catch {
      rows = [];
    }
    for (const row of rows) {
      if (fromTimer && stopped) break;
      if (row.state === 'draft' || row.archived || row.moving) continue;
      // The background pull: each paired relay is asked for its sessions and
      // its usage once a sweep, past the checks and at the pace of the page's
      // asking (project-activity.mjs), so the totals stay fresh unopened and
      // a warning local data alone would raise is checked against them first.
      await askPaired(row.id, true);
      evaluate(row.id);
    }
  }

  function schedule(delay) {
    if (stopped) return;
    timer = setTimer(async () => {
      timer = null;
      await sweepOnce({ fromTimer: true }).catch(() => {});
      schedule(everyMs);
    }, delay);
    timer?.unref?.();
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    schedule(firstMs);
  }

  function stop() {
    stopped = true;
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  return { evaluate, countOf, attach, forget, notePaired, sweepOnce, start, stop, toldSize: () => loadTold().size };
}
