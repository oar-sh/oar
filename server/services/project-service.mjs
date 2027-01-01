'use strict';

// Projects on their home relay: the tracker's rules over the tables of
// migration 0044 (repositories/project-repository.mjs).
//
// A project has ordered milestones, and each milestone ordered slices. A
// slice moves through planned → ready → in_progress → implemented → verified
// (or dropped) by the table in SLICE_TRANSITIONS. Progress counts verified
// slices only.
//
// Every write is one synchronous transaction: it finds the project (a deleted
// one answers PROJECT_DELETED, a moved one PROJECT_MOVED, one being moved
// PROJECT_MOVING, an archived one PROJECT_ARCHIVED), answers a repeated
// write id with the first outcome (`duplicate: true`), compares the optional
// `version`, re-reads the rows, checks the rules, bumps `version` and appends
// history. Nothing async runs inside it: a rights card, a commit check or a
// call to another relay comes before. `onChange({projectId, historySeq,
// fromSeq})` is called after the outermost commit: the write's history rows
// are the seqs fromSeq..historySeq of that project (transact(): a write
// nested in another transaction tells once, when that one commits, and never
// on a rollback).
//
// The actor of a write is { kind: 'person'|'agent'|'peer'|'cli', relayId,
// conversationId (the session's lineage root), calledAs, relayName, rights,
// lineage, lineageUnknown }. `lineage` is the caller's ancestor set as its own
// relay read it (project-verifier.mjs): at most 8 { relayId, conversationId },
// its own entry first; `lineageUnknown` says the chain could not be read, and
// `lineageNote` (optional) why, in words for the refusal.
// Only an agent's `verified` reads them.
// `rights` is what the caller's relay already decided (the agent rights
// `projects`, `slices`, `milestones`); this service never asks for one. Only
// `person` (the owner, or a browser of the owner, on this relay) may do the
// owner's operations. A peer is an agent on another relay. The cli token and
// an agent without a session may read but write nothing.

import { randomBytes } from 'node:crypto';

import { LINEAGE_MAX, readLineage } from '../../shared/remote-relay-contract.mjs';
import { createProjectRepository } from '../repositories/project-repository.mjs';
import { createOwnerWrites } from './project-owner-writes.mjs';
import { createProjectActors } from './project-actors.mjs';
import { createSystemGroupDetach, historyWho } from './project-group-system.mjs';
import { createWarningDismiss } from './project-warning-dismiss.mjs';
import { createOwnerVerify } from './project-owner-verify.mjs';
import { createProjectBackfill } from './project-backfill.mjs';
import { RELEASE_PROJECT_ERRORS, createReleaseGroups, mergedMarkCurrent, mergedMarkEvidence } from './project-release-groups.mjs';
import {
  COMMIT_CHECK_LIMIT,
  COMMIT_CHECK_PENDING_REASONS,
  COMMIT_CHECK_RESULTS,
  commitCheckEvidence,
  normalizeRepoUrl,
} from './project-commit-check.mjs';
import { OWNER_ONLY_MOVE_TEXT, SLICE_TRANSITIONS, claimTakenBy, ownerOnlyMove, sameLineage, sliceTransitionRule, versionConflictText } from './project-slice-rules.mjs';
import { dependencySatisfied, openDependencies, verifiedBeforeDependencyNote } from './project-warnings.mjs';
import { notPerson, principalOf } from './relay-principal.mjs';
import { newOnTop, placeOnTop } from './project-placement.mjs';
import { PROJECT_ERROR_STATUS } from './project-error-status.mjs';
import { checkOnSliceBranch, checkRefBranch, sliceCheckRepo } from './project-slice-target.mjs';
import { externalRecord, isProjectRepo, readExternalEvidence } from './project-external-evidence.mjs';

export const PROJECT_ID_PREFIX = 'prj_';
export const MILESTONE_ID_PREFIX = 'mst_';
export const SLICE_ID_PREFIX = 'slc_';
// addSlice's in-process option (a backfill's Confirm): its slice.add row is the proposer's, with `after` added. No input can carry a Symbol key.
const SLICE_ADDED_AS = Symbol('slice added as');
export const VERIFICATION_ID_PREFIX = 'vrf_';
const ID_PREFIXES = [PROJECT_ID_PREFIX, MILESTONE_ID_PREFIX, SLICE_ID_PREFIX];

export const PROJECT_STATES = Object.freeze(['draft', 'active', 'paused', 'done']);
// A parked milestone counts nowhere: not in the project's progress, never the
// current one, and next_slice passes its slices by.
export const MILESTONE_STATES = Object.freeze(['open', 'closed', 'parked']);
export const SLICE_STATES = Object.freeze(['planned', 'ready', 'in_progress', 'implemented', 'verified', 'dropped']);
export const LINK_KINDS = Object.freeze(['session', 'ask', 'question', 'board', 'commit', 'pr', 'file', 'url']);
// Links that point into a relay name it.
const RELAY_LINK_KINDS = new Set(['session', 'ask', 'question', 'board']);
export const ACTOR_KINDS = Object.freeze(['person', 'agent', 'peer', 'cli']);
export const PROJECT_RIGHTS = Object.freeze({ projects: 'projects', slices: 'slices', milestones: 'milestones' });

// A plan stub's question as its card took it (relay-asks.mjs questionMax).
const STUB_TEXT_MAX = 500;

export const PROJECT_LIMITS = Object.freeze({
  key: 40,
  name: 120,
  goal: 2_000,
  title: 200,
  notes: 20_000,
  checkNote: 4_000,
  note: 4_000,
  // The owner's standing rules, and one rule an agent proposes for them.
  rules: 4_000,
  ruleProposal: 1_000,
  pauseNote: 2_000,
  ref: 2_000,
  url: 2_000,
  branch: 200,
  linkTitle: 200,
  relayId: 200,
  groupId: 200,
  writeId: 200,
  dependsOn: 50,
  // The highest stub floor the owner sets (plan stubs, ps-NNNN).
  stubFloor: 999_999,
});
export const HISTORY_TEXT_CLIP = 2_000;
export const HISTORY_PAGE = 20;
const HISTORY_PAGE_MAX = 200;

export const PROJECT_ERRORS = Object.freeze({
  notFound: 'PROJECT_NOT_FOUND',
  deleted: 'PROJECT_DELETED',
  moved: 'PROJECT_MOVED',
  moving: 'PROJECT_MOVING',
  archived: 'PROJECT_ARCHIVED',
  conflict: 'PROJECT_CONFLICT',
  draft: 'PROJECT_DRAFT',
  done: 'PROJECT_DONE',
  ownerOnly: 'PROJECT_OWNER_ONLY',
  rightRequired: 'AGENT_RIGHT_REQUIRED',
  readOnlyCaller: 'PROJECT_READ_ONLY_CALLER',
  invalid: 'PROJECT_INVALID',
  tooLong: 'PROJECT_TOO_LONG',
  keyTaken: 'PROJECT_KEY_TAKEN',
  milestoneNotFound: 'PROJECT_MILESTONE_NOT_FOUND',
  sliceNotFound: 'PROJECT_SLICE_NOT_FOUND',
  linkNotFound: 'PROJECT_LINK_NOT_FOUND',
  transition: 'PROJECT_TRANSITION',
  reopenFirst: 'PROJECT_REOPEN_FIRST',
  notVerified: 'PROJECT_NOT_VERIFIED',
  noteRequired: 'PROJECT_NOTE_REQUIRED',
  evidenceRequired: 'PROJECT_EVIDENCE_REQUIRED',
  notClaimer: 'PROJECT_NOT_CLAIMER',
  claimed: 'PROJECT_CLAIMED',
  notImplementer: 'PROJECT_NOT_IMPLEMENTER',
  sameSession: 'PROJECT_SAME_SESSION',
  lineageUnknown: 'PROJECT_LINEAGE_UNKNOWN',
  commitCheckFailed: 'PROJECT_COMMIT_CHECK_FAILED',
  awaitingOwner: 'PROJECT_AWAITING_OWNER',
  verificationNotFound: 'PROJECT_VERIFICATION_NOT_FOUND',
  milestoneNotDone: 'PROJECT_MILESTONE_NOT_DONE',
  milestoneClosed: 'PROJECT_MILESTONE_CLOSED',
  milestoneParked: 'PROJECT_MILESTONE_PARKED',
  dependency: 'PROJECT_DEPENDENCY',
  noRecheck: 'PROJECT_NO_RECHECK',
  recheckExpired: 'PROJECT_RECHECK_EXPIRED',
  paused: 'PROJECT_PAUSED',
  importOnly: 'PROJECT_IMPORT_ONLY',
  importFull: 'PROJECT_IMPORT_FULL',
  proposalsFull: 'PROJECT_PROPOSALS_FULL',
  ...RELEASE_PROJECT_ERRORS,
});

// Refusals that say where a project is or that it is busy, not what the
// write asked: never stored as a write's outcome (a later try may land).
const LOCATION_CODES = new Set(['PROJECT_NOT_FOUND', 'PROJECT_DELETED', 'PROJECT_MOVED', 'PROJECT_MOVING',
  'PROJECT_ARCHIVED']);

/** Whether a refusal says where the project is or that it is busy (never stored as an outcome). */
export function isProjectLocationError(error) {
  return LOCATION_CODES.has(error?.code);
}

export class ProjectError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'ProjectError';
    this.code = code;
    this.status = PROJECT_ERROR_STATUS[code] || 400;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, status: this.status, message: this.message, details: this.details };
  }
}

function fail(code, message, details) {
  throw new ProjectError(code, message, details);
}

export { OWNER_ONLY_MOVE_TEXT, SLICE_TRANSITIONS, ownerOnlyMove, sliceTransitionRule };

// The rule proposals that may wait for the owner at once: per project, and
// per proposing session.
export const RULE_PROPOSAL_CAPS = Object.freeze({ perProject: 10, perSession: 3 });
export const RULE_DECISIONS = Object.freeze(['add', 'edit', 'dismiss']);
const RULE_PROPOSAL_ID_PREFIX = 'rpr_';

// An agent's proposal of the repository line: the owner confirms it as
// proposed, edits it or dismisses it.
export const REPO_DECISIONS = Object.freeze(['confirm', 'edit', 'dismiss']);
const REPO_PROPOSAL_ID_PREFIX = 'rep_';

// What a rule's text drops: C0 controls but the line break, C1, bidi marks,
// embeddings, overrides and isolates, and every character Unicode marks as
// ignorable (zero-width characters, the BOM, the tag block, variation
// selectors, the soft hyphen, the Hangul fillers): none of them shows, so a
// rule could carry text the owner never saw.
// eslint-disable-next-line no-control-regex
const RULE_UNSAFE_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\p{Default_Ignorable_Code_Point}]/gu;
// What a repository line may not hold: the same characters, which the Inbox
// card drops when it shows the line, so the line the owner confirms is the
// line they saw.
const REPO_UNSAFE_CHAR = new RegExp(RULE_UNSAFE_CHARS.source, 'u');
// A line of an appended note that opens like a signature: _ or * before a
// digit, after white space and with any of the characters above around it,
// which do not show and so do not keep it from passing for one.
const SIGNATURE_LOOK_ALIKE = new RegExp(`^((?:\\s|${RULE_UNSAFE_CHARS.source})*)([_*])(?=(?:${RULE_UNSAFE_CHARS.source})*\\d)`, 'gmu');

/**
 * A proposed rule's text as it is stored and shown: lines as written (any
 * line break becomes \n, a tab a space), unsafe characters dropped, no
 * trailing spaces, at most one empty line in a row, trimmed.
 */
export function cleanRuleText(value) {
  return String(value ?? '')
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/\t/g, ' ')
    .replace(RULE_UNSAFE_CHARS, '')
    .split('\n').map((line) => line.trimEnd()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// Small pure helpers

function text(value) {
  return typeof value === 'string' ? value.trim() : (value == null ? '' : String(value).trim());
}

function limited(value, max, field, { required = false } = {}) {
  const out = text(value);
  if (required && !out) fail(PROJECT_ERRORS.invalid, `${field} is required`, { field });
  if (out.length > max) fail(PROJECT_ERRORS.tooLong, `${field} is longer than ${max} characters`, { field, max });
  return out;
}

// An http or https address (the scheme in any case); anything else, such as
// javascript:, data: or file:, is not one.
function webAddress(value) {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function json(value) {
  return value == null ? null : JSON.stringify(value);
}

function startsWithIdPrefix(value) {
  const lower = String(value || '').toLowerCase();
  return ID_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

const PROJECT_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ITEM_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** A project key: a lowercase slug (stored lowercase), not an id. */
export function normalizeProjectKey(value) {
  const key = text(value).toLowerCase();
  if (!key) fail(PROJECT_ERRORS.invalid, 'key is required', { field: 'key' });
  if (key.length > PROJECT_LIMITS.key) fail(PROJECT_ERRORS.tooLong, `key is longer than ${PROJECT_LIMITS.key} characters`, { field: 'key', max: PROJECT_LIMITS.key });
  if (!PROJECT_KEY_RE.test(key)) fail(PROJECT_ERRORS.invalid, 'key must be letters, digits, "-" or "_"', { field: 'key' });
  if (startsWithIdPrefix(key)) fail(PROJECT_ERRORS.invalid, 'a key may not start with an id prefix (prj_, mst_, slc_)', { field: 'key' });
  return key;
}

/** A milestone or slice key: the project's own name for it, not an id. */
export function normalizeItemKey(value, field = 'key') {
  const key = text(value);
  if (!key) fail(PROJECT_ERRORS.invalid, `${field} is required`, { field });
  if (key.length > PROJECT_LIMITS.key) fail(PROJECT_ERRORS.tooLong, `${field} is longer than ${PROJECT_LIMITS.key} characters`, { field, max: PROJECT_LIMITS.key });
  if (!ITEM_KEY_RE.test(key)) fail(PROJECT_ERRORS.invalid, `${field} must be letters, digits, ".", "-" or "_"`, { field });
  if (startsWithIdPrefix(key)) fail(PROJECT_ERRORS.invalid, `${field} may not start with an id prefix (prj_, mst_, slc_)`, { field });
  return key;
}

/** A branch name by git's ref-name rules (what may follow refs/heads/). */
export function isValidBranchName(value) {
  const name = String(value ?? '');
  if (!name || name.length > PROJECT_LIMITS.branch) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.')) return false;
  if (name === '@' || name.includes('..') || name.includes('@{') || name.includes('//')) return false;
  // Control characters, space, DEL and ~ ^ : ? * [ \
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return name.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

/**
 * A full commit id: 40 hex (sha1) or 64 hex (sha256), lowercased. A short
 * hash is refused, and so is a full-length id ending in 12 or more zeros: a
 * short hash padded to length, which no real commit is (1 in 2^48).
 */
export function normalizeCommit(value) {
  const commit = text(value).toLowerCase();
  if (!commit) return '';
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    fail(PROJECT_ERRORS.invalid, 'pass the full commit id (40 or 64 hex characters), not a short hash: git rev-parse <hex> prints it', { field: 'commit' });
  }
  if (/0{12}$/.test(commit)) {
    fail(PROJECT_ERRORS.invalid, 'looks padded with zeros: pass the real full id (git rev-parse <hex>)', { field: 'commit' });
  }
  return commit;
}

function normalizeBranch(value) {
  const branch = text(value);
  if (!branch) return '';
  if (!isValidBranchName(branch)) fail(PROJECT_ERRORS.invalid, 'branch is not a valid branch name', { field: 'branch' });
  return branch;
}

/**
 * A repo's remote URL without credentials. URL forms lose their userinfo,
 * query and fragment (`https://token@host/x?access_token=…` →
 * `https://host/x`); the scp-like form (`git@host:path`) keeps its user, the
 * SSH login, and loses a password (`user:token@host:path` → `user@host:path`).
 * Either form with an invisible or bidi control character is refused.
 */
export function stripRepoUrl(value) {
  const raw = limited(value, PROJECT_LIMITS.url, 'repo url', { required: true });
  if (/[\s\x00-\x1f\x7f]/.test(raw)) fail(PROJECT_ERRORS.invalid, 'repo url has spaces or control characters', { field: 'repo url' });
  if (REPO_UNSAFE_CHAR.test(raw)) fail(PROJECT_ERRORS.invalid, 'repo url has invisible or bidi control characters', { field: 'repo url' });
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      fail(PROJECT_ERRORS.invalid, 'repo url is not a URL', { field: 'repo url' });
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  }
  const withPassword = /^([A-Za-z0-9._-]+):[^@\s/]*@([A-Za-z0-9.-]+:[^\s]+)$/.exec(raw);
  if (withPassword) return `${withPassword[1]}@${withPassword[2]}`;
  if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(raw)) {
    fail(PROJECT_ERRORS.invalid, 'repo url must be a full URL or user@host:path, not owner/repo (for example https://example.com/owner/repo.git)', { field: 'repo url' });
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(raw) || /^[A-Za-z0-9.-]+:[^\s/:][^\s]*$/.test(raw)) return raw;
  fail(PROJECT_ERRORS.invalid, 'repo url must be a URL or user@host:path', { field: 'repo url' });
}

export function normalizeRepo(value) {
  if (value == null) return null;
  if (typeof value !== 'object') fail(PROJECT_ERRORS.invalid, 'repo is { url, branch }', { field: 'repo' });
  const url = stripRepoUrl(value.url);
  return { url, branch: checkedBranch(value.branch, 'repo branch') };
}

// A repo branch by the repo line's rules; `field` names it in the refusal.
function checkedBranch(value, field) {
  const branch = text(value);
  if (!branch) fail(PROJECT_ERRORS.invalid, `${field} is required`, { field });
  // A Unicode space too: the card would show it as a plain one.
  if (/[\s\x00-\x1f\x7f]/u.test(branch)) fail(PROJECT_ERRORS.invalid, `${field} has spaces or control characters`, { field });
  if (REPO_UNSAFE_CHAR.test(branch)) fail(PROJECT_ERRORS.invalid, `${field} has invisible or bidi control characters`, { field });
  if (!isValidBranchName(branch)) fail(PROJECT_ERRORS.invalid, `${field} is not a valid branch name`, { field });
  return branch;
}

/** A slice's own target branch as stored: null (or "") clears it, else the repo branch rules. */
export function normalizeTargetBranch(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') fail(PROJECT_ERRORS.invalid, 'target_branch is a branch name, or "" or null to clear it', { field: 'target_branch' });
  return checkedBranch(value, 'target_branch');
}

function clipValue(value) {
  if (typeof value === 'string') return value.length > HISTORY_TEXT_CLIP ? `${value.slice(0, HISTORY_TEXT_CLIP)}…` : value;
  if (Array.isArray(value)) return value.map(clipValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, clipValue(inner)]));
  }
  return value;
}

function sameValue(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// The columns that say what a slice is. A change to one of them withdraws
// the slice's pending verifications.
const SLICE_DEFINING_COLUMNS = Object.freeze(['title', 'spec_ref', 'owner_verifies', 'target_branch']);

// What a project's commit checks run against: its repo's url and branch.
function repoTarget(repoValue) {
  return repoValue && typeof repoValue === 'object' ? JSON.stringify([repoValue.url ?? null, repoValue.branch ?? null]) : 'null';
}

/** Whether two repo lines name one repo and branch, in any spelling of the URL (both empty: the same too). */
export function sameRepoLine(a, b) {
  const line = (value) => (value && typeof value === 'object' && typeof value.url === 'string' ? value : null);
  const left = line(a);
  const right = line(b);
  if (!left || !right) return !left && !right;
  const key = normalizeRepoUrl(left.url);
  return !!key && key === normalizeRepoUrl(right.url) && text(left.branch) === text(right.branch);
}

/** The fields that differ, as {before, after}, texts clipped for history. */
export function changedFields(before, after) {
  const out = { before: {}, after: {} };
  for (const name of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    if (sameValue(before?.[name], after?.[name])) continue;
    out.before[name] = clipValue(before?.[name] ?? null);
    out.after[name] = clipValue(after?.[name] ?? null);
  }
  return out;
}

/**
 * Progress of a list of slices: verified ÷ (all − dropped). A verified slice
 * counts with its commit check `ok`, `pending` (flagged) or `none` (verified
 * by the owner without a commit, or before a check); a failed check does
 * not count. No slices left after the dropped ones: "no slices".
 */
export function progressOf(slices) {
  let total = 0;
  let verified = 0;
  let dropped = 0;
  let pendingChecks = 0;
  for (const slice of slices || []) {
    if (slice.state === 'dropped') {
      dropped += 1;
      continue;
    }
    total += 1;
    const check = slice.commit_check ?? slice.commitCheck ?? 'none';
    if (slice.state === 'verified' && ['ok', 'pending', 'none'].includes(check)) {
      verified += 1;
      if (check === 'pending') pendingChecks += 1;
    }
  }
  return {
    verified,
    total,
    dropped,
    pendingChecks,
    label: total === 0 ? 'no slices' : `${verified} of ${total} verified`,
  };
}

/** The first open milestone by position, or null (a project never becomes done by itself). */
export function currentMilestoneOf(milestones) {
  return [...(milestones || [])].sort((a, b) => a.position - b.position).find((m) => m.state === 'open') || null;
}

/** The ids of the parked milestones among `milestones` (rows). */
function parkedIdsOf(milestones) {
  return new Set((milestones || []).filter((m) => m.state === 'parked').map((m) => m.id));
}

/**
 * The actor kind of a request, by its principal: only the owner and a
 * browser of this relay are `person`; a paired relay's key is `peer`; a
 * session's agent token `agent`; the cli agent token `cli`. An internal
 * call, an untagged request and a request another relay sent on the owner
 * token (remote facts) are none of them (null).
 */
export function actorKindOf(req, remoteFacts = null) {
  const principal = principalOf(req);
  if (!principal) return null;
  if (!notPerson(req, remoteFacts)) return 'person';
  if (principal.kind === 'peer') return 'peer';
  if (principal.kind === 'agent') return principal.agentKind === 'c' ? 'cli' : 'agent';
  return null;
}

// Every session that corrected a slice's implemented evidence, once each
// (a record from before correctors were kept has correctedBy alone).
function correctorsOf(implemented) {
  const list = Array.isArray(implemented?.correctors) ? implemented.correctors
    : implemented?.correctedBy ? [implemented.correctedBy] : [];
  return list.filter((item, i) => item && typeof item === 'object'
    && !list.slice(0, i).some((earlier) => earlier?.kind === item.kind && (item.kind === 'person' || sameLineage(earlier, item))));
}

// At most LINEAGE_MAX ancestors in a lineage, the caller's own entry first;
// readLineage reads one (shared with the origin a session is created with).
export { LINEAGE_MAX, readLineage };

// How far a commit check's time may run ahead of this relay's clock.
const COMMIT_CHECK_FUTURE_MS = 5 * 60 * 1000;
// The end of the write id a drift watch delivers under (project-drift-watch.mjs).
export const DRIFT_WRITE_SUFFIX = ':drift';
// How far an agent's re-check of a verified slice may run behind its
// verification on this clock (a paired relay's clock) and still count.
const RECHECK_BEHIND_MS = 5 * 60 * 1000;

const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * The commit check result a `verified` call brings (opts.commitCheck), as
 * stored: only its known fields, with the evidence wording made here. Null
 * when it is not a result of a check on the caller's relay for `commit`.
 */
export function readCommitCheck(check, { relayId, commit }) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) return null;
  const result = check.result;
  if (!COMMIT_CHECK_RESULTS.includes(result)) return null;
  if (result === 'pending' && !COMMIT_CHECK_PENDING_REASONS.includes(check.reason)) return null;
  if (typeof check.checkedAt !== 'string' || !ISO_TIME_RE.test(check.checkedAt) || Number.isNaN(Date.parse(check.checkedAt))) return null;
  if (typeof check.relayId !== 'string' || !relayId || check.relayId !== relayId) return null;
  if (typeof check.commit !== 'string' || !commit || check.commit.toLowerCase() !== commit) return null;
  for (const field of ['remote', 'ref']) {
    if (check[field] != null && (typeof check[field] !== 'string' || check[field].length > PROJECT_LIMITS.ref)) return null;
  }
  const out = {
    result,
    ...(result === 'pending' ? { reason: check.reason } : {}),
    ...(check.remote ? { remote: check.remote } : {}),
    ...(check.ref ? { ref: check.ref } : {}),
    commit,
    checkedAt: check.checkedAt,
    relayId,
  };
  return { ...out, evidence: commitCheckEvidence(out), limit: COMMIT_CHECK_LIMIT };
}

// The part of a commit check a merged mark keeps.
function mergedCheck(check) {
  return {
    result: check.result,
    ...(check.reason ? { reason: check.reason } : {}),
    ...(check.ref ? { ref: check.ref } : {}),
    checkedAt: check.checkedAt,
    relayId: check.relayId,
  };
}

// ---------------------------------------------------------------------------
// Row shapes

function projectView(row) {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    goal: row.goal,
    state: row.state,
    pausedUntil: row.paused_until || null,
    pauseNote: row.pause_note || '',
    rules: row.rules_md || '',
    repo: parseJson(row.repo_json),
    staleDays: row.stale_days,
    stubFloor: row.stub_floor || 0,
    createdBy: parseJson(row.created_by_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archived: !!row.archived_at,
    archivedAt: row.archived_at || null,
    moving: !!row.moving_at,
    version: row.version,
  };
}

function milestoneView(row) {
  return {
    id: row.id,
    key: row.key,
    position: row.position,
    title: row.title,
    goal: row.goal,
    state: row.state,
    closedBy: parseJson(row.closed_by_json),
    closedAt: row.closed_at || null,
    version: row.version,
  };
}

function sliceView(row) {
  return {
    id: row.id,
    key: row.key,
    milestoneId: row.milestone_id,
    position: row.position,
    title: row.title,
    state: row.state,
    ownerVerifies: !!row.owner_verifies,
    dependsOn: parseJson(row.depends_on_json, []),
    notes: row.notes_md || '',
    specRef: row.spec_ref || '',
    implemented: parseJson(row.implemented_json),
    verified: parseJson(row.verified_json),
    commitCheck: row.commit_check,
    commitCheckedAt: row.commit_checked_at || null,
    claimed: parseJson(row.claimed_json),
    implementers: parseJson(row.implementers_json, []),
    merged: parseJson(row.merged_json),
    stub: parseJson(row.stub_json),
    targetBranch: row.target_branch || null,
    version: row.version,
  };
}

function linkView(row) {
  return {
    id: row.id,
    sliceId: row.slice_id || null,
    kind: row.kind,
    relayId: row.relay_id || null,
    ref: row.ref,
    title: row.title,
    addedBy: parseJson(row.added_by_json),
    addedAt: row.added_at,
  };
}

function groupView(row) {
  return { relayId: row.relay_id, groupId: row.group_id, addedBy: parseJson(row.added_by_json), addedAt: row.added_at };
}

function historyView(row) {
  return {
    seq: row.seq,
    at: row.at,
    actor: parseJson(row.actor_json),
    action: row.action,
    milestoneId: row.milestone_id || null,
    sliceId: row.slice_id || null,
    before: parseJson(row.before_json),
    after: parseJson(row.after_json),
    writeId: row.write_id || null,
    queuedAt: row.queued_at || null,
  };
}

// The fields of a slice its history compares.
function sliceFields(row) {
  return {
    key: row.key,
    title: row.title,
    milestoneId: row.milestone_id,
    state: row.state,
    ownerVerifies: !!row.owner_verifies,
    dependsOn: parseJson(row.depends_on_json, []),
    notes: row.notes_md,
    specRef: row.spec_ref,
    implemented: parseJson(row.implemented_json),
    verified: parseJson(row.verified_json),
    commitCheck: row.commit_check,
    claimed: parseJson(row.claimed_json),
    implementers: parseJson(row.implementers_json, []),
    merged: parseJson(row.merged_json),
    targetBranch: row.target_branch || null,
  };
}

// ---------------------------------------------------------------------------

export function createProjectService({
  db,
  repository = createProjectRepository(db),
  selfRelayId,
  now = () => Date.now(),
  randomId = (prefix) => `${prefix}${randomBytes(9).toString('base64url')}`,
  onChange = null,
  // Called once after a commit that added or ended a pending verification,
  // changed its evidence, or archived, unarchived or deleted a project with
  // one: the owner's Inbox lists them.
  onVerificationsChange = null,
  // Where a new milestone or slice goes without `after` (project-placement.mjs).
  newItemsAt = null,
  logger = console,
} = {}) {
  if (!db) throw new Error('createProjectService needs db');
  const self = text(selfRelayId);
  if (!self) throw new Error('createProjectService needs selfRelayId (this relay\'s instance id)');
  // Notifications wait for the outermost commit. A transaction run inside
  // another (a write in a write, a move's commit) adds what it changed to the
  // outer frame; a rollback drops it, also an inner one the outer catches.
  let frame = null;
  const moved = (changes) => {
    if (changes && frame) frame.verifications = true;
    return changes;
  };
  const repo = {
    ...repository,
    insertVerification: (row) => moved(repository.insertVerification(row) || true),
    withdrawVerifications: (...args) => moved(repository.withdrawVerifications(...args)),
    withdrawProjectVerifications: (...args) => moved(repository.withdrawProjectVerifications(...args)),
    decideVerification: (...args) => moved(repository.decideVerification(...args)),
    // A re-check's result in a pending verification's evidence: an open card shows it.
    updateVerificationEvidence: (...args) => moved(repository.updateVerificationEvidence(...args)),
  };
  // A session's title on this relay, '' when it has none or is gone.
  function conversationTitle(conversationId) {
    try {
      return text(db.prepare('SELECT title FROM conversations WHERE id = ?').get(conversationId)?.title);
    } catch {
      return '';
    }
  }
  function fire({ changes, verifications }) {
    for (const change of changes) {
      if (typeof onChange !== 'function') break;
      try {
        onChange(change);
      } catch (error) {
        logger?.warn?.(`[projects] change listener failed: ${error?.message || error}`);
      }
    }
    if (!verifications || typeof onVerificationsChange !== 'function') return;
    try {
      onVerificationsChange();
    } catch (error) {
      logger?.warn?.(`[projects] verification listener failed: ${error?.message || error}`);
    }
  }
  /**
   * Run `fn` in a transaction (a savepoint inside another); its notifications
   * fire after the outermost commit. `immediate`: the outermost one takes the
   * write lock at its start (BEGIN IMMEDIATE).
   */
  function transact(fn, { immediate = false } = {}) {
    const outer = frame;
    const mine = { changes: [], verifications: false };
    frame = mine;
    let result;
    try {
      const run = db.transaction(fn);
      result = immediate && !db.inTransaction ? run.immediate() : run();
    } finally {
      frame = outer;
    }
    if (outer) {
      outer.changes.push(...mine.changes);
      outer.verifications ||= mine.verifications;
    } else {
      fire(mine);
    }
    return result;
  }
  /** A change for onChange, sent once the outermost transaction commits. */
  function noteChange(change) {
    if (change.historySeq == null && !change.deleted) return;
    if (!frame) throw new Error('noteChange runs inside transact()');
    frame.changes.push(change);
  }
  const iso = () => new Date(now()).toISOString();

  // -- actors ---------------------------------------------------------------

  // project-actors.mjs: who writes, and what a writer may do.
  const { normalizeActor, actorRecord, isPersonActor, needWriter, needPerson, needRight } = createProjectActors({
    self, fail, errors: PROJECT_ERRORS, kinds: ACTOR_KINDS, idMax: PROJECT_LIMITS.relayId,
  });

  // -- lookups --------------------------------------------------------------

  function locateProject(ref) {
    const wanted = text(ref);
    if (!wanted) fail(PROJECT_ERRORS.invalid, 'project is required', { field: 'project' });
    if (wanted.toLowerCase().startsWith(PROJECT_ID_PREFIX)) {
      const row = repo.projectById(wanted);
      if (row) return row;
      const tombstone = repo.tombstoneById(wanted);
      if (tombstone) fail(PROJECT_ERRORS.deleted, 'the project was deleted', { projectId: tombstone.id, deletedAt: tombstone.deleted_at });
      const redirect = repo.redirectById(wanted);
      if (redirect) fail(PROJECT_ERRORS.moved, 'the project moved to another relay', { projectId: redirect.id, homeRelayId: redirect.home_relay_id });
      fail(PROJECT_ERRORS.notFound, 'no such project', { project: wanted });
    }
    const row = repo.projectByKey(wanted);
    if (row) return row;
    const redirect = repo.redirectByKey(wanted);
    const tombstone = repo.tombstoneByKey(wanted);
    if (redirect && (!tombstone || redirect.moved_at >= tombstone.deleted_at)) {
      fail(PROJECT_ERRORS.moved, 'the project moved to another relay', { projectId: redirect.id, homeRelayId: redirect.home_relay_id });
    }
    if (tombstone) fail(PROJECT_ERRORS.deleted, 'the project was deleted', { projectId: tombstone.id, deletedAt: tombstone.deleted_at });
    fail(PROJECT_ERRORS.notFound, 'no such project', { project: wanted });
  }

  function findMilestone(projectId, ref) {
    const wanted = text(ref);
    if (!wanted) fail(PROJECT_ERRORS.invalid, 'milestone is required', { field: 'milestone' });
    const row = wanted.toLowerCase().startsWith(MILESTONE_ID_PREFIX)
      ? repo.milestoneById(projectId, wanted)
      : repo.milestoneByKey(projectId, wanted);
    if (!row) fail(PROJECT_ERRORS.milestoneNotFound, 'no such milestone in this project', { milestone: wanted });
    return row;
  }

  function findSlice(projectId, ref) {
    const wanted = text(ref);
    if (!wanted) fail(PROJECT_ERRORS.invalid, 'slice is required', { field: 'slice' });
    const row = wanted.toLowerCase().startsWith(SLICE_ID_PREFIX)
      ? repo.sliceById(projectId, wanted)
      : repo.sliceByKey(projectId, wanted);
    if (!row) fail(PROJECT_ERRORS.sliceNotFound, 'no such slice in this project', { slice: wanted });
    return row;
  }

  function newId(prefix, taken) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = randomId(prefix);
      if (!taken(id)) return id;
    }
    throw new Error(`could not make a free ${prefix} id`);
  }

  const projectIdTaken = (id) => !!(repo.projectById(id) || repo.tombstoneById(id) || repo.redirectById(id));
  const verificationIdTaken = (id) => repo.verificationExists(id);

  // -- the write frame ----------------------------------------------------

  function lastBy(row) {
    return row ? { by: parseJson(row.actor_json), at: row.at } : { by: null, at: null };
  }

  function checkVersion(expected, row, kind, { project: { id: projectId }, actor }) {
    if (expected == null) return;
    const wanted = Number(expected);
    if (!Number.isInteger(wanted)) fail(PROJECT_ERRORS.invalid, 'version must be an integer', { field: 'version' });
    if (wanted === row.version) return;
    const last = kind === 'slice'
      ? repo.lastHistoryOfSlice(projectId, row.id)
      : kind === 'milestone'
        ? repo.lastHistoryOfMilestone(projectId, row.id)
        : repo.lastHistoryOfProject(projectId);
    const won = lastBy(last);
    const who = historyWho(won.by, self);
    fail(PROJECT_ERRORS.conflict, versionConflictText(kind, wanted, row.version, who, won.at, isPersonActor(actor)), {
      [`${kind}Id`]: row.id,
      state: row.state,
      version: row.version,
      ...won,
      ...(kind === 'slice' ? { slice: sliceView(row) } : {}),
    });
  }

  /**
   * One write: resolve the project, answer a repeated write id, then run
   * `body(ctx)` in the same transaction. `body` returns the answer; its
   * history rows go through `ctx.log`. Options: `allowArchived` (the
   * person's unarchive), `allowAgentOnClosed` (writes agents may make on a
   * done or draft project: none so far).
   */
  function write(actorInput, ref, opts, body, { allowArchived = false, allowDone = false } = {}) {
    const actor = normalizeActor(actorInput);
    needWriter(actor);
    const writeId = opts?.writeId == null ? null : limited(opts.writeId, PROJECT_LIMITS.writeId, 'writeId', { required: true });
    const queuedAt = opts?.queuedAt ? limited(opts.queuedAt, 64, 'queuedAt') : null;
    let projectId = null;
    let pastDedupe = false;
    let historySeq = null;
    // The write's first history row: onChange gets the range fromSeq..historySeq.
    let fromSeq = null;
    const at = iso();

    const run = () => transact(() => {
      const project = locateProject(ref);
      projectId = project.id;
      if (project.moving_at) fail(PROJECT_ERRORS.moving, 'the project is moving to another relay; try again later', { projectId });
      if (project.archived_at && !allowArchived) fail(PROJECT_ERRORS.archived, 'the project is archived (read-only)', { projectId });
      if (writeId) {
        const prior = repo.writeResult(project.id, writeId);
        if (prior) return { duplicate: true, outcome: parseJson(prior.outcome_json, {}) };
      }
      pastDedupe = true;
      // An importer writes to its own draft only; anywhere else, or once the
      // draft was confirmed, it is a plain agent.
      const importing = !!actor.importFor && actor.importFor === project.id && project.state === 'draft';
      const writer = importing || !actor.importFor ? actor : Object.freeze({ ...actor, importFor: '' });
      if (!isPersonActor(writer) && !importing) {
        if (project.state === 'draft') fail(PROJECT_ERRORS.draft, 'the project is a draft the owner has not confirmed', { projectId });
        if (project.state === 'done' && !allowDone) fail(PROJECT_ERRORS.done, 'the project is done', { projectId });
      }
      const ctx = {
        actor: writer,
        project,
        at,
        record: actorRecord(writer),
        log({ action, milestoneId = null, sliceId = null, before = null, after = null, actor = null }) {
          const seq = repo.insertHistory({
            project_id: project.id,
            at,
            actor_json: json(actor || ctx.record),
            action,
            milestone_id: milestoneId,
            slice_id: sliceId,
            before_json: json(before),
            after_json: json(after),
            // One write id per write: its first row carries it.
            write_id: historySeq == null ? writeId : null,
            queued_at: queuedAt,
          });
          historySeq = seq;
          fromSeq ??= seq;
          return seq;
        },
        touchProject(fields = {}) {
          repo.updateProject(project.id, { ...fields, updated_at: at });
        },
      };
      const answer = { ok: true, ...body(ctx) };
      answer.historySeq = historySeq;
      if (historySeq == null) answer.unchanged = answer.unchanged ?? true;
      else ctx.touchProject();
      if (writeId) repo.insertWriteResult(project.id, writeId, JSON.stringify({ ok: answer }), at);
      noteChange({ projectId: project.id, historySeq, fromSeq });
      return { answer };
    });

    let result;
    try {
      result = run();
    } catch (error) {
      // Rolled back: nothing moved and nothing is told.
      if (error instanceof ProjectError && writeId && projectId && pastDedupe && !LOCATION_CODES.has(error.code)) {
        try {
          repo.insertWriteResult(projectId, writeId, JSON.stringify({ error: error.toJSON() }), at);
        } catch (storeError) {
          logger?.warn?.(`[projects] could not store a refused write's outcome: ${storeError?.message || storeError}`);
        }
      }
      throw error;
    }
    if (result.duplicate) {
      const { outcome } = result;
      if (outcome?.error) {
        const repeated = new ProjectError(outcome.error.code, outcome.error.message, outcome.error.details || {});
        repeated.duplicate = true;
        throw repeated;
      }
      return { ...(outcome?.ok || {}), duplicate: true };
    }
    return result.answer;
  }

  // The owner path's write ids (project-owner-writes.mjs).
  const { ownerReplay, ownerStore, ownerWrite } = createOwnerWrites({
    repo, transact, locateProject, iso, logger,
    writeIdOf: (value) => limited(value, PROJECT_LIMITS.writeId, 'writeId', { required: true }),
    otherWrite: () => fail(PROJECT_ERRORS.invalid, 'the write id was used by another write', { field: 'writeId' }),
    storable: (error) => error instanceof ProjectError && !LOCATION_CODES.has(error.code),
  });
  const { detachGroupBySystem } = createSystemGroupDetach({ repo, transact, noteChange, iso, json });
  const { dismissWarning } = createWarningDismiss({ db, write, findSlice, needPerson, invalid: (message, field) => new ProjectError(PROJECT_ERRORS.invalid, message, { field }), conflict: (message, details) => new ProjectError(PROJECT_ERRORS.conflict, message, details) });
  const releases = createReleaseGroups({ repo, write, fail, errors: PROJECT_ERRORS, needRight, needPerson, rights: PROJECT_RIGHTS, findMilestone, findSlice, newId, // migration 0084
    checkVersion, limited, normalizeItemKey, normalizeCommit, isValidBranchName, placeAfter, progressOf, clipValue, json, limits: PROJECT_LIMITS });
  const { verifyByOwner } = createOwnerVerify({ repo, self, fail, errors: PROJECT_ERRORS, limits: PROJECT_LIMITS, normalizeActor, needPerson, write, findSlice, checkVersion, limited, normalizeCommit, parseJson, json, clipValue,
    readCommitCheck, checkOnSliceBranch, sliceCheckRepo, applySliceState, autoMerged, openDependencies, verifiedBeforeDependencyNote }); // the owner's "Mark verified…"
  const backfills = createProjectBackfill({ db, self, fail, errors: PROJECT_ERRORS, limits: PROJECT_LIMITS, rights: PROJECT_RIGHTS, write, needRight, needPerson, isPersonActor, findMilestone, // migration 0094
    normalizeItemKey, limited, normalizeCommit, normalizeBranch, normalizeTargetBranch, addSlice, addedAs: SLICE_ADDED_AS, applySliceState, readCommitCheck, mergedCheck, checkOnSliceBranch, sliceCheckRepo, mergedMarkEvidence, repo, newId, parseJson, json, clipValue });

  // -- positions --------------------------------------------------------------

  function renumberSlices(milestoneId, orderedIds = null) {
    const rows = repo.slicesOfMilestone(milestoneId);
    const ids = orderedIds || rows.map((row) => row.id);
    const current = new Map(rows.map((row) => [row.id, row.position]));
    ids.forEach((id, index) => { if (current.get(id) !== index + 1) repo.setSlicePosition(id, index + 1); });
  }

  function renumberMilestones(projectId, orderedIds = null) {
    const rows = repo.milestonesOf(projectId);
    const ids = orderedIds || rows.map((row) => row.id);
    const current = new Map(rows.map((row) => [row.id, row.position]));
    ids.forEach((id, index) => { if (current.get(id) !== index + 1) repo.setMilestonePosition(id, index + 1); });
  }

  // The ids in order with `id` placed after `afterId` (or at the end; a new
  // one on top when `onTop` says so, project-placement.mjs newOnTop).
  function placeAfter(ids, id, afterId, kindLabel, onTop = null) {
    const rest = ids.filter((other) => other !== id);
    if (!afterId) return onTop ? placeOnTop(rest, id, onTop) : [...rest, id];
    const index = rest.indexOf(afterId);
    if (index < 0) fail(PROJECT_ERRORS.invalid, `after must name a ${kindLabel} of the same list`, { field: 'after' });
    return [...rest.slice(0, index + 1), id, ...rest.slice(index + 1)];
  }

  // -- dependencies -----------------------------------------------------------

  function resolveDependencies(projectId, sliceId, list) {
    if (list == null) return [];
    if (!Array.isArray(list)) fail(PROJECT_ERRORS.invalid, 'dependsOn is a list of slices', { field: 'dependsOn' });
    if (list.length > PROJECT_LIMITS.dependsOn) fail(PROJECT_ERRORS.tooLong, `at most ${PROJECT_LIMITS.dependsOn} dependencies`, { field: 'dependsOn' });
    const ids = [];
    for (const ref of list) {
      const row = findSlice(projectId, ref);
      if (row.id === sliceId) fail(PROJECT_ERRORS.dependency, 'a slice cannot depend on itself', { slice: row.id });
      if (!ids.includes(row.id)) ids.push(row.id);
    }
    if (sliceId) {
      const graph = new Map(repo.slicesOfProject(projectId).map((row) => [row.id, parseJson(row.depends_on_json, [])]));
      graph.set(sliceId, ids);
      const seen = new Set();
      const stack = [...ids];
      while (stack.length) {
        const next = stack.pop();
        if (next === sliceId) {
          fail(PROJECT_ERRORS.dependency, 'the dependencies would make a cycle', { slice: sliceId });
        }
        if (seen.has(next)) continue;
        seen.add(next);
        stack.push(...(graph.get(next) || []));
      }
    }
    return ids;
  }

  // -- reads ----------------------------------------------------------------

  // A move left unresolved for long (project-move.mjs tells): `moveStuck`.
  let moveNote = () => null;
  function movingNote(row) {
    if (!row.moving_at) return {};
    try {
      const stuck = moveNote(row.id);
      return stuck ? { moveStuck: stuck } : {};
    } catch {
      return {};
    }
  }

  function assembleProject(row, { historyLimit = HISTORY_PAGE, milestone = null } = {}) {
    const milestones = repo.milestonesOf(row.id);
    const slices = repo.slicesOfProject(row.id);
    const pending = repo.pendingVerificationsOfProject(row.id);
    const awaiting = new Set(pending.map((item) => item.slice_id));
    const byMilestone = new Map(milestones.map((m) => [m.id, []]));
    for (const slice of slices) byMilestone.get(slice.milestone_id)?.push(slice);
    const onlyMilestone = milestone ? findMilestone(row.id, milestone).id : null;
    const current = currentMilestoneOf(milestones);
    const draft = row.state === 'draft';
    const parked = parkedIdsOf(milestones);
    const limit = Math.max(0, Math.min(HISTORY_PAGE_MAX, Number(historyLimit) || 0));
    const history = limit ? repo.historyLatest(row.id, limit).reverse().map(historyView) : [];
    const release = releases.releaseRead(row.id, milestones, slices, { parked });
    return {
      project: { ...projectView(row), ...movingNote(row), repoProposal: repoProposalView(repoProposalsOf(repo.repoHistoryOfProject(row.id)).pending) },
      progress: draft ? null : progressOf(slices.filter((slice) => !parked.has(slice.milestone_id))),
      currentMilestone: current ? { id: current.id, key: current.key, title: current.title } : null,
      milestones: milestones
        .filter((m) => !onlyMilestone || m.id === onlyMilestone)
        .map((m) => ({
          ...milestoneView(m),
          progress: draft ? null : progressOf(byMilestone.get(m.id)),
          slices: byMilestone.get(m.id).map((slice) => ({ ...sliceView(slice), awaitingOwner: awaiting.has(slice.id), releaseGroupId: release.effective.get(slice.id) || null })),
        })),
      releaseGroups: release.groups,
      links: repo.linksOf(row.id).map(linkView),
      groups: repo.groupsOf(row.id).map(groupView),
      history,
      historyBefore: history.length ? history[0].seq : null,
    };
  }

  function readProject(ref, options = {}) {
    return assembleProject(locateProject(ref), options);
  }

  /**
   * The project (and slice) a session may work on, as ids: the project
   * exists here, is not a draft, archived or moving, and the slice, when
   * given, is one of its slices. Otherwise a ProjectError. A paused project
   * is no refusal here: `paused` ({ key, pausedUntil }, else null) says so,
   * and the caller decides whether that holds a new session.
   */
  function resolveSessionRef(projectRef, sliceRef = null) {
    const row = locateProject(projectRef);
    if (row.state === 'draft') fail(PROJECT_ERRORS.draft, 'the project is a draft', { projectId: row.id });
    if (row.archived_at) fail(PROJECT_ERRORS.archived, 'the project is archived', { projectId: row.id });
    if (row.moving_at) fail(PROJECT_ERRORS.moving, 'the project is moving to another relay', { projectId: row.id });
    const slice = sliceRef == null || sliceRef === '' ? null : findSlice(row.id, sliceRef);
    const paused = row.state === 'paused' ? { key: row.key, pausedUntil: row.paused_until || null } : null;
    return { projectId: row.id, sliceId: slice ? slice.id : null, paused };
  }

  /** The keys of a project of this relay and its slice, by their ids, for a person to read; null when it is not here. */
  function sessionRefKeys(projectId, sliceId = null) {
    const row = repo.projectById(text(projectId));
    if (!row) return null;
    const slice = sliceId ? repo.sliceById(row.id, text(sliceId)) : null;
    return { project: row.key, slice: slice ? slice.key : null };
  }

  function listProjects({ includeArchived = false } = {}) {
    const rows = repo.listProjects().filter((row) => includeArchived || !row.archived_at);
    const totals = { verified: 0, total: 0 };
    const projects = rows.map((row) => {
      const milestones = repo.milestonesOf(row.id);
      const current = currentMilestoneOf(milestones);
      const draft = row.state === 'draft';
      const parked = parkedIdsOf(milestones);
      const progress = draft ? null : progressOf(repo.slicesOfProject(row.id).filter((slice) => !parked.has(slice.milestone_id)));
      if (progress && !row.archived_at) {
        totals.verified += progress.verified;
        totals.total += progress.total;
      }
      return {
        id: row.id,
        key: row.key,
        name: row.name,
        state: row.state,
        pausedUntil: row.paused_until || null,
        archived: !!row.archived_at,
        currentMilestone: current ? { id: current.id, key: current.key, title: current.title } : null,
        progress,
        updatedAt: row.updated_at,
        version: row.version,
        ...(row.moving_at ? { moving: true, ...movingNote(row) } : {}),
      };
    });
    return { projects, totals };
  }

  function readHistory(ref, { beforeSeq = null, afterSeq = null, limit = HISTORY_PAGE } = {}) {
    const row = locateProject(ref);
    const size = Math.max(1, Math.min(HISTORY_PAGE_MAX, Number(limit) || HISTORY_PAGE));
    let rows;
    if (afterSeq != null) rows = repo.historyAfter(row.id, Number(afterSeq), size);
    else if (beforeSeq != null) rows = repo.historyBefore(row.id, Number(beforeSeq), size).reverse();
    else rows = repo.historyLatest(row.id, size).reverse();
    const entries = rows.map(historyView);
    return { projectId: row.id, entries, before: entries.length ? entries[0].seq : null, after: entries.length ? entries[entries.length - 1].seq : null };
  }

  /**
   * The first `ready` slice in order whose dependencies are all verified or
   * dropped (dependencySatisfied), and what blocks the ready ones before it; slices of a parked milestone
   * are passed by; the open release groups' slices come first (their group
   * is `releaseGroup`). A draft project gives none.
   */
  function nextSlice(ref) {
    const row = locateProject(ref);
    if (row.state === 'draft') return { projectId: row.id, draft: true, slice: null, blocked: [] };
    const all = repo.slicesOfProject(row.id);
    const { slices, groupOf } = releases.nextSliceOrder(row.id, all);
    const byId = new Map(all.map((slice) => [slice.id, slice]));
    const parked = parkedIdsOf(repo.milestonesOf(row.id));
    const blocked = [];
    for (const slice of slices) {
      if (slice.state !== 'ready' || parked.has(slice.milestone_id)) continue;
      const blockers = [];
      for (const depId of parseJson(slice.depends_on_json, [])) {
        const dep = byId.get(depId);
        if (!dep) blockers.push({ id: depId, key: null, state: null, reason: 'missing' });
        else if (!dependencySatisfied(dep.state)) blockers.push({ id: dep.id, key: dep.key, state: dep.state, reason: 'not_verified' });
      }
      if (!blockers.length) return { projectId: row.id, slice: sliceView(slice), blocked, releaseGroup: groupOf(slice) };
      blocked.push({ slice: { id: slice.id, key: slice.key, title: slice.title }, blockers });
    }
    return { projectId: row.id, slice: null, blocked, releaseGroup: null };
  }

  // -- project writes ---------------------------------------------------------

  function createProject(actorInput, input = {}, opts = {}) {
    const actor = normalizeActor(actorInput);
    needWriter(actor);
    needRight(actor, PROJECT_RIGHTS.projects, 'creating a project');
    const key = normalizeProjectKey(input.key);
    const name = limited(input.name, PROJECT_LIMITS.name, 'name', { required: true });
    const goal = limited(input.goal, PROJECT_LIMITS.goal, 'goal');
    const state = input.state == null ? 'active' : text(input.state);
    if (!['active', 'draft'].includes(state)) fail(PROJECT_ERRORS.invalid, 'a new project is active or draft', { field: 'state' });
    if (state === 'draft') needPerson(actor, 'making a draft project');
    for (const field of ['repo', 'rules', 'staleDays']) {
      if (input[field] != null) needPerson(actor, `setting ${field}`);
    }
    const repoValue = normalizeRepo(input.repo);
    const rules = limited(input.rules, PROJECT_LIMITS.rules, 'rules');
    const staleDays = input.staleDays == null ? 3 : Number(input.staleDays);
    if (!Number.isInteger(staleDays) || staleDays < 1 || staleDays > 365) fail(PROJECT_ERRORS.invalid, 'staleDays is 1 to 365', { field: 'staleDays' });
    const writeId = opts.writeId == null ? null : limited(opts.writeId, PROJECT_LIMITS.writeId, 'writeId', { required: true });
    const at = iso();
    const record = actorRecord(actor);
    let seq = null;
    const answer = transact(() => {
      if (writeId) {
        // A create has no project to key its write id by: look it up alone.
        for (const row of repo.writeResultsByWriteId(writeId)) {
          const outcome = parseJson(row.outcome_json, {});
          if (outcome?.create && outcome.ok?.projectId === row.project_id) return { ...outcome.ok, duplicate: true };
        }
      }
      if (repo.projectByKey(key)) fail(PROJECT_ERRORS.keyTaken, `a project with the key "${key}" exists`, { key });
      const id = newId(PROJECT_ID_PREFIX, projectIdTaken);
      repo.insertProject({
        id,
        key,
        name,
        goal,
        state,
        paused_until: null,
        pause_note: '',
        rules_md: rules,
        repo_json: json(repoValue),
        stale_days: staleDays,
        created_by_json: json(record),
        created_at: at,
        updated_at: at,
      });
      seq = repo.insertHistory({
        project_id: id,
        at,
        actor_json: json(record),
        action: 'project.create',
        milestone_id: null,
        slice_id: null,
        before_json: null,
        after_json: json(clipValue({ key, name, goal, state, repo: repoValue, rules, staleDays })),
        write_id: writeId,
        queued_at: opts.queuedAt ? text(opts.queuedAt) : null,
      });
      const out = { ok: true, projectId: id, key, state, version: 1, historySeq: seq };
      if (writeId) repo.insertWriteResult(id, writeId, JSON.stringify({ create: true, ok: out }), at);
      noteChange({ projectId: id, historySeq: seq, fromSeq: seq });
      return out;
    });
    return answer;
  }

  /**
   * Change a project. `name` and `goal` need the `slices` right; `key`,
   * `state`, `pausedUntil`, `pauseNote`, `rules`, `repo`, `staleDays` and
   * `archived` are the person's alone.
   */
  function updateProject(actorInput, ref, changes = {}, opts = {}) {
    const ownerFields = ['key', 'state', 'pausedUntil', 'pauseNote', 'rules', 'repo', 'staleDays', 'stubFloor', 'archived'];
    const unarchiveOnly = changes.archived === false && Object.keys(changes).every((name) => name === 'archived');
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      const known = ['name', 'goal', ...ownerFields];
      const unknown = Object.keys(changes).filter((name) => !known.includes(name));
      if (unknown.length) fail(PROJECT_ERRORS.invalid, `unknown fields: ${unknown.join(', ')}`, { fields: unknown });
      if ('name' in changes || 'goal' in changes) needRight(actor, PROJECT_RIGHTS.slices, 'changing the name or goal');
      for (const field of ownerFields) if (field in changes) needPerson(actor, `changing ${field}`);
      checkVersion(opts.version, project, 'project', ctx);
      return applyProjectChanges(ctx, changes);
    }, { allowArchived: unarchiveOnly });
  }

  /**
   * The changes of a write already checked, logged as one project change.
   * `extra` goes into the row's after: a repo proposal it ends
   * (`proposalId`, `edited`). A Settings save of the waiting proposal's line
   * ends that proposal too.
   */
  function applyProjectChanges(ctx, changes, extra = {}) {
    const { project } = ctx;
    const next = {};
    if ('name' in changes) next.name = limited(changes.name, PROJECT_LIMITS.name, 'name', { required: true });
    if ('goal' in changes) next.goal = limited(changes.goal, PROJECT_LIMITS.goal, 'goal');
    if ('key' in changes) {
      next.key = normalizeProjectKey(changes.key);
      const other = repo.projectByKey(next.key);
      if (other && other.id !== project.id) fail(PROJECT_ERRORS.keyTaken, `a project with the key "${next.key}" exists`, { key: next.key });
    }
    if ('state' in changes) {
      const state = text(changes.state);
      if (!PROJECT_STATES.includes(state)) fail(PROJECT_ERRORS.invalid, 'state is draft, active, paused or done', { field: 'state' });
      if (state === 'draft' && project.state !== 'draft') fail(PROJECT_ERRORS.invalid, 'a project does not go back to draft', { field: 'state' });
      next.state = state;
      if (state !== 'paused' && project.state === 'paused') {
        next.paused_until = null;
        next.pause_note = '';
      }
    }
    const pausedAfter = (next.state || project.state) === 'paused';
    if ('pausedUntil' in changes) {
      const until = text(changes.pausedUntil);
      if (until && (!pausedAfter || Number.isNaN(Date.parse(until)))) {
        fail(PROJECT_ERRORS.invalid, 'pausedUntil is a date, on a paused project', { field: 'pausedUntil' });
      }
      next.paused_until = until ? new Date(Date.parse(until)).toISOString() : null;
    }
    if ('pauseNote' in changes) {
      if (!pausedAfter && text(changes.pauseNote)) fail(PROJECT_ERRORS.invalid, 'pauseNote is for a paused project', { field: 'pauseNote' });
      next.pause_note = limited(changes.pauseNote, PROJECT_LIMITS.pauseNote, 'pauseNote');
    }
    if ('rules' in changes) next.rules_md = limited(changes.rules, PROJECT_LIMITS.rules, 'rules');
    if ('repo' in changes) next.repo_json = json(normalizeRepo(changes.repo));
    if ('staleDays' in changes) {
      const days = Number(changes.staleDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) fail(PROJECT_ERRORS.invalid, 'staleDays is 1 to 365', { field: 'staleDays' });
      next.stale_days = days;
    }
    if ('stubFloor' in changes) {
      // A JSON number only: Number() would take true as 1 and '' or [] as 0.
      const floor = changes.stubFloor ?? 0;
      if (typeof floor !== 'number' || !Number.isInteger(floor) || floor < 0 || floor > PROJECT_LIMITS.stubFloor) fail(PROJECT_ERRORS.invalid, `stubFloor is 0 to ${PROJECT_LIMITS.stubFloor}`, { field: 'stubFloor' });
      next.stub_floor = floor;
    }
    if ('archived' in changes) next.archived_at = changes.archived ? (project.archived_at || ctx.at) : null;

    const before = {};
    const after = {};
    for (const [column, value] of Object.entries(next)) {
      if (sameValue(project[column], value)) continue;
      before[column] = column === 'repo_json' ? parseJson(project[column]) : project[column];
      after[column] = column === 'repo_json' ? parseJson(value) : value;
    }
    if (!Object.keys(after).length) return { projectId: project.id, state: project.state, version: project.version, unchanged: true };
    const version = project.version + 1;
    const columns = Object.fromEntries(Object.keys(after).map((column) => [column, next[column]]));
    repo.updateProject(project.id, { ...columns, version });
    // The checks of pending verifications were made against the old target.
    const targetChanged = 'repo_json' in after && repoTarget(before.repo_json) !== repoTarget(after.repo_json);
    const withdrawn = targetChanged ? repo.withdrawProjectVerifications(project.id, ctx.at) : 0;
    // The Inbox leaves out an archived project's verifications.
    if ('archived_at' in after) moved(repo.pendingVerificationsOfProject(project.id).length);
    const diff = changedFields(before, after);
    const action = 'archived_at' in after ? (after.archived_at ? 'project.archive' : 'project.unarchive') : 'project.update';
    let ended = extra;
    if ('repo_json' in after && !('proposalId' in extra)) {
      const { pending } = repoProposalsOf(repo.repoHistoryOfProject(project.id));
      if (pending && sameRepoLine(pending, after.repo_json)) ended = { proposalId: pending.proposalId };
    }
    if ('proposalId' in ended) moved(true);
    ctx.log({ action, before: diff.before, after: { ...diff.after, ...ended, ...(withdrawn ? { verificationsWithdrawn: withdrawn } : {}) } });
    return { projectId: project.id, state: next.state || project.state, version, ...(withdrawn ? { verificationsWithdrawn: withdrawn } : {}) };
  }

  /** Delete a project and every row of it (the person's alone, confirmed); a tombstone stays. The change names its groups, read before the rows go. */
  function deleteProject(actorInput, ref, { confirm = false } = {}) {
    const actor = normalizeActor(actorInput);
    needPerson(actor, 'deleting a project');
    if (confirm !== true) fail(PROJECT_ERRORS.invalid, 'deleting a project needs confirm: true', { field: 'confirm' });
    const at = iso();
    return transact(() => {
      const project = locateProject(ref);
      if (project.moving_at) fail(PROJECT_ERRORS.moving, 'the project is moving to another relay; try again later', { projectId: project.id });
      // A draft's import card goes with it.
      moved(repo.pendingVerificationsOfProject(project.id).length || project.state === 'draft');
      noteChange({ projectId: project.id, projectKey: project.key, historySeq: null, deleted: true, actor: actorRecord(actor), groups: repo.groupsOf(project.id) });
      repo.deleteProjectRows(project.id);
      repo.insertTombstone(project.id, project.key, at);
      return { ok: true, projectId: project.id, key: project.key, deleted: true, deletedAt: at };
    });
  }

  // -- a move to another relay (project-move.mjs) ------------------------------
  //
  // The rows only: project-move.mjs checks the other relay, the shape and its
  // journal, and runs these inside its own transact() with them. History
  // names ids and relay ids only.

  function moveHistory(projectId, at, action, after, relayId) {
    return repo.insertHistory({
      project_id: projectId,
      at,
      actor_json: json({ kind: 'person', relayId, conversationId: null, calledAs: null, relayName: '' }),
      action,
      milestone_id: null,
      slice_id: null,
      before_json: null,
      after_json: json(after),
      write_id: null,
      queued_at: null,
    });
  }

  const moves = Object.freeze({
    /** Every row of the project as stored, or null. */
    rowsOf(projectId) {
      const project = repo.projectById(projectId);
      if (!project) return null;
      return {
        project,
        milestones: repo.milestonesOf(projectId),
        slices: repo.slicesOfProject(projectId),
        links: repo.linksOf(projectId),
        groups: repo.groupsOf(projectId),
        history: repo.historyOfProject(projectId),
        writeResults: repo.writeResultsOfProject(projectId),
        verifications: repo.verificationsOfProject(projectId),
        ...releases.moveRows(projectId),
      };
    },
    /** The person marks the project moving: writes answer PROJECT_MOVING from here on, reads answer. */
    start(actorInput, ref, { moveId, toRelayId }) {
      needPerson(normalizeActor(actorInput), 'moving a project');
      const at = iso();
      const project = locateProject(ref);
      if (project.moving_at) fail(PROJECT_ERRORS.moving, 'the project is moving to another relay already', { projectId: project.id });
      repo.updateProject(project.id, { moving_at: at });
      noteChange({ projectId: project.id, historySeq: moveHistory(project.id, at, 'project.move_start', { moveId, toRelayId }, self) });
      return { ...project, moving_at: at };
    },
    /**
     * The move did not happen: the project takes writes here again. `note`:
     * the reason the other relay's person gave for a Refuse.
     */
    end(projectId, { moveId, toRelayId, code = null, note = null }) {
      const project = repo.projectById(projectId);
      if (!project?.moving_at) return false;
      repo.updateProject(projectId, { moving_at: null });
      const after = { moveId, toRelayId, code, ...(typeof note === 'string' ? { note } : {}) };
      noteChange({ projectId, historySeq: moveHistory(projectId, iso(), 'project.move_end', after, self) });
      return true;
    },
    /** The other relay holds it: every row goes, a redirect to it stays. */
    commit(projectId, { toRelayId }) {
      const project = repo.projectById(projectId);
      if (!project) return false;
      moved(repo.pendingVerificationsOfProject(projectId).length);
      repo.deleteProjectRows(projectId);
      repo.insertRedirect(projectId, project.key, toRelayId, iso());
      noteChange({ projectId, projectKey: project.key, historySeq: null, deleted: true, movedTo: toRelayId });
      return true;
    },
    /** What of `rows` this relay holds already: { field, id } (a key: field 'key'), or null. */
    clash(rows) {
      const { project } = rows;
      if (repo.projectById(project.id)) return { field: 'project', id: project.id };
      if (repo.projectByKey(project.key)) return { field: 'key', id: project.key };
      const milestone = rows.milestones.find((row) => repository.milestoneIdTaken(row.id));
      if (milestone) return { field: 'milestone', id: milestone.id };
      const slice = rows.slices.find((row) => repository.sliceIdTaken(row.id));
      if (slice) return { field: 'slice', id: slice.id };
      const verification = rows.verifications.find((row) => repository.verificationExists(row.id));
      return verification ? { field: 'verification', id: verification.id } : releases.moveClash(rows, repository);
    },
    /** Rows another relay sent (checked by the caller) land here; a redirect or tombstone of the id goes. */
    insert(rows, { moveId, fromRelayId }) {
      const { project } = rows;
      repo.deleteRedirect(project.id);
      repo.deleteTombstone(project.id);
      repo.importProject(project);
      for (const row of rows.milestones) repo.importMilestone(row);
      for (const row of rows.slices) repo.importSlice(row);
      for (const row of rows.links) repo.insertLink(row);
      for (const row of rows.groups) repo.insertGroup(project.id, row.relay_id, row.group_id, row.added_by_json, row.added_at);
      for (const row of rows.history) repo.insertHistory(row);
      for (const row of rows.writeResults) repo.insertWriteResult(project.id, row.write_id, row.outcome_json, row.at);
      for (const row of rows.verifications) repo.importVerification(row);
      releases.moveInsert(rows);
      moved(rows.verifications.some((row) => row.state === 'pending'));
      const seq = moveHistory(project.id, iso(), 'project.move_in', { moveId, fromRelayId }, fromRelayId);
      noteChange({ projectId: project.id, historySeq: seq });
      return seq;
    },
    /** `(projectId) → {since, toRelayId} | null`: the note a long-unresolved move shows. */
    setNote(fn) {
      moveNote = typeof fn === 'function' ? fn : () => null;
    },
  });

  // -- an import's draft (project-import.mjs) ----------------------------------
  //
  // The write frame and the rows; the import's rule is project-import.mjs's.
  // Only the importer of the draft gets past `own`.

  function importWrite(actorInput, ref, opts, body) {
    return write(actorInput, ref, opts, (ctx) => {
      if (!ctx.actor.importFor) fail(PROJECT_ERRORS.importOnly, 'only the import session writes this way, to its own draft', { projectId: ctx.project.id });
      return body(ctx);
    });
  }

  const imports = Object.freeze({
    /**
     * A slice's state as the importer claims it (`input` as setSliceState's;
     * `opts.commitCheck` the check of `input.commit`).
     * `decide({ slice, claim, check, repoValue, record, at })` answers
     * { next, extra } (the row's new fields and history's) or null for no
     * change. Logged as slice.import.
     */
    sliceState(actorInput, ref, sliceRef, input, opts, decide) {
      return importWrite(actorInput, ref, opts, (ctx) => {
        const state = text(input?.state);
        if (!SLICE_STATES.includes(state)) fail(PROJECT_ERRORS.invalid, `state is one of ${SLICE_STATES.join(', ')}`, { field: 'state' });
        const claim = {
          state,
          note: limited(input.note, PROJECT_LIMITS.note, 'note'),
          checkNote: limited(input.checkNote, PROJECT_LIMITS.checkNote, 'checkNote'),
          commit: normalizeCommit(input.commit),
          branch: normalizeBranch(input.branch),
        };
        const slice = findSlice(ctx.project.id, sliceRef);
        checkVersion(opts.version, slice, 'slice', ctx);
        const check = claim.commit ? readCommitCheck(opts.commitCheck, { relayId: ctx.actor.relayId, commit: claim.commit }) : null;
        const decided = decide({ slice, claim, check, repoValue: parseJson(ctx.project.repo_json), record: ctx.record, at: ctx.at });
        if (!decided) return { sliceId: slice.id, state: slice.state, version: slice.version, unchanged: true };
        const milestone = repo.milestoneById(ctx.project.id, slice.milestone_id);
        return applySliceState(ctx, slice, milestone, decided.next, decided.extra, 'slice.import');
      });
    },
    /** The importer is done: one history row the owner's card reads. */
    propose(actorInput, ref, opts) {
      return importWrite(actorInput, ref, opts, (ctx) => {
        ctx.log({ action: 'project.propose', after: { proposed: true } });
        moved(true);
        return { projectId: ctx.project.id, proposed: true };
      });
    },
    /** Inside transact(): the owner's Inbox reloads after the commit (its import card). */
    inboxChanged() {
      moved(true);
    },
  });

  // -- milestones -------------------------------------------------------------

  function addMilestone(actorInput, ref, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'adding a milestone');
      checkVersion(opts.version, project, 'project', ctx);
      const key = normalizeItemKey(input.key, 'milestone key');
      if (repo.milestoneByKey(project.id, key)) fail(PROJECT_ERRORS.keyTaken, `a milestone with the key "${key}" exists`, { key });
      const title = limited(input.title, PROJECT_LIMITS.title, 'title', { required: true });
      const goal = limited(input.goal, PROJECT_LIMITS.goal, 'goal');
      const existing = repo.milestonesOf(project.id).map((m) => m.id);
      const afterId = input.after ? findMilestone(project.id, input.after).id : null;
      const id = newId(MILESTONE_ID_PREFIX, (candidate) => !!repo.milestoneById(project.id, candidate));
      repo.insertMilestone({ id, project_id: project.id, position: existing.length + 1, key, title, goal, created_at: ctx.at, updated_at: ctx.at });
      renumberMilestones(project.id, placeAfter([...existing, id], id, afterId, 'milestone', newOnTop(newItemsAt, 'milestones', ctx.actor, opts)));
      const version = project.version + 1;
      ctx.touchProject({ version });
      ctx.log({ action: 'milestone.add', milestoneId: id, after: clipValue({ key, title, goal }) });
      return { projectId: project.id, milestoneId: id, state: 'open', version: 1, projectVersion: version };
    });
  }

  function updateMilestone(actorInput, ref, milestoneRef, changes = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'changing a milestone');
      const unknown = Object.keys(changes).filter((name) => !['key', 'title', 'goal'].includes(name));
      if (unknown.length) fail(PROJECT_ERRORS.invalid, `unknown fields: ${unknown.join(', ')}`, { fields: unknown });
      const milestone = findMilestone(project.id, milestoneRef);
      checkVersion(opts.version, milestone, 'milestone', ctx);
      const next = {};
      if ('key' in changes) {
        next.key = normalizeItemKey(changes.key, 'milestone key');
        const other = repo.milestoneByKey(project.id, next.key);
        if (other && other.id !== milestone.id) fail(PROJECT_ERRORS.keyTaken, `a milestone with the key "${next.key}" exists`, { key: next.key });
        // A closed milestone keeps its key: history, release notes and links
        // name it by that key. Its title and goal may still change.
        if (milestone.state === 'closed' && next.key !== milestone.key) {
          fail(PROJECT_ERRORS.milestoneClosed, 'the milestone is closed: its key stays (title and goal may change)', { milestoneId: milestone.id, field: 'key' });
        }
      }
      if ('title' in changes) next.title = limited(changes.title, PROJECT_LIMITS.title, 'title', { required: true });
      if ('goal' in changes) next.goal = limited(changes.goal, PROJECT_LIMITS.goal, 'goal');
      const before = Object.fromEntries(Object.keys(next).map((name) => [name, milestone[name]]));
      const diff = changedFields(before, next);
      if (!Object.keys(diff.after).length) return { milestoneId: milestone.id, state: milestone.state, version: milestone.version, unchanged: true };
      const version = milestone.version + 1;
      repo.updateMilestone(milestone.id, { ...next, version, updated_at: ctx.at });
      ctx.log({ action: 'milestone.update', milestoneId: milestone.id, before: diff.before, after: diff.after });
      return { milestoneId: milestone.id, state: milestone.state, version };
    });
  }

  /** The milestones in a new order: the full list of their ids, with the project's version. */
  function reorderMilestones(actorInput, ref, orderedRefs, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'reordering milestones');
      const current = repo.milestonesOf(project.id).map((m) => m.id);
      checkVersion(opts.version, project, 'project', ctx);
      if (!Array.isArray(orderedRefs)) fail(PROJECT_ERRORS.invalid, 'order is the full list of milestones', { field: 'order' });
      const ids = orderedRefs.map((item) => findMilestone(project.id, item).id);
      if (ids.length !== current.length || new Set(ids).size !== ids.length || ids.some((id) => !current.includes(id))) {
        fail(PROJECT_ERRORS.conflict, 'the list differs from the project\'s milestones', {
          state: project.state, version: project.version, order: current, ...lastBy(repo.lastHistoryOfProject(project.id)),
        });
      }
      if (sameValue(ids, current)) return { projectId: project.id, state: project.state, version: project.version, unchanged: true };
      renumberMilestones(project.id, ids);
      const version = project.version + 1;
      ctx.touchProject({ version });
      ctx.log({ action: 'milestone.reorder', before: { order: current }, after: { order: ids } });
      return { projectId: project.id, state: project.state, version, order: ids };
    });
  }

  /**
   * Close a milestone (the `milestones` right): every slice verified or
   * dropped and none awaiting the owner. Pending commit checks do not block;
   * the answer lists them. An empty milestone only the person closes; a
   * parked one is unparked first.
   */
  function closeMilestone(actorInput, ref, milestoneRef, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.milestones, 'closing a milestone');
      const milestone = findMilestone(project.id, milestoneRef);
      checkVersion(opts.version, milestone, 'milestone', ctx);
      if (milestone.state === 'closed') return { milestoneId: milestone.id, state: 'closed', version: milestone.version, unchanged: true };
      if (milestone.state === 'parked') fail(PROJECT_ERRORS.milestoneParked, 'the milestone is parked; unpark it first', { milestoneId: milestone.id });
      const slices = repo.slicesOfMilestone(milestone.id);
      if (!slices.length) needPerson(actor, 'closing an empty milestone');
      const open = slices.filter((slice) => !['verified', 'dropped'].includes(slice.state));
      if (open.length) {
        const names = open.map((slice) => `${slice.key} (${slice.state})`).join(', ');
        fail(PROJECT_ERRORS.milestoneNotDone, `open slices: ${names}`, {
          milestoneId: milestone.id,
          open: open.map((slice) => ({ id: slice.id, key: slice.key, title: slice.title, state: slice.state })),
        });
      }
      const sliceIds = new Set(slices.map((slice) => slice.id));
      const awaiting = repo.pendingVerificationsOfProject(project.id).filter((item) => sliceIds.has(item.slice_id));
      if (awaiting.length) {
        fail(PROJECT_ERRORS.milestoneNotDone, 'a verification waits on the owner', {
          milestoneId: milestone.id,
          awaitingOwner: awaiting.map((item) => ({ id: item.slice_id, verificationId: item.id })),
        });
      }
      const version = milestone.version + 1;
      repo.updateMilestone(milestone.id, { state: 'closed', closed_by_json: json(ctx.record), closed_at: ctx.at, version, updated_at: ctx.at });
      ctx.log({ action: 'milestone.close', milestoneId: milestone.id, before: { state: 'open' }, after: { state: 'closed' } });
      const pendingChecks = slices.filter((slice) => slice.state === 'verified' && slice.commit_check === 'pending')
        .map((slice) => ({ id: slice.id, key: slice.key }));
      return { milestoneId: milestone.id, state: 'closed', version, pendingChecks };
    });
  }

  function reopenMilestoneRow(ctx, milestone) {
    const version = milestone.version + 1;
    repo.updateMilestone(milestone.id, { state: 'open', closed_by_json: null, closed_at: null, version, updated_at: ctx.at });
    ctx.log({ action: 'milestone.reopen', milestoneId: milestone.id, before: { state: 'closed' }, after: { state: 'open' } });
    return version;
  }

  function reopenMilestone(actorInput, ref, milestoneRef, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      needPerson(ctx.actor, 'reopening a milestone');
      const milestone = findMilestone(ctx.project.id, milestoneRef);
      checkVersion(opts.version, milestone, 'milestone', ctx);
      if (milestone.state !== 'closed') return { milestoneId: milestone.id, state: milestone.state, version: milestone.version, unchanged: true };
      return { milestoneId: milestone.id, state: 'open', version: reopenMilestoneRow(ctx, milestone) };
    });
  }

  /**
   * Park an open milestone or unpark a parked one (the `milestones` right):
   * a parked milestone counts nowhere, so taking work out of the progress is
   * as much the owner's grant as closing it. A closed milestone is reopened
   * before it is parked.
   */
  function setMilestoneParked(actorInput, ref, milestoneRef, parked, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.milestones, parked ? 'parking a milestone' : 'unparking a milestone');
      const milestone = findMilestone(project.id, milestoneRef);
      checkVersion(opts.version, milestone, 'milestone', ctx);
      const [from, to] = parked ? ['open', 'parked'] : ['parked', 'open'];
      if (milestone.state === to) return { milestoneId: milestone.id, state: to, version: milestone.version, unchanged: true };
      if (milestone.state !== from) fail(PROJECT_ERRORS.milestoneClosed, 'the milestone is closed', { milestoneId: milestone.id });
      const version = milestone.version + 1;
      repo.updateMilestone(milestone.id, { state: to, version, updated_at: ctx.at });
      ctx.log({ action: parked ? 'milestone.park' : 'milestone.unpark', milestoneId: milestone.id, before: { state: from }, after: { state: to } });
      return { milestoneId: milestone.id, state: to, version };
    });
  }

  // -- slices: structure ------------------------------------------------------

  function addSlice(actorInput, ref, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'adding a slice');
      const milestone = findMilestone(project.id, input.milestone);
      if (milestone.state === 'closed') fail(PROJECT_ERRORS.milestoneClosed, 'the milestone is closed', { milestoneId: milestone.id });
      checkVersion(opts.version, milestone, 'milestone', ctx);
      const key = normalizeItemKey(input.key, 'slice key');
      if (repo.sliceByKey(project.id, key)) fail(PROJECT_ERRORS.keyTaken, `a slice with the key "${key}" exists`, { key });
      const title = limited(input.title, PROJECT_LIMITS.title, 'title', { required: true });
      const notes = limited(input.notes, PROJECT_LIMITS.notes, 'notes');
      const specRef = limited(input.specRef, PROJECT_LIMITS.ref, 'specRef');
      const state = input.state == null ? 'planned' : text(input.state);
      if (!['planned', 'ready'].includes(state)) fail(PROJECT_ERRORS.invalid, 'a new slice is planned or ready', { field: 'state' });
      const dependsOn = resolveDependencies(project.id, null, input.dependsOn);
      const targetBranch = normalizeTargetBranch(input.targetBranch);
      const existing = repo.slicesOfMilestone(milestone.id).map((slice) => slice.id);
      const afterId = input.after ? findSlice(project.id, input.after).id : null;
      if (afterId && !existing.includes(afterId)) fail(PROJECT_ERRORS.invalid, 'after must name a slice of that milestone', { field: 'after' });
      const id = newId(SLICE_ID_PREFIX, (candidate) => !!repo.sliceById(project.id, candidate));
      repo.insertSlice({
        id,
        project_id: project.id,
        milestone_id: milestone.id,
        position: existing.length + 1,
        key,
        title,
        state,
        owner_verifies: input.ownerVerifies ? 1 : 0,
        depends_on_json: json(dependsOn),
        notes_md: notes,
        spec_ref: specRef,
        created_at: ctx.at,
        updated_at: ctx.at,
      });
      if (targetBranch) repo.updateSlice(id, { target_branch: targetBranch });
      renumberSlices(milestone.id, placeAfter([...existing, id], id, afterId, 'slice', newOnTop(newItemsAt, 'slices', ctx.actor, opts, milestone.id)));
      repo.updateMilestone(milestone.id, { version: milestone.version + 1, updated_at: ctx.at });
      const as = opts?.[SLICE_ADDED_AS] || null;
      ctx.log({
        action: 'slice.add',
        milestoneId: milestone.id,
        sliceId: id,
        after: clipValue({ key, title, state, ownerVerifies: !!input.ownerVerifies, dependsOn, notes, specRef, ...(targetBranch ? { targetBranch } : {}), ...(as?.after || {}) }),
        ...(as?.by ? { actor: as.by } : {}),
      });
      return { sliceId: id, milestoneId: milestone.id, state, version: 1, milestoneVersion: milestone.version + 1 };
    });
  }

  /**
   * Change a slice's own fields (the `slices` right): key, title, notes,
   * specRef, dependsOn, targetBranch. `ownerVerifies` only the person changes.
   */
  function editSlice(actorInput, ref, sliceRef, changes = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      const known = ['key', 'title', 'notes', 'specRef', 'dependsOn', 'ownerVerifies', 'targetBranch'];
      const unknown = Object.keys(changes).filter((name) => !known.includes(name));
      if (unknown.length) fail(PROJECT_ERRORS.invalid, `unknown fields: ${unknown.join(', ')}`, { fields: unknown });
      needRight(actor, PROJECT_RIGHTS.slices, 'changing a slice');
      if ('ownerVerifies' in changes) needPerson(actor, 'changing "owner verifies"');
      const slice = findSlice(project.id, sliceRef);
      checkVersion(opts.version, slice, 'slice', ctx);
      const next = {};
      if ('key' in changes) {
        next.key = normalizeItemKey(changes.key, 'slice key');
        const other = repo.sliceByKey(project.id, next.key);
        if (other && other.id !== slice.id) fail(PROJECT_ERRORS.keyTaken, `a slice with the key "${next.key}" exists`, { key: next.key });
      }
      if ('title' in changes) next.title = limited(changes.title, PROJECT_LIMITS.title, 'title', { required: true });
      if ('notes' in changes) next.notes_md = limited(changes.notes, PROJECT_LIMITS.notes, 'notes');
      if ('specRef' in changes) next.spec_ref = limited(changes.specRef, PROJECT_LIMITS.ref, 'specRef');
      if ('dependsOn' in changes) next.depends_on_json = json(resolveDependencies(project.id, slice.id, changes.dependsOn));
      if ('ownerVerifies' in changes) next.owner_verifies = changes.ownerVerifies ? 1 : 0;
      if ('targetBranch' in changes) next.target_branch = normalizeTargetBranch(changes.targetBranch);
      const beforeFields = sliceFields(slice);
      const afterFields = sliceFields({ ...slice, ...next });
      const diff = changedFields(beforeFields, afterFields);
      if (!Object.keys(diff.after).length) return { sliceId: slice.id, state: slice.state, version: slice.version, unchanged: true };
      const version = slice.version + 1;
      repo.updateSlice(slice.id, { ...next, version, updated_at: ctx.at });
      // A pending verification was asked for the slice as it was defined:
      // a change of what it is ends it. Notes, key and dependencies do not.
      const redefined = SLICE_DEFINING_COLUMNS.some((column) => column in next && !sameValue(slice[column], next[column]));
      const withdrawn = redefined ? repo.withdrawVerifications(project.id, slice.id, ctx.at) : 0;
      ctx.log({
        action: 'slice.update',
        milestoneId: slice.milestone_id,
        sliceId: slice.id,
        before: diff.before,
        after: { ...diff.after, ...(withdrawn ? { verificationsWithdrawn: withdrawn } : {}) },
      });
      return { sliceId: slice.id, state: slice.state, version, ...(withdrawn ? { verificationsWithdrawn: withdrawn } : {}) };
    });
  }

  /**
   * Add a dated, signed paragraph at the end of a slice's notes. It needs no
   * right: it takes nothing away, as a link does not. The whole notes stay
   * under the notes limit; over it, the refusal says how much room is left.
   * Read and written in one transaction, so two appends both land.
   */
  function appendSliceNote(actorInput, ref, sliceRef, note, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      // A line that opens like a signature (_ or * before a digit) is escaped, so it cannot pass for one,
      // also behind or with invisible characters (zero-width, word joiner, bidi controls, ...).
      const paragraph = text(note).replace(SIGNATURE_LOOK_ALIKE, '$1\\$2');
      if (!paragraph) fail(PROJECT_ERRORS.invalid, 'append_note is required: the paragraph to add', { field: 'append_note' });
      const slice = findSlice(project.id, sliceRef);
      checkVersion(opts.version, slice, 'slice', ctx);
      const record = ctx.record;
      const who = record.kind === 'person'
        ? 'the owner'
        : `agent ${record.conversationId || 'unknown'}${record.relayName ? ` on ${record.relayName}` : ''}`;
      const when = `${ctx.at.slice(0, 16).replace('T', ' ')}Z`;
      const before = slice.notes_md || '';
      const after = `${before ? `${before.replace(/\s+$/, '')}\n\n` : ''}_${when}, ${who}:_ ${paragraph}`;
      const max = PROJECT_LIMITS.notes;
      if (after.length > max) {
        const remaining = Math.max(0, max - (after.length - paragraph.length));
        fail(PROJECT_ERRORS.tooLong, `the notes would be ${after.length} characters, over the limit of ${max}: ${remaining} characters are left for the paragraph`, {
          field: 'append_note', max, remaining,
        });
      }
      const version = slice.version + 1;
      repo.updateSlice(slice.id, { notes_md: after, version, updated_at: ctx.at });
      const diff = changedFields(sliceFields(slice), sliceFields({ ...slice, notes_md: after }));
      ctx.log({ action: 'slice.update', milestoneId: slice.milestone_id, sliceId: slice.id, before: diff.before, after: { ...diff.after, appended: true } });
      return { sliceId: slice.id, state: slice.state, version, notesLength: after.length, notesRemaining: max - after.length };
    });
  }

  /**
   * Move a slice into another milestone of its project, or within its own
   * (`after` a slice there, else at the end; within its own milestone only
   * with `after`). The slice keeps its id, state, history, links, checks,
   * usage and dependencies. Rights: `slices`, and `milestones` as well when
   * it leaves an open milestone for a parked one (that takes it out of the
   * progress, like parking). A closed milestone on either side refuses a move
   * between milestones; within a closed milestone the order may change, as
   * with a reorder. Only a move between milestones raises the slice's
   * version; both milestones' versions rise. Options: `version` (the
   * slice's), `milestoneVersion` (the target milestone's).
   */
  function moveSlice(actorInput, ref, sliceRef, { milestone: milestoneRef = null, after = null } = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'moving a slice');
      const slice = findSlice(project.id, sliceRef);
      checkVersion(opts.version, slice, 'slice', ctx);
      const from = repo.milestoneById(project.id, slice.milestone_id);
      const to = milestoneRef ? findMilestone(project.id, milestoneRef) : from;
      const across = to.id !== from.id;
      const targetIds = repo.slicesOfMilestone(to.id).map((row) => row.id);
      if (opts.milestoneVersion != null) {
        const wanted = Number(opts.milestoneVersion);
        if (!Number.isInteger(wanted)) fail(PROJECT_ERRORS.invalid, 'milestoneVersion must be an integer', { field: 'milestoneVersion' });
        if (wanted !== to.version) {
          fail(PROJECT_ERRORS.conflict, `the milestone changed since version ${wanted}`, {
            milestoneId: to.id,
            state: to.state,
            version: to.version,
            order: targetIds,
            ...lastBy(repo.lastHistoryOfMilestone(project.id, to.id)),
          });
        }
      }
      if (across && from.state === 'closed') fail(PROJECT_ERRORS.milestoneClosed, 'the slice\'s milestone is closed', { milestoneId: from.id, side: 'from' });
      if (across && to.state === 'closed') fail(PROJECT_ERRORS.milestoneClosed, 'the milestone is closed', { milestoneId: to.id, side: 'to' });
      if (across && to.state === 'parked' && from.state !== 'parked') needRight(actor, PROJECT_RIGHTS.milestones, 'moving a slice into a parked milestone');
      const unchanged = () => ({ sliceId: slice.id, state: slice.state, version: slice.version, milestoneId: from.id, unchanged: true });
      if (!across && !after) return unchanged();
      const afterId = after ? findSlice(project.id, after).id : null;
      if (afterId && (afterId === slice.id || !targetIds.includes(afterId))) fail(PROJECT_ERRORS.invalid, 'after must name another slice of that milestone', { field: 'after' });
      const order = placeAfter(targetIds, slice.id, afterId, 'slice');
      if (!across && sameValue(order, targetIds)) return unchanged();
      const version = across ? slice.version + 1 : slice.version;
      if (across) {
        repo.updateSlice(slice.id, { milestone_id: to.id, version, updated_at: ctx.at });
        renumberSlices(from.id);
        repo.updateMilestone(from.id, { version: from.version + 1, updated_at: ctx.at });
      }
      renumberSlices(to.id, order);
      const milestoneVersion = to.version + 1;
      repo.updateMilestone(to.id, { version: milestoneVersion, updated_at: ctx.at });
      const position = order.indexOf(slice.id) + 1;
      ctx.log({
        action: 'slice.move',
        milestoneId: to.id,
        sliceId: slice.id,
        before: { milestoneId: from.id, position: slice.position },
        after: { milestoneId: to.id, position },
      });
      return { sliceId: slice.id, state: slice.state, version, milestoneId: to.id, milestoneVersion, fromMilestoneId: from.id, position };
    });
  }

  /** A milestone's slices in a new order: its full list of slice ids, with the milestone's version. */
  function reorderSlices(actorInput, ref, milestoneRef, orderedRefs, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'reordering slices');
      const milestone = findMilestone(project.id, milestoneRef);
      const current = repo.slicesOfMilestone(milestone.id).map((row) => row.id);
      const conflict = (message) => fail(PROJECT_ERRORS.conflict, message, {
        milestoneId: milestone.id,
        state: milestone.state,
        version: milestone.version,
        order: current,
        ...lastBy(repo.lastHistoryOfMilestone(project.id, milestone.id)),
      });
      if (opts.version != null && Number(opts.version) !== milestone.version) conflict(`the milestone changed since version ${opts.version}`);
      if (!Array.isArray(orderedRefs)) fail(PROJECT_ERRORS.invalid, 'order is the milestone\'s full list of slices', { field: 'order' });
      const ids = orderedRefs.map((item) => findSlice(project.id, item).id);
      if (ids.length !== current.length || new Set(ids).size !== ids.length || ids.some((id) => !current.includes(id))) {
        conflict('the list differs from the milestone\'s slices');
      }
      if (sameValue(ids, current)) return { milestoneId: milestone.id, state: milestone.state, version: milestone.version, unchanged: true };
      renumberSlices(milestone.id, ids);
      const version = milestone.version + 1;
      repo.updateMilestone(milestone.id, { version, updated_at: ctx.at });
      ctx.log({ action: 'slice.reorder', milestoneId: milestone.id, before: { order: current }, after: { order: ids } });
      return { milestoneId: milestone.id, state: milestone.state, version, order: ids };
    });
  }

  // -- slices: the state machine ----------------------------------------------

  function mayAct(rule, actor, slice) {
    switch (rule.who) {
      case 'any':
        return null;
      case 'claimer':
        if (isPersonActor(actor) || sameLineage(actor, parseJson(slice.claimed_json))) return null;
        return [PROJECT_ERRORS.notClaimer, 'only the session that claimed the slice, or the owner, gives it back'];
      case 'same_implementer':
        if (sameLineage(actor, parseJson(slice.implemented_json))) return null;
        return [PROJECT_ERRORS.notImplementer, 'only the session that set it implemented updates its evidence'];
      case 'slices':
        if (isPersonActor(actor) || actor.rights.has(PROJECT_RIGHTS.slices)) return null;
        return [PROJECT_ERRORS.rightRequired, 'dropping a slice or taking it back needs the agent right "slices"', { right: PROJECT_RIGHTS.slices }];
      case 'person':
        if (isPersonActor(actor)) return null;
        return [PROJECT_ERRORS.ownerOnly, OWNER_ONLY_MOVE_TEXT];
      case 'verify':
        return null;
      default:
        return [PROJECT_ERRORS.transition, 'not allowed'];
    }
  }

  // Who may correct another session's implemented evidence: the owner, or
  // an agent with the right to plan.
  function correctionRefusal(actor) {
    if (isPersonActor(actor) || actor.rights.has(PROJECT_RIGHTS.slices)) return null;
    return [PROJECT_ERRORS.rightRequired, 'correcting the implemented commit or branch of another session\'s work needs the agent right "slices"', { right: PROJECT_RIGHTS.slices }];
  }

  // An agent's `verified`: every evidence rule, in this order. Answers the
  // stored check (null on a project without a repo).
  function verifyEvidence(actor, slice, { implementers, implementedBefore, checkNote, commit, repoValue, commitCheck }) {
    if (!Array.isArray(actor.lineage) || actor.lineageUnknown) {
      const why = actor.lineageNote ? ` (${actor.lineageNote})` : '';
      fail(PROJECT_ERRORS.lineageUnknown, `the calling session's ancestors could not be read${why}; ask another session or the owner to verify`, { sliceId: slice.id });
    }
    const identities = [{ relayId: actor.relayId, conversationId: actor.conversationId }, ...actor.lineage];
    const workers = implementedBefore ? [...implementers, implementedBefore] : implementers;
    if (workers.some((item) => identities.some((identity) => sameLineage(item, identity)))) {
      fail(PROJECT_ERRORS.sameSession, 'a session that implemented this slice, or one of its line, cannot verify it; ask another session or the owner', { sliceId: slice.id });
    }
    if (!checkNote) fail(PROJECT_ERRORS.noteRequired, 'verifying needs a check note', { field: 'checkNote' });
    if (!repoValue) return null;
    if (!commit) fail(PROJECT_ERRORS.evidenceRequired, 'the project has a repo: pass the commit', { fields: ['commit'] });
    const check = readCommitCheck(commitCheck, { relayId: actor.relayId, commit });
    if (!check) {
      fail(PROJECT_ERRORS.evidenceRequired, 'the project has a repo: the commit check of the verifying session\'s relay is missing', { fields: ['commitCheck'] });
    }
    // An old time is a queued call's; one ahead of this clock is no check made yet.
    if (Date.parse(check.checkedAt) > now() + COMMIT_CHECK_FUTURE_MS) {
      fail(PROJECT_ERRORS.evidenceRequired, 'the commit check is not usable: check time is in the future', { fields: ['commitCheck'], detail: 'check time is in the future' });
    }
    needSliceBranch(check, repoValue, slice);
    if (check.result === 'missing' || check.result === 'not_on_target') {
      fail(PROJECT_ERRORS.commitCheckFailed, `the commit check failed: ${check.evidence}`, { sliceId: slice.id, state: slice.state, version: slice.version, check });
    }
    return check;
  }

  // External evidence (project-external-evidence.mjs): its record, or null
  // without one. Its check (opts.externalCheck) never is the project's.
  function externalOf(project, input, commit, check, relayId) {
    if (input == null) return null;
    const read = readExternalEvidence(input, { noteMax: PROJECT_LIMITS.checkNote });
    if (read.error) fail(PROJECT_ERRORS.invalid, read.error, { field: read.field });
    // The project's own repository is never external: its commits take its own check.
    if (isProjectRepo(read.value.repo, parseJson(project.repo_json)?.url)) {
      fail(PROJECT_ERRORS.invalid, 'repo is this project\'s own repository: book the commit without repo, so the project\'s own check runs', { field: 'repo' });
    }
    if (!commit) fail(PROJECT_ERRORS.evidenceRequired, 'external evidence names the full commit id', { fields: ['commit'] });
    const out = externalRecord(read.value, readCommitCheck(check, { relayId, commit }), now());
    if (out.failed) fail(PROJECT_ERRORS.commitCheckFailed, `the commit check in ${read.value.repo} failed: ${out.failed.evidence}`, { check: out.failed });
    return out.record;
  }

  // A check made against another branch than the slice's target (an older
  // caller, or the target changed since) proves nothing for this slice.
  function needSliceBranch(check, repoValue, slice) {
    if (checkOnSliceBranch(check, repoValue, slice)) return;
    const branch = text(sliceCheckRepo(repoValue, slice).branch);
    fail(PROJECT_ERRORS.evidenceRequired, `the commit check ran against ${text(check.ref) || 'another branch'}, not the slice's target branch ${branch}: check it again on ${branch}`, { fields: ['commitCheck'], sliceId: slice.id, targetBranch: branch });
  }

  // The merged mark a commit check sets by itself: one that answered ok
  // (the commit is on the slice's target branch) on a verified slice.
  // Undefined (no change) when the check is not ok or the slice already
  // has an ok mark of that commit, current or stale: a stale mark of the
  // same commit is set anew only by markMerged, the explicit way, so a
  // verify of rework with the old marked commit does not count the rework
  // merged. The mark stays when the slice moves on.
  function autoMerged(slice, check, repoValue, at) {
    if (check?.result !== 'ok' || !repoValue || !checkOnSliceBranch(check, repoValue, slice)) return undefined;
    const current = parseJson(slice.merged_json);
    if (current?.check?.result === 'ok' && current.commit === check.commit) return undefined;
    return json({ commit: check.commit, implemented: mergedMarkEvidence(slice), branch: text(sliceCheckRepo(repoValue, slice).branch) || null, at, by: { kind: 'relay', relayId: self }, check: mergedCheck(check) });
  }

  /**
   * Mark a slice's commit as merged into its target branch (its own, else the project's).
   * Input: { commit }. An agent needs the right to plan slices and brings
   * the commit check of its relay (opts.commitCheck): ok is stored as such,
   * pending (the checkout cannot tell yet) is stored as pending; missing and
   * not_on_target are refused. Only an implemented or verified slice, on a
   * project with a repo. The mark never changes the slice's state and stays
   * when the slice moves on; a pending mark is checked again by marking it
   * again.
   */
  function markMerged(actorInput, ref, sliceRef, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'marking a slice merged');
      const slice = findSlice(project.id, sliceRef);
      checkVersion(opts.version, slice, 'slice', ctx);
      if (!['implemented', 'verified'].includes(slice.state)) {
        fail(PROJECT_ERRORS.transition, `only an implemented or verified slice is marked merged, not a ${slice.state} one`, { sliceId: slice.id, state: slice.state, version: slice.version });
      }
      const repoValue = parseJson(project.repo_json);
      const commit = normalizeCommit(input.commit);
      // External: live in its own repo, so no project repo is needed.
      const external = externalOf(project, input.external, commit, opts.externalCheck, actor.relayId);
      if (!repoValue && !external) fail(PROJECT_ERRORS.evidenceRequired, 'the project has no repo: a merged mark names a commit on its target branch', { fields: ['repo'] });
      if (!commit) fail(PROJECT_ERRORS.evidenceRequired, 'marking merged needs the full commit id', { fields: ['commit'] });
      let check = null;
      if (!isPersonActor(actor) && !external) {
        check = readCommitCheck(opts.commitCheck, { relayId: actor.relayId, commit });
        if (!check) fail(PROJECT_ERRORS.evidenceRequired, 'the commit check of the calling session\'s relay is missing', { fields: ['commitCheck'] });
        if (Date.parse(check.checkedAt) > now() + COMMIT_CHECK_FUTURE_MS) {
          fail(PROJECT_ERRORS.evidenceRequired, 'the commit check is not usable: check time is in the future', { fields: ['commitCheck'], detail: 'check time is in the future' });
        }
        needSliceBranch(check, repoValue, slice);
        if (check.result === 'missing' || check.result === 'not_on_target') {
          fail(PROJECT_ERRORS.commitCheckFailed, `the commit check failed: ${check.evidence}`, { sliceId: slice.id, state: slice.state, version: slice.version, check });
        }
      }
      const current = parseJson(slice.merged_json);
      if (current && current.commit === commit && current.check?.result === 'ok' && mergedMarkCurrent(current, slice)) {
        return { sliceId: slice.id, state: slice.state, version: slice.version, unchanged: true, merged: current };
      }
      const merged = {
        commit, implemented: mergedMarkEvidence(slice),
        branch: external ? external.branch : text(sliceCheckRepo(repoValue, slice).branch) || null,
        at: ctx.at,
        by: { ...ctx.record },
        ...(check ? { check: mergedCheck(check) } : {}),
        ...(external ? { external } : {}),
      };
      const version = slice.version + 1;
      repo.updateSlice(slice.id, { merged_json: json(merged), version, updated_at: ctx.at });
      ctx.log({ action: 'slice.merged', milestoneId: slice.milestone_id, sliceId: slice.id, before: { merged: current }, after: { merged } });
      return {
        sliceId: slice.id,
        state: slice.state,
        version,
        merged,
        ...(external ? { external: external.checked } : {}),
        ...(check?.result === 'pending' ? { note: `The merge check is pending (${check.reason}): fetch the checkout and mark it again to check it now.` } : {}),
      };
    });
  }

  // -- plan stubs (migration 0053; ask { stub: true }, project-tool.mjs) -----

  // The relay's next stub number: past its counter, every ps- key of its
  // projects (one counter per relay) and the project's floor (an owner
  // setting, for numbers kept outside the tracker); kept, never given twice.
  function nextStubNumber(floor) {
    const taken = repo.stubKeys().map((key) => /^ps-(\d{1,9})$/i.exec(key)?.[1]).filter(Boolean).map(Number);
    const number = Math.max(repo.stubCounter(), Number(floor) || 0, ...taken) + 1;
    repo.setStubCounter(number);
    return number;
  }

  /**
   * A plan stub (the `slices` right): a new planned slice in the project's
   * first parked milestone, keyed ps-NNNN, titled with the ask card's
   * question, its detail as notes, and the card in `stub`. `dryRun`: the
   * checks alone, before the card is made (nothing is written).
   */
  function fileStub(actorInput, ref, { question, detail = '', askId = '' } = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needRight(actor, PROJECT_RIGHTS.slices, 'filing a plan stub');
      const parked = repo.milestonesOf(project.id).find((milestone) => milestone.state === 'parked');
      if (!parked) {
        fail(PROJECT_ERRORS.invalid, 'the project has no parked milestone for plan stubs; park one first (update_project milestones park)', { field: 'project' });
      }
      const asked = limited(question, STUB_TEXT_MAX, 'question', { required: true });
      const notes = limited(detail, PROJECT_LIMITS.notes, 'detail');
      if (opts.dryRun) return { milestoneId: parked.id, unchanged: true };
      const number = nextStubNumber(project.stub_floor);
      const key = `ps-${String(number).padStart(4, '0')}`;
      const title = asked.length > PROJECT_LIMITS.title ? `${asked.slice(0, PROJECT_LIMITS.title - 1)}…` : asked;
      const added = addSlice(actorInput, project.id, { milestone: parked.id, key, title, notes });
      const stub = { number, question: asked, detail: notes, askId: text(askId) || null };
      repo.updateSlice(added.sliceId, { stub_json: json(stub), updated_at: ctx.at });
      ctx.log({ action: 'slice.stub', milestoneId: parked.id, sliceId: added.sliceId, after: clipValue({ key, number, askId: stub.askId }) });
      return { sliceId: added.sliceId, key, number, milestoneId: parked.id, state: 'planned', version: added.version };
    });
  }

  /**
   * Why the owner's answer to a stub's card cannot be written now, or null:
   * its project is archived or moving, so answerStub would fail and the
   * answer would be lost. Asked before the card closes (relay-ask-service
   * answer), so the card stays open. `{ code, message, projectId, sliceKey }`.
   * A dismissal is never refused. Null too when no slice of this relay holds
   * the card (moved away) or its stub is answered already.
   */
  function stubAnswerBlock(askId) {
    const found = text(askId) ? repo.sliceOfStubAsk(text(askId)) : null;
    if (!found) return null;
    const stub = parseJson(found.stub_json);
    if (!stub || stub.askId !== text(askId) || stub.answeredAt) return null;
    const project = repo.projectById(found.project_id);
    if (!project) return null;
    const of = `This card is plan stub ${found.key} of project ${project.key}`;
    const where = { projectId: project.id, sliceKey: found.key };
    if (project.moving_at) return { code: PROJECT_ERRORS.moving, message: `${of}, which is moving to another relay: try again shortly.`, ...where };
    if (project.archived_at) return { code: PROJECT_ERRORS.archived, message: `${of}, which is archived: unarchive the project to answer, or dismiss the card.`, ...where };
    return null;
  }

  /**
   * The owner's answer to a stub's card (or its dismissal), written on the
   * slice that holds it: once, as the person. Null when no slice of this
   * relay holds that card: after a move the card stays on the old relay and
   * its answer is not carried to the slice, which stays unanswered.
   */
  function answerStub(askId, { answer = '', choice = '', dismissed = false } = {}) {
    const found = text(askId) ? repo.sliceOfStubAsk(text(askId)) : null;
    if (!found) return null;
    return write({ kind: 'person' }, found.project_id, {}, (ctx) => {
      const slice = repo.sliceById(ctx.project.id, found.id);
      const stub = parseJson(slice?.stub_json);
      if (!stub || stub.askId !== text(askId) || stub.answeredAt) return { sliceId: found.id, unchanged: true };
      const said = dismissed ? { dismissed: true } : {
        answer: text(answer).slice(0, STUB_TEXT_MAX * 8),
        ...(text(choice) ? { choice: text(choice).slice(0, PROJECT_LIMITS.title) } : {}),
      };
      const version = slice.version + 1;
      repo.updateSlice(slice.id, { stub_json: json({ ...stub, ...said, answeredAt: ctx.at }), version, updated_at: ctx.at });
      ctx.log({ action: 'slice.stub_answer', milestoneId: slice.milestone_id, sliceId: slice.id, before: { answered: false }, after: clipValue(said) });
      return { sliceId: slice.id, state: slice.state, version };
    }, { allowDone: true });
  }

  // The write of a slice's new state: the row, the withdrawal of its pending
  // verifications, history, and the reopen of a closed milestone it leaves.
  function applySliceState(ctx, slice, milestone, next, historyExtra = {}, action = 'slice.state', { keepVerifications = false } = {}) {
    const leavesDone = !['verified', 'dropped'].includes(next.state);
    const version = slice.version + 1;
    repo.updateSlice(slice.id, { ...next, version, updated_at: ctx.at });
    if (!keepVerifications) repo.withdrawVerifications(ctx.project.id, slice.id, ctx.at);
    const diff = changedFields(sliceFields(slice), sliceFields({ ...slice, ...next }));
    ctx.log({ action, milestoneId: slice.milestone_id, sliceId: slice.id, before: diff.before, after: { ...diff.after, ...historyExtra } });
    let milestoneReopened = false;
    if (milestone.state === 'closed' && leavesDone) {
      reopenMilestoneRow(ctx, milestone);
      milestoneReopened = true;
    }
    return { sliceId: slice.id, state: next.state, version, ...(milestoneReopened ? { milestoneReopened: true } : {}) };
  }

  /**
   * Move a slice to `state`. Input: { state, note?, commit?, branch?,
   * checkNote? }. `note` is the reason and goes to history only.
   * `opts.commitCheck` is the result of the commit check on the verifying
   * session's relay (project-verifier.mjs), never a tool argument: an agent's
   * `verified` on a project with a repo needs it. On an "owner verifies"
   * slice that call stores a verification for the owner instead
   * (`status: 'awaiting_owner'`), which decideVerification settles.
   */
  function setSliceState(actorInput, ref, sliceRef, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      const to = text(input.state);
      if (!SLICE_STATES.includes(to)) fail(PROJECT_ERRORS.invalid, `state is one of ${SLICE_STATES.join(', ')}`, { field: 'state' });
      const note = limited(input.note, PROJECT_LIMITS.note, 'note');
      const checkNote = limited(input.checkNote, PROJECT_LIMITS.checkNote, 'checkNote');
      const commit = normalizeCommit(input.commit);
      const branch = normalizeBranch(input.branch);
      const slice = findSlice(project.id, sliceRef);
      checkVersion(opts.version, slice, 'slice', ctx);
      const from = slice.state;
      if (input.external != null && !['implemented', 'verified'].includes(to)) fail(PROJECT_ERRORS.invalid, 'external evidence goes with implemented or verified', { field: 'repo' });
      const external = externalOf(project, input.external, commit, opts.externalCheck, actor.relayId);
      const answerOf = (row, extra = {}) => ({ sliceId: row.id, state: row.state, version: row.version, ...extra });

      if (from === 'verified' && to === 'dropped') {
        fail(PROJECT_ERRORS.reopenFirst, 'a verified slice is reopened before it is dropped', { sliceId: slice.id, state: from, version: slice.version });
      }
      const implementedBefore = parseJson(slice.implemented_json);
      const evidenceUpdate = from === 'implemented' && to === 'implemented'
        && ((commit && commit !== implementedBefore?.commit) || (branch && branch !== implementedBefore?.branch));
      if (from === 'verified' && to === 'verified' && !isPersonActor(actor) && !external) {
        const rechecked = recheckVerified(ctx, slice, { commit, implementedBefore, commitCheck: opts.commitCheck, recheckOf: opts.recheckOf });
        if (rechecked) return rechecked;
      }
      // in_progress is one session's: another agent's claim is refused, the
      // holder's own is unchanged. The owner releases a claim by hand.
      const holder = to === 'in_progress' && !isPersonActor(actor) ? claimTakenBy(actor, slice) : null;
      if (holder) {
        // A session of this relay is named by its title too; another relay's title is not known here.
        const title = holder.relayId === self ? conversationTitle(holder.conversationId) : '';
        if (title) holder.title = title;
        fail(PROJECT_ERRORS.claimed, 'another session holds the slice', { sliceId: slice.id, state: from, version: slice.version, holder });
      }
      if (from === to && !evidenceUpdate) return answerOf(slice, { unchanged: true });
      const rule = sliceTransitionRule(from, to);
      if (!rule) {
        fail(PROJECT_ERRORS.transition, `a slice does not go from ${from} to ${to}`, { sliceId: slice.id, state: from, version: slice.version, to });
      }
      // implemented → implemented by a session outside the implementer's
      // line (its session archived, say): a correction of the evidence, with
      // the right to plan and a note. The work stays its implementer's.
      const correction = evidenceUpdate && !sameLineage(actor, implementedBefore);
      const refusal = correction ? correctionRefusal(actor) : mayAct(rule, actor, slice);
      if (refusal) fail(refusal[0], refusal[1], { sliceId: slice.id, state: from, version: slice.version, ...(refusal[2] || {}) });
      if (correction && !note) fail(PROJECT_ERRORS.noteRequired, 'correcting another session\'s implemented commit or branch needs a note (why)', { field: 'note' });
      if (rule.note && !note) fail(PROJECT_ERRORS.noteRequired, `${from} → ${to} needs a note`, { field: 'note' });

      const milestone = repo.milestoneById(project.id, slice.milestone_id);
      const leavesDone = !['verified', 'dropped'].includes(to);
      if (milestone.state === 'closed' && leavesDone && !isPersonActor(actor)) {
        fail(PROJECT_ERRORS.milestoneClosed, 'the slice\'s milestone is closed', { milestoneId: milestone.id, sliceId: slice.id });
      }

      const repoValue = parseJson(project.repo_json);
      const record = { relayId: actor.relayId, conversationId: actor.conversationId || null, kind: ctx.record.kind, ...(ctx.record.run ? { run: ctx.record.run } : {}) };
      const next = { state: to };
      let implementers = parseJson(slice.implementers_json, []);

      if (rule.claims) next.claimed_json = json({ ...record, at: ctx.at });
      if (to === 'ready' || to === 'dropped' || to === 'planned') next.claimed_json = null;
      if (to === 'ready') implementers = [];

      if (correction) {
        // correctedBy is the latest corrector; correctors keeps every one.
        next.implemented_json = json({
          ...implementedBefore,
          commit: commit || implementedBefore?.commit || null,
          branch: branch || implementedBefore?.branch || null,
          external: external || (commit ? undefined : implementedBefore?.external),
          correctedBy: { ...ctx.record },
          correctedAt: ctx.at,
          correctors: correctorsOf({ correctors: [...correctorsOf(implementedBefore), { ...ctx.record }] }),
        });
        // The corrector vouched for the evidence: like an implementer, it
        // may not verify the slice (the owner may).
        if (!isPersonActor(actor) && !implementers.some((item) => sameLineage(item, actor))) {
          implementers = [...implementers, { relayId: actor.relayId, conversationId: actor.conversationId }];
        }
      } else if (to === 'implemented' && !rule.reopen) {
        if (rule.evidence === 'repo' && repoValue && !commit && !branch) {
          fail(PROJECT_ERRORS.evidenceRequired, 'the project has a repo: pass the commit or the branch', { fields: ['commit', 'branch'] });
        }
        // The implementer's own evidence update keeps the correctors on record.
        const kept = evidenceUpdate ? correctorsOf(implementedBefore) : [];
        next.implemented_json = json({ ...record, commit: commit || (evidenceUpdate ? implementedBefore?.commit || null : null),
          branch: branch || (evidenceUpdate ? implementedBefore?.branch || null : null), at: ctx.at, ...(kept.length ? { correctors: kept } : {}), ...(external ? { external } : {}) });
        if (!isPersonActor(actor) && !implementers.some((item) => sameLineage(item, actor))) {
          implementers = [...implementers, { relayId: actor.relayId, conversationId: actor.conversationId }];
        }
      }

      if (to === 'verified') {
        if (isPersonActor(actor)) {
          const ownerNote = checkNote || note;
          if (!ownerNote) fail(PROJECT_ERRORS.noteRequired, 'verifying needs a check note', { field: 'checkNote' });
          next.verified_json = json({ by: ctx.record, commit: commit || null, note: ownerNote, ...(external ? { external } : {}), at: ctx.at });
          next.commit_check = 'none';
          next.commit_checked_at = null;
        } else {
          const check = verifyEvidence(actor, slice, {
            implementers, implementedBefore, checkNote, commit, repoValue: external ? null : repoValue, commitCheck: external ? null : opts.commitCheck,
          });
          if (slice.owner_verifies) return requestOwnerVerify(ctx, slice, { checkNote, commit, check, external });
          next.verified_json = json({ by: ctx.record, commit: commit || null, note: checkNote, ...(check ? { check } : {}), ...(external ? { external } : {}), at: ctx.at });
          next.commit_check = check ? check.result : 'none';
          next.commit_checked_at = check ? check.checkedAt : null;
          const merged = autoMerged(slice, check, repoValue, ctx.at);
          if (merged !== undefined) next.merged_json = merged;
        }
      }

      if (rule.reopen) {
        next.verified_json = null;
        next.commit_check = 'none';
        next.commit_checked_at = null;
        // Back to implemented, the work on record stays its implementer's:
        // that session, and every one that corrected its evidence, still
        // may not verify it.
        implementers = to === 'implemented'
          ? [implementedBefore, ...correctorsOf(implementedBefore).filter((item) => item?.kind !== 'person')]
            .filter((item) => item?.relayId && item?.conversationId)
            .map((item) => ({ relayId: item.relayId, conversationId: item.conversationId }))
          : [];
      }
      next.implementers_json = json(implementers);
      // A correction keeps a verification waiting on the owner: the
      // checker's evidence is its own, and the Inbox follows the slice's
      // version. Any other move withdraws it.
      const kept = correction ? repo.pendingVerificationsOfProject(project.id).find((row) => row.slice_id === slice.id) : null;
      const answer = applySliceState(ctx, slice, milestone, next, { ...(note ? { note: clipValue(note) } : {}), ...(correction ? { corrected: true } : {}) },
        'slice.state', { keepVerifications: correction });
      if (external) answer.external = external.checked;
      if (correction) return { ...answer, corrected: true, ...(kept ? { verificationKept: kept.id } : {}) };
      if (to !== 'verified') return answer;
      // Verified before its dependencies: answered with a note, never refused
      // (the warning verified_before_dependency, project-warnings.mjs).
      const byId = new Map(repo.slicesOfProject(project.id).map((row) => [row.id, row]));
      const open = openDependencies(parseJson(slice.depends_on_json, []), (id) => byId.get(id) || null);
      // Joined with a note the answer has, never over it.
      return open.length ? { ...answer, note: [answer.note, verifiedBeforeDependencyNote(open)].filter(Boolean).join(' ') } : answer;
    });
  }

  // An agent's `verified` on a verified slice whose commit check is pending
  // (null otherwise: plainly unchanged): the commit check its relay ran now,
  // for the verified commit. Only `ok` is stored: the check replaced,
  // version + 1, one history row. Any other result, and a check that cannot
  // count (another commit, the implementer's line, an unknown line, a newer
  // verification than the one the check began on, no or an older check)
  // answers `unchanged` with a note on why; it is never refused.
  function recheckVerified(ctx, slice, { commit, implementedBefore, commitCheck, recheckOf }) {
    const { actor, project } = ctx;
    const verified = parseJson(slice.verified_json);
    const stored = verified?.check;
    if (!parseJson(project.repo_json) || stored?.result !== 'pending') return null;
    const unchanged = (why) => ({ sliceId: slice.id, state: slice.state, version: slice.version, unchanged: true, note: `The commit check is still pending: ${why}.` });
    const verifiedCommit = text(stored.commit).toLowerCase();
    if (commit && commit !== verifiedCommit) return unchanged(`${commit.slice(0, 12)} is not the verified commit ${verifiedCommit.slice(0, 12)}, so no check ran; leave out commit to check the verified one`);
    if (!Array.isArray(actor.lineage) || actor.lineageUnknown) return unchanged('the calling session\'s ancestors could not be read, so its check does not count');
    const identities = [{ relayId: actor.relayId, conversationId: actor.conversationId }, ...actor.lineage];
    const workers = [...parseJson(slice.implementers_json, []), ...(implementedBefore ? [implementedBefore] : [])];
    if (workers.some((item) => identities.some((identity) => sameLineage(item, identity)))) {
      return unchanged('a session that implemented this slice, or one of its line, cannot check it; ask another session or the owner');
    }
    if (recheckOf !== undefined && recheckOf !== verified.at) return unchanged('the slice was verified again after the check began, so it does not count; book verified again to check now');
    const check = readCommitCheck(commitCheck, { relayId: actor.relayId, commit: verifiedCommit });
    if (!check) return unchanged('no commit check of the calling session\'s relay came with the call');
    const checkedMs = Date.parse(check.checkedAt);
    if (checkedMs > now() + COMMIT_CHECK_FUTURE_MS) return unchanged('the check time is in the future');
    if (checkedMs < Date.parse(verified.at) - RECHECK_BEHIND_MS) return unchanged('the check is older than the verification, so it does not count');
    if (check.result === 'pending') return unchanged(`the check answered pending (${check.reason}) again`);
    if (check.result !== 'ok') {
      return unchanged(`the check answered ${check.result}; only ok is stored, so the slice stays verified with its pending check. The owner can Reopen it`);
    }
    const version = slice.version + 1;
    const kept = { ...check, rechecked: { by: ctx.record, at: ctx.at } };
    const merged = autoMerged(slice, check, parseJson(project.repo_json), ctx.at);
    repo.updateSlice(slice.id, {
      verified_json: json({ ...verified, check: kept }),
      commit_check: check.result,
      commit_checked_at: check.checkedAt,
      ...(merged !== undefined ? { merged_json: merged } : {}),
      version,
      updated_at: ctx.at,
    });
    ctx.log({ action: 'slice.commit_check', milestoneId: slice.milestone_id, sliceId: slice.id, before: { commitCheck: 'pending' }, after: { commitCheck: check.result, checkedAt: check.checkedAt, rechecked: true } });
    // The pending check's own re-checks end: here at once, on its relay (when
    // that is another one) as superseded at their next result.
    const elsewhere = text(stored.relayId) && text(stored.relayId) !== actor.relayId;
    return {
      sliceId: slice.id,
      state: slice.state,
      version,
      rechecked: true,
      note: `The commit check is ok now and stored. ${elsewhere ? 'The re-checks of the relay that made the pending check are superseded.' : 'This relay\'s re-check of the pending check ended.'}`,
    };
  }

  // An agent's `verified` on an "owner verifies" slice, its evidence checked:
  // a pending verification for the owner. The slice keeps its state and
  // version; one history row tells it.
  function requestOwnerVerify(ctx, slice, { checkNote, commit, check, external = null }) {
    const waiting = repo.pendingVerificationsOfProject(ctx.project.id).find((row) => row.slice_id === slice.id);
    if (waiting) {
      fail(PROJECT_ERRORS.awaitingOwner, 'a verification of this slice already waits on the owner', { sliceId: slice.id, verificationId: waiting.id });
    }
    const id = newId(VERIFICATION_ID_PREFIX, verificationIdTaken);
    const evidence = { note: checkNote, commit: commit || null, check: check || null, ...(external ? { external } : {}) };
    repo.insertVerification({
      id,
      project_id: ctx.project.id,
      slice_id: slice.id,
      slice_version: slice.version,
      evidence_json: json(evidence),
      requested_by_json: json({ ...ctx.record, lineage: ctx.actor.lineage }),
      created_at: ctx.at,
    });
    ctx.log({
      action: 'slice.verify_request',
      milestoneId: slice.milestone_id,
      sliceId: slice.id,
      after: clipValue({ verificationId: id, commit: evidence.commit, checkNote, commitCheck: check ? check.result : 'none' }),
    });
    return { sliceId: slice.id, state: slice.state, version: slice.version, status: 'awaiting_owner', verificationId: id, ...(external ? { external: external.checked } : {}) };
  }

  /**
   * The person's answer to a verification an agent asked for on an "owner
   * verifies" slice: `verify` sets `verified` with the agent's evidence,
   * `reject` sets `in_progress` with the owner's note. An id that is no
   * longer pending (withdrawn by another transition, or decided) answers
   * `alreadyDecided` and changes nothing.
   */
  function decideVerification(actorInput, ref, verificationId, input = {}, opts = {}) {
    needPerson(normalizeActor(actorInput), 'deciding a verification');
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      const id = text(verificationId);
      const row = id ? repo.verificationById(project.id, id) : null;
      if (!row) fail(PROJECT_ERRORS.verificationNotFound, 'no such verification in this project', { verificationId: id });
      const decision = text(input.decision);
      if (!['verify', 'reject'].includes(decision)) fail(PROJECT_ERRORS.invalid, 'decision is verify or reject', { field: 'decision' });
      const note = limited(input.note, PROJECT_LIMITS.note, 'note');
      const settled = (state) => ({ verificationId: row.id, sliceId: row.slice_id, alreadyDecided: true, verification: state, unchanged: true });
      if (row.state !== 'pending') return settled(row.state);
      const slice = repo.sliceById(project.id, row.slice_id);
      if (!slice || slice.state !== 'implemented') {
        // Every move off implemented withdraws: this row only missed it.
        repo.decideVerification(project.id, row.id, 'withdrawn', ctx.at);
        return settled('withdrawn');
      }
      checkVersion(opts.version, slice, 'slice', ctx);
      if (decision === 'reject' && !note) fail(PROJECT_ERRORS.noteRequired, 'rejecting needs a note', { field: 'note' });
      const milestone = repo.milestoneById(project.id, slice.milestone_id);
      const evidence = parseJson(row.evidence_json, {});
      const requestedBy = parseJson(row.requested_by_json);
      repo.decideVerification(project.id, row.id, decision === 'verify' ? 'verified' : 'rejected', ctx.at, json(ctx.record));
      let next;
      if (decision === 'verify') {
        const check = evidence.check && typeof evidence.check === 'object' ? evidence.check : null;
        next = {
          state: 'verified',
          verified_json: json({
            by: ctx.record,
            proposedBy: requestedBy,
            commit: evidence.commit || null,
            note: evidence.note || '',
            ...(note ? { ownerNote: note } : {}),
            ...(check ? { check } : {}),
            ...(evidence.external ? { external: evidence.external } : {}),
            verificationId: row.id,
            at: ctx.at,
          }),
          commit_check: check ? check.result : 'none',
          commit_checked_at: check ? check.checkedAt : null,
        };
        const merged = autoMerged(slice, check, parseJson(project.repo_json), ctx.at);
        if (merged !== undefined) next.merged_json = merged;
      } else {
        next = {
          state: 'in_progress',
          claimed_json: json({ relayId: ctx.actor.relayId, conversationId: null, kind: ctx.record.kind, at: ctx.at }),
        };
      }
      const extra = { verificationId: row.id, decision, ...(note ? { note: clipValue(note) } : {}) };
      return {
        ...applySliceState(ctx, slice, milestone, next, extra), verificationId: row.id, decision,
        projectId: project.id, projectKey: project.key, sliceKey: slice.key, requestedBy,
      };
    });
  }

  /**
   * A later commit check of a slice whose stored check is `pending`, from the
   * relay that made that check (the actor's relayId: its key, never the
   * body). Input: { commit, check: { result, checkedAt, remote?, ref? } }.
   * The first definitive result (ok, missing, not_on_target) is stored on
   * the verified slice (one history row, version + 1), or on the evidence of
   * its verification waiting on the owner (the slice and its version stay).
   * A check that is no longer pending, another commit, or a slice that moved
   * on answers `superseded` and changes nothing. It never reopens or
   * verifies a slice: a failed result keeps it verified. On a verified
   * slice whose check is `ok`, a later failed result is its drift (driftOf).
   */
  function applyCommitRecheck(actorInput, ref, sliceRef, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      const slice = findSlice(project.id, sliceRef);
      const superseded = { sliceId: slice.id, superseded: true, unchanged: true };
      let target = null;
      if (slice.state === 'verified') {
        const verified = parseJson(slice.verified_json);
        if (verified?.check?.result === 'ok' && !verified.drift) return driftOf(ctx, slice, verified, input, opts) || superseded;
      }
      // A done project keeps commit_drift: only the drift above is taken there.
      if (project.state === 'done' && !isPersonActor(actor)) fail(PROJECT_ERRORS.done, 'the project is done', { projectId: project.id });
      if (slice.state === 'verified') {
        const verified = parseJson(slice.verified_json);
        if (verified?.check?.result === 'pending') target = { check: verified.check, verified };
      } else if (slice.state === 'implemented') {
        const row = repo.pendingVerificationsOfProject(project.id).find((item) => item.slice_id === slice.id) || null;
        const evidence = row ? parseJson(row.evidence_json, {}) : null;
        if (evidence?.check?.result === 'pending') target = { check: evidence.check, verification: row, evidence };
      }
      if (!target) return superseded;
      if (text(target.check.relayId) !== actor.relayId) {
        fail(PROJECT_ERRORS.noRecheck, 'the slice\'s commit check was made on another relay: only that relay re-checks it', { sliceId: slice.id });
      }
      const commit = normalizeCommit(input.commit);
      if (!commit || commit !== text(target.check.commit).toLowerCase()) return superseded;
      const sent = input.check && typeof input.check === 'object' && !Array.isArray(input.check) ? input.check : {};
      const check = readCommitCheck({
        result: sent.result,
        reason: sent.reason,
        checkedAt: sent.checkedAt,
        remote: sent.remote,
        ref: sent.ref,
        commit,
        relayId: actor.relayId,
      }, { relayId: actor.relayId, commit });
      if (!check || check.result === 'pending') {
        fail(PROJECT_ERRORS.invalid, 'a re-check brings a definitive result: ok, missing or not_on_target', { field: 'check' });
      }
      if (Date.parse(check.checkedAt) > now() + COMMIT_CHECK_FUTURE_MS) {
        fail(PROJECT_ERRORS.invalid, 'the commit check is not usable: check time is in the future', { field: 'check' });
      }
      // A job queued before the slice's target changed checked the old branch.
      if (!checkOnSliceBranch(check, parseJson(project.repo_json), slice)) return superseded;
      const after ={ commitCheck: check.result, checkedAt: check.checkedAt };
      if (target.verified) {
        const version = slice.version + 1;
        const merged = autoMerged(slice, check, parseJson(project.repo_json), ctx.at);
        repo.updateSlice(slice.id, {
          verified_json: json({ ...target.verified, check }),
          commit_check: check.result,
          commit_checked_at: check.checkedAt,
          ...(merged !== undefined ? { merged_json: merged } : {}),
          version,
          updated_at: ctx.at,
        });
        ctx.log({ action: 'slice.commit_check', milestoneId: slice.milestone_id, sliceId: slice.id, before: { commitCheck: 'pending' }, after });
        return { sliceId: slice.id, state: slice.state, version, commitCheck: check.result };
      }
      const verificationId = target.verification.id;
      repo.updateVerificationEvidence(project.id, verificationId, json({ ...target.evidence, check }));
      ctx.log({ action: 'slice.commit_check', milestoneId: slice.milestone_id, sliceId: slice.id, before: { commitCheck: 'pending' }, after: { ...after, verificationId } });
      return { sliceId: slice.id, state: slice.state, version: slice.version, verificationId, commitCheck: check.result };
    }, { allowDone: true });
  }

  // A verified slice whose `ok` check later answers missing or not_on_target
  // (the drift watch, project-drift-watch.mjs): stored beside the check as
  // `drift` (driftFrom 'ok'), one history row, version + 1. The check and
  // progress stay as they are. Only from the relay and for the commit and
  // ref of that check, on the project's repo unchanged since; else null.
  function driftOf(ctx, slice, verified, input, opts = {}) {
    const { actor, project } = ctx;
    const stored = verified.check;
    const commit = normalizeCommit(input.commit);
    const repoNow = parseJson(project.repo_json);
    if (text(stored.relayId) !== actor.relayId || !commit || commit !== text(stored.commit).toLowerCase() || !repoNow) return null;
    // An agent's re-check replaced a pending check: only a drift watch of
    // the ok (write id …:drift) is a drift, never a late result of a re-check
    // job the pending check left on that relay.
    if (stored.rechecked && !text(opts.writeId).endsWith(DRIFT_WRITE_SUFFIX)) return null;
    const sent = input.check && typeof input.check === 'object' && !Array.isArray(input.check) ? input.check : {};
    const check = readCommitCheck({ ...sent, commit, relayId: actor.relayId }, { relayId: actor.relayId, commit });
    if (!check || !['missing', 'not_on_target'].includes(check.result)) return null;
    if (!text(check.ref) || check.ref !== text(stored.ref) || checkRefBranch(check) !== text(sliceCheckRepo(repoNow, slice).branch)) return null;
    const checkedMs = Date.parse(check.checkedAt);
    if (checkedMs > now() + COMMIT_CHECK_FUTURE_MS || !(checkedMs > Date.parse(stored.checkedAt))) return null;
    const repoChanged = repo.lastRepoChangeAt(project.id);
    if (repoChanged && Date.parse(repoChanged) >= Date.parse(stored.checkedAt)) return null;
    const drift = { result: check.result, checkedAt: check.checkedAt, ...(check.remote ? { remote: check.remote } : {}), ref: check.ref, driftFrom: 'ok' };
    const version = slice.version + 1;
    repo.updateSlice(slice.id, { verified_json: json({ ...verified, drift }), version, updated_at: ctx.at });
    ctx.log({ action: 'slice.commit_check', milestoneId: slice.milestone_id, sliceId: slice.id, before: { commitCheck: 'ok' }, after: { commitCheck: check.result, checkedAt: check.checkedAt, driftFrom: 'ok' } });
    return { sliceId: slice.id, state: slice.state, version, commitCheck: 'ok', drift: check.result };
  }

  /** The verifications waiting on the owner, with their slice's key and title. */
  function pendingVerifications(ref) {
    const project = locateProject(ref);
    const slices = new Map(repo.slicesOfProject(project.id).map((slice) => [slice.id, slice]));
    return {
      projectId: project.id,
      verifications: repo.pendingVerificationsOfProject(project.id).map((row) => {
        const slice = slices.get(row.slice_id);
        return {
          verificationId: row.id,
          sliceId: row.slice_id,
          sliceKey: slice?.key ?? null,
          sliceTitle: slice?.title ?? null,
          sliceState: slice?.state ?? null,
          sliceVersion: row.slice_version,
          evidence: parseJson(row.evidence_json),
          requestedBy: parseJson(row.requested_by_json),
          createdAt: row.created_at,
        };
      }),
    };
  }

  /**
   * Every verification waiting on the owner, newest first, for the Inbox:
   * of projects that are not archived, with the project's and slice's names.
   * `sliceVersion` is the slice's version now (an edit of its notes keeps the
   * verification and moves it); an answer sends it back, so an answer to a
   * slice changed since is a conflict. `askedAtVersion`: when the agent asked.
   */
  function inboxVerifications({ limit = 100 } = {}) {
    return repo.pendingVerificationsForInbox(limit).map((row) => ({
      verificationId: row.id,
      projectId: row.project_id,
      projectKey: row.project_key,
      projectName: row.project_name,
      sliceId: row.slice_id,
      sliceKey: row.slice_key,
      sliceTitle: row.slice_title,
      sliceVersion: row.slice_current_version,
      askedAtVersion: row.slice_version,
      evidence: parseJson(row.evidence_json, {}) || {},
      requestedBy: parseJson(row.requested_by_json, {}) || {},
      createdAt: row.created_at,
    }));
  }

  // -- standing rules -----------------------------------------------------------

  // A project's rule proposals from its history: { open (oldest first:
  // { proposalId, text, by, at }), decided (ids) }.
  function ruleProposalsOf(rows) {
    const open = new Map();
    const decided = new Set();
    for (const row of rows) {
      const after = parseJson(row.after_json, {}) || {};
      const id = text(after.proposalId);
      if (!id) continue;
      if (row.action === 'rule.propose') {
        if (!decided.has(id)) open.set(id, { proposalId: id, text: typeof after.text === 'string' ? after.text : '', by: parseJson(row.actor_json, {}) || {}, at: row.at, row });
      } else {
        open.delete(id);
        decided.add(id);
      }
    }
    return { open: [...open.values()], decided };
  }

  const sameProposer = (a, b) => text(a?.relayId) === text(b?.relayId) && text(a?.conversationId) === text(b?.conversationId);

  /**
   * An agent's rule for the owner's standing rules (`input.text`, at most
   * PROJECT_LIMITS.ruleProposal characters once cleaned). Waits as one
   * Inbox item until the owner decides; at most RULE_PROPOSAL_CAPS wait.
   * The rules and the version stay as they are.
   */
  function proposeRule(actorInput, ref, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      if (isPersonActor(actor)) fail(PROJECT_ERRORS.invalid, 'the owner changes the rules in the project settings', { field: 'actor' });
      const rule = limited(cleanRuleText(input.text), PROJECT_LIMITS.ruleProposal, 'text', { required: true });
      const { open, decided } = ruleProposalsOf(repo.ruleHistoryOfProject(project.id));
      if (open.length >= RULE_PROPOSAL_CAPS.perProject) {
        fail(PROJECT_ERRORS.proposalsFull, `${open.length} rule proposals of this project wait for the owner already (at most ${RULE_PROPOSAL_CAPS.perProject}); propose again once the owner answered`, { reason: 'project', max: RULE_PROPOSAL_CAPS.perProject });
      }
      const mine = open.filter((item) => sameProposer(item.by, ctx.record)).length;
      if (mine >= RULE_PROPOSAL_CAPS.perSession) {
        fail(PROJECT_ERRORS.proposalsFull, `${mine} rule proposals of this session wait for the owner already (at most ${RULE_PROPOSAL_CAPS.perSession} per session); propose again once the owner answered`, { reason: 'session', max: RULE_PROPOSAL_CAPS.perSession });
      }
      const proposalId = newId(RULE_PROPOSAL_ID_PREFIX, (id) => decided.has(id) || open.some((item) => item.proposalId === id));
      ctx.log({ action: 'rule.propose', after: { proposalId, text: rule } });
      moved(true);
      return { projectId: project.id, proposalId, state: project.state, version: project.version };
    });
  }

  /**
   * The person's answer to a rule proposal: `decision` add (the text as
   * proposed), edit (`input.text`, the owner's) or dismiss. An added rule is
   * appended to the rules on a line of its own; past PROJECT_LIMITS.rules it
   * is refused. A proposal decided before answers `{ alreadyDecided }`.
   */
  function decideRuleProposal(actorInput, ref, proposalId, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needPerson(actor, 'deciding a rule proposal');
      const id = text(proposalId);
      const decision = text(input.decision);
      if (!RULE_DECISIONS.includes(decision)) fail(PROJECT_ERRORS.invalid, `decision is one of ${RULE_DECISIONS.join(', ')}`, { field: 'decision' });
      const { open, decided } = ruleProposalsOf(repo.ruleHistoryOfProject(project.id));
      const found = open.find((item) => item.proposalId === id);
      const base = { projectId: project.id, proposalId: id, state: project.state };
      if (!found) {
        if (decided.has(id)) return { ...base, version: project.version, alreadyDecided: true };
        fail(PROJECT_ERRORS.invalid, 'no such rule proposal in this project', { proposalId: id });
      }
      moved(true);
      if (decision === 'dismiss') {
        ctx.log({ action: 'rule.dismiss', after: { proposalId: id } });
        return { ...base, decision, version: project.version };
      }
      const rule = decision === 'edit' ? limited(cleanRuleText(input.text), PROJECT_LIMITS.ruleProposal, 'text', { required: true }) : found.text;
      const current = project.rules_md || '';
      const rules = current.trim() ? `${current.trimEnd()}\n${rule}` : rule;
      if (rules.length > PROJECT_LIMITS.rules) {
        fail(PROJECT_ERRORS.tooLong, `The rules would be longer than ${PROJECT_LIMITS.rules.toLocaleString('en-US')} characters; shorten the rules in the project settings or use Edit and add`, { field: 'rules', max: PROJECT_LIMITS.rules });
      }
      const version = project.version + 1;
      repo.updateProject(project.id, { rules_md: rules, version });
      // `edited` only when the owner's text replaced the proposed one.
      ctx.log({ action: 'rule.add', after: { proposalId: id, text: rule, ...(decision === 'edit' ? { edited: true } : {}) } });
      return { ...base, decision, version };
    });
  }

  /**
   * Every rule proposal waiting for the owner, newest first, for the Inbox:
   * of projects that are neither archived nor drafts, with the project's names.
   */
  function inboxRuleProposals({ limit = 100 } = {}) {
    return repo.pendingRuleProposalsForInbox(limit).flatMap((row) => ruleProposalsOf([row]).open.map((item) => ({
      proposalId: item.proposalId,
      projectId: row.project_id,
      projectKey: row.project_key,
      projectName: row.project_name,
      text: item.text,
      proposedBy: item.by,
      proposedAt: item.at,
    })));
  }

  // -- repository proposals ------------------------------------------------------

  // A project's repository proposals from its history: { pending (the newest
  // proposal while no later row ended it: { proposalId, url, branch, by, at }),
  // decided (ids: ended, or replaced by a later proposal) }.
  function repoProposalsOf(rows) {
    let pending = null;
    const decided = new Set();
    for (const row of rows) {
      const after = parseJson(row.after_json, {}) || {};
      const id = text(after.proposalId);
      if (!id) continue;
      if (row.action === 'repo.propose') {
        if (pending) decided.add(pending.proposalId);
        pending = { proposalId: id, url: text(after.url), branch: text(after.branch), by: parseJson(row.actor_json, {}) || {}, at: row.at };
      } else {
        if (pending?.proposalId === id) pending = null;
        decided.add(id);
      }
    }
    return { pending, decided };
  }

  // What read_project and the pages show of a waiting proposal.
  function repoProposalView(pending) {
    if (!pending) return null;
    const by = pending.by || {};
    return {
      proposalId: pending.proposalId,
      url: pending.url,
      branch: pending.branch,
      proposedBy: { relayId: text(by.relayId) || null, relayName: text(by.relayName) || null, conversationId: text(by.conversationId) || null },
      proposedAt: pending.at,
    };
  }

  /**
   * An agent's proposal of the project's repository line (`input.url`,
   * `input.branch`). It is stored, not active: the commit checks read the
   * confirmed line alone until the owner confirms it. One waits per project,
   * the newest; `status` answers pending (filed), unchanged (the waiting one
   * already, in any spelling of the URL) or current (the confirmed line
   * already: a waiting one is closed as superseded). The version stays.
   */
  function proposeRepo(actorInput, ref, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      if (isPersonActor(actor)) fail(PROJECT_ERRORS.invalid, 'the owner sets the repository in the project settings', { field: 'actor' });
      if (project.state === 'draft') fail(PROJECT_ERRORS.draft, 'the project is a draft the owner has not confirmed', { projectId: project.id });
      const line = normalizeRepo({ url: input.url, branch: input.branch });
      const base = { projectId: project.id, state: project.state, version: project.version };
      const { pending, decided } = repoProposalsOf(repo.repoHistoryOfProject(project.id));
      if (sameRepoLine(parseJson(project.repo_json), line)) {
        if (pending) {
          ctx.log({ action: 'repo.supersede', after: { proposalId: pending.proposalId } });
          moved(true);
        }
        return { ...base, proposalId: null, status: 'current' };
      }
      if (pending && sameRepoLine(pending, line)) return { ...base, proposalId: pending.proposalId, status: 'unchanged' };
      const proposalId = newId(REPO_PROPOSAL_ID_PREFIX, (id) => decided.has(id) || pending?.proposalId === id);
      ctx.log({ action: 'repo.propose', after: { proposalId, url: line.url, branch: line.branch } });
      moved(true);
      return { ...base, proposalId, status: 'pending' };
    });
  }

  /**
   * The person's answer to the waiting repository proposal: `decision`
   * confirm (the line as proposed), edit (`input.url`, `input.branch`, the
   * owner's) or dismiss. A confirm is a repo change like a Settings save: one
   * project.update with the proposal's id, a new version, and the waiting
   * verifications withdrawn when the target changes. `input.current` is the
   * confirmed line the answer was given on (null for none): a line changed
   * since is a conflict. A proposal ended or replaced before answers
   * `{ alreadyDecided }`.
   */
  function decideRepoProposal(actorInput, ref, proposalId, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needPerson(actor, 'deciding a repository proposal');
      const id = text(proposalId);
      const decision = text(input.decision);
      if (!REPO_DECISIONS.includes(decision)) fail(PROJECT_ERRORS.invalid, `decision is one of ${REPO_DECISIONS.join(', ')}`, { field: 'decision' });
      const { pending, decided } = repoProposalsOf(repo.repoHistoryOfProject(project.id));
      const base = { projectId: project.id, proposalId: id, state: project.state };
      if (pending?.proposalId !== id) {
        if (decided.has(id)) return { ...base, version: project.version, alreadyDecided: true };
        fail(PROJECT_ERRORS.invalid, 'no such repository proposal in this project', { proposalId: id });
      }
      const active = parseJson(project.repo_json);
      if (input.current !== undefined && !sameRepoLine(input.current, active)) {
        fail(PROJECT_ERRORS.conflict, 'the repository line changed since this proposal was shown; look at it again', { projectId: project.id, repo: active });
      }
      moved(true);
      if (decision === 'dismiss') {
        ctx.log({ action: 'repo.dismiss', after: { proposalId: id } });
        return { ...base, decision, version: project.version };
      }
      const line = decision === 'edit' ? normalizeRepo({ url: input.url, branch: input.branch }) : { url: pending.url, branch: pending.branch };
      const out = applyProjectChanges(ctx, { repo: line }, { proposalId: id, ...(decision === 'edit' ? { edited: true } : {}) });
      if (out.unchanged) {
        // That very line is the repo already: nothing changes, the proposal ends.
        ctx.log({ action: 'repo.supersede', after: { proposalId: id } });
        return { ...base, decision, version: project.version };
      }
      return { ...base, decision, version: out.version, ...(out.verificationsWithdrawn ? { verificationsWithdrawn: out.verificationsWithdrawn } : {}) };
    });
  }

  /**
   * The waiting repository proposals for the Inbox, newest first, one per
   * project: of projects neither archived nor drafts, with the project's
   * names and its confirmed line as it is now (`current`).
   */
  function inboxRepoProposals({ limit = 100 } = {}) {
    return repo.pendingRepoProposalsForInbox(limit).flatMap((row) => {
      const view = repoProposalView(repoProposalsOf([row]).pending);
      if (!view) return [];
      return [{ ...view, projectId: row.project_id, projectKey: row.project_key, projectName: row.project_name, current: parseJson(row.project_repo_json) }];
    });
  }

  // -- links and groups ---------------------------------------------------------

  /** Append a link (any writer); only the person removes one. */
  function addLink(actorInput, ref, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      const kind = text(input.kind);
      if (!LINK_KINDS.includes(kind)) fail(PROJECT_ERRORS.invalid, `kind is one of ${LINK_KINDS.join(', ')}`, { field: 'kind' });
      const target = limited(input.ref, PROJECT_LIMITS.ref, 'ref', { required: true });
      if (kind === 'url' && !webAddress(target)) fail(PROJECT_ERRORS.invalid, 'a url link is an http or https address', { field: 'ref' });
      const title = limited(input.title, PROJECT_LIMITS.linkTitle, 'title');
      let relayId = limited(input.relayId, PROJECT_LIMITS.relayId, 'relayId') || null;
      if (RELAY_LINK_KINDS.has(kind) && !relayId) relayId = actor.relayId;
      const slice = input.slice ? findSlice(project.id, input.slice) : null;
      const id = repo.insertLink({
        project_id: project.id,
        slice_id: slice?.id || null,
        kind,
        relay_id: relayId,
        ref: target,
        title,
        added_by_json: json(ctx.record),
        added_at: ctx.at,
      });
      ctx.log({
        action: 'link.add',
        milestoneId: slice?.milestone_id || null,
        sliceId: slice?.id || null,
        after: clipValue({ linkId: id, kind, relayId, ref: target, title }),
      });
      return { linkId: id, state: project.state, version: project.version };
    });
  }

  function removeLink(actorInput, ref, linkId, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      needPerson(ctx.actor, 'removing a link');
      const link = repo.linkById(ctx.project.id, Number(linkId));
      if (!link) fail(PROJECT_ERRORS.linkNotFound, 'no such link in this project', { linkId });
      repo.deleteLink(ctx.project.id, link.id);
      ctx.log({ action: 'link.remove', sliceId: link.slice_id || null, before: clipValue(linkView(link)) });
      return { linkId: link.id, state: ctx.project.state, version: ctx.project.version };
    });
  }

  function attachGroup(actorInput, ref, { relayId, groupId } = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      needPerson(ctx.actor, 'attaching a group');
      const relay = limited(relayId, PROJECT_LIMITS.relayId, 'relayId') || ctx.actor.relayId;
      const group = limited(groupId, PROJECT_LIMITS.groupId, 'groupId', { required: true });
      if (!repo.insertGroup(ctx.project.id, relay, group, json(ctx.record), ctx.at)) {
        return { state: ctx.project.state, version: ctx.project.version, unchanged: true };
      }
      ctx.log({ action: 'group.attach', after: { relayId: relay, groupId: group } });
      return { state: ctx.project.state, version: ctx.project.version };
    });
  }

  function detachGroup(actorInput, ref, { relayId, groupId } = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      needPerson(ctx.actor, 'detaching a group');
      const relay = limited(relayId, PROJECT_LIMITS.relayId, 'relayId') || ctx.actor.relayId;
      const group = limited(groupId, PROJECT_LIMITS.groupId, 'groupId', { required: true });
      if (!repo.deleteGroup(ctx.project.id, relay, group)) {
        return { state: ctx.project.state, version: ctx.project.version, unchanged: true };
      }
      ctx.log({ action: 'group.detach', before: { relayId: relay, groupId: group } });
      return { state: ctx.project.state, version: ctx.project.version };
    });
  }

  return {
    selfRelayId: self,
    // reads
    readProject,
    resolveSessionRef,
    sessionRefKeys,
    listProjects,
    readHistory,
    nextSlice,
    pendingVerifications,
    inboxVerifications,
    inboxRuleProposals,
    inboxRepoProposals,
    // project
    createProject,
    updateProject,
    deleteProject,
    // milestones
    addMilestone,
    updateMilestone,
    reorderMilestones,
    closeMilestone,
    reopenMilestone,
    parkMilestone: (actor, ref, milestone, opts) => setMilestoneParked(actor, ref, milestone, true, opts),
    unparkMilestone: (actor, ref, milestone, opts) => setMilestoneParked(actor, ref, milestone, false, opts),
    // slices
    addSlice,
    editSlice,
    appendSliceNote,
    moveSlice,
    reorderSlices,
    setSliceState,
    markMerged,
    fileStub,
    answerStub,
    stubAnswerBlock,
    decideVerification,
    verifyByOwner,
    applyCommitRecheck,
    dismissWarning, // the owner's, of a commit-check warning (project-warning-dismiss.mjs)
    ...releases.serviceOps, // release groups and the release step (project-release-groups.mjs)
    // links and groups
    addLink,
    removeLink,
    attachGroup, detachGroup, detachGroupBySystem, // the last for a group that is gone (project-group-system.mjs)
    projectsWithGroup: (relayId, groupId) => repo.projectsWithGroup(text(relayId), text(groupId)),
    // standing rules
    proposeRule,
    decideRuleProposal,
    proposeRepo,
    decideRepoProposal,
    // an agent's backfill of shipped slices, for the owner's one card (project-backfill.mjs)
    proposeBackfill: backfills.proposeBackfill, decideBackfill: backfills.decideBackfill, inboxBackfills: backfills.inboxBackfills,
    backfillCheckJobs: backfills.checkJobs, pendingBackfill: backfills.pendingBackfill,
    // the write-outcome store's retention (its caller schedules it)
    pruneWriteResults: (olderThanMs, nowMs = now()) => repo.pruneWriteResults(olderThanMs, nowMs),
    // one transaction whose notifications wait for the outermost commit
    transact,
    // the owner path's write ids (project-owner-ops.mjs)
    ownerReplay,
    ownerStore,
    ownerWrite,
    // a move to another relay (project-move.mjs)
    moves,
    // an import's draft (project-import.mjs)
    imports,
  };
}
