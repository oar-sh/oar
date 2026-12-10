import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { PROJECT_STUB_FLOOR_COLUMN, SLICE_STUB_COLUMN, STUB_COUNTER_TABLE, hasPlanStubs, migrate, migratePlanStubs } from './0053-project-plan-stubs.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);

/** A database as 0052 left it: the full schema without the columns and the table. */
function before0053() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`ALTER TABLE project_slices DROP COLUMN ${SLICE_STUB_COLUMN}; ALTER TABLE projects DROP COLUMN ${PROJECT_STUB_FLOOR_COLUMN}; DROP TABLE ${STUB_COUNTER_TABLE};`);
  return db;
}

test('0053 adds the columns and the counter once; a second run changes nothing', () => {
  const db = before0053();
  assert.equal(hasPlanStubs(db), false);
  assert.deepEqual(migratePlanStubs(db), { applied: true, columnsAdded: 2, tablesCreated: 1 });
  assert.equal(hasPlanStubs(db), true);
  assert.deepEqual(migratePlanStubs(db), { applied: false, columnsAdded: 0, tablesCreated: 0 });
  assert.equal(columns(db, 'project_slices').filter((name) => name === SLICE_STUB_COLUMN).length, 1);
  assert.deepEqual(columns(db, STUB_COUNTER_TABLE), ['id', 'last']);
  // The floor is 0 for every project until the owner sets it.
  const floor = db.prepare(`PRAGMA table_info(projects)`).all().find((column) => column.name === PROJECT_STUB_FLOOR_COLUMN);
  assert.deepEqual([floor.notnull, floor.dflt_value], [1, '0']);
  // One row at most.
  db.prepare(`INSERT INTO ${STUB_COUNTER_TABLE} (id, last) VALUES (1, 3)`).run();
  assert.throws(() => db.prepare(`INSERT INTO ${STUB_COUNTER_TABLE} (id, last) VALUES (2, 4)`).run(), /CHECK/);
});

test('a half-done run (columns there, table not) is finished', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${STUB_COUNTER_TABLE}`);
  assert.deepEqual(migratePlanStubs(db), { applied: true, columnsAdded: 0, tablesCreated: 1 });
});

test('the boot schema runs it: a new database has both', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPlanStubs(db), true);
  assert.deepEqual(migratePlanStubs(db), { applied: false, columnsAdded: 0, tablesCreated: 0 });
});

test('a database without the project tables is refused (0044 runs first)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migratePlanStubs(db), /project_slices is missing/);
});

test('a database file from before upgrades in place and keeps its slices', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0053-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0053();
    db.prepare(`INSERT INTO project_slices (id, project_id, milestone_id, position, key, title, created_at, updated_at)
      VALUES ('slc_a', 'prj_a', 'mst_a', 1, 's1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, columnsAdded: 2, tablesCreated: 1 });
    assert.deepEqual(migrate(file), { applied: false, columnsAdded: 0, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    const row = after.prepare(`SELECT title, state, ${SLICE_STUB_COLUMN} AS stub FROM project_slices WHERE id = 'slc_a'`).get();
    assert.deepEqual({ ...row }, { title: 'kept', state: 'planned', stub: null });
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
