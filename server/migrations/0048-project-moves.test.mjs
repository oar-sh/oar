import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { PROJECT_MOVES_TABLE, hasProjectMoves, migrate, migrateProjectMoves } from './0048-project-moves.mjs';
import { PROJECT_OUTBOX_TABLE, hasProjectOutbox, migrateProjectOutbox } from './0046-project-outbox.mjs';
import { PROJECT_TABLES, hasProjectTables, migrateProjects } from './0044-projects.mjs';
import { applySchema } from '../db-schema.mjs';

const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex_%'`).all(PROJECT_MOVES_TABLE).map((row) => row.name).sort();

/** A database as 0046 left it: the full schema without the moves table. */
function before0048() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${PROJECT_MOVES_TABLE}`);
  return db;
}

function insert(db, overrides = {}) {
  const values = {
    move_id: 'mov_a', direction: 'out', project_id: 'prj_a', peer_relay_id: 'relay-c-id', state: 'moving',
    created_at: '2026-12-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z', ...overrides,
  };
  const names = Object.keys(values);
  return db.prepare(`INSERT INTO ${PROJECT_MOVES_TABLE} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(values));
}

test('0048 makes the table and its indexes once; a second run changes nothing', () => {
  const db = before0048();
  assert.equal(hasProjectMoves(db), false);
  assert.deepEqual(migrateProjectMoves(db), { applied: true, tablesCreated: 1 });
  assert.deepEqual(indexes(db), ['idx_project_moves_open', 'idx_project_moves_project']);
  assert.deepEqual(migrateProjectMoves(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(indexes(db), ['idx_project_moves_open', 'idx_project_moves_project']);
});

test('the boot schema runs it; the defaults, the checks and one row per move id and side', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasProjectMoves(db), true);
  insert(db);
  const stored = db.prepare(`SELECT * FROM ${PROJECT_MOVES_TABLE}`).get();
  assert.equal(stored.attempts, 0);
  assert.equal(stored.next_try_at, null);
  assert.equal(stored.code, null);
  insert(db, { direction: 'in', state: 'refused' });
  assert.throws(() => insert(db), /UNIQUE|PRIMARY/);
  assert.throws(() => insert(db, { move_id: 'mov_b', direction: 'sideways' }), /CHECK/);
  assert.throws(() => insert(db, { move_id: 'mov_c', state: 'lost' }), /CHECK/);
});

test('0044, 0046 and 0048 boot in either order', () => {
  const orders = [
    [migrateProjects, migrateProjectOutbox, migrateProjectMoves],
    [migrateProjectMoves, migrateProjectOutbox, migrateProjects],
    [migrateProjectOutbox, migrateProjectMoves, migrateProjects],
  ];
  for (const order of orders) {
    const db = before0048();
    for (const table of PROJECT_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
    db.exec(`DROP TABLE ${PROJECT_OUTBOX_TABLE}`);
    for (const step of order) assert.equal(step(db).applied, true, step.name);
    assert.equal(hasProjectTables(db), true);
    assert.equal(hasProjectOutbox(db), true);
    assert.equal(hasProjectMoves(db), true);
    applySchema(db);
    assert.equal(migrateProjectMoves(db).applied, false);
  }
});

test('a database file from before upgrades in place and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0048-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0048();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-a', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 1 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-a'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_MOVES_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
