'use strict';

/**
 * Migration: the merged mark of a project slice.
 *
 * `project_slices.merged_json` holds { commit, branch, at, by, check }: the
 * commit that is on the project's target branch, that branch, when and by
 * whom the mark was set (an agent or the owner with update_slice merged, or
 * the relay itself when the verified commit's check answered ok), and the
 * commit check that proved it ({ result: ok or pending, reason?, ref?,
 * checkedAt, relayId }). NULL means no mark. It is a mark, not a state:
 * verified stays the end state (services/project-service.mjs markMerged).
 *
 * Additive and idempotent. Safe to run on every boot, after 0044. Rolling
 * back needs no data change: older code ignores the column, and a project
 * moved to an older relay arrives without its marks.
 *
 * Usage: node server/migrations/0052-project-slice-merged.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const SLICE_MERGED_COLUMN = 'merged_json';

function tableExists(db, name) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
}

export function hasSliceMergedColumn(db) {
  return tableExists(db, 'project_slices')
    && db.prepare(`PRAGMA table_info(project_slices)`).all().some((column) => column.name === SLICE_MERGED_COLUMN);
}

export function migrateSliceMerged(db) {
  if (!tableExists(db, 'project_slices')) {
    throw new Error('project_slices is missing (migration 0044 has not run)');
  }
  if (hasSliceMergedColumn(db)) return { applied: false, columnsAdded: 0 };
  db.exec(`ALTER TABLE project_slices ADD COLUMN ${SLICE_MERGED_COLUMN} TEXT`);
  return { applied: true, columnsAdded: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateSliceMerged(db);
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
    console.log(`Migration 0052 on ${dbPath}`);
    console.log(result.applied
      ? `  slice merged mark: columns added ${result.columnsAdded}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0052 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
