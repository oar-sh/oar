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

//
// The link follows the step that runs in the session: each step's dispatch
// sets it, not the session's creation, so a session that serves the steps of
// several slices (a permanent or spawned executor, across runs) books each
// turn under its own step's slice.
// - Here, a reused session is relinked before its step's prompt is queued
//   (createStepDispatchLinks relink).
// - On a paired relay, the prompt's send carries the link with the step it
//   is for (sendFields, body `stepLink`); that relay checks it like a
//   bootstrap's (stepLinkAtSend) and sets it with the prompt (applySentStepLink),
//   only on a session that relay made there for the same pipeline (its
//   pipeline ref and its verified origin name that pairing); any other
//   session's link stays as it is.
// - Either side keeps the link a prompt was queued under (step-turn-links.mjs):
//   its turn books under it, also when its usage is reported after the next
//   step's dispatch moved the session's link. A turn already booked keeps
//   the slice it was booked under.

import { normalizeRemoteRelayPermission, remoteRelayPermissionAllows } from '../../shared/remote-relay-contract.mjs';
import { createSessionProjectRefs, readProjectRef, SETTLED_PROJECT_REF_FIELD } from './session-project-ref.mjs';
import { stepTurnLinks } from './step-turn-links.mjs';
import { readPipelineSessionRef } from '../public/app/pipeline-session-ref.mjs';
import { parseRemoteRelayOriginJson } from '../repositories/remote-relay-repository.mjs';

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

const CREATE_TAIL = 'No conversation was created.';
const SEND_TAIL = 'Nothing was sent.';

function refusal(message, tail = CREATE_TAIL) {
  return { status: 403, body: { ok: false, code: STEP_LINK_REFUSED, error: `${message} ${tail}` } };
}

function isMap(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sameLink(a, b) {
  return !!a && !!b && a.homeRelayId === b.homeRelayId && a.projectId === b.projectId && (a.sliceId || null) === (b.sliceId || null);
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
export function stepLinkAtBootstrap({ body, peer = false, callerRelayId = '', entry = null, pipelineRef = null, tail = CREATE_TAIL } = {}) {
  if (peer !== true || !body || typeof body !== 'object' || !body.pipeline_ref || body[SETTLED_PROJECT_REF_FIELD] == null) return { step: false };
  const link = readProjectRef(body[SETTLED_PROJECT_REF_FIELD]);
  if (!link) return { step: true, refusal: refusal('The step\'s project link is not a link.', tail) };
  if (!text(callerRelayId) || link.homeRelayId !== text(callerRelayId)) {
    return { step: true, refusal: refusal('A step\'s project link names a project of the relay that runs the pipeline; this one names another relay.', tail) };
  }
  const named = stepLinkRefFields(body.pipeline_ref);
  if (!named.projectId || named.projectId !== link.projectId) {
    return { step: true, refusal: refusal('The step\'s project link names another project than its run.', tail) };
  }
  if (named.sliceId !== text(link.sliceId)) {
    return { step: true, refusal: refusal('The step\'s project link names another slice than its run.', tail) };
  }
  const shares = !!pipelineRef && !!entry && !entry.identityHold && remoteRelayPermissionAllows(entry.permission, STEP_LINK_ACTION);
  return { step: true, take: shares && !link.unverified };
}

/**
 * Whether `conversation` (its row here) is a step session the calling
 * pairing (`entry`, relay `callerRelayId`) made here for its pipeline
 * `pipelineId`: its pipeline ref names that pipeline and its verified origin
 * that pairing (conversation-bootstrap-routes.mjs stores both).
 */
export function madeByCallersPipeline(conversation, { entry = null, callerRelayId = '', pipelineId = '' } = {}) {
  const ref = readPipelineSessionRef(conversation?.pipeline_ref_json);
  if (!ref || !id(pipelineId) || ref.pipelineId !== id(pipelineId)) return false;
  const origin = parseRemoteRelayOriginJson(conversation?.origin_json);
  return !!origin && !!entry && origin.local !== true && origin.verified === true
    && !!text(origin.entryId) && text(origin.entryId) === text(entry.id)
    && !!text(callerRelayId) && text(origin.relayId) === text(callerRelayId);
}

/**
 * The paired relay's side of a prompt sent with a step's link (body
 * `stepLink`: { ref, step: { pipelineId, runId, stepId, projectId, sliceId } }),
 * as stepLinkAtBootstrap answers, with "Nothing was sent." on a refusal; and
 * `link` (the ref to set) when it is taken. Only a paired relay's call
 * carries one: from anyone else the field is ignored ({ step: false }).
 * The step part must be the full pairing's (permission full), as a
 * bootstrap's pipeline ref, and `conversation` (the session's row) one that
 * pairing's pipeline made here (madeByCallersPipeline); otherwise the link is
 * not taken and the session keeps its own.
 */
export function stepLinkAtSend({ body, peer = false, callerRelayId = '', entry = null, conversation = null } = {}) {
  const sent = isMap(body) ? body.stepLink : undefined;
  if (peer !== true || sent === undefined || sent === null) return { step: false };
  if (!isMap(sent) || !isMap(sent.step) || !id(sent.step.runId) || !id(sent.step.stepId)) {
    return { step: true, refusal: refusal('The step\'s project link is not a link.', SEND_TAIL) };
  }
  const full = !!entry && normalizeRemoteRelayPermission(entry.permission) === 'full';
  const checked = stepLinkAtBootstrap({
    body: { pipeline_ref: sent.step, [SETTLED_PROJECT_REF_FIELD]: sent.ref ?? '' },
    peer, callerRelayId, entry, pipelineRef: full ? sent.step : null, tail: SEND_TAIL,
  });
  if (!checked.take) return checked;
  if (!madeByCallersPipeline(conversation, { entry, callerRelayId, pipelineId: sent.step.pipelineId })) return { step: true, take: false };
  const { homeRelayId, projectId, sliceId } = readProjectRef(sent.ref);
  return { ...checked, link: { homeRelayId, projectId, sliceId } };
}

/**
 * Sets a link stepLinkAtSend took on the session a prompt goes into, and
 * keeps it for that prompt's turn (inside the prompt's own transaction). A
 * session already on that link keeps its ref as it is. True when the link
 * is the session's now. The link is the calling relay's own project, stored
 * as it settled it there (settledProjectRef).
 */
export function applySentStepLink({ db, now = () => Date.now() }, conversationId, messageId, link) {
  if (!link) return false;
  const refs = createSessionProjectRefs({ db, selfRelayId: () => '', now });
  if (!refs.available()) return false;
  if (!sameLink(refs.read(conversationId), link) && !refs.write(conversationId, link)) return false;
  stepTurnLinks(db).note(conversationId, messageId, refs.read(conversationId));
  return true;
}

/**
 * The link of a step's session on this relay's side, per dispatch:
 * - linkFor(ctx, relay, role): the run's own link for the step (null for
 *   the maintainer, or toward a relay that does not share projects).
 * - relink(ctx, conversationId, role): a session here a later step runs in
 *   again (any kind, a permanent executor's too) takes that step's link, a
 *   direct write checked against this relay's own project.
 * - noteTurn(conversationId, messageId): the session's link as a prompt is
 *   queued here, kept for that prompt's turn.
 * - sendFields(ctx, relay): the `stepLink` a prompt to a paired relay
 *   carries ({} for none).
 * `roleOf(ctx)`: the executor role of the step ctx names.
 */
export function createStepDispatchLinks({ db, selfRelayId = () => '', now = () => Date.now(), stepLink = () => null, inboundEnabled = () => false, roleOf = () => '', warn = () => {} } = {}) {
  let refs = null;
  const sessionRefs = () => (refs ??= createSessionProjectRefs({ db, selfRelayId: () => text(selfRelayId()), now }));

  function linkFor(ctx, relay, role) {
    if (role === 'maintainer' || !ctx?.step || !ctx?.run) return null;
    let on = true;
    try { on = inboundEnabled() === true; } catch { on = false; }
    if (!stepLinkSendable(relay, { inboundEnabled: on })) return null;
    try {
      return stepLink(ctx.step, ctx.run) || null;
    } catch (error) {
      warn(`step ${ctx.step.id}: no project link (${error?.message || error})`);
      return null;
    }
  }

  function relink(ctx, conversationId, role) {
    try {
      const link = linkFor(ctx, { local: true }, role);
      if (!link || !sessionRefs().available() || sameLink(sessionRefs().read(conversationId), link)) return;
      sessionRefs().writeChecked(conversationId, link);
    } catch (error) {
      warn(`step ${ctx.step.id}: the session's project link was not moved (${error?.message || error})`);
    }
  }

  function noteTurn(conversationId, messageId) {
    try {
      const ref = sessionRefs().available() ? sessionRefs().read(conversationId) : null;
      if (ref) stepTurnLinks(db).note(conversationId, messageId, ref);
    } catch {}
  }

  function sendFields(ctx, relay) {
    if (!ctx?.step || !ctx?.run || relay?.local) return {};
    let role = '';
    try { role = roleOf(ctx) || ''; } catch { return {}; }
    const link = linkFor(ctx, relay, role);
    const fields = stepLinkRefFields(link);
    if (!fields.projectId) return {};
    return { stepLink: { ref: { homeRelayId: link.homeRelayId, ...fields }, step: { pipelineId: text(ctx.pipeline?.id) || text(ctx.run.pipelineId), runId: ctx.run.id, stepId: ctx.step.id, ...fields } } };
  }

  return { linkFor, relink, noteTurn, sendFields };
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
