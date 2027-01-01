import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotMessageRepository } from '../repositories/bot-message-repository.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotSessionLinkRepository } from '../repositories/bot-session-link-repository.mjs';
import {
  ANSWER_IN_OAR_TEXT,
  ARCHIVED_DEFAULT_TEXT,
  ARCHIVED_SESSION_TEXT,
  BOT_ANSWERABLE_SYSTEM_CARDS,
  CARD_CLOSED_TEXT,
  HELP_TEXT,
  NO_DEFAULT_TEXT,
  ONLY_TEXT_TEXT,
  alreadySettledText,
  cardAnswerableFromTelegram,
  createBotInbound,
  parseCallbackData,
  parseCommand,
  promptMessageId,
  relayNotReachableText,
  settledStatusText,
} from './telegram-bot-inbound.mjs';
import { createBotMessageLedger, pairedCardKey } from './telegram-bot-outbound.mjs';
import { wireTelegramBots } from './telegram-bot-wiring.mjs';
import { BOT_PRESS_CHAT, BOT_PRESS_FOREIGN_CHAT, BOT_PRESS_RELAY, BOT_PRESS_T0, createBotPressHarness } from './telegram-bot-press-test-harness.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';
import { tServer } from '../i18n.mjs';

// Nothing here reaches a network: the Telegram client, the loopback and the
// relay asks are fakes. The bot token never comes to the inbound module.
const TOKEN = '123456:TEST-not-a-real-token';
const CHAT = 4242;
const FOREIGN_CHAT = 9191;
const NIGHT = 'conv-fixture-night';
const CACHE = 'conv-fixture-cache';
const LOOSE = 'conv-fixture-loose';
const AT = '2026-12-12T00:00:00.000Z';
const QUESTION_ID = 'b3f1c2d4-0000-4000-8000-00000000abcd';

function fakeApi() {
  const calls = [];
  let next = 500;
  const record = (method) => async (args) => {
    calls.push({ method, ...args });
    return method === 'sendText' ? [{ message_id: (next += 1) }] : true;
  };
  return {
    calls,
    sendText: record('sendText'),
    answerCallbackQuery: record('answerCallbackQuery'),
    editMessageReplyMarkup: record('editMessageReplyMarkup'),
    texts: () => calls.filter((call) => call.method === 'sendText').map((call) => call.text),
    toasts: () => calls.filter((call) => call.method === 'answerCallbackQuery').map((call) => call.text),
  };
}

// The relay asks as relay-ask-service.mjs shapes them: `system` marks the
// relay's own card (the loop guard), `relayId` a mirror of another relay's.
function fakeRelayAsks(asks) {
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

// The bot's toasts and lines, in English.
const answeredToast = (choice) => tEn('telegram.inbound.answeredChoice', { choice });
const settledToast = (outcome) => tEn('telegram.inbound.alreadySettled', { outcome });
const SETTLED_ANSWERED = settledToast(tEn('telegram.inbound.settledAnswered'));
const notReachable = (name) => tEn('telegram.inbound.relayNotReachable', { name });

const PLAIN = { id: 'ask_fixture01', conversationId: NIGHT, prompt: 'Which database?', options: ['Postgres', 'SQLite'], choices: ['Postgres', 'SQLite'] };
const LOOP_GUARD = { id: 'ask_fixture02', conversationId: NIGHT, prompt: 'Let it go on?', options: ['Allow once', 'Stop'], choices: ['Allow once', 'Stop'], system: 'loop_guard' }; // i18n-ignore: a card's choice value, data
const MIRROR = { id: 'ask_fixture03', conversationId: NIGHT, prompt: 'Over there?', options: ['Yes'], choices: ['Yes'], relayId: 'relay-fixture-b' };
const DONE = { id: 'ask_fixture04', conversationId: NIGHT, prompt: 'Old one?', options: ['Yes'], choices: ['Yes'], status: 'answered' };

function setup({ asks = [PLAIN, LOOP_GUARD, MIRROR, DONE], loopback = fakeLoopback(), links = true, events = null, pairedCards = null, ledger = null } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build', ?, ?), (?, 'Cache layer', ?, ?), (?, 'Cache warmup', ?, ?)`)
    .run(NIGHT, AT, AT, CACHE, AT, AT, LOOSE, AT, AT);
  const repository = createBotRepository(db);
  repository.insert({ id: 'bot_a', name: 'bot_a', username: 'bot_a_test_bot' });
  repository.setChatId('bot_a', String(CHAT));
  const link = (conversationId, isDefault) => db
    .prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES ('bot_a', ?, ?, ?)`)
    .run(conversationId, isDefault, AT);
  if (links) {
    link(NIGHT, 1);
    link(CACHE, 0);
  }
  const messages = createBotMessageRepository(db);
  const relayAsks = fakeRelayAsks(asks);
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)) };
  const inbound = createBotInbound({ db, messages, relayAsks, loopback, logger, events, pairedCards, ledger });
  const api = fakeApi();
  let updateId = 1000;
  const bot = () => repository.get('bot_a');
  const send = (text, extra = {}) => inbound.handleUpdate({
    bot: bot(),
    api,
    update: { update_id: (updateId += 1), message: { message_id: updateId, chat: { id: CHAT, type: 'private' }, text, ...extra } },
  });
  const press = (data, messageId = 101, chatId = CHAT) => inbound.handleUpdate({
    bot: bot(),
    api,
    update: { update_id: (updateId += 1), callback_query: { id: `cb-${updateId}`, data, message: { message_id: messageId, chat: { id: chatId, type: 'private' } } } },
  });
  return { db, messages, relayAsks, loopback, inbound, api, lines, link, send, press, bot };
}

// ── Parsing ──────────────────────────────────────────────────────────────────

test('callback data: a:<id>:<n>, q:<id>:<n> and m:<n>; anything else is not a button of ours', () => {
  assert.deepEqual(parseCallbackData('a:ask_fixture01:1'), { askId: 'ask_fixture01', byMessage: false, index: 1 });
  assert.deepEqual(parseCallbackData(`a:${QUESTION_ID}:0`), { askId: QUESTION_ID, byMessage: false, index: 0 });
  assert.deepEqual(parseCallbackData(`q:${QUESTION_ID}:2`), { askId: QUESTION_ID, byMessage: false, index: 2 });
  assert.deepEqual(parseCallbackData('q:ask_fixture02:0'), { askId: 'ask_fixture02', byMessage: false, index: 0 }, 'the id decides the kind, not the prefix');
  assert.deepEqual(parseCallbackData('m:3'), { askId: null, byMessage: true, index: 3 });
  for (const data of ['', 'a:ask_fixture01', 'a::1', 'x:1', 'm:', 'm:a', 'a:ask_fixture01:-1', `q:${QUESTION_ID}`, 'q::0', `q:${QUESTION_ID}:1000`, `Q:${QUESTION_ID}:0`, null]) {
    assert.equal(parseCallbackData(data), null, String(data));
  }
});

test('commands: lower-cased, a bot name after @ is dropped, the rest are arguments', () => {
  assert.deepEqual(parseCommand('/Sessions'), { name: 'sessions', args: '' });
  assert.deepEqual(parseCommand('/use@bot_a_test_bot  Cache layer '), { name: 'use', args: 'Cache layer' });
  assert.equal(parseCommand('no command'), null);
  assert.equal(parseCommand('/'), null);
});

test('a prompt\'s message id is a UUID made from the update, the same for the same update', () => {
  const id = promptMessageId('bot_a', '4242', 1001);
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(promptMessageId('bot_a', '4242', 1001), id);
  assert.notEqual(promptMessageId('bot_a', '4242', 1002), id);
});

// ── The allowlist at press time ──────────────────────────────────────────────

test('the one refusal point for relay asks: a plain ask and the relay\'s own loop guard and pipeline cards', () => {
  assert.deepEqual(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending' }), { ok: true, ask: { ...PLAIN, status: 'pending' }, stored: false, choicesOnly: false });
  assert.equal(cardAnswerableFromTelegram(QUESTION_ID, { id: QUESTION_ID, context: { source: 'AskUserQuestion' } }).text, ANSWER_IN_OAR_TEXT, 'an agent\'s question');
  for (const system of ['loop_guard', 'pipeline_access', 'pipeline_gate', 'pipeline_hold', 'pipeline_stall']) {
    const verdict = cardAnswerableFromTelegram(LOOP_GUARD.id, { ...LOOP_GUARD, system, status: 'pending' });
    assert.deepEqual([verdict.ok, verdict.stored, verdict.choicesOnly], [true, false, true], system);
  }
  assert.deepEqual([...BOT_ANSWERABLE_SYSTEM_CARDS].sort(), ['loop_guard', 'pipeline_access', 'pipeline_gate', 'pipeline_hold', 'pipeline_stall']);
  for (const system of ['pipeline_maintainer', 'something_new']) {
    assert.equal(cardAnswerableFromTelegram(LOOP_GUARD.id, { ...LOOP_GUARD, system, status: 'pending' }).text, ANSWER_IN_OAR_TEXT, system);
  }
  assert.equal(cardAnswerableFromTelegram(MIRROR.id, { ...MIRROR, status: 'pending' }).text, ANSWER_IN_OAR_TEXT, 'a mirror');
  assert.equal(cardAnswerableFromTelegram(MIRROR.id, { ...MIRROR, system: 'loop_guard', status: 'pending' }).text, ANSWER_IN_OAR_TEXT, 'a mirrored loop guard');
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending', context: { variant: 'create_session' } }).text, ANSWER_IN_OAR_TEXT);
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending', context: { personOnly: true } }).text, ANSWER_IN_OAR_TEXT);
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending', context: { multiSelect: true } }).text, ANSWER_IN_OAR_TEXT, 'several choices: 0.9.43');
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'answered', choice: 'SQLite' }).text, settledToast('SQLite'));
  assert.equal(cardAnswerableFromTelegram(LOOP_GUARD.id, { ...LOOP_GUARD, status: 'dismissed' }).text, settledToast('dismissed'));
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, null).text, CARD_CLOSED_TEXT);
});

// A stored card as remote-relay-caller-context.mjs writes an approval.
function approvalRow({ id = QUESTION_ID, status = 'pending', answer = null, choices = ['Allow', 'Deny'], context = {}, allowFreeform = false, requestSchema = null, expiresAt = '2026-12-12T01:00:00.000Z' } = {}) { // i18n-ignore: a card's choice value, data
  return {
    id, status, answer, conversation_id: NIGHT, choices: JSON.stringify(choices), request_schema: requestSchema, expires_at: expiresAt,
    request: JSON.stringify({ request: null, context: { source: 'remote_relay', relayMode: 'ask', ...context }, allowFreeform }),
  };
}

test('the one refusal point for stored cards: a relay\'s approval only, pending, unexpired, with closed choices', () => {
  const now = new Date(AT);
  const verdict = cardAnswerableFromTelegram(QUESTION_ID, approvalRow(), { now });
  assert.deepEqual([verdict.ok, verdict.stored, verdict.choicesOnly], [true, true, true]);
  for (const choices of [['Allow', 'Deny'], ['Allow', 'Allow for this session', 'Deny'], ['Allow once', 'Allow for this session', 'Always allow', 'No'], ['Allow once', 'Allow for this session', 'No']]) { // i18n-ignore: a card's choice value, data
    assert.equal(cardAnswerableFromTelegram(QUESTION_ID, approvalRow({ choices }), { now }).ok, true, choices.join(' / '));
  }
  const refused = {
    'a Safety check': { request: JSON.stringify({ context: { source: 'ClaudeSafetyCheck' }, allowFreeform: false }) },
    'a Cloud permission': { request: JSON.stringify({ context: { source: 'ClaudeCloudPermission' }, allowFreeform: false }) },
    'a tool permission': { request: JSON.stringify({ context: { source: 'onPermissionRequest' }, allowFreeform: false }) },
    'an agent\'s question': { request: JSON.stringify({ context: { source: 'AskUserQuestion' }, allowFreeform: true }) },
    'a sensitive file': approvalRow({ context: { kind: 'sensitive-file' } }),
    'a card marked person-only': approvalRow({ context: { personOnly: true } }),
    'a several-choice card': approvalRow({ context: { multiSelect: true } }),
    'a card that takes free text': approvalRow({ allowFreeform: true }),
    'a form': approvalRow({ requestSchema: '{"type":"object"}' }),
    'no choices': approvalRow({ choices: [] }),
    'no request': { request: null },
  };
  for (const [name, row] of Object.entries(refused)) {
    const card = { ...approvalRow(), ...row };
    assert.equal(cardAnswerableFromTelegram(QUESTION_ID, card, { now }).text, ANSWER_IN_OAR_TEXT, name);
    assert.equal(cardAnswerableFromTelegram(QUESTION_ID, { ...card, status: 'answered', answer: 'Allow' }, { now }).text, ANSWER_IN_OAR_TEXT, `${name}, settled: nothing told of it`); // i18n-ignore: a card's choice value, data
  }
  assert.equal(cardAnswerableFromTelegram(QUESTION_ID, approvalRow({ status: 'answered', answer: 'Allow for this session' }), { now }).text, settledToast('Allow for this session')); // i18n-ignore: a card's choice value, data
  assert.equal(cardAnswerableFromTelegram(QUESTION_ID, approvalRow({ status: 'timed_out' }), { now }).text, settledToast(tEn('telegram.inbound.settled.timedOut')));
  assert.equal(cardAnswerableFromTelegram(QUESTION_ID, approvalRow({ expiresAt: AT }), { now }).text, CARD_CLOSED_TEXT, 'expired');
  assert.equal(cardAnswerableFromTelegram(QUESTION_ID, approvalRow({ expiresAt: null }), { now }).text, CARD_CLOSED_TEXT, 'no expiry read: closed');
  assert.equal(cardAnswerableFromTelegram(QUESTION_ID, null, { now }).text, CARD_CLOSED_TEXT);
  assert.equal(alreadySettledText(`a ${'very '.repeat(30)}long answer`).length <= settledToast('').length + 60, true);
});

// ── Button presses ───────────────────────────────────────────────────────────

test('a press on a plain ask answers it with that option, via telegram, and takes the buttons off', async () => {
  const ctx = setup();
  await ctx.press('a:ask_fixture01:1', 101);
  assert.deepEqual(ctx.relayAsks.answered, [{ id: 'ask_fixture01', choice: 'SQLite', via: 'telegram' }]);
  assert.deepEqual(ctx.api.toasts(), [answeredToast('SQLite')]);
  const edit = ctx.api.calls.find((call) => call.method === 'editMessageReplyMarkup');
  assert.deepEqual({ chatId: edit.chatId, messageId: edit.messageId, replyMarkup: edit.replyMarkup }, { chatId: String(CHAT), messageId: 101, replyMarkup: null });
  assert.deepEqual(ctx.api.texts(), [], 'no echo in the chat');
});

test('a press on the loop guard or a pipeline card answers it with that choice, via telegram', async () => {
  const pipelines = ['pipeline_access', 'pipeline_gate', 'pipeline_hold', 'pipeline_stall'].map((system, n) => ({
    ...LOOP_GUARD, id: `ask_fixturep${n}`, system, options: ['Allow once', 'Allow for this session', 'No'], choices: ['Allow once', 'Allow for this session', 'No'], // i18n-ignore: a card's choice value, data
  }));
  const ctx = setup({ asks: [LOOP_GUARD, ...pipelines] });
  await ctx.press('q:ask_fixture02:1');
  await ctx.press('a:ask_fixturep0:0');
  await ctx.press('q:ask_fixturep1:1');
  await ctx.press('q:ask_fixturep2:2');
  await ctx.press('q:ask_fixturep3:0');
  assert.deepEqual(ctx.relayAsks.answered, [
    { id: 'ask_fixture02', choice: 'Stop', via: 'telegram' }, // i18n-ignore: fixture data
    { id: 'ask_fixturep0', choice: 'Allow once', via: 'telegram' }, // i18n-ignore: a card's choice value, data
    { id: 'ask_fixturep1', choice: 'Allow for this session', via: 'telegram' }, // i18n-ignore: a card's choice value, data
    { id: 'ask_fixturep2', choice: 'No', via: 'telegram' },
    { id: 'ask_fixturep3', choice: 'Allow once', via: 'telegram' }, // i18n-ignore: a card's choice value, data
  ]);
  assert.deepEqual(ctx.api.toasts(), ['Stop', 'Allow once', 'Allow for this session', 'No', 'Allow once'].map(answeredToast)); // i18n-ignore: a card's choice value, data
  // Settled now: a second press changes nothing and says how it was settled.
  await ctx.press('q:ask_fixture02:0');
  assert.equal(ctx.relayAsks.answered.length, 5);
  assert.equal(ctx.api.toasts().at(-1), SETTLED_ANSWERED);
});

test('a press on the maintainer\'s Allow, or out of a system card\'s choices, is refused and the card stays open', async () => {
  const maintainer = { ...LOOP_GUARD, id: 'ask_fixture06', system: 'pipeline_maintainer', options: ['Allow', 'Deny'], choices: ['Allow', 'Deny'] }; // i18n-ignore: a card's choice value, data
  const ctx = setup({ asks: [LOOP_GUARD, maintainer] });
  await ctx.press('q:ask_fixture06:0');
  await ctx.press('q:ask_fixture02:5');
  assert.deepEqual(ctx.relayAsks.answered, []);
  assert.equal(ctx.relayAsks.get('ask_fixture06').status, 'pending');
  assert.equal(ctx.relayAsks.get('ask_fixture02').status, 'pending');
  assert.deepEqual(ctx.api.toasts(), [ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT]);
  assert.equal(ctx.api.calls.some((call) => call.method === 'editMessageReplyMarkup'), false);
});

// An agent's own question (AskUserQuestion), stored on its turn.
function insertAgentQuestion(db) {
  db.prepare(`
    INSERT INTO queue (id, conversation_id, model, relay_mode, text, status, timestamp)
    VALUES ('turn-fixture-night', ?, 'claude-sonnet-5', 'ask', 'go on', 'processing', ?)
  `).run(NIGHT, AT);
  db.prepare(`
    INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, relay_mode, prompt, choices, request, status, created_at, expires_at)
    VALUES (?, 'turn-fixture-night', ?, 'msg-fixture', 'ask', 'Which one?', '["Yes","No"]', ?, 'pending', ?, '2099-01-01T00:00:00.000Z')
  `).run(QUESTION_ID, NIGHT, JSON.stringify({ context: { source: 'AskUserQuestion' }, allowFreeform: true }), AT);
}

test('a forged callback id that points at an agent\'s question is refused at the one point', async () => {
  const ctx = setup({ asks: [PLAIN] });
  insertAgentQuestion(ctx.db);
  await ctx.press(`a:${QUESTION_ID}:0`);
  await ctx.press(`q:${QUESTION_ID}:0`);
  await ctx.press('q:b3f1c2d4-0000-4000-8000-0000000000ff:0');
  assert.deepEqual(ctx.relayAsks.answered, [], 'never reaches relayAsks.answer');
  assert.deepEqual(ctx.api.toasts(), [ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT, CARD_CLOSED_TEXT]);
  assert.equal(ctx.db.prepare('SELECT status FROM relay_questions WHERE id = ?').get(QUESTION_ID).status, 'pending');
});

test('stale presses: an answered ask, a gone one, a mirror, an option out of range, a foreign button', async () => {
  const ctx = setup();
  await ctx.press('a:ask_fixture04:0');
  await ctx.press('a:ask_fixturegone:0');
  await ctx.press('a:ask_fixture03:0');
  await ctx.press('a:ask_fixture01:7');
  await ctx.press('z:something');
  assert.deepEqual(ctx.api.toasts(), [SETTLED_ANSWERED, CARD_CLOSED_TEXT, ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT]);
  assert.deepEqual(ctx.relayAsks.answered, []);
  assert.equal(ctx.relayAsks.get('ask_fixture01').status, 'pending');
});

test('m:<n> finds its card by the message it is on (bot_messages)', async () => {
  const ctx = setup();
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 140, conversationId: NIGHT, askId: 'ask_fixture01', kind: 'ask' });
  await ctx.press('m:0', 140);
  assert.deepEqual(ctx.relayAsks.answered, [{ id: 'ask_fixture01', choice: 'Postgres', via: 'telegram' }]);
  await ctx.press('m:0', 141);
  assert.deepEqual(ctx.api.toasts(), [answeredToast('Postgres'), ANSWER_IN_OAR_TEXT], 'an unknown message');
});

test('a press from another chat is dropped without a word, settles nothing and is logged without its chat id', async () => {
  const ctx = setup();
  await ctx.press('a:ask_fixture01:0', 101, FOREIGN_CHAT);
  await ctx.press('q:ask_fixture02:0', 101, FOREIGN_CHAT);
  assert.equal(ctx.api.calls.length, 0);
  assert.deepEqual(ctx.relayAsks.answered, []);
  assert.equal(ctx.relayAsks.get('ask_fixture02').status, 'pending');
  assert.equal(ctx.lines.filter((line) => line.includes('a button press') && line.includes('other than the linked one was ignored')).length, 2);
  assert.equal(ctx.lines.some((line) => line.includes(String(FOREIGN_CHAT))), false);
});

// ── Replies to bot messages ──────────────────────────────────────────────────

test('a typed reply to a plain ask\'s message answers it; to the loop guard it is refused', async () => {
  const ctx = setup();
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 150, conversationId: NIGHT, askId: 'ask_fixture01', kind: 'ask' });
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 151, conversationId: NIGHT, askId: 'ask_fixture02', kind: 'card' });
  await ctx.send('Postgres, with a pool', { reply_to_message: { message_id: 150 } });
  await ctx.send('Allow once', { reply_to_message: { message_id: 151 } }); // i18n-ignore: a card's choice value, data
  assert.deepEqual(ctx.relayAsks.answered, [{ id: 'ask_fixture01', answer: 'Postgres, with a pool', via: 'telegram' }]);
  assert.equal(ctx.relayAsks.get('ask_fixture02').status, 'pending');
  assert.deepEqual(ctx.api.texts(), [tEn('telegram.inbound.answered'), ANSWER_IN_OAR_TEXT]);
  assert.equal(ctx.loopback.requests.length, 0, 'an answer is no prompt');
});

test('a typed reply to an agent\'s question\'s message is refused; the question stays', async () => {
  const ctx = setup();
  insertAgentQuestion(ctx.db);
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 152, conversationId: NIGHT, askId: QUESTION_ID, kind: 'ask' });
  await ctx.send('Yes', { reply_to_message: { message_id: 152 } });
  assert.deepEqual(ctx.api.texts(), [ANSWER_IN_OAR_TEXT]);
  assert.deepEqual(ctx.relayAsks.answered, []);
  assert.equal(ctx.loopback.requests.length, 0);
});

test('a reply to a turn\'s reply goes to that message\'s session, not the default', async () => {
  const ctx = setup();
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 160, conversationId: CACHE, askId: null, kind: 'reply' });
  await ctx.send('And the TTL?', { reply_to_message: { message_id: 160 } });
  const [request] = ctx.loopback.requests;
  assert.equal(request.body.conversationId, CACHE);
  assert.deepEqual(request.caller, { conversationId: CACHE }, 'the target session\'s own agent token');
  assert.equal(request.via, 'telegram', 'a reply is the user\'s own words too');
  assert.equal('origin' in request.body, false, 'no origin rides in the body');
});

// ── Prompts ──────────────────────────────────────────────────────────────────

test('plain text is a prompt to the default session through the relay\'s own API; nothing is echoed', async () => {
  const ctx = setup();
  await ctx.send('Run the nightly build again.');
  assert.equal(ctx.loopback.requests.length, 1);
  const [request] = ctx.loopback.requests;
  assert.equal(request.relay, null);
  assert.equal(request.method, 'POST');
  assert.equal(request.path, '/api/message');
  assert.equal(request.body.conversationId, NIGHT);
  assert.equal(request.body.text, 'Run the nightly build again.');
  assert.match(request.body.messageId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(request.caller, { conversationId: NIGHT });
  // Marked in-process as the user's own words from Telegram; nothing in the
  // body says so (the route believes no body or header for it).
  assert.equal(request.via, 'telegram');
  assert.deepEqual(Object.keys(request.body).sort(), ['conversationId', 'messageId', 'text']);
  assert.deepEqual(ctx.api.calls, []);
});

test('plain text while another linked session wrote last: it goes to the default, and one line says so', async () => {
  const ctx = setup();
  // The default wrote first, then the other linked session replied in the chat.
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 170, conversationId: NIGHT, askId: null, kind: 'reply' });
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 171, conversationId: CACHE, askId: null, kind: 'reply' });
  await ctx.send('Read this and answer me here.');
  assert.equal(ctx.loopback.requests.length, 1);
  assert.equal(ctx.loopback.requests[0].body.conversationId, NIGHT, 'the default still takes it: /use and replies pick another');
  assert.equal(ctx.api.texts().length, 1);
  assert.match(ctx.api.texts()[0], new RegExp(`^${escapeRe(`${tEn('telegram.inbound.sentToDefault', { name: 'Night build' })} ${tEn('telegram.inbound.writeToOther', { name: 'Cache layer' })}`)}$`));
  assert.equal(typeof ctx.api.calls[0].replyToMessageId, 'number', 'a reply to the person\'s text');

  // The default wrote last again: nothing is echoed.
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 180, conversationId: NIGHT, askId: null, kind: 'reply' });
  await ctx.send('And once more.');
  assert.equal(ctx.api.texts().length, 1);

  // A refused prompt gets only its refusal, not the line.
  const refused = setup({ loopback: fakeLoopback({ fail: Object.assign(new Error('no'), { status: 403, remoteError: 'refused' }) }) });
  refused.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 171, conversationId: CACHE, askId: null, kind: 'reply' });
  await refused.send('Ship it.');
  assert.deepEqual(refused.api.texts(), [tEn('telegram.inbound.notSent', { name: 'Night build', reason: 'refused' })]);

  // A coded refusal reads as its errors.* text (the relay's English here).
  const model = Object.assign(new Error('no'), { status: 400, remoteError: tEn('errors.conversationModelRequired'), remoteBody: { code: 'CONVERSATION_MODEL_REQUIRED' } });
  const coded = setup({ loopback: fakeLoopback({ fail: model }) });
  coded.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 171, conversationId: CACHE, askId: null, kind: 'reply' });
  await coded.send('Ship it.');
  assert.deepEqual(coded.api.texts(), [tEn('telegram.inbound.notSent', { name: 'Night build', reason: tEn('errors.conversationModelRequired') })]);
});

test('the line is left out when the last writer is archived or no longer linked', async () => {
  const ctx = setup();
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 171, conversationId: LOOSE, askId: null, kind: 'reply' });
  await ctx.send('Hello?');
  assert.deepEqual(ctx.api.calls, [], 'an unlinked session wrote last');
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 172, conversationId: CACHE, askId: null, kind: 'reply' });
  ctx.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(CACHE);
  await ctx.send('Hello again?');
  assert.deepEqual(ctx.api.calls, [], 'an archived session wrote last');
  assert.equal(ctx.loopback.requests.length, 2);
});

test('no default session: the chat is told, nothing is sent', async () => {
  const ctx = setup({ links: false });
  await ctx.send('Hello?');
  assert.deepEqual(ctx.api.texts(), [NO_DEFAULT_TEXT]);
  assert.equal(ctx.loopback.requests.length, 0);
});

test('a refused prompt is told in the chat, short; a redelivered update (409 duplicate) is not', async () => {
  const refused = Object.assign(new Error('Relay refused (403)'), { code: 'forbidden', status: 403, remoteError: 'The session is in plan-only mode' });
  const ctx = setup({ loopback: fakeLoopback({ fail: refused }) });
  await ctx.send('Ship it.');
  assert.deepEqual(ctx.api.texts(), [tEn('telegram.inbound.notSent', { name: 'Night build', reason: 'The session is in plan-only mode' })]);
  const again = setup({ loopback: fakeLoopback({ fail: Object.assign(new Error('conflict'), { status: 409, detail: 'DUPLICATE_MESSAGE_ID' }) }) });
  await again.send('Ship it.');
  assert.deepEqual(again.api.calls, []);
});

test('without a loopback prompts are refused with a line, and a photo gets "only text"', async () => {
  const ctx = setup({ loopback: null });
  await ctx.send('Hello');
  await ctx.send(undefined, { photo: [{ file_id: 'f-fixture' }] });
  assert.deepEqual(ctx.api.texts(), [tEn('telegram.inbound.promptsOff'), ONLY_TEXT_TEXT]);
});

test('a message from another chat, or a group chat, is dropped', async () => {
  const ctx = setup();
  await ctx.inbound.handleUpdate({ bot: ctx.bot(), api: ctx.api, update: { update_id: 1, message: { message_id: 1, chat: { id: FOREIGN_CHAT, type: 'private' }, text: 'hi' } } });
  await ctx.inbound.handleUpdate({ bot: ctx.bot(), api: ctx.api, update: { update_id: 2, message: { message_id: 2, chat: { id: CHAT, type: 'group' }, text: 'hi' } } });
  assert.deepEqual(ctx.api.calls, []);
  assert.equal(ctx.loopback.requests.length, 0);
});

// ── Commands ─────────────────────────────────────────────────────────────────

test('/sessions lists the linked sessions, the default first; /help and unknown commands get the help', async () => {
  const ctx = setup();
  await ctx.send('/sessions');
  await ctx.send('/help');
  await ctx.send('/deploy now');
  const [list, help, unknown] = ctx.api.texts();
  assert.match(list, new RegExp(`^${escapeRe(`${tEn('telegram.sessions.head')}\n1. Night build ${tEn('telegram.sessions.isDefault')}\n2. Cache layer\n`)}`));
  assert.equal(help, HELP_TEXT);
  assert.equal(unknown, HELP_TEXT);
  assert.equal(ctx.loopback.requests.length, 0, 'a command is no prompt');
});

test('/use picks the default by number or name, in one transaction; unknown, ambiguous and unlinked are refused', async () => {
  const ctx = setup();
  await ctx.send('/use 2');
  assert.equal(ctx.inbound.links.defaultOf('bot_a').id, CACHE);
  await ctx.send('/use night');
  assert.equal(ctx.inbound.links.defaultOf('bot_a').id, NIGHT);
  ctx.link(LOOSE, 0);
  await ctx.send('/use cache');
  await ctx.send('/use 9');
  await ctx.send('/use nothing like it');
  const texts = ctx.api.texts();
  assert.equal(texts[0], tEn('telegram.use.defaultIs', { title: 'Cache layer' }));
  assert.equal(texts[1], tEn('telegram.use.defaultIs', { title: 'Night build' }));
  assert.match(texts[2], new RegExp(`^${escapeRe(tEn('telegram.use.manyMatch', { name: 'cache' }))}`));
  assert.match(texts[3], new RegExp(`^${escapeRe(tEn('telegram.use.noSuchNumber', { number: '9' }))}`));
  assert.match(texts[4], new RegExp(`^${escapeRe(tEn('telegram.use.noneMatch', { name: 'nothing like it' }))}`));
  assert.equal(ctx.inbound.links.defaultOf('bot_a').id, NIGHT);
  const defaults = ctx.db.prepare(`SELECT COUNT(*) AS n FROM bot_session_links WHERE bot_id = 'bot_a' AND is_default = 1`).get().n;
  assert.equal(defaults, 1);
  assert.equal(ctx.inbound.links.setDefault('bot_a', 'conv-fixture-unlinked'), false);
});

test('/status names the default session, whether it works, and the open questions', async () => {
  const ctx = setup();
  await ctx.send('/status');
  assert.deepEqual(ctx.api.texts(), [`${tEn('telegram.status.default', { title: 'Night build', state: tEn('telegram.status.idle') })}\n${tEn('telegram.status.linked', { count: 2 })}\n${tEn('telegram.status.open', { count: 0 })}`]);
});

test('a compaction of the default: a plain text lands in the successor, not in the archived source', async () => {
  const ctx = setup();
  const NEXT = 'conv-fixture-next';
  // As the compaction does it: the successor made, the source archived into it, its links carried.
  ctx.db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build (compacted)', ?, ?)`).run(NEXT, AT, AT);
  ctx.db.prepare('UPDATE conversations SET archived = 1, compacted_into = ? WHERE id = ?').run(NEXT, NIGHT);
  createBotSessionLinkRepository(ctx.db).carryToCompacted(NIGHT, NEXT);
  await ctx.send('Go on.');
  assert.equal(ctx.loopback.requests.length, 1, 'queued, not refused as archived');
  assert.equal(ctx.loopback.requests[0].body.conversationId, NEXT);
  assert.equal(ctx.loopback.requests[0].body.text, 'Go on.');
  assert.ok(!ctx.api.texts().includes(ARCHIVED_DEFAULT_TEXT));
});

test('skip while archived: each prompt to an archived session is refused with a line and never queued; unarchive takes it again', async () => {
  const ctx = setup();
  const archive = (id, value) => ctx.db.prepare('UPDATE conversations SET archived = ? WHERE id = ?').run(value ? 1 : 0, id);
  archive(NIGHT, true);
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 170, conversationId: NIGHT, askId: null, kind: 'reply' });

  await ctx.send('Run it again.');
  await ctx.send('And the TTL?', { reply_to_message: { message_id: 170 } });
  await ctx.send('/use 1');
  await ctx.send('/use night');
  await ctx.send('/sessions');
  await ctx.send('/status');
  const [plain, reply, useNumber, useName, list, status] = ctx.api.texts();
  assert.equal(plain, ARCHIVED_DEFAULT_TEXT);
  assert.equal(reply, ARCHIVED_SESSION_TEXT);
  assert.equal(useNumber, ARCHIVED_SESSION_TEXT);
  assert.equal(useName, ARCHIVED_SESSION_TEXT, 'a name only an archived session matches is refused like /use <n>');
  assert.match(list, new RegExp(`^${escapeRe(`${tEn('telegram.sessions.head')}\n1. Night build ${tEn('telegram.sessions.isDefault')} ${tEn('telegram.sessions.isArchived')}\n2. Cache layer\n`)}`));
  assert.match(status, new RegExp(`^${escapeRe(tEn('telegram.status.default', { title: 'Night build', state: tEn('telegram.status.archived') }))}\n`));
  // A name a live session matches too: the live one wins.
  ctx.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run('Night cache', CACHE);
  await ctx.send('/use night');
  assert.equal(ctx.api.texts().at(-1), tEn('telegram.use.defaultIs', { title: 'Night cache' }));
  ctx.inbound.links.setDefault('bot_a', NIGHT);
  ctx.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run('Cache layer', CACHE);
  for (const text of [plain, reply, useNumber, useName, list, status]) assert.doesNotMatch(text, /conv-|bot_session|is_default/, 'no internals');
  assert.equal(ctx.loopback.requests.length, 0, 'nothing queued');
  assert.equal(ctx.inbound.links.defaultOf('bot_a').id, NIGHT, 'the default stays');
  await ctx.press('a:ask_fixture01:0');
  assert.equal(ctx.relayAsks.answered.length, 1, 'a card is answered, not prompted: archived or not');

  // Another linked session still takes a reply; unarchive brings the default back as it was.
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 171, conversationId: CACHE, askId: null, kind: 'reply' });
  await ctx.send('Warm it.', { reply_to_message: { message_id: 171 } });
  archive(NIGHT, false);
  await ctx.send('Run it again.');
  assert.deepEqual(ctx.loopback.requests.map((request) => request.body.conversationId), [CACHE, NIGHT]);
});

// ── Wiring ───────────────────────────────────────────────────────────────────

test('the wiring hands each update of the linked chat to inbound; the token never shows', async () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build', ?, ?)`).run(NIGHT, AT, AT);
  const tokens = new Map();
  const ownerSecretStore = {
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => tokens.set(id, token),
    deleteBotToken: (id) => tokens.delete(id),
    botTokenIds: () => [...tokens.keys()],
  };
  const calls = [];
  let served = false;
  const fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body || '{}');
    calls.push({ method, body });
    if (method === 'getUpdates' && !served) {
      served = true;
      const result = [{ update_id: 7, message: { message_id: 3, chat: { id: CHAT, type: 'private' }, text: 'Hello from the phone' } }];
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result }) };
    }
    if (method === 'getUpdates') {
      return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: 9, chat: { id: body.chat_id } } }) };
  };
  const noop = () => {};
  const app = new Proxy({}, { get: () => noop });
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)) };
  const loopback = fakeLoopback();
  const wired = wireTelegramBots(app, { auth: noop, db, ownerSecretStore, logger, fetchImpl, loopback, relayAsks: fakeRelayAsks([]) });
  const repository = createBotRepository(db);
  repository.insert({ id: 'bot_a', name: 'bot_a', username: 'bot_a_test_bot' });
  tokens.set('bot_a', TOKEN);
  repository.setChatId('bot_a', String(CHAT));
  db.prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES ('bot_a', ?, 1, ?)`).run(NIGHT, AT);
  await wired.botService.pollOnce('bot_a');
  wired.dispose();
  assert.equal(loopback.requests.length, 1);
  assert.equal(loopback.requests[0].body.text, 'Hello from the phone');
  assert.equal(loopback.requests[0].body.conversationId, NIGHT);
  const secret = TOKEN.slice(TOKEN.indexOf(':') + 1);
  for (const line of lines) {
    assert.equal(line.includes(secret), false);
    assert.equal(line.includes(encodeURIComponent(TOKEN)), false);
  }
  assert.ok(calls.every((call) => call.method !== 'sendMessage'), 'nothing echoed');
});

// ── bot_message_received ─────────────────────────────────────────────────────

function fakeEvents({ fail = false } = {}) {
  const recorded = [];
  return {
    recorded,
    recordBotMessage(detail) {
      if (fail) throw new Error('the event store is gone');
      recorded.push(detail);
      return 1;
    },
  };
}

test('bot_message_received: a free text raises one event with the bot, the session it went to, the text and a preview', async () => {
  const events = fakeEvents();
  const ctx = setup({ events });
  await ctx.send('Ship the  night\nbuild', { date: 1797379200 });
  assert.equal(ctx.loopback.requests.length, 1, 'delivered as before');
  assert.equal(events.recorded.length, 1);
  const [detail] = events.recorded;
  assert.deepEqual(detail, {
    botId: 'bot_a',
    botName: 'bot_a',
    botKind: 'telegram',
    chatKind: 'private',
    sessionId: NIGHT,
    messageId: detail.messageId,
    at: new Date(1797379200 * 1000).toISOString(),
    input: 'text',
    text: 'Ship the  night\nbuild',
    preview: 'Ship the night build',
  });
  assert.match(detail.messageId, /^\d+$/);
  // No token, no chat id anywhere in it.
  const json = JSON.stringify(detail);
  assert.equal(json.includes(String(CHAT)), false);
  assert.equal(json.includes(TOKEN.slice(TOKEN.indexOf(':') + 1)), false);
});

test('bot_message_received: a button press raises one event with the pressed label and the card\'s session', async () => {
  const events = fakeEvents();
  const ctx = setup({ events });
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 170, conversationId: NIGHT, askId: 'ask_fixture01', kind: 'ask' });
  await ctx.inbound.handleUpdate({
    bot: ctx.bot(),
    api: ctx.api,
    update: {
      update_id: 5001,
      callback_query: {
        id: 'cb-5001',
        data: 'm:1',
        message: { message_id: 170, chat: { id: CHAT, type: 'private' }, reply_markup: { inline_keyboard: [[{ text: 'Postgres', callback_data: 'm:0' }, { text: 'SQLite', callback_data: 'm:1' }]] } },
      },
    },
  });
  assert.deepEqual(ctx.relayAsks.answered.map((one) => one.choice), ['SQLite'], 'answered as before');
  assert.equal(events.recorded.length, 1);
  const [detail] = events.recorded;
  assert.equal(detail.input, 'button');
  assert.equal(detail.text, 'SQLite');
  assert.equal(detail.sessionId, NIGHT);
  assert.equal(detail.messageId, '170');
  assert.equal(JSON.stringify(detail).includes(String(CHAT)), false);
  // A press no card here takes still is a press: heard, without an answer.
  await ctx.press('x:9', 999);
  assert.equal(events.recorded.length, 2);
  assert.equal(events.recorded[1].input, 'button');
  assert.equal(events.recorded[1].sessionId, undefined);
});

test('bot_message_received: a long text is clipped to the event limit and marked; commands, non-text and a redelivered update raise none', async () => {
  const events = fakeEvents();
  const ctx = setup({ events });
  await ctx.send('x'.repeat(5000));
  const [detail] = events.recorded;
  assert.equal(Array.from(detail.text).length, 2000);
  assert.ok(detail.text.endsWith('…'));
  assert.equal(detail.truncated, true);
  assert.equal(Array.from(detail.preview).length, 300);
  assert.equal(ctx.loopback.requests[0].body.text.length, 5000, 'the session still gets it whole');
  await ctx.send('/status');
  await ctx.send(undefined, { photo: [{ file_id: 'p' }] });
  assert.equal(events.recorded.length, 1);
  const dup = setup({ events, loopback: fakeLoopback({ fail: Object.assign(new Error('dup'), { status: 409, detail: 'DUPLICATE_MESSAGE_ID' }) }) });
  await dup.send('again');
  assert.equal(events.recorded.length, 1, 'taken already, heard already');
});

test('bot_message_received: a text that went nowhere is heard without a session; a failing recorder changes no delivery', async () => {
  const events = fakeEvents();
  const lonely = setup({ events, links: false });
  await lonely.send('anyone?');
  assert.deepEqual(lonely.api.texts(), [NO_DEFAULT_TEXT]);
  assert.equal(events.recorded.length, 1);
  assert.equal(events.recorded[0].sessionId, undefined);

  const broken = setup({ events: fakeEvents({ fail: true }) });
  await broken.send('Hello');
  assert.equal(broken.loopback.requests.length, 1);
  assert.equal(broken.loopback.requests[0].body.conversationId, NIGHT);
  assert.deepEqual(broken.api.texts(), [], 'nothing echoed');
  assert.ok(broken.lines.some((line) => line.includes('bot_message_received not recorded')));
  broken.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 171, conversationId: NIGHT, askId: 'ask_fixture01', kind: 'ask' });
  await broken.press('m:0', 171);
  assert.deepEqual(broken.relayAsks.answered.map((one) => one.choice), ['Postgres']);
  assert.deepEqual(broken.api.toasts(), [answeredToast('Postgres')]);
});

test('bot_message_received: a card answered after a compaction names the ask\'s session now; a refused answer names none; a redelivered press is raised once', async () => {
  const events = fakeEvents();
  // The compaction moved the pending asks to the successor (CACHE here); the
  // bot_messages rows still name the predecessor (NIGHT).
  const moved = (ask) => ({ ...ask, conversationId: CACHE });
  const ctx = setup({ events, asks: [moved(PLAIN), moved({ ...PLAIN, id: 'ask_fixture05' }), DONE] });
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 180, conversationId: NIGHT, askId: 'ask_fixture01', kind: 'ask' });
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 181, conversationId: NIGHT, askId: 'ask_fixture05', kind: 'card' });
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 182, conversationId: NIGHT, askId: 'ask_fixture04', kind: 'ask' });
  const pressAgain = (updateId) => ctx.inbound.handleUpdate({
    bot: ctx.bot(),
    api: ctx.api,
    update: { update_id: updateId, callback_query: { id: `cb-${updateId}`, data: 'm:0', message: { message_id: 180, chat: { id: CHAT, type: 'private' } } } },
  });
  await pressAgain(6001);
  assert.equal(events.recorded.length, 1);
  assert.equal(events.recorded[0].sessionId, CACHE, 'the successor answered it');
  assert.equal(events.recorded[0].text, 'Postgres');
  await pressAgain(6001);
  assert.equal(events.recorded.length, 1, 'the same update again is not raised twice');

  await ctx.send('Use SQLite', { reply_to_message: { message_id: 181 } });
  assert.equal(events.recorded.length, 2);
  assert.equal(events.recorded[1].sessionId, CACHE);
  assert.equal(events.recorded[1].input, 'text');

  // A closed card: the reply and the press are heard, but reached no session.
  await ctx.send('Too late', { reply_to_message: { message_id: 182 } });
  await ctx.press('m:0', 182);
  assert.equal(events.recorded.length, 4);
  assert.equal(events.recorded[2].sessionId, undefined);
  assert.equal(events.recorded[3].sessionId, undefined);
  assert.equal(ctx.loopback.requests.length, 0, 'card answers are no prompts');
});

// ── A relay's approval card (relay_questions), through the Inbox's answer ────

// Every variant of the approval, as the relay asks it (remote-relay-caller-context.mjs).
const APPROVAL_VARIANTS = {
  'a write action': { action: 'send_message', args: { session: 's-2' } },
  'starting local sessions': { action: 'create_session', args: {}, localSessions: true },
  'another session\'s settings': { action: 'update_session', args: { session: 'conv-2' }, sessionSettings: { session: 'conv-2', title: 'Docs pass', changed: ['effort'] } },
  'watching sessions': { action: 'watch', args: {}, watch: { sessions: [{ id: 'conv-2', title: 'Docs pass' }], events: ['turn_done'] } },
  'the loop guard': { action: 'send_message', args: { session: 's-2' }, agentPrompts: 4 },
  'an agent right': { action: 'agent_right', agentRight: { right: 'groups', detail: 'group "Docs"' } },
  'a pipeline grant': { action: 'run_pipeline', args: { pipeline: 'chain' }, pipelineGrant: { key: 'chain', level: 'run', scripts: [] } },
  'the browser': { action: 'browser', args: { op: 'screenshot', tab: 3 }, browser: { op: 'screenshot', tab: 3, title: 'Checkout', site: 'shop.example.com' } },
};

async function approvalPressed(variant, press, options = {}) {
  const harness = createBotPressHarness({ press, ...options });
  const result = await harness.requestApproval({ conversationId: 'conv-fixture-lead', callerContext: harness.callerContext(), relay: BOT_PRESS_RELAY, ...variant });
  return { harness, result, row: harness.cards()[0] };
}

// The answer route's own log lines (console) while `run` runs.
async function consoleLines(run) {
  const lines = [];
  const log = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    return { value: await run(), lines };
  } finally {
    console.log = log;
  }
}

test('a press settles every variant of a relay\'s approval through the Inbox\'s answer, via telegram, with the pressed choice', async () => {
  for (const [name, variant] of Object.entries(APPROVAL_VARIANTS)) {
    const last = { choices: null };
    const { value: { harness, result, row }, lines } = await consoleLines(() => approvalPressed(variant, (open) => {
      last.choices = open.choices;
      return `q:${open.id}:0`;
    }));
    assert.equal(result.approved, true, name);
    assert.equal(row.status, 'answered', name);
    assert.equal(row.answer, last.choices[0], name);
    assert.deepEqual(harness.toasts, [answeredToast(last.choices[0])], name);
    assert.ok(lines.some((line) => line.includes(`QUESTION  ${row.id.slice(0, 8)} answered`) && line.endsWith(' via=telegram')), `${name}: the Inbox's own answer line, marked`);

    // Settled: the next press changes nothing and says what settled it.
    await harness.pressData(`q:${row.id}:${last.choices.length - 1}`);
    assert.equal(harness.toasts.at(-1), settledToast(last.choices[0]), name);
    assert.equal(harness.card(row.id).answer, last.choices[0], name);
  }
});

test('the last choice of every approval refuses it, from the bot as from the Inbox', async () => {
  for (const [name, variant] of Object.entries(APPROVAL_VARIANTS)) {
    const { result, row } = await approvalPressed(variant, (open) => `q:${open.id}:${open.choices.length - 1}`);
    assert.equal(result.approved, false, name);
    assert.equal(row.status, 'answered', name);
    assert.match(row.answer, /^(Deny|No)$/, name);
  }
});

test('stale and refused presses on stored cards change nothing: expired, gone, out of range, typed, without the Inbox\'s answer', async () => {
  // Expired: the card's own expiry, read against the bot's clock.
  const expired = createBotPressHarness({ press: null });
  await expired.requestApproval({ conversationId: 'conv-fixture-lead', callerContext: expired.callerContext(), relay: BOT_PRESS_RELAY, ...APPROVAL_VARIANTS['a write action'] });
  const [card] = expired.cards();
  expired.db.prepare(`UPDATE relay_questions SET status = 'pending', expires_at = ? WHERE id = ?`).run('2026-09-20T09:59:59.000Z', card.id);
  await expired.pressData(`q:${card.id}:0`);
  assert.deepEqual(expired.toasts, [CARD_CLOSED_TEXT]);
  assert.equal(expired.card(card.id).status, 'pending');
  assert.equal(expired.card(card.id).answer, null);
  // Out of range: no choice of the card (an unexpired one; expiry is read first).
  expired.db.prepare('UPDATE relay_questions SET expires_at = ? WHERE id = ?').run('2099-01-01T00:00:00.000Z', card.id);
  await expired.pressData(`q:${card.id}:9`);
  assert.equal(expired.card(card.id).status, 'pending');
  assert.equal(expired.toasts.at(-1), ANSWER_IN_OAR_TEXT);
  // Gone.
  await expired.pressData('q:b3f1c2d4-0000-4000-8000-0000000000ee:0');
  assert.equal(expired.toasts.at(-1), CARD_CLOSED_TEXT);

  // Without the Inbox's answer wired, a stored card is never settled from here.
  const db = new Database(':memory:');
  applySchema(db);
  const bare = createBotPressHarness({ db, press: null });
  await bare.requestApproval({ conversationId: 'conv-fixture-lead', callerContext: bare.callerContext(), relay: BOT_PRESS_RELAY, ...APPROVAL_VARIANTS['a write action'] });
  const [open] = bare.cards();
  db.prepare(`UPDATE relay_questions SET status = 'pending' WHERE id = ?`).run(open.id);
  const repository = createBotRepository(db);
  const inbound = createBotInbound({ db, logger: { log() {}, warn() {} }, now: () => new Date(BOT_PRESS_T0) });
  const api = fakeApi();
  await inbound.handleUpdate({ bot: repository.get('bot_fixture'), api, update: { update_id: 1, callback_query: { id: 'cb-1', data: `q:${open.id}:0`, message: { message_id: 9, chat: { id: BOT_PRESS_CHAT, type: 'private' } } } } });
  assert.deepEqual(api.toasts(), [ANSWER_IN_OAR_TEXT]);
  assert.equal(bare.card(open.id).status, 'pending');
});

test('Safety checks, sensitive files and tool permissions are never settled from a bot, even by a forged press', async () => {
  const harness = createBotPressHarness({ press: null });
  const insert = (id, envelope, choices) => harness.db.prepare(`
    INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, relay_mode, prompt, choices, request, status, created_at, expires_at)
    VALUES (?, 'turn-conv-fixture-lead', 'conv-fixture-lead', 'turn-conv-fixture-lead', 'ask', 'Go on?', ?, ?, 'pending', ?, '2026-09-20T11:00:00.000Z')
  `).run(id, JSON.stringify(choices), JSON.stringify(envelope), BOT_PRESS_T0);
  const cards = {
    'card-safety': [{ context: { source: 'ClaudeSafetyCheck' }, allowFreeform: false }, ['Allow', 'Deny']], // i18n-ignore: a card's choice value, data
    'card-sensitive': [{ context: { source: 'remote_relay', kind: 'sensitive-file' }, allowFreeform: false }, ['Allow', 'Deny']], // i18n-ignore: a card's choice value, data
    'card-permission': [{ context: { source: 'onPermissionRequest' }, allowFreeform: false }, ['Allow', 'Deny']], // i18n-ignore: a card's choice value, data
    'card-person-only': [{ context: { source: 'remote_relay', personOnly: true }, allowFreeform: false }, ['Allow', 'Deny']], // i18n-ignore: a card's choice value, data
    'card-cloud': [{ context: { source: 'ClaudeCloudPermission' }, allowFreeform: false }, ['Allow', 'Deny']], // i18n-ignore: a card's choice value, data
    'card-question': [{ context: { source: 'AskUserQuestion' }, allowFreeform: true }, ['Yes', 'No']],
  };
  for (const [id, [envelope, choices]] of Object.entries(cards)) insert(id, envelope, choices);
  const { lines } = await consoleLines(async () => {
    for (const id of Object.keys(cards)) {
      await harness.pressData(`q:${id}:0`);
      await harness.pressData(`a:${id}:0`);
    }
  });
  assert.deepEqual(harness.toasts, Object.keys(cards).flatMap(() => [ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT]));
  for (const id of Object.keys(cards)) {
    assert.equal(harness.card(id).status, 'pending', id);
    assert.equal(harness.card(id).answer, null, id);
  }
  assert.equal(lines.some((line) => line.includes('QUESTION')), false, 'the Inbox\'s answer was never reached');
});

test('a typed reply to an approval\'s message settles nothing: closed choices only', async () => {
  const harness = createBotPressHarness({ press: null });
  await harness.requestApproval({ conversationId: 'conv-fixture-lead', callerContext: harness.callerContext(), relay: BOT_PRESS_RELAY, ...APPROVAL_VARIANTS['a write action'] });
  const [card] = harness.cards();
  harness.db.prepare(`UPDATE relay_questions SET status = 'pending' WHERE id = ?`).run(card.id);
  const messages = createBotMessageRepository(harness.db);
  messages.record({ botId: 'bot_fixture', chatId: String(BOT_PRESS_CHAT), messageId: 160, conversationId: 'conv-fixture-lead', askId: card.id, kind: 'card' });
  const inbound = createBotInbound({ db: harness.db, messages, answerQuestion: harness.answerQuestion, logger: { log() {}, warn() {} }, now: () => new Date(BOT_PRESS_T0) });
  const api = fakeApi();
  const bot = createBotRepository(harness.db).get('bot_fixture');
  await inbound.handleUpdate({ bot, api, update: { update_id: 2, message: { message_id: 2, chat: { id: BOT_PRESS_CHAT, type: 'private' }, text: 'Allow', reply_to_message: { message_id: 160 } } } }); // i18n-ignore: a card's choice value, data
  assert.deepEqual(api.texts(), [ANSWER_IN_OAR_TEXT]);
  assert.equal(harness.card(card.id).status, 'pending');
  // The button on that message (m:<n>) does settle it.
  await inbound.handleUpdate({ bot, api, update: { update_id: 3, callback_query: { id: 'cb-3', data: 'm:0', message: { message_id: 160, chat: { id: BOT_PRESS_CHAT, type: 'private' } } } } });
  assert.deepEqual(api.toasts(), [answeredToast('Allow')]); // i18n-ignore: a card's choice value, data
  assert.equal(harness.card(card.id).answer, 'Allow'); // i18n-ignore: a card's choice value, data
});

test('bot_message_received: a q: press on an approval raises one event with input button, the label and the card\'s session', async () => {
  const events = fakeEvents();
  const { harness, row } = await approvalPressed(APPROVAL_VARIANTS['the loop guard'], (open) => `q:${open.id}:1`, { events });
  assert.equal(row.answer, 'Allow for this session'); // i18n-ignore: a card's choice value, data
  assert.equal(events.recorded.length, 1);
  const [detail] = events.recorded;
  assert.equal(detail.input, 'button');
  assert.equal(detail.sessionId, 'conv-fixture-lead');
  assert.equal(JSON.stringify(detail).includes(String(BOT_PRESS_CHAT)), false);
  // A press from another chat is no message the bot heard.
  await harness.pressData(`q:${row.id}:0`, { from: BOT_PRESS_FOREIGN_CHAT });
  assert.equal(events.recorded.length, 1);
});

// ── A paired relay's approval card (pairedCards) ────────────────────────────

// The paired relay's Inbox item (`?answer=1`), as pairedCards.read gives it.
const PAIRED_ITEM = (extra = {}) => ({
  id: 'card-p1',
  kind: 'approval',
  status: 'pending',
  session: { id: 'conv-remote', title: 'Remote build' },
  summary: 'Write notes.md in /home/dev/demo',
  variant: 'write',
  options: ['Allow', 'Deny'], // i18n-ignore: a card's choice value, data
  allowFreeform: false,
  multiSelect: false,
  structured: false,
  answerKind: 'approval',
  answerable: true,
  ...extra,
});

// `read`: what pairedCards.read resolves (or an Error it throws); `answer` the same for its answer.
function fakePairedCards({ read = { name: 'relay-b', reachable: true, item: PAIRED_ITEM() }, answer = { status: 200, body: { ok: true } } } = {}) {
  const fake = { reads: [], answers: [], read, answer };
  fake.cards = {
    async read(relayId, cardId) {
      fake.reads.push([relayId, cardId]);
      if (fake.read instanceof Error) throw fake.read;
      return typeof fake.read === 'function' ? fake.read() : fake.read;
    },
    async answer(relayId, cardId, input) {
      fake.answers.push([relayId, cardId, input]);
      if (fake.answer instanceof Error) throw fake.answer;
      return fake.answer;
    },
  };
  return fake;
}

function pairedSetup(options = {}) {
  const paired = fakePairedCards(options);
  const ledger = createBotMessageLedger();
  const ctx = setup({ pairedCards: paired.cards, ledger });
  // Bot A sent the card (telegram-bot-outbound.mjs remoteCard) as message 101.
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 101, conversationId: null, askId: pairedCardKey('r-b', 'card-p1'), kind: 'card' });
  const buttonsOff = () => ctx.api.calls.filter((call) => call.method === 'editMessageReplyMarkup');
  return { ...ctx, paired, ledger, buttonsOff };
}

test('a press on a paired relay\'s approval answers it through the paired Inbox answer, with that choice, and takes the buttons off', async () => {
  const ctx = pairedSetup();
  await ctx.press('m:1', 101);
  assert.deepEqual(ctx.paired.reads, [['r-b', 'card-p1']], 'read again there first');
  assert.equal(ctx.paired.answers.length, 1);
  const [relayId, cardId, input] = ctx.paired.answers[0];
  assert.deepEqual([relayId, cardId, input.answer], ['r-b', 'card-p1', 'Deny']); // i18n-ignore: a card's choice value, data
  assert.match(input.answerId, /^tg_[0-9a-f]{32}$/);
  assert.deepEqual(ctx.api.toasts(), [answeredToast('Deny')]); // i18n-ignore: a card's choice value, data
  assert.deepEqual(ctx.buttonsOff().map((call) => [call.messageId, call.replyMarkup]), [[101, null]]);
  assert.equal(ctx.ledger.has('bot_a', String(CHAT), 101), true, 'its own close leaves the message as the press left it');
  assert.deepEqual(ctx.relayAsks.answered, [], 'nothing answered here');
});

test('a paired card takes only its own closed choices, by its button: no typed reply, no other id, no number past its choices', async () => {
  const ctx = pairedSetup();
  await ctx.press('m:2', 101);
  await ctx.press('q:card-p1:0', 101);
  await ctx.send('Allow', { reply_to_message: { message_id: 101 } }); // i18n-ignore: a card's choice value, data
  assert.deepEqual(ctx.paired.answers, []);
  assert.equal(ctx.api.toasts()[0], ANSWER_IN_OAR_TEXT);
  assert.equal(ctx.api.toasts().length, 2, 'the id is no card here');
  assert.deepEqual(ctx.api.texts(), [ANSWER_IN_OAR_TEXT]);
  assert.deepEqual(ctx.buttonsOff(), []);
});

test('a paired card a bot may not answer is refused at the press: a Safety check, person-only, a form, several choices, free text, read only', async () => {
  const shapes = {
    'a Safety check': { answerKind: 'safety_check' },
    'person-only': { answerKind: 'person_only' },
    'a Cloud permission': { answerKind: 'cloud_permission' },
    'an agent\'s question': { kind: 'ask_user', answerKind: 'ask_user' },
    'the maintainer\'s Allow': { kind: 'ask', answerKind: 'ask' },
    'a form': { structured: true },
    'several choices': { multiSelect: true },
    'free text': { allowFreeform: true },
    'read only there': { answerable: false },
  };
  for (const [what, extra] of Object.entries(shapes)) {
    const ctx = pairedSetup({ read: { name: 'relay-b', reachable: true, item: PAIRED_ITEM(extra) } });
    await ctx.press('m:0', 101);
    assert.deepEqual(ctx.paired.answers, [], what);
    assert.deepEqual(ctx.api.toasts(), [ANSWER_IN_OAR_TEXT], what);
    assert.deepEqual(ctx.buttonsOff(), [], what);
  }
});

test('a paired card settled there, gone, or refused by its relay: told so, nothing answered from here', async () => {
  const settled = pairedSetup({ read: { name: 'relay-b', reachable: true, item: PAIRED_ITEM({ status: 'answered' }) } });
  await settled.press('m:0', 101);
  assert.deepEqual([settled.paired.answers.length, settled.api.toasts()], [0, [settledToast('answered')]]);

  const gone = pairedSetup({ read: { name: 'relay-b', reachable: true, item: null } });
  await gone.press('m:0', 101);
  assert.deepEqual([gone.paired.answers.length, gone.api.toasts()], [0, [CARD_CLOSED_TEXT]]);

  // Answered meanwhile (on its relay, or another Inbox).
  const raced = pairedSetup({ answer: { status: 409, settled: true, body: { code: 'PAIRED_CARD_ANSWERED' } } });
  await raced.press('m:0', 101);
  assert.deepEqual(raced.api.toasts(), [SETTLED_ANSWERED]);

  // Its relay refused it (its own closed-choice or person-only check).
  const refused = pairedSetup({ answer: { status: 403, body: { error: 'Only the person answers this card.' } } });
  await refused.press('m:0', 101);
  assert.deepEqual(refused.api.toasts(), [ANSWER_IN_OAR_TEXT]);
  assert.deepEqual(refused.buttonsOff(), [], 'the buttons stay');
  assert.ok(refused.lines.some((line) => line.includes('was refused (403)')));
});

test('a press while the paired relay is not reachable: "not reachable, try again", the buttons stay, the next press goes', async () => {
  const ctx = pairedSetup({ read: { name: 'relay-b', reachable: false, item: null } });
  await ctx.press('m:0', 101);
  assert.equal(relayNotReachableText('relay-b'), notReachable('relay-b'));
  assert.deepEqual(ctx.api.toasts(), [notReachable('relay-b')]);
  assert.deepEqual(ctx.paired.answers, []);
  // Read, but its answer does not get there (it timed out, or answers are held for it).
  ctx.paired.read = { name: 'relay-b', reachable: true, item: PAIRED_ITEM() };
  ctx.paired.answer = { status: 503, unreachable: true, body: { error: 'Relay "relay-b" is not reachable.' } };
  await ctx.press('m:0', 101);
  // The read throws: by the relay id.
  ctx.paired.read = new Error('socket hang up');
  await ctx.press('m:0', 101);
  assert.deepEqual(ctx.api.toasts(), [notReachable('relay-b'), notReachable('relay-b'), notReachable('r-b')]);
  assert.deepEqual(ctx.buttonsOff(), [], 'the buttons stay');
  assert.equal(ctx.ledger.has('bot_a', String(CHAT), 101), false, 'not marked: its close still edits the message');
  // Back: the press answers.
  ctx.paired.read = { name: 'relay-b', reachable: true, item: PAIRED_ITEM() };
  ctx.paired.answer = { status: 200, body: { ok: true } };
  await ctx.press('m:0', 101);
  assert.equal(ctx.api.toasts().at(-1), answeredToast('Allow')); // i18n-ignore: a card's choice value, data
  assert.equal(ctx.buttonsOff().length, 1);
});

test('without the paired answer wired, a paired card\'s press is refused', async () => {
  const ctx = setup();
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 101, conversationId: null, askId: pairedCardKey('r-b', 'card-p1'), kind: 'card' });
  await ctx.press('m:0', 101);
  assert.deepEqual(ctx.api.toasts(), [ANSWER_IN_OAR_TEXT]);
});

test('a settled card says its status in ja by a key (telegram.inbound.settled.*); English keeps the status word', () => {
  assert.equal(settledStatusText('timed_out', 'en'), tEn('telegram.inbound.settled.timedOut'));
  assert.equal(settledStatusText('cancelled', 'en'), tEn('telegram.inbound.settled.cancelled'));
  assert.equal(settledStatusText('odd_state', 'en'), 'odd state');
  assert.equal(settledStatusText('odd_state', 'ja', (word) => word), 'odd_state', 'another status as written');
  for (const [status, key] of [['dismissed', 'dismissed'], ['withdrawn', 'withdrawn'], ['cancelled', 'cancelled'], ['timed_out', 'timedOut'], ['expired', 'expired']]) {
    const k = 'telegram.inbound.settled.' + key;
    assert.equal(settledStatusText(status, 'ja'), tServer('ja', k, tEn(k)));
  }
  assert.equal(alreadySettledText(settledStatusText('timed_out', 'ja'), 'ja'), tServer('ja', 'telegram.inbound.alreadySettled', tEn('telegram.inbound.alreadySettled'), { outcome: tServer('ja', 'telegram.inbound.settled.timedOut', tEn('telegram.inbound.settled.timedOut')) }));
  assert.equal(alreadySettledText(tEn('telegram.inbound.settled.timedOut')), tEn('telegram.inbound.alreadySettled', { outcome: tEn('telegram.inbound.settled.timedOut') }));
});
