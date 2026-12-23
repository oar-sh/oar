import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createSessionWorkerRegistry } from './services/session-worker-registry-service.mjs';
import { createSessionWorkerSupervisor } from './services/session-worker-supervisor-service.mjs';

// Copilot switched off between the check where a message is taken (or a
// prime's) and the worker launch: the launch itself checks the switch, so no
// path starts a Copilot worker while it is off. The runtime boots a live
// server on import, so its side is read from its source, as the other
// server-runtime-*.test.mjs do.
const source = fs.readFileSync(fileURLToPath(new URL('./server-runtime.mjs', import.meta.url)), 'utf8');
// The launch itself is its own module's (services/session-worker-spawn.mjs).
const spawnSource = fs.readFileSync(fileURLToPath(new URL('./services/session-worker-spawn.mjs', import.meta.url)), 'utf8');
// The worker replacements are built in services/worker-replacement-wiring.mjs.
const wiringSource = fs.readFileSync(fileURLToPath(new URL('./services/worker-replacement-wiring.mjs', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

function sliceFunction(name, text = source, endMarker = '\n}\n') {
  const start = text.search(new RegExp(`(?:async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} is defined`);
  const end = text.indexOf(endMarker, start);
  return text.slice(start, end + 2);
}

const LAUNCH_CHECK = "if (failCopilotRowsWithoutLaunch(normalizedTargetSessionId)) return { deferred: 'COPILOT_SWITCHED_OFF' };";

test('the worker launch checks the Copilot switch, after the reuse of a live worker and before anything starts', () => {
  const spawn = sliceFunction('spawnSessionWorkerCli', spawnSource);
  const check = spawn.indexOf(LAUNCH_CHECK);
  assert.ok(check > 0, 'the launch checks the switch');
  // A live worker is reused (nothing starts); a test relay starts nothing.
  assert.ok(check > spawn.indexOf("if (listed === 'worker') {"));
  assert.ok(check > spawn.indexOf('return deferLaunchWhileCliSpawnDisabled(normalizedTargetSessionId);'));
  // Before the agent SDK gate (which can lease a folder) and the launch.
  assert.ok(check < spawn.indexOf('agentSdkLaunchGate.check('));
  assert.ok(check < spawn.indexOf('await launchSessionCli({'));
});

test('every worker launch goes through that check: the supervisor\'s spawnWorker is the only launcher', () => {
  assert.equal(spawnSource.match(/launchSessionCli\(\{/g).length, 1, 'one launch, inside spawnSessionWorkerCli');
  assert.ok(sliceFunction('spawnSessionWorkerCli', spawnSource).includes('await launchSessionCli({'));
  assert.doesNotMatch(source, /launchSessionCli\(/, 'the runtime launches through spawnSessionWorkerCli only');
  // In its module: the definition and the factory's binding.
  assert.equal(spawnSource.match(/spawnSessionWorkerCli\(/g).length, 2, 'its definition and the factory\'s binding');
  assert.match(spawnSource, /\n {4}spawnSessionWorkerCli: \(targetSessionId, options\) => spawnSessionWorkerCli\(deps, targetSessionId, options\),\n/);
  // In the runtime: the supervisor's spawnWorker, nothing else.
  const callers = source.match(/spawnSessionWorkerCli\(/g).length;
  assert.equal(callers, 1, 'the supervisor\'s spawnWorker');
  assert.match(source, /\nconst \{ spawnSessionWorkerCli \} = createSessionWorkerSpawn\(\{\n/);
  assert.match(source, /spawnWorker: async \(sdkSessionId, options = \{\}\) => spawnSessionWorkerCli\(sdkSessionId, options\),/);
});

test('a worker replacement (recycle, billing swap) is refused its launch for a Copilot chat while Copilot is off', () => {
  const replacement = sliceFunction('createRuntimeWorkerReplacement', wiringSource, '\n  }\n');
  assert.match(replacement, /refuseLaunch: \(sid\) => \(failCopilotRowsWithoutLaunch\(sid\) \? 'COPILOT_SWITCHED_OFF' : null\),/);
  // Both replacements are made by it.
  assert.match(wiringSource, /const billingSwapWorkerReplacement = createRuntimeWorkerReplacement\('BILLING SWAP'\);/);
  assert.match(wiringSource, /const recycleWorkerReplacement = createRuntimeWorkerReplacement\('WORKER RECYCLE'\);/);
});

test('the supervisor takes the launch\'s refusal as no worker and no failure: no restart backoff, no launch note', async () => {
  const sid = 'sid-copilot-off-launch';
  const registry = createSessionWorkerRegistry();
  const launchStates = [];
  const supervisor = createSessionWorkerSupervisor({
    registry,
    spawnWorker: async () => ({ deferred: 'COPILOT_SWITCHED_OFF' }),
    onLaunchState: (event) => launchStates.push(event.type),
    setTimeoutImpl: () => ({ unref() {} }),
    clearTimeoutImpl: () => {},
    isPidAlive: () => false,
    log: () => {},
  });
  const result = await supervisor.ensureWorker(sid);
  assert.equal(result.ok, true);
  assert.equal(result.deferred, 'COPILOT_SWITCHED_OFF');
  assert.equal(registry.getWorker(sid).status, 'new');
  assert.equal(registry.getWorker(sid).pid, null);
  const lifecycle = supervisor.getLifecycleState(sid);
  assert.equal(lifecycle.retryCount || 0, 0);
  assert.equal(lifecycle.nextRestartAt ?? null, null);
  assert.deepEqual(launchStates, []);
});
