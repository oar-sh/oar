'use strict';

/**
 * Migration: pipeline runs and their steps (server/services/pipeline-engine.mjs).
 *
 * `pipeline_runs` has one row per run of a pipeline, and one per trigger
 * that did not start a run (`skipped`, with the reason in `error_json`): its
 * number within the pipeline (`seq`), the pipeline revision it is pinned to
 * (`rev`, read only through the engine's runRevision), its state, how it was
 * started (`trigger_json`), its inputs and outputs, why it failed or was
 * skipped, its holds (`hold_json`, a list of entries: failure, step, paused,
 * ...; the run holds while one is not pending) and its counters (send-backs
 * per segment and item, backward route jumps). `settled_at` is set once the
 * end hooks of an ended run ran (a boot runs them again when it is NULL). `manual_start` marks a queued run that waits for a person's Start
 * (autostart off). The run tree columns are kept open for sub-pipelines:
 * `parent_run_id`, `parent_step_id`, `root_run_id`, `depth` and `pins_json`
 * (NULL, NULL, NULL, 0, NULL for every run without a parent).
 * `dedupe_key` makes a trigger delivered twice start one run: it is unique
 * per pipeline where it is set.
 *
 * `pipeline_steps` has one row per attempt of a segment in a run. A step is
 * keyed by (run_id, segment, item_key, attempt); `item_key` is '' for the
 * run's own scope and NOT NULL on purpose (SQLite treats NULLs as distinct in
 * a UNIQUE index). `parent_step_id` is the step an item step belongs to.
 * A superseded step (a send-back re-ran its segment) keeps its state and gets
 * `superseded_at` / `superseded_by`. `rev` is the pipeline revision the
 * attempt started on (a re-pin of the run changes new attempts only).
 * `handler_json` is the segment handler's own state; `deadline_at` its
 * timeout; `wait_reason` why it waits; `settled_at` as for runs.
 *
 * `relay_event_subscriptions.pipeline_id` is the pipeline a pipeline_changed
 * subscription watches.
 *
 * Additive and idempotent: two tables, their indexes and one column. Safe to
 * run on every boot. Rolling back needs no data change: older code ignores
 * them. To remove them by hand:
 *   DROP TABLE IF EXISTS pipeline_steps;
 *   DROP TABLE IF EXISTS pipeline_runs;
 * (the column stays; older code does not read it).
 *
 * Usage: node server/migrations/0062-pipeline-runs.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_RUNS_TABLE = 'pipeline_runs';
export const PIPELINE_STEPS_TABLE = 'pipeline_steps';
export const PIPELINE_RUN_TABLES = Object.freeze([PIPELINE_RUNS_TABLE, PIPELINE_STEPS_TABLE]);
export const PIPELINE_RUN_STATES = Object.freeze(['queued', 'running', 'holding', 'succeeded', 'failed', 'cancelled', 'skipped']);
export const PIPELINE_STEP_STATES = Object.freeze(['waiting', 'ready', 'running', 'succeeded', 'failed', 'skipped', 'held', 'cancelled']);
export const SUBSCRIPTION_PIPELINE_COLUMN = 'pipeline_id';

const inList = (values) => values.map((value) => `'${value}'`).join(', ');

const CREATE = Object.freeze({
  [PIPELINE_RUNS_TABLE]: `
    CREATE TABLE ${PIPELINE_RUNS_TABLE} (
      id               TEXT PRIMARY KEY,
      pipeline_id      TEXT NOT NULL,
      seq              INTEGER NOT NULL,
      rev              INTEGER NOT NULL,
      state            TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (${inList(PIPELINE_RUN_STATES)})),
      manual_start     INTEGER NOT NULL DEFAULT 0 CHECK (manual_start IN (0, 1)),
      trigger_json     TEXT,
      inputs_json      TEXT NOT NULL DEFAULT '{}',
      outputs_json     TEXT,
      error_json       TEXT,
      hold_json        TEXT,
      counters_json    TEXT NOT NULL DEFAULT '{}',
      wait_reason      TEXT,
      project_ref_json TEXT,
      parent_run_id    TEXT,
      parent_step_id   TEXT,
      root_run_id      TEXT,
      depth            INTEGER NOT NULL DEFAULT 0,
      pins_json        TEXT,
      dedupe_key       TEXT,
      created_at       TEXT NOT NULL,
      started_at       TEXT,
      ended_at         TEXT,
      settled_at       TEXT,
      updated_at       TEXT NOT NULL
    )`,
  [PIPELINE_STEPS_TABLE]: `
    CREATE TABLE ${PIPELINE_STEPS_TABLE} (
      id              TEXT PRIMARY KEY,
      run_id          TEXT NOT NULL,
      segment         TEXT NOT NULL,
      item_key        TEXT NOT NULL DEFAULT '',
      attempt         INTEGER NOT NULL,
      rev             INTEGER NOT NULL,
      parent_step_id  TEXT,
      state           TEXT NOT NULL DEFAULT 'ready' CHECK (state IN (${inList(PIPELINE_STEP_STATES)})),
      wait_reason     TEXT,
      executor_json   TEXT,
      conversation_id TEXT,
      relay           TEXT,
      inputs_json     TEXT,
      outputs_json    TEXT,
      error_json      TEXT,
      feedback_json   TEXT,
      route           TEXT,
      handler_json    TEXT,
      deadline_at     TEXT,
      superseded_at   TEXT,
      superseded_by   TEXT,
      created_at      TEXT NOT NULL,
      started_at      TEXT,
      ended_at        TEXT,
      settled_at      TEXT,
      updated_at      TEXT NOT NULL
    )`,
});

const INDEXES = Object.freeze([
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_runs_seq ON ${PIPELINE_RUNS_TABLE}(pipeline_id, seq)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_runs_dedupe ON ${PIPELINE_RUNS_TABLE}(pipeline_id, dedupe_key) WHERE dedupe_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_runs_state ON ${PIPELINE_RUNS_TABLE}(pipeline_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_runs_live ON ${PIPELINE_RUNS_TABLE}(state) WHERE state IN ('queued', 'running', 'holding')`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_runs_parent ON ${PIPELINE_RUNS_TABLE}(parent_run_id) WHERE parent_run_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_runs_root ON ${PIPELINE_RUNS_TABLE}(root_run_id) WHERE root_run_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_steps_key ON ${PIPELINE_STEPS_TABLE}(run_id, segment, item_key, attempt)`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_steps_run ON ${PIPELINE_STEPS_TABLE}(run_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_steps_conv ON ${PIPELINE_STEPS_TABLE}(conversation_id) WHERE conversation_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_steps_parent ON ${PIPELINE_STEPS_TABLE}(parent_step_id) WHERE parent_step_id IS NOT NULL`,
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

/** relay_event_subscriptions has the pipeline_id column. */
export function hasSubscriptionPipelineColumn(db) {
  return db.prepare(`PRAGMA table_info(relay_event_subscriptions)`).all().some((column) => column.name === SUBSCRIPTION_PIPELINE_COLUMN);
}

export function hasPipelineRuns(db) {
  return PIPELINE_RUN_TABLES.every((name) => tableExists(db, name));
}

export function migratePipelineRuns(db) {
  let tablesCreated = 0;
  let columnsAdded = 0;
  db.transaction(() => {
    for (const name of PIPELINE_RUN_TABLES) {
      if (tableExists(db, name)) continue;
      db.exec(CREATE[name]);
      tablesCreated += 1;
    }
    for (const index of INDEXES) db.exec(index);
    if (tableExists(db, 'relay_event_subscriptions') && !hasSubscriptionPipelineColumn(db)) {
      db.exec(`ALTER TABLE relay_event_subscriptions ADD COLUMN ${SUBSCRIPTION_PIPELINE_COLUMN} TEXT`);
      columnsAdded += 1;
    }
  })();
  return { applied: tablesCreated > 0 || columnsAdded > 0, tablesCreated, columnsAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineRuns(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0062 on ${dbPath}`);
    console.log(result.applied ? `  pipeline runs: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0062 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
