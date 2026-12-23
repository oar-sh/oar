/**
 * Registering a turn the agent started by itself (a continuation row) with
 * the relay, asked again until it gives a row.
 *
 * Two ways of not getting one are counted apart. The relay answered without
 * a row (it refused, or sent an empty body): `maxRefusals` tries. The relay
 * could not be reached or could not write (a network error, 5xx, 503 while it
 * holds): the tries go on for `outageWindowMs`, the pause doubling up to
 * `outageMaxDelayMs`. Each caller keeps its own window; 0 counts an outage as
 * a refusal.
 */
import { randomUUID } from 'node:crypto';
import { isTransientRelayError } from './relay-errors.mjs';

function sleepUnref(ms) {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

/**
 * POST `body` to /api/continuation-turn until a response carries `messageId`.
 * Resolves `{ response, outcome, outageMs }`, outcome one of:
 *   'registered'  the row exists; `response` is the relay's answer.
 *   'refused'     `maxRefusals` answers without a row.
 *   'outage'      the relay stayed away for the whole window.
 *   'abandoned'   `isAbandoned()` turned true with no row made.
 *   'dropped'     it turned true while the row was being made: the row is
 *                 handed back (/api/requeue tears a processing continuation
 *                 down) rather than left for nobody to settle.
 */
export async function registerContinuationRow({
  api,
  body,
  requestTimeoutMs = 0,
  retryDelayMs,
  outageWindowMs = 0,
  outageMaxDelayMs = 60_000,
  maxRefusals = 3,
  // The Claude workers pause after the last refusal too, as they always did.
  pauseAfterLastRefusal = false,
  isAbandoned = () => false,
  onFailure = () => {},
  // Called before each request and, with the time the outage began, before
  // each pause of an outage (for a caller that waits on the registration).
  beforeRequest = () => {},
  onOutagePause = () => {},
  now = () => Date.now(),
  sleep = sleepUnref,
}) {
  // One idempotency key for every try: a retry whose predecessor was created
  // server-side but whose response was lost must get the SAME row back, not
  // mint a sibling nobody will ever settle.
  const operationId = randomUUID();
  let refusals = 0;
  let outageSince = 0;
  let outageDelayMs = retryDelayMs;
  for (;;) {
    if (isAbandoned()) return { response: null, outcome: 'abandoned', outageMs: 0 };
    beforeRequest();
    let failure = null;
    const options = requestTimeoutMs > 0 ? { signal: AbortSignal.timeout(requestTimeoutMs) } : {};
    const response = await Promise.resolve()
      .then(() => api('POST', '/api/continuation-turn', { ...body, operationId }, options))
      .catch((error) => {
        failure = error;
        onFailure(error);
        return null;
      });
    if (response?.messageId) {
      if (!isAbandoned()) return { response, outcome: 'registered', outageMs: 0 };
      const attemptId = String(response.attemptId || '') || null;
      await api('POST', '/api/requeue', {
        messageId: String(response.messageId),
        ...(attemptId ? { attemptId } : {}),
      }).catch(() => {});
      return { response, outcome: 'dropped', outageMs: 0 };
    }
    if (isAbandoned()) return { response: null, outcome: 'abandoned', outageMs: 0 };
    if (failure && outageWindowMs > 0 && isTransientRelayError(failure)) {
      outageSince = outageSince || now();
      const outageMs = now() - outageSince;
      if (outageMs >= outageWindowMs) return { response: null, outcome: 'outage', outageMs };
      onOutagePause(outageSince);
      await sleep(outageDelayMs);
      outageDelayMs = Math.min(outageDelayMs * 2, outageMaxDelayMs);
      continue;
    }
    refusals += 1;
    if (refusals >= maxRefusals && !pauseAfterLastRefusal) return { response: null, outcome: 'refused', outageMs: 0 };
    await sleep(retryDelayMs);
    if (refusals >= maxRefusals) return { response: null, outcome: 'refused', outageMs: 0 };
  }
}
