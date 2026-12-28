import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { RELAY_SECRETS_TABLE, hasRelaySecrets, migrate, migrateRelaySecrets } from './0064-relay-secrets.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${RELAY_SECRETS_TABLE})`).all().map((row) => row.name);
const COLUMNS = ['name', 'value', 'created_at', 'updated_at', 'last_used_at'];
const AT = '2026-12-18T08:00:00.000Z';

/** A database at 0063: the full schema without the secret table. */
function before0064() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${RELAY_SECRETS_TABLE}`);
  return db;
}

test('0064 makes relay_secrets once; a second run changes nothing', () => {
  const db = before0064();
  assert.equal(hasRelaySecrets(db), false);
  assert.deepEqual(migrateRelaySecrets(db), { applied: true, tablesCreated: 1 });
  assert.equal(hasRelaySecrets(db), true);
  assert.deepEqual(columns(db), COLUMNS);
  assert.deepEqual(migrateRelaySecrets(db), { applied: false, tablesCreated: 0 });
});

test('a fresh schema has the table; one row per name, the value and times required, last use empty', () => {
  const db = new Database(':memory:');
  applySchema(db);
  // Migration 0077 adds the description after these, 0087 who made it and whether agents may replace it.
  assert.deepEqual(columns(db), [...COLUMNS, 'description', 'created_by_json', 'agents_may_replace']);
  const insert = db.prepare(`INSERT INTO ${RELAY_SECRETS_TABLE} (name, value, created_at, updated_at) VALUES (?, ?, ?, ?)`);
  insert.run('API_KEY', 'v', AT, AT);
  assert.equal(db.prepare(`SELECT last_used_at FROM ${RELAY_SECRETS_TABLE}`).get().last_used_at, null);
  assert.throws(() => insert.run('API_KEY', 'w', AT, AT), /UNIQUE|PRIMARY/);
  assert.throws(() => insert.run('OTHER', null, AT, AT), /NOT NULL/);
  assert.throws(() => insert.run('OTHER', 'v', null, AT), /NOT NULL/);
});

test('the file runs on its own against a database path and keeps the rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0064-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0064();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 1 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-1'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${RELAY_SECRETS_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
