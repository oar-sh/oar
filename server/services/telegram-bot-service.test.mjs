import test from 'node:test';
import { tEn } from '../public/app/i18n-test-helper.mjs';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import {
  BOT_FLAG_DEFAULTS,
  BOT_POLL_STATES,
  BotServiceError,
  HELD_POLL_DELAY_MS,
  LINKED_REPLY_TEXT,
  LINK_CODE_MAX_TRIES,
  LINK_CODE_TTL_MS,
  POLL_BACKOFF_MIN_MS,
  createTelegramBotService,
} from './telegram-bot-service.mjs';

// Every Telegram call goes to a fake fetch: nothing here reaches a network.
const TOKEN = '123456:TEST-not-a-real-token';
const OTHER_TOKEN = '654321:TEST-not-a-real-token-two';
const SECRET = TOKEN.slice(TOKEN.indexOf(':') + 1);
const BASE = 'https://telegram.test';
const OWNER_CHAT = 4242;
const STRANGER_CHAT = 9999;

function fakeSecrets() {
  const tokens = new Map();
  return {
    tokens,
    botToken: (id) => tokens.get(id) || '',
    setBotToken: (id, token) => { tokens.set(id, token); return { botId: id }; },
    deleteBotToken: (id) => tokens.delete(id),
    botTokenIds: () => [...tokens.keys()],
  };
}

// A fake Telegram: `answers[method]` is a list of replies taken in order
// (the last one repeats); a reply is { status?, json? } or a function.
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

const ok = (result) => ({ json: { ok: true, result } });
const message = (updateId, chatId, text, type = 'private') => ({
  update_id: updateId,
  message: { message_id: updateId, chat: { id: chatId, type }, from: { id: chatId }, text },
});

function setup({ answers = {}, onLinkedUpdate = null, isHeld = undefined, noteStorageError = undefined } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  const repository = createBotRepository(db);
  const secrets = fakeSecrets();
  const telegram = fakeTelegram(answers);
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)) };
  let clock = Date.parse('2026-12-11T10:00:00.000Z');
  const timers = [];
  const service = createTelegramBotService({
    repository,
    secrets,
    fetchImpl: telegram.fetchImpl,
    baseUrl: BASE,
    logger,
    now: () => clock,
    random: () => 0.5,
    pollSeconds: 0,
    onLinkedUpdate,
    isHeld,
    noteStorageError,
    setTimer: (fn, delay) => { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer) timer.cleared = true; },
  });
  // Runs the next pending timer (one poll); resolves its delay, or null when none is left.
  async function tick() {
    const timer = timers.find((entry) => !entry.cleared && !entry.ran);
    if (!timer) return null;
    timer.ran = true;
    await timer.fn();
    return timer.delay;
  }
  return {
    db, repository, secrets, telegram, lines, service, timers, tick,
    advance: (ms) => { clock += ms; },
  };
}

// A bot added straight into the store (no getMe), with its token.
function seedBot(ctx, id = 'bot_a', token = TOKEN) {
  ctx.repository.insert({ id, name: 'Home', username: 'home_test_bot' });
  ctx.secrets.setBotToken(id, token);
  return id;
}

test('/start CODE from a private chat links it, answers there, and the offset moves on', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  const { code, expiresAt, link } = ctx.service.createLinkCode(id);
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(link, `https://t.me/home_test_bot?start=${code}`);
  assert.equal(Date.parse(expiresAt) - Date.parse('2026-12-11T10:00:00.000Z'), LINK_CODE_TTL_MS);
  assert.deepEqual(ctx.service.get(id).linkCode, { expiresAt });

  const linked = setupAnswers(ctx, { getUpdates: [ok([message(10, OWNER_CHAT, `/start ${code}`)]), ok([])] });
  assert.equal(await ctx.service.pollOnce(id), 0);
  assert.equal(ctx.repository.get(id).chatId, String(OWNER_CHAT));
  assert.equal(ctx.repository.get(id).pollingOffset, 11);
  const sent = linked.calls.filter((call) => call.method === 'sendMessage');
  assert.deepEqual(sent.map((call) => call.body), [{ chat_id: String(OWNER_CHAT), text: LINKED_REPLY_TEXT }]);
  const view = ctx.service.get(id);
  assert.equal(view.chatLinked, true);
  assert.equal(view.linkCode, null);
  // The next poll asks from the stored offset, for messages and buttons.
  await ctx.service.pollOnce(id);
  const polls = linked.calls.filter((call) => call.method === 'getUpdates');
  assert.equal(polls[0].body.offset, undefined);
  assert.equal(polls[1].body.offset, 11);
  assert.deepEqual(polls[1].body.allowed_updates, ['message', 'callback_query']);
});

test('on storage hold a round fetches nothing; a hold that starts mid-round leaves the rest for later', async () => {
  let heldCalls = null; // null: held; a number: the isHeld call that holds again
  let calls = 0;
  const ctx = setup({ isHeld: () => { calls += 1; return heldCalls === null || calls >= heldCalls; } });
  const id = seedBot(ctx);
  const fake = setupAnswers(ctx, { getUpdates: [ok([message(10, STRANGER_CHAT, 'one'), message(11, STRANGER_CHAT, 'two')])] });
  assert.equal(await ctx.service.pollOnce(id), HELD_POLL_DELAY_MS);
  assert.deepEqual(fake.calls, [], 'no getUpdates while held');
  // Free before the fetch, the first update and its offset; held before the second.
  calls = 0;
  heldCalls = 4;
  assert.equal(await ctx.service.pollOnce(id), HELD_POLL_DELAY_MS);
  assert.equal(ctx.repository.get(id).pollingOffset, 11, 'the second update is fetched again after the hold');
});

test('a storage error while an update is handled holds the round: noted, the rest comes again', async () => {
  const seen = [];
  const noted = [];
  const ctx = setup({
    onLinkedUpdate: ({ update }) => { seen.push(update.update_id); throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }); },
    noteStorageError: (error, where) => { noted.push([error.code, where]); },
  });
  const id = seedBot(ctx);
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  setupAnswers(ctx, { getUpdates: [ok([message(80, OWNER_CHAT, 'one'), message(81, OWNER_CHAT, 'two')])] });
  assert.equal(await ctx.service.pollOnce(id), HELD_POLL_DELAY_MS);
  assert.deepEqual(seen, [80], 'no further update is handled');
  assert.deepEqual(noted, [['SQLITE_IOERR', `bot ${id}: an update`]]);
  assert.equal(ctx.repository.get(id).pollingOffset, 0, 'the offset stays: the update comes again');
});

test('an offset that cannot be stored holds the round: noted, no update is handled twice', async () => {
  const seen = [];
  const noted = [];
  const ctx = setup({
    onLinkedUpdate: ({ update }) => { seen.push(update.update_id); },
    noteStorageError: (error, where) => { noted.push([error.code, where]); },
  });
  const id = seedBot(ctx);
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  ctx.repository.setPollingOffset = () => { throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }); };
  setupAnswers(ctx, { getUpdates: [ok([message(90, OWNER_CHAT, 'one'), message(91, OWNER_CHAT, 'two')])] });
  assert.equal(await ctx.service.pollOnce(id), HELD_POLL_DELAY_MS);
  assert.deepEqual(seen, [90], 'the second update waits for a stored offset');
  assert.deepEqual(noted, [['SQLITE_FULL', `bot ${id}: the polling offset`]]);
});

test('a hold that starts while an update is handled leaves its offset unchanged', async () => {
  let held = false;
  const seen = [];
  const ctx = setup({ isHeld: () => held, onLinkedUpdate: ({ update }) => { seen.push(update.update_id); held = true; } });
  const id = seedBot(ctx);
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  setupAnswers(ctx, { getUpdates: [ok([message(95, OWNER_CHAT, 'one'), message(96, OWNER_CHAT, 'two')])] });
  assert.equal(await ctx.service.pollOnce(id), HELD_POLL_DELAY_MS);
  assert.deepEqual(seen, [95]);
  assert.equal(ctx.repository.get(id).pollingOffset, 0, 'the interrupted update comes again after the hold');
});

// New answers for the fake Telegram, and a clean call list.
function setupAnswers(ctx, answers) {
  ctx.telegram.answers = answers;
  ctx.telegram.calls.length = 0;
  return ctx.telegram;
}

test('a wrong code is ignored, and five wrong tries drop the code', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  const { code } = ctx.service.createLinkCode(id);
  const wrong = code === 'AAAAAAAA' ? 'BBBBBBBB' : 'AAAAAAAA';
  const updates = Array.from({ length: LINK_CODE_MAX_TRIES }, (_, i) => message(20 + i, STRANGER_CHAT, `/start ${wrong}`));
  const fake = setupAnswers(ctx, { getUpdates: [ok(updates), ok([message(30, OWNER_CHAT, `/start ${code}`)])] });
  await ctx.service.pollOnce(id);
  assert.equal(ctx.repository.get(id).chatId, null);
  assert.equal(ctx.service.get(id).linkCode, null, 'dropped after the last wrong try');
  // The right code no longer works.
  await ctx.service.pollOnce(id);
  assert.equal(ctx.repository.get(id).chatId, null);
  assert.equal(fake.calls.filter((call) => call.method === 'sendMessage').length, 0, 'nothing is answered');
  assert.equal(ctx.repository.get(id).pollingOffset, 31);
});

test('an expired code is ignored', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  const { code } = ctx.service.createLinkCode(id);
  ctx.advance(LINK_CODE_TTL_MS + 1);
  const fake = setupAnswers(ctx, { getUpdates: [ok([message(40, OWNER_CHAT, `/start ${code}`)])] });
  await ctx.service.pollOnce(id);
  assert.equal(ctx.repository.get(id).chatId, null);
  assert.equal(ctx.service.get(id).linkCode, null);
  assert.equal(fake.calls.filter((call) => call.method === 'sendMessage').length, 0);
});

test('a code is single use: after an unlink the same code links nothing', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  const { code } = ctx.service.createLinkCode(id);
  setupAnswers(ctx, { getUpdates: [ok([message(50, OWNER_CHAT, `/start ${code}`)]), ok([message(51, STRANGER_CHAT, `/start ${code}`)])] });
  await ctx.service.pollOnce(id);
  assert.equal(ctx.repository.get(id).chatId, String(OWNER_CHAT));
  assert.equal(ctx.service.unlinkChat(id).chatLinked, false);
  await ctx.service.pollOnce(id);
  assert.equal(ctx.repository.get(id).chatId, null);
});

test('a lower-case code and /start@botname work; a group chat and a bare /start do not', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  const { code } = ctx.service.createLinkCode(id);
  setupAnswers(ctx, { getUpdates: [ok([
    message(60, -100, `/start ${code}`, 'group'),
    message(61, STRANGER_CHAT, '/start'),
    message(62, OWNER_CHAT, `/start@home_test_bot ${code.toLowerCase()}`),
  ])] });
  await ctx.service.pollOnce(id);
  assert.equal(ctx.repository.get(id).chatId, String(OWNER_CHAT));
});

test('once linked, every other chat is ignored; the linked chat goes to onLinkedUpdate', async () => {
  const seen = [];
  const ctx = setup({ onLinkedUpdate: ({ bot, update }) => { seen.push([bot.id, update.update_id]); } });
  const id = seedBot(ctx);
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  assert.throws(() => ctx.service.createLinkCode(id), (error) => error instanceof BotServiceError && error.status === 409 && error.code === 'BOT_CHAT_LINKED');
  const fake = setupAnswers(ctx, { getUpdates: [ok([
    message(70, STRANGER_CHAT, '/start ABCDEFGH'),
    message(71, STRANGER_CHAT, 'hello'),
    message(72, OWNER_CHAT, 'hello'),
    { update_id: 73, callback_query: { id: 'cb', message: { chat: { id: STRANGER_CHAT } } } },
  ])] });
  await ctx.service.pollOnce(id);
  assert.deepEqual(seen, [[id, 72]]);
  assert.equal(ctx.repository.get(id).chatId, String(OWNER_CHAT));
  assert.equal(fake.calls.filter((call) => call.method === 'sendMessage').length, 0);
  assert.equal(ctx.repository.get(id).pollingOffset, 74);
});

test('a 409 conflict stops the poll and says why', async () => {
  const ctx = setup({ answers: { getUpdates: [{ status: 409, json: { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' } }] } });
  const id = seedBot(ctx);
  ctx.service.start();
  assert.equal(ctx.service.isPolling(id), true);
  assert.equal(await ctx.tick(), 0);
  assert.equal(ctx.service.isPolling(id), false);
  assert.equal(await ctx.tick(), null, 'no next poll is scheduled');
  assert.equal(ctx.telegram.calls.filter((call) => call.method === 'getUpdates').length, 1);
  assert.deepEqual({ state: ctx.service.get(id).poll.state, error: ctx.service.get(id).poll.error }, { state: BOT_POLL_STATES.conflict, error: 'conflict' });
  // A new start code gives the poll another try.
  ctx.service.createLinkCode(id);
  assert.equal(ctx.service.isPolling(id), true);
  ctx.service.stop();
});

test('a refused token stops the poll too', async () => {
  const ctx = setup({ answers: { getUpdates: [{ status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } }] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await ctx.tick();
  assert.equal(ctx.service.isPolling(id), false);
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.unauthorized);
});

// Timers that are still to run: one per live poller.
const pendingTimers = (ctx) => ctx.timers.filter((timer) => !timer.cleared && !timer.ran).length;

test('restart-poll polls a linked bot again after a refused token, link kept, one poller even when called twice', async () => {
  const ctx = setup({ answers: { getUpdates: [{ status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } }, ok([])] } });
  const id = seedBot(ctx);
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  ctx.service.start();
  await ctx.tick();
  assert.equal(ctx.service.isPolling(id), false);
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.unauthorized);

  const first = ctx.service.restartPoll(id);
  const second = ctx.service.restartPoll(id);
  assert.equal(ctx.service.isPolling(id), true);
  assert.equal(pendingTimers(ctx), 1, 'two calls back to back start one poller');
  assert.equal(first.chatLinked, true);
  assert.equal(second.chatLinked, true);
  assert.equal(ctx.repository.get(id).chatId, String(OWNER_CHAT));
  assert.equal(ctx.secrets.tokens.get(id), TOKEN, 'the token is not touched');
  assert.equal(JSON.stringify([first, second]).includes(SECRET), false);

  const before = ctx.telegram.calls.length;
  assert.equal(await ctx.tick(), 0);
  assert.equal(ctx.telegram.calls.length - before, 1, 'one getUpdates for one poller');
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.polling);
  assert.equal(pendingTimers(ctx), 1);
  ctx.service.stop();
});

test('restart-poll leaves a running poll alone', async () => {
  const ctx = setup({ answers: { getUpdates: [ok([])] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await ctx.tick();
  const timersBefore = ctx.timers.length;
  ctx.service.restartPoll(id);
  ctx.service.restartPoll(id);
  assert.equal(ctx.timers.length, timersBefore, 'no new timer, no abort');
  assert.equal(ctx.timers.some((timer) => timer.cleared), false);
  assert.equal(pendingTimers(ctx), 1);
  assert.equal(ctx.service.isPolling(id), true);
  ctx.service.stop();
});

test('restart-poll refuses an unknown bot, a bot without a token, and a relay whose bots are not running', () => {
  const ctx = setup();
  assert.throws(() => ctx.service.restartPoll('bot_a'), { status: 404, code: 'BOT_NOT_FOUND' });
  const id = seedBot(ctx);
  assert.throws(() => ctx.service.restartPoll(id), { status: 503, code: 'BOT_UNAVAILABLE' });
  ctx.service.start();
  ctx.repository.insert({ id: 'bot_b', name: 'No token' });
  assert.throws(() => ctx.service.restartPoll('bot_b'), { status: 409, code: 'BOT_NO_TOKEN' });
  ctx.service.stop();
});

test('failures back off: doubling from 1 s, Telegram\'s retry_after when it gives one; success resets', async () => {
  const ctx = setup({ answers: { getUpdates: [
    { status: 502, json: { ok: false, error_code: 502, description: 'Bad Gateway' } },
    { status: 502, json: { ok: false, error_code: 502, description: 'Bad Gateway' } },
    { status: 429, json: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 7 } } },
    ok([]),
  ] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await ctx.tick();
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.backoff);
  const delays = [];
  for (let i = 0; i < 4; i += 1) delays.push(await ctx.tick());
  // The first timer is the start (0); each later one is the delay the poll before asked for.
  assert.deepEqual(delays, [POLL_BACKOFF_MIN_MS, 2 * POLL_BACKOFF_MIN_MS, 7_000, 0]);
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.polling);
  ctx.service.stop();
  assert.equal(ctx.service.isPolling(id), false);
});

test('only bots in polling mode with a token are polled at start', () => {
  const ctx = setup();
  seedBot(ctx, 'bot_a');
  ctx.repository.insert({ id: 'bot_b', name: 'No token' });
  seedBot(ctx, 'bot_c', OTHER_TOKEN);
  ctx.db.prepare(`UPDATE bots SET mode = 'webhook' WHERE id = 'bot_c'`).run();
  ctx.service.start();
  assert.deepEqual(['bot_a', 'bot_b', 'bot_c'].map((id) => ctx.service.isPolling(id)), [true, false, false]);
  ctx.service.stop();
});

test('add checks the token with getMe, stores it in the secret store only, and refuses a second copy', async () => {
  const ctx = setup({ answers: { getMe: [ok({ id: 123456, is_bot: true, first_name: 'Home', username: 'home_test_bot' })] } });
  const bot = await ctx.service.add({ name: 'Home', token: ` ${TOKEN} ` });
  assert.match(bot.id, /^bot_[0-9a-f]{12}$/);
  assert.equal(bot.username, 'home_test_bot');
  assert.equal(bot.hasToken, true);
  assert.equal(ctx.secrets.tokens.get(bot.id), TOKEN);
  assert.equal(JSON.stringify(ctx.service.list()).includes(SECRET), false);
  assert.equal(JSON.stringify(ctx.db.prepare('SELECT * FROM bots').all()).includes(SECRET), false);
  await assert.rejects(ctx.service.add({ name: 'Again', token: TOKEN }), { status: 409, code: 'BOT_EXISTS' });
  await assert.rejects(ctx.service.add({ name: 'Bad', token: 'not-a-token' }), { status: 400, code: 'BOT_TOKEN_INVALID' });
  ctx.service.stop();
});

test('add: the token is enough; the name is Telegram\'s unless one is typed', async () => {
  const me = (fields) => ok({ id: 123456, is_bot: true, username: 'home_test_bot', ...fields });
  const named = setup({ answers: { getMe: [me({ first_name: 'Home Bot' })] } });
  assert.equal((await named.service.add({ token: TOKEN })).name, 'Home Bot');
  named.service.stop();

  const typed = setup({ answers: { getMe: [me({ first_name: 'Home Bot' })] } });
  assert.equal((await typed.service.add({ name: ' Phone ', token: TOKEN })).name, 'Phone');
  typed.service.stop();

  const blank = setup({ answers: { getMe: [me({ first_name: 'Home Bot' })] } });
  assert.equal((await blank.service.add({ name: '   ', token: TOKEN })).name, 'Home Bot');
  blank.service.stop();

  const long = setup({ answers: { getMe: [me({ first_name: 'x'.repeat(80) })] } });
  assert.equal((await long.service.add({ token: TOKEN })).name, 'x'.repeat(60));
  long.service.stop();

  const nameless = setup({ answers: { getMe: [me({})] } });
  assert.equal((await nameless.service.add({ token: TOKEN })).name, 'home_test_bot');
  nameless.service.stop();
});

test('add: a refused token and an unreachable Telegram are told apart, nothing is stored', async () => {
  const refused = setup({ answers: { getMe: [{ status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } }] } });
  await assert.rejects(refused.service.add({ token: TOKEN }), { status: 400, code: 'BOT_TOKEN_REJECTED' });
  assert.equal(refused.secrets.tokens.size, 0);
  assert.deepEqual(refused.repository.list(), []);
  const down = setup({ answers: { getMe: [{ status: 502, json: { ok: false, error_code: 502, description: `upstream ${BASE}/bot${TOKEN.replace(':', '%3a')}/getMe` } }] } });
  await assert.rejects(down.service.add({ token: TOKEN }), (error) => error.status === 502 && error.code === 'BOT_TELEGRAM_UNREACHABLE' && !error.message.includes(SECRET));
  assert.equal(down.secrets.tokens.size, 0);
  assert.equal(down.lines.join('\n').includes(SECRET), false);
});

test('remove stops the poll and drops the row, its links and its token', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-a', 'A', 'x', 'x')`).run();
  ctx.db.prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES (?, 'conv-a', 1, 'x')`).run(id);
  ctx.service.start();
  assert.equal(ctx.service.remove(id), true);
  assert.equal(ctx.service.isPolling(id), false);
  assert.equal(ctx.repository.get(id), null);
  assert.equal(ctx.secrets.tokens.has(id), false);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM bot_session_links').get().n, 0);
  assert.throws(() => ctx.service.remove(id), { status: 404, code: 'BOT_NOT_FOUND' });
  ctx.service.stop();
});

test('no token, token fragment or getUpdates URL in any log line, error or view', async () => {
  const lowerUrl = `${BASE}/bot${TOKEN.replace(':', '%3a')}/getUpdates`;
  const upperUrl = `${BASE}/bot${TOKEN.replace(':', '%3A')}/getUpdates`;
  const ctx = setup({ answers: { getUpdates: [
    () => { throw new TypeError(`fetch failed: ${lowerUrl}`); },
    { status: 500, json: { ok: false, error_code: 500, description: `internal error at ${upperUrl} (${SECRET})` } },
    { status: 409, json: { ok: false, error_code: 409, description: `Conflict at ${BASE}/bot${TOKEN}/getUpdates` } },
  ] } });
  const id = seedBot(ctx);
  ctx.service.start();
  for (let i = 0; i < 4; i += 1) await ctx.tick();
  const everything = [...ctx.lines, JSON.stringify(ctx.service.list())].join('\n');
  assert.ok(ctx.lines.length >= 2, `the failures were logged: ${ctx.lines.length}`);
  for (const needle of [TOKEN, SECRET, '123456%3a', '123456%3A', '123456:', '/bot123456', 'getUpdates?', SECRET.slice(0, 12)]) {
    assert.equal(everything.includes(needle), false, `found ${needle}`);
  }
  ctx.service.stop();
});

// ── Slice 3: flags, token replacement, and the BOT-2 check's points ─────────

const ROTATED = '123456:TEST-not-a-real-token-rotated';
const ROTATED_SECRET = ROTATED.slice(ROTATED.indexOf(':') + 1);
const ME = ok({ id: 123456, is_bot: true, first_name: 'Home', username: 'home_test_bot' });
const UNAUTHORIZED = { status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('L1: pollOnce by hand is refused while the live poll runs for that bot', async () => {
  const ctx = setup({ answers: { getUpdates: [ok([])] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await assert.rejects(ctx.service.pollOnce(id), { status: 409, code: 'BOT_POLL_RUNNING' });
  assert.equal(ctx.telegram.calls.length, 0, 'no second getUpdates');
  ctx.service.stop();
  assert.equal(await ctx.service.pollOnce(id), 0, 'with the poll stopped it runs');
});

test('L2: two adds of one token at once: one bot, the other refused before its getMe', async () => {
  const gate = deferred();
  const ctx = setup({ answers: { getMe: [async () => { await gate.promise; return ME; }] } });
  const first = ctx.service.add({ name: 'One', token: TOKEN });
  const second = ctx.service.add({ name: 'Two', token: TOKEN });
  await assert.rejects(second, { status: 409, code: 'BOT_EXISTS' });
  gate.resolve();
  const bot = await first;
  assert.equal(ctx.repository.list().length, 1);
  assert.equal(ctx.secrets.tokens.size, 1);
  assert.equal(ctx.telegram.calls.filter((call) => call.method === 'getMe').length, 1);
  // Once the first is done (or failed), the token's reservation is gone.
  await assert.rejects(ctx.service.add({ name: 'Three', token: TOKEN }), { code: 'BOT_EXISTS' });
  ctx.service.remove(bot.id);
  ctx.telegram.answers.getMe = [ME];
  assert.equal((await ctx.service.add({ name: 'Four', token: TOKEN })).username, 'home_test_bot');
  ctx.service.stop();
});

test('L2: a refused add frees the token for the next try', async () => {
  const ctx = setup({ answers: { getMe: [UNAUTHORIZED, ME] } });
  await assert.rejects(ctx.service.add({ token: TOKEN }), { code: 'BOT_TOKEN_REJECTED' });
  assert.equal((await ctx.service.add({ token: TOKEN })).hasToken, true);
  ctx.service.stop();
});

test('the poll shows as running from its first request, not only after Telegram answered', async () => {
  let seen = null;
  const ctx = setup();
  const id = seedBot(ctx);
  ctx.telegram.answers = { getUpdates: [() => { seen = ctx.service.get(id).poll.state; return ok([]); }] };
  ctx.service.start();
  await ctx.tick();
  assert.equal(seen, BOT_POLL_STATES.polling);
  ctx.service.stop();
});

const BOT_ME = ok({ id: 123456, is_bot: true, first_name: 'Home', username: 'home_test_bot' });

test('add answers with the poll already running, before its first request', async () => {
  const ctx = setup({ answers: { getMe: [BOT_ME] } });
  ctx.service.start();
  const bot = await ctx.service.add({ name: 'Home', token: TOKEN });
  assert.equal(bot.poll.state, BOT_POLL_STATES.polling);
  assert.equal(ctx.service.list().find((entry) => entry.id === bot.id).poll.state, BOT_POLL_STATES.polling);
  assert.equal(pendingTimers(ctx), 1);
  ctx.service.stop();
});

test('add on a relay whose bots are not running answers idle and starts no poller', async () => {
  const ctx = setup({ answers: { getMe: [BOT_ME] } });
  const bot = await ctx.service.add({ name: 'Home', token: TOKEN });
  assert.equal(bot.poll.state, BOT_POLL_STATES.idle);
  assert.equal(ctx.service.isPolling(bot.id), false);
  assert.equal(pendingTimers(ctx), 0);
});

test('restart-poll after a refused token answers with the poll already running', async () => {
  const ctx = setup({ answers: { getUpdates: [UNAUTHORIZED, ok([])] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await ctx.tick();
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.unauthorized);
  const view = ctx.service.restartPoll(id);
  assert.equal(view.poll.state, BOT_POLL_STATES.polling);
  assert.equal(view.poll.error, null);
  ctx.service.stop();
});

test('token replacement answers with the poll already running', async () => {
  const ctx = setup({ answers: { getUpdates: [UNAUTHORIZED, ok([])], getMe: [BOT_ME] } });
  const id = seedBot(ctx);
  ctx.service.start();
  await ctx.tick();
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.unauthorized);
  const view = await ctx.service.replaceToken(id, ROTATED);
  assert.equal(view.poll.state, BOT_POLL_STATES.polling);
  ctx.service.stop();
});

test('a first round refused with 401 does not stay running: it ends unauthorized', async () => {
  const ctx = setup({ answers: { getMe: [BOT_ME], getUpdates: [UNAUTHORIZED] } });
  ctx.service.start();
  const bot = await ctx.service.add({ name: 'Home', token: TOKEN });
  await ctx.tick();
  assert.equal(ctx.service.get(bot.id).poll.state, BOT_POLL_STATES.unauthorized);
  assert.equal(ctx.service.isPolling(bot.id), false);
  assert.equal(pendingTimers(ctx), 0);
});

test('a first round that fails on the network does not stay running: it backs off', async () => {
  const ctx = setup({ answers: { getMe: [BOT_ME], getUpdates: [() => { throw new Error('network down'); }] } });
  ctx.service.start();
  const bot = await ctx.service.add({ name: 'Home', token: TOKEN });
  await ctx.tick();
  assert.equal(ctx.service.get(bot.id).poll.state, BOT_POLL_STATES.backoff);
  assert.notEqual(ctx.service.get(bot.id).poll.state, BOT_POLL_STATES.polling);
  ctx.service.stop();
});

test('stop aborts the link confirmation a poll is still sending', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  const { code } = ctx.service.createLinkCode(id);
  let aborted = null;
  ctx.telegram.answers = {
    getUpdates: [ok([message(80, OWNER_CHAT, `/start ${code}`)])],
    sendMessage: [({ signal }) => { ctx.service.stop(); aborted = signal?.aborted === true; return ok({ message_id: 1 }); }],
  };
  ctx.service.start();
  await ctx.tick();
  assert.equal(aborted, true);
  assert.equal(ctx.repository.get(id).chatId, String(OWNER_CHAT), 'the link itself is stored before the reply');
});

test('remove deletes the token before the row; a token that cannot go keeps the bot', () => {
  const ctx = setup();
  const id = seedBot(ctx);
  const order = [];
  const deleteToken = ctx.secrets.deleteBotToken;
  ctx.secrets.deleteBotToken = (botId) => { order.push(ctx.repository.get(botId) ? 'token, row still there' : 'token after row'); return deleteToken(botId); };
  ctx.service.remove(id);
  assert.deepEqual(order, ['token, row still there']);

  const kept = seedBot(ctx, 'bot_k', OTHER_TOKEN);
  ctx.secrets.deleteBotToken = () => { throw new Error('disk full'); };
  assert.throws(() => ctx.service.remove(kept), { status: 500, code: 'BOT_TOKEN_NOT_REMOVED' });
  assert.notEqual(ctx.repository.get(kept), null);
});

test('flags: the defaults, a change kept with the rest, and wrong keys or values refused', () => {
  const ctx = setup();
  const id = seedBot(ctx);
  assert.deepEqual(ctx.service.get(id).flags, { ...BOT_FLAG_DEFAULTS });
  assert.equal(BOT_FLAG_DEFAULTS.forwardUrgent, true);
  let view = ctx.service.update(id, { flags: { forwardAllAsks: true } });
  assert.deepEqual(view.flags, { forwardUrgent: true, forwardAllAsks: true, forwardApprovals: false, forwardErrors: false, skipWhileUiOpen: false });
  view = ctx.service.update(id, { flags: { forwardUrgent: false, skipWhileUiOpen: true } });
  assert.deepEqual(view.flags, { forwardUrgent: false, forwardAllAsks: true, forwardApprovals: false, forwardErrors: false, skipWhileUiOpen: true });
  assert.equal(BOT_FLAG_DEFAULTS.forwardApprovals, false, 'approval cards off by default');
  view = ctx.service.update(id, { flags: { forwardApprovals: true } });
  assert.equal(view.flags.forwardApprovals, true);
  assert.equal(view.flags.forwardAllAsks, true, 'the rest kept');
  assert.throws(() => ctx.service.update(id, { flags: { forwardApprovals: 'on' } }), { status: 400, code: 'BOT_FLAGS_INVALID' });
  assert.throws(() => ctx.service.update(id, { flags: { forwardApprovals: 1 } }), { status: 400, code: 'BOT_FLAGS_INVALID' });
  assert.throws(() => ctx.service.update(id, { flags: { sendEverything: true } }), { status: 400, code: 'BOT_FLAGS_INVALID' });
  assert.throws(() => ctx.service.update(id, { flags: { forwardErrors: 'yes' } }), { status: 400, code: 'BOT_FLAGS_INVALID' });
  assert.throws(() => ctx.service.update(id, { flags: [true] }), { status: 400, code: 'BOT_FLAGS_INVALID' });
  assert.throws(() => ctx.service.update(id, { name: '  ' }), { status: 400, code: 'BOT_NAME_INVALID' });
  assert.deepEqual(ctx.service.get(id).flags, view.flags, 'a refused change changes nothing');
  assert.equal(ctx.service.update(id, { name: ' Phone ' }).name, 'Phone');
  assert.throws(() => ctx.service.update('bot_none', { name: 'x' }), { status: 404 });
});

test('token replacement: the same bot\'s new token is stored, the poll starts over with it, the links stay', async () => {
  const ctx = setup({ answers: { getUpdates: [UNAUTHORIZED, ok([])], getMe: [ok({ id: 123456, is_bot: true, username: 'renamed_test_bot' })] } });
  const id = seedBot(ctx);
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  ctx.service.start();
  await ctx.tick();
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.unauthorized);

  const view = await ctx.service.replaceToken(id, ROTATED);
  assert.equal(ctx.secrets.tokens.get(id), ROTATED);
  assert.equal(view.chatLinked, true);
  assert.equal(view.username, 'renamed_test_bot');
  assert.equal(ctx.service.isPolling(id), true);
  ctx.telegram.calls.length = 0;
  await ctx.tick();
  assert.ok(ctx.telegram.calls[0].url.includes(ROTATED_SECRET), 'the new poll uses the new token');
  assert.equal(ctx.service.get(id).poll.state, BOT_POLL_STATES.polling);
  const everything = [JSON.stringify(view), JSON.stringify(ctx.service.list()), ...ctx.lines].join('\n');
  assert.equal(everything.includes(ROTATED_SECRET), false);
  assert.equal(everything.includes(SECRET), false);
  ctx.service.stop();
});

test('token replacement aborts the long poll that still waits with the old token', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  let oldSignal = null;
  const gate = deferred();
  ctx.telegram.answers = {
    getUpdates: [async ({ signal }) => { oldSignal = signal; await gate.promise; return ok([]); }, ok([])],
    getMe: [ME],
  };
  ctx.service.start();
  const running = ctx.tick();
  await new Promise((resolve) => setImmediate(resolve));
  await ctx.service.replaceToken(id, ROTATED);
  assert.equal(oldSignal?.aborted, true);
  gate.resolve();
  await running;
  assert.equal(ctx.service.isPolling(id), true, 'the new poll runs');
  ctx.service.stop();
});

test('token replacement refuses another bot\'s token, a refused token and a bad one, and keeps the old token', async () => {
  const ctx = setup({ answers: { getMe: [UNAUTHORIZED] } });
  const id = seedBot(ctx);
  await assert.rejects(ctx.service.replaceToken(id, OTHER_TOKEN), { status: 409, code: 'BOT_TOKEN_OTHER_BOT' });
  await assert.rejects(ctx.service.replaceToken(id, ROTATED), { status: 400, code: 'BOT_TOKEN_REJECTED' });
  await assert.rejects(ctx.service.replaceToken(id, 'nope'), { status: 400, code: 'BOT_TOKEN_INVALID' });
  await assert.rejects(ctx.service.replaceToken('bot_none', ROTATED), { status: 404, code: 'BOT_NOT_FOUND' });
  assert.equal(ctx.secrets.tokens.get(id), TOKEN);
  assert.equal(ctx.telegram.calls.filter((call) => call.method === 'getMe').length, 1, 'only the same bot\'s token is checked');
  assert.equal(ctx.lines.join('\n').includes(ROTATED_SECRET), false);
});

test('token replacement: two at once for one bot, the second is refused while the first checks', async () => {
  const gate = deferred();
  const ctx = setup({ answers: { getMe: [async () => { await gate.promise; return ME; }] } });
  const id = seedBot(ctx);
  const first = ctx.service.replaceToken(id, ROTATED);
  await assert.rejects(ctx.service.replaceToken(id, ROTATED), { status: 409, code: 'BOT_TOKEN_BUSY' });
  await assert.rejects(ctx.service.add({ token: ROTATED }), { status: 409, code: 'BOT_EXISTS' });
  gate.resolve();
  await first;
  assert.equal(ctx.secrets.tokens.get(id), ROTATED);
});

// ── Fixes to the BOT-2/BOT-3 code (the BOT-3 check) ─────────────────────────

test('the linked reply is the catalog\'s text, in the bot\'s language', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('./telegram-bot-service.mjs', import.meta.url), 'utf8');
  assert.match(source, /tServer\(locale, 'telegram\.linked', '/);
  assert.equal(LINKED_REPLY_TEXT, tEn('telegram.linked'));
});

test('a round by hand in flight: the live poll started meanwhile waits for it, never two getUpdates at once', async () => {
  const gate = deferred();
  const ctx = setup();
  const id = seedBot(ctx);
  let inFlight = 0;
  let most = 0;
  const round = async (wait) => {
    inFlight += 1;
    most = Math.max(most, inFlight);
    try { if (wait) await gate.promise; return ok([]); } finally { inFlight -= 1; }
  };
  ctx.telegram.answers = { getUpdates: [() => round(true), () => round(false)] };
  const manual = ctx.service.pollOnce(id);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(ctx.service.pollOnce(id), { status: 409, code: 'BOT_POLL_RUNNING' }, 'a second round by hand is refused too');
  ctx.service.start();
  assert.equal(ctx.service.isPolling(id), true);
  const live = ctx.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.telegram.calls.filter((call) => call.method === 'getUpdates').length, 1, 'the live round waits');
  gate.resolve();
  assert.equal(await manual, 0);
  await live;
  assert.equal(ctx.telegram.calls.filter((call) => call.method === 'getUpdates').length, 2);
  assert.equal(most, 1, 'never two getUpdates at once');
  ctx.service.stop();
});

test('stop aborts a round by hand as well', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  let signal = null;
  ctx.telegram.answers = { getUpdates: [({ signal: given }) => new Promise((resolve, reject) => {
    signal = given;
    given.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  })] };
  const manual = ctx.service.pollOnce(id);
  await new Promise((resolve) => setImmediate(resolve));
  ctx.service.stop();
  assert.equal(signal?.aborted, true);
  assert.equal(await manual, null, 'the stopped round ends without a next delay');
  ctx.telegram.answers = { getUpdates: [ok([])] };
  assert.equal(await ctx.service.pollOnce(id), 0, 'the next round by hand may run again');
});
// ── Slice 5: a notice to the linked chat ────────────────────────────────────

test('sendNotice: to the linked chat only, while the bots run; a later piece that fails keeps what went out', async () => {
  const ctx = setup();
  const id = seedBot(ctx);
  assert.equal(await ctx.service.sendNotice(id, { text: 'hi' }), null, 'not before start');
  ctx.service.start();
  assert.equal(await ctx.service.sendNotice(id, { text: 'hi' }), null, 'no linked chat');
  ctx.repository.setChatId(id, String(OWNER_CHAT));
  ctx.telegram.answers = { sendMessage: [ok({ message_id: 31 }), { status: 400, json: { ok: false, error_code: 400, description: `Bad Request at ${BASE}/bot${TOKEN}/sendMessage` } }] };
  const result = await ctx.service.sendNotice(id, { text: `${'a'.repeat(4000)}\n${'b'.repeat(100)}` });
  assert.deepEqual(result, { chatId: String(OWNER_CHAT), messages: [{ message_id: 31 }], partial: true });
  assert.equal(ctx.lines.join('\n').includes(SECRET), false);
  ctx.telegram.answers = { sendMessage: [ok({ message_id: 32 })] };
  assert.deepEqual(await ctx.service.sendNotice(id, { text: 'one' }), { chatId: String(OWNER_CHAT), messages: [{ message_id: 32 }] });
  assert.equal(await ctx.service.sendNotice('bot_none', { text: 'x' }), null);
  ctx.service.stop();
  assert.equal(await ctx.service.sendNotice(id, { text: 'x' }), null, 'not after stop');
});