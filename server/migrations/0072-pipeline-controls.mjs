'use strict';

/**
 * Migration: the values of the pipelines' controls and the log of their
 * flips (shared/pipeline-controls.mjs; the store in server/services/pipeline-service.mjs).
 *
 * `pipeline_control_values` holds one row per pipeline and control key that
 * was ever set: its value as text (`on`, `off`), when and by whom. A control
 * without a row has the default its pipeline's file declares. A row whose key
 * the file no longer declares is removed when the file is saved, so a
 * renamed control starts at its default.
 *
 * `pipeline_control_flips` is the history of the sets: who set which key from
 * what to what, and when. The pipeline's history shows these entries among
 * its revisions; they are no revisions of the text.
 *
 * Additive and idempotent: two tables and an index. Safe to run on every
 * boot. Rolling back needs no data change: older code ignores them. To remove
 * them by hand:
 *   DROP TABLE IF EXISTS pipeline_control_flips;
 *   DROP TABLE IF EXISTS pipeline_control_values;
 *
 * Usage: node server/migrations/0072-pipeline-controls.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_CONTROL_VALUES_TABLE = 'pipeline_control_values';
export const PIPELINE_CONTROL_FLIPS_TABLE = 'pipeline_control_flips';
export const PIPELINE_CONTROL_TABLES = Object.freeze([PIPELINE_CONTROL_VALUES_TABLE, PIPELINE_CONTROL_FLIPS_TABLE]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasPipelineControls(db) {
  return PIPELINE_CONTROL_TABLES.every((name) => tableExists(db, name));
}

export function migratePipelineControls(db) {
  if (hasPipelineControls(db)) return { applied: false, tablesCreated: 0 };
  const before = PIPELINE_CONTROL_TABLES.filter((name) => tableExists(db, name)).length;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PIPELINE_CONTROL_VALUES_TABLE} (
      pipeline_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (pipeline_id, key)
    );
    CREATE TABLE IF NOT EXISTS ${PIPELINE_CONTROL_FLIPS_TABLE} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pipeline_id TEXT NOT NULL,
      key TEXT NOT NULL,
      from_value TEXT NOT NULL,
      to_value TEXT NOT NULL,
      actor_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pipeline_control_flips_pipeline ON ${PIPELINE_CONTROL_FLIPS_TABLE}(pipeline_id, created_at);
  `);
  return { applied: true, tablesCreated: PIPELINE_CONTROL_TABLES.length - before };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineControls(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0072 on ${dbPath}`);
    console.log(result.applied ? `  pipeline controls: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0072 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
