'use strict';

/**
 * The bot_message_received event: a linked bot chat (Telegram today) sent
 * this relay a message, free text or a card's button press. A second
 * listener only: the bot's inbound side (telegram-bot-inbound.mjs) hands
 * each message here after it has done what it does with it, and nothing
 * here can hold up, change or fail that delivery.
 *
 * Like relay_restarted it is an event of this relay (RELAY_EVENT_RELAY_LEVEL_TYPES):
 * named only, never the default, it needs no sessions, and only this relay's
 * own agents may watch it (a paired relay is refused at subscribe). Every
 * pipeline with an `event` trigger on it hears it (relay-event-observers.mjs),
 * with the linked session as the event's session, so the trigger's `session`
 * filter and its self check take it like any session event.
 *
 * The detail names the bot (its id and name), the kind of bot and of chat,
 * the linked session the message went to (none when it went nowhere), the
 * message id, the time, how it came (`text` or `button`), the text clipped
 * to the event limits and a one-line preview. Never a token and never the
 * chat's id.
 */

import { RELAY_EVENT_BOT_MESSAGE_RECEIVED_TYPE, RELAY_EVENT_LIMITS } from '../../shared/relay-events.mjs';

export const BOT_MESSAGE_INPUTS = Object.freeze(['text', 'button']);

const text = (value) => String(value ?? '').trim();

function clip(value, max) {
  const points = Array.from(String(value ?? ''));
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : points.join('');
}

function isoOf(value) {
  if (Number.isFinite(value) && value > 0) return new Date(value * 1000).toISOString();
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString();
}

/**
 * The event's detail. `bot` is `{ id, name }` (any other field of it is left
 * out); `at` the message's time (Telegram's unix seconds, or an ISO time;
 * now when missing); `input` text or button; `text` what was written, or
 * the button's label.
 */
export function botMessageDetail({ bot = null, botKind = 'telegram', chatKind = 'private', sessionId = '', messageId = '', at = null, input = 'text', text: body = '' } = {}) {
  const full = String(body ?? '');
  const shown = clip(full, RELAY_EVENT_LIMITS.answerChars);
  const session = text(sessionId);
  return {
    botId: text(bot?.id),
    botName: clip(text(bot?.name), 80),
    botKind: text(botKind) || 'telegram',
    chatKind: text(chatKind) || 'private',
    ...(session ? { sessionId: session } : {}),
    messageId: text(messageId),
    at: isoOf(at),
    input: BOT_MESSAGE_INPUTS.includes(input) ? input : 'text',
    text: shown,
    preview: clip(full.replace(/\s+/g, ' ').trim(), RELAY_EVENT_LIMITS.previewChars),
    ...(shown !== full ? { truncated: true } : {}),
  };
}

/**
 * relay-event-service's side, through relay-event-observers.mjs:
 * `recordBotMessage(detail)` tells the observers (the pipelines' triggers)
 * and writes one event for each of this relay's subscriptions that names
 * the type, except the linked session's own (it has the message already).
 * Never throws; answers the number of watchers told.
 */
export function createBotMessageEventApi({ isAvailable, localWatchRows, wants, buildEvent, enqueueForRows, tell, logger = console }) {
  return {
    recordBotMessage(detail = {}) {
      const type = RELAY_EVENT_BOT_MESSAGE_RECEIVED_TYPE;
      try {
        const sessionId = text(detail?.sessionId);
        tell(type, sessionId, detail);
        if (!isAvailable()) return 0;
        const rows = localWatchRows().filter((row) => !text(row?.subscriber_relay_id)
          && text(row?.watcher_conversation_id) !== sessionId && wants(row, { type, detail }));
        return rows.length ? enqueueForRows(rows, buildEvent(type, sessionId, detail), sessionId) : 0;
      } catch (error) {
        try { logger?.warn?.(`[relay-events] ${type} not recorded: ${error?.message || error}`); } catch {}
        return 0;
      }
    },
  };
}
