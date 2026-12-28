import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  PIPELINE_ORG_PINS_TABLE,
  PIPELINE_ORG_QUICK_TABLE,
  PIPELINE_ORG_TAGS_TABLE,
  PIPELINE_OWNER_PAUSE_TABLE,
  hasPipelineOrganizer,
  migratePipelineOrganizer,
} from './0088-pipeline-organizer.mjs';
import { applySchema } from '../db-schema.mjs';

const TABLES = [PIPELINE_ORG_PINS_TABLE, PIPELINE_ORG_TAGS_TABLE, PIPELINE_ORG_QUICK_TABLE, PIPELINE_OWNER_PAUSE_TABLE];
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((entry) => entry.name);

test('0088: a fresh schema has the organizer tables; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineOrganizer(db), true);
  assert.deepEqual(columns(db, PIPELINE_ORG_PINS_TABLE), ['pipeline_id', 'position', 'pinned_at']);
  assert.deepEqual(columns(db, PIPELINE_ORG_TAGS_TABLE), ['pipeline_id', 'tag', 'added_at', 'added_by_json']);
  assert.deepEqual(columns(db, PIPELINE_ORG_QUICK_TABLE), ['id', 'pipeline_id', 'kind', 'control_key', 'position', 'added_at']);
  assert.deepEqual(columns(db, PIPELINE_OWNER_PAUSE_TABLE), ['pipeline_id', 'paused', 'epoch', 'updated_at', 'updated_by_json']);
  assert.ok(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'pipeline_org_tags_tag'`).get());
  assert.deepEqual(migratePipelineOrganizer(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0088: a database at 87 with pipelines gets the tables and keeps its rows', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO pipelines (id, key, title, text_md, model_json, problems_json, state, paused, version, home_relay_id, created_by_json, created_at, updated_at)
    VALUES ('ppl_a', 'alpha', '', 'x', '{}', '[]', 'draft', 0, 1, 'relay-a', '{}', 't', 't')`).run();
  for (const table of TABLES) db.exec(`DROP TABLE ${table}`);
  db.pragma('user_version = 87');
  assert.equal(hasPipelineOrganizer(db), false);
  assert.deepEqual(migratePipelineOrganizer(db), { applied: true, tablesCreated: 4 });
  assert.equal(hasPipelineOrganizer(db), true);
  assert.equal(db.prepare('SELECT key FROM pipelines').get().key, 'alpha');
  assert.deepEqual(migratePipelineOrganizer(db), { applied: false, tablesCreated: 0 });
  db.close();
});

test('0088: half there (one table missing) is completed', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${PIPELINE_OWNER_PAUSE_TABLE}`);
  assert.equal(hasPipelineOrganizer(db), false);
  assert.deepEqual(migratePipelineOrganizer(db), { applied: true, tablesCreated: 1 });
  assert.equal(hasPipelineOrganizer(db), true);
  db.close();
});

test('0088: a quick entry takes only the three kinds, once per pipeline, kind and key; pause is 0 or 1', () => {
  const db = new Database(':memory:');
  migratePipelineOrganizer(db);
  const add = db.prepare(`INSERT INTO ${PIPELINE_ORG_QUICK_TABLE} (id, pipeline_id, kind, control_key, position, added_at) VALUES (?, 'p1', ?, ?, 0, 't')`);
  add.run('pq_1', 'control', 'window');
  add.run('pq_2', 'pause', '');
  assert.throws(() => add.run('pq_3', 'control', 'window'), /UNIQUE/);
  assert.throws(() => add.run('pq_4', 'other', ''), /CHECK/);
  assert.throws(() => db.prepare(`INSERT INTO ${PIPELINE_OWNER_PAUSE_TABLE} (pipeline_id, paused, updated_at, updated_by_json) VALUES ('p1', 2, 't', '{}')`).run(), /CHECK/);
  db.close();
});
