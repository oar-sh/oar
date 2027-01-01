'use strict';

/**
 * Relay schedules: a prompt the relay queues into a session at a set time,
 * once or every N minutes (relay_tool's `schedule`). An agent's own timers
 * die with the relay; these live in the database (migrations/0022-relay-schedules.mjs)
 * and their timers are rebuilt at boot.
 *
 * A firing is an ordinary queued message of the relay's (`messages.kind =
 * 'relay-schedule'`, a pending queue row whose `next_attempt_at` is the time
 * it was due), like the usage-limit follow-up: the worker takes it as it
 * takes any message, a new turn when the session is idle, the next one when
 * it is busy. The row, the schedule's next time and its end are written in
 * one transaction, so a restart neither loses a firing nor repeats it.
 *
 * - A time that passed while the relay was down fires once at boot, not
 *   once per missed interval; a repeating schedule then keeps to its grid
 *   (the first time plus whole intervals).
 * - A repeat is skipped while the message of the firing before it is still
 *   waiting in the queue: a stuck session gets one, not a pile.
 * - A schedule ends after firing when `once`, on unschedule, and when the
 *   session it fires into or the conversation that set it is archived or
 *   deleted (checked again when it comes due). A compaction carries it to
 *   the successor instead, in both directions (carryToCompacted).
 * - A repeat also ends, silently, at `expires_at` and when its session's
 *   slice here is done (docs/agents-together.md).
 * - A conversation holds at most RELAY_SCHEDULE_LIMITS.perConversation
 *   active schedules firing into it, and may set as many.
 * - A firing into another session is a prompt of the conversation that set
 *   it, counted by the agents' loop guard (`admitFiring`). When that guard
 *   wants the user first, the firing is held (`held_since`) and looked at
 *   again every minute; it goes once the user wrote in that conversation.
 * - Its messages carry the provenance of the turn that set it
 *   (`origin_json`, with that turn's hops): a schedule passes no prompt on
 *   with fewer hops than it came with.
 *
 * Pipeline schedules (migration 0066, `target_kind = 'pipeline'`):
 * a schedule entry of a pipeline's `triggers:` is a row that starts a run of
 * the pipeline (`firePipeline`, the triggers service) instead of queueing a
 * prompt. The pipeline text is the source: `syncPipeline` makes the rows
 * match its entries (by `trigger_key`) on every save, pause and delete and at
 * boot, and ends the rows of a pipeline that is paused, a draft or deleted,
 * so those never fire. The timers, the grid, the one firing for slots missed
 * while the relay was down, and the skip while the run of the firing before
 * still waits in the queue are the same as for prompts. They belong to no
 * conversation (`conversation_id` ''), so the 20 per conversation do not
 * count them and archiving ends none; a pipeline holds at most
 * RELAY_SCHEDULE_PIPELINE_LIMIT. listActive and list show conversation
 * schedules only; listPipeline shows a pipeline's.
 */

import { randomBytes, randomUUID } from 'node:crypto';

import {
  RELAY_SCHEDULE_LIMITS,
  RELAY_SCHEDULE_MESSAGE_KIND,
  RELAY_SCHEDULE_SOCKET_EVENT,
  buildRelayScheduleMessageText,
  firstRelayScheduleFire,
  nextRelayScheduleFire,
  normalizeRelayScheduleTitle,
} from '../../shared/relay-schedules.mjs';
import { relaySchedulesTableProblem } from '../migrations/0022-relay-schedules.mjs';
import { queueIntoConversation, unarchivedConversationEvent } from '../repositories/queue-insert.mjs';

const LOG_PREFIX = '[relay-schedules]';
// setTimeout holds at most ~24.8 days; a schedule further out is looked at
// again after this long.
const MAX_TIMER_MS = 6 * 60 * 60_000;
// Ended schedules are kept this long (list_schedules shows the last hour).
const ENDED_KEEP_MS = 7 * 24 * 60 * 60_000;
const ENDED_LISTED_MS = 60 * 60_000;
const TEXT_PREVIEW_CHARS = 200;
const LIFETIME_MS = RELAY_SCHEDULE_LIMITS.lifetimeDays * 24 * 60 * 60_000;
const WARN_BEFORE_MS = RELAY_SCHEDULE_LIMITS.expiryWarnHours * 60 * 60_000;
const AHEAD_MAX_MS = RELAY_SCHEDULE_LIMITS.aheadMaxDays * 24 * 60 * 60_000;
const SLICE_DONE_REASONS = Object.freeze({ verified: 'slice-verified', merged: 'slice-merged', dropped: 'slice-dropped' });
// Live schedule rows per pipeline (the property check refuses more).
export const RELAY_SCHEDULE_PIPELINE_LIMIT = 10;
// A firing held for the user's approval is looked at again this often.
export const RELAY_SCHEDULE_HOLD_RECHECK_MS = 60_000;

function parseJson(value) {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toText(value) {
  return String(value ?? '').trim();
}

function shortId(value) {
  return toText(value).slice(0, 8);
}

function msOf(value) {
  const ms = Date.parse(toText(value));
  return Number.isFinite(ms) ? ms : null;
}

export class RelayScheduleError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

export function createRelayScheduleService({
  db,
  stmts,
  emit = () => {},
  // A message was queued: the primer starts a stopped worker, the socket
  // service hands it to a running one.
  wake = () => {},
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer),
  newId = () => `sch_${randomBytes(6).toString('hex')}`,
  // `({ scheduleId, conversationId, createdBy })` → true when a firing into
  // another session may go: the agents' loop guard of the conversation that
  // set it counts it (remote-relay-dispatcher.mjs admitScheduledFiring).
  admitFiring = () => true,
  // A pipeline row came due: `({ scheduleId, pipelineId, inputs, title, dueAt })`
  // → `{ runId, state }` (a run or a skipped row), or `{ gone: true }` when
  // the pipeline is no more. Runs inside the firing's transaction. The
  // pipelines may hand it in later (usePipelines), before the timers fire.
  firePipeline: firePipelineOption = null,
  // `(runId)` → the run's state, or '' (a repeat waits while the run of the
  // firing before is still queued).
  pipelineRunState: pipelineRunStateOption = () => '',
  // True while the relay is on storage hold: nothing fires; rearm() on
  // resume fires what came due meanwhile, once.
  isHeld = () => false,
  logger = console,
} = {}) {
  if (!db) throw new Error('db is required');
  if (!stmts) throw new Error('stmts is required');

  const problem = (() => {
    try {
      return relaySchedulesTableProblem(db);
    } catch (error) {
      return toText(error?.message || error) || 'unreadable';
    }
  })();
  const available = !problem;
  // Migration 0066's target kind; without it there are no pipeline rows.
  const pipelineRows = available && (() => {
    try {
      return db.prepare(`PRAGMA table_info(relay_schedules)`).all().some((column) => column.name === 'target_kind');
    } catch {
      return false;
    }
  })();
  const onlyConversations = pipelineRows ? ` AND target_kind = 'conversation'` : '';

  const sql = available ? {
    insert: db.prepare(`
      INSERT INTO relay_schedules
        (id, conversation_id, created_by_conversation_id, title, text, at, every_minutes, once, next_fire_at, created_at, origin_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    get: db.prepare(`SELECT * FROM relay_schedules WHERE id = ?`),
    listActive: db.prepare(`SELECT * FROM relay_schedules WHERE ended_at IS NULL${onlyConversations} ORDER BY created_at ASC, rowid ASC`),
    listAll: db.prepare(`SELECT * FROM relay_schedules WHERE (ended_at IS NULL OR ended_at >= ?)${onlyConversations} ORDER BY created_at ASC, rowid ASC`),
    // Every live row, pipeline rows too: the timers.
    listArmed: db.prepare(`SELECT * FROM relay_schedules WHERE ended_at IS NULL ORDER BY created_at ASC, rowid ASC`),
    listOf: db.prepare(`
      SELECT * FROM relay_schedules
      WHERE (conversation_id = ? OR created_by_conversation_id = ?) AND (ended_at IS NULL OR ended_at >= ?)${onlyConversations}
      ORDER BY created_at ASC, rowid ASC
    `),
    listActiveOf: db.prepare(`
      SELECT * FROM relay_schedules
      WHERE (conversation_id = ? OR created_by_conversation_id = ?) AND ended_at IS NULL
    `),
    countFiringInto: db.prepare(`SELECT COUNT(*) AS n FROM relay_schedules WHERE conversation_id = ? AND ended_at IS NULL`),
    countSetBy: db.prepare(`SELECT COUNT(*) AS n FROM relay_schedules WHERE created_by_conversation_id = ? AND ended_at IS NULL`),
    end: db.prepare(`UPDATE relay_schedules SET ended_at = ?, end_reason = ?, next_fire_at = NULL WHERE id = ? AND ended_at IS NULL`),
    markFired: db.prepare(`
      UPDATE relay_schedules
      SET last_fired_at = ?, fired_count = fired_count + 1, last_message_id = ?, next_fire_at = ?,
          ended_at = ?, end_reason = ?, held_since = NULL
      WHERE id = ? AND ended_at IS NULL
    `),
    markHeld: db.prepare(`UPDATE relay_schedules SET held_since = COALESCE(held_since, ?) WHERE id = ? AND ended_at IS NULL`),
    // A compaction: the successor takes over both sides.
    carryTarget: db.prepare(`UPDATE relay_schedules SET conversation_id = ? WHERE conversation_id = ? AND ended_at IS NULL`),
    carryCreator: db.prepare(`UPDATE relay_schedules SET created_by_conversation_id = ? WHERE created_by_conversation_id = ? AND ended_at IS NULL`),
    markSkipped: db.prepare(`
      UPDATE relay_schedules SET skipped_count = skipped_count + 1, next_fire_at = ? WHERE id = ? AND ended_at IS NULL
    `),
    setExpiry: db.prepare(`UPDATE relay_schedules SET expires_at = ?, expiry_warned_at = NULL WHERE id = ?`),
    markWarned: db.prepare(`UPDATE relay_schedules SET expiry_warned_at = ? WHERE id = ?`),
    slice: db.prepare(`SELECT s.state, s.merged_json FROM conversations c JOIN project_slices s ON s.project_id = json_extract(c.project_ref_json, '$.projectId') AND s.id = json_extract(c.project_ref_json, '$.sliceId') WHERE c.id = ? AND json_valid(c.project_ref_json)`),
    pruneEnded: db.prepare(`DELETE FROM relay_schedules WHERE ended_at IS NOT NULL AND ended_at < ?`),
    getConversation: db.prepare(`
      SELECT id, title, archived, status, preferred_relay_mode, preferred_reasoning_effort
      FROM conversations WHERE id = ?
    `),
    conversationsLike: db.prepare(`SELECT id FROM conversations WHERE id LIKE ? LIMIT 2`),
    queueStatus: db.prepare(`SELECT status FROM queue WHERE id = ?`),
    setNextAttempt: db.prepare(`UPDATE queue SET next_attempt_at = ? WHERE id = ? AND status = 'pending'`),
    // Migration 0005's provenance column; without it a message carries none.
    setMessageOrigin: db.prepare(`PRAGMA table_info(messages)`).all().some((column) => column.name === 'origin_json')
      ? db.prepare(`UPDATE messages SET origin_json = ? WHERE id = ?`)
      : null,
    ...(pipelineRows ? {
      pipelineLive: db.prepare(`SELECT * FROM relay_schedules WHERE target_kind = 'pipeline' AND pipeline_id = ? AND ended_at IS NULL ORDER BY created_at ASC, rowid ASC`),
      pipelineLatest: db.prepare(`
        SELECT * FROM relay_schedules WHERE target_kind = 'pipeline' AND pipeline_id = ? AND trigger_key = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `),
      pipelineListed: db.prepare(`
        SELECT * FROM relay_schedules WHERE target_kind = 'pipeline' AND pipeline_id = ? AND (ended_at IS NULL OR ended_at >= ?)
        ORDER BY created_at ASC, rowid ASC
      `),
      insertPipeline: db.prepare(`
        INSERT INTO relay_schedules
          (id, conversation_id, created_by_conversation_id, title, text, at, every_minutes, once, next_fire_at, created_at,
           target_kind, pipeline_id, inputs_json, trigger_key)
        VALUES (?, '', '', ?, ?, ?, ?, ?, ?, ?, 'pipeline', ?, ?, ?)
      `),
    } : {}),
  } : null;

  let firePipeline = firePipelineOption;
  let pipelineRunState = pipelineRunStateOption;
  /** The pipelines' side of pipeline rows (pipeline-parts.mjs hands it in when it is made). */
  function usePipelines({ fire = null, runState = null } = {}) {
    if (typeof fire === 'function') firePipeline = fire;
    if (typeof runState === 'function') pipelineRunState = runState;
  }

  // schedule id → timer
  const timers = new Map();
  let started = false;

  function isoNow() {
    return new Date(now()).toISOString();
  }

  function log(line) {
    try { logger?.log?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function requireAvailable() {
    if (!available) {
      throw new RelayScheduleError('unavailable', 'Schedules are not available on this relay right now (see its server log).');
    }
  }

  function conversation(id) {
    const key = toText(id);
    if (!key) return null;
    try {
      return sql.getConversation.get(key) || null;
    } catch {
      return null;
    }
  }

  function isLive(row) {
    return !!row && Number(row.archived || 0) !== 1 && toText(row.status) !== 'deleted';
  }

  function titleOf(id) {
    return toText(conversation(id)?.title) || null;
  }

  /** A pipeline's schedule row as its views see it. */
  function shapePipeline(row) {
    return {
      id: row.id,
      pipelineId: row.pipeline_id,
      key: row.trigger_key,
      title: toText(row.title) || null,
      at: row.at || null,
      everyMinutes: row.every_minutes ? Number(row.every_minutes) : null,
      once: Number(row.once) === 1,
      inputs: parseJson(row.inputs_json) || {},
      nextFireAt: row.next_fire_at || null,
      lastFiredAt: row.last_fired_at || null,
      lastRunId: row.last_message_id || null,
      firedCount: Number(row.fired_count || 0),
      skippedCount: Number(row.skipped_count || 0),
      createdAt: row.created_at,
      ...(row.ended_at ? { endedAt: row.ended_at, endReason: row.end_reason || null } : {}),
    };
  }

  /** A schedule as agents and the browser see it. */
  function shape(row) {
    if (row.target_kind === 'pipeline') return shapePipeline(row);
    const own = row.conversation_id === row.created_by_conversation_id;
    const text = String(row.text || '');
    return {
      id: row.id,
      session: { id: row.conversation_id, title: titleOf(row.conversation_id) },
      ...(own ? {} : { setBy: { id: row.created_by_conversation_id, title: titleOf(row.created_by_conversation_id) } }),
      title: toText(row.title) || null,
      text: text.length > TEXT_PREVIEW_CHARS ? `${text.slice(0, TEXT_PREVIEW_CHARS - 1)}…` : text,
      at: row.at || null,
      everyMinutes: row.every_minutes ? Number(row.every_minutes) : null,
      once: Number(row.once) === 1,
      nextFireAt: row.next_fire_at || null,
      lastFiredAt: row.last_fired_at || null,
      firedCount: Number(row.fired_count || 0),
      ...(Number(row.skipped_count || 0) ? { skippedCount: Number(row.skipped_count) } : {}),
      // Due, but held until the user writes in the conversation that set it.
      ...(row.held_since && !row.ended_at ? { heldForApproval: true, heldSince: row.held_since } : {}),
      createdAt: row.created_at,
      ...(row.expires_at ? { expiresAt: row.expires_at, ...(row.expiry_warned_at ? { expiryWarnedAt: row.expiry_warned_at } : {}) } : {}),
      ...(row.ended_at ? { endedAt: row.ended_at, endReason: row.end_reason || null } : {}),
    };
  }

  function listActive() {
    if (!available) return [];
    return sql.listActive.all().map(shape);
  }

  function broadcast() {
    try { emit(RELAY_SCHEDULE_SOCKET_EVENT, { schedules: listActive() }); } catch {}
  }

  // ─── Timers ────────────────────────────────────────────────────────────────

  function disarm(id) {
    const timer = timers.get(id);
    if (timer) clearTimer(timer);
    timers.delete(id);
  }

  function arm(row) {
    disarm(row.id);
    if (!started || row.ended_at) return;
    const dueMs = msOf(row.next_fire_at);
    if (dueMs === null) return;
    // A held firing is due already: it is looked at again after a while.
    const expiresMs = msOf(row.expires_at);
    const times = [row.held_since ? now() + RELAY_SCHEDULE_HOLD_RECHECK_MS : dueMs];
    if (expiresMs !== null) times.push(row.expiry_warned_at ? expiresMs : expiresMs - WARN_BEFORE_MS);
    const delay = Math.max(0, Math.min(Math.min(...times) - now(), MAX_TIMER_MS));
    timers.set(row.id, setTimer(() => {
      timers.delete(row.id);
      try {
        fireIfDue(row.id);
      } catch (error) {
        warn(`schedule ${row.id} failed to fire: ${toText(error?.message || error).slice(0, 200)}`);
      }
    }, delay));
  }

  // ─── Changes ───────────────────────────────────────────────────────────────

  function checkCapacity(target, creator) {
    const max = RELAY_SCHEDULE_LIMITS.perConversation;
    if (Number(sql.countFiringInto.get(target)?.n || 0) >= max) {
      throw new RelayScheduleError('limit', `Session ${target} already has ${max} schedules; unschedule one first (list_schedules lists them).`, { limit: max });
    }
    if (creator !== target && Number(sql.countSetBy.get(creator)?.n || 0) >= max) {
      throw new RelayScheduleError('limit', `This conversation has set ${max} schedules already; unschedule one first (list_schedules lists them).`, { limit: max });
    }
  }

  /**
   * A new schedule. `conversationId` is the session the prompt goes to,
   * `createdBy` the conversation whose agent set it, `origin` the provenance
   * its messages carry (a remote-relay origin with the setting turn's hops,
   * or null). Returns the schedule.
   */
  function create({ conversationId, createdBy, text, at = null, everyMinutes = null, once = null, title = '', origin = null, endsAt = null } = {}) {
    requireAvailable();
    const target = toText(conversationId);
    const creator = toText(createdBy) || target;
    const body = String(text ?? '').trim();
    if (!body) throw new RelayScheduleError('invalid', 'A schedule needs text.');
    if (body.length > RELAY_SCHEDULE_LIMITS.textMax) {
      throw new RelayScheduleError('invalid', `text is longer than ${RELAY_SCHEDULE_LIMITS.textMax} characters`);
    }
    const every = everyMinutes === null || everyMinutes === undefined ? null : Number(everyMinutes);
    if (every !== null && (!Number.isInteger(every) || every < RELAY_SCHEDULE_LIMITS.everyMinutesMin || every > RELAY_SCHEDULE_LIMITS.everyMinutesMax)) {
      throw new RelayScheduleError('invalid', `every_minutes must be ${RELAY_SCHEDULE_LIMITS.everyMinutesMin} to ${RELAY_SCHEDULE_LIMITS.everyMinutesMax}`);
    }
    const atMs = msOf(at);
    if (atMs === null && every === null) throw new RelayScheduleError('invalid', 'A schedule needs at or every_minutes.');
    const isOnce = once === null || once === undefined ? every === null : once === true;
    if (!isOnce && every === null) throw new RelayScheduleError('invalid', 'A schedule that repeats needs every_minutes.');
    const endsMs = msOf(endsAt);
    if (toText(endsAt) && (endsMs === null || isOnce || endsMs <= now() || endsMs > now() + AHEAD_MAX_MS)) {
      throw new RelayScheduleError('invalid', `ends_at: an ISO time within ${RELAY_SCHEDULE_LIMITS.aheadMaxDays} days, for a repeating schedule.`);
    }
    const expiresAt = endsMs !== null ? new Date(endsMs).toISOString() : (!isOnce ? new Date(now() + LIFETIME_MS).toISOString() : null);
    if (!isLive(conversation(target))) {
      throw new RelayScheduleError('notFound', `No live session ${target} on this relay; use an id from list_sessions (archived sessions take no schedules).`, { session: target });
    }
    if (creator !== target && !isLive(conversation(creator))) {
      throw new RelayScheduleError('notFound', 'The conversation setting the schedule was not found or is archived.');
    }
    const at0 = atMs === null ? null : new Date(atMs).toISOString();
    const createdAt = isoNow();
    const next = firstRelayScheduleFire({ at: at0, everyMinutes: every, now: now() });
    let id = '';
    db.transaction(() => {
      checkCapacity(target, creator);
      id = newId();
      const originJson = origin && typeof origin === 'object' ? JSON.stringify(origin) : null;
      sql.insert.run(id, target, creator, normalizeRelayScheduleTitle(title) || null, body, at0, every, isOnce ? 1 : 0, next, createdAt, originJson);
      if (expiresAt) sql.setExpiry.run(expiresAt, id);
    })();
    const row = sql.get.get(id);
    arm(row);
    log(`${id} set for conv=${shortId(target)}${creator !== target ? ` by conv=${shortId(creator)}` : ''}: next ${next}${every ? `, every ${every} min` : ''}${isOnce ? ', once' : ''}`);
    broadcast();
    return shape(row);
  }

  /** Its setter moves a repeat's end to lifetimeDays from now. */
  function renew({ scheduleId, byConversationId } = {}) {
    requireAvailable();
    const id = toText(scheduleId);
    const row = id ? sql.get.get(id) : null;
    const by = toText(byConversationId);
    if (!row || row.target_kind === 'pipeline' || !by || row.created_by_conversation_id !== by) {
      throw new RelayScheduleError('notFound', `No schedule ${id} set by this conversation.`, { schedule_id: id });
    }
    if (row.ended_at || Number(row.once) === 1) throw new RelayScheduleError('invalid', `Schedule ${id} is not a running repeat.`, { schedule_id: id });
    const expiresAt = new Date(now() + LIFETIME_MS).toISOString();
    sql.setExpiry.run(expiresAt, id);
    const after = sql.get.get(id);
    arm(after);
    broadcast();
    return shape(after);
  }

  /**
   * The schedules that fire into a conversation or that it set: the active
   * ones and the ones that ended within the last hour.
   */
  function list({ conversationId } = {}) {
    requireAvailable();
    const id = toText(conversationId);
    return sql.listOf.all(id, id, new Date(now() - ENDED_LISTED_MS).toISOString()).map(shape);
  }

  function listAll() {
    requireAvailable();
    return sql.listAll.all(new Date(now() - ENDED_LISTED_MS).toISOString()).map(shape);
  }

  /** A session by its id or the start of it; none or several is refused. */
  function resolveSession(value) {
    requireAvailable();
    const id = toText(value);
    if (id && conversation(id)) return id;
    const matches = /^[0-9A-Za-z-]{4,}$/.test(id) ? sql.conversationsLike.all(`${id}%`) : [];
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) {
      throw new RelayScheduleError('invalid', `Session ${id} starts several ids; use the full id.`, { session: id });
    }
    throw new RelayScheduleError('notFound', `No session ${id} here.`, { session: id });
  }

  function get(scheduleId) {
    if (!available) return null;
    const row = sql.get.get(toText(scheduleId));
    return row ? shape(row) : null;
  }

  function endRow(row, reason) {
    const changed = sql.end.run(isoNow(), reason, row.id).changes > 0;
    disarm(row.id);
    return changed;
  }

  /**
   * End a schedule. `byConversationId` (an agent's call) may end only one
   * that fires into it or that it set; without it (the user) any.
   */
  function unschedule({ scheduleId, byConversationId = null } = {}) {
    requireAvailable();
    const id = toText(scheduleId);
    const row = id ? sql.get.get(id) : null;
    const by = toText(byConversationId);
    if (!row || (by && row.conversation_id !== by && row.created_by_conversation_id !== by)) {
      throw new RelayScheduleError('notFound', `No schedule ${id} of this conversation; list_schedules lists them.`, { schedule_id: id });
    }
    if (row.ended_at) return shape(row);
    endRow(row, 'unscheduled');
    log(`${id} unscheduled${by ? ` by conv=${shortId(by)}` : ' by the user'}`);
    broadcast();
    return shape(sql.get.get(id));
  }

  /** A conversation was archived or deleted: the schedules that fire into it or that it set end. */
  function noteConversationGone(conversationId, { deleted = false } = {}) {
    if (!available) return 0;
    const id = toText(conversationId);
    if (!id) return 0;
    let ended = 0;
    for (const row of sql.listActiveOf.all(id, id)) {
      if (endRow(row, deleted ? 'deleted' : 'archived')) ended += 1;
    }
    if (ended) {
      log(`conv=${shortId(id)} ${deleted ? 'deleted' : 'archived'}: ${ended} schedule${ended === 1 ? '' : 's'} ended`);
      broadcast();
    }
    return ended;
  }

  /**
   * A conversation was compacted into a new one: its schedules go on there,
   * the ones that fire into it and the ones it set (a nightly schedule of its
   * own survives the compaction). Returns how many moved.
   */
  function carryToCompacted(fromConversationId, toConversationId) {
    if (!available) return 0;
    const from = toText(fromConversationId);
    const to = toText(toConversationId);
    if (!from || !to || from === to) return 0;
    const moved = db.transaction(() => sql.carryTarget.run(to, from).changes + sql.carryCreator.run(to, from).changes)();
    if (moved) {
      log(`conv=${shortId(from)} compacted into conv=${shortId(to)}: its schedules moved along`);
      broadcast();
    }
    return moved;
  }

  // ─── Firing ────────────────────────────────────────────────────────────────

  function queueMessage(target, text, dueAt, origin) {
    const messageId = randomUUID();
    const at = isoNow();
    const runtimeSession = stmts.getRuntimeSessionByConversation?.get?.(target.id) || null;
    const latestModel = stmts.getLatestConversationModel?.get?.(target.id)?.model || null;
    // The model the conversation last ran on, as a relay event picks it.
    const model = toText(latestModel) || toText(runtimeSession?.provider_model) || toText(runtimeSession?.model) || null;
    const relayMode = toText(target.preferred_relay_mode) || 'agent';
    const owner = toText(runtimeSession?.sdk_session_id) || null;
    stmts.insertMsg.run(
      messageId,
      target.id,
      'user',
      text,
      model,
      relayMode,
      null,
      at,
      model,
      null,
      toText(model).toLowerCase() === 'auto' ? 'auto' : 'manual',
    );
    stmts.setMessageKind?.run?.(RELAY_SCHEDULE_MESSAGE_KIND, messageId);
    // The provenance of the turn that set the schedule: its hops go on.
    if (origin) sql.setMessageOrigin?.run(JSON.stringify(origin), messageId);
    stmts.updateConvTime?.run?.(at, target.id);
    const queueArgs = [
      messageId,
      target.id,
      runtimeSession?.id || null,
      0,
      model,
      model,
      toText(target.preferred_reasoning_effort) || null,
      null,
      relayMode,
      text,
      null,
      at,
      owner,
      owner ? at : null,
      null,
      null,
    ];
    if (stmts.queueHasImageOperationId || stmts.insertQ?.source?.includes?.('image_operation_id')) queueArgs.push(null);
    // The target is live (fireIfDue checked); were it archived, the row
    // would bring it back rather than wait unseen.
    const { unarchived } = queueIntoConversation(db, stmts, queueArgs);
    // Due since the schedule's time: the delivery takes it at once.
    sql.setNextAttempt.run(dueAt, messageId);
    return { messageId, model, relayMode, owner, timestamp: at, text, origin, unarchived };
  }

  function announce(target, queued) {
    if (queued.unarchived) {
      try { emit(...unarchivedConversationEvent(target.id)); } catch {}
    }
    try {
      emit('user_message', {
        conversationId: target.id,
        messageId: queued.messageId,
        senderClientId: null,
        message: {
          role: 'user',
          text: queued.text,
          model: queued.model,
          mode: queued.relayMode,
          attachments: [],
          timestamp: queued.timestamp,
          kind: RELAY_SCHEDULE_MESSAGE_KIND,
          ...(queued.origin ? { origin: queued.origin } : {}),
        },
      });
    } catch {}
    try { emit('message_status', { messageId: queued.messageId, conversationId: target.id, status: 'pending' }); } catch {}
    try { wake({ conversationId: target.id, ownerSessionId: queued.owner, messageId: queued.messageId }); } catch {}
  }

  /** The end reason when the session's slice (a project kept here) is done, or ''. */
  function sliceDoneReason(conversationId) {
    try {
      const slice = sql.slice.get(conversationId);
      if (!slice) return '';
      if (slice.state === 'dropped') return SLICE_DONE_REASONS.dropped;
      if (slice.merged_json) return SLICE_DONE_REASONS.merged;
      return slice.state === 'verified' ? SLICE_DONE_REASONS.verified : '';
    } catch {
      return '';
    }
  }

  /** An agent's repeat ends at `expires_at`; a day before, its setter is told once. */
  function keepLifetime(row) {
    const expiresMs = msOf(row.expires_at);
    if (expiresMs === null || row.target_kind === 'pipeline') return row;
    if (expiresMs <= now()) {
      endRow(row, 'expired');
      log(`${row.id} expired`);
      broadcast();
      return null;
    }
    if (row.expiry_warned_at || expiresMs - WARN_BEFORE_MS > now()) return row;
    const setter = conversation(row.created_by_conversation_id);
    db.transaction(() => {
      if (isLive(setter)) {
        const into = row.conversation_id === row.created_by_conversation_id ? 'this session' : `session ${row.conversation_id}`;
        const text = buildRelayScheduleMessageText({
          id: row.id,
          title: row.title,
          text: `This repeat into ${into} ends at ${row.expires_at}. To keep it: schedule {renew: true, schedule_id: "${row.id}"}.`,
        });
        const queued = queueMessage(setter, text, isoNow(), parseJson(row.origin_json));
        sql.markWarned.run(isoNow(), row.id);
        row = { ...row, queued };
      } else {
        sql.markWarned.run(isoNow(), row.id);
      }
    })();
    if (row.queued) announce(setter, row.queued);
    log(`${row.id} expiry warned`);
    broadcast();
    return sql.get.get(row.id);
  }

  function goneReason(row) {
    return toText(row?.status) === 'deleted' || !row ? 'deleted' : 'archived';
  }

  /**
   * Fire a schedule whose time has come; anything else is left (re-armed).
   * Returns `{ fired, skipped, held, ended, messageId }` or null.
   */
  function fireIfDue(scheduleId) {
    if (!available || isHeld()) return null;
    const stored = sql.get.get(toText(scheduleId));
    if (!stored || stored.ended_at) return null;
    const row = keepLifetime(stored);
    if (!row) return { fired: false, skipped: false, held: false, ended: true, messageId: null };
    const dueMs = msOf(row.next_fire_at);
    if (dueMs === null) return null;
    if (dueMs > now()) {
      arm(row);
      return null;
    }
    if (row.target_kind === 'pipeline') return firePipelineRow(row, dueMs);
    const target = conversation(row.conversation_id);
    const forOther = row.created_by_conversation_id !== row.conversation_id;
    // The session it fires into, and the one that set it, must still be
    // there (a compaction carried them over to the successor).
    const creator = forOther ? conversation(row.created_by_conversation_id) : target;
    if (!isLive(target) || !isLive(creator)) {
      endRow(row, goneReason(!isLive(target) ? target : creator));
      broadcast();
      return { fired: false, skipped: false, held: false, ended: true, messageId: null };
    }
    const done = Number(row.once) === 1 ? '' : sliceDoneReason(target.id);
    if (done) {
      endRow(row, done);
      log(`${row.id} ended: ${done}`);
      broadcast();
      return { fired: false, skipped: false, held: false, ended: true, messageId: null };
    }
    const dueAt = new Date(dueMs).toISOString();
    const every = row.every_minutes ? Number(row.every_minutes) : null;
    const once = Number(row.once) === 1;
    const next = once ? null : nextRelayScheduleFire({ dueAt, everyMinutes: every, now: now() });
    const waiting = row.last_message_id ? toText(sql.queueStatus.get(row.last_message_id)?.status) : '';
    // The firing before still waits for the session: this one is skipped
    // (a once schedule has none before it).
    const skip = !once && (waiting === 'pending' || waiting === 'parked');
    // A firing into another session is a prompt of the conversation that set
    // it: the agents' loop guard counts it, and holds it once it wants the
    // user first (it goes after the user wrote in that conversation).
    let admitted = true;
    if (!skip && forOther) {
      try {
        admitted = admitFiring({ scheduleId: row.id, conversationId: row.conversation_id, createdBy: row.created_by_conversation_id }) !== false;
      } catch (error) {
        warn(`schedule ${row.id}: the loop guard could not be asked (${toText(error?.message || error).slice(0, 200)}); held`);
        admitted = false;
      }
    }
    if (!admitted) {
      const first = !row.held_since;
      sql.markHeld.run(isoNow(), row.id);
      arm(sql.get.get(row.id));
      if (first) {
        log(`${row.id} held for conv=${shortId(row.conversation_id)}: conv=${shortId(row.created_by_conversation_id)} has prompted other agents as often as it may before the user writes`);
        broadcast();
      }
      return { fired: false, skipped: false, held: true, ended: false, messageId: null };
    }
    const origin = parseJson(row.origin_json);
    let queued = null;
    db.transaction(() => {
      if (skip) {
        sql.markSkipped.run(next, row.id);
        return;
      }
      const setBy = row.created_by_conversation_id !== row.conversation_id
        ? { id: row.created_by_conversation_id, title: titleOf(row.created_by_conversation_id) }
        : null;
      const text = buildRelayScheduleMessageText({ id: row.id, title: row.title, setBy, text: row.text });
      queued = queueMessage(target, text, dueAt, origin);
      sql.markFired.run(isoNow(), queued.messageId, next, once ? isoNow() : null, once ? 'fired' : null, row.id);
    })();
    const after = sql.get.get(row.id);
    if (after && !after.ended_at) arm(after);
    else disarm(row.id);
    if (skip) {
      log(`${row.id} skipped for conv=${shortId(row.conversation_id)}: the message before still waits; next ${next}`);
      broadcast();
      return { fired: false, skipped: true, held: false, ended: false, messageId: null };
    }
    announce(target, queued);
    log(`${row.id} fired into conv=${shortId(target.id)}${once ? ' (ended: once)' : `; next ${next}`}`);
    broadcast();
    return { fired: true, skipped: false, held: false, ended: once, messageId: queued.messageId };
  }

  // ─── Pipeline schedules ──────────────────────────────────────────────────

  /**
   * A pipeline row that came due: one run (or one skipped row) through
   * `firePipeline`, its mark and its next time in one transaction, so a
   * restart neither loses the firing nor repeats it (the run's dedupe key is
   * the schedule and the slot as well).
   */
  function firePipelineRow(row, dueMs) {
    const dueAt = new Date(dueMs).toISOString();
    const every = row.every_minutes ? Number(row.every_minutes) : null;
    const once = Number(row.once) === 1;
    const next = once ? null : nextRelayScheduleFire({ dueAt, everyMinutes: every, now: now() });
    let waiting = '';
    try {
      waiting = row.last_message_id ? toText(pipelineRunState(row.last_message_id)) : '';
    } catch {}
    // The run of the firing before still waits to start: this one is skipped.
    const skip = !once && waiting === 'queued';
    let answer = null;
    let ended = false;
    try {
      db.transaction(() => {
        if (skip) {
          sql.markSkipped.run(next, row.id);
          return;
        }
        answer = typeof firePipeline === 'function'
          ? firePipeline({ scheduleId: row.id, pipelineId: row.pipeline_id, inputs: parseJson(row.inputs_json) || {}, title: toText(row.title) || null, dueAt })
          : { gone: true };
        if (answer?.gone) {
          ended = sql.end.run(isoNow(), 'deleted', row.id).changes > 0;
          return;
        }
        sql.markFired.run(isoNow(), toText(answer?.runId) || null, next, once ? isoNow() : null, once ? 'fired' : null, row.id);
      })();
    } catch (error) {
      // The run could not be made (the engine refused): the slot is passed
      // over like a skip, so a broken pipeline does not fire in a loop.
      warn(`schedule ${row.id} of pipeline ${row.pipeline_id} did not start a run: ${toText(error?.message || error).slice(0, 200)}`);
      sql.markSkipped.run(next, row.id);
      answer = null;
    }
    const after = sql.get.get(row.id);
    if (after && !after.ended_at) arm(after);
    else disarm(row.id);
    if (ended) {
      log(`${row.id} ended: pipeline ${row.pipeline_id} is gone`);
      return { fired: false, skipped: false, held: false, ended: true, messageId: null };
    }
    if (skip || !answer) {
      log(`${row.id} skipped for pipeline ${row.pipeline_id}${skip ? ': the run before still waits' : ''}; next ${next}`);
      return { fired: false, skipped: true, held: false, ended: false, messageId: null };
    }
    log(`${row.id} fired pipeline ${row.pipeline_id}: run ${toText(answer.runId)} ${toText(answer.state)}${once ? ' (ended: once)' : `; next ${next}`}`);
    return { fired: true, skipped: false, held: false, ended: once, messageId: null, runId: toText(answer.runId) || null, state: toText(answer.state) || null };
  }

  const sameInputs = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
  const sameSpec = (row, entry) => (row.at || null) === (entry.at || null)
    && (row.every_minutes ? Number(row.every_minutes) : null) === (entry.everyMinutes ?? null)
    && (Number(row.once) === 1) === entry.once
    && sameInputs(parseJson(row.inputs_json), entry.inputs);

  // When a new row fires first: at a future `at`; on the grid of a past `at`
  // (`at` plus whole intervals) for a repeat; `every_minutes` from now
  // without `at`. A once row whose time has passed is not made.
  function firstPipelineFire(entry) {
    const atMs = msOf(entry.at);
    if (atMs !== null && atMs > now()) return new Date(atMs).toISOString();
    if (atMs !== null) return entry.once ? null : nextRelayScheduleFire({ dueAt: new Date(atMs).toISOString(), everyMinutes: entry.everyMinutes, now: now() });
    return entry.everyMinutes ? firstRelayScheduleFire({ everyMinutes: entry.everyMinutes, now: now() }) : null;
  }

  /**
   * Make a pipeline's live rows match its schedule entries:
   * `entries` [{ key, title, at, everyMinutes, once, inputs }] (none when the
   * pipeline is a draft, unusable or deleted; `reason` is then the end reason;
   * a paused pipeline keeps its rows and its triggers record the skips).
   * A row whose entry is unchanged is kept with its grid and counts; a changed
   * or removed entry ends its row; a once entry that fired already is not made
   * again. Idempotent. Answers { kept, added, ended }.
   */
  function syncPipeline(pipelineId, entries = [], { reason = 'removed' } = {}) {
    if (!pipelineRows) return { kept: 0, added: 0, ended: 0 };
    const id = toText(pipelineId);
    if (!id) return { kept: 0, added: 0, ended: 0 };
    const wanted = (Array.isArray(entries) ? entries : []).filter((entry) => toText(entry?.key)).slice(0, RELAY_SCHEDULE_PIPELINE_LIMIT);
    if (entries.length > RELAY_SCHEDULE_PIPELINE_LIMIT) warn(`pipeline ${id}: only the first ${RELAY_SCHEDULE_PIPELINE_LIMIT} schedules are kept`);
    const byKey = new Map(wanted.map((entry) => [toText(entry.key), {
      ...entry,
      at: msOf(entry.at) === null ? null : new Date(msOf(entry.at)).toISOString(),
      everyMinutes: entry.everyMinutes ? Number(entry.everyMinutes) : null,
      once: entry.once === undefined || entry.once === null ? !entry.everyMinutes : entry.once === true,
      inputs: entry.inputs && typeof entry.inputs === 'object' && !Array.isArray(entry.inputs) ? entry.inputs : {},
    }]));
    const counts = { kept: 0, added: 0, ended: 0 };
    const armed = [];
    const ended = [];
    db.transaction(() => {
      for (const row of sql.pipelineLive.all(id)) {
        const entry = byKey.get(toText(row.trigger_key));
        if (entry && sameSpec(row, entry)) {
          counts.kept += 1;
          byKey.delete(toText(row.trigger_key));
          continue;
        }
        if (sql.end.run(isoNow(), entry ? 'changed' : reason, row.id).changes > 0) {
          counts.ended += 1;
          ended.push(row.id);
        }
      }
      for (const [key, entry] of byKey) {
        const latest = sql.pipelineLatest.get(id, key);
        // A once entry that already fired, unchanged, stays done.
        if (latest && entry.once && latest.end_reason === 'fired' && sameSpec(latest, entry)) continue;
        const next = firstPipelineFire(entry);
        if (!next) continue;
        const rowId = newId();
        const title = normalizeRelayScheduleTitle(entry.title || '') || null;
        sql.insertPipeline.run(rowId, title, `pipeline ${id}`, entry.at, entry.everyMinutes, entry.once ? 1 : 0, next, isoNow(),
          id, JSON.stringify(entry.inputs), key);
        counts.added += 1;
        armed.push(rowId);
      }
    })();
    for (const rowId of ended) disarm(rowId);
    for (const rowId of armed) arm(sql.get.get(rowId));
    if (counts.added || counts.ended) log(`pipeline ${id}: schedules kept ${counts.kept}, added ${counts.added}, ended ${counts.ended}`);
    return counts;
  }

  /** A pipeline's schedule rows: the live ones and those that ended within the last hour. */
  function listPipeline(pipelineId) {
    if (!pipelineRows) return [];
    return sql.pipelineListed.all(toText(pipelineId), new Date(now() - ENDED_LISTED_MS).toISOString()).map(shapePipeline);
  }

  /** The pipelines that have live schedule rows (the boot sync ends those of pipelines gone meanwhile). */
  function scheduledPipelines() {
    if (!pipelineRows) return [];
    return [...new Set(sql.listArmed.all().filter((row) => row.target_kind === 'pipeline').map((row) => row.pipeline_id))];
  }

  function pruneEnded() {
    if (!available) return 0;
    return sql.pruneEnded.run(new Date(now() - ENDED_KEEP_MS).toISOString()).changes;
  }

  /** Boot: every active schedule gets its timer; one that was due while the relay was down fires now, once. */
  function start() {
    if (!available) {
      if (problem) warn(`schedules are off: ${problem}`);
      return;
    }
    if (started) return;
    started = true;
    try { pruneEnded(); } catch {}
    for (const row of sql.listArmed.all()) arm(row);
  }

  /** After a storage hold: every active schedule gets its timer again; a due one fires now, once. */
  function rearm() {
    if (!available || !started) return;
    for (const row of sql.listArmed.all()) arm(row);
  }

  function stop() {
    started = false;
    for (const timer of timers.values()) clearTimer(timer);
    timers.clear();
  }

  return {
    isAvailable: () => available,
    create,
    list,
    listAll,
    listActive,
    resolveSession,
    renew,
    get,
    unschedule,
    noteConversationGone,
    carryToCompacted,
    fireIfDue,
    usePipelines,
    syncPipeline,
    listPipeline,
    scheduledPipelines,
    pruneEnded,
    start,
    rearm,
    stop,
  };
}
