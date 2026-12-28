import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { MCP_SERVERS_TABLE, hasMcpServers, hasMcpToolsColumn, migrateMcpServers } from './0082-mcp-servers.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all();
const column = (db, table, name) => columns(db, table).find((entry) => entry.name === name) || null;

test('0082: a fresh schema has mcp_servers and conversations.mcp_tools_json', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasMcpServers(db), true);
  assert.equal(hasMcpToolsColumn(db), true);
  const tools = column(db, 'conversations', 'mcp_tools_json');
  assert.deepEqual([tools?.type, tools?.notnull, tools?.dflt_value], ['TEXT', 0, null]);
  assert.deepEqual(migrateMcpServers(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  db.close();
});

test('0082: a new server row is off, not for pipelines, with the plan\'s limits', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
  migrateMcpServers(db);
  db.prepare(`INSERT INTO ${MCP_SERVERS_TABLE} (name, transport, created_at, updated_at) VALUES ('docs', 'http', 't', 't')`).run();
  const row = db.prepare(`SELECT enabled, pipelines, allow_insecure, cwd_mode, timeout_ms, max_result_bytes, tools_accepted_json FROM ${MCP_SERVERS_TABLE}`).get();
  assert.deepEqual(row, { enabled: 0, pipelines: 0, allow_insecure: 0, cwd_mode: 'session', timeout_ms: 120000, max_result_bytes: 262144, tools_accepted_json: null });
  assert.equal(column(db, MCP_SERVERS_TABLE, 'name').pk, 1);
  db.close();
});

test('0082: adds both once; existing conversations keep their rows with no allow-lists', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO conversations (id, title) VALUES ('c1', 'Docs pass');
  `);
  assert.deepEqual(migrateMcpServers(db), { applied: true, tablesCreated: 1, columnsAdded: 1 });
  assert.deepEqual(migrateMcpServers(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  assert.deepEqual(db.prepare('SELECT id, title, mcp_tools_json FROM conversations').get(), { id: 'c1', title: 'Docs pass', mcp_tools_json: null });
  db.close();
});

test('0082: a half-applied database gets the missing part only', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, mcp_tools_json TEXT)`);
  assert.deepEqual(migrateMcpServers(db), { applied: true, tablesCreated: 1, columnsAdded: 0 });
  db.close();
});

test('0082: a database without conversations is refused (the base schema runs first)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migrateMcpServers(db), /conversations is missing/);
  assert.equal(hasMcpServers(db), false);
  db.close();
});
