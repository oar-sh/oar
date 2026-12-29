'use strict';

/**
 * A project's usage across a move (project-move.mjs).
 *
 * - The old home's export carries `usagePeers`: the answers it keeps of the
 *   other relays, and its own part under its own id (it counts as one of
 *   the new home's paired relays from then on). The new home stores them
 *   when the project lands, but the one under its own id: its own turns are
 *   repointed there and counted from its rows. So the totals are the same
 *   on the new home at once. The old home drops its copies when the move
 *   commits.
 * - A third relay's turns, cards and session refs still name the old home.
 *   The new home asks it to repoint with its project_activity call, which
 *   then names the old home (`movedFrom`). That relay follows only a move
 *   it can confirm as its own project calls do: the caller is a relay it
 *   pairs with (not on identity hold), it may read projects on both
 *   relays, and the old home, asked for the project by id, answers
 *   PROJECT_MOVED to exactly the calling relay. Then its waiting updates,
 *   cards, turns and refs follow, and its answer carries all its usage.
 *   Its answer says how that went (`repoint`): `none` (it holds nothing
 *   under an earlier home), `done`, `pending` (the old home did not answer;
 *   asked again with the next call) or `refused`. A project that moved
 *   again before the relay followed: it asks each earlier home in turn,
 *   starting at the one it still files under, and follows only when that
 *   leads to the calling relay; else `refused`, with a line in its log.
 * - Until a relay has repointed, the new home keeps the copy the move
 *   carried rather than a partial answer (holdsCarried).
 */

import { REMOTE_RELAY_PROJECT_PEER_PATHS, remoteRelayPermissionAllows } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_USAGE_TURNS_TABLE, hasProjectUsage } from '../migrations/0050-project-usage.mjs';
import { hasProjectFilings } from '../migrations/0047-project-filings.mjs';
import { hasProjectRefColumn } from '../migrations/0045-session-project-ref.mjs';
import { heldFilingSql } from './project-contributors.mjs';
import { pendingLinkSql } from './pending-link.mjs';
import { readUsageSnapshot } from './project-usage-snapshot.mjs';

// The relays whose usage one export carries at most.
export const USAGE_PEERS_MOVE_MAX = 200;
export const REPOINT_STATES = Object.freeze(['none', 'done', 'pending', 'refused']);
const REPOINT_ASK_TIMEOUT_MS = 3000;
// How many homes in a row are asked where the project went.
const REPOINT_HOPS_MAX = 4;
const PROJECT_MOVED = 'PROJECT_MOVED';
const ID_MAX = 200;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The old home's `usagePeers` for its export: the kept answers and its own part. */
export function exportUsagePeers(usage, { projectId, selfRelayId, at } = {}) {
  if (!usage) return [];
  const out = [];
  try {
    const own = usage.peerAnswer({ homeRelayId: selfRelayId, projectId });
    if (own?.rows?.length) out.push({ relayId: selfRelayId, at, usage: own });
    for (const entry of usage.keptPeers(projectId)) {
      if (out.length >= USAGE_PEERS_MOVE_MAX) break;
      if (entry.relayId === selfRelayId) continue;
      out.push({ relayId: entry.relayId, at: entry.at, usage: entry.usage, ...(entry.unpairedAt ? { unpairedAt: entry.unpairedAt } : {}) });
    }
  } catch {
    return out;
  }
  return out;
}

/**
 * An export's `usagePeers` as the new home reads them: each relay once,
 * only the usage fields; an entry that is not one, or past the bounds of a
 * usage snapshot, is left out (the project still moves).
 */
export function checkUsagePeers(list, projectId) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    if (out.length >= USAGE_PEERS_MOVE_MAX) break;
    if (!isPlainObject(entry)) continue;
    const relayId = text(entry.relayId);
    if (!relayId || relayId.length > ID_MAX || seen.has(relayId) || !ISO_RE.test(text(entry.at))) continue;
    const read = readUsageSnapshot({ projectId, usage: entry.usage });
    if (read.refused) continue;
    seen.add(relayId);
    out.push({ relayId, at: text(entry.at), usage: read.usage, ...(ISO_RE.test(text(entry.unpairedAt)) ? { unpairedAt: text(entry.unpairedAt) } : {}) });
  }
  return out;
}

/** The new home stores the carried answers (inside the import's transaction); a newer answer it holds stays. */
export function landUsagePeers(usage, { projectId, selfRelayId, peers } = {}) {
  if (!usage || !Array.isArray(peers) || !peers.length) return 0;
  const held = new Map(usage.keptPeers(projectId).map((entry) => [entry.relayId, entry.at]));
  let stored = 0;
  for (const entry of peers) {
    if (entry.relayId === selfRelayId) continue;
    if (held.has(entry.relayId) && held.get(entry.relayId) >= entry.at) continue;
    if (usage.keepPeer(projectId, entry.relayId, entry.usage, Date.parse(entry.at), { unpairedAt: entry.unpairedAt || null })) stored += 1;
  }
  return stored;
}

/**
 * The new home's rule for a moved-in project (`movedFrom` set): an answer
 * does not replace the carried copy while that relay has not repointed
 * (`repoint` pending or refused), and an answer without usage never does,
 * whatever the relay says (`none` included: it may hold the project under
 * a home it cannot name, or run an older OAR that never repoints).
 */
export function holdsCarried({ movedFrom, repoint, usage } = {}) {
  const state = REPOINT_STATES.includes(repoint) ? repoint : '';
  if (state === 'pending' || state === 'refused') return true;
  return !!text(movedFrom) && !usage?.rows?.length;
}

/**
 * The asked relay's side. `parts` from createProjectParts (its database and
 * filings); `registry` and `client` reach the paired relays; `outbox` and
 * `projectRefs` as in project-remote.mjs.
 */
export function createUsageRepoint({ parts, registry = null, client = null, outbox = null, projectRefs = null, timeoutMs = REPOINT_ASK_TIMEOUT_MS, logger = console } = {}) {
  function heldUnder(home, projectId) {
    const db = parts?.database?.() || null;
    if (!db) return false;
    if (hasProjectUsage(db) && db.prepare(`SELECT 1 FROM ${PROJECT_USAGE_TURNS_TABLE} WHERE home_relay_id = ? AND project_id = ? LIMIT 1`).get(home, projectId)) return true;
    if (hasProjectFilings(db) && db.prepare('SELECT 1 FROM project_filings WHERE home_relay_id = ? AND project_id = ? LIMIT 1').get(home, projectId)) return true;
    return (projectRefs?.count?.({ homeRelayId: home, projectId }) || 0) > 0;
  }

  // An earlier home this relay still files the project's turns or updates
  // under: the project moved more than once before this relay followed.
  function earlierHome(projectId, newHome) {
    const db = parts?.database?.() || null;
    if (!db) return '';
    const other = (table) => text(db.prepare(`SELECT home_relay_id AS home FROM ${table} WHERE project_id = ? AND home_relay_id <> ? ORDER BY home_relay_id LIMIT 1`).get(projectId, newHome)?.home);
    return (hasProjectUsage(db) ? other(PROJECT_USAGE_TURNS_TABLE) : '') || (hasProjectFilings(db) ? other('project_filings') : '');
  }

  // Whether this relay holds something of the project under another relay
  // than `newHome` that the new home may hear of: all but what is held back
  // with a session's inherited, not yet answered link (pendingLinkSql). What
  // is held back follows a move like the rest, and the answer is the one
  // for a relay that holds nothing.
  function shownElsewhere(projectId, newHome) {
    const db = parts?.database?.() || null;
    if (!db) return false;
    try {
      const refs = hasProjectRefColumn(db);
      const any = (sql) => !!db.prepare(`${sql} LIMIT 1`).get(projectId, newHome);
      if (hasProjectUsage(db) && any(`SELECT 1 FROM ${PROJECT_USAGE_TURNS_TABLE} p WHERE p.project_id = ? AND p.home_relay_id <> ?${heldFilingSql(db, 'p')}`)) return true;
      if (hasProjectFilings(db) && any(`SELECT 1 FROM project_filings f WHERE f.project_id = ? AND f.home_relay_id <> ?${refs ? `
        AND NOT EXISTS (SELECT 1 FROM conversations held WHERE held.id = f.conversation_id AND ${pendingLinkSql('held.project_ref_json')})` : ''}`)) return true;
      return refs && any(`SELECT 1 FROM conversations WHERE json_valid(project_ref_json) AND json_extract(project_ref_json, '$.projectId') = ?
        AND json_extract(project_ref_json, '$.homeRelayId') <> ? AND NOT ${pendingLinkSql('project_ref_json')}`);
    } catch {
      return false;
    }
  }

  // Where `home`, asked for the project by id, says it went: a relay id, or
  // 'pending' (no answer) or 'refused' (it still keeps it, or says nothing usable).
  async function movedTo(entry, projectId) {
    try {
      await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS.read_project, { body: { args: { project: projectId } }, hops: 1, timeoutMs });
      // It still answers for the project: it did not move.
      return { state: 'refused' };
    } catch (error) {
      const body = isPlainObject(error?.remoteBody) ? error.remoteBody : null;
      if (!body) return { state: 'pending' };
      const details = isPlainObject(body.details) ? body.details : {};
      const next = text(details.homeRelayId);
      if (text(body.code) !== PROJECT_MOVED || !next || next.length > ID_MAX || text(details.projectId) !== projectId) return { state: 'refused' };
      return { next };
    }
  }

  function refuse(why) {
    try { logger?.warn?.(`[projects] a moved project is not followed, its usage stays with the relay that kept it before: ${why}`); } catch {}
    return 'refused';
  }

  /**
   * `relayId`: the calling relay as its pairing names it (the new home it
   * claims to be); `movedFrom`: the old home it names. One of REPOINT_STATES.
   * What this relay holds under a home before `movedFrom` (the project
   * moved again before this relay followed) follows too, when every home
   * on the way confirms the next one, up to the calling relay; otherwise
   * it is refused and nothing changes.
   */
  async function answer({ relayId, projectId, movedFrom } = {}) {
    const shown = shownElsewhere(projectId, text(relayId));
    const state = await follow({ relayId, projectId, movedFrom });
    return shown ? state : 'none';
  }

  async function follow({ relayId, projectId, movedFrom } = {}) {
    const newHome = text(relayId);
    const named = text(movedFrom);
    if (!newHome || !named || named === newHome) return 'none';
    try {
      const oldHome = heldUnder(named, projectId) ? named : earlierHome(projectId, newHome);
      if (!oldHome) return 'none';
      const entries = registry?.list ? (await registry.list()) || [] : [];
      const paired = (id) => entries.find((entry) => text(entry?.relayId) === id && !entry.identityHold) || null;
      const reads = (entry) => !!entry && remoteRelayPermissionAllows(entry.permission, 'read_project');
      if (!client || !reads(paired(newHome))) return refuse('the asking relay is not one this relay reads projects on');
      let at = oldHome;
      const seen = new Set();
      for (let hop = 0; ; hop += 1) {
        if (hop >= REPOINT_HOPS_MAX || seen.has(at)) return refuse('the move could not be traced to the asking relay');
        seen.add(at);
        const entry = paired(at);
        if (!reads(entry)) return refuse('a relay that kept the project before is not one this relay reads projects on');
        const step = await movedTo(entry, projectId);
        if (step.state === 'pending') return 'pending';
        if (step.state) return refuse('a relay that kept the project before does not confirm the move');
        if (step.next === newHome) break;
        at = step.next;
      }
      try { outbox?.retarget?.(oldHome, projectId, newHome); } catch {}
      parts.filings().repoint({ oldHome, projectId, newHome });
      try { projectRefs?.repoint?.({ oldHome, projectId, newHome, answered: true, sliceIds: [] }); } catch {}
      return 'done';
    } catch (error) {
      try { logger?.warn?.(`[projects] a moved project was not repointed: ${error?.code || error?.message || 'error'}`); } catch {}
      return 'pending';
    }
  }

  return { answer };
}
