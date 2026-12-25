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
  CARD_CLOSED_TEXT,
  HELP_TEXT,
  NO_DEFAULT_TEXT,
  ONLY_TEXT_TEXT,
  cardAnswerableFromTelegram,
  createBotInbound,
  parseCallbackData,
  parseCommand,
  promptMessageId,
} from './telegram-bot-inbound.mjs';
import { wireTelegramBots } from './telegram-bot-wiring.mjs';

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

const PLAIN = { id: 'ask_fixture01', conversationId: NIGHT, prompt: 'Which database?', options: ['Postgres', 'SQLite'], choices: ['Postgres', 'SQLite'] };
const LOOP_GUARD = { id: 'ask_fixture02', conversationId: NIGHT, prompt: 'Let it go on?', options: ['Allow once', 'Stop'], choices: ['Allow once', 'Stop'], system: 'loop_guard' };
const MIRROR = { id: 'ask_fixture03', conversationId: NIGHT, prompt: 'Over there?', options: ['Yes'], choices: ['Yes'], relayId: 'relay-fixture-b' };
const DONE = { id: 'ask_fixture04', conversationId: NIGHT, prompt: 'Old one?', options: ['Yes'], choices: ['Yes'], status: 'answered' };

function setup({ asks = [PLAIN, LOOP_GUARD, MIRROR, DONE], loopback = fakeLoopback(), links = true, events = null } = {}) {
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
  const inbound = createBotInbound({ db, messages, relayAsks, loopback, logger, events });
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

test('callback data: a:<id>:<n> and m:<n>; anything else is not a button of ours', () => {
  assert.deepEqual(parseCallbackData('a:ask_fixture01:1'), { askId: 'ask_fixture01', byMessage: false, index: 1 });
  assert.deepEqual(parseCallbackData(`a:${QUESTION_ID}:0`), { askId: QUESTION_ID, byMessage: false, index: 0 });
  assert.deepEqual(parseCallbackData('m:3'), { askId: null, byMessage: true, index: 3 });
  for (const data of ['', 'a:ask_fixture01', 'a::1', 'x:1', 'm:', 'm:a', 'a:ask_fixture01:-1', null]) {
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

test('the one refusal point: only a pending plain relay_tool ask may be answered from Telegram', () => {
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending' }).ok, true);
  assert.equal(cardAnswerableFromTelegram(QUESTION_ID, { id: QUESTION_ID, context: { source: 'AskUserQuestion' } }).text, ANSWER_IN_OAR_TEXT, 'an agent\'s question');
  assert.equal(cardAnswerableFromTelegram(LOOP_GUARD.id, { ...LOOP_GUARD, status: 'pending' }).text, ANSWER_IN_OAR_TEXT, 'the loop guard (shaped with system, no context)');
  assert.equal(cardAnswerableFromTelegram(MIRROR.id, { ...MIRROR, status: 'pending' }).text, ANSWER_IN_OAR_TEXT, 'a mirror');
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending', context: { variant: 'create_session' } }).text, ANSWER_IN_OAR_TEXT);
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending', context: { personOnly: true } }).text, ANSWER_IN_OAR_TEXT);
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'pending', context: { multiSelect: true } }).text, ANSWER_IN_OAR_TEXT, 'several choices: 0.9.43');
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, { ...PLAIN, status: 'answered' }).text, CARD_CLOSED_TEXT);
  assert.equal(cardAnswerableFromTelegram(PLAIN.id, null).text, CARD_CLOSED_TEXT);
});

// ── Button presses ───────────────────────────────────────────────────────────

test('a press on a plain ask answers it with that option, via telegram, and takes the buttons off', async () => {
  const ctx = setup();
  await ctx.press('a:ask_fixture01:1', 101);
  assert.deepEqual(ctx.relayAsks.answered, [{ id: 'ask_fixture01', choice: 'SQLite', via: 'telegram' }]);
  assert.deepEqual(ctx.api.toasts(), ['Answered: SQLite']);
  const edit = ctx.api.calls.find((call) => call.method === 'editMessageReplyMarkup');
  assert.deepEqual({ chatId: edit.chatId, messageId: edit.messageId, replyMarkup: edit.replyMarkup }, { chatId: String(CHAT), messageId: 101, replyMarkup: null });
  assert.deepEqual(ctx.api.texts(), [], 'no echo in the chat');
});

test('a press on the loop guard is refused and the card stays open', async () => {
  const ctx = setup();
  await ctx.press('a:ask_fixture02:0');
  assert.deepEqual(ctx.relayAsks.answered, []);
  assert.equal(ctx.relayAsks.get('ask_fixture02').status, 'pending');
  assert.deepEqual(ctx.api.toasts(), [ANSWER_IN_OAR_TEXT]);
  assert.equal(ctx.api.calls.some((call) => call.method === 'editMessageReplyMarkup'), false);
});

test('a forged callback id that points at an agent\'s question is refused at the one point', async () => {
  const ctx = setup({ asks: [PLAIN, { id: QUESTION_ID, options: ['Yes', 'No'], context: { source: 'AskUserQuestion' } }] });
  await ctx.press(`a:${QUESTION_ID}:0`);
  assert.deepEqual(ctx.relayAsks.answered, [], 'never reaches relayAsks.answer');
  assert.deepEqual(ctx.api.toasts(), [ANSWER_IN_OAR_TEXT]);
});

test('stale presses: an answered ask, a gone one, a mirror, an option out of range, a foreign button', async () => {
  const ctx = setup();
  await ctx.press('a:ask_fixture04:0');
  await ctx.press('a:ask_fixturegone:0');
  await ctx.press('a:ask_fixture03:0');
  await ctx.press('a:ask_fixture01:7');
  await ctx.press('z:something');
  assert.deepEqual(ctx.api.toasts(), [CARD_CLOSED_TEXT, CARD_CLOSED_TEXT, ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT, ANSWER_IN_OAR_TEXT]);
  assert.deepEqual(ctx.relayAsks.answered, []);
  assert.equal(ctx.relayAsks.get('ask_fixture01').status, 'pending');
});

test('m:<n> finds its card by the message it is on (bot_messages)', async () => {
  const ctx = setup();
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 140, conversationId: NIGHT, askId: 'ask_fixture01', kind: 'ask' });
  await ctx.press('m:0', 140);
  assert.deepEqual(ctx.relayAsks.answered, [{ id: 'ask_fixture01', choice: 'Postgres', via: 'telegram' }]);
  await ctx.press('m:0', 141);
  assert.deepEqual(ctx.api.toasts(), ['Answered: Postgres', ANSWER_IN_OAR_TEXT], 'an unknown message');
});

test('a press from another chat is dropped without a word', async () => {
  const ctx = setup();
  await ctx.press('a:ask_fixture01:0', 101, FOREIGN_CHAT);
  assert.equal(ctx.api.calls.length, 0);
  assert.deepEqual(ctx.relayAsks.answered, []);
});

// ── Replies to bot messages ──────────────────────────────────────────────────

test('a typed reply to a plain ask\'s message answers it; to the loop guard it is refused', async () => {
  const ctx = setup();
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 150, conversationId: NIGHT, askId: 'ask_fixture01', kind: 'ask' });
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 151, conversationId: NIGHT, askId: 'ask_fixture02', kind: 'card' });
  await ctx.send('Postgres, with a pool', { reply_to_message: { message_id: 150 } });
  await ctx.send('Allow once', { reply_to_message: { message_id: 151 } });
  assert.deepEqual(ctx.relayAsks.answered, [{ id: 'ask_fixture01', answer: 'Postgres, with a pool', via: 'telegram' }]);
  assert.equal(ctx.relayAsks.get('ask_fixture02').status, 'pending');
  assert.deepEqual(ctx.api.texts(), ['Answered.', ANSWER_IN_OAR_TEXT]);
  assert.equal(ctx.loopback.requests.length, 0, 'an answer is no prompt');
});

test('a typed reply to an agent\'s question\'s message is refused; the question stays', async () => {
  const ctx = setup();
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
  assert.match(ctx.api.texts()[0], /^Sent to Night build, the default session\. To write to Cache layer, reply to its message or pick it with \/use\.$/);
  assert.equal(typeof ctx.api.calls[0].replyToMessageId, 'number', 'a reply to the person\'s text');

  // The default wrote last again: nothing is echoed.
  ctx.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 180, conversationId: NIGHT, askId: null, kind: 'reply' });
  await ctx.send('And once more.');
  assert.equal(ctx.api.texts().length, 1);

  // A refused prompt gets only its refusal, not the line.
  const refused = setup({ loopback: fakeLoopback({ fail: Object.assign(new Error('no'), { status: 403, remoteError: 'refused' }) }) });
  refused.messages.record({ botId: 'bot_a', chatId: String(CHAT), messageId: 171, conversationId: CACHE, askId: null, kind: 'reply' });
  await refused.send('Ship it.');
  assert.deepEqual(refused.api.texts(), ['Not sent to Night build: refused']);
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
  assert.deepEqual(ctx.api.texts(), ['Not sent to Night build: The session is in plan-only mode']);
  const again = setup({ loopback: fakeLoopback({ fail: Object.assign(new Error('conflict'), { status: 409, detail: 'DUPLICATE_MESSAGE_ID' }) }) });
  await again.send('Ship it.');
  assert.deepEqual(again.api.calls, []);
});

test('without a loopback prompts are refused with a line, and a photo gets "only text"', async () => {
  const ctx = setup({ loopback: null });
  await ctx.send('Hello');
  await ctx.send(undefined, { photo: [{ file_id: 'f-fixture' }] });
  assert.deepEqual(ctx.api.texts(), ['Prompts from Telegram are not available on this relay.', ONLY_TEXT_TEXT]);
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
  assert.match(list, /^Linked sessions:\n1\. Night build \(default\)\n2\. Cache layer\n/);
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
  assert.equal(texts[0], 'Default session: Cache layer');
  assert.equal(texts[1], 'Default session: Night build');
  assert.match(texts[2], /^More than one session matches "cache"/);
  assert.match(texts[3], /^There is no session 9\./);
  assert.match(texts[4], /^No session matches "nothing like it"/);
  assert.equal(ctx.inbound.links.defaultOf('bot_a').id, NIGHT);
  const defaults = ctx.db.prepare(`SELECT COUNT(*) AS n FROM bot_session_links WHERE bot_id = 'bot_a' AND is_default = 1`).get().n;
  assert.equal(defaults, 1);
  assert.equal(ctx.inbound.links.setDefault('bot_a', 'conv-fixture-unlinked'), false);
});

test('/status names the default session, whether it works, and the open questions', async () => {
  const ctx = setup();
  await ctx.send('/status');
  assert.deepEqual(ctx.api.texts(), ['Default session: Night build (idle)\nLinked sessions: 2\nOpen questions in them: 0']);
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
  assert.match(list, /^Linked sessions:\n1\. Night build \(default\) \(archived\)\n2\. Cache layer\n/);
  assert.match(status, /^Default session: Night build \(archived\)\n/);
  // A name a live session matches too: the live one wins.
  ctx.db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run('Night cache', CACHE);
  await ctx.send('/use night');
  assert.equal(ctx.api.texts().at(-1), 'Default session: Night cache');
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
  assert.deepEqual(broken.api.toasts(), ['Answered: Postgres']);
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
