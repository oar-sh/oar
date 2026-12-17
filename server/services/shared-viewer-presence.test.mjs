import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createSharedViewerPresence,
  evictOldestSharedViewerFromMap,
  pruneSharedViewersMap,
  sanitizeSharedViewerId,
} from './shared-viewer-presence.mjs';

// The presence over a fake socket server and the config's caps.
function harness(config = {}) {
  const emits = [];
  const presence = createSharedViewerPresence({
    config,
    io: { emit: (event, payload) => emits.push([event, payload.conversationId, payload.watcherCount]) },
  });
  return { presence, emits };
}

test('a viewer id keeps only safe characters, up to 128', () => {
  assert.equal(sanitizeSharedViewerId(' viewer a/b '), 'viewerab');
  assert.equal(sanitizeSharedViewerId('x'.repeat(200)).length, 128);
  assert.equal(sanitizeSharedViewerId(null), '');
});

test('the map helpers drop stale viewers and the oldest one', () => {
  const now = 1_000_000;
  const viewers = new Map([
    ['old', { lastSeenAt: now - 50_000 }],
    ['fresh', { lastSeenAt: now - 1_000 }],
    ['newer', { lastSeenAt: now }],
  ]);
  assert.equal(pruneSharedViewersMap(viewers, now), true);
  assert.deepEqual([...viewers.keys()], ['fresh', 'newer']);
  assert.equal(evictOldestSharedViewerFromMap(viewers), true);
  assert.deepEqual([...viewers.keys()], ['newer']);
  assert.equal(pruneSharedViewersMap(new Map(), now), false);
});

test('viewers count per conversation and every change is announced', (t) => {
  const { presence, emits } = harness();
  t.after(() => presence.sharedViewerPruneTimer.stop());
  assert.deepEqual(presence.markSharedViewerPresence({ conversationId: 'conv-1', token: 'tok', viewerId: 'viewer-a' }), { ok: true, watcherCount: 1, capped: false });
  assert.deepEqual(presence.markSharedViewerPresence({ conversationId: 'conv-1', token: 'tok', viewerId: 'viewer-b' }), { ok: true, watcherCount: 2, capped: false });
  assert.deepEqual(presence.markSharedViewerPresence({ conversationId: 'conv-1', token: 'tok', viewerId: 'viewer-a' }), { ok: true, watcherCount: 2, capped: false });
  assert.equal(presence.getSharedWatcherCount('conv-1'), 2);
  assert.equal(presence.getSharedWatcherCount('conv-2'), 0);
  assert.deepEqual(emits, [
    ['conversation_watchers', 'conv-1', 1],
    ['conversation_watchers', 'conv-1', 2],
    ['conversation_watchers', 'conv-1', 2],
  ]);
  assert.deepEqual(presence.markSharedViewerPresence({ conversationId: 'conv-1', token: '', viewerId: 'viewer-c' }), { ok: false, watcherCount: 0 });
});

test('the caps evict the oldest viewer, here and across conversations', (t) => {
  const { presence, emits } = harness({ sharedPresenceMaxPerConversation: 1, sharedPresenceMaxGlobal: 1 });
  t.after(() => presence.sharedViewerPruneTimer.stop());
  presence.markSharedViewerPresence({ conversationId: 'conv-1', token: 'tok', viewerId: 'viewer-a' });
  presence.markSharedViewerPresence({ conversationId: 'conv-1', token: 'tok', viewerId: 'viewer-b' });
  assert.equal(presence.getSharedWatcherCount('conv-1'), 1);
  presence.markSharedViewerPresence({ conversationId: 'conv-2', token: 'tok', viewerId: 'viewer-c' });
  assert.equal(presence.getSharedWatcherCount('conv-1'), 0);
  assert.equal(presence.getSharedWatcherCount('conv-2'), 1);
  assert.deepEqual(emits.at(-2), ['conversation_watchers', 'conv-1', 0]);
  assert.deepEqual(emits.at(-1), ['conversation_watchers', 'conv-2', 1]);
});
