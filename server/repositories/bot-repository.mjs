'use strict';

// The relay's chat bots (migration 0054): one `bots` row per bot. The token
// is not here (relay-secrets.json, services/owner-secret-store.mjs). Every
// reader tolerates a schema without the migration: it sees no bots, and a
// write says so.

import { BOT_MODES, BOTS_TABLE, hasBots } from '../migrations/0054-bots.mjs';

export const BOT_NAME_MAX = 60;

function toText(value) {
  return String(value ?? '').trim();
}

function parseFlags(raw) {
  try {
    const value = JSON.parse(String(raw || '{}'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function rowToBot(row) {
  if (!row) return null;
  const flags = parseFlags(row.flags_json);
  return {
    id: row.id,
    name: row.name || '',
    username: row.username || '',
    chatId: row.chat_id === null || row.chat_id === undefined ? null : String(row.chat_id),
    flags,
    // The bot's Language setting, kept beside its flags (no migration): ''
    // follows the last active device (server/i18n.mjs resolveBotLocale).
    locale: typeof flags.locale === 'string' ? flags.locale : '',
    pollingOffset: Number(row.polling_offset) || 0,
    mode: row.mode || 'polling',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createBotRepository(db, { now = () => new Date() } = {}) {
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
  const stamp = () => now().toISOString();
  function get(id) {
    if (!available()) return null;
    return rowToBot(db.prepare(`SELECT * FROM ${BOTS_TABLE} WHERE id = ?`).get(toText(id)));
  }

  return {
    available,

    list() {
      if (!available()) return [];
      return db.prepare(`SELECT * FROM ${BOTS_TABLE} ORDER BY created_at, id`).all().map(rowToBot);
    },

    get,

    insert({ id, name, username = '' }) {
      requireTables();
      const at = stamp();
      db.prepare(`INSERT INTO ${BOTS_TABLE} (id, name, username, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run(toText(id), toText(name).slice(0, BOT_NAME_MAX), toText(username), at, at);
      return get(id);
    },

    remove(id) {
      if (!available()) return false;
      return db.prepare(`DELETE FROM ${BOTS_TABLE} WHERE id = ?`).run(toText(id)).changes > 0;
    },

    /** Links the chat; `null` unlinks it. */
    setChatId(id, chatId) {
      requireTables();
      const value = chatId === null || chatId === undefined ? null : String(chatId);
      return db.prepare(`UPDATE ${BOTS_TABLE} SET chat_id = ?, updated_at = ? WHERE id = ?`).run(value, stamp(), toText(id)).changes > 0;
    },

    /** The next getUpdates offset; never moves back. */
    setPollingOffset(id, offset) {
      if (!available()) return false;
      const value = Math.max(0, Math.floor(Number(offset) || 0));
      return db.prepare(`UPDATE ${BOTS_TABLE} SET polling_offset = ? WHERE id = ? AND polling_offset < ?`).run(value, toText(id), value).changes > 0;
    },

    setName(id, name) {
      requireTables();
      return db.prepare(`UPDATE ${BOTS_TABLE} SET name = ?, updated_at = ? WHERE id = ?`).run(toText(name).slice(0, BOT_NAME_MAX), stamp(), toText(id)).changes > 0;
    },

    /** Stores the flags object as it is given (the service checks the keys; `locale` rides along). */
    setFlags(id, flags) {
      requireTables();
      return db.prepare(`UPDATE ${BOTS_TABLE} SET flags_json = ?, updated_at = ? WHERE id = ?`).run(JSON.stringify(flags || {}), stamp(), toText(id)).changes > 0;
    },

    setUsername(id, username) {
      if (!available()) return false;
      return db.prepare(`UPDATE ${BOTS_TABLE} SET username = ?, updated_at = ? WHERE id = ?`).run(toText(username), stamp(), toText(id)).changes > 0;
    },

    /** The inbound mode, `polling` or `webhook` (BOT_MODES; the service switches Telegram first). */
    setMode(id, mode) {
      requireTables();
      if (!BOT_MODES.includes(mode)) throw new Error(`Unknown bot mode: ${String(mode).slice(0, 20)}`);
      return db.prepare(`UPDATE ${BOTS_TABLE} SET mode = ?, updated_at = ? WHERE id = ?`).run(mode, stamp(), toText(id)).changes > 0;
    },
  };
}
