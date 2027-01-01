'use strict';

import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';

// Who a request acts for, as `auth` (relay-auth.mjs) resolved it:
//
//   { kind: 'owner' }                         the owner token (Bearer, or today's cookie)
//   { kind: 'browser', sessionId }            a browser session (reserved: browser sessions)
//   { kind: 'agent', agentKind: 's', conversationId }   one session's agent token
//   { kind: 'agent', agentKind: 'c' }         the cli agent token (the `oar` CLI, tools started by hand)
//   { kind: 'peer', entryId, relayId, epoch } a paired relay's key (remote-relay-peer-keys.mjs)
//   { kind: 'step', conversationId }          a step token: that session's step_result alone
//   { kind: 'internal' }                      a call the relay makes to itself
//   { kind: 'internal', origin: 'pipelines', conversationId }  a pipeline image step's call: that step's session alone
//   { kind: 'pairing', codeId, entryId, relayId }  a relay pairing code: the pairing routes, for the one relay it pairs
//
// The tag lives in a WeakMap, so nothing sent over HTTP can claim it, and the
// lookup walks the prototype chain: a route that re-dispatches with
// `Object.create(req)` (the billing switch) keeps the caller it had.

export const PRINCIPAL_KINDS = Object.freeze(['owner', 'browser', 'agent', 'peer', 'internal', 'step', 'pairing']);
const PERSON_KINDS = new Set(['owner', 'browser']);
const MAX_PROTOTYPE_DEPTH = 32;

const principals = new WeakMap();

export function tagPrincipal(req, principal) {
  if (req && typeof req === 'object' && principal && PRINCIPAL_KINDS.includes(principal.kind)) {
    principals.set(req, Object.freeze({ ...principal }));
  }
  return req;
}

export function principalOf(req) {
  let current = req;
  for (let depth = 0; current && typeof current === 'object' && depth < MAX_PROTOTYPE_DEPTH; depth += 1) {
    const found = principals.get(current);
    if (found) return found;
    current = Object.getPrototypeOf(current);
  }
  return null;
}

/** The owner or a browser of the owner: the person. Anything untagged is not. */
export function isPerson(req) {
  return PERSON_KINDS.has(principalOf(req)?.kind);
}

export function isAgent(req) {
  return principalOf(req)?.kind === 'agent';
}

/** The conversation an agent token is bound to ('' for the cli token and for non-agents). */
export function agentConversationOf(req) {
  const principal = principalOf(req);
  return principal?.kind === 'agent' ? String(principal.conversationId || '') : '';
}

/** Whether the caller may act for `id` (a conversation or SDK session id): a session's token for its own only; fails closed without `sameConversation`. */
export function agentMayAct(req, id, sameConversation) {
  const principal = principalOf(req);
  if (principal?.kind !== 'agent') return true;
  // Of agent tokens, only the cli one ('c') is bound to no conversation.
  if (principal.agentKind === 'c') return true;
  const own = String(principal.conversationId || '');
  return Boolean(own && id) && typeof sameConversation === 'function' && sameConversation(String(id), own) === true;
}

export const refuseOtherSession = (res) => res.status(403).json({ ok: false, code: AUTH_ERROR_CODES.conversationMismatch, error: 'An agent token acts for its own session only.' });

/** Worker route guard: every id a session's token names (bridge header, query, body, the queue rows named) must be its own session, with one value each. */
export const agentTargetGuard = (sameConversation, stmts) => (req, res, next) => {
  const p = principalOf(req), h = req.headers?.['x-relay-session-id'], q = req.query || {}, b = req.body || {};
  if (p?.kind !== 'agent' || p.agentKind === 'c') return next();
  const row = (id) => id && (stmts?.findQById?.get(String(id))?.conversation_id || id), two = (...v) => new Set(v.filter(Boolean).map(String)).size > 1;
  // Query and body apart: a body key never hides the query's.
  const ids = [h, b.sdk_session_id, ...[q, b].flatMap((s) => [s.conversationId, s.sdkSessionId, row(s.queueId), row(s.messageId), row(s.queueMessageId)])].filter(Boolean);
  if (!ids.length || !ids.every((id) => agentMayAct(req, id, sameConversation))) return refuseOtherSession(res);
  return two(h, q.sdkSessionId, b.sdkSessionId) || ['conversationId', 'queueId', 'messageId', 'queueMessageId'].some((k) => two(q[k], b[k])) ? res.status(400).json({ ok: false, error: 'An id is given twice with two values.' }) : next();
};

/**
 * "Not the owner" for the in-route checks that used to read only the
 * remote-relay flag: an agent token, a paired relay's key, or a request
 * another relay sent on the owner token (an older relay, unverified).
 */
export function notPerson(req, remoteFacts = null) {
  return !isPerson(req) || remoteFacts?.remote === true;
}

/**
 * A relay id no paired relay may have: '' and the names a step or target uses
 * for this relay itself ('self', 'this'), in any case. Stored or accepted as
 * a peer's id, it would read as this relay's own.
 */
export function isReservedRelayId(value) {
  const id = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return id === '' || id === 'self' || id === 'this';
}

/**
 * The pairing behind a paired relay's key while it is current (not gone,
 * held or re-keyed since): `{ entry, relayId }` from `registry.get`, or null.
 */
export function currentPeerPairing(registry, principal) {
  if (principal?.kind !== 'peer' || principal.retired) return null;
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  let entry = null;
  try {
    entry = registry?.get?.(text(principal.entryId)) || null;
  } catch {
    entry = null;
  }
  if (!entry || entry.identityHold) return null;
  if ((Number(entry.epoch) || 0) !== (Number(principal.epoch) || 0)) return null;
  const relayId = text(entry.relayId);
  if (isReservedRelayId(relayId) || (text(principal.relayId) && text(principal.relayId) !== relayId)) return null;
  return { entry, relayId };
}

/** A short label for logs: `agent:<conv 8>`, `agent:cli`, `owner`, ... */
export function principalLabel(principal) {
  if (!principal) return 'none';
  if (principal.kind === 'agent') {
    return principal.agentKind === 'c' ? 'agent:cli' : `agent:${String(principal.conversationId || '').slice(0, 8)}`;
  }
  return principal.kind;
}
