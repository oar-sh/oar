'use strict';

/**
 * Migration: the changes agents made to the pipelines overview (relay_tool
 * organize_pipelines, pipeline-org-agents.mjs), one row each, for the
 * owner's Inbox notice and its Undo.
 *
 * - `pipeline_org_agent_changes`: who (`actor_json`, the agent's session),
 *   what (`change_json`), how to take it back (`undo_json`), the pipeline or
 *   group it touched, and `notice_state`: open (in the Inbox), seen (OK) or
 *   undone.
 *
 * No REFERENCES clause, as for 0088. Additive and idempotent: one table.
 * Safe to run on every boot. There is no revert. An older OAR does not start
 * on schema 90: it stops with exit code 78 and DB_SCHEMA_NEWER and changes
 * nothing, so the only way back is restoring the backup made before the
 * update.
 *
 * Usage: node server/migrations/0090-pipeline-org-agent-changes.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_ORG_AGENT_CHANGES_TABLE = 'pipeline_org_agent_changes';

export function hasPipelineOrgAgentChanges(db) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PIPELINE_ORG_AGENT_CHANGES_TABLE);
}

export function migratePipelineOrgAgentChanges(db) {
  if (hasPipelineOrgAgentChanges(db)) return { applied: false, tablesCreated: 0 };
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PIPELINE_ORG_AGENT_CHANGES_TABLE} (
      id           TEXT PRIMARY KEY,
      at           TEXT NOT NULL,
      actor_json   TEXT NOT NULL,
      pipeline_id  TEXT,
      group_id     TEXT,
      change_json  TEXT NOT NULL,
      undo_json    TEXT NOT NULL,
      notice_state TEXT NOT NULL DEFAULT 'open' CHECK (notice_state IN ('open', 'seen', 'undone'))
    );
    CREATE INDEX IF NOT EXISTS idx_pipeline_org_agent_changes_state ON ${PIPELINE_ORG_AGENT_CHANGES_TABLE} (notice_state, at);
  `);
  return { applied: true, tablesCreated: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineOrgAgentChanges(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0090 on ${dbPath}`);
    console.log(result.applied ? '  pipeline agent changes: 1 table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0090 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
