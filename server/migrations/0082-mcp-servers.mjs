'use strict';

/**
 * Migration: the relay's MCP server registry (server/services/mcp-server-registry.mjs)
 * and the per-session MCP allow-lists.
 *
 * `mcp_servers` has one row per third-party MCP server the owner added in
 * Settings → MCP servers. `name` is the key (`mcp.<name>` in the tool
 * selection, `executor.mcp` in a pipeline) and never changes. A secret is
 * named here (`{secret: NAME}` in env_json, auth_json and headers_json),
 * never stored: its value stays in `relay_secrets`. `enabled` and
 * `pipelines` start at 0.
 *
 * `conversations.mcp_tools_json` holds a session's allow-lists,
 * `{<name>: {tools: [...]}}`; NULL means none (a server without an entry
 * gets all of its accepted tools).
 *
 * Additive and idempotent: one table and one column. Safe to run on every
 * boot. Rolling back needs no data change: older code ignores both. To
 * remove them by hand:
 *   DROP TABLE IF EXISTS mcp_servers;
 *   (the column stays; older code ignores it)
 *
 * Usage: node server/migrations/0082-mcp-servers.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const MCP_SERVERS_TABLE = 'mcp_servers';
export const MCP_TOOLS_COLUMN = 'mcp_tools_json';

const CREATE = `
  CREATE TABLE ${MCP_SERVERS_TABLE} (
    name                TEXT PRIMARY KEY,
    title               TEXT,
    transport           TEXT NOT NULL,
    url                 TEXT,
    allow_insecure      INTEGER NOT NULL DEFAULT 0,
    command             TEXT,
    args_json           TEXT,
    cwd_mode            TEXT NOT NULL DEFAULT 'session',
    cwd                 TEXT,
    env_json            TEXT,
    auth_json           TEXT,
    headers_json        TEXT,
    enabled             INTEGER NOT NULL DEFAULT 0,
    pipelines           INTEGER NOT NULL DEFAULT 0,
    timeout_ms          INTEGER NOT NULL DEFAULT 120000,
    max_result_bytes    INTEGER NOT NULL DEFAULT 262144,
    package_json        TEXT,
    tools_seen_json     TEXT,
    tools_accepted_json TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
  )`;

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasMcpServers(db) {
  return tableExists(db, MCP_SERVERS_TABLE);
}

export function hasMcpToolsColumn(db) {
  if (!tableExists(db, 'conversations')) return false;
  return db.prepare(`PRAGMA table_info(conversations)`).all().some((column) => column.name === MCP_TOOLS_COLUMN);
}

export function migrateMcpServers(db) {
  if (!tableExists(db, 'conversations')) {
    throw new Error('conversations is missing (the base schema has not run)');
  }
  let tablesCreated = 0;
  let columnsAdded = 0;
  db.transaction(() => {
    if (!hasMcpServers(db)) {
      db.exec(CREATE);
      tablesCreated = 1;
    }
    if (!hasMcpToolsColumn(db)) {
      db.exec(`ALTER TABLE conversations ADD COLUMN ${MCP_TOOLS_COLUMN} TEXT`);
      columnsAdded = 1;
    }
  })();
  return { applied: tablesCreated + columnsAdded > 0, tablesCreated, columnsAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateMcpServers(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0082 on ${dbPath}`);
    console.log(result.applied ? `  mcp servers: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0082 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
