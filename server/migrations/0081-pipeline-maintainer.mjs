'use strict';

/**
 * Migration: the pipeline maintainer (plan S16; server/services/pipeline-maintainer.mjs).
 *
 * `pipeline_maintainer_cases` holds the cases a pipeline's maintainer session
 * works on: a step that held (a failure or route-loop hold), stalled, or is
 * a maintainer_gate waiting for its answer (`gate`). A
 * case is `open` until the maintainer closes it (`fixed`, `gave_up`), its
 * `give_up_at` passes (`timed_out`) or the owner acts on the run (`owner`).
 * `give_up_at` is stored when the case opens, so a later change of the
 * pipeline's `give_up_minutes` does not move it. `note` and `recommendation`
 * are the maintainer's when it closes a case (the recommendation is one of
 * the hold card's option labels or free text) and go into the owner's card. The partial unique index
 * keeps one open case per step, also across a restart race.
 *
 * `pipelines.maintainer_allow_json` holds the owner's Allow of the maintainer
 * ({hash, by, at}: the hash of the maintainer's identity-bearing keys, S16.2).
 * NULL until the owner allows one.
 *
 * Additive and idempotent: one table, one column, their indexes. Safe to run
 * on every boot. Older code ignores both. To remove the table by hand:
 *   DROP TABLE IF EXISTS pipeline_maintainer_cases;
 *
 * Usage: node server/migrations/0081-pipeline-maintainer.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PIPELINE_MAINTAINER_CASES_TABLE = 'pipeline_maintainer_cases';
export const MAINTAINER_CASE_REASONS = Object.freeze(['held', 'stalled', 'gate']);
export const MAINTAINER_CASE_STATES = Object.freeze(['open', 'fixed', 'gave_up', 'timed_out', 'owner']);
export const MAINTAINER_ALLOW_COLUMN = 'maintainer_allow_json';

const CREATE_CASES = `
  CREATE TABLE ${PIPELINE_MAINTAINER_CASES_TABLE} (
    id               TEXT PRIMARY KEY,
    pipeline_id      TEXT NOT NULL,
    run_id           TEXT NOT NULL,
    step_id          TEXT NOT NULL,
    reason           TEXT NOT NULL CHECK (reason IN ('held', 'stalled', 'gate')),
    state            TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'fixed', 'gave_up', 'timed_out', 'owner')),
    conversation_id  TEXT,
    note             TEXT,
    recommendation   TEXT,
    opened_at        TEXT NOT NULL,
    give_up_at       TEXT NOT NULL,
    closed_at        TEXT
  )`;

const INDEXES = Object.freeze([
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_pipeline_maintainer_cases_open ON ${PIPELINE_MAINTAINER_CASES_TABLE}(step_id) WHERE state = 'open'`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_maintainer_cases_run ON ${PIPELINE_MAINTAINER_CASES_TABLE}(run_id)`,
]);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasPipelineMaintainer(db) {
  if (!tableExists(db, PIPELINE_MAINTAINER_CASES_TABLE) || !tableExists(db, 'pipelines')) return false;
  return db.prepare(`PRAGMA table_info(pipelines)`).all().some((column) => column.name === MAINTAINER_ALLOW_COLUMN);
}

export function migratePipelineMaintainer(db) {
  let tablesCreated = 0;
  let columnsAdded = 0;
  db.transaction(() => {
    if (!tableExists(db, PIPELINE_MAINTAINER_CASES_TABLE)) {
      db.exec(CREATE_CASES);
      tablesCreated += 1;
    }
    for (const index of INDEXES) db.exec(index);
    // pipelines is 0061's; without it there is nothing to extend.
    if (tableExists(db, 'pipelines')) {
      const present = db.prepare(`PRAGMA table_info(pipelines)`).all().some((column) => column.name === MAINTAINER_ALLOW_COLUMN);
      if (!present) {
        db.exec(`ALTER TABLE pipelines ADD COLUMN ${MAINTAINER_ALLOW_COLUMN} TEXT`);
        columnsAdded += 1;
      }
    }
  })();
  return { applied: tablesCreated > 0 || columnsAdded > 0, tablesCreated, columnsAdded };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migratePipelineMaintainer(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0081 on ${dbPath}`);
    console.log(result.applied ? `  pipeline maintainer: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0081 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
