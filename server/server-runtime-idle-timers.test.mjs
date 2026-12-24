'use strict';

// server-runtime.mjs boots a live server on import, so the wiring of the
// timers an idle relay no longer runs is pinned by source inspection. The
// pieces are covered by services/idle-timers-cli-presence.test.mjs and
// services/idle-timers-armable-interval.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeSource = fs.readFileSync(path.join(__dirname, 'server-runtime.mjs'), 'utf8');
// The runtime's wiring that moved to its own modules: the wakes made there
// are the runtime's wakes.
const WAKE_MODULES = ['worker-socket-delivery.mjs', 'dead-worker-detection.mjs', 'worker-replacement-wiring.mjs', 'worker-socket-wiring.mjs'];
const wakeModuleSources = WAKE_MODULES.map((file) => fs.readFileSync(path.join(__dirname, 'services', file), 'utf8'));
const wakeSource = [runtimeSource, ...wakeModuleSources].join('\n');
// The detached-worker watch, the worker socket service and the queue waker
// (services/worker-socket-wiring.mjs).
const socketWiringSource = wakeModuleSources[WAKE_MODULES.indexOf('worker-socket-wiring.mjs')].replace(/\r\n/g, '\n');

function socketWiringSlice(start, end) {
  const from = socketWiringSource.indexOf(start);
  assert.notEqual(from, -1, `missing ${start} in worker-socket-wiring.mjs`);
  const to = socketWiringSource.indexOf(end, from);
  assert.notEqual(to, -1, `missing ${end}`);
  return socketWiringSource.slice(from, to);
}

// The primer is built in services/pending-worker-priming.mjs, which the
// runtime makes once.
const primingSource = fs.readFileSync(path.join(__dirname, 'services', 'pending-worker-priming.mjs'), 'utf8').replace(/\r\n/g, '\n');

function primingSlice(start, end) {
  const from = primingSource.indexOf(start);
  assert.notEqual(from, -1, `missing ${start} in pending-worker-priming.mjs`);
  const to = primingSource.indexOf(end, from);
  assert.notEqual(to, -1, `missing ${end} after ${start}`);
  return primingSource.slice(from, to);
}

function sliceBetween(start, end) {
  const from = runtimeSource.indexOf(start);
  assert.notEqual(from, -1, `missing ${start}`);
  const to = runtimeSource.indexOf(end, from);
  assert.notEqual(to, -1, `missing ${end}`);
  return runtimeSource.slice(from, to);
}

test('the CLI status has no polling interval: presence touches and a deadline decide it', () => {
  assert.doesNotMatch(runtimeSource, /checkCliStatus/);
  assert.doesNotMatch(runtimeSource, /cliLastSeen/);
  assert.doesNotMatch(sliceBetween('const runtimeTimers = {', '\n};'), /cliStatus/);
  const presence = sliceBetween('const cliPresence = createCliPresence({', '\n});');
  assert.match(presence, /if \(cliOnline\) markCliOffline\('heartbeat-timeout'\);/);
  assert.match(sliceBetween('function touchCli() {', '\n}\n'), /cliPresence\.touch\(\);/);
  assert.match(sliceBetween('function markCliOffline(', '\n}\n'), /cliPresence\.clear\(\);/);
  assert.match(socketWiringSource, /onSocketCountChange: \(count\) => deps\.cliPresence\.noteWorkerSocketCount\(count\),/);
  assert.match(runtimeSource, /\n  get cliPresence\(\) \{ return cliPresence; \},\n/);
});

test('the share-viewer prune is armed by a viewer and disarms once none is left', () => {
  // The presence and its timer live in services/shared-viewer-presence.mjs;
  // the runtime stops the timer it hands back.
  const presenceSource = fs.readFileSync(path.join(__dirname, 'services', 'shared-viewer-presence.mjs'), 'utf8');
  const presenceSlice = (start, end) => {
    const from = presenceSource.indexOf(start);
    assert.notEqual(from, -1, `missing ${start}`);
    const to = presenceSource.indexOf(end, from);
    assert.notEqual(to, -1, `missing ${end}`);
    return presenceSource.slice(from, to);
  };
  assert.match(runtimeSource, /\bsharedViewerPruneTimer,\n\} = createSharedViewerPresence\(\{/);
  const timer = presenceSlice('const sharedViewerPruneTimer = createArmableInterval({', '\n  });');
  assert.match(timer, /intervalMs: 5_000/);
  assert.match(timer, /pruneSharedViewerPresence\(\);\n {6}return sharedViewersByConversation\.size > 0;/);
  assert.match(presenceSlice('function markSharedViewerPresence(', '\n  }\n'), /viewers\.set\(key, \{ lastSeenAt: now \}\);\n {4}sharedViewerPruneTimer\.arm\(\);/);
  assert.match(presenceSource, /function pruneSharedViewerPresence\(\) \{/);
  assert.doesNotMatch(presenceSource, /setInterval\(pruneSharedViewerPresence/);
  assert.doesNotMatch(runtimeSource, /setInterval\(pruneSharedViewerPresence/);
});

test('the worker prime runs only while a pending row waits for its worker', () => {
  const timer = sliceBetween('const pendingWorkerPrimeTimer = createArmableInterval({', '\n});');
  assert.match(timer, /intervalMs: 5_000/);
  assert.match(timer, /primePendingSessionWorkers\('maintenance'\)/);
  assert.match(timer, /detachedWorkerWatch\.sweep\(\)/);
  assert.match(timer, /return hasPendingWorkerOwnerRows\(\);/);
  assert.match(sliceBetween('function hasPendingWorkerOwnerRows() {', '\n}\n'), /listPendingWorkerOwnerSessionIds\?\.all\?\.\(1\)/);
  // Armed by a prime that finds rows, by every wake, by the poll while rows
  // are pending, and at boot.
  assert.match(primingSlice('const pendingWorkerPrimer = createPendingWorkerPrimer({', '\n  });'), /onRowsWaiting: \(\) => pendingWorkerPrimeTimer\.arm\(\),/);
  assert.match(runtimeSource, /\nconst \{ pendingWorkerPrimer \} = createPendingWorkerPriming\(\{\n[^}]*\n  pendingWorkerPrimeTimer,\n/);
  assert.match(socketWiringSlice('const queueWaker = createQueueWaker({', '\n  });'), /armPrime: \(\) => pendingWorkerPrimeTimer\.arm\(\),/);
  assert.match(socketWiringSource, /onQueueSnapshot: \(snapshot\) => \{\n {6}if \(snapshot\.pendingCount > 0\) deps\.queueWaker\?\.primeFromBackstop\('backstop'\);/);
  // The runtime keeps the waker in its own let.
  assert.match(runtimeSource, /\nqueueWaker = workerSocketWiring\.queueWaker;\n/);
  assert.match(runtimeSource, /\n  get queueWaker\(\) \{ return queueWaker; \},\n/);
  assert.match(runtimeSource, /void primePendingSessionWorkers\('startup'\);[\s\S]*?\npendingWorkerPrimeTimer\.arm\(\);\n/);
  assert.doesNotMatch(runtimeSource, /runtimeTimers\.pendingWorkerPrime\b/);
});

test('shutdown stops both armable timers', () => {
  const clear = sliceBetween('function clearRuntimeTimers() {', '\n}\n');
  assert.match(clear, /pendingWorkerPrimeTimer\.stop\(\);/);
  assert.match(clear, /sharedViewerPruneTimer\.stop\(\);/);
  assert.match(clear, /cliPresence\.clear\(\);/);
});

test('stale recovery keeps its tick but skips the work while nothing is processing', () => {
  // The sweep is built in services/stale-turn-sweep.mjs; the timer stays the runtime's.
  const sweepSource = fs.readFileSync(path.join(__dirname, 'services', 'stale-turn-sweep.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const bodyFrom = sweepSource.indexOf('function recoverStaleMessages() {');
  assert.notEqual(bodyFrom, -1, 'missing recoverStaleMessages in stale-turn-sweep.mjs');
  const body = sweepSource.slice(bodyFrom, sweepSource.indexOf('\n  function expirePendingQuestions', bodyFrom));
  const guardAt = body.indexOf('staleRecoveryClockGuard.tick()');
  const skipAt = body.indexOf('if (!stmts.hasProcessingRow.get() && !restartResumeService.pending().length) return;');
  assert.ok(guardAt > 0 && skipAt > guardAt, 'the guard ticks before the skip, so its gaps stay regular');
  assert.ok(skipAt < body.indexOf('recoverProcessingOlderThan('));
  // The storage hold's guard around it: no recovery while held (services/storage-hold.mjs).
  assert.match(runtimeSource, /\nconst recoverStaleMessagesUnlessHeld = storageHold\.guard\('the stale-turn recovery', recoverStaleMessages\);\n/);
  assert.match(runtimeSource, /runtimeTimers\.staleRecovery = setInterval\(\(\) => \{ noteSweepTimer\(\); recoverStaleMessagesUnlessHeld\(\); \}, STALE_RECOVERY_INTERVAL_MS\);/);
});

test('the queue wake hook is installed before any route or startup write', () => {
  const at = runtimeSource.indexOf('const queueWakeHook = installQueueWakeHook(db, {');
  assert.ok(at > runtimeSource.indexOf('applySchema(db);'));
  assert.ok(at > runtimeSource.indexOf('const stmts = {'));
  for (const later of ['app.use(', 'restartResumeService.captureBoot();', 'sessionWorkerWebSocketService.start();', "primePendingSessionWorkers('startup')"]) {
    const laterAt = runtimeSource.indexOf(later);
    assert.ok(laterAt > at, `${later} comes after the hook`);
  }
  // A write wake hands out and arms; the prime is the maintenance pass's.
  assert.match(sliceBetween('const queueWakeHook = installQueueWakeHook(db, {', '\n});'), /onWake: \(reason\) => \{ queueWaker\?\.wake\(reason, \{ prime: false \}\); \}/);
  // Without the hook the poll is what it was.
  assert.match(socketWiringSource, /pollIntervalMs: queueWakeHook\.installed \? 10_000 : 500,/);
  assert.match(runtimeSource, /\n  queueWakeHook,\n/);
});

test('every wake goes through wakeSessionWorkerQueue; no prime/emit pair is left', () => {
  // Every module read wakes the queue, so the absence below reads real text.
  for (const [index, source] of wakeModuleSources.entries()) {
    assert.match(source, /\bwakeSessionWorkerQueue\(/, WAKE_MODULES[index]);
  }
  assert.doesNotMatch(wakeSource, /emitQueueChanged/);
  const primeCalls = runtimeSource.match(/primePendingSessionWorkers\(/g) || [];
  // The definition, the maintenance pass and the startup prime; the waker's
  // prime is the socket wiring's.
  assert.equal(primeCalls.length, 3);
  assert.equal((socketWiringSource.match(/primePendingSessionWorkers\(/g) || []).length, 1);
  for (const reason of ['restart-resume', 'relay-event', 'relay-schedule', 'worker-ws-send-failed']) {
    assert.match(wakeSource, new RegExp(`wakeSessionWorkerQueue\\('${reason}'\\);`), reason);
  }
  assert.match(wakeSource, /wakeSessionWorkerQueue\(`worker-died:\$\{reason\}`\);/);
  assert.match(runtimeSource, /onQueueChanged: \(reason\) => \{ wakeSessionWorkerQueue\(reason\); \},/);
});

test('a retry come due wakes the queue with a prime', () => {
  const ws = socketWiringSlice('const sessionWorkerWebSocketService = createSessionWorkerWebSocketService({', '\n  });');
  assert.match(ws, /onDue: \(reason\) => \{ wakeSessionWorkerQueue\(reason\); \},/);
  assert.match(ws, /stmts\.nextPendingAttemptAt\?\.get\?\.\(new Date\(\)\.toISOString\(\)\)/);
  assert.match(ws, /if \(deps\.runtimeShutdownStarted\) return null;/, 'no due timer once the shutdown began');
  assert.match(sliceBetween('function wakeSessionWorkerQueue(', '\n}\n'), /return !storageHold\.isHeld\(\) && queueWaker\?\.wake\(reason\) === true;/, 'no wake while the storage hold holds');
  assert.match(socketWiringSlice('const queueWaker = createQueueWaker({', '\n  });'), /isReady: \(\) => deps\.queueWakeStarted && !deps\.runtimeShutdownStarted,/);
  assert.match(runtimeSource, /\n  get queueWakeStarted\(\) \{ return queueWakeStarted; \},\n/);
});

test('every gate that lifts without a queue write wakes the queue', () => {
  assert.match(sliceBetween('set relayPaused(value) {', '\n  },'), /if \(wasPaused && !relayPaused\) wakeSessionWorkerQueue\('relay-resumed'\);/);
  // A cancelled restart (services/relay-restart-control.mjs, handed the waker).
  assert.match(sliceBetween('const relayRestartControl = createRelayRestartControl({', '\n});'), /\n  wakeSessionWorkerQueue,\n/);
  const controlSource = fs.readFileSync(path.join(__dirname, 'services', 'relay-restart-control.mjs'), 'utf8');
  const cancelFrom = controlSource.indexOf('function cancelRelayShutdown(');
  assert.notEqual(cancelFrom, -1, 'missing function cancelRelayShutdown(');
  assert.match(controlSource.slice(cancelFrom, controlSource.indexOf('\n  }\n', cancelFrom)), /wakeSessionWorkerQueue\('restart-cancelled'\);/);
  // A connected tunnel (services/relay-tunnels.mjs, handed the waker).
  assert.match(sliceBetween('createRelayTunnels({', '\n});'), /\n  wakeSessionWorkerQueue,$/);
  const tunnelsSource = fs.readFileSync(path.join(__dirname, 'services', 'relay-tunnels.mjs'), 'utf8');
  const tunnelsSlice = (start) => {
    const from = tunnelsSource.indexOf(start);
    assert.notEqual(from, -1, `missing ${start}`);
    return tunnelsSource.slice(from, tunnelsSource.indexOf('\n  });', from));
  };
  assert.match(tunnelsSlice('const sshTunnelManager = createSshTunnelManager({'), /onBlockingLifted: \(\) => \{ deps\.wakeSessionWorkerQueue\('ssh-tunnel-connected'\); \},/);
  assert.match(tunnelsSlice('const cloudflaredTunnelManager = createCloudflaredTunnelManager({'), /onBlockingLifted: \(\) => \{ deps\.wakeSessionWorkerQueue\('cloudflared-tunnel-connected'\); \},/);
  assert.match(sliceBetween('const sessionWorkerSupervisor = createSessionWorkerSupervisor({', '\n});'), /onKillBlockLifted: \(\) => \{ wakeSessionWorkerQueue\('kill-block-lifted'\); \},/);
  // The replacement fence (services/worker-replacement-wiring.mjs).
  const wiringSource = wakeModuleSources[WAKE_MODULES.indexOf('worker-replacement-wiring.mjs')];
  const fenceFrom = wiringSource.indexOf('const workerReplacementFence = (() => {');
  assert.notEqual(fenceFrom, -1, 'missing const workerReplacementFence = (() => {');
  assert.match(wiringSource.slice(fenceFrom, wiringSource.indexOf('\n  })();', fenceFrom)), /if \(released\) wakeSessionWorkerQueue\('replacement-fence-lifted'\);/);
});
