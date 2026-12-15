import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createTelegramBotService } from '../services/telegram-bot-service.mjs';
import { TELEGRAM_SECRET_HEADER, registerTelegramWebhookRoutes } from './telegram-webhook-routes.mjs';

// The webhook route and the owner's mode switch over a loopback socket; the
// Telegram calls go to a fake fetch (no network), the tokens are fake.
const TOKEN = '123456:TEST-not-a-real-token';
const OTHER_TOKEN = '654321:TEST-not-a-real-token-two';
const PUBLIC = 'https://relay.example.com';

async function startApp({ publicBaseUrl = () => PUBLIC } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const tokens = new Map();
  const hashes = new Map();
  const secrets = {
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => tokens.set(id, token),
    deleteBotToken: (id) => tokens.delete(id),
    botTokenIds: () => [...tokens.keys()],
    botWebhookSecretHash: (id) => hashes.get(id) || '',
    setBotWebhookSecretHash: (id, hash) => { if (hash === null) hashes.delete(id); else hashes.set(id, hash); return true; },
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ method: String(url).split('/').pop(), body: JSON.parse(init.body) });
    const method = String(url).split('/').pop();
    const json = method === 'getUpdates' ? { ok: true, result: [] } : { ok: true, result: true };
    return { ok: true, status: 200, text: async () => JSON.stringify(json) };
  };
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)), error: (text) => lines.push(String(text)) };
  const repository = createBotRepository(db);
  const seen = [];
  const botService = createTelegramBotService({
    repository, secrets, fetchImpl, logger, pollSeconds: 0,
    baseUrl: 'https://telegram.test',
    onLinkedUpdate: ({ update }) => { seen.push(update.update_id); },
    setTimer: () => ({}), clearTimer: () => {},
  });
  const app = express();
  app.use(express.json());
  const authed = [];
  const auth = (req, res, next) => {
    authed.push(`${req.method} ${req.path}`);
    if (req.get('x-test-owner') !== 'yes') return res.status(401).json({ error: 'Unauthorized' });
    return next();
  };
  registerTelegramWebhookRoutes(app, { auth, botService, publicBaseUrl });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  for (const [id, token] of [['bot_a', TOKEN], ['bot_b', OTHER_TOKEN]]) {
    repository.insert({ id, name: 'Home', username: 'home_test_bot' });
    tokens.set(id, token);
  }
  return {
    port, db, tokens, hashes, calls, lines, seen, authed, botService, repository,
    close: () => { botService.stop(); return new Promise((resolve) => server.close(resolve)); },
  };
}

function request(port, method, path, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const owner = { 'x-test-owner': 'yes' };
const webhook = (app, id, secret, body) => request(app.port, 'POST', `/api/telegram/${id}/webhook`, {
  body, headers: secret === undefined ? {} : { [TELEGRAM_SECRET_HEADER]: secret },
});
const lastSecret = (app) => app.calls.filter((call) => call.method === 'setWebhook').pop().body.secret_token;

test('the mode switch is the owner\'s; the webhook route is public and answers 200 with an empty body', async () => {
  const app = await startApp();
  try {
    app.botService.start();
    assert.equal((await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'webhook' } })).status, 401);
    assert.equal(app.calls.length, 0);
    const switched = await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'webhook' }, headers: owner });
    assert.equal(switched.status, 200);
    assert.equal(JSON.parse(switched.text).bot.mode, 'webhook');
    const secret = lastSecret(app);
    assert.equal(app.calls.find((call) => call.method === 'setWebhook').body.url, `${PUBLIC}/api/telegram/bot_a/webhook`);
    assert.equal(switched.text.includes(secret), false);

    app.authed.length = 0;
    const answer = await webhook(app, 'bot_a', secret, { update_id: 1, message: { chat: { id: 1, type: 'private' }, text: 'hi' } });
    assert.deepEqual({ status: answer.status, text: answer.text }, { status: 200, text: '' });
    assert.deepEqual(app.authed, [], 'the webhook route does not go through the owner\'s auth');
    await app.botService.whenWebhookIdle('bot_a');
    assert.equal(app.repository.get('bot_a').pollingOffset, 2);

    const bad = await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'carrier pigeon' }, headers: owner });
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.text).code, 'BOT_MODE_INVALID');
    const back = await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'polling' }, headers: owner });
    assert.equal(JSON.parse(back.text).bot.mode, 'polling');
  } finally {
    await app.close();
  }
});

test('a plain-http public address: 409 and no Telegram call', async () => {
  const app = await startApp({ publicBaseUrl: () => 'http://relay.example.com' });
  try {
    app.botService.start();
    const answer = await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'webhook' }, headers: owner });
    assert.equal(answer.status, 409);
    assert.equal(JSON.parse(answer.text).code, 'BOT_WEBHOOK_URL_NOT_HTTPS');
    assert.equal(app.calls.length, 0);
  } finally {
    await app.close();
  }
});

test('every refusal is the same 401 with an empty body', async () => {
  const app = await startApp();
  try {
    const update = { update_id: 9, message: { chat: { id: 1, type: 'private' }, text: 'hi' } };
    // The bots do not run yet, with a hash already stored.
    app.repository.setMode('bot_a', 'webhook');
    const early = 'early-secret-of-a-bot-not-running-yet';
    app.hashes.set('bot_a', crypto.createHash('sha256').update(early).digest('hex'));
    const notRunning = await webhook(app, 'bot_a', early, update);
    app.repository.setMode('bot_a', 'polling');
    app.hashes.clear();

    app.botService.start();
    await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'webhook' }, headers: owner });
    const secretA = lastSecret(app);
    await request(app.port, 'POST', '/api/bots/bot_b/mode', { body: { mode: 'webhook' }, headers: owner });
    const secretB = lastSecret(app);
    app.repository.insert({ id: 'bot_p', name: 'Polls' });
    app.tokens.set('bot_p', '777777:TEST-not-a-real-token-three');
    // A's secret with another last character, whatever that character is.
    const wrongA = `${secretA.slice(0, -1)}${secretA.endsWith('A') ? 'B' : 'A'}`;

    const refusals = {
      notRunning,
      otherBotsSecret: await webhook(app, 'bot_a', secretB, update),
      unknownId: await webhook(app, 'bot_x', secretA, update),
      pollingBot: await webhook(app, 'bot_p', secretA, update),
      noHeader: await webhook(app, 'bot_a', undefined, update),
      emptyHeader: await webhook(app, 'bot_a', '', update),
      tooLong: await webhook(app, 'bot_a', `${secretA}${'x'.repeat(257)}`, update),
      wrong: await webhook(app, 'bot_a', wrongA, update),
    };
    app.hashes.delete('bot_a');
    refusals.missingHash = await webhook(app, 'bot_a', secretA, update);
    for (const [name, answer] of Object.entries(refusals)) {
      assert.equal(answer.status, 401, name);
      assert.equal(answer.text, '', name);
      assert.equal(answer.headers['content-type'], undefined, name);
    }
    await app.botService.whenWebhookIdle('bot_a');
    assert.equal(app.repository.get('bot_a').pollingOffset, 0, 'nothing was handled');
    assert.equal((await webhook(app, 'bot_b', secretB, update)).status, 200);
  } finally {
    await app.close();
  }
});

test('no log line or error body carries the secret header, the update or a token', async () => {
  const app = await startApp();
  try {
    app.botService.start();
    await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'webhook' }, headers: owner });
    const secret = lastSecret(app);
    app.repository.setChatId('bot_a', '1');
    const bodies = [];
    const words = 'private words of the update';
    for (const [id, header] of [['bot_a', secret], ['bot_a', `${secret}-x`], ['bot_b', secret], ['bot_zz', secret]]) {
      bodies.push((await webhook(app, id, header, { update_id: 3, message: { chat: { id: 1, type: 'private' }, text: words } })).text);
    }
    await app.botService.whenWebhookIdle('bot_a');
    assert.deepEqual(app.seen, [3], 'the linked chat\'s update went on');
    bodies.push((await request(app.port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'push' }, headers: owner })).text);
    bodies.push((await request(app.port, 'POST', '/api/bots/bot_zz/mode', { body: { mode: 'webhook' }, headers: owner })).text);
    const everything = [...app.lines, ...bodies].join('\n');
    for (const needle of [secret, words, TOKEN, TOKEN.split(':')[1], OTHER_TOKEN.split(':')[1]]) {
      assert.equal(everything.includes(needle), false, `found ${needle.slice(0, 6)}…`);
    }
  } finally {
    await app.close();
  }
});
