import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  PIPELINE_AGENT_ACCESS_TABLE,
  hasPipelineAgentAccess,
  migratePipelineAgentAccess,
  revertPipelineAgentAccess,
} from './0073-pipeline-agent-access.mjs';
import { applySchema } from '../db-schema.mjs';

test('0073: a fresh schema has the table', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineAgentAccess(db), true);
  assert.deepEqual(migratePipelineAgentAccess(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0073: creates the table once; a second run keeps its rows; the down path drops it', () => {
  const db = new Database(':memory:');
  applySchema(db);
  revertPipelineAgentAccess(db);
  assert.equal(hasPipelineAgentAccess(db), false);
  assert.deepEqual(migratePipelineAgentAccess(db), { applied: true, tablesCreated: 1 });
  db.prepare(`INSERT INTO ${PIPELINE_AGENT_ACCESS_TABLE} (pipeline_id, agents_may_run, updated_at) VALUES ('ppl_1', 1, 'now')`).run();
  assert.deepEqual(migratePipelineAgentAccess(db), { applied: false, tablesCreated: 0 });
  const row = db.prepare(`SELECT agents_may_run, reason, updated_by_json FROM ${PIPELINE_AGENT_ACCESS_TABLE} WHERE pipeline_id = 'ppl_1'`).get();
  assert.deepEqual(row, { agents_may_run: 1, reason: 'owner', updated_by_json: '{}' });
  assert.deepEqual(revertPipelineAgentAccess(db), { reverted: true });
  assert.equal(hasPipelineAgentAccess(db), false);
  assert.deepEqual(revertPipelineAgentAccess(db), { reverted: false });
  db.close();
});
