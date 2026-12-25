'use strict';

/**
 * Migration: a conversation that is kept awake.
 *
 * `keep_awake` is 1 when the relay's idle stop ("Stop idle session workers
 * after", Settings) must never stop the session's worker. NULL or 0 means the
 * idle stop may. The owner sets it in the 🧠 model settings, an agent with
 * relay_tool update_session `keepAwake`.
 *
 * Additive and idempotent. Safe to run on every boot. Rolling back needs no
 * data change: older code ignores the column, and has no idle stop.
 *
 * Usage: node server/migrations/0080-conversation-keep-awake.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

function tableExists(db, name) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
}

export function migrateConversationKeepAwake(db) {
  if (!tableExists(db, 'conversations')) {
    throw new Error('conversations is missing (the base schema has not run)');
  }
  const present = new Set(db.prepare(`PRAGMA table_info(conversations)`).all().map((column) => column.name));
  if (present.has('keep_awake')) return { applied: false, columnsAdded: 0 };
  db.exec(`ALTER TABLE conversations ADD COLUMN keep_awake INTEGER`);
  return { applied: true, columnsAdded: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateConversationKeepAwake(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0080 on ${dbPath}`);
    console.log(result.applied ? `  keep awake: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0080 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
