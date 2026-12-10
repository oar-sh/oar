import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { BROWSER_LINKS_TABLE, hasBrowserLinks, migrate, migrateBrowserLinks } from './0051-browser-links.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${BROWSER_LINKS_TABLE})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`).all(BROWSER_LINKS_TABLE).map((row) => row.name);

/** A database as 0050 left it. */
function before0051() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${BROWSER_LINKS_TABLE}`);
  return db;
}

test('0051 makes the table and its index once; a second run changes nothing', () => {
  const db = before0051();
  assert.equal(hasBrowserLinks(db), false);
  assert.deepEqual(migrateBrowserLinks(db), { applied: true, tablesCreated: 1 });
  assert.equal(hasBrowserLinks(db), true);
  assert.deepEqual(columns(db), ['id', 'label', 'extension_id', 'key_hash', 'created_at', 'last_seen_at', 'user_agent']);
  assert.ok(indexes(db).includes('idx_browser_links_extension'));
  assert.deepEqual(migrateBrowserLinks(db), { applied: false, tablesCreated: 0 });
});

test('a lost index comes back; the rows stay', () => {
  const db = before0051();
  migrateBrowserLinks(db);
  db.prepare(`INSERT INTO ${BROWSER_LINKS_TABLE} (id, extension_id, key_hash, created_at) VALUES ('bl_a', 'x', 'h1', 'x')`).run();
  db.exec('DROP INDEX idx_browser_links_extension');
  migrateBrowserLinks(db);
  assert.ok(indexes(db).includes('idx_browser_links_extension'));
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${BROWSER_LINKS_TABLE}`).get().n, 1);
});

test('the boot schema runs it; ids and key hashes are unique', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const insert = db.prepare(`INSERT INTO ${BROWSER_LINKS_TABLE} (id, extension_id, key_hash, created_at) VALUES (?, ?, ?, 'x')`);
  insert.run('bl_a', 'ext-a', 'hash-a');
  assert.throws(() => insert.run('bl_a', 'ext-b', 'hash-b'), /UNIQUE|PRIMARY/);
  assert.throws(() => insert.run('bl_b', 'ext-b', 'hash-a'), /UNIQUE/);
  const row = db.prepare(`SELECT label, last_seen_at, user_agent FROM ${BROWSER_LINKS_TABLE} WHERE id = 'bl_a'`).get();
  assert.deepEqual({ ...row }, { label: '', last_seen_at: null, user_agent: '' });
});

test('the file runs on its own against a database path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0051-'));
  try {
    const file = path.join(dir, 'oar.db');
    new Database(file).close();
    assert.equal(migrate(file).applied, true);
    assert.equal(migrate(file).applied, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
