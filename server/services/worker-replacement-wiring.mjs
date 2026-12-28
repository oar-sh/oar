// Worker replacement, as the runtime wires it: the one replacement fence the
// deliveries check, the two replacements over it (the Claude billing swap's
// and the worker recycle's), the billing swap service, the worker recycle
// service with its stuck note, a worker's hello, and the archived sessions'
// sweep at start. The runtime makes one, where this code stood. The runtime
// constants and hoisted functions it reads are set when it is made and never
// change, so they are read then; the shutdown flag is read from deps at each
// call. The fence, both replacements, the swap service and the recycle
// service have one instance each, owned by the object this returns.

import { randomUUID as uuidv4 } from 'crypto';
import { createClaudeBillingSwapService } from './claude-billing-swap-service.mjs';
import { createWorkerReplacement, createWorkerReplacementFence } from './worker-replacement.mjs';
import { sessionLaunchMutex } from './session-launch-mutex-service.mjs';
import { createWorkerRecycleService, sweepArchivedWorkers, workerRecycleStuckNoteText } from './worker-recycle-service.mjs';
import { staleWorkerLosesAgentSdk } from './agent-sdk-launch-gate.mjs';
import { agentSdkFromCheckout } from './agent-sdk-paths.mjs';
import { agentSdkForWorkerKind, killTmuxSession } from './session-worker-launch-service.mjs';
import { stopSessionWorkerProcesses } from './session-worker-stop-service.mjs';
import { createIdleStopExemptions, createIdleWorkerStopService, recordIdleStopEvent } from './idle-worker-stop-service.mjs';

export function createWorkerReplacementWiring(deps) {
  const {
    db,
    stmts,
    io,
    BUILD_ID,
    sessionWorkerRegistry,
    sessionWorkerSupervisor,
    sessionWorkerProcessInspector,
    readWorkerProcessIdentity,
    isProcessAlive,
    claudeBillingSwitchService,
    failCopilotRowsWithoutLaunch,
    queueCounts,
    wakeSessionWorkerQueue,
    runtimeLogPrefix,
  } = deps;

  // The Claude billing switch's worker swap (services/
  // claude-billing-swap-service.mjs): a Claude chat's next row of the other
  // billing is refused to the worker it has, which is replaced, once idle, by
  // one of the row's kind. The old one is stopped like the kill route does, and
  // the new one launched only once every process of the session is gone
  // (services/worker-replacement.mjs, which the worker recycle below shares).
  // The two get one instance each so a failed stop's warning names the caller.
  // They share one replacement fence, the one the deliveries check (the socket
  // delivery in services/worker-socket-delivery.mjs and /api/pending): a process being replaced is handed no
  // work. The worker recycle raises it; the billing swap does not, since its
  // own delivery fence already keeps the other billing's rows from the old
  // worker.
  // A lifted fence (the replacement launched, or its stop failed and the old
  // worker serves again) hands out what waited behind it.
  const workerReplacementFence = (() => {
    const fence = createWorkerReplacementFence();
    return {
      ...fence,
      release(sid, pid) {
        const released = fence.release(sid, pid);
        if (released) wakeSessionWorkerQueue('replacement-fence-lifted');
        return released;
      },
    };
  })();
  function createRuntimeWorkerReplacement(tag) {
    return createWorkerReplacement({
      registry: sessionWorkerRegistry,
      supervisor: sessionWorkerSupervisor,
      processInspector: sessionWorkerProcessInspector,
      stopSessionWorkerProcesses,
      isProcessAlive,
      readProcessIdentity: readWorkerProcessIdentity,
      killTmuxSession,
      logger: console,
      logPrefix: () => `${runtimeLogPrefix()}${tag} `,
      fence: workerReplacementFence,
      refuseLaunch: (sid) => (failCopilotRowsWithoutLaunch(sid) ? 'COPILOT_SWITCHED_OFF' : null),
    });
  }
  // A stop that fails backs off (the swap service retries it) and clears the
  // killed marker, so the session's worker, alive or relaunched, keeps asking
  // for work meanwhile. The fence still keeps the other billing's rows from it.
  const billingSwapWorkerReplacement = createRuntimeWorkerReplacement('BILLING SWAP');
  const claudeBillingSwapService = createClaudeBillingSwapService({
    getWorker: (sid) => sessionWorkerRegistry?.getWorker?.(sid) || null,
    // A row the session claimed and has not finished: never stopped under it.
    hasRunningTurn: (sid) => (stmts.listProcessingRowsForOwner?.all?.(sid) || []).length > 0,
    stopWorker: billingSwapWorkerReplacement.stopWorker,
    launchWorker: billingSwapWorkerReplacement.launchWorker,
    onStuck: ({ conversationId, rowBilling, attempts, reason }) => {
      if (!conversationId) return;
      const at = new Date().toISOString();
      const messageId = uuidv4();
      const cause = reason === 'probe'
        ? `the relay cannot tell whether the old Claude process still runs a turn (${attempts} tries)`
        : `the old Claude process did not stop (${attempts} tries)`;
      const text = `⚠️ Could not restart the session on the ${rowBilling === 'claude-api' ? 'Claude API key' : 'Claude subscription'}: `
        + `${cause}. The relay keeps trying; switching the billing back runs the queued messages on the old process.`;
      try {
        db.transaction(() => {
          stmts.insertMsg.run(messageId, conversationId, 'assistant', text, null, null, null, at, null, null, null);
          stmts.setMessageKind?.run?.('billing-switch-stuck', messageId);
          stmts.updateConvTime?.run?.(at, conversationId);
        })();
        io.emit('assistant_message', {
          conversationId,
          messageId,
          message: { id: messageId, role: 'assistant', text, kind: 'billing-switch-stuck', model: null, mode: null, attachments: [], timestamp: at },
        });
      } catch (error) {
        console.warn(`[claude-billing] stuck note failed: ${error?.message || error}`);
      }
    },
    onPendingChange: ({ conversationId }) => {
      if (!conversationId) return;
      io.emit('conversation_billing', { conversationId, billing: claudeBillingSwitchService.billingState(conversationId) });
    },
    logger: console,
  });

  // Whether a worker's session is one the relay keeps no worker for: its
  // conversation is archived (or deleted), or there is no conversation behind
  // the session at all. A conversation in use found either way (the runtime
  // session's, or the one naming the session id) keeps its worker: a session
  // is never stopped for good on a missing link alone.
  function isWorkerSessionArchived(sid) {
    const runtime = stmts.getRuntimeSessionBySdkSessionId?.get?.(sid) || null;
    const viaRuntime = runtime?.conversation_id ? (stmts.getConvAnyStatus?.get?.(runtime.conversation_id) || null) : null;
    const viaSessionId = stmts.getConvBySdkSessionId?.get?.(sid) || null;
    const inUse = (conversation) => Boolean(conversation)
      && Number(conversation.archived || 0) !== 1
      && String(conversation.status || '').trim().toLowerCase() !== 'deleted';
    return !inUse(viaRuntime) && !inUse(viaSessionId);
  }

  // The worker recycle (services/worker-recycle-service.mjs): a worker that
  // runs older code than this relay (another build id, or none stated) is
  // replaced between turns by one on this relay's code; an archived session's
  // is stopped for good. Its own replacement instance, so a failed stop says
  // WORKER RECYCLE rather than BILLING SWAP.
  const recycleWorkerReplacement = createRuntimeWorkerReplacement('WORKER RECYCLE');

  // The chat's note for a recycle that stays stuck (stuckAfter failed tries),
  // written as the billing swap's is: the warning alone is only in the log, and
  // a worker the relay cannot stop goes on serving the chat from old code.
  function workerSessionConversationId(sid) {
    const runtime = stmts.getRuntimeSessionBySdkSessionId?.get?.(sid) || null;
    return String(runtime?.conversation_id || stmts.getConvBySdkSessionId?.get?.(sid)?.id || '').trim() || null;
  }

  function noteWorkerRecycleStuck(stuck = {}) {
    // An archived chat keeps no worker and is not read: the log's warning is enough.
    if (stuck.archived) return;
    const conversationId = workerSessionConversationId(stuck.sdkSessionId);
    if (!conversationId) return;
    const at = new Date().toISOString();
    const messageId = uuidv4();
    const text = workerRecycleStuckNoteText(stuck);
    db.transaction(() => {
      stmts.insertMsg.run(messageId, conversationId, 'assistant', text, null, null, null, at, null, null, null);
      stmts.setMessageKind?.run?.('worker-recycle-stuck', messageId);
      stmts.updateConvTime?.run?.(at, conversationId);
    })();
    io.emit('assistant_message', {
      conversationId,
      messageId,
      message: { id: messageId, role: 'assistant', text, kind: 'worker-recycle-stuck', model: null, mode: null, attachments: [], timestamp: at },
    });
  }
  // From the supervisor's lifecycle, not its firstObservedHeartbeatAt: that is
  // set only for a worker it launched itself, and the workers that reconnect
  // after a relay restart (the ones most likely stale) never get it.
  function sessionWorkerHasHeartbeated(sid) {
    const lc = sessionWorkerSupervisor.getLifecycleState(sid);
    return !!lc?.lastHeartbeatAt && !lc?.awaitingHeartbeat;
  }
  const queuedPromptSql = (() => {
    try {
      return db.prepare(`SELECT 1 AS found FROM queue WHERE conversation_id = ? AND status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?) LIMIT 1`);
    } catch { return null; }
  })();
  const workerRecycleService = createWorkerRecycleService({
    relayBuildId: BUILD_ID,
    listWorkers: () => sessionWorkerRegistry.listWorkers(),
    getWorker: (sid) => sessionWorkerRegistry.getWorker(sid),
    // A row the session claimed and has not finished: never stopped under it.
    hasRunningTurn: (sid) => (stmts.listProcessingRowsForOwner?.all?.(sid) || []).length > 0,
    hasHeartbeated: sessionWorkerHasHeartbeated,
    isArchived: (sid) => isWorkerSessionArchived(sid),
    // The session's last delivery or turn end, for a worker that does not say
    // whether its CLI child runs (message-repository getOwnerLastActivityAt).
    quietSince: (sid) => {
      const at = Date.parse(stmts.getOwnerLastActivityAt?.get?.(sid)?.last_activity_at || '');
      return Number.isFinite(at) ? at : null;
    },
    // The relay's own view of the session's turn and tasks (Monitors too),
    // for the safe point of a worker whose CLI child runs; read at the call.
    describeActivity: (sid) => {
      const conversationId = workerSessionConversationId(sid);
      return conversationId ? deps.sessionActivityTracker?.describe?.(conversationId) || null : null;
    },
    // A prompt waiting for the session, deliverable now: the gap before it
    // is the safe point, with no settle.
    hasQueuedPrompt: (sid) => {
      const conversationId = workerSessionConversationId(sid);
      return Boolean(conversationId && queuedPromptSql?.get?.(conversationId, new Date().toISOString()));
    },
    stopWorker: recycleWorkerReplacement.stopWorker,
    launchWorker: recycleWorkerReplacement.launchWorker,
    fence: recycleWorkerReplacement.fence,
    // The stop and the launch under the per-session launch mutex the Change
    // CWD relaunch and the launch route take (conversation-settings-routes.mjs, host-routes.mjs).
    runExclusive: (sid, fn) => sessionLaunchMutex.runExclusive(sid, fn),
    // The kinds the launch gate gives an agent SDK: once stale, recycled
    // without waiting for their CLI child, and fenced until then.
    isAgentSdkWorker: (worker) => staleWorkerLosesAgentSdk(worker?.kind, { sdkForWorkerKind: agentSdkForWorkerKind, fromCheckout: (sdk) => agentSdkFromCheckout(sdk) }),
    // A recycle stuck for stuckAfter tries: a note in the chat.
    onStuck: (stuck) => noteWorkerRecycleStuck(stuck),
    // A launch that names the stopped worker's pid: the stopped process, or a
    // new one that got its pid (another start time).
    readProcessIdentity: (pid) => readWorkerProcessIdentity(pid, { fresh: true }),
    logger: console,
  });

  // The idle stop (services/idle-worker-stop-service.mjs): the worker of a
  // session idle for the time Settings sets is stopped as the kill route
  // stops it; the session stays, and its next message starts a worker again.
  // Its own replacement instance, so a failed stop says IDLE STOP.
  const idleStopWorkerReplacement = createRuntimeWorkerReplacement('IDLE STOP');
  const idleStopExemptions = createIdleStopExemptions(db);
  const queuedWorkSql = (() => {
    try {
      return db.prepare(`SELECT 1 AS found FROM queue WHERE conversation_id = ? AND status IN ('pending', 'processing', 'parked') LIMIT 1`);
    } catch { return null; }
  })();
  const pendingQuestionSql = (() => {
    try {
      return db.prepare(`SELECT 1 AS found FROM relay_questions WHERE conversation_id = ? AND status = 'pending' LIMIT 1`);
    } catch { return null; }
  })();
  const idleWorkerStopService = createIdleWorkerStopService({
    getIdleStopHours: () => deps.getIdleStopHours?.() ?? 0,
    supervisor: sessionWorkerSupervisor,
    conversationIdFor: (sid) => workerSessionConversationId(sid),
    hasQueuedWork: (sid) => {
      if ((stmts.listProcessingRowsForOwner?.all?.(sid) || []).length > 0) return true;
      const conversationId = workerSessionConversationId(sid);
      return Boolean(conversationId && queuedWorkSql?.get?.(conversationId));
    },
    hasPendingQuestion: (conversationId) => Boolean(pendingQuestionSql?.get?.(conversationId)),
    describeActivity: (conversationId) => deps.sessionActivityTracker?.describe?.(conversationId) || null,
    lastDeliveryAt: (sid) => stmts.getOwnerLastActivityAt?.get?.(sid)?.last_activity_at || null,
    exemptionFor: (conversationId) => idleStopExemptions.exemptionFor(conversationId),
    stopWorker: (sid, options) => idleStopWorkerReplacement.stopWorker(sid, options),
    fence: workerReplacementFence,
    runExclusive: (sid, fn) => sessionLaunchMutex.runExclusive(sid, fn),
    // The stop's killed marker goes, as a failed stop's does: the next message,
    // event or schedule starts a worker at once, not after the kill grace.
    afterStop: (sid) => sessionWorkerSupervisor?.clearRestartSchedule?.(sid, { resetKilledMarker: true }),
    isShuttingDown: () => deps.runtimeShutdownStarted === true,
    // The relay event session_idle_stopped, read at the call (the relay event
    // service is made after this wiring).
    onStopped: recordIdleStopEvent({ relayEventService: () => deps.relayEventService, stmts }),
    logger: console,
  });
  // A worker's hello, before the hello's own request for work: the registry
  // learns the process, its kind and its build id (a relay that just started
  // has no entry yet, and the delivery would register the process without its
  // build id), and the recycle sweeps, so a stale worker on an agent SDK is
  // fenced before anything is handed to it.
  function noteSessionWorkerHello({ sessionId, pid, kind = null, buildId = null } = {}) {
    if (deps.runtimeShutdownStarted) return;
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    // A killed session's worker is registered by nothing, as the delivery
    // leaves it unregistered.
    if (sessionWorkerSupervisor?.isKillBlocked?.(sid) !== true) {
      const statedPid = Number.isInteger(Number(pid)) && Number(pid) > 0 ? Number(pid) : null;
      let worker = sessionWorkerRegistry?.getWorker?.(sid) || null;
      // No entry, or one with no process behind it (a launch the agent SDK
      // gate deferred leaves 'new'): the process saying hello is the session's
      // worker, ready, as its first heartbeat would make it (/api/heartbeat).
      if (!worker || worker.status === 'new' || (!worker.workerId && !worker.pid)) {
        worker = sessionWorkerRegistry?.upsertWorker?.({
          ...(worker || {}),
          sdkSessionId: sid,
          workerId: worker?.workerId || `worker-${sid.slice(0, 8)}`,
          status: 'ready',
          pid: statedPid || worker?.pid || null,
          queueDepth: Math.max(0, Number(queueCounts?.().pendingCount || 0)),
        }) || null;
      } else if (statedPid && worker.pid !== statedPid) {
        worker = sessionWorkerRegistry?.upsertWorker?.({ ...worker, sdkSessionId: sid, pid: statedPid, status: worker.status || 'ready' }) || null;
      }
      // Stated for the process just registered, in an upsert of its own: the
      // registry drops a build id that comes with a new pid and equals the old
      // entry's (the old process's, spread in).
      if (worker && ((kind && worker.kind !== kind) || (buildId && worker.buildId !== buildId))) {
        sessionWorkerRegistry?.upsertWorker?.({ ...worker, ...(kind ? { kind } : {}), ...(buildId ? { buildId } : {}) });
      }
    }
    void workerRecycleService.sweepNow();
  }

  // Once at start, after the restart's own worker reconnects settled: what
  // still runs for an archived conversation is stopped and stays stopped.
  // Through the recycle's replacement, one session at a time; never throws.
  async function sweepArchivedSessionWorkersAtStart() {
    if (deps.runtimeShutdownStarted) return null;
    // The first lookup reads the process list afresh; the rest share it for the
    // inspector's cache moment, so a long archive costs one read, not one each.
    let freshRead = true;
    return sweepArchivedWorkers({
      listArchivedSessionIds: () => (stmts.listArchivedRuntimeSessionIds?.all?.() || []).map((row) => row?.sdk_session_id),
      hasLiveProcess: async (sid) => {
        if (deps.runtimeShutdownStarted) return false;
        const pid = Number(sessionWorkerRegistry?.getWorker?.(sid)?.pid);
        if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) return true;
        const fresh = freshRead;
        freshRead = false;
        return Boolean(await sessionWorkerProcessInspector?.findProcessForSessionAsync?.(sid, { fresh }));
      },
      isArchived: (sid) => isWorkerSessionArchived(sid),
      // The process the fence keeps deliveries from during the stop: the
      // registry's live pid, else the one the process list shows, else none
      // (every process of the session is fenced then).
      workerPid: async (sid) => {
        const pid = Number(sessionWorkerRegistry?.getWorker?.(sid)?.pid);
        if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) return pid;
        const found = await sessionWorkerProcessInspector?.findProcessForSessionAsync?.(sid);
        return Number(found?.processId) || null;
      },
      stopWorker: recycleWorkerReplacement.stopWorker,
      // Guarded as the recycle's archived stop is: a message that unarchives
      // the session meanwhile must not start a turn on the process being
      // stopped.
      fence: workerReplacementFence,
      runExclusive: (sid, fn) => sessionLaunchMutex.runExclusive(sid, fn),
      logger: console,
    });
  }

  return {
    workerReplacementFence,
    claudeBillingSwapService,
    sessionWorkerHasHeartbeated,
    workerRecycleService,
    idleWorkerStopService,
    noteSessionWorkerHello,
    sweepArchivedSessionWorkersAtStart,
  };
}
