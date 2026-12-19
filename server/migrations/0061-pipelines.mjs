'use strict';

/**
 * Migration: pipelines, their revisions and their grants
 * (server/services/pipeline-service.mjs).
 *
 * `pipelines` has one row per pipeline: its key, its file as text
 * (`text_md`, shared/pipeline-format.mjs) and as the parsed model
 * (`model_json`), `state` draft or active, `paused` (what the text's
 * run.paused says), `version` (the write version, equal to its latest
 * revision's number), the relay it lives on, who made it, and `deleted_at`
 * once it was deleted (the row stays, its key is free again).
 * `problems_json` holds the model's problems as found when the text was
 * saved (shared/pipeline-ports.mjs), so reading needs no check, and
 * `problems_version` the checks' version they were found with
 * (PIPELINE_CHECKS_VERSION); older ones are checked again when read. `mirror_json`
 * is the state of its repo mirror: the path, the hash and time of the last
 * write, and a warning when the file on disk was changed since.
 *
 * `pipeline_revisions` has one row per saved change: the revision number,
 * who made it, the whole text after it, the unified line diff from the
 * revision before, an optional note, and `action` (create, update, delete,
 * revert, import).
 *
 * `pipeline_grants` holds what a session may do with one pipeline: the
 * grantee conversation, the level, who granted it and when, and
 * `revoked_at`. The levels are not fixed here.
 *
 * Runs and steps come with a later migration.
 *
 * Additive and idempotent, three tables and their indexes only. Safe to run
 * on every boot, in any order with the other migrations. Rolling back needs
 * no data change: older code ignores the tables. To remove them by hand:
 *   DROP TABLE IF EXISTS pipeline_grants;
 *   DROP TABLE IF EXISTS pipeline_revisions;
 *   DROP TABLE IF EXISTS pipelines;
 *
 * Usage: node server/migrations/0061-pipelines.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINES_TABLE = 'pipelines';
export const PIPELINE_REVISIONS_TABLE = 'pipeline_revisions';
export const PIPELINE_GRANTS_TABLE = 'pipeline_grants';
export const PIPELINE_TABLES = Object.freeze([PIPELINES_TABLE, PIPELINE_REVISIONS_TABLE, PIPELINE_GRANTS_TABLE]);
export const PIPELINE_STATES = Object.freeze(['draft', 'active']);
export const PIPELINE_REVISION_ACTIONS = Object.freeze(['create', 'update', 'delete', 'revert', 'import']);

const inList = (values) => values.map((value) => `'${value}'`).join(', ');

const CREATE = Object.freeze({
  [PIPELINES_TABLE]: `
    CREATE TABLE ${PIPELINES_TABLE} (
      id              TEXT PRIMARY KEY,
      key             TEXT NOT NULL,
      title           TEXT NOT NULL DEFAULT '',
      text_md         TEXT NOT NULL,
      model_json      TEXT,
      problems_json   TEXT NOT NULL DEFAULT '[]',
      problems_version INTEGER NOT NULL DEFAULT 0,
      state          TEXT NOT NULL DEFAULT 'draft' CHECK (state IN (${inList(PIPELINE_STATES)})),
      paused          INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
      version         INTEGER NOT NULL DEFAULT 1,
      home_relay_id   TEXT,
      mirror_json     TEXT,
      created_by_json TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      deleted_at      TEXT
    )`,
  [PIPELINE_REVISIONS_TABLE]: `
    CREATE TABLE ${PIPELINE_REVISIONS_TABLE} (
      pipeline_id TEXT NOT NULL,
      rev         INTEGER NOT NULL,
      action      TEXT NOT NULL DEFAULT 'update' CHECK (action IN (${inList(PIPELINE_REVISION_ACTIONS)})),
      actor_json  TEXT,
      text_md     TEXT NOT NULL,
      diff_text   TEXT NOT NULL DEFAULT '',
      note        TEXT,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (pipeline_id, rev)
    )`,
  [PIPELINE_GRANTS_TABLE]: `
    CREATE TABLE ${PIPELINE_GRANTS_TABLE} (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      pipeline_id     TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      level           TEXT NOT NULL,
      granted_by_json TEXT,
      created_at      TEXT NOT NULL,
      revoked_at      TEXT
    )`,
});

const INDEXES = Object.freeze([
  // One pipeline per key among those not deleted.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipelines_key ON ${PIPELINES_TABLE}(key COLLATE NOCASE) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_grants_grantee ON ${PIPELINE_GRANTS_TABLE}(pipeline_id, conversation_id)`,
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasPipelines(db) {
  return PIPELINE_TABLES.every((name) => tableExists(db, name));
}

export function migratePipelines(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    for (const name of PIPELINE_TABLES) {
      if (tableExists(db, name)) continue;
      db.exec(CREATE[name]);
      tablesCreated += 1;
    }
    for (const index of INDEXES) db.exec(index);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelines(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    // The given path, else the database in server/data (oar.db, else the
    // name before 0.9.20); never a new one.
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0061 on ${dbPath}`);
    console.log(result.applied ? `  pipelines: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0061 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
