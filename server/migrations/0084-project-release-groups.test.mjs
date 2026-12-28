import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { RELEASE_TABLES, hasReleaseTables, migrateReleaseGroups } from './0084-project-release-groups.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);

/** A database as 0083 left it: the full schema without the two tables. */
function before0084() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const name of RELEASE_TABLES) db.exec(`DROP TABLE ${name}`);
  return db;
}

test('0084 adds both tables once; a second run changes nothing', () => {
  const db = before0084();
  assert.equal(hasReleaseTables(db), false);
  assert.deepEqual(migrateReleaseGroups(db), { applied: true, tablesCreated: 2 });
  assert.equal(hasReleaseTables(db), true);
  assert.deepEqual(migrateReleaseGroups(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(columns(db, 'project_release_groups'), [
    'id', 'project_id', 'position', 'key', 'title', 'goal', 'state', 'version',
    'release_json', 'created_by_json', 'created_at', 'updated_at',
  ]);
  assert.deepEqual(columns(db, 'project_release_members'), [
    'project_id', 'group_id', 'kind', 'item_id', 'added_by_json', 'added_at',
  ]);
});

test('a half-applied database gets the missing table only', () => {
  const db = before0084();
  migrateReleaseGroups(db);
  db.exec(`DROP TABLE project_release_members`);
  assert.deepEqual(migrateReleaseGroups(db), { applied: true, tablesCreated: 1 });
  assert.equal(hasReleaseTables(db), true);
});

test('the boot schema runs it: a new database has the tables', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasReleaseTables(db), true);
});

test('one group per item: a second row for the same slice is refused; keys are unique per project, any case', () => {
  const db = before0084();
  migrateReleaseGroups(db);
  const group = db.prepare(`INSERT INTO project_release_groups (id, project_id, position, key, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)`);
  group.run('rel_1', 'prj_a', 1, 'v1', 'One');
  assert.throws(() => group.run('rel_2', 'prj_a', 2, 'V1', 'Two'), /UNIQUE/);
  group.run('rel_3', 'prj_b', 1, 'v1', 'Other project');
  const member = db.prepare(`INSERT INTO project_release_members (project_id, group_id, kind, item_id, added_at) VALUES (?, ?, ?, ?, 1)`);
  member.run('prj_a', 'rel_1', 'slice', 'slc_1');
  assert.throws(() => member.run('prj_a', 'rel_2', 'slice', 'slc_1'), /UNIQUE|PRIMARY/);
  member.run('prj_a', 'rel_1', 'milestone', 'slc_1');
  member.run('prj_a', null, 'slice', 'slc_2');
});

test('a database without the project tables is refused (0044 runs first)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migrateReleaseGroups(db), /projects is missing/);
});
