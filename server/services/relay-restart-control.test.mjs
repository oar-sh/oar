import test from 'node:test';
import assert from 'node:assert/strict';

import { createRelayRestartControl, relayRestartActionText } from './relay-restart-control.mjs';
import { createPendingWorkerPriming } from './pending-worker-priming.mjs';
import { configureSessionWorkerStop, isRelayStoppingWorkers, setRelayStoppingWorkers } from './session-worker-stop-service.mjs';
import { tServer } from '../i18n.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// The control over fakes: the statements, the relay events, the worker
// socket and a shutdown that only flags itself, as the runtime's does first.
// `workers`: the sessions with a worker socket; a stop_worker closes one,
// unless `hangs`.
function harness({ pendingCount = 0, processingCount = 0, storedMaxWait = null, workers = [], hangs = false } = {}) {
  const calls = [];
  const open = new Set(workers);
  const settings = new Map();
  if (storedMaxWait !== null) settings.set('relay_restart_max_wait_minutes', storedMaxWait);
  const stmts = {
    countStatus: {
      all: () => [
        { status: 'pending', cnt: pendingCount },
        { status: 'processing', cnt: processingCount },
      ],
    },
    upsertAppSetting: { run: (key, value) => { settings.set(key, value); } },
    getRuntimeSessionByConversation: { get: () => undefined },
  };
  const deps = {
    stmts,
    db: null,
    backgroundWorkView: null,
    workerScope: { inUse: () => false },
    backgroundTaskStore: { listRestored: () => [] },
    resolveConversationRecord: () => null,
    hostActivityTitle: (conversationId) => String(conversationId || ''),
    readAppSettingValue: (key) => settings.get(key) ?? null,
    relayEventService: {
      noteRelayExit: (entry) => calls.push(['noteRelayExit', entry.action, entry.reason]),
      noteRestartRequested: () => calls.push(['noteRestartRequested']),
      noteRestartCancelled: () => calls.push(['noteRestartCancelled']),
    },
    sessionWorkerWebSocketService: {
      emitDraining: (reason) => calls.push(['emitDraining', reason]),
      sendControlToAllSessions: (control) => {
        calls.push(['control', control.type]);
        const reached = [...open];
        if (!hangs) setTimeout(() => open.clear(), 20);
        return reached;
      },
      hasWorkerSocket: (sessionId) => open.has(sessionId),
    },
    shutdownRuntime: async (reason, { exitCode }) => {
      deps.runtimeShutdownStarted = true;
      calls.push(['shutdownRuntime', reason, exitCode]);
    },
    runtimeShutdownStarted: false,
    io: { emit: (event, payload) => calls.push(['emit', event, payload.status]) },
    pushDispatchService: { notifyRelayRestart: async () => {} },
    wakeSessionWorkerQueue: (reason) => calls.push(['wakeSessionWorkerQueue', reason]),
    runtimeLogPrefix: () => '',
  };
  const control = createRelayRestartControl(deps);
  return { control, deps, calls, settings };
}

test('queueCounts reads the queue statuses the runtime counts', () => {
  const { control } = harness({ pendingCount: 2, processingCount: 1 });
  assert.deepEqual(control.queueCounts(), { pendingCount: 2, processingCount: 1, parkedCount: 0 });
});

test('the maximum wait defaults, takes a choice and refuses another', () => {
  const { control, settings } = harness();
  assert.equal(control.getRelayRestartMaxWaitMinutes(), 30);
  assert.deepEqual(control.setRelayRestartMaxWaitMinutes(60), { ok: true, maxWaitMinutes: 60 });
  assert.equal(settings.get('relay_restart_max_wait_minutes'), '60');
  assert.equal(control.getRelayRestartMaxWaitMinutes(), 60);
  assert.equal(control.setRelayRestartMaxWaitMinutes(7).ok, false);
  assert.equal(control.relayShutdownStatePayload().maxWaitMs, 3_600_000);
  control.relayRestartQueue.dispose();
});

test('an immediate request notes the restart once and starts the shutdown', () => {
  const { control, deps, calls } = harness({ processingCount: 1 });
  const result = control.requestRelayShutdown({ restart: true, immediate: true, reason: 'test' });
  assert.equal(result.status, 'shutting_down');
  assert.equal(deps.runtimeShutdownStarted, true);
  assert.deepEqual(calls.filter(([name]) => name !== 'emit'), [
    ['noteRestartRequested'],
    ['noteRelayExit', 'restart', 'test'],
    ['emitDraining', 'api-restart:test'],
    ['shutdownRuntime', 'api-restart:test', 75],
  ]);
  assert.equal(control.relayShutdownStatePayload().status, 'shutting_down');
  control.relayRestartQueue.dispose();
});

test('a queued request waits for the running turn and a cancel releases it', () => {
  const { control, deps, calls } = harness({ processingCount: 1 });
  const queued = control.requestRelayShutdown({ restart: false, reason: 'test' });
  assert.equal(queued.status, 'queued');
  assert.equal(control.relayRestartQueue.isQueued(), true);
  assert.equal(control.collectRestartPicture({ action: 'shutdown' }).survival.action, 'shutdown');
  assert.equal(control.keepWaitingForRelayShutdown().extended, false);
  const cancelled = control.cancelRelayShutdown();
  assert.equal(cancelled.cancelled, true);
  assert.equal(deps.runtimeShutdownStarted, false);
  assert.deepEqual(calls.filter(([name]) => name !== 'emit'), [
    ['noteRestartRequested'],
    ['noteRestartCancelled'],
    ['wakeSessionWorkerQueue', 'restart-cancelled'],
  ]);
  assert.ok(calls.some(([name, event]) => name === 'emit' && event === 'relay_shutdown_state'));
  control.relayRestartQueue.dispose();
});

test('a request during the shutdown notes nothing', () => {
  const { control, deps, calls } = harness();
  deps.runtimeShutdownStarted = true;
  const result = control.requestRelayShutdown({ restart: true });
  assert.equal(result.accepted, false);
  assert.deepEqual(calls, []);
});

// The runtime's shutdown, once called.
async function exited(calls, waitMs = 2000) {
  const deadline = Date.now() + waitMs;
  while (!calls.some(([name]) => name === 'shutdownRuntime') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  return calls.filter(([name]) => name !== 'emit' && !name.startsWith('note'));
}

test('`stopWorkers`: the workers are asked to stop before the draining event and the exit, and the answer names the grace period', async (t) => {
  configureSessionWorkerStop({ getGraceMs: () => 1000 });
  t.after(() => configureSessionWorkerStop());
  const { control, deps, calls } = harness({ workers: ['sid-a', 'sid-b'] });
  const result = control.requestRelayShutdown({ restart: false, reason: 'oar-cli', stopWorkers: true });
  assert.equal(result.accepted, true);
  assert.equal(result.workerStopGraceMs, 1000);
  // Shutting down already, before the runtime's flag: a new request is not taken.
  assert.equal(deps.runtimeShutdownStarted, false);
  assert.equal(control.requestRelayShutdown({ restart: true }).accepted, false);
  const started = Date.now();
  assert.deepEqual(await exited(calls), [
    ['control', 'stop_worker'],
    ['emitDraining', 'api-shutdown:oar-cli'],
    ['shutdownRuntime', 'api-shutdown:oar-cli', 0],
  ]);
  assert.ok(Date.now() - started < 1000, 'the exit comes once the sockets closed, not at the deadline');
  control.relayRestartQueue.dispose();
});

test('`stopWorkers`: a hung worker does not hold the exit past the deadline', async (t) => {
  configureSessionWorkerStop({ getGraceMs: () => 150 });
  t.after(() => configureSessionWorkerStop());
  t.after(() => setRelayStoppingWorkers(false));
  const { control, deps, calls } = harness({ workers: ['sid-a'], hangs: true });
  const launched = [];
  const { pendingWorkerPrimer } = createPendingWorkerPriming({
    db: { transaction: (fn) => fn },
    stmts: {
      listPendingWorkerOwnerSessionIds: { all: () => [{ sdk_session_id: 'sid-b' }] },
      listPendingRowsOfGoneConversations: { all: () => [] },
    },
    io: { emit: () => {} },
    sessionWorkerLaunchEnv: {},
    sessionWorkerSupervisor: { isKillBlocked: () => false, ensureWorker: async (sid) => { launched.push(sid); return { ok: true }; } },
    failClaudeApiRowsWithoutLaunch: () => false,
    failCopilotRowsWithoutLaunch: () => false,
    pendingWorkerPrimeTimer: { arm: () => {} },
    runtimeLogPrefix: () => '',
    get runtimeShutdownStarted() { return deps.runtimeShutdownStarted; },
  });
  const started = Date.now();
  control.requestRelayShutdown({ restart: false, reason: 'oar-cli', stopWorkers: true });
  // A pending row during the grace period primes no worker.
  assert.equal(isRelayStoppingWorkers(), true);
  await pendingWorkerPrimer('grace');
  assert.deepEqual(launched, []);
  const order = await exited(calls);
  assert.deepEqual(order.map(([name]) => name), ['control', 'emitDraining', 'shutdownRuntime']);
  assert.ok(Date.now() - started >= 140, 'it waited for the grace period');
  control.relayRestartQueue.dispose();
});

test('`stopWorkers`: an exit that throws clears the stop, and a second shutdown is taken', async (t) => {
  configureSessionWorkerStop({ getGraceMs: () => 100 });
  t.after(() => configureSessionWorkerStop());
  t.after(() => setRelayStoppingWorkers(false));
  const warn = t.mock.method(console, 'warn', () => {});
  const { control, deps, calls } = harness({ workers: ['sid-a'] });
  let throws = true;
  const emitDraining = deps.sessionWorkerWebSocketService.emitDraining;
  deps.sessionWorkerWebSocketService.emitDraining = (reason) => {
    if (throws) throw new Error('socket gone');
    return emitDraining(reason);
  };
  assert.equal(control.requestRelayShutdown({ restart: false, reason: 'oar-cli', stopWorkers: true }).accepted, true);
  assert.equal(isRelayStoppingWorkers(), true);
  const deadline = Date.now() + 2000;
  while (isRelayStoppingWorkers() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(isRelayStoppingWorkers(), false);
  assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /Relay shutdown failed after the workers stopped: socket gone/);
  assert.equal(calls.some(([name]) => name === 'shutdownRuntime'), false);
  throws = false;
  assert.equal(control.requestRelayShutdown({ restart: false, reason: 'again', stopWorkers: true }).accepted, true);
  const order = await exited(calls);
  assert.equal(order.at(-1)[0], 'shutdownRuntime');
  control.relayRestartQueue.dispose();
});

test('without `stopWorkers`, or for a restart, no worker is asked to stop and the answer is as before', (t) => {
  configureSessionWorkerStop({ getGraceMs: () => 1000 });
  t.after(() => configureSessionWorkerStop());
  for (const args of [{ restart: false, immediate: true, reason: 'plain' }, { restart: true, immediate: true, reason: 'again', stopWorkers: true }]) {
    const { control, calls } = harness({ workers: ['sid-a'] });
    const result = control.requestRelayShutdown(args);
    assert.equal(result.workerStopGraceMs, undefined, args.reason);
    assert.equal(calls.some(([name]) => name === 'control'), false, args.reason);
    assert.ok(calls.some(([name]) => name === 'shutdownRuntime'), args.reason);
    assert.equal(isRelayStoppingWorkers(), false, args.reason);
    control.relayRestartQueue.dispose();
  }
});

test('the waited push names the queued action in ja by a key (push.relayRestart.action.*); English keeps the queue word', () => {
  assert.equal(relayRestartActionText('restart', 'en'), 'restart');
  assert.equal(relayRestartActionText('shutdown', 'en'), 'shutdown');
  assert.equal(relayRestartActionText('restart', 'ja'), tServer('ja', 'push.relayRestart.action.restart', tEn('push.relayRestart.action.restart')));
  assert.equal(relayRestartActionText('shutdown', 'ja'), tServer('ja', 'push.relayRestart.action.shutdown', tEn('push.relayRestart.action.shutdown')));
  assert.equal(relayRestartActionText('other', 'ja'), 'other', 'another word as it comes');
});
