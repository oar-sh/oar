'use strict';

/**
 * Migration: pending backfills of projects (server/services/project-backfill.mjs).
 *
 * `project_backfills` holds one row per backfill an agent filed and the owner
 * has not answered yet: the project, the proposing session's record, the
 * slices as filed (state implemented or merged, commit, branch, note), a
 * version that grows when the same session adds to it, and the times. The
 * slices are not in project_slices until the owner confirms, so they count
 * nowhere. Confirm and Discard delete the row.
 *
 * Additive and idempotent: one table and its index. Safe to run on every
 * boot. Older code ignores the table. revertProjectBackfills drops it.
 *
 * Usage: node server/migrations/0094-project-backfills.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PROJECT_BACKFILLS_TABLE = 'project_backfills';

const CREATE = `
  CREATE TABLE ${PROJECT_BACKFILLS_TABLE} (
    id           TEXT PRIMARY KEY,
    project_id   TEXT NOT NULL,
    by_json      TEXT NOT NULL,
    slices_json  TEXT NOT NULL,
    version      INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
  )`;
const INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS idx_project_backfills_project ON ${PROJECT_BACKFILLS_TABLE}(project_id)`;

const tableExists = (db, name) => !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);

export function hasProjectBackfills(db) {
  return tableExists(db, PROJECT_BACKFILLS_TABLE);
}

export function migrateProjectBackfills(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!tableExists(db, PROJECT_BACKFILLS_TABLE)) {
      db.exec(CREATE);
      tablesCreated += 1;
    }
    db.exec(INDEX);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function revertProjectBackfills(db) {
  if (!tableExists(db, PROJECT_BACKFILLS_TABLE)) return { reverted: false };
  db.exec(`DROP TABLE ${PROJECT_BACKFILLS_TABLE}`);
  return { reverted: true };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateProjectBackfills(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0094 on ${dbPath}`);
    console.log(result.applied ? '  project backfills: table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0094 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
