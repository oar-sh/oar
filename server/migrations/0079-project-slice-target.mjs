'use strict';

/**
 * Migration: a project slice's own target branch.
 *
 * `project_slices.target_branch` names the branch the slice's commit checks
 * (verified, merged, their re-checks and the drift watch) run against,
 * instead of the project's target branch (its repo line's branch). NULL means
 * the project's target, as before (services/project-slice-target.mjs).
 *
 * Additive and idempotent. Safe to run on every boot, after 0044. Rolling
 * back needs no data change: older code ignores the column and checks every
 * slice against the project's target again.
 *
 * Usage: node server/migrations/0079-project-slice-target.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const SLICE_TARGET_COLUMN = 'target_branch';

function tableExists(db, name) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
}

export function hasSliceTargetColumn(db) {
  return tableExists(db, 'project_slices')
    && db.prepare(`PRAGMA table_info(project_slices)`).all().some((column) => column.name === SLICE_TARGET_COLUMN);
}

export function migrateSliceTarget(db) {
  if (!tableExists(db, 'project_slices')) {
    throw new Error('project_slices is missing (migration 0044 has not run)');
  }
  if (hasSliceTargetColumn(db)) return { applied: false, columnsAdded: 0 };
  db.exec(`ALTER TABLE project_slices ADD COLUMN ${SLICE_TARGET_COLUMN} TEXT`);
  return { applied: true, columnsAdded: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateSliceTarget(db);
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
    console.log(`Migration 0079 on ${dbPath}`);
    console.log(result.applied
      ? `  slice target branch: columns added ${result.columnsAdded}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0079 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
