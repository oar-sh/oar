// The queued relay restart and shutdown, as the runtime wires it: the queue's
// counts, the maximum wait (a setting, or the environment's pin), the picture
// a confirmation shows before anything is queued, and the requests, cancels
// and answers the routes make (services/relay-restart-queue.mjs holds the
// state machine). The runtime makes one; deps are read at each call, and the
// queue and the picture collector belong to that one.

import { RELAY_RESTART_EXIT_CODE } from '../relay-exit-codes.mjs';
import {
  createRelayRestartQueue,
  parseRelayRestartMaxWaitUpdate,
  readRelayRestartMaxWaitSetting,
  resolveRelayRestartMaxWaitOverrideMs,
  RELAY_RESTART_MAX_WAIT_SETTING_KEY,
} from './relay-restart-queue.mjs';
import { createRestartPictureCollector } from './relay-restart-picture.mjs';
import { currentWorkerStopGraceMs, setRelayStoppingWorkers, STOP_WORKER_CONTROL_TYPE } from './session-worker-stop-service.mjs';
import { tpServer, tServer } from '../i18n.mjs';

const WORKER_STOP_POLL_MS = 100;

// The queued action (relay-restart-queue.mjs: restart or shutdown) as a word
// of the locale; another word stays as it comes.
const ACTION_TEXT = Object.freeze({
  restart: (l) => tServer(l, 'push.relayRestart.action.restart', 'restart'),
  shutdown: (l) => tServer(l, 'push.relayRestart.action.shutdown', 'shutdown'),
});

export function relayRestartActionText(action, locale = 'en') {
  const word = String(action ?? '');
  return Object.hasOwn(ACTION_TEXT, word) ? ACTION_TEXT[word](locale) : word;
}

export function createRelayRestartControl(deps) {
  function queueCounts() {
    const { stmts } = deps;
    const rows = stmts.countStatus.all();
    const map = Object.fromEntries(rows.map(r => [r.status, r.cnt]));
    return { pendingCount: map.pending || 0, processingCount: map.processing || 0, parkedCount: map.parked || 0 };
  }

  // Read once, when the runtime makes this, as it was at boot before.
  const relayRestartMaxWaitOverrideMs = resolveRelayRestartMaxWaitOverrideMs(process.env);
  if (relayRestartMaxWaitOverrideMs !== null) {
    console.log(`${deps.runtimeLogPrefix()}Relay restart max wait pinned to ${relayRestartMaxWaitOverrideMs} ms (OAR_RELAY_RESTART_MAX_WAIT_MS)`);
  }
  function getRelayRestartMaxWaitMinutes() {
    const { readAppSettingValue } = deps;
    return readRelayRestartMaxWaitSetting(readAppSettingValue(RELAY_RESTART_MAX_WAIT_SETTING_KEY));
  }
  function setRelayRestartMaxWaitMinutes(value) {
    const { stmts } = deps;
    if (!stmts.upsertAppSetting) return { ok: false, error: 'Relay restart settings are unavailable' }; // i18n-ignore: an API error; the app shows it by code (SRV-ERRORS-UI)
    const parsed = parseRelayRestartMaxWaitUpdate(value);
    if (!parsed.ok) return parsed;
    stmts.upsertAppSetting.run(RELAY_RESTART_MAX_WAIT_SETTING_KEY, String(parsed.minutes), new Date().toISOString());
    // A queued request measures its current period against the new value.
    relayRestartQueue.refresh();
    return { ok: true, maxWaitMinutes: parsed.minutes };
  }
  let restartPictureCollector = null;
  // What a restart would wait for, hold and leave running (the confirmation
  // asks before anything is queued). Built on first use: the background-work
  // view is set up further down.
  function collectRestartPicture({ action = 'restart' } = {}) {
    const { db, backgroundWorkView, workerScope, backgroundTaskStore, resolveConversationRecord, stmts, hostActivityTitle } = deps;
    if (!restartPictureCollector) {
      restartPictureCollector = createRestartPictureCollector({
        db,
        backgroundWorkView,
        workerScopes: () => workerScope.inUse(),
        listHeldTasks: () => backgroundTaskStore.listRestored().map(({ key, task }) => ({
          conversationId: resolveConversationRecord({ conversationId: key, sdkSessionId: key })?.id || key,
          description: task?.description || task?.taskType || '',
        })),
        providerOf: (conversationId) => stmts.getRuntimeSessionByConversation?.get?.(conversationId)?.provider_type,
        titleOf: (conversationId) => hostActivityTitle(conversationId),
      });
    }
    return restartPictureCollector({ action });
  }
  function exitRuntime({ action, reason, requestedBy, requestedAt }) {
    const { relayEventService, sessionWorkerWebSocketService, shutdownRuntime } = deps;
    const exitCode = action === 'restart' ? RELAY_RESTART_EXIT_CODE : 0;
    // The next start tells the conversations that asked for relay_restarted
    // how this one ended (services/relay-event-service.mjs).
    try { relayEventService?.noteRelayExit({ action, reason, requestedBy, requestedAt }); } catch {}
    sessionWorkerWebSocketService.emitDraining(`api-${action}:${reason}`);
    void shutdownRuntime(`api-${action}:${reason}`, { exitCode });
  }
  // A shutdown asked with `stopWorkers` (`oar stop`) first asks each
  // connected session worker to stop (stop_worker: it runs its own shutdown)
  // and waits until their sockets have closed or the grace period of Settings
  // (worker_stop_grace_ms) is over, once, on one deadline. Then it exits as
  // any shutdown, whether a worker hangs or not. This comes before the
  // draining event, since a worker closes its socket on that one. A restart
  // keeps its workers.
  let stopWorkersFirst = false;
  let stoppingWorkers = false;
  const shuttingDown = () => deps.runtimeShutdownStarted || stoppingWorkers;
  async function stopWorkersBeforeExit() {
    const sockets = deps.sessionWorkerWebSocketService;
    const graceMs = currentWorkerStopGraceMs();
    const asked = sockets.sendControlToAllSessions?.({ type: STOP_WORKER_CONTROL_TYPE }) || [];
    if (!asked.length) return;
    console.log(`${deps.runtimeLogPrefix()}Relay shutdown: asked ${asked.length} session worker(s) to stop, waiting up to ${graceMs} ms`);
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && asked.some((sid) => sockets.hasWorkerSocket?.(sid))) {
      await new Promise((resolve) => setTimeout(resolve, WORKER_STOP_POLL_MS));
    }
  }
  const relayRestartQueue = createRelayRestartQueue({
    getCounts: () => queueCounts(),
    collectPicture: collectRestartPicture,
    startShutdown: (info) => {
      const stopWorkers = stopWorkersFirst && info.action === 'shutdown';
      stopWorkersFirst = false;
      if (!stopWorkers) return exitRuntime(info);
      // From here on no worker starts, until the exit (or an exit that fails).
      stoppingWorkers = true;
      setRelayStoppingWorkers(true);
      void stopWorkersBeforeExit().catch(() => {}).then(() => exitRuntime(info)).catch((error) => {
        // The exit failed: the relay runs on, so it primes and stops again.
        stoppingWorkers = false;
        setRelayStoppingWorkers(false);
        console.warn(`${deps.runtimeLogPrefix()}Relay shutdown failed after the workers stopped: ${error?.message || error}`);
      });
    },
    getMaxWaitMs: () => (relayRestartMaxWaitOverrideMs !== null
      ? relayRestartMaxWaitOverrideMs
      : getRelayRestartMaxWaitMinutes() * 60_000),
    isShuttingDown: shuttingDown,
    onStateChange: (state) => {
      try { deps.io.emit('relay_shutdown_state', state); } catch {}
    },
    onMaxWaitReached: (state) => {
      const { pushDispatchService } = deps;
      const sessions = Array.isArray(state.waitingFor) ? state.waitingFor.length : 0;
      const minutes = Math.max(1, Math.round(Number(state.maxWaitMs || 0) / 60_000));
      void pushDispatchService.notifyRelayRestart({
        body: (l) => tpServer(l, 'push.relayRestart.waited', {
          one: 'The queued relay {action} has waited {minutes} min for {count} session. Restart now, keep waiting or cancel it.',
          other: 'The queued relay {action} has waited {minutes} min for {count} sessions. Restart now, keep waiting or cancel it.',
        }, { action: relayRestartActionText(state.action, l), minutes, count: sessions }),
      });
    },
    logger: console,
    logPrefix: () => deps.runtimeLogPrefix(),
  });

  function relayShutdownStatePayload() {
    return relayRestartQueue.getState();
  }

  function cancelRelayShutdown({ requestedBy = 'localhost-api' } = {}) {
    const { relayEventService, wakeSessionWorkerQueue } = deps;
    const result = relayRestartQueue.cancel({ requestedBy });
    if (result?.cancelled) {
      stopWorkersFirst = false;
      relayEventService?.noteRestartCancelled();
      // The queued restart held deliveries back: they go out now.
      wakeSessionWorkerQueue('restart-cancelled');
    }
    return result;
  }

  function keepWaitingForRelayShutdown({ requestedBy = 'localhost-api' } = {}) {
    return relayRestartQueue.keepWaiting({ requestedBy });
  }

  // runtimeShutdownStarted is read where it is used: an immediate request
  // starts the shutdown inside relayRestartQueue.request(), and the runtime's
  // shutdownRuntime() sets the flag there.
  function requestRelayShutdown({ stopWorkers = false, ...options } = {}) {
    const { relayEventService } = deps;
    // The loop guard of relay_restarted: a conversation whose turn answers the
    // last restart is not woken by this one. Noted first, since an immediate
    // request exits from inside the call.
    if (!shuttingDown()) relayEventService?.noteRestartRequested();
    if (stopWorkers === true && !shuttingDown()) stopWorkersFirst = true;
    const result = relayRestartQueue.request(options);
    if (!relayRestartQueue.isQueued() && !shuttingDown()) {
      stopWorkersFirst = false;
      relayEventService?.noteRestartCancelled();
    }
    // The wait the caller may allow for the workers' own stop.
    const stopsWorkers = stopWorkers === true && result?.accepted === true && result.action === 'shutdown';
    return stopsWorkers ? { ...result, workerStopGraceMs: currentWorkerStopGraceMs() } : result;
  }

  return {
    queueCounts,
    relayRestartMaxWaitOverrideMs,
    getRelayRestartMaxWaitMinutes,
    setRelayRestartMaxWaitMinutes,
    collectRestartPicture,
    relayRestartQueue,
    relayShutdownStatePayload,
    cancelRelayShutdown,
    keepWaitingForRelayShutdown,
    requestRelayShutdown,
  };
}
