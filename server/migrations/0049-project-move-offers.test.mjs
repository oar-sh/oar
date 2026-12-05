import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { PROJECT_MOVES_TABLE, migrateProjectMoves } from './0048-project-moves.mjs';
import { PROJECT_MOVE_COLUMNS_0049, PROJECT_MOVE_OFFERS_TABLE, hasProjectMoveOffers, migrate, migrateProjectMoveOffers } from './0049-project-move-offers.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);

/** A database as 0048 left it: the full schema without the offers and the two columns. */
function before0049() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${PROJECT_MOVE_OFFERS_TABLE}`);
  for (const column of PROJECT_MOVE_COLUMNS_0049) db.exec(`ALTER TABLE ${PROJECT_MOVES_TABLE} DROP COLUMN ${column}`);
  return db;
}

test('0049 makes the offers table and adds note and lease_until once; a second run changes nothing', () => {
  const db = before0049();
  assert.equal(hasProjectMoveOffers(db), false);
  assert.deepEqual(migrateProjectMoveOffers(db), { applied: true, tablesCreated: 1, columnsAdded: 2 });
  assert.ok(PROJECT_MOVE_COLUMNS_0049.every((column) => columns(db, PROJECT_MOVES_TABLE).includes(column)));
  assert.deepEqual(columns(db, PROJECT_MOVE_OFFERS_TABLE), ['move_id', 'from_relay_id', 'project_id', 'project_key', 'project_name', 'export_json', 'bytes', 'created_at']);
  assert.deepEqual(migrateProjectMoveOffers(db), { applied: false, tablesCreated: 0, columnsAdded: 0 });
});

test('a moves table that lost one column gets that one only; rows kept', () => {
  const db = before0049();
  db.exec(`ALTER TABLE ${PROJECT_MOVES_TABLE} ADD COLUMN note TEXT`);
  db.prepare(`INSERT INTO ${PROJECT_MOVES_TABLE} (move_id, direction, project_id, peer_relay_id, state, created_at, updated_at, note) VALUES ('mov_a', 'in', 'prj_a', 'relay-a', 'refused', 'x', 'x', 'kept')`).run();
  assert.deepEqual(migrateProjectMoveOffers(db), { applied: true, tablesCreated: 1, columnsAdded: 1 });
  assert.equal(db.prepare(`SELECT note, lease_until FROM ${PROJECT_MOVES_TABLE}`).get().note, 'kept');
});

test('0049 before 0048: it makes the moves table first; 0048 after it changes nothing', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migrateProjectMoveOffers(db), { applied: true, tablesCreated: 1, columnsAdded: 2 });
  assert.deepEqual(migrateProjectMoves(db), { applied: false, tablesCreated: 0 });
  assert.ok(columns(db, PROJECT_MOVES_TABLE).includes('lease_until'));
});

test('the boot schema runs it; one offer per move id', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const insert = db.prepare(`INSERT INTO ${PROJECT_MOVE_OFFERS_TABLE} (move_id, from_relay_id, project_id, project_key, project_name, export_json, bytes, created_at) VALUES (?, 'relay-a', 'prj_a', 'walnut', 'Walnut', '{}', 2, 'x')`);
  insert.run('mov_a');
  assert.throws(() => insert.run('mov_a'), /UNIQUE|PRIMARY/);
});

test('the file runs on its own against a database path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0049-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = new Database(file);
    migrateProjectMoves(db);
    db.close();
    assert.equal(migrate(file).applied, true);
    assert.equal(migrate(file).applied, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
