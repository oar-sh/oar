// The pending rows' worker primer, as the runtime wires it: the sessions
// with pending rows get their worker launched, unless the relay shuts down
// (or waits for its workers to stop first),
// is a test relay, or the session is kill-blocked; a session whose worker
// could only refuse its rows (Claude API cannot run a turn, Copilot is off)
// has them failed instead, and the rows of gone conversations are failed
// first. The runtime makes one, where this code stood. What it reads is set
// when it is made and never changes, so it is read then; the shutdown flag is
// read from deps at each call. The primer has one instance, made here.

import { failRowsOfGoneConversations } from './ownerless-queue-rows.mjs';
import { isCliSpawnDisabled } from './session-worker-launch-service.mjs';
import { isRelayStoppingWorkers } from './session-worker-stop-service.mjs';
import { createPendingWorkerPrimer } from './queue-waker.mjs';

export function createPendingWorkerPriming(deps) {
  const {
    db,
    stmts,
    io,
    sessionWorkerLaunchEnv,
    sessionWorkerSupervisor,
    failClaudeApiRowsWithoutLaunch,
    failCopilotRowsWithoutLaunch,
    pendingWorkerPrimeTimer,
    runtimeLogPrefix,
  } = deps;

  // No next_attempt_at filter in the listing: rows sitting in retry backoff
  // still need their worker warm, otherwise the poll wins the race the moment
  // the backoff matures and the turn executes on the wrong provider.
  const pendingWorkerPrimer = createPendingWorkerPrimer({
    failGoneRows: () => failRowsOfGoneConversations({ db, stmts, emit: (event, payload) => io.emit(event, payload), log: (line) => console.warn(`${runtimeLogPrefix()}${line}`) }),
    isEnabled: () => !deps.runtimeShutdownStarted
      && !isRelayStoppingWorkers()
      // A test relay launches no worker, so it primes none either.
      && !isCliSpawnDisabled(sessionWorkerLaunchEnv)
      && typeof sessionWorkerSupervisor?.ensureWorker === 'function'
      && typeof stmts.listPendingWorkerOwnerSessionIds?.all === 'function',
    listPendingOwnerSessionIds: (limit) => stmts.listPendingWorkerOwnerSessionIds.all(limit),
    isKillBlocked: (sid) => sessionWorkerSupervisor?.isKillBlocked?.(sid) === true,
    failRowsWithoutLaunch: (sid) => failClaudeApiRowsWithoutLaunch(sid) || failCopilotRowsWithoutLaunch(sid),
    ensureWorker: (sid) => sessionWorkerSupervisor.ensureWorker(sid),
    // Rows waiting for their worker: the maintenance pass retries until none is.
    onRowsWaiting: () => pendingWorkerPrimeTimer.arm(),
    warn: (line) => console.warn(`${runtimeLogPrefix()}${line}`),
  });

  return { pendingWorkerPrimer };
}
