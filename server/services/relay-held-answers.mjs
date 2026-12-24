'use strict';

/**
 * Answers this relay's person gave from the Inbox to a paired relay's card
 * while that relay did not answer (relay-ask-routes.mjs). Each is held
 * (relay_held_answers, migration 0060) and goes out, oldest first, when that
 * relay answers again: on its online edge (the registry's health probe), at
 * boot, and on a slow pass. The paired relay takes each answer id once.
 *
 *   held       waits for that relay; the person may withdraw it
 *   sending    claimed by a delivery and on its way: no longer withdrawn;
 *              back to held when that relay did not answer (and at boot,
 *              after a stop mid-send: that relay takes an answer id once)
 *   delivered  that relay took it
 *   lost       that relay refused it for good: the card was answered there
 *              meanwhile (or closed, or is gone), or the pairing may not
 *              answer it
 *   withdrawn  the person took it back before it went out
 *
 * A lost answer is told to the person once, in the first browser that shows
 * it (`tell`): told_at is the time that browser claimed it, and a lost answer
 * listed with no `toldAt` is not told yet. Rows lost before this meaning were
 * stamped when they were lost, and count as told.
 *
 * A held answer is no answer: the card stays pending on its relay (a turn
 * that waits on it keeps waiting) until the answer is delivered.
 */

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { RELAY_ASK_REMOTE_PATHS } from '../../shared/relay-asks.mjs';
import { isTransientRemoteError } from './remote-relay-replies.mjs';
import { HELD_ANSWERS_TABLE, hasHeldAnswers } from '../migrations/0060-relay-held-answers.mjs';

const LOG_PREFIX = '[relay-asks]';
// A held answer, lost or withdrawn, stays listed this long after it settled.
const SETTLED_LISTED_MS = 24 * 60 * 60 * 1000;
// The slow pass: a relay that answers again without an online edge (it was
// never marked offline) gets its held answers on the next one.
const PASS_MS = 2 * 60 * 1000;
const SEND_TIMEOUT_MS = 15_000;
// Registry states that mean "do not even try".
const UNREACHABLE_STATES = new Set(['offline', 'unauthorized']);

export const HELD_ANSWER_SENDING_CODE = 'HELD_ANSWER_SENDING';
export const HELD_ANSWER_SETTLED_CODE = 'HELD_ANSWER_SETTLED';
// Not sent and not held either: the database refused to keep it.
export const HELD_ANSWER_NOT_HELD_CODE = 'HELD_ANSWER_NOT_HELD';

function toText(value) {
  return String(value ?? '').trim();
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(String(value ?? ''));
  } catch {
    return fallback;
  }
}

/** Whether a paired relay is known not to answer now (its last probe). */
export function relayUnreachable(relay) {
  return UNREACHABLE_STATES.has(toText(relay?.lastStatus).toLowerCase());
}

export function createRelayHeldAnswers({
  db,
  // remote-relay-registry-service.mjs: `get(id)`, `list()`, `onOnline(fn)`.
  registry = null,
  // remote-relay-client.mjs: `request(relay, method, path, { body, timeoutMs })`.
  client = null,
  newId = () => `held_${Math.random().toString(36).slice(2, 14)}`,
  now = () => Date.now(),
  // `(item)`: a held answer was lost; called once per answer.
  onLost = () => {},
  // `()`: the held answers changed (the Inbox reads them again).
  onChange = () => {},
  setTimer = (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearInterval(timer),
  passMs = PASS_MS,
  timeoutMs = SEND_TIMEOUT_MS,
  logger = console,
} = {}) {
  let available = false;
  let sql = null;
  try {
    available = !!db && hasHeldAnswers(db);
  } catch {
    available = false;
  }
  if (available) {
    sql = {
      insert: db.prepare(`
        INSERT INTO ${HELD_ANSWERS_TABLE} (id, relay_id, card_kind, card_id, action, answer_json, answer_id, card_json, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?)
      `),
      get: db.prepare(`SELECT * FROM ${HELD_ANSWERS_TABLE} WHERE id = ?`),
      byAnswerId: db.prepare(`SELECT * FROM ${HELD_ANSWERS_TABLE} WHERE answer_id = ?`),
      heldOf: db.prepare(`SELECT * FROM ${HELD_ANSWERS_TABLE} WHERE relay_id = ? AND state = 'held' ORDER BY created_at, rowid`),
      waitingOf: db.prepare(`SELECT COUNT(*) AS n FROM ${HELD_ANSWERS_TABLE} WHERE relay_id = ? AND state IN ('held', 'sending')`),
      listedOf: db.prepare(`
        SELECT * FROM ${HELD_ANSWERS_TABLE}
        WHERE relay_id = ? AND (state IN ('held', 'sending') OR (state IN ('lost', 'withdrawn') AND settled_at >= ?))
        ORDER BY created_at, rowid
      `),
      heldRelays: db.prepare(`SELECT DISTINCT relay_id FROM ${HELD_ANSWERS_TABLE} WHERE state = 'held'`),
      // A delivery takes a row only while it is still held: a withdraw
      // that came first wins, and none comes after.
      claim: db.prepare(`UPDATE ${HELD_ANSWERS_TABLE} SET state = 'sending' WHERE id = ? AND state = 'held'`),
      release: db.prepare(`
        UPDATE ${HELD_ANSWERS_TABLE} SET state = 'held', tries = tries + 1, last_code = ?, last_error = ?
        WHERE id = ? AND state = 'sending'
      `),
      recover: db.prepare(`UPDATE ${HELD_ANSWERS_TABLE} SET state = 'held' WHERE state = 'sending'`),
      settle: db.prepare(`
        UPDATE ${HELD_ANSWERS_TABLE} SET state = ?, settled_at = ?, tries = tries + ?, last_code = ?, last_error = ?
        WHERE id = ? AND state = ?
      `),
      // One browser claims telling the person of a lost answer, while it is listed.
      tell: db.prepare(`UPDATE ${HELD_ANSWERS_TABLE} SET told_at = ? WHERE id = ? AND state = 'lost' AND settled_at >= ? AND told_at IS NULL`),
    };
  }
  // relay id → the delivery running for it.
  const running = new Map();
  let passTimer = null;
  let unsubscribe = null;

  function isoNow() {
    return new Date(now()).toISOString();
  }

  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} ${line}`); } catch {}
  }

  function changed() {
    try { onChange(); } catch {}
  }

  /** The public shape of a held answer: one on its way is still held, `sending`. */
  function shape(row) {
    if (!row) return null;
    const sending = row.state === 'sending';
    return {
      id: row.id,
      relayId: row.relay_id,
      cardKind: row.card_kind,
      cardId: row.card_id,
      action: row.action,
      answer: parseJson(row.answer_json, {}),
      answerId: row.answer_id,
      ...(row.card_json ? { card: parseJson(row.card_json, null) } : {}),
      state: sending ? 'held' : row.state,
      ...(sending ? { sending: true } : {}),
      createdAt: row.created_at,
      tries: Number(row.tries) || 0,
      ...(row.settled_at ? { settledAt: row.settled_at } : {}),
      ...(row.last_code ? { lastCode: row.last_code } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      ...(row.state === 'lost' ? { toldAt: row.told_at || null } : {}),
    };
  }

  function byAnswerId(answerId) {
    if (!available || !toText(answerId)) return null;
    return shape(sql.byAnswerId.get(toText(answerId)));
  }

  /** Answers that wait for a paired relay: held, or on their way. */
  function heldCount(relayId) {
    if (!available) return 0;
    return Number(sql.waitingOf.get(toText(relayId))?.n) || 0;
  }

  /**
   * Holds an answer for `relayId` (the registry entry's id): `cardKind`,
   * `cardId`, `action` ('answer' | 'dismiss'), `answer` (what is sent),
   * `answerId`, `card` (what the Inbox showed, for the person). Returns it.
   */
  function hold({ relayId, cardKind, cardId, action, answer = {}, answerId, card = null }) {
    if (!available) throw new Error('held answers are not available');
    const id = newId();
    sql.insert.run(
      id,
      toText(relayId),
      toText(cardKind),
      toText(cardId),
      action === 'dismiss' ? 'dismiss' : 'answer',
      JSON.stringify(answer && typeof answer === 'object' ? answer : {}),
      toText(answerId),
      card ? JSON.stringify(card) : null,
      isoNow(),
    );
    changed();
    return shape(sql.get.get(id));
  }

  function listedSince() {
    return new Date(now() - SETTLED_LISTED_MS).toISOString();
  }

  /** What the Inbox lists for a paired relay: held, and lost or withdrawn in the last day. */
  function list(relayId) {
    if (!available) return [];
    try {
      return sql.listedOf.all(toText(relayId), listedSince()).map(shape);
    } catch {
      return [];
    }
  }

  /** The person takes a held answer back: `{ status, body }`. */
  function withdraw(id) {
    if (!available) return { status: 503, body: { error: 'Held answers are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported } };
    const row = sql.get.get(toText(id));
    if (!row) return { status: 404, body: { error: 'No held answer with that id.', code: REMOTE_RELAY_ERROR_CODES.notFound } };
    // Settled only from held: a row a delivery claimed first is not withdrawn.
    if (row.state === 'held' && sql.settle.run('withdrawn', isoNow(), 0, null, null, row.id, 'held').changes) {
      changed();
      return { status: 200, body: { ok: true, heldAnswer: shape(sql.get.get(row.id)) } };
    }
    const current = sql.get.get(row.id);
    if (current?.state === 'sending') {
      return { status: 409, body: { error: 'This answer is on its way to the relay right now; it can no longer be withdrawn.', code: HELD_ANSWER_SENDING_CODE } };
    }
    return { status: 409, body: { error: `This answer is ${current?.state || row.state} already.`, code: HELD_ANSWER_SETTLED_CODE, heldAnswer: shape(current) } };
  }

  /**
   * A browser is about to tell the person of a lost answer: `{ status, body }`,
   * `told: true` for the first claim only. One not lost, told already, or no
   * longer listed answers `told: false`; one not kept here, 404.
   */
  function tell(id) {
    if (!available) return { status: 503, body: { error: 'Held answers are not available on this relay.', code: REMOTE_RELAY_ERROR_CODES.unsupported } };
    const row = sql.get.get(toText(id));
    if (!row) return { status: 404, body: { error: 'No held answer with that id.', code: REMOTE_RELAY_ERROR_CODES.notFound } };
    const told = sql.tell.run(isoNow(), row.id, listedSince()).changes === 1;
    if (told) changed();
    return { status: 200, body: { ok: true, told } };
  }

  function markLost(row, error) {
    const there = error?.remoteBody && typeof error.remoteBody === 'object' ? error.remoteBody : {};
    const code = toText(there.code) || toText(error?.code) || 'REFUSED';
    const text = (toText(there.error) || toText(error?.message) || 'Refused there.').slice(0, 300);
    // Once: only the call that settles the row goes on. The person is told by
    // the Inbox (`tell`).
    if (!sql.settle.run('lost', isoNow(), 1, code, text, row.id, 'sending').changes) return;
    try { onLost(shape(sql.get.get(row.id))); } catch (failure) { warn(`lost answer ${row.id} not noted: ${toText(failure?.message || failure).slice(0, 200)}`); }
  }

  async function sendOne(relay, row) {
    const answer = parseJson(row.answer_json, {});
    return client.request(relay, 'POST', RELAY_ASK_REMOTE_PATHS[row.action === 'dismiss' ? 'dismiss' : 'answer'], {
      body: { ...answer, id: row.card_id, kind: row.card_kind, answerId: row.answer_id },
      timeoutMs,
    });
  }

  async function deliverOnce(relayId) {
    const relay = registry?.get?.(relayId) || null;
    if (!relay || !client) return { sent: 0, stopped: 'no relay' };
    let sent = 0;
    // Oldest first; the first that finds the relay not answering stops the
    // rest, which keep their order for the next try. Each row is claimed
    // just before it goes: one withdrawn since the list was read is passed.
    for (const row of sql.heldOf.all(relayId)) {
      if (!sql.claim.run(row.id).changes) continue;
      try {
        await sendOne(relay, row);
        if (sql.settle.run('delivered', isoNow(), 1, null, null, row.id, 'sending').changes) sent += 1;
      } catch (error) {
        if (isTransientRemoteError(error) || Number(error?.status) === 401) {
          sql.release.run(toText(error?.code) || null, toText(error?.message || error).slice(0, 300) || null, row.id);
          return { sent, stopped: 'not answering' };
        }
        markLost(row, error);
      }
    }
    return { sent };
  }

  /** Sends what is held for a paired relay now (one running is followed by none). Never throws. */
  function deliver(relayId) {
    const id = toText(relayId);
    if (!available || !id) return Promise.resolve({ sent: 0 });
    if (running.has(id)) return running.get(id);
    const run = (async () => {
      try {
        return await deliverOnce(id);
      } catch (error) {
        warn(`held answers for ${id.slice(0, 12)} not sent: ${toText(error?.message || error).slice(0, 200)}`);
        return { sent: 0, error: true };
      } finally {
        running.delete(id);
        changed();
      }
    })();
    running.set(id, run);
    return run;
  }

  /** One pass over every relay with held answers that is not known to be down. */
  function pass() {
    if (!available) return Promise.resolve([]);
    let relayIds = [];
    try {
      relayIds = sql.heldRelays.all().map((row) => row.relay_id);
    } catch {
      return Promise.resolve([]);
    }
    return Promise.all(relayIds.map((relayId) => {
      const relay = registry?.get?.(relayId) || null;
      return relay && !relayUnreachable(relay) ? deliver(relayId) : Promise.resolve({ sent: 0 });
    }));
  }

  function start() {
    if (!available || passTimer) return;
    // A stop mid-send left rows claimed: held again (that relay takes an
    // answer id once, so one that did arrive is not answered twice).
    try { sql.recover.run(); } catch {}
    unsubscribe = registry?.onOnline?.((entry) => { void deliver(entry?.id); }) || null;
    passTimer = setTimer(() => { void pass(); }, passMs);
    void pass();
  }

  function stop() {
    if (passTimer) clearTimer(passTimer);
    passTimer = null;
    try { unsubscribe?.(); } catch {}
    unsubscribe = null;
  }

  return {
    isAvailable: () => available,
    hold,
    byAnswerId,
    heldCount,
    list,
    withdraw,
    tell,
    deliver,
    pass,
    start,
    stop,
  };
}
