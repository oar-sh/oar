import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotMessageRepository, BOT_MESSAGE_KEEP_MS } from '../repositories/bot-message-repository.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotSessionLinkRepository } from '../repositories/bot-session-link-repository.mjs';
import { TELEGRAM_CALLBACK_DATA_LIMIT, TELEGRAM_MESSAGE_LIMIT } from '../../shared/telegram-api.mjs';
import {
  BOT_NOTICE_KINDS,
  EMPTY_REPLY_TEXT,
  OPEN_IN_OAR_TEXT,
  askCallbackData,
  askKeyboard,
  createBotOutbound,
  decorateBotNotices,
  isPlainAskCard,
  renderNotice,
  shouldForward,
} from './telegram-bot-outbound.mjs';
import { createTelegramBotService } from './telegram-bot-service.mjs';
import { wireTelegramBots } from './telegram-bot-wiring.mjs';

// Every Telegram call goes to a fake fetch: nothing here reaches a network.
const TOKEN_A = '123456:TEST-not-a-real-token';
const TOKEN_B = '654321:TEST-not-a-real-token-two';
const SECRET_A = TOKEN_A.slice(TOKEN_A.indexOf(':') + 1);
const BASE = 'https://telegram.test';
const CHAT_A = 4242;
const CHAT_B = 5353;
const LINKED = 'conv-fixture-linked';
const OTHER = 'conv-fixture-other';
const AT = '2026-12-12T00:00:00.000Z';

const ok = (result) => ({ json: { ok: true, result } });

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

// A fake Telegram that answers sendMessage with a new message id per chat;
// `hold` (a promise) makes a send wait for it; `fail` makes it fail.
function fakeTelegram() {
  const calls = [];
  let next = 100;
  const fake = { calls, hold: null, fail: null };
  fake.fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), method, body, signal: init.signal });
    // A long poll waits until it is stopped (the wiring test runs a real poll).
    if (method === 'getUpdates') {
      return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    if (fake.hold) {
      await new Promise((resolve, reject) => {
        fake.hold.then(resolve, reject);
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    const failure = typeof fake.fail === 'function' ? fake.fail(body) : fake.fail;
    if (failure) return { ok: false, status: failure.error_code, text: async () => JSON.stringify(failure) };
    const json = ok({ message_id: (next += 1), chat: { id: body.chat_id }, text: body.text });
    return { ok: true, status: 200, text: async () => JSON.stringify(json.json) };
  };
  return fake;
}

function setup({ hasActiveDevice = () => false } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build', ?, ?), (?, 'Cache layer', ?, ?)`).run(LINKED, AT, AT, OTHER, AT, AT);
  const repository = createBotRepository(db);
  const tokens = new Map();
  const secrets = {
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => tokens.set(id, token),
    deleteBotToken: (id) => tokens.delete(id),
    botTokenIds: () => [...tokens.keys()],
  };
  const telegram = fakeTelegram();
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)) };
  const botService = createTelegramBotService({
    repository, secrets, fetchImpl: telegram.fetchImpl, baseUrl: BASE, logger,
    // The poll never runs here: only the notices are under test.
    setTimer: () => ({}), clearTimer: () => {},
  });
  const messages = createBotMessageRepository(db);
  const outbound = createBotOutbound({ db, repository, botService, messages, hasActiveDevice, logger });
  const addBot = (id, token, chatId, flags = null) => {
    repository.insert({ id, name: id, username: `${id}_test_bot` });
    tokens.set(id, token);
    if (chatId !== null) repository.setChatId(id, String(chatId));
    if (flags) repository.setFlags(id, flags);
    return id;
  };
  const link = (botId, conversationId, isDefault = 1) => db
    .prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES (?, ?, ?, ?)`)
    .run(botId, conversationId, isDefault, AT);
  const sends = () => telegram.calls.filter((call) => call.method === 'sendMessage');
  const sentTo = () => sends().map((call) => Number(call.body.chat_id));
  return { db, repository, botService, messages, outbound, telegram, lines, tokens, addBot, link, sends, sentTo };
}

// Two bots with linked chats; LINKED is linked to bot A only.
function twoBots(options) {
  const ctx = setup(options);
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.addBot('bot_b', TOKEN_B, CHAT_B);
  ctx.link('bot_a', LINKED);
  ctx.botService.start();
  return ctx;
}

const settle = async (ctx) => { await ctx.outbound.settled(); };
const ASK = (conversationId, extra = {}) => ({ id: 'ask_fixture01', conversationId, prompt: 'Which database?', choices: ['Postgres', 'SQLite'], urgency: 'normal', ...extra });

// ── Routing ──────────────────────────────────────────────────────────────────

test('a linked session sends its final reply, its ask cards and its errors; an unlinked one no reply', async () => {
  const ctx = twoBots();
  ctx.outbound.turnComplete({ conversationId: LINKED, messageId: 'm2', sourceMessageId: 'm1', text: 'All tests pass.' });
  ctx.outbound.ask(ASK(LINKED));
  ctx.outbound.turnFailed({ conversationId: LINKED, text: 'The worker died.' });
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [CHAT_A, CHAT_A, CHAT_A], 'bot A only, a normal ask too; bot B\'s flags do not take them');
  assert.equal(ctx.sends()[0].body.text, 'Night build\n\nAll tests pass.');
  assert.match(ctx.sends()[1].body.text, /^Night build asks:\n\nWhich database\?$/);
  assert.equal(ctx.sends()[2].body.text, 'Night build: the turn failed.\n\nThe worker died.');

  ctx.telegram.calls.length = 0;
  ctx.outbound.turnComplete({ conversationId: OTHER, text: 'Done.' });
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [], 'no bot gets an unlinked session\'s reply');
  ctx.botService.stop();
});

test('a linked session ignores its bot\'s flags, skip-while-UI-open included', async () => {
  const ctx = twoBots({ hasActiveDevice: () => true });
  ctx.repository.setFlags('bot_a', { forwardUrgent: false, forwardAllAsks: false, forwardErrors: false, skipWhileUiOpen: true });
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Done.' });
  ctx.outbound.turnFailed({ conversationId: LINKED, text: 'Boom.' });
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [CHAT_A, CHAT_A]);
  ctx.botService.stop();
});

test('skip while archived: the linked bot sends nothing for the session, the others keep their flags; unarchive sends again', async () => {
  const ctx = twoBots();
  ctx.repository.setFlags('bot_a', { forwardUrgent: true, forwardAllAsks: true, forwardErrors: true });
  const archive = (value) => ctx.db.prepare('UPDATE conversations SET archived = ? WHERE id = ?').run(value ? 1 : 0, LINKED);
  archive(true);
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Done.' });
  ctx.outbound.ask(ASK(LINKED));
  ctx.outbound.turnFailed({ conversationId: LINKED, text: 'Boom.' });
  ctx.outbound.ask(ASK(LINKED, { urgency: 'now' }));
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [CHAT_B], 'bot A (linked) skips it, even by its flags; bot B (unlinked) takes the urgent card by its own');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM bot_session_links WHERE conversation_id = ?').get(LINKED).n, 1, 'the link stays');

  archive(false);
  ctx.telegram.calls.length = 0;
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Done again.' });
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [CHAT_A]);
  assert.equal(ctx.sends()[0].body.text, 'Night build\n\nDone again.');
  ctx.botService.stop();
});

test('a compaction: the successor\'s turn reaches the bot, the archived source sends nothing', async () => {
  const ctx = twoBots();
  const NEXT = 'conv-fixture-next';
  // As the compaction does it: the successor made, the source archived into it, its links carried.
  ctx.db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build (compacted)', ?, ?)`).run(NEXT, AT, AT);
  ctx.db.prepare('UPDATE conversations SET archived = 1, compacted_into = ? WHERE id = ?').run(NEXT, LINKED);
  createBotSessionLinkRepository(ctx.db).carryToCompacted(LINKED, NEXT);
  ctx.outbound.turnComplete({ conversationId: NEXT, text: 'Carried on.' });
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [CHAT_A]);
  assert.equal(ctx.sends()[0].body.text, 'Night build (compacted)\n\nCarried on.');
  ctx.botService.stop();
});

test('one bot linked to a live and an archived session: the live one is sent, the archived one skipped', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED, 0);
  ctx.link('bot_a', OTHER, 1);
  ctx.botService.start();
  ctx.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(OTHER);
  ctx.outbound.turnComplete({ conversationId: OTHER, text: 'Archived reply.' });
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Live reply.' });
  await settle(ctx);
  assert.deepEqual(ctx.sends().map((send) => send.body.text), ['Night build\n\nLive reply.']);
  ctx.botService.stop();
});

test('unlinked sessions: urgent cards by default, all ask cards, errors and skip-while-UI-open by flag', async () => {
  let active = false;
  const ctx = twoBots({ hasActiveDevice: () => active });
  // Defaults: an urgent card goes to both bots, a normal one and an error to none.
  ctx.outbound.ask(ASK(OTHER, { urgency: 'now' }));
  ctx.outbound.ask(ASK(OTHER));
  ctx.outbound.turnFailed({ conversationId: OTHER, text: 'Boom.' });
  await settle(ctx);
  assert.deepEqual(ctx.sentTo().sort(), [CHAT_A, CHAT_B]);
  assert.match(ctx.sends()[0].body.text, /^Urgent · Cache layer asks:/);

  // forwardUrgent off on B; forwardAllAsks and forwardErrors on A.
  ctx.repository.setFlags('bot_b', { forwardUrgent: false });
  ctx.repository.setFlags('bot_a', { forwardAllAsks: true, forwardErrors: true });
  ctx.telegram.calls.length = 0;
  ctx.outbound.ask(ASK(OTHER, { urgency: 'now' }));
  ctx.outbound.ask(ASK(OTHER));
  ctx.outbound.question({ id: 'q-fixture-1', conversationId: OTHER, prompt: 'Go on?', choices: ['Yes', 'No'], context: { source: 'AskUserQuestion' } });
  ctx.outbound.turnFailed({ conversationId: OTHER, text: 'Boom.' });
  ctx.outbound.turnComplete({ conversationId: OTHER, text: 'Done.' });
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [CHAT_A, CHAT_A, CHAT_A, CHAT_A], 'A: urgent, normal ask, agent question, error; no reply');

  // Skip while the UI is open: B (urgent back on) takes nothing while a browser is active.
  ctx.repository.setFlags('bot_b', { forwardUrgent: true, skipWhileUiOpen: true });
  active = true;
  ctx.telegram.calls.length = 0;
  ctx.outbound.ask(ASK(OTHER, { urgency: 'now' }));
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), [CHAT_A]);
  active = false;
  ctx.telegram.calls.length = 0;
  ctx.outbound.ask(ASK(OTHER, { urgency: 'now' }));
  await settle(ctx);
  assert.deepEqual(ctx.sentTo().sort(), [CHAT_A, CHAT_B]);
  ctx.botService.stop();
});

test('skip-while-UI-open: an unknown UI state counts as open', async () => {
  const ctx = setup({ hasActiveDevice: () => { throw new Error('no sockets yet'); } });
  ctx.addBot('bot_b', TOKEN_B, CHAT_B, { skipWhileUiOpen: true });
  ctx.botService.start();
  ctx.outbound.ask(ASK(OTHER, { urgency: 'now' }));
  await settle(ctx);
  assert.deepEqual(ctx.sentTo(), []);
  ctx.botService.stop();
});

test('a bot with no linked chat, or no token, sends nothing; nor do the bots before start', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, null);
  ctx.link('bot_a', LINKED);
  ctx.addBot('bot_b', TOKEN_B, CHAT_B);
  ctx.tokens.delete('bot_b');
  ctx.outbound.ask(ASK(OTHER, { urgency: 'now' }));
  await settle(ctx);
  ctx.botService.start();
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Done.' });
  ctx.outbound.ask(ASK(OTHER, { urgency: 'now' }));
  await settle(ctx);
  assert.equal(ctx.telegram.calls.length, 0);
  ctx.botService.stop();
});

test('a turn that answers relay events sends nothing, as it pushes nothing', async () => {
  const ctx = twoBots();
  ctx.db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp, kind) VALUES ('m-event', ?, 'user', 'event', ?, 'relay-event')`).run(LINKED, AT);
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-event', text: 'Noted.' });
  ctx.outbound.turnFailed({ conversationId: LINKED, sourceMessageId: 'm-event', text: 'Boom.' });
  await settle(ctx);
  assert.equal(ctx.sends().length, 0);
  ctx.botService.stop();
});

test('shouldForward, the rule on its own', () => {
  const kinds = Object.values(BOT_NOTICE_KINDS);
  for (const kind of kinds) assert.equal(shouldForward({ linked: true, flags: { skipWhileUiOpen: true }, kind, uiOpen: true }), true);
  assert.equal(shouldForward({ kind: 'reply' }), false);
  assert.equal(shouldForward({ kind: 'ask', urgent: true }), true, 'forward urgent cards is on by default');
  assert.equal(shouldForward({ kind: 'card', urgent: true }), true);
  assert.equal(shouldForward({ kind: 'ask' }), false);
  assert.equal(shouldForward({ kind: 'ask', flags: { forwardAllAsks: true } }), true);
  assert.equal(shouldForward({ kind: 'card', flags: { forwardAllAsks: true } }), true);
  assert.equal(shouldForward({ kind: 'error' }), false);
  assert.equal(shouldForward({ kind: 'error', flags: { forwardErrors: true } }), true);
  assert.equal(shouldForward({ kind: 'ask', urgent: true, flags: { skipWhileUiOpen: true }, uiOpen: true }), false);
  assert.equal(shouldForward({ kind: 'tool', linked: true }), false, 'an unknown kind never');
});

// ── Buttons ──────────────────────────────────────────────────────────────────

test('a relay_tool ask gets one button per option with a:<id>:<n>; an agent\'s question (a relay_questions row) none', async () => {
  const ctx = twoBots();
  ctx.outbound.ask(ASK(LINKED));
  ctx.outbound.ask(ASK(LINKED, { id: 'ask_fixture02', choices: ['Yes', '', 'Later'] }));
  ctx.outbound.question({ id: 'b3f1c2d4-0000-4000-8000-00000000abcd', conversationId: LINKED, prompt: 'Ship it?', choices: ['Yes', 'Later'], context: { source: 'AskUserQuestion' } });
  await settle(ctx);
  const [ask, gapped, question] = ctx.sends();
  assert.deepEqual(ask.body.reply_markup, { inline_keyboard: [
    [{ text: 'Postgres', callback_data: 'a:ask_fixture01:0' }],
    [{ text: 'SQLite', callback_data: 'a:ask_fixture01:1' }],
  ] });
  assert.deepEqual(gapped.body.reply_markup.inline_keyboard.map(([button]) => button.callback_data), [
    'a:ask_fixture02:0',
    'a:ask_fixture02:2',
  ], 'a blank option has no button; the others keep their numbers');
  assert.equal(question.body.reply_markup, undefined, 'an agent\'s question is answered in OAR');
  assert.equal(question.body.text, 'Night build asks:\n\nShip it?\n\nAnswer it in OAR.');
  assert.equal(ask.body.parse_mode, undefined, 'plain text');
  ctx.botService.stop();
});

// Only a plain ask goes out with its text and buttons (an allowlist): the
// source must be a known question's, and the card clean of any variant,
// bridge kind, person-only mark or form.
const BARE_CARD = `A card waits that only you can answer. ${OPEN_IN_OAR_TEXT}`;
const FORM = { type: 'object', properties: { name: { type: 'string' }, age: { type: 'number' } } };

const OPENS_APP = [
  ['an approval of a call to another relay', { context: { source: 'remote_relay', header: 'Remote relay' } }],
  ['a create_session approval', { context: { source: 'remote_relay', variant: 'create_session' } }],
  ['an agent-right approval', { context: { source: 'remote_relay', variant: 'agent_right' } }],
  ['the loop guard as a question', { context: { source: 'remote_relay', variant: 'loop_guard' } }],
  ['a variant not known here', { context: { source: 'AskUserQuestion', variant: 'restart_relay' } }],
  ['a source not known here', { context: { source: 'some-future-card' } }],
  ['a card without a context', {}],
  ['a Safety check', { context: { source: 'ClaudeSafetyCheck', personOnly: true, kind: 'sensitive-file' } }],
  ['a Claude Cloud permission', { context: { source: 'ClaudeCloudPermission' } }],
  ['a tool permission', { context: { source: 'onPermissionRequest', permissionKind: 'shell' } }],
  ['a Copilot form (elicitation)', { context: { source: 'onElicitationRequest' }, requestSchema: FORM }],
  ['Copilot user input with its own request source', { context: { source: 'custom-input' } }],
  ['an allowed source with a bridge kind', { context: { source: 'AskUserQuestion', kind: 'sensitive-file' } }],
  ['an allowed source marked person-only', { context: { source: 'AskUserQuestion', personOnly: true } }],
  ['an allowed source with a form', { context: { source: 'onUserInputRequest' }, requestedSchema: FORM }],
  ['a stored row with a form', { request: JSON.stringify({ context: { source: 'AskUserQuestion' } }), request_schema: JSON.stringify(FORM) }],
  ['an approval in a stored request envelope', { request: JSON.stringify({ context: { source: 'remote_relay' } }) }],
  ['a loop guard in a stored request envelope', { request: JSON.stringify({ context: { source: 'remote_relay', variant: 'loop_guard' } }) }],
];

for (const [label, shape] of OPENS_APP) {
  test(`${label}: no buttons, none of its text, no title, only "open in OAR"`, async () => {
    const ctx = twoBots();
    ctx.outbound.question({ id: 'q-fixture-approval', conversationId: LINKED, prompt: 'Run rm -rf build?', choices: ['Allow', 'Deny'], ...shape });
    await settle(ctx);
    const [sent] = ctx.sends();
    assert.equal(sent.body.reply_markup, undefined);
    assert.equal(sent.body.text, BARE_CARD);
    assert.doesNotMatch(sent.body.text, /Night build|rm -rf/);
    assert.equal(ctx.messages.find('bot_a', String(CHAT_A), 101).kind, 'card');
    ctx.botService.stop();
  });
}

test('the loop guard (a relay_tool ask that releases a held firing) gets the bare card, urgent or not', async () => {
  const ctx = twoBots();
  ctx.outbound.ask(ASK(LINKED, { prompt: 'Schedule "Nightly sweep" fired 12 times; let it go on?', choices: ['Allow once', 'Stop'], urgency: 'now', context: { variant: 'loop_guard' } }));
  await settle(ctx);
  const sent = ctx.sends();
  assert.equal(sent.length, 2, 'linked bot A, and bot B by its urgent flag');
  for (const { body } of sent) {
    assert.equal(body.reply_markup, undefined);
    assert.equal(body.text, BARE_CARD);
    assert.doesNotMatch(body.text, /Nightly sweep|Night build/);
  }
  const recorded = ctx.messages.find('bot_a', String(CHAT_A), 101) || ctx.messages.find('bot_a', String(CHAT_A), 102);
  assert.equal(recorded.kind, 'card');
  ctx.botService.stop();
});

const PLAIN_ASKS = [
  ['a relay_tool ask', { id: 'ask_fixture01' }],
  ['a relay_tool ask with a context but no source', { id: 'ask_fixture01', context: { header: 'Question' } }],
  ['Claude\'s AskUserQuestion', { context: { source: 'AskUserQuestion' } }],
  ['Copilot\'s user input', { context: { source: 'onUserInputRequest' } }],
  ['Copilot\'s ask tool', { context: { source: 'relay-ask-user-tool' } }],
  ['Cursor\'s ask_user', { context: { source: 'ask_user' } }],
  ['a stored AskUserQuestion row', { request: JSON.stringify({ context: { source: 'AskUserQuestion' } }), request_schema: null }],
];

for (const [label, shape] of PLAIN_ASKS) {
  // Its text goes out; buttons only on a relay_tool ask (plan :37).
  test(`${label} is a plain ask: its text${shape.id ? ' and one button per option' : ', no buttons'}`, async () => {
    const ctx = twoBots();
    const id = shape.id || 'q-fixture-plain';
    ctx.outbound.question({ id, conversationId: LINKED, prompt: 'Which database?', choices: ['Postgres', 'SQLite'], ...shape });
    await settle(ctx);
    const [sent] = ctx.sends();
    if (shape.id) {
      assert.equal(sent.body.text, 'Night build asks:\n\nWhich database?');
      assert.deepEqual(sent.body.reply_markup.inline_keyboard.map(([button]) => button.callback_data), [`a:${id}:0`, `a:${id}:1`]);
    } else {
      assert.equal(sent.body.text, 'Night build asks:\n\nWhich database?\n\nAnswer it in OAR.');
      assert.equal(sent.body.reply_markup, undefined);
    }
    assert.equal(ctx.messages.find('bot_a', String(CHAT_A), 101).kind, 'ask');
    ctx.botService.stop();
  });
}

test('isPlainAskCard: an allowlist of sources on a clean card', () => {
  assert.equal(isPlainAskCard({ id: 'ask_fixture01' }), true);
  assert.equal(isPlainAskCard({ id: 'q-1', context: { source: 'ask_user' } }), true);
  assert.equal(isPlainAskCard({ id: 'ask_fixture01', context: { source: 'remote_relay' } }), false, 'an ask id with an approving source');
  assert.equal(isPlainAskCard({ id: 'ask_fixture01', context: { variant: 'loop_guard' } }), false);
  assert.equal(isPlainAskCard({ id: 'q-1', context: { source: 'AskUserQuestion', kind: ' ' } }), true, 'a blank kind is no kind');
  assert.equal(isPlainAskCard({ id: 'q-1', context: { source: 'AskUserQuestion' }, requestSchema: null, request_schema: 'null' }), true);
  assert.equal(isPlainAskCard({ id: 'q-1', context: { source: 'AskUserQuestion' }, request_schema: '{"type":"object"}' }), false);
  assert.equal(isPlainAskCard({ id: 'q-1', request: '{not json' }), false);
  assert.equal(isPlainAskCard(null), false);
  assert.equal(isPlainAskCard('ask_fixture01'), false);
});

test('callback data stays within 64 bytes: a:<id>:<n> while it fits, m:<n> after', () => {
  assert.equal(TELEGRAM_CALLBACK_DATA_LIMIT, 64);
  const fits = 'x'.repeat(64 - 'a::0'.length);
  assert.equal(askCallbackData(fits, 0), `a:${fits}:0`);
  assert.equal(Buffer.byteLength(askCallbackData(fits, 0)), 64);
  assert.equal(askCallbackData(`${fits}x`, 0), 'm:0', 'one byte more');
  assert.equal(askCallbackData(fits, 10), 'm:10', 'a two-digit option makes it longer');
  // Bytes, not characters: 30 two-byte characters are 60 bytes, 64 with a:…:1;
  // 31 are 66 bytes though only 35 characters.
  assert.equal(askCallbackData('ä'.repeat(30), 1), `a:${'ä'.repeat(30)}:1`);
  assert.equal(Buffer.byteLength(askCallbackData('ä'.repeat(30), 1)), 64);
  assert.equal(askCallbackData('ä'.repeat(31), 1), 'm:1');
  assert.equal(askCallbackData('', 3), 'm:3', 'no id: by the message');
  const keyboard = askKeyboard('y'.repeat(80), ['One', 'Two']);
  assert.deepEqual(keyboard.inline_keyboard.map(([button]) => button.callback_data), ['m:0', 'm:1']);
  for (const [button] of askKeyboard('ask_fixture01', Array.from({ length: 30 }, (_, i) => `Option ${i}`)).inline_keyboard) {
    assert.ok(Buffer.byteLength(button.callback_data) <= 64);
  }
});

test('a long option is cut on its button; the answer is still its number', () => {
  const long = 'An option far longer than any button shows in a Telegram chat window, really';
  const [[button]] = askKeyboard('ask_fixture01', [long]).inline_keyboard;
  assert.equal(Array.from(button.text).length, 60);
  assert.ok(button.text.endsWith('…'));
  assert.equal(button.callback_data, 'a:ask_fixture01:0');
  assert.equal(askKeyboard('ask_fixture01', []), null);
  assert.equal(askKeyboard('ask_fixture01', ['  ', '']), null);
});

test('a question without options asks to be answered in OAR, and an empty reply says so', () => {
  assert.equal(renderNotice('ask', { title: 'T', text: 'Why?' }), 'T asks:\n\nWhy?\n\nAnswer it in OAR.');
  assert.equal(renderNotice('reply', { title: 'T', text: '  ' }), `T\n\n${EMPTY_REPLY_TEXT}`);
  assert.equal(renderNotice('error', { title: '' }), 'A session: the turn failed.');
});

// ── Chunking and the message map ─────────────────────────────────────────────

test('a long reply goes out in 4096-unit pieces, each recorded with its session', async () => {
  const ctx = twoBots();
  const text = `${'a'.repeat(4000)}\n${'b'.repeat(4000)}\n${'c'.repeat(100)}`;
  ctx.outbound.turnComplete({ conversationId: LINKED, text });
  await settle(ctx);
  const pieces = ctx.sends().map((call) => call.body.text);
  assert.equal(pieces.length, 3);
  for (const piece of pieces) assert.ok(piece.length <= TELEGRAM_MESSAGE_LIMIT);
  assert.equal(pieces.join('\n'), `Night build\n\n${text}`);
  for (const messageId of [101, 102, 103]) {
    assert.deepEqual(
      (({ conversationId, askId, kind }) => ({ conversationId, askId, kind }))(ctx.messages.find('bot_a', String(CHAT_A), messageId)),
      { conversationId: LINKED, askId: null, kind: 'reply' },
    );
  }
  ctx.botService.stop();
});

test('a long ask card: the buttons ride on its last piece; every piece maps to the ask', async () => {
  const ctx = twoBots();
  ctx.outbound.ask(ASK(LINKED, { prompt: `${'q'.repeat(4090)} ${'r'.repeat(50)}` }));
  await settle(ctx);
  const sent = ctx.sends();
  assert.ok(sent.length >= 2, 'more than one piece');
  for (const call of sent.slice(0, -1)) assert.equal(call.body.reply_markup, undefined);
  assert.equal(sent.at(-1).body.reply_markup.inline_keyboard.length, 2);
  for (const [i] of sent.entries()) {
    const row = ctx.messages.find('bot_a', String(CHAT_A), 101 + i);
    assert.equal(row.askId, 'ask_fixture01');
    assert.equal(row.kind, 'ask');
  }
  assert.equal(ctx.messages.find('bot_b', String(CHAT_A), 101 + sent.length - 1), null, 'another bot\'s message is not this one');
  ctx.botService.stop();
});

test('the message map keeps 30 days: older rows go as new ones are written', () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  createBotRepository(db).insert({ id: 'bot_a', name: 'A' });
  let clock = Date.parse(AT);
  const messages = createBotMessageRepository(db, { now: () => clock });
  assert.equal(messages.record({ botId: 'bot_a', chatId: '1', messageId: 7, conversationId: LINKED, kind: 'reply' }), true);
  assert.equal(messages.record({ botId: 'bot_a', chatId: '1', messageId: 0, kind: 'reply' }), false, 'no message id');
  assert.equal(messages.record({ botId: 'bot_a', chatId: '1', messageId: 8, kind: 'tool' }), false, 'an unknown kind');
  clock += BOT_MESSAGE_KEEP_MS + 1;
  messages.record({ botId: 'bot_a', chatId: '1', messageId: 9, conversationId: LINKED, kind: 'reply' });
  assert.equal(messages.find('bot_a', '1', 7), null);
  assert.equal(messages.find('bot_a', '1', 9).conversationId, LINKED);
});

// ── The push stays as it is ──────────────────────────────────────────────────

function fakePush() {
  const calls = [];
  const value = { outcome: 'dispatched', sent: 1, failed: 0 };
  const push = {
    calls,
    value,
    notifyQuestion: (question) => { calls.push(['question', question.id]); return Promise.resolve(value); },
    notifyAsk: (ask) => { calls.push(['ask', ask.id]); return Promise.resolve(value); },
    notifyTurnComplete: (turn) => { calls.push(['complete', turn.conversationId]); return Promise.resolve(value); },
    notifyTurnFailed: () => { throw new Error('push broke'); },
    notifyBoard: () => 'board untouched',
  };
  return push;
}

test('the decorated push: the caller gets the original promise and value; the bots get the same notice', async () => {
  const ctx = twoBots();
  const push = fakePush();
  const board = push.notifyBoard;
  decorateBotNotices(push, ctx.outbound);
  decorateBotNotices(push, ctx.outbound);
  const promise = push.notifyAsk(ASK(LINKED));
  assert.ok(promise instanceof Promise);
  assert.equal(await promise, push.value, 'the very value of the push');
  assert.equal(await push.notifyTurnComplete({ conversationId: LINKED, text: 'Done.' }), push.value);
  assert.throws(() => push.notifyTurnFailed({ conversationId: LINKED, text: 'Boom.' }), /push broke/, 'a push\'s own throw is the caller\'s, as before');
  assert.equal(push.notifyBoard, board, 'what the bots do not take is not wrapped');
  await settle(ctx);
  assert.deepEqual(push.calls, [['ask', 'ask_fixture01'], ['complete', LINKED]], 'decorated once: each push ran once');
  assert.deepEqual(ctx.sentTo(), [CHAT_A, CHAT_A, CHAT_A], 'ask, reply and the error, once each');
  ctx.botService.stop();
});

test('a failing Telegram never breaks the push, and never shows the token', async () => {
  const ctx = twoBots();
  ctx.telegram.fail = { ok: false, error_code: 500, description: `internal error at ${BASE}/bot${TOKEN_A.replace(':', '%3A')}/sendMessage (${SECRET_A})` };
  const push = fakePush();
  decorateBotNotices(push, ctx.outbound);
  assert.equal(await push.notifyTurnComplete({ conversationId: LINKED, text: 'Done.' }), push.value);
  await settle(ctx);
  assert.equal(ctx.sends().length, 1);
  assert.ok(ctx.lines.some((line) => line.includes('a notice could not be sent')));
  for (const needle of [TOKEN_A, SECRET_A, '123456%3A', '123456:', SECRET_A.slice(0, 12)]) {
    assert.equal(ctx.lines.join('\n').includes(needle), false, `found ${needle}`);
  }
  assert.equal(ctx.messages.find('bot_a', String(CHAT_A), 101), null, 'nothing recorded for a send that failed');
  // A network that throws, and a bots table that cannot be read, neither.
  ctx.telegram.fail = null;
  ctx.telegram.hold = Promise.reject(new TypeError(`fetch failed: ${BASE}/bot${TOKEN_A}/sendMessage`));
  ctx.telegram.hold.catch(() => {});
  assert.equal(await push.notifyTurnComplete({ conversationId: LINKED, text: 'Done.' }), push.value);
  await settle(ctx);
  assert.equal(ctx.lines.join('\n').includes(SECRET_A), false);
  ctx.repository.list = () => { throw new Error('database is locked'); };
  assert.equal(await push.notifyAsk(ASK(LINKED)), push.value);
  ctx.botService.stop();
});

test('a Telegram send that hangs does not delay the push', async () => {
  const ctx = twoBots();
  const gate = deferred();
  ctx.telegram.hold = gate.promise;
  const push = fakePush();
  decorateBotNotices(push, ctx.outbound);
  let settledPush = false;
  const pushed = push.notifyTurnComplete({ conversationId: LINKED, text: 'Done.' }).then((value) => { settledPush = true; return value; });
  assert.equal(await pushed, push.value);
  assert.equal(settledPush, true);
  assert.equal(ctx.sends().length, 1, 'the send started and still waits');
  gate.resolve();
  await settle(ctx);
  ctx.botService.stop();
});

test('one bot\'s notices go out in order: the next waits for the one before', async () => {
  const ctx = twoBots();
  const gate = deferred();
  ctx.telegram.hold = gate.promise;
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'first' });
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'second' });
  ctx.outbound.turnFailed({ conversationId: LINKED, text: 'third' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.sends().length, 1, 'the second waits for the first');
  ctx.telegram.hold = null;
  gate.resolve();
  await settle(ctx);
  assert.deepEqual(ctx.sends().map((call) => call.body.text.split('\n').pop()), ['first', 'second', 'third']);
  ctx.botService.stop();
});

test('a failed send does not hold up the next one of the same bot', async () => {
  const ctx = twoBots();
  ctx.telegram.fail = (body) => (body.text.endsWith('first') ? { ok: false, error_code: 400, description: 'Bad Request' } : null);
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'first' });
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'second' });
  await settle(ctx);
  assert.equal(ctx.sends().length, 2);
  assert.equal(ctx.messages.find('bot_a', String(CHAT_A), 101).conversationId, LINKED, 'the second went out and is recorded');
  ctx.botService.stop();
});

test('stop aborts a notice still on its way', async () => {
  const ctx = twoBots();
  ctx.telegram.hold = new Promise(() => {});
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Done.' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.sends().length, 1);
  ctx.botService.stop();
  assert.equal(ctx.sends()[0].signal.aborted, true);
  await settle(ctx);
  assert.ok(ctx.lines.some((line) => line.includes('(aborted)')));
});
test('the wiring decorates the push it is given, in place, and its bots send through the real path', async () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build', ?, ?)`).run(LINKED, AT, AT);
  const tokens = new Map([['bot_a', TOKEN_A]]);
  const secrets = { botToken: (id) => tokens.get(id) || '', setBotToken: (id, token) => tokens.set(id, token), deleteBotToken: (id) => tokens.delete(id), botTokenIds: () => [...tokens.keys()] };
  const telegram = fakeTelegram();
  const noop = () => {};
  const app = new Proxy({}, { get: () => noop });
  const push = fakePush();
  const before = push.notifyTurnComplete;
  let uiChecks = 0;
  const wired = wireTelegramBots(app, {
    auth: noop, db, ownerSecretStore: secrets, push,
    hasActiveDevice: () => { uiChecks += 1; return false; },
    logger: { log() {}, warn() {} },
    fetchImpl: telegram.fetchImpl,
  });
  assert.notEqual(push.notifyTurnComplete, before, 'the same object, its notify* wrapped');
  createBotRepository(db).insert({ id: 'bot_a', name: 'A' });
  createBotRepository(db).setChatId('bot_a', String(CHAT_A));
  createBotRepository(db).setFlags('bot_a', { skipWhileUiOpen: true });
  db.prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES ('bot_a', ?, 1, ?)`).run(LINKED, AT);
  wired.start();
  assert.equal(await push.notifyTurnComplete({ conversationId: LINKED, text: 'Done.' }), push.value);
  push.notifyAsk({ id: 'ask_fixture09', conversationId: 'conv-fixture-none', prompt: 'Now?', choices: [], urgency: 'now' });
  await wired.outbound.settled();
  const sent = telegram.calls.filter((call) => call.method === 'sendMessage');
  assert.deepEqual(sent.map((call) => call.body.text), ['Night build\n\nDone.', 'Urgent · A session asks:\n\nNow?\n\nAnswer it in OAR.']);
  assert.ok(uiChecks >= 1, 'the push\'s own UI state is asked');
  assert.equal(createBotMessageRepository(db).find('bot_a', String(CHAT_A), 101).conversationId, LINKED);
  wired.dispose();
});
// ── Markdown in replies and errors ───────────────────────────────────────────

const spans = (body) => (body.entities || []).map((e) => [e.type, body.text.slice(e.offset, e.offset + e.length)]);

test('a final reply and an error go out with Telegram formatting; the title stays plain', async () => {
  const ctx = twoBots();
  ctx.outbound.turnComplete({ conversationId: LINKED, text: '## Result\n\nAll **green**, see `npm test`.\n\n| a | b |\n|---|---|\n| 1 | 2 |' });
  ctx.outbound.turnFailed({ conversationId: LINKED, text: 'The worker died: *out of memory*.' });
  await settle(ctx);
  const [reply, error] = ctx.sends();
  assert.equal(reply.body.text, 'Night build\n\nResult\n\nAll green, see npm test.\n\na · b\n1 · 2');
  assert.deepEqual(spans(reply.body), [['bold', 'Result'], ['bold', 'green'], ['code', 'npm test']]);
  assert.equal(reply.body.parse_mode, undefined, 'entities only, no parse_mode');
  assert.equal(error.body.text, 'Night build: the turn failed.\n\nThe worker died: out of memory.');
  assert.deepEqual(spans(error.body), [['italic', 'out of memory']]);
});

test('card texts and buttons stay as they are: no entities, the Markdown as written', async () => {
  const ctx = twoBots();
  ctx.outbound.ask(ASK(LINKED, { prompt: 'Use **Postgres**?' }));
  await settle(ctx);
  const [card] = ctx.sends();
  assert.equal(card.body.text, 'Night build asks:\n\nUse **Postgres**?');
  assert.equal(card.body.entities, undefined);
  assert.equal(card.body.reply_markup.inline_keyboard.length, 2);
});

test('a reply Telegram refuses formatted (400) goes again as the same text, plain; nothing is lost', async () => {
  const ctx = twoBots();
  ctx.telegram.fail = (body) => (body.entities ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities" } : null);
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Done: **all** pass.' });
  await settle(ctx);
  const sends = ctx.sends();
  assert.equal(sends.length, 2);
  assert.ok(sends[0].body.entities?.length);
  assert.equal(sends[1].body.entities, undefined);
  assert.equal(sends[1].body.text, 'Night build\n\nDone: all pass.', 'the marks removed');
  assert.equal(ctx.messages.find('bot_a', String(CHAT_A), 101).conversationId, LINKED, 'the plain send is recorded');
});

test('another refusal is not retried plain: a blocked bot (403) sends once', async () => {
  const ctx = twoBots();
  ctx.telegram.fail = { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' };
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'Done: **all** pass.' });
  await settle(ctx);
  assert.equal(ctx.sends().length, 1);
});

test('a long formatted reply is split at the limit without cutting an entity', async () => {
  const ctx = twoBots();
  const words = 'lorem ipsum dolor sit amet '.repeat(140).trim();
  const code = Array.from({ length: 40 }, (_, n) => `line ${n} of the block`).join('\n');
  ctx.outbound.turnComplete({ conversationId: LINKED, text: `${words}\n\n**${'bold part '.repeat(30).trim()}**\n\n\`\`\`\n${code}\n\`\`\`` });
  await settle(ctx);
  const sends = ctx.sends();
  assert.ok(sends.length >= 2);
  const all = sends.flatMap((call) => spans(call.body));
  for (const call of sends) {
    assert.ok(call.body.text.length <= TELEGRAM_MESSAGE_LIMIT);
    for (const e of call.body.entities || []) assert.ok(e.offset >= 0 && e.offset + e.length <= call.body.text.length);
  }
  assert.deepEqual(all.filter(([type]) => type === 'bold'), [['bold', 'bold part '.repeat(30).trim()]], 'the bold run whole, in one piece');
  assert.deepEqual(all.filter(([type]) => type === 'pre'), [['pre', code]], 'the code block whole, in one piece');
});

test('a reply refused formatted keeps its link targets in the plain resend', async () => {
  const ctx = twoBots();
  ctx.telegram.fail = (body) => (body.entities ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities" } : null);
  ctx.outbound.turnComplete({ conversationId: LINKED, text: 'See [the report](https://example.com/report/42).' });
  await settle(ctx);
  const sends = ctx.sends();
  assert.equal(sends.length, 2);
  assert.equal(sends[1].body.text, 'Night build\n\nSee the report (https://example.com/report/42).');
});

test('Markdown that cannot be converted goes out plain, as written: the reply is never lost', async () => {
  const ctx = twoBots();
  const deep = `${'['.repeat(10000)}a${']'.repeat(10000)}`;
  const long = '**a _b ~~c `d [e '.repeat(3500);
  const started = Date.now();
  ctx.outbound.turnComplete({ conversationId: LINKED, text: deep });
  ctx.outbound.turnComplete({ conversationId: LINKED, text: long });
  assert.ok(Date.now() - started < 3000, `bounded: ${Date.now() - started} ms`);
  await settle(ctx);
  const sends = ctx.sends();
  assert.ok(sends.length >= 2);
  for (const call of sends) assert.equal(call.body.entities, undefined);
  const all = sends.map((call) => call.body.text).join('\n');
  assert.ok(all.startsWith('Night build\n') && all.includes(`${'['.repeat(4000)}`), 'the brackets as written');
  assert.ok(sends.some((call) => call.body.text.includes('**a _b ~~c `d [e')), 'the marks as written');
});
