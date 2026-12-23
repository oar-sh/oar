import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  CONVERSATION_TOOLS_COLUMN,
  hasConversationTools,
  migrate,
  migrateConversationTools,
} from './0075-conversation-tools.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { carryToolsToCompacted } from '../services/session-tools-service.mjs';

const columns = (db) => db.prepare('PRAGMA table_info(conversations)').all();

/** A database from before 0075: the full schema without the column. */
function before0075() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`ALTER TABLE conversations DROP COLUMN ${CONVERSATION_TOOLS_COLUMN}`);
  return db;
}

test('0075: a fresh schema has conversations.tools_json, TEXT NOT NULL DEFAULT empty, and stmts know it', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const column = columns(db).find((row) => row.name === CONVERSATION_TOOLS_COLUMN);
  assert.ok(column);
  assert.equal(column.type, 'TEXT');
  assert.equal(column.notnull, 1);
  assert.equal(column.dflt_value, "''");
  assert.equal(hasConversationTools(db), true);
  assert.equal(createSessionRepository(db).conversationsHaveToolsJson, true);
  db.close();
});

test('0075: adds the column once; existing conversations get the empty map (every tool on)', () => {
  const db = before0075();
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-a', 'a', 'now', 'now')`).run();
  assert.equal(hasConversationTools(db), false);
  assert.equal(createSessionRepository(db).conversationsHaveToolsJson, false);
  assert.deepEqual(migrateConversationTools(db), { applied: true, columnsAdded: 1 });
  assert.equal(db.prepare(`SELECT tools_json FROM conversations WHERE id = 'conv-a'`).get().tools_json, '');
  assert.deepEqual(migrateConversationTools(db), { applied: false, columnsAdded: 0 });
  assert.throws(() => db.prepare(`UPDATE conversations SET tools_json = NULL WHERE id = 'conv-a'`).run(), /NOT NULL/);
  db.close();
});

test('0075: the compaction carry copies the stored map, and is a no-op without the column', () => {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of ['src', 'dst']) db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'a', 'now', 'now')`).run(id);
  db.prepare(`UPDATE conversations SET tools_json = '{"relay_tool":false}' WHERE id = 'src'`).run();
  carryToolsToCompacted(db, 'src', 'dst');
  assert.equal(db.prepare(`SELECT tools_json FROM conversations WHERE id = 'dst'`).get().tools_json, '{"relay_tool":false}');
  db.close();
  const old = before0075();
  for (const id of ['src', 'dst']) old.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'a', 'now', 'now')`).run(id);
  assert.doesNotThrow(() => carryToolsToCompacted(old, 'src', 'dst'));
  old.close();
});

test('0075: no conversations table: nothing to do', () => {
  const db = new Database(':memory:');
  assert.equal(hasConversationTools(db), false);
  assert.deepEqual(migrateConversationTools(db), { applied: false, columnsAdded: 0 });
  db.close();
});

test('0075: migrate(dbPath) runs on a file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0075-'));
  try {
    const file = path.join(dir, 'oar.db');
    const db = before0075();
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    db.close();
    assert.deepEqual(migrate(file), { applied: true, columnsAdded: 1 });
    assert.deepEqual(migrate(file), { applied: false, columnsAdded: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
