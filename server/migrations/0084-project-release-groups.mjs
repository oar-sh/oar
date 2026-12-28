'use strict';

/**
 * Migration: release groups of a project.
 *
 * `project_release_groups` holds a project's release groups: an open group
 * collects milestones and slices for one release; closing it records the
 * release (version, release commit, optional tag, the shipped slices and the
 * release notes) in `release_json` (services/project-release-groups.mjs).
 *
 * `project_release_members` holds what a group collects. One row per item
 * (PRIMARY KEY project, kind, item), so a slice or milestone sits in one
 * group at most. A slice's own row wins over its milestone's row; a slice row
 * with group_id NULL keeps the slice out of its milestone's group.
 *
 * Additive and idempotent. Safe to run on every boot, after 0044. Rolling
 * back needs no data change: older code ignores the two tables.
 *
 * Usage: node server/migrations/0084-project-release-groups.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const RELEASE_TABLES = Object.freeze(['project_release_groups', 'project_release_members']);

function tableExists(db, name) {
  return !!db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(name);
}

export function hasReleaseTables(db) {
  return RELEASE_TABLES.every((name) => tableExists(db, name));
}

export function migrateReleaseGroups(db) {
  if (!tableExists(db, 'projects')) {
    throw new Error('projects is missing (migration 0044 has not run)');
  }
  if (hasReleaseTables(db)) return { applied: false, tablesCreated: 0 };
  const missing = RELEASE_TABLES.filter((name) => !tableExists(db, name)).length;
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_release_groups (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      key TEXT NOT NULL COLLATE NOCASE,
      title TEXT NOT NULL,
      goal TEXT,
      state TEXT NOT NULL DEFAULT 'open',
      version INTEGER NOT NULL DEFAULT 1,
      release_json TEXT,
      created_by_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_release_groups_key
      ON project_release_groups(project_id, key);
    CREATE INDEX IF NOT EXISTS idx_project_release_groups_position
      ON project_release_groups(project_id, position);
    CREATE TABLE IF NOT EXISTS project_release_members (
      project_id TEXT NOT NULL,
      group_id TEXT,
      kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      added_by_json TEXT,
      added_at TEXT NOT NULL,
      PRIMARY KEY (project_id, kind, item_id)
    );
    CREATE INDEX IF NOT EXISTS idx_project_release_members_group
      ON project_release_members(group_id);
  `);
  return { applied: true, tablesCreated: missing };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateReleaseGroups(db);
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
    console.log(`Migration 0084 on ${dbPath}`);
    console.log(result.applied
      ? `  release groups: tables created ${result.tablesCreated}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0084 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
