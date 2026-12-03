'use strict';

// Agent rights: what an agent may do only with the owner's say (AGENT_RIGHTS
// of shared/remote-relay-contract.mjs). Each right has a level, `ask` (the
// default) or `always`, stored in one app setting; and grants: "Allow for this
// session" on a right's card lets that conversation's agents use it from then
// on, stored as an unlock row of the conversation under `right:<id>`.
//
// A grant ends with its session: grants of archived or deleted conversations
// are dropped when read, a compaction moves them to the new conversation, and
// Settings → Relays → Agent sessions revokes them.
//
// The right is decided on the relay the calling agent runs on, like every
// other relay_tool approval: ensureRight() is the one gate. It asks on the
// calling turn with the card of requestApproval (caller context), whose
// source keeps agents from seeing or answering it.

import {
  AGENT_RIGHTS,
  AGENT_RIGHTS_IN_SETTINGS,
  AGENT_RIGHT_DEFAULT_LEVEL,
  AGENT_RIGHT_DESCRIPTIONS,
  AGENT_RIGHT_GRANT_PREFIX,
  AGENT_RIGHT_LEVELS,
  REMOTE_RELAY_ERROR_CODES,
  isAgentRight,
} from '../../shared/remote-relay-contract.mjs';

const TITLE_MAX = 120;
export const ONCE_TICKET_TTL_MS = 2 * 60_000;

/** The subject a once-ticket is kept under: a name as the group lookup compares it. */
export function onceTicketSubject(subject) {
  return toText(subject).replace(/\s+/g, ' ').toLowerCase();
}
const ABANDONED = Symbol('abandoned');
// As the caller context words it for a card its abandoned call withdraws.
const ABANDONED_TEXT = 'The tool call was abandoned before the user answered.';

/** `promise`, or ABANDONED as soon as `signal` aborts (the promise runs on). */
function untilAbandoned(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(ABANDONED);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABANDONED);
    signal.addEventListener('abort', onAbort, { once: true });
    const settle = (finish) => (value) => {
      signal.removeEventListener('abort', onAbort);
      finish(value);
    };
    promise.then(settle(resolve), settle(reject));
  });
}

function toText(value) {
  return String(value ?? '').trim();
}

function invalid(error) {
  return { ok: false, status: 400, error };
}

export function agentRightGrantKey(right) {
  return `${AGENT_RIGHT_GRANT_PREFIX}${right}`;
}

/**
 * `readLevels()` / `writeLevels(map)`: the stored `{ <right>: level }`.
 * `repository`: the remote-relay repository (the unlocks table); null when
 * its storage is unavailable, so nothing is granted for a session.
 * `describeConversation(id)`: `{ live, title }`, or null for none; a lookup
 * that throws keeps the grant. `requestApproval`: the caller context's card.
 * `onChange()`: called after a level or a grant changed.
 */
export function createAgentRightsService({
  readLevels = () => ({}),
  writeLevels = () => {},
  repository = null,
  describeConversation = () => ({ live: true, title: '' }),
  requestApproval = null,
  onChange = () => {},
  now = () => new Date(),
} = {}) {
  // Open cards by conversation and right: parallel calls wait on one, as
  // `{ result, ownerCallAbandoned }` (the asking call's own was abandoned).
  const openCards = new Map();
  // Once-tickets: the owner's "Allow once" for one subject (a group's name),
  // for a route of this relay the same call reaches next. Kept in memory
  // only (a restart drops them), by conversation + right + subject, until
  // consumed or ONCE_TICKET_TTL_MS passed. Only ask() makes them.
  const onceTickets = new Map();

  function storedLevels() {
    let raw;
    try {
      raw = readLevels();
    } catch {
      raw = null;
    }
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  function levelOf(right) {
    const level = storedLevels()[right];
    return isAgentRight(right) && AGENT_RIGHT_LEVELS.includes(level) ? level : AGENT_RIGHT_DEFAULT_LEVEL;
  }

  /** Owner paths only: Settings, or the owner's "Always allow" on a card. */
  function setLevel(right, level) {
    if (!isAgentRight(right) || !AGENT_RIGHT_LEVELS.includes(level)) return false;
    const levels = {};
    for (const id of AGENT_RIGHTS) {
      const current = levelOf(id);
      if (current !== AGENT_RIGHT_DEFAULT_LEVEL) levels[id] = current;
    }
    if ((levels[right] || AGENT_RIGHT_DEFAULT_LEVEL) === level) return false;
    if (level === AGENT_RIGHT_DEFAULT_LEVEL) delete levels[right];
    else levels[right] = level;
    writeLevels(levels);
    notify();
    return true;
  }

  function notify() {
    try { onChange(); } catch {}
  }

  function conversationState(conversationId) {
    try {
      const state = describeConversation(conversationId);
      return state && state.live !== false ? { live: true, title: toText(state.title) } : { live: false, title: '' };
    } catch {
      return { live: true, title: '' };
    }
  }

  /**
   * `[{ conversationId, title, right, since }]`, newest first: the grants of
   * live conversations (`rights`: which ids, all known ones by default). The
   * rows of archived or deleted conversations are deleted on the way (no
   * change event: like the loop guard's list, what is read is current).
   */
  function listGrants({ rights = AGENT_RIGHTS } = {}) {
    let rows = [];
    try {
      rows = repository?.listUnlocksByPrefix?.(AGENT_RIGHT_GRANT_PREFIX) || [];
    } catch {
      return [];
    }
    const states = new Map();
    const grants = [];
    for (const row of rows) {
      const right = row.key.slice(AGENT_RIGHT_GRANT_PREFIX.length);
      if (!states.has(row.conversationId)) states.set(row.conversationId, conversationState(row.conversationId));
      const state = states.get(row.conversationId);
      if (!state.live) {
        try { repository.deleteUnlock(row.conversationId, row.key); } catch {}
        continue;
      }
      if (!rights.includes(right)) continue;
      grants.push({ conversationId: row.conversationId, title: state.title.slice(0, TITLE_MAX), right, since: row.createdAt });
    }
    return grants;
  }

  function hasGrant(conversationId, right) {
    const id = toText(conversationId);
    if (!id || !isAgentRight(right)) return false;
    let granted = false;
    try {
      granted = repository?.hasUnlock?.(id, agentRightGrantKey(right)) === true;
    } catch {
      return false;
    }
    if (!granted) return false;
    if (conversationState(id).live) return true;
    // A grant ends with its session.
    try { repository.deleteUnlock(id, agentRightGrantKey(right)); } catch {}
    return false;
  }

  /** May this conversation's agent use the right now, without a card? */
  function isAllowed({ right, conversationId } = {}) {
    if (!isAgentRight(right)) return false;
    return levelOf(right) === 'always' || hasGrant(conversationId, right);
  }

  function recordGrant(conversationId, right, messageId) {
    try {
      if (repository?.recordUnlock?.(conversationId, agentRightGrantKey(right), messageId || null, now().toISOString())) notify();
    } catch {}
  }

  /** Revoke: the right asks in that conversation again. */
  function revokeGrant(conversationId, right) {
    if (!isAgentRight(right)) return false;
    let removed = false;
    try {
      removed = repository?.deleteUnlock?.(toText(conversationId), agentRightGrantKey(right)) === true;
    } catch {
      return false;
    }
    if (removed) notify();
    return removed;
  }

  /** A compaction: the new conversation keeps the grants, from the same moment. */
  function carryGrants(sourceId, targetId) {
    let moved = 0;
    try {
      moved = repository?.moveUnlocksByPrefix?.(toText(sourceId), toText(targetId), AGENT_RIGHT_GRANT_PREFIX) || 0;
    } catch {
      return 0;
    }
    if (moved) notify();
    return moved;
  }

  function refusal(right, decision) {
    const what = AGENT_RIGHT_DESCRIPTIONS[right];
    const noTurn = toText(decision?.code) === REMOTE_RELAY_ERROR_CODES.noTurn;
    const reason = toText(decision?.error);
    return {
      allowed: false,
      code: noTurn ? REMOTE_RELAY_ERROR_CODES.noTurn : REMOTE_RELAY_ERROR_CODES.agentRightRequired,
      error: reason
        ? `${reason} The agent may not ${what} without it.`
        : `The owner did not allow this agent to ${what}. Go on without it, or ask the user.`,
    };
  }

  function onceTicketKey(conversationId, right, subject) {
    return `${toText(conversationId)}\n${right}\n${onceTicketSubject(subject)}`;
  }

  function dropExpiredTickets(at) {
    for (const [key, expires] of onceTickets) if (expires <= at) onceTickets.delete(key);
  }

  /**
   * Uses up the ticket an "Allow once" left for this conversation, right and
   * subject: true once, false after (check and delete in one synchronous step).
   */
  function consumeOnceTicket({ conversationId, right, subject } = {}) {
    if (!isAgentRight(right) || !toText(conversationId) || !onceTicketSubject(subject)) return false;
    dropExpiredTickets(now().getTime());
    return onceTickets.delete(onceTicketKey(conversationId, right, subject));
  }

  /** Whether that ticket is there, without using it up (a route's checks come first). */
  function hasOnceTicket({ conversationId, right, subject } = {}) {
    if (!isAgentRight(right) || !toText(conversationId) || !onceTicketSubject(subject)) return false;
    dropExpiredTickets(now().getTime());
    return onceTickets.has(onceTicketKey(conversationId, right, subject));
  }

  async function ask({ right, conversationId, callerContext, relay, detail, signal, onceTicketFor }) {
    let decision;
    try {
      decision = typeof requestApproval === 'function'
        ? await requestApproval({ conversationId, callerContext, relay, action: 'agent_right', signal, agentRight: { right, detail: toText(detail) } })
        : { approved: false, error: 'No approval card can be shown on this relay.' };
    } catch (error) {
      decision = { approved: false, error: `The approval card could not be shown (${toText(error?.message) || 'error'}).` };
    }
    if (decision?.approved !== true) return refusal(right, decision);
    const scope = ['session', 'always'].includes(decision.scope) ? decision.scope : 'once';
    if (scope === 'session') recordGrant(conversationId, right, callerContext?.processingRowId);
    else if (scope === 'always') setLevel(right, 'always');
    else if (onceTicketSubject(onceTicketFor)) {
      const at = now().getTime();
      dropExpiredTickets(at);
      onceTickets.set(onceTicketKey(conversationId, right, onceTicketFor), at + ONCE_TICKET_TTL_MS);
    }
    return { allowed: true, asked: true, scope };
  }

  /**
   * The gate. Resolves `{ allowed:true, asked, scope }` (scope: 'always' for
   * the level, 'session' for a grant or that answer, 'once') or `{ allowed:
   * false, code, error }`: No, a timeout or a withdrawn card refuse with
   * AGENT_RIGHT_REQUIRED, no running turn to ask on with the no-turn code.
   * `relay` (`{ name, local }`) and `detail` (e.g. the group's name) are for
   * the card's text. A call whose `signal` aborts while it waits on another
   * call's card stops waiting; that card stays. `onceTicketFor` (a group's
   * bare name, never the card's text): the owner's "Allow once" also leaves
   * a once-ticket for it (consumeOnceTicket), for this relay's own route
   * the call reaches next.
   */
  async function ensureRight({ right, conversationId, callerContext = null, relay = null, detail = '', signal, onceTicketFor = '' } = {}) {
    if (!isAgentRight(right)) {
      return { allowed: false, code: REMOTE_RELAY_ERROR_CODES.invalidInput, error: `Unknown agent right "${toText(right).slice(0, 40)}".` };
    }
    const id = toText(conversationId);
    if (!id) return { allowed: false, code: REMOTE_RELAY_ERROR_CODES.invalidInput, error: 'An agent right needs the calling conversation.' };
    const key = `${id}\n${right}`;
    for (;;) {
      if (levelOf(right) === 'always') return { allowed: true, asked: false, scope: 'always' };
      if (hasGrant(id, right)) return { allowed: true, asked: false, scope: 'session' };
      const open = openCards.get(key);
      if (!open) break;
      // Another call's card is open. Its "Allow once" names only that call's
      // detail, so it covers this call only as "Allow for this session",
      // "Always allow" or a refusal; else this call goes round and asks.
      const shared = await untilAbandoned(open, signal);
      if (shared === ABANDONED) return refusal(right, { error: ABANDONED_TEXT });
      if (shared.ownerCallAbandoned) continue;
      const { result } = shared;
      if (!result.allowed) return result;
      if (result.scope !== 'once') return { allowed: true, asked: false, scope: result.scope };
    }
    // An abandoned call opens no card.
    if (signal?.aborted) return refusal(right, { error: ABANDONED_TEXT });
    // Never rejects: a level or grant that cannot be stored refuses, for this
    // call and every call waiting on it.
    const asking = ask({ right, conversationId: id, callerContext, relay, detail, signal, onceTicketFor })
      .catch((error) => refusal(right, { error: `The answer could not be stored (${toText(error?.message) || 'error'}).` }))
      .then((result) => ({ result, ownerCallAbandoned: !result.allowed && signal?.aborted === true }))
      .finally(() => {
        if (openCards.get(key) === asking) openCards.delete(key);
      });
    openCards.set(key, asking);
    return (await asking).result;
  }

  /** The `rights` of GET /api/settings/agent-sessions: the rights Settings lists. */
  function settingsPayload() {
    return {
      levels: Object.fromEntries(AGENT_RIGHTS_IN_SETTINGS.map((right) => [right, levelOf(right)])),
      grants: listGrants({ rights: AGENT_RIGHTS_IN_SETTINGS }),
    };
  }

  /**
   * Checks the `rights` of a POST: `{ levels?: { <right>: level }, revoke?:
   * [{ conversationId, right }] }`, rights from AGENT_RIGHTS_IN_SETTINGS only.
   * `{ ok:true }` or the 400 answer; nothing is written.
   */
  function validateSettingsPatch(input) {
    const shape = 'rights must be { levels?: { <right>: "ask" | "always" }, revoke?: [{ conversationId, right }] }';
    if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid(shape);
    if (Object.keys(input).some((field) => field !== 'levels' && field !== 'revoke')) return invalid(shape);
    const listed = (right) => typeof right === 'string' && AGENT_RIGHTS_IN_SETTINGS.includes(right);
    if (input.levels !== undefined) {
      const levels = input.levels;
      if (!levels || typeof levels !== 'object' || Array.isArray(levels)) return invalid(shape);
      for (const [right, level] of Object.entries(levels)) {
        if (!listed(right)) return invalid(`rights.levels: "${right.slice(0, 40)}" is not a right Settings can set (${AGENT_RIGHTS_IN_SETTINGS.join(', ')})`);
        if (!AGENT_RIGHT_LEVELS.includes(level)) return invalid(`rights.levels.${right} must be ${AGENT_RIGHT_LEVELS.map((value) => `"${value}"`).join(' or ')}`);
      }
    }
    if (input.revoke !== undefined) {
      if (!Array.isArray(input.revoke)) return invalid(shape);
      for (const entry of input.revoke) {
        if (!entry || typeof entry !== 'object' || typeof entry.conversationId !== 'string' || !entry.conversationId.trim()) return invalid(shape);
        if (!listed(entry.right)) return invalid(`rights.revoke: "${toText(entry.right).slice(0, 40)}" is not a right Settings can revoke (${AGENT_RIGHTS_IN_SETTINGS.join(', ')})`);
      }
    }
    return { ok: true };
  }

  /** Applies a patch validateSettingsPatch() passed; true when something changed. */
  function applySettingsPatch(input) {
    let changed = false;
    for (const [right, level] of Object.entries(input?.levels || {})) changed = setLevel(right, level) || changed;
    for (const entry of input?.revoke || []) changed = revokeGrant(entry.conversationId.trim(), entry.right) || changed;
    return changed;
  }

  return {
    levelOf,
    setLevel,
    isAllowed,
    hasGrant,
    ensureRight,
    consumeOnceTicket,
    hasOnceTicket,
    listGrants,
    revokeGrant,
    carryGrants,
    settingsPayload,
    validateSettingsPatch,
    applySettingsPatch,
  };
}
