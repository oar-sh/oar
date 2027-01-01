import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotMessageRepository } from '../repositories/bot-message-repository.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createBotInbound } from './telegram-bot-inbound.mjs';
import { BOT_NOTIFY_CODES, NOTIFY_PER_HOUR, createBotNotify, createBotReplyMarks } from './telegram-bot-notify.mjs';
import { BOT_NOTICE_KINDS, createBotOutbound, shouldForward } from './telegram-bot-outbound.mjs';
import { createTelegramBotService } from './telegram-bot-service.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';

// Link mode 'agent' and relay_tool notify. Every Telegram call goes to a
// fake fetch; the tokens are fake.
const TOKEN_A = '123456:TEST-not-a-real-token';
const TOKEN_B = '654321:TEST-not-a-real-token-two';
const BASE = 'https://telegram.test';
const CHAT_A = 4242;
const CHAT_B = 5353;
const LINKED = 'conv-fixture-linked';
const OTHER = 'conv-fixture-other';
const AT = '2026-12-12T00:00:00.000Z';

function fakeTelegram() {
  const calls = [];
  let next = 100;
  const fake = { calls, fail: null };
  fake.fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    // fail: true refuses every send; a function refuses the bodies it returns a refusal for.
    const failure = typeof fake.fail === 'function' ? fake.fail(body) : (fake.fail ? { ok: false, error_code: 400, description: 'Bad Request: chat not found' } : null);
    if (failure) return { ok: false, status: failure.error_code, text: async () => JSON.stringify(failure) };
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: (next += 1), chat: { id: body.chat_id }, text: body.text } }) };
  };
  return fake;
}

function setup({ hasActiveDevice = () => false, now = () => Date.now() } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, created_at, updated_at) VALUES (?, 'Night build', ?, ?, ?), (?, 'Cache layer', ?, ?, ?)`).run(LINKED, LINKED, AT, AT, OTHER, OTHER, AT, AT);
  const repository = createBotRepository(db);
  const tokens = new Map();
  const secrets = { botToken: (id) => tokens.get(id) || '', setBotToken: (id, token) => tokens.set(id, token), deleteBotToken: (id) => tokens.delete(id), botTokenIds: () => [...tokens.keys()] };
  const telegram = fakeTelegram();
  const logger = { log() {}, warn() {} };
  const botService = createTelegramBotService({ repository, secrets, fetchImpl: telegram.fetchImpl, baseUrl: BASE, logger, setTimer: () => ({}), clearTimer: () => {} });
  const messages = createBotMessageRepository(db);
  const replyMarks = createBotReplyMarks();
  const outbound = createBotOutbound({ db, repository, botService, messages, hasActiveDevice, replyMarks, logger });
  const notify = createBotNotify({ db, repository, botService, messages, replyMarks, now, logger });
  const addBot = (id, token, chatId, flags = null) => {
    repository.insert({ id, name: id, username: `${id}_test_bot` });
    tokens.set(id, token);
    if (chatId !== null) repository.setChatId(id, String(chatId));
    if (flags) repository.setFlags(id, flags);
  };
  // A bot's first link is its default.
  const link = (botId, conversationId, mode = 'all') => db
    .prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at, mode) VALUES (?, ?, NOT EXISTS (SELECT 1 FROM bot_session_links WHERE bot_id = ?), ?, ?)`)
    .run(botId, conversationId, botId, AT, mode);
  // A user message: from Telegram (via), an agent's, or a relay event's row.
  const message = (id, { via = null, kind = null } = {}) => db
    .prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp, kind, via) VALUES (?, ?, 'user', 'hi', ?, ?, ?)`)
    .run(id, LINKED, AT, kind, via);
  const running = (id) => db
    .prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp, processing_at) VALUES (?, ?, 'hi', 'processing', ?, ?)`)
    .run(id, LINKED, AT, AT);
  // Production order (messages-worker-output-routes.mjs): a turn's rows, a
  // user message and a queue row each, at a time; at its end setDone marks
  // the row it ends on done and clears processing_at, the reply is stored,
  // and only then notifyTurnComplete runs with the reply's id.
  const row = (id, { via = null, kind = null, status = 'processing', at = AT, processingAt = null } = {}) => {
    db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp, kind, via) VALUES (?, ?, 'user', 'hi', ?, ?, ?)`).run(id, LINKED, at, kind, via);
    db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp, processing_at) VALUES (?, ?, 'hi', ?, ?, ?)`).run(id, LINKED, status, at, processingAt);
  };
  const reply = (id, at, kind = null) => db
    .prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp, kind) VALUES (?, ?, 'assistant', 'answer', ?, ?)`)
    .run(id, LINKED, at, kind);
  const finish = (sourceMessageId, { at, text = 'Answer.', steersDone = [] } = {}) => {
    for (const id of [sourceMessageId, ...steersDone]) db.prepare(`UPDATE queue SET status = 'done', processing_at = NULL WHERE id = ?`).run(id);
    reply(`r-${sourceMessageId}`, at);
    return outbound.turnComplete({ conversationId: LINKED, messageId: `r-${sourceMessageId}`, sourceMessageId, text });
  };
  const sends = () => telegram.calls.filter((call) => call.method === 'sendMessage');
  const sentTo = () => sends().map((call) => Number(call.body.chat_id));
  const settle = () => outbound.settled();
  botService.start();
  return { db, repository, botService, messages, outbound, notify, telegram, addBot, link, message, running, row, reply, finish, sends, sentTo, settle };
}

const ASK = (extra = {}) => ({ id: 'ask_fixture01', conversationId: LINKED, prompt: 'Which database?', choices: ['Postgres', 'SQLite'], urgency: 'normal', ...extra });
const CARD = (extra = {}) => ({ id: 'q-fixture-1', conversationId: LINKED, prompt: 'Allow?', context: { variant: 'approval' }, ...extra });

// ── The mode matrix (shouldForward) ─────────────────────────────────────────

test('the mode matrix: all × agent, Telegram-started × other turn, reply / error / urgent card / normal card', () => {
  const kinds = [
    ['reply', { kind: BOT_NOTICE_KINDS.reply }],
    ['error', { kind: BOT_NOTICE_KINDS.error }],
    ['urgent ask', { kind: BOT_NOTICE_KINDS.ask, urgent: true }],
    ['normal ask', { kind: BOT_NOTICE_KINDS.ask }],
    ['urgent card', { kind: BOT_NOTICE_KINDS.card, urgent: true }],
    ['normal card', { kind: BOT_NOTICE_KINDS.card }],
  ];
  const offFlags = { forwardUrgent: false, forwardAllAsks: false, forwardErrors: false };
  const expected = {
    // Mode all: everything, as before, whoever started the turn.
    'all/telegram': [true, true, true, true, true, true],
    'all/other': [true, true, true, true, true, true],
    // Mode agent with every flag off: the Telegram turn's reply and error, urgent cards.
    'agent/telegram': [true, true, true, false, true, false],
    'agent/other': [false, false, true, false, true, false],
  };
  for (const mode of ['all', 'agent']) {
    for (const started of ['telegram', 'other']) {
      const got = kinds.map(([, notice]) => shouldForward({ linked: true, mode, fromTelegram: started === 'telegram', flags: offFlags, ...notice }));
      assert.deepEqual(got, expected[`${mode}/${started}`], `${mode}/${started}`);
    }
  }
  // Mode agent by the flags: errors by "forward errors", normal cards by "forward all ask cards".
  const onFlags = { forwardUrgent: false, forwardAllAsks: true, forwardErrors: true };
  assert.deepEqual(kinds.map(([, notice]) => shouldForward({ linked: true, mode: 'agent', flags: onFlags, ...notice })), [false, true, true, true, true, true]);
  // A marked turn's reply goes in mode agent; an unlinked bot never takes a reply.
  assert.equal(shouldForward({ linked: true, mode: 'agent', marked: true, kind: BOT_NOTICE_KINDS.reply }), true);
  assert.equal(shouldForward({ linked: false, marked: true, fromTelegram: true, kind: BOT_NOTICE_KINDS.reply }), false);
});

// ── The mode matrix through the outbound ────────────────────────────────────

test('mode agent: a Telegram-started turn sends its reply and its error; another turn sends neither', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A, { forwardUrgent: false, forwardAllAsks: false, forwardErrors: false });
  ctx.link('bot_a', LINKED, 'agent');
  ctx.message('m-tg', { via: 'telegram' });
  ctx.message('m-web');
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-tg', text: 'Done from Telegram.' });
  ctx.outbound.turnFailed({ conversationId: LINKED, sourceMessageId: 'm-tg', text: 'Boom.' });
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Done in OAR.' });
  ctx.outbound.turnFailed({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Boom in OAR.' });
  await ctx.settle();
  assert.deepEqual(ctx.sends().map((call) => call.body.text), ['Night build\n\nDone from Telegram.', `${tEn('telegram.notice.turnFailed', { title: 'Night build' })}\n\nBoom.`]);
  ctx.botService.stop();
});

test('mode agent: urgent cards always go; normal ask and bare cards by "forward all ask cards"; errors by "forward errors"', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A, { forwardUrgent: false, forwardAllAsks: false, forwardErrors: false });
  ctx.link('bot_a', LINKED, 'agent');
  ctx.message('m-web');
  ctx.outbound.ask(ASK({ urgency: 'now' }));
  ctx.outbound.ask(ASK());
  ctx.outbound.question(CARD());
  ctx.outbound.turnFailed({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Boom.' });
  await ctx.settle();
  assert.equal(ctx.sends().length, 1);
  assert.match(ctx.sends()[0].body.text, new RegExp(`^${escapeRe(tEn('telegram.notice.urgent', { title: tEn('telegram.notice.asks', { title: 'Night build' }) }))}`));

  ctx.telegram.calls.length = 0;
  ctx.repository.setFlags('bot_a', { forwardUrgent: false, forwardAllAsks: true, forwardErrors: true });
  ctx.outbound.ask(ASK());
  ctx.outbound.question(CARD());
  ctx.outbound.turnFailed({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Boom.' });
  await ctx.settle();
  assert.equal(ctx.sends().length, 3);
  ctx.botService.stop();
});

test('mode all stays as before: every reply, card and error of the session, its flags aside', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A, { forwardUrgent: false, forwardAllAsks: false, forwardErrors: false });
  ctx.link('bot_a', LINKED, 'all');
  ctx.message('m-web');
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Done.' });
  ctx.outbound.ask(ASK());
  ctx.outbound.question(CARD());
  ctx.outbound.turnFailed({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Boom.' });
  await ctx.settle();
  assert.deepEqual(ctx.sentTo(), [CHAT_A, CHAT_A, CHAT_A, CHAT_A]);
  ctx.botService.stop();
});

// ── notify ──────────────────────────────────────────────────────────────────

test('notify: one plain message through each linked bot, either mode; kept with the session; urgent marked', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.addBot('bot_b', TOKEN_B, CHAT_B);
  ctx.link('bot_a', LINKED, 'agent');
  ctx.link('bot_b', LINKED, 'all');
  assert.equal(ctx.notify.offered(), true);
  const answer = await ctx.notify.call({ conversationId: LINKED, args: { text: '  The deploy is stuck.  ' } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.sent, ['bot_a', 'bot_b']);
  assert.deepEqual(ctx.sentTo(), [CHAT_A, CHAT_B]);
  assert.equal(ctx.sends()[0].body.text, 'Night build\n\nThe deploy is stuck.');
  const kept = ctx.messages.find('bot_a', String(CHAT_A), 101);
  assert.deepEqual({ conversationId: kept.conversationId, kind: kept.kind, askId: kept.askId }, { conversationId: LINKED, kind: 'reply', askId: null });
  await ctx.notify.call({ conversationId: LINKED, args: { text: 'Now!', urgency: 'now' } });
  assert.equal(ctx.sends().at(-1).body.text, `${tEn('telegram.notify.urgent', { title: 'Night build' })}\n\nNow!`);
  ctx.botService.stop();
});

test('notify: the refusals, each with its code; another session\'s bot is never used', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.addBot('bot_b', TOKEN_B, null);
  const call = (args, conversationId = LINKED) => ctx.notify.call({ conversationId, args });

  // No link at all, and a link only to a bot without a chat.
  assert.equal((await call({ text: 'hi' })).body.code, BOT_NOTIFY_CODES.noBotLinked);
  ctx.link('bot_b', LINKED);
  assert.equal((await call({ text: 'hi' })).body.code, BOT_NOTIFY_CODES.noBotLinked);
  // Bot A is linked to the other session only: not this session's way out.
  ctx.link('bot_a', OTHER);
  assert.equal((await call({ text: 'hi' })).body.code, BOT_NOTIFY_CODES.noBotLinked);
  assert.equal(ctx.sends().length, 0);

  ctx.link('bot_a', LINKED);
  // Empty, too long, a wrong relay or a session named: invalid input.
  assert.equal((await call({ text: '   ' })).status, 400);
  assert.equal((await call({ text: 'x'.repeat(4097) })).status, 400);
  assert.equal((await call({ text: 'x'.repeat(4096) })).status, 200);
  assert.equal((await call({ text: 'hi', relay: 'elsewhere' })).status, 400);
  assert.equal((await call({ text: 'hi', session: OTHER })).status, 400);
  assert.equal((await call({ text: 'hi', urgency: 'loud' })).status, 400);
  // forward_reply outside a turn.
  assert.equal((await call({ forward_reply: true })).body.code, BOT_NOTIFY_CODES.noRunningTurn);
  // Telegram refuses: BOT_SEND_FAILED.
  ctx.telegram.fail = true;
  assert.equal((await call({ text: 'hi' })).body.code, BOT_NOTIFY_CODES.sendFailed);
  ctx.telegram.fail = false;
  // Archived.
  ctx.db.prepare('UPDATE conversations SET archived = 1 WHERE id = ?').run(LINKED);
  assert.equal((await call({ text: 'hi' })).body.code, BOT_NOTIFY_CODES.sessionArchived);
  ctx.botService.stop();
});

test('notify: at most 10 texts per session in an hour, then NOTIFY_RATE_LIMITED; an hour later again', async () => {
  let clock = Date.parse(AT);
  const ctx = setup({ now: () => clock });
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED);
  for (let i = 0; i < NOTIFY_PER_HOUR; i += 1) assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: `n${i}` } })).status, 200);
  const refused = await ctx.notify.call({ conversationId: LINKED, args: { text: 'one more' } });
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, BOT_NOTIFY_CODES.rateLimited);
  assert.equal(ctx.sends().length, NOTIFY_PER_HOUR);
  clock += 60 * 60_000;
  assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: 'later' } })).status, 200);
  ctx.botService.stop();
});

test('notify: a reply in Telegram to its message goes back to that session as a prompt', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED, 'agent');
  await ctx.notify.call({ conversationId: LINKED, args: { text: 'Shall I go on?' } });
  const sentId = 101;
  const requests = [];
  const inbound = createBotInbound({ db: ctx.db, messages: ctx.messages, loopback: { request: async (...args) => { requests.push(args); return { ok: true }; } }, logger: { warn() {} } });
  const api = { sendText: async () => [{ message_id: 900 }] };
  await inbound.handleUpdate({
    bot: ctx.repository.get('bot_a'),
    api,
    update: { update_id: 7, message: { message_id: 300, chat: { id: CHAT_A, type: 'private' }, text: 'Yes, go on.', reply_to_message: { message_id: sentId } } },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0][2], '/api/message');
  assert.equal(requests[0][3].body.conversationId, LINKED);
  assert.equal(requests[0][3].body.text, 'Yes, go on.');
  ctx.botService.stop();
});

// ── notify forward_reply ────────────────────────────────────────────────────

test('forward_reply in mode agent: the marked turn\'s final reply goes once; the next turn does not', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED, 'agent');
  ctx.message('m-web');
  ctx.running('m-web');
  const answer = await ctx.notify.call({ conversationId: LINKED, args: { forward_reply: true } });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.forwardReply, true);
  assert.equal(ctx.sends().length, 0, 'no text, nothing sent now');
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'The result.' });
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Again.' });
  await ctx.settle();
  assert.deepEqual(ctx.sends().map((call) => call.body.text), ['Night build\n\nThe result.'], 'at most once per turn');
  ctx.botService.stop();
});

test('forward_reply with text: the text goes now, the final reply at the end', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED, 'agent');
  ctx.message('m-web');
  ctx.running('m-web');
  const answer = await ctx.notify.call({ conversationId: LINKED, args: { text: 'Working on it.', forward_reply: true } });
  assert.deepEqual([answer.status, answer.body.forwardReply, answer.body.sent], [200, true, ['bot_a']]);
  assert.deepEqual(ctx.sends().map((call) => call.body.text), ['Night build\n\nWorking on it.']);
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Finished.' });
  await ctx.settle();
  assert.deepEqual(ctx.sends().map((call) => call.body.text), ['Night build\n\nWorking on it.', 'Night build\n\nFinished.']);
  ctx.botService.stop();
});

test('forward_reply: an error keeps the error rule; the mark goes with the failed turn', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A, { forwardErrors: false });
  ctx.link('bot_a', LINKED, 'agent');
  ctx.message('m-web');
  ctx.running('m-web');
  await ctx.notify.call({ conversationId: LINKED, args: { forward_reply: true } });
  ctx.outbound.turnFailed({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Boom.' });
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Retried.' });
  await ctx.settle();
  assert.equal(ctx.sends().length, 0, 'the error by the flag (off); the mark is gone with it');
  ctx.botService.stop();
});

test('forward_reply in mode all changes nothing: the reply goes once, as without it', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED, 'all');
  ctx.message('m-web');
  ctx.running('m-web');
  assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { forward_reply: true } })).status, 200);
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-web', text: 'Done.' });
  await ctx.settle();
  assert.deepEqual(ctx.sentTo(), [CHAT_A]);
  ctx.botService.stop();
});

test('mode agent: a turn an agent or a relay event started sends its reply only when it is marked', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED, 'agent');
  ctx.message('m-agent');
  ctx.message('m-event', { kind: 'relay-event' });
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-agent', text: 'Agent turn, unmarked.' });
  ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: 'm-event', text: 'Event turn, unmarked.' });
  await ctx.settle();
  assert.equal(ctx.sends().length, 0);

  for (const id of ['m-agent', 'm-event']) {
    ctx.db.prepare(`DELETE FROM queue`).run();
    ctx.running(id);
    assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { forward_reply: true } })).status, 200);
    ctx.outbound.turnComplete({ conversationId: LINKED, sourceMessageId: id, text: `${id} marked.` });
  }
  await ctx.settle();
  assert.deepEqual(ctx.sends().map((call) => call.body.text), ['Night build\n\nm-agent marked.', 'Night build\n\nm-event marked.']);
  ctx.botService.stop();
});

test('notify is offered only while a bot has a linked chat', () => {
  const ctx = setup();
  assert.equal(ctx.notify.offered(), false);
  ctx.addBot('bot_a', TOKEN_A, null);
  assert.equal(ctx.notify.offered(), false, 'a bot without a chat is not set up');
  ctx.repository.setChatId('bot_a', String(CHAT_A));
  assert.equal(ctx.notify.offered(), true);
  ctx.botService.stop();
});

// ── A Telegram prompt that joined the turn (turn membership) ────────────────

const T = (minute, second = 0) => `2026-12-12T00:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`;

// The previous turn ended at T(1) (its reply); the turn under test starts on m-turn at T(2).
function turnFixture({ mode = 'agent', kind = null } = {}) {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED, mode);
  ctx.reply('r-before', T(1));
  ctx.row('m-turn', { kind, at: T(2), processingAt: T(2) });
  return ctx;
}

test('mode agent: a Telegram prompt steered into a web, agent or relay-event turn: that turn\'s final reply goes once (probe A)', async () => {
  for (const kind of [null, 'relay-event']) {
    const ctx = turnFixture({ kind });
    ctx.row('m-tg', { via: 'telegram', at: T(3) });
    ctx.finish('m-turn', { at: T(4), text: 'Both answered.', steersDone: ['m-tg'] });
    await ctx.settle();
    assert.deepEqual(ctx.sends().map((call) => call.body.text), ['Night build\n\nBoth answered.'], String(kind));
    ctx.botService.stop();
  }
});

test('mode agent: the turn ends on a later steer (the Claude worker\'s source moves): the Telegram prompt still counts (probe B)', async () => {
  const ctx = turnFixture();
  ctx.row('m-tg', { via: 'telegram', at: T(3) });
  ctx.row('m-web2', { at: T(3, 30) });
  // The turn ends on the last steered row; the earlier rows were settled before.
  ctx.finish('m-web2', { at: T(4), text: 'All three answered.', steersDone: ['m-turn', 'm-tg'] });
  await ctx.settle();
  assert.deepEqual(ctx.sends().map((call) => call.body.text), ['Night build\n\nAll three answered.']);
  ctx.botService.stop();
});

test('mode agent: a failed or parked Telegram row never joined the turn (probes C, C2); a pending one waits for its own', async () => {
  for (const status of ['failed', 'parked', 'pending']) {
    const ctx = turnFixture();
    ctx.row('m-tg', { via: 'telegram', at: T(3), status });
    ctx.finish('m-turn', { at: T(4) });
    await ctx.settle();
    assert.equal(ctx.sends().length, 0, status);
    ctx.botService.stop();
  }
});

test('mode agent: the turn\'s bound is the previous turn\'s end, inclusive; a Telegram prompt of an earlier turn does not count', async () => {
  // Queued at the very time the previous turn ended: it belongs to this turn (>=, not >).
  const edge = turnFixture();
  edge.row('m-tg', { via: 'telegram', at: T(1), status: 'done' });
  edge.finish('m-turn', { at: T(4) });
  await edge.settle();
  assert.equal(edge.sends().length, 1, 'a row at the bound counts');
  edge.botService.stop();

  // One from before the previous reply was that turn's, not this one's.
  const earlier = turnFixture();
  earlier.row('m-tg-old', { via: 'telegram', at: T(0, 30), status: 'done' });
  earlier.finish('m-turn', { at: T(4) });
  await earlier.settle();
  assert.equal(earlier.sends().length, 0);
  earlier.botService.stop();

  // A settle stub of a steer is no turn's end: the bound stays at T(1).
  const stub = turnFixture();
  stub.row('m-tg', { via: 'telegram', at: T(3) });
  stub.reply('r-fold', T(3, 10), 'folded');
  stub.finish('m-turn', { at: T(4), steersDone: ['m-tg'] });
  await stub.settle();
  assert.equal(stub.sends().length, 1);
  stub.botService.stop();
});

test('the turn ends seen here bound the next turn: after a Telegram turn, a web turn sends nothing', async () => {
  const ctx = turnFixture();
  ctx.db.prepare(`UPDATE messages SET via = 'telegram' WHERE id = 'm-turn'`).run();
  ctx.finish('m-turn', { at: T(4) });
  ctx.row('m-web', { at: T(5), processingAt: T(5) });
  ctx.finish('m-web', { at: T(6) });
  await ctx.settle();
  assert.equal(ctx.sends().length, 1, 'the Telegram turn\'s reply only');
  ctx.botService.stop();
});

test('a web prompt steered into a Telegram turn changes nothing: one reply', async () => {
  const ctx = turnFixture();
  ctx.db.prepare(`UPDATE messages SET via = 'telegram' WHERE id = 'm-turn'`).run();
  ctx.row('m-web', { at: T(3) });
  ctx.finish('m-turn', { at: T(4), steersDone: ['m-web'] });
  await ctx.settle();
  assert.deepEqual(ctx.sentTo(), [CHAT_A]);
  ctx.botService.stop();
});

test('forward_reply survives later steers: the turn that ends on a later row still sends once (probe F)', async () => {
  const ctx = turnFixture();
  assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { forward_reply: true } })).status, 200);
  ctx.row('m-web2', { at: T(3) });
  ctx.finish('m-web2', { at: T(4), steersDone: ['m-turn'] });
  await ctx.settle();
  assert.equal(ctx.sends().length, 1);
  ctx.botService.stop();
});

test('steered from Telegram and marked by forward_reply: still one reply', async () => {
  const ctx = turnFixture();
  assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { forward_reply: true } })).status, 200);
  ctx.row('m-tg', { via: 'telegram', at: T(3) });
  ctx.finish('m-turn', { at: T(4), steersDone: ['m-tg'] });
  await ctx.settle();
  assert.deepEqual(ctx.sentTo(), [CHAT_A]);
  ctx.botService.stop();
});

test('mode all is unchanged: a relay event\'s turn with a Telegram prompt steered in sends nothing, a web turn its reply once', async () => {
  const ctx = turnFixture({ mode: 'all', kind: 'relay-event' });
  ctx.row('m-tg', { via: 'telegram', at: T(3) });
  ctx.finish('m-turn', { at: T(4), steersDone: ['m-tg'] });
  await ctx.settle();
  assert.equal(ctx.sends().length, 0);
  ctx.row('m-web', { at: T(5), processingAt: T(5) });
  ctx.finish('m-web', { at: T(6) });
  await ctx.settle();
  assert.deepEqual(ctx.sentTo(), [CHAT_A]);
  ctx.botService.stop();
});

// ── notify: the rate limit per session, a failed send ───────────────────────

test('notify: the rate limit is per session', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.addBot('bot_b', TOKEN_B, CHAT_B);
  ctx.link('bot_a', LINKED);
  ctx.link('bot_b', OTHER);
  for (let i = 0; i < NOTIFY_PER_HOUR; i += 1) assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: `n${i}` } })).status, 200);
  assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: 'more' } })).status, 429);
  assert.equal((await ctx.notify.call({ conversationId: OTHER, args: { text: 'other session' } })).status, 200, 'the other session has its own hour');
  ctx.botService.stop();
});

test('notify: a failed send uses no slot of the hour', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED);
  ctx.telegram.fail = true;
  for (let i = 0; i < NOTIFY_PER_HOUR + 2; i += 1) assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: `n${i}` } })).body.code, BOT_NOTIFY_CODES.sendFailed);
  ctx.telegram.fail = false;
  for (let i = 0; i < NOTIFY_PER_HOUR; i += 1) assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: `ok${i}` } })).status, 200);
  assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: 'more' } })).status, 429);
  ctx.botService.stop();
});

test('notify: Markdown goes as Telegram formatting after the plain heading; refused formatted, it goes again plain with "label (url)"', async () => {
  const ctx = setup();
  ctx.addBot('bot_a', TOKEN_A, CHAT_A);
  ctx.link('bot_a', LINKED);
  assert.equal((await ctx.notify.call({ conversationId: LINKED, args: { text: 'The **build** is red, see [the log](https://example.com/log).' } })).status, 200);
  const [sent] = ctx.sends();
  assert.equal(sent.body.text, 'Night build\n\nThe build is red, see the log.');
  const spans = (sent.body.entities || []).map((entity) => [entity.type, sent.body.text.slice(entity.offset, entity.offset + entity.length), entity.url || '']);
  assert.deepEqual(spans, [['bold', 'build', ''], ['text_link', 'the log', 'https://example.com/log']]);

  ctx.telegram.calls.length = 0;
  ctx.telegram.fail = (body) => (body.entities ? { ok: false, error_code: 400, description: "Bad Request: can't parse entities" } : null);
  const answer = await ctx.notify.call({ conversationId: LINKED, args: { text: 'See [the log](https://example.com/log).', urgency: 'now' } });
  assert.equal(answer.status, 200);
  const sends = ctx.sends();
  assert.equal(sends.length, 2);
  assert.ok(sends[0].body.entities, 'first formatted');
  assert.equal(sends[1].body.text, `${tEn('telegram.notify.urgent', { title: 'Night build' })}\n\nSee the log (https://example.com/log).`);
  assert.equal(sends[1].body.entities, undefined);
  ctx.botService.stop();
});
