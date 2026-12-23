import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { RELAY_EVENT_LIMITS, RELAY_EVENT_MESSAGE_KIND } from '../../shared/relay-events.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// storage_hold on the relay that holds: only the watchers that name it get
// it, a paired relay's subscriptions here get none (that relay makes its own
// from the fetch), it needs no sessions, and it is never in the default.

const T0 = Date.parse('2026-03-02T10:00:00.000Z');
const WATCHER = 'conv-fixture-watcher';
const DEFAULT_WATCHER = 'conv-fixture-default-watcher';
const BUILDER = 'conv-fixture-builder';
const PAIRED = 'relay-fixture-paired';

function createClock() {
  let clock = T0;
  const timers = [];
  return {
    now: () => clock,
    setTimer(fn, ms) {
      const timer = { fn, at: clock + ms, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.done = true;
    },
    advance(ms) {
      const until = clock + ms;
      for (;;) {
        const next = timers.filter((timer) => !timer.done && timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        clock = Math.max(clock, next.at);
        next.done = true;
        next.fn();
      }
      clock = until;
    },
  };
}

function setup() {
  const clock = createClock();
  const db = new Database(':memory:');
  applySchema(db);
  const at = new Date(T0 - 60_000).toISOString();
  for (const [id, title] of [[WATCHER, 'relay assistant'], [DEFAULT_WATCHER, 'second watcher'], [BUILDER, 'Orbit camera']]) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, title, at, at);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const service = createRelayEventService({
    db, stmts, relayName: () => 'bench-relay', now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, logger: { log() {}, warn() {} },
  });
  service.start();
  return { db, service, clock };
}

function eventTexts(db, conversationId) {
  return db.prepare(`SELECT text FROM messages WHERE conversation_id = ? AND kind = ? ORDER BY timestamp ASC`).all(conversationId, RELAY_EVENT_MESSAGE_KIND).map((row) => row.text);
}

const DETAIL = Object.freeze({ state: 'entered', cause: 'low-space', freeBytes: 12 * 1024 * 1024, since: '2026-03-02T09:59:00.000Z' });

test('storage_hold needs no sessions (alone or with relay_restarted), may be watched from a paired relay, and is no default', () => {
  const { service } = setup();
  assert.deepEqual(service.subscribe({ watcherConversationId: WATCHER, events: ['storage_hold'] }).sessions, []);
  assert.deepEqual(service.subscribe({ watcherConversationId: WATCHER, events: ['storage_hold', 'relay_restarted'] }).events, ['storage_hold', 'relay_restarted']);
  assert.ok(!service.subscribe({ watcherConversationId: DEFAULT_WATCHER, sessionIds: [BUILDER] }).events.includes('storage_hold'));
  const served = service.subscribeServed({ subscriberRelayId: PAIRED, watcherId: 'conv-far', events: ['storage_hold'] });
  assert.deepEqual(served.events, ['storage_hold']);
});

test('recordStorageHold: one event for each watcher that names it, none for the default or a paired relay\'s subscription', () => {
  const { db, service, clock } = setup();
  service.subscribe({ watcherConversationId: WATCHER, events: ['storage_hold'] });
  service.subscribe({ watcherConversationId: DEFAULT_WATCHER, scope: 'all' });
  const served = service.subscribeServed({ subscriberRelayId: PAIRED, watcherId: 'conv-far', events: ['storage_hold'] });
  assert.equal(service.recordStorageHold(DETAIL), 1);
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const texts = eventTexts(db, WATCHER);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /\[relay event\] storage_hold: this relay is on hold since 2026-03-02 09:59 UTC: the disk with the database has 12 MB free\. Nothing new is accepted there/);
  assert.equal(eventTexts(db, DEFAULT_WATCHER).length, 0);
  const pulled = service.pullServed({ subscriberRelayId: PAIRED, after: 0, subscriptions: [{ id: served.id }] });
  assert.equal(pulled.events.length, 0, 'the paired relay makes its own from the fetch');

  service.recordStorageHold({ ...DETAIL, state: 'resumed', freeBytes: 3 * 1024 ** 3 });
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  db.prepare(`UPDATE queue SET status = 'done'`).run();
  service.recordStorageHold({ ...DETAIL, state: 'resumed' });
  clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  assert.ok(eventTexts(db, WATCHER).some((text) => /storage_hold: this relay resumed: its storage hold from 2026-03-02 09:59 UTC is over/.test(text)));
});
