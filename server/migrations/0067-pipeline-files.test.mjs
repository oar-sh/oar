import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  BOOKING_PIPELINE_COLUMNS,
  BOOKING_TABLE,
  PIPELINE_FILE_COPIES_TABLE,
  PIPELINE_FILE_COPY_STATES,
  PIPELINE_FILE_KINDS,
  PIPELINE_FILE_STATES,
  PIPELINE_FILE_TABLES,
  PIPELINE_FILES_TABLE,
  hasBookingPipelineColumns,
  hasPipelineFiles,
  migratePipelineFiles,
} from './0067-pipeline-files.mjs';
import { TURN_TOKEN_USAGE_COLUMNS } from './0036-token-usage.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const indexes = (db, tables) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN (${tables.map(() => '?').join(', ')}) AND name NOT LIKE 'sqlite_autoindex_%'`)
  .all(...tables).map((row) => row.name).sort();
const FILE_INDEXES = ['idx_pipeline_file_copies_key', 'idx_pipeline_files_hashing', 'idx_pipeline_files_key', 'idx_pipeline_files_run'];
const FILE_COLUMNS = [
  'id', 'run_id', 'step_id', 'port', 'idx', 'relay', 'path', 'kind', 'bytes', 'sha256', 'mime', 'width', 'height', 'seconds', 'files',
  'mtime_ms', 'state', 'error', 'created_at', 'updated_at',
];
const COPY_COLUMNS = ['id', 'run_id', 'file_id', 'source_relay', 'local_path', 'bytes', 'sha256', 'state', 'error', 'created_at', 'updated_at'];

/** A database from before 0067: the full schema without its tables, columns and index. */
function before0067() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const table of [...PIPELINE_FILE_TABLES].reverse()) db.exec(`DROP TABLE ${table}`);
  db.exec('DROP INDEX idx_turn_token_usage_pipeline_run');
  for (const column of BOOKING_PIPELINE_COLUMNS) db.exec(`ALTER TABLE ${BOOKING_TABLE} DROP COLUMN ${column}`);
  return db;
}

function insert(db, table, row) {
  const names = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}
const AT = '2026-12-18T08:00:00.000Z';
const file = (values = {}) => ({ id: 'pf_one', run_id: 'run_one', step_id: 'stp_one', port: 'picture', path: '/home/dev/out/a.png', kind: 'image', created_at: AT, updated_at: AT, ...values });
const copy = (values = {}) => ({ id: 'pfc_one', run_id: 'run_one', file_id: 'pf_one', source_relay: 'relay A', local_path: '/home/dev/data/pipelines/runs/run_one/in/a.png', created_at: AT, updated_at: AT, ...values });
const booking = (values = {}) => ({ conversation_id: 'c1', turn_id: 't1', run_id: 'r1', model: 'gpt-image-2', provider: 'openai', at: AT, day: '2026-12-18', updated_at: AT, ...values });

test('0067 makes the two tables, their indexes, the booking columns and index once; a second run changes nothing', () => {
  const db = before0067();
  assert.equal(hasPipelineFiles(db), false);
  assert.equal(hasBookingPipelineColumns(db), false);
  assert.deepEqual(migratePipelineFiles(db), { applied: true, tablesCreated: 2, columnsAdded: 3 });
  assert.equal(hasPipelineFiles(db), true);
  assert.equal(hasBookingPipelineColumns(db), true);
  assert.deepEqual(columns(db, PIPELINE_FILES_TABLE), FILE_COLUMNS);
  assert.deepEqual(columns(db, PIPELINE_FILE_COPIES_TABLE), COPY_COLUMNS);
  assert.deepEqual(columns(db, BOOKING_TABLE), [...TURN_TOKEN_USAGE_COLUMNS, ...BOOKING_PIPELINE_COLUMNS]);
  assert.deepEqual(indexes(db, [...PIPELINE_FILE_TABLES]), FILE_INDEXES);
  assert.ok(indexes(db, [BOOKING_TABLE]).includes('idx_turn_token_usage_pipeline_run'));
  assert.deepEqual(migratePipelineFiles(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
  assert.deepEqual(indexes(db, [...PIPELINE_FILE_TABLES]), FILE_INDEXES);
});

test('the booking columns are NULL on existing rows (no backfill) and on new rows that do not set them', () => {
  const db = before0067();
  insert(db, BOOKING_TABLE, booking());
  migratePipelineFiles(db);
  insert(db, BOOKING_TABLE, booking({ turn_id: 't2' }));
  insert(db, BOOKING_TABLE, booking({ turn_id: 't3', pipeline_run_id: 'run_one', pipeline_step_id: 'stp_one', images: 2 }));
  const rows = db.prepare(`SELECT turn_id, pipeline_run_id, pipeline_step_id, images FROM ${BOOKING_TABLE} ORDER BY turn_id`).all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { turn_id: 't1', pipeline_run_id: null, pipeline_step_id: null, images: null },
    { turn_id: 't2', pipeline_run_id: null, pipeline_step_id: null, images: null },
    { turn_id: 't3', pipeline_run_id: 'run_one', pipeline_step_id: 'stp_one', images: 2 },
  ]);
});

test('one column already there (a partial earlier run): only the missing ones are added', () => {
  const db = before0067();
  db.exec(`ALTER TABLE ${BOOKING_TABLE} ADD COLUMN pipeline_run_id TEXT`);
  assert.deepEqual(migratePipelineFiles(db), { applied: true, tablesCreated: 2, columnsAdded: 2 });
  assert.equal(hasBookingPipelineColumns(db), true);
});

test('without turn_token_usage (its migration failed this boot) the tables come and the columns wait for a later boot', () => {
  const db = before0067();
  db.exec(`DROP TABLE ${BOOKING_TABLE}`);
  assert.deepEqual(migratePipelineFiles(db), { applied: true, tablesCreated: 2, columnsAdded: 0 });
  assert.equal(hasPipelineFiles(db), true);
  assert.equal(hasBookingPipelineColumns(db), false);
  db.exec(`CREATE TABLE ${BOOKING_TABLE} (conversation_id TEXT, turn_id TEXT, run_id TEXT, model TEXT)`);
  assert.deepEqual(migratePipelineFiles(db), { applied: true, tablesCreated: 0, columnsAdded: 3 });
  assert.equal(hasBookingPipelineColumns(db), true);
});

test('a lost table or index comes back; the rows of the other stay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_FILES_TABLE, file());
  db.exec('DROP INDEX idx_pipeline_files_run');
  db.exec(`DROP TABLE ${PIPELINE_FILE_COPIES_TABLE}`);
  assert.deepEqual(migratePipelineFiles(db), { applied: true, tablesCreated: 1, columnsAdded: 0 });
  assert.deepEqual(indexes(db, [...PIPELINE_FILE_TABLES]), FILE_INDEXES);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PIPELINE_FILES_TABLE}`).get().n, 1);
});

test('a file row: defaults, the key (step, port, idx), kinds and states', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_FILES_TABLE, file());
  const row = { ...db.prepare(`SELECT * FROM ${PIPELINE_FILES_TABLE}`).get() };
  assert.equal(row.idx, 0);
  assert.equal(row.relay, '');
  assert.equal(row.state, 'hashing');
  for (const field of ['bytes', 'sha256', 'mime', 'width', 'height', 'seconds', 'files', 'mtime_ms', 'error']) assert.equal(row[field], null, field);
  assert.throws(() => insert(db, PIPELINE_FILES_TABLE, file({ id: 'pf_two' })), /UNIQUE/);
  insert(db, PIPELINE_FILES_TABLE, file({ id: 'pf_two', idx: 1 }));
  for (const kind of PIPELINE_FILE_KINDS) insert(db, PIPELINE_FILES_TABLE, file({ id: `pf_${kind}`, port: kind, kind }));
  assert.throws(() => insert(db, PIPELINE_FILES_TABLE, file({ id: 'pf_x', port: 'x', kind: 'text' })), /CHECK/);
  for (const state of PIPELINE_FILE_STATES) insert(db, PIPELINE_FILES_TABLE, file({ id: `pf_s_${state}`, port: `s_${state}`, state }));
  assert.throws(() => insert(db, PIPELINE_FILES_TABLE, file({ id: 'pf_y', port: 'y', state: 'lost' })), /CHECK/);
});

test('a copy row: one per run and file, its states', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, PIPELINE_FILE_COPIES_TABLE, copy());
  assert.equal(db.prepare(`SELECT state FROM ${PIPELINE_FILE_COPIES_TABLE}`).get().state, 'copying');
  assert.throws(() => insert(db, PIPELINE_FILE_COPIES_TABLE, copy({ id: 'pfc_two' })), /UNIQUE/);
  insert(db, PIPELINE_FILE_COPIES_TABLE, copy({ id: 'pfc_two', run_id: 'run_two' }));
  for (const state of PIPELINE_FILE_COPY_STATES) insert(db, PIPELINE_FILE_COPIES_TABLE, copy({ id: `pfc_${state}`, file_id: `pf_${state}`, state }));
  assert.throws(() => insert(db, PIPELINE_FILE_COPIES_TABLE, copy({ id: 'pfc_x', file_id: 'pf_x', state: 'paused' })), /CHECK/);
});
