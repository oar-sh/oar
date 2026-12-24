import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotSessionLinkRepository } from '../repositories/bot-session-link-repository.mjs';
import { createTelegramBotService } from './telegram-bot-service.mjs';
import { BOT_VIEW_KEYS, botViewKeys } from '../../tests/helpers/bot-view-keys.mjs';

// The bot specs check GET /api/bots against BOT_VIEW_KEYS: the service's view
// has exactly those keys, whatever state the bot is in. No network: the
// fetch is a fake that is never meant to be called.
const TOKEN = '123456:TEST-not-a-real-token';

test("the service's bot view has the keys the specs expect, in every state", () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const repository = createBotRepository(db);
  const links = createBotSessionLinkRepository(db);
  const tokens = new Map();
  const service = createTelegramBotService({
    repository,
    links,
    secrets: {
      botToken: (id) => tokens.get(id) || '',
      setBotToken: (id, token) => tokens.set(id, token),
      deleteBotToken: (id) => tokens.delete(id),
      botTokenIds: () => [...tokens.keys()],
    },
    fetchImpl: async () => { throw new Error('no network in this test'); },
    logger: { log() {}, warn() {} },
  });
  const expected = [...BOT_VIEW_KEYS].sort();

  repository.insert({ id: 'bot_a', name: 'Home', username: 'home_test_bot' });
  assert.deepEqual(botViewKeys(service.get('bot_a')), expected, 'no token, no code, no links');

  tokens.set('bot_a', TOKEN);
  service.createLinkCode('bot_a');
  const NOW = '2026-12-11T10:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES ('conv-1', 'Chat', 'conv-1', 'active', ?, ?)`).run(NOW, NOW);
  service.linkSession('bot_a', 'conv-1');
  const view = service.get('bot_a');
  assert.deepEqual(botViewKeys(view), expected, 'a token, a code and a link');
  assert.deepEqual(view.sessions, [{ conversationId: 'conv-1', isDefault: true, archived: false, mode: 'all' }]);
  for (const bot of service.list()) assert.deepEqual(botViewKeys(bot), expected);
  service.stop();
});
