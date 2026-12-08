'use strict';

// The owner's card for a repository line an agent proposed (relay_tool
// update_project with repo and branch). The newest proposal of a project
// waits as one Inbox item on the relay that holds the project, where its
// person answers Confirm (the line as proposed), Edit (the owner's line) or
// Dismiss. Only this relay's Inbox shows it: a paired relay's Inbox does not.
//
// The URL is the agent's: it goes out as data, without credentials, and the
// browser shows it as plain text, never as a link. Each answer carries the
// confirmed line the card was drawn with (`current`): a line changed since
// is a conflict, not an overwrite.

import { PROJECT_LIMITS, ProjectError, stripRepoUrl } from './project-service.mjs';
import { isValidBranchName } from './project-commit-check.mjs';
import { PROJECT_ALREADY_DECIDED } from './project-owner-card.mjs';

export const REPO_PROPOSAL_KIND = 'repo_proposal';
// At most this many proposals in one Inbox.
export const REPO_PROPOSAL_ITEMS_MAX = 100;
export const NO_REPO_PROPOSED = 'no repository proposed';
// The hint's git reads are short: a project write does not wait on a slow disk.
const HINT_TIMEOUT_MS = 3000;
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

// A line as the card shows it: { url, branch }, or null.
function lineOf(value) {
  const line = asObject(value);
  const url = clip(line.url, PROJECT_LIMITS.url);
  return url ? { url, branch: clip(line.branch, SHORT_TEXT) } : null;
}

/** Who proposed it, in words: the session here, else the agent's relay. */
export function proposedByText(by, session, self) {
  if (toText(by?.relayId) && toText(by.relayId) === self) return toText(session?.title) || 'an agent on this relay';
  const relayName = clip(toText(by?.relayName), SHORT_TEXT);
  return relayName ? `an agent on ${relayName}` : 'an agent on another relay';
}

/**
 * One Inbox item of a waiting proposal (project-service inboxRepoProposals
 * shape). `session` is the proposing session as the Inbox shows sessions.
 */
export function repoProposalItem(entry, { session, self = '' } = {}) {
  const by = asObject(entry?.proposedBy);
  const projectName = clip(entry?.projectName, PROJECT_LIMITS.name);
  const projectKey = clip(entry?.projectKey, PROJECT_LIMITS.key);
  return {
    id: toText(entry?.proposalId),
    kind: REPO_PROPOSAL_KIND,
    status: 'pending',
    session,
    question: `Use this repository for ${projectName || projectKey}?`,
    projectId: toText(entry?.projectId),
    projectKey,
    projectName,
    url: clip(entry?.url, PROJECT_LIMITS.url),
    branch: clip(entry?.branch, SHORT_TEXT),
    current: lineOf(entry?.current),
    proposedBy: {
      relayId: toText(by.relayId) || null,
      relayName: clip(by.relayName, SHORT_TEXT) || null,
      conversationId: toText(by.conversationId) || null,
    },
    proposedByText: proposedByText(by, session, self),
    createdAt: entry?.proposedAt || null,
  };
}

/**
 * `parts` from createProjectParts. `sessionOf(conversationId)` is the Inbox's
 * session of a conversation here.
 */
export function createProjectRepoCard({ parts, sessionOf = (id) => ({ id: toText(id), title: null }), logger = console } = {}) {
  // An agent of another relay proposed it: its session is not here.
  function sessionFor(by, self) {
    if (toText(by.relayId) && toText(by.relayId) === self) return sessionOf(toText(by.conversationId));
    return { id: '', title: null, startedBy: 'agent', group: null };
  }

  /** The waiting proposals as Inbox items: this relay's own Inbox only. */
  function items({ forRemote = false } = {}) {
    if (forRemote) return [];
    let entries = [];
    let self = '';
    try {
      self = parts.selfRelayId();
      entries = parts.service().inboxRepoProposals({ limit: REPO_PROPOSAL_ITEMS_MAX });
    } catch (error) {
      logger?.warn?.(`[projects] repository proposals unavailable: ${error?.code || error?.name || 'error'}`);
      return [];
    }
    return entries.map((entry) => repoProposalItem(entry, { session: sessionFor(asObject(entry.proposedBy), self), self }));
  }

  /**
   * The person's answer: `{ status, body }`. `decision` confirm, edit (with
   * `url` and `branch`, the owner's line) or dismiss; `current` is the
   * confirmed line the card showed (null for none).
   */
  function answer({ projectId, proposalId, decision, url, branch, current } = {}) {
    let service;
    try {
      service = parts.service();
    } catch {
      return { status: 503, body: { error: 'Projects are not available on this relay right now.', code: 'PROJECT_UNAVAILABLE' } };
    }
    const input = {
      decision: toText(decision),
      url: typeof url === 'string' ? url : '',
      branch: typeof branch === 'string' ? branch : '',
      current: current === undefined ? null : current,
    };
    let result;
    try {
      result = service.decideRepoProposal({ kind: 'person' }, toText(projectId), toText(proposalId), input);
    } catch (error) {
      if (error instanceof ProjectError) return { status: error.status, body: { error: error.message, code: error.code, details: error.details } };
      throw error;
    }
    if (result?.alreadyDecided) {
      return { status: 409, body: { error: 'This repository proposal was already decided; nothing changed.', code: PROJECT_ALREADY_DECIDED, alreadyDecided: true } };
    }
    return { status: 200, body: { ok: true, ...result } };
  }

  return { items, answer };
}

/**
 * The hint for a project `conversationId`'s agent created: its session's
 * checkout on this relay (none for a cloud session). `parts` from
 * createProjectParts. Never throws.
 */
export async function repoHintFor(parts, conversationId) {
  let verifier = null;
  try {
    verifier = parts?.verifier?.() || null;
  } catch {}
  let cwd = '';
  try {
    cwd = verifier?.checkoutOf?.(conversationId) || '';
  } catch {}
  return repoProposalHint({ cwd, readRepoLine: verifier?.readRepoLine });
}

/**
 * What a new project's answer carries when its creator proposed no
 * repository: the warning, and from a git checkout at `cwd` its origin
 * without credentials and its current branch to propose. `readRepoLine(cwd,
 * { timeoutMs, signal })` is the commit checker's read-only git; `timeoutMs`
 * (default 3 s) bounds it as a whole. Never throws.
 */
export async function repoProposalHint({ cwd, readRepoLine, timeoutMs = HINT_TIMEOUT_MS } = {}) {
  const hint = { warning: NO_REPO_PROPOSED };
  if (typeof cwd !== 'string' || !cwd || typeof readRepoLine !== 'function') return hint;
  let read;
  try {
    // The signal bounds the whole read, the wait for a free git slot included.
    read = await readRepoLine(cwd, { timeoutMs, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return hint;
  }
  if (!read?.url) return hint;
  let url;
  try {
    url = stripRepoUrl(read.url);
  } catch {
    return hint;
  }
  const how = 'call update_project again with repo and branch (no create) so the owner can confirm it';
  if (!read.branch || !isValidBranchName(read.branch)) {
    return { ...hint, suggestedRepo: { url }, note: `The checkout's origin is ${url}; its HEAD is detached, so pick the branch, then ${how}.` };
  }
  return {
    ...hint,
    suggestedRepo: { url, branch: read.branch },
    note: `The checkout's origin is ${url} on branch ${read.branch}: if that is this project's repository, ${how}.`,
  };
}
