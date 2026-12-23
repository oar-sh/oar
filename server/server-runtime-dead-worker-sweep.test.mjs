'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The dead-worker sweep (recoverDeadWorkerProcessingRows) decides per row what
// a dead worker's turn becomes. The decisions that read the database live in
// services/stale-turn-recovery.mjs and are tested there against a real
// database; the sweep itself is in services/dead-worker-detection.mjs, which
// the runtime makes, and the order of its steps is read from the source as
// text, like the other runtime suites (server-runtime.mjs boots a live server
// on import).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimeSource = fs.readFileSync(path.join(__dirname, 'server-runtime.mjs'), 'utf8').replace(/\r\n/g, '\n');
const detectionSource = fs.readFileSync(path.join(__dirname, 'services', 'dead-worker-detection.mjs'), 'utf8').replace(/\r\n/g, '\n');

function sliceBetween(startMarker, endMarker, source = runtimeSource) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `expected the source to contain ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `expected ${endMarker} after ${startMarker}`);
  return source.slice(start, end);
}

test("the dead-worker sweep fails an archived chat's turn and a stopped turn instead of requeueing them", () => {
  const sweep = sliceBetween('function recoverDeadWorkerProcessingRows(sessionId, reason) {', '\n  }\n', detectionSource);
  const steps = [
    "if (String(row.kind || '') === 'continuation') {",
    'if (row.consumed_at) {',
    'if (staleTurnRecovery.failIfArchived(row, `worker-died-${reason}`)) continue;',
    'if (Number(row.retry_count || 0) + 1 >= MAX_REQUEUE_RETRIES) {',
    'if (staleTurnRecovery.failIfToolStarted?.(row, `worker-died-${reason}`)) continue;',
    'if (staleTurnRecovery.failIfStopRequested(row, `worker-died-${reason}`)) continue;',
    'stmts.recoverProcessingRowKeepOwner?.run?.(requeueAt, row.id);',
  ];
  let at = -1;
  for (const step of steps) {
    const next = sweep.indexOf(step);
    assert.notEqual(next, -1, `the sweep has: ${step}`);
    assert.ok(next > at, `in order: ${step}`);
    at = next;
  }
  // Inside the loop over the rows, read after the liveness probe's await.
  assert.ok(sweep.indexOf('for (const row of rows) {') < sweep.indexOf('failIfArchived'));
  assert.equal(sweep.includes('await'), false, 'nothing awaited between the read and the write');
  // The same service the stale sweep runs, built before the dead-worker code
  // (services/turn-recovery-wiring.mjs, made in the runtime).
  const wiringSource = fs.readFileSync(path.join(__dirname, 'services', 'turn-recovery-wiring.mjs'), 'utf8');
  assert.match(wiringSource, /\n  const staleTurnRecovery = createStaleTurnRecovery\(\{\n/);
  assert.match(wiringSource, /return \{ failRecoveredRowTerminally, announceCancelledQuestions, failConsumedRowTerminally, staleTurnRecovery, recoverProcessingOlderThan \};/);
  assert.notEqual(runtimeSource.indexOf('} = createTurnRecoveryWiring({'), -1);
  assert.notEqual(runtimeSource.indexOf('} = createDeadWorkerDetection({'), -1);
  assert.ok(runtimeSource.indexOf('} = createTurnRecoveryWiring({') < runtimeSource.indexOf('} = createDeadWorkerDetection({'));
  assert.match(sliceBetween('} = createDeadWorkerDetection({', '\n});'), /\n  staleTurnRecovery,\n/);
});

test('the dead-worker detection and the archive run one liveness probe; the detection reads unknown as not alive', () => {
  const probe = sliceBetween('async function isWorkerSessionProcessAlive(sessionId, hintPid = null) {', '\n  }\n', detectionSource);
  assert.match(probe, /return \(await workerSessionLiveness\.probe\(sessionId, \{ hintPid \}\)\) === 'alive';/);
  const wiring = sliceBetween('const workerSessionLiveness = createWorkerSessionLiveness({', '\n  });', detectionSource);
  assert.match(wiring, /hasLiveWorkerSocket: \(sid\) => deps\.sessionWorkerWebSocketService\?\.hasLiveWorkerSocket\?\.\(sid\) === true,/);
  assert.match(sliceBetween('} = createDeadWorkerDetection({', '\n});'), /\n  get sessionWorkerWebSocketService\(\) \{ return sessionWorkerWebSocketService; \},/);
  assert.match(wiring, /getWorkerPid: \(sid\) => sessionWorkerRegistry\?\.getWorker\?\.\(sid\)\?\.pid,/);
  assert.match(wiring, /findProcessForSession: \(sid\) => sessionWorkerProcessInspector\?\.findProcessForSessionAsync\?\.\(sid\),/);
  // The archive's routes get the worker sockets through the shared deps.
  const deps = sliceBetween('const sharedRouteDeps = {', '\n};');
  assert.match(deps, /\n  hasLiveWorkerSocket: \(sid\) => sessionWorkerWebSocketService\.hasLiveWorkerSocket\(sid\) === true,\n/);
});
