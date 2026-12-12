'use strict';

/**
 * Migration: the messages the relay's bots sent (docs/plans/bot-interface.md,
 * slice 5, outbound).
 *
 * `bot_messages` has one row per Telegram message a bot sent as a notice:
 * the bot, the chat, Telegram's message_id, the session it is about, the
 * ask card it shows (NULL for a turn's reply or error) and what kind of
 * notice it is (`reply`, `ask`, `card`, `error`). A reply in Telegram to one
 * of these messages, or a button pressed on it, finds its session or card
 * here (the inbound slice). A row goes with its bot (ON DELETE CASCADE); the
 * relay drops rows older than 30 days as it writes new ones.
 *
 * Additive and idempotent, one table and its index only. Safe to run on
 * every boot, in any order with the other migrations. Rolling back needs no
 * data change: older code ignores the table. To remove it by hand:
 *   DROP TABLE IF EXISTS bot_messages;
 *
 * Usage: node server/migrations/0055-bot-messages.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { BOTS_TABLE } from './0054-bots.mjs';

export const BOT_MESSAGES_TABLE = 'bot_messages';
export const BOT_MESSAGE_KINDS = Object.freeze(['reply', 'ask', 'card', 'error']);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasBotMessages(db) {
  return tableExists(db, BOT_MESSAGES_TABLE);
}

export function migrateBotMessages(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!tableExists(db, BOT_MESSAGES_TABLE)) {
      db.exec(`
        CREATE TABLE ${BOT_MESSAGES_TABLE} (
          bot_id          TEXT NOT NULL,
          chat_id         TEXT NOT NULL,
          message_id      INTEGER NOT NULL,
          conversation_id TEXT,
          ask_id          TEXT,
          kind            TEXT NOT NULL CHECK (kind IN (${BOT_MESSAGE_KINDS.map((k) => `'${k}'`).join(', ')})),
          created_at      TEXT NOT NULL,
          PRIMARY KEY (bot_id, chat_id, message_id),
          FOREIGN KEY (bot_id) REFERENCES ${BOTS_TABLE}(id) ON DELETE CASCADE
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_bot_messages_created ON ${BOT_MESSAGES_TABLE}(created_at)`);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateBotMessages(db);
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
    console.log(`Migration 0055 on ${dbPath}`);
    console.log(result.applied ? `  bot messages: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0055 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
