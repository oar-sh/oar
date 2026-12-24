// A small client for the Telegram Bot API methods the relay's bots use
// (docs/plans/bot-interface.md): getMe, getUpdates, sendMessage,
// answerCallbackQuery, editMessageReplyMarkup, editMessageText, setWebhook
// and deleteWebhook.
// Node's built-in fetch, injectable (`fetchImpl`) so tests never reach
// Telegram. No parse_mode is ever sent: a message is plain text, formatted
// only by the message entities sent with it (telegram-markdown.mjs), and a
// formatted piece Telegram refuses (400) goes again as the same plain text,
// each link written "label (url)".
//
// The bot token is part of every request's URL and nowhere in what this
// module returns or throws: an error's message is taken out of the token
// before it is built.

export const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
// sendMessage's text limit, in UTF-16 code units (a JavaScript string's length).
export const TELEGRAM_MESSAGE_LIMIT = 4096;
// Callback data of an inline button, in bytes.
export const TELEGRAM_CALLBACK_DATA_LIMIT = 64;
// answerCallbackQuery's notification text.
export const TELEGRAM_CALLBACK_ANSWER_LIMIT = 200;
// getUpdates' long poll, in seconds (Telegram's own bound is 50).
export const TELEGRAM_MAX_POLL_SECONDS = 50;

const DEFAULT_TIMEOUT_MS = 15_000;
// `<bot id>:<secret>`, as BotFather hands it out.
const BOT_TOKEN_RE = /^\d{1,20}:[A-Za-z0-9_-]{20,200}$/;
// setWebhook's secret_token: 1-256 characters of A-Z, a-z, 0-9, _ and -.
const WEBHOOK_SECRET_RE = /^[A-Za-z0-9_-]{1,256}$/;

/** The token without surrounding blanks when it has a bot token's form, else ''. */
export function normalizeTelegramBotToken(value) {
  const token = String(value ?? '').trim();
  return BOT_TOKEN_RE.test(token) ? token : '';
}

export function isTelegramBotToken(value) {
  return normalizeTelegramBotToken(value) !== '';
}

export function isTelegramWebhookSecret(value) {
  return WEBHOOK_SECRET_RE.test(String(value ?? ''));
}

export class TelegramApiError extends Error {
  constructor(message, { code = 'error', status = null, method = '', description = '', retryAfter = null } = {}) {
    super(message);
    this.name = 'TelegramApiError';
    this.code = code;
    this.status = status;
    this.method = method;
    this.description = description;
    this.retryAfter = retryAfter;
  }
}

// `conflict` (409) is another getUpdates on the same bot, or a webhook set
// while polling: the poller stops on it rather than fight.
function codeForStatus(status) {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'transient';
  return 'error';
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The text with the bot token taken out: the whole token, also with its `:`
 * percent-encoded in either case (`%3A`, `%3a`), and its secret part alone
 * wherever it stands (a fragment of a URL, a cut-off message). Every text
 * that may hold a request URL goes through this before it is logged or
 * thrown.
 */
export function redactTelegramToken(text, token) {
  const value = String(text ?? '');
  const botToken = String(token ?? '').trim();
  if (!botToken) return value;
  const colon = botToken.indexOf(':');
  const id = colon > 0 ? botToken.slice(0, colon) : '';
  const secret = colon > 0 ? botToken.slice(colon + 1) : botToken;
  let out = value;
  if (id) out = out.replace(new RegExp(`${escapeRegExp(id)}(?::|%3a)`, 'gi'), '[redacted]');
  if (secret) out = out.split(secret).join('[redacted]');
  // `[redacted][redacted]` from the two steps reads as one.
  return out.replace(/(?:\[redacted\]){2,}/g, '[redacted]');
}

const redact = redactTelegramToken;

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

/**
 * Splits text into pieces of at most `limit` UTF-16 code units, for
 * sendMessage. A piece ends at the last line break of its window when that
 * keeps it at least half full, else at its last blank, else at the limit
 * (never inside a surrogate pair). The break it ends at is dropped. Pieces
 * that are blank are left out, so a blank text gives [].
 */
export function chunkTelegramText(text, limit = TELEGRAM_MESSAGE_LIMIT) {
  const max = Math.floor(Number(limit));
  if (!Number.isFinite(max) || max < 2) throw new RangeError('chunk limit must be at least 2');
  const chunks = [];
  const push = (piece) => {
    if (piece.trim()) chunks.push(piece);
  };
  let rest = String(text ?? '');
  while (rest.length > max) {
    const window = rest.slice(0, max + 1);
    let cut = window.lastIndexOf('\n', max);
    if (cut < Math.ceil(max / 2)) {
      cut = -1;
      for (let i = max; i > 0; i -= 1) {
        if (/\s/.test(window[i])) { cut = i; break; }
      }
    }
    if (cut > 0) {
      push(rest.slice(0, cut));
      rest = rest.slice(cut + 1);
      continue;
    }
    let hard = max;
    if (isHighSurrogate(rest.charCodeAt(hard - 1))) hard -= 1;
    push(rest.slice(0, hard));
    rest = rest.slice(hard);
  }
  push(rest);
  return chunks;
}

/**
 * The text of a formatted piece with no entities left, so nothing it says is
 * lost: each text_link's URL follows its label as " (url)", unless the label
 * is the URL already.
 */
export function plainWithLinks({ text, entities = [] } = {}) {
  let out = String(text ?? '');
  const links = entities
    .filter((entity) => entity.type === 'text_link' && entity.url)
    .sort((a, b) => (b.offset + b.length) - (a.offset + a.length));
  for (const link of links) {
    const end = link.offset + link.length;
    if (out.slice(link.offset, end) === link.url) continue;
    out = `${out.slice(0, end)} (${link.url})${out.slice(end)}`;
  }
  return out;
}

// Offsets and lengths inside [start, end), shifted to start; empty ones dropped.
function entitiesWithin(entities, start, end) {
  const out = [];
  for (const entity of entities) {
    const from = Math.max(start, entity.offset);
    const to = Math.min(end, entity.offset + entity.length);
    if (to > from) out.push({ ...entity, offset: from - start, length: to - from });
  }
  return out;
}

/**
 * Splits formatted text (`{ text, entities }`, offsets in UTF-16 units) into
 * pieces of at most `limit` units, each with its own entities. A piece ends,
 * in this order of choice, at a line break that keeps it at least half full,
 * at a blank, or just before an entity starts, wherever that cuts no entity;
 * only an entity longer than what is left of the piece (a long code block) is
 * split, at a line break or blank inside it when it has one, into two
 * entities of the same kind, each closed in its own piece. The break a piece
 * ends at is dropped, and each piece is trimmed; blank pieces are left out.
 */
export function splitTelegramEntities({ text, entities = [] } = {}, limit = TELEGRAM_MESSAGE_LIMIT) {
  const max = Math.floor(Number(limit));
  if (!Number.isFinite(max) || max < 2) throw new RangeError('chunk limit must be at least 2');
  const value = String(text ?? '');
  const list = (Array.isArray(entities) ? entities : [])
    .filter((e) => e && Number.isSafeInteger(e.offset) && Number.isSafeInteger(e.length) && e.length > 0);
  // Dropping the character at `at` (a break) leaves every entity whole.
  const cutsWhenDropped = (at) => list.some((e) => e.offset < at && e.offset + e.length > at + 1);
  // Cutting before `at`, nothing dropped, leaves every entity whole.
  const cutsBefore = (at) => list.some((e) => e.offset < at && e.offset + e.length > at);
  const pieces = [];
  const push = (start, end) => {
    const raw = value.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const body = raw.trim();
    if (!body) return;
    pieces.push({ text: body, entities: entitiesWithin(list, start + lead, start + lead + body.length) });
  };
  let start = 0;
  while (value.length - start > max) {
    const last = start + max;
    const half = start + Math.ceil(max / 2);
    let cut = -1;
    let drop = 1;
    for (let i = last; i >= half && cut < 0; i -= 1) if (value[i] === '\n' && !cutsWhenDropped(i)) cut = i;
    for (let i = last; i > start && cut < 0; i -= 1) if (/\s/.test(value[i]) && !cutsWhenDropped(i)) cut = i;
    if (cut < 0) {
      for (const e of list) {
        if (e.offset > start && e.offset <= last && e.offset > cut && !cutsBefore(e.offset) && value.slice(start, e.offset).trim()) cut = e.offset;
      }
      if (cut >= 0) drop = 0;
    }
    for (let i = last; i >= half && cut < 0; i -= 1) if (value[i] === '\n') cut = i;
    for (let i = last; i > start && cut < 0; i -= 1) if (/\s/.test(value[i])) cut = i;
    if (cut < 0) {
      cut = last;
      if (isHighSurrogate(value.charCodeAt(cut - 1))) cut -= 1;
      drop = 0;
    }
    push(start, cut);
    start = cut + drop;
  }
  push(start, value.length);
  return pieces;
}

function chatIdOf(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  const text = String(value ?? '').trim();
  if (/^-?\d{1,20}$/.test(text) || /^@[A-Za-z0-9_]{5,32}$/.test(text)) return text;
  return null;
}

function requireChatId(value, method) {
  const chatId = chatIdOf(value);
  if (chatId === null) throw new TelegramApiError(`Telegram ${method}: a chat id is required`, { code: 'invalid_argument', method });
  return chatId;
}

function requireMessageId(value, method) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new TelegramApiError(`Telegram ${method}: a message id is required`, { code: 'invalid_argument', method });
  }
  return id;
}

export function createTelegramApiClient({
  token = '',
  fetchImpl = globalThis.fetch,
  baseUrl = TELEGRAM_API_BASE_URL,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const botToken = normalizeTelegramBotToken(token);
  const base = String(baseUrl || TELEGRAM_API_BASE_URL).replace(/\/+$/, '');

  async function call(method, params = {}, { signal = null, extraTimeoutMs = 0 } = {}) {
    if (!botToken) throw new TelegramApiError('The Telegram bot token is missing or malformed', { code: 'not_configured', method });
    if (typeof fetchImpl !== 'function') throw new TelegramApiError('No fetch is available', { code: 'not_configured', method });
    const timeout = AbortSignal.timeout(Math.max(1, timeoutMs + extraTimeoutMs));
    let response;
    try {
      response = await fetchImpl(`${base}/bot${botToken}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(params),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
    } catch (error) {
      const aborted = error?.name === 'AbortError' || error?.name === 'TimeoutError';
      const code = signal?.aborted ? 'aborted' : (aborted ? 'timeout' : 'network');
      throw new TelegramApiError(`Telegram ${method} failed: ${redact(error?.message || error, botToken)}`, { code, method });
    }
    const raw = await response.text().catch(() => '');
    let payload = null;
    try { payload = JSON.parse(raw); } catch {}
    if (response.ok && payload?.ok === true) return payload.result;
    const status = Number(payload?.error_code) || response.status;
    const description = redact(String(payload?.description ?? '').trim(), botToken).slice(0, 240);
    const retryAfter = Number.isFinite(Number(payload?.parameters?.retry_after)) ? Number(payload.parameters.retry_after) : null;
    if (response.ok || !status) {
      throw new TelegramApiError(`Telegram ${method} returned an invalid response`, { code: 'invalid_response', status: response.status, method });
    }
    throw new TelegramApiError(
      `Telegram ${method} failed (${status})${description ? `: ${description}` : ''}`,
      { code: codeForStatus(status), status, method, description, retryAfter },
    );
  }

  /**
   * One sendMessage of plain text, at most TELEGRAM_MESSAGE_LIMIT units
   * (sendText splits longer text). `replyToMessageId` makes it a reply; the
   * text still goes out when that message is gone. `signal` ends the call
   * early (the poller's stop).
   */
  async function sendMessage({ chatId, text, entities = null, replyToMessageId = null, replyMarkup = null, disableNotification = false, signal = null } = {}) {
    const method = 'sendMessage';
    const body = String(text ?? '');
    if (!body.trim()) throw new TelegramApiError('Telegram sendMessage: the text is empty', { code: 'invalid_argument', method });
    if (body.length > TELEGRAM_MESSAGE_LIMIT) {
      throw new TelegramApiError(`Telegram sendMessage: the text is longer than ${TELEGRAM_MESSAGE_LIMIT} characters`, { code: 'invalid_argument', method });
    }
    const params = { chat_id: requireChatId(chatId, method), text: body };
    if (Array.isArray(entities) && entities.length) params.entities = entities;
    if (replyToMessageId !== null && replyToMessageId !== undefined) {
      params.reply_parameters = { message_id: requireMessageId(replyToMessageId, method), allow_sending_without_reply: true };
    }
    if (replyMarkup) params.reply_markup = replyMarkup;
    if (disableNotification) params.disable_notification = true;
    return call(method, params, { signal });
  }

  return {
    baseUrl: base,
    hasToken: botToken !== '',

    /** The bot itself: `{ id, is_bot, first_name, username, ... }`. */
    getMe: () => call('getMe'),

    /**
     * The updates after `offset`, waiting up to `timeoutSeconds` for one
     * (long poll). `signal` ends the wait early (the poller's stop).
     */
    async getUpdates({ offset = null, timeoutSeconds = 0, limit = null, allowedUpdates = null, signal = null } = {}) {
      const wait = Math.min(TELEGRAM_MAX_POLL_SECONDS, Math.max(0, Math.floor(Number(timeoutSeconds) || 0)));
      const params = { timeout: wait };
      if (offset !== null && offset !== undefined && Number.isSafeInteger(Number(offset))) params.offset = Number(offset);
      if (limit !== null && limit !== undefined) params.limit = Math.min(100, Math.max(1, Math.floor(Number(limit) || 100)));
      if (Array.isArray(allowedUpdates)) params.allowed_updates = allowedUpdates.map(String);
      const result = await call('getUpdates', params, { signal, extraTimeoutMs: wait * 1000 });
      return Array.isArray(result) ? result : [];
    },

    sendMessage,

    /**
     * Sends text of any length as consecutive messages (chunkTelegramText;
     * with `entities`, an array, splitTelegramEntities, and a piece Telegram
     * refuses with a 400 goes again without its entities, the same text with
     * each link written "label (url)", split again if that makes it too long).
     * The first piece carries the reply, the last the buttons. Resolves the
     * sent messages in order; a failure stops the rest and throws (its
     * `sent` holds the pieces that went out before it). `signal` ends it early.
     */
    async sendText({ chatId, text, entities = null, replyToMessageId = null, replyMarkup = null, disableNotification = false, signal = null } = {}) {
      const formatted = Array.isArray(entities);
      const pieces = formatted ? splitTelegramEntities({ text, entities }) : chunkTelegramText(text).map((piece) => ({ text: piece, entities: [] }));
      if (!pieces.length) throw new TelegramApiError('Telegram sendMessage: the text is empty', { code: 'invalid_argument', method: 'sendMessage' });
      const sent = [];
      for (let i = 0; i < pieces.length; i += 1) {
        const piece = {
          chatId,
          text: pieces[i].text,
          replyToMessageId: i === 0 ? replyToMessageId : null,
          replyMarkup: i === pieces.length - 1 ? replyMarkup : null,
          disableNotification,
          signal,
        };
        try {
          try {
            sent.push(await sendMessage({ ...piece, entities: pieces[i].entities }));
          } catch (error) {
            // Formatting Telegram refuses (400): the same words again, plain,
            // a link's target written out after its label. Should that make
            // the piece too long, it goes as more than one message.
            if (!(error instanceof TelegramApiError) || error.code !== 'bad_request' || !pieces[i].entities.length) throw error;
            const parts = chunkTelegramText(plainWithLinks(pieces[i]));
            for (let p = 0; p < parts.length; p += 1) {
              sent.push(await sendMessage({
                ...piece,
                text: parts[p],
                replyToMessageId: p === 0 ? piece.replyToMessageId : null,
                replyMarkup: p === parts.length - 1 ? piece.replyMarkup : null,
              }));
            }
          }
        } catch (error) {
          if (error && typeof error === 'object') error.sent = sent;
          throw error;
        }
      }
      return sent;
    },

    async answerCallbackQuery({ callbackQueryId, text = '', showAlert = false } = {}) {
      const id = String(callbackQueryId ?? '').trim();
      if (!id) throw new TelegramApiError('Telegram answerCallbackQuery: a callback query id is required', { code: 'invalid_argument', method: 'answerCallbackQuery' });
      const params = { callback_query_id: id };
      const note = String(text ?? '').slice(0, TELEGRAM_CALLBACK_ANSWER_LIMIT);
      if (note) params.text = note;
      if (showAlert) params.show_alert = true;
      return call('answerCallbackQuery', params);
    },

    /** Replaces a message's inline keyboard; `replyMarkup: null` removes it. */
    async editMessageReplyMarkup({ chatId, messageId, replyMarkup = null } = {}) {
      const method = 'editMessageReplyMarkup';
      return call(method, {
        chat_id: requireChatId(chatId, method),
        message_id: requireMessageId(messageId, method),
        reply_markup: replyMarkup || { inline_keyboard: [] },
      });
    },

    /**
     * Replaces a message's text (plain, at most TELEGRAM_MESSAGE_LIMIT units:
     * a longer one is refused here, not cut) and its inline keyboard;
     * `replyMarkup: null` removes the keyboard.
     */
    async editMessageText({ chatId, messageId, text, replyMarkup = null, signal = null } = {}) {
      const method = 'editMessageText';
      const body = String(text ?? '');
      if (!body.trim() || body.length > TELEGRAM_MESSAGE_LIMIT) {
        throw new TelegramApiError(`Telegram ${method}: the text must be 1-${TELEGRAM_MESSAGE_LIMIT} units`, { code: 'invalid_argument', method });
      }
      return call(method, {
        chat_id: requireChatId(chatId, method),
        message_id: requireMessageId(messageId, method),
        text: body,
        reply_markup: replyMarkup || { inline_keyboard: [] },
      }, { signal });
    },

    /** An https URL only; `secretToken` comes back in X-Telegram-Bot-Api-Secret-Token. */
    async setWebhook({ url, secretToken = '', allowedUpdates = null, dropPendingUpdates = false } = {}) {
      const method = 'setWebhook';
      let parsed = null;
      try { parsed = new URL(String(url ?? '')); } catch {}
      if (!parsed || parsed.protocol !== 'https:') {
        throw new TelegramApiError('Telegram setWebhook: the URL must be https', { code: 'invalid_argument', method });
      }
      const params = { url: parsed.href };
      if (secretToken) {
        if (!isTelegramWebhookSecret(secretToken)) {
          throw new TelegramApiError('Telegram setWebhook: the secret token must be 1-256 characters of A-Z, a-z, 0-9, _ and -', { code: 'invalid_argument', method });
        }
        params.secret_token = secretToken;
      }
      if (Array.isArray(allowedUpdates)) params.allowed_updates = allowedUpdates.map(String);
      if (dropPendingUpdates) params.drop_pending_updates = true;
      return call(method, params);
    },

    async deleteWebhook({ dropPendingUpdates = false } = {}) {
      return call('deleteWebhook', dropPendingUpdates ? { drop_pending_updates: true } : {});
    },
  };
}
