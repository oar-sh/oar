'use strict';

// server-runtime.mjs boots a live server on import, so the wiring of the
// queued-shutdown gate is pinned by source inspection, like the other runtime
// suites. The gate itself is covered by routes/messages-routes-shutdown-gate.test.mjs.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeSource = fs.readFileSync(path.join(__dirname, 'server-runtime.mjs'), 'utf8');
// The queue's wiring and the routes' calls (services/relay-restart-control.mjs).
const controlSource = fs.readFileSync(path.join(__dirname, 'services', 'relay-restart-control.mjs'), 'utf8');

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing ${end}`);
  return source.slice(from, to);
}

test('a queued shutdown fires once nothing is processing, whatever is pending or parked', () => {
  // The state machine (services/relay-restart-queue.mjs, unit-tested there)
  // asks the gate; the runtime only wires it.
  const queueSource = fs.readFileSync(path.join(__dirname, 'services', 'relay-restart-queue.mjs'), 'utf8');
  const evaluate = sliceBetween(queueSource, 'function evaluate() {', '\n  function ensurePolling');
  assert.match(evaluate, /if \(queuedShutdownCanProceed\(queue\)\) \{\s*fire\(\);/);
  assert.doesNotMatch(evaluate, /pendingCount[^\n]*processingCount[^\n]*parkedCount[^\n]*<= 0/, 'pending and parked rows no longer hold the restart');
  assert.match(runtimeSource, /const relayRestartControl = createRelayRestartControl\(\{/);
  assert.match(runtimeSource, /\nconst \{\n  queueCounts,\n[\s\S]*?\n\} = relayRestartControl;\n/);
  assert.match(controlSource, /const relayRestartQueue = createRelayRestartQueue\(\{\s*getCounts: \(\) => queueCounts\(\),/);
  const request = sliceBetween(controlSource, 'function requestRelayShutdown({ stopWorkers = false, ...options } = {}) {', '\n  return {');
  assert.match(request, /const result = relayRestartQueue\.request\(options\);[\s\S]*return stopsWorkers \? \{ \.\.\.result, workerStopGraceMs: currentWorkerStopGraceMs\(\) \} : result;/);
  assert.doesNotMatch(runtimeSource, /countPendingRowsOfStoppedSessions/);
  assert.doesNotMatch(controlSource, /countPendingRowsOfStoppedSessions/);
});

test('relay_restarted is wired: the loop guard before the request, the end on the way out, the start at boot', () => {
  // The runtime hands the control the flag and the service live: both
  // change after it is made.
  assert.match(runtimeSource, /get runtimeShutdownStarted\(\) \{ return runtimeShutdownStarted; \},/);
  assert.match(runtimeSource, /get relayEventService\(\) \{ return relayEventService; \},/);
  const request = sliceBetween(controlSource, 'function requestRelayShutdown({ stopWorkers = false, ...options } = {}) {', '\n  return {');
  const guard = request.indexOf('relayEventService?.noteRestartRequested()');
  assert.notEqual(guard, -1);
  assert.ok(guard < request.indexOf('relayRestartQueue.request('), 'noted first: an immediate request exits inside the call');
  assert.match(request, /if \(!relayRestartQueue\.isQueued\(\) && !shuttingDown\(\)\) \{\n      stopWorkersFirst = false;\n      relayEventService\?\.noteRestartCancelled\(\);/);
  const cancel = sliceBetween(controlSource, 'function cancelRelayShutdown(', '\n  }\n');
  assert.match(cancel, /if \(result\?\.cancelled\) \{\n      stopWorkersFirst = false;\n      relayEventService\?\.noteRestartCancelled\(\);/);
  const startShutdown = sliceBetween(controlSource, 'function exitRuntime({ action, reason, requestedBy, requestedAt }) {', 'void shutdownRuntime(');
  assert.match(startShutdown, /relayEventService\?\.noteRelayExit\(\{ action, reason, requestedBy, requestedAt \}\)/);
  const shutdown = sliceBetween(runtimeSource, 'function shutdownRuntime(', 'runtimeShutdownPromise = new Promise(');
  // The control only reads the flag; an immediate request sets it through
  // shutdownRuntime(), the one write.
  assert.match(shutdown, /\n  runtimeShutdownStarted = true;\n/);
  assert.equal(runtimeSource.split('runtimeShutdownStarted = true;').length, 2, 'and only there');
  assert.doesNotMatch(controlSource, /runtimeShutdownStarted = /);
  assert.ok(shutdown.indexOf('relayEventService.noteRelayExit(') !== -1 && shutdown.indexOf('relayEventService.noteRelayExit(') < shutdown.indexOf('relayEventService.stop()'),
    'the generic end is written before the service stops');
  const listening = sliceBetween(runtimeSource, 'httpServer.listen(config.port, listenHost, () => {', 'buildRelayReadyBannerData();');
  assert.match(listening, /relayEventService\.noteRelayStarted\(\);/, 'the start is noted once the relay listens');
  assert.equal(runtimeSource.split('relayEventService.noteRelayStarted();').length, 2, 'and only there');
});

test('the socket delivery path refuses rows while a shutdown is queued, before any dequeue', () => {
  // Built in services/worker-socket-delivery.mjs, over the runtime's state.
  const deliverySource = fs.readFileSync(path.join(__dirname, 'services', 'worker-socket-delivery.mjs'), 'utf8');
  const body = sliceBetween(deliverySource, 'async function requestSessionWorkerSocketDelivery(', '\n  }\n');
  const gate = body.indexOf('if (isRelayShutdownQueued(deps.runtimeState)) {');
  const dequeue = body.indexOf('dequeuePendingMessageForWorkerLoop(');
  assert.notEqual(gate, -1, 'the gate is in the socket delivery path');
  assert.ok(gate < dequeue, 'the gate comes before the dequeue');
  assert.match(body.slice(gate, gate + 200), /return relayShutdownGateReply\(deps\.runtimeState\);/);
  assert.match(sliceBetween(runtimeSource, '} = createWorkerSocketDelivery({', '\n});'), /\n  get runtimeState\(\) \{ return runtimeState; \},\n/);
});

test('the runtime state tells the routes whether a shutdown is queued', () => {
  assert.match(runtimeSource, /get relayShutdownQueued\(\) \{ return relayRestartQueue\.isQueued\(\); \}/);
});

test('the runtime\'s exit handler logs its code before it releases the lock', () => {
  // With the stale-lock line at the next start: no exit line before a stale
  // lock means the runtime was killed or aborted natively.
  const handler = sliceBetween(runtimeSource, "process.on('exit', (code) => {", '\n});\n');
  const line = handler.indexOf('console.log(`[relay] runtime exit code=${code}`)');
  assert.notEqual(line, -1);
  assert.ok(line < handler.indexOf('relaySingletonGuard.release()'), 'logged first');
  assert.match(runtimeSource, /for \(const signal of \['SIGTERM', 'SIGINT'\]\) process\.on\(signal, \(\) => \{ void shutdownRuntime\(signal\); \}\);/);
});
