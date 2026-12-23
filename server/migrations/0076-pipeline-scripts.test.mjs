import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  PIPELINE_RUN_SCRIPTS_COLUMN,
  PIPELINE_SCRIPT_REVISIONS_TABLE,
  PIPELINE_SCRIPTS_TABLE,
  hasPipelineScripts,
  migratePipelineScripts,
  revertPipelineScripts,
} from './0076-pipeline-scripts.mjs';
import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from '../services/pipeline-service.mjs';

const TEXT = ['---', 'pipeline: demo', 'segments:', '  a: { type: script, command: [echo, hi] }', '---', ''].join('\n');
const runColumns = (db) => db.prepare('PRAGMA table_info(pipeline_runs)').all().map((column) => column.name);

test('0076: a fresh schema has the tables and the run column', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineScripts(db), true);
  assert.ok(runColumns(db).includes(PIPELINE_RUN_SCRIPTS_COLUMN));
  assert.deepEqual(migratePipelineScripts(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  db.close();
});

test('0076: on a database with pipelines and runs it adds the tables and the column once; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const service = createPipelineService({ db, selfRelayId: 'relay-a', logger: { warn() {} } });
  const made = service.create({ kind: 'person' }, { text: TEXT, state: 'active' });
  db.prepare(`INSERT INTO pipeline_runs (id, pipeline_id, seq, rev, state, created_at, updated_at)
    VALUES ('run_1', ?, 1, 1, 'succeeded', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`).run(made.pipelineId);
  // What a database before this migration looks like.
  revertPipelineScripts(db);
  assert.equal(hasPipelineScripts(db), false);
  assert.ok(!runColumns(db).includes(PIPELINE_RUN_SCRIPTS_COLUMN));

  assert.deepEqual(migratePipelineScripts(db), { applied: true, tablesCreated: 2, columnsAdded: 1 });
  assert.deepEqual(migratePipelineScripts(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  assert.equal(hasPipelineScripts(db), true);
  // The pipeline and its run are as they were; the run uses no script.
  assert.equal(service.read('demo').version, 1);
  assert.equal(service.read('demo').text, TEXT);
  assert.deepEqual(db.prepare('SELECT id, state, scripts_json FROM pipeline_runs').all(), [{ id: 'run_1', state: 'succeeded', scripts_json: null }]);

  // A script made after it, then the migration again: kept.
  service.scripts.create({ kind: 'person' }, 'demo', { name: 'a.py', code: 'print(1)\n' });
  assert.deepEqual(migratePipelineScripts(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_SCRIPTS_TABLE}`).get().n, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_SCRIPT_REVISIONS_TABLE}`).get().n, 1);
  db.close();
});

test('0076: one name per pipeline among the scripts not deleted, any case', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const insert = db.prepare(`INSERT INTO ${PIPELINE_SCRIPTS_TABLE} (id, pipeline_id, name, code, created_at, updated_at, deleted_at)
    VALUES (?, ?, ?, '', 'now', 'now', ?)`);
  insert.run('psc_1', 'ppl_1', 'room.py', null);
  assert.throws(() => insert.run('psc_2', 'ppl_1', 'ROOM.py', null), /UNIQUE/);
  insert.run('psc_3', 'ppl_2', 'room.py', null);
  insert.run('psc_4', 'ppl_1', 'Room.py', 'then');
  db.close();
});

test('0076: a revision action outside the list is refused by the table', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const insert = db.prepare(`INSERT INTO ${PIPELINE_SCRIPT_REVISIONS_TABLE} (script_id, rev, action, name, code, created_at) VALUES ('psc_1', ?, ?, 'a', '', 'now')`);
  for (const [rev, action] of ['create', 'update', 'rename', 'revert', 'delete', 'restore'].entries()) insert.run(rev + 1, action);
  assert.throws(() => insert.run(9, 'import'), /CHECK/);
  db.close();
});

test('0076: the down path drops the tables and the column', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.deepEqual(revertPipelineScripts(db), { reverted: true });
  assert.equal(hasPipelineScripts(db), false);
  assert.ok(!runColumns(db).includes(PIPELINE_RUN_SCRIPTS_COLUMN));
  assert.deepEqual(revertPipelineScripts(db), { reverted: false });
  db.close();
});
