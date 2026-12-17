import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  ANSWER_RECEIPTS_TABLE, HELD_ANSWERS_TABLE, HELD_ANSWER_STATES, hasHeldAnswers, migrate, migrateHeldAnswers,
} from './0060-relay-held-answers.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`
  SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN (?, ?) AND name NOT LIKE 'sqlite_autoindex_%'
`).all(HELD_ANSWERS_TABLE, ANSWER_RECEIPTS_TABLE).map((row) => row.name).sort();
const INDEXES = ['idx_relay_answer_receipts_card', 'idx_relay_held_answers_card', 'idx_relay_held_answers_relay'];

/** A database from before 0060: the full schema without the two tables. */
function before0060() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${HELD_ANSWERS_TABLE}`);
  db.exec(`DROP TABLE ${ANSWER_RECEIPTS_TABLE}`);
  return db;
}

function insert(db, table, values) {
  const names = Object.keys(values);
  return db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(values));
}

const held = (values = {}) => ({
  id: 'hold-1', relay_id: 'relay-b', card_kind: 'ask', card_id: 'ask_abc123', action: 'answer',
  answer_json: '{"choice":"Yes"}', answer_id: 'answer-1', created_at: '2026-12-17T08:00:00.000Z', ...values,
});
const receipt = (values = {}) => ({
  relay_id: 'instance-b', answer_id: 'answer-1', card_kind: 'ask', card_id: 'ask_abc123', action: 'answer',
  created_at: '2026-12-17T08:00:00.000Z', ...values,
});

test('0060 makes both tables and their indexes once; a second run changes nothing', () => {
  const db = before0060();
  assert.equal(hasHeldAnswers(db), false);
  assert.deepEqual(migrateHeldAnswers(db), { applied: true, tablesCreated: 2 });
  assert.equal(hasHeldAnswers(db), true);
  assert.deepEqual(columns(db, HELD_ANSWERS_TABLE), [
    'id', 'relay_id', 'card_kind', 'card_id', 'action', 'answer_json', 'answer_id', 'card_json', 'state',
    'created_at', 'tries', 'last_code', 'last_error', 'settled_at', 'told_at',
  ]);
  assert.deepEqual(columns(db, ANSWER_RECEIPTS_TABLE), [
    'relay_id', 'answer_id', 'card_kind', 'card_id', 'action', 'result_json', 'created_at',
  ]);
  assert.deepEqual(indexes(db), INDEXES);
  assert.deepEqual(migrateHeldAnswers(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(indexes(db), INDEXES);
});

test('one table lost is made again alone; lost indexes come back; the rows stay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, HELD_ANSWERS_TABLE, held());
  db.exec(`DROP TABLE ${ANSWER_RECEIPTS_TABLE}`);
  db.exec('DROP INDEX idx_relay_held_answers_relay');
  assert.equal(hasHeldAnswers(db), false);
  assert.deepEqual(migrateHeldAnswers(db), { applied: true, tablesCreated: 1 });
  assert.deepEqual(indexes(db), INDEXES);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${HELD_ANSWERS_TABLE}`).get().n, 1);
});

test('the boot schema runs it; the defaults, the checks and the keys', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasHeldAnswers(db), true);
  insert(db, HELD_ANSWERS_TABLE, held());
  const stored = db.prepare(`SELECT * FROM ${HELD_ANSWERS_TABLE}`).get();
  assert.equal(stored.state, 'held');
  assert.equal(stored.tries, 0);
  assert.equal(stored.settled_at, null);
  assert.equal(stored.told_at, null);
  HELD_ANSWER_STATES.forEach((state, index) => insert(db, HELD_ANSWERS_TABLE, held({ id: `hold-${state}`, answer_id: `answer-s${index}`, state })));
  assert.throws(() => insert(db, HELD_ANSWERS_TABLE, held({ id: 'hold-x', answer_id: 'answer-x', state: 'failed' })), /CHECK/);
  assert.throws(() => insert(db, HELD_ANSWERS_TABLE, held({ id: 'hold-y', answer_id: 'answer-y', action: 'act' })), /CHECK/);
  // An answer id is held once.
  assert.throws(() => insert(db, HELD_ANSWERS_TABLE, held({ id: 'hold-2' })), /UNIQUE/);
  assert.throws(() => insert(db, HELD_ANSWERS_TABLE, held({ id: 'hold-3', answer_id: 'answer-3', relay_id: null })), /NOT NULL/);

  insert(db, ANSWER_RECEIPTS_TABLE, receipt());
  // A receipt's key is (relay_id, answer_id): the same answer id from another relay is its own row.
  assert.throws(() => insert(db, ANSWER_RECEIPTS_TABLE, receipt()), /UNIQUE|PRIMARY/);
  insert(db, ANSWER_RECEIPTS_TABLE, receipt({ relay_id: 'instance-c' }));
  assert.equal(db.prepare(`SELECT result_json FROM ${ANSWER_RECEIPTS_TABLE} WHERE relay_id = 'instance-b'`).get().result_json, null);
});

test('the file runs on its own against a database path and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0060-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0060();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 2 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-1'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${HELD_ANSWERS_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
