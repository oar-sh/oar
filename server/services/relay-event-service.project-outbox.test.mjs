import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { RELAY_EVENT_MESSAGE_KIND, parseRelayEventMessageText } from '../../shared/relay-events.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// The told fate of queued project updates (recordProjectOutbox): one urgent
// project_outbox row into the calling session, followed along its
// compactions; none for an archived or deleted one.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const CALLER = 'conv-fixture-caller';
const SUCCESSOR = 'conv-fixture-caller-2';
const OTHER = 'conv-fixture-other';
const HOME = 'relay-fixture-home';

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of [CALLER, SUCCESSOR, OTHER]) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, id, new Date(T0).toISOString(), new Date(T0).toISOString());
  }
  const timers = [];
  const service = createRelayEventService({
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    relayName: () => 'bench-relay',
    now: () => T0,
    setTimer: (fn, ms) => { const timer = { fn, ms, done: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer) timer.done = true; },
    logger: { log() {}, warn() {} },
  });
  service.start();
  const flush = () => {
    for (const timer of timers.splice(0)) if (!timer.done && timer.ms <= 1000) timer.fn();
  };
  return { db, service, flush };
}

const detail = {
  projectId: 'prj_fixture',
  projectKey: 'quince',
  rows: [
    { action: 'update_slice', writeId: 'w-1', sliceId: 'slc_a', sliceKey: 's1', state: 'in_progress', outcome: 'applied' },
    { action: 'update_slice', writeId: 'w-2', sliceId: 'slc_b', sliceKey: 's2', state: 'in_progress', outcome: 'refused', code: 'PROJECT_TRANSITION', reason: 'the slice is verified now' },
  ],
};

function tell(service, conversationId = CALLER, deliveryId = 'q-1') {
  return service.recordProjectOutbox({ conversationId, deliveryId, relay: { id: HOME, name: 'home-test' }, detail });
}

const rows = (db) => db.prepare(`SELECT * FROM relay_events WHERE type = 'project_outbox' ORDER BY id`).all();

test('a live caller gets one urgent project_outbox row, and a pending event message with the outcome line', () => {
  const { db, service, flush } = setup();
  assert.equal(tell(service), CALLER);
  const [row] = rows(db);
  assert.deepEqual([row.subscription_id, row.watcher_conversation_id, row.urgent, row.relay_id], ['outbox:q-1', CALLER, 1, HOME]);
  flush();
  const message = db.prepare(`SELECT m.text, q.status FROM messages m JOIN queue q ON q.id = m.id WHERE m.conversation_id = ? AND m.kind = ?`).get(CALLER, RELAY_EVENT_MESSAGE_KIND);
  assert.equal(message.status, 'pending');
  assert.match(message.text, /project_outbox: the updates this session queued for project "quince" \(prj_fixture\) on relay "home-test" while it did not answer: update_slice slice s1 \(slc_a\) to in_progress \(write w-1\) → applied; update_slice slice s2 \(slc_b\) to in_progress \(write w-2\) → refused PROJECT_TRANSITION \(the slice is verified now\)\./);
  assert.deepEqual(parseRelayEventMessageText(message.text).types, ['project_outbox']);
});

test('a compacted caller is told in its successor; an archived or deleted one is not told', () => {
  const { db, service } = setup();
  db.prepare(`UPDATE conversations SET archived = 1, compacted_into = ? WHERE id = ?`).run(SUCCESSOR, CALLER);
  assert.equal(tell(service), SUCCESSOR);
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(OTHER);
  assert.equal(tell(service, OTHER, 'q-2'), null);
  db.prepare(`UPDATE conversations SET archived = 0, status = 'deleted' WHERE id = ?`).run(OTHER);
  assert.equal(tell(service, OTHER, 'q-3'), null);
  assert.equal(tell(service, 'conv-fixture-missing', 'q-4'), null);
  assert.deepEqual(rows(db).map((row) => row.watcher_conversation_id), [SUCCESSOR]);
});

test('an outbox row is owed: the end of the caller\'s last subscription keeps it', () => {
  const { db, service, flush } = setup();
  const sub = service.subscribe({ watcherConversationId: CALLER, sessionIds: [OTHER] });
  tell(service);
  service.unsubscribe({ watcherConversationId: CALLER, subscriptionId: sub.id });
  flush();
  assert.equal(rows(db).length, 1);
  assert.ok(rows(db)[0].delivered_at, 'delivered');
});
