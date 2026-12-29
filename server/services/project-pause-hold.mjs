'use strict';

// A paused project holds a new agent session until the owner allows it.
//
// Only an agent's create_session is held: the person's New Chat, a
// compaction's successor (its ref is copied, never asked for), a restart and
// update_session (it labels a session that exists) never are. A pause is the
// owner's soft hold, not a security boundary: writes to a paused project stay
// accepted, and a paired relay's word that its owner allowed the session is
// taken.
//
// The target relay's bootstrap refuses with PROJECT_PAUSED (409, nothing is
// created) unless the body carries `pausedProjectAllowed: true`, and that
// flag counts only on this relay's own relay_tool loopback or a paired
// relay's current key: from a paired relay it means "the owner allowed it on
// that relay's card". It is never stored. The calling relay's create_session
// catches the refusal, asks its owner on the calling turn (the create_session
// card with one line more), and on Allow sends the bootstrap once again with
// the flag.

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS, PROJECT_LIMITS, normalizeProjectKey } from './project-service.mjs';
import { notPerson, principalOf } from './relay-principal.mjs';
import { isRemoteRelayLoopbackRequest } from './remote-relay-inbound.mjs';
import { DispatchFailure, relayTarget } from './remote-relay-replies.mjs';
import { PAUSED_PROJECT_ALLOWED_FIELD, SETTLED_PROJECT_REF_FIELD, settledProjectRef } from './session-project-ref.mjs';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * A paused project's facts as the hold shows them, or null: `key` cleaned
 * as a project key and clipped ('' when it is none), `pausedUntil` an ISO
 * time or null. Never the name, the goal or the pause note.
 */
export function pausedFacts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let key = '';
  try {
    key = normalizeProjectKey(text(raw.key).slice(0, PROJECT_LIMITS.key));
  } catch {
    key = '';
  }
  const ms = typeof raw.pausedUntil === 'string' ? Date.parse(raw.pausedUntil) : NaN;
  return { key, pausedUntil: Number.isFinite(ms) ? new Date(ms).toISOString() : null };
}

/** "the project "<key>"" (or "the project"), and " until <date>" when there is one. */
function pausedWords(facts) {
  const project = facts?.key ? `the project "${facts.key}"` : 'the project';
  const until = facts?.pausedUntil ? ` until ${facts.pausedUntil.slice(0, 10)}` : '';
  return { project, until };
}

/**
 * Does a request's `pausedProjectAllowed` count? On this relay's own
 * relay_tool loopback, or on a paired relay's current key (a key the auth
 * takes for requests; a retired one asks for a new key only). Never on the
 * owner's or a browser's token, an agent's or the cli token's own request,
 * or anything untagged.
 */
export function pausedFlagCounts(req) {
  if (isRemoteRelayLoopbackRequest(req)) return true;
  const principal = principalOf(req);
  return principal?.kind === 'peer' && principal.retired !== true;
}

/**
 * Whose settled ref a request may carry (settledProjectRef): true on this
 * relay's own relay_tool loopback, the relay id of a paired relay calling
 * with its current key (a ref of its own project), else false.
 */
export function settledRefTrust(req) {
  if (isRemoteRelayLoopbackRequest(req)) return true;
  const principal = principalOf(req);
  return principal?.kind === 'peer' && principal.retired !== true ? text(principal.relayId) || false : false;
}

/**
 * The bootstrap's hold: `{ status, body }` refusing a new session on a
 * paused project of this relay (`ref`, resolve's, with its `paused`), or on
 * a paired relay's paused project this relay's own relay_tool settled
 * (`settled`: the body's settled ref carries the pause then); null when
 * nothing holds it. Checked before anything is created.
 */
export function pausedBootstrapRefusal(req, remoteRequest, ref, { settled = false } = {}) {
  if (!ref) return null;
  const body = req?.body && typeof req.body === 'object' ? req.body : {};
  // A settled ref counts only from whom settledProjectRef takes it, so its pause does too.
  const raw = settled ? (settledProjectRef(body, settledRefTrust(req)) ? body[SETTLED_PROJECT_REF_FIELD]?.paused : null) : ref.paused;
  const facts = pausedFacts(raw);
  if (!facts) return null;
  // The person's own New Chat is never held.
  if (!notPerson(req, remoteRequest)) return null;
  if (body[PAUSED_PROJECT_ALLOWED_FIELD] === true && pausedFlagCounts(req)) return null;
  const { project, until } = pausedWords(facts);
  return {
    status: 409,
    body: {
      ok: false,
      code: PROJECT_ERRORS.paused,
      error: `${project.charAt(0).toUpperCase()}${project.slice(1)} is paused${until}: a new agent session on it needs the owner's Allow. No conversation was created.`,
      details: { projectId: ref.projectId, key: facts.key || null, pausedUntil: facts.pausedUntil },
    },
  };
}

/**
 * create_session's side of the hold, for the dispatcher. `holdPaused(ctx,
 * args, error, retry, otherwise)`: a bootstrap refused with PROJECT_PAUSED
 * raises the create_session card on the calling turn with the pause line;
 * Allow marks `ctx.pausedProjectAllowed` and answers `retry()`, once; Deny,
 * no turn to ask on, or a refusal after the Allow throw PROJECT_PAUSED. Any
 * other error answers `otherwise()`.
 * `ctx.link` (a session's id): the hold of a link that session inherited
 * (project-link-gate.mjs). The session exists, so the card and the refusals
 * speak of its link to the project, not of a session to create.
 */
export function createPauseHold({ requestApproval = async () => false } = {}) {
  return async function holdPaused(ctx, args, error, retry, otherwise) {
    const body = error?.remoteBody && typeof error.remoteBody === 'object' ? error.remoteBody : null;
    if (text(body?.code) !== PROJECT_ERRORS.paused) return otherwise();
    const facts = pausedFacts(body.details) || { key: '', pausedUntil: null };
    const details = { key: facts.key || null, pausedUntil: facts.pausedUntil };
    const { project, until } = pausedWords(facts);
    const extra = { relay: ctx.relay.name, details };
    const link = text(ctx.link);
    const created = link ? 'The session exists; its link to the project was dropped.' : 'No session was created.';
    // Allowed already and refused again (a target that does not take the
    // flag from this caller): no second card.
    if (ctx.pausedProjectAllowed) {
      throw new DispatchFailure(409, PROJECT_ERRORS.paused,
        `${project.charAt(0).toUpperCase()}${project.slice(1)} is paused${until}, and the target relay did not take the owner's Allow from this relay. ${created}`, extra);
    }
    const decision = await requestApproval({
      conversationId: ctx.conversationId,
      callerContext: ctx.caller,
      relay: relayTarget(ctx.relay),
      action: 'create_session',
      args,
      signal: ctx.signal,
      pausedProject: link ? { ...facts, link } : facts,
      ...(ctx.group ? { group: ctx.group } : {}),
    });
    if (decision === true || decision?.approved === true) {
      ctx.pausedProjectAllowed = true;
      return retry();
    }
    if (text(decision?.code) === REMOTE_RELAY_ERROR_CODES.noTurn) {
      throw new DispatchFailure(409, PROJECT_ERRORS.paused,
        link
          ? `${project.charAt(0).toUpperCase()}${project.slice(1)} is paused${until}: the session's link to it waits for the owner's Allow, but the conversation has no running turn to ask on. ${created}`
          : `${project.charAt(0).toUpperCase()}${project.slice(1)} is paused${until}: a new session on it needs the owner's Allow, but the conversation has no running turn to ask on. ${created}`, extra);
    }
    throw new DispatchFailure(409, PROJECT_ERRORS.paused,
      link
        ? `The owner refused the session's link to the paused project${facts.key ? ` "${facts.key}"` : ''}. ${created}`
        : `The owner did not allow a session on the paused project${facts.key ? ` "${facts.key}"` : ''}. ${created}`, extra);
  };
}
