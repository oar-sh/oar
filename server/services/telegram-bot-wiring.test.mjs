import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { TELEGRAM_API_BASE_URL } from '../../shared/telegram-api.mjs';
import { TELEGRAM_TEST_HOOK, testTelegramBaseUrl, wireTelegramBots } from './telegram-bot-wiring.mjs';

// The e2e specs' test hook: taken only as a loopback http URL. Every call
// here goes to a fake fetch, which records the URL and never reaches a network.
const TOKEN = '123456:TEST-not-a-real-token';

test('the hook is empty and sealed: no key can be added to it', () => {
  assert.equal(TELEGRAM_TEST_HOOK.baseUrl, '');
  assert.equal(Object.isSealed(TELEGRAM_TEST_HOOK), true);
  assert.equal(testTelegramBaseUrl(), '');
});

test('a loopback http URL is taken, without a trailing slash', () => {
  assert.equal(testTelegramBaseUrl({ baseUrl: 'http://127.0.0.1:4100' }), 'http://127.0.0.1:4100');
  assert.equal(testTelegramBaseUrl({ baseUrl: 'http://localhost:4100/' }), 'http://localhost:4100');
  assert.equal(testTelegramBaseUrl({ baseUrl: 'http://[::1]:4100/fake/' }), 'http://[::1]:4100/fake');
});

test('anything else is ignored: other hosts, https, credentials, junk', () => {
  for (const baseUrl of [
    'http://example.com:4100',
    'http://127.0.0.2:4100',
    'http://127.0.0.1.example.com',
    'http://10.0.0.5:4100',
    'https://127.0.0.1:4100',
    'https://api.telegram.org',
    'http://user:pass@127.0.0.1:4100',
    'http://user@localhost:4100',
    'file:///tmp/fake',
    'not a url',
    '',
    null,
  ]) {
    assert.equal(testTelegramBaseUrl({ baseUrl }), '', String(baseUrl));
  }
});

async function addWith(hook) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const tokens = new Map();
  const ownerSecretStore = {
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => tokens.set(id, token),
    deleteBotToken: (id) => tokens.delete(id),
    botTokenIds: () => [...tokens.keys()],
  };
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    const result = String(url).endsWith('/getMe') ? { id: 123456, is_bot: true, username: 'home_test_bot' } : [];
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result }) };
  };
  const wired = wireTelegramBots(express(), {
    auth: (_req, _res, next) => next(),
    db,
    ownerSecretStore,
    logger: { log() {}, warn() {} },
    fetchImpl,
    hook,
  });
  try {
    await wired.botService.add({ name: 'Home', token: TOKEN });
  } finally {
    wired.dispose();
  }
  return urls.map((url) => new URL(url).origin);
}

test('the wiring calls Telegram itself when the hook holds a URL that is not loopback http', async () => {
  for (const baseUrl of ['https://example.com', 'http://example.com:4100', 'https://127.0.0.1:4100']) {
    const origins = await addWith({ baseUrl });
    assert.deepEqual([...new Set(origins)], [TELEGRAM_API_BASE_URL], baseUrl);
  }
  assert.deepEqual([...new Set(await addWith({ baseUrl: '' }))], [TELEGRAM_API_BASE_URL]);
});

test('the wiring calls the loopback fake when the hook holds one', async () => {
  assert.deepEqual([...new Set(await addWith({ baseUrl: 'http://127.0.0.1:4100' }))], ['http://127.0.0.1:4100']);
});
