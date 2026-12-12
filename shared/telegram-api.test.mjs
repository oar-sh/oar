import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TELEGRAM_MESSAGE_LIMIT,
  TelegramApiError,
  chunkTelegramText,
  createTelegramApiClient,
  isTelegramBotToken,
  redactTelegramToken,
} from './telegram-api.mjs';

const TOKEN = '123456:TEST-not-a-real-token';
const BASE = 'https://telegram.test';

// A fake Telegram: records each call and answers from `reply(method, body)`,
// which returns { status?, json?, text? } or throws.
function fakeTelegram(reply = () => ({ json: { ok: true, result: true } })) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), method, body, init });
    const answer = await reply(method, body, calls.length);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  return { calls, fetchImpl };
}

function client(reply, options = {}) {
  const fake = fakeTelegram(reply);
  return { ...fake, api: createTelegramApiClient({ token: TOKEN, baseUrl: BASE, fetchImpl: fake.fetchImpl, ...options }) };
}

test('bot tokens: the BotFather form only', () => {
  assert.equal(isTelegramBotToken(TOKEN), true);
  assert.equal(isTelegramBotToken(` ${TOKEN}\n`), true);
  for (const bad of ['', 'TEST-not-a-real-token', '123456:short', 'abc:TEST-not-a-real-token', `${TOKEN}/x`, '123456:TEST not a real token']) {
    assert.equal(isTelegramBotToken(bad), false, bad);
  }
});

test('chunker: short text is one piece, blank text none', () => {
  assert.deepEqual(chunkTelegramText('hello'), ['hello']);
  assert.deepEqual(chunkTelegramText(''), []);
  assert.deepEqual(chunkTelegramText(' \n\t '), []);
  assert.deepEqual(chunkTelegramText('x'.repeat(TELEGRAM_MESSAGE_LIMIT)), ['x'.repeat(TELEGRAM_MESSAGE_LIMIT)]);
});

test('chunker: breaks at the last line break that keeps a piece half full, dropping it', () => {
  const first = 'a'.repeat(3000);
  const second = 'b'.repeat(2000);
  const pieces = chunkTelegramText(`${first}\n${second}`);
  assert.deepEqual(pieces, [first, second]);
  // A line break early in the window is passed over for the last blank.
  const early = `${'c'.repeat(10)}\n${'d'.repeat(3000)} ${'e'.repeat(2000)}`;
  assert.deepEqual(chunkTelegramText(early), [`${'c'.repeat(10)}\n${'d'.repeat(3000)}`, 'e'.repeat(2000)]);
});

test('chunker: a break exactly at the limit is used; no piece passes the limit', () => {
  const text = `${'f'.repeat(10)}\n${'g'.repeat(TELEGRAM_MESSAGE_LIMIT - 11)}\n${'h'.repeat(50)}`;
  const pieces = chunkTelegramText(text);
  assert.equal(pieces[0].length, TELEGRAM_MESSAGE_LIMIT);
  assert.deepEqual(pieces.slice(1), ['h'.repeat(50)]);
  const long = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(' ');
  const parts = chunkTelegramText(long);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.length <= TELEGRAM_MESSAGE_LIMIT));
  assert.equal(parts.join(' '), long);
});

test('chunker: counts UTF-16 units and never splits a surrogate pair', () => {
  // 4095 units, then an emoji (2 units): the hard cut moves before it.
  const text = `${'x'.repeat(TELEGRAM_MESSAGE_LIMIT - 1)}😀yz`;
  const pieces = chunkTelegramText(text);
  assert.deepEqual(pieces, ['x'.repeat(TELEGRAM_MESSAGE_LIMIT - 1), '😀yz']);
  const emojis = '😀'.repeat(5000);
  const parts = chunkTelegramText(emojis);
  assert.ok(parts.every((part) => part.length <= TELEGRAM_MESSAGE_LIMIT && part.length % 2 === 0));
  assert.equal(parts.join(''), emojis);
  assert.deepEqual(chunkTelegramText('abcdef', 3), ['abc', 'def']);
});

test('requests: POST JSON to <base>/bot<token>/<method>; the result is returned', async () => {
  const { api, calls } = client(() => ({ json: { ok: true, result: { id: 42, is_bot: true, username: 'example_bot' } } }));
  assert.deepEqual(await api.getMe(), { id: 42, is_bot: true, username: 'example_bot' });
  assert.equal(calls[0].url, `${BASE}/bot${TOKEN}/getMe`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('getUpdates: offset, long-poll timeout (capped at 50 s), allowed updates; the caller\'s signal is passed on', async () => {
  const updates = [{ update_id: 7, message: { text: 'hi' } }];
  const { api, calls } = client(() => ({ json: { ok: true, result: updates } }));
  const stop = new AbortController();
  assert.deepEqual(await api.getUpdates({ offset: 8, timeoutSeconds: 120, limit: 500, allowedUpdates: ['message', 'callback_query'], signal: stop.signal }), updates);
  assert.deepEqual(calls[0].body, { timeout: 50, offset: 8, limit: 100, allowed_updates: ['message', 'callback_query'] });
  stop.abort();
  assert.equal(calls[0].init.signal.aborted, true);
});

test('getUpdates: an aborted poll is code aborted', async () => {
  const stop = new AbortController();
  const fetchImpl = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
  });
  const api = createTelegramApiClient({ token: TOKEN, baseUrl: BASE, fetchImpl });
  const pending = api.getUpdates({ timeoutSeconds: 30, signal: stop.signal });
  stop.abort();
  await assert.rejects(pending, (error) => error instanceof TelegramApiError && error.code === 'aborted');
});

test('sendMessage: plain text (no parse_mode), reply parameters and buttons', async () => {
  const { api, calls } = client((method, body) => ({ json: { ok: true, result: { message_id: 5, text: body.text } } }));
  const markup = { inline_keyboard: [[{ text: 'Yes', callback_data: 'a:ask_1:0' }]] };
  await api.sendMessage({ chatId: '-100123', text: '*not bold*', replyToMessageId: 3, replyMarkup: markup, disableNotification: true });
  assert.deepEqual(calls[0].body, {
    chat_id: '-100123',
    text: '*not bold*',
    reply_parameters: { message_id: 3, allow_sending_without_reply: true },
    reply_markup: markup,
    disable_notification: true,
  });
  assert.equal('parse_mode' in calls[0].body, false);
  await assert.rejects(api.sendMessage({ chatId: 1, text: '  ' }), { code: 'invalid_argument' });
  await assert.rejects(api.sendMessage({ chatId: 1, text: 'x'.repeat(TELEGRAM_MESSAGE_LIMIT + 1) }), { code: 'invalid_argument' });
  await assert.rejects(api.sendMessage({ chatId: 'not a chat', text: 'x' }), { code: 'invalid_argument' });
  assert.equal(calls.length, 1);
});

test('sendText: long text goes out in order; the reply on the first piece, the buttons on the last', async () => {
  const { api, calls } = client((method, body, n) => ({ json: { ok: true, result: { message_id: 100 + n } } }));
  const text = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}\n${'c'.repeat(3000)}`;
  const markup = { inline_keyboard: [[{ text: 'Open', callback_data: 'a:x:1' }]] };
  const sent = await api.sendText({ chatId: 9, text, replyToMessageId: 4, replyMarkup: markup });
  assert.deepEqual(sent.map((m) => m.message_id), [101, 102, 103]);
  assert.deepEqual(calls.map((c) => c.body.text[0]), ['a', 'b', 'c']);
  assert.deepEqual(calls.map((c) => !!c.body.reply_parameters), [true, false, false]);
  assert.deepEqual(calls.map((c) => !!c.body.reply_markup), [false, false, true]);
});

test('sendText: a failed piece stops the rest', async () => {
  const { api, calls } = client((method, body, n) => (n === 2
    ? { status: 429, json: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 3', parameters: { retry_after: 3 } } }
    : { json: { ok: true, result: { message_id: n } } }));
  await assert.rejects(
    api.sendText({ chatId: 9, text: `${'a'.repeat(3000)}\n${'b'.repeat(3000)}\n${'c'.repeat(3000)}` }),
    (error) => error.code === 'rate_limited' && error.retryAfter === 3 && error.method === 'sendMessage'
      && Array.isArray(error.sent) && error.sent.length === 1 && error.sent[0].message_id === 1,
  );
  assert.equal(calls.length, 2);
});

test('sendText: the caller\'s signal reaches every piece', async () => {
  const { api, calls } = client((method, body, n) => ({ json: { ok: true, result: { message_id: n } } }));
  const stop = new AbortController();
  await api.sendText({ chatId: 9, text: `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`, signal: stop.signal });
  stop.abort();
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.init.signal.aborted));
});

test('answerCallbackQuery and editMessageReplyMarkup', async () => {
  const { api, calls } = client();
  await api.answerCallbackQuery({ callbackQueryId: 'cb1', text: 'n'.repeat(300), showAlert: true });
  assert.deepEqual(calls[0].body, { callback_query_id: 'cb1', text: 'n'.repeat(200), show_alert: true });
  await api.editMessageReplyMarkup({ chatId: 9, messageId: 12 });
  assert.deepEqual(calls[1].body, { chat_id: 9, message_id: 12, reply_markup: { inline_keyboard: [] } });
  await assert.rejects(api.answerCallbackQuery({}), { code: 'invalid_argument' });
  await assert.rejects(api.editMessageReplyMarkup({ chatId: 9, messageId: 0 }), { code: 'invalid_argument' });
});

test('setWebhook and deleteWebhook: https only, a well-formed secret', async () => {
  const { api, calls } = client();
  await api.setWebhook({ url: 'https://relay.example.com/api/telegram/bot_1/webhook', secretToken: 'S3cret_-x', allowedUpdates: ['message'], dropPendingUpdates: true });
  assert.deepEqual(calls[0].body, {
    url: 'https://relay.example.com/api/telegram/bot_1/webhook',
    secret_token: 'S3cret_-x',
    allowed_updates: ['message'],
    drop_pending_updates: true,
  });
  await api.deleteWebhook();
  await api.deleteWebhook({ dropPendingUpdates: true });
  assert.deepEqual(calls.slice(1).map((c) => c.body), [{}, { drop_pending_updates: true }]);
  await assert.rejects(api.setWebhook({ url: 'http://relay.example.com/hook' }), { code: 'invalid_argument' });
  await assert.rejects(api.setWebhook({ url: 'https://relay.example.com/hook', secretToken: 'has space' }), { code: 'invalid_argument' });
  assert.equal(calls.length, 3);
});

test('errors: Telegram\'s error_code becomes the code; 409 is conflict', async () => {
  const cases = [
    [401, 'unauthorized'], [403, 'forbidden'], [404, 'not_found'], [409, 'conflict'], [400, 'bad_request'], [502, 'transient'],
  ];
  for (const [status, code] of cases) {
    const { api } = client(() => ({ status, json: { ok: false, error_code: status, description: `Error ${status}` } }));
    await assert.rejects(api.getUpdates(), (error) => error instanceof TelegramApiError
      && error.code === code && error.status === status && error.description === `Error ${status}`);
  }
  const html = client(() => ({ status: 502, text: '<html>Bad Gateway</html>' }));
  await assert.rejects(html.api.getMe(), { code: 'transient', status: 502 });
  const garbled = client(() => ({ status: 200, text: 'not json' }));
  await assert.rejects(garbled.api.getMe(), { code: 'invalid_response' });
});

test('the token is in no error', async () => {
  const echo = client(() => ({ status: 400, json: { ok: false, error_code: 400, description: `bad url ${BASE}/bot${TOKEN}/getMe` } }));
  await assert.rejects(echo.api.getMe(), (error) => !error.message.includes(TOKEN) && !error.description.includes(TOKEN));
  const network = createTelegramApiClient({
    token: TOKEN,
    baseUrl: BASE,
    fetchImpl: async (url) => { throw new TypeError(`fetch failed for ${url} (${encodeURIComponent(TOKEN)})`); },
  });
  await assert.rejects(network.getMe(), (error) => error.code === 'network'
    && !error.message.includes(TOKEN) && !error.message.includes(encodeURIComponent(TOKEN)) && error.message.includes('[redacted]'));
});

const SECRET = TOKEN.slice(TOKEN.indexOf(':') + 1);

test('the token is in no error in its lower-case percent-encoded form either', async () => {
  const lower = TOKEN.replace(':', '%3a');
  const network = createTelegramApiClient({
    token: TOKEN,
    baseUrl: BASE,
    fetchImpl: async () => { throw new TypeError(`connect failed: ${BASE}/bot${lower}/getUpdates`); },
  });
  await assert.rejects(network.getUpdates({ timeoutSeconds: 0 }), (error) => error.code === 'network'
    && !error.message.toLowerCase().includes(lower.toLowerCase())
    && !error.message.includes(SECRET)
    && !error.message.includes('123456%3a') && !error.message.includes('123456:')
    && error.message.includes('[redacted]'));
  const echo = client(() => ({ status: 400, json: { ok: false, error_code: 400, description: `bad url ${BASE}/bot${TOKEN.replace(':', '%3A')}/x` } }));
  await assert.rejects(echo.api.getMe(), (error) => !error.message.includes(SECRET) && !error.description.includes(SECRET));
});

test('redactTelegramToken takes out the token, its encoded forms and its secret alone', () => {
  assert.equal(redactTelegramToken(`a ${TOKEN} b`, TOKEN), 'a [redacted] b');
  assert.equal(redactTelegramToken(`a ${TOKEN.replace(':', '%3A')} b`, TOKEN), 'a [redacted] b');
  assert.equal(redactTelegramToken(`a ${TOKEN.replace(':', '%3a')} b`, TOKEN), 'a [redacted] b');
  // A fragment: the secret without its id, or cut off in a log line.
  assert.equal(redactTelegramToken(`tail ${SECRET}`, TOKEN), 'tail [redacted]');
  assert.equal(redactTelegramToken(`/bot123456%3A`, TOKEN), '/bot[redacted]');
  assert.equal(redactTelegramToken('nothing here', TOKEN), 'nothing here');
  assert.equal(redactTelegramToken('nothing here', ''), 'nothing here');
});

test('no request without a well-formed token', async () => {
  const fake = fakeTelegram();
  const api = createTelegramApiClient({ token: 'nope', baseUrl: BASE, fetchImpl: fake.fetchImpl });
  assert.equal(api.hasToken, false);
  await assert.rejects(api.getMe(), { code: 'not_configured' });
  assert.equal(fake.calls.length, 0);
});
