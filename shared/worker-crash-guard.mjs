/**
 * Last-resort crash handling for provider session workers.
 *
 * Without these handlers an uncaught exception (or, on modern Node, an
 * unhandled rejection) kills the worker silently mid-turn: no requeue, no
 * terminal response, just a 'processing' row waiting out the server's
 * dead-worker recovery. The guard requeues every queue row the worker owes
 * work for (continuation rows are torn down server-side by the same route),
 * then exits non-zero so the supervisor sees a real failure.
 *
 * The requeue is strictly bounded: a crash handler that hangs is worse than
 * no handler at all.
 */
/**
 * Post a bounded, fenced requeue for each owed row. Entries are plain ids or
 * { id, attemptId, terminalError, toolStarted } objects: the attempt id fences the requeue
 * (a row that has moved on to another attempt must not be yanked back by a
 * dying predecessor), and a `terminalError` makes the requeue route fail the
 * row outright — for a row whose prompt was already consumed, which must not
 * be requeued and run a second time. Never waits longer than `timeoutMs`.
 */
export async function requeueOwedRows({ api, entries = [], timeoutMs = 2_000 } = {}) {
  const seen = new Set();
  const owed = (Array.isArray(entries) ? entries : [])
    .map((entry) => (entry && typeof entry === 'object'
      ? {
        id: String(entry.id || '').trim(),
        attemptId: String(entry.attemptId || '').trim() || null,
        terminalError: entry.terminalError && typeof entry.terminalError === 'object' ? entry.terminalError : null,
        // A tool ran in this delivery: the route must not run it again.
        toolStarted: entry.toolStarted === true,
      }
      : { id: String(entry || '').trim(), attemptId: null, terminalError: null, toolStarted: false }))
    .filter((entry) => {
      if (!entry.id || seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
  if (!owed.length || typeof api !== 'function') return;
  let timer = null;
  await Promise.race([
    Promise.allSettled(owed.map((entry) => api('POST', '/api/requeue', {
      messageId: entry.id,
      ...(entry.attemptId ? { attemptId: entry.attemptId } : {}),
      ...(entry.terminalError ? { terminalError: entry.terminalError } : {}),
      ...(entry.toolStarted ? { toolStarted: true } : {}),
    }))),
    new Promise((resolve) => {
      timer = setTimeout(resolve, Math.max(0, Number(timeoutMs) || 0));
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

export function installWorkerCrashGuard({
  api,
  workerName = 'session-worker',
  getActiveQueueMessageIds = () => [],
  onBeforeExit = () => {},
  requeueTimeoutMs = 2_000,
  exit = (code) => process.exit(code),
  processImpl = process,
  logError = (...args) => console.error(...args),
} = {}) {
  let crashing = false;
  const handler = (kind) => (error) => {
    if (crashing) return;
    crashing = true;
    logError(`${workerName} ${kind}:`, error?.stack || error?.message || error);
    (async () => {
      try {
        await requeueOwedRows({ api, entries: getActiveQueueMessageIds() || [], timeoutMs: requeueTimeoutMs });
      } catch {}
      try { onBeforeExit(); } catch {}
      exit(1);
    })();
  };
  const onException = handler('uncaughtException');
  const onRejection = handler('unhandledRejection');
  processImpl.on('uncaughtException', onException);
  processImpl.on('unhandledRejection', onRejection);
  return {
    uninstall() {
      processImpl.off('uncaughtException', onException);
      processImpl.off('unhandledRejection', onRejection);
    },
  };
}
