'use strict';

// The sessions a bot talks to (migration 0054, `bot_session_links`): one row
// per bot and conversation, at most one of a bot's rows its default (where a
// plain Telegram message goes). A link goes with its bot and with its
// conversation (ON DELETE CASCADE). The rules live here, in one transaction
// each: a bot's first link becomes its default, and when the default is
// unlinked the oldest link left takes its place (a live one before an
// archived one). An archived conversation keeps its links: the bot skips it
// while it is archived and takes it up again on unarchive; a compaction moves
// them, a default too, to the successor (carryToCompacted). Every reader
// tolerates a schema without the migration: it sees no links, and a write
// says so. A link's mode (migration 0078) is the owner's: `all` sends
// everything of the session, `agent` lets the session's agent decide
// (telegram-bot-outbound.mjs); without the column every link reads `all`.

import { BOT_SESSION_LINKS_TABLE, hasBots } from '../migrations/0054-bots.mjs';
import { BOT_LINK_MODES, BOT_LINK_MODE_DEFAULT, hasBotLinkMode } from '../migrations/0078-bot-link-mode.mjs';

function toText(value) {
  return String(value ?? '').trim();
}

function rowToLink(row) {
  return { conversationId: row.conversation_id, isDefault: row.is_default === 1, archived: row.archived === 1, mode: BOT_LINK_MODES.includes(row.mode) ? row.mode : BOT_LINK_MODE_DEFAULT, createdAt: row.created_at };
}

export function createBotSessionLinkRepository(db, { now = () => new Date() } = {}) {
  let ready = null;
  function available() {
    if (ready === null) {
      try { ready = hasBots(db); } catch { ready = false; }
    }
    return ready;
  }
  function requireTables() {
    if (!available()) throw new Error('The bots tables are missing (migration 0054 has not run).');
  }
  let withMode = null;
  function modeAvailable() {
    if (withMode === null) {
      try { withMode = hasBotLinkMode(db); } catch { withMode = false; }
    }
    return withMode;
  }

  function listForBot(botId) {
    if (!available()) return [];
    return db.prepare(`
      SELECT l.conversation_id, l.is_default, l.created_at, ${modeAvailable() ? 'l.mode' : `'${BOT_LINK_MODE_DEFAULT}'`} AS mode, COALESCE(c.archived, 0) AS archived
      FROM ${BOT_SESSION_LINKS_TABLE} l LEFT JOIN conversations c ON c.id = l.conversation_id
      WHERE l.bot_id = ? ORDER BY l.created_at, l.rowid
    `).all(toText(botId)).map(rowToLink);
  }

  // The oldest link left becomes the default, unless one is the default
  // already: the oldest live one, else the oldest archived one.
  function settleDefault(botId) {
    const id = toText(botId);
    if (db.prepare(`SELECT 1 FROM ${BOT_SESSION_LINKS_TABLE} WHERE bot_id = ? AND is_default = 1`).get(id)) return;
    const first = db.prepare(`
      SELECT l.conversation_id FROM ${BOT_SESSION_LINKS_TABLE} l LEFT JOIN conversations c ON c.id = l.conversation_id
      WHERE l.bot_id = ? ORDER BY COALESCE(c.archived, 0), l.created_at, l.rowid LIMIT 1
    `).get(id);
    if (first) db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 1 WHERE bot_id = ? AND conversation_id = ?`).run(id, first.conversation_id);
  }

  return {
    available,

    listForBot,

    /** The conversation as the links need it: `{ id, archived }`, or null. */
    conversation(conversationId) {
      const row = db.prepare('SELECT id, archived FROM conversations WHERE id = ?').get(toText(conversationId));
      return row ? { id: row.id, archived: row.archived === 1 } : null;
    },

    /** Links the conversation (idempotent); a bot's first link is its default. */
    link(botId, conversationId) {
      requireTables();
      db.transaction(() => {
        db.prepare(`INSERT OR IGNORE INTO ${BOT_SESSION_LINKS_TABLE} (bot_id, conversation_id, is_default, created_at) VALUES (?, ?, 0, ?)`)
          .run(toText(botId), toText(conversationId), now().toISOString());
        settleDefault(botId);
      })();
      return listForBot(botId);
    },

    /** Unlinks it (idempotent); a default unlinked hands over to the oldest link left. */
    unlink(botId, conversationId) {
      requireTables();
      db.transaction(() => {
        db.prepare(`DELETE FROM ${BOT_SESSION_LINKS_TABLE} WHERE bot_id = ? AND conversation_id = ?`).run(toText(botId), toText(conversationId));
        settleDefault(botId);
      })();
      return listForBot(botId);
    },

    /** Makes a linked conversation the default; false when it is not linked. */
    setDefault(botId, conversationId) {
      requireTables();
      const id = toText(botId);
      const conv = toText(conversationId);
      let changed = false;
      db.transaction(() => {
        if (!db.prepare(`SELECT 1 FROM ${BOT_SESSION_LINKS_TABLE} WHERE bot_id = ? AND conversation_id = ?`).get(id, conv)) return;
        db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 0 WHERE bot_id = ? AND is_default = 1`).run(id);
        db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 1 WHERE bot_id = ? AND conversation_id = ?`).run(id, conv);
        changed = true;
      })();
      return changed;
    },

    /** Sets a link's mode (BOT_LINK_MODES); false when it is not linked or the mode is none. */
    setMode(botId, conversationId, mode) {
      requireTables();
      if (!BOT_LINK_MODES.includes(mode)) return false;
      if (!modeAvailable()) throw new Error('The bot link mode is missing (migration 0078 has not run).');
      return db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET mode = ? WHERE bot_id = ? AND conversation_id = ?`)
        .run(mode, toText(botId), toText(conversationId)).changes > 0;
    },

    /**
     * A compaction: every link of the source goes to its successor, in its
     * place (the source's created_at), a default with it; none is left on the
     * archived source and none is doubled. Nothing without the tables.
     */
    carryToCompacted(sourceConversationId, targetConversationId) {
      if (!available()) return 0;
      const source = toText(sourceConversationId);
      const target = toText(targetConversationId);
      if (!source || !target || source === target) return 0;
      let moved = 0;
      db.transaction(() => {
        const rows = db.prepare(`SELECT bot_id, is_default, created_at FROM ${BOT_SESSION_LINKS_TABLE} WHERE conversation_id = ?`).all(source);
        for (const row of rows) {
          db.prepare(`INSERT OR IGNORE INTO ${BOT_SESSION_LINKS_TABLE} (bot_id, conversation_id, is_default, created_at) VALUES (?, ?, 0, ?)`)
            .run(row.bot_id, target, row.created_at);
          // The owner's mode goes with the link.
          if (modeAvailable()) {
            db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET mode = (SELECT mode FROM ${BOT_SESSION_LINKS_TABLE} WHERE bot_id = ? AND conversation_id = ?) WHERE bot_id = ? AND conversation_id = ?`)
              .run(row.bot_id, source, row.bot_id, target);
          }
          if (row.is_default === 1) {
            db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 0 WHERE bot_id = ? AND is_default = 1`).run(row.bot_id);
            db.prepare(`UPDATE ${BOT_SESSION_LINKS_TABLE} SET is_default = 1 WHERE bot_id = ? AND conversation_id = ?`).run(row.bot_id, target);
          }
          moved += 1;
        }
        db.prepare(`DELETE FROM ${BOT_SESSION_LINKS_TABLE} WHERE conversation_id = ?`).run(source);
      })();
      return moved;
    },
  };
}
