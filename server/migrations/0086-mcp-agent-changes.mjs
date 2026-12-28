'use strict';

/**
 * Migration: the Inbox notices of agent changes to MCP servers, their tool
 * sets and their secrets (server/services/mcp-agent-changes.mjs, read by
 * mcp-agent-change-card.mjs). One row per change an agent made through
 * relay_tool:
 * - `kind`: server, tools or secret; `subject`: the server's or secret's name;
 * - `action`: create, update, delete, accept, enable, disable, pipelines_on,
 *   pipelines_off, store or replace;
 * - `actor_json`: the session (id, title) and relay that made it;
 * - `diff_json`: the fields changed, old and new. Never a secret value:
 *   a secret shows as { secret: NAME };
 * - `dismissed_at`: when the owner dismissed it in the Inbox, or NULL.
 *
 * Additive and idempotent: one table and its index. Safe to run on every
 * boot. Rolling back needs no data change: older code ignores the table.
 * To remove it by hand:
 *   DROP TABLE IF EXISTS mcp_agent_changes;
 *
 * Usage: node server/migrations/0086-mcp-agent-changes.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const MCP_AGENT_CHANGES_TABLE = 'mcp_agent_changes';

export function hasMcpAgentChanges(db) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(MCP_AGENT_CHANGES_TABLE);
}

export function migrateMcpAgentChanges(db) {
  if (hasMcpAgentChanges(db)) return { applied: false, tablesCreated: 0 };
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${MCP_AGENT_CHANGES_TABLE} (
      id TEXT PRIMARY KEY,
      at TEXT NOT NULL,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      action TEXT NOT NULL,
      actor_json TEXT,
      diff_json TEXT,
      dismissed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_agent_changes_open ON ${MCP_AGENT_CHANGES_TABLE} (dismissed_at, at);
  `);
  return { applied: true, tablesCreated: 1 };
}

/** The down path: drops the table and its index; the notices are gone. */
export function revertMcpAgentChanges(db) {
  if (!hasMcpAgentChanges(db)) return { reverted: false };
  db.exec(`DROP TABLE IF EXISTS ${MCP_AGENT_CHANGES_TABLE}`);
  return { reverted: true };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateMcpAgentChanges(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0086 on ${dbPath}`);
    console.log(result.applied ? '  mcp agent changes: table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0086 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
