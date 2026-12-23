'use strict';

/**
 * Migration: a pipeline's "Agents may run and control" switch
 * (server/services/pipeline-service.mjs, the agent access part).
 *
 * `pipeline_agent_access` holds one row per pipeline whose switch was ever
 * set: whether agents may run it and control its runs without a grant
 * (`agents_may_run`, 0 or 1), when it last changed, who changed it
 * (`updated_by_json`, the writer record) and why (`reason`: `owner` when the
 * owner set it, `agent_edit` when an agent's edit turned it off). A pipeline
 * without a row has the switch off.
 *
 * Additive and idempotent: one table. Safe to run on every boot. Rolling
 * back needs no data change: older code ignores the table, so every
 * pipeline asks for a grant again. To remove it by hand:
 *   DROP TABLE IF EXISTS pipeline_agent_access;
 *
 * Usage: node server/migrations/0073-pipeline-agent-access.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_AGENT_ACCESS_TABLE = 'pipeline_agent_access';

export function hasPipelineAgentAccess(db) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PIPELINE_AGENT_ACCESS_TABLE);
}

export function migratePipelineAgentAccess(db) {
  if (hasPipelineAgentAccess(db)) return { applied: false, tablesCreated: 0 };
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PIPELINE_AGENT_ACCESS_TABLE} (
      pipeline_id TEXT PRIMARY KEY,
      agents_may_run INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      updated_by_json TEXT NOT NULL DEFAULT '{}',
      reason TEXT NOT NULL DEFAULT 'owner'
    );
  `);
  return { applied: true, tablesCreated: 1 };
}

/** The down path: drops the table; every pipeline's switch reads off again. */
export function revertPipelineAgentAccess(db) {
  if (!hasPipelineAgentAccess(db)) return { reverted: false };
  db.exec(`DROP TABLE IF EXISTS ${PIPELINE_AGENT_ACCESS_TABLE}`);
  return { reverted: true };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineAgentAccess(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0073 on ${dbPath}`);
    console.log(result.applied ? '  pipeline agent access: table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0073 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
