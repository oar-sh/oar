/**
 * Tells the relay that a delivered turn began, and that its first tool call
 * started (`POST /api/turn-started`).
 *
 * The relay decides from this what to do with a row whose worker died in the
 * middle of its turn: a turn in which no tool had started yet is run again; a
 * turn in which one had may have changed something already, and is failed as
 * "may have run" instead.
 *
 * Body: { messageId, attemptId?, conversationId?, toolStarted?: true }
 *   - once per delivery (queue id + attempt id) when the model turn begins;
 *   - once per delivery at its first tool call, a sub-agent's included. A
 *     tool report says the turn began as well, so it stands alone when the
 *     start was missed.
 * A requeue of the delivery carries `toolStarted: true` too (`requeueFields`),
 * since it can overtake a tool report that is still being retried.
 *
 * Fire and forget: a report never holds up or fails the turn. A request that
 * did not get through is sent again a few times; an answer of the relay
 * (409 stale_attempt, 404 for a row that is gone, any other 4xx) ends it. A
 * relay that does not know the route yet answers 404 to every report: that
 * is noted once.
 */
import { isTransientRelayError } from './relay-errors.mjs';

export const TURN_STARTED_ROUTE = '/api/turn-started';
export const TURN_START_RETRY_DELAYS_MS = Object.freeze([1_000, 2_000, 4_000, 8_000, 16_000]);
// Each report gives up after this long; a timeout counts as not through.
export const TURN_START_REQUEST_TIMEOUT_MS = 10_000;
// Deliveries remembered (insertion order, the oldest go first).
export const TURN_START_MAX_ENTRIES = 500;

/**
 * A normalized relay action that shows a tool call starting: a tool's
 * activity line (`payload.toolCall`) or a sub-agent run opening.
 */
export function isToolStartAction(action) {
  const channel = action?.channel;
  const payload = action?.payload;
  if (channel === 'activity') return payload?.toolCall === true;
  if (channel === 'subagent') return payload?.status === 'running';
  return false;
}

function idOf(value) {
  return String(value || '').trim();
}

// Express answers a route it does not have with "Cannot POST <path>".
function isUnknownRouteError(error) {
  if (Number(error?.status) !== 404) return false;
  return /cannot post/i.test(`${error?.detail || ''} ${error?.message || ''}`);
}

export function createTurnStartReporter({
  api,
  dbg = () => {},
  retryDelaysMs = TURN_START_RETRY_DELAYS_MS,
  requestTimeoutMs = TURN_START_REQUEST_TIMEOUT_MS,
  maxEntries = TURN_START_MAX_ENTRIES,
  timeoutSignal = (ms) => AbortSignal.timeout(ms),
  setTimeoutImpl = setTimeout,
} = {}) {
  // `${id}\0${attemptId}` → { id, started, toolStarted }: what was reported
  // (or is being reported) for that delivery.
  const entries = new Map();
  let unknownRouteNoted = false;

  function entryFor(message) {
    const id = idOf(message?.id);
    if (!id) return null;
    const key = `${id}\u0000${idOf(message?.attemptId)}`;
    let entry = entries.get(key);
    if (!entry) {
      entry = { id, started: false, toolStarted: false };
      entries.set(key, entry);
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    }
    return entry;
  }

  function send(body, attempt = 0, isCurrent = () => true) {
    let request;
    try {
      const options = requestTimeoutMs > 0 ? { signal: timeoutSignal(requestTimeoutMs) } : {};
      request = Promise.resolve(api('POST', TURN_STARTED_ROUTE, body, options));
    } catch (error) {
      request = Promise.reject(error);
    }
    request.then(() => {}, (error) => {
      if (isUnknownRouteError(error)) {
        if (!unknownRouteNoted) dbg('the relay does not take turn start reports', error?.message || String(error));
        unknownRouteNoted = true;
        return;
      }
      if (!isTransientRelayError(error)) {
        dbg('turn start report refused', body.messageId, error?.message || String(error));
        return;
      }
      if (attempt >= retryDelaysMs.length) {
        dbg('turn start report given up', body.messageId, error?.message || String(error));
        return;
      }
      const timer = setTimeoutImpl(() => {
        if (isCurrent()) send(body, attempt + 1, isCurrent);
      }, retryDelaysMs[attempt]);
      timer?.unref?.();
    });
  }

  function bodyFor(message, toolStarted) {
    const attemptId = idOf(message?.attemptId);
    const conversationId = idOf(message?.conversationId);
    return {
      messageId: idOf(message?.id),
      ...(attemptId ? { attemptId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(toolStarted ? { toolStarted: true } : {}),
    };
  }

  /** The delivered turn of `message` (the relay delivery) began. */
  function noteTurnStarted(message) {
    try {
      const entry = entryFor(message);
      if (!entry || entry.started) return;
      entry.started = true;
      // A tool report sent meanwhile says the same: its retries end this one's.
      send(bodyFor(message, false), 0, () => !entry.toolStarted);
    } catch (error) {
      dbg('turn start report failed', error?.message || String(error));
    }
  }

  /** A tool call of the delivered turn of `message` started. */
  function noteToolStarted(message) {
    try {
      const entry = entryFor(message);
      if (!entry || entry.toolStarted) return;
      entry.toolStarted = true;
      entry.started = true;
      send(bodyFor(message, true));
    } catch (error) {
      dbg('turn tool report failed', error?.message || String(error));
    }
  }

  /** A relay action of the delivered turn: the turn began, and maybe a tool. */
  function noteAction(message, action) {
    if (isToolStartAction(action)) noteToolStarted(message);
    else noteTurnStarted(message);
  }

  /**
   * Fields for the requeue body of `message`: `toolStarted` once a tool of
   * this delivery had started. The tool report may still be on its retries
   * when the requeue reaches the relay; this way the relay knows all the same.
   */
  function requeueFields(message) {
    const id = idOf(message?.id);
    const entry = id ? entries.get(`${id}\u0000${idOf(message?.attemptId)}`) : null;
    return entry?.toolStarted ? { toolStarted: true } : {};
  }

  return { noteTurnStarted, noteToolStarted, noteAction, requeueFields, size: () => entries.size };
}
