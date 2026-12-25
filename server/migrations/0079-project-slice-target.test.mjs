import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { SLICE_TARGET_COLUMN, hasSliceTargetColumn, migrate, migrateSliceTarget } from './0079-project-slice-target.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);

/** A database as 0078 left it: the full schema without the column. */
function before0079() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`ALTER TABLE project_slices DROP COLUMN ${SLICE_TARGET_COLUMN}`);
  return db;
}

test('0079 adds the column once; a second run changes nothing', () => {
  const db = before0079();
  assert.equal(hasSliceTargetColumn(db), false);
  assert.deepEqual(migrateSliceTarget(db), { applied: true, columnsAdded: 1 });
  assert.equal(hasSliceTargetColumn(db), true);
  assert.deepEqual(migrateSliceTarget(db), { applied: false, columnsAdded: 0 });
  assert.equal(columns(db, 'project_slices').filter((name) => name === SLICE_TARGET_COLUMN).length, 1);
});

test('the boot schema runs it: a new database has the column', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasSliceTargetColumn(db), true);
  assert.deepEqual(migrateSliceTarget(db), { applied: false, columnsAdded: 0 });
});

test('a database without the project tables is refused (0044 runs first)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migrateSliceTarget(db), /project_slices is missing/);
});

test('a database file from before upgrades in place; its slices keep the project\'s target (NULL)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0079-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0079();
    db.prepare(`INSERT INTO project_slices (id, project_id, milestone_id, position, key, title, created_at, updated_at)
      VALUES ('slc_a', 'prj_a', 'mst_a', 1, 's1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, columnsAdded: 0 });
    const after = new Database(file, { readonly: true });
    const row = after.prepare(`SELECT title, ${SLICE_TARGET_COLUMN} AS target FROM project_slices WHERE id = 'slc_a'`).get();
    assert.deepEqual({ ...row }, { title: 'kept', target: null });
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
