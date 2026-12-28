'use strict';

/**
 * Migration: a pipeline's "Agent edits keep agents may run" owner setting and
 * the open card of an agent edit that turned "Agents may run and control" off
 * (server/services/pipeline-service.mjs, the agent access part).
 *
 * `pipeline_agent_edits` holds one row per pipeline whose setting was ever set
 * or whose switch an agent edit turned off:
 * - `keep` (0 or 1): saves by agents with an edit grant for this pipeline
 *   (its maintainer too) leave the switch as it is. A pipeline without a row
 *   has it off.
 * - `keep_at`, `keep_by_json`: when and by whom the setting last changed.
 * - `off_card_json`: the open owner card of the last switch-off (its card id,
 *   the rev, the pipelines turned off), or NULL.
 *
 * A separate table, not columns of pipeline_agent_access: a row there means
 * the switch was set, and this setting must not create one.
 *
 * Additive and idempotent: one table. Safe to run on every boot. Rolling
 * back needs no data change: older code ignores the table, so every agent
 * edit turns the switch off again. To remove it by hand:
 *   DROP TABLE IF EXISTS pipeline_agent_edits;
 *
 * Usage: node server/migrations/0085-pipeline-agent-edits-keep.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_AGENT_EDITS_TABLE = 'pipeline_agent_edits';

export function hasPipelineAgentEdits(db) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PIPELINE_AGENT_EDITS_TABLE);
}

export function migratePipelineAgentEdits(db) {
  if (hasPipelineAgentEdits(db)) return { applied: false, tablesCreated: 0 };
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PIPELINE_AGENT_EDITS_TABLE} (
      pipeline_id TEXT PRIMARY KEY,
      keep INTEGER NOT NULL DEFAULT 0,
      keep_at TEXT,
      keep_by_json TEXT,
      off_card_json TEXT
    );
  `);
  return { applied: true, tablesCreated: 1 };
}

/** The down path: drops the table; every agent edit turns the switch off again. */
export function revertPipelineAgentEdits(db) {
  if (!hasPipelineAgentEdits(db)) return { reverted: false };
  db.exec(`DROP TABLE IF EXISTS ${PIPELINE_AGENT_EDITS_TABLE}`);
  return { reverted: true };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineAgentEdits(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0085 on ${dbPath}`);
    console.log(result.applied ? '  pipeline agent edits: table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0085 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
