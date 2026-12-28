import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  MCP_AGENT_CHANGES_TABLE,
  hasMcpAgentChanges,
  migrateMcpAgentChanges,
  revertMcpAgentChanges,
} from './0086-mcp-agent-changes.mjs';
import { SCHEMA_VERSION, applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${MCP_AGENT_CHANGES_TABLE})`).all().map((entry) => entry.name);

test('0086: a fresh schema has mcp_agent_changes and its index; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasMcpAgentChanges(db), true);
  assert.deepEqual(columns(db), ['id', 'at', 'kind', 'subject', 'action', 'actor_json', 'diff_json', 'dismissed_at']);
  assert.ok(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_mcp_agent_changes_open'`).get());
  assert.deepEqual(migrateMcpAgentChanges(db), { applied: false, tablesCreated: 0 });
  assert.ok(SCHEMA_VERSION >= 86);
  db.close();
});

test('0086: the revert drops the table; a second revert changes nothing', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migrateMcpAgentChanges(db), { applied: true, tablesCreated: 1 });
  assert.deepEqual(revertMcpAgentChanges(db), { reverted: true });
  assert.equal(hasMcpAgentChanges(db), false);
  assert.deepEqual(revertMcpAgentChanges(db), { reverted: false });
  db.close();
});
