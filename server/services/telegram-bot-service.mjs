'use strict';

// The relay's Telegram bots, inbound by long polling (docs/plans/bot-interface.md,
// slice 2). One poll per bot in mode `polling` that has a token: getUpdates
// waits up to 50 s, the updates are handled in order and the offset after the
// last one is stored (bots.polling_offset), so a restart neither loses nor
// repeats them. A failure waits and tries again (1 s doubling to 60 s, or
// Telegram's retry_after); a 409 conflict (another poller on the same token,
// or a webhook set) stops the poll rather than fight over the updates, and so
// does a token Telegram no longer accepts (401/404). The bot's state says why.
//
// Linking: the owner asks for a start code (createLinkCode); it is single
// use, expires after 10 minutes, and goes after 5 wrong tries. `/start CODE`
// in a private chat with the bot links that chat (bots.chat_id). Until then,
// and from then on for every other chat, updates are ignored: no answer, no
// log line with their content. Updates of the linked chat go to `onLinkedUpdate`
// (the inbound slices); here they are only acknowledged by the offset.
//
// The token is read from the secret store each time a poll starts and never
// leaves this module: no log line, error or view carries it, in any form
// (redactTelegramToken also takes out its percent-encoded and partial forms).

import crypto from 'node:crypto';

import {
  TELEGRAM_MAX_POLL_SECONDS,
  TelegramApiError,
  createTelegramApiClient,
  normalizeTelegramBotToken,
  redactTelegramToken,
} from '../../shared/telegram-api.mjs';
import { BOT_NAME_MAX } from '../repositories/bot-repository.mjs';
import { normalizeUiLocale, resolveBotLocale, tServer } from '../i18n.mjs';
import { isStorageError } from './storage-health-service.mjs';

export const LINK_CODE_TTL_MS = 10 * 60_000;
export const LINK_CODE_MAX_TRIES = 5;
export const LINK_CODE_LENGTH = 8;
// No 0/O, 1/I: the code may be typed by hand.
const LINK_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const POLL_BACKOFF_MIN_MS = 1_000;
export const POLL_BACKOFF_MAX_MS = 60_000;
// While the relay's storage is on hold: the next round is tried this much later.
export const HELD_POLL_DELAY_MS = 30_000;
// The updates a poll asks for; the inbound slices handle callback queries.
export const POLL_ALLOWED_UPDATES = Object.freeze(['message', 'callback_query']);
export const BOT_POLL_STATES = Object.freeze({
  idle: 'idle',
  polling: 'polling',
  backoff: 'backoff',
  conflict: 'conflict',
  unauthorized: 'unauthorized',
  stopped: 'stopped',
});
// The notice flags of a bot (Settings → Bots) and their defaults; the stored
// object only holds the ones the owner set. The outbound slice reads them.
// forwardApprovals: every card that blocks an agent (an approval, a pipeline
// hold), with its summary and buttons, even while the app is open.
export const BOT_FLAG_DEFAULTS = Object.freeze({
  forwardUrgent: true,
  forwardAllAsks: false,
  forwardApprovals: false,
  forwardErrors: false,
  skipWhileUiOpen: false,
});
/** The reply to `/start CODE` that linked the chat, in the bot's language. */
export function linkedReplyText(locale) {
  return tServer(locale, 'telegram.linked', 'This chat is now linked to the relay. Messages from any other chat are ignored.');
}
export const LINKED_REPLY_TEXT = linkedReplyText('en');
const START_RE = /^\/start(?:@[A-Za-z0-9_]{1,64})?(?:\s+(\S+))?\s*$/;

export class BotServiceError extends Error {
  constructor(message, { status = 400, code = 'BOT_ERROR' } = {}) {
    super(message);
    this.name = 'BotServiceError';
    this.status = status;
    this.code = code;
  }
}

function toText(value) {
  return String(value ?? '').trim();
}

/**
 * The bot's Language setting as stored beside its flags (flags_json.locale,
 * no migration): a supported locale, or '' for the last active device.
 */
export function botLocaleSetting(stored) {
  return normalizeUiLocale(stored?.locale);
}

/** What flags_json holds: the flags, and the Language setting when one is set. */
function storedFlags(flags, locale) {
  const out = botFlags(flags);
  return locale ? { ...out, locale } : out;
}

/** The stored flags over the defaults; keys that are not flags are left out. */
export function botFlags(stored) {
  const out = { ...BOT_FLAG_DEFAULTS };
  for (const key of Object.keys(BOT_FLAG_DEFAULTS)) {
    if (typeof stored?.[key] === 'boolean') out[key] = stored[key];
  }
  return out;
}

// The bot's own id, the digits before the colon: the same bot keeps it when
// BotFather gives it a new token.
function telegramIdOf(token) {
  const at = String(token || '').indexOf(':');
  return at > 0 ? token.slice(0, at) : '';
}

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest();
}

/**
 * @param {object} options
 * @param {ReturnType<import('../repositories/bot-repository.mjs').createBotRepository>} options.repository
 * @param {{ botToken: Function, setBotToken: Function, deleteBotToken: Function, botTokenIds?: Function }} options.secrets
 * @param {Function} [options.fetchImpl] Telegram's fetch (tests: a fake; never the network)
 * @param {Function} [options.onLinkedUpdate] `({ bot, update, api })` for an update of the linked chat
 */
export function createTelegramBotService({
  repository,
  secrets,
  fetchImpl = globalThis.fetch,
  baseUrl = undefined,
  createClient = createTelegramApiClient,
  logger = console,
  now = () => Date.now(),
  random = Math.random,
  randomBytes = crypto.randomBytes,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  pollSeconds = TELEGRAM_MAX_POLL_SECONDS,
  onLinkedUpdate = null,
  links = null,
  // The storage hold (storage-hold.mjs): while true no round fetches or
  // handles an update; Telegram keeps them, the offset is not moved.
  isHeld = () => false,
  // A storage error while an update is handled or its offset stored: the
  // hold hears of it, and the round stops (no tight loop, nothing twice).
  noteStorageError = () => {},
  // The last active device's locale (app-settings.mjs getUiLocaleLast), for
  // a bot without a Language setting of its own.
  uiLocaleLast = () => '',
} = {}) {
  // botId → { chain, stopped, controller, timer, state, error, since, failures }
  const pollers = new Map();
  // botId → { poller, promise } of a round by hand (pollOnce) while it runs.
  const manualRounds = new Map();
  // botId → { hash, expiresAt, tries }
  const linkCodes = new Map();
  // Why a poll ended (conflict, token refused), until it starts again.
  const stoppedStates = new Map();
  // The Telegram ids an add or a token change is checking with getMe right
  // now: taken before the await, so two requests with one token cannot both pass.
  const telegramIdsInFlight = new Set();
  let started = false;
  // The notices on their way (sendNotice): stop() aborts them.
  let outboundController = new AbortController();

  function tokenOf(botId) {
    try { return normalizeTelegramBotToken(secrets.botToken(botId)); } catch { return ''; }
  }

  // Every log line goes through here: each bot token the relay holds (and
  // the one being added) is taken out first.
  function redactAll(text, extraTokens = []) {
    let out = String(text ?? '');
    let ids = [];
    try { ids = secrets.botTokenIds?.() || []; } catch {}
    for (const token of [...ids.map(tokenOf), ...extraTokens]) {
      if (token) out = redactTelegramToken(out, token);
    }
    return out;
  }

  function log(level, text, extraTokens) {
    try { logger?.[level]?.(`[bots] ${redactAll(text, extraTokens)}`); } catch {}
  }

  function client(token) {
    return createClient({ token, fetchImpl, ...(baseUrl ? { baseUrl } : {}) });
  }

  function setState(poller, state, error = null) {
    if (poller.state !== state || poller.error !== error) {
      poller.state = state;
      poller.error = error;
      poller.since = new Date(now()).toISOString();
    }
  }

  function pendingCode(botId) {
    const entry = linkCodes.get(botId);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      linkCodes.delete(botId);
      return null;
    }
    return entry;
  }

  function view(bot) {
    const poller = pollers.get(bot.id);
    const code = pendingCode(bot.id);
    return {
      id: bot.id,
      name: bot.name,
      username: bot.username,
      mode: bot.mode,
      flags: botFlags(bot.flags),
      // '' follows the last active device.
      locale: botLocaleSetting(bot.flags),
      chatLinked: bot.chatId !== null,
      hasToken: !!tokenOf(bot.id),
      poll: poller
        ? { state: poller.state, error: poller.error, since: poller.since }
        : { state: BOT_POLL_STATES.idle, error: null, since: null },
      linkCode: code ? { expiresAt: new Date(code.expiresAt).toISOString() } : null,
      sessions: linkedSessions(bot.id),
      createdAt: bot.createdAt,
      updatedAt: bot.updatedAt,
    };
  }

  // The sessions a bot is linked to (slice 4): `[{ conversationId, isDefault, archived, mode }]`, oldest first.
  function linkedSessions(botId) {
    try { return (links?.listForBot(botId) || []).map(({ conversationId, isDefault, archived, mode }) => ({ conversationId, isDefault, archived: archived === true, mode: mode || 'all' })); } catch { return []; }
  }

  function requireBot(botId) {
    const bot = repository.get(botId);
    if (!bot) throw new BotServiceError('No such bot', { status: 404, code: 'BOT_NOT_FOUND' });
    return bot;
  }

  // ── Linking ────────────────────────────────────────────────────────────────

  function codeMatches(entry, code) {
    const given = toText(code).toUpperCase();
    if (given.length !== LINK_CODE_LENGTH) return false;
    return crypto.timingSafeEqual(hashCode(given), entry.hash);
  }

  async function tryLink(bot, message, api, signal) {
    const chat = message?.chat;
    if (!chat || chat.type !== 'private') return false;
    const match = START_RE.exec(String(message.text ?? ''));
    if (!match || !match[1]) return false;
    const entry = pendingCode(bot.id);
    if (!entry) return false;
    if (!codeMatches(entry, match[1])) {
      entry.tries += 1;
      if (entry.tries >= LINK_CODE_MAX_TRIES) {
        linkCodes.delete(bot.id);
        log('warn', `bot ${bot.id}: the start code was dropped after ${LINK_CODE_MAX_TRIES} wrong tries`);
      }
      return false;
    }
    linkCodes.delete(bot.id);
    const chatId = String(chat.id);
    repository.setChatId(bot.id, chatId);
    log('log', `bot ${bot.id}: a chat was linked`);
    try {
      await api.sendMessage({ chatId, text: linkedReplyText(localeOf(bot)), signal });
    } catch (error) {
      log('warn', `bot ${bot.id}: the link confirmation could not be sent (${error?.code || 'error'}: ${error?.message || error})`);
    }
    return true;
  }

  // `signal` is the poll's: a stop aborts what a handler sends.
  async function handleUpdate(botId, update, api, signal) {
    // Read again per update: an earlier update of the batch may have linked a chat.
    const bot = repository.get(botId);
    if (!bot) return;
    const message = update?.message || null;
    const chatId = message?.chat?.id ?? update?.callback_query?.message?.chat?.id;
    if (bot.chatId === null) {
      if (message) await tryLink(bot, message, api, signal);
      return;
    }
    if (chatId === undefined || chatId === null || String(chatId) !== bot.chatId) return;
    if (typeof onLinkedUpdate === 'function') await onLinkedUpdate({ bot, update, api, signal });
  }

  // ── Polling ────────────────────────────────────────────────────────────────

  function backoffMs(failures, retryAfter) {
    if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(POLL_BACKOFF_MAX_MS * 5, retryAfter * 1000);
    const base = Math.min(POLL_BACKOFF_MAX_MS, POLL_BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1));
    // ±20 %, so several bots do not retry in step.
    return Math.max(POLL_BACKOFF_MIN_MS, Math.round(base * (0.8 + random() * 0.4)));
  }

  /** One getUpdates and its updates; resolves the delay before the next, or null to stop. */
  async function pollOnce(botId, poller = pollers.get(botId)) {
    const bot = repository.get(botId);
    if (!bot || bot.mode !== 'polling') {
      setState(poller, BOT_POLL_STATES.stopped, bot ? 'webhook_mode' : 'removed');
      return null;
    }
    const token = tokenOf(botId);
    if (!token) {
      setState(poller, BOT_POLL_STATES.stopped, 'no_token');
      return null;
    }
    const api = client(token);
    // One controller for the whole round, the updates' handling included:
    // a stop aborts the long poll and anything a handler still sends.
    const controller = new AbortController();
    poller.controller = controller;
    try {
      return await pollRound(botId, poller, bot, api, controller.signal);
    } finally {
      if (poller.controller === controller) poller.controller = null;
    }
  }

  async function pollRound(botId, poller, bot, api, signal) {
    // Running from the first request on, not only after Telegram's first answer.
    if (poller.state === BOT_POLL_STATES.idle) setState(poller, BOT_POLL_STATES.polling);
    if (isHeld()) return HELD_POLL_DELAY_MS;
    let updates;
    try {
      updates = await api.getUpdates({
        offset: bot.pollingOffset > 0 ? bot.pollingOffset : null,
        timeoutSeconds: pollSeconds,
        allowedUpdates: POLL_ALLOWED_UPDATES,
        signal,
      });
    } catch (error) {
      if (poller.stopped) return null;
      const code = error instanceof TelegramApiError ? error.code : 'error';
      if (code === 'conflict') {
        setState(poller, BOT_POLL_STATES.conflict, code);
        log('warn', `bot ${botId}: polling stopped, Telegram reports a conflict (another poller or a webhook uses this bot)`);
        return null;
      }
      if (code === 'unauthorized' || code === 'not_found') {
        setState(poller, BOT_POLL_STATES.unauthorized, code);
        log('warn', `bot ${botId}: polling stopped, Telegram does not accept the bot's token any more`);
        return null;
      }
      poller.failures += 1;
      setState(poller, BOT_POLL_STATES.backoff, code);
      // A new kind of failure, and every tenth in a row: a long outage is not a log flood.
      if (code !== poller.loggedCode || poller.failures % 10 === 0) {
        poller.loggedCode = code;
        log('warn', `bot ${botId}: getUpdates failed (${code}, ${poller.failures}x): ${error?.message || error}`);
      }
      return backoffMs(poller.failures, error?.retryAfter);
    }
    if (poller.stopped) return null;
    poller.failures = 0;
    poller.loggedCode = null;
    setState(poller, BOT_POLL_STATES.polling);
    for (const update of updates) {
      const id = Number(update?.update_id);
      if (poller.stopped) return null;
      if (isHeld()) return HELD_POLL_DELAY_MS; // this one and the rest come again after the hold
      try {
        await handleUpdate(botId, update, api, signal);
      } catch (error) {
        if (isStorageError(error)) {
          noteStorageError(error, `bot ${botId}: an update`);
          return HELD_POLL_DELAY_MS;
        }
        log('warn', `bot ${botId}: an update could not be handled: ${error?.message || error}`);
      }
      if (isHeld()) return HELD_POLL_DELAY_MS; // held while it was handled: it may not have been, so it comes again
      if (Number.isSafeInteger(id)) {
        try {
          repository.setPollingOffset(botId, id + 1);
        } catch (error) {
          // Not stored: the next round would hand the same update again.
          noteStorageError(error, `bot ${botId}: the polling offset`);
          if (!isStorageError(error)) log('warn', `bot ${botId}: the polling offset could not be stored: ${error?.message || error}`);
          return HELD_POLL_DELAY_MS;
        }
      }
    }
    return 0;
  }

  function schedule(botId, poller, delay) {
    if (poller.stopped || pollers.get(botId) !== poller) return;
    poller.timer = setTimer(async () => {
      poller.timer = null;
      if (poller.stopped) return;
      let next = null;
      try {
        // A round by hand (pollOnce) still running: this one starts after it,
        // never a second getUpdates beside it.
        const manual = manualRounds.get(botId);
        if (manual) await manual.promise.catch(() => {});
        if (poller.stopped) return;
        next = await pollOnce(botId, poller);
      } catch (error) {
        log('warn', `bot ${botId}: poll failed: ${error?.message || error}`);
        next = POLL_BACKOFF_MAX_MS;
      }
      // Stopped from outside (stop, remove) while the poll ran: nothing to record.
      if (poller.stopped) return;
      if (next === null) {
        if (pollers.get(botId) === poller) pollers.delete(botId);
        poller.stopped = true;
        // Kept for the view: why it stopped.
        stoppedStates.set(botId, { state: poller.state, error: poller.error, since: poller.since });
        return;
      }
      schedule(botId, poller, next);
    }, delay);
    poller.timer?.unref?.();
  }

  function newPoller() {
    return { stopped: false, controller: null, timer: null, state: BOT_POLL_STATES.idle, error: null, since: new Date(now()).toISOString(), failures: 0, loggedCode: null };
  }

  function startPoller(botId) {
    if (!started || pollers.has(botId)) return;
    stoppedStates.delete(botId);
    const poller = newPoller();
    pollers.set(botId, poller);
    // Running from the start: the reply of add, restart or a new token shows
    // it, not idle. A failed first round still moves it on to its end state.
    setState(poller, BOT_POLL_STATES.polling);
    schedule(botId, poller, 0);
  }

  function stopPoller(botId) {
    const poller = pollers.get(botId);
    stoppedStates.delete(botId);
    const manual = manualRounds.get(botId);
    if (manual) {
      manual.poller.stopped = true;
      try { manual.poller.controller?.abort(); } catch {}
    }
    if (!poller) return;
    pollers.delete(botId);
    poller.stopped = true;
    if (poller.timer) clearTimer(poller.timer);
    poller.timer = null;
    try { poller.controller?.abort(); } catch {}
  }

  function start() {
    if (started) return;
    started = true;
    let bots = [];
    try { bots = repository.list(); } catch (error) {
      log('warn', `the bots could not be read: ${error?.message || error}`);
    }
    for (const bot of bots) {
      if (bot.mode === 'polling' && tokenOf(bot.id)) startPoller(bot.id);
    }
  }

  function stop() {
    started = false;
    try { outboundController.abort(); } catch {}
    outboundController = new AbortController();
    stopWebhookHandling();
    for (const botId of new Set([...pollers.keys(), ...manualRounds.keys()])) stopPoller(botId);
  }

  // ── Owner actions (the routes) ─────────────────────────────────────────────

  function listView() {
    return repository.list().map((bot) => {
      const shown = view(bot);
      const ended = stoppedStates.get(bot.id);
      if (!pollers.has(bot.id) && ended) shown.poll = { ...ended };
      return shown;
    });
  }

  function getView(botId) {
    return listView().find((bot) => bot.id === botId) || null;
  }

  async function add({ name = '', token = '' } = {}) {
    if (!repository.available()) throw new BotServiceError('Bots are not available on this relay yet.', { status: 503, code: 'BOT_UNAVAILABLE' });
    const value = normalizeTelegramBotToken(token);
    if (!value) throw new BotServiceError('That is not a Telegram bot token (<digits>:<secret>, as BotFather gives it).', { code: 'BOT_TOKEN_INVALID' });
    const telegramId = telegramIdOf(value);
    const exists = () => new BotServiceError('This bot is already added on this relay.', { status: 409, code: 'BOT_EXISTS' });
    if (repository.list().some((bot) => telegramIdOf(tokenOf(bot.id)) === telegramId)) throw exists();
    // Checked and taken with no await between: a second add of the same bot
    // while this one waits for Telegram is refused, not stored twice.
    if (telegramIdsInFlight.has(telegramId)) throw exists();
    telegramIdsInFlight.add(telegramId);
    try {
      return await addChecked({ name, value });
    } finally {
      telegramIdsInFlight.delete(telegramId);
    }
  }

  /** getMe with the token: the bot Telegram knows it as, or a BotServiceError. */
  async function checkToken(value, what) {
    let me;
    try {
      me = await client(value).getMe();
    } catch (error) {
      const code = error instanceof TelegramApiError ? error.code : 'error';
      if (code === 'unauthorized' || code === 'not_found') {
        throw new BotServiceError('Telegram did not accept this token.', { code: 'BOT_TOKEN_REJECTED' });
      }
      log('warn', `getMe for ${what} failed (${code}): ${error?.message || error}`, [value]);
      throw new BotServiceError('Telegram could not be reached to check the token; try again.', { status: 502, code: 'BOT_TELEGRAM_UNREACHABLE' });
    }
    if (!me || me.is_bot !== true) throw new BotServiceError('Telegram did not accept this token.', { code: 'BOT_TOKEN_REJECTED' });
    return me;
  }

  async function addChecked({ name, value }) {
    const me = await checkToken(value, 'a new bot');
    const username = toText(me.username);
    // The name typed in wins; without one the bot is called what Telegram
    // calls it (getMe's first_name is the name set in BotFather).
    const named = toText(name).slice(0, BOT_NAME_MAX) || toText(me.first_name).slice(0, BOT_NAME_MAX);
    const id = `bot_${randomBytes(6).toString('hex')}`;
    try {
      secrets.setBotToken(id, value);
    } catch (error) {
      log('warn', `the token of bot ${id} could not be stored: ${error?.message || error}`, [value]);
      throw new BotServiceError('The bot token could not be stored on this relay.', { status: 500, code: 'BOT_TOKEN_NOT_STORED' });
    }
    try {
      repository.insert({ id, name: named || username || 'Telegram bot', username }); // i18n-ignore: the stored default name, data
    } catch (error) {
      try { secrets.deleteBotToken(id); } catch {}
      log('warn', `bot ${id} could not be stored: ${error?.message || error}`, [value]);
      throw new BotServiceError('The bot could not be stored on this relay.', { status: 500, code: 'BOT_NOT_STORED' });
    }
    log('log', `bot ${id} added`);
    startPoller(id);
    return getView(id);
  }

  /**
   * A new token for the same bot (BotFather's revoke): checked with getMe,
   * stored over the old one, and the poll started again with it. The chat
   * link and the session links stay. Another bot's token is refused: its
   * chat and links would not be this bot's.
   */
  async function replaceToken(botId, token = '') {
    const bot = requireBot(botId);
    const value = normalizeTelegramBotToken(token);
    if (!value) throw new BotServiceError('That is not a Telegram bot token (<digits>:<secret>, as BotFather gives it).', { code: 'BOT_TOKEN_INVALID' });
    const telegramId = telegramIdOf(value);
    const held = telegramIdOf(tokenOf(bot.id));
    // A bot added before its id was known (no token left) takes any bot that no other holds.
    if (held && held !== telegramId) {
      throw new BotServiceError('This token belongs to another Telegram bot; add that one as a new bot.', { status: 409, code: 'BOT_TOKEN_OTHER_BOT' });
    }
    if (!held && repository.list().some((other) => other.id !== bot.id && telegramIdOf(tokenOf(other.id)) === telegramId)) {
      throw new BotServiceError('This bot is already added on this relay.', { status: 409, code: 'BOT_EXISTS' });
    }
    if (telegramIdsInFlight.has(telegramId)) {
      throw new BotServiceError('This bot\'s token is being checked already; try again.', { status: 409, code: 'BOT_TOKEN_BUSY' });
    }
    telegramIdsInFlight.add(telegramId);
    try {
      const me = await checkToken(value, `bot ${bot.id}'s new token`);
      if (!repository.get(bot.id)) throw new BotServiceError('No such bot', { status: 404, code: 'BOT_NOT_FOUND' });
      const webhookLeft = bot.mode === 'webhook' ? await deleteWebhookWithOldToken(bot.id) : true;
      try {
        secrets.setBotToken(bot.id, value);
      } catch (error) {
        log('warn', `the new token of bot ${bot.id} could not be stored: ${error?.message || error}`, [value]);
        throw new BotServiceError('The bot token could not be stored on this relay.', { status: 500, code: 'BOT_TOKEN_NOT_STORED' });
      }
      const username = toText(me.username);
      if (username && username !== bot.username) {
        try { repository.setUsername(bot.id, username); } catch {}
      }
      log('log', `bot ${bot.id}: the token was replaced`);
      // The poll that runs still waits with the old token: a new one takes over.
      stopPoller(bot.id);
      if (bot.mode === 'polling') startPoller(bot.id);
      if (bot.mode === 'webhook') await webhookOffAfterNewToken(bot.id, webhookLeft);
      return getView(bot.id);
    } finally {
      telegramIdsInFlight.delete(telegramId);
    }
  }

  /** The language of the bot's texts: its Language setting, else the last active device's, else English. */
  function localeOf(bot) {
    let last = '';
    try { last = uiLocaleLast(); } catch {}
    return resolveBotLocale({ locale: botLocaleSetting(bot?.flags) }, { uiLocaleLast: last });
  }

  /**
   * The owner's changes: `name`, any of the notice flags (BOT_FLAG_DEFAULTS),
   * and `locale`, the Language setting: a supported locale, or '' for the
   * last active device.
   */
  function update(botId, { name, flags, locale } = {}) {
    const bot = requireBot(botId);
    if (locale !== undefined && locale !== '' && (typeof locale !== 'string' || !normalizeUiLocale(locale))) {
      throw new BotServiceError('locale must be one of the supported locales, or empty', { code: 'BOT_LOCALE_INVALID' });
    }
    if (flags !== undefined) {
      if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
        throw new BotServiceError('flags must be an object', { code: 'BOT_FLAGS_INVALID' });
      }
      for (const [key, value] of Object.entries(flags)) {
        if (!Object.hasOwn(BOT_FLAG_DEFAULTS, key)) throw new BotServiceError(`Unknown flag: ${key.slice(0, 40)}`, { code: 'BOT_FLAGS_INVALID' });
        if (typeof value !== 'boolean') throw new BotServiceError(`Flag ${key} must be true or false`, { code: 'BOT_FLAGS_INVALID' });
      }
    }
    if (name !== undefined) {
      if (typeof name !== 'string' || !toText(name)) throw new BotServiceError('The name must not be empty', { code: 'BOT_NAME_INVALID' });
      repository.setName(bot.id, name);
    }
    if (flags !== undefined || locale !== undefined) {
      const nextLocale = locale !== undefined ? normalizeUiLocale(locale) : botLocaleSetting(bot.flags);
      repository.setFlags(bot.id, storedFlags({ ...botFlags(bot.flags), ...(flags || {}) }, nextLocale));
    }
    return getView(bot.id);
  }

  function remove(botId) {
    const bot = requireBot(botId);
    stopPoller(bot.id);
    linkCodes.delete(bot.id);
    if (bot.mode === 'webhook') dropWebhookOfRemovedBot(bot.id);
    // The token goes first: a row left behind by a failure here still shows
    // in Settings and can be removed again, while a token with no row would
    // stay in the secrets file unseen.
    try { secrets.deleteBotToken(bot.id); } catch (error) {
      log('warn', `the token of bot ${bot.id} could not be removed from the secrets file: ${error?.message || error}`);
      throw new BotServiceError('The bot token could not be removed from this relay; the bot is kept.', { status: 500, code: 'BOT_TOKEN_NOT_REMOVED' });
    }
    repository.remove(bot.id);
    log('log', `bot ${bot.id} removed`);
    return true;
  }

  /** A new start code (the one before stops working). Resolves `{ code, expiresAt, username, link }`. */
  function createLinkCode(botId) {
    const bot = requireBot(botId);
    if (bot.chatId !== null) {
      throw new BotServiceError('This bot is linked to a chat already; unlink it first.', { status: 409, code: 'BOT_CHAT_LINKED' });
    }
    const bytes = randomBytes(LINK_CODE_LENGTH);
    let code = '';
    for (let i = 0; i < LINK_CODE_LENGTH; i += 1) code += LINK_CODE_ALPHABET[bytes[i] % LINK_CODE_ALPHABET.length];
    const expiresAt = now() + LINK_CODE_TTL_MS;
    linkCodes.set(bot.id, { hash: hashCode(code), expiresAt, tries: 0 });
    // A bot that stopped (a conflict, say) gets another try with the new code.
    if (bot.mode === 'polling' && tokenOf(bot.id)) startPoller(bot.id);
    return {
      code,
      expiresAt: new Date(expiresAt).toISOString(),
      username: bot.username,
      link: bot.username ? `https://t.me/${encodeURIComponent(bot.username)}?start=${code}` : '',
    };
  }

  function unlinkChat(botId) {
    const bot = requireBot(botId);
    repository.setChatId(bot.id, null);
    if (bot.chatId !== null) log('log', `bot ${bot.id}: the chat was unlinked`);
    return getView(bot.id);
  }

  /** Polls a stopped bot again, its chat link kept; a running poll is left as it is. */
  function restartPoll(botId) {
    const bot = requireBot(botId);
    if (!started) throw new BotServiceError('The bots are not running on this relay.', { status: 503, code: 'BOT_UNAVAILABLE' });
    if (bot.mode !== 'polling') throw new BotServiceError('This bot does not poll.', { status: 409, code: 'BOT_NOT_POLLING' });
    if (!tokenOf(bot.id)) throw new BotServiceError('This bot has no token on this relay.', { status: 409, code: 'BOT_NO_TOKEN' });
    if (!pollers.has(bot.id)) {
      startPoller(bot.id);
      log('log', `bot ${bot.id}: polling restarted by the owner`);
    }
    return getView(bot.id);
  }

  // ── Outbound (slice 5) ─────────────────────────────────────────────────────

  /**
   * One notice to the bot's linked chat, plain text or, with `entities`,
   * formatted (split at TELEGRAM_MESSAGE_LIMIT units, the buttons on the last
   * piece; a formatted piece Telegram refuses goes again plain). Resolves
   * `{ chatId, messages }` with what Telegram sent (`partial: true` when a
   * later piece failed), or null: no linked chat, no token, the bots do not
   * run, or nothing went out (logged, without the token). Never throws.
   * The token stays in here, as it does for the poll.
   */
  async function sendNotice(botId, { text = '', entities = null, replyMarkup = null } = {}) {
    if (!started) return null;
    let bot = null;
    try { bot = repository.get(botId); } catch {}
    if (!bot || bot.chatId === null) return null;
    const token = tokenOf(bot.id);
    if (!token) return null;
    try {
      const messages = await client(token).sendText({ chatId: bot.chatId, text, entities, replyMarkup, signal: outboundController.signal });
      return { chatId: bot.chatId, messages };
    } catch (error) {
      const code = error instanceof TelegramApiError ? error.code : 'error';
      log('warn', `bot ${bot.id}: a notice could not be sent (${code}): ${error?.message || error}`);
      const sent = Array.isArray(error?.sent) ? error.sent : [];
      return sent.length ? { chatId: bot.chatId, messages: sent, partial: true } : null;
    }
  }

  /**
   * Edits one message the bot sent: its new text (plain, at most
   * TELEGRAM_MESSAGE_LIMIT units) and no buttons. Resolves true once
   * Telegram took it, else false: the bots do not run, no token, the
   * message's chat is no longer the bot's linked chat (an unlinked chat gets
   * no further edits), or Telegram refused it (a message too old or deleted,
   * the bot blocked, "message is not modified"), logged once without the
   * token. Never throws.
   */
  async function editNotice(botId, { chatId, messageId, text = '' } = {}) {
    if (!started) return false;
    let bot = null;
    try { bot = repository.get(botId); } catch {}
    if (!bot || bot.chatId === null || String(chatId ?? '') !== String(bot.chatId)) return false;
    const token = tokenOf(bot.id);
    if (!token) return false;
    try {
      await client(token).editMessageText({ chatId, messageId, text, replyMarkup: null, signal: outboundController.signal });
      return true;
    } catch (error) {
      const code = error instanceof TelegramApiError ? error.code : 'error';
      log('warn', `bot ${bot.id}: a sent message could not be edited (${code}): ${error?.message || error}`);
      return false;
    }
  }

  // ── Webhook (slice 7) ──────────────────────────────────────────────────────
  //
  // A bot in mode `webhook` does not poll: Telegram posts each update to
  // POST /api/telegram/<botId>/webhook (routes/telegram-webhook-routes.mjs)
  // with the secret given to setWebhook in X-Telegram-Bot-Api-Secret-Token.
  // The secret is 32 random bytes, made at each switch to webhook, handed to
  // setWebhook and dropped: only its SHA-256 is kept (relay-secrets.json), and
  // no log line, error or view carries the secret. Never both: the poll stops
  // before setWebhook, and starts again only after deleteWebhook (pollOnce
  // also stops by itself on a bot that is not in mode `polling`).
  //
  // An accepted update goes through handleUpdate, as a polled one does (the
  // start code, the linked chat, onLinkedUpdate), one at a time per bot. Its
  // update_id moves bots.polling_offset on; an update below the offset is one
  // Telegram delivers again, and is dropped.

  const WEBHOOK_SECRET_BYTES = 32;
  const WEBHOOK_HEADER_MAX = 256;
  const HASH_HEX_RE = /^[0-9a-f]{64}$/;
  let webhookController = new AbortController();
  // botId → the promise of its updates in hand, in order.
  const webhookChains = new Map();
  // The bots a mode switch is working on: one switch at a time per bot.
  const modeSwitches = new Set();

  function stopWebhookHandling() {
    try { webhookController.abort(); } catch {}
    webhookController = new AbortController();
  }

  function sha256Hex(text) {
    return crypto.createHash('sha256').update(String(text)).digest('hex');
  }

  /** `<base>/api/telegram/<botId>/webhook` for an https base, else ''. */
  function webhookUrlFor(base, botId) {
    let parsed = null;
    try { parsed = new URL(toText(base)); } catch {}
    if (!parsed || parsed.protocol !== 'https:') return '';
    const root = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
    return `${root}/api/telegram/${encodeURIComponent(botId)}/webhook`;
  }

  function storedWebhookHash(botId) {
    try { return toText(secrets.botWebhookSecretHash?.(botId)).toLowerCase(); } catch { return ''; }
  }

  function setWebhookHash(botId, hash) {
    secrets.setBotWebhookSecretHash(botId, hash);
  }

  function clearWebhookHash(botId) {
    try { setWebhookHash(botId, null); } catch (error) {
      log('warn', `bot ${botId}: the webhook secret could not be taken out of the secrets file: ${error?.message || error}`);
    }
  }

  /** The header against the bot's stored hash, in constant time (two SHA-256 digests). */
  function webhookSecretMatches(botId, header) {
    const stored = storedWebhookHash(botId);
    if (!HASH_HEX_RE.test(stored)) return false;
    if (typeof header !== 'string' || !header || header.length > WEBHOOK_HEADER_MAX) return false;
    const given = crypto.createHash('sha256').update(header).digest();
    return crypto.timingSafeEqual(given, Buffer.from(stored, 'hex'));
  }

  /** deleteWebhook with the bot's token; resolves true, or false (logged by its code only). */
  async function deleteWebhookWith(botId, token, what) {
    if (!token) return false;
    try {
      await client(token).deleteWebhook();
      return true;
    } catch (error) {
      const code = error instanceof TelegramApiError ? error.code : 'error';
      log('warn', `bot ${botId}: deleteWebhook ${what} failed (${code})`, [token]);
      return false;
    }
  }

  function toWebhookMode(bot, token, publicBaseUrl) {
    const url = webhookUrlFor(publicBaseUrl, bot.id);
    if (!url) {
      throw new BotServiceError('Webhook mode needs the relay\'s public https address (set it in Settings → Remote relays, or open OAR over https).', { status: 409, code: 'BOT_WEBHOOK_URL_NOT_HTTPS' });
    }
    return switchToWebhook(bot, token, url);
  }

  async function switchToWebhook(bot, token, url) {
    const wasPolling = bot.mode === 'polling';
    const oldHash = storedWebhookHash(bot.id);
    stopPoller(bot.id);
    let secret = randomBytes(WEBHOOK_SECRET_BYTES).toString('base64url');
    const restore = () => {
      if (HASH_HEX_RE.test(oldHash)) { try { setWebhookHash(bot.id, oldHash); } catch {} } else clearWebhookHash(bot.id);
      if (wasPolling) startPoller(bot.id);
    };
    try {
      setWebhookHash(bot.id, sha256Hex(secret));
    } catch (error) {
      secret = '';
      restore();
      log('warn', `bot ${bot.id}: the webhook secret could not be stored: ${error?.message || error}`);
      throw new BotServiceError('The webhook secret could not be stored on this relay.', { status: 500, code: 'BOT_WEBHOOK_NOT_STORED' });
    }
    try {
      await client(token).setWebhook({ url, secretToken: secret, allowedUpdates: POLL_ALLOWED_UPDATES });
    } catch (error) {
      secret = '';
      restore();
      const code = error instanceof TelegramApiError ? error.code : 'error';
      log('warn', `bot ${bot.id}: setWebhook failed (${code})`, [token]);
      throw new BotServiceError(`Telegram did not set the webhook (${code}); the bot stays as it was.`, { status: 502, code: 'BOT_WEBHOOK_NOT_SET' });
    }
    secret = '';
    repository.setMode(bot.id, 'webhook');
    stoppedStates.delete(bot.id);
    log('log', `bot ${bot.id}: webhook mode on`);
  }

  async function switchToPolling(bot, token) {
    if (bot.mode === 'polling') return;
    try {
      await client(token).deleteWebhook();
    } catch (error) {
      const code = error instanceof TelegramApiError ? error.code : 'error';
      // A refused token has no webhook to keep: the poll then shows why it stops.
      if (code !== 'unauthorized' && code !== 'not_found') {
        log('warn', `bot ${bot.id}: deleteWebhook failed (${code})`, [token]);
        throw new BotServiceError(`Telegram did not remove the webhook (${code}); the bot stays in webhook mode.`, { status: 502, code: 'BOT_WEBHOOK_NOT_DELETED' });
      }
    }
    pollAgain(bot.id);
    log('log', `bot ${bot.id}: polling mode on`);
  }

  // Mode polling, the hash gone, the poll started: the end of every way out of webhook mode.
  function pollAgain(botId) {
    repository.setMode(botId, 'polling');
    clearWebhookHash(botId);
    startPoller(botId);
  }

  /**
   * The owner's switch (POST /api/bots/:id/mode). `publicBaseUrl` is the
   * relay's public address; webhook mode needs it to be https. Switching to
   * webhook again sets it again with a new secret (a repair); switching to
   * polling while it polls changes nothing.
   */
  async function setMode(botId, mode, { publicBaseUrl = '' } = {}) {
    const bot = requireBot(botId);
    if (mode !== 'polling' && mode !== 'webhook') throw new BotServiceError('mode is polling or webhook', { code: 'BOT_MODE_INVALID' });
    if (!started) throw new BotServiceError('The bots are not running on this relay.', { status: 503, code: 'BOT_UNAVAILABLE' });
    const token = tokenOf(bot.id);
    if (!token) throw new BotServiceError('This bot has no token on this relay.', { status: 409, code: 'BOT_NO_TOKEN' });
    if (modeSwitches.has(bot.id)) throw new BotServiceError('This bot is switching its mode already; try again.', { status: 409, code: 'BOT_MODE_BUSY' });
    modeSwitches.add(bot.id);
    try {
      if (mode === 'webhook') await toWebhookMode(bot, token, publicBaseUrl);
      else await switchToPolling(bot, token);
    } finally {
      modeSwitches.delete(bot.id);
    }
    return getView(bot.id);
  }

  // ── Session links (slice 4) ────────────────────────────────────────────────

  function requireLinkTarget(botId, conversationId) {
    const bot = requireBot(botId);
    if (!links?.available()) throw new BotServiceError('Bots are not available on this relay yet.', { status: 503, code: 'BOT_UNAVAILABLE' });
    const conversation = links.conversation(conversationId);
    if (!conversation) throw new BotServiceError('No such conversation', { status: 404, code: 'CONVERSATION_NOT_FOUND' });
    return { bot, conversation };
  }

  /** Links a session to the bot (its first link becomes the default). */
  function linkSession(botId, conversationId) {
    const { bot, conversation } = requireLinkTarget(botId, conversationId);
    if (conversation.archived) {
      throw new BotServiceError('An archived conversation cannot be linked to a bot.', { status: 409, code: 'BOT_SESSION_ARCHIVED' });
    }
    links.link(bot.id, conversation.id);
    return getView(bot.id);
  }

  /** Unlinks it; when it was the default, the oldest link left takes over. */
  function unlinkSession(botId, conversationId) {
    const { bot, conversation } = requireLinkTarget(botId, conversationId);
    links.unlink(bot.id, conversation.id);
    return getView(bot.id);
  }

  /** Makes a linked session the bot's default; not an archived one. */
  function setDefaultSession(botId, conversationId) {
    const { bot, conversation } = requireLinkTarget(botId, conversationId);
    if (conversation.archived) {
      throw new BotServiceError('An archived conversation cannot be made the default session.', { status: 409, code: 'BOT_SESSION_ARCHIVED' });
    }
    if (!links.setDefault(bot.id, conversation.id)) {
      throw new BotServiceError('This conversation is not linked to the bot.', { status: 409, code: 'BOT_SESSION_NOT_LINKED' });
    }
    return getView(bot.id);
  }

  /** The owner's mode of a link: `all` (every reply, card and error) or `agent` (the agent decides). */
  function setSessionMode(botId, conversationId, mode) {
    const { bot, conversation } = requireLinkTarget(botId, conversationId);
    if (!['all', 'agent'].includes(mode)) throw new BotServiceError('mode must be all or agent', { code: 'BOT_LINK_MODE_INVALID' });
    if (!links.setMode(bot.id, conversation.id, mode)) {
      throw new BotServiceError('This conversation is not linked to the bot.', { status: 409, code: 'BOT_SESSION_NOT_LINKED' });
    }
    return getView(bot.id);
  }

  // replaceToken in webhook mode: before the swap, the old token's
  // deleteWebhook (best effort; resolves whether it went).
  function deleteWebhookWithOldToken(botId) {
    return deleteWebhookWith(botId, tokenOf(botId), 'with the old token');
  }

  // After the swap: one more try with the new token when the old one failed
  // (a revoked token cannot remove it), then polling. Should that fail too,
  // the poll meets the webhook as a 409 and its state says so; no loop.
  async function webhookOffAfterNewToken(botId, removed) {
    if (!removed) await deleteWebhookWith(botId, tokenOf(botId), 'with the new token');
    pollAgain(botId);
    log('log', `bot ${botId}: polling mode on after the token change`);
  }

  // remove(): the webhook goes with the bot (best effort, not awaited), or the
  // same bot added again would meet it as a 409 on its first poll.
  function dropWebhookOfRemovedBot(botId) {
    const token = tokenOf(botId);
    if (token) void deleteWebhookWith(botId, token, 'of a removed bot');
  }

  async function handleWebhookUpdate(botId, update, signal) {
    if (signal.aborted) return;
    const bot = repository.get(botId);
    if (!bot || bot.mode !== 'webhook') return;
    const id = Number(update?.update_id);
    if (!Number.isSafeInteger(id) || id < 0) return;
    // Delivered again (an answer Telegram did not see in time): handled once.
    if (id < bot.pollingOffset) return;
    try { repository.setPollingOffset(botId, id + 1); } catch {}
    const token = tokenOf(botId);
    if (!token) return;
    try {
      await handleUpdate(botId, update, client(token), signal);
    } catch (error) {
      log('warn', `bot ${botId}: a webhook update could not be handled: ${error?.message || error}`);
    }
  }

  /**
   * One POST of the webhook route: true when it is this bot's and the secret
   * matches (the update is then handled after the answer, in order), false
   * for every refusal alike: the bots do not run, no such bot, the bot polls,
   * no stored secret, no header, a wrong one or another bot's.
   */
  function acceptWebhook(botId, secretHeader, update) {
    if (!started) return false;
    let bot = null;
    try { bot = repository.get(toText(botId)); } catch {}
    if (!bot || bot.mode !== 'webhook') return false;
    if (!webhookSecretMatches(bot.id, secretHeader)) return false;
    if (!update || typeof update !== 'object' || Array.isArray(update)) return true;
    const signal = webhookController.signal;
    const before = webhookChains.get(bot.id) || Promise.resolve();
    const next = before.then(() => handleWebhookUpdate(bot.id, update, signal)).catch(() => {});
    webhookChains.set(bot.id, next);
    void next.then(() => { if (webhookChains.get(bot.id) === next) webhookChains.delete(bot.id); });
    return true;
  }

  return {
    sendNotice,
    editNotice,
    linkSession,
    unlinkSession,
    setDefaultSession,
    setSessionMode,
    start,
    stop,
    dispose: stop,
    list: listView,
    get: getView,
    add,
    remove,
    createLinkCode,
    unlinkChat,
    restartPoll,
    replaceToken,
    update,
    localeOf,
    // Tests and the later slices: one round by hand, for a bot with no live
    // poll and no other round by hand only (two rounds at once would read the
    // same updates twice). A live poll started meanwhile waits for it.
    pollOnce: (botId) => {
      if (pollers.has(botId) || manualRounds.has(botId)) {
        return Promise.reject(new BotServiceError('This bot is polling already.', { status: 409, code: 'BOT_POLL_RUNNING' }));
      }
      const poller = newPoller();
      const promise = pollOnce(botId, poller).finally(() => {
        if (manualRounds.get(botId)?.poller === poller) manualRounds.delete(botId);
      });
      manualRounds.set(botId, { poller, promise });
      return promise;
    },
    isPolling: (botId) => pollers.has(botId),
    // Webhook mode (slice 7).
    setMode,
    acceptWebhook,
    whenWebhookIdle: (botId) => webhookChains.get(botId) || Promise.resolve(),
  };
}
