'use strict';

// For the tests: a relay's approval card answered by a press in the bot's
// linked chat. The caller context's card (remote-relay-caller-context.mjs)
// waits on its poll; at each poll the harness presses the newest pending
// card once, with the callback data `press(card)` builds, through the bot's
// inbound (telegram-bot-inbound.mjs), which answers it with the Inbox's own
// answerQuestion (ask-user-routes.mjs). A card still pending after
// `maxPolls` polls is timed out, so a refused press never hangs a test.
// The tests build the callback data themselves; nothing here is outbound.

import Database from 'better-sqlite3';

import { questionExpiresAt } from '../../shared/question-timeout.mjs';
import { applySchema } from '../db-schema.mjs';
import { createBotRepository } from '../repositories/bot-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { registerAskUserRoutes } from '../routes/ask-user-routes.mjs';
import { createRemoteRelayCallerContext } from './remote-relay-caller-context.mjs';
import { createBotInbound } from './telegram-bot-inbound.mjs';

export const BOT_PRESS_CHAT = 4242;
export const BOT_PRESS_FOREIGN_CHAT = 9191;
export const BOT_PRESS_T0 = '2026-09-20T10:00:00.000Z';
export const BOT_PRESS_RELAY = Object.freeze({ id: 'self', name: 'relay-a', local: true });

function parse(value, fallback) {
  try { return JSON.parse(String(value ?? '')) ?? fallback; } catch { return fallback; }
}

function formatQuestionRow(row) {
  if (!row) return null;
  const envelope = parse(row.request, {});
  return {
    id: row.id,
    queueId: row.queue_id,
    conversationId: row.conversation_id,
    sdkSessionId: row.sdk_session_id || null,
    messageId: row.message_id,
    prompt: row.prompt,
    choices: parse(row.choices, []),
    context: envelope.context || null,
    allowFreeform: envelope.allowFreeform ?? true,
    status: row.status,
    answer: row.answer || null,
  };
}

/** The conversation with a running turn the card asks on (idempotent per id). */
export function seedBotPressTurn(db, { conversationId = 'conv-fixture-lead', turnId = `turn-${conversationId}` } = {}) {
  db.prepare(`INSERT OR IGNORE INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, 'Lead', 'ask', ?, ?)`)
    .run(conversationId, BOT_PRESS_T0, BOT_PRESS_T0);
  db.prepare(`
    INSERT OR IGNORE INTO runtime_sessions (id, conversation_id, sdk_session_id, runtime_key, model, provider_type, provider_model, created_at, last_used_at)
    VALUES (?, ?, ?, ?, 'claude-sonnet-5', 'claude', 'claude-sonnet-5', ?, ?)
  `).run(`rs-${conversationId}`, conversationId, `sdk-${conversationId}`, `key-${conversationId}`, BOT_PRESS_T0, BOT_PRESS_T0);
  db.prepare(`INSERT OR IGNORE INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, ?, 'user', 'go on', ?)`)
    .run(turnId, conversationId, BOT_PRESS_T0);
  db.prepare(`
    INSERT OR IGNORE INTO queue (id, conversation_id, model, relay_mode, text, status, timestamp, processing_at, owner_sdk_session_id, attempt_id)
    VALUES (?, ?, 'claude-sonnet-5', 'ask', 'go on', 'processing', ?, ?, ?, ?)
  `).run(turnId, conversationId, BOT_PRESS_T0, BOT_PRESS_T0, `sdk-${conversationId}`, `attempt-${turnId}`);
  return { conversationId, turnId };
}

/**
 * `press(card)`: the callback data for the pending card `{ id, choices }`
 * (null: no press; it may be async). `chatId`: the chat the press comes from.
 */
export function createBotPressHarness({ db = null, conversationId = 'conv-fixture-lead', press = null, chatId = BOT_PRESS_CHAT, maxPolls = 3, events = null } = {}) {
  const database = db || new Database(':memory:');
  if (!db) applySchema(database);
  seedBotPressTurn(database, { conversationId });

  const routes = { get() {}, post() {}, delete() {} };
  const { answerQuestion } = registerAskUserRoutes(routes, {
    auth: (_req, _res, next) => next(),
    io: { emit() {} },
    db: database,
    stmts: createQuestionRepository(database),
    uuidv4: () => 'follow-up-fixture',
    ts: () => BOT_PRESS_T0,
    questionExpiresAt,
    sanitizeRelayQuestionPrompt: ({ prompt }) => String(prompt || ''),
    sanitizeRelayQuestionRequest: () => null,
    sanitizeRelayQuestionContext: () => null,
    parseQuestionRequest: (value) => parse(value, null),
    normalizeQuestionChoices: (choices) => (Array.isArray(choices) ? choices.map(String) : []),
    formatQuestionRow,
    normalizeRelayMode: (mode) => String(mode || '').trim() || null,
    DEFAULT_RELAY_MODE: 'agent',
  });

  const bots = createBotRepository(database);
  bots.insert({ id: 'bot_fixture', name: 'bot_fixture', username: 'bot_fixture_test_bot' });
  bots.setChatId('bot_fixture', String(BOT_PRESS_CHAT));
  const lines = [];
  const logger = { log: (text) => lines.push(String(text)), warn: (text) => lines.push(String(text)) };
  const inbound = createBotInbound({ db: database, answerQuestion, logger, events, now: () => new Date(BOT_PRESS_T0) });
  const toasts = [];
  const api = {
    sendText: async () => [{ message_id: 1 }],
    answerCallbackQuery: async ({ text }) => { toasts.push(text); return true; },
    editMessageReplyMarkup: async () => true,
  };
  let updateId = 7000;
  /** One press of `data`, from `from` (the chat). */
  const pressData = (data, { from = chatId, messageId = 301 } = {}) => inbound.handleUpdate({
    bot: bots.get('bot_fixture'),
    api,
    update: { update_id: (updateId += 1), callback_query: { id: `cb-${updateId}`, data, message: { message_id: messageId, chat: { id: from, type: 'private' } } } },
  });

  const pressed = new Set();
  const polls = new Map();
  let cardCounter = 0;
  const context = createRemoteRelayCallerContext({
    db: database,
    repository: createRemoteRelayRepository(database),
    uuid: () => `card-fixture-${++cardCounter}`,
    now: () => new Date(BOT_PRESS_T0),
    logger,
    sleep: async () => {
      const pending = database.prepare(`SELECT * FROM relay_questions WHERE status = 'pending' ORDER BY rowid`).all();
      for (const row of pending) {
        if (!pressed.has(row.id) && typeof press === 'function') {
          pressed.add(row.id);
          const data = await press({ id: row.id, choices: parse(row.choices, []) });
          if (data) await pressData(data);
          continue;
        }
        const seen = (polls.get(row.id) || 0) + 1;
        polls.set(row.id, seen);
        if (seen >= maxPolls) database.prepare(`UPDATE relay_questions SET status = 'timed_out' WHERE id = ?`).run(row.id);
      }
    },
  });

  return {
    db: database,
    inbound,
    answerQuestion,
    requestApproval: context.requestApproval,
    callerContext: () => context.getCallerContext(conversationId),
    pressData,
    toasts,
    lines,
    card: (id) => database.prepare(`SELECT * FROM relay_questions WHERE id = ?`).get(id) || null,
    cards: () => database.prepare(`SELECT * FROM relay_questions ORDER BY rowid`).all(),
  };
}

/** The callback data that presses `label` on the card, `q:<id>:<n>`, with n the label's index. */
export function pressLabel(label) {
  return (card) => {
    const index = card.choices.indexOf(label);
    if (index < 0) throw new Error(`no choice "${label}" on the card: ${card.choices.join(', ')}`);
    return `q:${card.id}:${index}`;
  };
}
