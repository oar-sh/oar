import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  PIPELINE_HOOK_RUN_TOKENS_TABLE,
  hasPipelineHookRunTokens,
  migratePipelineHookRunTokens,
  revertPipelineHookRunTokens,
} from './0096-pipeline-hook-run-tokens.mjs';
import { SCHEMA_VERSION, applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${PIPELINE_HOOK_RUN_TOKENS_TABLE})`).all().map((entry) => entry.name);

test('0096: a fresh schema has the run token table; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineHookRunTokens(db), true);
  assert.deepEqual(columns(db), ['run_id', 'hook_id', 'token_sha256', 'created_at']);
  assert.deepEqual(migratePipelineHookRunTokens(db), { applied: false, tablesCreated: 0 });
  assert.ok(SCHEMA_VERSION >= 96);
  db.close();
});

test('0096: the table holds no token column, only its hash; the revert drops it, twice is a no-op', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migratePipelineHookRunTokens(db), { applied: true, tablesCreated: 1 });
  assert.equal(columns(db).some((name) => name === 'token'), false);
  assert.deepEqual(revertPipelineHookRunTokens(db), { reverted: true });
  assert.equal(hasPipelineHookRunTokens(db), false);
  assert.deepEqual(revertPipelineHookRunTokens(db), { reverted: false });
  db.close();
});
