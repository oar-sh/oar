import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { migrateConversationKeepAwake } from './0080-conversation-keep-awake.mjs';
import { applySchema } from '../db-schema.mjs';

function column(db, name) {
  return db.prepare(`PRAGMA table_info(conversations)`).all().find((entry) => entry.name === name) || null;
}

test('0080: a fresh schema has conversations.keep_awake, nullable, no default', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const keepAwake = column(db, 'keep_awake');
  assert.equal(keepAwake?.type, 'INTEGER');
  assert.equal(keepAwake?.notnull, 0);
  assert.equal(keepAwake?.dflt_value, null);
  assert.deepEqual(migrateConversationKeepAwake(db), { applied: false, columnsAdded: 0 });
  db.close();
});

test('0080: adds the column once; existing conversations stay as they were, not kept awake', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);
    INSERT INTO conversations (id, title) VALUES ('c1', 'Docs pass');
  `);
  assert.equal(column(db, 'keep_awake'), null);
  assert.deepEqual(migrateConversationKeepAwake(db), { applied: true, columnsAdded: 1 });
  assert.deepEqual(migrateConversationKeepAwake(db), { applied: false, columnsAdded: 0 });
  assert.deepEqual(db.prepare('SELECT id, title, keep_awake FROM conversations').get(), { id: 'c1', title: 'Docs pass', keep_awake: null });
  db.close();
});

test('0080: a database without conversations is refused (the base schema runs first)', () => {
  const db = new Database(':memory:');
  assert.throws(() => migrateConversationKeepAwake(db), /conversations is missing/);
  db.close();
});
