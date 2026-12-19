'use strict';

// The owner's card for a standing rule an agent proposed (relay_tool
// propose_rule). Each proposal waits as one Inbox item on the relay that
// holds the project, where its person answers Add (the text as proposed),
// Edit and add (the owner's text) or Dismiss. Only this relay's Inbox shows
// it: a paired relay's Inbox does not.
//
// The proposed text is the agent's: it goes out as data, cleaned and clipped
// to the service's limit, and the browser shows it as plain text.

import { PROJECT_LIMITS, ProjectError, cleanRuleText } from './project-service.mjs';
import { PROJECT_ALREADY_DECIDED, refusalBody } from './project-owner-card.mjs';

export const RULE_PROPOSAL_KIND = 'rule_proposal';
// At most this many proposals in one Inbox.
export const RULE_PROPOSAL_ITEMS_MAX = 100;
const SHORT_TEXT = 200;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function clip(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function toText(value) {
  return String(value ?? '').trim();
}

/**
 * One Inbox item of a waiting proposal (project-service inboxRuleProposals
 * shape). `session` is the proposing session as the Inbox shows sessions.
 */
export function ruleProposalItem(entry, { session } = {}) {
  const by = asObject(entry?.proposedBy);
  const projectName = clip(entry?.projectName, PROJECT_LIMITS.name);
  const projectKey = clip(entry?.projectKey, PROJECT_LIMITS.key);
  return {
    id: toText(entry?.proposalId),
    kind: RULE_PROPOSAL_KIND,
    status: 'pending',
    session,
    question: `Add a standing rule to ${projectName || projectKey}?`,
    projectId: toText(entry?.projectId),
    projectKey,
    projectName,
    text: cleanRuleText(entry?.text).slice(0, PROJECT_LIMITS.ruleProposal),
    proposedBy: {
      relayId: toText(by.relayId) || null,
      relayName: clip(by.relayName, SHORT_TEXT) || null,
      conversationId: toText(by.conversationId) || null,
    },
    createdAt: entry?.proposedAt || null,
  };
}

/**
 * `parts` from createProjectParts. `sessionOf(conversationId)` is the Inbox's
 * session of a conversation here.
 */
export function createProjectRuleCard({ parts, sessionOf = (id) => ({ id: toText(id), title: null }), logger = console } = {}) {
  // An agent of another relay proposed it: its session is not here.
  function sessionFor(by, self) {
    if (toText(by.relayId) && toText(by.relayId) === self) return sessionOf(toText(by.conversationId));
    return { id: '', title: toText(by.relayName) || null, startedBy: 'agent', group: null };
  }

  /** The waiting proposals as Inbox items: this relay's own Inbox only. */
  function items({ forRemote = false } = {}) {
    if (forRemote) return [];
    let entries = [];
    let self = '';
    try {
      self = parts.selfRelayId();
      entries = parts.service().inboxRuleProposals({ limit: RULE_PROPOSAL_ITEMS_MAX });
    } catch (error) {
      logger?.warn?.(`[projects] rule proposals unavailable: ${error?.code || error?.name || 'error'}`);
      return [];
    }
    return entries.map((entry) => ruleProposalItem(entry, { session: sessionFor(asObject(entry.proposedBy), self) }));
  }

  /**
   * The person's answer: `{ status, body }`. `decision` add, edit (with
   * `text`, the owner's rule) or dismiss.
   */
  function answer(input = {}) {
    try {
      return decide({ kind: 'person' }, input);
    } catch (error) {
      if (error instanceof ProjectError) return { status: error.status, body: refusalBody(error) };
      throw error;
    }
  }

  /**
   * The answer as `actor` (the person; from a paired relay's page too):
   * `{ status, body }`; a refusal of the service's is thrown (a
   * ProjectError). It tells nobody.
   */
  function decide(actor, { projectId, proposalId, decision, text } = {}) {
    let service;
    try {
      service = parts.service();
    } catch {
      return { status: 503, body: { error: 'Projects are not available on this relay right now.', code: 'PROJECT_UNAVAILABLE' } };
    }
    const result = service.decideRuleProposal(actor, toText(projectId), toText(proposalId), { decision: toText(decision), text: typeof text === 'string' ? text : '' });
    if (result?.alreadyDecided) {
      return { status: 409, body: { error: 'This rule proposal was already decided; nothing changed.', code: PROJECT_ALREADY_DECIDED, alreadyDecided: true } };
    }
    return { status: 200, body: { ok: true, ...result } };
  }

  return { items, answer, decide };
}
