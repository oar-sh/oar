'use strict';

/**
 * Migration: a conversation's tools policy (plan S3.7, decision-only agents;
 * server/claude-worker/claude-decision-tools.mjs).
 *
 * `conversations.tools_policy` is '' for every conversation but one a
 * pipeline executor made with `tools: decision` ('decision') or
 * `tools: false` ('none'). It is set once, by the bootstrap of the
 * executor's internal create, and no route changes it: the session's tool
 * set is fixed when it is made and never widened. Its worker reads it on
 * every spawn; a compaction's successor takes it along; the step token
 * (`oart1_`) is honoured only for a conversation that has one.
 *
 * Additive and idempotent: one column. Safe to run on every boot. Older
 * code ignores the column, so after a rollback such a session runs with the
 * relay's full tool set: archive those sessions before rolling back.
 *
 * Usage: node server/migrations/0070-conversation-tools-policy.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const CONVERSATION_TOOLS_POLICY_COLUMN = 'tools_policy';
// '' : the relay's tools; 'decision': step_result alone; 'none': step_result alone, no decision footer.
export const CONVERSATION_TOOLS_POLICIES = Object.freeze(['', 'decision', 'none']);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasConversationToolsPolicy(db) {
  if (!tableExists(db, 'conversations')) return false;
  return db.prepare(`PRAGMA table_info(conversations)`).all().some((column) => column.name === CONVERSATION_TOOLS_POLICY_COLUMN);
}

export function migrateConversationToolsPolicy(db) {
  if (!tableExists(db, 'conversations') || hasConversationToolsPolicy(db)) return { applied: false, columnsAdded: 0 };
  db.exec(`ALTER TABLE conversations ADD COLUMN ${CONVERSATION_TOOLS_POLICY_COLUMN} TEXT NOT NULL DEFAULT ''`);
  return { applied: true, columnsAdded: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateConversationToolsPolicy(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0070 on ${dbPath}`);
    console.log(result.applied ? `  conversation tools policy: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0070 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
