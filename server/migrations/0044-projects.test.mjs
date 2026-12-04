import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { PROJECT_INDEXES, PROJECT_TABLES, hasProjectTables, migrate, migrateProjects } from './0044-projects.mjs';
import { PROJECT_FILING_TRIGGERS } from './0047-project-filings.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
const indexNames = (db) => new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all().map((row) => row.name));

/** A database as 0043 left it: the full schema without the project tables. */
function before0044() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const name of PROJECT_FILING_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  for (const table of PROJECT_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  if (columns(db, 'conversations').includes('project_ref_json')) db.exec('ALTER TABLE conversations DROP COLUMN project_ref_json');
  return db;
}

// What the next migration adds on every relay; 0044 must not depend on it
// nor trip over it.
function addLaterTables(db) {
  const present = columns(db, 'conversations');
  if (!present.includes('project_ref_json')) db.exec(`ALTER TABLE conversations ADD COLUMN project_ref_json TEXT`);
  db.exec(`CREATE TABLE IF NOT EXISTS project_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
    home_relay_id TEXT NOT NULL, project_id TEXT NOT NULL, write_id TEXT NOT NULL, body_json TEXT NOT NULL,
    queued_at TEXT NOT NULL)`);
}

test('0044 creates every table and index; a second run changes nothing', () => {
  const db = before0044();
  assert.equal(hasProjectTables(db), false);
  assert.deepEqual(migrateProjects(db), { applied: true, tablesCreated: PROJECT_TABLES.length });
  assert.equal(hasProjectTables(db), true);
  const indexes = indexNames(db);
  for (const name of PROJECT_INDEXES) assert.ok(indexes.has(name), name);
  assert.deepEqual(migrateProjects(db), { applied: false, tablesCreated: 0 });
});

test('the boot schema runs it: a new database has the tables', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasProjectTables(db), true);
  assert.deepEqual(migrateProjects(db), { applied: false, tablesCreated: 0 });
});

test('the columns the later slices need are there from the start', () => {
  const db = before0044();
  migrateProjects(db);
  const expect = {
    projects: ['id', 'key', 'name', 'goal', 'state', 'paused_until', 'pause_note', 'rules_md', 'repo_json', 'stale_days',
      'created_by_json', 'created_at', 'updated_at', 'archived_at', 'moving_at', 'version'],
    project_milestones: ['id', 'project_id', 'position', 'key', 'title', 'goal', 'state', 'closed_by_json', 'closed_at',
      'version', 'created_at', 'updated_at'],
    project_slices: ['id', 'project_id', 'milestone_id', 'position', 'key', 'title', 'state', 'owner_verifies',
      'depends_on_json', 'notes_md', 'spec_ref', 'implemented_json', 'verified_json', 'commit_check', 'commit_checked_at',
      'claimed_json', 'implementers_json', 'version', 'created_at', 'updated_at'],
    project_links: ['id', 'project_id', 'slice_id', 'kind', 'relay_id', 'ref', 'title', 'added_by_json', 'added_at'],
    project_groups: ['project_id', 'relay_id', 'group_id', 'added_by_json', 'added_at'],
    project_history: ['seq', 'project_id', 'at', 'actor_json', 'action', 'milestone_id', 'slice_id', 'before_json',
      'after_json', 'write_id', 'queued_at'],
    project_write_results: ['project_id', 'write_id', 'outcome_json', 'at'],
    project_redirects: ['id', 'key', 'home_relay_id', 'moved_at'],
    project_tombstones: ['id', 'key', 'deleted_at'],
    project_verifications: ['id', 'project_id', 'slice_id', 'slice_version', 'evidence_json', 'requested_by_json',
      'state', 'created_at', 'decided_at', 'decided_by_json'],
  };
  for (const [table, names] of Object.entries(expect)) assert.deepEqual(columns(db, table), names, table);
  assert.ok(!columns(db, 'conversations').includes('project_ref_json'), 'nothing on conversations');
});

test('history: seq is AUTOINCREMENT, and a write id is unique per project only when set', () => {
  const db = before0044();
  migrateProjects(db);
  const sql = db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'project_history'`).get().sql;
  assert.match(sql, /seq\s+INTEGER PRIMARY KEY AUTOINCREMENT/);
  const add = db.prepare(`INSERT INTO project_history (project_id, at, actor_json, action, write_id) VALUES (?, 'now', '{}', 'x', ?)`);
  add.run('prj_a', null);
  add.run('prj_a', null);
  add.run('prj_a', 'w1');
  add.run('prj_b', 'w1');
  assert.throws(() => add.run('prj_a', 'w1'), /UNIQUE/);
});

test('keys are unique ignoring case; positions are not unique', () => {
  const db = before0044();
  migrateProjects(db);
  const project = db.prepare(`INSERT INTO projects (id, key, name, created_by_json, created_at, updated_at) VALUES (?, ?, 'n', '{}', 'now', 'now')`);
  project.run('prj_1', 'alpha');
  assert.throws(() => project.run('prj_2', 'ALPHA'), /UNIQUE/);
  const slice = db.prepare(`INSERT INTO project_slices (id, project_id, milestone_id, position, key, title, created_at, updated_at) VALUES (?, 'prj_1', 'mst_1', 1, ?, 't', 'now', 'now')`);
  slice.run('slc_1', 'one');
  slice.run('slc_2', 'two');
  assert.throws(() => slice.run('slc_3', 'ONE'), /UNIQUE/);
});

test('it runs with and without the next migration\'s tables, in either order', () => {
  const withLater = before0044();
  addLaterTables(withLater);
  assert.equal(migrateProjects(withLater).applied, true);
  assert.equal(migrateProjects(withLater).applied, false);

  const laterAfter = before0044();
  migrateProjects(laterAfter);
  addLaterTables(laterAfter);
  addLaterTables(laterAfter);
  assert.equal(migrateProjects(laterAfter).applied, false);
  assert.equal(hasProjectTables(laterAfter), true);
});

test('a database file from before upgrades in place and keeps its rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0044-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0044();
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES ('conv-a', 'kept', 'agent', 'now', 'now')`).run();
    db.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, tablesCreated: PROJECT_TABLES.length });
    assert.deepEqual(migrate(file), { applied: false, tablesCreated: 0 });
    const after = new Database(file, { readonly: true });
    assert.equal(after.prepare(`SELECT title FROM conversations WHERE id = 'conv-a'`).get().title, 'kept');
    assert.equal(hasProjectTables(after), true);
    after.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a lost index comes back on the next run', () => {
  const db = before0044();
  migrateProjects(db);
  db.exec('DROP INDEX idx_project_history_write');
  assert.deepEqual(migrateProjects(db), { applied: true, tablesCreated: 0 });
  assert.ok(indexNames(db).has('idx_project_history_write'));
});
