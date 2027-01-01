'use strict';

/**
 * The project link of a create_session or update_session call, settled
 * before anyone is asked: the one the call names, or, for a create_session
 * that names none, the calling session's own (its project and slice).
 *
 * A named project goes the way it always did: one on a paired relay
 * (project_relay) is settled there (project-remote.mjs), one of this relay
 * is checked here for a session created here, and a paired target checks its
 * own.
 *
 * An inherited link takes the same checks, by where its project is kept:
 * - on this relay, session created here: checked here, as a named one.
 * - on this relay, session created on a paired relay: checked here and sent
 *   as the settled ref, exactly as `project_relay` naming this relay does.
 *   That relay takes a ref from the project's home alone.
 * - on a paired relay, session created here: the calling session's stored
 *   ref is copied, marked unverified and inherited, and the create does not
 *   wait for that relay. Once the session exists, `later(session)` starts
 *   the settle of the copy with the project's home in the background; until
 *   it checked the link, every project call of the new session waits for it
 *   first and none of its usage is filed (project-link-gate.mjs has the
 *   rules: what checks the link, what drops it, what leaves it waiting).
 * - on the paired relay the session is created on: the ids go as project
 *   and slice, and that relay checks its own project.
 * - on a third relay: not passed on. The target would take that ref from
 *   its home alone, so this relay does not send it.
 * A link that is refused here (an archived project, say) is not passed on
 * either: the session is created without a project and the answer says so.
 * `project: "none"` (null in the checked args) turns the inheritance off; an
 * import session's draft is never inherited.
 */

import { REMOTE_RELAY_LOCAL_ALIAS } from '../../shared/remote-relay-contract.mjs';
import { failure } from './remote-relay-replies.mjs';
import { requestedProjectRef } from './session-project-ref.mjs';

function named(args, key) {
  return Object.prototype.hasOwnProperty.call(args || {}, key) && args[key] !== undefined;
}

function notPassedOn(why) {
  return `The new session has no project: the calling session's project was not passed on (${why}).`;
}

// The keys the card names for a link to a project of this relay (`shown`), or
// nothing: a key that cannot be read leaves the card as it was, never an id.
function shownKeys(projectRefs, own) {
  try {
    const keys = projectRefs?.keysOf?.(own.projectId, own.sliceId || null);
    if (!keys?.project) return {};
    return { shown: { project: keys.project, ...(own.sliceId && keys.slice ? { slice: keys.slice } : {}) } };
  } catch {
    return {};
  }
}

/**
 * { args, ref, note, shown? } or { failure }: `args` as the action goes on with them
 * (an inherited link adds project and slice, by id; `shown` their keys for the
 * card, for a project of this relay only), `ref` the settled ref
 * to send along or null, `note` what the agent is told when a link was not
 * inherited. `later`, when there is one, is called with the new session's
 * id once it exists: it resolves when the settle ended, never rejects, and
 * nobody has to wait for it.
 */
export async function settleSessionProject({ action, args, local, relay, conversationId, caller, signal, req, projectRefs, projectTool, logger = console } = {}) {
  async function settle(asked) {
    const settled = asked.project_relay ? await projectTool.settleSessionRef({ conversationId, caller, signal, args: asked, local, req }) : {};
    if (settled.failure) return { failure: settled.failure };
    if (settled.ref || !local || action !== 'create_session') return { ref: settled.ref || null };
    const refusal = requestedProjectRef(projectRefs, asked, 'No session was created.').refusal;
    if (!refusal) return { ref: null };
    return { failure: failure(refusal.status, refusal.body.code, refusal.body.error, { relay: relay.name, ...(refusal.body.details ? { details: refusal.body.details } : {}) }) };
  }

  const explicit = action !== 'create_session' || named(args, 'project') || named(args, 'slice') || named(args, 'project_relay');
  const own = explicit || projectRefs?.importerOf?.(conversationId) ? null : (projectRefs?.read?.(conversationId) || null);
  if (!own) {
    const out = await settle(args);
    return out.failure ? out : { args, ref: out.ref, note: '' };
  }

  const linked = { ...args, project: own.projectId, ...(own.sliceId ? { slice: own.sliceId } : {}) };
  if (own.homeRelayId === projectRefs.selfRelayId()) {
    const out = await settle(local ? linked : { ...linked, project_relay: REMOTE_RELAY_LOCAL_ALIAS });
    if (out.failure) return { args, ref: null, note: notPassedOn(out.failure.body?.code || 'refused') };
    return { args: linked, ref: out.ref, note: '', ...shownKeys(projectRefs, own) };
  }
  if (local) {
    // The project and the slice only: a session a milestone's lead creates does not inherit the milestone.
    const { setAt: _setAt, milestoneId: _milestoneId, ...ref } = own;
    // Started at once, so a first call of the new session waits for this settle and its card.
    const later = (session) => new Promise((resolve) => { resolve(projectTool.settleLink(session, { relay, caller, conversationId, args: linked })); })
      .catch((error) => {
        try { logger?.warn?.(`[session-project] an inherited project link was not settled: ${error?.message || error}`); } catch {}
      });
    return { args: linked, ref: { ...ref, unverified: true, inherited: true }, note: '', later };
  }
  if (own.homeRelayId === relay?.relayId) return { args: linked, ref: null, note: '' };
  return { args, ref: null, note: notPassedOn('it is kept on a third relay; link the session from its own relay') };
}
