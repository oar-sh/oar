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
// A bot with "Approval cards" on (forwardApprovals) gets every card that
// blocks an agent with its kind, its summary (the Inbox card's text: never
// the card's prompt), the asking session's title and the relay's name, and
// the card's own choices as buttons: an approval of an agent's call
// (context.source remote_relay, APPROVAL_QUESTION_VARIANTS; callback data
// `q:<id>:<n>`, else `m:<n>` as above) and the relay's own cards
// (APPROVAL_ASK_SYSTEMS; `a:<id>:<n>`). These go out while the app is open
// too. Every other bot gets the same card as before. A Safety check, a tool
// permission, a plan or a form is never one. At its close the message shows
// the answer and where it came from.
//
// A paired relay's approval card that this relay's Inbox watch claimed
// (remote-inbox-watch-service.mjs → push.botRemoteCard) goes to the bots
// with forwardApprovals alone, the same text with that relay's name, when it
// is one a press may answer from there (pairedApprovalOf: an approval of a
// listed variant whose closed, single choices this relay may answer). Its
// buttons are `m:<n>`; its bot_messages row keeps pairedCardKey(relay, id),
// and a press answers through the Inbox's paired answer (relay-ask-routes.mjs
// pairedCards). No double send: a card a bot of its own relay sent already
// (`botSent` on the item, forwardedHere there: a send on its way or one
// Telegram took, never a failed one) goes from no paired relay's bot, and
// each bot here claims a paired card before it sends it (pairedState), so
// it goes out once per bot; a failed send is tried again on the watch's next
// sweep, PAIRED_TRIES times per bot and card. Its close (the watch: answered there, or gone) edits the message.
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
import { BOT_MESSAGES_TABLE } from '../migrations/0055-bot-messages.mjs';
import { REMOTE_RELAY_APPROVAL_SOURCE, isRelayAskId } from '../../shared/relay-asks.mjs';
import { botFlags } from './telegram-bot-service.mjs';
import { SOURCE_LOCALE } from '../public/app/i18n-core.mjs';
import { tServer } from '../i18n.mjs';

export const BOT_NOTICE_KINDS = Object.freeze({ reply: 'reply', ask: 'ask', card: 'card', error: 'error' });
// The bot's fixed texts, in the bot's language (`locale`; telegram-bot-service.mjs
// localeOf). The agent's and the pipeline's own text (questions, options,
// replies, session titles) goes as it was written.
const TEXT = Object.freeze({
  openInOar: (l) => tServer(l, 'telegram.notice.openInOar', 'Open OAR to answer it.'),
  emptyReply: (l) => tServer(l, 'telegram.notice.emptyReply', '(The reply has no text; open OAR to see it.)'),
  aSession: (l) => tServer(l, 'telegram.notice.aSession', 'A session'),
  urgent: (l, title) => tServer(l, 'telegram.notice.urgent', 'Urgent · {title}', { title }),
  approval: (l) => tServer(l, 'telegram.notice.approval', 'Approval'),
  sessionLine: (l, title) => tServer(l, 'telegram.notice.sessionLine', 'Session: {title}', { title }),
  relayLine: (l, name) => tServer(l, 'telegram.notice.relayLine', 'Relay: {name}', { name }),
  turnFailed: (l, title) => tServer(l, 'telegram.notice.turnFailed', '{title}: the turn failed.', { title }),
  cardWaits: (l) => tServer(l, 'telegram.notice.cardWaits', 'A card waits that only you can answer.'),
  asks: (l, title) => tServer(l, 'telegram.notice.asks', '{title} asks:', { title }),
  noText: (l) => tServer(l, 'telegram.notice.noText', '(no text)'),
  answerInOar: (l) => tServer(l, 'telegram.notice.answerInOar', 'Answer it in OAR.'),
});
export const OPEN_IN_OAR_TEXT = TEXT.openInOar(SOURCE_LOCALE);
export const EMPTY_REPLY_TEXT = TEXT.emptyReply(SOURCE_LOCALE);

// OAR's own choices on its approval cards (remote-relay-caller-context.mjs,
// the contract's AGENT_RIGHT_ANSWERS, pipeline-engine.mjs holdOptions, the
// loop guard, pipeline-service.mjs): only the button's text is translated,
// its callback data is the choice's number, and the answer is the choice as
// the relay wrote it.
const CHOICE_TEXT = Object.freeze({
  Allow: (l) => tServer(l, 'telegram.choice.allow', 'Allow'),
  'Allow once': (l) => tServer(l, 'telegram.choice.allowOnce', 'Allow once'),
  'Allow for this session': (l) => tServer(l, 'telegram.choice.allowSession', 'Allow for this session'),
  'Always allow': (l) => tServer(l, 'telegram.choice.alwaysAllow', 'Always allow'),
  Deny: (l) => tServer(l, 'telegram.choice.deny', 'Deny'),
  No: (l) => tServer(l, 'telegram.choice.no', 'No'),
  'Leave held': (l) => tServer(l, 'telegram.choice.leaveHeld', 'Leave held'),
  'Stop run': (l) => tServer(l, 'telegram.choice.stopRun', 'Stop run'),
  'Retry this item': (l) => tServer(l, 'telegram.choice.retryItem', 'Retry this item'),
  'Drop this item and go on': (l) => tServer(l, 'telegram.choice.dropItem', 'Drop this item and go on'),
  'Continue (20 more)': (l) => tServer(l, 'telegram.choice.continueMore', 'Continue (20 more)'),
  'Keep waiting': (l) => tServer(l, 'telegram.choice.keepWaiting', 'Keep waiting'),
  'Cancel step': (l) => tServer(l, 'telegram.choice.cancelStep', 'Cancel step'),
  'Check again': (l) => tServer(l, 'telegram.choice.checkAgain', 'Check again'),
  'Turn on again': (l) => tServer(l, 'telegram.choice.turnOnAgain', 'Turn on again'),
  'Show diff': (l) => tServer(l, 'telegram.choice.showDiff', 'Show diff'),
});
const SEGMENT_CHOICES = Object.freeze([
  [/^Send back to (.+)$/, (l, segment) => tServer(l, 'telegram.choice.sendBack', 'Send back to {segment}', { segment })],
  [/^Retry (.+)$/, (l, segment) => tServer(l, 'telegram.choice.retrySegment', 'Retry {segment}', { segment })],
]);

/**
 * The text of an OAR choice's button in `locale`; any other choice as it is.
 * `ownChoices` false (a pipeline gate's options are its author's) leaves
 * every choice as written.
 */
export function choiceButtonText(choice, locale = SOURCE_LOCALE, { ownChoices = true } = {}) {
  const text = toText(choice);
  if (!ownChoices || locale === SOURCE_LOCALE) return text;
  if (Object.hasOwn(CHOICE_TEXT, text)) return CHOICE_TEXT[text](locale);
  for (const [pattern, label] of SEGMENT_CHOICES) {
    const match = pattern.exec(text);
    if (match) return label(locale, match[1]);
  }
  return text;
}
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

// ── Approval cards (forwardApprovals) ──────────────────────────────────────

// An agent's call waiting for the owner's Allow (a relay_questions row of
// context.source remote_relay), by its context.variant.
export const APPROVAL_QUESTION_VARIANTS = Object.freeze([
  'agent_right', 'pipeline_grant', 'session_settings', 'watch', 'create_session', 'write', 'local_sessions', 'browser', 'loop_guard',
]);
// The relay's own cards (a relay_asks row's system marker) that hold work.
export const APPROVAL_ASK_SYSTEMS = Object.freeze(['pipeline_access', 'pipeline_gate', 'pipeline_hold', 'pipeline_stall', 'loop_guard']);
const APPROVAL_TITLE_TEXT = Object.freeze({
  agent_right: (l) => tServer(l, 'serverCommon.approval.agentRight', 'Agent right'),
  pipeline_grant: (l) => tServer(l, 'telegram.approval.pipelineGrant', 'Pipeline grant'),
  session_settings: (l) => tServer(l, 'serverCommon.approval.sessionSettings', 'Session settings'),
  watch: (l) => tServer(l, 'telegram.approval.watch', 'Watch sessions'),
  create_session: (l) => tServer(l, 'serverCommon.approval.newSession', 'New session'),
  write: (l) => tServer(l, 'telegram.approval.write', 'Write on a relay'),
  local_sessions: (l) => tServer(l, 'serverCommon.approval.startSessions', 'Start sessions'),
  browser: (l) => tServer(l, 'telegram.approval.browser', 'Browser'),
  loop_guard: (l) => tServer(l, 'serverCommon.approval.loopGuard', 'Loop guard'),
  pipeline_access: (l) => tServer(l, 'telegram.approval.pipelineAccess', 'Pipeline access'),
  pipeline_gate: (l) => tServer(l, 'telegram.approval.pipelineGate', 'Pipeline gate'),
  pipeline_hold: (l) => tServer(l, 'telegram.approval.pipelineHold', 'Pipeline hold'),
  pipeline_stall: (l) => tServer(l, 'telegram.approval.pipelineStall', 'Pipeline stalled'),
});
const APPROVAL_TITLES = Object.freeze(Object.fromEntries(Object.entries(APPROVAL_TITLE_TEXT).map(([key, text]) => [key, text(SOURCE_LOCALE)])));

/** An approval card's title (its kind) in `locale`. */
export function approvalTitle(key, locale = SOURCE_LOCALE) {
  return Object.hasOwn(APPROVAL_TITLE_TEXT, key) ? APPROVAL_TITLE_TEXT[key](locale) : '';
}
const SUMMARY_MAX = 600;

/**
 * An agent's approval card as forwardApprovals sends it: `{ key, title,
 * summary }`, else null. Its summary is the context's (formatApprovalSummary,
 * what the Inbox shows), never its prompt; without one it is no approval
 * here. An ask card is one only by its system marker (`system`, read from
 * its row).
 */
export function approvalOf(card, system = '') {
  if (!card || typeof card !== 'object' || hasForm(card)) return null;
  if (isRelayAskId(card.id)) {
    const key = toText(system);
    const summary = toText(card.prompt);
    return APPROVAL_ASK_SYSTEMS.includes(key) && summary ? { key, title: APPROVAL_TITLES[key], summary } : null;
  }
  const context = cardContext(card);
  if (!context || toText(context.source) !== REMOTE_RELAY_APPROVAL_SOURCE || context.personOnly === true || toText(context.kind)) return null;
  const key = toText(context.variant);
  const summary = toText(context.summary).replace(/\s+/g, ' ');
  return APPROVAL_QUESTION_VARIANTS.includes(key) && summary ? { key, title: APPROVAL_TITLES[key], summary } : null;
}

// ── A paired relay's approval cards ────────────────────────────────────────

const PAIRED_KEY_PREFIX = 'paired:';

/** The card key a paired relay's card is kept under (bot_messages.ask_id): never a card id here. */
export function pairedCardKey(relayId, cardId) {
  return `${PAIRED_KEY_PREFIX}${encodeURIComponent(toText(relayId))}:${toText(cardId)}`;
}

/** `{ relayId, cardId }` of a pairedCardKey, else null. */
export function parsePairedCardKey(key) {
  const text = toText(key);
  if (!text.startsWith(PAIRED_KEY_PREFIX)) return null;
  const rest = text.slice(PAIRED_KEY_PREFIX.length);
  const cut = rest.indexOf(':');
  if (cut <= 0 || cut === rest.length - 1) return null;
  let relayId = '';
  try { relayId = decodeURIComponent(rest.slice(0, cut)); } catch { return null; }
  return relayId ? { relayId, cardId: rest.slice(cut + 1) } : null;
}

/**
 * A paired relay's Inbox item (`?answer=1`) as forwardApprovals sends it and
 * a press answers it: `{ key, title, summary, choices }`, else null. Only a
 * pending approval of a listed variant with its summary, that this relay may
 * answer there (answerKind approval, answerable), with closed single
 * choices and no form. A Safety check, a tool permission or a Cloud
 * permission card is never kind approval there; an ask (the maintainer's
 * Allow) and an agent's question are other kinds.
 */
export function pairedApprovalOf(item) {
  if (!item || typeof item !== 'object' || toText(item.kind) !== 'approval' || toText(item.status || 'pending') !== 'pending') return null;
  if (toText(item.answerKind) !== 'approval' || item.answerable !== true) return null;
  if (item.allowFreeform !== false || item.multiSelect === true || item.structured === true || item.requestSchema) return null;
  const key = toText(item.variant);
  const summary = toText(item.summary).replace(/\s+/g, ' ');
  const choices = (Array.isArray(item.options) ? item.options : []).map(toText);
  if (!APPROVAL_QUESTION_VARIANTS.includes(key) || !summary || !choices.length || choices.some((choice) => !choice)) return null;
  return { key, title: APPROVAL_TITLES[key], summary, choices };
}

/** A paired card's buttons: `m:<n>` each (the card is found by its message). */
export function pairedKeyboard(choices, locale = SOURCE_LOCALE) {
  const rows = (Array.isArray(choices) ? choices : [])
    .map((choice, n) => ({ label: toText(choice), n }))
    .filter(({ label }) => label)
    .slice(0, MAX_BUTTONS)
    .map(({ label, n }) => [{ text: clip(choiceButtonText(label, locale), BUTTON_TEXT_MAX), callback_data: `m:${n}` }]);
  return rows.length ? { inline_keyboard: rows } : null;
}

/** An approval card's plain text: kind, summary, session and relay. */
export function renderApprovalNotice({ title = '', summary = '', session = '', relay = '', urgent = false, buttons = false, locale = SOURCE_LOCALE } = {}) {
  const head = toText(title) || TEXT.approval(locale);
  const lines = [urgent ? TEXT.urgent(locale, head) : head, clip(toText(summary), SUMMARY_MAX), ''];
  if (toText(session)) lines.push(TEXT.sessionLine(locale, clip(toText(session), TITLE_MAX)));
  if (toText(relay)) lines.push(TEXT.relayLine(locale, clip(toText(relay), TITLE_MAX)));
  if (!buttons) lines.push(TEXT.openInOar(locale));
  return lines.join('\n').trim();
}

/**
 * A button's callback data on an approval card: `a:<askId>:<n>` for a
 * relay ask, `q:<questionId>:<n>` for an agent's card while it fits
 * Telegram's 64 bytes, else `m:<n>` (the card is then found by its message).
 */
export function approvalCallbackData(cardId, index) {
  const id = toText(cardId);
  if (isRelayAskId(id)) return askCallbackData(id, index);
  const n = Math.max(0, Math.trunc(Number(index) || 0));
  const full = `q:${id}:${n}`;
  if (id && Buffer.byteLength(full, 'utf8') <= TELEGRAM_CALLBACK_DATA_LIMIT) return full;
  return `m:${n}`;
}

/** One button per choice of an approval card, in a row of its own; null when there is none. */
export function approvalKeyboard(cardId, choices, { locale = SOURCE_LOCALE, ownChoices = true } = {}) {
  const rows = (Array.isArray(choices) ? choices : [])
    .map((choice, n) => ({ label: toText(choice), n }))
    .filter(({ label }) => label)
    .slice(0, MAX_BUTTONS)
    .map(({ label, n }) => [{ text: clip(choiceButtonText(label, locale, { ownChoices }), BUTTON_TEXT_MAX), callback_data: approvalCallbackData(cardId, n) }]);
  return rows.length ? { inline_keyboard: rows } : null;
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
 * browser has the app open; `approval` whether the card is an approval card
 * (approvalOf): forwardApprovals sends it, the app open or not.
 */
export function shouldForward({ linked = false, mode = 'all', fromTelegram = false, marked = false, flags = {}, kind, urgent = false, uiOpen = false, approval = false } = {}) {
  if (!Object.values(BOT_NOTICE_KINDS).includes(kind)) return false;
  const f = botFlags(flags);
  if (approval === true && f.forwardApprovals && (kind === BOT_NOTICE_KINDS.ask || kind === BOT_NOTICE_KINDS.card)) return true;
  if (linked && mode !== 'agent') return true;
  if (linked && kind === BOT_NOTICE_KINDS.reply && (fromTelegram || marked)) return true;
  if (linked && kind === BOT_NOTICE_KINDS.error && fromTelegram) return true;
  if (linked && urgent && kind !== BOT_NOTICE_KINDS.error) return true;
  if (f.skipWhileUiOpen && uiOpen) return false;
  if (kind === BOT_NOTICE_KINDS.reply) return false;
  if (kind === BOT_NOTICE_KINDS.error) return f.forwardErrors;
  if (urgent && f.forwardUrgent) return true;
  return f.forwardAllAsks;
}

/** The plain text of a notice. */
export function renderNotice(kind, { title = '', text = '', urgent = false, buttons = false, locale = SOURCE_LOCALE } = {}) {
  const head = clip(toText(title) || TEXT.aSession(locale), TITLE_MAX);
  const body = String(text ?? '').trim();
  if (kind === BOT_NOTICE_KINDS.reply) return `${head}\n\n${body || TEXT.emptyReply(locale)}`;
  if (kind === BOT_NOTICE_KINDS.error) return `${TEXT.turnFailed(locale, head)}${body ? `\n\n${clip(body, ERROR_TEXT_MAX)}` : ''}`;
  if (kind === BOT_NOTICE_KINDS.card) return `${TEXT.cardWaits(locale)} ${TEXT.openInOar(locale)}`;
  const asks = TEXT.asks(locale, head);
  const ask = `${urgent ? TEXT.urgent(locale, asks) : asks}\n\n${body || TEXT.noText(locale)}`;
  return buttons ? ask : `${ask}\n\n${TEXT.answerInOar(locale)}`;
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
  const locale = options.locale || SOURCE_LOCALE;
  const title = clip(toText(options.title) || TEXT.aSession(locale), TITLE_MAX);
  const prefix = kind === BOT_NOTICE_KINDS.reply ? `${title}\n\n` : `${TEXT.turnFailed(locale, title)}\n\n`;
  return {
    text: `${prefix}${body.text}`,
    entities: body.entities.map((entity) => ({ ...entity, offset: entity.offset + prefix.length })),
  };
}

// ── A closed card's message ────────────────────────────────────────────────

const CLOSED_LINE_TEXT = Object.freeze({
  answered: (l) => tServer(l, 'telegram.closed.answered', 'Answered in OAR'),
  answeredInTelegram: (l) => tServer(l, 'telegram.closed.answeredInTelegram', 'Answered in Telegram'),
  dismissed: (l) => tServer(l, 'telegram.closed.dismissed', 'Dismissed in OAR'),
  withdrawn: (l) => tServer(l, 'telegram.closed.withdrawn', 'Withdrawn by the agent'),
  expired: (l) => tServer(l, 'telegram.closed.expired', 'Expired'),
  // A paired relay's card that is gone from its Inbox: how is not known here.
  closed: (l) => tServer(l, 'telegram.closed.closed', 'Closed in OAR'),
});
export const CARD_CLOSED_LINES = Object.freeze(Object.fromEntries(Object.entries(CLOSED_LINE_TEXT).map(([key, text]) => [key, text(SOURCE_LOCALE)])));
// The answer shown on the line, in code points.
export const ANSWER_LINE_MAX = 300;
// The texts as sent, kept for the edit at close; the oldest go first.
export const SENT_TEXT_MAX = 2000;
export const LEDGER_MAX = 5000;
// Failed sends of a paired relay's card per bot before it gives up on it.
export const PAIRED_TRIES = 3;
// The socket events a card closes with: a relay_tool ask, an agent's card,
// and the sweep's timed-out cards (by id).
const CLOSE_EVENTS = new Set(['relay_ask_updated', 'relay_question_updated', 'relay_question_changed']);
const WITHDRAWN_STATUSES = new Set(['withdrawn', 'cancelled', 'timed_out']);

/**
 * The line a closed card's message ends with; null while it is open (or its
 * status is not known here). `kind` is the message's (BOT_NOTICE_KINDS): a
 * bare card notice never shows the answer. An approval card's message
 * (`approval`) does, says which paired relay answered it (`via`), and says
 * Expired for a card the sweep timed out (`expired`).
 */
export function closedCardLine({ status, kind, answer = '', via = '', approval = false, expired = false, locale = SOURCE_LOCALE } = {}) {
  const state = toText(status);
  if (state === 'answered') {
    const from = toText(via);
    let head = from === 'telegram' ? CLOSED_LINE_TEXT.answeredInTelegram(locale) : CLOSED_LINE_TEXT.answered(locale);
    if (approval === true && from && from !== 'telegram') head = tServer(locale, 'telegram.closed.answeredFrom', 'Answered from {relay}', { relay: clip(from.replace(/\s+/g, ' '), TITLE_MAX) });
    const text = kind === BOT_NOTICE_KINDS.card && approval !== true ? '' : toText(answer).replace(/\s+/g, ' ');
    // The answer as it was given (the choice's value), never translated; the
    // label separator is the locale's (common.sep.label).
    return text ? tServer(locale, 'common.sep.label', '{label}: {value}', { label: head, value: clip(text, ANSWER_LINE_MAX) }) : head;
  }
  if (state === 'dismissed') return CLOSED_LINE_TEXT.dismissed(locale);
  if (state === 'closed') return CLOSED_LINE_TEXT.closed(locale);
  if (approval === true && expired === true && state === 'timed_out') return CLOSED_LINE_TEXT.expired(locale);
  if (WITHDRAWN_STATUSES.has(state)) return CLOSED_LINE_TEXT.withdrawn(locale);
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
 * of the sweep has its id and status only, and `expired: true`.
 */
export function closedCardsOfEvent(event, payload) {
  if (!CLOSE_EVENTS.has(event) || !payload || typeof payload !== 'object') return [];
  if (event === 'relay_question_changed') {
    return (Array.isArray(payload.ids) ? payload.ids : []).map(toText).filter(Boolean).map((id) => ({ id, status: 'timed_out', expired: true }));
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
 * @param {() => string} [options.relayName] this relay's name, on an approval card's message
 */
export function createBotOutbound({ db, repository, botService, messages = null, hasActiveDevice = () => false, replyMarks = null, logger = console, ledger = createBotMessageLedger(), relayName = () => '' } = {}) {
  // botId → the promise of its last queued send: one bot's notices go out in order.
  const chains = new Map();
  const statements = {};
  // `${botId}:${chatId}:${messageId}` → { text, last, approval }: a card's message as sent.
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

  // The language of a bot's texts (telegram-bot-service.mjs localeOf).
  function localeOf(bot) {
    try { return botService?.localeOf?.(bot) || SOURCE_LOCALE; } catch { return SOURCE_LOCALE; }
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
  function keepSentTexts(botId, result, text, approval) {
    const pieces = chunkTelegramText(text);
    const sent = Array.isArray(result.messages) ? result.messages : [];
    sent.forEach((message, i) => {
      if (!message?.message_id) return;
      const key = sentKey(botId, result.chatId, message.message_id);
      sentTexts.delete(key);
      // A send cut short (`partial`): its last piece that went out is the one edited.
      sentTexts.set(key, { text: typeof message.text === 'string' ? message.text : (pieces[i] ?? ''), last: i === sent.length - 1, approval });
    });
    while (sentTexts.size > SENT_TEXT_MAX) sentTexts.delete(sentTexts.keys().next().value);
  }

  // Never throws: a send that went out stays sent (its claim is kept).
  function record(botId, result, notice, text, approval = false) {
    if (!messages || !result) return;
    try {
      if (notice.askId && (notice.kind === BOT_NOTICE_KINDS.ask || notice.kind === BOT_NOTICE_KINDS.card)) {
        try { keepSentTexts(botId, result, text, approval); } catch {}
      }
      for (const message of Array.isArray(result.messages) ? result.messages : []) {
        try {
          messages.record({ botId, chatId: result.chatId, messageId: message?.message_id, conversationId: notice.conversationId, askId: notice.askId, kind: notice.kind });
        } catch (error) {
          warn(`bot ${botId}: a sent message could not be recorded: ${error?.message || error}`);
        }
      }
    } catch {}
  }

  // An agent's card that timed out comes by its id alone: its prompt from its row.
  function questionPrompt(id) {
    try { return prepared('questionPrompt', `SELECT prompt FROM relay_questions WHERE id = ?`).get(id)?.prompt ?? null; } catch { return null; }
  }

  // The system marker of the relay's own card (relay-ask-service.mjs systemOf):
  // '' for an agent's ask, a paired relay's, or one not found.
  function askSystem(id) {
    try {
      const row = prepared('askSystem', `SELECT relay_id, created_by, creator_json FROM relay_asks WHERE id = ?`).get(id);
      if (!row || toText(row.relay_id) !== 'self' || toText(row.created_by)) return '';
      const raw = parseJson(row.creator_json);
      return raw && typeof raw === 'object' && !Array.isArray(raw) && !toText(raw.relayId) ? toText(raw.system) : '';
    } catch {
      return '';
    }
  }

  // An approval card's message: its text and its buttons.
  // A pipeline gate's options are its author's; every other approval's are OAR's.
  function approvalMessage(card, approval, urgent, locale = SOURCE_LOCALE) {
    const replyMarkup = approvalKeyboard(card.id, card.choices, { locale, ownChoices: approval.key !== 'pipeline_gate' });
    const conversationId = toText(card.conversationId);
    let relay = '';
    try { relay = toText(relayName()); } catch {}
    const session = conversationId ? (conversationTitle(conversationId) || TEXT.aSession(locale)) : '';
    const title = approvalTitle(approval.key, locale) || approval.title;
    return { text: renderApprovalNotice({ title, summary: approval.summary, session, relay, urgent, buttons: !!replyMarkup, locale }), replyMarkup };
  }

  // An approval card from its row, after a restart: `{ id, conversationId, prompt, choices, request }` or null.
  function storedCard(id) {
    try {
      if (isRelayAskId(id)) {
        const row = prepared('storedAsk', `SELECT conversation_id, question, options_json, urgency FROM relay_asks WHERE id = ?`).get(id);
        return row ? { id, conversationId: row.conversation_id, prompt: row.question, choices: parseJson(row.options_json) || [], urgent: row.urgency === 'now' } : null;
      }
      const row = prepared('storedQuestion', `SELECT conversation_id, request, choices FROM relay_questions WHERE id = ?`).get(id);
      return row ? { id, conversationId: row.conversation_id, request: row.request, choices: parseJson(row.choices) || [] } : null;
    } catch {
      return null;
    }
  }

  // The last piece of the card's message as it was sent, rendered again from
  // the card: `{ text, approval }`, the text null when it cannot be.
  function renderedAgain(bot, row, card) {
    const locale = localeOf(bot);
    // A paired relay's card is not kept here: its text only as sent.
    if (parsePairedCardKey(card.id)) return { text: null, approval: true };
    if (botFlags(bot?.flags).forwardApprovals) {
      const stored = storedCard(card.id);
      const approval = stored && approvalOf(stored, isRelayAskId(card.id) ? askSystem(card.id) : '');
      if (approval) return { text: approvalMessage(stored, approval, stored.urgent === true, locale).text, approval: true };
    }
    if (row.kind === BOT_NOTICE_KINDS.card) return { text: renderNotice(BOT_NOTICE_KINDS.card, { locale }), approval: false };
    const prompt = typeof card.prompt === 'string' ? card.prompt : questionPrompt(card.id);
    if (prompt === null) return { text: null, approval: false };
    const buttons = isRelayAskId(card.id) && !!askKeyboard(card.id, card.choices);
    const text = renderNotice(BOT_NOTICE_KINDS.ask, { title: conversationTitle(row.conversationId || card.conversationId), text: prompt, urgent: card.urgent === true, buttons, locale });
    const pieces = chunkTelegramText(text);
    return { text: pieces[pieces.length - 1] ?? null, approval: false };
  }

  // One bot's messages about a closed card: the last of each chat is edited
  // once; every one of them is in the ledger after, edited or not.
  async function editClosed(bot, card) {
    const botId = bot.id;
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
        const sent = sentTexts.get(sentKey(botId, chatId, row.messageId));
        const { text: original, approval } = sent ? { text: sent.text, approval: sent.approval === true } : renderedAgain(bot, row, card);
        const line = closedCardLine({ status: card.status, kind: row.kind, answer: card.answer, via: card.via, approval, expired: card.expired === true, locale: localeOf(bot) });
        if (!line || original === null || original === undefined) continue;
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
    return bots.map((bot) => enqueue(bot.id, () => editClosed(bot, closed)));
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
    const targets = withChat.filter((bot) => !skipped.has(bot.id) && (!notice.agentOnly || linked.get(bot.id) === 'agent') && shouldForward({ linked: linked.has(bot.id), mode: linked.get(bot.id), fromTelegram: notice.fromTelegram, marked: notice.marked, flags: bot.flags, kind: notice.kind, urgent: notice.urgent, uiOpen: open, approval: !!notice.approval }));
    if (!targets.length) return [];
    const title = conversationTitle(notice.conversationId);
    // Rendered once per language the bots speak.
    const rendered = new Map();
    const renderedIn = (locale) => {
      if (!rendered.has(locale)) rendered.set(locale, renderNoticeMessage(notice.kind, { ...notice.render, title, locale }));
      return rendered.get(locale);
    };
    return targets.map((bot) => sending(notice.askId, enqueue(bot.id, async () => {
      const locale = localeOf(bot);
      // An approval card, to a bot with forwardApprovals: its own text and buttons.
      const approval = !!notice.approval && botFlags(bot.flags).forwardApprovals;
      const approvalSent = approval ? notice.approval(locale) : null;
      const sent = approval
        ? { text: approvalSent.text, entities: null, replyMarkup: approvalSent.replyMarkup || null }
        : { ...renderedIn(locale), replyMarkup: notice.replyMarkup || null };
      const result = await botService.sendNotice(bot.id, sent);
      record(bot.id, result, notice, sent.text, approval);
      return result;
    })));
  }

  // A send went out when Telegram took at least one piece of it (sendNotice
  // answers null when nothing went out; a `partial` send did go out). A send
  // that timed out counts as not sent though Telegram may have taken it: a
  // paired relay's bot may then send it too (a second message, not none).
  const wentOut = (result) => Array.isArray(result?.messages) && result.messages.length > 0;

  // The cards a bot here sent a message about (fanOut), for forwardedHere;
  // the oldest go first. Marked only once Telegram took the send: a failed
  // send leaves the card unmarked, so a paired relay's bots may send it.
  const forwarded = new Set();
  function noteForwarded(cardId) {
    const id = toText(cardId);
    forwarded.delete(id);
    forwarded.add(id);
    while (forwarded.size > SENT_TEXT_MAX) forwarded.delete(forwarded.values().next().value);
  }
  // cardId → how many of its sends are on their way: while one is, the card
  // counts as sent (a paired relay's read in that window sends it no more);
  // a failed one then leaves no mark.
  const inFlight = new Map();
  function sending(cardId, promise) {
    const id = toText(cardId);
    if (!id) return promise;
    inFlight.set(id, (inFlight.get(id) || 0) + 1);
    // enqueue never rejects (a failed task resolves null).
    return promise.then((result) => {
      if (wentOut(result)) noteForwarded(id);
      const left = (inFlight.get(id) || 1) - 1;
      if (left > 0) inFlight.set(id, left);
      else inFlight.delete(id);
      return result;
    });
  }

  // The card ids kept in bot_messages for this relay's bots, read with one
  // query and kept until the current task ends: a paired relay's Inbox read
  // (relay-ask-routes.mjs addNotices asks once per card, in one go) costs one
  // query, not one per bot and card.
  let storedForwarded = null;
  function storedForwardedIds() {
    if (storedForwarded) return storedForwarded;
    const bots = new Set(repository.list().map((bot) => toText(bot.id)));
    const rows = prepared('forwardedIds', `SELECT DISTINCT bot_id, ask_id FROM ${BOT_MESSAGES_TABLE} WHERE ask_id IS NOT NULL`).all();
    storedForwarded = new Set(rows.filter((row) => bots.has(toText(row.bot_id))).map((row) => toText(row.ask_id)));
    queueMicrotask(() => { storedForwarded = null; });
    return storedForwarded;
  }

  /**
   * Whether a bot of this relay sent a message about the card: a send on its
   * way or taken since the relay started, or one kept in bot_messages (after
   * a restart). A paired relay's bots then leave it alone
   * (relay-ask-routes.mjs `botSent`).
   */
  function forwardedHere(cardId) {
    const id = toText(cardId);
    if (!id) return false;
    if (forwarded.has(id) || inFlight.has(id)) return true;
    if (!messages) return false;
    try {
      return storedForwardedIds().has(id);
    } catch {
      return false;
    }
  }

  // `${botId}\n${cardKey}` → 'sending' or 'sent': the paired cards a bot here
  // claimed. The check and the claim are one synchronous step, so two watch
  // sweeps close together send a card once per bot; a failed send gives the
  // claim back and counts a try (pairedTries). After a restart, bot_messages
  // answers. A card that closes leaves both at once (remoteCardClosed).
  const pairedClaims = new Map();
  const pairedTries = new Map();
  function pairedState(botId, cardKey) {
    const key = `${toText(botId)}\n${cardKey}`;
    if (pairedClaims.has(key)) return pairedClaims.get(key);
    if ((pairedTries.get(key) || 0) >= PAIRED_TRIES) return 'done';
    try {
      if (typeof messages?.listForAsk === 'function' && (messages.listForAsk(botId, cardKey) || []).length > 0) return 'done';
    } catch {}
    return null;
  }
  function bounded(map) {
    while (map.size > SENT_TEXT_MAX) map.delete(map.keys().next().value);
  }
  function forgetPaired(cardKey) {
    for (const map of [pairedClaims, pairedTries]) {
      for (const key of map.keys()) if (key.endsWith(`\n${cardKey}`)) map.delete(key);
    }
  }

  // The bots that take a paired relay's approval cards: a linked chat and forwardApprovals.
  function pairedTargets() {
    try {
      return repository.list().filter((bot) => bot.chatId !== null && bot.chatId !== undefined && botFlags(bot.flags).forwardApprovals);
    } catch {
      return [];
    }
  }

  /**
   * push.botRemoteCard's part per bot: a paired relay's card this relay
   * claimed, sent by the bots with forwardApprovals when it is one
   * (pairedApprovalOf) and no bot of its own relay sent it or is sending it
   * (`botSent`). Each bot claims it first (pairedState), so a second call
   * sends nothing to a bot that has it or is sending it. One promise per bot,
   * resolving 'sent', 'failed' (tried again on the next call), 'sending' (a
   * call before this one is sending it) or 'done' (sent before, or given up
   * after PAIRED_TRIES failed sends).
   */
  function remoteCard({ relay, item } = {}) {
    const relayId = toText(relay?.id);
    const cardId = toText(item?.id);
    if (!relayId || !cardId || item?.botSent === true) return [];
    const approval = pairedApprovalOf(item);
    if (!approval) return [];
    const targets = pairedTargets();
    if (!targets.length) return [];
    const notice = { kind: BOT_NOTICE_KINDS.card, conversationId: null, askId: pairedCardKey(relayId, cardId) };
    return targets.map((bot) => {
      const state = pairedState(bot.id, notice.askId);
      if (state) return Promise.resolve(state === 'sent' ? 'done' : state);
      const claim = `${toText(bot.id)}\n${notice.askId}`;
      pairedClaims.set(claim, 'sending');
      bounded(pairedClaims);
      return enqueue(bot.id, () => sendPaired(bot, item, relay, approval, notice)).then((result) => {
        // Closed while it was on its way: remoteCardClosed forgot it.
        if (pairedClaims.get(claim) !== 'sending') return wentOut(result) ? 'sent' : 'done';
        if (wentOut(result)) {
          pairedClaims.set(claim, 'sent');
          pairedTries.delete(claim);
          return 'sent';
        }
        pairedClaims.delete(claim);
        const tries = (pairedTries.get(claim) || 0) + 1;
        pairedTries.set(claim, tries);
        bounded(pairedTries);
        if (tries < PAIRED_TRIES) return 'failed';
        warn(`bot ${toText(bot.id)}: a paired relay's approval card was not sent after ${PAIRED_TRIES} tries; not tried again`);
        return 'done';
      });
    });
  }

  /**
   * push.botRemoteCard (remote-inbox-watch-service.mjs): remoteCard, once its
   * sends ended. `done` is false while a bot here still owes the card (a send
   * failed, or another call is sending it), so the watch tries it again.
   */
  async function remoteCardSends(args) {
    const outcomes = await Promise.all(remoteCard(args));
    return { done: outcomes.every((outcome) => outcome === 'sent' || outcome === 'done'), outcomes };
  }

  // One bot's message about a paired card: that relay's name, m: buttons.
  async function sendPaired(bot, item, relay, approval, notice) {
    const locale = localeOf(bot);
    const replyMarkup = pairedKeyboard(approval.choices, locale);
    const text = renderApprovalNotice({
      title: approvalTitle(approval.key, locale) || approval.title,
      summary: approval.summary,
      session: toText(item.session?.title) || TEXT.aSession(locale),
      relay: toText(relay.name) || toText(relay.id),
      buttons: !!replyMarkup,
      locale,
    });
    const result = await botService.sendNotice(bot.id, { text, entities: null, replyMarkup });
    record(bot.id, result, notice, text, true);
    return result;
  }

  /** The watch: a paired card sent from here is answered there (`answered`) or gone (`closed`). */
  function remoteCardClosed({ relay, id, status } = {}) {
    const relayId = toText(relay?.id);
    if (!relayId || !toText(id)) return [];
    forgetPaired(pairedCardKey(relayId, id));
    return cardClosed({ id: pairedCardKey(relayId, id), status: toText(status) === 'answered' ? 'answered' : 'closed' });
  }

  // The approval message of a card that is one (approvalOf) and still open, else null.
  function approvalNotice(card, urgent) {
    if (toText(card.status) && toText(card.status) !== 'pending') return null;
    const approval = approvalOf(card, isRelayAskId(card.id) ? askSystem(toText(card.id)) : '');
    // Rendered per bot, in its language (fanOut).
    return approval ? (locale) => approvalMessage(card, approval, urgent, locale) : null;
  }

  function askNotice(card, { urgent }) {
    const askId = toText(card.id) || null;
    const approval = askId ? approvalNotice(card, urgent) : null;
    if (!isPlainAskCard(card)) {
      return fanOut({ kind: BOT_NOTICE_KINDS.card, conversationId: card.conversationId, askId, urgent, approval, render: {} });
    }
    // Buttons only on a relay_tool ask: an agent's question is answered in OAR.
    const replyMarkup = askId && isRelayAskId(askId) ? askKeyboard(askId, card.choices) : null;
    return fanOut({
      kind: BOT_NOTICE_KINDS.ask,
      conversationId: card.conversationId,
      askId,
      urgent,
      replyMarkup,
      approval,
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
    remoteCard,
    remoteCardSends,
    remoteCardClosed,
    /** Whether a bot here takes paired relays' approval cards (the watch then claims them). */
    takesRemoteCards: () => pairedTargets().length > 0,
    forwardedHere,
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
 * here. A second call changes nothing. It also gives the push the bots'
 * part of a paired relay's cards (remote-inbox-watch-service.mjs):
 * `botsTakeRemoteCards()`, `botRemoteCard({ relay, item })` (resolves the
 * bots' outcome; notifyRemoteCard stays the web push alone),
 * `remoteCardClosed(event)` and, for this relay's Inbox read by a paired
 * relay, `botForwarded(cardId)`.
 */
export function decorateBotNotices(push, outbound) {
  if (!push || typeof push !== 'object' || !outbound || push[DECORATED]) return push;
  const handlers = {
    notifyQuestion: outbound.question,
    notifyAsk: outbound.ask,
    notifyTurnComplete: outbound.turnComplete,
    notifyTurnFailed: outbound.turnFailed,
  };
  const quiet = (fn, fallback) => (...args) => {
    try { return typeof fn === 'function' ? fn(...args) : fallback; } catch { return fallback; }
  };
  push.botsTakeRemoteCards = quiet(outbound.takesRemoteCards, false);
  push.remoteCardClosed = quiet(outbound.remoteCardClosed, []);
  push.botForwarded = quiet(outbound.forwardedHere, false);
  push.botRemoteCard = quiet(outbound.remoteCardSends, null);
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
