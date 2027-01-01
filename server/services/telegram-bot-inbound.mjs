'use strict';

// What the linked Telegram chat sends to a bot (docs/plans/bot-interface.md,
// slice 6). The poll (telegram-bot-service.mjs) has already dropped every
// other chat; handleUpdate checks the chat once more and takes:
//
// - A button press (callback data `a:<askId>:<n>` or `q:<cardId>:<n>`, or
//   `m:<n>` whose card is found by the message it is on, bot_messages). Only
//   the cards of an allowlist are answered from Telegram, read again at the
//   press (the card may have closed or not be what the button says), and
//   only with one of the card's own choices:
//   - a plain relay_tool ask, and the relay's own cards of the loop guard and
//     the pipelines (pipeline_access, pipeline_gate, pipeline_hold,
//     pipeline_stall), with relayAsks.answer(id, { choice, via: 'telegram' });
//   - a relay's Allow / Deny card on its own agent's call (an approval, each
//     variant), through the Inbox's own answerQuestion (ask-user-routes.mjs)
//     with its closed-choice check. The linked chat is the owner's, so the
//     press is the person's answer, as in the Inbox, and means what the same
//     choice means there ("Allow once" once, "Allow for this session" for
//     the session).
//   - a paired relay's approval card a bot here sent (its message's card key,
//     pairedCardKey), read again from that relay's Inbox and answered through
//     this Inbox's paired answer (relay-ask-routes.mjs pairedCards), so that
//     relay runs the same checks as for an Inbox answer. A relay that cannot
//     be reached gets "Relay <name> not reachable, try again." and the
//     buttons stay; the answer is never held for later.
//   Every other card (a Safety check, a sensitive file, a tool permission, an
//   agent's question, a card another relay mirrors, the maintainer's Allow, a
//   form, a several-choice card, anything not known here) is left open and
//   the press gets "Answer this one in OAR.". A card settled already gets
//   "Already settled: <outcome>", an expired or gone one "This card is
//   closed."; neither changes anything.
// - A reply to a bot message: to a card's message it is a typed answer to
//   that card, for a plain relay_tool ask only (every other card takes its
//   own choices alone); to a turn's reply or an error it is a prompt to that
//   message's session.
// - An update of any chat but the bot's linked one is dropped and logged.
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

import { SENSITIVE_FILE_QUESTION_KIND, isPersonOnlyQuestion, isRelayAskId } from '../../shared/relay-asks.mjs';
import { TELEGRAM_CALLBACK_ANSWER_LIMIT } from '../../shared/telegram-api.mjs';
import { BOT_SESSION_LINKS_TABLE } from '../migrations/0054-bots.mjs';
import { botMessageDetail } from './bot-message-events.mjs';
import { REMOTE_RELAY_LOOPBACK_VIA } from './remote-relay-inbound.mjs';
import { isPlainAskCard, pairedApprovalOf, parsePairedCardKey } from './telegram-bot-outbound.mjs';
import { isRemoteRelayApprovalRow, isToolPermissionCard } from './user-only-card.mjs';
import { SOURCE_LOCALE } from '../public/app/i18n-core.mjs';
import { tError, tServer } from '../i18n.mjs';

// The bot's fixed texts, in the bot's language (`locale`; telegram-bot-service.mjs
// localeOf). A choice, a session title or a relay's error goes as written.
const TEXT = Object.freeze({
  answerInOar: (l) => tServer(l, 'telegram.inbound.answerInOar', 'Answer this one in OAR.'),
  cardClosed: (l) => tServer(l, 'telegram.inbound.cardClosed', 'This card is closed.'),
  alreadySettled: (l, outcome) => tServer(l, 'telegram.inbound.alreadySettled', 'Already settled: {outcome}', { outcome }),
  settledClosed: (l) => tServer(l, 'telegram.inbound.settledClosed', 'closed'),
  settledAnswered: (l) => tServer(l, 'telegram.inbound.settledAnswered', 'answered'),
  // A settled card's status word (relay asks and cards); another goes as written.
  settledStatus: Object.freeze({
    dismissed: (l) => tServer(l, 'telegram.inbound.settled.dismissed', 'dismissed'),
    withdrawn: (l) => tServer(l, 'telegram.inbound.settled.withdrawn', 'withdrawn'),
    cancelled: (l) => tServer(l, 'telegram.inbound.settled.cancelled', 'cancelled'),
    timed_out: (l) => tServer(l, 'telegram.inbound.settled.timedOut', 'timed out'),
    expired: (l) => tServer(l, 'telegram.inbound.settled.expired', 'expired'),
  }),
  relayNotReachable: (l, name) => tServer(l, 'telegram.inbound.relayNotReachable', 'Relay {name} not reachable, try again.', { name }),
  thePairedRelay: (l) => tServer(l, 'telegram.inbound.thePairedRelay', 'the paired relay'),
  noDefault: (l) => tServer(l, 'telegram.inbound.noDefault', 'No default session. Link a session to this bot in OAR, or pick one with /use.'),
  onlyText: (l) => tServer(l, 'telegram.inbound.onlyText', 'Only text messages are taken.'),
  archivedDefault: (l) => tServer(l, 'telegram.inbound.archivedDefault', 'The default session is archived. Pick another with /use, or unarchive it in OAR.'),
  archivedSession: (l) => tServer(l, 'telegram.inbound.archivedSession', 'That session is archived. Unarchive it in OAR first.'),
  help: (l) => [
    tServer(l, 'telegram.help.write', 'Write a message: it goes to the default session.'),
    tServer(l, 'telegram.help.reply', 'Reply to a message of mine: it goes to that message\'s session, or answers its card.'),
    tServer(l, 'telegram.help.sessions', '/sessions: the linked sessions'),
    tServer(l, 'telegram.help.use', '/use <number or name>: pick the default session'),
    tServer(l, 'telegram.help.status', '/status: the default session and what waits'),
    tServer(l, 'telegram.help.help', '/help: this text'),
  ].join('\n'),
  sentToDefault: (l, name, other) => [
    tServer(l, 'telegram.inbound.sentToDefault', 'Sent to {name}, the default session.', { name }),
    tServer(l, 'telegram.inbound.writeToOther', 'To write to {name}, reply to its message or pick it with /use.', { name: other }),
  ].join(' '),
  theDefaultSession: (l) => tServer(l, 'telegram.inbound.theDefaultSession', 'the default session'),
  anotherSession: (l) => tServer(l, 'telegram.inbound.anotherSession', 'another session'),
  answered: (l, choice) => tServer(l, 'telegram.inbound.answeredChoice', 'Answered: {choice}', { choice }),
  answeredPlain: (l) => tServer(l, 'telegram.inbound.answered', 'Answered.'),
  notTaken: (l, reason) => tServer(l, 'telegram.inbound.notTaken', 'Not taken: {reason}', { reason }),
  promptsOff: (l) => tServer(l, 'telegram.inbound.promptsOff', 'Prompts from Telegram are not available on this relay.'),
  notSent: (l, name, reason) => tServer(l, 'telegram.inbound.notSent', 'Not sent to {name}: {reason}', { name, reason }),
  theSession: (l) => tServer(l, 'telegram.inbound.theSession', 'the session'),
  relayRefused: (l) => tServer(l, 'telegram.inbound.relayRefused', 'the relay refused it.'),
  untitled: (l) => tServer(l, 'telegram.inbound.untitled', 'Untitled'),
  noLinked: (l) => tServer(l, 'telegram.sessions.none', 'No session is linked to this bot. Link one in OAR (the session\'s menu).'),
  linkedHead: (l) => tServer(l, 'telegram.sessions.head', 'Linked sessions:'),
  isDefault: (l) => tServer(l, 'telegram.sessions.isDefault', '(default)'),
  isArchived: (l) => tServer(l, 'telegram.sessions.isArchived', '(archived)'),
  more: (l, count) => tServer(l, 'telegram.sessions.more', '… and {count} more', { count }),
  pickDefault: (l) => tServer(l, 'telegram.sessions.pickDefault', 'Pick the default with /use <number or name>.'),
  useHow: (l) => tServer(l, 'telegram.use.how', 'Use: /use <number or name>'),
  noSuchNumber: (l, number) => tServer(l, 'telegram.use.noSuchNumber', 'There is no session {number}.', { number }),
  manyMatch: (l, name) => tServer(l, 'telegram.use.manyMatch', 'More than one session matches "{name}".', { name }),
  noneMatch: (l, name) => tServer(l, 'telegram.use.noneMatch', 'No session matches "{name}".', { name }),
  notChanged: (l) => tServer(l, 'telegram.use.notChanged', 'The default session could not be changed; try again.'),
  defaultIs: (l, title) => tServer(l, 'telegram.use.defaultIs', 'Default session: {title}', { title }),
  statusDefault: (l, title, state) => tServer(l, 'telegram.status.default', 'Default session: {title} ({state})', { title, state }),
  statusArchived: (l) => tServer(l, 'telegram.status.archived', 'archived'),
  statusWorking: (l) => tServer(l, 'telegram.status.working', 'working'),
  statusIdle: (l) => tServer(l, 'telegram.status.idle', 'idle'),
  statusNoDefault: (l) => tServer(l, 'telegram.status.noDefault', 'No default session.'),
  statusLinked: (l, count) => tServer(l, 'telegram.status.linked', 'Linked sessions: {count}', { count }),
  statusOpen: (l, count) => tServer(l, 'telegram.status.open', 'Open questions in them: {count}', { count }),
});

export const ANSWER_IN_OAR_TEXT = TEXT.answerInOar(SOURCE_LOCALE);
export const CARD_CLOSED_TEXT = TEXT.cardClosed(SOURCE_LOCALE);
/** The relay's own cards (relay-ask-service.mjs `system`) a press may answer, with one of their choices. */
export const BOT_ANSWERABLE_SYSTEM_CARDS = Object.freeze(['loop_guard', 'pipeline_access', 'pipeline_gate', 'pipeline_hold', 'pipeline_stall']);
const OUTCOME_MAX = 60;
/** The press on a card that is settled already: what it was settled with. */
export function alreadySettledText(outcome, locale = SOURCE_LOCALE) {
  return TEXT.alreadySettled(locale, clip(toText(outcome).replace(/\s+/g, ' ') || TEXT.settledClosed(locale), OUTCOME_MAX));
}
/** The press on a paired relay's card while that relay does not answer: the buttons stay. */
export function relayNotReachableText(name, locale = SOURCE_LOCALE) {
  return TEXT.relayNotReachable(locale, clip(toText(name).replace(/\s+/g, ' ') || TEXT.thePairedRelay(locale), OUTCOME_MAX));
}
export const NO_DEFAULT_TEXT = TEXT.noDefault(SOURCE_LOCALE);
export const ONLY_TEXT_TEXT = TEXT.onlyText(SOURCE_LOCALE);
export const ARCHIVED_DEFAULT_TEXT = TEXT.archivedDefault(SOURCE_LOCALE);
export const ARCHIVED_SESSION_TEXT = TEXT.archivedSession(SOURCE_LOCALE);
export const HELP_TEXT = TEXT.help(SOURCE_LOCALE);
/** The line after a plain text that went to the default while another linked session wrote last. */
export function sentToDefaultText(defaultTitle, otherTitle, locale = SOURCE_LOCALE) {
  return TEXT.sentToDefault(locale, clip(defaultTitle || TEXT.theDefaultSession(locale), TITLE_MAX), clip(otherTitle || TEXT.anotherSession(locale), TITLE_MAX));
}

/**
 * A result the bot says: `text` in English (tests, the outcome as before),
 * `say(locale)` in the bot's language, and the fields of `extra`.
 */
function said(message, extra = {}) {
  return { text: message(SOURCE_LOCALE), say: message, ...extra };
}
const refused = (message, extra = {}) => said(message, { ok: false, ...extra });
const ANSWER_IN_OAR = (l) => TEXT.answerInOar(l);
const CARD_CLOSED = (l) => TEXT.cardClosed(l);

// Telegram's own commands are /lower-case; a bot name may follow (@name).
const COMMAND_RE = /^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]{1,64})?(?:\s+([\s\S]*))?$/;
const CALLBACK_RE = /^(?:[aq]:(.+):(\d{1,3})|m:(\d{1,3}))$/;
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

/**
 * `{ askId, index }` for `a:<id>:<n>` and `q:<id>:<n>` (askId: the card's id,
 * a relay ask's or a stored card's), `{ byMessage: true, index }` for `m:<n>`,
 * else null. The card's id decides which kind it is, never the prefix.
 */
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

function parseJson(value) {
  try { return JSON.parse(String(value ?? '')); } catch { return null; }
}

/** A settled status in the locale's words; another status as written (`asWritten`). */
export function settledStatusText(status, l = SOURCE_LOCALE, asWritten = (word) => word.replace(/_/g, ' ')) {
  const word = toText(status);
  return Object.hasOwn(TEXT.settledStatus, word) ? TEXT.settledStatus[word](l) : asWritten(word);
}

// What a settled relay ask was settled with.
function askOutcome(ask, l = SOURCE_LOCALE) {
  if (ask.status === 'answered') return toText(ask.choice) || toText(ask.answer) || TEXT.settledAnswered(l);
  return settledStatusText(ask.status, l, (word) => word);
}

// What a settled stored card was settled with.
function cardOutcome(row, l = SOURCE_LOCALE) {
  if (row.status === 'answered') return toText(row.answer) || TEXT.settledAnswered(l);
  return settledStatusText(row.status, l);
}

/**
 * A stored card (a relay_questions row) a press may answer: a relay's Allow /
 * Deny card on its own agent's call, of any variant, that takes its choices
 * only. Never a Safety check, a sensitive file, a tool permission, a card
 * marked person-only otherwise, a form or a several-choice card.
 */
function isBotAnswerableCardRow(row) {
  if (!isRemoteRelayApprovalRow(row) || isToolPermissionCard(row)) return false;
  const envelope = parseJson(row.request);
  const context = envelope?.context && typeof envelope.context === 'object' ? envelope.context : {};
  if (isPersonOnlyQuestion(context) || context.personOnly === true || toText(context.kind) === SENSITIVE_FILE_QUESTION_KIND) return false;
  if (context.multiSelect === true || envelope?.allowFreeform !== false || toText(row.request_schema)) return false;
  const choices = parseJson(row.choices);
  return Array.isArray(choices) && choices.length > 0;
}

/**
 * The one place that says whether Telegram may answer a card. For a relay
 * ask id, `card` is the ask as relayAsks.get() shapes it; for any other id,
 * the stored relay_questions row; null: none here. Resolves `{ ok: true,
 * ask, stored, choicesOnly }` or `{ ok: false, text, say, settled? }`:
 * `stored` for a relay_questions card, `choicesOnly` for a card no typed
 * text answers, `settled` for a card settled already, `say(locale)` the
 * text in the bot's language.
 */
export function cardAnswerableFromTelegram(askId, card, { now = new Date() } = {}) {
  if (!isRelayAskId(askId)) {
    if (!card) return refused(CARD_CLOSED);
    // An agent's question, a Safety check, a tool permission, …: in OAR only.
    if (!isBotAnswerableCardRow(card)) return refused(ANSWER_IN_OAR);
    if (card.status !== 'pending') return refused((l) => alreadySettledText(cardOutcome(card, l), l), { settled: true });
    const expires = Date.parse(card.expires_at);
    if (!Number.isFinite(expires) || expires <= now.getTime()) return refused(CARD_CLOSED);
    return { ok: true, ask: card, stored: true, choicesOnly: true };
  }
  if (!card) return refused(CARD_CLOSED);
  // A mirror of another relay's ask.
  if (card.relayId) return refused(ANSWER_IN_OAR);
  const system = toText(card.system);
  if (system) {
    // The relay's own card: those of the list, with one of their choices.
    if (!BOT_ANSWERABLE_SYSTEM_CARDS.includes(system)) return refused(ANSWER_IN_OAR);
  } else if (!isPlainAskCard(card) || card.context?.multiSelect === true) {
    return refused(ANSWER_IN_OAR);
  }
  if (card.status !== 'pending') return refused((l) => alreadySettledText(askOutcome(card, l), l), { settled: true });
  return { ok: true, ask: card, stored: false, choicesOnly: !!system };
}

/**
 * @param {object} options
 * @param {import('better-sqlite3').Database} options.db
 * @param {{ find: Function }} [options.messages] bot-message-repository.mjs
 * @param {{ get: Function, answer: Function }} [options.relayAsks] relay-ask-service.mjs
 * @param {{ request: Function }} [options.loopback] remote-relay-loopback.mjs
 * @param {{ has: Function, add: Function, delete: Function }} [options.ledger] the messages not edited at a close (telegram-bot-outbound.mjs)
 * @param {{ recordBotMessage: Function }} [options.events] relay-event-service.mjs: bot_message_received
 * @param {Function} [options.answerQuestion] ask-user-routes.mjs: the Inbox's answer of a stored card
 * @param {() => Date} [options.now] the clock a card's expiry is read against
 * @param {{ read: Function, answer: Function }} [options.pairedCards] relay-ask-routes.mjs: a paired relay's card, read and answered as from the Inbox
 */
export function createBotInbound({ db, messages = null, relayAsks = null, loopback = null, logger = console, ledger = null, events = null, answerQuestion = null, pairedCards = null, now = () => new Date(), localeOf = () => SOURCE_LOCALE } = {}) {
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
        `).all(botId).map((row) => ({ id: row.id, title: toText(row.title), isDefault: row.isDefault === 1, archived: row.archived === 1 }));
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

  // The relay ask, or the stored card (relay_questions) for any other id.
  function readCard(cardId) {
    if (isRelayAskId(cardId)) return readAsk(cardId);
    try {
      return prepared('card', `SELECT * FROM relay_questions WHERE id = ?`).get(toText(cardId)) || null;
    } catch {
      return null;
    }
  }

  // ── Sending back ──────────────────────────────────────────────────────────

  // A text, or a result's say(locale), in the bot's language.
  function inLocale(ctx, text) {
    return typeof text?.say === 'function' ? text.say(ctx.locale) : typeof text === 'function' ? text(ctx.locale) : String(text ?? '');
  }

  async function say(ctx, message, { replyTo = null } = {}) {
    const text = inLocale(ctx, message);
    try {
      await ctx.api.sendText({ chatId: ctx.chatId, text, replyToMessageId: replyTo, signal: ctx.signal });
    } catch (error) {
      warn(`bot ${ctx.bot.id}: an answer could not be sent (${error?.code || 'error'}): ${error?.message || error}`);
    }
  }

  async function toast(ctx, callbackQueryId, message) {
    const text = inLocale(ctx, message);
    try {
      await ctx.api.answerCallbackQuery({ callbackQueryId, text: clip(text, TELEGRAM_CALLBACK_ANSWER_LIMIT) });
    } catch (error) {
      warn(`bot ${ctx.bot.id}: a button press could not be acknowledged (${error?.code || 'error'})`);
    }
  }

  // ── Cards ─────────────────────────────────────────────────────────────────

  // A card that closed between the read and the answer: what settled it, else closed.
  function closedText(cardId) {
    const verdict = cardAnswerableFromTelegram(cardId, readCard(cardId), { now: now() });
    return !verdict.ok && verdict.settled === true ? verdict : refused(CARD_CLOSED);
  }

  /** Answers the card (an option by its number, or typed text); `{ ok, text }` to show. */
  function answerCard(askId, { index = null, answer = '' } = {}) {
    // A paired relay's card takes its own choices alone, by a button.
    if (parsePairedCardKey(askId)) return refused(ANSWER_IN_OAR);
    const verdict = cardAnswerableFromTelegram(askId, readCard(askId), { now: now() });
    if (!verdict.ok) return refused(verdict.say);
    const { ask } = verdict;
    // Closed choices: such a card takes no typed text.
    if (verdict.choicesOnly && index === null) return refused(ANSWER_IN_OAR);
    const options = verdict.stored ? parseJson(ask.choices) || []
      : Array.isArray(ask.options) ? ask.options : Array.isArray(ask.choices) ? ask.choices : [];
    const choice = index === null ? '' : toText(options[index]);
    if (index !== null && !choice) return refused(ANSWER_IN_OAR);
    if (verdict.stored) return answerStoredCard(ask, choice);
    try {
      relayAsks.answer(ask.id, { ...(choice ? { choice } : {}), ...(answer ? { answer } : {}), via: 'telegram' });
      // The ask's session now (a compaction moves pending asks on), not the card's row.
      return said((l) => (choice ? TEXT.answered(l, choice) : TEXT.answeredPlain(l)), { ok: true, choice, sessionId: toText(ask.conversationId) });
    } catch (error) {
      if (error?.code === 'closed' || error?.code === 'notFound') return refused(closedText(ask.id).say);
      // The relay's reason: its errors.<code> text, else as it was written.
      if (error?.code === 'invalid') return refused((l) => clip(TEXT.notTaken(l, tError(l, error)), ERROR_MAX));
      warn(`ask ${clip(ask.id, 40)}: the answer from Telegram was not taken: ${error?.message || error}`);
      return refused(ANSWER_IN_OAR);
    }
  }

  // A stored card, answered as the Inbox answers it: the same route function,
  // its closed-choice check, for the card's own session.
  function answerStoredCard(row, choice) {
    if (typeof answerQuestion !== 'function') return refused(ANSWER_IN_OAR);
    let out;
    try {
      out = answerQuestion(row.id, { answer: choice }, { ownSession: true, via: 'telegram' });
    } catch (error) {
      warn(`card ${clip(row.id, 40)}: the answer from Telegram was not taken: ${error?.message || error}`);
      return refused(ANSWER_IN_OAR);
    }
    if (out?.status === 200) return said((l) => TEXT.answered(l, choice), { ok: true, choice, sessionId: toText(row.conversation_id) });
    if (out?.status === 404 || out?.status === 409) return refused(closedText(row.id).say);
    warn(`card ${clip(row.id, 40)}: the answer from Telegram was refused (${out?.status || 'error'}): ${clip(toText(out?.body?.error), ERROR_MAX)}`);
    return refused(ANSWER_IN_OAR);
  }

  // A press's answer id for that relay: the same for a redelivered update, so it is taken once.
  function pairedAnswerId(ctx) {
    const hex = crypto.createHash('sha256').update(`telegram-answer:${ctx.bot.id}:${ctx.chatId}:${ctx.updateId}`).digest('hex');
    return `tg_${hex.slice(0, 32)}`;
  }

  /**
   * A press on a paired relay's approval card: read again there (pending, one
   * a bot may answer, the choice one of its own), then answered through the
   * Inbox's paired answer, whose relay checks it as an Inbox answer.
   */
  async function answerPairedCard(ctx, key, index) {
    const { relayId, cardId } = key;
    if (!pairedCards || typeof pairedCards.read !== 'function' || typeof pairedCards.answer !== 'function') return refused(ANSWER_IN_OAR);
    let read = null;
    try { read = await pairedCards.read(relayId, cardId); } catch { read = null; }
    const name = toText(read?.name) || relayId;
    const notReachable = (l) => relayNotReachableText(name, l);
    if (!read || read.reachable === false) return refused(notReachable);
    const item = read.item;
    if (!item) return refused(CARD_CLOSED);
    if (toText(item.status) !== 'pending') return refused((l) => alreadySettledText(toText(item.status) === 'answered' ? TEXT.settledAnswered(l) : settledStatusText(item.status, l), l));
    const approval = pairedApprovalOf(item);
    if (!approval) return refused(ANSWER_IN_OAR);
    const choice = toText(approval.choices[index]);
    if (!choice) return refused(ANSWER_IN_OAR);
    let out = null;
    try { out = await pairedCards.answer(relayId, cardId, { answer: choice, answerId: pairedAnswerId(ctx) }); } catch { out = null; }
    if (out?.status === 200) return said((l) => TEXT.answered(l, choice), { ok: true, choice });
    if (!out || out.unreachable === true) return refused(notReachable);
    if (out.settled === true) return refused((l) => alreadySettledText(TEXT.settledAnswered(l), l));
    if (out.status === 404) return refused(CARD_CLOSED);
    warn(`card ${clip(cardId, 40)} of a paired relay: the answer from Telegram was refused (${out.status || 'error'}): ${clip(toText(out.body?.error), ERROR_MAX)}`);
    return refused(ANSWER_IN_OAR);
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
      await toast(ctx, query.id, ANSWER_IN_OAR);
      return;
    }
    // The press edits its own message (the buttons go): the close it causes
    // leaves this one as it is (telegram-bot-outbound.mjs cardClosed). Marked
    // before the answer, whose close is seen at once; taken back if it fails.
    const pressed = message?.message_id ? [ctx.bot.id, ctx.chatId, message.message_id] : null;
    const marked = !!pressed && !!ledger && !ledger.has(...pressed);
    if (marked) ledger.add(...pressed);
    // A paired relay's card only by its message (`m:<n>`): no id in the button names one.
    const paired = parsePairedCardKey(askId);
    const result = paired
      ? (parsed.byMessage ? await answerPairedCard(ctx, paired, parsed.index) : refused(ANSWER_IN_OAR))
      : answerCard(askId, { index: parsed.index });
    // Only an answer that was taken reached a session.
    heard(ctx, { ...(result.choice ? { text: result.choice } : {}), ...(result.ok ? { sessionId: result.sessionId || sentOf(ctx, message?.message_id)?.conversationId } : {}) });
    if (marked && !result.ok) ledger.delete(...pressed);
    await toast(ctx, query.id, result);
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
      await say(ctx, TEXT.promptsOff);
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
      const name = clip(title || TEXT.theSession(ctx.locale), TITLE_MAX);
      warn(`bot ${ctx.bot.id}: a prompt from Telegram was not taken (${error?.code || 'error'}): ${error?.message || error}`);
      // The relay's reason (a paired relay's own): its errors.<code> text, else as it was written.
      const why = tError(ctx.locale, error) || TEXT.relayRefused(ctx.locale);
      await say(ctx, clip(TEXT.notSent(ctx.locale, name, why), ERROR_MAX), { replyTo: ctx.messageId });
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
      await say(ctx, result, { replyTo: ctx.messageId });
      return true;
    }
    if (!sent.conversationId) return false;
    if (isArchived(sent.conversationId)) {
      await say(ctx, TEXT.archivedSession, { replyTo: ctx.messageId });
      return true;
    }
    const link = links.list(ctx.bot.id).find((entry) => entry.id === sent.conversationId);
    await prompt(ctx, sent.conversationId, text, link ? (link.title || TEXT.untitled(ctx.locale)) : '');
    return true;
  }

  // ── Commands ──────────────────────────────────────────────────────────────

  const titleOf = (link, l) => clip(link.title || TEXT.untitled(l), TITLE_MAX);

  function sessionsText(botId, l) {
    const list = links.list(botId);
    if (!list.length) return TEXT.noLinked(l);
    const lines = list.slice(0, LIST_MAX).map((link, i) => `${i + 1}. ${titleOf(link, l)}${link.isDefault ? ` ${TEXT.isDefault(l)}` : ''}${link.archived ? ` ${TEXT.isArchived(l)}` : ''}`);
    if (list.length > LIST_MAX) lines.push(TEXT.more(l, list.length - LIST_MAX));
    return `${TEXT.linkedHead(l)}\n${lines.join('\n')}\n\n${TEXT.pickDefault(l)}`;
  }

  function useSession(botId, args, l) {
    const list = links.list(botId);
    if (!list.length) return TEXT.noLinked(l);
    if (!args) return `${TEXT.useHow(l)}\n\n${sessionsText(botId, l)}`;
    let target = null;
    if (/^\d+$/.test(args)) {
      target = list[Number(args) - 1] || null;
      if (!target) return `${TEXT.noSuchNumber(l, args)}\n\n${sessionsText(botId, l)}`;
      if (target.archived) return TEXT.archivedSession(l);
    } else {
      const wanted = args.toLowerCase();
      // By the name /sessions shows: an untitled session by the locale's "Untitled".
      const shown = (link) => (link.title || TEXT.untitled(l)).toLowerCase();
      const matching = (links) => {
        const exact = links.filter((link) => shown(link) === wanted);
        return exact.length ? exact : links.filter((link) => shown(link).includes(wanted));
      };
      // A live session wins; a name only an archived one matches is refused as one.
      const found = matching(list.filter((link) => !link.archived));
      if (!found.length && matching(list.filter((link) => link.archived)).length) return TEXT.archivedSession(l);
      if (found.length !== 1) {
        const name = clip(args, TITLE_MAX);
        return `${found.length ? TEXT.manyMatch(l, name) : TEXT.noneMatch(l, name)}\n\n${sessionsText(botId, l)}`;
      }
      [target] = found;
    }
    if (!links.setDefault(botId, target.id)) return TEXT.notChanged(l);
    return TEXT.defaultIs(l, titleOf(target, l));
  }

  function statusText(botId, l) {
    const list = links.list(botId);
    const current = list.find((link) => link.isDefault) || null;
    const state = (link) => (link.archived ? TEXT.statusArchived(l) : isWorking(link.id) ? TEXT.statusWorking(l) : TEXT.statusIdle(l));
    const head = current ? TEXT.statusDefault(l, titleOf(current, l), state(current)) : TEXT.statusNoDefault(l);
    const waiting = pendingAskCount(list.filter((link) => !link.archived).map((link) => link.id));
    return `${head}\n${TEXT.statusLinked(l, list.length)}\n${TEXT.statusOpen(l, waiting)}`;
  }

  function commandText(botId, { name, args }, l = SOURCE_LOCALE) {
    if (name === 'sessions') return sessionsText(botId, l);
    if (name === 'use') return useSession(botId, args, l);
    if (name === 'status') return statusText(botId, l);
    return TEXT.help(l);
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
    // The poll already keeps to the linked chat; checked again here. Nothing
    // of another chat is answered or settled, and it gets no word back.
    if (!chat || String(chat.id) !== String(bot.chatId) || chat.type !== 'private') {
      warn(`bot ${bot.id}: an update ${query ? '(a button press) ' : ''}from a chat other than the linked one was ignored`);
      return;
    }
    let locale = SOURCE_LOCALE;
    try { locale = localeOf(bot) || SOURCE_LOCALE; } catch {}
    const ctx = { bot, api, signal, locale, chatId: String(bot.chatId), updateId: update.update_id, messageId: query ? null : message.message_id, heard: null };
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
        await say(ctx, TEXT.onlyText, { replyTo: ctx.messageId });
        return;
      }
      const command = parseCommand(text);
      if (command) {
        await say(ctx, commandText(bot.id, command, ctx.locale));
        return;
      }
      const clipped = text.length > TEXT_MAX ? text.slice(0, TEXT_MAX) : text;
      ctx.heard = { input: 'text', text: clipped, sessionId: '', messageId: message.message_id ?? '', at: message.date ?? null };
      if (message.reply_to_message && await handleReply(ctx, clipped, message.reply_to_message)) return;
      const current = links.defaultOf(bot.id);
      if (!current) {
        await say(ctx, TEXT.noDefault, { replyTo: ctx.messageId });
        return;
      }
      if (current.archived) {
        await say(ctx, TEXT.archivedDefault, { replyTo: ctx.messageId });
        return;
      }
      const other = otherSpeaker(ctx, current.id);
      if (await prompt(ctx, current.id, clipped, current.title || TEXT.untitled(ctx.locale)) && other) {
        await say(ctx, sentToDefaultText(current.title || TEXT.untitled(ctx.locale), other.title || TEXT.untitled(ctx.locale), ctx.locale), { replyTo: ctx.messageId });
      }
    } catch (error) {
      warn(`bot ${bot.id}: an update could not be handled: ${error?.message || error}`);
    }
  }

  return { handleUpdate, links };
}
