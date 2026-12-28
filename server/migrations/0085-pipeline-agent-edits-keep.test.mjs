import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  PIPELINE_AGENT_EDITS_TABLE,
  hasPipelineAgentEdits,
  migratePipelineAgentEdits,
  revertPipelineAgentEdits,
} from './0085-pipeline-agent-edits-keep.mjs';
import { applySchema } from '../db-schema.mjs';

const column = (db, name) => db.prepare(`PRAGMA table_info(${PIPELINE_AGENT_EDITS_TABLE})`).all().find((entry) => entry.name === name) || null;

test('0085: a fresh schema has pipeline_agent_edits; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineAgentEdits(db), true);
  assert.equal(column(db, 'pipeline_id').pk, 1);
  assert.deepEqual(migratePipelineAgentEdits(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0085: a new row has the setting off and no open card', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migratePipelineAgentEdits(db), { applied: true, tablesCreated: 1 });
  db.prepare(`INSERT INTO ${PIPELINE_AGENT_EDITS_TABLE} (pipeline_id) VALUES ('p1')`).run();
  assert.deepEqual(db.prepare(`SELECT keep, keep_at, keep_by_json, off_card_json FROM ${PIPELINE_AGENT_EDITS_TABLE}`).get(), {
    keep: 0, keep_at: null, keep_by_json: null, off_card_json: null,
  });
  db.close();
});

test('0085: the revert drops the table and leaves pipeline_agent_access alone', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.deepEqual(revertPipelineAgentEdits(db), { reverted: true });
  assert.equal(hasPipelineAgentEdits(db), false);
  assert.ok(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pipeline_agent_access'`).get());
  assert.deepEqual(revertPipelineAgentEdits(db), { reverted: false });
  db.close();
});
