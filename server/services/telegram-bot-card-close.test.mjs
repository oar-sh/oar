import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createBotMessageRepository } from '../repositories/bot-message-repository.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { TELEGRAM_MESSAGE_LIMIT, createTelegramApiClient } from '../../shared/telegram-api.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import {
  ANSWER_LINE_MAX,
  CARD_CLOSED_LINES,
  closedCardLine,
  closedCardsOfEvent,
  closedNoticeText,
  createBotMessageLedger,
  createBotOutbound,
  renderNotice,
} from './telegram-bot-outbound.mjs';
import { watchCardCloses, wireTelegramBots } from './telegram-bot-wiring.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';

// A card that went out to a bot closes in OAR: the bot's message about it is
// edited once. Every Telegram call goes to a fake fetch: nothing here reaches
// a network, and the tokens are fake.
const TOKEN_A = '123456:TEST-not-a-real-token';
const TOKEN_B = '654321:TEST-not-a-real-token-two';
const BASE = 'https://telegram.test';
const CHAT_A = 4242;
const CHAT_B = 5353;
const NIGHT = 'conv-fixture-night';
const AT = '2026-12-12T00:00:00.000Z';
const QUESTION_ID = '9b0c3a52-7d1e-4f2a-9c11-0a1b2c3d4e5f';

// sendMessage gets a new message id; the edits and the press's calls are
// answered ok. `fail(method, body)` returns a Telegram error to answer with.
function fakeTelegram() {
  const calls = [];
  let next = 100;
  const fake = { calls, fail: null, hold: null };
  fake.fetchImpl = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'getUpdates') {
      return new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    if (method === 'sendMessage' && fake.hold) await fake.hold;
    const failure = fake.fail ? fake.fail(method, body) : null;
    if (failure) return { ok: false, status: failure.error_code, text: async () => JSON.stringify(failure) };
    const result = method === 'sendMessage' ? { message_id: (next += 1), chat: { id: body.chat_id }, text: body.text } : true;
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result }) };
  };
  return fake;
}

function fakePush() {
  return { notifyQuestion() {}, notifyAsk() {}, notifyTurnComplete() {}, notifyTurnFailed() {} };
}

// The real wiring, the real relay ask service and a fake socket server: each
// close the service announces reaches the bots through the watched emit.
function setup({ bots = [['bot_a', TOKEN_A, CHAT_A]], flags = null, relayName = undefined } = {}) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 'Night build', ?, ?)`).run(NIGHT, AT, AT);
  const tokens = new Map();
  const secrets = { botToken: (id) => tokens.get(id) || '', setBotToken: (id, token) => tokens.set(id, token), deleteBotToken: (id) => tokens.delete(id), botTokenIds: () => [...tokens.keys()] };
  const telegram = fakeTelegram();
  const emitted = [];
  const io = { emit(event, payload) { emitted.push({ event, payload }); return true; } };
  const push = fakePush();
  let counter = 0;
  const relayAsks = createRelayAskService({
    db,
    emit: (event, payload) => io.emit(event, payload),
    notifyAsk: (card) => push.notifyAsk(card),
    newId: () => `ask_fixture${String(++counter).padStart(2, '0')}`,
    logger: { log() {}, warn() {} },
  });
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)) };
  const noop = () => {};
  const app = new Proxy({}, { get: () => noop });
  const wired = wireTelegramBots(app, { auth: noop, db, ownerSecretStore: secrets, push, io, relayAsks, logger, fetchImpl: telegram.fetchImpl, hook: { baseUrl: '' }, relayName });
  const repository = createBotRepository(db);
  for (const [id, token, chatId] of bots) {
    repository.insert({ id, name: id, username: `${id}_test_bot` });
    tokens.set(id, token);
    repository.setChatId(id, String(chatId));
    if (flags) repository.setFlags(id, flags);
    db.prepare(`INSERT INTO bot_session_links (bot_id, conversation_id, is_default, created_at) VALUES (?, ?, 1, ?)`).run(id, NIGHT, AT);
  }
  wired.start();
  const settle = () => wired.outbound.settled();
  const of = (method) => telegram.calls.filter((call) => call.method === method);
  const api = createTelegramApiClient({ token: TOKEN_A, fetchImpl: telegram.fetchImpl, baseUrl: BASE });
  let updateId = 1000;
  const press = (data, messageId) => wired.inbound.handleUpdate({
    bot: repository.get('bot_a'),
    api,
    update: { update_id: (updateId += 1), callback_query: { id: `cb-${updateId}`, data, message: { message_id: messageId, chat: { id: CHAT_A, type: 'private' } } } },
  });
  const reply = (text, toMessageId) => wired.inbound.handleUpdate({
    bot: repository.get('bot_a'),
    api,
    update: { update_id: (updateId += 1), message: { message_id: (updateId += 1), chat: { id: CHAT_A, type: 'private' }, text, reply_to_message: { message_id: toMessageId } } },
  });
  const ask = (extra = {}) => relayAsks.create({ conversationId: NIGHT, createdBy: NIGHT, question: 'Which database?', options: ['Postgres', 'SQLite'], ...extra });
  return { db, io, push, relayAsks, wired, telegram, lines, emitted, settle, of, press, reply, ask, logger };
}

const ASKS = tEn('telegram.notice.asks', { title: 'Night build' });
const ASKED = `${ASKS}\n\nWhich database?`;
// The closing lines, in English.
const CLOSED = {
  answered: tEn('telegram.closed.answered'),
  inTelegram: tEn('telegram.closed.answeredInTelegram'),
  dismissed: tEn('telegram.closed.dismissed'),
  withdrawn: tEn('telegram.closed.withdrawn'),
  expired: tEn('telegram.closed.expired'),
};
const ANSWER_IN_OAR = tEn('telegram.notice.answerInOar');

// ── The pieces ───────────────────────────────────────────────────────────────

test('the closing line: the answer, a dismissal, a withdrawal; a bare card shows no answer; an open card has none', () => {
  assert.equal(closedCardLine({ status: 'answered', kind: 'ask', answer: 'Postgres' }), `${CLOSED.answered}: Postgres`);
  assert.equal(closedCardLine({ status: 'answered', kind: 'ask', answer: '  two\n lines ' }), `${CLOSED.answered}: two lines`);
  assert.equal(closedCardLine({ status: 'answered', kind: 'ask', answer: '' }), CARD_CLOSED_LINES.answered);
  assert.equal(closedCardLine({ status: 'answered', kind: 'ask', answer: 'Yes', via: 'telegram' }), `${CLOSED.inTelegram}: Yes`);
  assert.equal(closedCardLine({ status: 'answered', kind: 'card', answer: 'approve' }), CLOSED.answered);
  assert.equal(closedCardLine({ status: 'dismissed', kind: 'ask' }), CLOSED.dismissed);
  for (const status of ['withdrawn', 'cancelled', 'timed_out']) assert.equal(closedCardLine({ status, kind: 'ask' }), CLOSED.withdrawn, status);
  for (const status of ['pending', '', 'unknown']) assert.equal(closedCardLine({ status, kind: 'ask' }), null, status);
  const long = closedCardLine({ status: 'answered', kind: 'ask', answer: 'x'.repeat(1000) });
  assert.equal(Array.from(long).length, `${CLOSED.answered}: `.length + ANSWER_LINE_MAX);
  assert.ok(long.endsWith('…'));
});

test('the edited text keeps the text as sent and fits one message, never cutting a surrogate pair', () => {
  assert.equal(closedNoticeText('Hello\n\n', CLOSED.dismissed), `Hello\n\n${CLOSED.dismissed}`);
  const full = closedNoticeText('a'.repeat(TELEGRAM_MESSAGE_LIMIT), CLOSED.dismissed);
  assert.equal(full.length, TELEGRAM_MESSAGE_LIMIT);
  assert.ok(full.endsWith(`…\n\n${CLOSED.dismissed}`));
  const emoji = closedNoticeText('😀'.repeat(TELEGRAM_MESSAGE_LIMIT), CLOSED.dismissed);
  assert.ok(emoji.length <= TELEGRAM_MESSAGE_LIMIT);
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(emoji), 'no lone high surrogate');
});

test('the socket events a card closes with; open cards and other events give nothing', () => {
  assert.deepEqual(closedCardsOfEvent('relay_ask_updated', { ask: { id: 'ask_fixture01', status: 'answered', conversationId: NIGHT, prompt: 'Q?', choices: ['A'], urgency: 'now', choice: 'A', answer: 'because', answeredVia: 'telegram' } }), [
    { id: 'ask_fixture01', status: 'answered', conversationId: NIGHT, prompt: 'Q?', choices: ['A'], urgent: true, answer: 'A · because', via: 'telegram' },
  ]);
  assert.deepEqual(closedCardsOfEvent('relay_question_updated', { question: { id: QUESTION_ID, status: 'cancelled', conversationId: NIGHT, prompt: 'P', choices: [], answer: null } })[0].status, 'cancelled');
  assert.deepEqual(closedCardsOfEvent('relay_question_changed', { expired: 2, ids: ['q1', 'q2'] }), [{ id: 'q1', status: 'timed_out', expired: true }, { id: 'q2', status: 'timed_out', expired: true }]);
  assert.deepEqual(closedCardsOfEvent('relay_question_changed', { expired: 1 }), []);
  assert.deepEqual(closedCardsOfEvent('relay_ask_updated', { ask: { id: 'ask_fixture01', status: 'pending' } }), []);
  assert.deepEqual(closedCardsOfEvent('relay_question', { question: { id: 'q1', status: 'answered' } }), []);
  assert.deepEqual(closedCardsOfEvent('relay_ask_updated', null), []);
});

test('the ledger forgets its oldest past its bound', () => {
  const ledger = createBotMessageLedger({ max: 2 });
  ledger.add('b', 1, 1);
  ledger.add('b', 1, 2);
  ledger.add('b', 1, 3);
  assert.equal(ledger.has('b', 1, 1), false);
  assert.equal(ledger.has('b', '1', 3), true);
  assert.equal(ledger.size, 2);
});

test('the watched emit: the emit runs first and keeps its value; a throw of the bots stays out; wrapped once', () => {
  const seen = [];
  const io = { emit: (event) => `sent ${event}` };
  watchCardCloses(io, (event, payload) => { seen.push([event, payload]); throw new Error('bots broke'); });
  const once = io.emit;
  watchCardCloses(io, () => seen.push('twice'));
  assert.equal(io.emit, once);
  assert.equal(io.emit('relay_ask_updated', { n: 1 }), 'sent relay_ask_updated');
  assert.deepEqual(seen, [['relay_ask_updated', { n: 1 }]]);
});

// ── Each close route edits ──────────────────────────────────────────────────

test('a relay_tool ask answered in OAR: its message gets the answer and loses its buttons', async () => {
  const ctx = setup();
  const card = ctx.ask();
  await ctx.settle();
  const [sent] = ctx.of('sendMessage');
  assert.ok(sent.body.reply_markup.inline_keyboard.length, 'sent with buttons');
  const answered = ctx.relayAsks.answer(card.id, { choice: 'Postgres' });
  assert.equal(answered.status, 'answered', 'the answer returns before any edit');
  assert.equal(ctx.of('editMessageText').length, 0, 'queued, not awaited');
  await ctx.settle();
  const edits = ctx.of('editMessageText');
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].body, { chat_id: String(CHAT_A), message_id: 101, text: `${ASKED}\n\n${CLOSED.answered}: Postgres`, reply_markup: { inline_keyboard: [] } });
  ctx.wired.dispose();
});

test('a relay_tool ask dismissed, and one withdrawn by its agent', async () => {
  const ctx = setup();
  const first = ctx.ask();
  const second = ctx.ask({ question: 'Ship it?' });
  await ctx.settle();
  ctx.relayAsks.dismiss(first.id);
  ctx.relayAsks.withdraw(second.id, { byConversationId: NIGHT });
  await ctx.settle();
  const edits = ctx.of('editMessageText').map((call) => [call.body.message_id, call.body.text]);
  assert.deepEqual(edits, [
    [101, `${ASKED}\n\n${CLOSED.dismissed}`],
    [102, `${ASKS}\n\nShip it?\n\n${CLOSED.withdrawn}`],
  ]);
  ctx.wired.dispose();
});

test('an agent\'s plain question: answered, and one gone with its turn, and one timed out by the sweep', async () => {
  const ctx = setup();
  const question = (id, prompt) => ({ id, conversationId: NIGHT, prompt, choices: [], context: { source: 'AskUserQuestion' } });
  ctx.push.notifyQuestion(question(QUESTION_ID, 'Which colour?'));
  ctx.push.notifyQuestion(question('q-fixture-2', 'Which size?'));
  ctx.push.notifyQuestion(question('q-fixture-3', 'Which font?'));
  await ctx.settle();
  assert.equal(ctx.of('sendMessage').length, 3);
  ctx.io.emit('relay_question_updated', { question: { ...question(QUESTION_ID, 'Which colour?'), status: 'answered', answer: 'Blue' } });
  ctx.io.emit('relay_question_updated', { question: { ...question('q-fixture-2', 'Which size?'), status: 'cancelled', answer: null } });
  ctx.io.emit('relay_question_changed', { expired: 1, ids: ['q-fixture-3'] });
  await ctx.settle();
  assert.deepEqual(ctx.of('editMessageText').map((call) => call.body.text), [
    `${ASKS}\n\nWhich colour?\n\n${ANSWER_IN_OAR}\n\n${CLOSED.answered}: Blue`,
    `${ASKS}\n\nWhich size?\n\n${ANSWER_IN_OAR}\n\n${CLOSED.withdrawn}`,
    `${ASKS}\n\nWhich font?\n\n${ANSWER_IN_OAR}\n\n${CLOSED.withdrawn}`,
  ]);
  ctx.wired.dispose();
});

test('a bare-notice card (an approval) once resolved: "Answered in OAR" and nothing of its content', async () => {
  const ctx = setup();
  const approval = { id: QUESTION_ID, conversationId: NIGHT, prompt: 'Run rm -rf build?', choices: ['Approve', 'Deny'], context: { variant: 'approval' } };
  ctx.push.notifyQuestion(approval);
  await ctx.settle();
  assert.equal(ctx.of('sendMessage')[0].body.text, renderNotice('card'));
  ctx.io.emit('relay_question_updated', { question: { ...approval, status: 'answered', answer: 'Approve' } });
  await ctx.settle();
  const [edit] = ctx.of('editMessageText');
  assert.equal(edit.body.text, `${renderNotice('card')}\n\n${CLOSED.answered}`);
  assert.doesNotMatch(edit.body.text, /rm -rf|Approve/);
  ctx.wired.dispose();
});

test('every bot that got the card has its message edited; a card never forwarded edits nothing', async () => {
  const ctx = setup({ bots: [['bot_a', TOKEN_A, CHAT_A], ['bot_b', TOKEN_B, CHAT_B]] });
  const card = ctx.ask();
  await ctx.settle();
  ctx.relayAsks.answer(card.id, { answer: 'MySQL, really' });
  ctx.io.emit('relay_question_updated', { question: { id: 'q-never-sent', conversationId: NIGHT, prompt: 'P', status: 'answered', answer: 'x' } });
  await ctx.settle();
  assert.deepEqual(ctx.of('editMessageText').map((call) => [call.body.chat_id, call.body.text]).sort(), [
    [String(CHAT_A), `${ASKED}\n\n${CLOSED.answered}: MySQL, really`],
    [String(CHAT_B), `${ASKED}\n\n${CLOSED.answered}: MySQL, really`],
  ]);
  ctx.wired.dispose();
});

// ── Approval cards (forwardApprovals) ───────────────────────────────────────

const SUMMARY = 'Write notes.md in /home/dev/demo on relay B';
const APPROVAL = (id) => ({ id, conversationId: NIGHT, prompt: 'Run rm -rf build?', choices: ['Allow', 'Deny'], context: { source: 'remote_relay', variant: 'write', summary: SUMMARY } });
// The session and relay lines under an approval card's summary.
const SESSION_RELAY = `${tEn('telegram.notice.sessionLine', { title: 'Night build' })}\n${tEn('telegram.notice.relayLine', { name: 'relay A' })}`;
const APPROVAL_TEXT = `${tEn('telegram.approval.write')}\n${SUMMARY}\n\n${SESSION_RELAY}`;
const approvalSetup = () => setup({ flags: { forwardApprovals: true }, relayName: () => 'relay A' });

test('an approval card settled in OAR: its message shows the answer, its buttons go', async () => {
  const ctx = approvalSetup();
  ctx.push.notifyQuestion(APPROVAL(QUESTION_ID));
  await ctx.settle();
  const [sent] = ctx.of('sendMessage');
  assert.equal(sent.body.text, APPROVAL_TEXT);
  assert.equal(sent.body.reply_markup.inline_keyboard.length, 2);
  ctx.io.emit('relay_question_updated', { question: { ...APPROVAL(QUESTION_ID), status: 'answered', answer: 'Allow' } });
  await ctx.settle();
  const edits = ctx.of('editMessageText');
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0].body, { chat_id: String(CHAT_A), message_id: 101, text: `${APPROVAL_TEXT}\n\n${CLOSED.answered}: Allow`, reply_markup: { inline_keyboard: [] } });
  assert.doesNotMatch(edits[0].body.text, /rm -rf/);
  ctx.wired.dispose();
});

test('an approval card withdrawn by its agent, and one that expired', async () => {
  const ctx = approvalSetup();
  ctx.push.notifyQuestion(APPROVAL(QUESTION_ID));
  ctx.push.notifyQuestion(APPROVAL('q-fixture-expiring'));
  await ctx.settle();
  ctx.io.emit('relay_question_updated', { question: { ...APPROVAL(QUESTION_ID), status: 'cancelled', answer: null } });
  ctx.io.emit('relay_question_changed', { expired: 1, ids: ['q-fixture-expiring'] });
  await ctx.settle();
  assert.deepEqual(ctx.of('editMessageText').map((call) => [call.body.message_id, call.body.text, call.body.reply_markup]), [
    [101, `${APPROVAL_TEXT}\n\n${CLOSED.withdrawn}`, { inline_keyboard: [] }],
    [102, `${APPROVAL_TEXT}\n\n${CLOSED.expired}`, { inline_keyboard: [] }],
  ]);
  ctx.io.emit('relay_question_changed', { expired: 1, ids: ['q-fixture-expiring'] });
  await ctx.settle();
  assert.equal(ctx.of('editMessageText').length, 2, 'a stale close changes nothing');
  ctx.wired.dispose();
});

test('a pipeline card answered on a paired relay says who settled it; a loop guard dismissed; after a restart the text is rendered again', async () => {
  const ctx = approvalSetup();
  const gate = ctx.relayAsks.createPipelineCard({ conversationId: NIGHT, runId: 'run_fixture', system: 'pipeline_gate', question: 'Release step build?', options: ['Release', 'Stop'] });
  const guard = ctx.relayAsks.createLoopGuardCard({ conversationId: NIGHT, question: 'Schedule "Nightly sweep" fired 12 times; let it go on?', options: ['Allow once', 'Stop'] });
  await ctx.settle();
  const sent = ctx.of('sendMessage').map((call) => call.body.text);
  assert.deepEqual(sent, [
    `${tEn('telegram.approval.pipelineGate')}\nRelease step build?\n\n${SESSION_RELAY}`,
    `${tEn('telegram.notice.urgent', { title: tEn('serverCommon.approval.loopGuard') })}\nSchedule "Nightly sweep" fired 12 times; let it go on?\n\n${SESSION_RELAY}`,
  ]);
  ctx.relayAsks.answer(gate, { choice: 'Release', via: 'relay B' });
  await ctx.settle();
  assert.deepEqual(ctx.of('editMessageText').map((call) => call.body.text), [`${sent[0]}\n\n${tEn('telegram.closed.answeredFrom', { relay: 'relay B' })}: Release`]);

  // A fresh outbound over the same database: what a restart leaves.
  const edits = [];
  const botService = { sendNotice: async () => null, editNotice: async (botId, edit) => { edits.push(edit.text); return true; } };
  const fresh = createBotOutbound({ db: ctx.db, repository: createBotRepository(ctx.db), botService, messages: createBotMessageRepository(ctx.db), logger: ctx.logger, relayName: () => 'relay A' });
  ctx.relayAsks.dismiss(guard.id);
  fresh.socketEvent('relay_ask_updated', { ask: ctx.relayAsks.get(guard.id) });
  await fresh.settled();
  assert.deepEqual(edits, [`${sent[1]}\n\n${CLOSED.dismissed}`]);
  ctx.wired.dispose();
});

// ── Failures, doubles, presses ───────────────────────────────────────────────

test('a Telegram refusal of the edit is logged once and does not break or delay the answer', async () => {
  for (const description of ['Bad Request: message is not modified', 'Bad Request: message to edit not found', 'Forbidden: bot was blocked by the user']) {
    const ctx = setup();
    const card = ctx.ask();
    await ctx.settle();
    ctx.telegram.fail = (method) => (method === 'editMessageText' ? { ok: false, error_code: description.startsWith('Forbidden') ? 403 : 400, description } : null);
    assert.equal(ctx.relayAsks.answer(card.id, { choice: 'SQLite' }).status, 'answered');
    await ctx.settle();
    assert.equal(ctx.of('editMessageText').length, 1, 'tried once, not again');
    assert.equal(ctx.lines.filter((line) => line.includes('could not be edited')).length, 1, description);
    assert.ok(!ctx.lines.some((line) => line.includes('TEST-not-a-real-token')), 'no token in the log');
    ctx.io.emit('relay_ask_updated', { ask: ctx.relayAsks.get(card.id) });
    await ctx.settle();
    assert.equal(ctx.of('editMessageText').length, 1, 'a failed edit is not repeated');
    ctx.wired.dispose();
  }
});

test('the same close announced twice edits once', async () => {
  const ctx = setup();
  const card = ctx.ask();
  await ctx.settle();
  ctx.relayAsks.answer(card.id, { choice: 'Postgres' });
  const closed = ctx.relayAsks.get(card.id);
  ctx.io.emit('relay_ask_updated', { ask: closed });
  await ctx.settle();
  ctx.io.emit('relay_ask_updated', { ask: closed });
  await ctx.settle();
  assert.equal(ctx.of('editMessageText').length, 1);
  ctx.wired.dispose();
});

test('a press in Telegram keeps its own edit (buttons off) and is not edited again; a stale press after a close edit says what settled it', async () => {
  const ctx = setup();
  const pressed = ctx.ask();
  await ctx.settle();
  await ctx.press(`a:${pressed.id}:1`, 101);
  await ctx.settle();
  assert.equal(ctx.relayAsks.get(pressed.id).status, 'answered');
  assert.equal(ctx.of('editMessageReplyMarkup').length, 1, 'the press takes the buttons off');
  assert.equal(ctx.of('editMessageText').length, 0, 'and the close does not edit it twice');

  const other = ctx.ask({ question: 'Ship it?' });
  await ctx.settle();
  ctx.relayAsks.answer(other.id, { choice: 'SQLite' });
  await ctx.settle();
  assert.equal(ctx.of('editMessageText').length, 1);
  await ctx.press(`a:${other.id}:0`, 102);
  await ctx.settle();
  const toasts = ctx.of('answerCallbackQuery');
  assert.equal(toasts.at(-1).body.text, tEn('telegram.inbound.alreadySettled', { outcome: 'SQLite' }), 'settled in OAR already: what it was settled with');
  assert.equal(ctx.of('editMessageReplyMarkup').length, 1, 'no edit for the stale press');
  ctx.wired.dispose();
});

test('a press that is not taken leaves its message to the close edit', async () => {
  const ctx = setup();
  const card = ctx.ask();
  await ctx.settle();
  await ctx.press(`a:${card.id}:7`, 101);
  assert.equal(ctx.relayAsks.get(card.id).status, 'pending');
  ctx.relayAsks.dismiss(card.id);
  await ctx.settle();
  assert.deepEqual(ctx.of('editMessageText').map((call) => call.body.text), [`${ASKED}\n\n${CLOSED.dismissed}`]);
  ctx.wired.dispose();
});

test('a typed reply in Telegram answers the card, and its message says so', async () => {
  const ctx = setup();
  const card = ctx.ask();
  await ctx.settle();
  await ctx.reply('Whatever is fastest', 101);
  await ctx.settle();
  assert.equal(ctx.relayAsks.get(card.id).status, 'answered');
  assert.deepEqual(ctx.of('editMessageText').map((call) => call.body.text), [`${ASKED}\n\n${CLOSED.inTelegram}: Whatever is fastest`]);
  ctx.wired.dispose();
});

// ── Size, order, restart ─────────────────────────────────────────────────────

test('a card split over several messages: only the last is edited, within 4096 units', async () => {
  const ctx = setup();
  const prompt = `${'word '.repeat(1500)}end`;
  const card = { id: QUESTION_ID, conversationId: NIGHT, prompt, choices: [], context: { source: 'AskUserQuestion' } };
  ctx.push.notifyQuestion(card);
  await ctx.settle();
  const sends = ctx.of('sendMessage');
  assert.ok(sends.length >= 2);
  ctx.io.emit('relay_question_updated', { question: { ...card, status: 'answered', answer: 'y'.repeat(5000) } });
  await ctx.settle();
  const edits = ctx.of('editMessageText');
  assert.equal(edits.length, 1);
  assert.equal(edits[0].body.message_id, 100 + sends.length, 'the last piece');
  assert.ok(edits[0].body.text.startsWith(sends.at(-1).body.text));
  assert.ok(edits[0].body.text.length <= TELEGRAM_MESSAGE_LIMIT);
  ctx.wired.dispose();
});

test('a card that closes while its notice is still on its way is edited once the notice went out', async () => {
  const ctx = setup();
  let release;
  ctx.telegram.hold = new Promise((resolve) => { release = resolve; });
  const card = ctx.ask();
  ctx.relayAsks.answer(card.id, { choice: 'SQLite' });
  release();
  await ctx.settle();
  assert.deepEqual(ctx.of('editMessageText').map((call) => call.body.text), [`${ASKED}\n\n${CLOSED.answered}: SQLite`]);
  ctx.wired.dispose();
});

test('after a restart (no text kept in memory) the text is rendered again from the card', async () => {
  const ctx = setup();
  const card = ctx.ask({ urgency: 'now' });
  await ctx.settle();
  // A fresh outbound over the same database: what a restart leaves.
  const repository = createBotRepository(ctx.db);
  const edits = [];
  const botService = { sendNotice: async () => null, editNotice: async (botId, edit) => { edits.push({ botId, ...edit }); return true; } };
  const fresh = createBotOutbound({ db: ctx.db, repository, botService, messages: createBotMessageRepository(ctx.db), logger: ctx.logger });
  ctx.relayAsks.dismiss(card.id);
  fresh.socketEvent('relay_ask_updated', { ask: ctx.relayAsks.get(card.id) });
  await fresh.settled();
  assert.deepEqual(edits, [{ botId: 'bot_a', chatId: String(CHAT_A), messageId: 101, text: `${tEn('telegram.notice.urgent', { title: ASKS })}\n\nWhich database?\n\n${CLOSED.dismissed}` }]);
  assert.equal(edits[0].text.replace(new RegExp(`\n\n${escapeRe(CLOSED.dismissed)}$`), ''), ctx.of('sendMessage')[0].body.text, 'the same text as sent');
  ctx.wired.dispose();
});

test('the bots stopped: nothing is edited and nothing throws', async () => {
  const ctx = setup();
  const card = ctx.ask();
  await ctx.settle();
  ctx.wired.dispose();
  ctx.relayAsks.answer(card.id, { choice: 'Postgres' });
  await ctx.settle();
  assert.equal(ctx.of('editMessageText').length, 0);
});

test('a chat unlinked from the bot gets no further edits, nor a chat linked in its place', async () => {
  const ctx = setup();
  const first = ctx.ask();
  const second = ctx.ask({ question: 'Which cache?' });
  await ctx.settle();
  assert.equal(ctx.of('sendMessage').length, 2);
  ctx.wired.botService.unlinkChat('bot_a');
  ctx.relayAsks.answer(first.id, { choice: 'Postgres' });
  await ctx.settle();
  assert.equal(ctx.of('editMessageText').length, 0, 'unlinked: no edit');
  createBotRepository(ctx.db).setChatId('bot_a', String(CHAT_B));
  ctx.relayAsks.dismiss(second.id);
  await ctx.settle();
  assert.equal(ctx.of('editMessageText').length, 0, 'another chat linked now: the old chat still gets no edit');
  assert.equal(await ctx.wired.botService.editNotice('bot_a', { chatId: CHAT_B, messageId: 999, text: 'x' }), true, 'the linked chat itself is still edited');
});

// server-runtime.mjs boots a server on import: its wiring is pinned by source.
test('server-runtime hands the socket server to wireTelegramBots, so closes in OAR reach the bots', async () => {
  const fs = await import('node:fs');
  const source = fs.readFileSync(new URL('../server-runtime.mjs', import.meta.url), 'utf8');
  const call = source.match(/wireTelegramBots\(app, \{([^\n]*)\}\);/);
  assert.ok(call, 'the wireTelegramBots call is on one line');
  assert.match(call[1], /(?:^|[\s,{])io(?:\s*:\s*io)?\s*(?:,|$)/, 'io is passed');
});
