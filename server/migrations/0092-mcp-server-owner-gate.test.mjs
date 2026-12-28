import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { MCP_SERVERS_TABLE, migrateMcpServers } from './0082-mcp-servers.mjs';
import { hasMcpServerOwnerGate, migrateMcpServerOwnerGate, revertMcpServerOwnerGate } from './0092-mcp-server-owner-gate.mjs';
import { SCHEMA_VERSION, applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${MCP_SERVERS_TABLE})`).all().map((entry) => entry.name);

test('0092: a fresh schema has both columns; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasMcpServerOwnerGate(db), true);
  assert.ok(columns(db).includes('agent_placed'));
  assert.ok(columns(db).includes('owner_accepted_hash'));
  assert.deepEqual(migrateMcpServerOwnerGate(db), { applied: false, columnsAdded: 0 });
  assert.ok(SCHEMA_VERSION >= 92);
  db.close();
});

test('0092: existing rows read 0 and null, so no server from before waits; the revert drops both columns, twice is a no-op', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY)');
  migrateMcpServers(db);
  const before = columns(db);
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO ${MCP_SERVERS_TABLE} (name, transport, url, enabled, created_at, updated_at) VALUES ('docs', 'http', 'https://docs.example.com/mcp', 1, ?, ?)`).run(now, now);
  assert.deepEqual(migrateMcpServerOwnerGate(db), { applied: true, columnsAdded: 2 });
  assert.deepEqual(
    db.prepare(`SELECT agent_placed, owner_accepted_hash FROM ${MCP_SERVERS_TABLE}`).get(),
    { agent_placed: 0, owner_accepted_hash: null },
  );
  assert.deepEqual(revertMcpServerOwnerGate(db), { reverted: true });
  assert.equal(hasMcpServerOwnerGate(db), false);
  assert.deepEqual(columns(db), before);
  assert.equal(db.prepare(`SELECT url FROM ${MCP_SERVERS_TABLE}`).get().url, 'https://docs.example.com/mcp');
  assert.deepEqual(revertMcpServerOwnerGate(db), { reverted: false });
  db.close();
});

test('0092: without mcp_servers nothing happens', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migrateMcpServerOwnerGate(db), { applied: false, columnsAdded: 0 });
  assert.equal(hasMcpServerOwnerGate(db), false);
  db.close();
});
