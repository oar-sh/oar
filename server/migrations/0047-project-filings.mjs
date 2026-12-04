'use strict';

/**
 * Migration: cards filed under the project slice of their session, and the
 * project of an event subscription.
 *
 * `project_filings` has one row per card this relay's own sessions made while
 * they worked on a project slice: an ask (relay_asks with relay_id 'self'), a
 * pending question (relay_questions) or a plan card (relay_boards). The row
 * copies the session's project_ref_json (migration 0045) as it was when the
 * card was made: a session moved to another slice later leaves its earlier
 * cards where they were. `unverified` is 1 when the ref was set while the
 * project's relay did not answer.
 *
 * The rows are made by AFTER INSERT triggers on the three card tables, in the
 * card's own transaction, and only for a ref that is valid JSON naming a
 * home relay and a project as strings: a session without one, or a ref that
 * is empty, not JSON or holds anything else there, files nothing and never
 * fails the card's insert. A slice that is not a string files the card
 * without a slice. AFTER DELETE
 * triggers drop a card's filing with its row. A paired relay's copy of an ask
 * (relay_id not 'self') is never filed here.
 *
 * `relay_event_subscriptions.project_id` is the project a project_changed
 * subscription watches (services/project-changed-events.mjs).
 *
 * Additive and idempotent. Safe to run on every boot, after 0011, 0023 and
 * 0045 (the triggers wait for the ref column). Rolling back needs no data
 * change: older code ignores the table and the column, and the triggers only
 * write into the table. To remove them by hand:
 *   DROP TRIGGER IF EXISTS project_filings_<ask|question|board>_<insert|delete>;
 *   DROP TABLE IF EXISTS project_filings;
 *
 * Usage: node server/migrations/0047-project-filings.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { hasProjectRefColumn } from './0045-session-project-ref.mjs';

export const PROJECT_FILINGS_TABLE = 'project_filings';
export const PROJECT_FILING_KINDS = Object.freeze(['ask', 'question', 'board']);
export const SUBSCRIPTION_PROJECT_COLUMN = 'project_id';

// The card tables, and which of their rows are this relay's own cards.
const CARD_TABLES = Object.freeze({
  ask: { table: 'relay_asks', when: `WHEN NEW.relay_id = 'self'` },
  question: { table: 'relay_questions', when: '' },
  board: { table: 'relay_boards', when: '' },
});

export const PROJECT_FILING_TRIGGERS = Object.freeze(PROJECT_FILING_KINDS
  .flatMap((kind) => [`project_filings_${kind}_insert`, `project_filings_${kind}_delete`]));

// One field of the session's ref: NULL unless the ref is valid JSON and the
// field a JSON string (an object or an array extracts as text too). CASE
// takes its branches in order, so no JSON function sees text that is not JSON.
const REF = 'c.project_ref_json';
const refField = (field) => `CASE WHEN NOT json_valid(${REF}) THEN NULL
              WHEN json_type(${REF}, '$.${field}') = 'text' THEN json_extract(${REF}, '$.${field}') END`;
// `unverified` counts only as JSON true.
const refFlag = (field) => `CASE WHEN NOT json_valid(${REF}) THEN NULL ELSE json_type(${REF}, '$.${field}') END`;

function triggerSql(kind) {
  const { table, when } = CARD_TABLES[kind];
  return {
    [`project_filings_${kind}_insert`]: `CREATE TRIGGER project_filings_${kind}_insert AFTER INSERT ON ${table} ${when}
  BEGIN
    INSERT OR IGNORE INTO ${PROJECT_FILINGS_TABLE}
      (card_kind, card_id, conversation_id, home_relay_id, project_id, slice_id, unverified, filed_at)
    SELECT '${kind}', NEW.id, NEW.conversation_id, ref.home, ref.project,
      CASE WHEN typeof(ref.slice) = 'text' AND ref.slice <> '' THEN ref.slice END,
      CASE WHEN ref.unverified = 'true' THEN 1 ELSE 0 END,
      NEW.created_at
    FROM (SELECT ${refField('homeRelayId')} AS home, ${refField('projectId')} AS project,
            ${refField('sliceId')} AS slice, ${refFlag('unverified')} AS unverified
          FROM conversations c WHERE c.id = NEW.conversation_id) AS ref
    WHERE typeof(ref.home) = 'text' AND ref.home <> '' AND typeof(ref.project) = 'text' AND ref.project <> '';
  END`,
    [`project_filings_${kind}_delete`]: `CREATE TRIGGER project_filings_${kind}_delete AFTER DELETE ON ${table}
  BEGIN
    DELETE FROM ${PROJECT_FILINGS_TABLE} WHERE card_kind = '${kind}' AND card_id = OLD.id;
  END`,
  };
}

function present(db, type, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name = ?`).get(type, name);
}

function hasColumn(db, table, column) {
  return present(db, 'table', table) && db.prepare(`PRAGMA table_info(${table})`).all().some((entry) => entry.name === column);
}

export function hasProjectFilings(db) {
  return present(db, 'table', PROJECT_FILINGS_TABLE);
}

export function hasSubscriptionProjectColumn(db) {
  return hasColumn(db, 'relay_event_subscriptions', SUBSCRIPTION_PROJECT_COLUMN);
}

export function migrateProjectFilings(db) {
  let tablesCreated = 0;
  let columnsAdded = 0;
  let triggersCreated = 0;
  db.transaction(() => {
    if (!hasProjectFilings(db)) {
      db.exec(`
        CREATE TABLE ${PROJECT_FILINGS_TABLE} (
          card_kind       TEXT NOT NULL CHECK (card_kind IN (${PROJECT_FILING_KINDS.map((kind) => `'${kind}'`).join(', ')})),
          card_id         TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          home_relay_id   TEXT NOT NULL,
          project_id      TEXT NOT NULL,
          slice_id        TEXT,
          unverified      INTEGER NOT NULL DEFAULT 0,
          filed_at        TEXT NOT NULL,
          PRIMARY KEY (card_kind, card_id)
        )
      `);
      tablesCreated += 1;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_project_filings_slice ON ${PROJECT_FILINGS_TABLE}(home_relay_id, project_id, slice_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_project_filings_conversation ON ${PROJECT_FILINGS_TABLE}(conversation_id)`);
    if (present(db, 'table', 'relay_event_subscriptions') && !hasSubscriptionProjectColumn(db)) {
      db.exec(`ALTER TABLE relay_event_subscriptions ADD COLUMN ${SUBSCRIPTION_PROJECT_COLUMN} TEXT`);
      columnsAdded += 1;
    }
    // A trigger reading a column that is not there would fail every card's
    // insert: without 0045's column the triggers wait for the next boot.
    if (!hasProjectRefColumn(db)) return;
    for (const kind of PROJECT_FILING_KINDS) {
      if (!present(db, 'table', CARD_TABLES[kind].table)) continue;
      for (const [name, sql] of Object.entries(triggerSql(kind))) {
        const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?`).get(name);
        if (row?.sql === sql) continue;
        if (row) db.exec(`DROP TRIGGER ${name}`);
        db.exec(sql);
        triggersCreated += 1;
      }
    }
  })();
  return { applied: tablesCreated + columnsAdded + triggersCreated > 0, tablesCreated, columnsAdded, triggersCreated };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateProjectFilings(db);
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
    console.log(`Migration 0047 on ${dbPath}`);
    console.log(result.applied
      ? `  project filings: tables created ${result.tablesCreated}, columns added ${result.columnsAdded}, triggers ${result.triggersCreated}`
      : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0047 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
