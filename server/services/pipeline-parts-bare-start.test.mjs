import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { holdsStartupOnly } from './database-file.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createRemoteRelayRegistry } from './remote-relay-registry-service.mjs';

// A bare start writes nothing: the boot's pipelines recover() on a new
// database finds no relay id stored, so it builds no parts and makes no id;
// a later start of an earlier version can then set that database aside
// (database-file.mjs holdsStartupOnly). The first use makes the id, and the
// parts carry it. server-runtime wires the parts like this.

const QUIET = { warn() {}, log() {} };
const ID_KEY = 'relay_instance_id';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-bare-start-'));
  const file = path.join(dir, 'oar.db');
  const db = new Database(file);
  db.pragma('synchronous = OFF');
  applySchema(db);
  const upsert = db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
  const registry = createRemoteRelayRegistry({
    readSetting: (key) => db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? null,
    writeSetting: (key, value) => upsert.run(key, value, new Date().toISOString()),
    client: { request: async () => ({}) },
    logger: QUIET,
  });
  const built = [];
  const parts = createPipelineParts({
    db,
    selfRelayId: () => registry.instanceId(),
    peekSelfRelayId: () => registry.instanceId({ create: false }),
    relayEvents: { usePipelineBus: () => built.push('bus') },
    later: () => {},
    logger: QUIET,
  });
  t.after(() => {
    parts.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const settingKeys = () => db.prepare('SELECT key FROM app_settings ORDER BY key').all().map((row) => row.key);
  return { db, file, registry, parts, built, settingKeys };
}

test('the registry peek reads the relay id and never makes one', (t) => {
  const { registry, settingKeys } = setup(t);
  assert.equal(registry.instanceId({ create: false }), '');
  assert.ok(!settingKeys().includes(ID_KEY), 'a peek wrote the relay id');
  const made = registry.instanceId();
  assert.ok(made);
  assert.equal(registry.instanceId({ create: false }), made);
});

test('a new database: recover() builds nothing and writes nothing; the first use makes the id and the parts carry it', (t) => {
  const { db, file, registry, parts, built, settingKeys } = setup(t);
  const before = settingKeys();

  assert.deepEqual(parts.recover(), { restored: 0 });
  assert.deepEqual(settingKeys(), before, 'recover() on a new database wrote app_settings');
  assert.deepEqual(built, [], 'recover() on a new database built the pipeline parts');
  assert.equal(holdsStartupOnly(Database, file), true, 'a bare start left more than start-up settings');

  // The first use: the id is made then, and it is the parts' own.
  const made = parts.service().create({ kind: 'person' }, { key: 'probe' });
  const stored = JSON.parse(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(ID_KEY)?.value ?? '""');
  assert.ok(stored, 'the first use made no relay id');
  assert.equal(registry.instanceId({ create: false }), stored);
  assert.equal(db.prepare('SELECT home_relay_id FROM pipelines WHERE id = ?').get(made.pipelineId)?.home_relay_id, stored);
  assert.equal(parts.selfRelayId(), stored);
  assert.deepEqual(built, ['bus']);
  // Used now: never set aside as a start's database.
  assert.equal(holdsStartupOnly(Database, file), false, 'a used database still reads as start-up only');

  // With the id stored, the next boot's recover() runs on the same parts.
  assert.deepEqual(parts.recover(), { restored: 0 });
  assert.deepEqual(built, ['bus']);
});

test('a database with a stored relay id: recover() builds the parts with that id', (t) => {
  const { registry, parts, built } = setup(t);
  const id = registry.instanceId();
  assert.deepEqual(parts.recover(), { restored: 0 });
  assert.deepEqual(built, ['bus']);
  assert.equal(parts.selfRelayId(), id);
});
