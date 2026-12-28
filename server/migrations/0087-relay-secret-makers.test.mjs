import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { RELAY_SECRETS_TABLE, migrateRelaySecrets } from './0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from './0077-relay-secret-description.mjs';
import { hasRelaySecretMakers, migrateRelaySecretMakers, revertRelaySecretMakers } from './0087-relay-secret-makers.mjs';
import { SCHEMA_VERSION, applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${RELAY_SECRETS_TABLE})`).all().map((entry) => entry.name);

test('0087: a fresh schema has both columns; a second run changes nothing', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasRelaySecretMakers(db), true);
  assert.ok(columns(db).includes('created_by_json'));
  assert.ok(columns(db).includes('agents_may_replace'));
  assert.deepEqual(migrateRelaySecretMakers(db), { applied: false, columnsAdded: 0 });
  assert.ok(SCHEMA_VERSION >= 87);
  db.close();
});

test('0087: existing rows read null and 0; the revert drops both columns, twice is a no-op', () => {
  const db = new Database(':memory:');
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  db.prepare(`INSERT INTO ${RELAY_SECRETS_TABLE} (name, value, created_at, updated_at) VALUES ('DEMO_KEY', 'demo-value-123', 'x', 'x')`).run();
  assert.deepEqual(migrateRelaySecretMakers(db), { applied: true, columnsAdded: 2 });
  assert.deepEqual(
    db.prepare(`SELECT created_by_json, agents_may_replace FROM ${RELAY_SECRETS_TABLE}`).get(),
    { created_by_json: null, agents_may_replace: 0 },
  );
  assert.deepEqual(revertRelaySecretMakers(db), { reverted: true });
  assert.equal(hasRelaySecretMakers(db), false);
  assert.deepEqual(columns(db), ['name', 'value', 'created_at', 'updated_at', 'last_used_at', 'description']);
  assert.equal(db.prepare(`SELECT value FROM ${RELAY_SECRETS_TABLE}`).get().value, 'demo-value-123');
  assert.deepEqual(revertRelaySecretMakers(db), { reverted: false });
  db.close();
});

test('0087: without relay_secrets nothing happens', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migrateRelaySecretMakers(db), { applied: false, columnsAdded: 0 });
  assert.equal(hasRelaySecretMakers(db), false);
  db.close();
});
