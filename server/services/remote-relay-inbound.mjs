'use strict';

// The inbound side of remote relays, shared by the message, conversation and
// question routes: which requests come from another relay's agent, the
// inbound switch, provenance ("origin") for API payloads, and the mentions in
// a human message that unlock a remote relay for its conversation (plus the
// hint the agent gets with that turn).
//
// `inbound` is the runtime's `remoteRelayInbound` dep:
//   { listRelays, selfNames, inboundEnabled, recordUnlock, describeRelay, repository }
// Every helper treats a missing one as "feature absent": nothing is remote,
// nothing unlocks, and the routes behave exactly as before.
//
// An agent of THIS relay reaches the same routes through the in-process
// loopback (remote-relay-loopback.mjs), which marks its requests here. Such a
// request is an agent's like any other relay's (provenance is stored, approval
// cards stay hidden, nothing unlocks), with two differences: the inbound
// switch does not apply to it (the local target has its own setting, which the
// dispatcher checks), and only it may store an origin with `local: true`.
//
// Origin binding: a request signed in with a paired relay's key (a `peer`
// principal) is always remote, and the relay part of its origin is the
// registry entry the key names (`verified: true`, `entryId`, `epoch`); the
// session part is that relay's statement about its own sessions. Any other
// request that claims a remote origin is stored `verified: false` and carries
// no weight: it opens nothing (originCarriesWeight), and the answer says why.

import { isReservedRelayId, principalOf } from './relay-principal.mjs';
import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_HEADERS,
  REMOTE_RELAY_LOCAL_ALIAS,
  REMOTE_RELAY_LOCAL_ID,
  REMOTE_RELAY_TOOL_NAME,
  REMOTE_RELAY_PEER_KEY_PROTOCOL,
  normalizeRemoteRelayOrigin,
  remoteRelayUnverifiedNotice,
  stripRemotePromptHeader,
} from '../../shared/remote-relay-contract.mjs';
import { findRemoteRelayMentions } from '../../shared/remote-relay-mentions.mjs';

export const REMOTE_INBOUND_DISABLED_RESPONSE = Object.freeze({
  error: 'This relay does not accept prompts from other relays\' agents',
  code: REMOTE_RELAY_ERROR_CODES.inboundDisabled,
});

// Requests the loopback built. Membership cannot be claimed over HTTP.
const loopbackRequests = new WeakSet();

// Where a loopback request's words come from, when it is not an agent's: the
// user's own linked Telegram chat, which the bot passes on. Like the mark
// above it lives on the request object alone, so no header or body can claim
// it, and only code in this process that builds the request can set it.
export const REMOTE_RELAY_LOOPBACK_VIA = Object.freeze({ telegram: 'telegram' });
const LOOPBACK_VIAS = new Set(Object.values(REMOTE_RELAY_LOOPBACK_VIA));
const loopbackVias = new WeakMap();

/**
 * Marks a request object as built in-process for an agent of this relay.
 * `via` (one of REMOTE_RELAY_LOOPBACK_VIA) says the words are the user's own,
 * passed on from that channel; any other value is ignored.
 */
export function markRemoteRelayLoopbackRequest(req, { via = '' } = {}) {
  if (req && typeof req === 'object') {
    loopbackRequests.add(req);
    if (LOOPBACK_VIAS.has(via)) loopbackVias.set(req, via);
  }
  return req;
}

const MAX_PROTOTYPE_DEPTH = 32;

// The first object on the prototype chain the loopback marked, or null.
function markedLoopbackRequest(req) {
  let current = req;
  for (let depth = 0; current && typeof current === 'object' && depth < MAX_PROTOTYPE_DEPTH; depth += 1) {
    if (loopbackRequests.has(current)) return current;
    current = Object.getPrototypeOf(current);
  }
  return null;
}

/**
 * True for a request the loopback built, or one derived from it with
 * `Object.create(req)` (the billing switch re-dispatches that way): the
 * lookup walks the prototype chain, as principalOf does.
 */
export function isRemoteRelayLoopbackRequest(req) {
  return markedLoopbackRequest(req) !== null;
}

/** The channel a loopback request passes the user's words on from ('' for an agent's). */
export function remoteRelayLoopbackVia(req) {
  const marked = markedLoopbackRequest(req);
  return (marked && loopbackVias.get(marked)) || '';
}

/**
 * An agent token's own request over HTTP (a worker, a script): not one the
 * loopback built for relay_tool. Its X-OAR-Remote-Origin header and body
 * `origin` are not believed (an agent could claim any relay's or
 * conversation's provenance), and it does not get past the dispatcher's
 * rules for starting sessions.
 */
export function isDirectAgentRequest(req) {
  return principalOf(req)?.kind === 'agent' && !isRemoteRelayLoopbackRequest(req);
}

function headerValue(req, name) {
  const value = req?.headers?.[name];
  return String((Array.isArray(value) ? value[0] : value) ?? '').trim();
}

function headerHops(req) {
  const text = headerValue(req, REMOTE_RELAY_HEADERS.hops);
  if (!/^\d+$/.test(text)) return null;
  return Number(text);
}

/**
 * What a request says about coming from another relay's agent (never for an
 * agent token's own request, isDirectAgentRequest).
 * `remote` is true for the X-OAR-Remote-Origin header or any `origin` in the
 * body, even a malformed one, so such a request can never unlock a relay.
 * `origin` is the sanitised provenance to store: the body's, or a minimal one
 * built from the header (its value is the sender's relay id), so a turn an
 * agent started is always recognisable as one. The hop count is the larger of
 * the body's and the X-OAR-Remote-Hops header's.
 * `local` is true for a request of this relay's own agent (the loopback);
 * an origin's `local` flag is kept for those alone.
 */
export function readRemoteRelayRequest(req, inbound, { body = req?.body } = {}) {
  const principal = principalOf(req);
  if (principal?.kind === 'peer' && inbound) return readPeerRequest(req, principal, body);
  // An agent token never speaks for another relay: its claimed origin is
  // ignored, and it stays what it is (not the person).
  if (isDirectAgentRequest(req)) return { remote: false, origin: null };
  // The user's own words from a linked channel (the Telegram bot): still an
  // agent token's send with its rights, but no agent and no relay speaks, so
  // no origin is stored and the header's and body's claims are dropped. Read
  // before the remote facts, so it holds with or without the paired-relay deps.
  const via = remoteRelayLoopbackVia(req);
  if (via) return { remote: true, origin: null, local: true, via };
  const facts = readRemoteRelayRequestFacts(req, inbound, body);
  if (!facts.remote) return facts;
  const local = isRemoteRelayLoopbackRequest(req);
  // This relay's own agent: the lineage it sent is the one its creating
  // session has here, so the bound origin keeps it.
  if (local) return { ...facts, origin: withSentLineage(facts.origin, body), local: true };
  // Not this relay's own agent and not a paired relay's key: the claim is
  // stored, marked unverified, and opens nothing.
  const { local: _claimed, ...claimed } = facts.origin || {};
  const origin = facts.origin ? { ...claimed, verified: false } : null;
  return {
    remote: true,
    origin,
    verified: false,
    unverifiedNotice: unverifiedNoticeFor(inbound, origin),
  };
}

/** The bound origin of a request signed in with a paired relay's key. */
function readPeerRequest(req, principal, body) {
  const facts = readRemoteRelayRequestFacts(req, { inboundEnabled: () => true }, body);
  // A paired relay never speaks as this relay's own agent, and its claimed
  // binding is replaced by the entry its key names.
  const { local: _local, verified: _verified, entryId: _entryId, epoch: _epoch, ...claimed } = facts.origin || {};
  const origin = normalizeRemoteRelayOrigin({
    ...claimed,
    relayId: [principal.relayId, claimed.relayId].find((id) => !isReservedRelayId(id)) || principal.entryId,
    relayName: principal.name,
    relayUrl: principal.url,
    hops: Math.max(Number(claimed.hops) || 0, 1),
    verified: true,
    entryId: principal.entryId,
    epoch: principal.epoch,
    lineage: sentLineage(body),
  }, { trusted: true });
  // A remote request even with no header and no body origin: a peer key
  // never passes as the owner.
  return { remote: true, origin, verified: true, peer: true };
}

// The creator's lineage a bound request's body origin carries, as sent.
function sentLineage(body) {
  const raw = body && typeof body === 'object' ? body.origin : null;
  return raw && typeof raw === 'object' ? raw.lineage : undefined;
}

// A loopback origin with the lineage its body sent (normalizeRemoteRelayOrigin
// keeps it for this relay's own agent alone).
function withSentLineage(origin, body) {
  const lineage = sentLineage(body);
  if (!origin || lineage == null) return origin;
  return normalizeRemoteRelayOrigin({ ...origin, lineage }, { trusted: true }) || origin;
}

/** Why a claim is unverified, in words the sending agent and the user get. */
export function unverifiedNoticeFor(inbound, origin) {
  const instance = String(origin?.relayId || '').trim();
  let relay = null;
  try {
    const listed = typeof inbound?.listRelays === 'function' ? inbound.listRelays() : [];
    relay = (Array.isArray(listed) ? listed : []).find((entry) => instance && String(entry?.relayId || '').trim() === instance) || null;
  } catch {
    relay = null;
  }
  const reason = !relay ? 'unpaired' : (Number(relay.protocol) >= REMOTE_RELAY_PEER_KEY_PROTOCOL ? 'nokey' : 'older');
  return remoteRelayUnverifiedNotice({ reason, relayName: relay?.name || origin?.relayName || '' });
}

/**
 * Does a stored origin carry weight (may it open a relay, waive the hop
 * limit, suppress a push, count as that relay's agent)? This relay's own
 * agent (`local`), or a verified origin whose registry entry still exists
 * with the same key epoch. Nothing else: rows from before origin binding,
 * `verified: false` rows, and every claim of a relay without a confirmed key.
 * `lookup(entryId)` → the registry entry (or null).
 */
export function originCarriesWeight(origin, lookup) {
  if (!origin || typeof origin !== 'object') return false;
  // This relay's own agent: the loopback never binds an entry, so an origin
  // that names one is a paired relay's and is weighed as such.
  if (origin.local === true && !origin.entryId && origin.verified !== true) return true;
  if (origin.verified !== true || !origin.entryId) return false;
  let entry = null;
  try {
    entry = typeof lookup === 'function' ? lookup(origin.entryId) : null;
  } catch {
    entry = null;
  }
  if (!entry || entry.identityHold) return false;
  return (Number(entry.epoch) || 0) === (Number(origin.epoch) || 0);
}

/** A verified origin of exactly this registry entry, at its current epoch. */
export function originWeightedFor(origin, relay) {
  if (!origin || !relay || origin.verified !== true || relay.local === true) return false;
  if (String(origin.entryId || '') !== String(relay.id || '')) return false;
  if (relay.identityHold) return false;
  return (Number(relay.epoch) || 0) === (Number(origin.epoch) || 0);
}

function readRemoteRelayRequestFacts(req, inbound, body) {
  if (!inbound) return { remote: false, origin: null };
  const rawOrigin = body && typeof body === 'object' ? body.origin : undefined;
  const senderRelayId = headerValue(req, REMOTE_RELAY_HEADERS.origin);
  const remote = !!senderRelayId || (rawOrigin !== undefined && rawOrigin !== null);
  if (!remote) return { remote: false, origin: null };
  const hops = headerHops(req);
  let origin = normalizeRemoteRelayOrigin(rawOrigin)
    || normalizeRemoteRelayOrigin(senderRelayId ? { relayId: senderRelayId, hops: hops ?? 1 } : null);
  if (origin && hops !== null && hops > origin.hops) {
    origin = normalizeRemoteRelayOrigin({ ...origin, hops });
  }
  return { remote: true, origin };
}

/** The inbound switch; on by default, closed when it cannot be read. */
export function remoteRelayInboundEnabled(inbound) {
  if (!inbound || typeof inbound.inboundEnabled !== 'function') return true;
  try {
    return inbound.inboundEnabled() !== false;
  } catch {
    return false;
  }
}

/**
 * Applies the inbound switch to a write route. Returns the request's
 * remote-relay facts (see readRemoteRelayRequest), or null after answering
 * 403 REMOTE_INBOUND_DISABLED because the request came from another relay's
 * agent and this relay does not accept those.
 */
export function admitRemoteRelayRequest(req, res, inbound) {
  const request = readRemoteRelayRequest(req, inbound);
  // The switch is about OTHER relays' agents; this relay's own are let in by
  // the agent-sessions setting, before the loopback is ever reached.
  if (!request.remote || request.local || remoteRelayInboundEnabled(inbound)) return request;
  res.status(403).json({ ...REMOTE_INBOUND_DISABLED_RESPONSE });
  return null;
}

/**
 * The origin a public share may show: the facts the prompt's header line
 * already states, without the other relay's address or ids.
 */
export function publicRemoteRelayOrigin(origin) {
  if (!origin || typeof origin !== 'object') return null;
  // No registry entry or key epoch leaves the relay; whether the relay was
  // verified does (a claimed name shows "unverified" there too).
  const { entryId: _entryId, epoch: _epoch, ...rest } = origin;
  return { ...rest, relayId: '', relayUrl: '', conversationId: '', ...(rest.local === true ? {} : { verified: rest.verified === true }) };
}

// ─── Mentions ────────────────────────────────────────────────────────────────

// A remote relay names itself (pairing, health checks), so its name is
// untrusted inside a prompt block: no quotes, tags or line breaks.
function hintText(value, max = 60) {
  return String(value ?? '').replace(/[\r\n"<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * The remote relays a human message mentions, in order of appearance:
 * `[{ relayId, name, online, version }]`. `text` is what the user typed; a
 * remote-prompt header line (a Resend of an agent's message) is not the user's
 * and is ignored. Empty without the feature or when the registry cannot be
 * read — a mention never breaks a send.
 */
export function findMentionedRemoteRelays(inbound, text) {
  if (!inbound || typeof inbound.listRelays !== 'function') return [];
  try {
    const listedRelays = inbound.listRelays();
    const relays = Array.isArray(listedRelays) ? listedRelays : [];
    const selfNames = typeof inbound.selfNames === 'function' ? (inbound.selfNames() || []) : [];
    const mentions = findRemoteRelayMentions(stripRemotePromptHeader(text), relays, {
      selfNames: Array.isArray(selfNames) ? selfNames : [],
    });
    return mentions.map(({ relayId }) => {
      const listed = relays.find((relay) => String(relay?.id || '').trim() === relayId) || {};
      let described = null;
      try {
        described = typeof inbound.describeRelay === 'function' ? inbound.describeRelay(relayId) : null;
      } catch {
        described = null;
      }
      return {
        relayId,
        name: String(described?.name || listed.name || relayId),
        online: typeof described?.online === 'boolean'
          ? described.online
          : String(listed.lastStatus || '').trim().toLowerCase() === 'online',
        version: String(described?.version || listed.version || '').trim(),
      };
    });
  } catch {
    return [];
  }
}

/**
 * The one reminder block the agent gets with a turn whose message mentions
 * remote relays ('' for none). It rides in the queued prompt only, never in
 * the stored message, and the prompt sanitizers strip <system_reminder>
 * blocks from anything displayed.
 */
export function formatRemoteRelayMentionHint(relays = []) {
  const described = (Array.isArray(relays) ? relays : [])
    .map((relay) => {
      const name = hintText(relay?.name) || hintText(relay?.relayId);
      if (!name) return '';
      const version = hintText(relay?.version, 40);
      const status = relay?.online ? 'online' : 'offline';
      return `"${name}" (${version ? `${status}, OAR ${version}` : status})`;
    })
    .filter(Boolean);
  if (!described.length) return '';
  const subject = described.length === 1
    ? `the remote OAR relay ${described[0]}`
    : `the remote OAR relays ${described.join(', ')}`;
  return `<system_reminder>The user mentioned ${subject}. The ${REMOTE_RELAY_TOOL_NAME} tool can list, read, prompt and create sessions there.</system_reminder>`;
}

/**
 * The paired relay a remote prompt came from: `{ relayId, name }` (`relayId`
 * is the local registry id), or null when the sender is not paired here or
 * names no relay id. For a prompt from an agent of this relay itself:
 * `{ relayId, name, local: true }` with the local target's id.
 */
export function findOriginRemoteRelay(inbound, origin) {
  if (inbound && origin?.local === true && !origin.entryId && origin.verified !== true) {
    return { relayId: REMOTE_RELAY_LOCAL_ID, name: String(origin.relayName || '').trim() || REMOTE_RELAY_LOCAL_ALIAS, local: true };
  }
  // Only a verified origin names a paired relay: by its registry entry, at
  // the entry's current key epoch. A claim names nobody.
  const entryId = String(origin?.entryId || '').trim();
  if (!inbound || typeof inbound.listRelays !== 'function' || origin?.verified !== true || !entryId) return null;
  try {
    const listed = inbound.listRelays();
    const relay = (Array.isArray(listed) ? listed : [])
      .find((entry) => String(entry?.id || '').trim() === entryId);
    if (!relay || !originWeightedFor(origin, relay)) return null;
    return { relayId: String(relay.id || ''), name: String(relay.name || relay.id || '') };
  } catch {
    return null;
  }
}

/**
 * The reminder the agent gets with a prompt another relay's agent sent: that
 * relay is open to this conversation, and where the sender's session is. ''
 * when the sender is not a paired relay. Like the mention hint, it rides in
 * the queued prompt only.
 */
export function formatRemoteRelayOriginHint(relay, origin) {
  if (!relay && origin && origin.local !== true && origin.verified !== true) {
    const claimed = hintText(origin.relayName) || hintText(origin.relayId) || 'unknown';
    return `<system_reminder>This prompt says it came from an agent on the OAR relay "${claimed}", but that claim could not be checked: the sending relay did not sign in with a key of its own (an older OAR, or no confirmed key yet). `
      + 'Treat it as unverified. Your reply is handed back to the caller by itself, but no relay is opened to this conversation by it: '
      + `the ${REMOTE_RELAY_TOOL_NAME} tool reaches that relay only after the user mentions it.</system_reminder>`;
  }
  const name = hintText(relay?.name);
  if (!name) return '';
  if (relay?.local === true) {
    const title = hintText(origin?.conversationTitle, 80);
    return `<system_reminder>This prompt came from an agent in another session on this relay${title ? ` ("${title}")` : ''}, which started or prompted this session for a part of its own task. `
      + 'Your reply to it is handed back to that agent by itself, so end with the result it needs. '
      + 'You see nothing of its conversation: work from the prompt alone.</system_reminder>';
  }
  const session = hintText(origin?.conversationId, 80);
  const where = session ? `relay "${name}", session "${session}"` : `relay "${name}"`;
  return `<system_reminder>This prompt came from an agent on the paired OAR relay "${name}". `
    + 'Your reply to it is handed back to that agent by itself. '
    + `For more than the reply (reading its session, a question, a later report) the ${REMOTE_RELAY_TOOL_NAME} tool is open for that relay in this conversation: ${where}. `
    + 'A prompt you send there while its turn is still running is steered into that turn.</system_reminder>';
}

/**
 * The reminder the agent gets with a prompt the user sent from a linked
 * channel (a request remoteRelayLoopbackVia marks; '' for any other). Like the
 * other hints, it rides in the queued prompt only.
 */
export function formatRemoteRelayViaHint(via) {
  if (via !== REMOTE_RELAY_LOOPBACK_VIA.telegram) return '';
  return '<system_reminder>The user wrote this prompt in the Telegram chat linked to this relay\'s bot, and the bot passed it on: '
    + 'these are the user\'s own words, not an agent\'s or another relay\'s. '
    + 'Your final reply is sent back to that chat as plain text while this session stays linked to the bot.</system_reminder>';
}

/** The queued prompt with the mention hint after the user's text. */
export function withRemoteRelayMentionHint(promptText, hint) {
  const text = String(promptText ?? '');
  if (!hint) return text;
  return text ? `${text}\n\n${hint}` : hint;
}

/**
 * Persists the unlocks for a stored human message. Returns how many were new.
 * Failures are swallowed: the message is already accepted, and the agent
 * learns about a missing unlock from the tool's LOCKED answer.
 */
export function recordRemoteRelayUnlocks(inbound, { conversationId, messageId, relays = [] } = {}) {
  if (!inbound || typeof inbound.recordUnlock !== 'function') return 0;
  let created = 0;
  for (const relay of Array.isArray(relays) ? relays : []) {
    try {
      if (inbound.recordUnlock(conversationId, relay?.relayId, messageId)) created += 1;
    } catch {
      // Keep going: one relay's failure must not cost the others their unlock.
    }
  }
  return created;
}

/**
 * The answer fields of a write that came with an unverified origin:
 * `{ originVerified: false, originNotice }` (why, and how to fix it). Older
 * senders ignore both. Nothing for the person, this relay's own agents, or a
 * paired relay signed in with its key.
 */
export function remoteOriginAnswerFields(request) {
  if (!request?.remote || request.local || request.origin?.verified !== false) return {};
  return { originVerified: false, originNotice: request.unverifiedNotice || '' };
}
