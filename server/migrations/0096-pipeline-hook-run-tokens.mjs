'use strict';

/**
 * Migration: run tokens of webhook runs (server/services/pipeline-hook-runs.mjs).
 *
 * `pipeline_hook_run_tokens` holds one row per run a webhook call started:
 * the run, the hook that started it, and the SHA-256 (hex) of the run token
 * the call's 202 answer showed once. The token itself is never stored. With
 * it the caller reads the run's state and settles the gates the pipeline
 * opens to hooks. A row goes when its hook's secret is rotated or the hook
 * deleted, and 24 hours after its run ended.
 *
 * Additive and idempotent: one table and its index. Safe to run on every
 * boot. Older code ignores the table. revertPipelineHookRunTokens drops it.
 *
 * Usage: node server/migrations/0096-pipeline-hook-run-tokens.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_HOOK_RUN_TOKENS_TABLE = 'pipeline_hook_run_tokens';

const CREATE = `
  CREATE TABLE ${PIPELINE_HOOK_RUN_TOKENS_TABLE} (
    run_id        TEXT PRIMARY KEY,
    hook_id       TEXT NOT NULL,
    token_sha256  TEXT NOT NULL,
    created_at    TEXT NOT NULL
  )`;
const INDEX = `CREATE INDEX IF NOT EXISTS idx_pipeline_hook_run_tokens_hook ON ${PIPELINE_HOOK_RUN_TOKENS_TABLE}(hook_id)`;

const tableExists = (db, name) => !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);

export function hasPipelineHookRunTokens(db) {
  return tableExists(db, PIPELINE_HOOK_RUN_TOKENS_TABLE);
}

export function migratePipelineHookRunTokens(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!tableExists(db, PIPELINE_HOOK_RUN_TOKENS_TABLE)) {
      db.exec(CREATE);
      tablesCreated += 1;
    }
    db.exec(INDEX);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function revertPipelineHookRunTokens(db) {
  if (!tableExists(db, PIPELINE_HOOK_RUN_TOKENS_TABLE)) return { reverted: false };
  db.exec(`DROP TABLE ${PIPELINE_HOOK_RUN_TOKENS_TABLE}`);
  return { reverted: true };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineHookRunTokens(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0096 on ${dbPath}`);
    console.log(result.applied ? '  pipeline hook run tokens: table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0096 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
