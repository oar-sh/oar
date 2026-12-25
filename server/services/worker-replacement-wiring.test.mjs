import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';

import { createWorkerReplacementWiring } from './worker-replacement-wiring.mjs';

// The wiring over fakes. The shutdown flag is the runtime's let: it throws if
// read while the wiring is made; afterwards it is read at each call.
function harness({ shutdown = false } = {}) {
  let made = false;
  const state = { shutdown };
  const wakes = [];
  const upserts = [];
  const workers = new Map();
  const deps = {
    db: { transaction: (fn) => fn },
    stmts: {
      listProcessingRowsForOwner: { all: () => [] },
      listArchivedRuntimeSessionIds: { all: () => [] },
    },
    io: { emit: () => {} },
    BUILD_ID: 'build-test',
    sessionWorkerRegistry: {
      getWorker: (sid) => workers.get(sid) || null,
      listWorkers: () => [...workers.values()],
      upsertWorker: (worker) => {
        upserts.push(worker);
        workers.set(worker.sdkSessionId, worker);
        return worker;
      },
    },
    sessionWorkerSupervisor: {
      getLifecycleState: (sid) => (sid === 'beating' ? { lastHeartbeatAt: 1, awaitingHeartbeat: false } : null),
      isKillBlocked: () => false,
    },
    sessionWorkerProcessInspector: { findProcessForSessionAsync: async () => null },
    readWorkerProcessIdentity: async () => null,
    isProcessAlive: () => false,
    claudeBillingSwitchService: { billingState: () => null },
    failCopilotRowsWithoutLaunch: () => false,
    queueCounts: () => ({ pendingCount: 0 }),
    wakeSessionWorkerQueue: (reason) => wakes.push(reason),
    runtimeLogPrefix: () => '',
  };
  Object.defineProperty(deps, 'runtimeShutdownStarted', {
    get() {
      if (!made) throw new Error('runtimeShutdownStarted read while the wiring was made');
      return state.shutdown;
    },
  });
  const wiring = createWorkerReplacementWiring(deps);
  made = true;
  return { wiring, state, wakes, upserts };
}

test('hands back the fence, the swap service, the heartbeat check, the recycle, the hello and the archived sweep', () => {
  const { wiring } = harness();
  assert.deepEqual(Object.keys(wiring).sort(), [
    'claudeBillingSwapService',
    'idleWorkerStopService',
    'noteSessionWorkerHello',
    'sessionWorkerHasHeartbeated',
    'sweepArchivedSessionWorkersAtStart',
    'workerRecycleService',
    'workerReplacementFence',
  ]);
});

test('a lifted fence wakes the queue; a release that lifts nothing does not', () => {
  const { wiring, wakes } = harness();
  assert.equal(wiring.workerReplacementFence.release('session-1', 101), false);
  assert.deepEqual(wakes, []);
  wiring.workerReplacementFence.hold('session-1', 101);
  assert.equal(wiring.workerReplacementFence.isHeld('session-1', 101), true);
  assert.equal(wiring.workerReplacementFence.release('session-1', 101), true);
  assert.deepEqual(wakes, ['replacement-fence-lifted']);
});

test('a heartbeat counts from the supervisor\'s lifecycle', () => {
  const { wiring } = harness();
  assert.equal(wiring.sessionWorkerHasHeartbeated('beating'), true);
  assert.equal(wiring.sessionWorkerHasHeartbeated('silent'), false);
});

test('a hello registers the worker with its kind and build id, and the shutdown flag is read at the call', () => {
  const { wiring, state, upserts } = harness();
  wiring.noteSessionWorkerHello({ sessionId: 'session-1', pid: 4242, kind: 'claude', buildId: 'build-old' });
  assert.equal(upserts.at(-1).pid, 4242);
  assert.equal(upserts.at(-1).kind, 'claude');
  assert.equal(upserts.at(-1).buildId, 'build-old');
  const before = upserts.length;
  state.shutdown = true;
  wiring.noteSessionWorkerHello({ sessionId: 'session-2', pid: 4343 });
  assert.equal(upserts.length, before, 'nothing registered once the shutdown began');
});

test('the archived sweep does nothing once the shutdown began', async () => {
  const { wiring, state } = harness();
  state.shutdown = true;
  assert.equal(await wiring.sweepArchivedSessionWorkersAtStart(), null);
});

// The idle stop as the relay wires it, over a real schema: the queued-row and
// open-card checks read the database, and a stop that went through lifts its
// killed marker.
function idleStopHarness() {
  const db = new Database(':memory:');
  applySchema(db);
  const AT = '2026-12-24T08:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, status, created_at, updated_at) VALUES ('conv-idle', 'Idle', 'active', ?, ?)`).run(AT, AT);
  const calls = [];
  const worker = { sdkSessionId: 'sid-idle', workerId: 'w-idle', pid: 4242, status: 'ready' };
  const deps = {
    db,
    stmts: {
      listProcessingRowsForOwner: { all: () => [] },
      listArchivedRuntimeSessionIds: { all: () => [] },
      getRuntimeSessionBySdkSessionId: { get: (sid) => (sid === 'sid-idle' ? { conversation_id: 'conv-idle' } : null) },
      getOwnerLastActivityAt: { get: () => null },
    },
    io: { emit: () => {} },
    BUILD_ID: 'build-test',
    sessionWorkerRegistry: {
      getWorker: (sid) => (sid === 'sid-idle' ? worker : null),
      listWorkers: () => [worker],
      upsertWorker: (entry) => entry,
      removeWorker: (sid) => calls.push(['removeWorker', sid]),
    },
    sessionWorkerSupervisor: {
      getLifecycleState: () => null,
      isKillBlocked: () => false,
      findIdleWorkers: () => [{ sdkSessionId: 'sid-idle', pid: 4242, idleForMs: 3 * 60 * 60_000, worker }],
      markKilled: (sid) => calls.push(['markKilled', sid]),
      cancelPendingStart: async () => {},
      resetHealth: () => {},
      clearRestartSchedule: (sid, options) => calls.push(['clearRestartSchedule', sid, options]),
    },
    sessionWorkerProcessInspector: { findProcessForSessionAsync: async () => null },
    readWorkerProcessIdentity: async () => null,
    isProcessAlive: () => false,
    claudeBillingSwitchService: { billingState: () => null },
    failCopilotRowsWithoutLaunch: () => false,
    queueCounts: () => ({ pendingCount: 0 }),
    wakeSessionWorkerQueue: () => {},
    runtimeLogPrefix: () => '',
    getIdleStopHours: () => 1,
    runtimeShutdownStarted: false,
    sessionActivityTracker: { describe: () => ({ state: 'idle', lastActivityAt: null }) },
    relayEventService: null,
  };
  const { idleWorkerStopService } = createWorkerReplacementWiring(deps);
  const stopsTried = () => calls.filter(([name]) => name === 'markKilled').length;
  return { db, AT, calls, service: idleWorkerStopService, stopsTried };
}

test('the idle stop: a row queued for the session keeps its worker', async (t) => {
  t.mock.method(console, 'log', () => {});
  for (const status of ['pending', 'processing', 'parked']) {
    const h = idleStopHarness();
    h.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-idle', 'conv-idle', 'go on', ?, ?)`).run(status, h.AT);
    assert.deepEqual(await h.service.sweep(), [], `a ${status} row`);
    assert.equal(h.stopsTried(), 0, `a ${status} row: no stop tried`);
  }
});

test('the idle stop: an open card on the session keeps its worker', async (t) => {
  t.mock.method(console, 'log', () => {});
  const h = idleStopHarness();
  h.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-done', 'conv-idle', 'asked', 'done', ?)`).run(h.AT);
  h.db.prepare(`INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, prompt, status, created_at, expires_at) VALUES ('rq-idle', 'q-done', 'conv-idle', 'm-1', 'Which one?', 'pending', ?, '2099-01-01T00:00:00.000Z')`).run(h.AT);
  assert.deepEqual(await h.service.sweep(), []);
  assert.equal(h.stopsTried(), 0);
});

test('the idle stop: an idle session with nothing queued or open is stopped, and the killed marker lifted', async (t) => {
  t.mock.method(console, 'log', () => {});
  const h = idleStopHarness();
  // A finished row and an answered card hold nothing.
  h.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-done', 'conv-idle', 'asked', 'done', ?)`).run(h.AT);
  h.db.prepare(`INSERT INTO relay_questions (id, queue_id, conversation_id, message_id, prompt, status, created_at, expires_at) VALUES ('rq-idle', 'q-done', 'conv-idle', 'm-1', 'Which one?', 'answered', ?, '2099-01-01T00:00:00.000Z')`).run(h.AT);
  assert.deepEqual(await h.service.sweep(), ['sid-idle']);
  assert.equal(h.stopsTried(), 1);
  assert.deepEqual(h.calls.filter(([name]) => name === 'clearRestartSchedule'), [['clearRestartSchedule', 'sid-idle', { resetKilledMarker: true }]]);
});
