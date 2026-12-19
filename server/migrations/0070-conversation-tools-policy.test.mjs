import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  CONVERSATION_TOOLS_POLICY_COLUMN,
  hasConversationToolsPolicy,
  migrate,
  migrateConversationToolsPolicy,
} from './0070-conversation-tools-policy.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare('PRAGMA table_info(conversations)').all();

/** A database from before 0070: the full schema without the column. */
function before0070() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`ALTER TABLE conversations DROP COLUMN ${CONVERSATION_TOOLS_POLICY_COLUMN}`);
  return db;
}

test('0070: a fresh schema has conversations.tools_policy, TEXT NOT NULL DEFAULT empty', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const column = columns(db).find((row) => row.name === CONVERSATION_TOOLS_POLICY_COLUMN);
  assert.ok(column);
  assert.equal(column.type, 'TEXT');
  assert.equal(column.notnull, 1);
  assert.equal(column.dflt_value, "''");
  assert.equal(hasConversationToolsPolicy(db), true);
  db.close();
});

test('0070: adds the column once; existing conversations get an empty policy', () => {
  const db = before0070();
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-a', 'a', 'now', 'now')`).run();
  assert.equal(hasConversationToolsPolicy(db), false);
  assert.deepEqual(migrateConversationToolsPolicy(db), { applied: true, columnsAdded: 1 });
  assert.equal(db.prepare(`SELECT tools_policy FROM conversations WHERE id = 'conv-a'`).get().tools_policy, '');
  assert.deepEqual(migrateConversationToolsPolicy(db), { applied: false, columnsAdded: 0 });
  assert.throws(() => db.prepare(`UPDATE conversations SET tools_policy = NULL WHERE id = 'conv-a'`).run(), /NOT NULL/);
  db.close();
});

test('0070: no conversations table: nothing to do', () => {
  const db = new Database(':memory:');
  assert.equal(hasConversationToolsPolicy(db), false);
  assert.deepEqual(migrateConversationToolsPolicy(db), { applied: false, columnsAdded: 0 });
  db.close();
});

test('0070: migrate(dbPath) runs on a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0070-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0070();
    db.exec(`VACUUM INTO '${file}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, columnsAdded: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
