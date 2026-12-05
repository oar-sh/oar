import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { PROJECT_USAGE_PEERS_TABLE, PROJECT_USAGE_TURNS_TABLE, hasProjectUsage, migrate, migrateProjectUsage } from './0050-project-usage.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`).all(PROJECT_USAGE_TURNS_TABLE).map((row) => row.name);
const triggers = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND (tbl_name = 'turn_token_usage' OR tbl_name LIKE 'project_usage_%')`).all();

/** A database as 0049 left it. */
function before0050() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${PROJECT_USAGE_TURNS_TABLE}; DROP TABLE ${PROJECT_USAGE_PEERS_TABLE}`);
  return db;
}

test('0050 makes the two tables and the index once; a second run changes nothing', () => {
  const db = before0050();
  assert.equal(hasProjectUsage(db), false);
  assert.deepEqual(migrateProjectUsage(db), { applied: true, tablesCreated: 2 });
  assert.equal(hasProjectUsage(db), true);
  assert.deepEqual(columns(db, PROJECT_USAGE_TURNS_TABLE), [
    'turn_id', 'run_id', 'model', 'home_relay_id', 'project_id', 'slice_id', 'provider', 'billing', 'at', 'day',
    'input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens', 'cost_usd', 'cost_source', 'cost_unknown', 'filed_at',
  ]);
  assert.deepEqual(columns(db, PROJECT_USAGE_PEERS_TABLE), ['project_id', 'relay_id', 'at', 'usage_json']);
  assert.ok(indexes(db).includes('idx_project_usage_turns_project'));
  assert.deepEqual(migrateProjectUsage(db), { applied: false, tablesCreated: 0 });
  // Tables only: nothing runs when a turn row is written.
  assert.deepEqual(triggers(db), []);
});

test('one table missing: that one only; rows of the other kept; a lost index comes back', () => {
  const db = before0050();
  migrateProjectUsage(db);
  db.prepare(`INSERT INTO ${PROJECT_USAGE_PEERS_TABLE} (project_id, relay_id, at, usage_json) VALUES ('prj_a', 'relay-a', 'x', '{}')`).run();
  db.exec(`DROP TABLE ${PROJECT_USAGE_TURNS_TABLE}`);
  assert.deepEqual(migrateProjectUsage(db), { applied: true, tablesCreated: 1 });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_USAGE_PEERS_TABLE}`).get().n, 1);
  db.exec('DROP INDEX idx_project_usage_turns_project');
  migrateProjectUsage(db);
  assert.ok(indexes(db).includes('idx_project_usage_turns_project'));
});

test('nothing is copied from before: turn rows booked earlier stay unfiled', () => {
  const db = before0050();
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at, project_ref_json) VALUES ('conv-a', 'a', 'x', 'x', ?)`)
    .run(JSON.stringify({ homeRelayId: 'relay-home', projectId: 'prj_walnut', sliceId: 'slc_parser' }));
  db.prepare(`INSERT INTO turn_token_usage (turn_id, run_id, model, conversation_id, provider, billing, at, day, input_tokens, updated_at) VALUES ('t1', '', 'm', 'conv-a', 'cursor', '', 'x', '2026-12-01', 5, 'x')`).run();
  migrateProjectUsage(db);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_USAGE_TURNS_TABLE}`).get().n, 0);
});

test('the boot schema runs it; one filing per turn, run and model; one kept answer per project and relay', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const filing = db.prepare(`INSERT INTO ${PROJECT_USAGE_TURNS_TABLE} (turn_id, run_id, model, home_relay_id, project_id, at, day, filed_at) VALUES ('t1', 'r1', 'm', 'relay-a', 'prj_a', 'x', '2026-12-01', 'x')`);
  filing.run();
  assert.throws(() => filing.run(), /UNIQUE|PRIMARY/);
  const kept = db.prepare(`INSERT INTO ${PROJECT_USAGE_PEERS_TABLE} (project_id, relay_id, at, usage_json) VALUES ('prj_a', 'relay-a', 'x', '{}')`);
  kept.run();
  assert.throws(() => kept.run(), /UNIQUE|PRIMARY/);
});

test('the file runs on its own against a database path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0050-'));
  try {
    const file = path.join(dir, 'oar.db');
    new Database(file).close();
    assert.equal(migrate(file).applied, true);
    assert.equal(migrate(file).applied, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
