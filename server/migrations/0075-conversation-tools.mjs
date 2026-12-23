'use strict';

/**
 * Migration: a conversation's tool selection (shared/session-tools.mjs).
 *
 * `conversations.tools_json` holds the session's map { <key>: true|false },
 * resolved from the creator's choice and the defaults when the session is
 * made. '' is a session from before the selection: every tool on. The owner
 * changes it in the session's settings or applies the defaults to all
 * sessions; a compaction's successor takes it along.
 *
 * Additive and idempotent: one column. Safe to run on every boot. Older code
 * ignores the column, so after a rollback every session runs with every tool.
 *
 * Usage: node server/migrations/0075-conversation-tools.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const CONVERSATION_TOOLS_COLUMN = 'tools_json';

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasConversationTools(db) {
  if (!tableExists(db, 'conversations')) return false;
  return db.prepare(`PRAGMA table_info(conversations)`).all().some((column) => column.name === CONVERSATION_TOOLS_COLUMN);
}

export function migrateConversationTools(db) {
  if (!tableExists(db, 'conversations') || hasConversationTools(db)) return { applied: false, columnsAdded: 0 };
  db.exec(`ALTER TABLE conversations ADD COLUMN ${CONVERSATION_TOOLS_COLUMN} TEXT NOT NULL DEFAULT ''`);
  return { applied: true, columnsAdded: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateConversationTools(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0075 on ${dbPath}`);
    console.log(result.applied ? `  conversation tools: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0075 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
