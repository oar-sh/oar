import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { BotServiceError, LINKED_REPLY_TEXT, createTelegramBotService } from './telegram-bot-service.mjs';

// Webhook mode (slice 7). Every Telegram call goes to a fake fetch: nothing
// here reaches a network, and the tokens are fake.
const TOKEN = '123456:TEST-not-a-real-token';
const SECRET = TOKEN.slice(TOKEN.indexOf(':') + 1);
const ROTATED = '123456:TEST-not-a-real-token-rotated';
const ROTATED_SECRET = ROTATED.slice(ROTATED.indexOf(':') + 1);
const OTHER_TOKEN = '654321:TEST-not-a-real-token-two';
const BASE = 'https://telegram.test';
const PUBLIC = 'https://relay.example.com/oar/';
const OWNER_CHAT = 4242;

const ok = (result) => ({ json: { ok: true, result } });
const fail = (status, description = 'Bad') => ({ status, json: { ok: false, error_code: status, description } });
const ME = ok({ id: 123456, is_bot: true, first_name: 'Home', username: 'home_test_bot' });
const message = (updateId, chatId, text) => ({
  update_id: updateId,
  message: { message_id: updateId, chat: { id: chatId, type: 'private' }, from: { id: chatId }, text },
});
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function fakeSecrets() {
  const tokens = new Map();
  const hashes = new Map();
  return {
    tokens,
    hashes,
    failHashWrite: false,
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => { tokens.set(id, token); return { botId: id }; },
    deleteBotToken: (id) => { hashes.delete(id); return tokens.delete(id); },
    botTokenIds: () => [...tokens.keys()],
    botWebhookSecretHash: (id) => hashes.get(id) || '',
    setBotWebhookSecretHash(id, hash) {
      if (this.failHashWrite) throw new Error('disk full');
      if (!tokens.has(id)) throw new Error('This bot has no token on this relay.');
      if (hash === null) hashes.delete(id); else hashes.set(id, hash);
      return true;
    },
  };
}

function fakeTelegram(answers = {}) {
  const calls = [];
  const fake = { calls, answers };
  fake.fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), method, body });
    const list = fake.answers[method] || [{ json: { ok: true, result: true } }];
    let answer = list.length > 1 ? list.shift() : list[0];
    if (typeof answer === 'function') answer = await answer({ url: String(url), body, signal: init.signal });
    const status = answer.status ?? 200;
    const text = JSON.stringify(answer.json ?? { ok: true, result: true });
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  return fake;
}

function setup({ answers = {}, onLinkedUpdate = null } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const repository = createBotRepository(db);
  const secrets = fakeSecrets();
  const telegram = fakeTelegram(answers);
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)) };
  const timers = [];
  const service = createTelegramBotService({
    repository,
    secrets,
    fetchImpl: telegram.fetchImpl,
    baseUrl: BASE,
    logger,
    now: () => Date.parse('2026-12-11T10:00:00.000Z'),
    random: () => 0.5,
    pollSeconds: 0,
    onLinkedUpdate,
    setTimer: (fn, delay) => { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer) timer.cleared = true; },
  });
  return { db, repository, secrets, telegram, lines, service, timers };
}

function seedBot(ctx, id = 'bot_a', token = TOKEN) {
  ctx.repository.insert({ id, name: 'Home', username: 'home_test_bot' });
  ctx.secrets.setBotToken(id, token);
  return id;
}

const callsOf = (ctx, method) => ctx.telegram.calls.filter((call) => call.method === method);

// Switches a seeded, started bot to webhook mode; resolves the secret Telegram was handed.
async function toWebhook(ctx, id) {
  await ctx.service.setMode(id, 'webhook', { publicBaseUrl: PUBLIC });
  const set = callsOf(ctx, 'setWebhook');
  return set[set.length - 1].body.secret_token;
}

test('to webhook: the poll stops first, setWebhook gets the URL, a fresh secret and the poll\'s update kinds; only its hash is kept', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.service.start();
  assert.equal(ctx.service.isPolling(id), true);
  let pollingDuringSet = null;
  ctx.telegram.answers.setWebhook = [() => { pollingDuringSet = ctx.service.isPolling(id); return ok(true); }];
  const view = await ctx.service.setMode(id, 'webhook', { publicBaseUrl: PUBLIC });
  assert.equal(pollingDuringSet, false, 'never polling while the webhook is set');
  assert.equal(ctx.service.isPolling(id), false);
  assert.equal(ctx.repository.get(id).mode, 'webhook');
  assert.equal(view.mode, 'webhook');
  const [call] = callsOf(ctx, 'setWebhook');
  assert.equal(call.body.url, 'https://relay.example.com/oar/api/telegram/bot_a/webhook');
  assert.deepEqual(call.body.allowed_updates, ['message', 'callback_query']);
  assert.match(call.body.secret_token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(ctx.secrets.hashes.get(id), sha256(call.body.secret_token));
  assert.equal(JSON.stringify(view).includes(call.body.secret_token), false);
  // A second switch to webhook is a repair: a new secret, the old one no longer opens the route.
  const second = await toWebhook(ctx, id);
  assert.notEqual(second, call.body.secret_token);
  assert.equal(ctx.service.acceptWebhook(id, call.body.secret_token, { update_id: 1 }), false);
  assert.equal(ctx.service.acceptWebhook(id, second, { update_id: 1 }), true);
  ctx.service.stop();
});

test('to webhook without an https public address: 409 and not one fetch', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.service.start();
  for (const publicBaseUrl of ['http://relay.example.com', '', 'not a url', 'ftp://relay.example.com']) {
    await assert.rejects(ctx.service.setMode(id, 'webhook', { publicBaseUrl }), (error) => error instanceof BotServiceError && error.status === 409 && error.code === 'BOT_WEBHOOK_URL_NOT_HTTPS');
  }
  assert.equal(ctx.telegram.calls.length, 0);
  assert.equal(ctx.service.isPolling(id), true, 'the poll was not touched');
  assert.equal(ctx.repository.get(id).mode, 'polling');
  assert.equal(ctx.secrets.hashes.size, 0);
  ctx.service.stop();
});

test('setMode refuses a bad mode, an unknown bot, a bot without a token, and bots that do not run', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.repository.insert({ id: 'bot_b', name: 'No token' });
  await assert.rejects(ctx.service.setMode(id, 'webhook', { publicBaseUrl: PUBLIC }), { status: 503, code: 'BOT_UNAVAILABLE' });
  ctx.service.start();
  await assert.rejects(ctx.service.setMode(id, 'push', { publicBaseUrl: PUBLIC }), { status: 400, code: 'BOT_MODE_INVALID' });
  await assert.rejects(ctx.service.setMode('bot_x', 'webhook', { publicBaseUrl: PUBLIC }), { status: 404, code: 'BOT_NOT_FOUND' });
  await assert.rejects(ctx.service.setMode('bot_b', 'webhook', { publicBaseUrl: PUBLIC }), { status: 409, code: 'BOT_NO_TOKEN' });
  assert.equal(ctx.telegram.calls.length, 0);
  // Polling while polling changes nothing and calls nothing.
  await ctx.service.setMode(id, 'polling');
  assert.equal(ctx.telegram.calls.length, 0);
  ctx.service.stop();
});

test('setWebhook refused: the bot stays polling, its poll runs again, no hash is left', async () => {
  const ctx = setup({ answers: { setWebhook: [fail(400, `Bad Request: bad webhook at ${BASE}/bot${TOKEN}/setWebhook`)] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await assert.rejects(ctx.service.setMode(id, 'webhook', { publicBaseUrl: PUBLIC }), (error) => error.status === 502 && error.code === 'BOT_WEBHOOK_NOT_SET' && !error.message.includes(SECRET));
  assert.equal(ctx.repository.get(id).mode, 'polling');
  assert.equal(ctx.service.isPolling(id), true);
  assert.equal(ctx.secrets.hashes.has(id), false);
  ctx.service.stop();
});

test('a hash that cannot be stored: 500, no setWebhook, the poll runs again', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.service.start();
  ctx.secrets.failHashWrite = true;
  await assert.rejects(ctx.service.setMode(id, 'webhook', { publicBaseUrl: PUBLIC }), { status: 500, code: 'BOT_WEBHOOK_NOT_STORED' });
  assert.equal(callsOf(ctx, 'setWebhook').length, 0);
  assert.equal(ctx.service.isPolling(id), true);
  assert.equal(ctx.repository.get(id).mode, 'polling');
  ctx.service.stop();
});

test('back to polling: deleteWebhook first, then mode polling, the hash gone and the poll running', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.service.start();
  const secret = await toWebhook(ctx, id);
  let pollingDuringDelete = null;
  ctx.telegram.answers.deleteWebhook = [() => { pollingDuringDelete = ctx.service.isPolling(id); return ok(true); }];
  const view = await ctx.service.setMode(id, 'polling');
  assert.equal(pollingDuringDelete, false, 'never polling while the webhook is still set');
  assert.equal(callsOf(ctx, 'deleteWebhook').length, 1);
  assert.equal(view.mode, 'polling');
  assert.equal(ctx.repository.get(id).mode, 'polling');
  assert.equal(ctx.secrets.hashes.has(id), false);
  assert.equal(ctx.service.isPolling(id), true);
  assert.equal(ctx.service.acceptWebhook(id, secret, { update_id: 1 }), false);
  ctx.service.stop();
});

test('back to polling: a refused token still switches; any other failure keeps webhook mode', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.service.start();
  const secret = await toWebhook(ctx, id);
  ctx.telegram.answers.deleteWebhook = [fail(500, 'Internal')];
  await assert.rejects(ctx.service.setMode(id, 'polling'), { status: 502, code: 'BOT_WEBHOOK_NOT_DELETED' });
  assert.equal(ctx.repository.get(id).mode, 'webhook');
  assert.equal(ctx.service.isPolling(id), false);
  assert.equal(ctx.service.acceptWebhook(id, secret, { update_id: 1 }), true, 'the webhook still works');

  ctx.telegram.answers.deleteWebhook = [fail(401, 'Unauthorized')];
  await ctx.service.setMode(id, 'polling');
  assert.equal(ctx.repository.get(id).mode, 'polling');
  assert.equal(ctx.service.isPolling(id), true);
  ctx.service.stop();
});

test('acceptWebhook: false for every refusal alike; true only for this bot\'s secret in webhook mode', async () => {
  const ctx = setup();
  const a = seedBot(ctx, 'bot_a', TOKEN);
  const b = seedBot(ctx, 'bot_b', OTHER_TOKEN);
  const p = seedBot(ctx, 'bot_p', '777777:TEST-not-a-real-token-three');
  ctx.service.start();
  const secretA = await toWebhook(ctx, a);
  const secretB = await toWebhook(ctx, b);
  const update = { update_id: 5 };
  assert.equal(ctx.service.acceptWebhook(a, secretB, update), false, 'another bot\'s secret');
  assert.equal(ctx.service.acceptWebhook('bot_x', secretA, update), false, 'unknown id');
  assert.equal(ctx.service.acceptWebhook(p, secretA, update), false, 'a polling bot');
  ctx.secrets.hashes.set(p, sha256(secretA));
  assert.equal(ctx.service.acceptWebhook(p, secretA, update), false, 'a polling bot, even with a hash');
  assert.equal(ctx.service.acceptWebhook(a, undefined, update), false, 'no header');
  assert.equal(ctx.service.acceptWebhook(a, '', update), false, 'empty header');
  assert.equal(ctx.service.acceptWebhook(a, [secretA], update), false, 'header as a list');
  assert.equal(ctx.service.acceptWebhook(a, 'x'.repeat(257), update), false, 'too long');
  assert.equal(ctx.service.acceptWebhook(a, `${secretA}x`, update), false, 'wrong');
  assert.equal(ctx.service.acceptWebhook(a, secretA, update), true);
  ctx.secrets.hashes.delete(a);
  assert.equal(ctx.service.acceptWebhook(a, secretA, update), false, 'no stored hash');
  ctx.secrets.hashes.set(a, 'not-a-hash');
  assert.equal(ctx.service.acceptWebhook(a, secretA, update), false, 'a broken stored hash');
  ctx.secrets.hashes.set(a, sha256(secretA));
  ctx.service.stop();
  assert.equal(ctx.service.acceptWebhook(a, secretA, update), false, 'bots not running');
});

test('webhook updates: /start links, the linked chat reaches onLinkedUpdate, in order, and a redelivery is handled once', async () => {
  const seen = [];
  const ctx = setup({ onLinkedUpdate: ({ bot, update }) => { seen.push([bot.id, update.update_id]); } });
  const id = seedBot(ctx);
  ctx.service.start();
  const secret = await toWebhook(ctx, id);
  const { code } = ctx.service.createLinkCode(id);
  assert.equal(ctx.service.isPolling(id), false, 'a start code does not start a poll in webhook mode');

  assert.equal(ctx.service.acceptWebhook(id, secret, message(100, OWNER_CHAT, `/start ${code}`)), true);
  await ctx.service.whenWebhookIdle(id);
  assert.equal(ctx.repository.get(id).chatId, String(OWNER_CHAT));
  assert.deepEqual(callsOf(ctx, 'sendMessage').map((call) => call.body.text), [LINKED_REPLY_TEXT]);
  assert.equal(ctx.repository.get(id).pollingOffset, 101);

  for (const update of [message(101, OWNER_CHAT, 'one'), message(102, OWNER_CHAT, 'two'), message(101, OWNER_CHAT, 'one'), message(100, OWNER_CHAT, 'old')]) {
    assert.equal(ctx.service.acceptWebhook(id, secret, update), true);
  }
  await ctx.service.whenWebhookIdle(id);
  assert.deepEqual(seen, [[id, 101], [id, 102]], 'in order, each once');
  assert.equal(ctx.repository.get(id).pollingOffset, 103);
  // No update_id, or not an object: accepted (Telegram stops resending) and not handled.
  assert.equal(ctx.service.acceptWebhook(id, secret, { message: { chat: { id: OWNER_CHAT } } }), true);
  assert.equal(ctx.service.acceptWebhook(id, secret, null), true);
  await ctx.service.whenWebhookIdle(id);
  assert.equal(seen.length, 2);
  assert.equal(callsOf(ctx, 'getUpdates').length, 0, 'never polled');
  ctx.service.stop();
});

test('token replacement in webhook mode: the old token removes the webhook, then the bot polls with the new one', async () => {
  const ctx = setup({ answers: { getMe: [ME] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await toWebhook(ctx, id);
  ctx.telegram.calls.length = 0;
  await ctx.service.replaceToken(id, ROTATED);
  const deletes = callsOf(ctx, 'deleteWebhook');
  assert.equal(deletes.length, 1);
  assert.ok(deletes[0].url.includes(`/bot${TOKEN}/`), 'with the old token');
  assert.deepEqual(ctx.telegram.calls.map((call) => call.method), ['getMe', 'deleteWebhook']);
  assert.equal(ctx.repository.get(id).mode, 'polling');
  assert.equal(ctx.secrets.hashes.has(id), false);
  assert.equal(ctx.secrets.tokens.get(id), ROTATED);
  assert.equal(ctx.service.isPolling(id), true);
  ctx.service.stop();
});

test('token replacement in webhook mode: the old token fails, one more try with the new one after getMe', async () => {
  const ctx = setup({ answers: { getMe: [ME], deleteWebhook: [fail(401, 'Unauthorized'), ok(true)] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await toWebhook(ctx, id);
  ctx.telegram.calls.length = 0;
  await ctx.service.replaceToken(id, ROTATED);
  assert.deepEqual(ctx.telegram.calls.map((call) => call.method), ['getMe', 'deleteWebhook', 'deleteWebhook']);
  const [first, second] = callsOf(ctx, 'deleteWebhook');
  assert.ok(first.url.includes(`/bot${TOKEN}/`));
  assert.ok(second.url.includes(`/bot${ROTATED}/`));
  assert.equal(ctx.repository.get(id).mode, 'polling');
  assert.equal(ctx.service.isPolling(id), true);
  ctx.service.stop();
});

test('token replacement in webhook mode: both tries fail, the bot polls anyway and the 409 shows; no third try', async () => {
  const ctx = setup({ answers: {
    getMe: [ME],
    deleteWebhook: [fail(401, 'Unauthorized'), fail(500, 'Internal')],
    getUpdates: [fail(409, 'Conflict: can\'t use getUpdates method while webhook is active')],
  } });
  const id = seedBot(ctx);
  ctx.service.start();
  await toWebhook(ctx, id);
  ctx.telegram.calls.length = 0;
  await ctx.service.replaceToken(id, ROTATED);
  assert.equal(callsOf(ctx, 'deleteWebhook').length, 2);
  assert.equal(ctx.repository.get(id).mode, 'polling');
  assert.equal(ctx.service.isPolling(id), true);
  const timer = ctx.timers.find((entry) => !entry.cleared && !entry.ran);
  timer.ran = true;
  await timer.fn();
  assert.equal(ctx.service.get(id).poll.error, 'conflict');
  assert.equal(ctx.service.isPolling(id), false);
  assert.equal(ctx.timers.filter((entry) => !entry.cleared && !entry.ran).length, 0, 'no loop');
  assert.equal(callsOf(ctx, 'deleteWebhook').length, 2);
  const everything = ctx.lines.join('\n');
  for (const needle of [SECRET, ROTATED_SECRET]) assert.equal(everything.includes(needle), false);
  ctx.service.stop();
});

test('remove in webhook mode deletes the webhook with the bot\'s token', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.service.start();
  await toWebhook(ctx, id);
  ctx.telegram.calls.length = 0;
  assert.equal(ctx.service.remove(id), true);
  await new Promise((resolve) => setImmediate(resolve));
  const deletes = callsOf(ctx, 'deleteWebhook');
  assert.equal(deletes.length, 1);
  assert.ok(deletes[0].url.includes(`/bot${TOKEN}/`));
  assert.equal(ctx.secrets.tokens.has(id), false);
  ctx.service.stop();
});

test('no webhook secret, token or update text in any log line, error or view', async () => {
  const ctx = setup({ answers: { getMe: [ME] } });
  const id = seedBot(ctx);
  ctx.service.start();
  const secret = await toWebhook(ctx, id);
  const errors = [];
  const collect = async (promise) => { try { await promise; } catch (error) { errors.push(`${error.message} ${JSON.stringify(error)}`); } };
  ctx.telegram.answers.setWebhook = [fail(400, `Bad Request: secret ${secret} at ${BASE}/bot${TOKEN}/setWebhook`)];
  await collect(ctx.service.setMode(id, 'webhook', { publicBaseUrl: PUBLIC }));
  ctx.telegram.answers.deleteWebhook = [fail(500, `Internal: ${secret} ${BASE}/bot${TOKEN}/deleteWebhook`)];
  await collect(ctx.service.setMode(id, 'polling'));
  await collect(ctx.service.setMode(id, 'webhook', { publicBaseUrl: 'http://relay.example.com' }));
  assert.equal(errors.length, 3);
  // The refused setWebhook's secret was dropped; the one before still opens the route.
  const refused = callsOf(ctx, 'setWebhook').pop().body.secret_token;
  assert.notEqual(refused, secret);
  assert.equal(ctx.service.acceptWebhook(id, refused, message(6, OWNER_CHAT, 'never handled')), false);
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  assert.equal(ctx.service.acceptWebhook(id, secret, message(7, OWNER_CHAT, 'private words in the update')), true);
  await ctx.service.whenWebhookIdle(id);
  ctx.service.acceptWebhook(id, `${secret}-wrong`, message(8, OWNER_CHAT, 'more words'));
  ctx.telegram.answers.deleteWebhook = [fail(401, `Unauthorized ${secret}`), fail(500, `Internal ${secret}`)];
  await ctx.service.replaceToken(id, ROTATED);
  assert.ok(ctx.lines.length >= 3, `the failures were logged: ${ctx.lines.length}`);
  const everything = [...ctx.lines, ...errors, JSON.stringify(ctx.service.list())].join('\n');
  for (const needle of [secret, refused, SECRET, ROTATED_SECRET, '123456:', 'private words', 'more words', 'never handled', sha256(secret)]) {
    assert.equal(everything.includes(needle), false, `found ${needle.slice(0, 6)}…`);
  }
  ctx.service.stop();
});

test('bot repository setMode: polling or webhook, anything else refused', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const repository = createBotRepository(db);
  repository.insert({ id: 'bot_a', name: 'Home' });
  assert.equal(repository.setMode('bot_a', 'webhook'), true);
  assert.equal(repository.get('bot_a').mode, 'webhook');
  assert.equal(repository.setMode('bot_a', 'polling'), true);
  assert.equal(repository.get('bot_a').mode, 'polling');
  assert.equal(repository.setMode('bot_x', 'webhook'), false);
  for (const mode of ['push', '', null, 'WEBHOOK']) assert.throws(() => repository.setMode('bot_a', mode), /Unknown bot mode/);
  assert.equal(repository.get('bot_a').mode, 'polling');
});
