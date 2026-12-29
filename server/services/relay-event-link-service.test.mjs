import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { RELAY_EVENT_LIMITS, RELAY_EVENT_MESSAGE_KIND } from '../../shared/relay-events.mjs';
import { RemoteRelayError } from './remote-relay-client.mjs';
import { RELAY_EVENT_REMOTE_PULL_PATH, createRelayEventLinkService } from './relay-event-link-service.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// The watching relay's link: fetching on a timer, a gap and its one replayed
// row, an older relay, the removal of the pairing. Relay B is its event
// service, reached through a fake client.

const T0 = Date.parse('2026-03-02T10:00:00.000Z');
const A_ID = 'relay-fixture-a';
const B_ON_A = 'rr_fixture_b';
const ENTRY = Object.freeze({ id: B_ON_A, name: 'linux-test', url: 'https://relay-b.example.test', tokenMode: 'own' });
const WATCHER = 'conv-fixture-watcher';
const BUILDER = 'conv-fixture-builder';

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
    pending: () => timers.filter((timer) => !timer.done).map((timer) => timer.at - clock),
    async advance(ms) {
      const until = clock + ms;
      for (;;) {
        const next = timers.filter((timer) => !timer.done && timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        clock = Math.max(clock, next.at);
        next.done = true;
        next.fn();
        // Let the fetch the timer started finish.
        for (let spin = 0; spin < 20; spin += 1) await new Promise((resolve) => setImmediate(resolve));
      }
      clock = until;
    },
  };
}

function eventRelay(conversations, clock, { isHeld = () => false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const iso = new Date(T0 - 60_000).toISOString();
  for (const [id, title] of conversations) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, title, iso, iso);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const service = createRelayEventService({
    db, stmts, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, isHeld, logger: { log() {}, warn() {} },
  });
  return { db, service };
}

function setup({ aHeld = () => false, bHold = () => undefined } = {}) {
  const clock = createClock();
  const a = eventRelay([[WATCHER, 'relay assistant']], clock, { isHeld: aHeld });
  const b = eventRelay([[BUILDER, 'Orbit camera']], clock);
  const state = { offline: false, missing: false, calls: 0, bodies: [], extra: {}, entries: new Map([[B_ON_A, ENTRY]]) };
  const client = {
    async request(relay, method, path, { body } = {}) {
      state.calls += 1;
      state.bodies.push(body);
      if (state.offline) throw new RemoteRelayError(CODES.offline, `Relay "${relay.name}" is not reachable (ECONNREFUSED)`);
      if (state.missing) throw new RemoteRelayError(CODES.notFound, `Relay "${relay.name}": not found`, { status: 404 });
      assert.equal(path, RELAY_EVENT_REMOTE_PULL_PATH);
      // B's storage hold as its fetch route answers it (undefined: an older relay, no field).
      const hold = bHold();
      return { ok: true, ...(hold === undefined ? {} : { storageHold: hold }), ...b.service.pullServed({ subscriberRelayId: A_ID, ...body }), ...state.extra };
    },
  };
  const noted = [];
  const link = createRelayEventLinkService({
    relayEvents: a.service,
    registry: { get: (id) => state.entries.get(id) || null, noteStorageHold: (id, hold) => noted.push([id, hold]) },
    client,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger: { log() {}, warn() {} },
  });
  function subscribe(options = { sessionIds: [BUILDER] }) {
    const remote = b.service.subscribeServed({ subscriberRelayId: A_ID, watcherId: WATCHER, ...options });
    return a.service.addMirror({ watcherConversationId: WATCHER, relayId: B_ON_A, relayName: 'linux-test', remote });
  }
  return { a, b, clock, state, link, subscribe, noted };
}

// A worker took the watcher's event rows: later events start a row of their own.
function settleEventRows(db) {
  db.prepare(`UPDATE queue SET status = 'done' WHERE id IN (SELECT id FROM messages WHERE kind = ?)`).run(RELAY_EVENT_MESSAGE_KIND);
}

function eventTexts(db) {
  return db.prepare(`SELECT text FROM messages WHERE conversation_id = ? AND kind = ? ORDER BY timestamp ASC`).all(WATCHER, RELAY_EVENT_MESSAGE_KIND).map((row) => row.text);
}

test('fetches every few seconds while subscriptions exist, and stops when none are left', async () => {
  const { a, b, clock, state, link, subscribe } = setup();
  link.start();
  assert.equal(state.calls, 0, 'nothing to fetch without subscriptions');
  const mirror = subscribe();
  await link.fetchNow(B_ON_A);
  assert.deepEqual(clock.pending(), [RELAY_EVENT_LIMITS.remotePollMs]);
  b.service.noteTurnEnd({ conversationId: BUILDER, replyText: 'rendered' });
  await clock.advance(RELAY_EVENT_LIMITS.remotePollMs);
  await clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  assert.match(eventTexts(a.db)[0], /linux-test · session "Orbit camera" \(conv-fixture-builder\): turn_end \(done\) "rendered"/);
  a.service.unsubscribe({ watcherConversationId: WATCHER, subscriptionId: mirror.id });
  await link.fetchNow(B_ON_A);
  assert.equal(b.service.listActive().length, 0);
  assert.equal(link.isPolling(B_ON_A), false);
  link.stop();
});

test('on storage hold the watching relay pulls and acks nothing; after it the events come, once', async () => {
  let held = false;
  const { a, b, clock, state, link, subscribe } = setup({ aHeld: () => held });
  link.start();
  subscribe();
  await link.fetchNow(B_ON_A);
  held = true;
  const callsBefore = state.calls;
  b.service.noteTurnEnd({ conversationId: BUILDER, replyText: 'rendered while held' });
  const answer = await link.fetchNow(B_ON_A);
  assert.equal(answer.held, true);
  assert.equal(state.calls, callsBefore, 'no pull while held');
  held = false;
  await link.fetchNow(B_ON_A);
  await clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const texts = eventTexts(a.db);
  assert.equal(texts.length, 1);
  assert.match(texts[0], /turn_end \(done\) "rendered while held"/);
  link.stop();
});

test('a short outage only delays; a long one ends in one replayed row with link_lost and link_restored', async () => {
  const { a, b, clock, state, link, subscribe } = setup();
  link.start();
  subscribe();
  await link.fetchNow(B_ON_A);
  state.offline = true;
  await clock.advance(20_000);
  b.service.noteTurnEnd({ conversationId: BUILDER, replyText: 'during a blip' });
  state.offline = false;
  await clock.advance(RELAY_EVENT_LIMITS.remotePollMs);
  await clock.advance(RELAY_EVENT_LIMITS.coalesceMs);
  assert.equal(eventTexts(a.db).length, 1);
  assert.doesNotMatch(eventTexts(a.db)[0], /link_lost|Replayed/);
  settleEventRows(a.db);
  // Now B is gone for five minutes; a question and a reply wait there.
  state.offline = true;
  await clock.advance(5 * 60_000);
  assert.equal(a.service.getRemoteLink(B_ON_A).lost_at !== null, true);
  assert.ok(clock.pending().every((delay) => delay <= RELAY_EVENT_LIMITS.remotePollFailingMs), 'fetched less often while failing');
  b.service.noteTurnEnd({ conversationId: BUILDER, replyText: 'while away' });
  b.service.noteQuestion({ id: 'q-fixture-away', conversationId: BUILDER, prompt: 'Ship?', choices: ['Yes'] });
  state.offline = false;
  await clock.advance(RELAY_EVENT_LIMITS.remotePollFailingMs);
  const texts = eventTexts(a.db);
  assert.equal(texts.length, 2);
  const lines = texts[1].split('\n');
  assert.match(lines[1], /linux-test · link_lost: no answer from relay "linux-test" since/);
  assert.match(lines[2], /^Replayed: 2 events/);
  assert.match(lines[3], /question_asked "Ship\?"/);
  assert.match(lines[4], /turn_end \(done\) "while away"/);
  assert.match(lines[5], /link_restored: relay "linux-test" answers again after \d+ min; 2 events it kept meanwhile are listed above$/);
  assert.equal(a.service.getRemoteLink(B_ON_A).lost_at, null);
  link.stop();
});

test('a restart of A after a long stop replays too; the cursor keeps anything from coming twice', async () => {
  const { a, b, clock, link, subscribe } = setup();
  subscribe();
  b.service.noteTurnEnd({ conversationId: BUILDER, replyText: 'before the stop' });
  await link.fetchNow(B_ON_A);
  link.stop();
  await clock.advance(10 * 60_000);
  settleEventRows(a.db);
  b.service.noteTurnEnd({ conversationId: BUILDER, replyText: 'while A was down' });
  const again = createRelayEventLinkService({
    relayEvents: a.service,
    registry: { get: () => ENTRY },
    client: { request: async (relay, method, path, { body }) => ({ ok: true, ...b.service.pullServed({ subscriberRelayId: A_ID, ...body }) }) },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    logger: { log() {}, warn() {} },
  });
  again.start();
  await clock.advance(0);
  const texts = eventTexts(a.db);
  assert.equal(texts.length, 2);
  assert.match(texts[0], /"before the stop"/);
  assert.match(texts[1], /link_lost[\s\S]*"while A was down"[\s\S]*link_restored/);
  assert.doesNotMatch(texts[1], /before the stop/);
  again.stop();
});

test('an older paired relay without the routes leaves the link failing with a clear error', async () => {
  const { a, state, link, subscribe } = setup();
  subscribe();
  state.missing = true;
  const result = await link.fetchNow(B_ON_A);
  assert.equal(result.ok, false);
  assert.equal(result.unsupported, true);
  assert.match(a.service.getRemoteLink(B_ON_A).last_error, /runs an OAR version without event subscriptions across relays/);
});

test('removing the pairing tells the relay its subscriptions ended, then ends them here', async () => {
  const { a, b, state, link, subscribe } = setup();
  subscribe();
  state.entries.delete(B_ON_A);
  await link.noteRelayRemoved(ENTRY);
  assert.equal(b.service.listActive().length, 0);
  assert.equal(a.service.listSubscriptions({ watcherConversationId: WATCHER })[0].endReason, 'pairing-removed');
  assert.deepEqual(a.service.remoteRelaysToPoll(), []);
});

test('a pairing removed without the hook ends the mirrors at the next fetch', async () => {
  const { a, state, link, subscribe } = setup();
  subscribe();
  state.entries.delete(B_ON_A);
  const result = await link.fetchNow(B_ON_A);
  assert.equal(result.removed, true);
  assert.equal(a.service.listSubscriptions({ watcherConversationId: WATCHER })[0].endReason, 'pairing-removed');
});

test('a paired relay\'s storage hold reaches the watcher that names storage_hold with the next fetch, and its resume too', async () => {
  const hold = { current: null };
  const { a, clock, link, subscribe, noted } = setup({ bHold: () => hold.current });
  subscribe({ events: ['storage_hold'] });
  link.start();
  await clock.advance(RELAY_EVENT_LIMITS.remotePollMs);
  assert.equal(eventTexts(a.db).length, 0, 'not held: nothing');
  hold.current = { held: true, since: '2026-03-02T10:00:30.000Z', cause: 'sqlite-full', freeBytes: 0 };
  await clock.advance(RELAY_EVENT_LIMITS.remotePollMs);
  let texts = eventTexts(a.db);
  assert.equal(texts.length, 1, 'urgent: no 30 s wait');
  assert.match(texts[0], /linux-test · storage_hold: relay "linux-test" is on hold since 2026-03-02 10:00 UTC: database writes fail \(SQLITE_FULL\)/);
  assert.deepEqual(noted.at(-1), [B_ON_A, { held: true, since: '2026-03-02T10:00:30.000Z', cause: 'sqlite-full', freeBytes: 0 }]);
  await clock.advance(RELAY_EVENT_LIMITS.remotePollMs * 3);
  assert.equal(eventTexts(a.db).length, 1, 'the same hold is told once');
  settleEventRows(a.db);
  hold.current = null;
  await clock.advance(RELAY_EVENT_LIMITS.remotePollMs);
  texts = eventTexts(a.db);
  assert.equal(texts.length, 2);
  assert.match(texts[1], /storage_hold: relay "linux-test" resumed/);
  assert.deepEqual(noted.at(-1), [B_ON_A, null]);
  link.stop();
});

test('a watcher whose subscription there does not name storage_hold hears nothing of the hold', async () => {
  const { a, clock, link, subscribe } = setup({ bHold: () => ({ held: true, since: '2026-03-02T10:00:30.000Z', cause: 'low-space', freeBytes: 1 }) });
  subscribe();
  link.start();
  await clock.advance(RELAY_EVENT_LIMITS.remotePollMs * 2);
  assert.equal(eventTexts(a.db).length, 0);
  link.stop();
});

// A rider: fields of its own on a fetch's first request, and the answer back.
function riderOf(fields) {
  const seen = { asked: [], done: [] };
  return {
    seen,
    rider: {
      body: (relayId) => { seen.asked.push(relayId); return fields.shift() || null; },
      done: (relayId, response) => seen.done.push([relayId, response && response.projectActivity ? response.projectActivity : response]),
    },
  };
}

test('a rider\'s fields go with the fetch that runs anyway, and the answer comes back to it', async () => {
  const { link, state, subscribe } = setup();
  subscribe();
  const { rider, seen } = riderOf([{ projectActivity: [{ sessionId: 'conv-fixture-x', state: 'working' }] }]);
  link.setRider(rider);
  state.extra = { projectActivity: { accepted: 1, refused: [] } };
  const result = await link.fetchNow(B_ON_A);
  assert.equal(result.ok, true);
  assert.deepEqual(state.bodies[0].projectActivity, [{ sessionId: 'conv-fixture-x', state: 'working' }]);
  assert.equal(state.bodies[0].subscriptions.length, 1, 'the fetch itself is as before');
  assert.deepEqual(seen.done, [[B_ON_A, { accepted: 1, refused: [] }]]);
  // Nothing to ride: the body is the plain one.
  await link.fetchNow(B_ON_A);
  assert.equal('projectActivity' in state.bodies.at(-1), false);
  assert.equal(seen.done.length, 1);
});

test('with a rider\'s fields a relay is asked even without a subscription there: nothing acknowledged, no link health written', async () => {
  const { a, link, state } = setup();
  const { rider, seen } = riderOf([{ projectActivity: [{ sessionId: 'conv-fixture-x', state: 'idle' }] }]);
  link.setRider(rider);
  state.extra = { projectActivity: { accepted: 1, refused: [] } };
  assert.deepEqual(await link.fetchNow(B_ON_A), { ok: true, idle: true });
  assert.equal(state.calls, 1);
  assert.deepEqual(state.bodies[0], { after: 0, subscriptions: [], ended: [], projectActivity: [{ sessionId: 'conv-fixture-x', state: 'idle' }] });
  assert.deepEqual(seen.done, [[B_ON_A, { accepted: 1, refused: [] }]]);
  assert.equal(a.service.getRemoteLink(B_ON_A).last_ok_at || null, null);
  // No fields, no subscription: no request at all.
  assert.deepEqual(await link.fetchNow(B_ON_A), { ok: true, idle: true });
  assert.equal(state.calls, 1);
  assert.equal(link.isPolling(B_ON_A), false, 'and no timer keeps fetching');
});

test('a fetch that fails tells the rider so: with a subscription and without', async () => {
  const withSub = setup();
  withSub.subscribe();
  let ridden = riderOf([{ projectActivity: [] }]);
  withSub.link.setRider(ridden.rider);
  withSub.state.offline = true;
  assert.equal((await withSub.link.fetchNow(B_ON_A)).ok, false);
  assert.deepEqual(ridden.seen.done, [[B_ON_A, null]]);

  const without = setup();
  ridden = riderOf([{ projectActivity: [] }]);
  without.link.setRider(ridden.rider);
  without.state.offline = true;
  assert.deepEqual(await without.link.fetchNow(B_ON_A), { ok: true, idle: true });
  assert.deepEqual(ridden.seen.done, [[B_ON_A, null]]);
  assert.equal(without.a.service.getRemoteLink(B_ON_A).first_fail_at || null, null, 'not a failure of the event link');
});

test('a rider that throws does not stop the fetch', async () => {
  const { link, state, subscribe } = setup();
  subscribe();
  link.setRider({ body() { throw new Error('rider broke'); }, done() { throw new Error('rider broke'); } });
  assert.equal((await link.fetchNow(B_ON_A)).ok, true);
  assert.equal(state.calls, 1);
});
