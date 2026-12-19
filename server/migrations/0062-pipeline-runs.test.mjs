import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  PIPELINE_RUN_STATES,
  PIPELINE_RUN_TABLES,
  PIPELINE_RUNS_TABLE,
  PIPELINE_STEP_STATES,
  PIPELINE_STEPS_TABLE,
  SUBSCRIPTION_PIPELINE_COLUMN,
  hasPipelineRuns,
  hasSubscriptionPipelineColumn,
  migrate,
  migratePipelineRuns,
} from './0062-pipeline-runs.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN (${PIPELINE_RUN_TABLES.map(() => '?').join(', ')}) AND name NOT LIKE 'sqlite_autoindex_%'`)
  .all(...PIPELINE_RUN_TABLES).map((row) => row.name).sort();
const INDEXES = [
  'idx_pipeline_runs_dedupe', 'idx_pipeline_runs_live', 'idx_pipeline_runs_parent', 'idx_pipeline_runs_root', 'idx_pipeline_runs_seq', 'idx_pipeline_runs_state',
  'idx_pipeline_steps_conv', 'idx_pipeline_steps_key', 'idx_pipeline_steps_parent', 'idx_pipeline_steps_run',
];
const RUN_COLUMNS = [
  'id', 'pipeline_id', 'seq', 'rev', 'state', 'manual_start', 'trigger_json', 'inputs_json', 'outputs_json', 'error_json', 'hold_json', 'counters_json',
  'wait_reason', 'project_ref_json', 'parent_run_id', 'parent_step_id', 'root_run_id', 'depth', 'pins_json', 'dedupe_key',
  'created_at', 'started_at', 'ended_at', 'settled_at', 'updated_at',
];
const STEP_COLUMNS = [
  'id', 'run_id', 'segment', 'item_key', 'attempt', 'rev', 'parent_step_id', 'state', 'wait_reason', 'executor_json', 'conversation_id', 'relay',
  'inputs_json', 'outputs_json', 'error_json', 'feedback_json', 'route', 'handler_json', 'deadline_at', 'superseded_at', 'superseded_by',
  'created_at', 'started_at', 'ended_at', 'settled_at', 'updated_at',
];

/** A database from before 0062: the full schema without its tables and column. */
function before0062() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const table of [...PIPELINE_RUN_TABLES].reverse()) db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE relay_event_subscriptions DROP COLUMN ${SUBSCRIPTION_PIPELINE_COLUMN}`);
  return db;
}

function insert(db, table, row) {
  const names = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}
const AT = '2026-12-17T08:00:00.000Z';
const run = (values = {}) => ({ id: 'run_one', pipeline_id: 'ppl_one', seq: 1, rev: 1, created_at: AT, updated_at: AT, ...values });
const step = (values = {}) => ({ id: 'stp_one', run_id: 'run_one', segment: 'design', attempt: 1, rev: 1, created_at: AT, updated_at: AT, ...values });

test('0062 makes the two tables, their indexes and the subscription column once; a second run changes nothing', () => {
  const db = before0062();
  assert.equal(hasPipelineRuns(db), false);
  assert.equal(hasSubscriptionPipelineColumn(db), false);
  assert.deepEqual(migratePipelineRuns(db), { applied: true, tablesCreated: 2, columnsAdded: 1 });
  assert.equal(hasPipelineRuns(db), true);
  assert.equal(hasSubscriptionPipelineColumn(db), true);
  assert.deepEqual(columns(db, PIPELINE_RUNS_TABLE), RUN_COLUMNS);
  assert.deepEqual(columns(db, PIPELINE_STEPS_TABLE), STEP_COLUMNS);
  assert.deepEqual(indexes(db), INDEXES);
  assert.deepEqual(migratePipelineRuns(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  assert.deepEqual(indexes(db), INDEXES);
});

test('a lost table or index comes back; the rows of the other stay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_RUNS_TABLE, run());
  db.exec('DROP INDEX idx_pipeline_runs_dedupe');
  db.exec(`DROP TABLE ${PIPELINE_STEPS_TABLE}`);
  assert.deepEqual(migratePipelineRuns(db), { applied: true, tablesCreated: 1, columnsAdded: 0 });
  assert.deepEqual(indexes(db), INDEXES);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_RUNS_TABLE}`).get().n, 1);
});

test('runs: v1 defaults, state check, one seq per pipeline, dedupe unique where set', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_RUNS_TABLE, run());
  const stored = db.prepare(`SELECT * FROM ${PIPELINE_RUNS_TABLE}`).get();
  assert.deepEqual(
    {
      state: stored.state, manual: stored.manual_start, inputs: stored.inputs_json, counters: stored.counters_json,
      parent: stored.parent_run_id, parentStep: stored.parent_step_id, root: stored.root_run_id, depth: stored.depth, pins: stored.pins_json, dedupe: stored.dedupe_key,
    },
    { state: 'queued', manual: 0, inputs: '{}', counters: '{}', parent: null, parentStep: null, root: null, depth: 0, pins: null, dedupe: null },
  );
  PIPELINE_RUN_STATES.forEach((state, index) => insert(db, PIPELINE_RUNS_TABLE, run({ id: `run_${state}`, seq: index + 2, state })));
  assert.throws(() => insert(db, PIPELINE_RUNS_TABLE, run({ id: 'run_x', seq: 50, state: 'paused' })), /CHECK/);
  assert.throws(() => insert(db, PIPELINE_RUNS_TABLE, run({ id: 'run_x', seq: 50, manual_start: 2 })), /CHECK/);
  assert.throws(() => insert(db, PIPELINE_RUNS_TABLE, run({ id: 'run_x' })), /UNIQUE/);
  insert(db, PIPELINE_RUNS_TABLE, run({ id: 'run_other', pipeline_id: 'ppl_two' }));
  // Runs without a dedupe key never collide; a key is taken once per pipeline.
  insert(db, PIPELINE_RUNS_TABLE, run({ id: 'run_d1', seq: 60, dedupe_key: 'update-7' }));
  assert.throws(() => insert(db, PIPELINE_RUNS_TABLE, run({ id: 'run_d2', seq: 61, dedupe_key: 'update-7' })), /UNIQUE/);
  insert(db, PIPELINE_RUNS_TABLE, run({ id: 'run_d3', pipeline_id: 'ppl_two', seq: 61, dedupe_key: 'update-7' }));
});

test('steps: the key (run, segment, item_key, attempt) refuses a duplicate with item_key \'\'', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_STEPS_TABLE, step());
  const stored = db.prepare(`SELECT * FROM ${PIPELINE_STEPS_TABLE}`).get();
  assert.deepEqual({ itemKey: stored.item_key, state: stored.state, parent: stored.parent_step_id, superseded: stored.superseded_at }, { itemKey: '', state: 'ready', parent: null, superseded: null });
  assert.throws(() => insert(db, PIPELINE_STEPS_TABLE, step({ id: 'stp_two' })), /UNIQUE/);
  assert.throws(() => insert(db, PIPELINE_STEPS_TABLE, step({ id: 'stp_two', item_key: '' })), /UNIQUE/);
  assert.throws(() => insert(db, PIPELINE_STEPS_TABLE, step({ id: 'stp_two', item_key: null })), /NOT NULL/);
  // Every attempt records the revision it started on.
  assert.throws(() => insert(db, PIPELINE_STEPS_TABLE, step({ id: 'stp_two', attempt: 9, rev: null })), /NOT NULL/);
  insert(db, PIPELINE_STEPS_TABLE, step({ id: 'stp_two', attempt: 2 }));
  insert(db, PIPELINE_STEPS_TABLE, step({ id: 'stp_item', item_key: 'split#0', parent_step_id: 'stp_one' }));
  PIPELINE_STEP_STATES.forEach((state, index) => insert(db, PIPELINE_STEPS_TABLE, step({ id: `stp_${state}`, segment: 'other', attempt: index + 1, state })));
  assert.throws(() => insert(db, PIPELINE_STEPS_TABLE, step({ id: 'stp_x', attempt: 99, state: 'superseded' })), /CHECK/);
});

test('the file runs on its own against a database path and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0062-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0062();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 2, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0, columnsAdded: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-1'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_RUNS_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
