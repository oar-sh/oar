'use strict';

/**
 * Migration: the relay's secret store (server/services/relay-secret-service.mjs).
 *
 * `relay_secrets` has one row per secret the owner set in Settings → Secrets:
 * its name (`[A-Z][A-Z0-9_]{0,63}`), its value, when it was set first and
 * last, and when an HTTP step last used it. Values are write-only: no route
 * or tool reads one back; an HTTP step fills `{{secret.NAME}}` with it on
 * this relay only.
 *
 * Additive and idempotent: one table. Safe to run on every boot. Rolling
 * back needs no data change: older code ignores it. To remove it by hand:
 *   DROP TABLE IF EXISTS relay_secrets;
 *
 * Usage: node server/migrations/0064-relay-secrets.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';

export const RELAY_SECRETS_TABLE = 'relay_secrets';

const CREATE = `
  CREATE TABLE ${RELAY_SECRETS_TABLE} (
    name         TEXT PRIMARY KEY,
    value        TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    last_used_at TEXT
  )`;

export function hasRelaySecrets(db) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(RELAY_SECRETS_TABLE);
}

export function migrateRelaySecrets(db) {
  if (hasRelaySecrets(db)) return { applied: false, tablesCreated: 0 };
  db.exec(CREATE);
  return { applied: true, tablesCreated: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateRelaySecrets(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0064 on ${dbPath}`);
    console.log(result.applied ? '  relay secrets: table created' : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0064 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
