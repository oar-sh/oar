'use strict';

/**
 * Migration: the relay's chat bots (docs/plans/bot-interface.md, Telegram first).
 *
 * `bots` has one row per bot of this relay: its id, the name the owner gave
 * it, the bot's @username (from getMe), the Telegram chat it is linked to
 * (NULL until `/start CODE` linked one; every other chat is ignored), its
 * notice flags as a JSON object, the getUpdates offset of the long poll and
 * its inbound mode (`polling`, the default, or `webhook`). The bot token is
 * not here: it is in relay-secrets.json (services/owner-secret-store.mjs),
 * under the bot's id.
 *
 * `bot_session_links` links a bot to the sessions it talks to. At most one
 * link per bot is its default (`is_default = 1`, a partial unique index),
 * where a plain message goes. A link goes with its bot and with its
 * conversation (ON DELETE CASCADE).
 *
 * Additive and idempotent, two tables and their indexes only. Safe to run on
 * every boot, in any order with the other migrations. Rolling back needs no
 * data change: older code ignores the tables (and the bot entries in
 * relay-secrets.json are lost the next time an older relay rewrites that
 * file). To remove them by hand:
 *   DROP TABLE IF EXISTS bot_session_links; DROP TABLE IF EXISTS bots;
 *
 * Usage: node server/migrations/0054-bots.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const BOTS_TABLE = 'bots';
export const BOT_SESSION_LINKS_TABLE = 'bot_session_links';
export const BOT_MODES = Object.freeze(['polling', 'webhook']);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasBots(db) {
  return tableExists(db, BOTS_TABLE) && tableExists(db, BOT_SESSION_LINKS_TABLE);
}

export function migrateBots(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!tableExists(db, BOTS_TABLE)) {
      db.exec(`
        CREATE TABLE ${BOTS_TABLE} (
          id             TEXT PRIMARY KEY,
          name           TEXT NOT NULL DEFAULT '',
          username       TEXT NOT NULL DEFAULT '',
          chat_id        TEXT,
          flags_json     TEXT NOT NULL DEFAULT '{}',
          polling_offset INTEGER NOT NULL DEFAULT 0,
          mode           TEXT NOT NULL DEFAULT 'polling' CHECK (mode IN (${BOT_MODES.map((m) => `'${m}'`).join(', ')})),
          created_at     TEXT NOT NULL,
          updated_at     TEXT NOT NULL
        )
      `);
      tablesCreated += 1;
    }
    if (!tableExists(db, BOT_SESSION_LINKS_TABLE)) {
      db.exec(`
        CREATE TABLE ${BOT_SESSION_LINKS_TABLE} (
          bot_id          TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          is_default      INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
          created_at      TEXT NOT NULL,
          PRIMARY KEY (bot_id, conversation_id),
          FOREIGN KEY (bot_id) REFERENCES ${BOTS_TABLE}(id) ON DELETE CASCADE,
          FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_session_links_default ON ${BOT_SESSION_LINKS_TABLE}(bot_id) WHERE is_default = 1`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_bot_session_links_conversation ON ${BOT_SESSION_LINKS_TABLE}(conversation_id)`);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateBots(db);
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
    console.log(`Migration 0054 on ${dbPath}`);
    console.log(result.applied ? `  bots: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0054 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
