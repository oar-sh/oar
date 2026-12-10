'use strict';

/**
 * Migration: plan stubs in the tracker.
 *
 * `project_slices.stub_json` holds { number, question, detail, askId,
 * answer?, choice?, dismissed?, answeredAt? }: the ask card an agent filed
 * with ask { stub: true, project } (services/project-tool.mjs), its plan
 * stub number (ps-NNNN, the slice's key) and, once the owner answered or
 * dismissed the card, that answer. NULL: not a stub.
 *
 * `project_stub_counter` keeps the relay's last stub number (one row, id 1):
 * one counter per relay, for all its projects, so a number is never given
 * twice, a slice renamed or moved away included.
 *
 * `projects.stub_floor` is an owner setting (default 0): the next stub of the
 * project is numbered past it too, for numbers kept outside the tracker.
 *
 * Additive and idempotent. Safe to run on every boot, after 0044. Rolling
 * back needs no data change: older code ignores the column and the table,
 * and a project moved to an older relay arrives without its stubs' cards
 * (the slices stay, with their keys, titles and notes).
 *
 * Usage: node server/migrations/0053-project-plan-stubs.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const SLICE_STUB_COLUMN = 'stub_json';
export const STUB_COUNTER_TABLE = 'project_stub_counter';
export const PROJECT_STUB_FLOOR_COLUMN = 'stub_floor';

function tableExists(db, name) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
}

function hasColumn(db, table, name) {
  return tableExists(db, table)
    && db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === name);
}

export function hasPlanStubs(db) {
  return hasColumn(db, 'project_slices', SLICE_STUB_COLUMN)
    && hasColumn(db, 'projects', PROJECT_STUB_FLOOR_COLUMN)
    && tableExists(db, STUB_COUNTER_TABLE);
}

export function migratePlanStubs(db) {
  if (!tableExists(db, 'project_slices') || !tableExists(db, 'projects')) {
    throw new Error('project_slices is missing (migration 0044 has not run)');
  }
  if (hasPlanStubs(db)) return { applied: false, columnsAdded: 0, tablesCreated: 0 };
  let columnsAdded = 0;
  let tablesCreated = 0;
  db.transaction(() => {
    if (!hasColumn(db, 'project_slices', SLICE_STUB_COLUMN)) {
      db.exec(`ALTER TABLE project_slices ADD COLUMN ${SLICE_STUB_COLUMN} TEXT`);
      columnsAdded += 1;
    }
    if (!hasColumn(db, 'projects', PROJECT_STUB_FLOOR_COLUMN)) {
      db.exec(`ALTER TABLE projects ADD COLUMN ${PROJECT_STUB_FLOOR_COLUMN} INTEGER NOT NULL DEFAULT 0`);
      columnsAdded += 1;
    }
    if (!tableExists(db, STUB_COUNTER_TABLE)) {
      db.exec(`CREATE TABLE ${STUB_COUNTER_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), last INTEGER NOT NULL DEFAULT 0)`);
      tablesCreated += 1;
    }
  })();
  return { applied: true, columnsAdded, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePlanStubs(db);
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
    console.log(`Migration 0053 on ${dbPath}`);
    console.log(result.applied
      ? `  plan stubs: columns added ${result.columnsAdded}, tables created ${result.tablesCreated}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0053 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
