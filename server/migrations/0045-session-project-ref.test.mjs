import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { PROJECT_REF_COLUMN, hasProjectRefColumn, migrate, migrateSessionProjectRef } from './0045-session-project-ref.mjs';
import { PROJECT_TABLES, hasProjectTables, migrateProjects } from './0044-projects.mjs';
import { PROJECT_FILING_TRIGGERS } from './0047-project-filings.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);

/** A database as 0044 left it: the full schema without the column. */
function before0045() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const name of PROJECT_FILING_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  db.exec(`ALTER TABLE conversations DROP COLUMN ${PROJECT_REF_COLUMN}`);
  return db;
}

test('0045 adds the column once; a second run changes nothing', () => {
  const db = before0045();
  assert.equal(hasProjectRefColumn(db), false);
  assert.deepEqual(migrateSessionProjectRef(db), { applied: true, columnsAdded: 1 });
  assert.equal(hasProjectRefColumn(db), true);
  assert.deepEqual(migrateSessionProjectRef(db), { applied: false, columnsAdded: 0 });
  assert.equal(columns(db, 'conversations').filter((name) => name === PROJECT_REF_COLUMN).length, 1);
});

test('the boot schema runs it: a new database has the column', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasProjectRefColumn(db), true);
  assert.deepEqual(migrateSessionProjectRef(db), { applied: false, columnsAdded: 0 });
});

test('0044 and 0045 boot in either order', () => {
  const projectsFirst = before0045();
  for (const table of PROJECT_TABLES) projectsFirst.exec(`DROP TABLE IF EXISTS ${table}`);
  assert.equal(migrateProjects(projectsFirst).applied, true);
  assert.equal(migrateSessionProjectRef(projectsFirst).applied, true);

  const refFirst = before0045();
  for (const table of PROJECT_TABLES) refFirst.exec(`DROP TABLE IF EXISTS ${table}`);
  assert.equal(migrateSessionProjectRef(refFirst).applied, true);
  assert.equal(migrateProjects(refFirst).applied, true);

  for (const db of [projectsFirst, refFirst]) {
    assert.equal(hasProjectTables(db), true);
    assert.equal(hasProjectRefColumn(db), true);
    // A full boot after either order changes nothing more.
    applySchema(db);
    assert.equal(migrateProjects(db).applied, false);
    assert.equal(migrateSessionProjectRef(db).applied, false);
  }
});

test('a database without conversations is refused (the base schema runs first)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migrateSessionProjectRef(db), /conversations is missing/);
});

test('a database file from before upgrades in place and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0045-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0045();
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES ('conv-a', 'kept', 'agent', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, columnsAdded: 0 });
    const after = new Database(file, { readonly: true });
    const row = after.prepare(`SELECT title, ${PROJECT_REF_COLUMN} AS ref FROM conversations WHERE id = 'conv-a'`).get();
    assert.deepEqual({ ...row }, { title: 'kept', ref: null });
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
