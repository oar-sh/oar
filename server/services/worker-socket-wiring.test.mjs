import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createWorkerSocketWiring } from './worker-socket-wiring.mjs';

// The wiring over fakes; nothing listens (the socket service starts only
// when the runtime calls start()). What the runtime assigns or makes after it
// (the shutdown flag, the queue waker, the waker's start flag, the CLI
// presence) throws if read while it is made; afterwards it is read at each
// call.
const LATE = ['runtimeShutdownStarted', 'queueWaker', 'queueWakeStarted', 'cliPresence'];

function harness() {
  let made = false;
  const late = { runtimeShutdownStarted: false, queueWaker: null, queueWakeStarted: false, cliPresence: { noteWorkerSocketCount: () => {} } };
  const primes = [];
  const deps = {
    stmts: {},
    BUILD_ID: 'build-test',
    httpServer: new EventEmitter(),
    remotePath: '',
    ownerSecretStore: { verifyAgentToken: () => null, verifyOwnerToken: () => false },
    sameConversation: () => false,
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    queueWakeHook: { installed: true },
    touchCli: () => {},
    relayRestartQueue: { isQueued: () => false },
    backgroundTaskStore: { get: () => [] },
    backgroundWorkView: { hasUnreportedWork: () => false, backgroundBlockers: () => [] },
    resolveConversationRecord: () => null,
    sessionWorkerRegistry: { getWorker: () => null },
    sessionWorkerSupervisor: {},
    sessionWorkerProcessInspector: {},
    isProcessAlive: () => false,
    requestSessionWorkerSocketDelivery: async () => null,
    recoverUndeliveredSessionWorkerMessage: () => {},
    handleWorkerSocketClosed: () => {},
    noteSessionWorkerHello: () => {},
    primePendingSessionWorkers: (reason) => primes.push(reason),
    pendingWorkerPrimeTimer: { arm: () => {} },
    wakeSessionWorkerQueue: () => true,
    runtimeLogPrefix: () => '',
  };
  for (const name of LATE) {
    Object.defineProperty(deps, name, {
      get() {
        if (!made) throw new Error(`${name} read while the wiring was made`);
        return late[name];
      },
    });
  }
  const wiring = createWorkerSocketWiring(deps);
  made = true;
  return { wiring, late, primes };
}

test('hands back the detached-worker watch, the worker socket service and the queue waker', () => {
  const { wiring } = harness();
  assert.deepEqual(Object.keys(wiring).sort(), ['detachedWorkerWatch', 'queueWaker', 'sessionWorkerWebSocketService']);
  assert.equal(typeof wiring.detachedWorkerWatch.sweep, 'function');
  assert.equal(typeof wiring.sessionWorkerWebSocketService.start, 'function');
  assert.equal(typeof wiring.queueWaker.wake, 'function');
});

test('the queue waker wakes only once the runtime says it started, and not after the shutdown began', () => {
  const { wiring, late } = harness();
  assert.equal(wiring.queueWaker.wake('test'), false);
  late.queueWakeStarted = true;
  late.runtimeShutdownStarted = true;
  assert.equal(wiring.queueWaker.wake('test'), false);
});
