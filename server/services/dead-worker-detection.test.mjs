import test from 'node:test';
import assert from 'node:assert/strict';

import { createDeadWorkerDetection } from './dead-worker-detection.mjs';

// The detection over fakes. What the runtime assigns or makes after it (the
// shutdown flag, the activity tracker, the event service, the detached-worker
// watch, the worker socket service) throws if read while it is made;
// afterwards it is read at each call.
const LATE = ['runtimeShutdownStarted', 'sessionActivityTracker', 'relayEventService', 'detachedWorkerWatch', 'sessionWorkerWebSocketService'];

function harness({ processingRows = [], liveSocket = false, staleTurnRecovery = null, requeued = [] } = {}) {
  let made = false;
  const late = {
    runtimeShutdownStarted: false,
    sessionActivityTracker: { noteWorkerDied: () => {} },
    relayEventService: { noteError: () => {} },
    detachedWorkerWatch: { noteSocketEnded: () => {} },
    sessionWorkerWebSocketService: { hasLiveWorkerSocket: () => liveSocket },
  };
  const wakes = [];
  const marked = [];
  const deps = {
    db: { transaction: (fn) => fn },
    stmts: {
      listProcessingRowsForOwner: { all: () => processingRows },
      listRunningBackgroundSubagentRunsForSession: { all: () => [] },
      listProcessingOwnerSessionIds: { all: () => [] },
      recoverProcessingRowKeepOwner: { run: (_at, id) => requeued.push(id) },
    },
    io: { emit: () => {} },
    MAX_REQUEUE_RETRIES: 3,
    sessionWorkerRegistry: { getWorker: () => null, clearSteering: () => {} },
    sessionWorkerSupervisor: { markError: (sid, reason) => marked.push([sid, reason]) },
    sessionWorkerProcessInspector: { findProcessForSessionAsync: async () => null },
    isProcessAlive: () => false,
    resolveConversationRecord: () => null,
    staleTurnRecovery: staleTurnRecovery || { failIfArchived: () => false, failIfStopRequested: () => false },
    failRecoveredRowTerminally: () => {},
    failConsumedRowTerminally: () => {},
    announceCancelledQuestions: () => {},
    noteRestartTurnOutcome: () => {},
    addMsIso: () => '2026-11-16T12:00:02.000Z',
    wakeSessionWorkerQueue: (reason) => wakes.push(reason),
    runtimeLogPrefix: () => '',
  };
  for (const name of LATE) {
    Object.defineProperty(deps, name, {
      get() {
        if (!made) throw new Error(`${name} read while the detection was made`);
        return late[name];
      },
    });
  }
  const detection = createDeadWorkerDetection(deps);
  made = true;
  return { detection, late, wakes, marked };
}

test('hands back the probe, the recovery, the close handler and the sweep', () => {
  const { detection } = harness();
  assert.deepEqual(Object.keys(detection).sort(), [
    'handleWorkerSocketClosed',
    'isWorkerSessionProcessAlive',
    'recoverDeadWorkerProcessingRows',
    'sweepDeadWorkerProcessingRows',
  ]);
});

test('the probe asks the worker socket service of the moment', async () => {
  assert.equal(await harness({ liveSocket: true }).detection.isWorkerSessionProcessAlive('session-1'), true);
  assert.equal(await harness({ liveSocket: false }).detection.isWorkerSessionProcessAlive('session-1'), false);
});

test('a dead worker with no turn recovers nothing and wakes nothing', () => {
  const { detection, wakes, marked } = harness();
  assert.equal(detection.recoverDeadWorkerProcessingRows('session-1', 'sweep'), 0);
  assert.deepEqual(wakes, []);
  assert.deepEqual(marked, []);
});

test('the sweep reads the shutdown flag at each call', async () => {
  const { detection, late } = harness();
  assert.equal(await detection.sweepDeadWorkerProcessingRows(), 0);
  late.runtimeShutdownStarted = true;
  assert.equal(await detection.sweepDeadWorkerProcessingRows(), 0);
  // Shutting down: a closed socket is not followed up.
  assert.equal(detection.handleWorkerSocketClosed({ sessionId: 'session-1' }), undefined);
});

test('a dead worker\'s turn is run again only while no tool had started; the started-turn rule fails the other', () => {
  const ruled = [];
  const requeued = [];
  const rows = [
    { id: 'row-model-only', conversation_id: 'conv-1', kind: '', retry_count: 0, consumed_at: null },
    { id: 'row-tool-ran', conversation_id: 'conv-1', kind: '', retry_count: 0, consumed_at: null, tool_started_at: '2026-11-16T12:00:00.000Z' },
  ];
  const { detection } = harness({
    processingRows: rows,
    requeued,
    staleTurnRecovery: {
      failIfArchived: () => false,
      failIfStopRequested: () => false,
      failIfToolStarted: (row, reason) => {
        if (!row.tool_started_at) return false;
        ruled.push([row.id, reason]);
        return true;
      },
    },
  });
  assert.equal(detection.recoverDeadWorkerProcessingRows('session-1', 'sweep'), 1);
  assert.deepEqual(requeued, ['row-model-only']);
  assert.deepEqual(ruled, [['row-tool-ran', 'worker-died-sweep']]);
});
