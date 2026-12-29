'use strict';

/**
 * The gate of a project link a new session inherited from its creator
 * (session-project-inherit.mjs) while the project's home has not answered
 * for it: the link is stored unverified with `inherited` (session-project-
 * ref.mjs), and until the settle checked it
 * - no project call of that session goes to the home: each one, reads too,
 *   waits for the settle first (project-remote.mjs asks `pass`);
 * - what its turns file under the project stays on this relay
 *   (project-contributors.mjs heldFilingSql): no usage snapshot and no
 *   answer to the home counts those rows or names the session. They are
 *   released, all of them, when the link is checked; when it is dropped
 *   the filings go with it, and the turns' own usage rows stay;
 * - it gets no standing rules of the project (project-rules.mjs).
 *
 * The settle asks the home as a named link is settled (project-remote.mjs
 * settleSessionRef), the paired relay whose instance id the link stores and
 * no other, with the project, this relay's identity and the session's bare
 * id (pending-link.mjs settleOrigin; the slice is checked here, on the answer):
 * - it answers for the project (and the slice): the link is checked.
 * - the project is paused: the owner's card with the pause line
 *   (project-pause-hold.mjs), on the creator's turn, or on the session's own
 *   when its call started the settle. Allow checks the link; Deny, or no
 *   running turn to ask on, drops it.
 * - the project is archived, deleted or unknown there, its slice is gone,
 *   or that relay is not paired, does not let agents read projects or has
 *   no tracker (a named link is refused then): the link is dropped.
 * - it does not answer, or answers anything else (a project that moved or
 *   is moving): the link stays as it is, and the next call settles again.
 * The answer is a verdict only: no id of it is stored, and it changes a
 * session only while that session still carries exactly the link.
 *
 * One settle per session at a time: calls that come while it runs wait for
 * the same one, so an open card is never asked twice. A call waits at most
 * `timeoutMs`; then it answers as for a home that is offline, or, while the
 * owner's card is open, that the link waits for the owner. Nothing is kept
 * across a restart but the stored mark: the next call settles first.
 *
 * A settle also starts with nobody waiting (`wake`, `wakeHome`): when a
 * turn of the session is filed, and when the home asks this relay about
 * the project (its sessions here, archived ones too). Such a settle asks
 * no owner: a paused project leaves the link as it is, and the card comes
 * with the session's next call.
 *
 * A dropped link is told as a project_outbox relay event (one
 * `session_link` row: the session, the code) to the creator, or to the
 * session itself when its own call started the settle. A call that waits
 * on the owner's card tells its session once, the same way (`waiting`).
 */

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_LIMITS, REMOTE_RELAY_LOCAL_ALIAS } from '../../shared/remote-relay-contract.mjs';
import { pausedFacts } from './project-pause-hold.mjs';
import { PROJECT_ERRORS } from './project-service.mjs';
import { failure } from './remote-relay-replies.mjs';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// A home that answers one of these has refused the link, as it refuses a
// named one: the inherited link is dropped.
const DROP_CODES = new Set([
  PROJECT_ERRORS.archived, PROJECT_ERRORS.notFound, PROJECT_ERRORS.deleted, PROJECT_ERRORS.sliceNotFound,
  REMOTE_RELAY_ERROR_CODES.unknown, REMOTE_RELAY_ERROR_CODES.forbidden, REMOTE_RELAY_ERROR_CODES.unsupported,
]);

/**
 * `settleSessionRef` and `holdPaused` are the project tool's;
 * `relayEvents()` is the relay event service or null.
 */
export function createProjectLinkGate({
  projectRefs = null,
  settleSessionRef,
  holdPaused,
  getCallerContext = async () => null,
  localTarget = async () => ({ name: REMOTE_RELAY_LOCAL_ALIAS }),
  relayEvents = () => null,
  timeoutMs = REMOTE_RELAY_LIMITS.requestTimeoutMs,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  logger = console,
} = {}) {
  // session → { promise, own, paused, home, callers, told }: the settle that runs now.
  const running = new Map();

  /** The session's link while it waits for its home's answer, or null. */
  function pending(session) {
    try {
      const ref = projectRefs?.read?.(session) || null;
      return ref?.unverified && ref.inherited ? ref : null;
    } catch {
      return null;
    }
  }

  function tell(to, session, entry, row, key = '') {
    try {
      return relayEvents()?.recordProjectOutbox?.({
        conversationId: to,
        deliveryId: `session-link${row.outcome === 'waiting' ? '-wait' : ''}:${session}`,
        relay: { id: entry.own.homeRelayId, name: text(entry.home) },
        detail: {
          projectId: entry.own.projectId,
          ...(text(key) ? { projectKey: text(key) } : {}),
          rows: [{ action: 'session_link', sessionId: session, sliceId: entry.own.sliceId || null, ...row }],
        },
      }) || null;
    } catch {
      return null;
    }
  }

  // A call of the session waits on the owner's card: the session is told, once a settle.
  function noteWaiting(session, entry) {
    if (!entry.paused || entry.callers < 1 || entry.told) return;
    entry.told = true;
    tell(session, session, entry, { outcome: 'waiting', code: PROJECT_ERRORS.paused }, entry.paused.key);
  }

  async function verdictOf(session, entry, asker) {
    const own = entry.own;
    let settled;
    try {
      settled = await settleSessionRef({
        conversationId: session,
        args: { project: own.projectId, ...(own.sliceId ? { slice: own.sliceId } : {}) },
        local: true,
        homeRelayId: own.homeRelayId,
      });
    } catch {
      return { verdict: 'unchecked' };
    }
    entry.home = text(settled?.home) || text(settled?.failure?.body?.relay);
    if (settled?.failure) {
      const code = text(settled.failure.body?.code);
      return DROP_CODES.has(code) ? { verdict: 'drop', code, status: Number(settled.failure.status) || 409 } : { verdict: 'unchecked' };
    }
    const ref = settled?.ref;
    if (!ref || ref.unverified) return { verdict: 'unchecked' };
    // An answer for another project, slice or relay than the link names is no answer for it.
    if (ref.homeRelayId !== own.homeRelayId || ref.projectId !== own.projectId || (ref.sliceId || null) !== (own.sliceId || null)) {
      return { verdict: 'drop', code: PROJECT_ERRORS.notFound, status: 404 };
    }
    if (!ref.paused) return { verdict: 'checked' };
    // Nobody waits: no owner is asked.
    if (!asker) return { verdict: 'unchecked', paused: true };
    entry.paused = pausedFacts(ref.paused) || { key: '', pausedUntil: null };
    noteWaiting(session, entry);
    try {
      const ctx = await asker();
      await holdPaused({ ...ctx, link: session }, ctx.args, { remoteBody: { code: PROJECT_ERRORS.paused, details: ref.paused } }, async () => true, async () => true);
      return { verdict: 'checked' };
    } catch {
      return { verdict: 'drop', code: PROJECT_ERRORS.paused, status: 409 };
    }
  }

  async function run(session, entry, asker, creator) {
    const out = await verdictOf(session, entry, asker);
    const written = projectRefs.settleInherited(session, entry.own, out.verdict);
    if (!written || out.verdict !== 'drop') return out;
    const to = text(creator) || session;
    if (!tell(to, session, entry, { outcome: 'refused', code: out.code }, entry.paused?.key)) {
      try { logger?.warn?.(`[project-link] the project link session ${session} inherited was dropped (${out.code}); ${to === session ? 'it' : 'its creator'} could not be told`); } catch {}
    }
    return out;
  }

  // The settle of `session` that runs now, or a new one; null without a pending link.
  function start(session, asker, creator = '') {
    const now = running.get(session);
    if (now) return now;
    const own = pending(session);
    if (!own) return null;
    const entry = { own, paused: null, home: '', callers: 0, told: false, promise: null };
    entry.promise = run(session, entry, asker, creator)
      .catch((error) => {
        try { logger?.warn?.(`[project-link] an inherited project link was not settled: ${error?.message || error}`); } catch {}
        return { verdict: 'unchecked' };
      })
      .finally(() => {
        if (running.get(session) === entry) running.delete(session);
      });
    running.set(session, entry);
    return entry;
  }

  /**
   * create_session's settle of the link the new `session` inherited from
   * `creator` ({ relay, caller, conversationId, args }: whom the pause card
   * asks, and who is told of a drop). Starts it and resolves when it ended;
   * never rejects, and nobody has to wait for it.
   */
  function settle(session, creator = {}) {
    const id = text(session);
    const entry = id ? start(id, async () => creator, text(creator?.conversationId)) : null;
    return entry ? entry.promise.then(() => {}) : Promise.resolve();
  }

  /** A settle of the session's pending link with nobody waiting; nothing without one. */
  function wake(session) {
    const id = text(session);
    if (id) start(id, null);
  }

  /** The same for every session here whose pending link names that project on that relay. */
  function wakeHome({ homeRelayId, projectId } = {}) {
    let ids = [];
    try { ids = projectRefs?.pendingInherited?.({ homeRelayId, projectId }) || []; } catch { ids = []; }
    for (const id of ids) start(id, null);
  }

  function waited(bound, signal) {
    let timer = null;
    let onAbort = null;
    const promise = new Promise((resolve) => {
      timer = setTimer(() => resolve(null), Math.max(0, Number(bound) || 0));
      timer?.unref?.();
      if (signal?.aborted) resolve(null);
      else if (signal?.addEventListener) {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    return { promise, stop: () => { clearTimer(timer); if (onAbort) signal.removeEventListener('abort', onAbort); } };
  }

  function refused(entry, out, write) {
    const nothing = `Nothing was ${write ? 'sent or changed' : 'read'}.`;
    const key = entry.paused?.key ? ` "${entry.paused.key}"` : '';
    const said = out.code === PROJECT_ERRORS.paused
      ? `The owner refused this session's link to the paused project${key}: the link was dropped, and the session goes on without a project. ${nothing}`
      : `The project's relay refused this session's link to the project (${out.code}): the link was dropped, and the session goes on without a project. ${nothing}`;
    return failure(out.status, out.code, said, { ...(entry.home ? { relay: entry.home } : {}), details: { projectId: entry.own.projectId, linkDropped: true } });
  }

  /**
   * A project call of `call.conversationId` to the paired relay `relay`:
   * null when it may go on (no pending link to that relay, or the settle
   * checked it now), `{ failure }` when the link was dropped or waits for
   * the owner, `{ offline: true }` when the home did not answer in time.
   */
  async function pass(call, relay, { write = false, bound = timeoutMs } = {}) {
    const session = text(call?.conversationId);
    const own = session ? pending(session) : null;
    if (!own || own.homeRelayId !== text(relay?.relayId)) return null;
    const asker = async () => ({
      relay: await localTarget(),
      caller: { conversationId: session, ...((await getCallerContext(session, call.req)) || {}) },
      conversationId: session,
      signal: call.signal,
      args: { project: own.projectId, ...(own.sliceId ? { slice: own.sliceId } : {}) },
    });
    let entry = start(session, asker);
    if (!entry) return null;
    const wait = waited(bound, call?.signal);
    const joined = async (settle) => {
      settle.callers += 1;
      noteWaiting(session, settle);
      try {
        return await Promise.race([settle.promise, wait.promise]);
      } finally {
        settle.callers -= 1;
      }
    };
    let out = null;
    try {
      out = await joined(entry);
      // A settle nobody waited on asked no owner: this call's own does.
      if (out?.paused) {
        const next = start(session, asker);
        if (!next) return null;
        entry = next;
        out = await joined(entry);
      }
    } finally {
      wait.stop();
    }
    if (!out) {
      if (!entry.paused) return { offline: true };
      const key = entry.paused.key ? ` "${entry.paused.key}"` : '';
      return {
        failure: failure(409, PROJECT_ERRORS.paused,
          `This session's link to the paused project${key} waits for the owner's answer (the card is open). Nothing was ${write ? 'sent or changed' : 'read'}: try again once the owner answered.`,
          { ...(entry.home ? { relay: entry.home } : {}), details: { key: entry.paused.key || null, pausedUntil: entry.paused.pausedUntil, waiting: true } }),
      };
    }
    const now = projectRefs?.read?.(session) || null;
    if (out.verdict === 'drop' && !now) return { failure: refused(entry, out, write) };
    // Checked, or the session's link is another one by now.
    if (!(now?.unverified && now.inherited)) return null;
    return { offline: true };
  }

  return { settle, pass, wake, wakeHome, pending, runningForTests: () => running.size };
}
