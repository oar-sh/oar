'use strict';

/**
 * Migration: a pipeline's own scripts and their revisions
 * (server/repositories/pipeline-script-repository.mjs; the rules in
 * server/services/pipeline-script-service.mjs).
 *
 * `pipeline_scripts` holds one row per script of a pipeline: its id
 * (`psc_...`), the pipeline it belongs to, its name and code as they are now,
 * `version` (its newest revision number), who made it, when, and
 * `deleted_at` once it was deleted. One name per pipeline among the scripts
 * not deleted, case-insensitive.
 *
 * `pipeline_script_revisions` is a script's history, append-only like
 * `pipeline_revisions`: each write is one row with its action (`create`,
 * `update`, `rename`, `revert`, `delete`, `restore`), who, the name and the
 * whole code after it, the unified line diff from the revision before, and
 * the note.
 *
 * `pipeline_runs.scripts_json` is what a run uses: `{ <name>: { id, rev } }`,
 * taken when the run starts (NULL for a run that uses none and for every run
 * made before this migration).
 *
 * Additive and idempotent: two tables, their index and one nullable column.
 * Safe to run on every boot. Rolling back needs no data change: older code
 * ignores them (a script step then fails as a step without `command`). To
 * remove them by hand:
 *   DROP TABLE IF EXISTS pipeline_script_revisions;
 *   DROP TABLE IF EXISTS pipeline_scripts;
 *   ALTER TABLE pipeline_runs DROP COLUMN scripts_json;  -- SQLite 3.35 or newer
 *
 * Usage: node server/migrations/0076-pipeline-scripts.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_SCRIPTS_TABLE = 'pipeline_scripts';
export const PIPELINE_SCRIPT_REVISIONS_TABLE = 'pipeline_script_revisions';
export const PIPELINE_SCRIPT_TABLES = Object.freeze([PIPELINE_SCRIPTS_TABLE, PIPELINE_SCRIPT_REVISIONS_TABLE]);
export const PIPELINE_RUN_SCRIPTS_COLUMN = 'scripts_json';
export const PIPELINE_SCRIPT_REVISION_ACTIONS = Object.freeze(['create', 'update', 'rename', 'revert', 'delete', 'restore']);

const RUNS_TABLE = 'pipeline_runs';
const inList = (values) => values.map((value) => `'${value}'`).join(', ');

const CREATE = Object.freeze({
  [PIPELINE_SCRIPTS_TABLE]: `
    CREATE TABLE ${PIPELINE_SCRIPTS_TABLE} (
      id              TEXT PRIMARY KEY,
      pipeline_id     TEXT NOT NULL,
      name            TEXT NOT NULL,
      code            TEXT NOT NULL DEFAULT '',
      version         INTEGER NOT NULL DEFAULT 1,
      created_by_json TEXT,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL,
      deleted_at      TEXT
    )`,
  [PIPELINE_SCRIPT_REVISIONS_TABLE]: `
    CREATE TABLE ${PIPELINE_SCRIPT_REVISIONS_TABLE} (
      script_id  TEXT NOT NULL,
      rev        INTEGER NOT NULL,
      action     TEXT NOT NULL CHECK (action IN (${inList(PIPELINE_SCRIPT_REVISION_ACTIONS)})),
      actor_json TEXT,
      name       TEXT NOT NULL,
      code       TEXT NOT NULL,
      diff_text  TEXT NOT NULL DEFAULT '',
      note       TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (script_id, rev)
    )`,
});

const INDEXES = Object.freeze([
  // One name per pipeline among the scripts not deleted.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_scripts_name ON ${PIPELINE_SCRIPTS_TABLE}(pipeline_id, name COLLATE NOCASE) WHERE deleted_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_scripts_pipeline ON ${PIPELINE_SCRIPTS_TABLE}(pipeline_id, deleted_at)`,
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function runColumnMissing(db) {
  if (!tableExists(db, RUNS_TABLE)) return false;
  return !db.prepare(`PRAGMA table_info(${RUNS_TABLE})`).all().some((column) => column.name === PIPELINE_RUN_SCRIPTS_COLUMN);
}

export function hasPipelineScripts(db) {
  return PIPELINE_SCRIPT_TABLES.every((name) => tableExists(db, name)) && !runColumnMissing(db);
}

export function migratePipelineScripts(db) {
  let tablesCreated = 0;
  let columnsAdded = 0;
  db.transaction(() => {
    for (const name of PIPELINE_SCRIPT_TABLES) {
      if (tableExists(db, name)) continue;
      db.exec(CREATE[name]);
      tablesCreated += 1;
    }
    for (const index of INDEXES) db.exec(index);
    if (runColumnMissing(db)) {
      db.exec(`ALTER TABLE ${RUNS_TABLE} ADD COLUMN ${PIPELINE_RUN_SCRIPTS_COLUMN} TEXT`);
      columnsAdded += 1;
    }
  })();
  return { applied: tablesCreated + columnsAdded > 0, tablesCreated, columnsAdded };
}

/** The down path: drops the tables and the run column; the scripts are gone. */
export function revertPipelineScripts(db) {
  const had = PIPELINE_SCRIPT_TABLES.some((name) => tableExists(db, name));
  const column = tableExists(db, RUNS_TABLE) && !runColumnMissing(db);
  if (!had && !column) return { reverted: false };
  db.transaction(() => {
    db.exec(`DROP TABLE IF EXISTS ${PIPELINE_SCRIPT_REVISIONS_TABLE}`);
    db.exec(`DROP TABLE IF EXISTS ${PIPELINE_SCRIPTS_TABLE}`);
    if (column) db.exec(`ALTER TABLE ${RUNS_TABLE} DROP COLUMN ${PIPELINE_RUN_SCRIPTS_COLUMN}`);
  })();
  return { reverted: true };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineScripts(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0076 on ${dbPath}`);
    console.log(result.applied
      ? `  pipeline scripts: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0076 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
