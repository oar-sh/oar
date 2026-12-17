// Who watches a conversation through a share link: each viewer's last
// heartbeat per conversation, capped per conversation and in all, pruned
// after 45 s of silence, and the count announced to the owner's clients on
// every change. The runtime makes one; it owns the viewers and the prune
// timer, reads the caps from the config when it is made (as the runtime did
// at boot) and everything else at each call.

import { createArmableInterval } from './idle-timers.mjs';

const SHARED_VIEWER_STALE_MS = 45_000;

export function sanitizeSharedViewerId(value) {
  const id = String(value || '').trim().replace(/[^a-zA-Z0-9:_-]+/g, '');
  if (!id) return '';
  return id.slice(0, 128);
}

export function pruneSharedViewersMap(viewers, now = Date.now()) {
  if (!(viewers instanceof Map) || viewers.size === 0) return false;
  let changed = false;
  for (const [key, entry] of viewers.entries()) {
    const lastSeenAt = Number(entry?.lastSeenAt || 0);
    if (!Number.isFinite(lastSeenAt) || (now - lastSeenAt) > SHARED_VIEWER_STALE_MS) {
      viewers.delete(key);
      changed = true;
    }
  }
  return changed;
}

export function evictOldestSharedViewerFromMap(viewers) {
  if (!(viewers instanceof Map) || viewers.size === 0) return false;
  let oldestKey = '';
  let oldestSeenAt = Number.POSITIVE_INFINITY;
  for (const [key, entry] of viewers.entries()) {
    const seenAt = Number(entry?.lastSeenAt || 0);
    const normalizedSeenAt = Number.isFinite(seenAt) ? seenAt : 0;
    if (normalizedSeenAt < oldestSeenAt) {
      oldestSeenAt = normalizedSeenAt;
      oldestKey = key;
    }
  }
  if (!oldestKey) return false;
  viewers.delete(oldestKey);
  return true;
}

export function createSharedViewerPresence(deps) {
  const { config } = deps;
  const SHARED_VIEWER_MAX_PER_CONVERSATION = Number.isFinite(Number(config.sharedPresenceMaxPerConversation))
    ? Math.max(1, Math.trunc(Number(config.sharedPresenceMaxPerConversation)))
    : 200;
  const SHARED_VIEWER_MAX_GLOBAL = Number.isFinite(Number(config.sharedPresenceMaxGlobal))
    ? Math.max(SHARED_VIEWER_MAX_PER_CONVERSATION, Math.trunc(Number(config.sharedPresenceMaxGlobal)))
    : 5_000;
  const sharedViewersByConversation = new Map();
  // Armed when the first share viewer arrives, disarmed by the prune that
  // leaves none: a relay nobody watches through a share link has no timer.
  const sharedViewerPruneTimer = createArmableInterval({
    intervalMs: 5_000,
    tick: () => {
      pruneSharedViewerPresence();
      return sharedViewersByConversation.size > 0;
    },
  });

  function getSharedWatcherCount(conversationId) {
    const convId = String(conversationId || '').trim();
    if (!convId) return 0;
    const viewers = sharedViewersByConversation.get(convId);
    return viewers instanceof Map ? viewers.size : 0;
  }

  function emitConversationWatcherCount(conversationId) {
    const { io } = deps;
    const convId = String(conversationId || '').trim();
    if (!convId) return 0;
    const watcherCount = getSharedWatcherCount(convId);
    io.emit('conversation_watchers', { conversationId: convId, watcherCount });
    return watcherCount;
  }

  function countSharedViewerEntries() {
    let total = 0;
    for (const viewers of sharedViewersByConversation.values()) {
      if (viewers instanceof Map) total += viewers.size;
    }
    return total;
  }

  function evictOldestSharedViewerGlobally() {
    let targetConversationId = '';
    let targetKey = '';
    let oldestSeenAt = Number.POSITIVE_INFINITY;
    for (const [conversationId, viewers] of sharedViewersByConversation.entries()) {
      if (!(viewers instanceof Map) || viewers.size === 0) continue;
      for (const [key, entry] of viewers.entries()) {
        const seenAt = Number(entry?.lastSeenAt || 0);
        const normalizedSeenAt = Number.isFinite(seenAt) ? seenAt : 0;
        if (normalizedSeenAt < oldestSeenAt) {
          oldestSeenAt = normalizedSeenAt;
          targetConversationId = String(conversationId || '').trim();
          targetKey = key;
        }
      }
    }
    if (!targetConversationId || !targetKey) return '';
    const viewers = sharedViewersByConversation.get(targetConversationId);
    if (!(viewers instanceof Map)) return '';
    viewers.delete(targetKey);
    if (viewers.size <= 0) sharedViewersByConversation.delete(targetConversationId);
    return targetConversationId;
  }

  function pruneSharedViewerPresence() {
    const now = Date.now();
    const changedConversations = [];
    for (const [conversationId, viewers] of sharedViewersByConversation.entries()) {
      if (!(viewers instanceof Map) || viewers.size === 0) {
        sharedViewersByConversation.delete(conversationId);
        continue;
      }
      const before = viewers.size;
      pruneSharedViewersMap(viewers, now);
      if (viewers.size === 0) {
        sharedViewersByConversation.delete(conversationId);
      }
      if (before !== viewers.size) {
        changedConversations.push(String(conversationId || '').trim());
      }
    }
    for (const conversationId of changedConversations) {
      emitConversationWatcherCount(conversationId);
    }
  }

  function markSharedViewerPresence({ conversationId, token, viewerId } = {}) {
    const { io } = deps;
    const convId = String(conversationId || '').trim();
    const shareToken = String(token || '').trim();
    const viewer = sanitizeSharedViewerId(viewerId);
    if (!convId || !shareToken || !viewer) return { ok: false, watcherCount: 0 };
    const key = `${shareToken}:${viewer}`;
    let viewers = sharedViewersByConversation.get(convId);
    if (!(viewers instanceof Map)) {
      viewers = new Map();
      sharedViewersByConversation.set(convId, viewers);
    }
    const now = Date.now();
    pruneSharedViewersMap(viewers, now);
    const isNewViewer = !viewers.has(key);
    if (isNewViewer) {
      while (viewers.size >= SHARED_VIEWER_MAX_PER_CONVERSATION) {
        if (!evictOldestSharedViewerFromMap(viewers)) break;
      }
      if (viewers.size >= SHARED_VIEWER_MAX_PER_CONVERSATION) {
        emitConversationWatcherCount(convId);
        return { ok: false, watcherCount: viewers.size, capped: true };
      }
      while (countSharedViewerEntries() >= SHARED_VIEWER_MAX_GLOBAL) {
        const evictedConversationId = evictOldestSharedViewerGlobally();
        if (!evictedConversationId) break;
        if (evictedConversationId !== convId) emitConversationWatcherCount(evictedConversationId);
      }
      if (countSharedViewerEntries() >= SHARED_VIEWER_MAX_GLOBAL) {
        emitConversationWatcherCount(convId);
        return { ok: false, watcherCount: viewers.size, capped: true };
      }
    }
    const before = viewers.size;
    viewers.set(key, { lastSeenAt: now });
    sharedViewerPruneTimer.arm();
    const watcherCount = viewers.size;
    if (before !== watcherCount) {
      emitConversationWatcherCount(convId);
    } else {
      io.emit('conversation_watchers', { conversationId: convId, watcherCount });
    }
    return { ok: true, watcherCount, capped: false };
  }

  return { getSharedWatcherCount, markSharedViewerPresence, sharedViewerPruneTimer };
}
