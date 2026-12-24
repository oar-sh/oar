'use strict';

// Which sessions an agent token's own request may change directly: the
// session the token belongs to, and the sessions that session started here.
// Any other goes through relay_tool, where this relay's rules for agents
// apply (update_session's owner Allow, ask-mode cards), or is the owner's.
//
// Only an agent token's own request is checked (isDirectAgentRequest): the
// person, the relay_tool loopback (which carries the calling agent's token
// and runs its own rules), the relay's internal calls and paired relays'
// keys pass unchanged.
//
// "Started" reads the target's origin_json: this relay's own agent (local)
// and exactly the calling conversation, as update_session's rule does. Only
// the bootstrap and a send that opens a conversation store it, from the
// loopback's origin or a paired relay's key; an agent token's own claim is
// never believed there (readRemoteRelayRequest).

import { agentConversationOf, principalLabel, principalOf } from './relay-principal.mjs';
import { createFixedWindowRateLimiter } from './rate-limit-service.mjs';
import { isDirectAgentRequest } from './remote-relay-inbound.mjs';
import { parseRemoteRelayOriginJson } from '../repositories/remote-relay-repository.mjs';
import { agentDirectSendRefusal, agentSessionRefusal } from '../../shared/relay-route-policy.mjs';
import { AGENT_TOKEN_KINDS } from '../../shared/relay-credentials.mjs';

/** A live or archived conversation by its id, else by its sdk session id; null if none. */
export function findConversation(stmts, requestedId) {
  const id = String(requestedId ?? '').trim();
  if (!id) return null;
  try {
    return stmts?.getConv?.get?.(id) || stmts?.getConvBySdkSessionId?.get?.(id) || null;
  } catch {
    return null;
  }
}

/**
 * 'free' for anything but an agent token's own request; for one: 'own' (its
 * conversation), 'started' (its conversation started this one here), else
 * 'other' (the cli token, which has no conversation, too).
 */
export function agentSessionReach(req, conversation) {
  if (!isDirectAgentRequest(req)) return 'free';
  const caller = agentConversationOf(req);
  const id = String(conversation?.id || '');
  if (!caller || !id) return 'other';
  if (id === caller) return 'own';
  const createdBy = parseRemoteRelayOriginJson(conversation.origin_json);
  if (createdBy?.local === true && String(createdBy.conversationId || '') === caller) return 'started';
  return 'other';
}

/**
 * The check at the top of a route that changes the session `requestedId`
 * names, before any effect. Answers the request and returns null when it is
 * refused; otherwise returns `{ id }`: the id to act on (the resolved row's
 * for an agent token, the requested one unchanged for everyone else).
 * `kind` picks the refusal's way out (AGENT_SESSION_WRITE_KINDS).
 */
export function admitSessionWrite(req, res, { stmts, requestedId, kind }) {
  const requested = String(requestedId ?? '').trim();
  if (!isDirectAgentRequest(req)) return { id: requested };
  const conversation = findConversation(stmts, requested);
  if (!conversation) {
    res.status(404).json({ ok: false, error: 'Conversation not found' });
    return null;
  }
  const reach = agentSessionReach(req, conversation);
  if (reach === 'own' || reach === 'started') return { id: String(conversation.id) };
  logAgentSessionRefusal(req, kind);
  res.status(403).json(agentSessionRefusal(kind, requested));
  return null;
}

// What an agent token's own POST /api/message may do, three choices each set
// alone; false is the rule. Without them every such send is refused and goes
// through relay_tool send, whose rules the route does not repeat.
export const AGENT_DIRECT_SEND_RULES = Object.freeze({
  // A session that has relay_tool switched off still prompts sessions directly.
  whileRelayToolOff: false,
  // The cli token (`oar agent-token`) prompts sessions directly.
  cliToken: false,
  // A session's token prompts its own session directly (relay_tool send refuses that too).
  ownSession: false,
});

/**
 * May this request queue a message to `conversation` (a row or null)? true
 * for everything but an agent token's own request. `relayToolOff(req)`: the
 * token's session has relay_tool switched off.
 */
export function agentMaySendDirectly(req, conversation, { relayToolOff = () => false, rules = null } = {}) {
  if (!isDirectAgentRequest(req)) return true;
  const allow = rules || AGENT_DIRECT_SEND_RULES;
  if (principalOf(req)?.agentKind !== AGENT_TOKEN_KINDS.session) return allow.cliToken === true;
  if (allow.ownSession === true && agentSessionReach(req, conversation) === 'own') return true;
  return allow.whileRelayToolOff === true && relayToolOff(req) === true;
}

/**
 * The send route's check, before any effect: answers 403 and returns false
 * for an agent token's own send that agentMaySendDirectly refuses.
 */
export function admitDirectSend(req, res, { stmts, conversationId, relayToolOff, rules }) {
  if (agentMaySendDirectly(req, findConversation(stmts, conversationId), { relayToolOff, rules })) return true;
  logAgentSessionRefusal(req, 'send');
  // The CLI token's refusal names the person's switch; a session token's does not.
  res.status(403).json(agentDirectSendRefusal(conversationId, { cli: principalOf(req)?.agentKind !== AGENT_TOKEN_KINDS.session }));
  return false;
}

// A line per route and way out a minute, as relay-auth.mjs logs its refusals.
const REFUSAL_LOG_WINDOW_MS = 60_000;
const newRefusalLog = () => createFixedWindowRateLimiter({ windowMs: REFUSAL_LOG_WINDOW_MS, limit: 1, bucketTtlMs: REFUSAL_LOG_WINDOW_MS, maxBuckets: 512 });
let refusalLog = newRefusalLog();
let refusalLogger = console;

/** Tests: where the refusal lines go (default console), with a fresh minute; returns the one before. */
export function setAgentSessionRefusalLogger(logger) {
  const before = refusalLogger;
  refusalLogger = logger;
  refusalLog = newRefusalLog();
  return before;
}

function logAgentSessionRefusal(req, kind) {
  const routePath = req?.route?.path;
  const route = `${String(req?.method || '').toUpperCase()} ${typeof routePath === 'string' ? routePath : (req?.path || req?.url || '')}`;
  if (!refusalLog.consume(`${kind} ${route}`).ok) return;
  refusalLogger?.warn?.(`[auth] agent session write refused: ${route} (${principalLabel(principalOf(req))})`);
}
