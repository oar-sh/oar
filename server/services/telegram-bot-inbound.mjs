'use strict';

// What the linked Telegram chat sends to a bot (docs/plans/bot-interface.md,
// slice 6). The poll (telegram-bot-service.mjs) has already dropped every
// other chat; handleUpdate checks the chat once more and takes:
//
// - A button press (callback data `a:<askId>:<n>`, or `m:<n>` whose card is
//   found by the message it is on, bot_messages). Only a plain ask card is
//   answered from Telegram (an allowlist, read again at the press: the card
//   may have closed or not be what the button says). A relay_tool ask is
//   answered with relayAsks.answer(id, { choice, via: 'telegram' }). Every
//   other card (an agent's question, an approval, the loop guard, a card
//   another relay mirrors, a several-choice card, anything not known here)
//   is left open and the press gets "Answer this one in OAR.".
// - A reply to a bot message: to a card's message it is a typed answer to
//   that card, under the same allowlist; to a turn's reply or an error it is
//   a prompt to that message's session.
// - A command: /sessions, /use <n|name>, /status, /help. Any other command
//   gets the short help.
// - Any other text: a prompt to the bot's default session.
//
// A button press and a text that is no command also raise the relay event
// bot_message_received (bot-message-events.mjs), once the update is handled:
// a second listener, which never changes what happened to the message.
//
// An archived session keeps its links, but nothing goes to it while it is
// archived: a plain text with an archived default, a reply to its message and
// /use on it get a short refusal, and nothing is queued. /sessions and
// /status mark it. Answering a card is not a prompt and stays as it is.
//
// A prompt goes through this relay's own API (remote-relay-loopback.mjs →
// POST /api/message) with the target session's own agent token, so it is
// held to what an agent's send may do there (no relay unlocks by mention,
// the composer draft and saved model untouched, plan-only kept) and steers
// a running turn as any send does. It is marked in-process as the user's own
// words from Telegram (via 'telegram'), so it stores no agent origin and the
// session is told who wrote it. Its message id comes from the update, so
// an update Telegram delivers twice is one message. Nothing is echoed when
// it went in, except when the chat's last notice came from another linked
// session: then one line names the default that took it (the person was
// reading the other one, and the text would seem lost). A failure is told in
// the chat. The token never comes here: the poll hands in a client that
// holds it.

import crypto from 'node:crypto';

import { isRelayAskId } from '../../shared/relay-asks.mjs';
import { TELEGRAM_CALLBACK_ANSWER_LIMIT } from '../../shared/telegram-api.mjs';
import { BOT_SESSION_LINKS_TABLE } from '../migrations/0054-bots.mjs';
import { botMessageDetail } from './bot-message-events.mjs';
import { REMOTE_RELAY_LOOPBACK_VIA } from './remote-relay-inbound.mjs';
import { isPlainAskCard } from './telegram-bot-outbound.mjs';

export const ANSWER_IN_OAR_TEXT = 'Answer this one in OAR.';
export const CARD_CLOSED_TEXT = 'This card is closed.';
export const NO_DEFAULT_TEXT = 'No default session. Link a session to this bot in OAR, or pick one with /use.';
export const ONLY_TEXT_TEXT = 'Only text messages are taken.';
export const ARCHIVED_DEFAULT_TEXT = 'The default session is archived. Pick another with /use, or unarchive it in OAR.';
export const ARCHIVED_SESSION_TEXT = 'That session is archived. Unarchive it in OAR first.';
export const HELP_TEXT = [
  'Write a message: it goes to the default session.',
  'Reply to a message of mine: it goes to that message\'s session, or answers its card.',
  '/sessions: the linked sessions',
  '/use <number or name>: pick the default session',
  '/status: the default session and what waits',
  '/help: this text',
].join('\n');
/** The line after a plain text that went to the default while another linked session wrote last. */
export function sentToDefaultText(defaultTitle, otherTitle) {
  return `Sent to ${clip(defaultTitle || 'the default session', TITLE_MAX)}, the default session. `
    + `To write to ${clip(otherTitle || 'another session', TITLE_MAX)}, reply to its message or pick it with /use.`;
}
// Telegram's own commands are /lower-case; a bot name may follow (@name).
const COMMAND_RE = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,64})?(?:\s+([\s\S]*))?$/;
const CALLBACK_RE = /^(?:a:(.+):(\d{1,3})|m:(\d{1,3}))$/;
const TEXT_MAX = 100_000;
const TITLE_MAX = 80;
const ERROR_MAX = 200;
const LIST_MAX = 30;
const SEEN_UPDATES_MAX = 500; // the presses and card replies kept to drop a redelivery

function toText(value) {
  return String(value ?? '').trim();
}

function clip(text, max) {
  const points = Array.from(String(text ?? ''));
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : points.join('');
}

/** `{ askId, index }` for `a:<id>:<n>`, `{ byMessage: true, index }` for `m:<n>`, else null. */
export function parseCallbackData(data) {
  const match = CALLBACK_RE.exec(String(data ?? ''));
  if (!match) return null;
  if (match[3] !== undefined) return { askId: null, byMessage: true, index: Number(match[3]) };
  return { askId: match[1], byMessage: false, index: Number(match[2]) };
}

/** The label of the button a callback query pressed, from its message's keyboard; '' when not found. */
export function buttonLabel(query) {
  const rows = query?.message?.reply_markup?.inline_keyboard;
  for (const row of Array.isArray(rows) ? rows : []) {
    for (const button of Array.isArray(row) ? row : []) {
      if (button?.callback_data === query.data && typeof button.text === 'string') return button.text;
    }
  }
  return '';
}

/** `{ name, args }` (name lower-case) for a command, else null. */
export function parseCommand(text) {
  const match = COMMAND_RE.exec(String(text ?? '').trim());
  return match ? { name: match[1].toLowerCase(), args: toText(match[2]) } : null;
}

/** A UUID-shaped message id from the update, so a redelivered update is one message. */
export function promptMessageId(botId, chatId, updateId) {
  const hex = crypto.createHash('sha256').update(`telegram:${botId}:${chatId}:${updateId}`).digest('hex');
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The one place that says whether Telegram may answer a card. `card` is a
 * relay ask as relayAsks.get() shapes it (null: none here). An agent's
 * question (a relay_questions row) is never answered from here (see the
 * slice's open point); its id does not reach relayAsks.
 * Resolves `{ ok: true, ask }` or `{ ok: false, text }`.
 */
export function cardAnswerableFromTelegram(askId, card) {
  // The single refusal point for an agent's question (and a forged or stale id
  // that is no relay ask): answered in OAR only, for 0.9.42.
  if (!isRelayAskId(askId)) return { ok: false, text: ANSWER_IN_OAR_TEXT };
  if (!card) return { ok: false, text: CARD_CLOSED_TEXT };
  // A mirror of another relay's ask, or the relay's own card (the loop guard).
  if (card.relayId || toText(card.system)) return { ok: false, text: ANSWER_IN_OAR_TEXT };
  if (!isPlainAskCard(card) || card.context?.multiSelect === true) return { ok: false, text: ANSWER_IN_OAR_TEXT };
  if (card.status !== 'pending') return { ok: false, text: CARD_CLOSED_TEXT };
  return { ok: true, ask: card };
}

/**
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db
 * @param {{ find: Function }} [options.messages] bot-message-repository.mjs
 * @param {{ get: Function, answer: Function }} [options.relayAsks] relay-ask-service.mjs
 * @param {{ request: Function }} [options.loopback] remote-relay-loopback.mjs
 * @param {{ has: Function, add: Function, delete: Function }} [options.ledger] the messages not edited at a close (telegram-bot-outbound.mjs)
 * @param {{ recordBotMessage: Function }} [options.events] relay-event-service.mjs: bot_message_received
 */
export function createBotInbound({ db, messages = null, relayAsks = null, loopback = null, logger = console, ledger = null, events = null } = {}) {
  const statements = {};

  function prepared(name, sql) {
    if (!statements[name]) statements[name] = db.prepare(sql);
    return statements[name];
  }

  function warn(text) {
    try { logger?.warn?.(`[bots] ${text}`); } catch {}
  }

  // ── Session links (bot_session_links), this module's only SQL on them ─────

  const links = {
    /** The bot's linked sessions that are live, the default first, then by title. */
    list(botId) {
      try {
        return prepared('links', `
          SELECT l.conversation_id AS id, l.is_default AS isDefault, c.title AS title, c.archived AS archived
          FROM ${BOT_SESSION_LINKS_TABLE} l JOIN conversations c ON c.id = l.conversation_id
          WHERE l.bot_id = ? AND COALESCE(c.status, 'active') <> 'deleted'
          ORDER BY l.is_default DESC, c.title COLLATE NOCASE, l.created_at
        `).all(botId).map((row) => ({ id: row.id, title: toText(row.title) || 'Untitled', isDefault: row.isDefault === 1, archived: row.archived === 1 }));
      } catch {
        return [];
      }
    },
    defaultOf(botId) {
      return links.list(botId).find((link) => link.isDefault) || null;
    },
    /** Makes a linked session the default, in one transaction; false when it is not linked. */
    setDefault(botId, conversationId) {
      try {
        return db.transaction(() => {
          const linked = prepared('linked', `SELECT 1 FROM ${BOT_SESSION_LINKS_TABLE} WHERE bot_id = ? AND conversation_id = ?`).get(botId, conversationId);
          if (!linked) return false;
          prepared('clearDefault', `UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 0 WHERE bot_id = ? AND is_default = 1`).run(botId);
          prepared('setDefault', `UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 1 WHERE bot_id = ? AND conversation_id = ?`).run(botId, conversationId);
          return true;
        })();
      } catch (error) {
        warn(`bot ${botId}: the default session could not be set: ${error?.message || error}`);
        return false;
      }
    },
  };

  function isArchived(conversationId) {
    try {
      return prepared('archived', `SELECT archived FROM conversations WHERE id = ?`).get(conversationId)?.archived === 1;
    } catch {
      return false;
    }
  }

  function isWorking(conversationId) {
    try {
      return !!prepared('working', `SELECT 1 FROM queue WHERE conversation_id = ? AND status = 'processing' LIMIT 1`).get(conversationId);
    } catch {
      return false;
    }
  }

  function pendingAskCount(conversationIds) {
    if (!conversationIds.length) return 0;
    try {
      const marks = conversationIds.map(() => '?').join(', ');
      return Number(db.prepare(`SELECT COUNT(*) AS n FROM relay_asks WHERE status = 'pending' AND conversation_id IN (${marks})`).get(...conversationIds)?.n) || 0;
    } catch {
      return 0;
    }
  }

  function readAsk(askId) {
    try { return relayAsks?.get?.(askId) || null; } catch { return null; }
  }

  // ── Sending back ──────────────────────────────────────────────────────────

  async function say(ctx, text, { replyTo = null } = {}) {
    try {
      await ctx.api.sendText({ chatId: ctx.chatId, text, replyToMessageId: replyTo, signal: ctx.signal });
    } catch (error) {
      warn(`bot ${ctx.bot.id}: an answer could not be sent (${error?.code || 'error'}): ${error?.message || error}`);
    }
  }

  async function toast(ctx, callbackQueryId, text) {
    try {
      await ctx.api.answerCallbackQuery({ callbackQueryId, text: clip(text, TELEGRAM_CALLBACK_ANSWER_LIMIT) });
    } catch (error) {
      warn(`bot ${ctx.bot.id}: a button press could not be acknowledged (${error?.code || 'error'})`);
    }
  }

  // ── Cards ─────────────────────────────────────────────────────────────────

  /** Answers the card (an option by its number, or typed text); `{ ok, text }` to show. */
  function answerCard(askId, { index = null, answer = '' } = {}) {
    const verdict = cardAnswerableFromTelegram(askId, isRelayAskId(askId) ? readAsk(askId) : null);
    if (!verdict.ok) return { ok: false, text: verdict.text };
    const { ask } = verdict;
    const options = Array.isArray(ask.options) ? ask.options : Array.isArray(ask.choices) ? ask.choices : [];
    const choice = index === null ? '' : toText(options[index]);
    if (index !== null && !choice) return { ok: false, text: ANSWER_IN_OAR_TEXT };
    try {
      relayAsks.answer(ask.id, { ...(choice ? { choice } : {}), ...(answer ? { answer } : {}), via: 'telegram' });
      // The ask's session now (a compaction moves pending asks on), not the card's row.
      return { ok: true, text: choice ? `Answered: ${choice}` : 'Answered.', choice, sessionId: toText(ask.conversationId) };
    } catch (error) {
      if (error?.code === 'closed' || error?.code === 'notFound') return { ok: false, text: CARD_CLOSED_TEXT };
      if (error?.code === 'invalid') return { ok: false, text: clip(`Not taken: ${toText(error.message)}`, ERROR_MAX) };
      warn(`ask ${clip(ask.id, 40)}: the answer from Telegram was not taken: ${error?.message || error}`);
      return { ok: false, text: ANSWER_IN_OAR_TEXT };
    }
  }

  // The bot message `messageId` of the chat (bot_messages), or null.
  function sentOf(ctx, messageId) {
    try { return messageId ? messages?.find?.(ctx.bot.id, ctx.chatId, messageId) || null : null; } catch { return null; }
  }

  async function handleCallback(ctx, query) {
    const parsed = parseCallbackData(query.data);
    const message = query.message;
    let askId = parsed?.askId || null;
    if (parsed?.byMessage) askId = sentOf(ctx, message?.message_id)?.askId || null;
    if (!parsed || !askId) {
      await toast(ctx, query.id, ANSWER_IN_OAR_TEXT);
      return;
    }
    // The press edits its own message (the buttons go): the close it causes
    // leaves this one as it is (telegram-bot-outbound.mjs cardClosed). Marked
    // before the answer, whose close is seen at once; taken back if it fails.
    const pressed = message?.message_id ? [ctx.bot.id, ctx.chatId, message.message_id] : null;
    const marked = !!pressed && !!ledger && !ledger.has(...pressed);
    if (marked) ledger.add(...pressed);
    const result = answerCard(askId, { index: parsed.index });
    // Only an answer that was taken reached a session.
    heard(ctx, { ...(result.choice ? { text: result.choice } : {}), ...(result.ok ? { sessionId: result.sessionId || sentOf(ctx, message?.message_id)?.conversationId } : {}) });
    if (marked && !result.ok) ledger.delete(...pressed);
    await toast(ctx, query.id, result.text);
    if (result.ok && message?.message_id) {
      try {
        await ctx.api.editMessageReplyMarkup({ chatId: ctx.chatId, messageId: message.message_id, replyMarkup: null });
      } catch (error) {
        warn(`bot ${ctx.bot.id}: the buttons could not be taken off (${error?.code || 'error'})`);
      }
    }
  }

  // ── Prompts ───────────────────────────────────────────────────────────────

  async function prompt(ctx, conversationId, text, title = '') {
    if (!loopback?.request) {
      await say(ctx, 'Prompts from Telegram are not available on this relay.');
      return false;
    }
    try {
      await loopback.request(null, 'POST', '/api/message', {
        body: { conversationId, text, messageId: promptMessageId(ctx.bot.id, ctx.chatId, ctx.updateId) },
        caller: { conversationId },
        // The user's own words from the linked chat, not an agent's: set here
        // in-process, never by anything the request carries.
        via: REMOTE_RELAY_LOOPBACK_VIA.telegram,
      });
      heard(ctx, { sessionId: conversationId });
      return true;
    } catch (error) {
      // The same update again (Telegram redelivers after a lost offset): taken already, and heard.
      if (error?.status === 409 && error?.detail === 'DUPLICATE_MESSAGE_ID') {
        ctx.heard = null;
        return false;
      }
      const name = clip(title || 'the session', TITLE_MAX);
      warn(`bot ${ctx.bot.id}: a prompt from Telegram was not taken (${error?.code || 'error'}): ${error?.message || error}`);
      const why = toText(error?.remoteError) || toText(error?.message) || 'the relay refused it.';
      await say(ctx, clip(`Not sent to ${name}: ${why}`, ERROR_MAX), { replyTo: ctx.messageId });
      return false;
    }
  }

  // The live linked session other than the default that wrote last in the
  // chat, or null: a plain text then goes to a session the person was not
  // reading, so they are told which one took it.
  function otherSpeaker(ctx, defaultId) {
    let last = null;
    try { last = messages?.latest?.(ctx.bot.id, ctx.chatId) || null; } catch { last = null; }
    if (!last?.conversationId || last.conversationId === defaultId) return null;
    return links.list(ctx.bot.id).find((link) => link.id === last.conversationId && !link.archived) || null;
  }

  async function handleReply(ctx, text, repliedTo) {
    let sent = null;
    try { sent = messages?.find?.(ctx.bot.id, ctx.chatId, repliedTo.message_id) || null; } catch { sent = null; }
    if (!sent) return false;
    if (sent.askId && (sent.kind === 'ask' || sent.kind === 'card')) {
      const result = answerCard(sent.askId, { answer: text });
      if (ctx.heard) ctx.heard.card = true;
      if (result.ok) heard(ctx, { sessionId: result.sessionId || sent.conversationId });
      await say(ctx, result.text, { replyTo: ctx.messageId });
      return true;
    }
    if (!sent.conversationId) return false;
    if (isArchived(sent.conversationId)) {
      await say(ctx, ARCHIVED_SESSION_TEXT, { replyTo: ctx.messageId });
      return true;
    }
    const link = links.list(ctx.bot.id).find((entry) => entry.id === sent.conversationId);
    await prompt(ctx, sent.conversationId, text, link?.title || '');
    return true;
  }

  // ── Commands ──────────────────────────────────────────────────────────────

  function sessionsText(botId) {
    const list = links.list(botId);
    if (!list.length) return 'No session is linked to this bot. Link one in OAR (the session\'s menu).';
    const lines = list.slice(0, LIST_MAX).map((link, i) => `${i + 1}. ${clip(link.title, TITLE_MAX)}${link.isDefault ? ' (default)' : ''}${link.archived ? ' (archived)' : ''}`);
    if (list.length > LIST_MAX) lines.push(`… and ${list.length - LIST_MAX} more`);
    return `Linked sessions:\n${lines.join('\n')}\n\nPick the default with /use <number or name>.`;
  }

  function useSession(botId, args) {
    const list = links.list(botId);
    if (!list.length) return 'No session is linked to this bot. Link one in OAR (the session\'s menu).';
    if (!args) return `Use: /use <number or name>\n\n${sessionsText(botId)}`;
    let target = null;
    if (/^\d+$/.test(args)) {
      target = list[Number(args) - 1] || null;
      if (!target) return `There is no session ${args}.\n\n${sessionsText(botId)}`;
      if (target.archived) return ARCHIVED_SESSION_TEXT;
    } else {
      const wanted = args.toLowerCase();
      const matching = (links) => {
        const exact = links.filter((link) => link.title.toLowerCase() === wanted);
        return exact.length ? exact : links.filter((link) => link.title.toLowerCase().includes(wanted));
      };
      // A live session wins; a name only an archived one matches is refused as one.
      const found = matching(list.filter((link) => !link.archived));
      if (!found.length && matching(list.filter((link) => link.archived)).length) return ARCHIVED_SESSION_TEXT;
      if (found.length !== 1) {
        return `${found.length ? 'More than one session matches' : 'No session matches'} "${clip(args, TITLE_MAX)}".\n\n${sessionsText(botId)}`;
      }
      [target] = found;
    }
    if (!links.setDefault(botId, target.id)) return 'The default session could not be changed; try again.';
    return `Default session: ${clip(target.title, TITLE_MAX)}`;
  }

  function statusText(botId) {
    const list = links.list(botId);
    const current = list.find((link) => link.isDefault) || null;
    const head = current
      ? `Default session: ${clip(current.title, TITLE_MAX)} (${current.archived ? 'archived' : isWorking(current.id) ? 'working' : 'idle'})`
      : 'No default session.';
    const waiting = pendingAskCount(list.filter((link) => !link.archived).map((link) => link.id));
    return `${head}\nLinked sessions: ${list.length}\nOpen questions in them: ${waiting}`;
  }

  function commandText(botId, { name, args }) {
    if (name === 'sessions') return sessionsText(botId);
    if (name === 'use') return useSession(botId, args);
    if (name === 'status') return statusText(botId);
    return HELP_TEXT;
  }

  // ── What was heard (bot_message_received) ─────────────────────────────────

  // A button press or a text that is no command: what it said and the session
  // it went to, set as the update is handled; raised once that is done.
  function heard(ctx, { text, sessionId } = {}) {
    if (!ctx.heard) return;
    if (text !== undefined) ctx.heard.text = String(text ?? '');
    if (sessionId !== undefined) ctx.heard.sessionId = toText(sessionId);
  }

  // A second listener: the update is handled already, and nothing here can
  // throw into it or change it.
  function raiseHeard(ctx) {
    const said = ctx.heard;
    if (!said || typeof events?.recordBotMessage !== 'function') return;
    // A redelivered press or card reply (the same update) is raised once; a
    // prompt is deduped by its message id already (prompt above).
    if ((said.input === 'button' || said.card) && seenBefore(ctx)) return;
    try {
      events.recordBotMessage(botMessageDetail({
        bot: { id: ctx.bot.id, name: ctx.bot.name || ctx.bot.username },
        botKind: 'telegram',
        chatKind: 'private',
        sessionId: said.sessionId,
        messageId: said.messageId,
        at: said.at,
        input: said.input,
        text: said.text,
      }));
    } catch (error) {
      warn(`bot ${ctx.bot.id}: bot_message_received not recorded: ${error?.message || error}`);
    }
  }

  const seenUpdates = new Set();
  function seenBefore(ctx) {
    if (ctx.updateId === undefined || ctx.updateId === null) return false;
    const key = `${ctx.bot.id}:${ctx.chatId}:${ctx.updateId}`;
    if (seenUpdates.has(key)) return true;
    seenUpdates.add(key);
    if (seenUpdates.size > SEEN_UPDATES_MAX) seenUpdates.delete(seenUpdates.values().next().value);
    return false;
  }

  // ── The entry ─────────────────────────────────────────────────────────────

  /** One update of the bot's linked chat (`onLinkedUpdate` of the poll). Never throws. */
  async function handleUpdate({ bot, update, api, signal = null } = {}) {
    if (!bot || !update || !api || bot.chatId === null || bot.chatId === undefined) return;
    const query = update.callback_query || null;
    const message = query ? query.message : update.message;
    const chat = message?.chat;
    // The poll already keeps to the linked chat; checked again here.
    if (!chat || String(chat.id) !== String(bot.chatId) || chat.type !== 'private') return;
    const ctx = { bot, api, signal, chatId: String(bot.chatId), updateId: update.update_id, messageId: query ? null : message.message_id, heard: null };
    try {
      await handleMessage(ctx, query, message);
    } finally {
      raiseHeard(ctx);
    }
  }

  async function handleMessage(ctx, query, message) {
    const { bot } = ctx;
    try {
      if (query) {
        ctx.heard = { input: 'button', text: buttonLabel(query), sessionId: '', messageId: message?.message_id ?? '', at: null };
        await handleCallback(ctx, query);
        return;
      }
      const text = typeof message.text === 'string' ? message.text.trim() : '';
      if (!text) {
        await say(ctx, ONLY_TEXT_TEXT, { replyTo: ctx.messageId });
        return;
      }
      const command = parseCommand(text);
      if (command) {
        await say(ctx, commandText(bot.id, command));
        return;
      }
      const clipped = text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text;
      ctx.heard = { input: 'text', text: clipped, sessionId: '', messageId: message.message_id ?? '', at: message.date ?? null };
      if (message.reply_to_message && await handleReply(ctx, clipped, message.reply_to_message)) return;
      const current = links.defaultOf(bot.id);
      if (!current) {
        await say(ctx, NO_DEFAULT_TEXT, { replyTo: ctx.messageId });
        return;
      }
      if (current.archived) {
        await say(ctx, ARCHIVED_DEFAULT_TEXT, { replyTo: ctx.messageId });
        return;
      }
      const other = otherSpeaker(ctx, current.id);
      if (await prompt(ctx, current.id, clipped, current.title) && other) {
        await say(ctx, sentToDefaultText(current.title, other.title), { replyTo: ctx.messageId });
      }
    } catch (error) {
      warn(`bot ${bot.id}: an update could not be handled: ${error?.message || error}`);
    }
  }

  return { handleUpdate, links };
}
