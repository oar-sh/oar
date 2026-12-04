'use strict';

/**
 * Migration: projects on their home relay (the tracker's tables).
 *
 * A project lives on one relay, its home. These tables hold it there:
 *
 * - `projects`: one row per project. `id` is random and prefixed (`prj_`),
 *   never changed and never reused; `key` is a short lowercase name, unique
 *   on this relay ignoring case. `state` is `draft` | `active` | `paused` |
 *   `done`; `archived_at` marks an archived project (read-only, hidden from
 *   lists) and `moving_at` one whose home is being changed. `version` goes
 *   up on every write (compare-and-set).
 * - `project_milestones` and `project_slices`: the two ordered levels, with
 *   dense positions 1..n per parent (no unique index: a renumbering in place
 *   would trip it). Milestone and slice keys are unique within their project,
 *   ignoring case. A slice keeps who claimed it (`claimed_json`), every
 *   lineage that set it implemented since it was last ready or reopened
 *   (`implementers_json`), and its evidence.
 * - `project_links`, `project_groups`: what is attached to a project.
 * - `project_history`: append-only, ordered by `seq` (never by `at`: relays'
 *   clocks differ). `write_id` makes a repeated write a no-op; `queued_at` is
 *   the caller's clock for a write that waited.
 * - `project_write_results`: the outcome of every write that carried a
 *   `write_id`, applied or refused.
 * - `project_redirects` and `project_tombstones`: what is left of a project
 *   that moved to another relay or was deleted, so a late reference gets an
 *   answer instead of "not found".
 * - `project_verifications`: verifications that wait on the owner.
 *
 * Every relay reference (`relay_id`, and `relayId` inside the JSON columns)
 * is the relay's instance id, never a pairing entry id; there is no "null
 * means this relay".
 *
 * Additive and idempotent. Safe to run on every boot. Rolling back needs no
 * data change: older code ignores the tables.
 *
 * Usage: node server/migrations/0044-projects.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PROJECT_TABLES = Object.freeze([
  'projects',
  'project_milestones',
  'project_slices',
  'project_links',
  'project_groups',
  'project_history',
  'project_write_results',
  'project_redirects',
  'project_tombstones',
  'project_verifications',
]);

export const PROJECT_INDEXES = Object.freeze([
  'idx_projects_key',
  'idx_project_milestones_key',
  'idx_project_milestones_order',
  'idx_project_slices_key',
  'idx_project_slices_order',
  'idx_project_links_project',
  'idx_project_history_project',
  'idx_project_history_write',
  'idx_project_write_results_at',
  'idx_project_write_results_write',
  'idx_project_redirects_key',
  'idx_project_tombstones_key',
  'idx_project_verifications_slice',
]);

export const PROJECTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS projects (
    id              TEXT PRIMARY KEY,
    key             TEXT NOT NULL,
    name            TEXT NOT NULL,
    goal            TEXT NOT NULL DEFAULT '',
    state           TEXT NOT NULL DEFAULT 'active',
    paused_until    TEXT,
    pause_note      TEXT NOT NULL DEFAULT '',
    rules_md        TEXT NOT NULL DEFAULT '',
    repo_json       TEXT,
    stale_days      INTEGER NOT NULL DEFAULT 3,
    created_by_json TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    archived_at     TEXT,
    moving_at       TEXT,
    version         INTEGER NOT NULL DEFAULT 1
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_key ON projects(key COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS project_milestones (
    id             TEXT PRIMARY KEY,
    project_id     TEXT NOT NULL,
    position       INTEGER NOT NULL,
    key            TEXT NOT NULL,
    title          TEXT NOT NULL,
    goal           TEXT NOT NULL DEFAULT '',
    state          TEXT NOT NULL DEFAULT 'open',
    closed_by_json TEXT,
    closed_at      TEXT,
    version        INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_project_milestones_key
    ON project_milestones(project_id, key COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_project_milestones_order
    ON project_milestones(project_id, position);

  CREATE TABLE IF NOT EXISTS project_slices (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    milestone_id      TEXT NOT NULL,
    position          INTEGER NOT NULL,
    key               TEXT NOT NULL,
    title             TEXT NOT NULL,
    state             TEXT NOT NULL DEFAULT 'planned',
    owner_verifies    INTEGER NOT NULL DEFAULT 0,
    depends_on_json   TEXT NOT NULL DEFAULT '[]',
    notes_md          TEXT NOT NULL DEFAULT '',
    spec_ref          TEXT NOT NULL DEFAULT '',
    implemented_json  TEXT,
    verified_json     TEXT,
    commit_check      TEXT NOT NULL DEFAULT 'none',
    commit_checked_at TEXT,
    claimed_json      TEXT,
    implementers_json TEXT NOT NULL DEFAULT '[]',
    version           INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_project_slices_key
    ON project_slices(project_id, key COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_project_slices_order
    ON project_slices(milestone_id, position);

  CREATE TABLE IF NOT EXISTS project_links (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id    TEXT NOT NULL,
    slice_id      TEXT,
    kind          TEXT NOT NULL,
    relay_id      TEXT,
    ref           TEXT NOT NULL,
    title         TEXT NOT NULL DEFAULT '',
    added_by_json TEXT NOT NULL,
    added_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_links_project ON project_links(project_id, slice_id);

  CREATE TABLE IF NOT EXISTS project_groups (
    project_id    TEXT NOT NULL,
    relay_id      TEXT NOT NULL,
    group_id      TEXT NOT NULL,
    added_by_json TEXT NOT NULL,
    added_at      TEXT NOT NULL,
    PRIMARY KEY (project_id, relay_id, group_id)
  );

  CREATE TABLE IF NOT EXISTS project_history (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id   TEXT NOT NULL,
    at           TEXT NOT NULL,
    actor_json   TEXT NOT NULL,
    action       TEXT NOT NULL,
    milestone_id TEXT,
    slice_id     TEXT,
    before_json  TEXT,
    after_json   TEXT,
    write_id     TEXT,
    queued_at    TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_history_project ON project_history(project_id, seq);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_project_history_write
    ON project_history(project_id, write_id) WHERE write_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS project_write_results (
    project_id   TEXT NOT NULL,
    write_id     TEXT NOT NULL,
    outcome_json TEXT NOT NULL,
    at           TEXT NOT NULL,
    PRIMARY KEY (project_id, write_id)
  );
  CREATE INDEX IF NOT EXISTS idx_project_write_results_at ON project_write_results(at);
  CREATE INDEX IF NOT EXISTS idx_project_write_results_write ON project_write_results(write_id);

  CREATE TABLE IF NOT EXISTS project_redirects (
    id            TEXT PRIMARY KEY,
    key           TEXT NOT NULL,
    home_relay_id TEXT NOT NULL,
    moved_at      TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_redirects_key ON project_redirects(key COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS project_tombstones (
    id         TEXT PRIMARY KEY,
    key        TEXT NOT NULL,
    deleted_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_project_tombstones_key ON project_tombstones(key COLLATE NOCASE);

  CREATE TABLE IF NOT EXISTS project_verifications (
    id                TEXT PRIMARY KEY,
    project_id        TEXT NOT NULL,
    slice_id          TEXT NOT NULL,
    slice_version     INTEGER NOT NULL,
    evidence_json     TEXT NOT NULL,
    requested_by_json TEXT NOT NULL,
    state             TEXT NOT NULL DEFAULT 'pending',
    created_at        TEXT NOT NULL,
    decided_at        TEXT,
    decided_by_json   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_project_verifications_slice
    ON project_verifications(project_id, slice_id, state);
`;

function present(db, type, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name = ?`).get(type, name);
}

export function hasProjectTables(db) {
  try {
    return PROJECT_TABLES.every((name) => present(db, 'table', name));
  } catch {
    return false;
  }
}

export function migrateProjects(db) {
  const missingTables = PROJECT_TABLES.filter((name) => !present(db, 'table', name));
  const missingIndexes = PROJECT_INDEXES.filter((name) => !present(db, 'index', name));
  if (!missingTables.length && !missingIndexes.length) return { applied: false, tablesCreated: 0 };
  db.transaction(() => db.exec(PROJECTS_SCHEMA))();
  return { applied: true, tablesCreated: missingTables.length };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateProjects(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    // The given path, else the database in server/data (oar.db, else the
    // name before 0.9.20); never a new one.
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0044 on ${dbPath}`);
    console.log(result.applied ? `  projects: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0044 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
