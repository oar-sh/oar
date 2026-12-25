import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { RELAY_EVENT_DEFAULT_TYPES, RELAY_EVENT_MESSAGE_KIND, RELAY_EVENT_SUBSCRIBABLE_TYPES } from '../../shared/relay-events.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// session_idle_stopped: the relay's idle stop stopped a session's worker. A
// subscription gets it only when it names it; the pipelines' observers hear
// every one.

const T0 = Date.parse('2026-03-02T10:00:00.000Z');
const MINUTE = 60_000;
const NAMER = 'conv-fixture-namer';
const DEFAULTER = 'conv-fixture-defaulter';
const SLEEPER = 'conv-fixture-sleeper';

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = T0;
  const timers = [];
  for (const [id, title] of [[NAMER, 'Namer'], [DEFAULTER, 'Defaulter'], [SLEEPER, 'Sleeper']]) {
    const at = new Date(T0 - MINUTE).toISOString();
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, title, at, at);
  }
  const service = createRelayEventService({
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    relayName: () => 'bench-relay',
    now: () => clock,
    setTimer: (fn, ms) => { const timer = { fn, at: clock + ms, done: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer) timer.done = true; },
    logger: { log() {}, warn() {} },
  });
  service.start();
  const advance = (ms) => {
    const until = clock + ms;
    for (;;) {
      const next = timers.filter((timer) => !timer.done && timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      clock = Math.max(clock, next.at);
      next.done = true;
      next.fn();
    }
    clock = until;
  };
  const messages = (conversationId) => db.prepare(`SELECT text FROM messages WHERE conversation_id = ? AND kind = ?`).all(conversationId, RELAY_EVENT_MESSAGE_KIND).map((row) => row.text);
  return { db, service, advance, messages };
}

test('session_idle_stopped is subscribable but never a default', () => {
  assert.ok(RELAY_EVENT_SUBSCRIBABLE_TYPES.includes('session_idle_stopped'));
  assert.ok(!RELAY_EVENT_DEFAULT_TYPES.includes('session_idle_stopped'));
});

test('a subscription that names session_idle_stopped gets it; a default one does not; the observers hear it', () => {
  const h = setup();
  const heard = [];
  h.service.observeEvents((event) => heard.push(event));
  h.service.subscribe({ watcherConversationId: NAMER, sessionIds: [SLEEPER], events: ['session_idle_stopped'] });
  h.service.subscribe({ watcherConversationId: DEFAULTER, sessionIds: [SLEEPER] });
  const detail = { sessionId: SLEEPER, title: 'Sleeper', provider: 'claude', model: 'opus', cwd: '/home/dev/work', projectId: null, sliceId: null, idleMinutes: 125, stoppedAt: new Date(T0).toISOString() };
  h.service.record('session_idle_stopped', SLEEPER, detail);
  h.advance(5 * MINUTE);
  const namer = h.messages(NAMER);
  assert.equal(namer.length, 1);
  assert.match(namer[0], /Sleeper.*its worker was stopped after 125 min idle; the session wakes on its next message/);
  assert.deepEqual(h.messages(DEFAULTER), []);
  assert.equal(heard.length, 1);
  assert.deepEqual(heard[0], { type: 'session_idle_stopped', sessionId: SLEEPER, detail });
});
