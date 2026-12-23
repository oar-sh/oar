/**
 * The finished turns a worker ran, kept until the relay has their result.
 *
 * A turn that ran must not run again. When the relay cannot store a result
 * (it restarts, its disk is full, a proxy answers 5xx in its place), sending
 * the prompt back to the queue ran it a second time: the duplicates of a relay
 * that could not write. So the worker keeps the result instead and posts it
 * again until the relay takes it, and a delivery of a row whose result it
 * holds posts that result rather than starting the turn.
 *
 * In memory: a worker outlives its relay's restarts, which is what this is
 * for. Bounded both ways, the newest `maxEntries` for `ttlMs`.
 *
 * What the heartbeat says (`heldResultIds`, read by the relay):
 *   heldResultIds: string[]   queue ids whose result this worker holds and the
 *                             relay has not taken yet (no 2xx). The worker
 *                             posts each again, under the attempt id of the
 *                             row's last delivery, until it is taken, the row
 *                             went to another attempt (409 stale_attempt),
 *                             the row is gone (404/410), or `ttlMs` passed.
 *                             Absent when none is held.
 */
import { isTransientRelayError } from './relay-errors.mjs';

export const FINISHED_TURNS_MAX = 200;
export const FINISHED_TURNS_TTL_MS = 24 * 60 * 60_000;
export const FINISHED_TURN_FIRST_RETRY_MS = 2_000;
export const FINISHED_TURN_MAX_RETRY_MS = 60_000;
// A relay that took the connection and never answers is one that did not take
// the result: the post gives up after this long and is asked again. Generous,
// because the route may hold a result for a while before it answers (a
// question card that was just answered); Copilot's own limit is the same.
export const FINISHED_TURN_REQUEST_TIMEOUT_MS = 90_000;

/** A 409 whose detail names `stale_attempt`: the row went to another attempt. */
export function isStaleAttemptError(error) {
  if (Number(error?.status) !== 409) return false;
  const detail = error?.detail;
  const text = typeof detail === 'string' ? detail : String(detail?.error || '');
  return /stale_attempt/.test(`${text} ${error?.message || ''}`);
}

function isGoneError(error) {
  const status = Number(error?.status);
  return status === 404 || status === 410;
}

function idOf(value) {
  return String(value || '').trim();
}

export function createFinishedTurnStore({
  api,
  maxEntries = FINISHED_TURNS_MAX,
  ttlMs = FINISHED_TURNS_TTL_MS,
  firstRetryMs = FINISHED_TURN_FIRST_RETRY_MS,
  maxRetryMs = FINISHED_TURN_MAX_RETRY_MS,
  // Each post gives up after this long and counts as not taken (0: no limit).
  requestTimeoutMs = FINISHED_TURN_REQUEST_TIMEOUT_MS,
  timeoutSignal = (ms) => AbortSignal.timeout(ms),
  now = () => Date.now(),
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
  dbg = () => {},
} = {}) {
  // queue id → { body, attemptId, finishedAt, held, failures, timer, inFlight, superseded }
  const entries = new Map();
  let stopped = false;

  function requestOptions() {
    return requestTimeoutMs > 0 ? { signal: timeoutSignal(requestTimeoutMs) } : {};
  }

  function bodyFor(entry) {
    const { attemptId: _attemptId, ...rest } = entry.body;
    return { ...rest, ...(entry.attemptId ? { attemptId: entry.attemptId } : {}) };
  }

  function clearTimer(entry) {
    if (!entry.timer) return;
    clearTimeoutImpl(entry.timer);
    entry.timer = null;
  }

  function prune() {
    const cutoff = now() - ttlMs;
    for (const [id, entry] of entries) {
      if (entry.finishedAt >= cutoff) continue;
      if (entry.held) dbg('finished turn result given up after its time', id);
      clearTimer(entry);
      entries.delete(id);
    }
    // Map order is insertion order: the oldest go first.
    while (entries.size > maxEntries) {
      const [id, entry] = entries.entries().next().value;
      if (entry.held) dbg('finished turn result dropped (store full)', id);
      clearTimer(entry);
      entries.delete(id);
    }
  }

  function settle(id, entry, outcome) {
    entry.held = false;
    entry.failures = 0;
    clearTimer(entry);
    return outcome;
  }

  function schedule(id, entry) {
    if (stopped || entry.superseded || !entry.held || entry.timer) return;
    const delay = Math.min(maxRetryMs, firstRetryMs * 2 ** Math.max(0, entry.failures - 1));
    entry.timer = setTimeoutImpl(() => {
      entry.timer = null;
      void attempt(id, entry);
    }, delay);
    entry.timer?.unref?.();
  }

  /**
   * One post of the entry's result. Resolves 'published', 'kept' (not taken
   * yet, tried again later), 'stale' or 'gone'; rejects with a refusal the
   * relay gave (any other 4xx), after which the entry is no longer held.
   */
  function attempt(id, entry) {
    // A newer post for the same id replaced this entry: it posts no more.
    if (entry.superseded) return Promise.resolve('kept');
    if (entry.inFlight) return entry.inFlight;
    const sentAttemptId = entry.attemptId;
    const flight = (async () => {
      try {
        await api('POST', '/api/response', bodyFor(entry), requestOptions());
        if (entry.failures) dbg('finished turn result taken after', entry.failures + 1, 'posts', id);
        return settle(id, entry, 'published');
      } catch (error) {
        if (isStaleAttemptError(error)) {
          // A delivery since this post began names the row's new attempt:
          // the result goes again under it.
          if (entry.attemptId !== sentAttemptId && !entry.superseded) {
            entry.inFlight = null;
            return attempt(id, entry);
          }
          // Another attempt owns the row now. Kept, not held: should the row
          // come back to this worker, its result is posted, not run again.
          dbg('finished turn result refused as stale_attempt; no longer posted', id);
          return settle(id, entry, 'stale');
        }
        if (isGoneError(error)) {
          dbg('finished turn result: the row is gone', id);
          return settle(id, entry, 'gone');
        }
        if (isTransientRelayError(error)) {
          entry.failures += 1;
          if (entry.failures === 1) dbg('the relay did not take the result; keeping it', id, error?.message || String(error));
          schedule(id, entry);
          return 'kept';
        }
        settle(id, entry, 'refused');
        throw error;
      } finally {
        if (entry.inFlight === flight) entry.inFlight = null;
      }
    })();
    entry.inFlight = flight;
    return flight;
  }

  /**
   * Post a finished turn's result (the body of `POST /api/response`, with
   * `messageId` and the delivery's `attemptId`). Resolves 'published', 'kept',
   * 'stale' or 'gone'; a stale_attempt and a refusal reject only with
   * `keep: false`, where a failed post is not kept either: for posts that
   * carry their own retry (settle markers) and still must not run twice.
   */
  async function post(body, { keep = true } = {}) {
    const id = idOf(body?.messageId);
    if (!id) {
      await api('POST', '/api/response', body, requestOptions());
      return 'published';
    }
    if (!keep) {
      await api('POST', '/api/response', body, requestOptions());
      remember(id, body, { held: false });
      return 'published';
    }
    const entry = remember(id, body, { held: true });
    return attempt(id, entry);
  }

  function remember(id, body, { held }) {
    const existing = entries.get(id);
    if (existing) {
      // A post of it may still be in flight; whatever it meets, it must not
      // go on posting outside the map.
      existing.superseded = true;
      existing.held = false;
      clearTimer(existing);
    }
    entries.delete(id);
    const entry = {
      body: { ...body },
      attemptId: idOf(body?.attemptId) || null,
      finishedAt: now(),
      held,
      failures: 0,
      timer: null,
      inFlight: null,
      superseded: false,
    };
    entries.set(id, entry);
    prune();
    return entry;
  }

  /**
   * A delivery of a row. False when no result is kept for it (run the turn).
   * True when one is: the result goes again under the delivery's attempt id,
   * and the turn must not start.
   */
  function redeliver(message) {
    prune();
    const id = idOf(message?.id);
    const entry = id ? entries.get(id) : null;
    if (!entry) return false;
    const attemptId = idOf(message?.attemptId) || null;
    if (attemptId) entry.attemptId = attemptId;
    entry.held = true;
    entry.failures = 0;
    clearTimer(entry);
    void attempt(id, entry).catch((error) => {
      dbg('finished turn result refused on redelivery', id, error?.message || String(error));
    });
    return true;
  }

  /** Post every held result now (the relay just answered a heartbeat). */
  function retryNow() {
    prune();
    for (const [id, entry] of entries) {
      if (!entry.held || entry.inFlight) continue;
      clearTimer(entry);
      void attempt(id, entry).catch(() => {});
    }
  }

  function heldIds() {
    prune();
    return [...entries].filter(([, entry]) => entry.held).map(([id]) => id);
  }

  function has(id) {
    prune();
    return entries.has(idOf(id));
  }

  function stop() {
    stopped = true;
    for (const entry of entries.values()) clearTimer(entry);
  }

  return { post, redeliver, retryNow, heldIds, has, stop, size: () => entries.size };
}
