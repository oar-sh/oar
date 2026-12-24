'use strict';

// The messages the relay's bots sent as notices (migration 0055): which
// session or ask card a Telegram message is about, so a reply to it or a
// button pressed on it finds its way back (the inbound slice). Rows older
// than BOT_MESSAGE_KEEP_MS go as new ones are written. Every reader
// tolerates a schema without the migration: it finds nothing, and a write
// is left out.

import { BOT_MESSAGES_TABLE, BOT_MESSAGE_KINDS, hasBotMessages } from '../migrations/0055-bot-messages.mjs';

export const BOT_MESSAGE_KEEP_MS = 30 * 24 * 60 * 60_000;
// The old rows are dropped at most this often, not on every write.
const PRUNE_EVERY_MS = 60 * 60_000;

function toText(value) {
  return String(value ?? '').trim();
}

function rowToMessage(row) {
  if (!row) return null;
  return {
    botId: row.bot_id,
    chatId: String(row.chat_id),
    messageId: Number(row.message_id),
    conversationId: row.conversation_id || null,
    askId: row.ask_id || null,
    kind: row.kind,
    createdAt: row.created_at,
  };
}

export function createBotMessageRepository(db, { now = () => Date.now() } = {}) {
  let ready = null;
  let prunedAt = 0;
  function available() {
    if (ready === null) {
      try { ready = hasBotMessages(db); } catch { ready = false; }
    }
    return ready;
  }

  /** Drops the rows older than BOT_MESSAGE_KEEP_MS; returns how many went. */
  function prune() {
    if (!available()) return 0;
    prunedAt = now();
    const cutoff = new Date(prunedAt - BOT_MESSAGE_KEEP_MS).toISOString();
    return db.prepare(`DELETE FROM ${BOT_MESSAGES_TABLE} WHERE created_at < ?`).run(cutoff).changes;
  }

  return {
    available,
    prune,

    /** One sent message; false when it cannot be kept (no table, a bad id). */
    record({ botId, chatId, messageId, conversationId = null, askId = null, kind } = {}) {
      if (!available()) return false;
      const id = Number(messageId);
      if (!toText(botId) || !toText(chatId) || !Number.isSafeInteger(id) || id <= 0 || !BOT_MESSAGE_KINDS.includes(kind)) return false;
      if (now() - prunedAt >= PRUNE_EVERY_MS) prune();
      return db.prepare(`
        INSERT OR REPLACE INTO ${BOT_MESSAGES_TABLE} (bot_id, chat_id, message_id, conversation_id, ask_id, kind, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(toText(botId), toText(chatId), id, toText(conversationId) || null, toText(askId) || null, kind, new Date(now()).toISOString()).changes > 0;
    },

    /** The notice a message of the bot's chat is, or null. */
    find(botId, chatId, messageId) {
      if (!available()) return null;
      const id = Number(messageId);
      if (!Number.isSafeInteger(id)) return null;
      return rowToMessage(db.prepare(`SELECT * FROM ${BOT_MESSAGES_TABLE} WHERE bot_id = ? AND chat_id = ? AND message_id = ?`).get(toText(botId), toText(chatId), id));
    },

    /** The messages the bot sent about an ask card, oldest first; [] when none. */
    listForAsk(botId, askId) {
      if (!available() || !toText(botId) || !toText(askId)) return [];
      return db.prepare(`SELECT * FROM ${BOT_MESSAGES_TABLE} WHERE bot_id = ? AND ask_id = ? ORDER BY chat_id, message_id`)
        .all(toText(botId), toText(askId)).map(rowToMessage);
    },

    /** The bot's latest message in the chat that is about a session, or null. */
    latest(botId, chatId) {
      if (!available()) return null;
      return rowToMessage(db.prepare(`
        SELECT * FROM ${BOT_MESSAGES_TABLE} WHERE bot_id = ? AND chat_id = ? AND conversation_id IS NOT NULL
        ORDER BY message_id DESC LIMIT 1
      `).get(toText(botId), toText(chatId)));
    },
  };
}
