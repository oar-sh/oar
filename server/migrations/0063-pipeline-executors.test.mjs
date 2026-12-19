import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  CONVERSATION_PIPELINE_REF_COLUMN,
  PIPELINE_EXECUTOR_TABLES,
  PIPELINE_RESOURCE_WAITS_TABLE,
  PIPELINE_SESSIONS_TABLE,
  hasConversationPipelineRef,
  hasPipelineExecutors,
  migrate,
  migratePipelineExecutors,
} from './0063-pipeline-executors.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN (${PIPELINE_EXECUTOR_TABLES.map(() => '?').join(', ')}) AND name NOT LIKE 'sqlite_autoindex_%'`)
  .all(...PIPELINE_EXECUTOR_TABLES).map((row) => row.name).sort();
const INDEXES = [
  'idx_pipeline_resource_waits_line', 'idx_pipeline_resource_waits_step',
  'idx_pipeline_sessions_conv', 'idx_pipeline_sessions_live', 'idx_pipeline_sessions_run',
];
const SESSION_COLUMNS = ['id', 'pipeline_id', 'role', 'run_id', 'item_key', 'relay', 'conversation_id', 'settings_hash', 'decision_only', 'created_at', 'retired_at'];
const WAIT_COLUMNS = ['id', 'relay', 'resource', 'step_id', 'run_id', 'queued_at', 'granted_at', 'released_at'];

/** A database from before 0063: the full schema without its tables and column. */
function before0063() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const table of [...PIPELINE_EXECUTOR_TABLES].reverse()) db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE conversations DROP COLUMN ${CONVERSATION_PIPELINE_REF_COLUMN}`);
  return db;
}

function insert(db, table, row) {
  const names = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}
const AT = '2026-12-18T08:00:00.000Z';
const session = (values = {}) => ({
  id: 'pss_one', pipeline_id: 'ppl_one', role: 'default', relay: 'local', conversation_id: 'conv-1', settings_hash: 'h1', created_at: AT, ...values,
});
const wait = (values = {}) => ({ id: 'prw_one', relay: 'local', resource: 'gpu', step_id: 'stp_one', run_id: 'run_one', queued_at: AT, ...values });

test('0063 makes the two tables, their indexes and the conversation column once; a second run changes nothing', () => {
  const db = before0063();
  assert.equal(hasPipelineExecutors(db), false);
  assert.equal(hasConversationPipelineRef(db), false);
  assert.deepEqual(migratePipelineExecutors(db), { applied: true, tablesCreated: 2, columnsAdded: 1 });
  assert.equal(hasPipelineExecutors(db), true);
  assert.equal(hasConversationPipelineRef(db), true);
  assert.deepEqual(columns(db, PIPELINE_SESSIONS_TABLE), SESSION_COLUMNS);
  assert.deepEqual(columns(db, PIPELINE_RESOURCE_WAITS_TABLE), WAIT_COLUMNS);
  assert.deepEqual(indexes(db), INDEXES);
  assert.deepEqual(migratePipelineExecutors(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  assert.deepEqual(indexes(db), INDEXES);
});

test('a lost table or index comes back; the rows of the other stay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_SESSIONS_TABLE, session());
  db.exec('DROP INDEX idx_pipeline_sessions_live');
  db.exec(`DROP TABLE ${PIPELINE_RESOURCE_WAITS_TABLE}`);
  assert.deepEqual(migratePipelineExecutors(db), { applied: true, tablesCreated: 1, columnsAdded: 0 });
  assert.deepEqual(indexes(db), INDEXES);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_SESSIONS_TABLE}`).get().n, 1);
});

test('sessions: defaults, the role check, one live row per (pipeline, role, run, item); a retired row frees the key', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_SESSIONS_TABLE, session());
  const stored = db.prepare(`SELECT * FROM ${PIPELINE_SESSIONS_TABLE}`).get();
  assert.deepEqual({ runId: stored.run_id, itemKey: stored.item_key, decisionOnly: stored.decision_only, retired: stored.retired_at }, { runId: '', itemKey: '', decisionOnly: 0, retired: null });
  // '' and NOT NULL, so a spawned row's key holds.
  assert.throws(() => insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_two' })), /UNIQUE/);
  assert.throws(() => insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_two', run_id: null })), /NOT NULL/);
  assert.throws(() => insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_two', item_key: null })), /NOT NULL/);
  for (const role of ['', 'segment:', 'Default', 'owner']) {
    assert.throws(() => insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_bad', role })), /CHECK/, role);
  }
  assert.throws(() => insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_bad', role: 'maintainer', decision_only: 2 })), /CHECK/);
  insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_seg', role: 'segment:triage', decision_only: 1 }));
  insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_maint', role: 'maintainer' }));
  // scope: run sessions: one per run, and inside a fan-out one per item.
  insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_r1', run_id: 'run_one' }));
  insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_r2', run_id: 'run_two' }));
  insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_r1i0', run_id: 'run_one', item_key: 'split#0' }));
  assert.throws(() => insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_r1i0b', run_id: 'run_one', item_key: 'split#0' })), /UNIQUE/);
  // Rotation and a settings change retire the row and add a fresh one.
  db.prepare(`UPDATE ${PIPELINE_SESSIONS_TABLE} SET retired_at = ? WHERE id = 'pss_one'`).run(AT);
  insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_fresh', conversation_id: 'conv-2', settings_hash: 'h2' }));
  insert(db, PIPELINE_SESSIONS_TABLE, session({ id: 'pss_other', pipeline_id: 'ppl_two' }));
});

test('resource waits: served in queued order per (relay, resource), one open wait per step and resource', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_RESOURCE_WAITS_TABLE, wait({ id: 'prw_b', step_id: 'stp_b', queued_at: '2026-12-18T08:00:02.000Z' }));
  insert(db, PIPELINE_RESOURCE_WAITS_TABLE, wait({ id: 'prw_a', step_id: 'stp_a', queued_at: '2026-12-18T08:00:01.000Z' }));
  insert(db, PIPELINE_RESOURCE_WAITS_TABLE, wait({ id: 'prw_x', step_id: 'stp_x', relay: 'other' }));
  const stored = db.prepare(`SELECT granted_at, released_at FROM ${PIPELINE_RESOURCE_WAITS_TABLE} WHERE id = 'prw_a'`).get();
  assert.deepEqual({ ...stored }, { granted_at: null, released_at: null });
  const line = db.prepare(`SELECT id FROM ${PIPELINE_RESOURCE_WAITS_TABLE} WHERE relay = ? AND resource = ? AND released_at IS NULL ORDER BY queued_at`);
  assert.deepEqual(line.all('local', 'gpu').map((row) => row.id), ['prw_a', 'prw_b']);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ${PIPELINE_RESOURCE_WAITS_TABLE} WHERE relay = 'local' AND resource = 'gpu' AND released_at IS NULL ORDER BY queued_at`).all();
  assert.ok(plan.some((row) => /idx_pipeline_resource_waits_line/.test(row.detail)), JSON.stringify(plan));
  assert.throws(() => insert(db, PIPELINE_RESOURCE_WAITS_TABLE, wait({ id: 'prw_a2', step_id: 'stp_a' })), /UNIQUE/);
  // A released wait frees the step for a later attempt at the resource.
  db.prepare(`UPDATE ${PIPELINE_RESOURCE_WAITS_TABLE} SET granted_at = ?, released_at = ? WHERE id = 'prw_a'`).run(AT, AT);
  insert(db, PIPELINE_RESOURCE_WAITS_TABLE, wait({ id: 'prw_a2', step_id: 'stp_a', queued_at: '2026-12-18T08:00:03.000Z' }));
  assert.deepEqual(line.all('local', 'gpu').map((row) => row.id), ['prw_b', 'prw_a2']);
  assert.throws(() => insert(db, PIPELINE_RESOURCE_WAITS_TABLE, wait({ id: 'prw_bad', step_id: 'stp_bad', queued_at: null })), /NOT NULL/);
});

test('conversations: pipeline_ref_json is NULL for every other session', () => {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'plain', 'now', 'now')`).run();
  assert.equal(db.prepare(`SELECT ${CONVERSATION_PIPELINE_REF_COLUMN} AS ref FROM conversations WHERE id = 'conv-1'`).get().ref, null);
});

test('the file runs on its own against a database path and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0063-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0063();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 2, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0, columnsAdded: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-1'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_SESSIONS_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
