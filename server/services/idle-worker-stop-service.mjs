/**
 * The idle stop: the relay stops the worker (the CLI and the worker process)
 * of a session that has been idle for the time Settings sets ("Stop idle
 * session workers after", app_settings idle_worker_stop_hours; Never by
 * default), to free memory. The session stays: it is not archived and its
 * history is intact. Its next message (a prompt, a relay event, a schedule
 * firing, a Telegram reply) is queued as any message is, and the queue starts
 * a worker for it as it does after any stop.
 *
 * The setting is read at every sweep, so a change applies at once.
 *
 * A worker is never stopped while:
 * - its session runs a turn (a processing queue row, or the worker's steering
 *   snapshot says so), or has a message queued for it;
 * - a background task or Monitor runs in it;
 * - a card waits on it (a pending question);
 * - it compacts;
 * - it was active within the set time: a turn, a task's output or an
 *   incoming message; idle counts from the last of them;
 * - it is exempt: the conversation's Keep awake flag, an active relay event
 *   subscription it holds (a watcher), or a relay schedule that fires into it.
 *
 * The stop is the recycle's archived stop without the kept killed marker: it
 * runs under the per-session launch mutex, the holds are asked again under it,
 * the replacement fence keeps deliveries from the process for the stop's
 * length, and the kill route's stop (worker-replacement.mjs) ends every
 * process of the session. One log line per stopped worker: the session id
 * and the idle minutes, nothing of its content.
 */

import { idleWorkerStopMs } from '../public/app/idle-worker-stop-setting.mjs';
import { stopSessionWorkersTogether } from './session-worker-stop-service.mjs';
import { workerReleaseHold } from './worker-replacement.mjs';

const LOG_TAG = '[idle-stop]';

/** Why a session is exempt from the idle stop, in the order they are told. */
export const IDLE_STOP_EXEMPTIONS = Object.freeze(['flag', 'watcher', 'schedule']);

function toTimeMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function errorText(error, fallback) {
  return String(error?.message || error || fallback);
}

/**
 * The exemptions as the relay's tables keep them, for the stop and for the
 * session reads: `exemptionFor(conversationId)` → 'flag' | 'watcher' |
 * 'schedule' | null, and `exemptions(ids)` → Map id → reason for a list.
 * A table this relay does not have (an older schema in a test) exempts
 * nothing by it.
 */
export function createIdleStopExemptions(db) {
  const prepare = (sql) => {
    try { return db.prepare(sql); } catch { return null; }
  };
  const sql = {
    flag: prepare(`SELECT 1 AS found FROM conversations WHERE id = ? AND keep_awake = 1`),
    watcher: prepare(`SELECT 1 AS found FROM relay_event_subscriptions WHERE watcher_conversation_id = ? AND ended_at IS NULL LIMIT 1`),
    schedule: prepare(`SELECT 1 AS found FROM relay_schedules WHERE conversation_id = ? AND ended_at IS NULL LIMIT 1`),
  };
  function exemptionFor(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return null;
    for (const reason of IDLE_STOP_EXEMPTIONS) {
      if (sql[reason]?.get?.(id)) return reason;
    }
    return null;
  }
  function exemptions(ids = []) {
    const out = new Map();
    for (const id of ids) {
      try {
        const reason = exemptionFor(id);
        if (reason) out.set(String(id), reason);
      } catch {}
    }
    return out;
  }
  // For a list of rows: the watchers and schedule targets read once, then
  // `reason(id, keepAwake)` per row with no query of its own.
  const listSql = {
    watchers: prepare(`SELECT DISTINCT watcher_conversation_id AS id FROM relay_event_subscriptions WHERE ended_at IS NULL`),
    schedules: prepare(`SELECT DISTINCT conversation_id AS id FROM relay_schedules WHERE ended_at IS NULL`),
  };
  function snapshot() {
    const ids = (stmt) => {
      try { return new Set((stmt?.all?.() || []).map((row) => String(row?.id || ''))); } catch { return new Set(); }
    };
    const watchers = ids(listSql.watchers);
    const schedules = ids(listSql.schedules);
    return {
      reason(conversationId, keepAwake = false) {
        const id = String(conversationId || '');
        if (keepAwake === true) return 'flag';
        if (watchers.has(id)) return 'watcher';
        if (schedules.has(id)) return 'schedule';
        return null;
      },
    };
  }
  return { exemptionFor, exemptions, snapshot };
}

/**
 * The detail of the relay event session_idle_stopped: what the session is
 * (its conversations and runtime_sessions rows), never what it said.
 */
export function idleStopEventDetail({ conversationId, conversation = null, runtime = null, idleMinutes = null, stoppedAt = null } = {}) {
  const row = conversation || {};
  const run = runtime || {};
  let ref = null;
  try { ref = row.project_ref_json ? JSON.parse(row.project_ref_json) : null; } catch {}
  const text = (value) => String(value ?? '').trim() || null;
  return {
    sessionId: text(conversationId),
    title: text(row.title),
    provider: text(run.provider_type),
    model: text(row.preferred_model) || text(run.provider_model) || text(run.model),
    cwd: text(row.runtime_workspace_root_path) || text(row.configured_workspace_root_path),
    // projectId: what an event trigger's `project` filter reads.
    projectId: text(ref?.projectId),
    sliceId: text(ref?.sliceId),
    idleMinutes: idleMinutes !== null && idleMinutes !== '' && Number.isFinite(Number(idleMinutes)) ? Number(idleMinutes) : null,
    stoppedAt: text(stoppedAt),
  };
}

/**
 * The service's onStopped for the relay: records session_idle_stopped through
 * the relay event service, so the subscriptions that name it and the
 * pipelines' event triggers hear it. `relayEventService` is a getter, read at
 * each call; `stmts` gives the session's conversations and runtime rows.
 */
export function recordIdleStopEvent({ relayEventService = () => null, stmts = {} } = {}) {
  return ({ conversationId, idleMinutes, stoppedAt } = {}) => {
    if (!conversationId) return;
    relayEventService()?.record?.('session_idle_stopped', conversationId, idleStopEventDetail({
      conversationId,
      conversation: stmts.getConvAnyStatus?.get?.(conversationId),
      runtime: stmts.getRuntimeSessionByConversation?.get?.(conversationId),
      idleMinutes,
      stoppedAt,
    }));
  };
}

export function createIdleWorkerStopService({  // () → the setting's hours (0: Never), read at every sweep.
  getIdleStopHours = () => 0,
  // The supervisor: findIdleWorkers({ idleForMs, idleSince }).
  supervisor,
  // sid → the conversation id behind the session, or null.
  conversationIdFor = () => null,
  // sid → whether the session owns a turn the relay handed out (a processing
  // row) or has a message queued (a pending row).
  hasQueuedWork = () => false,
  // conversationId → whether a card waits on the session.
  hasPendingQuestion = () => false,
  // conversationId → the activity tracker's view of it ({ state,
  // lastActivityAt }), or null.
  describeActivity = () => null,
  // sid → the session's last delivery or turn end (epoch ms or ISO), or null.
  lastDeliveryAt = () => null,
  // conversationId → 'flag' | 'watcher' | 'schedule' | null.
  exemptionFor = () => null,
  // async sid → { ok, error? } (createWorkerReplacement().stopWorker).
  stopWorker,
  // The replacement fence the deliveries check.
  fence = null,
  // (sid, fn) → fn's result, under the per-session launch mutex.
  runExclusive = (sid, fn) => fn(),
  // sid → void, after a stop went through: lifts the stop's killed marker so
  // the next message starts a worker at once.
  afterStop = () => {},
  // ({ sdkSessionId, conversationId, idleMinutes, stoppedAt }) → void, once
  // per worker this service stopped (the pipelines' session_idle_stopped).
  // Never for a stop by hand, an archive or a crash: those are not this path.
  onStopped = () => {},
  isShuttingDown = () => false,
  // (candidates, stopOne) → results: runs the sweep's stops together on one
  // grace deadline (session-worker-stop-service.mjs).
  stopTogether = (items, stopOne) => stopSessionWorkersTogether(items, stopOne),
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  sweepIntervalMs = 60_000,
  logger = console,
} = {}) {
  if (typeof stopWorker !== 'function') throw new Error('createIdleWorkerStopService requires stopWorker');
  let timer = null;
  let started = false;
  let sweeping = null;
  let stoppedCount = 0;

  const log = (message) => { try { logger.log?.(`${LOG_TAG} ${message}`); } catch {} };
  const warn = (message) => { try { logger.warn?.(`${LOG_TAG} ${message}`); } catch {} };

  // When the session was last active: its last delivery or turn end, and the
  // tracker's last turn, task output or incoming activity.
  function idleSince(sid) {
    const conversationId = conversationIdFor(sid);
    const activity = conversationId ? describeActivity(conversationId) : null;
    return Math.max(
      toTimeMs(lastDeliveryAt(sid)) || 0,
      toTimeMs(activity?.lastActivityAt) || 0,
    ) || null;
  }

  /**
   * What keeps the session's worker running now, or null when it may stop:
   * 'turn', 'question', 'compaction', 'background', 'queued', or an
   * exemption ('flag', 'watcher', 'schedule'). Throws when a probe does.
   */
  function holdFor(sid, worker) {
    if (hasQueuedWork(sid) === true) return 'queued';
    const release = workerReleaseHold(worker);
    if (release) return release;
    const conversationId = conversationIdFor(sid);
    if (!conversationId) return 'unknown';
    if (hasPendingQuestion(conversationId) === true) return 'question';
    const activity = describeActivity(conversationId);
    if (activity?.state === 'running_turn') return 'turn';
    if (activity?.state === 'background_only') return 'background';
    return exemptionFor(conversationId) || null;
  }

  async function stopOne(candidate, idleForMs, stopOptions = {}) {
    const sid = candidate.sdkSessionId;
    const pid = candidate.pid;
    return runExclusive(sid, async () => {
      // Asked again under the mutex: a message that came meanwhile, or a new
      // process, keeps the worker.
      const current = candidate.worker;
      const again = supervisor.findIdleWorkers({ idleForMs, idleSince }).find((item) => item.sdkSessionId === sid);
      if (!again || again.pid !== pid) return false;
      let hold;
      try { hold = holdFor(sid, again.worker || current); } catch { return false; }
      if (hold) return false;
      const raised = fence && !fence.isHeld(sid, pid);
      if (raised) fence.hold(sid, pid);
      try {
        const result = await stopWorker(sid, stopOptions);
        if (!result?.ok) {
          warn(`could not stop ${sid}: ${result?.error || 'unknown'}`);
          return false;
        }
      } catch (error) {
        warn(`could not stop ${sid}: ${errorText(error, 'worker-stop-failed')}`);
        return false;
      } finally {
        if (raised) fence.release(sid, pid);
      }
      try { afterStop(sid); } catch {}
      stoppedCount += 1;
      const idleMinutes = Math.floor(again.idleForMs / 60_000);
      log(`stopped the worker of session ${sid}: idle ${idleMinutes} min`);
      try {
        onStopped({ sdkSessionId: sid, conversationId: conversationIdFor(sid), idleMinutes, stoppedAt: new Date(now()).toISOString() });
      } catch (error) {
        warn(`stop note for ${sid} failed: ${errorText(error, 'unknown')}`);
      }
      return true;
    });
  }

  /** One pass: resolves to the session ids it stopped; never rejects. */
  async function sweep() {
    const stopped = [];
    if (isShuttingDown()) return stopped;
    let idleForMs = 0;
    try { idleForMs = idleWorkerStopMs(getIdleStopHours()); } catch { return stopped; }
    if (idleForMs <= 0) return stopped;
    let candidates = [];
    try {
      candidates = supervisor.findIdleWorkers({ idleForMs, idleSince }) || [];
    } catch (error) {
      warn(`cannot list workers: ${errorText(error, 'unknown')}`);
      return stopped;
    }
    const free = [];
    for (const candidate of candidates) {
      if (isShuttingDown()) break;
      let hold;
      try {
        hold = holdFor(candidate.sdkSessionId, candidate.worker);
      } catch {
        continue;
      }
      if (!hold) free.push(candidate);
    }
    // Together: each worker is asked to stop and given the grace period to
    // end on its own, and those periods share one deadline
    // (stopSessionWorkersTogether), so a sweep of N waits it once.
    const results = await stopTogether(free, async (candidate, stopOptions) => {
      try {
        return await stopOne(candidate, idleForMs, stopOptions);
      } catch (error) {
        warn(`stop of ${candidate.sdkSessionId} failed: ${errorText(error, 'unknown')}`);
        return false;
      }
    });
    free.forEach((candidate, index) => { if (results[index] === true) stopped.push(candidate.sdkSessionId); });
    return stopped;
  }

  function runSweep() {
    if (sweeping) return sweeping;
    sweeping = sweep().catch(() => []).finally(() => { sweeping = null; });
    return sweeping;
  }

  function scheduleNext() {
    timer = setTimeoutImpl(() => {
      timer = null;
      if (!started) return;
      void runSweep();
      scheduleNext();
    }, sweepIntervalMs);
    timer?.unref?.();
  }

  function start() {
    if (started) return;
    started = true;
    scheduleNext();
  }

  function stop() {
    started = false;
    if (timer) clearTimeoutImpl(timer);
    timer = null;
  }

  function status() {
    return { idleStopHours: Number(getIdleStopHours()) || 0, stopped: stoppedCount };
  }

  return { start, stop, sweep: runSweep, holdFor, idleSince, status };
}
