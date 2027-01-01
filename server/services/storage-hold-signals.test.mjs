// How the storage hold shows (storage-hold-signals.mjs) and how the relay
// wires it (storage-hold.mjs startWith with signals): the socket event on
// entering and on resume, the Web Push with its 15-minute cap, the relay
// event (and one the database refused, written on resume), the watching
// side of a paired relay's hold, and what of the hold another relay sees.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from '../public/app/i18n-test-helper.mjs';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { HOLD_BELOW_BYTES, RESUME_AT_BYTES, guardedDb } from './storage-health-service.mjs';
import { fakeClock, fakeStatfs, scratchDataDir } from './storage-fault-test-harness.mjs';
import { createStorageHold } from './storage-hold.mjs';
import {
  STORAGE_HOLD_PUSH_GAP_MS,
  STORAGE_HOLD_SOCKET_EVENT,
  createStorageHoldSignals,
  publicStorageHold,
  storageHoldCausePushText,
  storageHoldPullEvent,
  storageHoldPushText,
} from './storage-hold-signals.mjs';
import { storageHoldCauseText } from '../../shared/relay-events.mjs';
import { fmtNumberServer, tServer } from '../i18n.mjs';
import { createPushDispatchService, renderPushNotification, pushText } from './push-dispatch-service.mjs';
import { PUSH_SUBSCRIPTIONS_SCHEMA } from '../migrations/0003-push-subscriptions.mjs';

const HOLD = Object.freeze({ held: true, since: '2026-03-02T10:00:00.000Z', cause: 'low-space', where: null, freeBytes: 12 * 1024 * 1024, volume: '/home/dev/.oar/data' });
const quiet = () => ({ lines: [], log(line) { this.lines.push(String(line)); }, warn(line) { this.lines.push(String(line)); } });

function signalsSetup({ refuseRecord = 0 } = {}) {
  let now = Date.parse('2026-03-02T10:00:00.000Z');
  const emitted = [];
  const pushes = [];
  const recorded = [];
  let refusals = refuseRecord;
  const signals = createStorageHoldSignals({
    emit: (event, payload) => emitted.push({ event, payload }),
    push: { notifyStorageHold: (push) => { pushes.push(push); return Promise.resolve({ outcome: 'dispatched' }); } },
    relayEvents: {
      recordStorageHold: (detail) => {
        if (refusals > 0) {
          refusals -= 1;
          throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
        }
        recorded.push(detail);
        return 1;
      },
    },
    freeBytes: () => 3 * 1024 ** 3,
    clock: () => now,
    logger: quiet(),
  });
  return { signals, emitted, pushes, recorded, advance: (ms) => { now += ms; } };
}

test('entering and leaving the hold: the socket event, one push each, the relay event with its detail', () => {
  const t = signalsSetup();
  t.signals.entered(HOLD);
  assert.deepEqual(t.emitted.map((entry) => entry.event), [STORAGE_HOLD_SOCKET_EVENT]);
  assert.equal(t.emitted[0].payload.held, true);
  assert.equal(t.emitted[0].payload.hold.cause, 'low-space');
  assert.deepEqual(t.recorded, [{ state: 'entered', cause: 'low-space', freeBytes: 12 * 1024 * 1024, since: HOLD.since }]);
  assert.equal(t.pushes.length, 1);
  assert.equal(t.pushes[0].state, 'entered');
  assert.equal(pushText(t.pushes[0].title), tEn('push.storageHold.title'));
  assert.equal(pushText(t.pushes[0].body), tEn('push.storageHold.body', { cause: 'the disk with the database has 12 MB free' }));

  t.advance(STORAGE_HOLD_PUSH_GAP_MS);
  t.signals.resumed({ since: HOLD.since, cause: 'low-space', heldMs: 1000, errors: 0, how: 'check' });
  assert.equal(t.emitted.length, 2);
  assert.deepEqual(t.emitted[1].payload, { held: false, hold: null, resumed: { since: HOLD.since, cause: 'low-space', how: 'check', freeBytes: 3 * 1024 ** 3 } });
  assert.deepEqual(t.recorded[1], { state: 'resumed', cause: 'low-space', freeBytes: 3 * 1024 ** 3, since: HOLD.since });
  assert.deepEqual(t.pushes.map((push) => [push.state, pushText(push.title)]), [['entered', tEn('push.storageHold.title')], ['resumed', tEn('push.storageHold.resumedTitle')]]);
});

const states = (t) => t.pushes.map((push) => push.state);

test('the 15-minute cap counts "on hold" pushes; "resumed" follows its own hold\'s push; socket and relay events always', () => {
  const t = signalsSetup();
  t.signals.entered(HOLD);
  t.advance(60_000);
  t.signals.resumed({ since: HOLD.since, cause: 'low-space', how: 'check' });
  assert.deepEqual(states(t), ['entered', 'resumed'], 'a resume one minute later still pushes');
  t.advance(4 * 60_000);
  t.signals.entered({ ...HOLD, since: '2026-03-02T10:05:00.000Z' });
  assert.deepEqual(states(t), ['entered', 'resumed'], 'a second hold at minute 5 pushes nothing');
  t.advance(60_000);
  t.signals.resumed({ since: '2026-03-02T10:05:00.000Z', cause: 'low-space', how: 'probe' });
  assert.deepEqual(states(t), ['entered', 'resumed'], 'nor does its resume');
  assert.equal(t.emitted.length, 4);
  assert.equal(t.recorded.length, 4);
  t.advance(STORAGE_HOLD_PUSH_GAP_MS - 6 * 60_000 - 1);
  t.signals.entered({ ...HOLD, since: '2026-03-02T10:14:59.999Z' });
  t.signals.resumed({ since: '2026-03-02T10:14:59.999Z', cause: 'low-space', how: 'probe' });
  assert.equal(t.pushes.length, 2, 'one millisecond short of 15 minutes after the last "on hold" push');
  t.advance(1);
  t.signals.entered({ ...HOLD, since: '2026-03-02T10:15:00.000Z' });
  t.advance(60_000);
  t.signals.resumed({ since: '2026-03-02T10:15:00.000Z', cause: 'low-space', how: 'check' });
  assert.deepEqual(states(t), ['entered', 'resumed', 'entered', 'resumed'], 'after 15 minutes a pair again');
});

test('a resume with no known "on hold" push (after a process restart) pushes nothing', () => {
  const t = signalsSetup();
  t.signals.resumed({ since: HOLD.since, cause: 'low-space', how: 'probe' });
  assert.equal(t.pushes.length, 0);
  assert.equal(t.emitted.length, 1, 'the socket event still goes out');
  assert.equal(t.recorded.length, 1, 'and the relay event');
});

test('with a device active on entering and on resume, both pushes still go out (real push service)', async () => {
  const db = new Database(':memory:');
  db.exec(PUSH_SUBSCRIPTIONS_SCHEMA);
  db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, created TEXT, updated TEXT)');
  const sent = [];
  const push = createPushDispatchService({
    db,
    webpush: { sendNotification: async (_subscription, payload) => { sent.push(JSON.parse(payload)); return { statusCode: 201 }; } },
    hasActiveDevice: () => true,
    recordStatusEvent: () => {},
    uuid: () => 'sub-hold-1',
    logger: { warn: () => {} },
  });
  assert.equal(push.upsertSubscription({ deviceId: 'device-1', label: 'device-1', endpoint: 'https://push.example/device-1', keys: { p256dh: 'p256dh-key', auth: 'auth-key' } }).ok, true);
  let now = Date.parse('2026-03-02T10:00:00.000Z');
  const signals = createStorageHoldSignals({ push, clock: () => now, freeBytes: () => null, logger: quiet() });
  signals.entered(HOLD);
  now += 60_000;
  signals.resumed({ since: HOLD.since, cause: 'low-space', how: 'check' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.map((payload) => payload.data?.state), ['entered', 'resumed']);
  assert.deepEqual(sent.map((payload) => payload.title), [tEn('push.storageHold.title'), tEn('push.storageHold.resumedTitle')]);
  db.close();
});

test('an entered event the database refused is written on resume, before the resumed one', () => {
  const t = signalsSetup({ refuseRecord: 1 });
  t.signals.entered({ ...HOLD, cause: 'sqlite-full' });
  assert.equal(t.recorded.length, 0);
  assert.equal(t.emitted.length, 1, 'the socket event needs no write');
  assert.equal(t.pushes.length, 1, 'nor does the push');
  t.signals.resumed({ since: HOLD.since, cause: 'sqlite-full', how: 'probe' });
  assert.deepEqual(t.recorded.map((detail) => detail.state), ['entered', 'resumed']);
  assert.equal(t.recorded[0].cause, 'sqlite-full');
});

test('a failing push, socket or event never throws out of the hold', () => {
  const signals = createStorageHoldSignals({
    emit: () => { throw new Error('socket gone'); },
    push: { notifyStorageHold: () => { throw new Error('push gone'); } },
    relayEvents: { recordStorageHold: () => { throw new Error('events gone'); } },
    logger: quiet(),
  });
  assert.doesNotThrow(() => signals.entered(HOLD));
  assert.doesNotThrow(() => signals.resumed({ since: HOLD.since, cause: 'low-space' }));
});

// The relay's own wiring: createStorageHold().startWith(steps, signals).
function holdSetup({ free = 100 * 1024 ** 3 } = {}) {
  const scratch = scratchDataDir();
  const clock = fakeClock();
  const statfs = fakeStatfs(free);
  const raw = scratch.keep(new Database(path.join(scratch.dir, 'oar.db')));
  raw.pragma('synchronous = OFF');
  applySchema(raw);
  const hold = createStorageHold({
    db: guardedDb(raw),
    dataDir: scratch.dir,
    logger: quiet(),
    clock: clock.now,
    processImpl: new EventEmitter(),
    exit: () => {},
    health: { fsImpl: statfs, timers: clock.timers },
  });
  const emitted = [];
  const recorded = [];
  const pushes = [];
  const signals = {
    emit: (event, payload) => emitted.push({ event, payload }),
    push: { notifyStorageHold: (push) => { pushes.push(push); } },
    relayEvents: { recordStorageHold: (detail) => { recorded.push(detail); } },
  };
  return { hold, clock, statfs, emitted, recorded, pushes, signals, cleanup: () => { hold.stop(); scratch.cleanup(); } };
}

test('the running relay tells the hold on entering and on resume, after the resume steps', () => {
  const t = holdSetup();
  try {
    const order = [];
    t.hold.startWith({ wakeQueue: () => order.push('wakeQueue') }, {
      ...t.signals,
      emit: (event, payload) => { order.push(payload.held ? 'entered' : 'announced'); t.signals.emit(event, payload); },
    });
    t.statfs.set(HOLD_BELOW_BYTES - 1);
    t.clock.advance(60_000);
    assert.equal(t.hold.isHeld(), true);
    assert.deepEqual(t.emitted.map((entry) => [entry.event, entry.payload.held]), [[STORAGE_HOLD_SOCKET_EVENT, true]]);
    assert.equal(t.recorded[0].state, 'entered');
    assert.equal(t.recorded[0].cause, 'low-space');
    t.statfs.set(RESUME_AT_BYTES);
    assert.equal(t.hold.service.checkNow().resumed, true);
    assert.deepEqual(order, ['entered', 'wakeQueue', 'announced'], 'the announcement is the last resume step');
    assert.equal(t.emitted[1].payload.held, false);
    assert.equal(t.emitted[1].payload.resumed.freeBytes, RESUME_AT_BYTES, 'the free space now, from the relay\'s volume');
    assert.deepEqual(t.recorded.map((detail) => detail.state), ['entered', 'resumed']);
    assert.deepEqual(t.pushes.map((push) => push.state), ['entered', 'resumed'], 'the resume within 15 minutes pushes too');
  } finally {
    t.cleanup();
  }
});

test('a hold entered before startWith (the preflight of a held boot) is told when the steps come', () => {
  const t = holdSetup({ free: HOLD_BELOW_BYTES - 1 });
  try {
    t.hold.preflight();
    assert.equal(t.hold.isHeld(), true);
    assert.equal(t.emitted.length, 0);
    t.hold.startWith({}, t.signals);
    assert.deepEqual(t.emitted.map((entry) => entry.payload.held), [true]);
    assert.equal(t.recorded[0].state, 'entered');
  } finally {
    t.cleanup();
  }
});

test('another relay sees held, since, cause and free space, never the folder or the statement', () => {
  assert.deepEqual(publicStorageHold({ ...HOLD, where: 'run INSERT INTO messages …' }), { held: true, since: HOLD.since, cause: 'low-space', freeBytes: 12 * 1024 * 1024 });
  assert.equal(publicStorageHold(null), null);
});

test('a paired relay\'s hold, from the fetch: a change is one event for the mirrors that name storage_hold', () => {
  const mirrors = [
    { remote_subscription_id: 'rsub-hold', events_json: JSON.stringify(['storage_hold']), ended_at: null },
    { remote_subscription_id: 'rsub-both', events_json: JSON.stringify(['turn_end', 'storage_hold']), ended_at: null },
    { remote_subscription_id: 'rsub-default', events_json: JSON.stringify(['question_asked', 'error', 'turn_end']), ended_at: null },
    { remote_subscription_id: 'rsub-ended', events_json: JSON.stringify(['storage_hold']), ended_at: '2026-03-02T09:00:00.000Z' },
  ];
  const now = () => '2026-03-02T10:00:05.000Z';
  const first = storageHoldPullEvent({ previous: undefined, response: { events: [], storageHold: HOLD }, mirrors, now });
  assert.deepEqual(first.seen, publicStorageHold(HOLD));
  assert.equal(first.event.type, 'storage_hold');
  assert.equal(first.event.urgent, true);
  assert.deepEqual(first.event.payload.subscriptionIds, ['rsub-hold', 'rsub-both']);
  assert.deepEqual(first.event.payload.detail, { state: 'entered', cause: 'low-space', freeBytes: 12 * 1024 * 1024, since: HOLD.since });

  const same = storageHoldPullEvent({ previous: first.seen, response: { storageHold: HOLD }, mirrors, now });
  assert.equal(same.event, null, 'the same hold again is no new event');
  const resumed = storageHoldPullEvent({ previous: first.seen, response: { storageHold: null }, mirrors, now });
  assert.equal(resumed.seen, null);
  assert.deepEqual(resumed.event.payload.detail, { state: 'resumed', cause: 'low-space', freeBytes: null, since: HOLD.since });
  assert.equal(storageHoldPullEvent({ previous: null, response: { storageHold: null }, mirrors, now }).event, null);
  // An older relay answers no field: nothing changes, what was seen stays.
  const older = storageHoldPullEvent({ previous: first.seen, response: { events: [] }, mirrors, now });
  assert.deepEqual(older, { seen: first.seen, event: null });
  // Nobody names it: no event, but the state is remembered.
  const nobody = storageHoldPullEvent({ previous: null, response: { storageHold: HOLD }, mirrors: [mirrors[2]], now });
  assert.equal(nobody.event, null);
  assert.ok(nobody.seen);
});

test('the push renders its own title and one tag, so "resumed" replaces "on hold"', () => {
  const prefs = { enabled: true, events: {}, content: {} };
  const entered = renderPushNotification({ type: 'storageHold', title: tEn('push.storageHold.title'), body: 'Relay on hold: x.', data: { state: 'entered' } }, prefs);
  const resumed = renderPushNotification({ type: 'storageHold', title: tEn('push.storageHold.resumedTitle'), body: tEn('push.storageHold.resumedBody'), data: { state: 'resumed' } }, prefs);
  assert.equal(entered.title, tEn('push.storageHold.title'));
  assert.equal(resumed.title, tEn('push.storageHold.resumedTitle'));
  assert.equal(resumed.body, tEn('push.storageHold.resumedBody'), 'a system body, whatever the preview preference');
  assert.equal(entered.tag, resumed.tag);
});

test('the storage-hold push says its cause in the person\'s language (usage.hold.cause.*); English as the relay events say it', () => {
  const MB = 1024 * 1024;
  // English: the relay events' own words, the number as it is.
  for (const [cause, freeBytes] of [['low-space', 12345 * MB], ['low-space', null], ['sqlite-full', null], ['odd-cause', null], ['', null]]) {
    assert.equal(storageHoldCausePushText(cause, freeBytes, 'en'), storageHoldCauseText(cause, freeBytes));
  }
  assert.equal(storageHoldPushText({ state: 'entered', cause: 'low-space', freeBytes: 12345 * MB }).body, tEn('push.storageHold.body', { cause: 'the disk with the database has 12345 MB free' }));
  // ja: the cause words of the locale inside its body.
  const ja = storageHoldPushText({ state: 'entered', cause: 'sqlite-full' }, 'ja');
  const jaCause = tServer('ja', 'usage.hold.cause.sqliteFull', tEn('usage.hold.cause.sqliteFull'));
  assert.notEqual(jaCause, tEn('usage.hold.cause.sqliteFull'));
  assert.equal(ja.body, tServer('ja', 'push.storageHold.body', tEn('push.storageHold.body'), { cause: jaCause }));
  // es: the free megabytes in the locale's number format.
  const es = storageHoldCausePushText('low-space', 12345 * MB, 'es');
  assert.equal(es, tServer('es', 'usage.hold.cause.freeMb', tEn('usage.hold.cause.freeMb'), { free: fmtNumberServer('es', 12345) }));
  assert.ok(es.includes('12.345'), es);
  assert.equal(storageHoldCausePushText('odd-cause', null, 'es'), tServer('es', 'usage.hold.cause.other', tEn('usage.hold.cause.other'), { cause: 'odd-cause' }));
});
