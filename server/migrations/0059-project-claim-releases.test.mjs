import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { CLAIM_RELEASES_TABLE, CLAIM_RELEASE_STATES, hasClaimReleases, migrate, migrateClaimReleases } from './0059-project-claim-releases.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${CLAIM_RELEASES_TABLE})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex_%'`)
  .all(CLAIM_RELEASES_TABLE).map((row) => row.name).sort();

/** A database from before 0059: the full schema without the table. */
function before0059() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${CLAIM_RELEASES_TABLE}`);
  return db;
}

function insert(db, values) {
  const row = { home_relay_id: 'relay-a', conversation_id: 'conv-1', claimed_at: '2026-12-01T08:00:00.000Z', ...values };
  const names = Object.keys(row);
  return db.prepare(`INSERT INTO ${CLAIM_RELEASES_TABLE} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
}

test('0059 makes the table and its index once; a second run changes nothing', () => {
  const db = before0059();
  assert.equal(hasClaimReleases(db), false);
  assert.deepEqual(migrateClaimReleases(db), { applied: true, tablesCreated: 1 });
  assert.equal(hasClaimReleases(db), true);
  assert.deepEqual(columns(db), [
    'home_relay_id', 'conversation_id', 'called_as', 'state', 'reason', 'claimed_at', 'release_at', 'tries', 'last_code', 'settled_at',
  ]);
  assert.deepEqual(indexes(db), ['idx_project_claim_releases_state']);
  assert.deepEqual(migrateClaimReleases(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(indexes(db), ['idx_project_claim_releases_state']);
});

test('a lost index comes back; the rows stay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  insert(db, {});
  db.exec('DROP INDEX idx_project_claim_releases_state');
  assert.deepEqual(migrateClaimReleases(db), { applied: false, tablesCreated: 0 });
  assert.deepEqual(indexes(db), ['idx_project_claim_releases_state']);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${CLAIM_RELEASES_TABLE}`).get().n, 1);
});

test('the boot schema runs it; the defaults, the state check and one row per home relay and session', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasClaimReleases(db), true);
  insert(db, {});
  const stored = db.prepare(`SELECT * FROM ${CLAIM_RELEASES_TABLE}`).get();
  assert.equal(stored.state, 'claimed');
  assert.equal(stored.tries, 0);
  assert.equal(stored.called_as, null);
  assert.equal(stored.release_at, null);
  for (const state of CLAIM_RELEASE_STATES) insert(db, { conversation_id: `conv-${state}`, state });
  assert.throws(() => insert(db, { conversation_id: 'conv-lost', state: 'lost' }), /CHECK/);
  // The key is (home_relay_id, conversation_id): the same session on another home is its own row.
  assert.throws(() => insert(db, {}), /UNIQUE|PRIMARY/);
  insert(db, { home_relay_id: 'relay-b' });
  assert.throws(() => insert(db, { conversation_id: 'conv-2', claimed_at: null }), /NOT NULL/);
  const keys = db.prepare(`SELECT home_relay_id, conversation_id FROM ${CLAIM_RELEASES_TABLE} WHERE conversation_id = 'conv-1' ORDER BY home_relay_id`).all();
  assert.deepEqual(keys.map((row) => row.home_relay_id), ['relay-a', 'relay-b']);
});

test('the file runs on its own against a database path and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0059-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0059();
    db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'kept', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: 1 });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-1'`).get().title, 'kept');
    assert.equal(after.prepare(`SELECT COUNT(*) AS n FROM ${CLAIM_RELEASES_TABLE}`).get().n, 0);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
