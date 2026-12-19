'use strict';

// The owner's card for "owner verifies" slices. An agent's `verified` on
// such a slice leaves a pending verification; it waits as one Inbox item on
// the relay that holds the project, where its person answers Verify or
// Reject. A paired relay's Inbox shows it read-only, to open there.
//
// Every text of the evidence is the agent's: it goes out as data, clipped to
// the service's limits, and the browser shows it as plain text.

import { PROJECT_LIMITS, ProjectError } from './project-service.mjs';
import { PROJECT_VERIFICATION_NOTE_CHARS } from '../../shared/relay-events.mjs';

export const OWNER_VERIFY_KIND = 'owner_verify';
// An answer to a verification that is no longer pending: nothing changed.
export const PROJECT_ALREADY_DECIDED = 'PROJECT_ALREADY_DECIDED';
// Short evidence fields (a commit, the check's result and reason).
const SHORT_TEXT = 200;
// At most this many verifications in one Inbox.
export const OWNER_VERIFY_ITEMS_MAX = 100;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function clip(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function toText(value) {
  return String(value ?? '').trim();
}

/** The agent's evidence as the card shows it: note, commit, and the commit check. */
function evidenceOf(value) {
  const evidence = asObject(value);
  const check = asObject(evidence.check);
  const result = clip(check.result, SHORT_TEXT);
  return {
    note: clip(evidence.note, PROJECT_LIMITS.checkNote),
    commit: clip(evidence.commit, SHORT_TEXT) || null,
    check: result
      ? { result, ...(clip(check.reason, SHORT_TEXT) ? { reason: clip(check.reason, SHORT_TEXT) } : {}), ...(clip(check.ref, SHORT_TEXT) ? { ref: clip(check.ref, SHORT_TEXT) } : {}) }
      : null,
  };
}

/**
 * One Inbox item of a pending verification (project-service
 * inboxVerifications shape). `session` is the asking session as the Inbox
 * shows sessions. `forRemote`: what a paired relay's Inbox shows, to open
 * here: what it is about, never the evidence or anything that answers it.
 * `question` names it for an Inbox that does not know the kind.
 */
export function ownerVerifyItem(entry, { session, forRemote = false } = {}) {
  const requested = asObject(entry?.requestedBy);
  const sliceKey = clip(entry?.sliceKey, PROJECT_LIMITS.key);
  const sliceTitle = clip(entry?.sliceTitle, PROJECT_LIMITS.title);
  const base = {
    id: toText(entry?.verificationId),
    kind: OWNER_VERIFY_KIND,
    status: 'pending',
    session,
    question: `Verify ${sliceKey}${sliceTitle ? ` · ${sliceTitle}` : ''}`,
    projectKey: clip(entry?.projectKey, PROJECT_LIMITS.key),
    projectName: clip(entry?.projectName, PROJECT_LIMITS.name),
    sliceKey,
    sliceTitle,
    requestedBy: { relayName: clip(requested.relayName, SHORT_TEXT) || null },
    createdAt: entry?.createdAt || null,
  };
  if (forRemote) return base;
  return {
    ...base,
    projectId: toText(entry?.projectId),
    sliceId: toText(entry?.sliceId),
    version: Number.isInteger(entry?.sliceVersion) ? entry.sliceVersion : null,
    evidence: evidenceOf(entry?.evidence),
    requestedBy: {
      ...base.requestedBy,
      relayId: toText(requested.relayId) || null,
      conversationId: toText(requested.conversationId) || null,
    },
  };
}

/** A card answer's refusal body (no `ok` field, as the card routes answer). */
export function refusalBody(error) {
  return { error: error.message, code: error.code, details: error.details };
}

/**
 * `parts` from createProjectParts. `sessionOf(conversationId)` is the Inbox's
 * session of a conversation here; `relayName()` this relay's name.
 */
export function createProjectOwnerCard({ parts, relayEvents = () => null, sessionOf = (id) => ({ id: toText(id), title: null }), relayName = () => '', logger = console } = {}) {
  // An agent of another relay asked: its session is not here.
  function sessionFor(requested, self) {
    const relayId = toText(requested.relayId);
    if (relayId && relayId === self) return sessionOf(toText(requested.conversationId));
    return { id: '', title: toText(requested.relayName) || null, startedBy: 'agent', group: null };
  }

  /** The pending verifications as Inbox items; none when projects are not ready. */
  function items({ forRemote = false } = {}) {
    let entries = [];
    let self = '';
    try {
      self = parts.selfRelayId();
      entries = parts.service().inboxVerifications({ limit: OWNER_VERIFY_ITEMS_MAX });
    } catch {
      return [];
    }
    return entries.map((entry) => ownerVerifyItem(entry, {
      forRemote,
      session: forRemote ? { id: '', title: null, startedBy: 'agent', group: null } : sessionFor(asObject(entry.requestedBy), self),
    }));
  }

  // The session that asked, when it is on this relay: told the decision,
  // with the owner's note clipped as the event line shows it.
  function tell(answer, requested, ownerNote, self) {
    if (toText(requested.relayId) !== self || !toText(requested.conversationId)) return;
    try {
      relayEvents()?.recordProjectVerification?.({
        conversationId: toText(requested.conversationId),
        verificationId: answer.verificationId,
        relay: { id: self, name: toText(relayName()) || null },
        detail: {
          verificationId: answer.verificationId,
          decision: answer.decision,
          sliceId: answer.sliceId,
          sliceKey: answer.sliceKey,
          projectId: answer.projectId,
          projectKey: answer.projectKey,
          state: answer.state,
          version: answer.version,
          ownerNote: clip(ownerNote, PROJECT_VERIFICATION_NOTE_CHARS),
        },
      });
    } catch (error) {
      logger?.warn?.(`[projects] verification event failed: ${error?.code || error?.name || 'error'}`);
    }
  }

  /**
   * The person's answer: `{ status, body }`. `decision` verify or reject,
   * `note` (reject needs one), `version` the slice version the card showed.
   */
  function answer(input = {}) {
    let out;
    try {
      out = decide({ kind: 'person' }, input);
    } catch (error) {
      if (error instanceof ProjectError) return { status: error.status, body: refusalBody(error) };
      throw error;
    }
    out.after?.();
    return { status: out.status, body: out.body };
  }

  /**
   * The answer as `actor` (the person; from a paired relay's page too),
   * telling nobody yet: { status, body, after? }. `after()` tells the asking
   * session once the decision committed (project-owner-ops.mjs). A refusal
   * of the service's is thrown (a ProjectError; `refusalBody` is its body).
   */
  function decide(actor, { projectId, verificationId, decision, note, version } = {}) {
    let service;
    let self;
    try {
      self = parts.selfRelayId();
      service = parts.service();
    } catch {
      return { status: 503, body: { error: 'Projects are not available on this relay right now.', code: 'PROJECT_UNAVAILABLE' } };
    }
    if (!Number.isInteger(version)) {
      return { status: 400, body: { error: 'version must be the slice version the card shows.', code: 'PROJECT_INVALID', details: { field: 'version' } } };
    }
    const result = service.decideVerification(actor, toText(projectId), toText(verificationId), { decision, note: typeof note === 'string' ? note : '' }, { version });
    if (result?.alreadyDecided) {
      return {
        status: 409,
        body: { error: 'This verification was already decided or withdrawn; nothing changed.', code: PROJECT_ALREADY_DECIDED, alreadyDecided: true, verification: result.verification },
      };
    }
    const { requestedBy, ...answered } = result;
    return {
      status: 200,
      body: { ok: true, ...answered },
      after: () => tell(answered, asObject(requestedBy), typeof note === 'string' ? note.trim() : '', self),
    };
  }

  return { items, answer, decide };
}
