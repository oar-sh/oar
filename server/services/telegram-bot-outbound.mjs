'use strict';

// The bots' notices to Telegram (docs/plans/bot-interface.md, slice 5).
//
// decorateBotNotices() wraps the push service's notifyQuestion, notifyAsk,
// notifyTurnComplete and notifyTurnFailed: each call runs the web push as
// before (its return value is what the caller gets, unchanged) and then hands
// the same notice to the bots. The bots' sends are queued, never awaited by
// the push: a Telegram failure, or a send that hangs, cannot break or delay
// a push or the turn behind it.
//
// Which bot takes a notice:
// - A session linked to the bot (bot_session_links) sends everything: the
//   final reply of each turn, its ask cards and its errors. Its flags do not
//   apply. While that session is archived the bot sends nothing for it (the
//   link stays, and it sends again on unarchive); a bot not linked to it
//   keeps to its flags.
// - Any other session sends by the bot's flags (Settings → Bots): an urgent
//   card (a relay_tool ask of urgency "now") when "forward urgent cards" is
//   on; every ask card when "forward all ask cards" is on; a failed turn when
//   "forward errors" is on; and nothing at all while a browser has the app
//   open when "skip while UI is open" is on. A turn's reply never.
// - A bot with no linked chat sends nothing.
// A turn that answers relay events sends nothing, as it pushes nothing.
//
// Only a plain ask card (isPlainAskCard: a relay_tool ask, an agent's question)
// goes out with its text. A relay_tool ask also gets one inline button per
// option (an agent's question gets "Answer it in OAR." instead), callback data
// `a:<id>:<n>`; when that is longer than Telegram's 64 bytes, `m:<n>`, and the
// press finds its card by the message (bot_messages). Every other card (an
// approval of any variant, the loop guard, a Safety check, a tool permission,
// a plan, a form, a person-only card, and any kind not known here) gets the
// bare card notice: no buttons, none of its text, no session title, only
// "Open OAR to answer it." Every message is plain text, split at 4096 units by
// the API client.
//
// Each sent message is kept in bot_messages with its session and card, so a
// reply to it or a button press finds its way back (the inbound slice).

import { Buffer } from 'node:buffer';

import { TELEGRAM_CALLBACK_DATA_LIMIT } from '../../shared/telegram-api.mjs';
import { BOT_SESSION_LINKS_TABLE } from '../migrations/0054-bots.mjs';
import { isRelayAskId } from '../../shared/relay-asks.mjs';
import { botFlags } from './telegram-bot-service.mjs';

export const BOT_NOTICE_KINDS = Object.freeze({ reply: 'reply', ask: 'ask', card: 'card', error: 'error' });
export const OPEN_IN_OAR_TEXT = 'Open OAR to answer it.';
export const EMPTY_REPLY_TEXT = '(The reply has no text; open OAR to see it.)';
// The text on a button; the answer is its option's number, so a cut label is safe.
export const BUTTON_TEXT_MAX = 60;
export const MAX_BUTTONS = 20;
const ERROR_TEXT_MAX = 2000;
const TITLE_MAX = 120;
const DECORATED = Symbol.for('oar.botNotices');
// The `context.source` of an agent's plain question, by worker: Claude's and
// Claude Cloud's AskUserQuestion (shared/ask-user-bridge.mjs), Copilot's user
// input and its ask tool, Cursor's ask_user. Nothing else is a plain ask.
const PLAIN_ASK_SOURCES = new Set(['AskUserQuestion', 'onUserInputRequest', 'relay-ask-user-tool', 'ask_user']);

function toText(value) {
  return String(value ?? '').trim();
}

function parseJson(value) {
  if (typeof value !== 'string' || !value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

// A formatted question's context, or a stored row's (in its request envelope).
function cardContext(card) {
  if (card.context && typeof card.context === 'object') return card.context;
  const envelope = typeof card.request === 'string' ? parseJson(card.request) : card.request;
  return envelope && typeof envelope === 'object' && envelope.context && typeof envelope.context === 'object'
    ? envelope.context
    : null;
}

// A form (a requested schema): it is answered in OAR.
function hasForm(card) {
  return [card.requestSchema, card.requestedSchema, card.request_schema]
    .some((schema) => (typeof schema === 'string' ? !!parseJson(schema) : !!schema && typeof schema === 'object'));
}

/**
 * An allowlist: whether a card is a plain ask, the only kind sent with its
 * text and buttons. A relay_tool ask without a source, or an agent's question
 * from a source above; either with no variant, kind, form or person-only
 * mark. Every other card, a new or unknown one included, is not.
 */
export function isPlainAskCard(card) {
  if (!card || typeof card !== 'object') return false;
  const context = cardContext(card);
  if (hasForm(card)) return false;
  if (context && (toText(context.variant) || toText(context.kind) || context.personOnly === true)) return false;
  if (isRelayAskId(card.id)) return !context || !toText(context.source);
  return !!context && PLAIN_ASK_SOURCES.has(toText(context.source));
}

function clip(text, max) {
  const points = Array.from(String(text ?? ''));
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : points.join('');
}

/**
 * An option's callback data: `a:<askId>:<n>` while it fits Telegram's 64
 * bytes, else `m:<n>` (the card is then found by the message it is on).
 */
export function askCallbackData(askId, index) {
  const id = toText(askId);
  const n = Math.max(0, Math.trunc(Number(index) || 0));
  const full = `a:${id}:${n}`;
  if (id && Buffer.byteLength(full, 'utf8') <= TELEGRAM_CALLBACK_DATA_LIMIT) return full;
  return `m:${n}`;
}

/** One button per option, in a row of its own; null when there is none. */
export function askKeyboard(askId, options) {
  const rows = (Array.isArray(options) ? options : [])
    .map((option, n) => ({ label: toText(option), n }))
    .filter(({ label }) => label)
    .slice(0, MAX_BUTTONS)
    .map(({ label, n }) => [{ text: clip(label, BUTTON_TEXT_MAX), callback_data: askCallbackData(askId, n) }]);
  return rows.length ? { inline_keyboard: rows } : null;
}

/**
 * Whether a bot takes a notice. `kind` is one of BOT_NOTICE_KINDS; `linked`
 * whether the notice's session is linked to the bot; `uiOpen` whether a
 * browser has the app open.
 */
export function shouldForward({ linked = false, flags = {}, kind, urgent = false, uiOpen = false } = {}) {
  if (!Object.values(BOT_NOTICE_KINDS).includes(kind)) return false;
  if (linked) return true;
  const f = botFlags(flags);
  if (f.skipWhileUiOpen && uiOpen) return false;
  if (kind === BOT_NOTICE_KINDS.reply) return false;
  if (kind === BOT_NOTICE_KINDS.error) return f.forwardErrors;
  if (urgent && f.forwardUrgent) return true;
  return f.forwardAllAsks;
}

/** The plain text of a notice. */
export function renderNotice(kind, { title = '', text = '', urgent = false, buttons = false } = {}) {
  const head = clip(toText(title) || 'A session', TITLE_MAX);
  const body = String(text ?? '').trim();
  if (kind === BOT_NOTICE_KINDS.reply) return `${head}\n\n${body || EMPTY_REPLY_TEXT}`;
  if (kind === BOT_NOTICE_KINDS.error) return `${head}: the turn failed.${body ? `\n\n${clip(body, ERROR_TEXT_MAX)}` : ''}`;
  if (kind === BOT_NOTICE_KINDS.card) return `A card waits that only you can answer. ${OPEN_IN_OAR_TEXT}`;
  const ask = `${urgent ? 'Urgent · ' : ''}${head} asks:\n\n${body || '(no text)'}`;
  return buttons ? ask : `${ask}\n\nAnswer it in OAR.`;
}

/**
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db
 * @param {{ list: Function }} options.repository the bots (bot-repository.mjs)
 * @param {{ sendNotice: Function }} options.botService telegram-bot-service.mjs
 * @param {{ record: Function }} [options.messages] bot-message-repository.mjs
 * @param {() => boolean} [options.hasActiveDevice] a browser has the app open; a throw counts as open
 */
export function createBotOutbound({ db, repository, botService, messages = null, hasActiveDevice = () => false, logger = console } = {}) {
  // botId → the promise of its last queued send: one bot's notices go out in order.
  const chains = new Map();
  const statements = {};

  function prepared(name, sql) {
    if (!statements[name]) statements[name] = db.prepare(sql);
    return statements[name];
  }

  function warn(text) {
    try { logger?.warn?.(`[bots] ${text}`); } catch {}
  }

  function linkedBotIds(conversationId) {
    const id = toText(conversationId);
    if (!id) return new Set();
    try {
      return new Set(prepared('links', `SELECT bot_id FROM ${BOT_SESSION_LINKS_TABLE} WHERE conversation_id = ?`).all(id).map((row) => row.bot_id));
    } catch {
      return new Set();
    }
  }

  function isArchived(conversationId) {
    const id = toText(conversationId);
    if (!id) return false;
    try { return prepared('archived', `SELECT archived FROM conversations WHERE id = ?`).get(id)?.archived === 1; } catch { return false; }
  }

  function conversationTitle(conversationId) {
    const id = toText(conversationId);
    if (!id) return '';
    try { return toText(prepared('title', `SELECT title FROM conversations WHERE id = ?`).get(id)?.title); } catch { return ''; }
  }

  // The message that started a turn is the relay's event row: a watcher's turn.
  function answersRelayEvents(sourceMessageId) {
    const id = toText(sourceMessageId);
    if (!id) return false;
    try { return toText(prepared('kind', `SELECT kind FROM messages WHERE id = ?`).get(id)?.kind) === 'relay-event'; } catch { return false; }
  }

  function uiOpen() {
    try { return hasActiveDevice() === true; } catch { return true; }
  }

  function enqueue(botId, task) {
    const before = chains.get(botId) || Promise.resolve();
    const next = before.then(task).catch((error) => {
      warn(`bot ${botId}: a notice failed: ${error?.message || error}`);
      return null;
    });
    chains.set(botId, next);
    void next.then(() => { if (chains.get(botId) === next) chains.delete(botId); });
    return next;
  }

  function record(botId, result, notice) {
    if (!messages || !result) return;
    for (const message of result.messages || []) {
      try {
        messages.record({ botId, chatId: result.chatId, messageId: message?.message_id, conversationId: notice.conversationId, askId: notice.askId, kind: notice.kind });
      } catch (error) {
        warn(`bot ${botId}: a sent message could not be recorded: ${error?.message || error}`);
      }
    }
  }

  /** Queues the notice for each bot that takes it; resolves per bot (tests). */
  function fanOut(notice) {
    let bots = [];
    try { bots = repository.list(); } catch { return []; }
    const withChat = bots.filter((bot) => bot.chatId !== null && bot.chatId !== undefined);
    if (!withChat.length) return [];
    const linked = linkedBotIds(notice.conversationId);
    // Skip while archived: the bots linked to it send nothing for it.
    const skipped = linked.size && isArchived(notice.conversationId) ? linked : new Set();
    const open = withChat.some((bot) => botFlags(bot.flags).skipWhileUiOpen) ? uiOpen() : false;
    const targets = withChat.filter((bot) => !skipped.has(bot.id) && shouldForward({ linked: linked.has(bot.id), flags: bot.flags, kind: notice.kind, urgent: notice.urgent, uiOpen: open }));
    if (!targets.length) return [];
    const text = renderNotice(notice.kind, { ...notice.render, title: conversationTitle(notice.conversationId) });
    return targets.map((bot) => enqueue(bot.id, async () => {
      const result = await botService.sendNotice(bot.id, { text, replyMarkup: notice.replyMarkup || null });
      record(bot.id, result, notice);
      return result;
    }));
  }

  function askNotice(card, { urgent }) {
    const askId = toText(card.id) || null;
    if (!isPlainAskCard(card)) {
      return fanOut({ kind: BOT_NOTICE_KINDS.card, conversationId: card.conversationId, askId, urgent, render: {} });
    }
    // Buttons only on a relay_tool ask: an agent's question is answered in OAR.
    const replyMarkup = askId && isRelayAskId(askId) ? askKeyboard(askId, card.choices) : null;
    return fanOut({
      kind: BOT_NOTICE_KINDS.ask,
      conversationId: card.conversationId,
      askId,
      urgent,
      replyMarkup,
      render: { text: card.prompt, urgent, buttons: !!replyMarkup },
    });
  }

  return {
    /** push.notifyQuestion: an agent's question, an approval, a permission. */
    question(card) {
      if (!card || typeof card !== 'object') return [];
      return askNotice(card, { urgent: false });
    },
    /** push.notifyAsk: a relay_tool ask, with its urgency. */
    ask(card) {
      if (!card || typeof card !== 'object') return [];
      return askNotice(card, { urgent: card.urgency === 'now' });
    },
    /** push.notifyTurnComplete: the final reply, to linked sessions' bots. */
    turnComplete({ conversationId, sourceMessageId, text } = {}) {
      if (answersRelayEvents(sourceMessageId)) return [];
      return fanOut({ kind: BOT_NOTICE_KINDS.reply, conversationId, askId: null, render: { text } });
    },
    /** push.notifyTurnFailed: an error. */
    turnFailed({ conversationId, sourceMessageId, text } = {}) {
      if (answersRelayEvents(sourceMessageId)) return [];
      return fanOut({ kind: BOT_NOTICE_KINDS.error, conversationId, askId: null, render: { text } });
    },
    /** Resolves once every queued send has ended (tests, shutdown). */
    settled: () => Promise.all([...chains.values()]),
  };
}

/**
 * Wraps the push service's notify* calls in place, so every caller (each
 * looks them up on the object at call time; none keeps a destructured copy)
 * also reaches the bots. The original runs first and its value or throw is
 * the caller's, unchanged; the bots' part is queued and its errors stay
 * here. A second call changes nothing.
 */
export function decorateBotNotices(push, outbound) {
  if (!push || typeof push !== 'object' || !outbound || push[DECORATED]) return push;
  const handlers = {
    notifyQuestion: outbound.question,
    notifyAsk: outbound.ask,
    notifyTurnComplete: outbound.turnComplete,
    notifyTurnFailed: outbound.turnFailed,
  };
  for (const [name, handler] of Object.entries(handlers)) {
    const original = push[name];
    if (typeof original !== 'function' || typeof handler !== 'function') continue;
    push[name] = function notifyWithBots(...args) {
      try {
        return original.apply(push, args);
      } finally {
        try { handler(...args); } catch {}
      }
    };
  }
  Object.defineProperty(push, DECORATED, { value: true });
  return push;
}
