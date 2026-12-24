import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  BOT_LINK_MODE_COLUMN,
  MESSAGE_VIA_COLUMN,
  hasBotLinkMode,
  hasMessageVia,
  migrateBotLinkMode,
} from './0078-bot-link-mode.mjs';
import { applySchema } from '../db-schema.mjs';

function column(db, table, name) {
  return db.prepare(`PRAGMA table_info(${table})`).all().find((entry) => entry.name === name) || null;
}

test('0078: a fresh schema has the link mode (default all, only all or agent) and messages.via', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasBotLinkMode(db), true);
  assert.equal(hasMessageVia(db), true);
  const mode = column(db, 'bot_session_links', BOT_LINK_MODE_COLUMN);
  assert.equal(mode?.type, 'TEXT');
  assert.equal(mode?.notnull, 1);
  assert.equal(mode?.dflt_value, "'all'");
  const via = column(db, 'messages', MESSAGE_VIA_COLUMN);
  assert.equal(via?.type, 'TEXT');
  assert.equal(via?.notnull, 0);
  assert.equal(via?.dflt_value, null);
  assert.deepEqual(migrateBotLinkMode(db), { applied: false, columnsAdded: 0 });
  db.close();
});

test('0078: adds both columns once; existing links keep sending everything', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE messages (id TEXT PRIMARY KEY, text TEXT);
    CREATE TABLE bot_session_links (bot_id TEXT NOT NULL, conversation_id TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, PRIMARY KEY (bot_id, conversation_id));
    INSERT INTO messages (id, text) VALUES ('m1', 'hello');
    INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES ('b1', 'c1', 1, '2026-01-01T00:00:00.000Z');
  `);
  assert.equal(hasBotLinkMode(db), false);
  assert.equal(hasMessageVia(db), false);
  assert.deepEqual(migrateBotLinkMode(db), { applied: true, columnsAdded: 2 });
  assert.deepEqual(migrateBotLinkMode(db), { applied: false, columnsAdded: 0 });
  assert.equal(db.prepare('SELECT mode FROM bot_session_links').get().mode, 'all');
  assert.deepEqual(db.prepare('SELECT text, via FROM messages').get(), { text: 'hello', via: null });
  db.prepare(`UPDATE bot_session_links SET mode = 'agent'`).run();
  assert.throws(() => db.prepare(`UPDATE bot_session_links SET mode = 'some'`).run(), /CHECK constraint/);
  db.close();
});

test('0078: a database without the tables is left alone', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migrateBotLinkMode(db), { applied: false, columnsAdded: 0 });
  assert.equal(hasBotLinkMode(db), false);
  db.close();
});
