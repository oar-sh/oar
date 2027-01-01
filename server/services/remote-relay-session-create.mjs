'use strict';

import { catalogEffortsFor, normalizeEffort, toText } from './remote-relay-info.mjs';
import { failure, supportedEffortsText } from './remote-relay-replies.mjs';
import { REMOTE_RELAY_ERROR_CODES, normalizeRemoteRelayPermission } from '../../shared/remote-relay-contract.mjs';
import { readPipelineSessionRef } from '../public/app/pipeline-session-ref.mjs';
import { parseAutoCompactWindow } from '../../shared/auto-compact-window.mjs';

// Pieces of create_session (remote-relay-dispatcher.mjs) that need none of
// the dispatcher's state: the effort a new session starts with, and what the
// pipeline executors (pipeline-executors.mjs) ask of it apart.

// Where an effort came from, as the answer names it.
export const EFFORT_SOURCES = Object.freeze({
  requested: 'requested',
  caller: 'same as this session',
  remote: 'remote default',
});

/**
 * The effort a new session asks for. It mirrors the caller like the model
 * does: this session's when the remote lists it for the model (or lists
 * nothing), else the remote's. A cloud session takes no effort: none is
 * mirrored, none is reported.
 */
export function createEffortChoice(ctx, args, { catalog, provider, model, cloud, variantEffort }) {
  const asked = normalizeEffort(args.effort) || variantEffort;
  if (asked) return { effort: asked, source: EFFORT_SOURCES.requested, note: null };
  if (cloud) return { effort: '', source: '', note: null };
  const callerEffort = normalizeEffort(ctx.caller.effort);
  const offered = catalogEffortsFor(catalog.models, provider, model);
  if (callerEffort && (!offered || offered.includes(callerEffort))) {
    return { effort: callerEffort, source: EFFORT_SOURCES.caller, note: null };
  }
  return {
    effort: '',
    source: EFFORT_SOURCES.remote,
    note: callerEffort
      ? `${model || provider} on relay "${ctx.relay.name}" does not offer this session's effort "${callerEffort}"${supportedEffortsText(offered || [])}; the session uses the remote's default.`
      : null,
  };
}

/**
 * One level on this relay: a session an agent created (it has an origin, from
 * this relay or a paired one) starts no session here unless the owner allowed
 * it for that session (mayCreateSessions). Read from this relay's storage
 * alone, so the dispatcher refuses the call before the caller's context, any
 * read of the target, card, wait or queue. Null when the rule lets the call
 * on, or when the storage cannot be read (refuseLocalCreate answers that).
 */
export function nestedCreateRefusal(repository, conversationId, relay) {
  let origin = null;
  let ownerAllowed = false;
  try {
    origin = repository.getConversationOrigin(conversationId);
  } catch {
    return null;
  }
  try {
    ownerAllowed = repository.mayCreateSessions?.(conversationId) === true;
  } catch {}
  if (!origin || ownerAllowed) return null;
  return failure(403, REMOTE_RELAY_ERROR_CODES.nestedSession,
    'A session that an agent created cannot create sessions (unless the relay\'s owner allows it for this session). Do the work in this session, or say in your reply what the agent that prompted you should start.',
    { relay: relay.name });
}

/**
 * What a pipeline executor asks of the bootstrap: its context window, and
 * on a paired relay the step the session works for (`pipeline_ref`, kept
 * there only for a pairing with permission full; peerPipelineRef), on this
 * relay its tools policy (the bootstrap keeps it from an internal
 * caller only). Nothing for any other create_session.
 */
export function bootstrapExecutorFields(ctx) {
  return {
    ...(ctx?.autoCompactWindow > 0 ? { autoCompactWindow: ctx.autoCompactWindow } : {}),
    ...(ctx?.pipelineRef && !ctx.relay?.local ? { pipeline_ref: ctx.pipelineRef } : {}),
    ...(ctx?.toolsPolicy && ctx.relay?.local ? { toolsPolicy: ctx.toolsPolicy } : {}),
    // A step's MCP servers ([]: none, every server off for its session).
    ...(Array.isArray(ctx?.stepMcp) && ctx.relay?.local ? { stepMcp: ctx.stepMcp } : {}),
  };
}

/**
 * The bootstrap's side: the pipeline step a paired relay's executor names
 * (body `pipeline_ref`), or null. Only a request signed with a pairing's key
 * and only a pairing this relay gives permission full (C1) may name one;
 * any other is passed over, and the session is made without it.
 */
export function peerPipelineRef(remoteRequest, body, inbound) {
  if (remoteRequest?.peer !== true || !body?.pipeline_ref) return null;
  const ref = readPipelineSessionRef(body.pipeline_ref);
  if (!ref) return null;
  let entry = null;
  try {
    entry = inbound?.getRelay?.(remoteRequest.origin?.entryId) || null;
  } catch {
    entry = null;
  }
  if (!entry || normalizeRemoteRelayPermission(entry.permission) !== 'full') return null;
  return { pipelineId: ref.pipelineId, pipelineKey: ref.pipelineKey, runId: ref.runId, seq: ref.run, stepId: ref.stepId, segment: ref.segment };
}

/**
 * create_session's answer when the caller queues the first prompt itself
 * (ctx.bootstrapOnly, the pipeline executors): the session as the bootstrap
 * made it, no prompt sent.
 */
/**
 * A relay that knows planOnly echoes it; an older one created the session
 * without the lock (in the mode asked for): what the agent is told, or null.
 */
export function planOnlyWarningOf(planOnly, bootstrap, where, mode) {
  return planOnly && bootstrap?.planOnly !== true
    ? `The session was created WITHOUT the plan-only lock: ${where} ignored planOnly (its OAR is older and does not take it). It started in ${mode || 'its default'} mode, but agents can switch it to another mode. Tell the user.`
    : null;
}

export function bootstrapOnlyAnswer(bootstrap, { session, provider, model, mode, effort, note }) {
  return {
    session,
    provider: toText(bootstrap?.selectedProviderType) || provider,
    model: model || null,
    mode: toText(bootstrap?.preferredRelayMode) || mode || null,
    effort: effort || null,
    // The window the target stored, read back for the executors (absent when it did not say).
    ...(bootstrap?.conversation && 'auto_compact_window' in bootstrap.conversation ? { autoCompactWindow: parseAutoCompactWindow(bootstrap.conversation.auto_compact_window) } : {}),
    ...(note ? { modelNote: note } : {}),
  };
}
