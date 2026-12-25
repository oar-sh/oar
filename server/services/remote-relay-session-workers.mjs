/**
 * The target relay's session workers as relay_tool's list_sessions and
 * read_session show them, read from that relay's /api/status.
 */

import { toText } from './remote-relay-info.mjs';

// Worker statuses that mean "working on something right now" (scope active).
const WORKING_WORKER_STATUSES = new Set(['starting', 'processing']);
// A worker process that is up; the one a session's `worker` field names when
// the registry holds more than one entry for its conversation.
const LIVE_WORKER_STATUSES = new Set(['starting', 'ready', 'processing']);

/**
 * From a relay's /api/status: `working`, the conversations whose worker is
 * starting or running a turn, and `workerFor(conversationId)`, that
 * conversation's `worker` field (kind, build id, and whether it runs other
 * code than that relay, which the relay judges against its own build id and
 * recycles between turns), or null. A relay that predates build ids gives
 * null build ids and never `stale`. A stale worker the recycle holds names
 * what it waits for (`hold`: turn, question, compaction, background, settle,
 * quiet, steering), from the status's `sessionWorker.recycle.waiting`.
 */
export function sessionWorkersFromStatus(status) {
  const working = new Set();
  const byConversation = new Map();
  const workers = Array.isArray(status?.sessionWorker?.workers) ? status.sessionWorker.workers : [];
  const waiting = Array.isArray(status?.sessionWorker?.recycle?.waiting) ? status.sessionWorker.recycle.waiting : [];
  const holdBySession = new Map(waiting.map((entry) => [toText(entry?.sdkSessionId), toText(entry?.hold)]));
  for (const worker of workers) {
    const conversationId = toText(worker?.conversationId);
    if (!conversationId) continue;
    const workerStatus = toText(worker?.status).toLowerCase();
    if (WORKING_WORKER_STATUSES.has(workerStatus)) working.add(conversationId);
    const known = byConversation.get(conversationId);
    if (known && (known.live || !LIVE_WORKER_STATUSES.has(workerStatus))) continue;
    const stale = worker?.stale === true;
    const hold = stale ? holdBySession.get(toText(worker?.sdkSessionId)) || '' : '';
    byConversation.set(conversationId, {
      live: LIVE_WORKER_STATUSES.has(workerStatus),
      field: {
        kind: toText(worker?.kind) || null,
        buildId: toText(worker?.buildId) || null,
        stale,
        ...(hold ? { hold } : {}),
      },
    });
  }
  return {
    working,
    workerFor: (conversationId) => byConversation.get(toText(conversationId))?.field || null,
  };
}
