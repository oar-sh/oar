'use strict';

/**
 * A relay's usage of a project, sent along with its project calls.
 *
 * A project's home counts a paired relay's turns from that relay's last
 * usage answer (project-usage.mjs). The home asks for one from time to time
 * (project-activity.mjs); between those, every project call a relay makes
 * to the home (read_project, update_slice, ...) carries its current answer
 * for the project the call names, as `usageSnapshot` beside `args`:
 * `{ projectId, usage }`, `usage` as cleanUsage reads it.
 *
 * The calling side (createCallSnapshots) sends one only for a project id it
 * knows (the call names the id, or the home answered that key before), only
 * when it counted turns there, and not while turns of that project are
 * still filed under another relay (a project that moved, not repointed
 * here yet: the part would be incomplete).
 *
 * The home (takeCallSnapshot) stores it under the calling relay's id as its
 * pairing gives it, never an id from the body, and only when the call
 * itself was answered (so past the pairing's permission) and named the same
 * project. It replaces that relay's stored answer, so the same snapshot
 * twice changes nothing but its time. Only cleanUsage's fields are kept:
 * ids, counts, token and cost numbers, days. One that is larger than the
 * bounds (a list past PROJECT_USAGE_ROWS_MAX, or more bytes than
 * PROJECT_USAGE_SNAPSHOT_MAX_BYTES) is refused whole: no part of it is
 * stored and the last answer stays. A snapshot never changes the call's
 * own answer.
 */

import { heldFilingSql } from './project-contributors.mjs';
import { PROJECT_USAGE_ROWS_MAX, cleanUsage } from './project-usage.mjs';
import { PROJECT_USAGE_TURNS_TABLE, hasProjectUsage } from '../migrations/0050-project-usage.mjs';

export const USAGE_SNAPSHOT_FIELD = 'usageSnapshot';
export const PROJECT_USAGE_SNAPSHOT_MAX_BYTES = 512 * 1024;
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const SNAPSHOT_LISTS = ['rows', 'sliceTurns', 'weekTurns', 'sessions'];
// Project keys a relay remembers the ids of, per home.
const KNOWN_KEYS_MAX = 500;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A snapshot as it came: `{ projectId, usage }` (cleaned), or
 * `{ refused }` with why: `invalid`, `too_many_rows` or `too_large`.
 */
export function readUsageSnapshot(value, { maxBytes = PROJECT_USAGE_SNAPSHOT_MAX_BYTES, maxRows = PROJECT_USAGE_ROWS_MAX } = {}) {
  if (!isPlainObject(value) || !isPlainObject(value.usage)) return { refused: 'invalid' };
  const projectId = text(value.projectId);
  if (!PROJECT_ID_RE.test(projectId)) return { refused: 'invalid' };
  for (const name of SNAPSHOT_LISTS) {
    const list = value.usage[name];
    if (list !== undefined && !Array.isArray(list)) return { refused: 'invalid' };
    if (Array.isArray(list) && list.length > maxRows) return { refused: 'too_many_rows' };
  }
  let bytes = 0;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value.usage), 'utf8');
  } catch {
    return { refused: 'invalid' };
  }
  if (bytes > maxBytes) return { refused: 'too_large' };
  const usage = cleanUsage(value.usage);
  return usage ? { projectId, usage } : { refused: 'invalid' };
}

/**
 * The home's side of one answered call. `relayId`: the calling relay as its
 * pairing names it; `args`: the call's checked arguments; `body`: its body;
 * `reply`: the call's `{ status, body }`. Answers `{ stored: true }`,
 * `{ stored: false, reason }`, or null when the call carried none. Never
 * throws.
 */
export function takeCallSnapshot({ usage, service, relayId, args, body, reply, now = () => Date.now(), logger = console } = {}) {
  const sent = isPlainObject(body) ? body[USAGE_SNAPSHOT_FIELD] : undefined;
  if (sent === undefined) return null;
  const no = (reason) => ({ stored: false, reason });
  try {
    if (!usage || !text(relayId)) return no('unavailable');
    if (reply?.status !== 200) return no('call_refused');
    const named = text(args?.project);
    if (!named) return no('no_project');
    const read = readUsageSnapshot(sent);
    if (read.refused) {
      if (read.refused !== 'invalid') {
        try { logger?.warn?.(`[projects] a usage snapshot was refused whole: ${read.refused}`); } catch {}
      }
      return no(read.refused);
    }
    // The project the call itself named and was answered for, on this relay.
    const project = service.readProject(named, { historyLimit: 0 })?.project;
    if (text(project?.id) !== read.projectId) return no('other_project');
    return usage.keepPeer(read.projectId, text(relayId), read.usage, now()) ? { stored: true } : no('unavailable');
  } catch {
    return no('unavailable');
  }
}

/**
 * The calling side. `usage()`: this relay's createProjectUsage; `db`: its
 * database (the turns filed under another home are read there).
 */
export function createCallSnapshots({ usage = () => null, db = () => null, maxBytes = PROJECT_USAGE_SNAPSHOT_MAX_BYTES } = {}) {
  // `${homeRelayId} ${key}` → the project's id, as that home answered it.
  const known = new Map();
  const keyOf = (homeRelayId, key) => `${text(homeRelayId)} ${text(key).toLowerCase()}`;
  const get = (source) => {
    try { return (typeof source === 'function' ? source() : source) || null; } catch { return null; }
  };

  /** A project a home answered: its key names that id there. */
  function learn(homeRelayId, project) {
    const id = text(project?.id);
    if (!text(homeRelayId) || !text(project?.key) || !PROJECT_ID_RE.test(id)) return;
    const key = keyOf(homeRelayId, project.key);
    known.delete(key);
    known.set(key, id);
    while (known.size > KNOWN_KEYS_MAX) known.delete(known.keys().next().value);
  }

  function idOf(homeRelayId, ref) {
    const wanted = text(ref);
    if (PROJECT_ID_RE.test(wanted)) return wanted;
    return wanted ? known.get(keyOf(homeRelayId, wanted)) || null : null;
  }

  // Turns of the project still filed under another relay: it moved and this
  // relay has not followed yet.
  function splitAcrossHomes(homeRelayId, projectId) {
    const database = get(db);
    if (!database || !hasProjectUsage(database)) return false;
    // Not the turns held with a pending link: a snapshot left out for them would tell the home that there are some.
    return !!database.prepare(`SELECT 1 FROM ${PROJECT_USAGE_TURNS_TABLE} p WHERE p.project_id = ? AND p.home_relay_id <> ?${heldFilingSql(database, 'p')} LIMIT 1`).get(projectId, text(homeRelayId));
  }

  /** The body field for a call to `homeRelayId` that names `projectRef` (an id or a key): `{ usageSnapshot }`, or `{}`. */
  function fieldFor(homeRelayId, projectRef) {
    try {
      const home = text(homeRelayId);
      const projectId = home ? idOf(home, projectRef) : null;
      if (!projectId) return {};
      const part = get(usage)?.peerAnswer({ homeRelayId: home, projectId }) || null;
      if (!part?.rows?.length || splitAcrossHomes(home, projectId)) return {};
      const snapshot = { projectId, usage: part };
      return readUsageSnapshot(snapshot, { maxBytes }).refused ? {} : { [USAGE_SNAPSHOT_FIELD]: snapshot };
    } catch {
      return {};
    }
  }

  return { learn, fieldFor, knownSize: () => known.size };
}
