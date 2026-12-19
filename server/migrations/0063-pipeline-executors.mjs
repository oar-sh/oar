'use strict';

/**
 * Migration: the sessions pipeline executors reuse, the pipeline reference on
 * a session, and the resource queue (server/services/pipeline-executors.mjs).
 *
 * `pipeline_sessions` has one row per session that more than one step of a
 * pipeline uses: a spawned executor's session, a temporary `scope: run`
 * session, a decision session reused across steps or runs, the maintainer's
 * session. `role` is `default`, `segment:<key>` (a segment whose effective
 * executor settings differ from the pipeline default) or `maintainer`.
 * `run_id` and `item_key` are '' for spawned and maintainer rows and NOT NULL
 * on purpose (SQLite treats NULLs as distinct in a UNIQUE index), so one live
 * row per (pipeline, role, run, item) holds. `settings_hash` is the hash of
 * the effective executor settings the session was made with; a row whose hash
 * no longer matches is retired (`retired_at`) and the next step gets a new
 * session. `decision_only` marks a `tools: decision` session: it serves only
 * decision steps and stays so for its whole life. A retired row is kept.
 *
 * `conversations.pipeline_ref_json` is the pipeline, run and step a session
 * works for (NULL for every other session).
 *
 * `pipeline_resource_waits` has one row per step waiting for or holding a
 * relay resource (the GPU slot): queued, granted, released. The waits of a
 * (relay, resource) are served in `queued_at` order; one open wait per step
 * and resource.
 *
 * Additive and idempotent: two tables, their indexes and one column. Safe to
 * run on every boot. Rolling back needs no data change: older code ignores
 * them. To remove them by hand:
 *   DROP TABLE IF EXISTS pipeline_resource_waits;
 *   DROP TABLE IF EXISTS pipeline_sessions;
 * (the column stays; older code does not read it).
 *
 * Usage: node server/migrations/0063-pipeline-executors.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_SESSIONS_TABLE = 'pipeline_sessions';
export const PIPELINE_RESOURCE_WAITS_TABLE = 'pipeline_resource_waits';
export const PIPELINE_EXECUTOR_TABLES = Object.freeze([PIPELINE_SESSIONS_TABLE, PIPELINE_RESOURCE_WAITS_TABLE]);
export const CONVERSATION_PIPELINE_REF_COLUMN = 'pipeline_ref_json';

const CREATE = Object.freeze({
  [PIPELINE_SESSIONS_TABLE]: `
    CREATE TABLE ${PIPELINE_SESSIONS_TABLE} (
      id              TEXT PRIMARY KEY,
      pipeline_id     TEXT NOT NULL,
      role            TEXT NOT NULL CHECK (role IN ('default', 'maintainer') OR (substr(role, 1, 8) = 'segment:' AND length(role) > 8)),
      run_id          TEXT NOT NULL DEFAULT '',
      item_key        TEXT NOT NULL DEFAULT '',
      relay           TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      settings_hash   TEXT NOT NULL,
      decision_only   INTEGER NOT NULL DEFAULT 0 CHECK (decision_only IN (0, 1)),
      created_at      TEXT NOT NULL,
      retired_at      TEXT
    )`,
  [PIPELINE_RESOURCE_WAITS_TABLE]: `
    CREATE TABLE ${PIPELINE_RESOURCE_WAITS_TABLE} (
      id          TEXT PRIMARY KEY,
      relay       TEXT NOT NULL,
      resource    TEXT NOT NULL,
      step_id     TEXT NOT NULL,
      run_id      TEXT NOT NULL,
      queued_at   TEXT NOT NULL,
      granted_at  TEXT,
      released_at TEXT
    )`,
});

const INDEXES = Object.freeze([
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_sessions_live ON ${PIPELINE_SESSIONS_TABLE}(pipeline_id, role, run_id, item_key) WHERE retired_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_sessions_conv ON ${PIPELINE_SESSIONS_TABLE}(relay, conversation_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_sessions_run ON ${PIPELINE_SESSIONS_TABLE}(run_id) WHERE run_id <> '' AND retired_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_resource_waits_line ON ${PIPELINE_RESOURCE_WAITS_TABLE}(relay, resource, queued_at) WHERE released_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_resource_waits_step ON ${PIPELINE_RESOURCE_WAITS_TABLE}(step_id, resource) WHERE released_at IS NULL`,
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

/** conversations has the pipeline_ref_json column. */
export function hasConversationPipelineRef(db) {
  return db.prepare(`PRAGMA table_info(conversations)`).all().some((column) => column.name === CONVERSATION_PIPELINE_REF_COLUMN);
}

export function hasPipelineExecutors(db) {
  return PIPELINE_EXECUTOR_TABLES.every((name) => tableExists(db, name));
}

export function migratePipelineExecutors(db) {
  let tablesCreated = 0;
  let columnsAdded = 0;
  db.transaction(() => {
    for (const name of PIPELINE_EXECUTOR_TABLES) {
      if (tableExists(db, name)) continue;
      db.exec(CREATE[name]);
      tablesCreated += 1;
    }
    for (const index of INDEXES) db.exec(index);
    if (tableExists(db, 'conversations') && !hasConversationPipelineRef(db)) {
      db.exec(`ALTER TABLE conversations ADD COLUMN ${CONVERSATION_PIPELINE_REF_COLUMN} TEXT`);
      columnsAdded += 1;
    }
  })();
  return { applied: tablesCreated > 0 || columnsAdded > 0, tablesCreated, columnsAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineExecutors(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0063 on ${dbPath}`);
    console.log(result.applied ? `  pipeline executors: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0063 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
