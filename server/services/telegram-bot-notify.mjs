'use strict';

// relay_tool notify (shared/remote-relay-notify.mjs): a session's agent
// writes to the Telegram chat of the bots linked to its own session, in
// either link mode (bot_session_links.mode).
//
// - text goes now, as one message headed with the session's title ("Urgent
//   · " before it for urgency "now"), its Markdown as Telegram formatting as
//   in a final reply (telegram-bot-outbound.mjs renderNoticeMessage: plain
//   when it cannot be converted, and plain again on Telegram's 400 in the API
//   client), through each linked bot with a
//   linked chat. Each sent message is kept in bot_messages with the session
//   (kind `reply`), so a reply to it in Telegram comes back to the session as
//   a prompt (telegram-bot-inbound.mjs). At most NOTIFY_PER_HOUR texts per
//   session in an hour; the rest is refused.
// - forward_reply marks the session's running turn: its final reply then goes
//   through the linked bots once, when the turn ends (replyMarks, read by
//   telegram-bot-outbound.mjs). An error keeps the error rule.
//
// Refusals carry a code: NO_BOT_LINKED (no linked bot with a chat),
// SESSION_ARCHIVED, NO_RUNNING_TURN (forward_reply outside a turn),
// NOTIFY_RATE_LIMITED, BOT_SEND_FAILED (no bot sent the text).

import { BOT_SESSION_LINKS_TABLE, BOTS_TABLE } from '../migrations/0054-bots.mjs';
import { validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';
import { REMOTE_RELAY_NOTIFY_ACTION } from '../../shared/remote-relay-notify.mjs';
import { markdownToTelegram } from '../../shared/telegram-markdown.mjs';
import { SOURCE_LOCALE } from '../public/app/i18n-core.mjs';
import { tServer } from '../i18n.mjs';

export const BOT_NOTIFY_CODES = Object.freeze({
  noBotLinked: 'NO_BOT_LINKED',
  sessionArchived: 'SESSION_ARCHIVED',
  noRunningTurn: 'NO_RUNNING_TURN',
  rateLimited: 'NOTIFY_RATE_LIMITED',
  sendFailed: 'BOT_SEND_FAILED',
});
export const NOTIFY_PER_HOUR = 10;
const HOUR_MS = 60 * 60_000;
// A mark whose turn never ended (a worker gone) is dropped after this.
const MARK_KEEP_MS = 24 * HOUR_MS;
const TITLE_MAX = 120;

function toText(value) {
  return String(value ?? '').trim();
}

function clip(text, max) {
  const points = Array.from(String(text ?? ''));
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : points.join('');
}

/**
 * The sessions whose running turn's final reply an agent asked to forward:
 * mark(conversationId) during the turn, take(conversationId) at its end
 * (true once). By session, not by row: the turn may end on a row steered in
 * after the mark (the Claude worker ends it on its last steer).
 */
export function createBotReplyMarks({ now = () => Date.now() } = {}) {
  const marks = new Map();
  return {
    mark(conversationId) {
      const id = toText(conversationId);
      if (!id) return false;
      for (const [key, at] of marks) if (now() - at > MARK_KEEP_MS) marks.delete(key);
      marks.set(id, now());
      return true;
    },
    take(conversationId) {
      const id = toText(conversationId);
      const at = marks.get(id);
      marks.delete(id);
      return at !== undefined && now() - at <= MARK_KEEP_MS;
    },
  };
}

/**
 * The notice text: the session's title, then the agent's text. The heading
 * is in the bot's language (`locale`); the agent's text goes as written.
 * (The tool's answers and errors are the agent's, and stay English.)
 */
export function renderNotifyText({ title = '', text = '', urgent = false, locale = SOURCE_LOCALE } = {}) {
  const head = clip(toText(title) || tServer(locale, 'telegram.notify.aSession', 'A session'), TITLE_MAX);
  return `${urgent ? tServer(locale, 'telegram.notify.urgent', 'Urgent · {title}', { title: head }) : head}\n\n${text}`;
}

/**
 * The notice as sent: `{ text, entities }`, the agent's Markdown as Telegram
 * formatting after the plain heading (its entities shifted past it).
 * Markdown that cannot be converted goes as renderNotifyText, entities null.
 */
export function renderNotifyMessage({ title = '', text = '', urgent = false, locale = SOURCE_LOCALE } = {}) {
  let body;
  try {
    body = markdownToTelegram(text);
  } catch {
    return { text: renderNotifyText({ title, text, urgent, locale }), entities: null };
  }
  if (!body.text) return { text: renderNotifyText({ title, text, urgent, locale }), entities: null };
  const prefix = renderNotifyText({ title, text: '', urgent, locale });
  return { text: `${prefix}${body.text}`, entities: body.entities.map((entity) => ({ ...entity, offset: entity.offset + prefix.length })) };
}

/**
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db
 * @param {{ list: Function }} options.repository the bots (bot-repository.mjs)
 * @param {{ sendNotice: Function }} options.botService telegram-bot-service.mjs
 * @param {{ record: Function }} [options.messages] bot-message-repository.mjs
 * @param {{ mark: Function }} options.replyMarks createBotReplyMarks()
 */
export function createBotNotify({ db, repository, botService, messages = null, replyMarks, now = () => Date.now(), logger = console } = {}) {
  // conversationId → the times of its texts within the last hour.
  const sent = new Map();

  function warn(text) {
    try { logger?.warn?.(`[bots] ${text}`); } catch {}
  }

  function refuse(status, code, error) {
    return { status, body: { ok: false, code, error } };
  }

  /** Whether Telegram is set up on this relay: a bot with a linked chat. */
  function offered() {
    try { return !!db.prepare(`SELECT 1 FROM ${BOTS_TABLE} WHERE chat_id IS NOT NULL LIMIT 1`).get(); } catch { return false; }
  }

  function conversation(id) {
    try { return db.prepare('SELECT id, title, archived FROM conversations WHERE id = ? OR sdk_session_id = ? ORDER BY id = ? DESC LIMIT 1').get(id, id, id) || null; } catch { return null; }
  }

  function linkedBots(conversationId) {
    let ids;
    try {
      ids = new Set(db.prepare(`SELECT bot_id FROM ${BOT_SESSION_LINKS_TABLE} WHERE conversation_id = ?`).all(conversationId).map((row) => row.bot_id));
    } catch {
      return [];
    }
    let bots = [];
    try { bots = repository.list(); } catch { return []; }
    return bots.filter((bot) => ids.has(bot.id) && bot.chatId !== null && bot.chatId !== undefined);
  }

  // Whether the session has a turn running (a row of it processing).
  function hasRunningTurn(conversationId) {
    try {
      return !!db.prepare(`SELECT 1 FROM queue WHERE conversation_id = ? AND status = 'processing' LIMIT 1`).get(conversationId);
    } catch {
      return false;
    }
  }

  // A slot of the session's hour, taken before the send (so calls at once
  // cannot pass the limit) and given back when nothing went out.
  function takeRate(conversationId) {
    const at = now();
    const recent = (sent.get(conversationId) || []).filter((time) => at - time < HOUR_MS);
    sent.set(conversationId, recent);
    if (recent.length >= NOTIFY_PER_HOUR) return { retryAfterSeconds: Math.ceil((HOUR_MS - (at - recent[0])) / 1000) };
    recent.push(at);
    return { release: () => { const index = recent.lastIndexOf(at); if (index >= 0) recent.splice(index, 1); } };
  }

  async function sendText(bots, chat, { text, urgent }) {
    const names = [];
    for (const bot of bots) {
      let locale = SOURCE_LOCALE;
      try { locale = botService.localeOf?.(bot) || SOURCE_LOCALE; } catch {}
      const message = renderNotifyMessage({ title: chat.title, text, urgent, locale });
      let result = null;
      try { result = await botService.sendNotice(bot.id, message); } catch { result = null; }
      if (!result) continue;
      names.push(toText(bot.name) || (bot.username ? `@${bot.username}` : bot.id));
      for (const message of result.messages || []) {
        try {
          messages?.record?.({ botId: bot.id, chatId: result.chatId, messageId: message?.message_id, conversationId: chat.id, kind: 'reply' });
        } catch (error) {
          warn(`bot ${bot.id}: a notify message could not be recorded: ${error?.message || error}`);
        }
      }
    }
    return names;
  }

  /** One relay_tool notify call of a session (the route's): resolves `{ status, body }`, never throws. */
  async function call({ conversationId, args = {} } = {}) {
    const checked = validateRemoteRelayToolInput({ ...(args && typeof args === 'object' ? args : {}), action: REMOTE_RELAY_NOTIFY_ACTION });
    if (!checked.ok) return refuse(400, checked.code, checked.error);
    const chat = conversation(toText(conversationId));
    if (!chat) return refuse(404, BOT_NOTIFY_CODES.noBotLinked, 'This session is not linked to a Telegram bot.'); // i18n-ignore: agent text (a relay_tool notify result)
    if (chat.archived === 1) return refuse(409, BOT_NOTIFY_CODES.sessionArchived, 'This session is archived; its bots send nothing for it.'); // i18n-ignore: agent text (a relay_tool notify result)
    const bots = linkedBots(chat.id);
    if (!bots.length) return refuse(409, BOT_NOTIFY_CODES.noBotLinked, 'This session is not linked to a Telegram bot with a linked chat.'); // i18n-ignore: agent text (a relay_tool notify result)
    const { text = '', urgency, forward_reply: forwardReply = false } = checked.args;
    if (forwardReply && !hasRunningTurn(chat.id)) return refuse(409, BOT_NOTIFY_CODES.noRunningTurn, 'forward_reply needs a running turn of this session.');
    let slot = null;
    if (text) {
      slot = takeRate(chat.id);
      if (slot.retryAfterSeconds !== undefined) {
        const { retryAfterSeconds } = slot;
        return { status: 429, body: { ok: false, code: BOT_NOTIFY_CODES.rateLimited, error: `At most ${NOTIFY_PER_HOUR} notify messages per session in an hour. Try again in ${retryAfterSeconds} s.`, retryAfterSeconds } }; // i18n-ignore: agent text (a relay_tool notify result)
      }
    }
    if (forwardReply) replyMarks?.mark?.(chat.id);
    const marked = forwardReply ? { forwardReply: true } : {};
    if (!text) return { status: 200, body: { ok: true, summary: 'notify: this turn\'s final reply goes to Telegram when it ends', ...marked } };
    const names = await sendText(bots, chat, { text, urgent: urgency === 'now' });
    if (!names.length) slot.release();
    if (!names.length) return { status: 502, body: { ok: false, code: BOT_NOTIFY_CODES.sendFailed, error: 'No linked bot could send the message; see the relay log.', ...marked } }; // i18n-ignore: agent text (a relay_tool notify result)
    return { status: 200, body: { ok: true, summary: `notify → ${names.join(', ')}`, sent: names, ...marked } };
  }

  return { call, offered };
}
