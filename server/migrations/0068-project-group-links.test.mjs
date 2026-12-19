import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { GROUP_LINKS_TABLE, hasGroupLinks, migrate, migrateGroupLinks } from './0068-project-group-links.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${GROUP_LINKS_TABLE})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`
  SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex_%'
`).all(GROUP_LINKS_TABLE).map((row) => row.name).sort();

/** A database from before 0068: the full schema without the table. */
function before0068() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${GROUP_LINKS_TABLE}`);
  return db;
}

function insert(db, values) {
  const names = Object.keys(values);
  return db.prepare(`INSERT INTO ${GROUP_LINKS_TABLE} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(values));
}

const link = (values = {}) => ({
  home_relay_id: 'relay-h', project_id: 'prj_abc', group_id: 'grp_1', updated_at: '2026-12-18T08:00:00.000Z', ...values,
});

test('0068 makes the table and its index once; a second run changes nothing', () => {
  const db = before0068();
  assert.equal(hasGroupLinks(db), false);
  assert.deepEqual(migrateGroupLinks(db), { applied: true, tablesCreated: 1 });
  assert.equal(hasGroupLinks(db), true);
  assert.deepEqual(columns(db), [
    'home_relay_id', 'project_id', 'group_id', 'project_key', 'project_name', 'attached', 'home_seq',
    'updated_at', 'unpaired_since',
  ]);
  assert.deepEqual(indexes(db), ['idx_project_group_links_group']);
  assert.deepEqual(migrateGroupLinks(db), { applied: false, tablesCreated: 0 });
});

test('a lost index comes back; the rows stay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, link());
  db.exec('DROP INDEX idx_project_group_links_group');
  assert.deepEqual(migrateGroupLinks(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(indexes(db), ['idx_project_group_links_group']);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${GROUP_LINKS_TABLE}`).get().n, 1);
});

test('the boot schema runs it; the defaults, the checks and the key', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasGroupLinks(db), true);
  insert(db, link());
  const stored = db.prepare(`SELECT * FROM ${GROUP_LINKS_TABLE}`).get();
  assert.equal(stored.attached, 1);
  assert.equal(stored.home_seq, 0);
  assert.equal(stored.project_key, '');
  assert.equal(stored.project_name, '');
  assert.equal(stored.unpaired_since, null);
  assert.throws(() => insert(db, link({ group_id: 'grp_2', attached: 2 })), /CHECK/);
  assert.throws(() => insert(db, link({ group_id: 'grp_3', updated_at: null })), /NOT NULL/);
  // The key is (home, project, group): another home's row for the same project and group is its own.
  assert.throws(() => insert(db, link()), /UNIQUE|PRIMARY/);
  insert(db, link({ home_relay_id: 'relay-k' }));
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${GROUP_LINKS_TABLE}`).get().n, 2);
});

test('the file runs on its own against a database path and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0068-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0068();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 1 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-1'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${GROUP_LINKS_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
