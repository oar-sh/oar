'use strict';

/**
 * Migration: the claims this relay's sessions hold on paired relays'
 * projects, and their release when the session ends
 * (server/services/project-claim-release.mjs).
 *
 * `project_claim_releases` has one row per (home relay, session): the
 * session's compaction root (the id the home records its claim under) and
 * the id it called as. `claimed` while the session lives; `release` once it
 * was archived or deleted and the home has not taken the release yet (held
 * while that relay does not answer, however long); `released` once it
 * did; `given_up` when the home refused it.
 *
 * Additive and idempotent, one table and its index only. Safe to run on
 * every boot, in any order with the other migrations. Rolling back needs no
 * data change: older code ignores the table. To remove it by hand:
 *   DROP TABLE IF EXISTS project_claim_releases;
 *
 * Usage: node server/migrations/0059-project-claim-releases.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const CLAIM_RELEASES_TABLE = 'project_claim_releases';
export const CLAIM_RELEASE_STATES = Object.freeze(['claimed', 'release', 'released', 'given_up']);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasClaimReleases(db) {
  return tableExists(db, CLAIM_RELEASES_TABLE);
}

export function migrateClaimReleases(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!tableExists(db, CLAIM_RELEASES_TABLE)) {
      db.exec(`
        CREATE TABLE ${CLAIM_RELEASES_TABLE} (
          home_relay_id   TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          called_as       TEXT,
          state           TEXT NOT NULL DEFAULT 'claimed' CHECK (state IN (${CLAIM_RELEASE_STATES.map((s) => `'${s}'`).join(', ')})),
          reason          TEXT,
          claimed_at      TEXT NOT NULL,
          release_at      TEXT,
          tries           INTEGER NOT NULL DEFAULT 0,
          last_code       TEXT,
          settled_at      TEXT,
          PRIMARY KEY (home_relay_id, conversation_id)
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_project_claim_releases_state ON ${CLAIM_RELEASES_TABLE}(state, release_at)`);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateClaimReleases(db);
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
    console.log(`Migration 0059 on ${dbPath}`);
    console.log(result.applied ? `  project claim releases: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0059 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
