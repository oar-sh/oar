'use strict';

// A move's offer on the relay the project moves to (C). C's person takes the
// move on an Inbox card, Accept or Refuse, before anything lands; until then
// the export waits here (migration 0049) and the relay it comes from (A)
// keeps the project moving.
//
// - An import request is checked as before (project-move.mjs) and kept as an
//   offer: one card per move id; the same move id again is answered as
//   offered, with no second card; a newer move of the same project from the
//   same relay ends the older offer. At most `perRelay` offers per relay and
//   `totalBytes` of exports in all: past either, the move is refused
//   (too_many_offers).
// - Accept first asks A whether the move is still open (move_check, step
//   accept), and A holds it open for a while (its lease). Only "moving"
//   lets the import run; anything else withdraws the card. When A cannot be
//   asked, the card stays and Accept says so; an older A (no move_check
//   path, and its identity shows a tracker from before it) cannot cancel a
//   move by force, so the import runs. No Accept imports while A is away.
// - Refuse ends the move with the person's reason (plain text, at most
//   MOVE_NOTE_CHARS), which A shows. A withdrawal from A (move_status with
//   withdraw) ends it too, and so does a clash found at Accept.
// - After Accept or Refuse, A is told to ask what became of the move
//   (move_check, step decided); when that fails, A's own sweep asks later.
//
// Every end deletes the offer row, export included. The export never goes
// into a log line or an event; log lines name the move id's start only. The
// card's project name and key come from the other relay: they are clipped
// and stripped of control characters, and the browser shows them as text.

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PROJECT_MOVE_PATHS } from '../../shared/remote-relay-contract.mjs';
import { INBOX_REMOTE_CHANGED_EVENT } from '../../shared/relay-asks.mjs';
import { PROJECT_MOVES_TABLE } from '../migrations/0048-project-moves.mjs';
import { PROJECT_MOVE_COLUMNS_0049, PROJECT_MOVE_OFFERS_TABLE, hasProjectMoveOffers } from '../migrations/0049-project-move-offers.mjs';
import { PROJECT_ERRORS, PROJECT_LIMITS, ProjectError } from './project-service.mjs';
import { isRemoteRelayError, shortId } from './remote-relay-replies.mjs';

const LOG_PREFIX = '[remote-relays]';
const CODES = REMOTE_RELAY_ERROR_CODES;

// Accept's words when the relay the project comes from answers but does not
// take its move-check, by that refusal's code.
const SOURCE_REFUSED_TEXT = Object.freeze({
  [CODES.inboundDisabled]: 'The relay the project comes from does not take requests from paired relays right now.',
  [CODES.peerScope]: 'The relay the project comes from does not let this relay ask about the move.',
  [CODES.forbidden]: 'The relay the project comes from does not let this relay ask about the move.',
  [CODES.peerKeyRequired]: 'The relay the project comes from does not hold a current pairing with this relay.',
});

export const PROJECT_MOVE_KIND = 'project_move';
export const PROJECT_MOVE_DECISIONS = Object.freeze(['accept', 'refuse']);
export const MOVE_NOTE_CHARS = 500;
export const PROJECT_MOVE_OFFER_LIMITS = Object.freeze({
  // Open offers from one relay, and the exports they keep in all.
  perRelay: 10,
  totalBytes: 64 * 1024 * 1024,
  // How long Accept waits for the relay the project comes from.
  checkTimeoutMs: 15_000,
});
// The Inbox lists at most this many.
const ITEMS_MAX = 100;

// Line breaks and tabs stay; every other control character, and the line
// and paragraph separators, go.
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A reason as kept and shown: plain text, at most MOVE_NOTE_CHARS. */
export function moveNote(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(CONTROL_RE, '').trim().slice(0, MOVE_NOTE_CHARS);
}

// One line of another relay's text, clipped.
function line(value, max) {
  return text(String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(CONTROL_RE, '')).slice(0, max);
}

/**
 * `deps` from project-move.mjs: `errors` (PROJECT_MOVE_ERRORS), `refused(reason,
 * message, details)` its refusal, `clash(service, rows)` throws for rows
 * this relay holds already, `land(service, moveId, relayId, rows)` imports
 * them (inside a transaction), `checkExport(exported)`,
 * `isRouteMissing(error, path)` and `offersFrom`, the identity's `projects`
 * from which a relay has move_check.
 */
export function createProjectMoveOffers({ db, parts, registry = null, client = null, deps, logger = console, now = () => Date.now(), limits = PROJECT_MOVE_OFFER_LIMITS } = {}) {
  const { errors } = deps;
  let ready = false;
  let sql = null;
  const iso = () => new Date(now()).toISOString();

  /** Whether this relay keeps offers (migration 0049); without it an import lands at once. */
  function available() {
    if (ready) return true;
    try {
      const columns = db.prepare(`PRAGMA table_info(${PROJECT_MOVES_TABLE})`).all().map((column) => column.name);
      ready = hasProjectMoveOffers(db) && PROJECT_MOVE_COLUMNS_0049.every((column) => columns.includes(column));
    } catch {
      ready = false;
    }
    return ready;
  }

  function stmts() {
    sql ??= {
      get: db.prepare(`SELECT * FROM ${PROJECT_MOVE_OFFERS_TABLE} WHERE move_id = ?`),
      sameProject: db.prepare(`SELECT * FROM ${PROJECT_MOVE_OFFERS_TABLE} WHERE from_relay_id = ? AND project_id = ? AND move_id <> ?`),
      countFrom: db.prepare(`SELECT COUNT(*) AS n FROM ${PROJECT_MOVE_OFFERS_TABLE} WHERE from_relay_id = ?`),
      bytes: db.prepare(`SELECT COALESCE(SUM(bytes), 0) AS n FROM ${PROJECT_MOVE_OFFERS_TABLE}`),
      insert: db.prepare(`INSERT INTO ${PROJECT_MOVE_OFFERS_TABLE}
        (move_id, from_relay_id, project_id, project_key, project_name, export_json, bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      drop: db.prepare(`DELETE FROM ${PROJECT_MOVE_OFFERS_TABLE} WHERE move_id = ?`),
      list: db.prepare(`SELECT move_id, from_relay_id, project_id, project_key, project_name, created_at
        FROM ${PROJECT_MOVE_OFFERS_TABLE} ORDER BY created_at DESC, move_id LIMIT ${ITEMS_MAX}`),
      end: db.prepare(`INSERT OR IGNORE INTO ${PROJECT_MOVES_TABLE}
        (move_id, direction, project_id, peer_relay_id, state, created_at, updated_at, code, note)
        VALUES (?, 'in', ?, ?, 'refused', ?, ?, ?, ?)`),
    };
    return sql;
  }

  function log(moveId, outcome) {
    try { logger?.log?.(`${LOG_PREFIX} move offer ${shortId(moveId)} → ${outcome}`); } catch {}
  }

  function changed() {
    try { parts.emit?.(INBOX_REMOTE_CHANGED_EVENT); } catch {}
  }

  // The offer goes, export included, and its move id is refused for good
  // (`note` only for the person's Refuse). Inside the caller's transaction.
  function end(offer, code, note = null) {
    stmts().drop.run(offer.move_id);
    const at = iso();
    stmts().end.run(offer.move_id, offer.project_id, offer.from_relay_id, at, at, code, note);
  }

  function entryOf(relayId) {
    try {
      const entries = registry?.list?.() || [];
      return (Array.isArray(entries) ? entries : []).find((entry) => text(entry?.relayId) === relayId && !entry.identityHold) || null;
    } catch {
      return null;
    }
  }

  /**
   * Keep a checked import as an offer: `{ moveId, offered: true, projectId }`,
   * with `duplicate: true` for a move id offered already. Throws the
   * refusals of an import (a clash, too many offers).
   */
  function offer({ moveId, relayId, rows, exported, bytes }) {
    const service = parts.service();
    const answer = service.transact(() => {
      const held = stmts().get.get(moveId);
      if (held) {
        if (held.from_relay_id !== relayId) throw deps.refused('refused_before', 'this move was refused here already; start a new move');
        return { moveId, offered: true, projectId: held.project_id, duplicate: true };
      }
      // A newer move of the same project from the same relay: the older one ends.
      for (const older of stmts().sameProject.all(relayId, rows.project.id, moveId)) end(older, errors.withdrawn);
      deps.clash(service, rows);
      if (Number(stmts().countFrom.get(relayId).n) >= limits.perRelay || Number(stmts().bytes.get().n) + bytes > limits.totalBytes) {
        throw deps.refused('too_many_offers', 'this relay holds too many moves its person has not answered yet; try again later');
      }
      stmts().insert.run(moveId, relayId, rows.project.id, rows.project.key, rows.project.name, JSON.stringify(exported), bytes, iso());
      return { moveId, offered: true, projectId: rows.project.id };
    }, { immediate: true });
    if (!answer.duplicate) changed();
    return answer;
  }

  /**
   * What move_status finds of an offer, inside its transaction: null (none),
   * `{ foreign }` (another relay's), `{ offered }`, or `{ withdrawn }` once
   * `withdraw` ended it (call changed() after the transaction).
   */
  function status(moveId, relayId, { withdraw = false } = {}) {
    const held = stmts().get.get(moveId);
    if (!held) return null;
    if (held.from_relay_id !== relayId) return { foreign: true };
    if (!withdraw) return { offered: true };
    end(held, errors.withdrawn);
    log(moveId, 'withdrawn');
    return { withdrawn: true };
  }

  /** The open offers as Inbox items (this relay's Inbox only). */
  function items() {
    if (!available()) return [];
    let rows = [];
    try {
      rows = stmts().list.all();
    } catch {
      return [];
    }
    return rows.map((row) => {
      const entry = entryOf(row.from_relay_id);
      const relayName = line(entry?.name, PROJECT_LIMITS.name) || 'a paired relay';
      const projectName = line(row.project_name, PROJECT_LIMITS.name);
      const projectKey = line(row.project_key, PROJECT_LIMITS.key);
      return {
        id: row.move_id,
        kind: PROJECT_MOVE_KIND,
        status: 'pending',
        question: `Project ${projectName || projectKey || '?'} is moving here from ${relayName}`,
        projectId: line(row.project_id, PROJECT_LIMITS.relayId),
        projectKey,
        projectName,
        fromRelay: { relayId: row.from_relay_id, name: relayName, paired: !!entry },
        createdAt: row.created_at,
      };
    });
  }

  // A told to ask what became of the move; when it fails, its sweep asks later.
  async function tell(relayId, moveId) {
    const entry = entryOf(relayId);
    if (!entry || !client) return;
    try {
      await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_MOVE_PATHS.move_check, { body: { moveId, step: 'decided' }, hops: 1, timeoutMs: limits.checkTimeoutMs });
    } catch {}
  }

  const reply = (status, code, error, more = {}) => ({ status, body: { ok: false, code, error, ...more } });
  // Why A would not take the move-check (its refusal's code), or ''.
  const sourceRefused = (error) => {
    const code = isRemoteRelayError(error) && Number(error.status) === 403 ? text(error.remoteBody?.code) : '';
    return Object.prototype.hasOwnProperty.call(SOURCE_REFUSED_TEXT, code) ? code : '';
  };
  const decided = () => reply(409, errors.decided, 'This move was answered or withdrawn already.');

  // Whether A's identity shows an OAR from before move_check: false when it
  // does not answer, or shows that it has the path.
  async function olderSource(entry) {
    try {
      const identity = await client.request(entry, 'GET', '/api/relay/identity', { hops: 1, timeoutMs: limits.checkTimeoutMs });
      const projects = Number(identity?.remoteRelays?.projects);
      return Number.isFinite(projects) && projects >= 1 && projects < deps.offersFrom;
    } catch {
      return false;
    }
  }

  // Ends the offer if it is still there: false when it was gone.
  function endNow(moveId, code, note = null) {
    const done = parts.service().transact(() => {
      const held = stmts().get.get(moveId);
      if (!held) return false;
      end(held, code, note);
      return true;
    }, { immediate: true });
    if (done) changed();
    return done;
  }

  // Accept: { status, body }.
  async function accept(offer) {
    const moveId = offer.move_id;
    const entry = entryOf(offer.from_relay_id);
    if (!entry || !client) {
      return reply(409, errors.refused, 'The relay the project comes from is not paired with this one any more: only Refuse ends this card.', { details: { reason: 'not_paired' } });
    }
    let check = null;
    try {
      check = await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_MOVE_PATHS.move_check, { body: { moveId, step: 'accept' }, hops: 1, timeoutMs: limits.checkTimeoutMs });
    } catch (error) {
      if (!deps.isRouteMissing(error, REMOTE_RELAY_PROJECT_MOVE_PATHS.move_check)) {
        const refused = sourceRefused(error);
        if (refused) return reply(409, errors.unresolved, `${SOURCE_REFUSED_TEXT[refused]} Try again later; the card stays.`, { details: { code: refused } });
        return reply(409, errors.unresolved, 'The relay the project comes from does not answer. Try again when it does; the card stays.');
      }
      // An older OAR there has no move_check, and cannot cancel a move by
      // force; only its own identity says so. A page that only looks like
      // it (A downgraded since, or something in front of it) moves nothing.
      if (!(await olderSource(entry))) {
        return reply(409, errors.unresolved, 'The relay the project comes from did not take the move check and does not show that it runs an older OAR. Try again later; the card stays.');
      }
      check = { moveId, state: 'moving' };
    }
    if (text(check?.state) !== 'moving' || text(check?.moveId) !== moveId) {
      endNow(moveId, errors.withdrawn);
      log(moveId, 'withdrawn');
      return reply(409, errors.withdrawn, 'The move was cancelled on the relay the project comes from: the card is withdrawn.');
    }
    const service = parts.service();
    let landed = null;
    try {
      landed = service.transact(() => {
        const held = stmts().get.get(moveId);
        if (!held) return null;
        const rows = deps.checkExport(JSON.parse(held.export_json));
        const historySeq = deps.land(service, moveId, held.from_relay_id, rows);
        stmts().drop.run(moveId);
        return { projectId: rows.project.id, key: rows.project.key, historySeq };
      }, { immediate: true });
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      endNow(moveId, text(error.code) || errors.refused);
      log(moveId, text(error.code) || 'refused');
      await tell(offer.from_relay_id, moveId);
      return reply(error.status || 409, error.code, `${error.message}. The move is refused.`, error.details ? { details: error.details } : {});
    }
    if (!landed) return decided();
    changed();
    log(moveId, 'accepted');
    await tell(offer.from_relay_id, moveId);
    return { status: 200, body: { ok: true, decision: 'accept', moveId, ...landed } };
  }

  /** The person's Accept or Refuse on the card: `{ status, body }`. */
  async function answer({ moveId, decision, note } = {}) {
    if (!available()) return reply(503, 'PROJECT_UNAVAILABLE', 'This relay keeps no moves before a database upgrade.');
    if (!PROJECT_MOVE_DECISIONS.includes(decision)) return reply(400, PROJECT_ERRORS.invalid, 'decision is accept or refuse', { details: { field: 'decision' } });
    const offer = stmts().get.get(text(moveId));
    if (!offer) return decided();
    if (decision === 'accept') return accept(offer);
    if (!endNow(offer.move_id, errors.refused, moveNote(note))) return decided();
    log(offer.move_id, 'refused');
    await tell(offer.from_relay_id, offer.move_id);
    return { status: 200, body: { ok: true, decision: 'refuse', moveId: offer.move_id } };
  }

  return { available, offer, status, items, answer, changed };
}
