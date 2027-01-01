import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  PROJECT_BACKFILLS_TABLE,
  hasProjectBackfills,
  migrateProjectBackfills,
  revertProjectBackfills,
} from './0094-project-backfills.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${PROJECT_BACKFILLS_TABLE})`).all().map((entry) => entry.name);

test('0094: a fresh schema has the backfill table; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasProjectBackfills(db), true);
  assert.deepEqual(columns(db), ['id', 'project_id', 'by_json', 'slices_json', 'version', 'created_at', 'updated_at']);
  assert.deepEqual(migrateProjectBackfills(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0094: one pending backfill per project; the revert drops the table, twice is a no-op', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migrateProjectBackfills(db), { applied: true, tablesCreated: 1 });
  const insert = db.prepare(`INSERT INTO ${PROJECT_BACKFILLS_TABLE} (id, project_id, by_json, slices_json, created_at, updated_at) VALUES (?, 'prj_a', '{}', '[]', 't', 't')`);
  insert.run('bfl_1');
  assert.throws(() => insert.run('bfl_2'), /UNIQUE/);
  assert.deepEqual(revertProjectBackfills(db), { reverted: true });
  assert.equal(hasProjectBackfills(db), false);
  assert.deepEqual(revertProjectBackfills(db), { reverted: false });
  db.close();
});
