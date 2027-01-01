import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotMessageRepository } from '../repositories/bot-message-repository.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { TELEGRAM_SECRET_HEADER } from '../routes/telegram-webhook-routes.mjs';
import { ANSWER_IN_OAR_TEXT, CARD_CLOSED_TEXT } from './telegram-bot-inbound.mjs';
import { wireTelegramBots } from './telegram-bot-wiring.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';

// A webhook-delivered update, end to end through the wiring: Telegram's POST
// on a loopback socket, the bot service's secret check, onLinkedUpdate, and
// inbound. Telegram is a fake fetch (no network), the loopback and the relay
// asks are fakes, the token and the wrong secret are obviously fake; the right
// secret is the one the service makes at the switch (read from the fake
// setWebhook call).
const TOKEN = '123456:TEST-not-a-real-token';
const FAKE_SECRET = 'TEST-not-a-real-webhook-secret';
const PUBLIC = 'https://relay.example.com';
const CHAT = 4242;
const NIGHT = 'conv-fixture-night';
const AT = '2026-12-12T00:00:00.000Z';
const QUESTION_ID = 'b3f1c2d4-0000-4000-8000-00000000abcd';

// The relay asks as relay-ask-service.mjs shapes them. `get` and `answer` are
// all it offers, so an answer can only go through `answer`. The agent's
// question is no relay ask: it is a relay_questions row (insertAgentQuestion).
function fakeRelayAsks() {
  const asks = [
    { id: 'ask_fixture01', conversationId: NIGHT, prompt: 'Which database?', options: ['Postgres', 'SQLite'], choices: ['Postgres', 'SQLite'] },
    { id: 'ask_fixture02', conversationId: NIGHT, prompt: 'Let it go on?', options: ['Allow once', 'Stop'], choices: ['Allow once', 'Stop'], system: 'loop_guard' },
    { id: 'ask_fixture03', conversationId: NIGHT, prompt: 'Over there?', options: ['Yes'], choices: ['Yes'], relayId: 'relay-fixture-b' },
    { id: 'ask_fixture04', conversationId: NIGHT, prompt: 'Let the maintainer go on?', options: ['Allow', 'Stop'], choices: ['Allow', 'Stop'], system: 'pipeline_maintainer' },
  ];
  const byId = new Map(asks.map((ask) => [ask.id, { status: 'pending', kind: 'relay_ask', ...ask }]));
  const answered = [];
  return {
    answered,
    get: (id) => byId.get(id) || null,
    answer(id, input) {
      const ask = byId.get(id);
      if (!ask) throw Object.assign(new Error('not found'), { code: 'notFound' });
      if (ask.status !== 'pending') throw Object.assign(new Error('closed'), { code: 'closed' });
      answered.push({ id, ...input });
      ask.status = 'answered';
      return ask;
    },
  };
}

function fakeLoopback({ fail = null } = {}) {
  const requests = [];
  return {
    requests,
    async request(relay, method, path, options) {
      requests.push({ relay, method, path, ...options });
      if (fail) throw fail;
      return { ok: true };
    },
  };
}

// Telegram's Bot API, faked. A failing method answers 500 with the request's
// own URL (the token in it) in the description, as a proxy error page might.
function fakeTelegram() {
  const calls = [];
  const queue = [];
  const failing = new Set();
  let next = 600;
  const reply = (result) => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result }) });
  const fetchImpl = async (url, init = {}) => {
    const method = String(url).split('/').pop();
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({ method, body });
    if (failing.has(method)) {
      const description = `internal error at ${String(url)} (${TOKEN}, ${encodeURIComponent(TOKEN)})`;
      return { ok: false, status: 500, text: async () => JSON.stringify({ ok: false, error_code: 500, description }) };
    }
    if (method === 'getUpdates') return reply(queue.splice(0));
    if (method === 'sendMessage') return reply({ message_id: (next += 1), chat: { id: body.chat_id }, date: 0, text: body.text });
    return reply(true);
  };
  return {
    calls,
    queue,
    failing,
    fetchImpl,
    of: (method) => calls.filter((call) => call.method === method),
    toasts: () => calls.filter((call) => call.method === 'answerCallbackQuery').map((call) => call.body.text),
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
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const OWNER = { 'x-test-owner': 'yes' };

// An agent's own question (AskUserQuestion), stored on its turn as the relay stores it.
function insertAgentQuestion(db) {
  db.prepare(`
    INSERT INTO queue (id, conversation_id, model, relay_mode, text, status, timestamp)
    VALUES ('turn-fixture-night', ?, 'claude-sonnet-5', 'ask', 'go on', 'processing', ?)
  `).run(NIGHT, AT);
  db.prepare(`
    INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, relay_mode, prompt, choices, request, status, created_at, expires_at)
    VALUES (?, 'turn-fixture-night', ?, 'msg-fixture', 'ask', 'Ship it?', '["Yes","Later"]', ?, 'pending', ?, '2099-01-01T00:00:00.000Z')
  `).run(QUESTION_ID, NIGHT, JSON.stringify({ context: { source: 'AskUserQuestion' }, allowFreeform: true }), AT);
}

const questionStatus = (db) => db.prepare('SELECT status FROM relay_questions WHERE id = ?').get(QUESTION_ID).status;

/** The relay's bots wired on a real express app; `mode` webhook switches bot_a over the owner route. */
async function startRelay({ mode = 'webhook', loopback = fakeLoopback() } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build', ?, ?)`).run(NIGHT, AT, AT);
  insertAgentQuestion(db);
  const tokens = new Map();
  const hashes = new Map();
  const ownerSecretStore = {
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => tokens.set(id, token),
    deleteBotToken: (id) => tokens.delete(id),
    botTokenIds: () => [...tokens.keys()],
    botWebhookSecretHash: (id) => hashes.get(id) || '',
    setBotWebhookSecretHash: (id, hash) => { if (hash === null) hashes.delete(id); else hashes.set(id, hash); return true; },
  };
  const telegram = fakeTelegram();
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)), error: (text) => lines.push(String(text)) };
  const relayAsks = fakeRelayAsks();
  const push = {
    notifyQuestion: () => Promise.resolve(null),
    notifyAsk: () => Promise.resolve(null),
    notifyTurnComplete: () => Promise.resolve(null),
    notifyTurnFailed: () => Promise.resolve(null),
  };
  const app = express();
  app.use(express.json());
  const auth = (req, res, next) => (req.get('x-test-owner') === 'yes' ? next() : res.status(401).json({ error: 'Unauthorized' }));
  const wired = wireTelegramBots(app, {
    auth, db, ownerSecretStore, push, logger,
    fetchImpl: telegram.fetchImpl,
    publicBaseUrl: () => PUBLIC,
    loopback,
    relayAsks,
  });
  // What reaches inbound: the wiring looks handleUpdate up on this object per update.
  const reached = [];
  const handleUpdate = wired.inbound.handleUpdate;
  wired.inbound.handleUpdate = (event) => { reached.push(event.update.update_id); return handleUpdate(event); };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const bodies = [];
  const repository = createBotRepository(db);
  const messages = createBotMessageRepository(db);
  repository.insert({ id: 'bot_a', name: 'bot_a', username: 'bot_a_test_bot' });
  tokens.set('bot_a', TOKEN);
  repository.setChatId('bot_a', String(CHAT));
  repository.setFlags('bot_a', { forwardAllAsks: true });
  db.prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES ('bot_a', ?, 1, ?)`).run(NIGHT, AT);

  let secret = '';
  if (mode === 'webhook') {
    wired.start();
    const switched = await request(port, 'POST', '/api/bots/bot_a/mode', { body: { mode: 'webhook' }, headers: OWNER });
    assert.equal(switched.status, 200);
    bodies.push(switched.text);
    secret = telegram.of('setWebhook').pop().body.secret_token;
    assert.ok(secret.length >= 32);
  }

  let updateId = 2000;
  const ctx = {
    db, port, telegram, lines, relayAsks, loopback, push, wired, reached, repository, messages, bodies,
    get secret() { return secret; },
    nextId: () => (updateId += 1),
    post: async (update, header = secret, botId = 'bot_a') => {
      const answer = await request(port, 'POST', `/api/telegram/${botId}/webhook`, {
        body: update,
        headers: header === null ? {} : { [TELEGRAM_SECRET_HEADER]: header },
      });
      bodies.push(answer.text);
      return answer;
    },
    /** The same updates, over the mode under test; resolves once inbound is done with them. */
    deliver: async (updates) => {
      if (mode === 'webhook') {
        for (const update of updates) assert.equal((await ctx.post(update)).status, 200);
        await wired.botService.whenWebhookIdle('bot_a');
      } else {
        telegram.queue.push(...updates);
        await wired.botService.pollOnce('bot_a');
      }
    },
    close: () => { wired.dispose(); return new Promise((resolve) => server.close(resolve)); },
  };
  return ctx;
}

const press = (id, data, messageId = 101) => ({
  update_id: id,
  callback_query: { id: `cb-${id}`, data, from: { id: CHAT }, message: { message_id: messageId, chat: { id: CHAT, type: 'private' } } },
});
const text = (id, words, extra = {}) => ({
  update_id: id,
  message: { message_id: id, from: { id: CHAT }, chat: { id: CHAT, type: 'private' }, text: words, ...extra },
});

// ── a. One refusal point, the same over both transports ────────────────────

const answeredToast = (choice) => tEn('telegram.inbound.answeredChoice', { choice });
const SETTLED_ANSWERED = tEn('telegram.inbound.alreadySettled', { outcome: tEn('telegram.inbound.settledAnswered') });

const PRESSES = [
  ['a plain relay_tool ask, option 1', 'a:ask_fixture01:1', 101, answeredToast('SQLite')],
  ['the same press again (stale)', 'a:ask_fixture01:1', 101, SETTLED_ANSWERED],
  ['a forged id: an agent\'s question', `a:${QUESTION_ID}:0`, 101, ANSWER_IN_OAR_TEXT],
  ['a forged id: the maintainer\'s Allow', 'a:ask_fixture04:0', 101, ANSWER_IN_OAR_TEXT],
  ['the loop guard (a card a bot may answer)', 'a:ask_fixture02:0', 101, answeredToast('Allow once')],
  ['the loop guard again (stale)', 'a:ask_fixture02:1', 101, SETTLED_ANSWERED],
  ['a mirror of another relay\'s card', 'a:ask_fixture03:0', 101, ANSWER_IN_OAR_TEXT],
  ['an ask that is gone (stale)', 'a:ask_fixturegone:0', 101, CARD_CLOSED_TEXT],
  ['an option out of range on a settled ask', 'a:ask_fixture01:7', 101, SETTLED_ANSWERED],
  ['m:0 on the agent question\'s message', 'm:0', 152, ANSWER_IN_OAR_TEXT],
  ['callback data that is not ours', 'z:forged', 101, ANSWER_IN_OAR_TEXT],
];

async function pressAll(mode) {
  const ctx = await startRelay({ mode });
  try {
    ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 152, conversationId: NIGHT, askId: QUESTION_ID, kind: 'ask' });
    const before = ctx.telegram.calls.length;
    await ctx.deliver(PRESSES.map(([, data, messageId]) => press(ctx.nextId(), data, messageId)));
    const after = ctx.telegram.calls.slice(before).filter((call) => call.method !== 'getUpdates');
    return {
      reached: ctx.reached.length,
      toasts: after.filter((call) => call.method === 'answerCallbackQuery').map((call) => call.body.text),
      edits: after.filter((call) => call.method === 'editMessageReplyMarkup').map((call) => call.body.message_id),
      sends: after.filter((call) => call.method === 'sendMessage').length,
      answered: ctx.relayAsks.answered,
      loopGuard: ctx.relayAsks.get('ask_fixture02').status,
      maintainer: ctx.relayAsks.get('ask_fixture04').status,
      question: questionStatus(ctx.db),
      prompts: ctx.loopback.requests.length,
    };
  } finally {
    await ctx.close();
  }
}

test('webhook presses are judged at the one refusal point, exactly as polled ones: forged and stale presses refused, nothing echoed', async () => {
  const webhook = await pressAll('webhook');
  const polled = await pressAll('polling');
  assert.deepEqual(webhook, polled, 'the webhook and the poll take the same path');
  assert.equal(webhook.reached, PRESSES.length, 'every press reached inbound');
  assert.deepEqual(webhook.toasts, PRESSES.map(([, , , toast]) => toast));
  assert.deepEqual(webhook.answered, [
    { id: 'ask_fixture01', choice: 'SQLite', via: 'telegram' },
    { id: 'ask_fixture02', choice: 'Allow once', via: 'telegram' },
  ], 'the plain ask and the loop guard, each once');
  assert.deepEqual(webhook.edits, [101, 101], 'buttons come off at the two answers only');
  assert.equal(webhook.loopGuard, 'answered');
  assert.equal(webhook.maintainer, 'pending', 'the maintainer\'s Allow stays OAR\'s');
  assert.equal(webhook.question, 'pending');
  assert.equal(webhook.sends, 0, 'no echo in the chat');
  assert.equal(webhook.prompts, 0, 'a press is no prompt');
});

// ── b. Buttons on a relay ask only; its answer goes through relayAsks.answer ─

test('over webhook: an agent\'s question goes out without buttons and stays OAR\'s; a relay ask\'s button answers it through relayAsks.answer only', async () => {
  const ctx = await startRelay();
  try {
    const before = ctx.telegram.calls.length;
    ctx.push.notifyAsk({ id: 'ask_fixture01', conversationId: NIGHT, prompt: 'Which database?', choices: ['Postgres', 'SQLite'] });
    ctx.push.notifyQuestion({ id: QUESTION_ID, conversationId: NIGHT, prompt: 'Ship it?', choices: ['Yes', 'Later'], context: { source: 'AskUserQuestion' } });
    await ctx.wired.outbound.settled();
    const [askSent, questionSent] = ctx.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage');
    assert.deepEqual(askSent.body.reply_markup.inline_keyboard.map(([button]) => button.callback_data), ['a:ask_fixture01:0', 'a:ask_fixture01:1']);
    assert.equal(questionSent.body.reply_markup, undefined, 'an agent\'s question has no buttons');
    assert.match(questionSent.body.text, new RegExp(`${escapeRe(tEn('telegram.notice.answerInOar'))}$`));

    // The two messages as the chat holds them: their ids came from the fake sendMessage.
    const askMessage = 601;
    const questionMessage = 602;
    assert.equal(ctx.messages.find('bot_a', String(CHAT), askMessage).askId, 'ask_fixture01');
    assert.equal(ctx.messages.find('bot_a', String(CHAT), questionMessage).askId, QUESTION_ID);

    await ctx.deliver([
      press(ctx.nextId(), `a:${QUESTION_ID}:0`, questionMessage),
      press(ctx.nextId(), 'm:1', questionMessage),
      text(ctx.nextId(), 'Yes', { reply_to_message: { message_id: questionMessage } }),
      press(ctx.nextId(), 'a:ask_fixture01:0', askMessage),
    ]);
    assert.deepEqual(ctx.relayAsks.answered, [{ id: 'ask_fixture01', choice: 'Postgres', via: 'telegram' }]);
    assert.equal(questionStatus(ctx.db), 'pending', 'the agent\'s question stays open');
    assert.deepEqual(ctx.telegram.toasts(), [ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT, answeredToast('Postgres')]);
    const said = ctx.telegram.calls.slice(before).filter((call) => call.method === 'sendMessage').slice(2).map((call) => call.body.text);
    assert.deepEqual(said, [ANSWER_IN_OAR_TEXT], 'the typed reply to the question is refused, nothing echoed');
    assert.equal(ctx.loopback.requests.length, 0, 'no answer went in as a prompt');
  } finally {
    await ctx.close();
  }
});

// ── c. A refused webhook request never reaches inbound ─────────────────────

test('a refused webhook request (missing, empty, wrong or near-miss secret, unknown bot) is the same empty 401 and never reaches inbound', async () => {
  const ctx = await startRelay();
  try {
    const before = ctx.telegram.calls.length;
    const offset = ctx.repository.get('bot_a').pollingOffset;
    const updates = () => [press(ctx.nextId(), 'a:ask_fixture01:0'), text(ctx.nextId(), 'Run the nightly build again.')];
    const refusals = [];
    for (const [label, header, botId] of [
      ['no header', null, 'bot_a'],
      ['an empty header', '', 'bot_a'],
      ['an obviously fake secret', FAKE_SECRET, 'bot_a'],
      ['the right secret with one more character', `${ctx.secret}x`, 'bot_a'],
      ['the right secret but one character', ctx.secret.slice(0, -1), 'bot_a'],
      ['the right secret on an unknown bot', ctx.secret, 'bot_zz'],
    ]) {
      for (const update of updates()) refusals.push([label, await ctx.post(update, header, botId)]);
    }
    await ctx.wired.botService.whenWebhookIdle('bot_a');
    for (const [label, answer] of refusals) assert.deepEqual({ status: answer.status, text: answer.text }, { status: 401, text: '' }, label);
    assert.deepEqual(ctx.reached, [], 'inbound saw none of them');
    assert.deepEqual(ctx.relayAsks.answered, []);
    assert.equal(ctx.loopback.requests.length, 0);
    assert.equal(ctx.telegram.calls.length, before, 'no Telegram call either');
    assert.equal(ctx.repository.get('bot_a').pollingOffset, offset);

    // The same update with the right secret goes through: the spy is live.
    const id = ctx.nextId();
    assert.equal((await ctx.post(text(id, 'Run the nightly build again.'))).status, 200);
    await ctx.wired.botService.whenWebhookIdle('bot_a');
    assert.deepEqual(ctx.reached, [id]);
    assert.equal(ctx.loopback.requests.length, 1);
  } finally {
    await ctx.close();
  }
});

// ── d. No token, no secret in a log line, an error text or a snapshot ──────

test('over webhook, no log line, error text, answer or stored row carries the token or a webhook secret', async () => {
  const refused = Object.assign(new Error('Relay refused (403)'), { code: 'forbidden', status: 403, remoteError: 'The session is in plan-only mode' });
  const ctx = await startRelay({ loopback: fakeLoopback({ fail: refused }) });
  try {
    // Telegram fails each answer with the token in its error page.
    for (const method of ['sendMessage', 'answerCallbackQuery', 'editMessageReplyMarkup']) ctx.telegram.failing.add(method);
    await ctx.deliver([
      press(ctx.nextId(), 'a:ask_fixture01:0'),
      press(ctx.nextId(), `a:${QUESTION_ID}:0`),
      text(ctx.nextId(), 'Ship it.'),
      text(ctx.nextId(), '/status'),
    ]);
    await ctx.post(press(ctx.nextId(), 'a:ask_fixture01:1'), FAKE_SECRET);
    await ctx.post(text(ctx.nextId(), 'hello'), `${ctx.secret}x`);
    await ctx.wired.botService.whenWebhookIdle('bot_a');
    assert.equal(ctx.reached.length, 4);
    assert.ok(ctx.lines.some((line) => /could not be sent/.test(line)), 'the failures were logged');

    const view = await request(ctx.port, 'GET', '/api/bots', { headers: OWNER });
    assert.equal(view.status, 200);
    const rows = JSON.stringify([
      ctx.db.prepare('SELECT * FROM bots').all(),
      ctx.db.prepare('SELECT * FROM bot_messages').all(),
    ]);
    const toTelegram = ctx.telegram.calls.filter((call) => call.method !== 'setWebhook').map((call) => JSON.stringify(call.body));
    const everything = [...ctx.lines, ...ctx.bodies, view.text, rows, ...toTelegram, ...ctx.loopback.requests.map((r) => JSON.stringify(r))].join('\n');
    for (const needle of [TOKEN, TOKEN.split(':')[1], encodeURIComponent(TOKEN), ctx.secret, FAKE_SECRET]) {
      assert.equal(everything.includes(needle), false, `found ${needle.slice(0, 4)}…`);
    }
  } finally {
    await ctx.close();
  }
});
