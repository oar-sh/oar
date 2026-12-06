'use strict';

// A session's line of creators for a session created before lines were
// recorded: asked of the relay that created it.
//
// A session another relay created keeps that relay's line of its creator in
// its bound origin (`origin_json.lineage`, project-verifier.mjs). A session
// created before that was recorded has a bound origin without one, so its
// line is unknown and it cannot verify. ensure(conversationId) asks for the
// missing line and stores it as a create would have:
//
// - only through the pairing that bound the origin: the stored origin must
//   still carry weight (originCarriesWeight: verified, its registry entry
//   there, same key epoch, no identity hold), and the request goes to that
//   entry alone, never to a relay a body names;
// - a paired relay speaks for its own sessions only: the answer is kept only
//   when it is a well-formed line (readLineage) whose first entry is on that
//   relay. Entries that name this relay are walked here from this relay's own
//   rows each time the line is read (project-verifier.mjs);
// - it is stored compare-and-set: the origin as read gets `lineage` and
//   nothing else; an origin changed meanwhile is left alone;
// - a relay that is offline, not paired now, runs an older OAR, does not
//   know the line or gives one that is not accepted: nothing is stored, the
//   line stays unknown and the next call asks again (no retry of its own).
//   At most PROJECT_LINEAGE_TIMEOUT_MS in all, one request at a time for a
//   row.
//
// The peer side (`session_lineage { conversationId }`, past project-peer's
// gates) answers this relay's own walk of that session and asks no other
// relay: `{ known, lineage }`.

import { LINEAGE_MAX, REMOTE_RELAY_PROJECT_PEER_PATHS } from '../../shared/remote-relay-contract.mjs';
import { PROJECT_ERRORS, ProjectError, readLineage } from './project-service.mjs';
import { originCarriesWeight } from './remote-relay-inbound.mjs';
import { isMissingRemoteRoute, shortId } from './remote-relay-replies.mjs';

export const PROJECT_LINEAGE_ACTION = 'session_lineage';
export const PROJECT_LINEAGE_TIMEOUT_MS = 5_000;

// Why a line could not be had (ensure's `reason`).
export const PROJECT_LINEAGE_REASONS = Object.freeze({
  unpaired: 'unpaired',
  unreachable: 'unreachable',
  refused: 'refused',
  older: 'older',
  unknownThere: 'unknown_there',
  notAccepted: 'not_accepted',
});

const LOG_PREFIX = '[projects]';
const CONVERSATION_ID_RE = /^[\x21-\x7e]{1,200}$/;
const NAME_MAX = 80;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseObject(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const value = JSON.parse(raw);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** The words of a refusal for a line that could not be had. */
export function lineageNote(reason, relayName = '') {
  const name = text(relayName).replace(/["\r\n]+/g, ' ').slice(0, NAME_MAX);
  const relay = name ? `the relay "${name}" that created it` : 'the relay that created it';
  switch (reason) {
    case PROJECT_LINEAGE_REASONS.unpaired:
      return `${relay} is not a current pairing of this relay, so the line of its creating session cannot be asked for`;
    case PROJECT_LINEAGE_REASONS.unreachable:
      return `${relay} did not answer for the line of its creating session (offline or not reachable); the next call asks again`;
    case PROJECT_LINEAGE_REASONS.refused:
      return `${relay} does not accept this request (inbound off or not paired)`;
    case PROJECT_LINEAGE_REASONS.older:
      return `${relay} runs an older OAR that does not give a session's line; it can once it is updated`;
    case PROJECT_LINEAGE_REASONS.unknownThere:
      return `${relay} does not know the line of its creating session either`;
    case PROJECT_LINEAGE_REASONS.notAccepted:
      return `${relay} gave a line for its creating session that this relay does not accept`;
    default:
      return '';
  }
}

/**
 * The peer side: `handlers` for createProjectPeer. `parts` from
 * createProjectParts (its verifier walks this relay's rows).
 */
export function createProjectLineageHandlers({ parts }) {
  return {
    async [PROJECT_LINEAGE_ACTION]({ body }) {
      const args = isPlainObject(body?.args) ? body.args : {};
      const conversationId = text(args.conversationId);
      if (!CONVERSATION_ID_RE.test(conversationId)) {
        throw new ProjectError(PROJECT_ERRORS.invalid, 'session_lineage names the session (conversationId)', { field: 'conversationId' });
      }
      // This relay's own rows only: never another relay's word, never a request.
      const context = parts.verifier().verifierContext(conversationId);
      if (context.lineageUnknown || !context.lineage.length) return { known: false, lineage: [] };
      return { known: true, lineage: context.lineage.map((entry) => ({ relayId: entry.relayId, conversationId: entry.conversationId })) };
    },
  };
}

/**
 * The asking side. `db` this relay's database; `verifier()` its project
 * verifier (lineGap); `registry` the pairings (get by entry id); `client`
 * asks a paired relay. ensure(conversationId) resolves
 * `{ known, filled, reason, relayName, note }` and never throws.
 */
export function createProjectLineage({
  db,
  verifier,
  registry = null,
  client = null,
  timeoutMs = PROJECT_LINEAGE_TIMEOUT_MS,
  now = () => Date.now(),
  logger = console,
} = {}) {
  const limit = Math.min(Math.max(Number(timeoutMs) || 0, 1), PROJECT_LINEAGE_TIMEOUT_MS);
  // Row id → the request under way for its origin's line.
  const running = new Map();
  let readStmt = null;
  let writeStmt = null;

  function lookup(entryId) {
    try {
      return registry?.get?.(text(entryId)) || null;
    } catch {
      return null;
    }
  }

  function originRaw(rowId) {
    readStmt ??= db.prepare('SELECT origin_json FROM conversations WHERE id = ?');
    return readStmt.get(rowId)?.origin_json ?? null;
  }

  // The origin as read, with `lineage` added; false when it changed meanwhile.
  function store(rowId, raw, lineage) {
    const origin = parseObject(raw);
    if (!origin || origin.lineage != null) return false;
    writeStmt ??= db.prepare('UPDATE conversations SET origin_json = ? WHERE id = ? AND origin_json = ?');
    const next = JSON.stringify({ ...origin, lineage: lineage.map((entry) => ({ relayId: entry.relayId, conversationId: entry.conversationId })) });
    return writeStmt.run(next, rowId, raw).changes === 1;
  }

  const failed = (reason, entry) => ({ ok: false, reason, relayName: text(entry?.name) });

  // One request for the line of `gap`'s creator, through the entry that
  // bound its origin. `{ ok }` or `{ ok: false, reason, relayName }`.
  async function fill(gap, deadline) {
    const raw = originRaw(gap.conversationId);
    const origin = parseObject(raw);
    // Read again: the row may have changed since the walk.
    if (!origin || origin.lineage != null) return { ok: true };
    const entry = lookup(origin.entryId);
    if (!originCarriesWeight(origin, lookup) || !entry || entry.inboundOnly) return failed(PROJECT_LINEAGE_REASONS.unpaired, entry);
    const relayId = text(entry.relayId);
    const creatorId = text(origin.conversationId);
    if (!relayId || relayId !== text(origin.relayId) || !creatorId) return failed(PROJECT_LINEAGE_REASONS.unpaired, entry);
    if (!client?.request) return failed(PROJECT_LINEAGE_REASONS.unreachable, entry);
    const left = Math.min(deadline - now(), limit);
    if (left <= 0) return failed(PROJECT_LINEAGE_REASONS.unreachable, entry);
    let answer;
    let timer = null;
    try {
      answer = await Promise.race([
        client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS[PROJECT_LINEAGE_ACTION], {
          body: { args: { conversationId: creatorId } },
          hops: 1,
          timeoutMs: left,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'timeout' })), left);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (isMissingRemoteRoute(error)) return failed(PROJECT_LINEAGE_REASONS.older, entry);
      if (Number(error?.status) === 403) return failed(PROJECT_LINEAGE_REASONS.refused, entry);
      return failed(PROJECT_LINEAGE_REASONS.unreachable, entry);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (answer?.known !== true) return failed(PROJECT_LINEAGE_REASONS.unknownThere, entry);
    const lineage = readLineage(answer.lineage);
    // A relay speaks for its own sessions only.
    if (!lineage || !lineage.length || lineage[0].relayId !== relayId) return failed(PROJECT_LINEAGE_REASONS.notAccepted, entry);
    if (store(gap.conversationId, raw, lineage)) {
      try {
        logger?.log?.(`${LOG_PREFIX} line filled conv=${shortId(gap.conversationId)} relay=${shortId(relayId)} entries=${lineage.length}`);
      } catch {}
    }
    return { ok: true };
  }

  function fillOnce(gap, deadline) {
    const pending = running.get(gap.conversationId);
    if (pending) return pending;
    const run = fill(gap, deadline)
      .catch(() => failed(PROJECT_LINEAGE_REASONS.unreachable, null))
      .finally(() => running.delete(gap.conversationId));
    running.set(gap.conversationId, run);
    return run;
  }

  async function ensure(conversationId) {
    const id = text(conversationId);
    if (!id || !db) return { known: false, filled: false };
    const deadline = now() + limit;
    const tried = new Set();
    let filled = false;
    try {
      // Each round fills one row; a line may cross several old sessions.
      for (let round = 0; round <= LINEAGE_MAX; round += 1) {
        const gap = verifier().lineGap(id);
        if (!gap) break;
        if (tried.has(gap.conversationId)) return { known: false, filled, reason: PROJECT_LINEAGE_REASONS.notAccepted, note: lineageNote(PROJECT_LINEAGE_REASONS.notAccepted) };
        tried.add(gap.conversationId);
        // eslint-disable-next-line no-await-in-loop -- each round reads the walk the last one filled
        const outcome = await fillOnce(gap, deadline);
        if (!outcome.ok) return { known: false, filled, reason: outcome.reason, relayName: outcome.relayName, note: lineageNote(outcome.reason, outcome.relayName) };
        filled = true;
      }
      const context = verifier().verifierContext(id);
      return { known: !context.lineageUnknown, filled };
    } catch (error) {
      try {
        logger?.warn?.(`${LOG_PREFIX} line not filled conv=${shortId(id)}: ${text(error?.code) || 'error'}`);
      } catch {}
      return { known: false, filled };
    }
  }

  return { ensure };
}
