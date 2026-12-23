'use strict';

// What the workers reported of the turns they started (POST /api/turn-started):
// when the model turn of a row's attempt began, and when its first tool call
// began. Recovery reads it for the started-turn rule: a turn whose worker is
// gone, or that the worker hands back, runs again only while no tool had
// started in that attempt (nothing happened outside the model); once one had,
// it may have changed something, and the row fails with `relay.may-have-run`
// instead of running a second time.
//
// Kept on the row (queue.started_at, queue.tool_started_at, migration 0074)
// and in memory, keyed by the attempt, for the life of the runtime: a write
// that fails (a full disk) still leaves the memory, and a claim clears the
// columns, so both always describe the attempt the row is on. One ledger per
// database handle (turnStartLedgerFor): the route and the recovery paths are
// made in different places and must read the same memory.

import { hasQueueTurnStarted } from '../migrations/0074-queue-turn-started.mjs';

export const MAY_HAVE_RUN_CODE = 'may-have-run';
export const MAY_HAVE_RUN_STABLE_CODE = 'relay.may-have-run';
export const MAY_HAVE_RUN_MESSAGE = 'This prompt may have run partly before its worker stopped (tools had started).';
export const MAY_HAVE_RUN_GUIDANCE = 'It was not run again; send it again if needed.';
// Attempts remembered at most; the oldest go first. A row's attempt ends
// long before this many newer ones started.
export const TURN_START_MEMORY_MAX = 5_000;

/** The failure record of a row that is not run again because a tool had started. */
export function buildMayHaveRunFailure({ reason = 'recovery', retryCount = null } = {}) {
  return {
    kind: 'terminal',
    error: MAY_HAVE_RUN_CODE,
    code: MAY_HAVE_RUN_CODE,
    stableCode: MAY_HAVE_RUN_STABLE_CODE,
    message: MAY_HAVE_RUN_MESSAGE,
    guidance: MAY_HAVE_RUN_GUIDANCE,
    reason: String(reason || 'recovery'),
    ...(retryCount === null ? {} : { retryCount }),
    failedAt: new Date().toISOString(),
  };
}

/** The chat text of that failure. */
export function mayHaveRunFailureText() {
  return `${MAY_HAVE_RUN_MESSAGE} Error code: ${MAY_HAVE_RUN_STABLE_CODE}. ${MAY_HAVE_RUN_GUIDANCE}`;
}

function idOf(value) {
  return String(value ?? '').trim();
}

export function createTurnStartLedger({ db, now = () => new Date().toISOString(), maxEntries = TURN_START_MEMORY_MAX, warn = (line) => console.warn(line) } = {}) {
  let columns = false;
  try {
    columns = typeof db?.prepare === 'function' && hasQueueTurnStarted(db);
  } catch {}
  // Only the row's current attempt, while it is processing: a late report of
  // a superseded attempt changes nothing.
  const mark = columns ? db.prepare(`
    UPDATE queue
    SET started_at = COALESCE(started_at, @at),
        tool_started_at = CASE WHEN @tool = 1 THEN COALESCE(tool_started_at, @at) ELSE tool_started_at END
    WHERE id = @id AND status = 'processing' AND COALESCE(attempt_id, '') = @attemptId
  `) : null;
  // queue id → { attemptId, startedAt, toolStartedAt }
  const memory = new Map();

  function remember(id, attemptId, { toolStarted, at }) {
    const known = memory.get(id);
    const entry = known && known.attemptId === attemptId ? known : { attemptId, startedAt: null, toolStartedAt: null };
    entry.startedAt = entry.startedAt || at;
    if (toolStarted) entry.toolStartedAt = entry.toolStartedAt || at;
    memory.delete(id);
    memory.set(id, entry);
    while (memory.size > maxEntries) memory.delete(memory.keys().next().value);
    return entry;
  }

  /**
   * A worker's report for a row's attempt (already fenced by the caller).
   * The memory always takes it; `stored` says whether the row did too.
   */
  function note({ id, attemptId = '', toolStarted = false } = {}) {
    const rowId = idOf(id);
    if (!rowId) return { stored: false };
    const at = now();
    const attempt = idOf(attemptId);
    remember(rowId, attempt, { toolStarted, at });
    if (!mark) return { stored: false };
    try {
      return { stored: mark.run({ id: rowId, attemptId: attempt, tool: toolStarted ? 1 : 0, at }).changes > 0 };
    } catch (error) {
      warn(`[turn-started] ${rowId.slice(0, 8)} kept in memory only: ${String(error?.message || error).slice(0, 200)}`);
      return { stored: false };
    }
  }

  function memoryFor(row) {
    const entry = memory.get(idOf(row?.id));
    return entry && entry.attemptId === idOf(row?.attempt_id) ? entry : null;
  }

  /** Whether the row's current attempt reported its start. */
  function started(row) {
    return !!(row?.started_at || row?.tool_started_at || memoryFor(row)?.startedAt);
  }

  /** Whether a tool had started in the row's current attempt. */
  function toolStarted(row) {
    return !!(row?.tool_started_at || memoryFor(row)?.toolStartedAt);
  }

  return { note, started, toolStarted, hasColumns: () => columns, size: () => memory.size };
}

const ledgers = new WeakMap();

/** The one ledger of a database handle. */
export function turnStartLedgerFor(db, options = {}) {
  if (!db || typeof db !== 'object') return createTurnStartLedger({ db: null, ...options });
  let ledger = ledgers.get(db);
  if (!ledger) {
    ledger = createTurnStartLedger({ db, ...options });
    ledgers.set(db, ledger);
  }
  return ledger;
}
