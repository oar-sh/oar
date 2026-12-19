'use strict';

/**
 * Migration: pipeline triggers (plan S7; server/services/pipeline-triggers.mjs).
 *
 * `relay_schedules` gets a target kind. `target_kind` is 'conversation' for
 * every schedule an agent set (the rows before this migration), and
 * 'pipeline' for a schedule entry of a pipeline's `triggers:`. A pipeline
 * row fires a run of `pipeline_id` with the fixed inputs `inputs_json`,
 * instead of queueing a prompt. Its `conversation_id` and
 * `created_by_conversation_id` are '' (the pipeline owns it, not a
 * conversation). `trigger_key` names the entry it came from, so a save that
 * keeps the entry keeps the row and its grid. The 20-per-conversation limit
 * counts conversation rows only. A pipeline holds at most 10 live rows (the
 * service checks this).
 *
 * `pipeline_hooks` holds a pipeline's webhook secrets: one row per hook the
 * owner made (`name` is what a `webhook: { hook: <name> }` entry names). The
 * random `id` is the hook's address (POST /api/pipelines/hooks/:hookId).
 * Only the SHA-256 of the secret is kept; the secret itself is shown once
 * when it is made or rotated. A deleted hook keeps its row with `deleted_at`.
 *
 * `pipeline_trigger_counts` keeps, per pipeline and trigger entry, how many
 * events were dropped as caused by the pipeline itself (S7.4 loop
 * protection: its own pipeline_changed, or an event of a session that holds
 * a live step of its runs). Those drop without a run row (S7.5 reading,
 * Overseer 18.12), so the count is what the owner sees, and it survives a
 * restart.
 *
 * Additive and idempotent: two tables, four columns, their indexes. Safe to
 * run on every boot. Older code ignores the columns, but it would read a
 * pipeline row as a conversation schedule with no live session and end it,
 * so a rollback ends the pipelines' schedules (a save after the upgrade adds
 * them again). To remove the tables by hand:
 *   DROP TABLE IF EXISTS pipeline_hooks;
 *   DROP TABLE IF EXISTS pipeline_trigger_counts;
 *
 * Usage: node server/migrations/0066-pipeline-triggers.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_HOOKS_TABLE = 'pipeline_hooks';
export const SCHEDULE_TARGET_KINDS = Object.freeze(['conversation', 'pipeline']);
export const SCHEDULE_PIPELINE_COLUMNS = Object.freeze([
  ['target_kind', `TEXT NOT NULL DEFAULT 'conversation' CHECK (target_kind IN ('conversation', 'pipeline'))`],
  ['pipeline_id', 'TEXT'],
  ['inputs_json', 'TEXT'],
  ['trigger_key', 'TEXT'],
]);

const CREATE_HOOKS = `
  CREATE TABLE ${PIPELINE_HOOKS_TABLE} (
    id             TEXT PRIMARY KEY,
    pipeline_id    TEXT NOT NULL,
    name           TEXT NOT NULL,
    secret_sha256  TEXT NOT NULL,
    created_at     TEXT NOT NULL,
    rotated_at     TEXT,
    last_used_at   TEXT,
    deleted_at     TEXT
  )`;

export const PIPELINE_TRIGGER_COUNTS_TABLE = 'pipeline_trigger_counts';
const CREATE_COUNTS = `
  CREATE TABLE ${PIPELINE_TRIGGER_COUNTS_TABLE} (
    pipeline_id      TEXT NOT NULL,
    trigger_key      TEXT NOT NULL,
    ignored_count    INTEGER NOT NULL DEFAULT 0,
    last_ignored_at  TEXT,
    PRIMARY KEY (pipeline_id, trigger_key)
  )`;

const INDEXES = Object.freeze([
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_hooks_name ON ${PIPELINE_HOOKS_TABLE}(pipeline_id, name) WHERE deleted_at IS NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_schedules_pipeline_entry ON relay_schedules(pipeline_id, trigger_key) WHERE target_kind = 'pipeline' AND ended_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_relay_schedules_pipeline ON relay_schedules(pipeline_id, ended_at) WHERE target_kind = 'pipeline'`,
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

const scheduleColumns = (db) => new Set(db.prepare(`PRAGMA table_info(relay_schedules)`).all().map((column) => column.name));

/** relay_schedules has the target kind columns. */
export function hasSchedulePipelineColumns(db) {
  if (!tableExists(db, 'relay_schedules')) return false;
  const present = scheduleColumns(db);
  return SCHEDULE_PIPELINE_COLUMNS.every(([name]) => present.has(name));
}

export function hasPipelineHooks(db) {
  return tableExists(db, PIPELINE_HOOKS_TABLE) && tableExists(db, PIPELINE_TRIGGER_COUNTS_TABLE);
}

export function migratePipelineTriggers(db) {
  let tablesCreated = 0;
  let columnsAdded = 0;
  db.transaction(() => {
    if (!tableExists(db, PIPELINE_HOOKS_TABLE)) {
      db.exec(CREATE_HOOKS);
      tablesCreated += 1;
    }
    if (!tableExists(db, PIPELINE_TRIGGER_COUNTS_TABLE)) {
      db.exec(CREATE_COUNTS);
      tablesCreated += 1;
    }
    // relay_schedules is 0022's; without it there is nothing to extend.
    if (tableExists(db, 'relay_schedules')) {
      const present = scheduleColumns(db);
      for (const [name, type] of SCHEDULE_PIPELINE_COLUMNS) {
        if (present.has(name)) continue;
        db.exec(`ALTER TABLE relay_schedules ADD COLUMN ${name} ${type}`);
        columnsAdded += 1;
      }
    }
    for (const index of INDEXES) {
      if (index.includes(' ON relay_schedules(') && !tableExists(db, 'relay_schedules')) continue;
      db.exec(index);
    }
  })();
  return { applied: tablesCreated > 0 || columnsAdded > 0, tablesCreated, columnsAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineTriggers(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0066 on ${dbPath}`);
    console.log(result.applied ? `  pipeline triggers: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0066 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
