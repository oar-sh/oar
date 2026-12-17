'use strict';

// A session's claims end with it. When a session is archived or deleted:
// - this relay's projects give every slice it holds in_progress back to
//   ready, with the note "claim released: session archived" (or deleted);
// - each paired relay where it claimed a slice (noted here when that claim
//   was answered, or its answer lost, in project_claim_releases) is asked to
//   do the same through the pairing (`release_claims`). A relay that does
//   not answer keeps the release held here: it goes out on the next pass,
//   every CLAIM_RELEASE_PASS_MS while one waits, however long that takes.
//   So does a relay not paired now, one this relay may only read, one on
//   an older OAR without the call and one whose gates refuse it now: each
//   may change. Only a call the home can never take (PROJECT_INVALID)
//   ends a release undelivered (`given_up`, logged).
// There is no time-based expiry: a sleeping relay keeps its claims. The
// owner gives any claim back by hand (in_progress → ready is the claimer's
// or the person's). A compaction archives the session it continues on its
// own path, not here, and the chain keeps its claims; an older link of a
// chain archived or deleted by hand releases nothing.
//
// The home side (`handlers.release_claims`, past project-peer's gates)
// releases only the claims of the calling relay's sessions it names.

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PROJECT_PEER_PATHS, remoteRelayPermissionAllows } from '../../shared/remote-relay-contract.mjs';
import { CLAIM_RELEASES_TABLE, hasClaimReleases } from '../migrations/0059-project-claim-releases.mjs';
import { PROJECT_ERRORS, ProjectError } from './project-service.mjs';
import { isMissingRemoteRoute, isTransientRemoteError, shortId } from './remote-relay-replies.mjs';

export const CLAIM_RELEASE_ACTION = 'release_claims';
export const CLAIM_RELEASE_PASS_MS = 5 * 60 * 1000;
export const CLAIM_RELEASE_TIMEOUT_MS = 10_000;
export const CLAIM_RELEASE_NOTES = Object.freeze({
  archived: 'claim released: session archived',
  deleted: 'claim released: session deleted',
});
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function holderOf(claimedJson) {
  try {
    const holder = JSON.parse(claimedJson);
    return isPlainObject(holder) ? holder : null;
  } catch {
    return null;
  }
}

export function createProjectClaimRelease({
  parts,
  registry = null,
  client = null,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = clearTimeout,
  logger = console,
} = {}) {
  const log = (line) => {
    try { logger?.log?.(`[projects] claim release ${line}`); } catch {}
  };
  const db = () => {
    try {
      const handle = parts?.database?.() || null;
      return handle && hasClaimReleases(handle) ? handle : null;
    } catch {
      return null;
    }
  };
  const iso = () => new Date(now()).toISOString();

  // The id a relay records a session's claim under: its compaction root.
  function rootOf(conversationId) {
    try {
      return text(parts.verifier().verifierContext(conversationId)?.conversationId) || conversationId;
    } catch {
      return conversationId;
    }
  }

  // An older link of a compaction chain: the chain goes on, and so do its claims.
  function continued(conversationId) {
    try {
      return !!text(parts.database().prepare('SELECT compacted_into FROM conversations WHERE id = ?').get(conversationId)?.compacted_into);
    } catch {
      return false;
    }
  }

  /**
   * Gives back every in_progress slice of this relay's projects that a
   * session of `relayId` named in `conversationIds` holds. Answers
   * [{ projectId, sliceId, released, code? }].
   */
  function releaseHere({ relayId, conversationIds, reason, relayName = '', kind = 'agent' }) {
    const ids = new Set(conversationIds.filter(Boolean));
    if (!relayId || !ids.size) return [];
    const rows = parts.database().prepare(`SELECT s.id AS slice_id, s.project_id, s.claimed_json FROM project_slices s
      JOIN projects p ON p.id = s.project_id WHERE s.state = 'in_progress' AND s.claimed_json IS NOT NULL AND p.archived_at IS NULL`).all();
    const out = [];
    for (const row of rows) {
      const holder = holderOf(row.claimed_json);
      if (!holder || text(holder.relayId) !== relayId || !ids.has(text(holder.conversationId))) continue;
      const actor = { kind, relayId, conversationId: text(holder.conversationId), calledAs: text(holder.conversationId), relayName, rights: [] };
      try {
        parts.service().setSliceState(actor, row.project_id, row.slice_id, { state: 'ready', note: CLAIM_RELEASE_NOTES[reason] || CLAIM_RELEASE_NOTES.archived });
        out.push({ projectId: row.project_id, sliceId: row.slice_id, released: true });
      } catch (error) {
        // A project that moves or is done keeps the claim; the owner gives it back.
        out.push({ projectId: row.project_id, sliceId: row.slice_id, released: false, code: text(error?.code) || 'error' });
      }
    }
    return out;
  }

  /** A claim of `calledAs` answered (or maybe taken) on the paired relay `home`. Never throws. */
  function noteClaimedThere({ home, calledAs }) {
    const handle = db();
    const id = text(calledAs);
    if (!handle || !text(home) || !id) return;
    try {
      handle.prepare(`INSERT INTO ${CLAIM_RELEASES_TABLE} (home_relay_id, conversation_id, called_as, state, claimed_at)
        VALUES (?, ?, ?, 'claimed', ?)
        ON CONFLICT (home_relay_id, conversation_id) DO UPDATE SET called_as = excluded.called_as, state = 'claimed',
          claimed_at = excluded.claimed_at, reason = NULL, release_at = NULL, tries = 0, last_code = NULL, settled_at = NULL`)
        .run(text(home), rootOf(id), id, iso());
    } catch (error) {
      log(`not noted conv=${shortId(id)}: ${text(error?.code) || text(error?.name) || 'error'}`);
    }
  }

  /**
   * The session `conversationId` was archived or deleted: its claims here go
   * back to ready, and those on paired relays are released there (held while
   * a relay does not answer). Never throws. Answers { here, held }.
   */
  function noteConversationGone(conversationId, { deleted = false } = {}) {
    const id = text(conversationId);
    if (!id || continued(id)) return { here: [], held: 0 };
    const reason = deleted ? 'deleted' : 'archived';
    const ids = [...new Set([rootOf(id), id])];
    let here = [];
    try {
      here = releaseHere({ relayId: text(parts.selfRelayId()), conversationIds: ids, reason });
    } catch (error) {
      log(`here failed conv=${shortId(id)}: ${text(error?.code) || text(error?.name) || 'error'}`);
    }
    let held = 0;
    const handle = db();
    if (handle) {
      try {
        const marks = ids.map(() => '?').join(', ');
        held = handle.prepare(`UPDATE ${CLAIM_RELEASES_TABLE} SET state = 'release', reason = ?, release_at = ?, tries = 0, last_code = NULL
          WHERE state = 'claimed' AND (conversation_id IN (${marks}) OR called_as IN (${marks}))`).run(reason, iso(), ...ids, ...ids).changes;
      } catch (error) {
        log(`not held conv=${shortId(id)}: ${text(error?.code) || text(error?.name) || 'error'}`);
      }
    }
    if (here.length) log(`conv=${shortId(id)} here released=${here.filter((item) => item.released).length} kept=${here.filter((item) => !item.released).length}`);
    if (held) kick();
    return { here, held };
  }

  function settle(row, state, code = null) {
    db()?.prepare(`UPDATE ${CLAIM_RELEASES_TABLE} SET state = ?, last_code = ?, settled_at = ?, tries = tries + 1
      WHERE home_relay_id = ? AND conversation_id = ? AND state = 'release'`).run(state, code, iso(), row.home_relay_id, row.conversation_id);
    log(`relay=${shortId(row.home_relay_id)} conv=${shortId(row.conversation_id)} → ${state}${code ? ` ${code}` : ''}`);
  }

  // Kept for the next pass, with why it did not go out.
  function keep(row, code) {
    db()?.prepare(`UPDATE ${CLAIM_RELEASES_TABLE} SET tries = tries + 1, last_code = ? WHERE home_relay_id = ? AND conversation_id = ? AND state = 'release'`)
      .run(code, row.home_relay_id, row.conversation_id);
    return null;
  }

  // One held release to its home: `released`, `given_up` (the home can
  // never take it) or kept for the next pass.
  async function deliver(row, entries) {
    const entry = entries.find((item) => text(item?.relayId) === row.home_relay_id && !item.identityHold) || null;
    // Not paired now: held until it is again.
    if (!entry || !client) return null;
    if (!remoteRelayPermissionAllows(entry.permission, 'update_slice')) return keep(row, REMOTE_RELAY_ERROR_CODES.forbidden);
    try {
      await client.request(entry, 'POST', REMOTE_RELAY_PROJECT_PEER_PATHS[CLAIM_RELEASE_ACTION], {
        body: { args: { conversationId: row.conversation_id, calledAs: text(row.called_as) || row.conversation_id, reason: row.reason } },
        timeoutMs: CLAIM_RELEASE_TIMEOUT_MS,
        hops: 1,
      });
      return settle(row, 'released');
    } catch (error) {
      if (isMissingRemoteRoute(error)) return keep(row, REMOTE_RELAY_ERROR_CODES.unsupported);
      const code = text(error?.remoteBody?.code) || text(error?.code) || 'refused';
      // The home can never take this call (it names no session it reads):
      // nothing to wait for. Any other refusal (its gates, a slow-down) may pass later.
      if (code === PROJECT_ERRORS.invalid) return settle(row, 'given_up', code);
      return keep(row, isTransientRemoteError(error) ? text(error?.code) || 'offline' : code);
    }
  }

  let running = null;
  let timer = null;
  let started = false;

  function waiting() {
    try {
      return db()?.prepare(`SELECT * FROM ${CLAIM_RELEASES_TABLE} WHERE state = 'release' ORDER BY release_at`).all() || [];
    } catch {
      return [];
    }
  }

  /** One pass over the held releases; a call during a pass gets that pass. */
  function pass() {
    if (running) return running;
    running = (async () => {
      const rows = waiting();
      if (!rows.length) return;
      let entries = [];
      try {
        entries = (await registry?.list?.()) || [];
      } catch {
        return;
      }
      for (const row of rows) {
        try {
          // eslint-disable-next-line no-await-in-loop -- one release at a time
          await deliver(row, entries);
        } catch (error) {
          log(`pass failed: ${text(error?.code) || text(error?.name) || 'error'}`);
        }
      }
    })().finally(() => {
      running = null;
      arm();
    });
    return running;
  }

  function arm() {
    if (!started || timer || !waiting().length) return;
    timer = setTimer(() => {
      timer = null;
      void pass();
    }, CLAIM_RELEASE_PASS_MS);
  }

  function kick() {
    if (started) void pass();
  }

  function start() {
    started = true;
    arm();
  }

  function stop() {
    started = false;
    if (timer) clearTimer(timer);
    timer = null;
  }

  const handlers = {
    // On the home: a paired relay's session ended; its claims here go.
    async [CLAIM_RELEASE_ACTION]({ relayId, relayName, body }) {
      const args = isPlainObject(body?.args) ? body.args : {};
      const ids = [args.conversationId, args.calledAs].map(text).filter((id) => SESSION_ID_RE.test(id));
      if (!ids.length) throw new ProjectError(PROJECT_ERRORS.invalid, 'release_claims names the session (conversationId)', { field: 'conversationId' });
      const out = releaseHere({ relayId, conversationIds: ids, reason: args.reason === 'deleted' ? 'deleted' : 'archived', relayName, kind: 'peer' });
      const released = out.filter((item) => item.released).length;
      log(`peer relay=${shortId(relayId)} conv=${shortId(ids[0])} released=${released} kept=${out.length - released}`);
      return { released, kept: out.length - released };
    },
  };

  return { noteConversationGone, noteClaimedThere, releaseHere, pass, start, stop, handlers };
}
