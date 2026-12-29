'use strict';

// The project link of a pipeline step's session: the project and slice its
// run mirrors the step's segment into (pipeline-project-link.mjs), carried
// by the session from the moment it is created, so its turns are booked
// under that slice.
//
// - On the relay that keeps the project and runs the pipeline (the home), a
//   step session of its own gets the link through its bootstrap, which
//   checks and writes it like any create_session's.
// - A step on a paired relay gets the link sent along, settled: the home
//   built it from the run's own plan, and the paired relay takes it without
//   asking the home again (session-project-ref.mjs settledProjectRef). The
//   step's pipeline ref names the same project and slice; a link that
//   differs from them, or that names a home other than the calling relay,
//   refuses the bootstrap (stepLinkAtBootstrap).
// - Sent only to a pairing that shares projects with this relay
//   (stepLinkSendable): its permission lets this relay's agents write a
//   slice there (`update_slice`, the check of a paired relay's tracker
//   writes), this relay takes calls from other relays (the inbound switch;
//   a session there could not reach its project otherwise), and its tracker
//   is new enough to check a step's link. Otherwise the step runs without a
//   link. The paired relay takes a link only from a pairing it gives the
//   same permission (and the step's ref, permission full); otherwise the
//   session is made without one.

import { remoteRelayPermissionAllows } from '../../shared/remote-relay-contract.mjs';
import { readProjectRef, SETTLED_PROJECT_REF_FIELD } from './session-project-ref.mjs';

/** The tracker level (identity `remoteRelays.projects`) from which a relay checks a step's link. */
export const PROJECTS_WITH_STEP_LINKS = 7;
export const STEP_LINK_REFUSED = 'PIPELINE_STEP_LINK_REFUSED';
/** The tracker write a pairing's permission must allow on both sides. */
export const STEP_LINK_ACTION = 'update_slice';

const ID_MAX = 200;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function id(value) {
  const out = text(value);
  return out && out.length <= ID_MAX ? out : '';
}

/**
 * Whether the home sends a step's link to the paired relay `relay` (its
 * registry entry). `inboundEnabled`: this relay's own switch; one that is
 * not given counts as off.
 */
export function stepLinkSendable(relay, { inboundEnabled } = {}) {
  if (!relay || relay.local) return true;
  if (inboundEnabled !== true) return false;
  if (relay.identityHold) return false;
  if (!remoteRelayPermissionAllows(relay.permission, STEP_LINK_ACTION)) return false;
  return (Number(relay.projectsLevel) || 0) >= PROJECTS_WITH_STEP_LINKS;
}

/** The link's ids as the step's pipeline ref carries them to a paired relay. */
export function stepLinkRefFields(link) {
  const projectId = id(link?.projectId);
  const sliceId = id(link?.sliceId);
  return projectId && sliceId ? { projectId, sliceId } : {};
}

function refusal(message) {
  return { status: 403, body: { ok: false, code: STEP_LINK_REFUSED, error: `${message} No conversation was created.` } };
}

/**
 * The paired relay's side, for a bootstrap that names a pipeline step
 * (`pipeline_ref`) and sends a link with it. Answers:
 * - `{ step: false }`: not a step's link (no pipeline ref, no link, or not a
 *   paired relay's call): the bootstrap's own rules apply.
 * - `{ step: true, refusal }`: the link names another project or slice than
 *   the step's ref, or a home that is not the calling relay.
 * - `{ step: true, take: false }`: this relay does not share projects with
 *   the caller: the session is made without a link.
 * - `{ step: true, take: true }`: the link is taken (settledProjectRef).
 * `callerRelayId`: the calling pairing's relay id (settledRefTrust);
 * `entry`: this relay's registry entry of it; `pipelineRef`: the step's ref
 * as this relay took it (peerPipelineRef), or null.
 */
export function stepLinkAtBootstrap({ body, peer = false, callerRelayId = '', entry = null, pipelineRef = null } = {}) {
  if (peer !== true || !body || typeof body !== 'object' || !body.pipeline_ref || body[SETTLED_PROJECT_REF_FIELD] == null) return { step: false };
  const link = readProjectRef(body[SETTLED_PROJECT_REF_FIELD]);
  if (!link) return { step: true, refusal: refusal('The step\'s project link is not a link.') };
  if (!text(callerRelayId) || link.homeRelayId !== text(callerRelayId)) {
    return { step: true, refusal: refusal('A step\'s project link names a project of the relay that runs the pipeline; this one names another relay.') };
  }
  const named = stepLinkRefFields(body.pipeline_ref);
  if (!named.projectId || named.projectId !== link.projectId) {
    return { step: true, refusal: refusal('The step\'s project link names another project than its run.') };
  }
  if (named.sliceId !== text(link.sliceId)) {
    return { step: true, refusal: refusal('The step\'s project link names another slice than its run.') };
  }
  const shares = !!pipelineRef && !!entry && !entry.identityHold && remoteRelayPermissionAllows(entry.permission, STEP_LINK_ACTION);
  return { step: true, take: shares && !link.unverified };
}

/** This relay's registry entry of the pairing that signed `remoteRequest`, or null. */
export function peerEntryOf(remoteRequest, inbound) {
  if (remoteRequest?.peer !== true) return null;
  try {
    return inbound?.getRelay?.(remoteRequest.origin?.entryId) || null;
  } catch {
    return null;
  }
}
