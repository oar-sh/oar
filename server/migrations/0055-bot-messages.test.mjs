import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { BOT_MESSAGES_TABLE, hasBotMessages, migrate, migrateBotMessages } from './0055-bot-messages.mjs';
import { BOTS_TABLE } from './0054-bots.mjs';
import { applySchema } from '../db-schema.mjs';

const columns = (db) => db.prepare(`PRAGMA table_info(${BOT_MESSAGES_TABLE})`).all().map((row) => row.name);
const indexes = (db) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?`).all(BOT_MESSAGES_TABLE).map((row) => row.name);

/** A database as 0054 left it. */
function before0055() {
  const db = new Database(':memory:');
  applySchema(db);
  db.exec(`DROP TABLE ${BOT_MESSAGES_TABLE}`);
  return db;
}

function booted() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const at = '2026-12-12T00:00:00.000Z';
  db.prepare(`INSERT INTO ${BOTS_TABLE} (id, name, created_at, updated_at) VALUES ('bot_1', 'Home', ?, ?), ('bot_2', 'Work', ?, ?)`).run(at, at, at, at);
  return db;
}

const record = (db, botId, messageId, kind = 'reply', chatId = '4242') => db
  .prepare(`INSERT INTO ${BOT_MESSAGES_TABLE} (bot_id, chat_id, message_id, conversation_id, ask_id, kind, created_at) VALUES (?, ?, ?, 'conv-a', NULL, ?, 'x')`)
  .run(botId, chatId, messageId, kind);

test('0055 makes the table and its index once; a second run changes nothing', () => {
  const db = before0055();
  assert.equal(hasBotMessages(db), false);
  assert.deepEqual(migrateBotMessages(db), { applied: true, tablesCreated: 1 });
  assert.equal(hasBotMessages(db), true);
  assert.deepEqual(columns(db), ['bot_id', 'chat_id', 'message_id', 'conversation_id', 'ask_id', 'kind', 'created_at']);
  assert.ok(indexes(db).includes('idx_bot_messages_created'));
  assert.deepEqual(migrateBotMessages(db), { applied: false, tablesCreated: 0 });
});

test('a lost index comes back; the rows stay', () => {
  const db = booted();
  record(db, 'bot_1', 1);
  db.exec('DROP INDEX idx_bot_messages_created');
  migrateBotMessages(db);
  assert.ok(indexes(db).includes('idx_bot_messages_created'));
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${BOT_MESSAGES_TABLE}`).get().n, 1);
});

test('the boot schema runs it; one row per bot, chat and message; known kinds only', () => {
  const db = booted();
  record(db, 'bot_1', 1, 'reply');
  record(db, 'bot_1', 2, 'ask');
  record(db, 'bot_1', 1, 'card', '5555');
  record(db, 'bot_2', 1, 'error');
  assert.throws(() => record(db, 'bot_1', 1), /UNIQUE|PRIMARY/);
  assert.throws(() => record(db, 'bot_1', 3, 'tool'), /CHECK/);
});

test('rows go with their bot', () => {
  const db = booted();
  record(db, 'bot_1', 1);
  record(db, 'bot_2', 1);
  db.prepare(`DELETE FROM ${BOTS_TABLE} WHERE id = 'bot_1'`).run();
  assert.deepEqual(db.prepare(`SELECT bot_id FROM ${BOT_MESSAGES_TABLE}`).all().map((row) => row.bot_id), ['bot_2']);
  assert.throws(() => record(db, 'bot_missing', 1), /FOREIGN KEY/);
});

test('the file runs on its own against a database path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-0055-'));
  try {
    const file = path.join(dir, 'oar.db');
    new Database(file).close();
    assert.equal(migrate(file).applied, true);
    assert.equal(migrate(file).applied, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
