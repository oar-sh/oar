'use strict';

/**
 * Migration: cards answered across a pairing (server/services/relay-held-answers.mjs,
 * server/routes/relay-ask-routes.mjs).
 *
 * `relay_held_answers`, on the answering relay: one row per answer this
 * relay's person gave to a paired relay's card while that relay did not
 * answer. `held` until it goes out on that relay's next online edge (oldest
 * first); `sending` while it is on its way (claimed, so it can no longer be
 * withdrawn); `delivered` once that relay took it; `lost` when it came back
 * "already answered" or was refused there for good (`last_code`,
 * `last_error`; the person is told once, `told_at`); `withdrawn` when the
 * person took it back before delivery. `answer_id` is the id the asking
 * relay deduplicates on.
 *
 * `relay_answer_receipts`, on the asking relay: one row per answer a paired
 * relay delivered here, keyed by that relay's id (from its key) and the
 * answer id, with the answer as it was taken. A replay of the same answer id
 * gets that answer back instead of "already answered"; another answer to
 * the card learns which relay answered it.
 *
 * Additive and idempotent, two tables and their indexes only. Safe to run on
 * every boot, in any order with the other migrations. Rolling back needs no
 * data change: older code ignores the tables. To remove them by hand:
 *   DROP TABLE IF EXISTS relay_held_answers;
 *   DROP TABLE IF EXISTS relay_answer_receipts;
 *
 * Usage: node server/migrations/0060-relay-held-answers.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const HELD_ANSWERS_TABLE = 'relay_held_answers';
export const ANSWER_RECEIPTS_TABLE = 'relay_answer_receipts';
export const HELD_ANSWER_STATES = Object.freeze(['held', 'sending', 'delivered', 'lost', 'withdrawn']);

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

export function hasHeldAnswers(db) {
  return tableExists(db, HELD_ANSWERS_TABLE) && tableExists(db, ANSWER_RECEIPTS_TABLE);
}

export function migrateHeldAnswers(db) {
  let tablesCreated = 0;
  db.transaction(() => {
    if (!tableExists(db, HELD_ANSWERS_TABLE)) {
      db.exec(`
        CREATE TABLE ${HELD_ANSWERS_TABLE} (
          id           TEXT PRIMARY KEY,
          relay_id     TEXT NOT NULL,
          card_kind    TEXT NOT NULL,
          card_id      TEXT NOT NULL,
          action       TEXT NOT NULL CHECK (action IN ('answer', 'dismiss')),
          answer_json  TEXT NOT NULL,
          answer_id    TEXT NOT NULL UNIQUE,
          card_json    TEXT,
          state        TEXT NOT NULL DEFAULT 'held' CHECK (state IN (${HELD_ANSWER_STATES.map((s) => `'${s}'`).join(', ')})),
          created_at   TEXT NOT NULL,
          tries        INTEGER NOT NULL DEFAULT 0,
          last_code    TEXT,
          last_error   TEXT,
          settled_at   TEXT,
          told_at      TEXT
        )
      `);
      tablesCreated += 1;
    }
    if (!tableExists(db, ANSWER_RECEIPTS_TABLE)) {
      db.exec(`
        CREATE TABLE ${ANSWER_RECEIPTS_TABLE} (
          relay_id     TEXT NOT NULL,
          answer_id    TEXT NOT NULL,
          card_kind    TEXT NOT NULL,
          card_id      TEXT NOT NULL,
          action       TEXT NOT NULL,
          result_json  TEXT,
          created_at   TEXT NOT NULL,
          PRIMARY KEY (relay_id, answer_id)
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_relay_held_answers_relay ON ${HELD_ANSWERS_TABLE}(relay_id, state, created_at)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_relay_held_answers_card ON ${HELD_ANSWERS_TABLE}(card_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_relay_answer_receipts_card ON ${ANSWER_RECEIPTS_TABLE}(card_kind, card_id)`);
  })();
  return { applied: tablesCreated > 0, tablesCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateHeldAnswers(db);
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
    console.log(`Migration 0060 on ${dbPath}`);
    console.log(result.applied ? `  held answers: tables created ${result.tablesCreated}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0060 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
