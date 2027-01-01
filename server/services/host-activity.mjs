// What keeps the host up, and the deferred host suspend that waits for it:
// whether a session's worker is alive, a conversation's title for a blocker,
// the activity collector (turns, background work of live workers, running
// sub-agents, open CI runs) and the host-suspend service built on it. The
// runtime makes one; deps are read at each call, and the watched
// conversations, the CI snapshot service and the suspend service belong to
// that one.

import { createGitHubCiActivityService } from './github-ci-activity-service.mjs';
import { runHostSuspendToRam } from './host-suspend-command.mjs';
import { createHostSuspendService } from './host-suspend-service.mjs';
import { normalizeUiLocale, tServer } from '../i18n.mjs';

// The relay's stop reason (shutdownRuntime: api-restart:…, SIGTERM, …) as a
// word for the dropped push; English and an unknown reason keep it as it comes.
const DROP_REASON_TEXT = [
  [/^(?:api-restart(?::.*)?|restart|restarting)$/, (l) => tServer(l, 'push.hostSuspend.reason.restart', 'restarting')],
  [/^api-shutdown(?::.*)?$/, (l) => tServer(l, 'push.hostSuspend.reason.shutdown', 'shutting down')],
  [/^SIG(?:TERM|INT)$/, (l) => tServer(l, 'push.hostSuspend.reason.stopped', 'stopped')],
  [/^host-reboot$/, (l) => tServer(l, 'push.hostSuspend.reason.hostReboot', 'rebooting the host')],
];

export function hostSuspendDropReasonText(reason, locale = 'en') {
  const raw = String(reason || '') || 'restarting';
  if ((normalizeUiLocale(locale) || 'en') === 'en') return raw;
  const hit = DROP_REASON_TEXT.find(([pattern]) => pattern.test(raw));
  return hit ? hit[1](locale) : raw;
}

const hostActivityWorkerStatuses = new Set(['starting', 'ready', 'processing']);
export function hostActivityPidAlive(pidValue) {
  const pid = Number(pidValue);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function createHostActivity(deps) {
  function hostActivityWorkerAlive(key) {
    const { sessionWorkerRegistry } = deps;
    const worker = sessionWorkerRegistry?.getWorker?.(key)
      || sessionWorkerRegistry?.getWorkerByConversationId?.(key)
      || null;
    if (!worker) return false;
    return hostActivityWorkerStatuses.has(String(worker.status || '').trim().toLowerCase())
      && hostActivityPidAlive(worker.pid);
  }
  const hostSuspendWatchedConversationIds = new Set();
  const githubCiActivityService = createGitHubCiActivityService({ logger: console });
  function hostActivityTitle(conversationId, fallbackTitle = null) {
    const { stmts } = deps;
    const title = String(fallbackTitle || stmts.getConv?.get?.(conversationId)?.title || '').trim();
    return title || String(conversationId || '').slice(0, 8);
  }
  function collectHostActivity({ request = null } = {}) {
    const { stmts, usageLimitPauseService, backgroundWorkView, resolveConversationWorkspaceState } = deps;
    const blockers = [];
    const turnsByConversation = stmts.listActiveQueueCountsByConversation?.all?.() || [];
    for (const row of turnsByConversation) {
      const conversationId = String(row.conversation_id || '');
      if (!conversationId) continue;
      hostSuspendWatchedConversationIds.add(conversationId);
      const count = Number(row.cnt || 0);
      // A turn paused at the Claude usage limit is work still owed: the host
      // stays up for one that resumes by itself, not for one that waits for
      // the user.
      const pause = count === 1 ? usageLimitPauseService.getPause(conversationId) : null;
      if (pause && !pause.auto) continue;
      blockers.push({
        kind: 'turn',
        conversationId,
        title: hostActivityTitle(conversationId, row.title),
        count,
        // For the browser, which words the line itself; detail stays English.
        ...(pause ? { pauseLabel: pause.label, resumeAt: pause.resumeAt } : {}),
        detail: pause
          ? `turn paused at the Claude ${pause.label} until ${pause.resumeAt}`
          : (count > 1 ? `${count} turns running` : 'turn running'),
      });
    }
    // Background work of live workers, and a runtime too young to know of it
    // (services/background-work-view.mjs).
    for (const blocker of backgroundWorkView.blockers()) {
      if (blocker.conversationId) hostSuspendWatchedConversationIds.add(blocker.conversationId);
      blockers.push(blocker);
    }
    const runningSubagents = Number(stmts.countRunningSubagentRuns?.get?.()?.cnt || 0);
    // CI is only worth a network round-trip for workspaces that were busy since
    // the request (or, for the modal's peek, that are busy right now).
    const roots = [...hostSuspendWatchedConversationIds]
      .map((conversationId) => {
        try { return resolveConversationWorkspaceState({ conversationId })?.currentWorkspaceRootPath || ''; } catch { return ''; }
      })
      .filter(Boolean);
    if (roots.length) void githubCiActivityService.describeRuns(roots).catch(() => {});
    const ci = roots.length ? githubCiActivityService.snapshot(roots) : { repos: [], unknown: [], blockers: [] };
    blockers.push(...ci.blockers);
    if (!request && !hostSuspendService.getState().pending) hostSuspendWatchedConversationIds.clear();
    return { blockers, runningSubagents, ci };
  }
  const hostSuspendService = createHostSuspendService({
    collectActivity: collectHostActivity,
    runSuspend: () => runHostSuspendToRam({ logger: console }),
    logger: console,
    onStateChange: (state) => {
      if (state.status === 'idle') hostSuspendWatchedConversationIds.clear();
      try { deps.io.emit('host_suspend_state', state); } catch {}
    },
    onSuspended: () => {
      void deps.pushDispatchService.notifyHostSuspend({ body: (l) => tServer(l, 'push.hostSuspend.now', 'All agents finished; the host is suspending now.') });
    },
    onDropped: (state, reason) => {
      void deps.pushDispatchService.notifyHostSuspend({ body: (l) => tServer(l, 'push.hostSuspend.dropped', 'Queued host suspend dropped: relay {reason}.', { reason: hostSuspendDropReasonText(reason, l) }) });
    },
  });

  return { hostActivityWorkerAlive, hostActivityTitle, collectHostActivity, hostSuspendService };
}
