'use strict';

/**
 * The sending side of a project's live activity (project-live-activity.mjs
 * is the home's side): this relay's sessions that are linked to a slice or
 * a milestone, told to the relay that keeps their project whenever one
 * changes state.
 *
 * Every few seconds the linked sessions are read and compared with what
 * was sent last. A change goes out at once; a session that is not idle is
 * sent again every heartbeatMs, so the home knows it is still there; a
 * session that went idle, ended, was archived, deleted, compacted or
 * unlinked gets one last idle entry. A session that was never sent as
 * working or waiting is not sent at all.
 *
 * To a paired home the entries ride on the event fetch the relays already
 * run (relay-event-link-service.mjs: `rider`), also while this relay holds
 * no subscription there. A project of this relay takes them directly.
 *
 * Nothing is sent to a relay this one does not share projects with: one
 * that is not paired, whose pairing is held, whose permission here does not
 * cover reading projects, or any relay while the switch for other relays'
 * agents is off.
 *
 * An entry is state only (LIVE_ACTIVITY_ENTRY_FIELDS): ids, the role, the
 * model's name, the state and the time of the last activity.
 */

import { remoteRelayPermissionAllows } from '../../shared/remote-relay-contract.mjs';
import { readPipelineSessionRef } from '../public/app/pipeline-session-ref.mjs';
import { LIVE_ACTIVITY_FIELD, LIVE_ACTIVITY_LIMITS, LIVE_ACTIVITY_ROLES } from './project-live-activity.mjs';
import { isPendingLink, readProjectRef } from './session-project-ref.mjs';

export const LIVE_PUSH_TIMES = Object.freeze({
  tickMs: 5_000,
  heartbeatMs: 30_000,
  // After a fetch that failed, and after an answer of a home that does not know the entries.
  retryMs: 30_000,
  unsupportedMs: 10 * 60_000,
});
// Linked sessions one tick reads (the most recently used).
export const LIVE_PUSH_SESSIONS_MAX = 200;
const CHAIN_MAX = 64;
const SHARING_ACTION = 'read_project';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false;
  }
}

function columnsOf(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
  } catch {
    return new Set();
  }
}

/**
 * `relays`: the relay registry. `tracker()`: the session-activity tracker
 * or null. `links()`: the event link service (its `fetchNow`). `store()`:
 * this relay's own live activity (a project kept here). `stateOf(id)` is
 * for tests: 'working', 'waiting' or 'idle' in place of what the database
 * and the tracker say.
 */
export function createProjectLivePush({
  db,
  selfRelayId = () => '',
  relays = null,
  tracker = () => null,
  links = () => null,
  store = () => null,
  stateOf = null,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer),
  times = LIVE_PUSH_TIMES,
  logger = console,
} = {}) {
  // sessionId → { home, signature, at } as last handed over
  const sent = new Map();
  // home relay id → Map(sessionId → entry) waiting to go
  const queues = new Map();
  // home relay id → { entries, entryId } in a fetch now
  const flying = new Map();
  // home relay id → not before (ms)
  const holdUntil = new Map();
  const warned = new Set();
  let sql = null;
  let timer = null;
  let started = false;

  const self = () => {
    try { return text(typeof selfRelayId === 'function' ? selfRelayId() : selfRelayId); } catch { return ''; }
  };

  function warnOnce(key, line) {
    if (warned.has(key)) return;
    warned.add(key);
    try { logger?.warn?.(`[project-live] ${line}`); } catch {}
  }

  function prepare() {
    if (sql) return sql;
    const columns = columnsOf(db, 'conversations');
    if (!columns.has('project_ref_json')) return null;
    const has = (name) => columns.has(name);
    const steps = columnsOf(db, 'pipeline_steps');
    const pending = (table) => (tableExists(db, table) ? db.prepare(`SELECT 1 FROM ${table} WHERE conversation_id = ? AND status = 'pending' LIMIT 1`) : null);
    sql = {
      sessions: db.prepare(`
        SELECT id, project_ref_json AS ref, updated_at,
          ${has('pipeline_ref_json') ? 'pipeline_ref_json' : 'NULL'} AS step_ref,
          ${has('preferred_model') ? 'preferred_model' : 'NULL'} AS model
        FROM conversations
        WHERE project_ref_json IS NOT NULL AND project_ref_json <> '' AND status <> 'deleted' AND archived = 0
          ${has('compacted_into') ? "AND (compacted_into IS NULL OR compacted_into = '')" : ''}
        ORDER BY updated_at DESC LIMIT ${LIVE_PUSH_SESSIONS_MAX}`),
      parent: has('compacted_from') ? db.prepare('SELECT compacted_from FROM conversations WHERE id = ?') : null,
      step: steps.has('segment') && steps.has('conversation_id')
        ? db.prepare('SELECT segment FROM pipeline_steps WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1') : null,
      queue: tableExists(db, 'queue')
        ? db.prepare("SELECT 1 FROM queue WHERE conversation_id = ? AND status IN ('pending', 'processing', 'parked') LIMIT 1") : null,
      question: pending('relay_questions'),
      board: pending('relay_boards'),
      ask: pending('relay_asks'),
    };
    return sql;
  }

  function rootOf(q, id) {
    let at = id;
    const seen = new Set([at]);
    while (q.parent && seen.size < CHAIN_MAX) {
      let before = '';
      try { before = text(q.parent.get(at)?.compacted_from); } catch { before = ''; }
      if (!before || seen.has(before)) break;
      seen.add(before);
      at = before;
    }
    return at;
  }

  // Working, waiting on a card, or idle; and the time of the last activity.
  function stateNow(q, id, updatedAt) {
    let described = null;
    try { described = tracker?.()?.describe?.(id) || null; } catch { described = null; }
    const lastActivityAt = text(described?.lastActivityAt) || text(updatedAt) || null;
    if (stateOf) return { state: stateOf(id), lastActivityAt };
    const has = (stmt) => {
      try { return !!stmt?.get(id); } catch { return false; }
    };
    // A question or a plan the turn waits on comes first: its turn still runs.
    if (has(q.question) || has(q.board)) return { state: 'waiting', lastActivityAt };
    if ((described && described.state && described.state !== 'idle') || has(q.queue)) return { state: 'working', lastActivityAt };
    if (has(q.ask)) return { state: 'waiting', lastActivityAt };
    return { state: 'idle', lastActivityAt };
  }

  /** The entries of this relay's linked sessions as they are now, by session id. */
  function read() {
    const out = new Map();
    const q = db ? prepare() : null;
    if (!q) return out;
    // Asked only once a linked session is there: a relay with none (a bare
    // start) makes no relay id here.
    let relayId = null;
    for (const row of q.sessions.all()) {
      const ref = readProjectRef(row.ref);
      if (!ref || (!ref.sliceId && !ref.milestoneId)) continue;
      // An inherited link its home has not answered for yet: nothing of the session leaves this relay.
      if (isPendingLink(ref)) continue;
      relayId ??= self();
      if (!relayId) return out;
      let segment = text(readPipelineSessionRef(row.step_ref)?.segment);
      if (!segment && q.step) {
        try { segment = text(q.step.get(row.id)?.segment); } catch { segment = ''; }
      }
      segment = segment.slice(0, LIVE_ACTIVITY_LIMITS.roleMax);
      const { state, lastActivityAt } = stateNow(q, row.id, row.updated_at);
      out.set(row.id, {
        home: ref.homeRelayId,
        entry: {
          sessionId: row.id,
          rootId: rootOf(q, row.id),
          relayId,
          projectId: ref.projectId,
          sliceId: ref.sliceId || null,
          milestoneId: ref.sliceId ? null : ref.milestoneId || null,
          role: segment || (ref.sliceId ? LIVE_ACTIVITY_ROLES.helper : LIVE_ACTIVITY_ROLES.orchestrator),
          ...(segment ? { step: segment } : {}),
          model: text(row.model).slice(0, LIVE_ACTIVITY_LIMITS.modelMax),
          state: ['working', 'waiting'].includes(state) ? state : 'idle',
          lastActivityAt,
        },
      });
    }
    return out;
  }

  const signatureOf = (entry) => [entry.projectId, entry.sliceId, entry.milestoneId, entry.role, entry.step, entry.model, entry.state, entry.rootId].join('\n');

  // The pairing this relay shares projects through with `home`, or null.
  function pairingOf(home) {
    try {
      if (relays?.getSelfSettings?.()?.inboundEnabled === false) return null;
      const entry = (relays?.list?.() || []).find((item) => text(item?.relayId) === home) || null;
      if (!entry || entry.identityHold || !text(entry.id)) return null;
      return remoteRelayPermissionAllows(entry.permission, SHARING_ACTION) ? entry : null;
    } catch {
      return null;
    }
  }

  function enqueue(home, entry) {
    if (!queues.has(home)) queues.set(home, new Map());
    queues.get(home).set(entry.sessionId, entry);
  }

  const idleOf = (entry, at) => ({ ...entry, state: 'idle', lastActivityAt: entry.lastActivityAt || new Date(at).toISOString() });

  // Entries handed over: what the next tick compares with.
  function noteSent(home, list, at) {
    for (const entry of list) {
      if (entry.state === 'idle') {
        if (sent.get(entry.sessionId)?.home === home) sent.delete(entry.sessionId);
      } else {
        sent.set(entry.sessionId, { home, signature: signatureOf(entry), at, entry });
      }
    }
  }

  /** One round: reads the sessions, queues what changed and hands it over. */
  function tick() {
    const at = now();
    let current = new Map();
    try {
      current = read();
    } catch (error) {
      warnOnce('read', `linked sessions not read: ${error?.message || error}`);
      return;
    }
    for (const [id, { home, entry }] of current) {
      const before = sent.get(id) || null;
      // Linked to a project on another relay since: the old home hears the end.
      if (before && before.home !== home) {
        enqueue(before.home, idleOf(before.entry, at));
        sent.delete(id);
      }
      const known = sent.get(id) || null;
      if (entry.state === 'idle') {
        if (known) enqueue(home, entry);
      } else if (!known || known.signature !== signatureOf(entry) || at - known.at >= times.heartbeatMs) {
        enqueue(home, entry);
      }
    }
    // Ended, archived, deleted, compacted or unlinked: one last idle entry.
    for (const [id, before] of sent) {
      if (!current.has(id)) enqueue(before.home, idleOf(before.entry, at));
    }
    flush(at);
  }

  function flush(at = now()) {
    let here = null;
    for (const [home, queue] of queues) {
      if (!queue.size) continue;
      here ??= self();
      if (home === here) {
        const list = [...queue.values()];
        queue.clear();
        try { store?.()?.takeOwn?.(list); } catch {}
        noteSent(home, list, at);
        continue;
      }
      const pairing = pairingOf(home);
      if (!pairing) {
        // Not shared with that relay: nothing is sent, and nothing counts as sent.
        for (const entry of queue.values()) if (sent.get(entry.sessionId)?.home === home) sent.delete(entry.sessionId);
        queue.clear();
        continue;
      }
      // A fetch that never told its end counts as failed.
      if (flying.has(home) && at - flying.get(home).at >= times.retryMs) done(flying.get(home).entryId, null);
      if ((holdUntil.get(home) || 0) > at || flying.has(home)) continue;
      try { void links?.()?.fetchNow?.(pairing.id); } catch {}
    }
  }

  // The link service asks for what rides on the fetch to the pairing `entryId`.
  function body(entryId) {
    const id = text(entryId);
    const at = now();
    for (const [home, queue] of queues) {
      if (!queue.size || home === self() || flying.has(home) || (holdUntil.get(home) || 0) > at) continue;
      const pairing = pairingOf(home);
      if (!pairing || text(pairing.id) !== id) continue;
      const list = [...queue.values()].slice(0, LIVE_ACTIVITY_LIMITS.pushMax);
      for (const entry of list) queue.delete(entry.sessionId);
      flying.set(home, { entryId: id, list, at });
      return { [LIVE_ACTIVITY_FIELD]: list };
    }
    return null;
  }

  // The fetch's answer (null: it failed).
  function done(entryId, response) {
    const id = text(entryId);
    const at = now();
    for (const [home, flight] of flying) {
      if (flight.entryId !== id) continue;
      flying.delete(home);
      const answer = response && typeof response === 'object' ? response[LIVE_ACTIVITY_FIELD] : undefined;
      if (answer && typeof answer === 'object') {
        holdUntil.delete(home);
        noteSent(home, flight.list, at);
        const refused = Array.isArray(answer.refused) ? answer.refused : [];
        if (refused.length) warnOnce(`refused:${home}:${text(refused[0]?.reason)}`, `a paired relay refused ${refused.length} activity entries (${text(refused[0]?.reason).slice(0, 40) || 'no reason'})`);
        continue;
      }
      // No answer, or a home that does not know the entries: they wait and go again later.
      const queue = queues.get(home) || new Map();
      queues.set(home, queue);
      for (const entry of flight.list) if (!queue.has(entry.sessionId)) queue.set(entry.sessionId, entry);
      holdUntil.set(home, at + (response ? times.unsupportedMs : times.retryMs));
    }
  }

  function arm() {
    if (!started) return;
    timer = setTimer(() => {
      timer = null;
      try { tick(); } catch (error) { warnOnce('tick', `tick failed: ${error?.message || error}`); }
      arm();
    }, times.tickMs);
  }

  function start() {
    if (started) return;
    started = true;
    arm();
  }

  function stop() {
    started = false;
    if (timer) clearTimer(timer);
    timer = null;
  }

  return { start, stop, tick, read, rider: { body, done }, pending: (home) => [...(queues.get(text(home))?.values() || [])] };
}
