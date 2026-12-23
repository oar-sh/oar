'use strict';

/**
 * Migration: what a worker reported of a turn it started, and how often a
 * relay event went out again.
 *
 * `queue.started_at` and `queue.tool_started_at` (nullable TEXT, ISO times)
 * are set by `POST /api/turn-started` (routes/messages-turn-started-route.mjs)
 * for the row's current attempt: when the model turn began, and when its
 * first tool call began. A claim clears both, so they always describe the
 * attempt the row is on. Recovery reads them: a turn whose worker is gone is
 * run again only while no tool had started; once one had, it may have
 * changed something outside the model, and the row is failed with
 * `relay.may-have-run` instead (services/turn-start-ledger.mjs).
 *
 * `relay_events.release_count` (INTEGER, default 0) counts how often an
 * event went back to undelivered because the relay-event row that carried it
 * failed (services/relay-event-delivery.mjs). Past a few releases it stays
 * with the failed row, so a watcher whose turns always fail is not woken for
 * good.
 *
 * `idx_relay_events_message_id` finds the events of a relay-event row: the
 * release above, and the check whether a delivered event's row is still
 * pending before it is pruned (delivered events are kept seven days).
 *
 * Additive and idempotent: three columns and one index, no backfill. Safe to
 * run on every boot. Older code ignores the columns: recovery then re-runs started turns
 * as before, and a failed relay-event row keeps its events.
 *
 * Usage: node server/migrations/0074-queue-turn-started.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const QUEUE_TURN_STARTED_COLUMNS = Object.freeze(['started_at', 'tool_started_at']);
export const RELAY_EVENT_RELEASE_COUNT_COLUMN = 'release_count';

const COLUMNS = Object.freeze([
  ...QUEUE_TURN_STARTED_COLUMNS.map((name) => ({ table: 'queue', name, ddl: `${name} TEXT` })),
  { table: 'relay_events', name: RELAY_EVENT_RELEASE_COUNT_COLUMN, ddl: `${RELAY_EVENT_RELEASE_COUNT_COLUMN} INTEGER NOT NULL DEFAULT 0` },
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
}

/** Whether the queue has both turn-started columns. */
export function hasQueueTurnStarted(db) {
  if (!tableExists(db, 'queue')) return false;
  const columns = columnsOf(db, 'queue');
  return QUEUE_TURN_STARTED_COLUMNS.every((name) => columns.has(name));
}

/** Whether relay events count their releases. */
export function hasRelayEventReleaseCount(db) {
  return tableExists(db, 'relay_events') && columnsOf(db, 'relay_events').has(RELAY_EVENT_RELEASE_COUNT_COLUMN);
}

export const RELAY_EVENT_MESSAGE_INDEX = 'idx_relay_events_message_id';

function indexExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name);
}

export function migrateQueueTurnStarted(db) {
  let columnsAdded = 0;
  for (const column of COLUMNS) {
    if (!tableExists(db, column.table) || columnsOf(db, column.table).has(column.name)) continue;
    db.exec(`ALTER TABLE ${column.table} ADD COLUMN ${column.ddl}`);
    columnsAdded += 1;
  }
  let indexesAdded = 0;
  if (tableExists(db, 'relay_events') && columnsOf(db, 'relay_events').has('message_id') && !indexExists(db, RELAY_EVENT_MESSAGE_INDEX)) {
    db.exec(`CREATE INDEX ${RELAY_EVENT_MESSAGE_INDEX} ON relay_events(message_id) WHERE message_id IS NOT NULL`);
    indexesAdded = 1;
  }
  return { applied: columnsAdded + indexesAdded > 0, columnsAdded, indexesAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateQueueTurnStarted(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0074 on ${dbPath}`);
    console.log(result.applied ? `  turn started: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0074 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
