// Settings → Bots, what is shown and checked (bots-settings.js draws it):
// the notice flags in their order, a bot's poll state as a line, the start
// code's link and expiry, and what a form may send. No DOM, no network: the
// unit tests run these as they are.
//
// A bot token passes through validateBotToken only; nothing here keeps it.

import { LOCALE_NAMES, SUPPORTED_LOCALES, t, tp } from './i18n-core.mjs';

// The notice flags, in the order Settings shows them. The defaults are the
// relay's (BOT_FLAG_DEFAULTS); a bot's view always carries all of them.
export const BOT_FLAG_ROWS = Object.freeze([
  Object.freeze({ key: 'forwardUrgent', label: t('bots.flag.forwardUrgent', 'Forward urgent cards'), help: t('bots.flag.forwardUrgentHelp', 'Questions an agent marked urgent.') }),
  Object.freeze({ key: 'forwardAllAsks', label: t('bots.flag.forwardAllAsks', 'Forward all ask cards'), help: t('bots.flag.forwardAllAsksHelp', 'Every question an agent asks you.') }),
  Object.freeze({ key: 'forwardApprovals', label: t('bots.flag.forwardApprovals', 'Approval cards'), help: t('bots.flag.forwardApprovalsHelp', 'Send every card that blocks an agent, with buttons.') }),
  Object.freeze({ key: 'forwardErrors', label: t('bots.flag.forwardErrors', 'Forward errors'), help: t('bots.flag.forwardErrorsHelp', 'Failed turns and stopped workers.') }),
  Object.freeze({ key: 'skipWhileUiOpen', label: t('bots.flag.skipWhileUiOpen', 'Skip while the app is open'), help: t('bots.flag.skipWhileUiOpenHelp', 'Nothing is sent while OAR is open in a browser, except approval cards.') }),
]);
export const BOT_FLAG_KEYS = Object.freeze(BOT_FLAG_ROWS.map((row) => row.key));

// `<bot id>:<secret>`, as BotFather hands it out (shared/telegram-api.mjs
// checks the same form on the relay).
const BOT_TOKEN_RE = /^\d{1,20}:[A-Za-z0-9_-]{20,200}$/;
export const BOT_NAME_MAX = 60;

function toText(value) {
  return String(value ?? '').trim();
}

// "just now", "5 min ago", "3 h ago", "2 d ago" (RC3's short words, not
// Intl's longer ones); never in the future.
function formatAgo(value, now) {
  const at = Date.parse(toText(value));
  if (!Number.isFinite(at)) return '';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45) return t('bots.ago.justNow', 'just now');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return tp('bots.ago.minutes', { one: '{count} min ago', other: '{count} min ago' }, { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return tp('bots.ago.hours', { one: '{count} h ago', other: '{count} h ago' }, { count: hours });
  return tp('bots.ago.days', { one: '{count} d ago', other: '{count} d ago' }, { count: Math.round(hours / 24) });
}

/** '' when the token has a bot token's form, else what is wrong (never the token). */
export function validateBotToken(token) {
  const value = toText(token);
  if (!value) return t('bots.token.missing', 'Paste the bot token from BotFather.');
  if (!BOT_TOKEN_RE.test(value)) return t('bots.token.invalid', 'That is not a bot token: BotFather gives it as <digits>:<secret>.');
  return '';
}

export function validateBotName(name) {
  const value = toText(name);
  if (value.length > BOT_NAME_MAX) return t('bots.name.tooLong', 'The name is longer than {max} characters.', { max: BOT_NAME_MAX });
  return '';
}

/**
 * The body of POST /api/bots, or { error }. The token is the only field
 * needed: an empty name is left out and the relay takes Telegram's.
 */
export function newBotRequest({ name = '', token = '' } = {}) {
  const error = validateBotName(name) || validateBotToken(token);
  if (error) return { error };
  const named = toText(name);
  return { body: named ? { name: named, token: toText(token) } : { token: toText(token) } };
}

/** The body of PATCH /api/bots/:id for one flag. */
export function flagRequest(key, value) {
  if (!BOT_FLAG_KEYS.includes(key)) return null;
  return { flags: { [key]: value === true } };
}

/** All flags of a view, the defaults where one is missing. */
export function botFlagValues(bot) {
  const flags = bot?.flags && typeof bot.flags === 'object' ? bot.flags : {};
  return BOT_FLAG_ROWS.map((row) => ({
    ...row,
    checked: typeof flags[row.key] === 'boolean' ? flags[row.key] : row.key === 'forwardUrgent',
  }));
}

const STOP_TEXT = {
  conflict: () => t('bots.poll.conflict', 'Stopped: another poller or a webhook uses this bot.'),
  unauthorized: () => t('bots.poll.unauthorized', 'Stopped: Telegram does not accept the bot\'s token. Replace the token, then restart.'),
};
const stoppedText = () => t('bots.poll.stopped', 'Stopped.');
const STOPPED_REASONS = {
  no_token: () => t('bots.poll.noToken', 'Stopped: this bot has no token on the relay.'),
  webhook_mode: () => t('bots.poll.webhookMode', 'Stopped: this bot is set to webhook.'),
  removed: stoppedText,
};

/**
 * The poll as Settings shows it: `{ kind, text, error, since, canRestart }`.
 * kind is running, retrying, stopped or idle.
 */
export function describePoll(bot, now = Date.now()) {
  const poll = bot?.poll && typeof bot.poll === 'object' ? bot.poll : {};
  const state = toText(poll.state) || 'idle';
  const error = toText(poll.error);
  const ago = formatAgo(poll.since, now);
  const since = ago ? ` ${t('bots.poll.since', 'Since {ago}.', { ago })}` : '';
  const pollsAtAll = bot?.hasToken === true && toText(bot?.mode || 'polling') === 'polling';
  if (state === 'polling') return { kind: 'running', text: `${t('bots.poll.running', 'Running: listening to Telegram.')}${since}`, error: '', since: poll.since || null, canRestart: false };
  if (state === 'backoff') {
    const retrying = error
      ? t('bots.poll.retrying', 'Telegram could not be reached ({error}); trying again.', { error })
      : t('bots.poll.retryingNoError', 'Telegram could not be reached (error); trying again.');
    return { kind: 'retrying', text: `${retrying}${since}`, error, since: poll.since || null, canRestart: false };
  }
  if (state === 'conflict' || state === 'unauthorized') {
    return { kind: 'stopped', text: `${STOP_TEXT[state]()}${error && error !== state ? ` (${error})` : ''}${since}`, error: error || state, since: poll.since || null, canRestart: pollsAtAll };
  }
  if (state === 'stopped') {
    return { kind: 'stopped', text: `${(STOPPED_REASONS[error] || stoppedText)()}${since}`, error, since: poll.since || null, canRestart: pollsAtAll };
  }
  return { kind: 'idle', text: pollsAtAll ? t('bots.poll.idle', 'Not polling.') : t('bots.poll.idleNoToken', 'Not polling: the bot has no token.'), error: '', since: null, canRestart: pollsAtAll };
}

/** https://t.me/<bot>?start=CODE, or '' without a username or a code. */
export function telegramStartLink(username, code) {
  const user = toText(username).replace(/^@/, '');
  const value = toText(code);
  if (!/^[A-Za-z0-9_]{1,64}$/.test(user) || !/^[A-Za-z0-9]{1,64}$/.test(value)) return '';
  return `https://t.me/${user}?start=${value}`;
}

/** "Works once, for 9 more minutes." or '' once expired. */
export function describeCodeExpiry(expiresAt, now = Date.now()) {
  const at = Date.parse(toText(expiresAt));
  if (!Number.isFinite(at) || at <= now) return '';
  const seconds = Math.ceil((at - now) / 1000);
  return seconds >= 60
    ? t('bots.code.expiryMinutes', 'Works once, for {minutes} more min.', { minutes: Math.ceil(seconds / 60) })
    : t('bots.code.expirySeconds', 'Works once, for {seconds} more s.', { seconds });
}

/**
 * What the chat part of a bot shows: a code button, or, with a chat
 * linked, "unlink first" (the relay answers 409 BOT_CHAT_LINKED to a code).
 */
export function chatLinkAction(bot) {
  if (bot?.chatLinked === true) {
    return { kind: 'linked', text: t('bots.chat.linked', 'Linked to your Telegram chat. To link another chat, unlink this one first.'), canCode: false, canUnlink: true };
  }
  if (bot?.hasToken !== true) return { kind: 'no-token', text: t('bots.chat.noToken', 'Replace the token before linking a chat.'), canCode: false, canUnlink: false };
  return { kind: 'unlinked', text: t('bots.chat.unlinked', 'No chat is linked. Make a start code and send it to the bot.'), canCode: true, canUnlink: false };
}

/** The bot's title line: "Home · @home_bot". */
export function describeBot(bot) {
  const name = toText(bot?.name) || t('bots.bot.unnamed', 'Telegram bot');
  const user = toText(bot?.username);
  return user ? `${name} · @${user}` : name;
}

/** A code the relay sent, as the page keeps it until it expires or is used. */
export function startCodeFrom(payload, bot) {
  const code = toText(payload?.code);
  if (!code) return null;
  const link = telegramStartLink(payload?.username || bot?.username, code);
  return { code, link, expiresAt: toText(payload?.expiresAt) };
}

// ─── What a linked session sends ────────────────────────────────────────────

// A link's mode, the owner's choice: every reply, card and error of the
// session (`all`, the default), or what its agent decides (`agent`).
export const BOT_LINK_MODE_OPTIONS = Object.freeze([
  Object.freeze({ value: 'all', label: t('bots.linkMode.all', 'Every reply') }),
  Object.freeze({ value: 'agent', label: t('bots.linkMode.agent', 'Agent decides') }),
]);
export const BOT_LINK_MODE_HELP = t('bots.linkMode.help', 'Agent decides: only the replies to what you wrote in Telegram, urgent cards, the flags above, and what the agent sends itself.');

/** The bot's linked sessions as Settings lists them: `[{ conversationId, title, mode, isDefault, archived }]`. */
export function linkedSessionRows(bot, titleOf = () => '') {
  return (Array.isArray(bot?.sessions) ? bot.sessions : [])
    .filter((link) => toText(link?.conversationId))
    .map((link) => ({
      conversationId: toText(link.conversationId),
      title: toText(titleOf(link.conversationId)) || t('bots.session.untitled', 'Untitled session'),
      mode: link.mode === 'agent' ? 'agent' : 'all',
      isDefault: link.isDefault === true,
      archived: link.archived === true,
    }));
}

/** The body of POST /api/bots/:id/sessions/:conversationId/mode, or null for a mode that is not one. */
export function sessionModeRequest(mode) {
  return BOT_LINK_MODE_OPTIONS.some((option) => option.value === mode) ? { mode } : null;
}

// ─── Inbound mode (slice 7) ─────────────────────────────────────────────────

/**
 * The bot's inbound mode as Settings shows it: `{ mode, text, switchTo,
 * switchLabel, help, canSwitch }`. Polling is the default; webhook mode has
 * Telegram post the updates to the relay's public https address.
 */
export function describeInboundMode(bot) {
  const mode = toText(bot?.mode) === 'webhook' ? 'webhook' : 'polling';
  const canSwitch = bot?.hasToken === true;
  if (mode === 'webhook') {
    return {
      mode,
      text: t('bots.mode.webhook', 'Webhook: Telegram sends the updates to this relay.'),
      switchTo: 'polling',
      switchLabel: t('bots.mode.switchToPolling', 'Switch to polling'),
      help: t('bots.mode.switchToPollingHelp', 'Removes the webhook with Telegram and polls again.'),
      canSwitch,
    };
  }
  return {
    mode,
    text: '',
    switchTo: 'webhook',
    switchLabel: t('bots.mode.switchToWebhook', 'Switch to webhook'),
    help: t('bots.mode.switchToWebhookHelp', 'Telegram then sends the updates to this relay\'s public https address instead of being polled.'),
    canSwitch,
  };
}

/** The body of POST /api/bots/:id/mode, or null for a mode that is not one. */
export function modeRequest(mode) {
  return mode === 'polling' || mode === 'webhook' ? { mode } : null;
}

// ─── Language ───────────────────────────────────────────────────────────────

/**
 * The bot's Language choices: the last active device (`''`, the default)
 * first, then each app language under its own name.
 */
export function botLocaleOptions() {
  return [
    { value: '', label: t('bots.locale.lastDevice', 'Last active device (default)') },
    ...SUPPORTED_LOCALES.map((locale) => ({ value: locale, label: LOCALE_NAMES[locale] || locale })),
  ];
}

/** The bot's Language setting: a supported locale, or '' for the last active device. */
export function botLocaleValue(bot) {
  const locale = toText(bot?.locale);
  return SUPPORTED_LOCALES.includes(locale) ? locale : '';
}

/** The body of PATCH /api/bots/:id for a Language choice, or null for one that is not offered. */
export function localeRequest(locale) {
  const value = toText(locale);
  if (!value) return { locale: '' };
  return SUPPORTED_LOCALES.includes(value) ? { locale: value } : null;
}
