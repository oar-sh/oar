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
//   nothing else; an origin changed meanwhile is left alone, and a line once
//   stored (or bound when the session was created) is never replaced;
// - it is stored only when this relay's own walk of that row is known: the
//   line is written and walked in one transaction and rolled back otherwise.
//   A walk that stops at another old row further on (one created before lines
//   were recorded) leaves the rest of the line unwalked, so that row is filled
//   first, outside the transaction, and the line held is then written and
//   walked again. Every row of one call is tried once, all within its one
//   deadline and its one budget of LINEAGE_MAX + 1 rounds (an ask, or a wait
//   on another call's ask, each takes one; when the other call ran out of
//   its rounds, this one asks for the row itself); a call that runs out
//   stores nothing it has not walked known;
// - a relay that is offline, not paired now, runs an older OAR, does not
//   know the line or gives one that is not accepted: nothing is stored, the
//   line stays unknown and the next call asks again (no retry of its own).
//   At most PROJECT_LINEAGE_TIMEOUT_MS in all, one request at a time for a
//   row.
//
// The peer side (`session_lineage { conversationId }`, past project-peer's
// gates) answers this relay's own walk of that session and asks no other
// relay: `{ known, lineage }`, not known unless it has the asker open
// and names only the asker's sessions and this relay's.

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

// Thrown to roll a write back: the walk did not accept the line. `gap`: the
// row further on whose line the walk waits for, when filling it may help.
class NotAccepted {
  constructor(gap, full = false) {
    this.gap = gap;
    this.full = full;
  }
}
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

/**
 * The words of a refusal for a line that could not be had. `earlier`: the
 * row whose line could not be had, when it is an earlier session on the
 * calling session's line rather than that session itself. `tooLong`: the
 * walk ran past LINEAGE_MAX, or the call ran out of rounds, so the line is
 * longer than one line can hold.
 */
export function lineageNote(reason, relayName = '', { earlier = '', tooLong = false } = {}) {
  if (tooLong && reason === PROJECT_LINEAGE_REASONS.notAccepted) {
    return 'this session\'s line goes through more sessions created before lines were recorded than one line can hold, so this relay cannot check it';
  }
  const name = text(relayName).replace(/["\r\n]+/g, ' ').slice(0, NAME_MAX);
  const row = text(earlier) ? shortId(text(earlier).replace(/["\r\n]+/g, '')) : '';
  const creator = name ? `the relay "${name}"` : 'the relay';
  const relay = row ? `${creator} that created the earlier session ${row} on this session's line` : `${creator} that created it`;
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
export function createProjectLineageHandlers({ parts, relayAccess = () => null }) {
  return {
    async [PROJECT_LINEAGE_ACTION]({ body, entry }) {
      const args = isPlainObject(body?.args) ? body.args : {};
      const conversationId = text(args.conversationId);
      if (!CONVERSATION_ID_RE.test(conversationId)) {
        throw new ProjectError(PROJECT_ERRORS.invalid, 'session_lineage names the session (conversationId)', { field: 'conversationId' });
      }
      // This relay's own rows only: never another relay's word, never a request.
      const context = parts.verifier().verifierContext(conversationId);
      // Only a line of this relay's sessions and the asker's: never part of one.
      const ours = new Set([text(parts.selfRelayId?.()), text(entry?.relayId)]);
      if (!relayAccess(conversationId, entry) || context.lineageUnknown || !context.lineage.length
        || context.lineage.some((step) => !ours.has(step.relayId))) return { known: false, lineage: [] };
      return { known: true, lineage: context.lineage.map((entry) => ({ relayId: entry.relayId, conversationId: entry.conversationId })) };
    },
  };
}

/**
 * The asking side. `db` this relay's database; `verifier()` its project
 * verifier (lineGap, lineStop, and the walk a line must pass to be stored), on the same
 * connection; `registry` the pairings (get by entry id); `client`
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

  // The row further on whose line the walk from `rowId` waits for, when
  // filling it may make that walk known: another row than `rowId`, whose
  // creator made it onto the line (a walk that ran out of room before it,
  // LINEAGE_MAX, stays unknown however much is filled). Else null.
  function gapFurtherOn(walker, rowId, context) {
    const gap = walker.lineGap(rowId);
    if (!gap || gap.conversationId === rowId) return null;
    const creator = { relayId: text(gap.origin?.relayId), conversationId: text(gap.origin?.conversationId) };
    return context.lineage.some((entry) => entry.relayId === creator.relayId && entry.conversationId === creator.conversationId) ? gap : null;
  }

  // An unknown walk from `rowId` runs past LINEAGE_MAX only when the walk
  // itself says it stopped there ('overflow'): not when it stopped first on
  // a session of this relay that is no row here, or on a loop, wherever on
  // the line (the answer itself, or a row's own line further on). Those are
  // refused as before. A walk holds LINEAGE_MAX entries before it can
  // overflow, so a shorter one is not asked.
  function runsPast(walker, rowId, context) {
    return context.lineage.length >= LINEAGE_MAX && walker.lineStop(rowId) === 'overflow';
  }

  // The origin as read, with `lineage` added, kept only when the walk from
  // that row is known. 'stored'; 'changed' when the origin changed meanwhile
  // or has a line already (never replaced); `{ gap }` when the walk waits for
  // another row's line further on; 'full' when the line runs past
  // LINEAGE_MAX (runsPast); 'rejected' when it is unknown otherwise;
  // and 'failed' when the write or the walk throws: in those nothing is kept.
  //
  // Called only after an await, never from inside a transaction of this
  // module, and synchronous throughout (better-sqlite3's transactions are):
  // no transaction spans an await, and the row a walk waits for is filled
  // after this one's write was rolled back. Under a caller's open transaction
  // it would nest as a savepoint, and a reject rolls back to that savepoint.
  function store(rowId, raw, lineage) {
    const origin = parseObject(raw);
    if (!origin || origin.lineage != null) return 'changed';
    writeStmt ??= db.prepare('UPDATE conversations SET origin_json = ? WHERE id = ? AND origin_json = ?');
    const next = JSON.stringify({ ...origin, lineage: lineage.map((entry) => ({ relayId: entry.relayId, conversationId: entry.conversationId })) });
    try {
      const walker = verifier();
      return db.transaction(() => {
        if (writeStmt.run(next, rowId, raw).changes !== 1) return 'changed';
        const context = walker.verifierContext(rowId);
        if (context.lineageUnknown) throw new NotAccepted(gapFurtherOn(walker, rowId, context), runsPast(walker, rowId, context));
        return 'stored';
      })();
    } catch (error) {
      if (error instanceof NotAccepted) return error.gap ? { gap: error.gap } : error.full ? 'full' : 'rejected';
      try {
        logger?.warn?.(`${LOG_PREFIX} line not stored conv=${shortId(rowId)}: ${text(error?.code) || 'error'}`);
      } catch {}
      return 'failed';
    }
  }

  // A row whose line could not be had: why, the relay that created that row
  // (its pairing's name) and the row, so the note can name an earlier
  // session on the line instead of blaming the calling session's creator.
  const failed = (reason, entry, row) => ({ ok: false, reason, relayName: text(entry?.name), row: text(row) });
  // The line runs past LINEAGE_MAX: no answer on it is at fault.
  const tooLong = (entry, row) => ({ ...failed(PROJECT_LINEAGE_REASONS.notAccepted, entry, row), tooLong: true });
  // The call ran out of rounds before this row was walked known: its line
  // is longer than one line can hold too. Another call that waited on this
  // one fills the row itself.
  const exhausted = (entry, row) => ({ ...tooLong(entry, row), exhausted: true });

  // One round of the call's budget, taken before a row's ask or the wait on
  // another call's ask for it starts. Store rounds take none: each pass of
  // fill's loop ends it or starts a nested fillOnce, which takes a round, so
  // a call makes at most 2 × (LINEAGE_MAX + 1) store rounds.
  function spend(call) {
    if (call.budget.rounds <= 0) return false;
    call.budget.rounds -= 1;
    return true;
  }

  // One request for the line of `gap`'s creator, through the entry that
  // bound its origin, then the rows its walk waits for. `call` holds the
  // call's own deadline, `tried` (the rows asked for) and budget, shared by
  // every row it fills; `who` names the row and its creating relay for a
  // call that waits on this one. `{ ok }` or `{ ok: false, reason,
  // relayName, row }`.
  async function fill(gap, call, who) {
    const row = who.row;
    const raw = originRaw(row);
    const origin = parseObject(raw);
    // Read again: the row may have changed since the walk.
    if (!origin || origin.lineage != null) return { ok: true };
    const entry = lookup(origin.entryId);
    if (entry) who.relayName = text(entry.name);
    if (!originCarriesWeight(origin, lookup) || !entry || entry.inboundOnly) return failed(PROJECT_LINEAGE_REASONS.unpaired, entry, row);
    const relayId = text(entry.relayId);
    const creatorId = text(origin.conversationId);
    if (!relayId || relayId !== text(origin.relayId) || !creatorId) return failed(PROJECT_LINEAGE_REASONS.unpaired, entry, row);
    if (!client?.request) return failed(PROJECT_LINEAGE_REASONS.unreachable, entry, row);
    const left = Math.min(call.deadline - now(), limit);
    if (left <= 0) return failed(PROJECT_LINEAGE_REASONS.unreachable, entry, row);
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
      if (isMissingRemoteRoute(error)) return failed(PROJECT_LINEAGE_REASONS.older, entry, row);
      if (Number(error?.status) === 403) return failed(PROJECT_LINEAGE_REASONS.refused, entry, row);
      return failed(PROJECT_LINEAGE_REASONS.unreachable, entry, row);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (answer?.known !== true) return failed(PROJECT_LINEAGE_REASONS.unknownThere, entry, row);
    const lineage = readLineage(answer.lineage);
    // A relay speaks for its own sessions only.
    if (!lineage || !lineage.length || lineage[0].relayId !== relayId) return failed(PROJECT_LINEAGE_REASONS.notAccepted, entry, row);
    // A walk that stops at another old row leaves the rest of this line
    // unwalked: that row is filled first, this row's write already rolled
    // back, and the line held is written and walked again (asked once). Each
    // pass ends, or fills a row not tried before with a round of the budget.
    for (;;) {
      const stored = store(row, raw, lineage);
      if (stored === 'changed') return { ok: true };
      if (stored === 'stored') {
        try {
          logger?.log?.(`${LOG_PREFIX} line filled conv=${shortId(row)} relay=${shortId(relayId)} entries=${lineage.length}`);
        } catch {}
        return { ok: true };
      }
      // This relay's own database or walk failed, not the answer: asked again next time.
      if (stored === 'failed') return failed(PROJECT_LINEAGE_REASONS.unreachable, entry, row);
      if (stored === 'full') return tooLong(entry, row);
      // A row tried already in this call (this one among them) is a loop.
      if (stored === 'rejected' || call.tried.has(stored.gap.conversationId)) break;
      call.tried.add(stored.gap.conversationId);
      // eslint-disable-next-line no-await-in-loop -- the next write walks the row this one fills
      const further = await fillOnce(stored.gap, call);
      // Out of rounds further on: this row is not walked known either.
      if (!further.ok) return further.exhausted ? exhausted(entry, row) : further;
    }
    return failed(PROJECT_LINEAGE_REASONS.notAccepted, entry, row);
  }

  // The call's deadline, as a request that has not answered by then: the
  // row waited for, and its creating relay, as that request named them.
  function until(deadline, pending) {
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(failed(PROJECT_LINEAGE_REASONS.unreachable, { name: pending.who.relayName }, pending.who.row)), Math.max(deadline - now(), 0));
      timer.unref?.();
    });
    return Promise.race([pending.run, late]).finally(() => clearTimeout(timer));
  }

  function fillOnce(gap, call) {
    const row = text(gap.conversationId);
    const entry = lookup(gap.origin?.entryId);
    // A round of the budget before the ask, or the wait, starts.
    if (!spend(call)) return Promise.resolve(exhausted(entry, row));
    // Another call's request for this row: waited for no longer than this
    // call's own deadline (two calls may each wait on a row of the other).
    // Its rounds running out are its own: this call then fills the row
    // itself, with a round of its own budget, within its own deadline.
    const pending = running.get(row);
    if (pending) return until(call.deadline, pending).then((outcome) => (outcome.exhausted ? fillOnce(gap, call) : outcome));
    const who = { row, relayName: text(entry?.name) };
    const run = fill(gap, call, who)
      .catch(() => failed(PROJECT_LINEAGE_REASONS.unreachable, { name: who.relayName }, row))
      .finally(() => running.delete(row));
    running.set(row, { run, who });
    return run;
  }

  // The answer for a line that could not be had. A row other than the
  // calling session's own is named in the note as an earlier session.
  function refusal(id, filled, outcome) {
    const { reason, relayName } = outcome;
    let earlier = '';
    if (!outcome.tooLong && outcome.row) {
      let own = id;
      try {
        own = verifier().verifierContext(id).conversationId || id;
      } catch {}
      if (outcome.row !== own) earlier = outcome.row;
    }
    return { known: false, filled, reason, relayName, note: lineageNote(reason, relayName, { earlier, tooLong: outcome.tooLong === true }) };
  }

  async function ensure(conversationId) {
    const id = text(conversationId);
    if (!id || !db) return { known: false, filled: false };
    // The call's own: one deadline, the rows tried, and one budget of rounds
    // shared by every row it fills, nested rows and waits included.
    const call = { deadline: now() + limit, tried: new Set(), budget: { rounds: LINEAGE_MAX + 1 } };
    let filled = false;
    try {
      // Each round fills one row not tried before; a line may cross several
      // old sessions. The rounds end with the budget, never on their own count.
      for (;;) {
        const gap = verifier().lineGap(id);
        if (!gap) break;
        if (call.tried.has(gap.conversationId)) return refusal(id, filled, failed(PROJECT_LINEAGE_REASONS.notAccepted, lookup(gap.origin?.entryId), gap.conversationId));
        call.tried.add(gap.conversationId);
        // eslint-disable-next-line no-await-in-loop -- each round reads the walk the last one filled
        const outcome = await fillOnce(gap, call);
        if (!outcome.ok) return refusal(id, filled, outcome);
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
