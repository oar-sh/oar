import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { PROJECT_OUTBOX_TABLE, hasProjectOutbox, migrate, migrateProjectOutbox } from './0046-project-outbox.mjs';
import { PROJECT_REF_COLUMN, hasProjectRefColumn, migrateSessionProjectRef } from './0045-session-project-ref.mjs';
import { PROJECT_TABLES, hasProjectTables, migrateProjects } from './0044-projects.mjs';
import { PROJECT_FILING_TRIGGERS } from './0047-project-filings.mjs';
import { applySchema } from '../db-schema.mjs';

const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex_%'`).all(PROJECT_OUTBOX_TABLE).map((row) => row.name).sort();

/** A database as 0045 left it: the full schema without the outbox. */
function before0046() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const name of PROJECT_FILING_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec(`DROP TABLE ${PROJECT_OUTBOX_TABLE}`);
  return db;
}

function row(overrides = {}) {
  return {
    home_relay_id: 'relay-home-id', project_id: 'prj_a', write_id: 'w-1', action: 'update_slice', body_json: '{}',
    conversation_id: 'conv-a', queued_at: '2026-12-01T08:00:00.000Z', ...overrides,
  };
}

function insert(db, values) {
  const names = Object.keys(values);
  return db.prepare(`INSERT INTO ${PROJECT_OUTBOX_TABLE} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(values));
}

test('0046 makes the table and its indexes once; a second run changes nothing', () => {
  const db = before0046();
  assert.equal(hasProjectOutbox(db), false);
  assert.deepEqual(migrateProjectOutbox(db), { applied: true, tablesCreated: 1 });
  assert.deepEqual(indexes(db), ['idx_project_outbox_queue', 'idx_project_outbox_sweep']);
  assert.deepEqual(migrateProjectOutbox(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(indexes(db), ['idx_project_outbox_queue', 'idx_project_outbox_sweep']);
});

test('the boot schema runs it; the defaults, the checks and one row per write id', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasProjectOutbox(db), true);
  insert(db, row());
  const stored = db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE}`).get();
  assert.equal(stored.kind, 'write');
  assert.equal(stored.state, 'queued');
  assert.equal(stored.attempts, 0);
  assert.equal(stored.maybe_sent, 0);
  insert(db, row({ write_id: 'w-2', kind: 'recheck' }));
  assert.throws(() => insert(db, row({ write_id: 'w-1' })), /UNIQUE/);
  assert.throws(() => insert(db, row({ write_id: 'w-3', state: 'lost' })), /CHECK/);
  assert.throws(() => insert(db, row({ write_id: 'w-4', kind: 'other' })), /CHECK/);
  assert.deepEqual(db.prepare(`SELECT seq FROM ${PROJECT_OUTBOX_TABLE} ORDER BY seq`).all().map((entry) => entry.seq), [1, 2]);
});

test('0044, 0045 and 0046 boot in either order', () => {
  const orders = [
    [migrateProjects, migrateSessionProjectRef, migrateProjectOutbox],
    [migrateProjectOutbox, migrateSessionProjectRef, migrateProjects],
    [migrateSessionProjectRef, migrateProjectOutbox, migrateProjects],
    [migrateProjectOutbox, migrateProjects, migrateSessionProjectRef],
  ];
  for (const order of orders) {
    const db = before0046();
    for (const table of PROJECT_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.exec(`ALTER TABLE conversations DROP COLUMN ${PROJECT_REF_COLUMN}`);
    for (const step of order) assert.equal(step(db).applied, true, step.name);
    assert.equal(hasProjectTables(db), true);
    assert.equal(hasProjectRefColumn(db), true);
    assert.equal(hasProjectOutbox(db), true);
    applySchema(db);
    assert.equal(migrateProjectOutbox(db).applied, false);
  }
});

test('a database file from before upgrades in place and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0046-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0046();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-a', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 1 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-a'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_OUTBOX_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
