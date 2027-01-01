import test from 'node:test';
import assert from 'node:assert/strict';

import { createRelayRestartControl, relayRestartActionText } from './relay-restart-control.mjs';
import { tServer } from '../i18n.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

// The control over fakes: the statements, the relay events, the worker
// socket and a shutdown that only flags itself, as the runtime's does first.
function harness({ pendingCount = 0, processingCount = 0, storedMaxWait = null } = {}) {
  const calls = [];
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
    sessionWorkerWebSocketService: { emitDraining: (reason) => calls.push(['emitDraining', reason]) },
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

test('the waited push names the queued action in ja by a key (push.relayRestart.action.*); English keeps the queue word', () => {
  assert.equal(relayRestartActionText('restart', 'en'), 'restart');
  assert.equal(relayRestartActionText('shutdown', 'en'), 'shutdown');
  assert.equal(relayRestartActionText('restart', 'ja'), tServer('ja', 'push.relayRestart.action.restart', tEn('push.relayRestart.action.restart')));
  assert.equal(relayRestartActionText('shutdown', 'ja'), tServer('ja', 'push.relayRestart.action.shutdown', tEn('push.relayRestart.action.shutdown')));
  assert.equal(relayRestartActionText('other', 'ja'), 'other', 'another word as it comes');
});
