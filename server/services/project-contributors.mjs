'use strict';

/**
 * The contributors of a project's slices: every session that booked a turn
 * on a slice or moved it (claimed, implemented, verified), once each, as
 * `{ relayId, conversationId, role }`. `conversationId` is the root of the
 * session's compaction chain on its relay, so a session and the ones it was
 * compacted into are one contributor. `implementers` stays what it was (who
 * vouched for the evidence); this list is who worked.
 *
 * Read from what is stored, on the relay that keeps the project:
 * - the history's slice moves (`slice.state`): the agent that wrote them,
 *   `implementer` for a claim or an implemented booking, `checker` for a
 *   verification. A pipeline step's session carries its step there (`run`):
 *   its segment is the role.
 * - this relay's booked turns (`project_usage_turns` with the turn rows'
 *   sessions): a session that only booked turns is a `helper`, a pipeline
 *   step's session has its segment.
 * - a paired relay's sessions as its usage answer names them
 *   (project-usage.mjs `sessions`). One of those counts only when this
 *   relay's own step rows name that session on that relay for that slice: a
 *   step of a run mirrored into this project whose segment's slice it is.
 *   Anything else a relay answers is left out, so a paired relay cannot add
 *   a session to a slice here (a helper session there that no step of this
 *   relay names is not listed).
 *
 * Role order when a session has several on one slice: a step's segment,
 * then checker, then implementer, then helper. The run's own writes (the
 * mirror's, written as "pipeline run <id>") and the owner's are no session
 * and are not listed.
 */

import { hasProjectUsage, PROJECT_USAGE_TURNS_TABLE } from '../migrations/0050-project-usage.mjs';
import { linkKey } from './pipeline-link-key.mjs';
import { pendingLinkSql } from './pending-link.mjs';

export const CONTRIBUTOR_ROLES = Object.freeze({ implementer: 'implementer', checker: 'checker', helper: 'helper' });
// Contributors one slice lists at most (the newest writers past it are left out).
export const SLICE_CONTRIBUTORS_MAX = 50;
// Sessions one relay answers for a project at most (project-usage.mjs).
export const PROJECT_SESSIONS_MAX = 400;
const CHAIN_MAX = 64;
const ID_MAX = 200;
const ROLE_MAX = 80;
const RANK = Object.freeze({ step: 3, checker: 2, implementer: 1, helper: 0 });

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parse(raw) {
  try {
    const value = JSON.parse(raw || 'null');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

function hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

/**
 * The SQL that leaves out the filed rows (`alias`: project_usage_turns)
 * of sessions whose link to that project is inherited and not answered for
 * by its home yet (session-project-ref.mjs `inherited`): they are held on
 * this relay until the link is checked, so no answer to the home counts
 * them or names their session. '' where the tables are not there.
 */
export function heldFilingSql(db, alias) {
  if (!tableExists(db, 'turn_token_usage') || !hasColumn(db, 'conversations', 'project_ref_json')) return '';
  return ` AND NOT EXISTS (
    SELECT 1 FROM turn_token_usage held_t JOIN conversations held_c ON held_c.id = held_t.conversation_id
    WHERE held_t.turn_id = ${alias}.turn_id AND held_t.run_id = ${alias}.run_id AND held_t.model = ${alias}.model
      AND ${pendingLinkSql('held_c.project_ref_json')}
      AND json_extract(held_c.project_ref_json, '$.homeRelayId') = ${alias}.home_relay_id
      AND json_extract(held_c.project_ref_json, '$.projectId') = ${alias}.project_id)`;
}

/** `[{ sliceId, conversationId }]` of a relay's answer, cleaned: ids only, no entry twice. */
export function cleanSessions(list, max = PROJECT_SESSIONS_MAX) {
  const out = [];
  const seen = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    if (out.length >= max) break;
    const sliceId = text(entry?.sliceId);
    const conversationId = text(entry?.conversationId);
    if (!sliceId || !conversationId || sliceId.length > ID_MAX || conversationId.length > ID_MAX) continue;
    const key = `${sliceId}\n${conversationId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ sliceId, conversationId });
  }
  return out;
}

export function createProjectContributors({ db, selfRelayId = () => '', logger = console } = {}) {
  const self = () => text(typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId);
  const warned = new Set();
  let stmts = null;

  function warnOnce(message) {
    if (warned.has(message)) return;
    warned.add(message);
    try { logger?.warn?.(message); } catch {}
  }

  function ready() {
    if (stmts) return stmts;
    if (!db) return null;
    const conversations = tableExists(db, 'conversations');
    const turns = hasProjectUsage(db) && tableExists(db, 'turn_token_usage');
    const steps = tableExists(db, 'pipeline_steps') && tableExists(db, 'pipeline_runs');
    stmts = {
      parent: conversations ? db.prepare('SELECT compacted_from FROM conversations WHERE id = ?') : null,
      turns: turns ? db.prepare(`
        SELECT DISTINCT p.slice_id AS slice_id, t.conversation_id AS conversation_id
        FROM ${PROJECT_USAGE_TURNS_TABLE} p
          JOIN turn_token_usage t ON t.turn_id = p.turn_id AND t.run_id = p.run_id AND t.model = p.model
        WHERE p.home_relay_id = ? AND p.project_id = ? AND p.slice_id IS NOT NULL${heldFilingSql(db, 'p')}
        ORDER BY p.slice_id, t.conversation_id`) : null,
      history: tableExists(db, 'project_history') ? db.prepare(`
        SELECT slice_id, actor_json, after_json FROM project_history
        WHERE project_id = ? AND action = 'slice.state' AND slice_id IS NOT NULL ORDER BY seq`) : null,
      steps: steps ? db.prepare(`
        SELECT s.segment AS segment, s.conversation_id AS conversation_id, s.relay AS relay, r.project_ref_json AS ref
        FROM pipeline_steps s JOIN pipeline_runs r ON r.id = s.run_id
        WHERE s.conversation_id IS NOT NULL AND r.project_ref_json IS NOT NULL
          AND json_valid(r.project_ref_json) AND json_extract(r.project_ref_json, '$.projectId') = ?
        ORDER BY s.created_at, s.id`) : null,
    };
    return stmts;
  }

  /** The root of a session's compaction chain on this relay (the id itself when it has none, or is not here). */
  function rootOf(conversationId, cache = null) {
    const start = text(conversationId);
    if (!start) return '';
    if (cache?.has(start)) return cache.get(start);
    const s = ready();
    let id = start;
    if (s?.parent) {
      const seen = new Set([id]);
      while (seen.size < CHAIN_MAX) {
        let before = '';
        try { before = text(s.parent.get(id)?.compacted_from); } catch { before = ''; }
        if (!before || seen.has(before)) break;
        seen.add(before);
        id = before;
      }
    }
    cache?.set(start, id);
    return id;
  }

  /**
   * This relay's sessions that booked a turn under a project's slices:
   * `[{ sliceId, conversationId }]`, the chain root, none twice. What a
   * paired relay answers its home with its usage.
   */
  function sessions({ homeRelayId, projectId } = {}) {
    const s = ready();
    if (!s?.turns || !text(homeRelayId) || !text(projectId)) return [];
    const cache = new Map();
    try {
      return cleanSessions(s.turns.all(text(homeRelayId), text(projectId))
        .map((row) => ({ sliceId: row.slice_id, conversationId: rootOf(row.conversation_id, cache) })));
    } catch (error) {
      warnOnce(`[project-contributors] the sessions of the booked turns were not read: ${error?.message || error}`);
      return [];
    }
  }

  // The sessions this relay's own step rows name for the project's slices:
  // `${relayId}\n${conversationId}\n${sliceId}` → segment.
  function stepSessions(projectId, sliceIdOfKey, cache) {
    const s = ready();
    const out = new Map();
    if (!s?.steps) return out;
    const here = self();
    for (const row of s.steps.all(projectId)) {
      const ref = parse(row.ref);
      const stem = Array.isArray(ref?.stem) ? ref.stem : null;
      const segment = text(row.segment);
      if (!stem || !segment) continue;
      const sliceId = sliceIdOfKey.get(linkKey(...stem, segment));
      if (!sliceId) continue;
      const relay = text(row.relay);
      // '' / self / this / its id: this relay, as the engine reads a step's relay (stepRelayId).
      const local = !relay || relay === 'self' || relay === 'this' || relay === here;
      const relayId = local ? here : relay;
      const conversationId = local ? rootOf(row.conversation_id, cache) : text(row.conversation_id);
      if (!relayId || !conversationId) continue;
      out.set(`${relayId}\n${conversationId}\n${sliceId}`, segment.slice(0, ROLE_MAX));
    }
    return out;
  }

  /**
   * The contributors of the slices of `view` (readProject): a Map of slice
   * id → `[{ relayId, conversationId, role }]`, only the slices that have
   * any. `peers`: `[{ relayId, sessions }]`, the paired relays' answers as
   * kept (usage.keptPeers, or the page's gathered relays).
   */
  function ofView(view, { peers = [] } = {}) {
    const out = new Map();
    try {
      const s = ready();
      const projectId = text(view?.project?.id);
      const here = self();
      if (!s || !projectId || !here) return out;
      const sliceIdOfKey = new Map();
      for (const milestone of view?.milestones || []) for (const slice of milestone.slices || []) sliceIdOfKey.set(slice.key, slice.id);
      const known = new Set(sliceIdOfKey.values());
      const cache = new Map();
      const steps = stepSessions(projectId, sliceIdOfKey, cache);
      // sliceId → Map(`${relayId}\n${conversationId}` → { relayId, conversationId, role, rank })
      const found = new Map();
      const add = (sliceId, relayId, conversationId, role, rank) => {
        if (!known.has(sliceId) || !relayId || !conversationId) return;
        if (!found.has(sliceId)) found.set(sliceId, new Map());
        const list = found.get(sliceId);
        const key = `${relayId}\n${conversationId}`;
        const step = steps.get(`${key}\n${sliceId}`);
        const entry = step ? { role: step, rank: RANK.step } : { role, rank };
        const before = list.get(key);
        if (before && before.rank >= entry.rank) return;
        if (!before && list.size >= SLICE_CONTRIBUTORS_MAX) return;
        list.set(key, { relayId, conversationId, ...entry });
      };
      // Who moved the slice, as the history has it (ids there are chain roots already).
      for (const row of s.history ? s.history.all(projectId) : []) {
        const actor = parse(row.actor_json);
        const conversationId = text(actor?.conversationId);
        const relayId = text(actor?.relayId);
        // The owner, and the run's own writes ("pipeline run <id>": no session).
        if (actor?.kind !== 'agent' || !conversationId || conversationId.includes(' ') || !relayId) continue;
        const state = text(parse(row.after_json)?.state);
        const segment = text(actor.run?.segment).slice(0, ROLE_MAX);
        const role = state === 'verified' ? CONTRIBUTOR_ROLES.checker
          : (state === 'in_progress' || state === 'implemented' ? CONTRIBUTOR_ROLES.implementer : '');
        if (!role && !segment) continue;
        const root = relayId === here ? rootOf(conversationId, cache) : conversationId;
        if (segment) add(row.slice_id, relayId, root, segment, RANK.step);
        else add(row.slice_id, relayId, root, role, RANK[role]);
      }
      // This relay's sessions that booked a turn.
      for (const entry of sessions({ homeRelayId: here, projectId })) add(entry.sliceId, here, entry.conversationId, CONTRIBUTOR_ROLES.helper, RANK.helper);
      // A paired relay's: only the sessions this relay's own step rows name there for that slice.
      for (const peer of Array.isArray(peers) ? peers : []) {
        const relayId = text(peer?.relayId);
        if (!relayId || relayId === here) continue;
        for (const entry of cleanSessions(peer?.sessions)) {
          const key = `${relayId}\n${entry.conversationId}\n${entry.sliceId}`;
          if (!steps.has(key)) continue;
          add(entry.sliceId, relayId, entry.conversationId, CONTRIBUTOR_ROLES.helper, RANK.helper);
        }
      }
      for (const [sliceId, list] of found) out.set(sliceId, [...list.values()].map(({ rank: _rank, ...entry }) => entry));
    } catch (error) {
      warnOnce(`[project-contributors] contributors not read: ${error?.message || error}`);
    }
    return out;
  }

  /** `view` with each slice's `contributors` (only where there are any). */
  function attach(view, { peers = [] } = {}) {
    const lists = ofView(view, { peers });
    if (!lists.size) return view;
    return {
      ...view,
      milestones: view.milestones.map((milestone) => ({
        ...milestone,
        slices: milestone.slices.map((slice) => (lists.has(slice.id) ? { ...slice, contributors: lists.get(slice.id) } : slice)),
      })),
    };
  }

  return { sessions, rootOf, ofView, attach };
}
