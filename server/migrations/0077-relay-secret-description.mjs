'use strict';

/**
 * Migration: a description per relay secret (server/services/relay-secret-service.mjs).
 *
 * `relay_secrets.description` is the owner's note on a secret (which bot,
 * which platform), plain text, at most 200 characters. NULL is a secret
 * without one, as every row from before this migration is. It is never part
 * of the value and is shown wherever the names are.
 *
 * Additive and idempotent: one column. Safe to run on every boot. Older code
 * ignores the column. To remove it by hand:
 *   ALTER TABLE relay_secrets DROP COLUMN description;
 *
 * Usage: node server/migrations/0077-relay-secret-description.mjs [path/to/oar.db]
 */

import { fileURLToPath } from 'url';
import path from 'path';
import process from 'process';
import Database from 'better-sqlite3';
import { cliDbPath } from '../services/database-file.mjs';
import { RELAY_SECRETS_TABLE, hasRelaySecrets } from './0064-relay-secrets.mjs';

export const RELAY_SECRET_DESCRIPTION_COLUMN = 'description';

export function hasRelaySecretDescription(db) {
  if (!hasRelaySecrets(db)) return false;
  return db.prepare(`PRAGMA table_info(${RELAY_SECRETS_TABLE})`).all().some((column) => column.name === RELAY_SECRET_DESCRIPTION_COLUMN);
}

export function migrateRelaySecretDescription(db) {
  if (!hasRelaySecrets(db) || hasRelaySecretDescription(db)) return { applied: false, columnsAdded: 0 };
  db.exec(`ALTER TABLE ${RELAY_SECRETS_TABLE} ADD COLUMN ${RELAY_SECRET_DESCRIPTION_COLUMN} TEXT`);
  return { applied: true, columnsAdded: 1 };
}

export function migrate(dbPath, options = {}) {
  const db = new Database(dbPath, options);
  try {
    return migrateRelaySecretDescription(db);
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const dbPath = cliDbPath(process.argv[2], new URL('..', import.meta.url));
    const result = migrate(dbPath);
    console.log(`Migration 0077 on ${dbPath}`);
    console.log(result.applied ? `  relay secret description: columns added ${result.columnsAdded}` : '  skipped: nothing to change');
    process.exit(0);
  } catch (err) {
    console.error(`Migration 0077 failed: ${err?.message || err}`);
    process.exit(1);
  }
}
