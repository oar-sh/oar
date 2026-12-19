import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  PIPELINE_CONTROL_FLIPS_TABLE,
  PIPELINE_CONTROL_TABLES,
  PIPELINE_CONTROL_VALUES_TABLE,
  hasPipelineControls,
  migratePipelineControls,
} from './0072-pipeline-controls.mjs';
import { applySchema } from '../db-schema.mjs';

/** A database from before 0072: the full schema without the two tables. */
function before0072() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const name of PIPELINE_CONTROL_TABLES) db.exec(`DROP TABLE ${name}`);
  return db;
}

test('0072: a fresh schema has both tables', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineControls(db), true);
  assert.deepEqual(migratePipelineControls(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0072: creates the tables once; a second run changes nothing and keeps the values and flips', () => {
  const db = before0072();
  assert.equal(hasPipelineControls(db), false);
  assert.deepEqual(migratePipelineControls(db), { applied: true, tablesCreated: 2 });
  db.prepare(`INSERT INTO ${PIPELINE_CONTROL_VALUES_TABLE} (pipeline_id, key, value, updated_at) VALUES ('pl_1', 'window', 'on', 'now')`).run();
  db.prepare(`INSERT INTO ${PIPELINE_CONTROL_FLIPS_TABLE} (pipeline_id, key, from_value, to_value, created_at) VALUES ('pl_1', 'window', 'off', 'on', 'now')`).run();
  assert.deepEqual(migratePipelineControls(db), { applied: false, tablesCreated: 0 });
  assert.equal(db.prepare(`SELECT value FROM ${PIPELINE_CONTROL_VALUES_TABLE} WHERE pipeline_id = 'pl_1' AND key = 'window'`).get().value, 'on');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_CONTROL_FLIPS_TABLE}`).get().n, 1);
  db.close();
});

test('0072: one table missing: only that one is made, the other keeps its rows', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO ${PIPELINE_CONTROL_VALUES_TABLE} (pipeline_id, key, value, updated_at) VALUES ('pl_1', 'window', 'off', 'now')`).run();
  db.exec(`DROP TABLE ${PIPELINE_CONTROL_FLIPS_TABLE}`);
  assert.deepEqual(migratePipelineControls(db), { applied: true, tablesCreated: 1 });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_CONTROL_VALUES_TABLE}`).get().n, 1);
  assert.equal(hasPipelineControls(db), true);
  db.close();
});
