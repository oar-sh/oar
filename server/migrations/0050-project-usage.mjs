'use strict';

/**
 * Migration: the tokens and cost of the turns this relay's sessions ran while
 * they worked on a project, and the last usage each paired relay answered for
 * a project of this relay.
 *
 * `project_usage_turns` has one row per turn row (`turn_token_usage`,
 * migration 0036: turn, run and model) that was first booked while its
 * session's project_ref_json (migration 0045) named a project. The row
 * copies the ref of that moment (home relay, project, slice) and the turn
 * row's provider, billing, time and relay-local day; its counts follow the
 * turn row's as later reports raise them. services/token-usage-service.mjs
 * books it in the same transaction as the turn row
 * (services/project-usage.mjs). The row stays when its turn row goes (a
 * deleted chat): the project spent it. No conversation id: no read needs one.
 *
 * `project_usage_peers` keeps a paired relay's last usage answer for a
 * project of this relay, written when a page gathers the paired relays'
 * parts, so a relay that sleeps shows its last known values and their time
 * after a restart too.
 *
 * Nothing is copied from before: an older turn row does not say which slice
 * its session carried then. Additive and idempotent, tables and indexes
 * only. Safe to run on every boot, in any order with the other migrations.
 * Rolling back needs no data change: older code ignores the tables. To
 * remove them by hand:
 *   DROP TABLE IF EXISTS project_usage_turns;
 *   DROP TABLE IF EXISTS project_usage_peers;
 *
 * Usage: node server/migrations/0050-project-usage.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PROJECT_USAGE_TURNS_TABLE = 'project_usage_turns';
export const PROJECT_USAGE_PEERS_TABLE = 'project_usage_peers';

function present(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasProjectUsage(db) {
  return present(db, PROJECT_USAGE_TURNS_TABLE) && present(db, PROJECT_USAGE_PEERS_TABLE);
}

export function migrateProjectUsage(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!present(db, PROJECT_USAGE_TURNS_TABLE)) {
      db.exec(`
        CREATE TABLE ${PROJECT_USAGE_TURNS_TABLE} (
          turn_id            TEXT NOT NULL,
          run_id             TEXT NOT NULL DEFAULT '',
          model              TEXT NOT NULL,
          home_relay_id      TEXT NOT NULL,
          project_id         TEXT NOT NULL,
          slice_id           TEXT,
          provider           TEXT NOT NULL DEFAULT '',
          billing            TEXT NOT NULL DEFAULT '',
          at                 TEXT NOT NULL,
          day                TEXT NOT NULL,
          input_tokens       INTEGER,
          output_tokens      INTEGER,
          cache_write_tokens INTEGER,
          cache_read_tokens  INTEGER,
          cost_usd           REAL,
          cost_source        TEXT,
          cost_unknown       INTEGER NOT NULL DEFAULT 0,
          filed_at           TEXT NOT NULL,
          PRIMARY KEY (turn_id, run_id, model)
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_project_usage_turns_project ON ${PROJECT_USAGE_TURNS_TABLE}(home_relay_id, project_id)`);
    if (!present(db, PROJECT_USAGE_PEERS_TABLE)) {
      db.exec(`
        CREATE TABLE ${PROJECT_USAGE_PEERS_TABLE} (
          project_id TEXT NOT NULL,
          relay_id   TEXT NOT NULL,
          at         TEXT NOT NULL,
          usage_json TEXT NOT NULL,
          PRIMARY KEY (project_id, relay_id)
        )
      `);
      tablesCreated += 1;
    }
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateProjectUsage(db);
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
    console.log(`Migration 0050 on ${dbPath}`);
    console.log(result.applied ? `  project usage: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0050 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
