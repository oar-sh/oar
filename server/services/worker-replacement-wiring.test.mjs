import test from 'node:test';
import assert from 'node:assert/strict';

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
