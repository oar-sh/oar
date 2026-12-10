import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { SLICE_MERGED_COLUMN, hasSliceMergedColumn, migrate, migrateSliceMerged } from './0052-project-slice-merged.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);

/** A database as 0051 left it: the full schema without the column. */
function before0052() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`ALTER TABLE project_slices DROP COLUMN ${SLICE_MERGED_COLUMN}`);
  return db;
}

test('0052 adds the column once; a second run changes nothing', () => {
  const db = before0052();
  assert.equal(hasSliceMergedColumn(db), false);
  assert.deepEqual(migrateSliceMerged(db), { applied: true, columnsAdded: 1 });
  assert.equal(hasSliceMergedColumn(db), true);
  assert.deepEqual(migrateSliceMerged(db), { applied: false, columnsAdded: 0 });
  assert.equal(columns(db, 'project_slices').filter((name) => name === SLICE_MERGED_COLUMN).length, 1);
});

test('the boot schema runs it: a new database has the column', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasSliceMergedColumn(db), true);
  assert.deepEqual(migrateSliceMerged(db), { applied: false, columnsAdded: 0 });
});

test('a database without the project tables is refused (0044 runs first)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migrateSliceMerged(db), /project_slices is missing/);
});

test('a database file from before upgrades in place and keeps its slices', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0052-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0052();
    db.prepare(`INSERT INTO project_slices (id, project_id, milestone_id, position, key, title, created_at, updated_at)
      VALUES ('slc_a', 'prj_a', 'mst_a', 1, 's1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, columnsAdded: 0 });
    const after = new Database(file, { readonly: true });
    const row = after.prepare(`SELECT title, state, ${SLICE_MERGED_COLUMN} AS merged FROM project_slices WHERE id = 'slc_a'`).get();
    assert.deepEqual({ ...row }, { title: 'kept', state: 'planned', merged: null });
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
