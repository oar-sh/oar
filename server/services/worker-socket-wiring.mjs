// The worker socket, as the runtime wires it: the detached-worker watch (a
// worker alive without its socket while a message waits is replaced), the
// worker socket service (the upgrade's auth, the heartbeats, the deliveries,
// the socket's close, a worker's kind, build id and hello) and the queue
// waker over it. The runtime makes one, where this code stood, and keeps the
// queue waker in its own let, assigned from what this returns. The runtime
// constants and hoisted functions it reads are set when it is made and never
// change, so they are read then; the shutdown flag, the queue waker, the
// waker's start flag and the CLI presence (assigned or made later) are read
// from deps at each call. The watch, the socket service and the waker have
// one instance each, made here.

import { WebSocketServer } from 'ws';
import { STOP_WORKER_CONTROL_TYPE, configureSessionWorkerStop, stopSessionWorkerProcesses } from './session-worker-stop-service.mjs';
import { WORKER_STOP_GRACE_SETTING_KEY, readWorkerStopGraceSetting } from '../public/app/idle-worker-stop-setting.mjs';
import { createDetachedWorkerWatch } from './detached-worker-watch-service.mjs';
import { killTmuxSession } from './session-worker-launch-service.mjs';
import { AGENT_TOKEN_KINDS, AGENT_TOKEN_PREFIX } from '../../shared/relay-credentials.mjs';
import { createSessionWorkerWebSocketService } from './session-worker-websocket-service.mjs';
import { createQueueWaker } from './queue-waker.mjs';

export function createWorkerSocketWiring(deps) {
  const {
    stmts,
    BUILD_ID,
    httpServer,
    remotePath,
    ownerSecretStore,
    sameConversation,
    queueCounts,
    queueWakeHook,
    touchCli,
    relayRestartQueue,
    backgroundTaskStore,
    backgroundWorkView,
    resolveConversationRecord,
    sessionWorkerRegistry,
    sessionWorkerSupervisor,
    sessionWorkerProcessInspector,
    isProcessAlive,
    requestSessionWorkerSocketDelivery,
    recoverUndeliveredSessionWorkerMessage,
    handleWorkerSocketClosed,
    noteSessionWorkerHello,
    primePendingSessionWorkers,
    pendingWorkerPrimeTimer,
    wakeSessionWorkerQueue,
    runtimeLogPrefix,
  } = deps;

  // A worker alive without its socket while a message waits: replaced after a
  // grace time (see the service). Stops the way the kill route does, but only
  // names the registry's pid when the process list confirms it is the
  // session's worker, then spawns the replacement.
  async function replaceDetachedSessionWorker(sid) {
    const worker = sessionWorkerRegistry?.getWorker?.(sid) || null;
    const found = process.platform === 'win32'
      ? await sessionWorkerProcessInspector.findWindowsProcessTreeForSessionAsync(sid, { fresh: true })
      : await sessionWorkerProcessInspector.findProcessesForSessionAsync(sid, { fresh: true });
    const foundPids = new Set((found || []).map((entry) => Number(entry?.processId)));
    const stopped = await stopSessionWorkerProcesses({
      sdkSessionId: sid,
      worker: worker && foundPids.has(Number(worker.pid)) ? worker : null,
      processInspector: sessionWorkerProcessInspector,
      isPidAliveImpl: isProcessAlive,
      killTmuxSessionImpl: killTmuxSession,
    });
    if (!stopped.ok) return { ok: false, error: stopped.error || 'worker-survived-stop' };
    sessionWorkerRegistry?.removeWorker?.(sid);
    sessionWorkerSupervisor?.clearRestartSchedule?.(sid);
    sessionWorkerSupervisor?.resetHealth?.(sid, { clearFailureCount: false });
    const launched = await sessionWorkerSupervisor?.ensureWorker?.(sid);
    return { ok: launched?.ok === true, error: launched?.error || null };
  }

  function sessionHasBackgroundWork(sid) {
    if ((stmts.listRunningBackgroundSubagentRunsForSession?.all?.(sid, sid) || []).length) return true;
    if (backgroundWorkView.hasUnreportedWork(sid)) return true;
    const conversationId = resolveConversationRecord({ conversationId: sid, sdkSessionId: sid })?.id || '';
    if (backgroundTaskStore.get(sid).length || (conversationId && backgroundTaskStore.get(conversationId).length)) return true;
    return backgroundWorkView.backgroundBlockers()
      .some((blocker) => blocker.conversationId === sid || (conversationId && blocker.conversationId === conversationId));
  }

  const detachedWorkerWatch = createDetachedWorkerWatch({
    isEnabled: () => !deps.runtimeShutdownStarted
      && !relayRestartQueue.isQueued(),
    listWaitingSessionIds: () => (stmts.listPendingWorkerOwnerSessionIds?.all?.(25) || [])
      .map((row) => row?.sdk_session_id),
    hasWorkerSocket: (sid) => sessionWorkerWebSocketService.hasWorkerSocket(sid) === true,
    hasRunningTurn: (sid) => (stmts.listProcessingRowsForOwner?.all?.(sid) || []).length > 0,
    hasBackgroundWork: sessionHasBackgroundWork,
    isLaunchBlocked: (sid) => sessionWorkerSupervisor?.isKillBlocked?.(sid) === true,
    getLaunchState: (sid) => {
      const lifecycle = sessionWorkerSupervisor?.getLifecycleState?.(sid) || null;
      if (!lifecycle) return null;
      return {
        launchMode: lifecycle.launchMode,
        launchAtMs: lifecycle.launchAt ? Date.parse(lifecycle.launchAt) : null,
        awaitingHeartbeat: lifecycle.awaitingHeartbeat === true,
      };
    },
    isWorkerProcessAlive: async (sid) => Boolean(await sessionWorkerProcessInspector?.findProcessForSessionAsync?.(sid)),
    replaceWorker: replaceDetachedSessionWorker,
    log: (message) => console.warn(`${runtimeLogPrefix()}${message}`),
  });

  const sessionWorkerWebSocketService = createSessionWorkerWebSocketService({
    WebSocketServerImpl: WebSocketServer,
    httpServer,
    // An agent token opens only its own session's socket; a worker started
    // before this version still holds the owner token. Read on every upgrade.
    authorizeUpgrade: ({ token }) => {
      const value = String(token || '').trim();
      if (value.startsWith(AGENT_TOKEN_PREFIX)) {
        const agent = ownerSecretStore.verifyAgentToken(value);
        if (!agent || agent.kind !== AGENT_TOKEN_KINDS.session) return false;
        return (sessionId) => sameConversation(sessionId, agent.subject);
      }
      return ownerSecretStore.verifyOwnerToken(value);
    },
    queueCounts,
    touchCli,
    noteWorkerHeartbeat: (sessionId) => {
      sessionWorkerSupervisor?.noteSessionHeartbeat?.(sessionId);
    },
    onDeliverySendFailed: recoverUndeliveredSessionWorkerMessage,
    onWorkerSocketClosed: handleWorkerSocketClosed,
    // The CLI presence window is wider while a worker socket is open.
    onSocketCountChange: (count) => deps.cliPresence.noteWorkerSocketCount(count),
    // A row pending (in backoff too) keeps the worker prime armed, and the
    // poll primes now and then while rows wait.
    onQueueSnapshot: (snapshot) => {
      if (snapshot.pendingCount > 0) deps.queueWaker?.primeFromBackstop('backstop');
    },
    // A retry time or a usage-limit hold coming due wakes the queue on time.
    nextDueAtMs: () => {
      if (deps.runtimeShutdownStarted) return null;
      const due = stmts.nextPendingAttemptAt?.get?.(new Date().toISOString())?.due;
      const dueMs = due ? Date.parse(due) : NaN;
      return Number.isFinite(dueMs) ? dueMs : null;
    },
    onDue: (reason) => { wakeSessionWorkerQueue(reason); },
    requestWork: requestSessionWorkerSocketDelivery,
    // What a worker says it is ("claude", "claude-api", ...): the registry
    // keeps it for the billing fence and for what a response ran on.
    onWorkerKind: (sessionId, kind) => {
      const sid = String(sessionId || '').trim();
      if (!sid) return;
      const worker = sessionWorkerRegistry?.getWorker?.(sid) || null;
      if (worker && worker.kind !== kind) sessionWorkerRegistry?.upsertWorker?.({ ...worker, kind });
    },
    // The build id a worker says it started on: the registry keeps it so a
    // worker on older code can be told from one on the relay's.
    onWorkerBuildId: (sessionId, buildId) => {
      const sid = String(sessionId || '').trim();
      if (!sid) return;
      const worker = sessionWorkerRegistry?.getWorker?.(sid) || null;
      if (worker && worker.buildId !== buildId) sessionWorkerRegistry?.upsertWorker?.({ ...worker, buildId });
    },
    // Registers the process and runs the recycle's sweep before the hello's
    // request for work (noteSessionWorkerHello).
    onWorkerHello: noteSessionWorkerHello,
    // Sent in server.hello, so a worker on other code can say so in its log.
    buildId: BUILD_ID,
    isWorkerProcessAlive: (pid) => isProcessAlive(Number(pid)),
    pathPrefix: remotePath,
    // A backstop under the queue's own wakes; the poll every 500 ms it was
    // when those cannot be installed.
    pollIntervalMs: queueWakeHook.installed ? 10_000 : 500,
    logger: console,
  });
  // Every stop of a session worker asks the worker first over its socket and
  // gives it the grace period of Settings (worker_stop_grace_ms) to end on its
  // own (session-worker-stop-service.mjs); read at each stop.
  configureSessionWorkerStop({
    requestStop: (sid) => sessionWorkerWebSocketService.sendControlToSession(sid, { type: STOP_WORKER_CONTROL_TYPE }) === true,
    getGraceMs: () => readWorkerStopGraceSetting(stmts.getAppSetting?.get?.(WORKER_STOP_GRACE_SETTING_KEY)?.value),
  });
  const queueWaker = createQueueWaker({
    prime: (reason) => primePendingSessionWorkers(reason),
    notify: (reason) => {
      sessionWorkerWebSocketService.notifyQueueChanged(reason).catch((error) => {
        console.warn(`${runtimeLogPrefix()}QUEUE WAKE failed reason=${reason} err=${error?.message || error}`);
      });
    },
    armPrime: () => pendingWorkerPrimeTimer.arm(),
    isReady: () => deps.queueWakeStarted && !deps.runtimeShutdownStarted,
    warn: (line) => console.warn(`${runtimeLogPrefix()}${line}`),
  });

  return { detachedWorkerWatch, sessionWorkerWebSocketService, queueWaker };
}
