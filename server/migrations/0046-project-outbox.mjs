'use strict';

/**
 * Migration: the tracker outbox.
 *
 * `project_outbox` keeps the project updates this relay's sessions made for
 * a project on a paired relay while that relay did not answer, to be
 * delivered there in order once it does (services/project-outbox.mjs). One
 * row per update, in `seq` order per (home_relay_id, project_id):
 *
 * - home_relay_id: the instance id of the relay the project lives on;
 * - kind: `write` (an update_slice or update_project), or `recheck`;
 * - write_id: the update's write id, the same on every delivery;
 * - body_json: the update as sent (args, commit check, rights granted);
 * - maybe_sent: 1 when the update may have reached that relay already;
 * - conversation_id, lineage_root: the calling session and its lineage root;
 * - queued_at: this relay's clock; state: queued | applied | refused |
 *   expired | held; outcome_json: codes and ids only.
 *
 * Additive and idempotent: safe to run on every boot, before or after 0044
 * and 0045. Rolling back needs no data change: older code ignores the table.
 *
 * Usage: node server/migrations/0046-project-outbox.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PROJECT_OUTBOX_TABLE = 'project_outbox';
export const PROJECT_OUTBOX_STATES = Object.freeze(['queued', 'applied', 'refused', 'expired', 'held']);
export const PROJECT_OUTBOX_KINDS = Object.freeze(['write', 'recheck']);

const list = (values) => values.map((value) => `'${value}'`).join(', ');

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasProjectOutbox(db) {
  return tableExists(db, PROJECT_OUTBOX_TABLE);
}

export function migrateProjectOutbox(db) {
  const existed = hasProjectOutbox(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PROJECT_OUTBOX_TABLE} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      home_relay_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'write' CHECK (kind IN (${list(PROJECT_OUTBOX_KINDS)})),
      write_id TEXT NOT NULL UNIQUE,
      action TEXT NOT NULL,
      body_json TEXT NOT NULL,
      maybe_sent INTEGER NOT NULL DEFAULT 0,
      conversation_id TEXT NOT NULL,
      lineage_root TEXT,
      queued_at TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (${list(PROJECT_OUTBOX_STATES)})),
      outcome_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_attempt_at TEXT,
      settled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_project_outbox_queue ON ${PROJECT_OUTBOX_TABLE} (home_relay_id, project_id, state, seq);
    CREATE INDEX IF NOT EXISTS idx_project_outbox_sweep ON ${PROJECT_OUTBOX_TABLE} (state, home_relay_id);
  `);
  return { applied: !existed, tablesCreated: existed ? 0 : 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateProjectOutbox(db);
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
    console.log(`Migration 0046 on ${dbPath}`);
    console.log(result.applied ? `  project outbox: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0046 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
