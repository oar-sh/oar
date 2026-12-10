'use strict';

/**
 * Migration: the browsers linked to this relay (docs/browser-link.md).
 *
 * `browser_links` has one row per linked Chrome extension: its id `bl_…`, a
 * label, the extension id, the SHA-256 (lowercase hex) of the key the
 * extension got when it paired, when it was made and last seen, and the
 * browser's user agent. The key itself is never stored; its hash is the
 * credential of the socket's handshake (services/browser-link-crypto.mjs),
 * so it never leaves the relay. Revoking a link deletes its row; pairing the
 * same extension again replaces it (services/browser-link-service.mjs).
 *
 * Additive and idempotent, a table and an index only. Safe to run on every
 * boot, in any order with the other migrations. Rolling back needs no data
 * change: older code ignores the table. To remove it by hand:
 *   DROP TABLE IF EXISTS browser_links;
 *
 * Usage: node server/migrations/0051-browser-links.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const BROWSER_LINKS_TABLE = 'browser_links';

export function hasBrowserLinks(db) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(BROWSER_LINKS_TABLE);
}

export function migrateBrowserLinks(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!hasBrowserLinks(db)) {
      db.exec(`
        CREATE TABLE ${BROWSER_LINKS_TABLE} (
          id           TEXT PRIMARY KEY,
          label        TEXT NOT NULL DEFAULT '',
          extension_id TEXT NOT NULL,
          key_hash     TEXT NOT NULL UNIQUE,
          created_at   TEXT NOT NULL,
          last_seen_at TEXT,
          user_agent   TEXT NOT NULL DEFAULT ''
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_browser_links_extension ON ${BROWSER_LINKS_TABLE}(extension_id)`);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateBrowserLinks(db);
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
    console.log(`Migration 0051 on ${dbPath}`);
    console.log(result.applied ? '  browser links: table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0051 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
