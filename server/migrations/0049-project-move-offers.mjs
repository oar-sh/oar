'use strict';

/**
 * Migration: offers of a moving project, and two columns of the moves.
 *
 * `project_move_offers` holds, on the relay a project moves to, a move its
 * person has not answered yet (services/project-move-offer.mjs): the export
 * as the other relay sent it, until Accept imports it, or Refuse, a
 * withdrawal or a newer offer of the same project ends it. Each of those
 * deletes the row, export included.
 *
 * - move_id: the move; from_relay_id: the relay it comes from (an instance
 *   id); project_id, project_key, project_name: what the card shows;
 * - export_json, bytes: the import request's export, and its size;
 * - created_at: when it arrived.
 *
 * `project_moves` gets:
 * - note: on the relay a project moves to, the person's reason for a
 *   Refuse (plain text, at most 500 characters); on the relay it leaves,
 *   that reason as the other relay answered it.
 * - lease_until: on the relay a project leaves, until when the other
 *   relay's Accept holds the move open; a forced cancel waits for it.
 *
 * Additive and idempotent: safe to run on every boot, before or after
 * 0048 (it makes the moves table first when that is missing). Rolling back
 * needs no data change: older code ignores the table and the columns.
 *
 * Usage: node server/migrations/0049-project-move-offers.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { PROJECT_MOVES_TABLE, migrateProjectMoves } from './0048-project-moves.mjs';

export const PROJECT_MOVE_OFFERS_TABLE = 'project_move_offers';
export const PROJECT_MOVE_COLUMNS_0049 = Object.freeze(['note', 'lease_until']);

export function hasProjectMoveOffers(db) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PROJECT_MOVE_OFFERS_TABLE);
}

function movesColumns(db) {
  return db.prepare(`PRAGMA table_info(${PROJECT_MOVES_TABLE})`).all().map((column) => column.name);
}

export function migrateProjectMoveOffers(db) {
  migrateProjectMoves(db);
  const existed = hasProjectMoveOffers(db);
  const have = movesColumns(db);
  const missing = PROJECT_MOVE_COLUMNS_0049.filter((column) => !have.includes(column));
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${PROJECT_MOVE_OFFERS_TABLE} (
        move_id TEXT PRIMARY KEY,
        from_relay_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        project_key TEXT NOT NULL,
        project_name TEXT NOT NULL,
        export_json TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_project_move_offers_from ON ${PROJECT_MOVE_OFFERS_TABLE} (from_relay_id, project_id);
    `);
    for (const column of missing) db.exec(`ALTER TABLE ${PROJECT_MOVES_TABLE} ADD COLUMN ${column} TEXT`);
  })();
  return { applied: !existed || missing.length > 0, tablesCreated: existed ? 0 : 1, columnsAdded: missing.length };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateProjectMoveOffers(db);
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
    console.log(`Migration 0049 on ${dbPath}`);
    console.log(result.applied ? `  project move offers: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0049 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
