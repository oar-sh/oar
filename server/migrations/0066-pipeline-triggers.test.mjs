import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  PIPELINE_HOOKS_TABLE,
  PIPELINE_TRIGGER_COUNTS_TABLE,
  SCHEDULE_PIPELINE_COLUMNS,
  hasPipelineHooks,
  hasSchedulePipelineColumns,
  migrate,
  migratePipelineTriggers,
} from './0066-pipeline-triggers.mjs';
import { relaySchedulesTableProblem } from './0022-relay-schedules.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const AT = '2026-12-18T08:00:00.000Z';

/** A database from before 0066: the full schema without its tables and columns. */
function before0066() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${PIPELINE_HOOKS_TABLE}`);
  db.exec(`DROP TABLE ${PIPELINE_TRIGGER_COUNTS_TABLE}`);
  db.exec('DROP INDEX IF EXISTS idx_relay_schedules_pipeline_entry');
  db.exec('DROP INDEX IF EXISTS idx_relay_schedules_pipeline');
  for (const [name] of [...SCHEDULE_PIPELINE_COLUMNS].reverse()) db.exec(`ALTER TABLE relay_schedules DROP COLUMN ${name}`);
  return db;
}

function insertSchedule(db, values = {}) {
  const row = {
    id: 'sch_one', conversation_id: 'conv-a', created_by_conversation_id: 'conv-a', text: 'hello', every_minutes: 5, once: 0,
    next_fire_at: AT, created_at: AT, ...values,
  };
  const names = Object.keys(row);
  return db.prepare(`INSERT INTO relay_schedules (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}

test('0066 adds the hooks and counts tables and the schedule target columns once; a second run changes nothing', () => {
  const db = before0066();
  insertSchedule(db);
  assert.equal(hasPipelineHooks(db), false);
  assert.equal(hasSchedulePipelineColumns(db), false);
  const first = migratePipelineTriggers(db);
  assert.deepEqual(first, { applied: true, tablesCreated: 2, columnsAdded: 4 });
  assert.equal(hasPipelineHooks(db), true);
  assert.equal(hasSchedulePipelineColumns(db), true);
  assert.deepEqual(columns(db, PIPELINE_HOOKS_TABLE), ['id', 'pipeline_id', 'name', 'secret_sha256', 'created_at', 'rotated_at', 'last_used_at', 'deleted_at']);
  assert.deepEqual(columns(db, PIPELINE_TRIGGER_COUNTS_TABLE), ['pipeline_id', 'trigger_key', 'ignored_count', 'last_ignored_at']);
  // A schedule an agent set before 0066 is a conversation schedule.
  assert.equal(db.prepare('SELECT target_kind FROM relay_schedules WHERE id = ?').get('sch_one').target_kind, 'conversation');
  // 0022's own check still passes.
  assert.equal(relaySchedulesTableProblem(db), '');
  assert.deepEqual(migratePipelineTriggers(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
});

test('the full schema has 0066 applied', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasPipelineHooks(db), true);
  assert.equal(hasSchedulePipelineColumns(db), true);
});

test('target_kind takes conversation or pipeline only', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insertSchedule(db, { id: 'sch_p', conversation_id: '', created_by_conversation_id: '', target_kind: 'pipeline', pipeline_id: 'ppl_one', trigger_key: 'nightly' });
  assert.throws(() => insertSchedule(db, { id: 'sch_x', target_kind: 'mail' }), /CHECK/);
});

test('one live schedule row per pipeline entry; an ended row frees the key', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const pipelineRow = (id) => ({ id, conversation_id: '', created_by_conversation_id: '', target_kind: 'pipeline', pipeline_id: 'ppl_one', trigger_key: 'nightly' });
  insertSchedule(db, pipelineRow('sch_1'));
  assert.throws(() => insertSchedule(db, pipelineRow('sch_2')), /UNIQUE/);
  db.prepare('UPDATE relay_schedules SET ended_at = ? WHERE id = ?').run(AT, 'sch_1');
  insertSchedule(db, pipelineRow('sch_2'));
  // Conversation rows have no trigger key and never collide.
  insertSchedule(db, { id: 'sch_c1' });
  insertSchedule(db, { id: 'sch_c2' });
});

test('one live hook per pipeline and name; a deleted hook frees the name', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const hook = (id) => db.prepare(`INSERT INTO ${PIPELINE_HOOKS_TABLE} (id, pipeline_id, name, secret_sha256, created_at) VALUES (?, 'ppl_one', 'inbox', 'x', ?)`).run(id, AT);
  hook('hk_1');
  assert.throws(() => hook('hk_2'), /UNIQUE/);
  db.prepare(`UPDATE ${PIPELINE_HOOKS_TABLE} SET deleted_at = ? WHERE id = 'hk_1'`).run(AT);
  hook('hk_2');
});

test('a database without relay_schedules still gets the hooks tables', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migratePipelineTriggers(db), { applied: true, tablesCreated: 2, columnsAdded: 0 });
  assert.equal(hasPipelineHooks(db), true);
});

test('migrate(path) runs on a database file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0066-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = new Database(file);
    db.pragma('synchronous = OFF');
    applySchema(db);
    db.close();
    assert.equal(migrate(file).applied, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
