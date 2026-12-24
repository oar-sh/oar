import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  RELAY_SECRET_DESCRIPTION_COLUMN,
  hasRelaySecretDescription,
  migrate,
  migrateRelaySecretDescription,
} from './0077-relay-secret-description.mjs';
import { applySchema } from '../db-schema.mjs';
import { createRelaySecretService } from '../services/relay-secret-service.mjs';

const columns = (db) => db.prepare('PRAGMA table_info(relay_secrets)').all();

/** A database from before 0077: the full schema without the column. */
function before0077() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`ALTER TABLE relay_secrets DROP COLUMN ${RELAY_SECRET_DESCRIPTION_COLUMN}`);
  return db;
}

test('0077: a fresh schema has relay_secrets.description, nullable TEXT, and the service reads it', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const column = columns(db).find((row) => row.name === RELAY_SECRET_DESCRIPTION_COLUMN);
  assert.ok(column);
  assert.equal(column.type, 'TEXT');
  assert.equal(column.notnull, 0);
  assert.equal(column.dflt_value, null);
  assert.equal(hasRelaySecretDescription(db), true);
  const service = createRelaySecretService({ db });
  assert.equal(service.set('KEY', 'fake-value', { description: 'a note' }).secret.description, 'a note');
  db.close();
});

test('0077: adds the column once; existing secrets keep NULL and their values', () => {
  const db = before0077();
  db.prepare(`INSERT INTO relay_secrets (name, value, created_at, updated_at) VALUES ('OLD_KEY', 'fake-old', 'now', 'now')`).run();
  assert.equal(hasRelaySecretDescription(db), false);
  assert.deepEqual(migrateRelaySecretDescription(db), { applied: true, columnsAdded: 1 });
  assert.deepEqual(db.prepare(`SELECT value, description FROM relay_secrets WHERE name = 'OLD_KEY'`).get(), { value: 'fake-old', description: null });
  assert.deepEqual(migrateRelaySecretDescription(db), { applied: false, columnsAdded: 0 });
  db.close();
});

test('0077: no relay_secrets table: nothing to do', () => {
  const db = new Database(':memory:');
  assert.equal(hasRelaySecretDescription(db), false);
  assert.deepEqual(migrateRelaySecretDescription(db), { applied: false, columnsAdded: 0 });
  db.close();
});

test('0077: migrate(dbPath) runs on a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0077-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0077();
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, columnsAdded: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
