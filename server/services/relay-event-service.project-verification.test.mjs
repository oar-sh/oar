import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import {
  PROJECT_VERIFICATION_NOTE_CHARS,
  RELAY_EVENT_MESSAGE_KIND,
  RELAY_EVENT_PROJECT_VERIFICATION_TYPE,
  formatRelayEventLine,
  parseRelayEventMessageText,
} from '../../shared/relay-events.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// The owner's answer to a verification, told to the session that asked for
// it (recordProjectVerification): one urgent project_verification row,
// followed along compactions, none for an archived or deleted session.

const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const ASKER = 'conv-fixture-asker';
const SUCCESSOR = 'conv-fixture-asker-2';
const OTHER = 'conv-fixture-other';
const HOME = 'relay-fixture-home';

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const id of [ASKER, SUCCESSOR, OTHER]) {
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
  verificationId: 'vrf_fixture1',
  sliceId: 'slc_a',
  sliceKey: 'parser',
  projectId: 'prj_fixture',
  projectKey: 'quince',
  decision: 'reject',
  state: 'in_progress',
  version: 4,
  ownerNote: 'the docs are missing',
};

function tell(service, conversationId = ASKER, verificationId = 'vrf_fixture1', extra = {}) {
  return service.recordProjectVerification({ conversationId, verificationId, relay: { id: HOME, name: 'home-test' }, detail: { ...detail, ...extra } });
}

const rows = (db) => db.prepare(`SELECT * FROM relay_events WHERE type = ? ORDER BY id`).all(RELAY_EVENT_PROJECT_VERIFICATION_TYPE);

test('the asking session gets one urgent project_verification row and an event message with the decision line', () => {
  const { db, service, flush } = setup();
  assert.equal(tell(service), ASKER);
  const [row] = rows(db);
  assert.deepEqual([row.subscription_id, row.watcher_conversation_id, row.urgent, row.relay_id], ['outbox:verification:vrf_fixture1', ASKER, 1, HOME]);
  flush();
  const message = db.prepare(`SELECT m.text, q.status FROM messages m JOIN queue q ON q.id = m.id WHERE m.conversation_id = ? AND m.kind = ?`).get(ASKER, RELAY_EVENT_MESSAGE_KIND);
  assert.equal(message.status, 'pending');
  assert.match(message.text, /project_verification: the owner rejected the verification vrf_fixture1 this session asked for on slice "parser" \(slc_a\) of project "quince" \(prj_fixture\); the slice is now in_progress \(version 4\)\. The owner's note: "the docs are missing"/);
  assert.deepEqual(parseRelayEventMessageText(message.text).types, [RELAY_EVENT_PROJECT_VERIFICATION_TYPE]);
  // The row stays owed when the session's last subscription ends.
  assert.ok(rows(db)[0].delivered_at, 'delivered');
});

test('a compacted asker is told in its successor; an archived, deleted or unknown one is not told', () => {
  const { db, service } = setup();
  db.prepare(`UPDATE conversations SET archived = 1, compacted_into = ? WHERE id = ?`).run(SUCCESSOR, ASKER);
  assert.equal(tell(service), SUCCESSOR);
  db.prepare(`UPDATE conversations SET archived = 1 WHERE id = ?`).run(OTHER);
  assert.equal(tell(service, OTHER, 'vrf_fixture2'), null);
  db.prepare(`UPDATE conversations SET archived = 0, status = 'deleted' WHERE id = ?`).run(OTHER);
  assert.equal(tell(service, OTHER, 'vrf_fixture3'), null);
  assert.equal(tell(service, 'conv-fixture-missing', 'vrf_fixture4'), null);
  assert.deepEqual(rows(db).map((row) => row.watcher_conversation_id), [SUCCESSOR]);
});

test('the line: verified without a note; the owner\'s note is one line, clipped; ids lose their brackets', () => {
  const verified = formatRelayEventLine({ type: RELAY_EVENT_PROJECT_VERIFICATION_TYPE, detail: { ...detail, decision: 'verify', state: 'verified', ownerNote: '' } });
  assert.match(verified, /the owner verified the verification vrf_fixture1 .* the slice is now verified \(version 4\)\.$/);
  assert.equal(verified.includes('note'), false);
  const long = formatRelayEventLine({ type: RELAY_EVENT_PROJECT_VERIFICATION_TYPE, detail: { ...detail, ownerNote: `first\nsecond ${'n'.repeat(400)}`, verificationId: 'vrf_(x)' } });
  assert.equal(long.includes('\n'), false);
  assert.equal(long.includes('n'.repeat(PROJECT_VERIFICATION_NOTE_CHARS)), false, 'clipped');
  assert.ok(long.includes('n'.repeat(PROJECT_VERIFICATION_NOTE_CHARS - 20)));
  assert.ok(long.includes('verification vrf_x '));
});

test('the owner\'s verify by hand: the line says what the session did, the check the owner went past, and the note', () => {
  const { db, service, flush } = setup();
  tell(service, ASKER, 'owner:slc_a:5:fixture', { decision: 'verify', byHand: true, state: 'verified', version: 5, roles: ['implemented', 'claimed', 'toString'], overridden: 'missing', ownerNote: 'looked at it' });
  flush();
  const message = db.prepare(`SELECT m.text FROM messages m WHERE m.conversation_id = ? AND m.kind = ?`).get(ASKER, RELAY_EVENT_MESSAGE_KIND);
  assert.match(message.text, /project_verification: the owner marked slice "parser" \(slc_a\) of project "quince" \(prj_fixture\) verified by hand \(this session implemented it and held its claim\); the slice is now verified \(version 5\)\. The commit check answered missing; the owner verified it anyway\. The owner's note: "looked at it"/);
});
