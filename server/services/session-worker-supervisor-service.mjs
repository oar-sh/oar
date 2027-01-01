'use strict';

import { isRelayStoppingWorkers } from './session-worker-stop-service.mjs';

function normalizeSessionId(value) {
  const text = String(value || '').trim();
  return text || null;
}

const ACTIVE_WORKER_STATUSES = new Set(['ready', 'processing', 'starting']);
// Failed turns in a row that keep a session in the error state until one completes.
export const TURN_FAILURE_STREAK_ERROR = 2;

function hasWorkerIdentity(worker) {
  if (!worker || typeof worker !== 'object') return false;
  const workerId = String(worker.workerId || '').trim();
  const pid = Number(worker.pid);
  return workerId.length > 0 || (Number.isInteger(pid) && pid > 0);
}

function toSafeNowMs(nowFn) {
  const value = Number(nowFn());
  return Number.isFinite(value) ? value : Date.now();
}

function clampInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

function defaultIsPidAlive(pidValue) {
  const pid = Number(pidValue);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = String(error?.code || '').trim().toUpperCase();
    if (code === 'EPERM') return true;
    return false;
  }
}

function normalizePendingQuestionSessionIds(value) {
  if (!value) return new Set();
  if (value instanceof Set) {
    return new Set(Array.from(value)
      .map((sid) => normalizeSessionId(sid))
      .filter(Boolean));
  }
  if (!Array.isArray(value)) return new Set();
  return new Set(value
    .map((sid) => normalizeSessionId(sid))
    .filter(Boolean));
}

function hasStartupFailureReason(lifecycle) {
  const reason = String(lifecycle?.degradedReason || '').trim().toLowerCase();
  return reason === 'startup-heartbeat-timeout' || reason === 'stale-pid';
}

export function createSessionWorkerSupervisor({
  registry,
  spawnWorker = null,
  now = () => Date.now(),
  maxRestartRetries = 5,
  restartBackoffBaseMs = 1_000,
  restartBackoffMaxMs = 30_000,
  // Exhausted is not for ever: what failed the launches can be gone — a
  // process list the relay could not read for an hour was (2026-10-01) — and
  // the pending work would otherwise wait for a hand-made launch or a relay
  // restart. One more launch is allowed this long after the last failure; a
  // failure exhausts the session again at once. 0 keeps it exhausted.
  restartExhaustedRetryAfterMs = 60_000,
  // ...and not for longer than this after the first exhaustion: then the
  // session stays exhausted until a launch is asked for (the Retry button,
  // the launch or kill route, a relay restart). 0 retries without end.
  restartExhaustedRetryWindowMs = 10 * 60_000,
  // Told about launch episodes, for the note in the conversation:
  // ({ type: 'exhausted' | 'retry-failed' | 'stopped' | 'launched', sdkSessionId, lifecycle }).
  onLaunchState = null,
  // Whether every worker of this relay says its kind (heartbeat, socket
  // hello); a function, asked at each reuse. Unset: no worker has to.
  workersStateTheirKind = null,
  // What the process at a pid is: (pid) → { pid, startTime, commandLine }
  // or null (createProcessIdentityReader). Asked for a process that
  // registered by itself and never said its kind, until a read tells what it
  // is, so a worker of an earlier version is reused and only a process that
  // is no session worker is not. Unset: such a process is never reused.
  readProcessIdentity = null,
  idleEvictionMs = 0,
  // Copilot-kind workers boot a full CLI (auth, model catalog, workspace scan)
  // before their extension can heartbeat; measured median is ~35s. A 30s
  // timeout marked those still-booting workers as startup failures and killed
  // them mid-boot, so the turn paid a second cold start. Pid liveness is still
  // the fast path for genuinely dead workers.
  heartbeatTimeoutMs = 90_000,
  degradedRecoveryGraceMs = 10_000,
  // Long enough to keep a kill from racing an in-flight ensureWorker respawn,
  // short enough that stopping a turn and immediately sending a new message
  // does not add 30s in front of the worker's boot.
  killBlockGraceMs = 3_000,
  // A kill's block on new launches and deliveries for the session ended (its
  // grace ran out, or the marker was cleared): (sessionId). The relay hands
  // out what waited for it.
  onKillBlockLifted = null,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  isPidAlive = defaultIsPidAlive,
  diagnosticPlanReference = null,
  log = null,
} = {}) {
  if (!registry) {
    throw new Error('createSessionWorkerSupervisor requires registry');
  }

  const pendingStarts = new Map();
  const lifecycleBySession = new Map();
  // sessionId → the timer that reports the end of its kill block.
  const killBlockTimers = new Map();
  // sessionId → ms its current kill block holds past killGraceMs.
  const killBlockExtraMs = new Map();
  const retryLimit = Math.max(0, clampInt(maxRestartRetries, 5));
  const backoffBaseMs = Math.max(1, clampInt(restartBackoffBaseMs, 1_000));
  const backoffMaxMs = Math.max(backoffBaseMs, clampInt(restartBackoffMaxMs, 30_000));
  const exhaustedRetryAfterMs = Math.max(0, clampInt(restartExhaustedRetryAfterMs, 60_000));
  const exhaustedRetryWindowMs = Math.max(0, clampInt(restartExhaustedRetryWindowMs, 10 * 60_000));
  const idleTimeoutMs = typeof idleEvictionMs === 'function' ? 0 : clampInt(idleEvictionMs, 0);
  const heartbeatStaleAfterMs = Math.max(1_000, clampInt(heartbeatTimeoutMs, 90_000));
  const recoveryGraceMs = Math.max(0, clampInt(degradedRecoveryGraceMs, 10_000));
  const killGraceMs = Math.max(0, clampInt(killBlockGraceMs, 3_000));
  function resolvePlanReference() {
    const value = typeof diagnosticPlanReference === 'function'
      ? diagnosticPlanReference()
      : diagnosticPlanReference;
    return normalizeSessionId(value);
  }

  function emitMonitorLog(message) {
    if (typeof log === 'function') {
      log(message);
    }
  }

  function nowMs() {
    return toSafeNowMs(now);
  }

  function nowIso() {
    return new Date(nowMs()).toISOString();
  }

  function computeBackoffMs(retryCount) {
    const count = Math.max(1, clampInt(retryCount, 1));
    const exponent = Math.max(0, count - 1);
    return Math.min(backoffMaxMs, backoffBaseMs * (2 ** exponent));
  }

  function getOrCreateLifecycle(sessionId) {
    const existing = lifecycleBySession.get(sessionId);
    if (existing) return existing;
    const seed = registry.getWorker(sessionId);
    const nowAtMs = nowMs();
    const state = {
      retryCount: Math.max(0, clampInt(seed?.retryCount, 0)),
      backoffMs: 0,
      nextRestartAtMs: null,
      restartExhausted: false,
      // The launch episode: when the launches were first exhausted, and
      // whether the relay has stopped trying again by itself.
      exhaustedSinceMs: null,
      retriesStopped: false,
      lastError: null,
      lastFailureAtMs: null,
      lastActivityAtMs: nowAtMs,
      uiState: 'white',
      degradedReason: null,
      degradedAtMs: null,
      lastHeartbeatAtMs: null,
      failureCount: 0,
      // Turns failed in a row since the last one that completed (noteTurnFailed).
      turnFailureStreak: 0,
      stalePidDetected: false,
      recoveryCandidateAtMs: null,
      questionPending: false,
      launchMode: null,
      launchPid: null,
      launchAtMs: null,
      awaitingHeartbeat: false,
      firstObservedHeartbeatAtMs: null,
      monitorLoggedAtMs: null,
      killedAtMs: null,
      // What an identity read told of a process that never said its kind:
      // { pid, reusable }, for that pid only. A read that told nothing is
      // not kept.
      unstatedProcessVerdict: null,
    };
    lifecycleBySession.set(sessionId, state);
    return state;
  }

  function setLifecycle(sessionId, patch = {}) {
    const current = getOrCreateLifecycle(sessionId);
    const next = { ...current, ...patch };
    lifecycleBySession.set(sessionId, next);
    return next;
  }

  function toLifecycleSnapshot(sessionId, state = null) {
    const lifecycle = state || lifecycleBySession.get(sessionId) || null;
    if (!lifecycle) return null;
    return {
      retryCount: clampInt(lifecycle.retryCount, 0),
      backoffMs: clampInt(lifecycle.backoffMs, 0),
      nextRestartAt: lifecycle.nextRestartAtMs ? new Date(lifecycle.nextRestartAtMs).toISOString() : null,
      restartExhausted: Boolean(lifecycle.restartExhausted),
      exhaustedSince: lifecycle.exhaustedSinceMs ? new Date(lifecycle.exhaustedSinceMs).toISOString() : null,
      retriesStopped: Boolean(lifecycle.retriesStopped),
      retryAgainAt: lifecycle.restartExhausted && !lifecycle.retriesStopped && lifecycle.lastFailureAtMs && exhaustedRetryAfterMs > 0
        ? new Date(lifecycle.lastFailureAtMs + exhaustedRetryAfterMs).toISOString()
        : null,
      lastError: lifecycle.lastError || null,
      lastFailureAt: lifecycle.lastFailureAtMs ? new Date(lifecycle.lastFailureAtMs).toISOString() : null,
      lastActivityAt: lifecycle.lastActivityAtMs ? new Date(lifecycle.lastActivityAtMs).toISOString() : null,
      uiState: String(lifecycle.uiState || 'white'),
      degradedReason: lifecycle.degradedReason || null,
      lastHeartbeatAt: lifecycle.lastHeartbeatAtMs ? new Date(lifecycle.lastHeartbeatAtMs).toISOString() : null,
      failureCount: clampInt(lifecycle.failureCount, 0),
      stalePidDetected: Boolean(lifecycle.stalePidDetected),
      questionPending: Boolean(lifecycle.questionPending),
      launchMode: lifecycle.launchMode || null,
      launchPid: Number.isInteger(Number(lifecycle.launchPid)) ? Number(lifecycle.launchPid) : null,
      launchAt: lifecycle.launchAtMs ? new Date(lifecycle.launchAtMs).toISOString() : null,
      awaitingHeartbeat: Boolean(lifecycle.awaitingHeartbeat),
      firstObservedHeartbeatAt: lifecycle.firstObservedHeartbeatAtMs ? new Date(lifecycle.firstObservedHeartbeatAtMs).toISOString() : null,
      readyWithoutHeartbeatMs: lifecycle.awaitingHeartbeat && lifecycle.launchAtMs
        ? Math.max(0, nowMs() - lifecycle.launchAtMs)
        : 0,
      diagnosticPlanReference: resolvePlanReference() || null,
      killedAt: lifecycle.killedAtMs ? new Date(lifecycle.killedAtMs).toISOString() : null,
    };
  }

  // The caller's listener must not break the supervisor.
  function notifyLaunchState(type, sessionId) {
    if (typeof onLaunchState !== 'function') return;
    try {
      onLaunchState({ type, sdkSessionId: sessionId, lifecycle: toLifecycleSnapshot(sessionId) });
    } catch (error) {
      try { log?.(`launch state listener failed (${type}, session=${String(sessionId).slice(0, 8)}): ${error?.message || error}`); } catch {}
    }
  }

  function touchActivity(sessionId, atMs = nowMs()) {
    return setLifecycle(sessionId, { lastActivityAtMs: atMs });
  }

  function noteHeartbeat(sessionId, atMs = nowMs()) {
    const lifecycle = getOrCreateLifecycle(sessionId);
    const patch = {
      lastHeartbeatAtMs: atMs,
      lastActivityAtMs: atMs,
    };
    if (lifecycle.awaitingHeartbeat) {
      patch.awaitingHeartbeat = false;
      patch.firstObservedHeartbeatAtMs = lifecycle.firstObservedHeartbeatAtMs || atMs;
      patch.monitorLoggedAtMs = null;
    }
    return setLifecycle(sessionId, patch);
  }

  function noteLaunch(sessionId, { mode = null, pid = null, atMs = nowMs() } = {}) {
    return setLifecycle(sessionId, {
      launchMode: String(mode || '').trim() || null,
      launchPid: Number.isInteger(Number(pid)) ? Number(pid) : null,
      launchAtMs: atMs,
      awaitingHeartbeat: true,
      firstObservedHeartbeatAtMs: null,
      monitorLoggedAtMs: null,
      uiState: 'white',
      degradedReason: null,
      degradedAtMs: null,
      stalePidDetected: false,
      recoveryCandidateAtMs: null,
    });
  }

  function maybeLogStartupIssue(sessionId, reason, worker, nowAtMs) {
    const lifecycle = getOrCreateLifecycle(sessionId);
    if (lifecycle.monitorLoggedAtMs) return;
    const pid = Number.isInteger(Number(worker?.pid)) ? Number(worker.pid) : null;
    const readyWithoutHeartbeatMs = lifecycle.launchAtMs
      ? Math.max(0, nowAtMs - lifecycle.launchAtMs)
      : 0;
    const plan = resolvePlanReference();
    emitMonitorLog(
      `[worker-monitor] session=${sessionId} reason=${String(reason || 'unknown')} mode=${String(lifecycle.launchMode || 'unknown')} pid=${pid || 'none'} readyWithoutHeartbeatMs=${readyWithoutHeartbeatMs}${plan ? ` plan=${plan}` : ''}`,
    );
    setLifecycle(sessionId, { monitorLoggedAtMs: nowAtMs });
  }

  function registerDegradedState(sessionId, reason, {
    atMs = nowMs(),
    stalePidDetected = false,
  } = {}) {
    const lifecycle = getOrCreateLifecycle(sessionId);
    const normalizedReason = String(reason || 'degraded').trim() || 'degraded';
    const reasonChanged = lifecycle.uiState !== 'yellow' || lifecycle.degradedReason !== normalizedReason;
    const nextFailureCount = reasonChanged ? lifecycle.failureCount + 1 : lifecycle.failureCount;
    const next = setLifecycle(sessionId, {
      uiState: 'yellow',
      degradedReason: normalizedReason,
      degradedAtMs: lifecycle.degradedAtMs || atMs,
      lastFailureAtMs: reasonChanged ? atMs : lifecycle.lastFailureAtMs,
      failureCount: nextFailureCount,
      stalePidDetected: stalePidDetected || lifecycle.stalePidDetected,
      recoveryCandidateAtMs: null,
    });
    return next;
  }

  function clearDegradedState(sessionId) {
    return setLifecycle(sessionId, {
      uiState: 'white',
      degradedReason: null,
      degradedAtMs: null,
      stalePidDetected: false,
      recoveryCandidateAtMs: null,
    });
  }

  function reportKillBlockLifted(sessionId) {
    if (typeof onKillBlockLifted !== 'function') return;
    try { onKillBlockLifted(sessionId); } catch {}
  }

  function clearKillBlockTimer(sessionId) {
    const timer = killBlockTimers.get(sessionId);
    if (!timer) return false;
    clearTimeoutImpl(timer);
    killBlockTimers.delete(sessionId);
    return true;
  }

  // `extraMs`: how much longer than the block's own grace this mark holds (a
  // kill that first gives the worker its stop grace period).
  function markKilled(sessionId, { extraMs = 0 } = {}) {
    if (!normalizeSessionId(sessionId)) return null;
    const killed = setLifecycle(sessionId, { killedAtMs: nowMs() });
    const extra = Math.max(0, Number(extraMs) || 0);
    if (extra > 0) killBlockExtraMs.set(sessionId, extra);
    else killBlockExtraMs.delete(sessionId);
    // The block itself is read off the clock (isKillBlocked); this timer only
    // says when it ends, so the rows that waited go out then.
    if (killGraceMs > 0 && typeof onKillBlockLifted === 'function') {
      clearKillBlockTimer(sessionId);
      const timer = setTimeoutImpl(() => {
        killBlockTimers.delete(sessionId);
        if (!isKillBlocked(sessionId)) reportKillBlockLifted(sessionId);
        // A few ms past the grace: the timer's clock and nowMs() may differ
        // by a tick.
      }, killGraceMs + extra + 5);
      timer?.unref?.();
      killBlockTimers.set(sessionId, timer);
    }
    return toLifecycleSnapshot(sessionId, killed);
  }

  function isKillBlocked(sessionId) {
    if (killGraceMs <= 0) return false;
    const lifecycle = lifecycleBySession.get(sessionId);
    if (!lifecycle?.killedAtMs) return false;
    return (nowMs() - lifecycle.killedAtMs) < killGraceMs + (killBlockExtraMs.get(sessionId) || 0);
  }

  function checkPidLiveness(worker) {
    const pid = Number(worker?.pid);
    if (!Number.isInteger(pid) || pid <= 0) {
      return { checked: false, alive: false };
    }
    try {
      return { checked: true, alive: isPidAlive(pid) === true };
    } catch {
      return { checked: true, alive: false };
    }
  }

  // A process that registered for the session by itself (its pid is not the
  // one a launch here started or reused) and never said what kind of worker
  // it is, on a relay whose workers all do: a worker of an earlier version,
  // which said no kind, or no worker at all, e.g. a Copilot CLI an earlier
  // version started that still heartbeats. Its identity read decides
  // (readUnstatedProcess); without one it is not reused.
  function isUnstatedForeignProcess(worker) {
    if (workersStateTheirKind?.() !== true || worker?.kind) return false;
    const pid = Number(worker?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return false;
    return lifecycleBySession.get(normalizeSessionId(worker?.sdkSessionId))?.launchPid !== pid;
  }

  function unstatedProcessVerdict(worker) {
    const verdict = lifecycleBySession.get(normalizeSessionId(worker?.sdkSessionId))?.unstatedProcessVerdict;
    return verdict && verdict.pid === Number(worker?.pid) ? verdict : null;
  }

  function needsIdentityRead(worker) {
    return typeof readProcessIdentity === 'function'
      && isUnstatedForeignProcess(worker)
      && !unstatedProcessVerdict(worker);
  }

  // Reads what the process at the worker's pid is: 'worker' when its command
  // line is a session worker's (`node <kind>-session-worker.mjs`, of any
  // kind: the launch's own test, judgeListedSessionProcess), 'other' when it
  // is known and is no session worker's, 'unknown' when it cannot be read:
  // no identity, or no command line. An empty one is none: Windows lists a
  // process the relay may not open (one an elevated relay started) with a
  // null CommandLine, which the process list makes ''.
  // The first two are kept for the pid. 'unknown' is not: the process is
  // reused for the one call (a launch beside a live worker could give the
  // session two) and read again at the next, so one failed read never
  // makes a process that is no session worker the session's for good.
  async function readUnstatedProcess(sessionId, worker) {
    const pid = Number(worker.pid);
    let identity = null;
    try {
      identity = await readProcessIdentity(pid);
    } catch {
      identity = null;
    }
    const commandLine = typeof identity?.commandLine === 'string' ? identity.commandLine.trim() : '';
    if (!commandLine) return 'unknown';
    const reusable = commandLine.toLowerCase().includes('-session-worker');
    setLifecycle(sessionId, { unstatedProcessVerdict: { pid, reusable } });
    return reusable ? 'worker' : 'other';
  }

  // `unreadPid`: the pid of a process that never said its kind and whose
  // read in this call told nothing; reused for this call only.
  function isUnreadThisCall(worker, unreadPid) {
    return unreadPid !== null && Number(worker?.pid) === unreadPid && isUnstatedForeignProcess(worker);
  }

  function shouldReuseLiveWorker(worker, { unreadPid = null } = {}) {
    if (!worker || !hasWorkerIdentity(worker)) return false;
    if (isUnstatedForeignProcess(worker)
      && unstatedProcessVerdict(worker)?.reusable !== true
      && !isUnreadThisCall(worker, unreadPid)) return false;
    const pidProbe = checkPidLiveness(worker);
    if (pidProbe.checked) return pidProbe.alive;
    const status = String(worker?.status || '').trim().toLowerCase();
    return ACTIVE_WORKER_STATUSES.has(status);
  }

  // Every turn fails while the worker itself looks fine (a model the
  // transcript cannot go on with, say): the session stays in the error state
  // until a turn completes, through restarts and health resets. It is a flag
  // over the detection, never one of its reasons: a reason found now (the
  // pid gone, no startup heartbeat, an error) stays, so ensureWorker still
  // relaunches. A startup reason from an earlier look is no longer true and
  // would block reuse for good: it gives way to 'turn-failures'.
  function holdTurnFailures(sessionId, atMs, { relaunchReasonNow = false } = {}) {
    const lifecycle = getOrCreateLifecycle(sessionId);
    if (lifecycle.turnFailureStreak < TURN_FAILURE_STREAK_ERROR) return;
    if (lifecycle.uiState === 'yellow' && (relaunchReasonNow || !hasStartupFailureReason(lifecycle))) return;
    registerDegradedState(sessionId, 'turn-failures', { atMs });
  }

  function assessSessionHealth(sessionId, worker, {
    nowAtMs = nowMs(),
    questionPending = false,
  } = {}) {
    const lifecycle = getOrCreateLifecycle(sessionId);
    const workerStatus = String(worker?.status || '').trim().toLowerCase();
    const workerPresent = Boolean(worker);
    const expectedAlive = workerPresent && ACTIVE_WORKER_STATUSES.has(workerStatus) && hasWorkerIdentity(worker);
    const hasErrorStatus = workerStatus === 'error';
    const expectingReply = Boolean(questionPending) || workerStatus === 'processing';
    const pidProbe = checkPidLiveness(worker);
    const awaitingHeartbeat = Boolean(lifecycle.awaitingHeartbeat);
    const startupHeartbeatOverdue = awaitingHeartbeat
      && lifecycle.launchAtMs
      && (nowAtMs - lifecycle.launchAtMs) >= heartbeatStaleAfterMs;
    const stalePidNow = expectedAlive && pidProbe.checked && !pidProbe.alive && (expectingReply || awaitingHeartbeat);
    const healthyCandidate = workerPresent
      && ACTIVE_WORKER_STATUSES.has(workerStatus)
      && hasWorkerIdentity(worker)
      && (!pidProbe.checked || pidProbe.alive)
      && !hasErrorStatus
      && !awaitingHeartbeat
      && !questionPending;

    if (lifecycle.restartExhausted && healthyCandidate) {
      clearRestartSchedule(sessionId);
    }

    const refreshedLifecycle = getOrCreateLifecycle(sessionId);

    if (refreshedLifecycle.restartExhausted) {
      registerDegradedState(sessionId, 'restart-exhausted', { atMs: nowAtMs });
    } else if (hasErrorStatus) {
      registerDegradedState(sessionId, String(worker?.lastError || lifecycle.lastError || 'worker-error'), { atMs: nowAtMs });
    } else if (stalePidNow) {
      registerDegradedState(sessionId, 'stale-pid', { atMs: nowAtMs, stalePidDetected: true });
      maybeLogStartupIssue(sessionId, 'stale-pid', worker, nowAtMs);
    } else if (startupHeartbeatOverdue) {
      registerDegradedState(sessionId, 'startup-heartbeat-timeout', { atMs: nowAtMs });
      maybeLogStartupIssue(sessionId, 'startup-heartbeat-timeout', worker, nowAtMs);
    }

    const afterDetection = getOrCreateLifecycle(sessionId);
    if (!expectingReply && afterDetection.uiState === 'yellow' && afterDetection.degradedReason === 'stale-pid') {
      clearDegradedState(sessionId);
    }
    holdTurnFailures(sessionId, nowAtMs, { relaunchReasonNow: stalePidNow || Boolean(startupHeartbeatOverdue) });
    const afterRecovery = getOrCreateLifecycle(sessionId);
    let stickyYellow = afterRecovery.uiState === 'yellow';
    const effectiveHealthyCandidate = expectedAlive
      && (!pidProbe.checked || pidProbe.alive)
      && !hasErrorStatus
      && !awaitingHeartbeat
      && !afterRecovery.restartExhausted;

    if (stickyYellow) {
      if (effectiveHealthyCandidate) {
        const recoveryCandidateAtMs = afterRecovery.recoveryCandidateAtMs || nowAtMs;
        const graceSatisfied = (nowAtMs - recoveryCandidateAtMs) >= recoveryGraceMs;
        const noNewFailures = !afterRecovery.lastFailureAtMs || afterRecovery.lastFailureAtMs <= recoveryCandidateAtMs;
        const turnsFailing = afterRecovery.turnFailureStreak >= TURN_FAILURE_STREAK_ERROR;
        if (graceSatisfied && noNewFailures && !turnsFailing) {
          clearDegradedState(sessionId);
          stickyYellow = false;
        } else {
          setLifecycle(sessionId, {
            recoveryCandidateAtMs,
            questionPending: Boolean(questionPending),
          });
        }
      } else {
        setLifecycle(sessionId, {
          questionPending: Boolean(questionPending),
          recoveryCandidateAtMs: null,
        });
      }
    }

    const current = getOrCreateLifecycle(sessionId);
    const effectiveYellow = current.uiState === 'yellow';
    const effectiveHealthy = effectiveHealthyCandidate && !effectiveYellow;
    const finalUiState = effectiveYellow
      ? 'yellow'
      : (questionPending ? 'red' : (effectiveHealthy ? 'green' : 'white'));
    return setLifecycle(sessionId, {
      uiState: finalUiState,
      questionPending: Boolean(questionPending),
    });
  }

  function scheduleRestart(sessionId, error = null, { incrementRetry = true } = {}) {
    const lifecycle = getOrCreateLifecycle(sessionId);
    const nextRetryCount = incrementRetry ? lifecycle.retryCount + 1 : lifecycle.retryCount;
    const message = String(error?.message || error || lifecycle.lastError || 'worker failure').trim();
    const failedAtMs = nowMs();

    if (nextRetryCount > retryLimit) {
      const firstExhaustion = !lifecycle.restartExhausted;
      const exhaustedSinceMs = lifecycle.exhaustedSinceMs || failedAtMs;
      const retriesStopped = exhaustedRetryAfterMs === 0
        || (exhaustedRetryWindowMs > 0 && failedAtMs - exhaustedSinceMs >= exhaustedRetryWindowMs);
      const exhausted = setLifecycle(sessionId, {
        retryCount: nextRetryCount,
        backoffMs: 0,
        nextRestartAtMs: null,
        restartExhausted: true,
        exhaustedSinceMs,
        retriesStopped,
        lastError: message,
        lastFailureAtMs: failedAtMs,
        lastActivityAtMs: failedAtMs,
      });
      registerDegradedState(sessionId, 'restart-exhausted', { atMs: failedAtMs });
      notifyLaunchState(
        firstExhaustion ? 'exhausted' : (retriesStopped && !lifecycle.retriesStopped ? 'stopped' : 'retry-failed'),
        sessionId,
      );
      return { scheduled: false, exhausted: true, lifecycle: toLifecycleSnapshot(sessionId, exhausted) };
    }

    const backoffMs = computeBackoffMs(nextRetryCount);
    const scheduled = setLifecycle(sessionId, {
      retryCount: nextRetryCount,
      backoffMs,
      nextRestartAtMs: failedAtMs + backoffMs,
      restartExhausted: false,
      lastError: message,
      lastFailureAtMs: failedAtMs,
      lastActivityAtMs: failedAtMs,
    });
    registerDegradedState(sessionId, 'spawn-failed', { atMs: failedAtMs });
    return { scheduled: true, exhausted: false, lifecycle: toLifecycleSnapshot(sessionId, scheduled) };
  }

  function clearRestartSchedule(sessionId, {
    resetDegradedState = true,
    resetKilledMarker = false,
  } = {}) {
    if (!normalizeSessionId(sessionId)) return null;
    const nowAtMs = nowMs();
    const patch = {
      retryCount: 0,
      backoffMs: 0,
      nextRestartAtMs: null,
      restartExhausted: false,
      exhaustedSinceMs: null,
      retriesStopped: false,
      lastError: null,
      lastFailureAtMs: null,
      lastActivityAtMs: nowAtMs,
    };
    if (resetDegradedState) {
      patch.recoveryCandidateAtMs = null;
      patch.stalePidDetected = false;
      patch.degradedReason = null;
      patch.degradedAtMs = null;
      patch.uiState = 'white';
    }
    const liftsKillBlock = resetKilledMarker && clearKillBlockTimer(sessionId);
    if (resetKilledMarker) {
      patch.killedAtMs = null;
      killBlockExtraMs.delete(sessionId);
    }
    const cleared = setLifecycle(sessionId, patch);
    if (liftsKillBlock) reportKillBlockLifted(sessionId);
    return toLifecycleSnapshot(sessionId, cleared);
  }

  function canAttemptRestart(sessionId) {
    const lifecycle = lifecycleBySession.get(sessionId);
    if (!lifecycle) return { allowed: true, reason: null, lifecycle: null };
    if (lifecycle.restartExhausted) {
      const failedAtMs = Number(lifecycle.lastFailureAtMs || 0);
      const dueAgain = !lifecycle.retriesStopped
        && exhaustedRetryAfterMs > 0 && failedAtMs > 0 && nowMs() - failedAtMs >= exhaustedRetryAfterMs;
      if (!dueAgain) {
        return { allowed: false, reason: 'restart-exhausted', lifecycle: toLifecycleSnapshot(sessionId, lifecycle) };
      }
      return { allowed: true, reason: null, lifecycle: toLifecycleSnapshot(sessionId, lifecycle) };
    }
    if (lifecycle.nextRestartAtMs && nowMs() < lifecycle.nextRestartAtMs) {
      return { allowed: false, reason: 'restart-delayed', lifecycle: toLifecycleSnapshot(sessionId, lifecycle) };
    }
    return { allowed: true, reason: null, lifecycle: toLifecycleSnapshot(sessionId, lifecycle) };
  }

  function isTransitionAllowed(fromStatus, toStatus) {
    const from = String(fromStatus || 'new').trim().toLowerCase();
    const to = String(toStatus || '').trim().toLowerCase();
    if (!to || from === to) return true;
    const allowed = {
      new: new Set(['starting', 'ready', 'error', 'processing']),
      // 'new': a start the agent SDK gate deferred, so no worker came up.
      starting: new Set(['ready', 'error', 'new']),
      ready: new Set(['processing', 'starting', 'error']),
      processing: new Set(['ready', 'error']),
      error: new Set(['starting', 'ready']),
    };
    return Boolean(allowed[from]?.has(to));
  }

  function setWorkerState(sessionId, nextState = {}) {
    const current = registry.getWorker(sessionId);
    const requestedStatus = String(nextState.status || current?.status || 'new').trim().toLowerCase();
    if (current && !isTransitionAllowed(current.status, requestedStatus)) {
      return current;
    }
    // The steering snapshot is the worker's to set (its heartbeat) and the
    // registry's to clear (process gone or replaced). Callers build nextState
    // from an older copy of the entry — ensureWorker from the 'starting' one,
    // taken before the new process heartbeated — so passing theirs through
    // would overwrite the snapshot the worker sent in the meantime.
    // The kind, build id and start time likewise come from the current entry,
    // stated, so a gone status cannot clear them; only a new pid changes them:
    // the start time becomes now and a build id equal to the old one is dropped.
    const {
      steering: _staleSteering,
      kind: _staleKind,
      buildId: _staleBuildId,
      startedAt: _staleStartedAt,
      ...patch
    } = nextState;
    const next = registry.upsertWorker({
      ...(current || {}),
      sdkSessionId: sessionId,
      ...patch,
      status: requestedStatus,
      updatedAt: nowIso(),
    });
    touchActivity(sessionId, nowMs());
    return next;
  }

  function getWorkerState(sdkSessionId) {
    return registry.getWorker(normalizeSessionId(sdkSessionId));
  }

  function listWorkerStates() {
    return registry.listWorkers();
  }

  async function ensureWorker(sdkSessionId, { allowProcessReuse = true } = {}) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) {
      return { ok: false, error: 'missing-session-id', worker: null };
    }
    // A shutdown waits for its workers to stop (relay-restart-control.mjs):
    // no worker starts meanwhile, and the rows stay queued for the next start.
    if (isRelayStoppingWorkers()) return { ok: false, error: 'relay-stopping', worker: registry.getWorker(sessionId) || null };

    const killedResult = () => ({
      ok: false,
      error: 'session-killed',
      worker: registry.getWorker(sessionId) || null,
      lifecycle: toLifecycleSnapshot(sessionId, getOrCreateLifecycle(sessionId)),
    });
    if (isKillBlocked(sessionId)) return killedResult();

    // A process that never said its kind is read first. Only then is
    // anything awaited here: every other call decides in the caller's tick.
    // A kill may come meanwhile, and the entry may change: both are read
    // again below.
    const candidate = registry.getWorker(sessionId);
    let unreadPid = null;
    if (allowProcessReuse
      && !hasStartupFailureReason(getOrCreateLifecycle(sessionId))
      && needsIdentityRead(candidate)) {
      const verdict = await readUnstatedProcess(sessionId, candidate);
      if (isKillBlocked(sessionId)) return killedResult();
      if (verdict === 'unknown') unreadPid = Number(candidate.pid);
    }

    const existing = registry.getWorker(sessionId);
    const existingLifecycle = getOrCreateLifecycle(sessionId);
    const blockedByStartupFailure = hasStartupFailureReason(existingLifecycle);
    if (allowProcessReuse && !blockedByStartupFailure && shouldReuseLiveWorker(existing, { unreadPid })) {
      const nowAtMs = nowMs();
      const reusedWorker = setWorkerState(sessionId, {
        ...existing,
        sdkSessionId: sessionId,
        // A worker in a turn stays 'processing': finding its process alive
        // ends no turn.
        status: String(existing?.status || '').trim().toLowerCase() === 'processing' ? 'processing' : 'ready',
      });
      const lifecycle = getOrCreateLifecycle(sessionId);
      // A process reused unread is not recorded as this relay's launch: its
      // pid would then never be read again.
      if (!isUnreadThisCall(existing, unreadPid)
        && !lifecycle.awaitingHeartbeat && !lifecycle.firstObservedHeartbeatAtMs) {
        noteLaunch(sessionId, {
          mode: 'reused',
          pid: existing?.pid || null,
          atMs: nowAtMs,
        });
      }
      // A live worker should always be allowed to serve turns even if stale restart
      // backoff/exhausted lifecycle state was left behind by earlier failures.
      clearRestartSchedule(sessionId, { resetDegradedState: false });
      assessSessionHealth(sessionId, reusedWorker, { nowAtMs, questionPending: false });
      notifyLaunchState('launched', sessionId);
      return { ok: true, reused: true, worker: reusedWorker, lifecycle: toLifecycleSnapshot(sessionId) };
    }

    const restartGate = canAttemptRestart(sessionId);
    if (!restartGate.allowed) {
      return { ok: false, error: restartGate.reason, worker: existing, lifecycle: restartGate.lifecycle };
    }

    const inFlight = pendingStarts.get(sessionId);
    if (inFlight?.promise) {
      return inFlight.promise;
    }

    const startToken = Symbol(`start-${sessionId}`);
    const isStartActive = () => pendingStarts.get(sessionId)?.token === startToken;
    const buildStartBlockedResult = () => {
      const lifecycle = getOrCreateLifecycle(sessionId);
      const blockedError = isKillBlocked(sessionId) ? 'session-killed' : 'start-cancelled';
      return {
        ok: false,
        error: blockedError,
        worker: registry.getWorker(sessionId) || null,
        lifecycle: toLifecycleSnapshot(sessionId, lifecycle),
      };
    };

    const startPromise = Promise.resolve().then(async () => {
      if (!isStartActive() || isKillBlocked(sessionId)) {
        return buildStartBlockedResult();
      }
      const lifecycle = getOrCreateLifecycle(sessionId);
      const startingState = setWorkerState(sessionId, {
        sdkSessionId: sessionId,
        status: 'starting',
        queueDepth: existing?.queueDepth || 0,
        retryCount: lifecycle.retryCount || existing?.retryCount || 0,
      });
      // A worker that registered for the session while this launch ran: its
      // heartbeat, socket hello or claim set a pid that is alive and not the
      // one this attempt started from. That worker keeps the entry however
      // the launch ends. A status change alone (markIdle from a send, a stop,
      // a requeue) is no registration, nor is the pid the entry already had.
      const liveWorkerRegisteredSinceStart = () => {
        const current = registry.getWorker(sessionId);
        if (!current) return null;
        const registered = checkPidLiveness(current).alive
          && Number(current.pid) !== Number(startingState.pid || 0);
        return registered ? current : null;
      };

      try {
        if (typeof spawnWorker === 'function') {
          if (!isStartActive() || isKillBlocked(sessionId)) {
            return buildStartBlockedResult();
          }
          const spawned = await spawnWorker(sessionId, {
            allowProcessReuse: allowProcessReuse && !blockedByStartupFailure,
          });
          if (!isStartActive() || isKillBlocked(sessionId)) {
            return buildStartBlockedResult();
          }
          // Not launched, and not a failure either (the agent SDK it needs is
          // still installing, agent-sdk-launch-gate.mjs, or a test relay
          // launches no worker at all): no worker, no restart backoff, no
          // launch note; the turn stays queued until the gate hands the
          // session its launch back, or a worker reports by itself.
          if (spawned?.deferred) {
            const registeredWorker = liveWorkerRegisteredSinceStart();
            if (registeredWorker) {
              return { ok: true, reused: true, worker: registeredWorker, lifecycle: toLifecycleSnapshot(sessionId) };
            }
            const waitingState = setWorkerState(sessionId, {
              sdkSessionId: sessionId,
              // No worker yet ('new'), so nothing waits for its heartbeat.
              status: 'new',
              workerId: null,
              pid: null,
              queueDepth: startingState.queueDepth || 0,
              retryCount: startingState.retryCount || 0,
              lastError: null,
            });
            return { ok: true, deferred: String(spawned.deferred), reused: false, worker: waitingState, lifecycle: toLifecycleSnapshot(sessionId) };
          }
          // A launch that does not know its pid yet, while a worker registered
          // meanwhile (the launched process's own first heartbeat, say):
          // nothing is written over that worker's entry, so a turn it holds
          // ('processing') does not read as idle. It is observed the way the
          // reuse of a live worker above observes one.
          const launchedPid = Number.isInteger(Number(spawned?.pid)) ? Number(spawned.pid) : null;
          const registeredWorker = launchedPid > 0 ? null : liveWorkerRegisteredSinceStart();
          if (registeredWorker) {
            const registeredLifecycle = getOrCreateLifecycle(sessionId);
            if (!registeredLifecycle.awaitingHeartbeat && !registeredLifecycle.firstObservedHeartbeatAtMs) {
              noteLaunch(sessionId, { mode: 'reused', pid: registeredWorker.pid || null, atMs: nowMs() });
            }
            clearRestartSchedule(sessionId, { resetDegradedState: false });
            assessSessionHealth(sessionId, registeredWorker, { questionPending: false });
            notifyLaunchState('launched', sessionId);
            return { ok: true, reused: true, worker: registeredWorker, lifecycle: toLifecycleSnapshot(sessionId) };
          }
          const readyState = setWorkerState(sessionId, {
            ...startingState,
            workerId: String(spawned?.workerId || startingState.workerId || `worker-${sessionId.slice(0, 8)}`).trim(),
            pid: launchedPid,
            status: 'ready',
            retryCount: 0,
            lastError: null,
          });
          noteLaunch(sessionId, {
            mode: 'spawned',
            pid: spawned?.pid || null,
            atMs: nowMs(),
          });
          clearRestartSchedule(sessionId);
          assessSessionHealth(sessionId, readyState, { questionPending: false });
          notifyLaunchState('launched', sessionId);
          return { ok: true, reused: false, worker: readyState, lifecycle: toLifecycleSnapshot(sessionId) };
        }
        const simulatedReady = setWorkerState(sessionId, {
          ...startingState,
          workerId: startingState.workerId || `worker-${sessionId.slice(0, 8)}`,
          status: 'ready',
          retryCount: 0,
          lastError: null,
        });
        noteLaunch(sessionId, {
          mode: 'spawned',
          pid: simulatedReady?.pid || null,
          atMs: nowMs(),
        });
        clearRestartSchedule(sessionId);
        assessSessionHealth(sessionId, simulatedReady, { questionPending: false });
        notifyLaunchState('launched', sessionId);
        return { ok: true, reused: false, worker: simulatedReady, lifecycle: toLifecycleSnapshot(sessionId) };
      } catch (error) {
        // A failed launch next to a live worker: logged, and nothing else.
        // No 'error' over its entry, no restart, no count toward the limit.
        const registeredWorker = liveWorkerRegisteredSinceStart();
        if (registeredWorker) {
          emitMonitorLog(`worker launch failed session=${sessionId.slice(0, 8)}, kept the worker that registered meanwhile (pid ${registeredWorker.pid || 'none'}): ${String(error?.message || error || 'unknown spawn failure').trim()}`);
          return { ok: true, reused: true, worker: registeredWorker, lifecycle: toLifecycleSnapshot(sessionId) };
        }
        const scheduled = scheduleRestart(sessionId, error, { incrementRetry: true });
        const failed = setWorkerState(sessionId, {
          ...startingState,
          status: 'error',
          retryCount: scheduled.lifecycle?.retryCount || Number(startingState.retryCount || 0) + 1,
          lastError: String(error?.message || error || 'unknown spawn failure').trim(),
        });
        assessSessionHealth(sessionId, failed, { questionPending: false });
        return {
          ok: false,
          error: scheduled.exhausted ? 'restart-exhausted' : 'spawn-failed',
          worker: failed,
          lifecycle: toLifecycleSnapshot(sessionId),
        };
      } finally {
        if (isStartActive()) {
          pendingStarts.delete(sessionId);
        }
      }
    });

    pendingStarts.set(sessionId, {
      token: startToken,
      promise: startPromise,
    });
    return startPromise;
  }

  async function cancelPendingStart(sdkSessionId, { wait = false } = {}) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) {
      return { cancelled: false, hadPending: false, waited: false };
    }
    const pending = pendingStarts.get(sessionId);
    if (!pending?.promise) {
      return { cancelled: true, hadPending: false, waited: false };
    }
    pendingStarts.delete(sessionId);
    if (!wait) {
      return { cancelled: true, hadPending: true, waited: false };
    }
    try {
      await pending.promise;
    } catch {
      // Ignore start promise errors while cancelling in-flight starts.
    }
    return { cancelled: true, hadPending: true, waited: true };
  }

  function markProcessing(sdkSessionId, queueDepth = 0) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) return null;
    const next = setWorkerState(sessionId, {
      sdkSessionId: sessionId,
      status: 'processing',
      queueDepth: Math.max(0, Number(queueDepth || 0)),
    });
    assessSessionHealth(sessionId, next, { questionPending: false });
    return next;
  }

  function markIdle(sdkSessionId, queueDepth = 0) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) return null;
    const next = setWorkerState(sessionId, {
      sdkSessionId: sessionId,
      status: 'ready',
      queueDepth: Math.max(0, Number(queueDepth || 0)),
    });
    assessSessionHealth(sessionId, next, { questionPending: false });
    return next;
  }

  function markError(sdkSessionId, error) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) return null;
    const current = registry.getWorker(sessionId) || { retryCount: 0 };
    const scheduled = scheduleRestart(sessionId, error, { incrementRetry: true });
    const next = setWorkerState(sessionId, {
      ...current,
      sdkSessionId: sessionId,
      status: 'error',
      retryCount: scheduled.lifecycle?.retryCount ?? (Number(current.retryCount || 0) + 1),
      lastError: String(error?.message || error || 'unknown worker error').trim(),
    });
    assessSessionHealth(sessionId, next, { questionPending: false });
    return next;
  }

  // A turn of the session failed (failQueueMessage) or completed (/api/response):
  // TURN_FAILURE_STREAK_ERROR failures in a row hold the error state (assessSessionHealth).
  function noteTurnFailed(sdkSessionId) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) return 0;
    return setLifecycle(sessionId, { turnFailureStreak: getOrCreateLifecycle(sessionId).turnFailureStreak + 1 }).turnFailureStreak;
  }

  function noteTurnCompleted(sdkSessionId) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId || !lifecycleBySession.get(sessionId)?.turnFailureStreak) return;
    setLifecycle(sessionId, { turnFailureStreak: 0 });
  }

  function noteSessionHeartbeat(sdkSessionId, atMs = nowMs()) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) return null;
    const lifecycle = noteHeartbeat(sessionId, atMs);
    const worker = registry.getWorker(sessionId);
    assessSessionHealth(sessionId, worker, { nowAtMs: atMs, questionPending: Boolean(lifecycle.questionPending) });
    return toLifecycleSnapshot(sessionId);
  }

  function resetHealth(sdkSessionId, { clearFailureCount = false } = {}) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) return null;
    const patch = {
      uiState: 'white',
      degradedReason: null,
      degradedAtMs: null,
      stalePidDetected: false,
      recoveryCandidateAtMs: null,
      questionPending: false,
      lastFailureAtMs: null,
    };
    if (clearFailureCount) Object.assign(patch, { failureCount: 0, turnFailureStreak: 0 });
    const lifecycle = setLifecycle(sessionId, patch);
    return toLifecycleSnapshot(sessionId, lifecycle);
  }

  function getLifecycleState(sdkSessionId) {
    const sessionId = normalizeSessionId(sdkSessionId);
    if (!sessionId) return null;
    const worker = registry.getWorker(sessionId);
    assessSessionHealth(sessionId, worker, {
      nowAtMs: nowMs(),
      questionPending: Boolean(getOrCreateLifecycle(sessionId).questionPending),
    });
    return toLifecycleSnapshot(sessionId, lifecycleBySession.get(sessionId));
  }

  /**
   * The ready workers idle for at least `idleForMs` (default: idleEvictionMs,
   * a number or a function read at each call, so a changed setting applies at
   * once); 0 or less finds none. Nothing is stopped or removed here: the
   * idle stop (idle-worker-stop-service.mjs) stops them the way a recycle
   * does, after its own holds.
   *
   * Idle counts from `idleSince(sid, worker)` (epoch ms: the session's last
   * turn, task output or incoming message, as the caller knows them), never
   * before the worker's own start. The lifecycle's lastActivityAt is not
   * used: every heartbeat moves it, so a live worker never looked idle.
   * A worker that is starting, killed or not 'ready' is never listed.
   */
  function findIdleWorkers({ idleForMs, idleSince = () => null } = {}) {
    const configured = typeof idleEvictionMs === 'function' ? idleEvictionMs() : idleTimeoutMs;
    const timeoutMs = clampInt(idleForMs ?? configured, 0);
    if (timeoutMs <= 0) return [];
    const atMs = nowMs();
    const cutoff = atMs - timeoutMs;
    const idle = [];
    for (const worker of registry.listWorkers()) {
      const sessionId = normalizeSessionId(worker.sdkSessionId);
      if (!sessionId) continue;
      if (worker.status !== 'ready') continue;
      if (pendingStarts.has(sessionId) || isKillBlocked(sessionId)) continue;
      const lifecycle = lifecycleBySession.get(sessionId) || null;
      let since = null;
      try { since = Number(idleSince(sessionId, worker)); } catch { continue; }
      const lastActivityAtMs = Math.max(
        Number.isFinite(since) ? since : 0,
        Date.parse(worker.startedAt || '') || 0,
        lifecycle?.launchAtMs || 0,
      );
      if (lastActivityAtMs <= 0 || lastActivityAtMs > cutoff) continue;
      idle.push({
        sdkSessionId: sessionId,
        workerId: worker.workerId || null,
        pid: Number.isInteger(Number(worker.pid)) && Number(worker.pid) > 0 ? Number(worker.pid) : null,
        idleForMs: Math.max(0, atMs - lastActivityAtMs),
        worker,
      });
    }
    return idle;
  }

  /**
   * An idle worker whose process is gone (killed from outside, crashed
   * between turns) leaves the registry, so it is not listed as ready with a
   * pid that no longer exists; the next message starts a new one either way.
   * A worker that is processing, or that a question card waits on, is left
   * to the stale-pid handling, which knows about the work that is open. A
   * heartbeat inside the stale window outranks the pid: the pid on record
   * can be a launcher's. A worker that was stopped from outside therefore
   * stays listed until that window has passed (90 s by default); one that
   * the relay's own kill route stopped leaves the list at once.
   */
  function retireDeadIdleWorkers({ keep = new Set() } = {}) {
    const retired = [];
    const heartbeatCutoff = nowMs() - heartbeatStaleAfterMs;
    for (const worker of registry.listWorkers()) {
      const sessionId = normalizeSessionId(worker.sdkSessionId);
      if (!sessionId || worker.status !== 'ready') continue;
      if (pendingStarts.has(sessionId) || keep.has(sessionId)) continue;
      const pidProbe = checkPidLiveness(worker);
      if (!pidProbe.checked || pidProbe.alive) continue;
      const lifecycle = getOrCreateLifecycle(sessionId);
      if (lifecycle.awaitingHeartbeat) continue;
      if (lifecycle.lastHeartbeatAtMs && lifecycle.lastHeartbeatAtMs > heartbeatCutoff) continue;
      if (!registry.removeWorker(sessionId)) continue;
      lifecycleBySession.delete(sessionId);
      emitMonitorLog(`worker ${worker.workerId || sessionId} was idle and its process (pid ${worker.pid}) is gone; no longer listed`);
      retired.push({ sdkSessionId: sessionId, workerId: worker.workerId || null, pid: worker.pid });
    }
    return retired;
  }

  function snapshot({ pendingQuestionSessionIds = null } = {}) {
    const questionPendingSet = normalizePendingQuestionSessionIds(pendingQuestionSessionIds);
    retireDeadIdleWorkers({ keep: questionPendingSet });
    const workers = registry.listWorkers();
    const workerBySession = new Map();
    for (const worker of workers) {
      const sid = normalizeSessionId(worker?.sdkSessionId);
      if (!sid) continue;
      workerBySession.set(sid, worker);
    }

    const knownSessionIds = new Set([
      ...Array.from(workerBySession.keys()),
      ...Array.from(lifecycleBySession.keys()),
      ...Array.from(questionPendingSet.values()),
    ]);

    const workerRows = [];
    const lifecycleRows = [];
    const healthCounts = { white: 0, green: 0, red: 0, yellow: 0 };

    for (const sdkSessionId of knownSessionIds) {
      const worker = workerBySession.get(sdkSessionId) || null;
      const lifecycle = assessSessionHealth(sdkSessionId, worker, {
        nowAtMs: nowMs(),
        questionPending: questionPendingSet.has(sdkSessionId),
      });
      const lifecycleSnapshot = toLifecycleSnapshot(sdkSessionId, lifecycle);
      lifecycleRows.push({
        sdkSessionId,
        ...lifecycleSnapshot,
      });
      const uiState = String(lifecycleSnapshot?.uiState || 'white');
      if (Object.hasOwn(healthCounts, uiState)) {
        healthCounts[uiState] += 1;
      }
      if (worker) {
        workerRows.push({
          ...worker,
          uiState,
          degradedReason: lifecycleSnapshot?.degradedReason || null,
          lastHeartbeatAt: lifecycleSnapshot?.lastHeartbeatAt || null,
          lastFailureAt: lifecycleSnapshot?.lastFailureAt || null,
          failureCount: lifecycleSnapshot?.failureCount || 0,
          stalePidDetected: lifecycleSnapshot?.stalePidDetected === true,
          questionPending: lifecycleSnapshot?.questionPending === true,
          launchMode: lifecycleSnapshot?.launchMode || null,
          launchPid: lifecycleSnapshot?.launchPid || null,
          launchAt: lifecycleSnapshot?.launchAt || null,
          awaitingHeartbeat: lifecycleSnapshot?.awaitingHeartbeat === true,
          firstObservedHeartbeatAt: lifecycleSnapshot?.firstObservedHeartbeatAt || null,
          readyWithoutHeartbeatMs: lifecycleSnapshot?.readyWithoutHeartbeatMs ?? 0,
          diagnosticPlanReference: lifecycleSnapshot?.diagnosticPlanReference || null,
        });
      }
    }

    const counts = workers.reduce((acc, worker) => {
      const key = String(worker.status || 'unknown');
      acc[key] = Number(acc[key] || 0) + 1;
      return acc;
    }, {});

    const overallUiState = healthCounts.yellow > 0
      ? 'yellow'
      : (healthCounts.red > 0 ? 'red' : (healthCounts.green > 0 ? 'green' : 'white'));

    return {
      workerCount: workers.length,
      counts,
      workers: workerRows,
      pendingStarts: pendingStarts.size,
      lifecycle: lifecycleRows,
      health: {
        uiState: overallUiState,
        degradedReason: overallUiState === 'yellow'
          ? (lifecycleRows.find((item) => item.uiState === 'yellow')?.degradedReason || 'degraded')
          : null,
        counts: healthCounts,
        heartbeatTimeoutMs: heartbeatStaleAfterMs,
        degradedRecoveryGraceMs: recoveryGraceMs,
      },
    };
  }

  return {
    ensureWorker,
    getWorkerState,
    listWorkerStates,
    markProcessing,
    markIdle,
    markError,
    noteTurnFailed,
    noteTurnCompleted,
    noteSessionHeartbeat,
    resetHealth,
    scheduleRestart: (sdkSessionId, error, options) => {
      const sessionId = normalizeSessionId(sdkSessionId);
      if (!sessionId) return null;
      return scheduleRestart(sessionId, error, options);
    },
    clearRestartSchedule: (sdkSessionId, options) => {
      const sessionId = normalizeSessionId(sdkSessionId);
      if (!sessionId) return null;
      return clearRestartSchedule(sessionId, options);
    },
    isKillBlocked: (sdkSessionId) => {
      const sessionId = normalizeSessionId(sdkSessionId);
      if (!sessionId) return false;
      return isKillBlocked(sessionId);
    },
    markKilled: (sdkSessionId, options) => {
      const sessionId = normalizeSessionId(sdkSessionId);
      if (!sessionId) return null;
      return markKilled(sessionId, options);
    },
    cancelPendingStart,
    getLifecycleState,
    canAttemptRestart: (sdkSessionId) => {
      const sessionId = normalizeSessionId(sdkSessionId);
      if (!sessionId) return { allowed: false, reason: 'missing-session-id', lifecycle: null };
      return canAttemptRestart(sessionId);
    },
    findIdleWorkers,
    snapshot,
  };
}
