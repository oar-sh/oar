import test from 'node:test';
import assert from 'node:assert/strict';

import { createPendingWorkerPriming } from './pending-worker-priming.mjs';
import { setRelayStoppingWorkers } from './session-worker-stop-service.mjs';

// The primer over fakes. The shutdown flag is the runtime's let: it throws if
// read while the primer is made; afterwards it is read at each call.
function harness({ pending = ['session-1'], failWithoutLaunch = () => false } = {}) {
  let made = false;
  const state = { shutdown: false };
  const launched = [];
  const deps = {
    db: { transaction: (fn) => fn },
    stmts: {
      listPendingWorkerOwnerSessionIds: { all: () => pending.map((sid) => ({ sdk_session_id: sid })) },
      listPendingRowsOfGoneConversations: { all: () => [] },
    },
    io: { emit: () => {} },
    sessionWorkerLaunchEnv: {},
    sessionWorkerSupervisor: {
      isKillBlocked: () => false,
      ensureWorker: async (sid) => { launched.push(sid); return { ok: true }; },
    },
    failClaudeApiRowsWithoutLaunch: (sid) => failWithoutLaunch(sid),
    failCopilotRowsWithoutLaunch: () => false,
    pendingWorkerPrimeTimer: { arm: () => {} },
    runtimeLogPrefix: () => '',
  };
  Object.defineProperty(deps, 'runtimeShutdownStarted', {
    get() {
      if (!made) throw new Error('runtimeShutdownStarted read while the primer was made');
      return state.shutdown;
    },
  });
  const { pendingWorkerPrimer } = createPendingWorkerPriming(deps);
  made = true;
  return { pendingWorkerPrimer, state, launched };
}

test('hands back the primer', () => {
  assert.equal(typeof harness().pendingWorkerPrimer, 'function');
});

test('launches no worker once the shutdown began', async () => {
  const { pendingWorkerPrimer, state, launched } = harness();
  state.shutdown = true;
  await pendingWorkerPrimer('test');
  assert.deepEqual(launched, []);
});

test('launches no worker while the relay waits for its workers to stop, and again after', async (t) => {
  t.after(() => setRelayStoppingWorkers(false));
  const { pendingWorkerPrimer, launched } = harness();
  setRelayStoppingWorkers(true);
  await pendingWorkerPrimer('test');
  assert.deepEqual(launched, []);
  setRelayStoppingWorkers(false);
  await pendingWorkerPrimer('test');
  assert.deepEqual(launched, ['session-1']);
});
