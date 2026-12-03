'use strict';

// Session groups for the relay_tool: the target's group list (relay_info),
// the group a create_session or update_session names, and the `groups`
// right an agent needs to make one.
//
// A name that is not a group on the target is made when the owner allows it
// (agentRights.ensureRight, decided here, on the calling agent's relay). A
// paired target hears that through the body flag GROUP_CREATE_ALLOWED_FIELD,
// which it takes only from a paired relay's key. This relay as the target
// asks the rights service itself: the level, a session grant, or the
// once-ticket the owner's "Allow once" left for that very name.

import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_GROUP_LIMITS,
  formatSessionGroupList,
  resolveSessionGroupReference,
} from '../../shared/remote-relay-contract.mjs';
import { AUTH_ERROR_CODES } from '../../shared/relay-route-policy.mjs';
import { GROUP_NAME_MAX } from '../repositories/conversation-group-repository.mjs';
import { clipLine, isPlainObject, nonNegativeInt, toText } from './remote-relay-info.mjs';
import { agentConversationOf, principalOf } from './relay-principal.mjs';

// The target's read-only group list: id, name and member count only.
export const GROUPS_PATH = '/api/conversation-groups';
// The target's bootstrap refuses a group with these codes.
export const BOOTSTRAP_GROUP_CODES = Object.freeze({
  notFound: 'SESSION_GROUP_NOT_FOUND',
  ambiguous: 'SESSION_GROUP_AMBIGUOUS',
  unavailable: 'SESSION_GROUPS_UNAVAILABLE',
  invalid: 'SESSION_GROUP_INVALID',
});
// The body field (bootstrap, session settings) by which a calling relay says
// its owner allowed the group the call makes. Read from a paired relay's key
// only; the dispatcher sets it, never an agent's arguments.
export const GROUP_CREATE_ALLOWED_FIELD = 'groupCreateAllowed';
// An id names a group that is there or none: never one to make.
const GROUP_ID_PATTERN = /^grp_/i;

/** The name a group the agent makes gets: its words, trimmed, spaces collapsed as the owner's path does. */
export function newGroupName(value) {
  return toText(value).replace(/\s+/g, ' ');
}

/**
 * This relay as the target: may the caller of the bootstrap or settings
 * route make the group `name` it names? 'allowed'; 'ticket' (allowed by the
 * once-ticket an "Allow once" left for that name: the route uses it up with
 * useGroupTicket only once all its other checks passed, so a refusal on the
 * way leaves it); 'refused' (an agent token of this relay without the right:
 * answer agentGroupRefusal); 'older' (a caller that did not state its owner's
 * leave, an older OAR: today's answer, no group made). A paired relay's key
 * counts with GROUP_CREATE_ALLOWED_FIELD only; an agent token never by a body
 * field, only by the level, its own conversation's grant, or that ticket.
 */
export function agentGroupCreateDecision(req, body, agentRights, name) {
  const principal = principalOf(req);
  if (principal?.kind === 'peer') return body?.[GROUP_CREATE_ALLOWED_FIELD] === true ? 'allowed' : 'older';
  if (principal?.kind !== 'agent') return 'older';
  const conversationId = agentConversationOf(req);
  if (!agentRights || !conversationId) return 'refused';
  if (agentRights.isAllowed({ right: 'groups', conversationId })) return 'allowed';
  return agentRights.hasOnceTicket({ conversationId, right: 'groups', subject: name }) ? 'ticket' : 'refused';
}

/**
 * Uses up the ticket a 'ticket' decision saw, right before the group is
 * made: false when it is gone by then (a call beside this one took it), and
 * the route refuses with agentGroupRefusal, making nothing.
 */
export function useGroupTicket(req, agentRights, name) {
  const conversationId = agentConversationOf(req);
  return !!agentRights?.consumeOnceTicket?.({ conversationId, right: 'groups', subject: name });
}

/** The 403 body for 'refused'; `outcome` ends it ("Nothing was changed."). */
export function agentGroupRefusal(name, outcome = '') {
  const asked = clipLine(name, 80).replace(/"/g, "'");
  return {
    ok: false,
    code: REMOTE_RELAY_ERROR_CODES.agentRightRequired,
    error: `The owner has not allowed this agent to make session groups: there is no group "${asked}" here. Name an existing group, or ask for it through relay_tool, which asks the owner. ${outcome}`.trimEnd(),
  };
}

/**
 * `call(ctx, method, path)`: the dispatcher's request to a relay.
 * `agentRights()`: the rights service (ensureRight). `refuse(status, code,
 * message, extra)`: the dispatcher's refusal (a DispatchFailure).
 */
export function createRemoteRelayGroupGate({ call, agentRights = () => null, refuse, isRemoteRelayError }) {
  function groupWhere(ctx) {
    return ctx.relay.local ? 'this relay' : `relay "${ctx.relay.name}"`;
  }

  /** A text that starts with groupWhere(), as the start of a sentence. */
  function sentence(text) {
    return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  }

  function mapGroupList(response) {
    return (Array.isArray(response?.groups) ? response.groups : [])
      .filter(isPlainObject)
      .map((group) => ({ id: toText(group.id), name: clipLine(group.name, 80) || 'Group', memberCount: nonNegativeInt(group.memberCount) }))
      .filter((group) => group.id);
  }

  /**
   * Why the target's group list could not be read: `{ status, code, text }`.
   * A relay without the list (404) predates groups on create_session.
   */
  function groupListProblem(ctx, error) {
    const C = REMOTE_RELAY_ERROR_CODES;
    const where = groupWhere(ctx);
    const code = toText(error?.code);
    const status = Number(error?.status) || 0;
    if (code === C.notFound || status === 404) {
      return { status: 400, code: C.unsupported, text: `The target relay doesn't support groups on create_session yet: ${where} runs an older OAR (its group list answered 404).` };
    }
    if (code === C.unauthorized || status === 401) {
      return { status: 502, code: C.unauthorized, text: `${where} rejected this relay's token when asked for its session groups (401).` };
    }
    if (status === 403 || code === C.inboundDisabled) {
      return { status: 403, code: code || `${C.httpPrefix}403`, text: `${where} refused to list its session groups (403).` };
    }
    if (status === 503 && toText(error?.remoteBody?.error).includes('Session groups are not available')) {
      return { status: 400, code: C.unsupported, text: `Session groups are not available on ${where} (its storage for them is missing).` };
    }
    if (code === C.offline) {
      const detail = toText(error?.detail) || 'no answer';
      return { status: 502, code: C.offline, text: `${where} did not answer when asked for its session groups (${detail}).` };
    }
    if (status >= 500) {
      return { status: 502, code: code || `${C.httpPrefix}${status}`, text: `${where} failed to list its session groups (HTTP ${status}).` };
    }
    return { status: 502, code: code || `${C.httpPrefix}502`, text: `${where} could not list its session groups (${toText(error?.message) || 'unexpected answer'}).` };
  }

  /**
   * The refusal for a group id the target does not have, or a name it has
   * several of. `total` is how many there are when `groups` came capped (the
   * target's own refusal).
   */
  function unknownGroupFailure(ctx, requested, found, groups, total = null) {
    const where = groupWhere(ctx);
    const asked = clipLine(requested, 80).replace(/"/g, "'");
    const ambiguous = found.status === 'ambiguous';
    const listed = ambiguous ? found.matches : groups;
    const max = REMOTE_RELAY_GROUP_LIMITS.refusalMax;
    const count = Number.isInteger(total) && total > listed.length ? total : listed.length;
    const names = formatSessionGroupList(listed, max, count);
    let text;
    if (ambiguous) text = `"${asked}" names several session groups on ${where}: ${names}. Pass the id.`;
    else if (groups.length) text = sentence(`${where} has no session group "${asked}". Groups there: ${names}.`);
    else text = sentence(`${where} has no session groups.`);
    return refuse(400, REMOTE_RELAY_ERROR_CODES.unknownGroup, `${text} No session was created.`, {
      group: requested,
      groups: listed.slice(0, max).map((group) => ({ id: group.id, name: group.name })),
      ...(count > max ? { groupsTotal: count } : {}),
      note: ambiguous
        ? 'Pass the id of the one you mean (relay_info with verbose true lists them all).'
        : 'An id names a group that is there; pass a name to make a new group (the owner is asked), or leave group out.',
    });
  }

  /**
   * The group a create_session names, looked up on the target before anyone
   * is asked: `{ id, name }` for a group there, `{ id: '', name, create: true }`
   * for a name that is none (made once the owner allows it). Any failure to
   * read the target's groups refuses the call (a DispatchFailure), as an
   * ambiguous name or an unknown id does.
   */
  async function settleRequestedGroup(ctx, requested) {
    let response;
    try {
      response = await call(ctx, 'GET', GROUPS_PATH);
    } catch (error) {
      if (!isRemoteRelayError(error)) throw error;
      const problem = groupListProblem(ctx, error);
      throw refuse(problem.status, problem.code, `${sentence(problem.text)} No session was created.`, {
        group: requested,
        note: 'Leave group out (the owner can group the session by hand), or try again once that relay lists its groups.',
      });
    }
    const groups = mapGroupList(response);
    const found = resolveSessionGroupReference(groups, requested);
    if (found.status === 'found') return { id: found.group.id, name: found.group.name };
    if (found.status === 'unknown' && !GROUP_ID_PATTERN.test(toText(requested))) {
      const name = newGroupName(requested);
      if (name.length > GROUP_NAME_MAX) throw refuse(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `A group name has at most ${GROUP_NAME_MAX} characters. No session was created.`, { group: requested });
      return { id: '', name, create: true };
    }
    throw unknownGroupFailure(ctx, requested, found, groups);
  }

  /**
   * The `groups` right for a group the call makes (`name`; none: nothing to
   * decide), asked right before the call goes out. Throws the refusal (a
   * DispatchFailure: nothing created or changed). Resolves true when the
   * call carries GROUP_CREATE_ALLOWED_FIELD (a paired target), else false:
   * this relay's own route asks the rights service itself, and an "Allow
   * once" leaves it a once-ticket for that name.
   */
  async function gateNewGroup(ctx, name, action) {
    const group = newGroupName(name);
    if (!group) return false;
    const rights = agentRights();
    const decision = rights
      ? await rights.ensureRight({
        right: 'groups',
        conversationId: ctx.conversationId,
        callerContext: ctx.caller,
        relay: { name: ctx.relay.name, ...(ctx.relay.local ? { local: true } : {}) },
        detail: `the new group "${clipLine(group, 80)}"`,
        signal: ctx.signal,
        ...(ctx.relay.local ? { onceTicketFor: group } : {}),
      })
      : { allowed: false, code: REMOTE_RELAY_ERROR_CODES.agentRightRequired, error: 'Agent rights are not available on this relay.' };
    if (decision.allowed) return !ctx.relay.local;
    const outcome = action === 'create_session' ? 'No session was created.' : 'Nothing was changed.';
    throw refuse(403, decision.code || REMOTE_RELAY_ERROR_CODES.agentRightRequired, `${toText(decision.error)} ${outcome}`.trim(), {
      group: name,
      note: `Name an existing group on ${groupWhere(ctx)} (relay_info lists them), leave group out, or ask the user to allow it.`,
    });
  }

  /**
   * An update_session's check answered by a target that refuses agents a
   * group it lacks (an older OAR: only the owner made groups there), as the
   * agent reads it; else null.
   */
  function olderGroupTargetFailure(ctx, error, requested) {
    if (!toText(requested) || toText(error?.code) !== AUTH_ERROR_CODES.personRequired) return null;
    return refuse(400, REMOTE_RELAY_ERROR_CODES.unsupported,
      `${sentence(groupWhere(ctx))} runs an older OAR and makes no groups for agents: it has no group "${clipLine(requested, 80)}". Nothing was changed.`,
      { group: requested, note: 'Name an existing group there (relay_info lists them), or ask the user to make it.' });
  }

  /** A bootstrap refusal of the group (it vanished after the lookup), as the agent reads it; else null. */
  function bootstrapGroupFailure(ctx, error, requested) {
    if (!requested || !isRemoteRelayError(error)) return null;
    const body = isPlainObject(error.remoteBody) ? error.remoteBody : null;
    const remoteCode = toText(body?.code);
    if (remoteCode === BOOTSTRAP_GROUP_CODES.notFound || remoteCode === BOOTSTRAP_GROUP_CODES.ambiguous) {
      const groups = mapGroupList(body);
      const found = remoteCode === BOOTSTRAP_GROUP_CODES.ambiguous ? { status: 'ambiguous', matches: groups } : { status: 'unknown' };
      const total = Number.isInteger(body?.groupsTotal) ? body.groupsTotal : null;
      return unknownGroupFailure(ctx, requested, found, groups, total);
    }
    if (remoteCode === BOOTSTRAP_GROUP_CODES.unavailable) {
      return refuse(400, REMOTE_RELAY_ERROR_CODES.unsupported,
        `Session groups are not available on ${groupWhere(ctx)} (its storage for them is missing). No session was created.`, { group: requested });
    }
    if (remoteCode === BOOTSTRAP_GROUP_CODES.invalid) {
      return refuse(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `${toText(body?.error) || 'group is not valid'}. No session was created.`, { group: requested });
    }
    if (remoteCode === REMOTE_RELAY_ERROR_CODES.agentRightRequired) {
      return refuse(403, remoteCode, toText(body?.error) || `${sentence(groupWhere(ctx))} refused to make the group. No session was created.`, { group: requested });
    }
    return null;
  }

  /** The `group` of a bootstrap answer in list_sessions' shape, or null. */
  function bootstrapGroupField(value) {
    if (!isPlainObject(value) || !toText(value.id)) return null;
    return { id: toText(value.id), name: toText(value.name) || null, role: toText(value.role) === 'head' ? 'head' : 'member' };
  }

  /**
   * The warning of a create_session whose session did not land in the group
   * it named (`settled`: what settleRequestedGroup found), or null.
   * `reported`: the target answered the key; `group`: where it put it;
   * `groupNote`: the note of a target that makes no groups for agents (an
   * older OAR). Without that note a group not made or joined failed there.
   */
  function createGroupWarning(ctx, requested, settled, reported, group, groupNote) {
    if (!requested) return null;
    const asked = clipLine(requested, 80);
    if (!reported) {
      return `The session was created WITHOUT a group: ${groupWhere(ctx)} ignored group "${asked}" (its OAR is older and does not take group on create_session). Tell the user; the owner can move the session into the group by hand.`;
    }
    if (!group && settled?.create && toText(groupNote)) {
      return `The session was created in no group: ${groupWhere(ctx)} runs an older OAR and makes no groups for agents, so group "${asked}" was not made. Tell the user; the owner can make the group and move the session into it.`;
    }
    if (!group) {
      return `The session was created in no group: group "${asked}" could not be ${settled?.create ? 'made' : 'joined'} on ${groupWhere(ctx)}. Tell the user; the owner can move the session into a group by hand.`;
    }
    if (settled?.id && group.id !== settled.id) {
      return `The session was created, but not in group "${asked}": ${groupWhere(ctx)} put it in "${group.name || group.id}" (${group.id}). Tell the user.`;
    }
    return null;
  }

  /** relay_info's `groups` (latest activity first, capped), or a note why there are none. */
  async function relayGroups(ctx) {
    try {
      const groups = mapGroupList(await call(ctx, 'GET', GROUPS_PATH));
      const max = REMOTE_RELAY_GROUP_LIMITS.listMax;
      return {
        groups: groups.slice(0, max),
        ...(groups.length > max ? { groupsTotal: groups.length } : {}),
      };
    } catch (error) {
      if (!isRemoteRelayError(error)) throw error;
      return { groups: null, groupsNote: `${sentence(groupListProblem(ctx, error).text)} create_session cannot take group there.` };
    }
  }

  return {
    groupWhere,
    sentence,
    mapGroupList,
    settleRequestedGroup,
    gateNewGroup,
    olderGroupTargetFailure,
    bootstrapGroupFailure,
    bootstrapGroupField,
    createGroupWarning,
    relayGroups,
  };
}
