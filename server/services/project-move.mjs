'use strict';

// A project moves to another home relay: the person on this relay (A) moves
// one of its projects to a paired relay (C). No route and no page call it
// yet: moveProject is a service function.
//
// 1. A marks the project moving (writes answer PROJECT_MOVING, reads answer
//    with `moving: true`) and writes its journal row (migration 0048) in the
//    same transaction, with the export made and measured there: an export
//    over maxBytes rolls back and nothing is marked.
// 2. A sends the export, once, to C's import path (a project peer path: a
//    current pairing key and C's inbound switch; C checks that the export's
//    home is the key's relay and that the move is meant for it).
// 3. C imports every row in one IMMEDIATE transaction, or refuses (a key or
//    id it holds, a shape it does not take, more than maxBytes) and records
//    the refusal: that move id is refused for good.
// 4. On C's answer A, in one transaction, deletes the project's rows,
//    leaves a redirect to C, points its sessions' refs and its outbox rows
//    for the project at C. Another relay learns of the move when it next
//    asks A (the redirect answers PROJECT_MOVED); a move back replaces it.
//    The relays' usage goes with the export and C asks the other relays to
//    repoint (project-usage-move.mjs), so the totals stay.
//
// What A clears on: only an answer C's project peer path or its peer auth
// gave (a 4xx whose JSON body carries an OAR error code), the 404 an older
// OAR answers for the import path it lacks (Express's "Cannot POST <path>"
// page: nothing ran), or a request that never left A. Anything else is
// unsure: a proxy's 408, 413 or 499, a bare 404, an HTML error page, a
// timeout, a 5xx, and that older OAR's page for the move-status path (C may
// have imported before it went back to that release). A then asks C's
// move-status path; C answers what it holds and, holding nothing, records
// the move id as refused in the same IMMEDIATE transaction, so a late
// import of it can never land. Until C answers, the project stays moving
// and A asks again with a growing pause; a move unresolved for stuckMs
// shows `moveStuck` on reads.
//
// A newer C keeps the import as an offer instead (project-move-offer.mjs):
// its person takes it on an Inbox card. A hears `offered`, keeps the
// project moving and asks C's move-status path as above until C answers
// imported (Accept) or refused (Refuse, with the person's reason). C's
// Accept first asks A's move-check path whether the move is still open; A
// holds it open for leaseMs then. An older C, before 0049, imports at once;
// this OAR without the offers table (its 0049 failed) refuses the import.
//
// The person on A may withdraw an open move (move-status with withdraw: C
// ends an offer it holds). Only C's answer ends a move: A never cancels it
// alone, also when C cannot be asked at all (no current pairing or key, or
// an OAR without the move-status path), since C may hold the project then
// (never two homes). The project stays moving until the relays are paired
// again or C answers, and the refusal says why it waits.
//
// History names ids and relay ids only, and the reason C's person gave for
// a Refuse. The import is no agent write: no per-conversation write limit
// counts it. A keeps an audit line, C a log line with the code only.

import { randomBytes } from 'crypto';
import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PROJECT_MOVE_PATHS } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_MOVES_TABLE } from '../migrations/0048-project-moves.mjs';
import {
  LINK_KINDS,
  MILESTONE_STATES,
  MILESTONE_ID_PREFIX,
  PROJECT_ERRORS,
  PROJECT_ID_PREFIX,
  PROJECT_LIMITS,
  PROJECT_STATES,
  ProjectError,
  SLICE_ID_PREFIX,
  SLICE_STATES,
  VERIFICATION_ID_PREFIX,
  isValidBranchName,
  normalizeProjectKey,
} from './project-service.mjs';
import { lineless } from './project-owner-verify.mjs';
import { outboxFailure } from './project-outbox.mjs';
import { RELEASE_GROUP_ID_PREFIX, RELEASE_STATES } from './project-release-groups.mjs';
import { PROJECT_MOVE_OFFER_LIMITS, createProjectMoveOffers, moveNote } from './project-move-offer.mjs';
import { isRemoteRelayError, shortId } from './remote-relay-replies.mjs';
import { checkUsagePeers, exportUsagePeers, landUsagePeers } from './project-usage-move.mjs';

const LOG_PREFIX = '[remote-relays]';
const MINUTE_MS = 60_000;

export const PROJECT_MOVE_PATHS = REMOTE_RELAY_PROJECT_MOVE_PATHS;

export const PROJECT_MOVE_ERRORS = Object.freeze({
  // C would not take the move (its reason in details), or A cannot start it.
  refused: 'PROJECT_MOVE_REFUSED',
  // C did not answer what became of the move: the project stays moving.
  unresolved: 'PROJECT_MOVE_UNRESOLVED',
  // A took the move back (withdrawn).
  withdrawn: 'PROJECT_MOVE_WITHDRAWN',
  // The card on C was answered or withdrawn already.
  decided: 'PROJECT_MOVE_DECIDED',
});

// What a move to a paired relay whose OAR has no Accept card (its identity's
// remoteRelays.projects below PROJECTS_WITH_OFFERS) does: 'at_once' moves it
// as before, without asking there, and the picker says so; 'refuse' refuses
// it until that relay is updated. The default of createProjectMove's and
// createMoveTargets' olderTarget.
export const MOVE_TO_OLDER_TARGET = 'at_once';
export const PROJECTS_WITH_OFFERS = 2;

// Why a long-open move waits, as reads show it in `moveStuck.why`.
export const MOVE_WAIT_CASES = Object.freeze({
  // No current pairing or key for the other relay, or a key it refused.
  unpaired: 'unpaired',
  // The other relay runs an OAR without the move-status path.
  tooOld: 'too_old',
  // Anything else: no answer, or one that settles nothing.
  noAnswer: 'no_answer',
  // The other relay's person has not answered its Accept card yet.
  owner: 'owner',
});
// Words for the reasons the other relay gives with PROJECT_MOVE_REFUSED
// that its person on this relay can act on; others show the code alone.
export const MOVE_TARGET_REFUSAL_TEXT = Object.freeze({
  too_many_offers: 'it holds too many moves its person has not answered yet; try again later',
});

export const PROJECT_MOVE_LIMITS = Object.freeze({
  // The whole import request, as JSON, below the server's 20 MB body limit.
  // A project with 50 slices, 5,000 history rows and 200 verifications is
  // about 5 MB; with every history row at its 2,000-character text, about
  // 12.5 MB. Rows with that text both before and after reach the cap at
  // about 3,600 of them: a larger project is refused before it is marked.
  maxBytes: 16 * 1024 * 1024,
  importTimeoutMs: 60_000,
  statusTimeoutMs: 15_000,
  stuckMs: 60 * MINUTE_MS,
  // How long C's Accept holds the move open here ("accepting right now").
  leaseMs: 5 * MINUTE_MS,
  retryMs: Object.freeze([MINUTE_MS, 2 * MINUTE_MS, 4 * MINUTE_MS, 8 * MINUTE_MS, 15 * MINUTE_MS]),
});

export const PROJECT_MOVE_FORMAT = 1;
const MOVE_ID_RE = /^mov_[A-Za-z0-9_-]{24}$/;
const VERIFICATION_STATES = new Set(['pending', 'verified', 'rejected', 'withdrawn']);
const COMMIT_CHECKS = new Set(['ok', 'pending', 'missing', 'not_on_target', 'none']);
const idRe = (prefix) => new RegExp(`^${prefix}[A-Za-z0-9_-]{1,190}$`);
const ID_RE = Object.freeze({
  project: idRe(PROJECT_ID_PREFIX),
  milestone: idRe(MILESTONE_ID_PREFIX),
  slice: idRe(SLICE_ID_PREFIX),
  release: idRe(RELEASE_GROUP_ID_PREFIX),
  verification: idRe(VERIFICATION_ID_PREFIX),
});
// Codes only an OAR handler (the project peer path, its peer auth) answers.
const OAR_CODES = new Set([
  ...Object.values(PROJECT_ERRORS),
  ...Object.values(PROJECT_MOVE_ERRORS),
  ...Object.values(REMOTE_RELAY_ERROR_CODES),
]);

// The columns each table takes, as an export carries them.
const COLUMNS = Object.freeze({
  project: ['id', 'key', 'name', 'goal', 'state', 'paused_until', 'pause_note', 'rules_md', 'repo_json', 'stale_days',
    'stub_floor', 'created_by_json', 'created_at', 'updated_at', 'archived_at', 'version'],
  milestone: ['id', 'project_id', 'position', 'key', 'title', 'goal', 'state', 'closed_by_json', 'closed_at', 'version',
    'created_at', 'updated_at'],
  slice: ['id', 'project_id', 'milestone_id', 'position', 'key', 'title', 'state', 'owner_verifies', 'depends_on_json',
    'notes_md', 'spec_ref', 'implemented_json', 'verified_json', 'commit_check', 'commit_checked_at', 'claimed_json',
    'implementers_json', 'merged_json', 'stub_json', 'target_branch', 'version', 'created_at', 'updated_at'],
  link: ['project_id', 'slice_id', 'kind', 'relay_id', 'ref', 'title', 'added_by_json', 'added_at'],
  group: ['relay_id', 'group_id', 'added_by_json', 'added_at'],
  history: ['project_id', 'at', 'actor_json', 'action', 'milestone_id', 'slice_id', 'before_json', 'after_json',
    'write_id', 'queued_at'],
  writeResult: ['write_id', 'outcome_json', 'at'],
  verification: ['id', 'project_id', 'slice_id', 'slice_version', 'evidence_json', 'requested_by_json', 'state',
    'created_at', 'decided_at', 'decided_by_json'],
  releaseGroup: ['id', 'project_id', 'position', 'key', 'title', 'goal', 'state', 'version', 'release_json',
    'created_by_json', 'created_at', 'updated_at'],
  releaseMember: ['project_id', 'group_id', 'kind', 'item_id', 'added_by_json', 'added_at'],
});
// Columns the tables hold NOT NULL that may be empty: a null there is
// refused before the import's transaction, never left to SQLite.
const NOT_NULL = Object.freeze({
  project: ['goal', 'pause_note', 'rules_md', 'stale_days'],
  milestone: ['position', 'key', 'title', 'goal'],
  slice: ['position', 'key', 'title', 'owner_verifies', 'depends_on_json', 'notes_md', 'spec_ref', 'commit_check', 'implementers_json'],
  releaseGroup: ['position', 'key', 'title'],
});
const JSON_COLUMNS = new Set(['repo_json', 'created_by_json', 'closed_by_json', 'depends_on_json', 'implemented_json',
  'verified_json', 'claimed_json', 'implementers_json', 'merged_json', 'stub_json', 'added_by_json', 'actor_json', 'before_json', 'after_json',
  'outcome_json', 'evidence_json', 'requested_by_json', 'decided_by_json', 'release_json']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function moveError(code, status, message, details = {}) {
  const error = new ProjectError(code, message, details);
  error.status = status;
  return error;
}

function refusedMove(reason, message, details = {}) {
  return moveError(PROJECT_MOVE_ERRORS.refused, 409, message, { reason, ...details });
}

function invalidExport(message, details = {}) {
  return refusedMove('invalid_export', `the export is not one this relay takes: ${message}`, details);
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A move id: `mov_` and 24 random characters. */
export function newMoveId() {
  return `mov_${randomBytes(18).toString('base64url')}`;
}

/** The size of an import request as sent, in bytes. */
export function moveBytes(payload) {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

/**
 * The 404 an older OAR answers for a path it does not have: no JSON body,
 * and Express's page naming the path. A bare 404 (a proxy's, an empty
 * one) is not it.
 */
export function isRouteMissing(error, path) {
  if (!isRemoteRelayError(error) || Number(error.status) !== 404 || isPlainObject(error.remoteBody)) return false;
  return new RegExp(`Cannot POST [^<\\n]*${escapeRe(path)}(?![\\w/-])`).test(String(error.remoteText || ''));
}

/** A refusal C's handler (or its peer auth) gave: a 4xx with an OAR code in its JSON body. */
export function isDefiniteRefusal(error) {
  if (!isRemoteRelayError(error)) return false;
  const status = Number(error.status);
  if (!(status >= 400 && status < 500) || status === 408 || status === 429) return false;
  return OAR_CODES.has(text(error.remoteBody?.code));
}

// The request never left this relay: no key or pairing to send it with, or
// a connection that never opened.
function neverSent(error) {
  if (!isRemoteRelayError(error)) return false;
  if (outboxFailure(error) === 'unsent') return true;
  return text(error.code) === REMOTE_RELAY_ERROR_CODES.unauthorized && !Number(error.status);
}

// A JSON column's value with every relayName in it blanked and no lineage;
// the same text when it names neither.
function idsOnly(value) {
  if (typeof value !== 'string' || !/"(relayName|lineage)"/.test(value)) return value;
  let changed = value.includes('"lineage"');
  const blank = (node) => {
    if (Array.isArray(node)) return node.map(blank);
    if (!isPlainObject(node)) return node;
    return Object.fromEntries(Object.entries(node).map(([key, inner]) => {
      if (key === 'relayName' && typeof inner === 'string' && inner) {
        changed = true;
        return [key, ''];
      }
      return [key, blank(inner)];
    }));
  };
  try {
    const out = blank(JSON.parse(value, lineless));
    return changed ? JSON.stringify(out) : value;
  } catch {
    return value;
  }
}

/** A's rows as they go to C: actors by ids only (no relay names this relay gave), no local numbering. */
export function exportOf(rows, selfRelayId) {
  // A write id of this relay's own sessions has no relay prefix; on C it
  // carries this relay's, as a write this relay sends there would.
  const asPeer = (id) => (typeof id === 'string' && id && !id.includes(':') ? `${selfRelayId}:${id}` : id ?? null);
  const pick = (row, columns) => Object.fromEntries(columns.map((column) => [column, JSON_COLUMNS.has(column) ? idsOnly(row[column] ?? null) : row[column] ?? null]));
  return {
    format: PROJECT_MOVE_FORMAT,
    homeRelayId: selfRelayId,
    project: pick(rows.project, COLUMNS.project),
    milestones: rows.milestones.map((row) => pick(row, COLUMNS.milestone)),
    slices: rows.slices.map((row) => pick(row, COLUMNS.slice)),
    links: rows.links.map((row) => pick(row, COLUMNS.link)),
    groups: rows.groups.map((row) => pick(row, COLUMNS.group)),
    history: rows.history.map((row) => ({ ...pick(row, COLUMNS.history), write_id: asPeer(row.write_id) })),
    writeResults: rows.writeResults.map((row) => ({ ...pick(row, COLUMNS.writeResult), write_id: asPeer(row.write_id) })),
    verifications: rows.verifications.map((row) => pick(row, COLUMNS.verification)),
    releaseGroups: (rows.releaseGroups || []).map((row) => pick(row, COLUMNS.releaseGroup)),
    releaseMembers: (rows.releaseMembers || []).map((row) => pick(row, COLUMNS.releaseMember)),
    // Each relay's usage as this home keeps it, its own too (project-usage-move.mjs).
    ...(rows.usagePeers?.length ? { usagePeers: rows.usagePeers } : {}),
  };
}

// One exported row: only its table's columns, each a string, a number or
// null, JSON columns parsed once, required ones present.
function checkRow(row, columns, table, required = []) {
  if (!isPlainObject(row)) throw invalidExport(`a ${table} row is not an object`, { table });
  const out = {};
  for (const column of columns) {
    const value = row[column] ?? null;
    if (value !== null && typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) {
      throw invalidExport(`${table}.${column} has a value of the wrong type`, { table, column });
    }
    if (value !== null && JSON_COLUMNS.has(column)) {
      try {
        JSON.parse(value);
      } catch {
        throw invalidExport(`${table}.${column} is not JSON`, { table, column });
      }
    }
    out[column] = value;
  }
  for (const column of required) {
    if (out[column] === null || out[column] === '') throw invalidExport(`${table}.${column} is missing`, { table, column });
  }
  for (const column of NOT_NULL[table] || []) {
    if (out[column] === null) throw invalidExport(`${table}.${column} is missing`, { table, column });
  }
  return out;
}

function listOf(value, name) {
  if (!Array.isArray(value)) throw invalidExport(`${name} is not a list`, { table: name });
  return value;
}

function uniqueIds(rows, table) {
  const ids = new Set();
  for (const row of rows) {
    if (ids.has(row.id)) throw invalidExport(`${table} ${row.id} is there twice`, { table, id: row.id });
    ids.add(row.id);
  }
  return ids;
}

/**
 * C's check of an import's export, before its transaction: every row's
 * shape, ids and the links between them. Answers the rows to insert, or
 * throws PROJECT_MOVE_REFUSED (reason invalid_export).
 */
export function checkExport(exported) {
  if (!isPlainObject(exported)) throw invalidExport('it is missing');
  if (exported.format !== PROJECT_MOVE_FORMAT) throw invalidExport(`format ${String(exported.format)} is not ${PROJECT_MOVE_FORMAT}`, { field: 'format' });
  const project = checkRow(exported.project, COLUMNS.project, 'project', ['id', 'key', 'name', 'state', 'created_by_json', 'created_at', 'updated_at', 'version']);
  if (!ID_RE.project.test(project.id)) throw invalidExport('the project id is not one', { table: 'project', column: 'id' });
  let key = '';
  try {
    key = normalizeProjectKey(project.key);
  } catch {
    key = '';
  }
  if (!key || key !== project.key) throw invalidExport('the project key is not one', { table: 'project', column: 'key' });
  if (!PROJECT_STATES.includes(project.state)) throw invalidExport('the project state is not one', { table: 'project', column: 'state' });
  // No floor from a relay before plan stubs: the column's default 0.
  const floor = project.stub_floor;
  if (floor !== null && !(Number.isInteger(floor) && floor >= 0 && floor <= PROJECT_LIMITS.stubFloor)) {
    throw invalidExport(`the project's stub floor is not 0 to ${PROJECT_LIMITS.stubFloor}`, { table: 'project', column: 'stub_floor' });
  }
  const ofProject = (row, table) => {
    if (row.project_id !== project.id) throw invalidExport(`a ${table} row names another project`, { table });
    return row;
  };
  const milestones = listOf(exported.milestones, 'milestones').map((row) => ofProject(checkRow(row, COLUMNS.milestone, 'milestone', ['id', 'project_id', 'state', 'created_at', 'updated_at', 'version']), 'milestone'));
  for (const row of milestones) {
    if (!ID_RE.milestone.test(row.id) || !MILESTONE_STATES.includes(row.state)) throw invalidExport(`milestone ${row.id} is not one`, { table: 'milestone' });
  }
  const milestoneIds = uniqueIds(milestones, 'milestone');
  const slices = listOf(exported.slices, 'slices').map((row) => ofProject(checkRow(row, COLUMNS.slice, 'slice', ['id', 'project_id', 'milestone_id', 'state', 'created_at', 'updated_at', 'version']), 'slice'));
  for (const row of slices) {
    if (!ID_RE.slice.test(row.id) || !SLICE_STATES.includes(row.state)) throw invalidExport(`slice ${row.id} is not one`, { table: 'slice' });
    if (!milestoneIds.has(row.milestone_id)) throw invalidExport(`slice ${row.id} names a milestone the export lacks`, { table: 'slice' });
    if (!COMMIT_CHECKS.has(row.commit_check)) throw invalidExport(`slice ${row.id} has an unknown commit check`, { table: 'slice' });
    if (row.target_branch !== null && !isValidBranchName(row.target_branch)) throw invalidExport(`slice ${row.id} has a target branch that is not a branch name`, { table: 'slice' });
  }
  const sliceIds = uniqueIds(slices, 'slice');
  const sliceOrNone = (row, table) => {
    if (row.slice_id !== null && !sliceIds.has(row.slice_id)) throw invalidExport(`a ${table} row names a slice the export lacks`, { table });
    return row;
  };
  const links = listOf(exported.links, 'links').map((row) => sliceOrNone(ofProject(checkRow(row, COLUMNS.link, 'link', ['project_id', 'kind', 'ref', 'added_by_json', 'added_at']), 'link'), 'link'));
  for (const row of links) {
    if (!LINK_KINDS.includes(row.kind)) throw invalidExport('a link has an unknown kind', { table: 'link' });
    row.title ??= '';
  }
  const groups = listOf(exported.groups, 'groups').map((row) => checkRow(row, COLUMNS.group, 'group', ['relay_id', 'group_id', 'added_by_json', 'added_at']));
  const history = listOf(exported.history, 'history').map((row) => ofProject(checkRow(row, COLUMNS.history, 'history', ['project_id', 'at', 'actor_json', 'action']), 'history'));
  const writeResults = listOf(exported.writeResults, 'writeResults').map((row) => checkRow(row, COLUMNS.writeResult, 'writeResult', ['write_id', 'outcome_json', 'at']));
  const verifications = listOf(exported.verifications, 'verifications').map((row) => ofProject(checkRow(row, COLUMNS.verification, 'verification', ['id', 'project_id', 'slice_id', 'slice_version', 'evidence_json', 'requested_by_json', 'state', 'created_at']), 'verification'));
  for (const row of verifications) {
    if (!ID_RE.verification.test(row.id) || !VERIFICATION_STATES.has(row.state)) throw invalidExport(`verification ${row.id} is not one`, { table: 'verification' });
    if (!sliceIds.has(row.slice_id)) throw invalidExport(`verification ${row.id} names a slice the export lacks`, { table: 'verification' });
  }
  uniqueIds(verifications, 'verification');
  // Release groups (0.9.50): an export from an older relay has none.
  const releaseGroups = listOf(exported.releaseGroups ?? [], 'releaseGroups').map((row) => ofProject(checkRow(row, COLUMNS.releaseGroup, 'releaseGroup', ['id', 'project_id', 'key', 'state', 'version', 'created_at', 'updated_at']), 'releaseGroup'));
  for (const row of releaseGroups) {
    if (!ID_RE.release.test(row.id) || !RELEASE_STATES.includes(row.state)) throw invalidExport(`release group ${row.id} is not one`, { table: 'releaseGroup' });
  }
  const releaseIds = uniqueIds(releaseGroups, 'releaseGroup');
  const releaseKeys = new Set();
  for (const row of releaseGroups) {
    const lower = String(row.key).toLowerCase();
    if (releaseKeys.has(lower)) throw invalidExport(`release key ${row.key} is there twice`, { table: 'releaseGroup' });
    releaseKeys.add(lower);
  }
  const members = new Set();
  const releaseMembers = listOf(exported.releaseMembers ?? [], 'releaseMembers').map((row) => ofProject(checkRow(row, COLUMNS.releaseMember, 'releaseMember', ['project_id', 'kind', 'item_id', 'added_at']), 'releaseMember'));
  for (const row of releaseMembers) {
    const items = row.kind === 'milestone' ? milestoneIds : row.kind === 'slice' ? sliceIds : null;
    if (!items || !items.has(row.item_id)) throw invalidExport('a release member names an item the export lacks', { table: 'releaseMember' });
    if (row.group_id !== null && !releaseIds.has(row.group_id)) throw invalidExport('a release member names a group the export lacks', { table: 'releaseMember' });
    const id = `${row.kind}:${row.item_id}`;
    if (members.has(id)) throw invalidExport('a release member is there twice', { table: 'releaseMember' });
    members.add(id);
  }
  // The relays' usage: an export from an older relay has none.
  const usagePeers = checkUsagePeers(exported.usagePeers, project.id);
  return { project, milestones, slices, links, groups, history, writeResults, verifications, releaseGroups, releaseMembers, usagePeers };
}

/**
 * `parts` from createProjectParts; `registry` and `client` reach the paired
 * relays; `outbox` the tracker outbox (or null); `projectRefs` the
 * sessions' refs (or null); `auditWrite(entry)` the dispatcher's.
 * `parts.importsAtOnceForTests` (createProjectParts' option; the server
 * never sets it): without the offers table an import lands at once, as an
 * OAR before 0049 does. Without it such a relay refuses the import.
 */
export function createProjectMove({
  parts,
  db,
  registry = null,
  client = null,
  outbox = null,
  projectRefs = null,
  auditWrite = () => {},
  logger = console,
  now = () => Date.now(),
  limits = PROJECT_MOVE_LIMITS,
  offerLimits = PROJECT_MOVE_OFFER_LIMITS,
  olderTarget = MOVE_TO_OLDER_TARGET,
} = {}) {
  let hasTable = false;
  let sql = null;
  // Move ids this relay is resolving now: the sweep leaves them alone.
  const busy = new Set();
  // Moves whose long wait was logged once.
  const told = new Set();
  // Why an open move's last status ask settled nothing (moveId → a
  // MOVE_WAIT_CASES value). Kept in memory only: unknown after a restart
  // until the sweep asks again.
  const why = new Map();
  const iso = () => new Date(now()).toISOString();

  function available() {
    if (hasTable) return true;
    try {
      hasTable = !!db?.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PROJECT_MOVES_TABLE);
    } catch {
      hasTable = false;
    }
    return hasTable;
  }

  function stmts() {
    sql ??= {
      insert: db.prepare(`INSERT INTO ${PROJECT_MOVES_TABLE}
        (move_id, direction, project_id, peer_relay_id, state, created_at, updated_at, code)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      fence: db.prepare(`INSERT OR IGNORE INTO ${PROJECT_MOVES_TABLE}
        (move_id, direction, project_id, peer_relay_id, state, created_at, updated_at, code)
        VALUES (?, 'in', ?, ?, 'refused', ?, ?, ?)`),
      row: db.prepare(`SELECT * FROM ${PROJECT_MOVES_TABLE} WHERE move_id = ? AND direction = ?`),
      cameFrom: db.prepare(`SELECT peer_relay_id FROM ${PROJECT_MOVES_TABLE}
        WHERE project_id = ? AND direction = 'in' AND state = 'imported' ORDER BY updated_at DESC, move_id DESC LIMIT 1`),
      open: db.prepare(`SELECT * FROM ${PROJECT_MOVES_TABLE} WHERE direction = 'out' AND state = 'moving' ORDER BY created_at, move_id`),
      openOf: db.prepare(`SELECT * FROM ${PROJECT_MOVES_TABLE} WHERE direction = 'out' AND state = 'moving' AND project_id = ? ORDER BY created_at DESC LIMIT 1`),
      settle: db.prepare(`UPDATE ${PROJECT_MOVES_TABLE} SET state = ?, code = ?, updated_at = ?
        WHERE move_id = ? AND direction = 'out' AND state = 'moving'`),
      ...(offers.available() ? {
        note: db.prepare(`UPDATE ${PROJECT_MOVES_TABLE} SET note = ? WHERE move_id = ? AND direction = 'out'`),
        lease: db.prepare(`UPDATE ${PROJECT_MOVES_TABLE} SET lease_until = ?, updated_at = ?
          WHERE move_id = ? AND direction = 'out' AND state = 'moving'`),
      } : {}),
      later: db.prepare(`UPDATE ${PROJECT_MOVES_TABLE} SET attempts = attempts + 1, next_try_at = ?, updated_at = ?
        WHERE move_id = ? AND direction = 'out' AND state = 'moving'`),
    };
    return sql;
  }

  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function selfId() {
    return text(parts.selfRelayId());
  }

  // The project service, told where a long-open move's note comes from (it
  // is made again when the instance id changes).
  let notedService = null;
  function noted() {
    const service = parts.service();
    if (service !== notedService) {
      service.moves.setNote(stuckNote);
      notedService = service;
    }
    return service;
  }

  async function pairedEntry(relayId) {
    const entries = (await registry?.list?.()) || [];
    return entries.find((entry) => text(entry?.relayId) === relayId && !entry.identityHold) || null;
  }

  function audit(entry, projectId, outcome, ok) {
    try {
      auditWrite({ conversationId: null, action: 'move_project', relay: { name: text(entry?.name), id: entry?.id ?? null }, session: projectId, outcome, ok });
    } catch {}
  }

  // ─── A: the move out ───────────────────────────────────────────────────────

  // The other relay holds the project: one transaction drops it here and
  // points everything this relay keeps for it at the new home.
  function commit(row) {
    const service = noted();
    const self = selfId();
    const done = service.transact(() => {
      if (stmts().row.get(row.move_id, 'out')?.state !== 'moving') return false;
      const rows = service.moves.rowsOf(row.project_id);
      service.moves.commit(row.project_id, { toRelayId: row.peer_relay_id });
      projectRefs?.repoint?.({ oldHome: self, projectId: row.project_id, newHome: row.peer_relay_id, answered: true, sliceIds: (rows?.slices || []).map((slice) => slice.id) });
      parts?.filings?.()?.repoint?.({ oldHome: self, projectId: row.project_id, newHome: row.peer_relay_id });
      parts?.groupLinks?.()?.moved?.({ project: rows?.project, groups: rows?.groups, from: self, to: row.peer_relay_id, self });
      outbox?.retarget?.(self, row.project_id, row.peer_relay_id);
      // The other relays' usage went with the export.
      parts?.usage?.()?.dropPeers(row.project_id);
      stmts().settle.run('committed', null, iso(), row.move_id);
      return true;
    }, { immediate: true });
    if (done) {
      try { outbox?.kick?.(); } catch {}
    }
    return done;
  }

  // The move did not happen: the project takes writes here again. `extra`:
  // the reason C's person gave (`note`).
  function clear(row, code, extra = {}) {
    const service = noted();
    return service.transact(() => {
      if (stmts().row.get(row.move_id, 'out')?.state !== 'moving') return false;
      service.moves.end(row.project_id, { moveId: row.move_id, toRelayId: row.peer_relay_id, code, ...extra });
      stmts().settle.run('cancelled', code, iso(), row.move_id);
      if (typeof extra.note === 'string') stmts().note?.run(extra.note, row.move_id);
      return true;
    }, { immediate: true });
  }

  function later(row) {
    const tries = Number(row.attempts) || 0;
    const pause = limits.retryMs[Math.min(tries, limits.retryMs.length - 1)];
    stmts().later.run(new Date(now() + pause).toISOString(), iso(), row.move_id);
    // The outbox's pass sweeps open moves; a kick keeps its timer going.
    try { outbox?.kick?.(); } catch {}
  }

  // { held } | { offered } | { refused: code } | { unsure }
  async function sendImport(entry, payload) {
    try {
      const answer = await client.request(entry, 'POST', PROJECT_MOVE_PATHS.import_project, { body: payload, hops: 1, timeoutMs: limits.importTimeoutMs });
      if (answer?.ok === true && answer.imported === true && text(answer.moveId) === payload.moveId) return { held: true };
      if (answer?.ok === true && answer.offered === true && text(answer.moveId) === payload.moveId) return { offered: true };
      return { unsure: true };
    } catch (error) {
      if (isRouteMissing(error, PROJECT_MOVE_PATHS.import_project)) return { refused: REMOTE_RELAY_ERROR_CODES.unsupported };
      if (isDefiniteRefusal(error)) return { refused: text(error.remoteBody.code), details: error.remoteBody?.details };
      if (neverSent(error)) return { refused: text(error.code) || REMOTE_RELAY_ERROR_CODES.offline, unsent: true };
      return { unsure: true };
    }
  }

  // What C holds of the move: { held } | { offered } | { refused: code,
  // note? } | { unsure }. Only C's own answer settles it. An older OAR's
  // page for a missing move-status path does not: C may have taken the
  // import before it went back to that release, and may hold it again
  // after an upgrade. Each unsure answer notes why (see `why` above).
  // `withdraw`: C ends an offer it still holds (a refusal answers that).
  async function askStatus(row, { withdraw = false } = {}) {
    const unsure = (cause) => {
      why.set(row.move_id, cause);
      return { unsure: true };
    };
    const entry = await pairedEntry(row.peer_relay_id);
    if (!entry || !client) return unsure(MOVE_WAIT_CASES.unpaired);
    try {
      const answer = await client.request(entry, 'POST', PROJECT_MOVE_PATHS.move_status, { body: { moveId: row.move_id, ...(withdraw ? { withdraw: true } : {}) }, hops: 1, timeoutMs: limits.statusTimeoutMs });
      const state = text(answer?.state);
      if (answer?.ok !== true || text(answer.moveId) !== row.move_id) return unsure(MOVE_WAIT_CASES.noAnswer);
      if (state === 'imported') return { held: true, entry };
      if (state === 'refused') {
        // C's person's reason: another relay's text, clipped again here.
        const owner = text(answer.reason) === 'owner_refused';
        return { refused: text(answer.code) || PROJECT_MOVE_ERRORS.refused, entry, ...(owner ? { note: moveNote(answer.note) } : {}) };
      }
      if (state === 'offered') {
        why.set(row.move_id, MOVE_WAIT_CASES.owner);
        return { offered: true, entry };
      }
      return unsure(MOVE_WAIT_CASES.noAnswer);
    } catch (error) {
      if (isRouteMissing(error, PROJECT_MOVE_PATHS.move_status)) return unsure(MOVE_WAIT_CASES.tooOld);
      // No key, an identity hold, or a key the other relay refused (401).
      const keyless = isRemoteRelayError(error) && text(error.code) === REMOTE_RELAY_ERROR_CODES.unauthorized;
      return unsure(keyless ? MOVE_WAIT_CASES.unpaired : MOVE_WAIT_CASES.noAnswer);
    }
  }

  // One outcome, settled: the answer moveProject and cancelMove give.
  function settleWith(row, entry, outcome) {
    const base = { projectId: row.project_id, moveId: row.move_id, toRelayId: row.peer_relay_id };
    if (outcome.held || outcome.refused) why.delete(row.move_id);
    if (outcome.offered) {
      why.set(row.move_id, MOVE_WAIT_CASES.owner);
      later(stmts().row.get(row.move_id, 'out') || row);
      audit(entry, row.project_id, 'offered', true);
      return { ok: true, ...base, state: 'moving', awaiting: 'owner' };
    }
    if (outcome.held) {
      commit(row);
      audit(entry, row.project_id, 'moved', true);
      return { ok: true, ...base, state: 'moved', homeRelayId: row.peer_relay_id };
    }
    if (outcome.refused) {
      const owner = typeof outcome.note === 'string';
      const reason = outcome.refused === PROJECT_MOVE_ERRORS.refused && isPlainObject(outcome.details) ? text(outcome.details.reason) : '';
      const words = Object.prototype.hasOwnProperty.call(MOVE_TARGET_REFUSAL_TEXT, reason) ? MOVE_TARGET_REFUSAL_TEXT[reason] : '';
      clear(row, outcome.refused, owner ? { note: outcome.note } : {});
      audit(entry, row.project_id, outcome.refused, false);
      throw refusedMove('target_refused', `the other relay did not take the project (${words || outcome.refused}); it stays here and takes writes again`, {
        ...base,
        code: outcome.refused,
        ...(words ? { targetReason: reason } : {}),
        ...(owner ? { by: 'owner', note: outcome.note } : {}),
        ...(isPlainObject(outcome.details) && text(outcome.details.field) ? { field: text(outcome.details.field) } : {}),
      });
    }
    later(stmts().row.get(row.move_id, 'out') || row);
    audit(entry, row.project_id, 'unsure', false);
    return { ok: true, ...base, state: 'moving', unresolved: true };
  }

  async function resolveRow(row, { withdraw = false } = {}) {
    if (busy.has(row.move_id)) return { ok: true, projectId: row.project_id, moveId: row.move_id, toRelayId: row.peer_relay_id, state: 'moving', unresolved: true };
    busy.add(row.move_id);
    try {
      const outcome = await askStatus(row, { withdraw });
      return settleWith(row, outcome.entry || null, outcome);
    } finally {
      busy.delete(row.move_id);
    }
  }

  /**
   * The person moves `project` (a key or id of this relay) to the paired
   * relay `toRelayId`. Resolves { state: 'moved', homeRelayId } once that
   * relay holds it, or { state: 'moving', unresolved: true } when it did not
   * answer (the sweep asks it again); throws PROJECT_MOVE_REFUSED when it
   * refused or nothing started, PROJECT_TOO_LONG for an export over
   * maxBytes, and the project's own refusals.
   */
  async function moveProject(actor, project, { toRelayId } = {}) {
    if (!available()) throw refusedMove('unavailable', 'moving projects needs a database upgrade on this relay');
    const to = text(toRelayId);
    const self = selfId();
    if (!to || to === self) throw refusedMove('not_paired', 'name the instance id of a paired relay to move the project to');
    const entry = client ? await pairedEntry(to) : null;
    if (!entry) throw refusedMove('not_paired', 'the project can move only to a relay paired with this one now');
    // Nothing is marked before the other relay answers that it keeps projects.
    let identity = null;
    try {
      identity = await client.request(entry, 'GET', '/api/relay/identity', { hops: 1, timeoutMs: limits.statusTimeoutMs });
    } catch (error) {
      if (!isRemoteRelayError(error) || Number(error.status) !== 404) {
        throw refusedMove('unreachable', 'the other relay did not answer; nothing was changed', { code: text(error?.code) || REMOTE_RELAY_ERROR_CODES.offline });
      }
    }
    if (!(Number(identity?.remoteRelays?.projects) >= 1)) {
      throw refusedMove('too_old', 'the other relay runs an OAR without the project tracker for paired relays; nothing was changed', { code: REMOTE_RELAY_ERROR_CODES.unsupported });
    }
    if (olderTarget === 'refuse' && !(Number(identity.remoteRelays.projects) >= PROJECTS_WITH_OFFERS)) {
      throw refusedMove('too_old', 'the other relay runs an OAR without the Accept card for moves; update it first. Nothing was changed', { code: REMOTE_RELAY_ERROR_CODES.unsupported });
    }
    const service = noted();
    const moveId = newMoveId();
    let payload = null;
    let row = null;
    service.transact(() => {
      const marked = service.moves.start(actor, project, { moveId, toRelayId: to });
      const rows = service.moves.rowsOf(marked.id);
      const usagePeers = exportUsagePeers(parts?.usage?.(), { projectId: marked.id, selfRelayId: self, at: iso() });
      payload = { moveId, toRelayId: to, export: exportOf({ ...rows, usagePeers }, self) };
      const bytes = moveBytes(payload);
      if (bytes > limits.maxBytes) {
        throw new ProjectError(PROJECT_ERRORS.tooLong, `the project is too large to move (${bytes} bytes; at most ${limits.maxBytes})`, { field: 'project', max: limits.maxBytes, bytes });
      }
      const at = iso();
      stmts().insert.run(moveId, 'out', marked.id, to, 'moving', at, at, null);
      row = stmts().row.get(moveId, 'out');
    }, { immediate: true });
    busy.add(moveId);
    try {
      const outcome = await sendImport(entry, payload);
      if (!outcome.unsure) return settleWith(row, entry, outcome);
      // No answer that settles it: ask what C holds, once now.
      const status = await askStatus(row);
      return settleWith(row, status.entry || entry, status);
    } finally {
      busy.delete(moveId);
    }
  }

  // Until when C's Accept holds the move open, or '' (none, or over).
  function leaseOf(row) {
    const until = text(row?.lease_until);
    return until && until > iso() ? until : '';
  }

  /**
   * The person asks again about a move still open: resolves as moveProject
   * does once the other relay answers; throws PROJECT_MOVE_UNRESOLVED (the
   * project stays moving) while it does not, with `details.case` (why it
   * waits). `withdraw`: the other relay ends an offer it still holds (a
   * refusal: the move is cancelled). Nothing cancels the move here alone:
   * while the other relay cannot be asked, it stays moving until the relays
   * are paired again or that relay answers.
   */
  async function cancelMove(actor, project, { withdraw = false } = {}) {
    const service = noted();
    const view = service.readProject(project, { historyLimit: 0 });
    if (actor?.kind !== 'person') throw new ProjectError(PROJECT_ERRORS.ownerOnly, 'only the person on this relay may ask about a move', {});
    const row = available() ? stmts().openOf.get(view.project.id) : null;
    if (!row) throw refusedMove('not_moving', 'the project is not moving', { projectId: view.project.id });
    const answer = await resolveRow(row, { withdraw });
    if (answer.state !== 'moving') return answer;
    const base = { projectId: row.project_id, moveId: row.move_id, toRelayId: row.peer_relay_id };
    const cause = why.get(row.move_id) || null;
    const current = stmts().row.get(row.move_id, 'out');
    const lease = leaseOf(current);
    // leased: the other relay's Accept held the move once, so it may hold the
    // project already.
    const leased = !!text(current?.lease_until);
    const details = { ...base, case: cause, ...(lease ? { leaseUntil: lease } : {}), ...(leased ? { leased: true } : {}) };
    if (cause === MOVE_WAIT_CASES.owner) {
      throw moveError(PROJECT_MOVE_ERRORS.unresolved, 409, 'the other relay\'s person has not answered the move yet; the project stays moving', details);
    }
    if (lease) {
      throw moveError(PROJECT_MOVE_ERRORS.unresolved, 409, 'the other relay\'s person is accepting the move; ask again in a few minutes', details);
    }
    if (leased) {
      throw moveError(PROJECT_MOVE_ERRORS.unresolved, 409, 'the other relay\'s person accepted the move, so it may hold the project already; the project stays moving until the relays are paired again and it answers', details);
    }
    if (cause === MOVE_WAIT_CASES.unpaired) {
      throw moveError(PROJECT_MOVE_ERRORS.unresolved, 409, 'the other relay is not paired with this one now, so it cannot be asked; the project stays moving until the relays are paired again and it answers', details);
    }
    if (cause === MOVE_WAIT_CASES.tooOld) {
      throw moveError(PROJECT_MOVE_ERRORS.unresolved, 409, 'the other relay runs an OAR without the move-status path; the project stays moving until it is updated and answers', details);
    }
    throw moveError(PROJECT_MOVE_ERRORS.unresolved, 409, 'the other relay has not answered what became of the move; the project stays moving and this relay asks again', details);
  }

  /** The open moves whose next try is due, one at a time. */
  async function sweep() {
    if (!available()) return;
    try { noted(); } catch {}
    const at = iso();
    for (const row of stmts().open.all()) {
      if (busy.has(row.move_id) || (row.next_try_at && row.next_try_at > at)) continue;
      let answer = null;
      try {
        // eslint-disable-next-line no-await-in-loop -- one move at a time
        answer = await resolveRow(row);
      } catch (error) {
        if (!(error instanceof ProjectError)) warn(`move ${shortId(row.move_id)} not resolved: ${text(error?.code) || text(error?.name) || 'error'}`);
      }
      // One line, ids only, once a move is open for stuckMs (not while a person decides).
      if (answer?.state === 'moving' && answer.awaiting !== 'owner' && !told.has(row.move_id) && now() - Date.parse(row.created_at) >= limits.stuckMs) {
        told.add(row.move_id);
        warn(`move ${shortId(row.move_id)} of project ${shortId(row.project_id)} to relay ${shortId(row.peer_relay_id)} unresolved since ${row.created_at}`);
      }
    }
  }

  function anyOpen() {
    try {
      return available() && stmts().open.all().length > 0;
    } catch {
      return false;
    }
  }

  function noteOf(row) {
    if (now() - Date.parse(row.created_at) < limits.stuckMs) return null;
    return { since: row.created_at, toRelayId: row.peer_relay_id, why: why.get(row.move_id) || null };
  }

  /**
   * `moveStuck` for reads: { since, toRelayId, why } once a move is open for
   * stuckMs; `why` is a MOVE_WAIT_CASES value, or null while unknown.
   */
  function stuckNote(projectId) {
    if (!available()) return null;
    const row = stmts().openOf.get(text(projectId));
    return row ? noteOf(row) : null;
  }

  /**
   * The open move of a project: null, or { toRelayId, since, stuck,
   * awaiting }; `awaiting: 'owner'` while the other relay's person has its
   * card (not stuck then).
   */
  function moveState(projectId) {
    if (!available()) return null;
    const row = stmts().openOf.get(text(projectId));
    if (!row) return null;
    const awaiting = why.get(row.move_id) === MOVE_WAIT_CASES.owner;
    const note = awaiting ? null : noteOf(row);
    return { toRelayId: row.peer_relay_id, since: row.created_at, stuck: note ? { since: note.since, case: note.why } : null, awaiting: awaiting ? 'owner' : null };
  }

  // ─── C: the move in ────────────────────────────────────────────────────────

  function logIn(action, relayId, outcome) {
    try { logger?.log?.(`${LOG_PREFIX} peer ${action} relay=${shortId(relayId)} → ${outcome}`); } catch {}
  }

  function moveIdOf(body) {
    const moveId = text(body?.moveId);
    if (!MOVE_ID_RE.test(moveId)) throw new ProjectError(PROJECT_ERRORS.invalid, 'a move names its move id', { field: 'moveId' });
    return moveId;
  }

  function fence(moveId, projectId, relayId, code) {
    try {
      const at = iso();
      stmts().fence.run(moveId, text(projectId), relayId, at, at, code);
    } catch (error) {
      warn(`move ${shortId(moveId)} refusal not kept: ${text(error?.code) || 'error'}`);
    }
  }

  // Throws for rows this relay holds already: a key, or an id.
  function clash(service, rows) {
    const found = service.moves.clash(rows);
    if (found?.field === 'key') throw new ProjectError(PROJECT_ERRORS.keyTaken, `a project with the key "${found.id}" exists here`, { key: found.id });
    if (found) throw refusedMove('id_taken', `this relay holds ${found.field} ${found.id} already`, { field: found.field, id: found.id });
  }

  // The rows land here and point at this relay, inside the caller's
  // transaction: the import's history seq.
  function land(service, moveId, relayId, rows) {
    if (stmts().row.get(moveId, 'in')) throw refusedMove('refused_before', 'this move was settled here already; start a new move');
    clash(service, rows);
    const self = selfId();
    const projectId = rows.project.id;
    const at = iso();
    const inserted = service.moves.insert(rows, { moveId, fromRelayId: relayId });
    stmts().insert.run(moveId, 'in', projectId, relayId, 'imported', at, at, null);
    projectRefs?.repoint?.({ oldHome: relayId, projectId, newHome: self, answered: true, sliceIds: rows.slices.map((slice) => slice.id) });
    parts?.filings?.()?.repoint?.({ oldHome: relayId, projectId, newHome: self });
    parts?.groupLinks?.()?.moved?.({ project: rows.project, groups: rows.groups, from: relayId, to: self, self });
    landUsagePeers(parts?.usage?.(), { projectId, selfRelayId: self, peers: rows.usagePeers });
    // The paired relays repoint what they keep under the old home when they
    // are next asked for their activity (project-usage-move.mjs).
    return inserted;
  }

  /** The relay a project of this relay moved in from last, or null. */
  function movedFrom(projectId) {
    if (!text(projectId) || !available()) return null;
    return stmts().cameFrom.get(text(projectId))?.peer_relay_id || null;
  }

  const offers = createProjectMoveOffers({
    db,
    parts,
    registry,
    client,
    logger,
    now,
    limits: offerLimits,
    deps: { errors: PROJECT_MOVE_ERRORS, refused: refusedMove, clash, land, checkExport, isRouteMissing, offersFrom: PROJECTS_WITH_OFFERS },
  });

  async function importProject({ relayId, body }) {
    let moveId = '';
    let projectId = '';
    try {
      moveId = moveIdOf(body);
      if (!available()) throw moveError(REMOTE_RELAY_ERROR_CODES.unsupported, 409, 'this relay cannot take a moved project before a database upgrade');
      const kept = stmts().row.get(moveId, 'in');
      if (kept?.state === 'imported' && kept.peer_relay_id === relayId) {
        logIn('import_project', relayId, 'ok');
        return { moveId, imported: true, projectId: kept.project_id, duplicate: true };
      }
      if (kept) throw refusedMove('refused_before', 'this move was refused here already; start a new move', { code: kept.code || null });
      if (text(body?.toRelayId) !== selfId()) throw refusedMove('wrong_target', 'the move is meant for another relay');
      if (text(body?.export?.homeRelayId) !== relayId) throw refusedMove('wrong_home', 'the export does not come from the project\'s home');
      const bytes = moveBytes(body);
      if (bytes > limits.maxBytes) {
        throw new ProjectError(PROJECT_ERRORS.tooLong, `the export is too large (${bytes} bytes; at most ${limits.maxBytes})`, { field: 'project', max: limits.maxBytes, bytes });
      }
      const rows = checkExport(body.export);
      projectId = rows.project.id;
      const service = noted();
      // This relay's person takes it on a card first (project-move-offer.mjs).
      if (offers.available()) {
        const answer = offers.offer({ moveId, relayId, rows, exported: body.export, bytes });
        logIn('import_project', relayId, answer.duplicate ? 'ok' : 'offered');
        return answer;
      }
      // Never without the person's card: a relay whose 0049 did not run
      // (db-schema retries it next boot) lands nothing.
      if (parts?.importsAtOnceForTests !== true) throw moveError(REMOTE_RELAY_ERROR_CODES.unsupported, 409, 'this relay cannot take a moved project before a database upgrade');
      const seq = service.transact(() => land(service, moveId, relayId, rows), { immediate: true });
      logIn('import_project', relayId, 'ok');
      return { moveId, imported: true, projectId, key: rows.project.key, historySeq: seq };
    } catch (error) {
      const code = text(error?.code) || 'error';
      if (moveId) fence(moveId, projectId, relayId, /^[A-Z][A-Z0-9_]{1,60}$/.test(code) ? code : REMOTE_RELAY_ERROR_CODES.internal);
      logIn('import_project', relayId, /^[A-Z][A-Z0-9_]{1,60}$/.test(code) ? code : 'error');
      throw error;
    }
  }

  // What this relay holds of a move: an offer its person has not answered
  // (`withdraw` ends it), or the move's end. Holding nothing, it refuses the
  // move id for good in the same transaction, so the import can never land
  // after.
  async function moveStatus({ relayId, body }) {
    const moveId = moveIdOf(body);
    if (!available()) throw moveError(REMOTE_RELAY_ERROR_CODES.unsupported, 409, 'this relay keeps no moves before a database upgrade');
    let withdrawn = false;
    const row = db.transaction(() => {
      const kept = stmts().row.get(moveId, 'in');
      if (kept) return kept;
      const held = offers.available() ? offers.status(moveId, relayId, { withdraw: body?.withdraw === true }) : null;
      if (held?.offered) return { state: 'offered', peer_relay_id: relayId };
      if (held?.foreign) return { state: 'refused', peer_relay_id: '' };
      withdrawn = !!held?.withdrawn;
      if (!withdrawn) {
        const at = iso();
        stmts().fence.run(moveId, '', relayId, at, at, PROJECT_MOVE_ERRORS.unresolved);
      }
      return stmts().row.get(moveId, 'in');
    }).immediate();
    if (withdrawn) offers.changed();
    if (row.peer_relay_id !== relayId) return { moveId, state: 'refused', code: PROJECT_MOVE_ERRORS.refused };
    logIn('move_status', relayId, row.state);
    // The person's Refuse carries a note ('' when none was given).
    const owner = row.state === 'refused' && row.code === PROJECT_MOVE_ERRORS.refused && typeof row.note === 'string';
    return { moveId, state: row.state, ...(row.code ? { code: row.code } : {}), ...(owner ? { reason: 'owner_refused', note: row.note } : {}) };
  }

  // ─── A: the other relay's Accept asks ─────────────────────────────────────

  // Whether a move of this relay's to the calling relay is still open.
  // `step: 'accept'`: its person accepts; while it is open, it stays open
  // for leaseMs. `step: 'decided'`: its person answered; this relay asks its
  // move-status path now (the call's word is not taken as the answer).
  // Answers moving, committed, cancelled or unknown.
  async function moveCheck({ relayId, body }) {
    const moveId = moveIdOf(body);
    const step = text(body?.step);
    if (step !== 'accept' && step !== 'decided') throw new ProjectError(PROJECT_ERRORS.invalid, 'step is accept or decided', { field: 'step' });
    const row = available() ? stmts().row.get(moveId, 'out') : null;
    if (!row || row.peer_relay_id !== relayId) {
      logIn('move_check', relayId, 'unknown');
      return { moveId, state: 'unknown' };
    }
    if (step === 'accept') {
      const state = db.transaction(() => {
        const current = stmts().row.get(moveId, 'out');
        if (current.state !== 'moving') return current.state;
        stmts().lease?.run(new Date(now() + limits.leaseMs).toISOString(), iso(), moveId);
        return 'moving';
      }).immediate();
      logIn('move_check', relayId, state);
      return { moveId, state };
    }
    if (row.state === 'moving') {
      try {
        await resolveRow(row);
      } catch (error) {
        if (!(error instanceof ProjectError)) warn(`move ${shortId(moveId)} not resolved: ${text(error?.code) || text(error?.name) || 'error'}`);
      }
    }
    const state = stmts().row.get(moveId, 'out')?.state || 'unknown';
    logIn('move_check', relayId, state);
    return { moveId, state };
  }

  // The sweep rides on the outbox's pass (no timer here): the outbox runs
  // it while a move is open, and its stop ends that too.
  function start() {
    // Only an open move needs the stuck note on reads; a relay with none
    // reads nothing here.
    if (anyOpen()) {
      try { noted(); } catch {}
    }
    outbox?.setMover?.({ open: anyOpen, sweep });
  }

  return {
    available,
    moveProject,
    cancelMove,
    sweep,
    stuckNote,
    moveState,
    movedFrom,
    offerItems: () => offers.items(),
    answerOffer: (input) => offers.answer(input),
    handlers: Object.freeze({ import_project: importProject, move_status: moveStatus, move_check: moveCheck }),
    start,
  };
}
