'use strict';

// The relay events' delivery guarantees, beside the service that records and
// flushes them (relay-event-service.mjs):
//
// - Flush retry. A flush that fails is tried again with backoff (30 s,
//   doubling, at most 10 min) instead of waiting for the next event or the
//   next start; a flush that succeeds resets it. While the relay holds its
//   writes (`isHeld`), no retry is armed: the resume flushes every watcher.
//   In memory: a restart flushes every watcher at once, which is fine.
// - Delivered means ran. Events flushed into a relay-event queue row are
//   marked delivered with that row's id. When that row fails (retry budget,
//   recovery limit, a provider error), its events go back to undelivered in
//   the failure's own transaction, so the next flush brings them again in a
//   fresh row. A row the user stopped, or one of an archived watcher, keeps
//   them: they end there. After RELAY_EVENT_RELEASE_MAX releases an event
//   stays with its failed row (a watcher whose turns always fail is not
//   woken for good).
// - Retention. Delivered events (and closed late-reply ledger rows) are kept
//   RELAY_EVENT_DELIVERED_KEEP_MS; undelivered ones that could not be
//   delivered for RELAY_EVENT_UNDELIVERED_KEEP_MS are dropped with one log
//   line and one note to their watcher.

import { hasRelayEventReleaseCount } from '../migrations/0074-queue-turn-started.mjs';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export const RELAY_EVENT_FLUSH_RETRY_FIRST_MS = 30_000;
export const RELAY_EVENT_FLUSH_RETRY_MAX_MS = 10 * 60_000;
export const RELAY_EVENT_RELEASE_MAX = 3;
export const RELAY_EVENT_DELIVERED_KEEP_MS = 7 * DAY_MS;
export const RELAY_EVENT_UNDELIVERED_KEEP_MS = 30 * DAY_MS;
// The `subscription_id` of the note that undelivered events were dropped:
// no subscription stands behind it.
export const RELAY_EVENT_NOTICE_PREFIX = 'notice:';
// A failed relay-event row keeps its events when it failed for these: the
// user stopped it, or its watcher is archived.
const KEEPS_EVENTS = new Set(['turn-aborted', 'conversation-archived']);

/** The wait before the nth retry of a failed flush (n from 1). */
export function flushRetryDelayMs(failures) {
  const n = Math.max(1, Number(failures) || 1);
  return Math.min(RELAY_EVENT_FLUSH_RETRY_MAX_MS, RELAY_EVENT_FLUSH_RETRY_FIRST_MS * 2 ** (n - 1));
}

function shortId(value) {
  return String(value ?? '').slice(0, 8);
}

// Not a paired relay's events (their own retention, relay-event-service.mjs).
const LOCAL_UNDELIVERED = `delivered_at IS NULL AND NOT (watcher_conversation_id >= 'remote:' AND watcher_conversation_id < 'remote;')`;

export function createRelayEventDelivery({
  db,
  messageKind,
  isHeld = () => false,
  log = () => {},
  warn = () => {},
} = {}) {
  const releaseCount = hasRelayEventReleaseCount(db);
  const sql = {
    // The row's kind is its message's (the event message and its queue row share the id).
    getQueueRow: db.prepare(`SELECT id, kind, conversation_id FROM messages WHERE id = ?`),
    release: releaseCount
      ? db.prepare(`
        UPDATE relay_events SET delivered_at = NULL, message_id = NULL, release_count = release_count + 1
        WHERE message_id = ? AND delivered_at IS NOT NULL AND release_count < ?
      `)
      : null,
    countOldUndelivered: db.prepare(`
      SELECT watcher_conversation_id AS watcher, COUNT(*) AS n FROM relay_events
      WHERE ${LOCAL_UNDELIVERED} AND created_at < ? AND subscription_id NOT LIKE '${RELAY_EVENT_NOTICE_PREFIX}%'
      GROUP BY watcher_conversation_id
    `),
    deleteOldUndelivered: db.prepare(`
      DELETE FROM relay_events WHERE ${LOCAL_UNDELIVERED} AND created_at < ? AND watcher_conversation_id = ?
    `),
    insertNotice: db.prepare(`
      INSERT INTO relay_events (subscription_id, watcher_conversation_id, relay_id, session_id, type, urgent, payload_json, created_at)
      VALUES (?, ?, ?, ?, 'error', 1, ?, ?)
    `),
  };
  // watcher → failures in a row
  const failures = new Map();

  /** A flush of the watcher failed: the wait before trying again, or null while held. */
  function flushFailed(watcher) {
    const count = (failures.get(watcher) || 0) + 1;
    failures.set(watcher, count);
    if (isHeld()) return null;
    return flushRetryDelayMs(count);
  }

  function flushSucceeded(watcher) {
    failures.delete(watcher);
  }

  /**
   * In the failure's transaction: a failed relay-event row gives its events
   * back for the next flush. Returns the watcher to flush after the commit,
   * or null when nothing went back.
   */
  function releaseForFailedRow(messageId, failureRecord = null) {
    if (!sql.release) return null;
    const id = String(messageId || '').trim();
    if (!id || KEEPS_EVENTS.has(String(failureRecord?.code || ''))) return null;
    const row = sql.getQueueRow.get(id);
    if (!row || String(row.kind || '') !== messageKind) return null;
    const released = sql.release.run(id, RELAY_EVENT_RELEASE_MAX).changes;
    if (!released) return null;
    log(`conv=${shortId(row.conversation_id)} ${released} event${released === 1 ? '' : 's'} of failed event row ${shortId(id)} go out again`);
    return String(row.conversation_id);
  }

  /**
   * Undelivered events older than the keep go, with one note per watcher
   * that says so. `buildNotice(watcher, count)` makes the note's payload.
   * Returns the watchers told.
   */
  function pruneUndelivered(at, { relayId, buildNotice }) {
    const cutoff = new Date(at - RELAY_EVENT_UNDELIVERED_KEEP_MS).toISOString();
    const told = [];
    for (const { watcher, n } of sql.countOldUndelivered.all(cutoff)) {
      const count = Number(n) || 0;
      if (!count) continue;
      const nowIso = new Date(at).toISOString();
      db.transaction(() => {
        sql.deleteOldUndelivered.run(cutoff, watcher);
        sql.insertNotice.run(`${RELAY_EVENT_NOTICE_PREFIX}dropped`, watcher, relayId, watcher, JSON.stringify(buildNotice(watcher, count)), nowIso);
      })();
      warn(`conv=${shortId(watcher)} ${count} relay event${count === 1 ? '' : 's'} older than ${Math.round(RELAY_EVENT_UNDELIVERED_KEEP_MS / DAY_MS)} days could not be delivered and were dropped`);
      told.push(watcher);
    }
    return told;
  }

  return { flushFailed, flushSucceeded, releaseForFailedRow, pruneUndelivered, failureCount: (watcher) => failures.get(watcher) || 0 };
}

/**
 * For a cause's transaction: the events of a turn's end or failure written
 * with it (`service.recordInTx`), so they commit or roll back together.
 * Returns what to run after the commit. A service without it (an older one,
 * a test's) records after the commit as before, and its failure is only
 * logged there.
 */
export function recordRelayEventInTx(service, kind, args) {
  if (!service) return () => {};
  if (typeof service.recordInTx === 'function') return service.recordInTx(kind, args);
  return () => {
    try {
      if (kind === 'turn_end') service.noteTurnEnd?.(args);
      else service.noteError?.(args);
    } catch {}
  };
}

/** In a failure's transaction: a failed relay-event row gives its events back. Returns what to run after the commit. */
export function releaseRelayEventsInTx(service, messageId, failureRecord) {
  if (typeof service?.releaseForFailedRowInTx !== 'function') return () => {};
  return service.releaseForFailedRowInTx(messageId, failureRecord);
}

/** Runs what a transaction left for after its commit; a failure there is only logged. */
export function runAfterCommit(steps, warn = (line) => console.warn(line)) {
  for (const step of steps) {
    try {
      step?.();
    } catch (error) {
      warn(`[relay-events] after the commit: ${String(error?.message || error).slice(0, 200)}`);
    }
  }
}
