'use strict';

// The person's settings of a project of this relay, and its move to another
// home relay, as project-routes.mjs answers them (the routes are the
// browser's only):
//
// - settingsChanges(body): the fields PATCH /api/projects/:projectId takes,
//   and its `version`, the standing rules included (agents propose a rule
//   with relay_tool propose_rule; only the person sets them).
// - createMoveTargets(...): the paired relays a project can move to. Each
//   relay this relay holds a key for is asked for its identity now (4 at a
//   time, 5 s each), only when the person opens the picker; one that keeps
//   no projects for paired relays is listed with the reason.
// - resolvedMove(error): the answer of "Resolve now" or "Cancel move" for a
//   move the other relay refused or ended: the project stays here, which is
//   the person's answer.

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PEER_KEY_PROTOCOL } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS, ProjectError } from './project-service.mjs';
import { MOVE_TO_OLDER_TARGET, MOVE_WAIT_CASES, PROJECTS_WITH_OFFERS, PROJECT_MOVE_ERRORS } from './project-move.mjs';
import { identityHeld, usablePeerToken } from './remote-relay-peer-keys.mjs';
import { isRemoteRelayError } from './remote-relay-replies.mjs';

// The fields the settings save, as updateProject takes them.
export const PROJECT_SETTINGS_FIELDS = Object.freeze(['name', 'goal', 'key', 'state', 'pausedUntil', 'pauseNote', 'repo', 'staleDays', 'stubFloor', 'archived', 'rules']);
export const MOVE_TARGETS_TIMEOUT_MS = 5_000;
export const MOVE_TARGETS_CONCURRENCY = 4;

// Why a paired relay is not offered as a new home.
export const MOVE_TARGET_REASONS = Object.freeze({
  held: 'its identity changed: confirm it under Remote relays first',
  noKey: 'it no longer takes this relay\'s key',
  noKeyYet: 'there is no key between the two relays yet',
  oneWay: 'added one way: it does not list this relay',
  tooOld: 'it runs an older OAR without projects for paired relays',
  noAnswer: 'it does not answer',
  noCard: 'it runs an older OAR without the Accept card for moves',
});

// What the picker adds to a relay it offers.
export const MOVE_TARGET_NOTES = Object.freeze({
  atOnce: 'it takes the project at once: it runs an older OAR without the Accept card',
});

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message, details = {}) {
  return new ProjectError(PROJECT_ERRORS.invalid, message, details);
}

/**
 * The PATCH body as updateProject takes it: `{ changes, version }`. Throws
 * PROJECT_INVALID for a body without an integer `version`, with a field the
 * settings do not save, or with `rules` that are not text.
 */
export function settingsChanges(body) {
  if (!isPlainObject(body)) throw invalid('the body is an object with the fields to change and the version');
  const { version, ...rest } = body;
  if (!Number.isSafeInteger(version)) throw invalid('version is the project version the change was made on', { field: 'version' });
  const unknown = Object.keys(rest).filter((field) => !PROJECT_SETTINGS_FIELDS.includes(field));
  if (unknown.length) throw invalid(`these fields are not set here: ${unknown.join(', ')}`, { fields: unknown });
  if ('archived' in rest && typeof rest.archived !== 'boolean') throw invalid('archived is true or false', { field: 'archived' });
  if ('rules' in rest && typeof rest.rules !== 'string') throw invalid('rules are text', { field: 'rules' });
  return { changes: rest, version };
}

/**
 * "Resolve now" or "Cancel move" on a move the other relay refused or ended:
 * cancelMove clears it and throws PROJECT_MOVE_REFUSED (target_refused).
 * That is the answer asked for: `{ ok, state: 'cancelled', code }`, with
 * `by: 'owner'` and `note` when that relay's person refused it. Anything
 * else: null.
 */
export function resolvedMove(error) {
  if (!(error instanceof ProjectError) || error.code !== PROJECT_MOVE_ERRORS.refused) return null;
  if (text(error.details?.reason) !== 'target_refused') return null;
  const owner = error.details.by === 'owner' && typeof error.details.note === 'string';
  return {
    ok: true,
    state: 'cancelled',
    projectId: error.details.projectId || null,
    toRelayId: error.details.toRelayId || null,
    code: text(error.details.code) || null,
    ...(owner ? { by: 'owner', note: error.details.note } : {}),
  };
}

/** The words for a move the other relay has not answered for yet. */
export const MOVE_UNRESOLVED_TEXT = 'The other relay has not answered what became of the move. The project stays moving until it answers; this relay keeps asking.';
export const MOVE_AWAITING_TEXT = 'The other relay\'s owner has not answered the move yet; the project stays moving.';
export const MOVE_LEASED_TEXT = 'The other relay\'s owner is accepting the move right now. Ask again in a few minutes.';
export const MOVE_ACCEPTED_TEXT = 'The other relay\'s owner accepted the move, so that relay may hold the project already; it is not cancelled here. The project stays moving until the relays are paired again and that relay answers.';
export const MOVE_UNPAIRED_TEXT = 'The other relay is not paired with this one now, so it can\'t be asked. The project stays moving until the relays are paired again and that relay answers.';
export const MOVE_TOO_OLD_TEXT = 'The other relay runs an older OAR that can\'t say what became of the move. The project stays moving until it is updated and answers.';

/** Is `error` the cancelMove refusal while the other relay does not answer? */
export function isUnresolvedMove(error) {
  return error instanceof ProjectError && error.code === PROJECT_MOVE_ERRORS.unresolved;
}

/** The words for that refusal: why the move still waits. */
export function unresolvedMoveText(error) {
  const details = error?.details || {};
  if (details.case === MOVE_WAIT_CASES.owner) return MOVE_AWAITING_TEXT;
  if (text(details.leaseUntil)) return MOVE_LEASED_TEXT;
  if (details.leased === true) return MOVE_ACCEPTED_TEXT;
  if (details.case === MOVE_WAIT_CASES.unpaired) return MOVE_UNPAIRED_TEXT;
  if (details.case === MOVE_WAIT_CASES.tooOld) return MOVE_TOO_OLD_TEXT;
  return MOVE_UNRESOLVED_TEXT;
}

/**
 * `registry` lists the paired relays; `client` asks them; `selfRelayId()`
 * is this relay's instance id. `targets()` answers `{ targets: [...] }`:
 * `{ relayId, name, url, offered, reason? }` per paired relay.
 */
export function createMoveTargets({ registry = null, client = null, selfRelayId = () => '', timeoutMs = MOVE_TARGETS_TIMEOUT_MS, concurrency = MOVE_TARGETS_CONCURRENCY, olderTarget = MOVE_TO_OLDER_TARGET } = {}) {
  function rowOf(entry) {
    return { relayId: text(entry?.relayId) || null, name: text(entry?.name) || text(entry?.id), url: text(entry?.url) || null };
  }

  // A reason not to ask at all, or ''.
  function heldBack(entry) {
    if (identityHeld(entry)) return MOVE_TARGET_REASONS.held;
    const state = text(entry?.peerTokenState);
    if (state === 'revoked' || state === 'gone' || text(entry?.lastStatus).toLowerCase() === 'unauthorized') return MOVE_TARGET_REASONS.noKey;
    if (state === 'unlisted' || entry?.peerInboundOnly === true) return MOVE_TARGET_REASONS.oneWay;
    // A protocol before keys, or no key of its own for this relay yet: it would refuse the import.
    if (!(Number(entry?.protocol) >= REMOTE_RELAY_PEER_KEY_PROTOCOL)) return MOVE_TARGET_REASONS.tooOld;
    if (!usablePeerToken(entry)) return MOVE_TARGET_REASONS.noKeyYet;
    return '';
  }

  async function ask(entry) {
    const row = rowOf(entry);
    const reason = heldBack(entry);
    if (reason) return { ...row, offered: false, reason };
    try {
      const identity = await client.request(entry, 'GET', '/api/relay/identity', { hops: 1, timeoutMs });
      const projects = Number(identity?.remoteRelays?.projects);
      if (!(projects >= 1)) return { ...row, offered: false, reason: MOVE_TARGET_REASONS.tooOld };
      if (projects >= PROJECTS_WITH_OFFERS) return { ...row, offered: true };
      // No Accept card there (olderTarget says what that does).
      if (olderTarget === 'refuse') return { ...row, offered: false, reason: MOVE_TARGET_REASONS.noCard };
      return { ...row, offered: true, note: MOVE_TARGET_NOTES.atOnce };
    } catch (error) {
      if (isRemoteRelayError(error) && Number(error.status) === 404) return { ...row, offered: false, reason: MOVE_TARGET_REASONS.tooOld };
      if (isRemoteRelayError(error) && text(error.code) === REMOTE_RELAY_ERROR_CODES.unauthorized) return { ...row, offered: false, reason: MOVE_TARGET_REASONS.noKey };
      return { ...row, offered: false, reason: MOVE_TARGET_REASONS.noAnswer };
    }
  }

  async function targets() {
    let entries = [];
    try {
      entries = client && registry?.list ? ((await registry.list()) || []) : [];
    } catch {
      entries = [];
    }
    const self = text(selfRelayId());
    const paired = entries.filter((entry) => text(entry?.relayId) && text(entry.relayId) !== self);
    const out = new Array(paired.length);
    let next = 0;
    const worker = async () => {
      while (next < paired.length) {
        const index = next;
        next += 1;
        out[index] = await ask(paired[index]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, paired.length) }, worker));
    return { targets: out };
  }

  return { targets };
}
