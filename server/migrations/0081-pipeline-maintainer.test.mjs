import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  MAINTAINER_ALLOW_COLUMN,
  PIPELINE_MAINTAINER_CASES_TABLE,
  hasPipelineMaintainer,
  migrate,
  migratePipelineMaintainer,
} from './0081-pipeline-maintainer.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const AT = '2026-12-18T08:00:00.000Z';

/** A database from before this migration: the full schema without its table and column. */
function beforeMigration() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE IF EXISTS ${PIPELINE_MAINTAINER_CASES_TABLE}`);
  if (columns(db, 'pipelines').includes(MAINTAINER_ALLOW_COLUMN)) db.exec(`ALTER TABLE pipelines DROP COLUMN ${MAINTAINER_ALLOW_COLUMN}`);
  return db;
}

/** The full schema; applySchema runs this migration. */
function migrated() {
  const db = new Database(':memory:');
  applySchema(db);
  return db;
}

function insertCase(db, values = {}) {
  const row = {
    id: 'mc_one', pipeline_id: 'ppl_one', run_id: 'run_one', step_id: 'stp_one', reason: 'held', opened_at: AT, give_up_at: AT, ...values,
  };
  const names = Object.keys(row);
  return db.prepare(`INSERT INTO ${PIPELINE_MAINTAINER_CASES_TABLE} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}

test('the migration adds the cases table and the Allow column once; a second run changes nothing', () => {
  const db = beforeMigration();
  assert.equal(hasPipelineMaintainer(db), false);
  assert.deepEqual(migratePipelineMaintainer(db), { applied: true, tablesCreated: 1, columnsAdded: 1 });
  assert.equal(hasPipelineMaintainer(db), true);
  assert.deepEqual(columns(db, PIPELINE_MAINTAINER_CASES_TABLE), [
    'id', 'pipeline_id', 'run_id', 'step_id', 'reason', 'state', 'conversation_id', 'note', 'recommendation', 'opened_at', 'give_up_at', 'closed_at',
  ]);
  assert.equal(columns(db, 'pipelines').includes(MAINTAINER_ALLOW_COLUMN), true);
  assert.deepEqual(migratePipelineMaintainer(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
});

test('after the migration the Allow column is there and starts NULL', () => {
  const db = migrated();
  assert.equal(hasPipelineMaintainer(db), true);
  const column = db.prepare('PRAGMA table_info(pipelines)').all().find((row) => row.name === MAINTAINER_ALLOW_COLUMN);
  assert.equal(column.dflt_value, null);
  assert.equal(column.notnull, 0);
});

test('reason and state take the plan\'s values only; a new case is open', () => {
  const db = migrated();
  insertCase(db);
  assert.equal(db.prepare(`SELECT state FROM ${PIPELINE_MAINTAINER_CASES_TABLE} WHERE id = 'mc_one'`).get().state, 'open');
  assert.throws(() => insertCase(db, { id: 'mc_x', step_id: 'stp_x', reason: 'paused' }), /CHECK/);
  assert.throws(() => insertCase(db, { id: 'mc_y', step_id: 'stp_y', state: 'closed' }), /CHECK/);
  for (const state of ['fixed', 'gave_up', 'timed_out', 'owner']) insertCase(db, { id: `mc_${state}`, step_id: 'stp_one', state });
  for (const reason of ['stalled', 'gate']) insertCase(db, { id: `mc_${reason}`, step_id: `stp_${reason}`, reason });
});

test('one open case per step: a second open case is refused, a closed one frees the step', () => {
  const db = migrated();
  insertCase(db);
  assert.throws(() => insertCase(db, { id: 'mc_two' }), /UNIQUE/);
  // Another step of the same run is its own case.
  insertCase(db, { id: 'mc_other', step_id: 'stp_two' });
  db.prepare(`UPDATE ${PIPELINE_MAINTAINER_CASES_TABLE} SET state = 'fixed', closed_at = ? WHERE id = 'mc_one'`).run(AT);
  insertCase(db, { id: 'mc_two' });
  // Closed cases of one step do not collide with each other.
  db.prepare(`UPDATE ${PIPELINE_MAINTAINER_CASES_TABLE} SET state = 'gave_up', closed_at = ? WHERE id = 'mc_two'`).run(AT);
  insertCase(db, { id: 'mc_three' });
});

test('a database without pipelines still gets the cases table', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migratePipelineMaintainer(db), { applied: true, tablesCreated: 1, columnsAdded: 0 });
  assert.equal(hasPipelineMaintainer(db), false);
});

test('migrate(path) runs on a database file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-maintainer-migration-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = new Database(file);
    db.pragma('synchronous = OFF');
    applySchema(db);
    db.close();
    migrate(file);
    assert.equal(migrate(file).applied, false);
    const check = new Database(file);
    assert.equal(hasPipelineMaintainer(check), true);
    check.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
