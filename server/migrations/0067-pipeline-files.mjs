'use strict';

/**
 * Migration: the files pipeline steps hand on, their copies between relays,
 * and the pipeline columns of image bookings (S6, PIPELINES-FILES-IMAGES).
 *
 * `pipeline_files` is the registry on a run's home relay: one row per file,
 * image, 3D model, audio, video or folder a step's outputs name. A row is
 * keyed by its step, port and position (`idx`: 0 for a single ref, the index
 * in a list port). `relay` is '' for this relay and the paired relay's name
 * or id otherwise; `path` is the real path on that relay. `bytes`, `sha256`,
 * `mime`, `width`, `height`, `seconds` and `files` (a folder's count) are
 * NULL where not known. `mtime_ms` is what serving compares against to see a
 * file that changed since. `state`: `hashing` until its sha256 is known,
 * `ready`, or `gone` (changed or removed before or after it was hashed;
 * `error` says why). Files stay where the step wrote them; nothing here
 * deletes them.
 *
 * `pipeline_file_copies` is kept by the relay that runs a step needing a
 * file registered on another relay: the file's id in the home relay's
 * registry, the relay it came from, where it was copied to (inside
 * `<data>/pipelines/runs/<run>/in/`), its size and sha256 as checked, and
 * the copy's state (`copying`, `done`, `failed` with `error`). One copy per
 * run and file.
 *
 * `turn_token_usage` gets `pipeline_run_id`, `pipeline_step_id` and `images`
 * (all NULL), set only on the bookings of a pipeline's image steps, so spend
 * per run and per pipeline per day can be read. No backfill: earlier
 * bookings belong to no pipeline. When the table is not there yet (its
 * migration failed this boot) the columns wait for a later boot.
 *
 * Additive and idempotent: two tables, their indexes, three columns and one
 * index. Safe to run on every boot. Rolling back needs no data change: older
 * code ignores them. To remove them by hand:
 *   DROP TABLE IF EXISTS pipeline_file_copies;
 *   DROP TABLE IF EXISTS pipeline_files;
 *   DROP INDEX IF EXISTS idx_turn_token_usage_pipeline_run;
 * (the columns stay; older code does not read them).
 *
 * Usage: node server/migrations/0067-pipeline-files.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_FILES_TABLE = 'pipeline_files';
export const PIPELINE_FILE_COPIES_TABLE = 'pipeline_file_copies';
export const PIPELINE_FILE_TABLES = Object.freeze([PIPELINE_FILES_TABLE, PIPELINE_FILE_COPIES_TABLE]);
export const PIPELINE_FILE_KINDS = Object.freeze(['file', 'image', 'model3d', 'audio', 'video', 'folder']);
export const PIPELINE_FILE_STATES = Object.freeze(['hashing', 'ready', 'gone']);
export const PIPELINE_FILE_COPY_STATES = Object.freeze(['copying', 'done', 'failed']);
export const BOOKING_TABLE = 'turn_token_usage';
export const BOOKING_PIPELINE_COLUMNS = Object.freeze(['pipeline_run_id', 'pipeline_step_id', 'images']);
const BOOKING_COLUMN_TYPES = Object.freeze({ pipeline_run_id: 'TEXT', pipeline_step_id: 'TEXT', images: 'INTEGER' });
const BOOKING_INDEX = `CREATE INDEX IF NOT EXISTS idx_turn_token_usage_pipeline_run ON ${BOOKING_TABLE}(pipeline_run_id) WHERE pipeline_run_id IS NOT NULL`;

const inList = (values) => values.map((value) => `'${value}'`).join(', ');

const CREATE = Object.freeze({
  [PIPELINE_FILES_TABLE]: `
    CREATE TABLE ${PIPELINE_FILES_TABLE} (
      id          TEXT PRIMARY KEY,
      run_id      TEXT NOT NULL,
      step_id     TEXT NOT NULL,
      port        TEXT NOT NULL,
      idx         INTEGER NOT NULL DEFAULT 0,
      relay       TEXT NOT NULL DEFAULT '',
      path        TEXT NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN (${inList(PIPELINE_FILE_KINDS)})),
      bytes       INTEGER,
      sha256      TEXT,
      mime        TEXT,
      width       INTEGER,
      height      INTEGER,
      seconds     REAL,
      files       INTEGER,
      mtime_ms    INTEGER,
      state       TEXT NOT NULL DEFAULT 'hashing' CHECK (state IN (${inList(PIPELINE_FILE_STATES)})),
      error       TEXT,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    )`,
  [PIPELINE_FILE_COPIES_TABLE]: `
    CREATE TABLE ${PIPELINE_FILE_COPIES_TABLE} (
      id           TEXT PRIMARY KEY,
      run_id       TEXT NOT NULL,
      file_id      TEXT NOT NULL,
      source_relay TEXT NOT NULL,
      local_path   TEXT NOT NULL,
      bytes        INTEGER,
      sha256       TEXT,
      state        TEXT NOT NULL DEFAULT 'copying' CHECK (state IN (${inList(PIPELINE_FILE_COPY_STATES)})),
      error        TEXT,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    )`,
});

const INDEXES = Object.freeze([
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_files_key ON ${PIPELINE_FILES_TABLE}(step_id, port, idx)`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_files_run ON ${PIPELINE_FILES_TABLE}(run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_files_hashing ON ${PIPELINE_FILES_TABLE}(state) WHERE state = 'hashing'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_file_copies_key ON ${PIPELINE_FILE_COPIES_TABLE}(run_id, file_id)`,
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
}

export function hasPipelineFiles(db) {
  return PIPELINE_FILE_TABLES.every((name) => tableExists(db, name));
}

/** turn_token_usage has the three pipeline columns. */
export function hasBookingPipelineColumns(db) {
  if (!tableExists(db, BOOKING_TABLE)) return false;
  const present = columnsOf(db, BOOKING_TABLE);
  return BOOKING_PIPELINE_COLUMNS.every((name) => present.has(name));
}

export function migratePipelineFiles(db) {
  let tablesCreated = 0;
  let columnsAdded = 0;
  db.transaction(() => {
    for (const name of PIPELINE_FILE_TABLES) {
      if (tableExists(db, name)) continue;
      db.exec(CREATE[name]);
      tablesCreated += 1;
    }
    for (const index of INDEXES) db.exec(index);
    if (tableExists(db, BOOKING_TABLE)) {
      const present = columnsOf(db, BOOKING_TABLE);
      for (const name of BOOKING_PIPELINE_COLUMNS) {
        if (present.has(name)) continue;
        db.exec(`ALTER TABLE ${BOOKING_TABLE} ADD COLUMN ${name} ${BOOKING_COLUMN_TYPES[name]}`);
        columnsAdded += 1;
      }
      db.exec(BOOKING_INDEX);
    }
  })();
  return { applied: tablesCreated > 0 || columnsAdded > 0, tablesCreated, columnsAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineFiles(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0067 on ${dbPath}`);
    console.log(result.applied ? `  pipeline files: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0067 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
