'use strict';

import { AGENT_RIGHT_GRANT_PREFIX, REMOTE_RELAY_LOCAL_ID, normalizeRemoteRelayOrigin } from '../../shared/remote-relay-contract.mjs';

// Storage for remote relays that is not app settings: which remote relays a
// conversation has unlocked (the user mentioned them), and the provenance of
// messages and conversations another relay's agent created. Tables and
// columns come from migrations/0005-remote-relays.mjs.
//
// A relay whose agent wrote to a conversation is open to that conversation as
// well. That is read from the provenance, not stored as an unlock, so what the
// user allowed and what another agent started stay apart.
//
// Agent sessions on this relay itself reuse both: the user's "Allow" for a
// conversation's agent to start sessions here is an unlock under the local
// target's id, and a conversation such an agent created carries an origin
// with `local: true` that names the conversation it was created from. The
// Allow to change sessions a conversation did not start (update_session) is an unlock
// under `<relay id>:session-settings`, like the watch approvals.

// Stored origins were written by this relay: their `verified`, `entryId`
// and `epoch` (origin binding) are kept on the way back.
function parseOrigin(json) {
  if (!json) return null;
  try {
    return normalizeRemoteRelayOrigin(JSON.parse(json), { trusted: true });
  } catch {
    return null;
  }
}

export function createRemoteRelayRepository(db) {
  const hasUnlock = db.prepare(`SELECT 1 FROM conversation_remote_relay_unlocks WHERE conversation_id = ? AND remote_relay_id = ?`);
  // Two unlocks can share a millisecond (Windows' clock is coarse); the rowid
  // keeps them in the order they were recorded rather than by relay id.
  const listUnlocks = db.prepare(`SELECT remote_relay_id, message_id, created_at FROM conversation_remote_relay_unlocks WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC`);
  const insertUnlock = db.prepare(`INSERT OR IGNORE INTO conversation_remote_relay_unlocks (conversation_id, remote_relay_id, message_id, created_at) VALUES (?, ?, ?, ?)`);
  // The relay's unlocks and the approvals stored under its id (`<id>:watch`),
  // never the agent rights' grants, whatever the id.
  const deleteUnlocksForRelay = db.prepare(`
    DELETE FROM conversation_remote_relay_unlocks
    WHERE (remote_relay_id = ? OR substr(remote_relay_id, 1, length(?) + 1) = ? || ':')
      AND substr(remote_relay_id, 1, length(?)) <> ?
  `);
  const deleteUnlocksForConversation = db.prepare(`DELETE FROM conversation_remote_relay_unlocks WHERE conversation_id = ?`);
  // Keys under a prefix (the agent rights' `right:<id>` grants), across
  // conversations, and one key of one conversation.
  const listUnlocksByPrefix = db.prepare(`
    SELECT conversation_id, remote_relay_id, message_id, created_at FROM conversation_remote_relay_unlocks
    WHERE substr(remote_relay_id, 1, length(?)) = ? ORDER BY created_at DESC, rowid DESC
  `);
  const deleteUnlock = db.prepare(`DELETE FROM conversation_remote_relay_unlocks WHERE conversation_id = ? AND remote_relay_id = ?`);
  const copyUnlocksByPrefix = db.prepare(`
    INSERT OR IGNORE INTO conversation_remote_relay_unlocks (conversation_id, remote_relay_id, message_id, created_at)
    SELECT ?, remote_relay_id, message_id, created_at FROM conversation_remote_relay_unlocks
    WHERE conversation_id = ? AND substr(remote_relay_id, 1, length(?)) = ?
  `);
  const deleteUnlocksByPrefix = db.prepare(`
    DELETE FROM conversation_remote_relay_unlocks WHERE conversation_id = ? AND substr(remote_relay_id, 1, length(?)) = ?
  `);
  const moveUnlocksByPrefix = db.transaction((from, to, prefix) => {
    const moved = copyUnlocksByPrefix.run(to, from, prefix, prefix).changes;
    deleteUnlocksByPrefix.run(from, prefix, prefix);
    return moved;
  });
  const setMessageOrigin = db.prepare(`UPDATE messages SET origin_json = ? WHERE id = ?`);
  const getMessageOrigin = db.prepare(`SELECT origin_json FROM messages WHERE id = ?`);
  const setConversationOrigin = db.prepare(`UPDATE conversations SET origin_json = ? WHERE id = ?`);
  const getConversationOrigin = db.prepare(`SELECT origin_json FROM conversations WHERE id = ?`);
  const getCompactedInto = db.prepare(`SELECT compacted_into FROM conversations WHERE id = ?`);
  const listUserMessageOrigins = db.prepare(`
    SELECT DISTINCT origin_json FROM messages
    WHERE conversation_id = ? AND role = 'user' AND origin_json IS NOT NULL
  `);
  // Conversations an agent of this relay created that have a turn queued or
  // running. The origin is filtered in SQL only roughly (it is JSON text); the
  // caller matches the creating conversation on the parsed value.
  const listActiveLocalOrigins = db.prepare(`
    SELECT c.id, c.origin_json FROM conversations c
    WHERE c.origin_json LIKE '%"local":true%'
      AND COALESCE(c.status, '') <> 'deleted'
      AND EXISTS (
        SELECT 1 FROM queue q
        WHERE q.conversation_id = c.id AND q.status IN ('pending', 'processing', 'parked')
      )
  `);
  // The user's own messages have no kind. Every user-role message with one is
  // the relay's (a relay event, a scheduled prompt, the usage-limit follow-up,
  // the note after a restart): it must not reset the loop guard that counts
  // agents' prompts since the user wrote, or two agents could keep each other
  // going through events. A plan card's follow-up is the person's press, so
  // it does reset it.
  const getLatestHumanMessage = db.prepare(`
    SELECT id FROM messages
    WHERE conversation_id = ? AND role = 'user' AND origin_json IS NULL AND (NULLIF(kind, '') IS NULL OR kind = 'board-followup')
    ORDER BY timestamp DESC LIMIT 1
  `);
  // The owner's "agents in this conversation may start sessions" (migration
  // 0020). Without the column nobody has it.
  const hasMayCreateColumn = db.prepare(`PRAGMA table_info(conversations)`).all()
    .some((column) => column.name === 'may_create_sessions');
  const getMayCreateSessions = hasMayCreateColumn
    ? db.prepare(`SELECT may_create_sessions FROM conversations WHERE id = ?`)
    : null;
  // Plan-only (migration 0035). Without the column no session is.
  const hasPlanOnlyColumn = db.prepare(`PRAGMA table_info(conversations)`).all()
    .some((column) => column.name === 'plan_only');
  const getPlanOnly = hasPlanOnlyColumn
    ? db.prepare(`SELECT plan_only FROM conversations WHERE id = ?`)
    : null;

  return {
    hasUnlock(conversationId, remoteRelayId) {
      return !!hasUnlock.get(String(conversationId || ''), String(remoteRelayId || ''));
    },
    /** `[{ remoteRelayId, messageId, createdAt }]`, oldest first, ties in the order recorded. */
    listUnlocks(conversationId) {
      return listUnlocks.all(String(conversationId || '')).map((row) => ({
        remoteRelayId: row.remote_relay_id,
        messageId: row.message_id || null,
        createdAt: row.created_at,
      }));
    },
    /** True when this call created the unlock (false when it already existed). */
    recordUnlock(conversationId, remoteRelayId, messageId = null, nowIso = new Date().toISOString()) {
      const conversation = String(conversationId || '').trim();
      const relay = String(remoteRelayId || '').trim();
      if (!conversation || !relay) return false;
      return insertUnlock.run(conversation, relay, messageId ? String(messageId) : null, nowIso).changes > 0;
    },
    /** Did the user allow this conversation's agent to start sessions on this relay? */
    hasLocalSessionApproval(conversationId) {
      return !!hasUnlock.get(String(conversationId || ''), REMOTE_RELAY_LOCAL_ID);
    },
    /** Remembers that "Allow"; `messageId` is the turn it was given on. */
    recordLocalSessionApproval(conversationId, messageId = null, nowIso = new Date().toISOString()) {
      const conversation = String(conversationId || '').trim();
      if (!conversation) return false;
      return insertUnlock.run(conversation, REMOTE_RELAY_LOCAL_ID, messageId ? String(messageId) : null, nowIso).changes > 0;
    },
    /**
     * The ids of the conversations this conversation's agent created on this
     * relay that have a turn queued or running (pending, processing, parked).
     */
    listActiveLocalSessions(conversationId) {
      const creator = String(conversationId || '').trim();
      if (!creator) return [];
      return listActiveLocalOrigins.all()
        .filter((row) => {
          const origin = parseOrigin(row.origin_json);
          return origin?.local === true && origin.conversationId === creator;
        })
        .map((row) => String(row.id));
    },
    forgetRelay(remoteRelayId) {
      const id = String(remoteRelayId || '');
      return deleteUnlocksForRelay.run(id, id, id, AGENT_RIGHT_GRANT_PREFIX, AGENT_RIGHT_GRANT_PREFIX).changes;
    },
    forgetConversation(conversationId) {
      return deleteUnlocksForConversation.run(String(conversationId || '')).changes;
    },
    /** `[{ conversationId, key, messageId, createdAt }]` of every key under `prefix`, newest first. */
    listUnlocksByPrefix(prefix) {
      const text = String(prefix || '');
      if (!text) return [];
      return listUnlocksByPrefix.all(text, text).map((row) => ({
        conversationId: row.conversation_id,
        key: row.remote_relay_id,
        messageId: row.message_id || null,
        createdAt: row.created_at,
      }));
    },
    /** True when the key was there and is gone now. */
    deleteUnlock(conversationId, key) {
      return deleteUnlock.run(String(conversationId || ''), String(key || '')).changes > 0;
    },
    /** The keys under `prefix` of one conversation go (an archive: its agent rights' grants); how many. */
    deleteUnlocksByPrefix(conversationId, prefix) {
      const id = String(conversationId || '').trim();
      const text = String(prefix || '');
      if (!id || !text) return 0;
      return deleteUnlocksByPrefix.run(id, text, text).changes;
    },
    /** A compaction: the keys under `prefix` go to the successor, with their times. */
    moveUnlocksByPrefix(fromConversationId, toConversationId, prefix) {
      const from = String(fromConversationId || '').trim();
      const to = String(toConversationId || '').trim();
      const text = String(prefix || '');
      if (!from || !to || from === to || !text) return 0;
      return moveUnlocksByPrefix(from, to, text);
    },
    setMessageOrigin(messageId, origin) {
      const normalized = normalizeRemoteRelayOrigin(origin, { trusted: true });
      return setMessageOrigin.run(normalized ? JSON.stringify(normalized) : null, String(messageId || '')).changes > 0;
    },
    /** The channel a user message was passed on from (messages.via, migration 0078); false without the column. */
    setMessageVia(messageId, via) {
      try {
        return db.prepare(`UPDATE messages SET via = ? WHERE id = ?`).run(String(via || '') || null, String(messageId || '')).changes > 0;
      } catch {
        return false;
      }
    },
    getMessageOrigin(messageId) {
      return parseOrigin(getMessageOrigin.get(String(messageId || ''))?.origin_json);
    },
    setConversationOrigin(conversationId, origin) {
      const normalized = normalizeRemoteRelayOrigin(origin, { trusted: true });
      return setConversationOrigin.run(normalized ? JSON.stringify(normalized) : null, String(conversationId || '')).changes > 0;
    },
    getConversationOrigin(conversationId) {
      return parseOrigin(getConversationOrigin.get(String(conversationId || ''))?.origin_json);
    },
    /** The conversation a compaction continued this one in, or null. */
    compactedSuccessor(conversationId) {
      return String(getCompactedInto.get(String(conversationId || ''))?.compacted_into || '').trim() || null;
    },
    /**
     * Did an agent on the relay with this instance id (the `relayId` of an
     * origin, not the local registry id) write to the conversation: by
     * starting it, or with a prompt in it?
     */
    hasContactFrom(conversationId, remoteInstanceId, { weighted = null } = {}) {
      const conversation = String(conversationId || '').trim();
      const instance = String(remoteInstanceId || '').trim();
      if (!conversation || !instance) return false;
      // Origin binding: only origins that carry weight for that relay count
      // (`weighted(origin)`); a claim opens nothing.
      const counts = (origin) => !!origin && origin.relayId === instance && (typeof weighted !== 'function' || weighted(origin));
      if (counts(parseOrigin(getConversationOrigin.get(conversation)?.origin_json))) return true;
      return listUserMessageOrigins.all(conversation)
        .some((row) => counts(parseOrigin(row.origin_json)));
    },
    /** Legacy origin rows (from before origin binding): `{ messages, conversations }`. */
    countLegacyOrigins() {
      try {
        const messages = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE origin_json IS NOT NULL AND origin_json NOT LIKE '%"verified":%' AND origin_json NOT LIKE '%"local":true%'`).get()?.n || 0;
        const conversations = db.prepare(`SELECT COUNT(*) AS n FROM conversations WHERE origin_json IS NOT NULL AND origin_json NOT LIKE '%"verified":%' AND origin_json NOT LIKE '%"local":true%'`).get()?.n || 0;
        return { messages: Number(messages) || 0, conversations: Number(conversations) || 0 };
      } catch {
        return { messages: 0, conversations: 0 };
      }
    },
    /** The id of the latest message the user wrote themselves, or null. */
    latestHumanMessageId(conversationId) {
      return getLatestHumanMessage.get(String(conversationId || ''))?.id || null;
    },
    /** Did the owner let the agents of this (agent-started) conversation start sessions? */
    mayCreateSessions(conversationId) {
      return Number(getMayCreateSessions?.get(String(conversationId || ''))?.may_create_sessions) === 1;
    },
    /** Is this conversation plan-only (agents cannot take it out of plan mode)? */
    planOnly(conversationId) {
      return Number(getPlanOnly?.get(String(conversationId || ''))?.plan_only) === 1;
    },
  };
}

/** Parses an `origin_json` column value read by other queries, without the line only the verifier reads (its own parser). */
export function parseRemoteRelayOriginJson(json) {
  const origin = parseOrigin(json);
  if (origin) delete origin.lineage;
  return origin;
}
