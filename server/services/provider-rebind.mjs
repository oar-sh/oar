/**
 * The one provider rebind left: an OpenAI chat with no message yet takes
 * another model, its worker stopped and launched again on it (the model is
 * put back, and the worker launched again, when that fails). No settings
 * change moves a chat to another provider.
 *
 * createProviderRebind(deps) is called once, at the relay's start, after the
 * supervisor; it keeps no state and reads deps at each call. The worker stop
 * is the rebind's own. The registry, supervisor and process inspector are
 * the relay's one instance each.
 */

import { killTmuxSession } from './session-worker-launch-service.mjs';
import { stopSessionWorkerProcesses } from './session-worker-stop-service.mjs';

/**
 * @param {object} deps
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.sessionWorkerRegistry the relay's one worker registry
 * @param {object} deps.sessionWorkerSupervisor the relay's one worker supervisor
 * @param {object} deps.sessionWorkerProcessInspector the relay's one process inspector
 * @param {(pid: number) => boolean} deps.isProcessAlive
 */
export function createProviderRebind(deps) {
  return {
    rebindUnstartedOpenAIConversationModel: (request) => rebindUnstartedOpenAIConversationModel(deps, request),
  };
}

async function stopSessionWorkerForProviderRebind(deps, sdkSessionId) {
  const { sessionWorkerRegistry, sessionWorkerSupervisor, sessionWorkerProcessInspector, isProcessAlive } = deps;
  const sessionId = String(sdkSessionId || '').trim();
  if (!sessionId) return false;
  const currentWorker = sessionWorkerRegistry?.getWorker?.(sessionId) || null;
  sessionWorkerSupervisor?.markKilled?.(sessionId);
  const cancelledStart = await sessionWorkerSupervisor?.cancelPendingStart?.(sessionId, { wait: true });
  // Read off the thread; an unreadable list throws, and this caller treats
  // that as fatal (a rebind next to a process it could not see is worse).
  const discoveredProcesses = process.platform === 'win32'
    ? await sessionWorkerProcessInspector.findWindowsProcessTreeForSessionAsync(sessionId, { fresh: true })
    : await sessionWorkerProcessInspector.findProcessesForSessionAsync(sessionId, { fresh: true });
  const currentWorkerPid = Number(currentWorker?.pid);
  const hadActiveWorker = discoveredProcesses.some((entry) => isProcessAlive(Number(entry?.processId)))
    || (Number.isInteger(currentWorkerPid) && currentWorkerPid > 0 && isProcessAlive(currentWorkerPid))
    || cancelledStart?.hadPending === true;
  if (!hadActiveWorker) {
    sessionWorkerRegistry?.removeWorker?.(sessionId);
    sessionWorkerSupervisor?.clearRestartSchedule?.(sessionId, { resetKilledMarker: true });
    sessionWorkerSupervisor?.resetHealth?.(sessionId, { clearFailureCount: false });
    return false;
  }

  const stopped = await stopSessionWorkerProcesses({
    sdkSessionId: sessionId,
    worker: currentWorker,
    processInspector: sessionWorkerProcessInspector,
    isPidAliveImpl: isProcessAlive,
    killTmuxSessionImpl: killTmuxSession,
  });
  // This caller treats a surviving process as fatal; the CWD relaunch route
  // instead reports it, so the shared service never throws on its own.
  if (!stopped.ok) {
    throw new Error(stopped.error || `worker-stop-timeout:${(stopped.remainingPids || []).join(',')}`);
  }

  sessionWorkerRegistry?.removeWorker?.(sessionId);
  sessionWorkerSupervisor?.clearRestartSchedule?.(sessionId);
  sessionWorkerSupervisor?.resetHealth?.(sessionId, { clearFailureCount: false });
  return true;
}

async function rebindUnstartedOpenAIConversationModel(deps, { conversationId, model } = {}) {
  const { stmts, sessionWorkerSupervisor } = deps;
  const normalizedConversationId = String(conversationId || '').trim();
  const nextModel = String(model || '').trim();
  const runtimeSession = normalizedConversationId
    ? stmts.getRuntimeSessionByConversation.get(normalizedConversationId)
    : null;
  if (!runtimeSession || String(runtimeSession.provider_type || '').trim().toLowerCase() !== 'openai') {
    throw new Error('openai-runtime-session-not-found');
  }
  const previousModel = String(runtimeSession.provider_model || runtimeSession.model || '').trim();
  if (!nextModel || nextModel === previousModel) return runtimeSession;
  const messageCount = Number(stmts.getConversationMessageCount.get(normalizedConversationId)?.count || 0);
  const activeQueueCount = Number(stmts.getConversationActiveQueueCount.get(normalizedConversationId)?.count || 0);
  if (messageCount > 0 || activeQueueCount > 0) {
    throw new Error('openai-session-model-locked');
  }
  const ownerSessionId = String(
    runtimeSession.sdk_session_id
    || stmts.getConv.get(normalizedConversationId)?.sdk_session_id
    || normalizedConversationId,
  ).trim();
  let workerWasStopped = false;
  let providerWasUpdated = false;
  try {
    if (ownerSessionId) {
      workerWasStopped = await stopSessionWorkerForProviderRebind(deps, ownerSessionId);
    }
    stmts.updateRuntimeSessionProvider.run(
      'openai',
      nextModel,
      nextModel,
      new Date().toISOString(),
      runtimeSession.id,
    );
    providerWasUpdated = true;
    if (workerWasStopped && ownerSessionId) {
      sessionWorkerSupervisor?.clearRestartSchedule?.(ownerSessionId, { resetKilledMarker: true });
      const ensured = await sessionWorkerSupervisor?.ensureWorker?.(ownerSessionId, {
        allowProcessReuse: false,
      });
      if (!ensured?.ok) throw new Error(ensured?.error || 'worker-relaunch-failed');
    }
    return stmts.getRuntimeSessionByConversation.get(normalizedConversationId);
  } catch (error) {
    if (providerWasUpdated) {
      stmts.updateRuntimeSessionProvider.run(
        'openai',
        previousModel,
        previousModel,
        new Date().toISOString(),
        runtimeSession.id,
      );
    }
    if (workerWasStopped && ownerSessionId) {
      sessionWorkerSupervisor?.clearRestartSchedule?.(ownerSessionId, { resetKilledMarker: true });
      await sessionWorkerSupervisor?.ensureWorker?.(ownerSessionId, {
        allowProcessReuse: false,
      });
    }
    throw error;
  }
}
