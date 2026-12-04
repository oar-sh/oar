'use strict';

/**
 * Migration: project moves.
 *
 * `project_moves` keeps one row per side of a move of a project to another
 * home relay (services/project-move.mjs), keyed by (move_id, direction):
 *
 * - direction `out` on the relay the project leaves: written in the same
 *   transaction that marks the project moving; states moving | committed |
 *   cancelled. A relay that restarts with a row still `moving` asks the
 *   other relay what became of it.
 * - direction `in` on the relay the project moves to: states imported |
 *   refused. `refused` is final: an import with that move id is refused for
 *   good, so an answer of "not here" can never turn into a late import.
 *
 * - project_id, peer_relay_id: ids only (the other relay's instance id);
 * - attempts, next_try_at: when the leaving relay asks again;
 * - code: the error code that ended a move, if any.
 *
 * Additive and idempotent: safe to run on every boot, before or after 0044
 * to 0046. Rolling back needs no data change: older code ignores the table.
 *
 * Usage: node server/migrations/0048-project-moves.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const PROJECT_MOVES_TABLE = 'project_moves';
export const PROJECT_MOVE_DIRECTIONS = Object.freeze(['out', 'in']);
export const PROJECT_MOVE_STATES = Object.freeze(['moving', 'committed', 'cancelled', 'imported', 'refused']);

const list = (values) => values.map((value) => `'${value}'`).join(', ');

export function hasProjectMoves(db) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PROJECT_MOVES_TABLE);
}

export function migrateProjectMoves(db) {
  const existed = hasProjectMoves(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${PROJECT_MOVES_TABLE} (
      move_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN (${list(PROJECT_MOVE_DIRECTIONS)})),
      project_id TEXT NOT NULL,
      peer_relay_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN (${list(PROJECT_MOVE_STATES)})),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_try_at TEXT,
      code TEXT,
      PRIMARY KEY (move_id, direction)
    );
    CREATE INDEX IF NOT EXISTS idx_project_moves_open ON ${PROJECT_MOVES_TABLE} (direction, state, next_try_at);
    CREATE INDEX IF NOT EXISTS idx_project_moves_project ON ${PROJECT_MOVES_TABLE} (project_id, direction, state);
  `);
  return { applied: !existed, tablesCreated: existed ? 0 : 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateProjectMoves(db);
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
    console.log(`Migration 0048 on ${dbPath}`);
    console.log(result.applied ? `  project moves: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0048 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
