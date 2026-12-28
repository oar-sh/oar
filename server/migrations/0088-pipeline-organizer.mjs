'use strict';

/**
 * Migration: the pipeline organizer, the owner's view of this relay's
 * pipelines (server/services/pipeline-organizer.mjs). None of it is in the
 * pipeline text; a change makes no revision.
 *
 * - `pipeline_org_pins`: one row per pinned pipeline, `position` 0-based and
 *   dense after every write.
 * - `pipeline_org_tags`: the owner's tags of a pipeline, normalised, with
 *   who added them (`{kind:'person'}`).
 * - `pipeline_org_quick`: the Quick switches bar in order: a pipeline and one
 *   of a control key, `agents_may_run` or `pause`.
 * - `pipeline_owner_pause`: the owner's pause switch. A pipeline is paused
 *   when its file (`run.paused`) or this switch says so; `epoch` grows by one
 *   each time it is switched on (the triggers' skipped-row dedupe).
 *
 * No REFERENCES clause, as for the other pipeline tables: the relay runs
 * with foreign keys on, and these rows must never block a pipelines write.
 *
 * Rows are keyed by `pipeline_id`, so a rename keeps them; the soft delete
 * drops them in its transaction, and a key made again starts clean. The
 * overview's sort is an app setting (`pipelines_overview_sort`), no table.
 *
 * Additive and idempotent: four tables and an index. Safe to run on every
 * boot. There is no revert. An older OAR does not start on schema 88: it
 * stops with exit code 78 and DB_SCHEMA_NEWER and changes nothing, so the
 * only way back is restoring the backup made before the update.
 *
 * Usage: node server/migrations/0088-pipeline-organizer.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_ORG_PINS_TABLE = 'pipeline_org_pins';
export const PIPELINE_ORG_TAGS_TABLE = 'pipeline_org_tags';
export const PIPELINE_ORG_QUICK_TABLE = 'pipeline_org_quick';
export const PIPELINE_OWNER_PAUSE_TABLE = 'pipeline_owner_pause';
const TABLES = [PIPELINE_ORG_PINS_TABLE, PIPELINE_ORG_TAGS_TABLE, PIPELINE_ORG_QUICK_TABLE, PIPELINE_OWNER_PAUSE_TABLE];

export function hasPipelineOrganizer(db) {
  const found = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => '?').join(', ')})`).all(...TABLES);
  return found.length === TABLES.length;
}

export function migratePipelineOrganizer(db) {
  if (hasPipelineOrganizer(db)) return { applied: false, tablesCreated: 0 };
  const before = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${TABLES.map(() => '?').join(', ')})`).get(...TABLES).n;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PIPELINE_ORG_PINS_TABLE} (
      pipeline_id TEXT PRIMARY KEY,
      position    INTEGER NOT NULL,
      pinned_at   TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${PIPELINE_ORG_TAGS_TABLE} (
      pipeline_id   TEXT NOT NULL,
      tag           TEXT NOT NULL,
      added_at      TEXT NOT NULL,
      added_by_json TEXT NOT NULL,
      PRIMARY KEY (pipeline_id, tag)
    );
    CREATE INDEX IF NOT EXISTS pipeline_org_tags_tag ON ${PIPELINE_ORG_TAGS_TABLE}(tag);
    CREATE TABLE IF NOT EXISTS ${PIPELINE_ORG_QUICK_TABLE} (
      id          TEXT PRIMARY KEY,
      pipeline_id TEXT NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN ('control', 'agents_may_run', 'pause')),
      control_key TEXT NOT NULL DEFAULT '',
      position    INTEGER NOT NULL,
      added_at    TEXT NOT NULL,
      UNIQUE (pipeline_id, kind, control_key)
    );
    CREATE TABLE IF NOT EXISTS ${PIPELINE_OWNER_PAUSE_TABLE} (
      pipeline_id     TEXT PRIMARY KEY,
      paused          INTEGER NOT NULL CHECK (paused IN (0, 1)),
      epoch           INTEGER NOT NULL DEFAULT 0,
      updated_at      TEXT NOT NULL,
      updated_by_json TEXT NOT NULL
    );
  `);
  return { applied: true, tablesCreated: TABLES.length - before };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineOrganizer(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0088 on ${dbPath}`);
    console.log(result.applied ? `  pipeline organizer: ${result.tablesCreated} tables created` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0088 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
