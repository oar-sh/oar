'use strict';

/**
 * Migration: an MCP server an agent placed waits for the owner
 * (server/services/mcp-server-owner-gate.mjs).
 *
 * - `mcp_servers.agent_placed`: 1 when an agent added the server, or pointed
 *   it somewhere else or at other owner secrets; 0 for every row from before
 *   this migration and every server only the owner set up.
 * - `mcp_servers.owner_accepted_hash`: the place and owner secrets the owner
 *   accepted for it (a hex SHA-256), or NULL: none yet.
 *
 * Additive and idempotent: two columns. Safe to run on every boot. Older code
 * ignores them. revertMcpServerOwnerGate drops both.
 *
 * Usage: node server/migrations/0092-mcp-server-owner-gate.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { MCP_SERVERS_TABLE, hasMcpServers } from './0082-mcp-servers.mjs';

export const MCP_AGENT_PLACED_COLUMN = 'agent_placed';
export const MCP_OWNER_ACCEPTED_COLUMN = 'owner_accepted_hash';

const columnNames = (db) => db.prepare(`PRAGMA table_info(${MCP_SERVERS_TABLE})`).all().map((column) => column.name);

export function hasMcpServerOwnerGate(db) {
  if (!hasMcpServers(db)) return false;
  const names = columnNames(db);
  return names.includes(MCP_AGENT_PLACED_COLUMN) && names.includes(MCP_OWNER_ACCEPTED_COLUMN);
}

export function migrateMcpServerOwnerGate(db) {
  if (!hasMcpServers(db)) return { applied: false, columnsAdded: 0 };
  const names = columnNames(db);
  let columnsAdded = 0;
  db.transaction(() => {
    if (!names.includes(MCP_AGENT_PLACED_COLUMN)) {
      db.exec(`ALTER TABLE ${MCP_SERVERS_TABLE} ADD COLUMN ${MCP_AGENT_PLACED_COLUMN} INTEGER NOT NULL DEFAULT 0`);
      columnsAdded += 1;
    }
    if (!names.includes(MCP_OWNER_ACCEPTED_COLUMN)) {
      db.exec(`ALTER TABLE ${MCP_SERVERS_TABLE} ADD COLUMN ${MCP_OWNER_ACCEPTED_COLUMN} TEXT`);
      columnsAdded += 1;
    }
  })();
  return { applied: columnsAdded > 0, columnsAdded };
}

export function revertMcpServerOwnerGate(db) {
  if (!hasMcpServers(db)) return { reverted: false };
  const names = columnNames(db);
  let reverted = false;
  for (const column of [MCP_OWNER_ACCEPTED_COLUMN, MCP_AGENT_PLACED_COLUMN]) {
    if (!names.includes(column)) continue;
    db.exec(`ALTER TABLE ${MCP_SERVERS_TABLE} DROP COLUMN ${column}`);
    reverted = true;
  }
  return { reverted };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateMcpServerOwnerGate(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0092 on ${dbPath}`);
    console.log(result.applied ? `  MCP server owner gate: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0092 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
