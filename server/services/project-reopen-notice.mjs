'use strict';

// The owner's Reopen of a verified slice tells the sessions that worked on
// it: the one that implemented it, and the one that booked it verified (on
// an "owner verifies" slice, the one that asked the owner). Each gets one
// urgent relay event `project_reopened` with the slice, its new state and
// the owner's note clipped, followed along its compactions; none when it is
// archived or gone. A person's or an import session's record names nobody
// to tell, and an agent's own moves tell nobody.
//
// - This relay's sessions are told at once (relay-event-service.mjs
//   recordProjectReopened).
// - A paired relay's sessions are told through the pairing: the peer path
//   `project_reopened`, all at once with REOPEN_NOTICE_TIMEOUT_MS each,
//   after the reopen is written and never holding its answer (they show
//   there as `pending`; how they ended goes to the log). That relay takes a
//   notice only for a session whose chain carries a ref to this project on
//   this relay, and at most REOPEN_NOTICE_RATE_MAX an hour per pairing;
//   else it answers `told: false` and records nothing.
//
// The owner's "Mark verified…" tells the same way (plan with `verified`):
// the session that implemented the slice, the one that held its claim and
// the one that asked the owner to verify, each one `project_verification`
// event by the owner (`byHand`), through the same peer path with state
// `verified` on a paired relay. A paired relay older than that answers the
// state invalid: the notice is skipped there as failed.

import { REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_VERIFICATION_NOTE_CHARS } from '../../shared/relay-events.mjs';
import { PROJECT_ERRORS, PROJECT_LIMITS, ProjectError } from './project-service.mjs';
import { isMissingRemoteRoute } from './remote-relay-replies.mjs';
import { isPendingLink, readProjectRef } from './session-project-ref.mjs';
import { PROJECT_REF_COLUMN, hasProjectRefColumn } from '../migrations/0045-session-project-ref.mjs';

export const PROJECT_REOPENED_ACTION = 'project_reopened';
export const REOPEN_NOTICE_TIMEOUT_MS = 5_000;
// Notices one pairing may send in REOPEN_NOTICE_RATE_WINDOW_MS.
export const REOPEN_NOTICE_RATE_MAX = 30;
export const REOPEN_NOTICE_RATE_WINDOW_MS = 60 * 60 * 1000;
// Why a session was not told.
export const REOPEN_NOTICE_SKIPPED = Object.freeze({
  gone: 'gone',
  sameSession: 'same_session',
  notPaired: 'not_paired',
  unreachable: 'unreachable',
  tooOld: 'too_old',
  noRef: 'no_ref',
  rate: 'rate',
  failed: 'failed',
});
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const SLICE_ID_RE = /^slc_[A-Za-z0-9_-]{1,190}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const ROLES = new Set(['implemented', 'verified', 'proposed', 'claimed']);
const REOPEN_STATES = new Set(['in_progress', 'implemented']);
const COMMIT_FAILED = new Set(['missing', 'not_on_target']);
const COMPACT_HOPS = 20;
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, max) {
  const out = text(value);
  return out.length > max ? out.slice(0, max) : out;
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

const shortId = (value) => text(value).slice(0, 8) || '-';

/**
 * Whom a reopen of `slice` (its read view before the reopen) tells:
 * [{ relayId, conversationId, roles }], one per session, in the order
 * implemented, verified, proposed. Only agents' records; an import
 * session's never.
 */
export function reopenRecipients(slice, { verified = false } = {}) {
  const out = [];
  const add = (record, role) => {
    const entry = asObject(record);
    if (entry.kind !== 'agent' || entry.importer === true) return;
    const relayId = text(entry.relayId);
    const conversationId = text(entry.conversationId);
    if (!relayId || !conversationId) return;
    const found = out.find((item) => item.relayId === relayId && item.conversationId === conversationId);
    if (found) {
      if (!found.roles.includes(role)) found.roles.push(role);
      return;
    }
    out.push({ relayId, conversationId, roles: [role] });
  };
  add(slice?.implemented, 'implemented');
  // A verify by hand: the claim's holder too; nobody verified it yet.
  if (verified) add(slice?.claimed, 'claimed');
  else add(slice?.verified?.by, 'verified');
  add(slice?.verified?.proposedBy, 'proposed');
  return out;
}

/** What a notice says: ids, keys, the new state and version, the owner's note clipped. */
function noticeDetail({ project, slice, answer, note, verified = null }) {
  const overridden = COMMIT_FAILED.has(text(verified?.overridden)) ? text(verified.overridden) : '';
  const verify = verified ? {
    decision: 'verify',
    byHand: true,
    verificationId: SESSION_ID_RE.test(text(verified.verificationId)) ? text(verified.verificationId) : '',
    ...(overridden ? { overridden } : {}),
  } : {};
  return {
    ...verify,
    projectId: text(project?.id),
    projectKey: clip(project?.key, PROJECT_LIMITS.key),
    sliceId: text(slice?.id),
    sliceKey: clip(slice?.key, PROJECT_LIMITS.key),
    state: text(answer?.state),
    version: Number.isSafeInteger(answer?.version) ? answer.version : null,
    ownerNote: clip(note, PROJECT_VERIFICATION_NOTE_CHARS),
  };
}

/**
 * The home's side. `parts` from createProjectParts (its relay events and
 * this relay's id); `registry` and `client` reach the paired relays;
 * `relayName()` names this relay.
 */
export function createProjectReopenNotice({ parts, registry = null, client = null, relayName = () => '', timeoutMs = REOPEN_NOTICE_TIMEOUT_MS, logger = console } = {}) {
  const log = (line) => {
    try { logger?.log?.(`[projects] reopen notice ${line}`); } catch {}
  };

  async function entryOf(relayId) {
    try {
      const entry = ((await registry?.list?.()) || []).find((item) => text(item?.relayId) === relayId) || null;
      return entry && !entry.identityHold ? entry : null;
    } catch {
      return null;
    }
  }

  // One paired relay's session: its final outcome { outcome, reason? }.
  async function send(recipient, args) {
    const entry = await entryOf(recipient.relayId);
    if (!entry || !client) return { outcome: 'skipped', reason: REOPEN_NOTICE_SKIPPED.notPaired };
    if (UNREACHABLE_STATES.has(text(entry.lastStatus).toLowerCase()) || entry.peerTokenState === 'unlisted') {
      return { outcome: 'skipped', reason: REOPEN_NOTICE_SKIPPED.unreachable };
    }
    try {
      const body = await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS[PROJECT_REOPENED_ACTION], {
        body: { args: { ...args, conversationId: recipient.conversationId, roles: recipient.roles } },
        timeoutMs,
      });
      if (body?.told === true) return { outcome: 'told' };
      return { outcome: 'skipped', reason: Object.values(REOPEN_NOTICE_SKIPPED).includes(text(body?.reason)) ? text(body.reason) : REOPEN_NOTICE_SKIPPED.failed };
    } catch (error) {
      return { outcome: 'skipped', reason: isMissingRemoteRoute(error) ? REOPEN_NOTICE_SKIPPED.tooOld : REOPEN_NOTICE_SKIPPED.failed };
    }
  }

  const nobody = Object.freeze({ told: [], send: () => ({ told: [], done: Promise.resolve([]) }) });

  /**
   * Whom a reopen of `slice` (its view before the reopen) will tell, sending
   * nothing yet: { told, send }. `told` lists each session as `pending`;
   * `send()` tells them (`tell` below) and answers its { told, done }. The
   * owner path plans inside the reopen's transaction and sends once it
   * committed (project-owner-ops.mjs). Never throws.
   */
  function plan({ project, slice, answer, note, verified = null }) {
    let self = '';
    try {
      self = text(parts.selfRelayId());
    } catch {
      return nobody;
    }
    const recipients = reopenRecipients(slice, { verified: !!verified });
    if (!recipients.length) return nobody;
    const detail = noticeDetail({ project, slice, answer, note, verified });
    const told = recipients.map((recipient) => ({
      relay: recipient.relayId === self ? 'this' : 'paired',
      relayId: recipient.relayId,
      conversationId: recipient.conversationId,
      roles: [...recipient.roles],
      outcome: 'pending',
    }));
    let sent = null;
    return {
      told: told.map((entry) => ({ ...entry })),
      send: () => {
        sent ??= sendAll(self, detail, told);
        return sent;
      },
    };
  }

  /**
   * Tells the sessions of `slice` (its view before the reopen) that the
   * owner reopened it (`answer`: setSliceState's, `note` the owner's
   * reason). Never throws. Answers { told, done }: `told` lists each
   * session [{ relay: 'this' | 'paired', relayId, conversationId, roles,
   * outcome: 'told' | 'skipped' | 'pending', reason? }] (this relay's final,
   * a paired relay's `pending` while its call runs); `done` settles with
   * the list as it ended.
   */
  function tell(notice) {
    return plan(notice).send();
  }

  function sendAll(self, detail, told) {
    const here = told.filter((entry) => entry.relay === 'this');
    if (here.length) {
      let results = [];
      try {
        const sessions = here.map((entry) => ({ conversationId: entry.conversationId, roles: entry.roles }));
        const relay = { name: text(relayName()) || null };
        results = detail.byHand
          ? verifiedHere(parts.relayEvents?.(), { sessions, deliveryId: `${detail.sliceId}:${detail.version}`, relay: { id: self, ...relay }, detail })
          : parts.relayEvents?.()?.recordProjectReopened?.({ sessions, deliveryId: `${detail.sliceId}:${detail.version}`, relay, detail }) || [];
      } catch (error) {
        log(`failed: ${error?.code || error?.name || 'error'}`);
      }
      here.forEach((entry, index) => {
        const result = results[index] || null;
        if (result?.to) Object.assign(entry, { outcome: 'told' });
        else Object.assign(entry, { outcome: 'skipped', reason: result?.same ? REOPEN_NOTICE_SKIPPED.sameSession : REOPEN_NOTICE_SKIPPED.gone });
      });
    }
    const args = { ...detail, homeRelayId: self };
    const done = Promise.all(told.map(async (entry) => {
      if (entry.relay === 'this') return { ...entry };
      const result = await send(entry, args);
      log(`relay=${shortId(entry.relayId)} conv=${shortId(entry.conversationId)} → ${result.outcome}${result.reason ? ` ${result.reason}` : ''}`);
      return { ...entry, ...result };
    }));
    return { told: told.map((entry) => ({ ...entry })), done };
  }

  return { plan, tell };
}

/**
 * The owner's verify by hand told to sessions of this relay: one
 * `project_verification` each (relay-event-service.mjs
 * recordProjectVerification), with its roles; a session an earlier one
 * leads to is told once. Answers per session { conversationId, to, same? }
 * as recordProjectReopened does.
 */
function verifiedHere(relayEvents, { sessions, deliveryId, relay, detail }) {
  if (typeof relayEvents?.recordProjectVerification !== 'function') return [];
  const seen = new Set();
  return sessions.map((session) => {
    const to = relayEvents.recordProjectVerification({
      conversationId: session.conversationId,
      verificationId: `owner:${deliveryId}:${session.conversationId}`,
      relay,
      detail: { ...detail, roles: session.roles },
    });
    if (!to) return { conversationId: session.conversationId, to: null };
    if (seen.has(to)) return { conversationId: session.conversationId, to: null, same: true };
    seen.add(to);
    return { conversationId: session.conversationId, to };
  });
}

/**
 * The paired relay's side: the handler of `project_reopened`, past
 * project-peer.mjs's gates (a current pairing's key, the inbound switch).
 */
export function createProjectReopenHandlers({ parts, now = () => Date.now() } = {}) {
  // relayId → the times its notices came, within the window.
  const calls = new Map();
  let rowStmt = null;

  function within(relayId) {
    const at = now();
    const kept = (calls.get(relayId) || []).filter((time) => at - time < REOPEN_NOTICE_RATE_WINDOW_MS);
    if (kept.length >= REOPEN_NOTICE_RATE_MAX) {
      calls.set(relayId, kept);
      return false;
    }
    kept.push(at);
    calls.delete(relayId);
    calls.set(relayId, kept);
    while (calls.size > 200) calls.delete(calls.keys().next().value);
    return true;
  }

  // Whether the session or one of its compacted successors works on that
  // project of that relay. A link it inherited and that relay has not
  // answered for is none yet: the answer is the one for no link.
  function carries(conversationId, homeRelayId, projectId) {
    const db = parts.database?.();
    if (!db || !hasProjectRefColumn(db)) return false;
    rowStmt ??= db.prepare(`SELECT ${PROJECT_REF_COLUMN} AS ref, compacted_into FROM conversations WHERE id = ?`);
    const seen = new Set();
    let current = text(conversationId);
    while (current && seen.size < COMPACT_HOPS && !seen.has(current)) {
      seen.add(current);
      const row = rowStmt.get(current);
      const ref = readProjectRef(row?.ref);
      if (ref && !isPendingLink(ref) && ref.homeRelayId === homeRelayId && ref.projectId === projectId) return true;
      current = text(row?.compacted_into);
    }
    return false;
  }

  const invalid = (message, field) => new ProjectError(PROJECT_ERRORS.invalid, message, { field });

  return {
    async [PROJECT_REOPENED_ACTION]({ relayId, relayName, body }) {
      const args = asObject(body?.args);
      const projectId = text(args.projectId);
      const sliceId = text(args.sliceId);
      const conversationId = text(args.conversationId);
      const state = text(args.state);
      if (!PROJECT_ID_RE.test(projectId)) throw invalid('project_reopened names the project id', 'projectId');
      if (!SLICE_ID_RE.test(sliceId)) throw invalid('project_reopened names the slice id', 'sliceId');
      if (!SESSION_ID_RE.test(conversationId)) throw invalid('project_reopened names the session', 'conversationId');
      // `verified` is the owner's verify by hand (byHand), told as project_verification.
      const byHand = state === 'verified' && args.byHand === true;
      if (!REOPEN_STATES.has(state) && !byHand) throw invalid('state is in_progress, implemented, or verified by hand', 'state');
      // A relay tells only of its own projects.
      if (text(args.homeRelayId) !== text(relayId)) {
        throw new ProjectError(PROJECT_ERRORS.ownerOnly, 'a relay tells only of the projects it keeps', { field: 'homeRelayId' });
      }
      if (!within(relayId)) return { told: false, reason: REOPEN_NOTICE_SKIPPED.rate };
      if (!carries(conversationId, relayId, projectId)) return { told: false, reason: REOPEN_NOTICE_SKIPPED.noRef };
      const detail = {
        ...noticeDetail({
          project: { id: projectId, key: args.projectKey },
          slice: { id: sliceId, key: args.sliceKey },
          answer: { state, version: args.version },
          note: typeof args.ownerNote === 'string' ? args.ownerNote : '',
          verified: byHand ? { overridden: args.overridden, verificationId: args.verificationId } : null,
        }),
      };
      const roles = (Array.isArray(args.roles) ? args.roles : []).map(text).filter((role) => ROLES.has(role)).slice(0, ROLES.size);
      const [result] = byHand
        ? verifiedHere(parts.relayEvents?.(), { sessions: [{ conversationId, roles }], deliveryId: `${relayId}:${sliceId}:${detail.version}`, relay: { id: relayId, name: text(relayName) || null }, detail })
        : parts.relayEvents?.()?.recordProjectReopened?.({
          sessions: [{ conversationId, roles }],
          deliveryId: `${relayId}:${sliceId}:${detail.version}`,
          relay: { id: relayId, name: text(relayName) || null },
          detail,
        }) || [];
      return result?.to ? { told: true } : { told: false, reason: REOPEN_NOTICE_SKIPPED.gone };
    },
  };
}
