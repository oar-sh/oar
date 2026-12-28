import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { PIPELINE_ORG_GROUPS_TABLE, PIPELINE_ORG_MEMBERS_TABLE, hasPipelineOrgGroups, migratePipelineOrgGroups } from './0089-pipeline-org-groups.mjs';
import { PIPELINE_ORG_PINS_TABLE } from './0088-pipeline-organizer.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((entry) => entry.name);

test('0089: a fresh schema has the group tables; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineOrgGroups(db), true);
  assert.deepEqual(columns(db, PIPELINE_ORG_GROUPS_TABLE), ['id', 'name', 'parent_id', 'position', 'collapsed', 'created_by_json', 'created_at', 'updated_at']);
  assert.deepEqual(columns(db, PIPELINE_ORG_MEMBERS_TABLE), ['pipeline_id', 'group_id', 'position']);
  assert.deepEqual(migratePipelineOrgGroups(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0089: a database at 88 with organizer rows gets the tables and keeps its rows', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO ${PIPELINE_ORG_PINS_TABLE} (pipeline_id, position, pinned_at) VALUES ('ppl_a', 0, 't')`).run();
  db.exec(`DROP TABLE ${PIPELINE_ORG_GROUPS_TABLE}; DROP TABLE ${PIPELINE_ORG_MEMBERS_TABLE};`);
  db.pragma('user_version = 88');
  assert.equal(hasPipelineOrgGroups(db), false);
  assert.deepEqual(migratePipelineOrgGroups(db), { applied: true, tablesCreated: 2 });
  assert.equal(hasPipelineOrgGroups(db), true);
  assert.equal(db.prepare(`SELECT pipeline_id FROM ${PIPELINE_ORG_PINS_TABLE}`).get().pipeline_id, 'ppl_a');
  assert.deepEqual(migratePipelineOrgGroups(db), { applied: false, tablesCreated: 0 });
  assert.throws(() => db.prepare(`INSERT INTO ${PIPELINE_ORG_GROUPS_TABLE} (id, name, position, collapsed, created_by_json, created_at, updated_at) VALUES ('pg_1', 'a', 0, 2, '{}', 't', 't')`).run(), /CHECK/);
  db.close();
});
