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
// - A link in mode `agent` (bot_session_links.mode, the owner's) lets the
//   session's agent decide instead: the final reply of a turn the user
//   started from Telegram (messages.via) or one the agent marked with
//   relay_tool notify forward_reply (replyMarks, by session, once per turn)
//   or one a Telegram prompt joined (tookTelegramPrompt), an error of
//   a Telegram-started turn, and an urgent card always; the rest by the
//   bot's flags, as for a session that is not linked. A marked turn's reply
//   goes in mode `all` too, even when the turn answers relay events.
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
// "Open OAR to answer it." A final reply and an error carry the agent's
// Markdown as Telegram formatting (message entities, renderNoticeMessage);
// card texts and buttons stay plain. The API client splits at 4096 units
// without cutting an entity, and sends a piece Telegram refuses (400) again
// as the same text without formatting, each link as "label (url)". Markdown
// that cannot be converted goes plain, as written.
//
// Each sent message is kept in bot_messages with its session and card, so a
// reply to it or a button press finds its way back (the inbound slice).
//
// Once a card that went out closes (cardClosed: answered, dismissed or
// withdrawn in OAR, or gone with its turn), each bot's last message about it
// is edited: its text as sent, a blank line, and one line saying how it
// closed (closedCardLine), without buttons. A bare card notice says only
// "Answered in OAR". The edit is queued behind the bot's sends, never
// awaited by whoever closed the card; a refusal from Telegram is logged once
// by the service and dropped. A message is edited at most once (the ledger,
// shared with the inbound side: the message a button press in Telegram
// answered keeps that press's edit). Only a close seen while the relay runs
// edits, so nothing is edited again after a restart. The text as sent is
// kept in memory (SENT_TEXT_MAX entries); after a restart it is rendered
// again from the card.

import { Buffer } from 'node:buffer';

import { TELEGRAM_CALLBACK_DATA_LIMIT, TELEGRAM_MESSAGE_LIMIT, chunkTelegramText } from '../../shared/telegram-api.mjs';
import { markdownToTelegram } from '../../shared/telegram-markdown.mjs';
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
export function shouldForward({ linked = false, mode = 'all', fromTelegram = false, marked = false, flags = {}, kind, urgent = false, uiOpen = false } = {}) {
  if (!Object.values(BOT_NOTICE_KINDS).includes(kind)) return false;
  if (linked && mode !== 'agent') return true;
  if (linked && kind === BOT_NOTICE_KINDS.reply && (fromTelegram || marked)) return true;
  if (linked && kind === BOT_NOTICE_KINDS.error && fromTelegram) return true;
  if (linked && urgent && kind !== BOT_NOTICE_KINDS.error) return true;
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

// The kinds whose text is the agent's Markdown, sent formatted.
const FORMATTED_KINDS = new Set([BOT_NOTICE_KINDS.reply, BOT_NOTICE_KINDS.error]);

/**
 * A notice as sent: `{ text, entities }`. A final reply and an error carry
 * the agent's Markdown as Telegram formatting (markdownToTelegram), the
 * session title above it plain; every other kind is renderNotice's plain
 * text with `entities: null`. Markdown that cannot be converted (too long,
 * too deeply nested, too costly, or anything that throws) goes as that plain
 * text too: the reply is never lost to its formatting.
 */
export function renderNoticeMessage(kind, options = {}) {
  if (!FORMATTED_KINDS.has(kind)) return { text: renderNotice(kind, options), entities: null };
  const raw = String(options.text ?? '').trim();
  let body;
  try {
    body = markdownToTelegram(kind === BOT_NOTICE_KINDS.error ? clip(raw, ERROR_TEXT_MAX) : raw);
  } catch {
    return { text: renderNotice(kind, options), entities: null };
  }
  if (!body.text) return { text: renderNotice(kind, { ...options, text: '' }), entities: [] };
  const title = clip(toText(options.title) || 'A session', TITLE_MAX);
  const prefix = kind === BOT_NOTICE_KINDS.reply ? `${title}\n\n` : `${title}: the turn failed.\n\n`;
  return {
    text: `${prefix}${body.text}`,
    entities: body.entities.map((entity) => ({ ...entity, offset: entity.offset + prefix.length })),
  };
}

// ── A closed card's message ────────────────────────────────────────────────

export const CARD_CLOSED_LINES = Object.freeze({
  answered: 'Answered in OAR',
  answeredInTelegram: 'Answered in Telegram',
  dismissed: 'Dismissed in OAR',
  withdrawn: 'Withdrawn by the agent',
});
// The answer shown on the line, in code points.
export const ANSWER_LINE_MAX = 300;
// The texts as sent, kept for the edit at close; the oldest go first.
export const SENT_TEXT_MAX = 2000;
export const LEDGER_MAX = 5000;
// The socket events a card closes with: a relay_tool ask, an agent's card,
// and the sweep's timed-out cards (by id).
const CLOSE_EVENTS = new Set(['relay_ask_updated', 'relay_question_updated', 'relay_question_changed']);
const WITHDRAWN_STATUSES = new Set(['withdrawn', 'cancelled', 'timed_out']);

/**
 * The line a closed card's message ends with; null while it is open (or its
 * status is not known here). `kind` is the message's (BOT_NOTICE_KINDS): a
 * bare card notice never shows the answer.
 */
export function closedCardLine({ status, kind, answer = '', via = '' } = {}) {
  const state = toText(status);
  if (state === 'answered') {
    const head = toText(via) === 'telegram' ? CARD_CLOSED_LINES.answeredInTelegram : CARD_CLOSED_LINES.answered;
    const text = kind === BOT_NOTICE_KINDS.card ? '' : toText(answer).replace(/\s+/g, ' ');
    return text ? `${head}: ${clip(text, ANSWER_LINE_MAX)}` : head;
  }
  if (state === 'dismissed') return CARD_CLOSED_LINES.dismissed;
  if (WITHDRAWN_STATUSES.has(state)) return CARD_CLOSED_LINES.withdrawn;
  return null;
}

/** The text as sent, a blank line and the line, the text cut so it fits one message. */
export function closedNoticeText(original, line) {
  const tail = `\n\n${line}`;
  let body = String(original ?? '').replace(/\s+$/, '');
  const room = TELEGRAM_MESSAGE_LIMIT - tail.length;
  if (body.length > room) {
    let cut = Math.max(0, room - 1);
    const code = body.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    body = `${body.slice(0, cut)}…`;
  }
  return `${body}${tail}`;
}

/**
 * A closed card from a socket event the relay emits, as cardClosed takes it,
 * or [] for any other event or a card still open: `{ id, status,
 * conversationId, prompt, choices, urgent, answer, via }`; a timed-out card
 * of the sweep has its id and status only.
 */
export function closedCardsOfEvent(event, payload) {
  if (!CLOSE_EVENTS.has(event) || !payload || typeof payload !== 'object') return [];
  if (event === 'relay_question_changed') {
    return (Array.isArray(payload.ids) ? payload.ids : []).map(toText).filter(Boolean).map((id) => ({ id, status: 'timed_out' }));
  }
  const card = event === 'relay_ask_updated' ? payload.ask : payload.question;
  if (!card || typeof card !== 'object' || !toText(card.id) || !toText(card.status) || card.status === 'pending') return [];
  const answer = [...new Set([card.choice, card.answer].map(toText).filter(Boolean))].join(' · ');
  return [{
    id: toText(card.id),
    status: toText(card.status),
    conversationId: toText(card.conversationId) || null,
    prompt: typeof card.prompt === 'string' ? card.prompt : null,
    choices: Array.isArray(card.choices) ? card.choices : [],
    urgent: card.urgency === 'now',
    answer,
    via: toText(card.answeredVia),
  }];
}

/**
 * The messages that are not edited again: each one edited at a close, and
 * the one a button press in Telegram answered (marked before the answer, so
 * the close it causes leaves it as the press edited it). The oldest go
 * first past `max`.
 */
export function createBotMessageLedger({ max = LEDGER_MAX } = {}) {
  const keys = new Set();
  const keyOf = (botId, chatId, messageId) => `${toText(botId)}:${toText(chatId)}:${Number(messageId)}`;
  return {
    has: (botId, chatId, messageId) => keys.has(keyOf(botId, chatId, messageId)),
    add(botId, chatId, messageId) {
      const key = keyOf(botId, chatId, messageId);
      keys.delete(key);
      keys.add(key);
      while (keys.size > max) keys.delete(keys.values().next().value);
    },
    delete: (botId, chatId, messageId) => keys.delete(keyOf(botId, chatId, messageId)),
    get size() { return keys.size; },
  };
}

/**
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db
 * @param {{ list: Function }} options.repository the bots (bot-repository.mjs)
 * @param {{ sendNotice: Function, editNotice?: Function }} options.botService telegram-bot-service.mjs
 * @param {{ record: Function, listForAsk?: Function }} [options.messages] bot-message-repository.mjs
 * @param {() => boolean} [options.hasActiveDevice] a browser has the app open; a throw counts as open
 * @param {{ take: Function }} [options.replyMarks] the turns notify forward_reply marked (telegram-bot-notify.mjs)
 * @param {ReturnType<typeof createBotMessageLedger>} [options.ledger] shared with the inbound side
 */
export function createBotOutbound({ db, repository, botService, messages = null, hasActiveDevice = () => false, replyMarks = null, logger = console, ledger = createBotMessageLedger() } = {}) {
  // botId → the promise of its last queued send: one bot's notices go out in order.
  const chains = new Map();
  const statements = {};
  // `${botId}:${chatId}:${messageId}` → { text, last }: a card's message as sent.
  const sentTexts = new Map();

  function prepared(name, sql) {
    if (!statements[name]) statements[name] = db.prepare(sql);
    return statements[name];
  }

  function warn(text) {
    try { logger?.warn?.(`[bots] ${text}`); } catch {}
  }

  // botId → the link's mode; every link reads `all` before migration 0078.
  function linkedBotIds(conversationId) {
    const id = toText(conversationId);
    if (!id) return new Map();
    try {
      return new Map(prepared('links', `SELECT * FROM ${BOT_SESSION_LINKS_TABLE} WHERE conversation_id = ?`).all(id).map((row) => [row.bot_id, row.mode || 'all']));
    } catch {
      return new Map();
    }
  }

  // The user wrote the turn's message in Telegram (messages.via, migration 0078).
  function fromTelegram(sourceMessageId) {
    const id = toText(sourceMessageId);
    if (!id) return false;
    try { return prepared('via', `SELECT via FROM messages WHERE id = ?`).get(id)?.via === 'telegram'; } catch { return false; }
  }

  // conversationId → when its last turn ended here (ISO), the bound of the next.
  const turnEnds = new Map();

  // Where the session's turn began: after its previous turn ended. The later
  // of the end seen here and the previous final reply stored (a steer's
  // settle stub is no turn's end; the reply of this turn, responseId, is left
  // out). '' when there was none: the session's first turn.
  function turnBound(conversationId, responseId) {
    let stored = '';
    try {
      stored = toText(prepared('lastReply', `
        SELECT MAX(timestamp) AS at FROM messages WHERE conversation_id = ? AND role = 'assistant' AND id <> ?
          AND COALESCE(kind, '') NOT IN ('absorbed', 'folded', 'stopped', 'answered-elsewhere')
      `).get(conversationId, toText(responseId))?.at);
    } catch {}
    const seen = turnEnds.get(conversationId) || '';
    return seen > stored ? seen : stored;
  }

  // A Telegram prompt joined this turn, whichever row it ends on (the Claude
  // worker ends a turn on its last steered row): a row of the session from
  // Telegram, queued since the turn's bound, that the turn took (processing
  // or done). One waiting for a turn of its own is pending; a failed or
  // parked one never joined. Only one turn runs per session.
  function tookTelegramPrompt(conversationId, responseId) {
    const id = toText(conversationId);
    if (!id) return false;
    try {
      return !!prepared('joinedVia', `
        SELECT 1 FROM queue q JOIN messages m ON m.id = q.id AND m.via = 'telegram'
        WHERE q.conversation_id = ? AND q.status IN ('processing', 'done') AND q.timestamp >= ? LIMIT 1
      `).get(id, turnBound(id, responseId));
    } catch {
      return false;
    }
  }

  function endTurn(conversationId) {
    const id = toText(conversationId);
    if (id) turnEnds.set(id, new Date().toISOString());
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

  function sentKey(botId, chatId, messageId) {
    return `${toText(botId)}:${toText(chatId)}:${Number(messageId)}`;
  }

  // A card's pieces as sent: the last one (the buttons' own) is the one edited at its close.
  function keepSentTexts(botId, result, text) {
    const pieces = chunkTelegramText(text);
    const sent = Array.isArray(result.messages) ? result.messages : [];
    sent.forEach((message, i) => {
      if (!message?.message_id) return;
      const key = sentKey(botId, result.chatId, message.message_id);
      sentTexts.delete(key);
      // A send cut short (`partial`): its last piece that went out is the one edited.
      sentTexts.set(key, { text: typeof message.text === 'string' ? message.text : (pieces[i] ?? ''), last: i === sent.length - 1 });
    });
    while (sentTexts.size > SENT_TEXT_MAX) sentTexts.delete(sentTexts.keys().next().value);
  }

  function record(botId, result, notice, text) {
    if (!messages || !result) return;
    if (notice.askId && (notice.kind === BOT_NOTICE_KINDS.ask || notice.kind === BOT_NOTICE_KINDS.card)) {
      try { keepSentTexts(botId, result, text); } catch {}
    }
    for (const message of result.messages || []) {
      try {
        messages.record({ botId, chatId: result.chatId, messageId: message?.message_id, conversationId: notice.conversationId, askId: notice.askId, kind: notice.kind });
      } catch (error) {
        warn(`bot ${botId}: a sent message could not be recorded: ${error?.message || error}`);
      }
    }
  }

  // An agent's card that timed out comes by its id alone: its prompt from its row.
  function questionPrompt(id) {
    try { return prepared('questionPrompt', `SELECT prompt FROM relay_questions WHERE id = ?`).get(id)?.prompt ?? null; } catch { return null; }
  }

  // The last piece of the card's message as it was sent, rendered again from the card.
  function renderedAgain(row, card) {
    if (row.kind === BOT_NOTICE_KINDS.card) return renderNotice(BOT_NOTICE_KINDS.card);
    const prompt = typeof card.prompt === 'string' ? card.prompt : questionPrompt(card.id);
    if (prompt === null) return null;
    const buttons = isRelayAskId(card.id) && !!askKeyboard(card.id, card.choices);
    const text = renderNotice(BOT_NOTICE_KINDS.ask, { title: conversationTitle(row.conversationId || card.conversationId), text: prompt, urgent: card.urgent === true, buttons });
    const pieces = chunkTelegramText(text);
    return pieces[pieces.length - 1] ?? null;
  }

  // One bot's messages about a closed card: the last of each chat is edited
  // once; every one of them is in the ledger after, edited or not.
  async function editClosed(botId, card) {
    let rows = [];
    try { rows = messages.listForAsk(botId, card.id) || []; } catch (error) {
      warn(`bot ${botId}: the messages of a closed card could not be read: ${error?.message || error}`);
      return 0;
    }
    const byChat = new Map();
    for (const row of rows) {
      if (row.kind !== BOT_NOTICE_KINDS.ask && row.kind !== BOT_NOTICE_KINDS.card) continue;
      if (!byChat.has(row.chatId)) byChat.set(row.chatId, []);
      byChat.get(row.chatId).push(row);
    }
    let edited = 0;
    for (const [chatId, list] of byChat) {
      const open = list.filter((row) => !ledger.has(botId, chatId, row.messageId));
      for (const row of list) ledger.add(botId, chatId, row.messageId);
      const known = open.filter((row) => sentTexts.get(sentKey(botId, chatId, row.messageId))?.last === true);
      const newest = list[list.length - 1];
      const targets = known.length ? known : (open.includes(newest) ? [newest] : []);
      for (const row of targets) {
        const line = closedCardLine({ status: card.status, kind: row.kind, answer: card.answer, via: card.via });
        const original = sentTexts.get(sentKey(botId, chatId, row.messageId))?.text ?? renderedAgain(row, card);
        if (!line || original === null) continue;
        if (await botService.editNotice(botId, { chatId, messageId: row.messageId, text: closedNoticeText(original, line) })) edited += 1;
      }
    }
    return edited;
  }

  /** Queues the edit of each bot's messages about a card that closed; resolves per bot (tests). */
  function cardClosed(card) {
    if (!card || typeof card !== 'object' || !toText(card.id)) return [];
    if (!closedCardLine({ status: card.status, kind: BOT_NOTICE_KINDS.card })) return [];
    if (typeof messages?.listForAsk !== 'function' || typeof botService?.editNotice !== 'function') return [];
    let bots = [];
    try { bots = repository.list(); } catch { return []; }
    const closed = { ...card, id: toText(card.id) };
    // Behind each bot's sends: a card that closes while its notice is still
    // on its way is edited once that notice has gone out.
    return bots.map((bot) => enqueue(bot.id, () => editClosed(bot.id, closed)));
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
    const targets = withChat.filter((bot) => !skipped.has(bot.id) && (!notice.agentOnly || linked.get(bot.id) === 'agent') && shouldForward({ linked: linked.has(bot.id), mode: linked.get(bot.id), fromTelegram: notice.fromTelegram, marked: notice.marked, flags: bot.flags, kind: notice.kind, urgent: notice.urgent, uiOpen: open }));
    if (!targets.length) return [];
    const { text, entities } = renderNoticeMessage(notice.kind, { ...notice.render, title: conversationTitle(notice.conversationId) });
    return targets.map((bot) => enqueue(bot.id, async () => {
      const result = await botService.sendNotice(bot.id, { text, entities, replyMarkup: notice.replyMarkup || null });
      record(bot.id, result, notice, text);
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
    turnComplete({ conversationId, messageId, sourceMessageId, text } = {}) {
      const marked = replyMarks?.take?.(conversationId) === true;
      const telegram = fromTelegram(sourceMessageId) || tookTelegramPrompt(conversationId, messageId);
      endTurn(conversationId);
      // A relay event's turn: only a mark, or a Telegram prompt for links in mode agent (mode all as before).
      const agentOnly = !marked && answersRelayEvents(sourceMessageId);
      if (agentOnly && !telegram) return [];
      return fanOut({ kind: BOT_NOTICE_KINDS.reply, conversationId, askId: null, fromTelegram: telegram, marked, agentOnly, render: { text } });
    },
    /** push.notifyTurnFailed: an error. */
    turnFailed({ conversationId, sourceMessageId, text } = {}) {
      replyMarks?.take?.(conversationId);
      endTurn(conversationId);
      if (answersRelayEvents(sourceMessageId)) return [];
      return fanOut({ kind: BOT_NOTICE_KINDS.error, conversationId, askId: null, fromTelegram: fromTelegram(sourceMessageId), render: { text } });
    },
    /** A card closed (closedCardsOfEvent's shape): its bots' messages are edited. */
    cardClosed,
    /** A socket event the relay emits: a card it closes is handed to cardClosed. */
    socketEvent(event, payload) {
      if (!CLOSE_EVENTS.has(event)) return;
      for (const card of closedCardsOfEvent(event, payload)) cardClosed(card);
    },
    ledger,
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
