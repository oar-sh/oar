import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import {
  RELAY_EVENT_DELIVERY_TYPES,
  RELAY_EVENT_MESSAGE_KIND,
  RELAY_EVENT_PROJECT_REOPENED_TYPE,
  RELAY_EVENT_SUBSCRIBABLE_TYPES,
  formatRelayEventLine,
  parseRelayEventMessageText,
} from '../../shared/relay-events.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// The owner's Reopen told to the sessions that worked on the slice
// (recordProjectReopened): one urgent project_reopened row per session,
// followed along compactions, none for an archived or deleted one, one when
// two records lead to the same session.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const MAKER = 'conv-fixture-maker';
const SUCCESSOR = 'conv-fixture-maker-2';
const CHECKER = 'conv-fixture-checker';
const HOME = 'relay-fixture-home';

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of [MAKER, SUCCESSOR, CHECKER]) {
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
  sliceId: 'slc_a',
  sliceKey: 'parser',
  state: 'implemented',
  version: 5,
  ownerNote: 'the import drops a row',
};

function tell(service, sessions, version = 5) {
  return service.recordProjectReopened({ sessions, deliveryId: `slc_a:${version}`, relay: { id: HOME, name: 'home-test' }, detail: { ...detail, version } });
}

const rows = (db) => db.prepare(`SELECT * FROM relay_events WHERE type = ? ORDER BY id`).all(RELAY_EVENT_PROJECT_REOPENED_TYPE);

test('project_reopened is delivered, not subscribed to by name', () => {
  assert.ok(RELAY_EVENT_DELIVERY_TYPES.includes(RELAY_EVENT_PROJECT_REOPENED_TYPE));
  assert.ok(!RELAY_EVENT_SUBSCRIBABLE_TYPES.includes(RELAY_EVENT_PROJECT_REOPENED_TYPE));
});

test('each session gets one urgent project_reopened row and an event message with what it did, the new state and the note', () => {
  const { db, service, flush } = setup();
  const result = tell(service, [{ conversationId: MAKER, roles: ['implemented'] }, { conversationId: CHECKER, roles: ['verified'] }]);
  assert.deepEqual(result.map((entry) => entry.to), [MAKER, CHECKER]);
  assert.deepEqual(rows(db).map((row) => [row.subscription_id, row.watcher_conversation_id, row.urgent, row.relay_id]), [
    ['outbox:reopen:slc_a:5', MAKER, 1, HOME],
    ['outbox:reopen:slc_a:5', CHECKER, 1, HOME],
  ]);
  flush();
  const text = (id) => db.prepare(`SELECT m.text FROM messages m WHERE m.conversation_id = ? AND m.kind = ?`).get(id, RELAY_EVENT_MESSAGE_KIND)?.text || '';
  assert.match(text(MAKER), /project_reopened: the owner reopened slice "parser" \(slc_a\) of project "quince" \(prj_fixture\), which this session implemented; the slice is implemented again \(version 5\) and waits for a checker\. The owner's note: "the import drops a row"/);
  assert.match(text(CHECKER), /which this session booked verified;/);
  assert.deepEqual(parseRelayEventMessageText(text(MAKER)).types, [RELAY_EVENT_PROJECT_REOPENED_TYPE]);
});

test('a compacted session is told in its successor; an archived, deleted or unknown one is skipped; two records of one session tell it once', () => {
  const { db, service } = setup();
  db.prepare(`UPDATE conversations SET archived = 1, compacted_into = ? WHERE id = ?`).run(SUCCESSOR, MAKER);
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(CHECKER);
  const result = tell(service, [{ conversationId: MAKER, roles: ['implemented'] }, { conversationId: SUCCESSOR, roles: ['proposed'] }, { conversationId: CHECKER, roles: ['verified'] }, { conversationId: 'conv-fixture-missing' }]);
  assert.deepEqual(result.map((entry) => [entry.to, entry.same === true]), [[SUCCESSOR, false], [null, true], [null, false], [null, false]]);
  db.prepare(`UPDATE conversations SET archived = 0, status = 'deleted' WHERE id = ?`).run(CHECKER);
  assert.deepEqual(tell(service, [{ conversationId: CHECKER }], 6).map((entry) => entry.to), [null]);
  assert.deepEqual(rows(db).map((row) => row.watcher_conversation_id), [SUCCESSOR]);
});

test('the line: in progress says the work is not done; no note, no note sentence; hostile keys and notes stay one plain line', () => {
  const back = formatRelayEventLine({ type: RELAY_EVENT_PROJECT_REOPENED_TYPE, detail: { ...detail, state: 'in_progress', ownerNote: '', roles: ['implemented', 'proposed'] } });
  assert.match(back, /which this session implemented and asked the owner to verify; the slice is in progress again \(version 5\): its work is not done\.$/);
  assert.equal(back.includes('waits for a checker'), false);
  assert.equal(back.includes('note'), false);
  const hostile = formatRelayEventLine({
    type: RELAY_EVENT_PROJECT_REOPENED_TYPE,
    detail: { ...detail, sliceKey: 'evil‮\nkey', sliceId: 'slc_(x)', ownerNote: `first\nsecond​ ${'n'.repeat(400)}`, roles: ['admin'] },
  });
  assert.equal(hostile.includes('\n'), false);
  assert.doesNotMatch(hostile, /[‮​]/u);
  assert.ok(hostile.includes('(slc_x)'));
  assert.equal(hostile.includes('which this session'), false, 'an unknown role says nothing');
  assert.equal(hostile.includes('n'.repeat(250)), false, 'clipped');
});
