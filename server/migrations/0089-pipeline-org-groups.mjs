'use strict';

/**
 * Migration: the owner's named groups of pipelines (pipeline-org-families.mjs),
 * the overview's "Group by: group". None of it is in the pipeline text; a
 * change makes no revision.
 *
 * - `pipeline_org_groups`: a group, `parent_id` null at the top or the id of
 *   a top group (one level of sub-groups), `position` 0-based among its
 *   siblings, `collapsed` 0/1, who made it (`{kind:'person'}` or an agent).
 * - `pipeline_org_group_members`: one row per pipeline in a group (one group
 *   each), `position` 0-based in the group.
 *
 * No REFERENCES clause, as for 0088. A soft delete drops the pipeline's
 * membership in its transaction; families are computed, never stored.
 *
 * Additive and idempotent: two tables. Safe to run on every boot. There is
 * no revert. An older OAR does not start on schema 89: it stops with exit
 * code 78 and DB_SCHEMA_NEWER and changes nothing, so the only way back is
 * restoring the backup made before the update.
 *
 * Usage: node server/migrations/0089-pipeline-org-groups.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_ORG_GROUPS_TABLE = 'pipeline_org_groups';
export const PIPELINE_ORG_MEMBERS_TABLE = 'pipeline_org_group_members';
const TABLES = [PIPELINE_ORG_GROUPS_TABLE, PIPELINE_ORG_MEMBERS_TABLE];
const count = (db) => db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (?, ?)`).get(...TABLES).n;

export function hasPipelineOrgGroups(db) {
  return count(db) === TABLES.length;
}

export function migratePipelineOrgGroups(db) {
  const before = count(db);
  if (before === TABLES.length) return { applied: false, tablesCreated: 0 };
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PIPELINE_ORG_GROUPS_TABLE} (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      parent_id       TEXT,
      position        INTEGER NOT NULL,
      collapsed       INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0, 1)),
      created_by_json TEXT NOT NULL,
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${PIPELINE_ORG_MEMBERS_TABLE} (
      pipeline_id TEXT PRIMARY KEY,
      group_id    TEXT NOT NULL,
      position    INTEGER NOT NULL
    );
  `);
  return { applied: true, tablesCreated: TABLES.length - before };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineOrgGroups(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0089 on ${dbPath}`);
    console.log(result.applied ? `  pipeline groups: ${result.tablesCreated} tables created` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0089 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
