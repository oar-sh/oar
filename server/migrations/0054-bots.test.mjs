import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { BOTS_TABLE, BOT_SESSION_LINKS_TABLE, hasBots, migrate, migrateBots } from './0054-bots.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`).all(BOT_SESSION_LINKS_TABLE).map((row) => row.name);

/** A database as 0053 left it. */
function before0054() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${BOT_SESSION_LINKS_TABLE}; DROP TABLE ${BOTS_TABLE};`);
  return db;
}

function booted() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const at = '2026-12-11T00:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-a', 'A', ?, ?), ('conv-b', 'B', ?, ?)`).run(at, at, at, at);
  db.prepare(`INSERT INTO ${BOTS_TABLE} (id, name, created_at, updated_at) VALUES ('bot_1', 'Home', ?, ?), ('bot_2', 'Work', ?, ?)`).run(at, at, at, at);
  return db;
}

const link = (db, botId, conversationId, isDefault = 0) => db
  .prepare(`INSERT INTO ${BOT_SESSION_LINKS_TABLE} (bot_id, conversation_id, is_default, created_at) VALUES (?, ?, ?, 'x')`)
  .run(botId, conversationId, isDefault);

test('0054 makes both tables and their indexes once; a second run changes nothing', () => {
  const db = before0054();
  assert.equal(hasBots(db), false);
  assert.deepEqual(migrateBots(db), { applied: true, tablesCreated: 2 });
  assert.equal(hasBots(db), true);
  assert.deepEqual(columns(db, BOTS_TABLE), ['id', 'name', 'username', 'chat_id', 'flags_json', 'polling_offset', 'mode', 'created_at', 'updated_at']);
  assert.deepEqual(columns(db, BOT_SESSION_LINKS_TABLE), ['bot_id', 'conversation_id', 'is_default', 'created_at']);
  assert.ok(indexes(db).includes('idx_bot_session_links_default'));
  assert.ok(indexes(db).includes('idx_bot_session_links_conversation'));
  assert.deepEqual(migrateBots(db), { applied: false, tablesCreated: 0 });
});

test('a lost index comes back; the rows stay', () => {
  const db = booted();
  link(db, 'bot_1', 'conv-a', 1);
  db.exec('DROP INDEX idx_bot_session_links_default');
  migrateBots(db);
  assert.ok(indexes(db).includes('idx_bot_session_links_default'));
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${BOT_SESSION_LINKS_TABLE}`).get().n, 1);
});

test('the boot schema runs it; a new bot has its defaults and a mode of polling or webhook', () => {
  const db = booted();
  const row = db.prepare(`SELECT username, chat_id, flags_json, polling_offset, mode FROM ${BOTS_TABLE} WHERE id = 'bot_1'`).get();
  assert.deepEqual({ ...row }, { username: '', chat_id: null, flags_json: '{}', polling_offset: 0, mode: 'polling' });
  db.prepare(`UPDATE ${BOTS_TABLE} SET mode = 'webhook' WHERE id = 'bot_1'`).run();
  assert.throws(() => db.prepare(`UPDATE ${BOTS_TABLE} SET mode = 'push' WHERE id = 'bot_1'`).run(), /CHECK/);
});

test('one default per bot; a session links to a bot once', () => {
  const db = booted();
  link(db, 'bot_1', 'conv-a', 1);
  link(db, 'bot_1', 'conv-b', 0);
  link(db, 'bot_2', 'conv-a', 1);
  assert.throws(() => link(db, 'bot_1', 'conv-b', 1), /UNIQUE|PRIMARY/);
  assert.throws(() => db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 1 WHERE bot_id = 'bot_1' AND conversation_id = 'conv-b'`).run(), /UNIQUE/);
  assert.throws(() => db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 2 WHERE bot_id = 'bot_2'`).run(), /CHECK/);
});

test('links go with their bot and with their conversation', () => {
  const db = booted();
  link(db, 'bot_1', 'conv-a', 1);
  link(db, 'bot_1', 'conv-b');
  link(db, 'bot_2', 'conv-b', 1);
  db.prepare(`DELETE FROM ${BOTS_TABLE} WHERE id = 'bot_1'`).run();
  assert.deepEqual(db.prepare(`SELECT bot_id, conversation_id FROM ${BOT_SESSION_LINKS_TABLE}`).all().map((r) => ({ ...r })), [{ bot_id: 'bot_2', conversation_id: 'conv-b' }]);
  db.prepare(`DELETE FROM conversations WHERE id = 'conv-b'`).run();
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${BOT_SESSION_LINKS_TABLE}`).get().n, 0);
  assert.throws(() => link(db, 'bot_2', 'conv-missing'), /FOREIGN KEY/);
});

test('the file runs on its own against a database path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0054-'));
  try {
    const file = path.join(dir, 'oar.db');
    new Database(file).close();
    assert.equal(migrate(file).applied, true);
    assert.equal(migrate(file).applied, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
