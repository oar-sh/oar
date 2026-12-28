'use strict';

/**
 * Migration: who made a relay secret (server/services/relay-secret-service.mjs).
 *
 * - `relay_secrets.created_by_json`: NULL is a secret the owner made, as
 *   every row from before this migration is; otherwise the agent session that
 *   made it through relay_tool set_secret ({ sessionId, title, relay }).
 * - `relay_secrets.agents_may_replace`: 1 when the owner lets agents replace
 *   a secret the owner made (Settings → Secrets); 0 by default.
 *
 * Additive and idempotent: two columns. Safe to run on every boot. Older code
 * ignores them. revertRelaySecretMakers drops both.
 *
 * Usage: node server/migrations/0087-relay-secret-makers.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { RELAY_SECRETS_TABLE, hasRelaySecrets } from './0064-relay-secrets.mjs';

export const RELAY_SECRET_MAKER_COLUMN = 'created_by_json';
export const RELAY_SECRET_REPLACE_COLUMN = 'agents_may_replace';

const columnNames = (db) => db.prepare(`PRAGMA table_info(${RELAY_SECRETS_TABLE})`).all().map((column) => column.name);

export function hasRelaySecretMakers(db) {
  if (!hasRelaySecrets(db)) return false;
  const names = columnNames(db);
  return names.includes(RELAY_SECRET_MAKER_COLUMN) && names.includes(RELAY_SECRET_REPLACE_COLUMN);
}

export function migrateRelaySecretMakers(db) {
  if (!hasRelaySecrets(db)) return { applied: false, columnsAdded: 0 };
  const names = columnNames(db);
  let columnsAdded = 0;
  db.transaction(() => {
    if (!names.includes(RELAY_SECRET_MAKER_COLUMN)) {
      db.exec(`ALTER TABLE ${RELAY_SECRETS_TABLE} ADD COLUMN ${RELAY_SECRET_MAKER_COLUMN} TEXT`);
      columnsAdded += 1;
    }
    if (!names.includes(RELAY_SECRET_REPLACE_COLUMN)) {
      db.exec(`ALTER TABLE ${RELAY_SECRETS_TABLE} ADD COLUMN ${RELAY_SECRET_REPLACE_COLUMN} INTEGER NOT NULL DEFAULT 0`);
      columnsAdded += 1;
    }
  })();
  return { applied: columnsAdded > 0, columnsAdded };
}

export function revertRelaySecretMakers(db) {
  if (!hasRelaySecrets(db)) return { reverted: false };
  const names = columnNames(db);
  let reverted = false;
  for (const column of [RELAY_SECRET_REPLACE_COLUMN, RELAY_SECRET_MAKER_COLUMN]) {
    if (!names.includes(column)) continue;
    db.exec(`ALTER TABLE ${RELAY_SECRETS_TABLE} DROP COLUMN ${column}`);
    reverted = true;
  }
  return { reverted };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateRelaySecretMakers(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0087 on ${dbPath}`);
    console.log(result.applied ? `  relay secret makers: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0087 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
