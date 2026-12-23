// Dead-worker detection, as the runtime wires it: a worker that dies mid-turn
// is found by its socket's close (a grace, then the liveness probe) or by
// the periodic sweep, and its turns are recovered
// (recoverDeadWorkerProcessingRows: a continuation torn down, a consumed row
// failed, an archived chat's or a stopped turn failed, the rest requeued to
// the same owner), its stranded sub-agent runs closed, and whoever watches
// its sessions told (noteWorkerDeathForEvents). The runtime makes one, where
// the section stands, and hands the close handler to the worker socket
// service and the sweep to its timer. The runtime constants and hoisted
// functions it reads are set when it is made and never change, so they are
// read then; the shutdown flag, the activity tracker and the relay event
// service (assigned later) and the detached-worker watch and the worker
// socket service (made later) are read from deps at each call. The liveness
// probe and the sweep's in-flight flag have one instance each, owned here.

import { settleFailedRowControlsAndCards } from '../repositories/message-repository.mjs';
import { mapSubagentRunHeader } from './subagent-timeline-service.mjs';
import { createWorkerSessionLiveness } from './worker-session-liveness.mjs';

export function createDeadWorkerDetection(deps) {
  const {
    db,
    stmts,
    io,
    MAX_REQUEUE_RETRIES,
    sessionWorkerRegistry,
    sessionWorkerSupervisor,
    sessionWorkerProcessInspector,
    isProcessAlive,
    resolveConversationRecord,
    staleTurnRecovery,
    failRecoveredRowTerminally,
    failConsumedRowTerminally,
    announceCancelledQuestions,
    noteRestartTurnOutcome,
    addMsIso,
    wakeSessionWorkerQueue,
    runtimeLogPrefix,
  } = deps;

  /** A worker died: its tasks are gone, and whoever watches its sessions hears of it. */
  function noteWorkerDeathForEvents(sessionId, conversationIds, reason) {
    const ids = new Set((conversationIds || []).map((id) => String(id || '').trim()).filter(Boolean));
    if (!ids.size) {
      const conversation = resolveConversationRecord({ conversationId: sessionId, sdkSessionId: sessionId });
      if (conversation?.id) ids.add(String(conversation.id));
    }
    for (const conversationId of ids) {
      try {
        deps.sessionActivityTracker?.noteWorkerDied(conversationId);
        deps.relayEventService?.noteError({ conversationId, kind: 'worker_died', message: `the session's worker process ended (${reason})` });
      } catch {}
    }
  }

  const WORKER_DEATH_GRACE_MS = 15_000;

  // The probe the archive shares (services/worker-session-liveness.mjs).
  const workerSessionLiveness = createWorkerSessionLiveness({
    hasLiveWorkerSocket: (sid) => deps.sessionWorkerWebSocketService?.hasLiveWorkerSocket?.(sid) === true,
    getWorkerPid: (sid) => sessionWorkerRegistry?.getWorker?.(sid)?.pid,
    isPidAlive: isProcessAlive,
    findProcessForSession: (sid) => sessionWorkerProcessInspector?.findProcessForSessionAsync?.(sid),
  });
  // A process list that cannot answer ('unknown') is not alive: the turn is recovered.
  async function isWorkerSessionProcessAlive(sessionId, hintPid = null) {
    return (await workerSessionLiveness.probe(sessionId, { hintPid })) === 'alive';
  }

  // Runs a dead worker can no longer end: marked failed, each with the full
  // header and its own turn's messageId, so an open page settles the row
  // without a reload (the browser drops a status event it cannot place).
  function closeStrandedSubagentRuns(runs, queueMessageId = null) {
    if (!runs.length) return;
    const nowIso = new Date().toISOString();
    for (const run of runs) {
      stmts.updateSubagentRunStatus?.run?.('failed', nowIso, nowIso, run.id);
      const closed = stmts.getSubagentRun?.get?.(run.id) || { ...run, status: 'failed', completed_at: nowIso };
      const header = mapSubagentRunHeader(closed, { stoppable: false });
      if (header) {
        io.emit('subagent_status', {
          ...header,
          timestamp: nowIso,
          queueMessageId: queueMessageId || header.messageId,
          reconciled: true,
        });
      }
    }
  }

  function recoverDeadWorkerProcessingRows(sessionId, reason) {
    const sid = String(sessionId || '').trim();
    if (!sid) return 0;
    // A background agent outlives its turn, so its run is closed with the
    // worker rather than with a processing row (its turn is usually done).
    closeStrandedSubagentRuns(stmts.listRunningBackgroundSubagentRunsForSession?.all?.(sid, sid) || []);
    const rows = stmts.listProcessingRowsForOwner?.all?.(sid) || [];
    if (!rows.length) return 0;
    noteWorkerDeathForEvents(sid, rows.map((row) => row.conversation_id), reason);
    let recovered = 0;
    const requeueAt = addMsIso(2_000);
    for (const row of rows) {
      if (String(row.kind || '') === 'continuation') {
        // No user prompt to replay: a dead worker's continuation is torn down,
        // and its background agent's interview cards and Stops with it.
        const cardIds = db.transaction(() => (stmts.dropStaleContinuation.run(row.id).changes ? settleFailedRowControlsAndCards(stmts, row.id, new Date().toISOString()) : []))();
        io.emit('message_status', { messageId: row.id, conversationId: row.conversation_id, status: 'failed' });
        announceCancelledQuestions(cardIds);
        noteRestartTurnOutcome(row, 'cut');
        continue;
      }
      if (row.consumed_at) {
        failConsumedRowTerminally(row, `worker-died-${reason}`);
        noteRestartTurnOutcome(row, 'cut');
        continue;
      }
      // Per row, read after the liveness probe: the owner's rows span chats,
      // and a requeue in an archived one would wait unclaimed for good.
      if (staleTurnRecovery.failIfArchived(row, `worker-died-${reason}`)) continue;
      if (Number(row.retry_count || 0) + 1 >= MAX_REQUEUE_RETRIES) {
        failRecoveredRowTerminally(row, `worker-died-${reason}`);
        noteRestartTurnOutcome(row, 'failed');
        continue;
      }
      // A tool had started: it may have run partly, so it is not run again.
      if (staleTurnRecovery.failIfToolStarted?.(row, `worker-died-${reason}`)) continue;
      // The user's Stop still waits for this turn: no replay.
      if (staleTurnRecovery.failIfStopRequested(row, `worker-died-${reason}`)) continue;
      // The dead worker's subagent runs can never be terminated by the replay
      // (fresh worker, fresh call ids) — close them out now.
      closeStrandedSubagentRuns(stmts.listRunningSubagentRunsByQueueMessage?.all?.(row.id) || [], row.id);
      stmts.recoverProcessingRowKeepOwner?.run?.(requeueAt, row.id);
      io.emit('message_status', { messageId: row.id, conversationId: row.conversation_id, status: 'pending' });
      noteRestartTurnOutcome(row, 'requeued');
      recovered += 1;
    }
    if (recovered > 0) {
      io.emit('queue_updated', { recovered, reason: `worker-died:${reason}` });
    }
    sessionWorkerSupervisor?.markError?.(sid, `worker-died:${reason}`);
    // The rows stay owned, so the primer is what respawns their worker.
    wakeSessionWorkerQueue(`worker-died:${reason}`);
    return recovered;
  }

  function handleWorkerSocketClosed({ sessionId, pid = null } = {}) {
    if (deps.runtimeShutdownStarted) return;
    const sid = String(sessionId || '').trim();
    if (!sid) return;
    deps.detachedWorkerWatch.noteSocketEnded(sid);
    const owned = stmts.listProcessingRowsForOwner?.all?.(sid) || [];
    // A dead worker's steering snapshot must not keep holding the composer even
    // when it owned no rows (the hold can outlive them, e.g. a continuation's).
    const heldSteering = Boolean(sessionWorkerRegistry?.getWorker?.(sid)?.steering);
    // Background agents run between turns too: a worker that dies then owns no
    // row, but its agents' runs still read "running".
    const backgroundRuns = () => stmts.listRunningBackgroundSubagentRunsForSession?.all?.(sid, sid) || [];
    if (!owned.length && !heldSteering && !backgroundRuns().length) return;
    const timer = setTimeout(async () => {
      try {
        if (deps.runtimeShutdownStarted) return;
        if (await isWorkerSessionProcessAlive(sid, pid)) return; // reconnect or socket flap
        sessionWorkerRegistry?.clearSteering?.(sid);
        const stillOwned = stmts.listProcessingRowsForOwner?.all?.(sid) || [];
        if (!stillOwned.length) {
          const stranded = backgroundRuns();
          closeStrandedSubagentRuns(stranded);
          if (stranded.length) noteWorkerDeathForEvents(sid, stranded.map((run) => run.conversation_id), 'socket-close');
          return;
        }
        console.warn(`${runtimeLogPrefix()}WORKER DIED session=${sid.slice(0, 8)} rows=${stillOwned.length} trigger=socket-close — recovering owned turns`);
        recoverDeadWorkerProcessingRows(sid, 'socket-close');
      } catch (error) {
        console.warn(`${runtimeLogPrefix()}WORKER DEATH check failed session=${sid.slice(0, 8)} err=${error?.message || error}`);
      }
    }, WORKER_DEATH_GRACE_MS);
    timer.unref?.();
  }

  // One sweep at a time: a slow process list must not pile sweeps up.
  let deadWorkerSweepInFlight = false;
  async function sweepDeadWorkerProcessingRows() {
    if (deps.runtimeShutdownStarted) return 0;
    if (deadWorkerSweepInFlight) return 0;
    deadWorkerSweepInFlight = true;
    try {
      return await sweepDeadWorkerProcessingRowsOnce();
    } finally {
      deadWorkerSweepInFlight = false;
    }
  }

  async function sweepDeadWorkerProcessingRowsOnce() {
    const owners = stmts.listProcessingOwnerSessionIds?.all?.(25) || [];
    let recovered = 0;
    for (const owner of owners) {
      const sid = String(owner?.sdk_session_id || '').trim();
      if (!sid) continue;
      // The owners share one list: the inspector caches it for a moment.
      if (await isWorkerSessionProcessAlive(sid)) continue;
      console.warn(`${runtimeLogPrefix()}WORKER DEAD session=${sid.slice(0, 8)} trigger=sweep — recovering owned turns`);
      recovered += recoverDeadWorkerProcessingRows(sid, 'sweep');
    }
    return recovered;
  }

  return { isWorkerSessionProcessAlive, recoverDeadWorkerProcessingRows, handleWorkerSocketClosed, sweepDeadWorkerProcessingRows };
}
