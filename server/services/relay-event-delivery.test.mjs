import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createRelayEventService } from './relay-event-service.mjs';
import {
  RELAY_EVENT_FLUSH_RETRY_FIRST_MS,
  RELAY_EVENT_FLUSH_RETRY_MAX_MS,
  RELAY_EVENT_RELEASE_MAX,
  flushRetryDelayMs,
  recordRelayEventInTx,
} from './relay-event-delivery.mjs';

const T0 = Date.parse('2026-03-02T10:00:00.000Z');
const WATCHER = 'conv-fixture-watcher';
const BUILDER = 'conv-fixture-builder';

function setup({ isHeld = () => false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const at = new Date(T0 - 60_000).toISOString();
  for (const id of [WATCHER, BUILDER]) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, id, at, at);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  let clock = T0;
  const timers = [];
  const warnings = [];
  const service = createRelayEventService({
    db,
    stmts,
    now: () => clock,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { if (timer) timer.cleared = true; },
    logger: { log() {}, warn: (line) => warnings.push(line) },
    isHeld,
  });
  service.subscribe({ watcherConversationId: WATCHER, sessionIds: [BUILDER], events: ['turn_end', 'error'] });
  const fire = () => {
    const timer = timers.filter((entry) => !entry.cleared && !entry.fired).at(-1);
    assert.ok(timer, 'a flush timer is armed');
    timer.fired = true;
    clock += timer.ms;
    timer.fn();
    return timer.ms;
  };
  const armed = () => timers.filter((entry) => !entry.cleared && !entry.fired);
  return { db, service, fire, armed, warnings, advance: (ms) => { clock += ms; } };
}

const failWrites = (db) => db.exec(`CREATE TEMP TRIGGER fail_message BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;`);
const allowWrites = (db) => db.exec(`DROP TRIGGER IF EXISTS fail_message`);

test('the flush retry waits 30 s, doubles, and stops at 10 min', () => {
  assert.equal(flushRetryDelayMs(1), RELAY_EVENT_FLUSH_RETRY_FIRST_MS);
  assert.equal(flushRetryDelayMs(2), 60_000);
  assert.equal(flushRetryDelayMs(5), 8 * 60_000);
  assert.equal(flushRetryDelayMs(6), RELAY_EVENT_FLUSH_RETRY_MAX_MS);
  assert.equal(flushRetryDelayMs(40), RELAY_EVENT_FLUSH_RETRY_MAX_MS);
});

test('a flush that fails is tried again with backoff until it lands, then the backoff starts over', () => {
  const fx = setup();
  fx.service.noteTurnEnd({ conversationId: BUILDER, queueMessageId: 'q-1', replyText: 'done' });
  failWrites(fx.db);
  fx.fire();
  assert.deepEqual(fx.armed().map((timer) => timer.ms), [30_000], 'a retry is armed');
  assert.match(fx.warnings.at(-1), /flush failed conv=conv-fix: database or disk is full; trying again in 30 s/);
  fx.fire();
  assert.deepEqual(fx.armed().map((timer) => timer.ms), [60_000], 'the next one waits twice as long');
  allowWrites(fx.db);
  fx.fire();
  assert.equal(fx.armed().length, 0);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM relay_events WHERE delivered_at IS NULL`).get().n, 0, 'delivered');
  // The next failure waits 30 s again (a new event row: the first one ran).
  fx.db.prepare(`UPDATE queue SET status = 'done'`).run();
  fx.service.noteTurnEnd({ conversationId: BUILDER, queueMessageId: 'q-2', replyText: 'done' });
  failWrites(fx.db);
  fx.fire();
  assert.deepEqual(fx.armed().map((timer) => timer.ms), [30_000]);
});

test('while the relay holds its writes a failed flush arms no retry; flushAllUndelivered brings the events', () => {
  let held = false;
  const fx = setup({ isHeld: () => held });
  fx.service.noteTurnEnd({ conversationId: BUILDER, queueMessageId: 'q-1', replyText: 'done' });
  failWrites(fx.db);
  held = true;
  fx.fire();
  assert.equal(fx.armed().length, 0);
  held = false;
  allowWrites(fx.db);
  assert.equal(fx.service.flushAllUndelivered(), 1);
  fx.fire();
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM relay_events WHERE delivered_at IS NULL`).get().n, 0);
});

test('recordInTx writes the event rows in the caller\'s transaction: a rollback takes them back, and nothing is flushed', () => {
  const fx = setup();
  assert.throws(() => fx.db.transaction(() => {
    recordRelayEventInTx(fx.service, 'turn_end', { conversationId: BUILDER, queueMessageId: 'q-1', replyText: 'done' });
    assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM relay_events`).get().n, 1, 'written inside');
    assert.equal(fx.armed().length, 0, 'no flush before the commit');
    throw new Error('the cause failed');
  })(), /the cause failed/);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM relay_events`).get().n, 0);

  let after = null;
  fx.db.transaction(() => {
    after = recordRelayEventInTx(fx.service, 'error', { conversationId: BUILDER, kind: 'turn_failed', message: 'refused', queueMessageId: 'q-2' });
  })();
  assert.equal(fx.armed().length, 0);
  after();
  assert.equal(fx.armed().length, 1, 'the flush is armed after the commit');
  assert.equal(fx.db.prepare(`SELECT type FROM relay_events`).get().type, 'error');
});

test('a failed event row gives its events back at most a few times', () => {
  const fx = setup();
  fx.service.noteTurnEnd({ conversationId: BUILDER, queueMessageId: 'q-1', replyText: 'done' });
  // The first row and RELAY_EVENT_RELEASE_MAX more fail; the last keeps the event.
  for (let round = 1; round <= RELAY_EVENT_RELEASE_MAX + 1; round += 1) {
    const flushed = fx.service.flush(WATCHER);
    assert.ok(flushed?.messageId, `round ${round} flushes the event`);
    fx.db.prepare(`UPDATE queue SET status = 'failed' WHERE id = ?`).run(flushed.messageId);
    fx.db.transaction(() => fx.service.releaseForFailedRowInTx(flushed.messageId, { code: 'provider-error' }))()();
    const row = fx.db.prepare(`SELECT delivered_at, release_count FROM relay_events`).get();
    assert.equal(row.release_count, Math.min(round, RELAY_EVENT_RELEASE_MAX));
    assert.equal(row.delivered_at === null, round <= RELAY_EVENT_RELEASE_MAX);
  }
  assert.equal(fx.service.flush(WATCHER), null, 'nothing left to flush: the event stayed with its failed row');
});

test('an archived watcher\'s failed event row keeps its events; so does a row that is not an event row', () => {
  const fx = setup();
  fx.service.noteTurnEnd({ conversationId: BUILDER, queueMessageId: 'q-1', replyText: 'done' });
  const flushed = fx.service.flush(WATCHER);
  fx.service.releaseForFailedRowInTx(flushed.messageId, { code: 'conversation-archived' })();
  fx.service.releaseForFailedRowInTx('some-other-row', { code: 'provider-error' })();
  assert.equal(fx.db.prepare(`SELECT message_id FROM relay_events`).get().message_id, flushed.messageId);
});

test('noteOwnPrompt with strict throws when the note cannot be written; without it, it only says false', () => {
  const fx = setup();
  fx.db.exec(`CREATE TEMP TRIGGER fail_own BEFORE INSERT ON relay_event_own_prompts BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END;`);
  assert.equal(fx.service.noteOwnPrompt({ watcherConversationId: WATCHER, sessionId: BUILDER, messageId: 'q-own-1' }), false);
  assert.throws(() => fx.service.noteOwnPrompt({ watcherConversationId: WATCHER, sessionId: BUILDER, messageId: 'q-own-2', strict: true }), /database or disk is full/);
  fx.db.exec(`DROP TRIGGER fail_own`);
  assert.equal(fx.service.noteOwnPrompt({ watcherConversationId: WATCHER, sessionId: BUILDER, messageId: 'q-own-3', strict: true }), true);
});
