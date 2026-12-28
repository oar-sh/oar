import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { PIPELINE_ORG_AGENT_CHANGES_TABLE, hasPipelineOrgAgentChanges, migratePipelineOrgAgentChanges } from './0090-pipeline-org-agent-changes.mjs';
import { PIPELINE_ORG_GROUPS_TABLE } from './0089-pipeline-org-groups.mjs';
import { SCHEMA_VERSION, applySchema } from '../db-schema.mjs';

const T = PIPELINE_ORG_AGENT_CHANGES_TABLE;
const columns = (db) => db.prepare(`PRAGMA table_info(${T})`).all().map((entry) => entry.name);

test('0090: a fresh schema has the change table; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.ok(SCHEMA_VERSION >= 90);
  assert.equal(hasPipelineOrgAgentChanges(db), true);
  assert.deepEqual(columns(db), ['id', 'at', 'actor_json', 'pipeline_id', 'group_id', 'change_json', 'undo_json', 'notice_state']);
  assert.deepEqual(migratePipelineOrgAgentChanges(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0090: a database at 89 with groups gets the table and keeps its rows; notice_state is checked', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO ${PIPELINE_ORG_GROUPS_TABLE} (id, name, position, collapsed, created_by_json, created_at, updated_at) VALUES ('pg_1', 'Assets', 0, 0, '{}', 't', 't')`).run();
  db.exec(`DROP TABLE ${T}`);
  db.pragma('user_version = 89');
  assert.equal(hasPipelineOrgAgentChanges(db), false);
  assert.deepEqual(migratePipelineOrgAgentChanges(db), { applied: true, tablesCreated: 1 });
  assert.equal(db.prepare(`SELECT name FROM ${PIPELINE_ORG_GROUPS_TABLE}`).get().name, 'Assets');
  const add = db.prepare(`INSERT INTO ${T} (id, at, actor_json, change_json, undo_json, notice_state) VALUES (?, 't', '{}', '{}', '{}', ?)`);
  add.run('pc_1', 'open');
  assert.equal(db.prepare(`SELECT notice_state FROM ${T}`).get().notice_state, 'open');
  assert.throws(() => add.run('pc_2', 'gone'), /CHECK/);
  assert.deepEqual(migratePipelineOrgAgentChanges(db), { applied: false, tablesCreated: 0 });
  db.close();
});
