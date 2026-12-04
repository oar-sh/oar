'use strict';

/**
 * Migration: the project slice a session works on.
 *
 * `conversations.project_ref_json` holds { homeRelayId, projectId, sliceId,
 * setAt, unverified? }: the instance id of the relay the project lives on,
 * the project's id and the slice's id (or null), never a pairing entry's id.
 * NULL means the session works on no project. It is set by relay_tool
 * create_session and update_session with `project`/`slice`, cleared by
 * update_session with `project: null`, and carried to a compaction's
 * successor (services/session-project-ref.mjs).
 *
 * Additive and idempotent. Safe to run on every boot, before or after 0044.
 * Rolling back needs no data change: older code ignores the column.
 *
 * Usage: node server/migrations/0045-session-project-ref.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PROJECT_REF_COLUMN = 'project_ref_json';

function tableExists(db, name) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
}

export function hasProjectRefColumn(db) {
  return tableExists(db, 'conversations')
    && db.prepare(`PRAGMA table_info(conversations)`).all().some((column) => column.name === PROJECT_REF_COLUMN);
}

export function migrateSessionProjectRef(db) {
  if (!tableExists(db, 'conversations')) {
    throw new Error('conversations is missing (the base schema has not run)');
  }
  if (hasProjectRefColumn(db)) return { applied: false, columnsAdded: 0 };
  db.exec(`ALTER TABLE conversations ADD COLUMN ${PROJECT_REF_COLUMN} TEXT`);
  return { applied: true, columnsAdded: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateSessionProjectRef(db);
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
    console.log(`Migration 0045 on ${dbPath}`);
    console.log(result.applied
      ? `  session project: columns added ${result.columnsAdded}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0045 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
