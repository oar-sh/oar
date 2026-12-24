'use strict';

/**
 * Migration: who decides what a linked session sends to Telegram, and which
 * prompts came from Telegram.
 *
 * `bot_session_links.mode` (TEXT, default `all`) is the owner's choice per
 * link (Settings → Bots, the session's bot menu): `all` sends every final
 * reply, ask card and error of the session, as before; `agent` sends the
 * reply of a turn the user started from Telegram, urgent cards, and the rest
 * by the bot's flags (services/telegram-bot-outbound.mjs). Every existing
 * link keeps `all`.
 *
 * `messages.via` (nullable TEXT) is the channel a user message was passed on
 * from (`telegram`, remote-relay-inbound.mjs REMOTE_RELAY_LOOPBACK_VIA); NULL
 * for every other message and for every message stored before this
 * migration.
 *
 * Additive and idempotent: two columns, no backfill. Safe to run on every
 * boot. Older code ignores both: every link then sends everything again.
 *
 * Usage: node server/migrations/0078-bot-link-mode.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { BOT_SESSION_LINKS_TABLE } from './0054-bots.mjs';

export const BOT_LINK_MODES = Object.freeze(['all', 'agent']);
export const BOT_LINK_MODE_DEFAULT = 'all';
export const BOT_LINK_MODE_COLUMN = 'mode';
export const MESSAGE_VIA_COLUMN = 'via';

const COLUMNS = Object.freeze([
  {
    table: BOT_SESSION_LINKS_TABLE,
    name: BOT_LINK_MODE_COLUMN,
    ddl: `${BOT_LINK_MODE_COLUMN} TEXT NOT NULL DEFAULT '${BOT_LINK_MODE_DEFAULT}' CHECK (${BOT_LINK_MODE_COLUMN} IN (${BOT_LINK_MODES.map((mode) => `'${mode}'`).join(', ')}))`,
  },
  { table: 'messages', name: MESSAGE_VIA_COLUMN, ddl: `${MESSAGE_VIA_COLUMN} TEXT` },
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

function columnsOf(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
}

/** Whether the links have their mode. */
export function hasBotLinkMode(db) {
  return tableExists(db, BOT_SESSION_LINKS_TABLE) && columnsOf(db, BOT_SESSION_LINKS_TABLE).has(BOT_LINK_MODE_COLUMN);
}

/** Whether messages keep the channel they came from. */
export function hasMessageVia(db) {
  return tableExists(db, 'messages') && columnsOf(db, 'messages').has(MESSAGE_VIA_COLUMN);
}

export function migrateBotLinkMode(db) {
  let columnsAdded = 0;
  for (const column of COLUMNS) {
    if (!tableExists(db, column.table) || columnsOf(db, column.table).has(column.name)) continue;
    db.exec(`ALTER TABLE ${column.table} ADD COLUMN ${column.ddl}`);
    columnsAdded += 1;
  }
  return { applied: columnsAdded > 0, columnsAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateBotLinkMode(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0078 on ${dbPath}`);
    console.log(result.applied ? `  bot link mode: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0078 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
