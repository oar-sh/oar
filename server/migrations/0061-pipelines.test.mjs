import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  PIPELINE_GRANTS_TABLE,
  PIPELINE_REVISIONS_TABLE,
  PIPELINE_REVISION_ACTIONS,
  PIPELINE_STATES,
  PIPELINE_TABLES,
  PIPELINES_TABLE,
  hasPipelines,
  migrate,
  migratePipelines,
} from './0061-pipelines.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN (${PIPELINE_TABLES.map(() => '?').join(', ')}) AND name NOT LIKE 'sqlite_autoindex_%'`)
  .all(...PIPELINE_TABLES).map((row) => row.name).sort();
const INDEXES = ['idx_pipeline_grants_grantee', 'idx_pipelines_key'];

/** A database from before 0061: the full schema without the tables. */
function before0061() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const table of [...PIPELINE_TABLES].reverse()) db.exec(`DROP TABLE ${table}`);
  return db;
}

function insert(db, table, row) {
  const names = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}
const pipeline = (values = {}) => ({ id: 'ppl_one', key: 'demo', text_md: '---\npipeline: demo\n---\n', created_at: '2026-12-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z', ...values });
const revision = (values = {}) => ({ pipeline_id: 'ppl_one', rev: 1, text_md: 'text', created_at: '2026-12-01T08:00:00.000Z', ...values });
const grant = (values = {}) => ({ pipeline_id: 'ppl_one', conversation_id: 'conv-1', level: 'edit', created_at: '2026-12-01T08:00:00.000Z', ...values });

test('0061 makes the three tables and their indexes once; a second run changes nothing', () => {
  const db = before0061();
  assert.equal(hasPipelines(db), false);
  assert.deepEqual(migratePipelines(db), { applied: true, tablesCreated: 3 });
  assert.equal(hasPipelines(db), true);
  assert.deepEqual(columns(db, PIPELINES_TABLE), [
    'id', 'key', 'title', 'text_md', 'model_json', 'problems_json', 'problems_version', 'state', 'paused', 'version', 'home_relay_id', 'mirror_json',
    'created_by_json', 'created_at', 'updated_at', 'deleted_at',
  ]);
  assert.deepEqual(columns(db, PIPELINE_REVISIONS_TABLE), ['pipeline_id', 'rev', 'action', 'actor_json', 'text_md', 'diff_text', 'note', 'created_at']);
  assert.deepEqual(columns(db, PIPELINE_GRANTS_TABLE), ['id', 'pipeline_id', 'conversation_id', 'level', 'granted_by_json', 'created_at', 'revoked_at']);
  assert.deepEqual(indexes(db), INDEXES);
  assert.deepEqual(migratePipelines(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(indexes(db), INDEXES);
});

test('a lost table or index comes back; the rows of the others stay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINES_TABLE, pipeline());
  insert(db, PIPELINE_REVISIONS_TABLE, revision());
  db.exec('DROP INDEX idx_pipelines_key');
  db.exec(`DROP TABLE ${PIPELINE_GRANTS_TABLE}`);
  assert.equal(hasPipelines(db), false);
  assert.deepEqual(migratePipelines(db), { applied: true, tablesCreated: 1 });
  assert.deepEqual(indexes(db), INDEXES);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINES_TABLE}`).get().n, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_REVISIONS_TABLE}`).get().n, 1);
});

test('the boot schema runs it; pipelines: defaults, checks, one live pipeline per key', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelines(db), true);
  insert(db, PIPELINES_TABLE, pipeline());
  const stored = db.prepare(`SELECT * FROM ${PIPELINES_TABLE}`).get();
  assert.deepEqual(
    { title: stored.title, state: stored.state, paused: stored.paused, version: stored.version, model: stored.model_json, problems: stored.problems_json, problemsVersion: stored.problems_version, mirror: stored.mirror_json, deleted: stored.deleted_at },
    { title: '', state: 'draft', paused: 0, version: 1, model: null, problems: '[]', problemsVersion: 0, mirror: null, deleted: null },
  );
  for (const state of PIPELINE_STATES) insert(db, PIPELINES_TABLE, pipeline({ id: `ppl_${state}`, key: `key-${state}`, state }));
  assert.throws(() => insert(db, PIPELINES_TABLE, pipeline({ id: 'ppl_x', key: 'x', state: 'running' })), /CHECK/);
  assert.throws(() => insert(db, PIPELINES_TABLE, pipeline({ id: 'ppl_x', key: 'x', paused: 2 })), /CHECK/);
  assert.throws(() => insert(db, PIPELINES_TABLE, pipeline({ id: 'ppl_x', key: 'x', text_md: null })), /NOT NULL/);
  assert.throws(() => insert(db, PIPELINES_TABLE, pipeline({ key: 'other' })), /UNIQUE|PRIMARY/);
  // The key is taken once among the pipelines not deleted, whatever its case.
  assert.throws(() => insert(db, PIPELINES_TABLE, pipeline({ id: 'ppl_two' })), /UNIQUE/);
  assert.throws(() => insert(db, PIPELINES_TABLE, pipeline({ id: 'ppl_two', key: 'DEMO' })), /UNIQUE/);
  db.prepare(`UPDATE ${PIPELINES_TABLE} SET deleted_at = 'now' WHERE id = 'ppl_one'`).run();
  insert(db, PIPELINES_TABLE, pipeline({ id: 'ppl_two' }));
  insert(db, PIPELINES_TABLE, pipeline({ id: 'ppl_three', deleted_at: 'earlier' }));
});

test('revisions and grants: keys, defaults, checks', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_REVISIONS_TABLE, revision());
  const stored = db.prepare(`SELECT * FROM ${PIPELINE_REVISIONS_TABLE}`).get();
  assert.deepEqual({ action: stored.action, diff: stored.diff_text, note: stored.note, actor: stored.actor_json }, { action: 'update', diff: '', note: null, actor: null });
  PIPELINE_REVISION_ACTIONS.forEach((action, index) => insert(db, PIPELINE_REVISIONS_TABLE, revision({ rev: index + 2, action })));
  assert.throws(() => insert(db, PIPELINE_REVISIONS_TABLE, revision({ rev: 99, action: 'rename' })), /CHECK/);
  assert.throws(() => insert(db, PIPELINE_REVISIONS_TABLE, revision()), /UNIQUE|PRIMARY/);
  insert(db, PIPELINE_REVISIONS_TABLE, revision({ pipeline_id: 'ppl_two' }));
  assert.throws(() => insert(db, PIPELINE_REVISIONS_TABLE, revision({ rev: 100, text_md: null })), /NOT NULL/);

  // A grant's level is not fixed by the table; a session may hold several over time.
  insert(db, PIPELINE_GRANTS_TABLE, grant());
  insert(db, PIPELINE_GRANTS_TABLE, grant({ level: 'run', revoked_at: 'later' }));
  insert(db, PIPELINE_GRANTS_TABLE, grant({ level: 'anything-a-later-slice-names' }));
  assert.deepEqual(db.prepare(`SELECT id, revoked_at FROM ${PIPELINE_GRANTS_TABLE} ORDER BY id`).all(), [
    { id: 1, revoked_at: null }, { id: 2, revoked_at: 'later' }, { id: 3, revoked_at: null },
  ]);
  assert.throws(() => insert(db, PIPELINE_GRANTS_TABLE, grant({ level: null })), /NOT NULL/);
  assert.throws(() => insert(db, PIPELINE_GRANTS_TABLE, grant({ conversation_id: null })), /NOT NULL/);
});

test('the file runs on its own against a database path and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0061-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0061();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 3 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-1'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINES_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
