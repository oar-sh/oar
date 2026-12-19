'use strict';

/**
 * Migration: the group relay's mirror of the projects its groups are attached
 * to on paired relays (server/services/project-group-links.mjs).
 *
 * `project_group_links`, on the relay that holds the group: one row per
 * (home relay, project, group) that the home said it attached. `attached` is
 * 1 while the group is attached there and 0 after a detach, so an older
 * notice cannot bring the row back. `home_seq` is the home's history seq of
 * the attach or detach; a notice applies only when its seq is greater, and
 * it orders notices of the same home only. `project_key` and `project_name`
 * are the home's, clipped. `unpaired_since` is set while the home is no
 * longer a current pairing here; such rows are dropped 30 days later.
 *
 * Additive and idempotent, one table and its index only. Safe to run on
 * every boot, in any order with the other migrations. Rolling back needs no
 * data change: older code ignores the table. To remove it by hand:
 *   DROP TABLE IF EXISTS project_group_links;
 *
 * Usage: node server/migrations/0068-project-group-links.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const GROUP_LINKS_TABLE = 'project_group_links';

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasGroupLinks(db) {
  return tableExists(db, GROUP_LINKS_TABLE);
}

export function migrateGroupLinks(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!tableExists(db, GROUP_LINKS_TABLE)) {
      db.exec(`
        CREATE TABLE ${GROUP_LINKS_TABLE} (
          home_relay_id   TEXT NOT NULL,
          project_id      TEXT NOT NULL,
          group_id        TEXT NOT NULL,
          project_key     TEXT NOT NULL DEFAULT '',
          project_name    TEXT NOT NULL DEFAULT '',
          attached        INTEGER NOT NULL DEFAULT 1 CHECK (attached IN (0, 1)),
          home_seq        INTEGER NOT NULL DEFAULT 0,
          updated_at      TEXT NOT NULL,
          unpaired_since  TEXT,
          PRIMARY KEY (home_relay_id, project_id, group_id)
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_project_group_links_group ON ${GROUP_LINKS_TABLE}(group_id, attached)`);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateGroupLinks(db);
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
    console.log(`Migration 0068 on ${dbPath}`);
    console.log(result.applied ? `  project group links: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0068 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
