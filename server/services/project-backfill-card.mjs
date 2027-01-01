'use strict';

// The owner's card for an agent's backfill (relay_tool update_project
// backfill): one Inbox item per project, on the relay that holds it, listing
// every slice with its commit. The person answers Confirm (the slices are
// booked) or Discard (the backfill is gone). Only this relay's Inbox shows
// it: a paired relay's Inbox does not.
//
// Every text is the agent's: it goes out as data, clipped to the service's
// limits, and the browser shows it as plain text. Confirm first runs the
// commit checks of a proposer on this relay, batched, in its checkout; a
// paired proposer's came with its call.

import { PROJECT_LIMITS, ProjectError } from './project-service.mjs';
import { PROJECT_ALREADY_DECIDED } from './project-owner-card.mjs';
import { proposedByText } from './project-repo-card.mjs';

export const BACKFILL_KIND = 'project_backfill';
// At most this many backfills in one Inbox.
export const BACKFILL_ITEMS_MAX = 100;
// The batched checks of one Confirm, at most: a slow checkout is no hang.
const CHECKS_TIMEOUT_MS = 60_000;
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
 * One Inbox item of a pending backfill (project-service inboxBackfills
 * shape). `session` is the proposing session as the Inbox shows sessions.
 */
export function backfillItem(entry, { session, self = '' } = {}) {
  const by = asObject(entry?.proposedBy);
  const projectName = clip(entry?.projectName, PROJECT_LIMITS.name);
  const projectKey = clip(entry?.projectKey, PROJECT_LIMITS.key);
  const slices = (Array.isArray(entry?.slices) ? entry.slices : []).map((value) => {
    const slice = asObject(value);
    return {
      milestone: clip(slice.milestone, PROJECT_LIMITS.key),
      key: clip(slice.key, PROJECT_LIMITS.key),
      title: clip(slice.title, PROJECT_LIMITS.title),
      state: slice.state === 'merged' ? 'merged' : 'implemented',
      commit: clip(slice.commit, SHORT_TEXT),
      branch: clip(slice.branch, PROJECT_LIMITS.branch) || null,
      note: clip(slice.note, PROJECT_LIMITS.note) || null,
    };
  });
  return {
    id: toText(entry?.backfillId),
    kind: BACKFILL_KIND,
    status: 'pending',
    session,
    question: `Book ${slices.length} shipped slice${slices.length === 1 ? '' : 's'} in ${projectName || projectKey}?`,
    projectId: toText(entry?.projectId),
    projectKey,
    projectName,
    version: Number.isInteger(entry?.version) ? entry.version : 1,
    slices,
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
export function createProjectBackfillCard({ parts, sessionOf = (id) => ({ id: toText(id), title: null }), logger = console } = {}) {
  function sessionFor(by, self) {
    if (toText(by.relayId) && toText(by.relayId) === self) return sessionOf(toText(by.conversationId));
    return { id: '', title: null, startedBy: 'agent', group: null };
  }

  /** The waiting backfills as Inbox items: this relay's own Inbox only. */
  function items({ forRemote = false } = {}) {
    if (forRemote) return [];
    let entries = [];
    let self = '';
    try {
      self = parts.selfRelayId();
      entries = parts.service().inboxBackfills({ limit: BACKFILL_ITEMS_MAX });
    } catch (error) {
      logger?.warn?.(`[projects] backfills unavailable: ${error?.code || error?.name || 'error'}`);
      return [];
    }
    return entries.map((entry) => backfillItem(entry, { session: sessionFor(asObject(entry.proposedBy), self), self }));
  }

  // This relay's checks of a Confirm, by slice index; a check that cannot run is pending.
  async function runChecks(service, projectId, backfillId) {
    const { conversationId, jobs } = service.backfillCheckJobs(projectId, backfillId);
    if (!jobs.length) return [];
    const signal = AbortSignal.timeout(CHECKS_TIMEOUT_MS);
    const checks = [];
    const verifier = parts.verifier();
    await Promise.all(jobs.map(async (job) => {
      try {
        checks[job.index] = await verifier.checkForVerify({ conversationId, repo: job.repo, targetBranch: job.targetBranch, commit: job.commit, signal });
      } catch (error) {
        logger?.warn?.(`[projects] a backfill commit check failed: ${error?.code || error?.name || 'error'}`);
      }
    }));
    return checks;
  }

  /**
   * The person's answer: `{ status, body }`. `decision` confirm or discard;
   * `version` the backfill's as the card showed it.
   */
  async function answer({ projectId, backfillId, decision, version } = {}) {
    let service;
    try {
      service = parts.service();
    } catch {
      return { status: 503, body: { error: 'Projects are not available on this relay right now.', code: 'PROJECT_UNAVAILABLE' } };
    }
    const input = { decision: toText(decision), ...(version == null ? {} : { version }) };
    let result;
    try {
      const checks = input.decision === 'confirm' ? await runChecks(service, toText(projectId), toText(backfillId)) : [];
      result = service.decideBackfill({ kind: 'person' }, toText(projectId), toText(backfillId), input, { checks });
    } catch (error) {
      if (error instanceof ProjectError) return { status: error.status, body: { error: error.message, code: error.code, details: error.details } };
      throw error;
    }
    if (result?.alreadyDecided) {
      return { status: 409, body: { error: 'This backfill was already answered; nothing changed.', code: PROJECT_ALREADY_DECIDED, alreadyDecided: true } };
    }
    return { status: 200, body: { ok: true, ...result } };
  }

  return { items, answer };
}
