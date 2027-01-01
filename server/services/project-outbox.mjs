'use strict';

// The tracker outbox: project updates this relay's sessions made for a
// project on a paired relay (its home) while the home did not answer,
// delivered there in order once it does (migration 0046). Only an
// update_slice waits here (`mayQueueSlice`): a state change, its evidence
// (commit, branch, check note) and an appended note. One that needs an agent
// right as this relay sees the slice (the home's answer now, else the last
// read) does not wait, and a queued one carries no right: the home is asked
// for none when it lands and refuses what needs one by then. Every other
// write fails with PROJECT_HOME_OFFLINE (project-remote.mjs).
//
// project-remote.mjs decides what is queued and replays a row
// (`setReplayer`); this module keeps the rows, one queue per (home, project)
// in `seq` order, and runs them. A pass runs every passMs while rows wait
// (or a move is open), and soon after a kick (any call that reached that
// home). One pass takes the homes side by side and each home's queues one
// request at a time, head first: a refused row is settled and its queue goes on; a home that
// does not answer (or asks to slow down) ends that home's turn in the pass,
// a project that is moving ends its own queue's. A row older than keepMs is
// expired, never sent. The outcome stays on the row (codes and ids only); a
// queue drained with a refused or expired update tells its calling session
// once, through the relay events, in ids, keys, states and codes only. A row
// replayed in steps (a state change and its appended note, to a home that
// does not announce it applies both in one write) keeps the step it reached
// on the row while it waits (`replayStep`), so a step that landed is never
// sent again.
//
// The same table and sweep keep the re-check jobs of this relay's pending
// commit checks (kind `recheck`, project-recheck.mjs): they never hold a
// write queue back, and run after the writes of each pass. The sweep of
// this relay's open project moves (`setMover`, project-move.mjs) runs last.
//
// Also the last read of each project on a paired relay, in memory only (a
// restart forgets it): what a queued update may name by key, the repo an
// agent's `verified` is checked against while the home is away, and each
// slice's state and implementer (ids, commit and branch), which say whether
// an update needs a right.

import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_PROJECT_OUTBOX_CODES,
  REMOTE_RELAY_SLICE_STATES,
} from '../../shared/remote-relay-contract.mjs';
import { PROJECT_OUTBOX_TABLE } from '../migrations/0046-project-outbox.mjs';
import { isRemoteRelayError, shortId } from './remote-relay-replies.mjs';
import { PROJECT_ERRORS, normalizeProjectKey } from './project-service.mjs';

const LOG_PREFIX = '[remote-relays]';
const HOUR_MS = 60 * 60 * 1000;
export const PROJECT_OUTBOX_LIMITS = Object.freeze({
  passMs: 60_000,
  keepMs: 14 * 24 * HOUR_MS,
  memoryMax: 200,
  memoryMs: 24 * HOUR_MS,
  drainWaitMs: 20_000,
  // A pending commit check is run again hourly for a week, at most a few
  // jobs per pass; the owner's "Check again" runs one at most every 10 min.
  recheckEveryMs: HOUR_MS,
  recheckKeepMs: 7 * 24 * HOUR_MS,
  rechecksPerPass: 4,
  checkAgainMs: 10 * 60 * 1000,
});
// A re-check job's row: its action is the result's delivery on the home.
export const RECHECK_ACTION = 'commit_check_result';
const DEFINITIVE_RESULTS = new Set(['ok', 'missing', 'not_on_target']);
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const SLICE_ID_RE = /^slc_[A-Za-z0-9_-]{1,190}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{1,60}$/;
// A request that failed with one of these never left this relay.
const NOT_SENT_DETAILS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'fetch unavailable']);
const UNSURE_STATUSES = new Set([502, 503, 504]);
// The queue of a project that does not exist yet: `key:<its key>`.
const KEY_QUEUE_PREFIX = 'key:';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parse(value, fallback) {
  try {
    return JSON.parse(String(value ?? '')) ?? fallback;
  } catch {
    return fallback;
  }
}

function keyOf(value) {
  try {
    return normalizeProjectKey(text(value));
  } catch {
    return '';
  }
}

/**
 * How a call to a paired relay failed, for the outbox: 'moving' (the home
 * keeps the project moving: nothing applied), 'unsent' (the request never
 * left this relay), 'unsure' (no answer after it was sent: a timeout, a
 * reset, 502/503/504), or null for an answer (a refusal, a 500, a 429).
 */
export function outboxFailure(error) {
  if (!isRemoteRelayError(error)) return null;
  if (text(error?.remoteBody?.code) === PROJECT_ERRORS.moving) return 'moving';
  if (text(error.code) === REMOTE_RELAY_ERROR_CODES.offline && !Number(error.status)) {
    return NOT_SENT_DETAILS.has(text(error.detail)) ? 'unsent' : 'unsure';
  }
  return UNSURE_STATUSES.has(Number(error.status)) ? 'unsure' : null;
}

/** A 429 from the home: on replay it slows the queue, never refuses a row. */
export function isSlowDown(error) {
  return isRemoteRelayError(error) && Number(error.status) === 429;
}

/** Why a new update is not sent while older queued ones still wait. */
export function olderUpdatesText(relayName) {
  return `Relay "${relayName}" has not taken this relay's older queued updates for this project yet, and a new update does not overtake them. Nothing was sent or changed; try again once read_project shows no pending updates.`;
}

// What an update_slice that waits may carry: the slice, a state with its
// reason and evidence, an appended note, and the version it was read at.
const QUEUE_FIELDS = new Set(['relay', 'project', 'slice', 'state', 'note', 'commit', 'branch', 'check_note', 'append_note', 'version']);
// A move to dropped needs an agent right, and one to planned may (from
// dropped): never queued. What else needs a right depends on the slice as
// it is (project-remote.mjs judges that on what it sees of the slice).
const RIGHTS_STATES = new Set(['dropped', 'planned']);

/**
 * Whether a write may wait in the queue while its home is away: an
 * update_slice with a state change (its evidence with it) or an appended
 * note, and no field or target state that always needs an agent right or an
 * owner's decision. The caller still judges it on the slice it knows.
 */
export function mayQueueSlice(action, args) {
  if (action !== 'update_slice' || !isPlainObject(args)) return false;
  if (Object.keys(args).some((name) => args[name] !== undefined && !QUEUE_FIELDS.has(name))) return false;
  const state = text(args.state);
  if (state ? RIGHTS_STATES.has(state) : args.append_note === undefined) return false;
  return true;
}

/** What a queued update_slice holds, for its answer: ids, keys, the state and its evidence; a note only as a flag. */
export function queuedSummary({ projectId, sliceId = null, sliceKey = null, args = {} } = {}) {
  return {
    projectId: text(projectId),
    ...(text(sliceId) ? { sliceId: text(sliceId) } : {}),
    ...(text(sliceKey) ? { sliceKey: text(sliceKey) } : {}),
    ...(text(args.state) ? { state: text(args.state) } : {}),
    ...(text(args.commit) ? { commit: text(args.commit) } : {}),
    ...(text(args.branch) ? { branch: text(args.branch) } : {}),
    ...(args.check_note !== undefined ? { checkNote: true } : {}),
    ...(args.append_note !== undefined ? { appendNote: true } : {}),
  };
}

/** The two queued answers' words: not left yet, or maybe applied already. */
export function queuedNote(relayName, { unsure = false } = {}) {
  const relay = `Relay "${relayName}"`;
  if (unsure) {
    return `${relay} did not answer after this update was sent: it may already be applied there. It stays queued under the same write id and is sent again in order when that relay answers; it is applied once. Do not assume either outcome until then.`;
  }
  return `${relay} did not answer; this update is queued and will be delivered in order when it does. It has NOT been applied yet: do not assume the slice changed. read_project from this relay lists it as pending until then; a refusal there is told to this session.`;
}

// The reason a told outcome gives, by code: fixed words, never the home's
// message. Details give a slice state at most.
const REASONS = Object.freeze({
  [PROJECT_ERRORS.transition]: (details) => (REMOTE_RELAY_SLICE_STATES.includes(text(details?.state)) ? `the slice is ${text(details.state)} now` : 'the slice is in another state now'),
  [PROJECT_ERRORS.ownerOnly]: (details) => (REMOTE_RELAY_SLICE_STATES.includes(text(details?.state)) ? `the slice is ${text(details.state)} now; only the owner moves it from there` : 'only the owner may do that now'),
  [PROJECT_ERRORS.reopenFirst]: () => 'the slice must be reopened first',
  [PROJECT_ERRORS.notClaimer]: () => 'another session claimed the slice',
  [PROJECT_ERRORS.claimed]: () => 'another session holds the slice',
  [PROJECT_ERRORS.notImplementer]: () => 'another session implemented the slice',
  [PROJECT_ERRORS.sameSession]: () => 'the session that implemented the slice cannot verify it',
  [PROJECT_ERRORS.commitCheckFailed]: () => 'the commit check failed',
  [PROJECT_ERRORS.evidenceRequired]: () => 'the move needs evidence',
  [PROJECT_ERRORS.noteRequired]: () => 'the move needs a note',
  [PROJECT_ERRORS.rightRequired]: () => 'it needs an agent right',
  [PROJECT_ERRORS.archived]: () => 'the project is archived',
  [PROJECT_ERRORS.done]: () => 'the project is done',
  [PROJECT_ERRORS.deleted]: () => 'the project was deleted',
  [PROJECT_ERRORS.notFound]: () => 'the project is not there',
  [PROJECT_ERRORS.sliceNotFound]: () => 'the slice is not there',
  [PROJECT_ERRORS.dependency]: () => 'a slice it depends on is not done',
  [PROJECT_ERRORS.conflict]: () => 'it conflicts with a newer change',
  [REMOTE_RELAY_ERROR_CODES.forbidden]: () => 'this relay\'s pairing no longer allows it',
  [REMOTE_RELAY_ERROR_CODES.unsupported]: () => 'that relay no longer runs the tracker for paired relays',
  [REMOTE_RELAY_ERROR_CODES.projectHomeUnpaired]: () => 'the project moved to a relay not paired with this one',
  [REMOTE_RELAY_ERROR_CODES.projectHomeOutdated]: () => 'that relay runs an older OAR that does not check its version',
  [REMOTE_RELAY_PROJECT_OUTBOX_CODES.callerGone]: () => 'the calling session was deleted',
  [REMOTE_RELAY_PROJECT_OUTBOX_CODES.expired]: () => `it waited ${Math.round(PROJECT_OUTBOX_LIMITS.keepMs / (24 * HOUR_MS))} days`,
  [REMOTE_RELAY_PROJECT_OUTBOX_CODES.noteNotApplied]: () => 'that relay runs an older OAR that takes no appended note: the note was not added (any state change in the same update was)',
});

/** The words a told outcome gives for `code` (null: the code alone). */
export function outboxReason(code, details = null) {
  const reason = REASONS[code];
  return reason ? reason(details) : null;
}

/**
 * `relayEvents`: the relay event service (recordProjectOutbox), or null.
 * `now`, `setTimer`, `clearTimer` for the tests.
 */
export function createProjectOutbox({
  db,
  relayEvents = () => null,
  now = () => Date.now(),
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer = (timer) => clearTimeout(timer),
  logger = console,
  limits = PROJECT_OUTBOX_LIMITS,
} = {}) {
  let hasTable = false;
  let sql = null;
  let replayer = null;
  let rechecker = null;
  // Updates this relay's sessions made for its own project while it was
  // moving (project-move.mjs) wait under this relay's id and run here.
  let local = null;
  const isLocal = (home) => {
    try {
      return !!local && home === text(local.home());
    } catch {
      return false;
    }
  };
  // The project move's sweep (project-move.mjs) runs at the end of each pass
  // while one of its moves is open: no timer of its own.
  let mover = null;
  const moverOpen = () => {
    try {
      return !!mover?.open();
    } catch {
      return false;
    }
  };
  let started = false;
  let timer = null;
  let kickTimer = null;
  // A pass's writes and re-checks: two never overlap.
  let running = null;
  // That pass with its sweep, as pass() answers it.
  let current = null;
  // The move sweep after them: one at a time, and a drain does not wait for it.
  let sweeping = null;
  let again = false;
  const memory = new Map();

  function available() {
    if (hasTable) return true;
    try {
      hasTable = !!db?.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PROJECT_OUTBOX_TABLE);
    } catch {
      hasTable = false;
    }
    return hasTable;
  }

  function stmts() {
    sql ??= {
      insert: db.prepare(`INSERT INTO ${PROJECT_OUTBOX_TABLE}
        (home_relay_id, project_id, kind, write_id, action, body_json, maybe_sent, conversation_id, lineage_root, queued_at)
        VALUES (?, ?, 'write', ?, ?, ?, ?, ?, ?, ?)`),
      insertRecheck: db.prepare(`INSERT INTO ${PROJECT_OUTBOX_TABLE}
        (home_relay_id, project_id, kind, write_id, action, body_json, conversation_id, lineage_root, queued_at)
        VALUES (?, ?, 'recheck', ?, '${RECHECK_ACTION}', ?, ?, ?, ?)`),
      waiting: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE home_relay_id = ? AND project_id = ? AND kind = 'write' AND state IN ('queued', 'held') ORDER BY seq`),
      head: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE home_relay_id = ? AND project_id = ? AND kind = 'write' AND state IN ('queued', 'held') ORDER BY seq LIMIT 1`),
      queues: db.prepare(`SELECT home_relay_id AS home, project_id AS project, MIN(seq) AS first FROM ${PROJECT_OUTBOX_TABLE}
        WHERE kind = 'write' AND state IN ('queued', 'held') GROUP BY home_relay_id, project_id ORDER BY first`),
      // Writes and re-checks alike keep the sweep running.
      anyWaiting: db.prepare(`SELECT 1 FROM ${PROJECT_OUTBOX_TABLE} WHERE state IN ('queued', 'held') LIMIT 1`),
      stale: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE kind = 'write' AND state IN ('queued', 'held') AND queued_at < ? ORDER BY seq`),
      rechecks: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE kind = 'recheck' AND state IN ('queued', 'held') ORDER BY seq`),
      recheckOf: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE kind = 'recheck' AND home_relay_id = ? AND project_id = ?
        AND json_extract(body_json, '$.sliceId') = ? AND state IN ('queued', 'held') ORDER BY seq DESC`),
      lastRecheckOf: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE kind = 'recheck' AND home_relay_id = ? AND project_id = ?
        AND json_extract(body_json, '$.sliceId') = ? ORDER BY seq DESC LIMIT 1`),
      // A slice's drift watches still running (project-drift-watch.mjs).
      watchesOf: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE kind = 'recheck' AND state = 'applied' AND home_relay_id = ? AND project_id = ?
        AND json_extract(body_json, '$.sliceId') = ? AND json_valid(outcome_json) AND json_type(outcome_json, '$.watch') = 'object'
        AND json_type(outcome_json, '$.watch.ended') IS NULL ORDER BY seq`),
      endWatch: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET outcome_json = ? WHERE seq = ? AND state = 'applied'`),
      bySeq: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE seq = ?`),
      noteCheck: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET outcome_json = ? WHERE seq = ? AND state IN ('queued', 'held')`),
      attempt: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET attempts = attempts + 1, last_attempt_at = ? WHERE seq = ?`),
      settle: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET state = ?, outcome_json = ?, settled_at = ? WHERE seq = ? AND state IN ('queued', 'held')`),
      hold: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET state = 'held' WHERE home_relay_id = ? AND state = 'queued'`),
      unhold: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET state = 'queued' WHERE home_relay_id = ? AND state = 'held'`),
      retarget: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET home_relay_id = ? WHERE home_relay_id = ? AND project_id = ? AND state IN ('queued', 'held')`),
    };
    return sql;
  }

  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} outbox ${line}`); } catch {}
  }

  // ─── The last read of a paired relay's project ─────────────────────────────

  /** A project as its home answered it (a read_project view). */
  function remember(home, view) {
    const project = isPlainObject(view?.project) ? view.project : null;
    if (!text(home) || !PROJECT_ID_RE.test(text(project?.id))) return;
    const slices = (Array.isArray(view.milestones) ? view.milestones : [])
      .flatMap((milestone) => (Array.isArray(milestone?.slices) ? milestone.slices : []))
      .map((slice) => ({
        id: text(slice?.id),
        key: text(slice?.key),
        targetBranch: text(slice?.targetBranch) || null,
        state: text(slice?.state),
        ...(Number.isInteger(slice?.version) ? { version: slice.version } : {}),
        implemented: isPlainObject(slice?.implemented)
          ? { commit: text(slice.implemented.commit), branch: text(slice.implemented.branch), relayId: text(slice.implemented.relayId), conversationId: text(slice.implemented.conversationId) }
          : null,
      }))
      .filter((slice) => slice.id && slice.key);
    const key = `${home}\n${project.id}`;
    memory.delete(key);
    memory.set(key, { key: text(project.key), repo: isPlainObject(project.repo) ? project.repo : null, slices, at: now() });
    while (memory.size > limits.memoryMax) memory.delete(memory.keys().next().value);
  }

  function recall(home, projectId) {
    const kept = memory.get(`${home}\n${projectId}`) || null;
    return kept && now() - kept.at <= limits.memoryMs ? kept : null;
  }

  /**
   * The ids an update names on `home` while it is away: an id as given, or
   * a key of the session's own project there (`own`, its ref) as the last
   * read of that project shows it. Null when either is not known.
   */
  function resolveIds(home, own, args) {
    const ownHere = own && own.homeRelayId === home ? own : null;
    const project = text(args?.project);
    let projectId = PROJECT_ID_RE.test(project) ? project : null;
    if (!projectId) {
      const kept = ownHere ? recall(home, ownHere.projectId) : null;
      if (!kept || !keyOf(project) || keyOf(kept.key) !== keyOf(project)) return null;
      projectId = ownHere.projectId;
    }
    const slice = text(args?.slice);
    if (SLICE_ID_RE.test(slice)) {
      const known = recall(home, projectId)?.slices.find((entry) => entry.id === slice) || null;
      return { projectId, sliceId: slice, sliceKey: known?.key || null, targetBranch: known?.targetBranch || null };
    }
    if (!ownHere || ownHere.projectId !== projectId) return null;
    const found = recall(home, projectId)?.slices.find((entry) => entry.key === slice) || null;
    return found ? { projectId, sliceId: found.id, sliceKey: found.key, targetBranch: found.targetBranch || null } : null;
  }

  /** The repo a `verified` is checked against while the home is away: { repo } (null: none), or null when not known. */
  function knownRepo(home, projectId) {
    const kept = recall(home, projectId);
    return kept ? { repo: kept.repo } : null;
  }

  /**
   * The slice `sliceId` as the last read of its project showed it, as a view
   * of that one slice ({ project, milestones }: ids, keys, the state, its
   * version and its implementer), or null when not known.
   */
  function knownView(home, projectId, sliceId) {
    const kept = recall(home, projectId);
    const slice = kept?.slices.find((entry) => entry.id === text(sliceId)) || null;
    if (!slice?.state) return null;
    return { project: { id: text(projectId), key: kept.key, repo: kept.repo }, milestones: [{ slices: [{ ...slice }] }] };
  }

  // ─── The rows ──────────────────────────────────────────────────────────────

  /**
   * A queued update: `body` is { args, commitCheck, rights, sliceId,
   * sliceKey }, as it goes out again. Throws when the table is missing.
   */
  function enqueue({ home, projectId, writeId, action, body, maybeSent = false, conversationId, lineageRoot = null }) {
    stmts().insert.run(home, projectId, writeId, action, JSON.stringify(body), maybeSent ? 1 : 0, conversationId, lineageRoot, new Date(now()).toISOString());
    arm();
  }

  function waiting(home, projectId) {
    if (!available()) return [];
    return stmts().waiting.all(text(home), text(projectId));
  }

  /** The project moved: its waiting rows go to the new home, in their order. */
  function retarget(oldHome, projectId, newHome) {
    if (!available() || !text(newHome) || text(newHome) === text(oldHome)) return;
    stmts().retarget.run(text(newHome), text(oldHome), text(projectId));
  }

  /** read_project's `pendingWrites`: this relay's updates still waiting for the project. */
  function pending(home, projectId) {
    return waiting(home, projectId).map((row) => {
      const body = parse(row.body_json, {});
      return {
        writeId: row.write_id,
        action: row.action,
        ...(text(body.sliceId) ? { sliceId: body.sliceId } : {}),
        ...(text(body.args?.state) ? { state: body.args.state } : {}),
        queuedAt: row.queued_at,
        status: row.state,
        ...(row.maybe_sent ? { outcome: 'unknown' } : {}),
      };
    });
  }

  /** The replay step a waiting row reached (`keepReplayStep`), or null. */
  function replayStep(row) {
    const step = parse(row?.outcome_json, null)?.replay;
    return isPlainObject(step) ? step : null;
  }

  /** Keeps `step` (a plain object, JSON) on a row that still waits; false when it settled. */
  function keepReplayStep(row, step) {
    if (!available() || !isPlainObject(step)) return false;
    return stmts().noteCheck.run(JSON.stringify({ replay: step }), row.seq).changes > 0;
  }

  function outcomeOf(result) {
    const outcome = {};
    if (Number(result.status)) outcome.status = Number(result.status);
    if (CODE_RE.test(text(result.code))) outcome.code = text(result.code);
    if (result.duplicate) outcome.duplicate = true;
    if (Array.isArray(result.done)) outcome.done = result.done.map((step) => ({ step: text(step?.step), ...(text(step?.id) ? { id: text(step.id) } : {}) })).filter((step) => step.step);
    if (REMOTE_RELAY_SLICE_STATES.includes(text(result.details?.state))) outcome.sliceState = text(result.details.state);
    return outcome;
  }

  function settle(row, state, result) {
    const outcome = outcomeOf(result);
    const changed = stmts().settle.run(state, JSON.stringify(outcome), new Date(now()).toISOString(), row.seq).changes > 0;
    return changed ? { row, state, outcome } : null;
  }

  // ─── Telling the caller ────────────────────────────────────────────────────

  function toldRow({ row, state, outcome }) {
    const body = parse(row.body_json, {});
    const code = text(outcome.code) || null;
    const reason = state !== 'applied' && code ? outboxReason(code, outcome.sliceState ? { state: outcome.sliceState } : null) : null;
    return {
      action: row.action,
      writeId: row.write_id,
      ...(text(body.sliceId) ? { sliceId: body.sliceId } : {}),
      ...(text(body.sliceKey) ? { sliceKey: body.sliceKey } : {}),
      ...(REMOTE_RELAY_SLICE_STATES.includes(text(body.args?.state)) ? { state: body.args.state } : {}),
      outcome: state,
      ...(code ? { code } : {}),
      ...(outcome.duplicate ? { duplicate: true } : {}),
      // A refused check: as the caller was told at the call.
      ...(reason ? { reason: code === PROJECT_ERRORS.commitCheckFailed && body.hint ? `${reason}. ${body.hint}` : reason } : {}),
    };
  }

  /**
   * One drained queue's settled rows: each calling session whose rows
   * include a refused or expired one is told once, with all of its rows.
   */
  function tell(home, projectId, settled, relayName = '') {
    const byCaller = new Map();
    for (const entry of settled.filter(Boolean)) {
      const id = text(entry.row.conversation_id);
      if (!byCaller.has(id)) byCaller.set(id, []);
      byCaller.get(id).push(entry);
    }
    // A new project's queue is named by its key alone: it has no id yet.
    const byKey = projectId.startsWith(KEY_QUEUE_PREFIX) ? projectId.slice(KEY_QUEUE_PREFIX.length) : null;
    for (const [conversationId, entries] of byCaller) {
      if (!entries.some((entry) => entry.state === 'refused' || entry.state === 'expired')) continue;
      try {
        relayEvents()?.recordProjectOutbox?.({
          conversationId,
          deliveryId: `${home}:${projectId}:${entries[0].row.seq}`,
          relay: { id: home, name: text(relayName) || null },
          detail: {
            projectId: byKey === null ? projectId : null,
            projectKey: byKey ?? (recall(home, projectId)?.key || null),
            rows: entries.map(toldRow),
          },
        });
      } catch (error) {
        warn(`fate of ${shortId(projectId)} not told conv=${shortId(conversationId)}: ${text(error?.code) || 'error'}`);
      }
    }
  }

  // ─── Re-checks of a pending commit check ───────────────────────────────────
  //
  // A `recheck` row is a job of this relay, the verifier's: the commit check
  // of a `verified` the home took while its result was `pending`, run again
  // in the verifying session's checkout (the rechecker finds it from this
  // relay's database each time). Its outcome_json keeps the last check
  // ({ check }); the first definitive one (ok, missing, not_on_target) ends
  // the runs and is delivered to the home under the row's write id until
  // the home answers. A job without one after recheckKeepMs expires.

  const queueKey = (home, projectId) => `${home}\n${projectId}`;
  const iso = () => new Date(now()).toISOString();

  /** The last check a job holds ({ result, checkedAt, … }), or null. */
  function heldCheck(row) {
    const check = parse(row?.outcome_json, null)?.check;
    return isPlainObject(check) && text(check.result) ? check : null;
  }

  const isDefinitive = (check) => !!check && DEFINITIVE_RESULTS.has(check.result);

  /**
   * A new job for a slice whose `verified` the home took with a pending
   * check: `body` is { commit, repo, conversationId (the lineage root) }. A
   * live job of the same slice on the same home is replaced.
   */
  function addRecheck({ home, projectId, sliceId, writeId, body, conversationId, lineageRoot = null }) {
    const at = iso();
    db.transaction(() => {
      for (const row of stmts().recheckOf.all(home, projectId, sliceId)) {
        stmts().settle.run('refused', JSON.stringify({ ...parse(row.outcome_json, {}), replaced: true }), at, row.seq);
      }
      stmts().insertRecheck.run(home, projectId, writeId, JSON.stringify({ ...body, sliceId }), conversationId, lineageRoot, at);
    })();
    arm();
  }

  /**
   * Ends what still runs for a slice on `home`: each live job is settled
   * `refused` with `{ [reason]: true }`, each drift watch ends with `reason`.
   * `reason` is `reopened` (the owner reopened the slice) or `replaced` (a
   * newer verify took over; `watches: false` leaves the watches, which end
   * at a newer row themselves). Answers how many ended.
   */
  function endRechecks(home, projectId, sliceId, { reason = 'reopened', watches = true } = {}) {
    if (!available()) return 0;
    const why = reason === 'replaced' ? 'replaced' : 'reopened';
    const ids = [text(home), text(projectId), text(sliceId)];
    const at = iso();
    let ended = 0;
    db.transaction(() => {
      for (const row of stmts().recheckOf.all(...ids)) {
        ended += stmts().settle.run('refused', JSON.stringify({ ...parse(row.outcome_json, {}), [why]: true }), at, row.seq).changes;
      }
      if (!watches) return;
      for (const row of stmts().watchesOf.all(...ids)) {
        const outcome = parse(row.outcome_json, {});
        ended += stmts().endWatch.run(JSON.stringify({ ...outcome, watch: { ...outcome.watch, ended: why } }), row.seq).changes;
      }
    })();
    return ended;
  }

  /** The live job of a slice on `home`, or null. */
  function recheckOf(home, projectId, sliceId) {
    if (!available()) return null;
    return stmts().recheckOf.get(text(home), text(projectId), text(sliceId)) || null;
  }

  // A delivered `ok` keeps the drift watch it leaves (project-drift-watch.mjs).
  function settleRecheck(seq, state, result = {}) {
    const row = stmts().bySeq.get(seq);
    const check = heldCheck(row);
    const outcome = { ...(check ? { check } : {}), ...outcomeOf(result), ...(result.superseded ? { superseded: true } : {}), ...(isPlainObject(result.watch) ? { watch: result.watch } : {}) };
    stmts().settle.run(state, JSON.stringify(outcome), iso(), seq);
  }

  // One run of a job's check: the attempt is counted before git runs, so a
  // pass that follows never runs it again within the hour. Answers the check
  // (stored on the row), or null when there is none.
  async function runCheck(row) {
    stmts().attempt.run(iso(), row.seq);
    const ran = await rechecker.run(row);
    if (ran?.refused) {
      settleRecheck(row.seq, 'refused', { code: ran.refused });
      return null;
    }
    if (!isPlainObject(ran?.check)) return null;
    stmts().noteCheck.run(JSON.stringify({ check: ran.check }), row.seq);
    return ran.check;
  }

  const isStopped = (stopped, row) => stopped.has(row.home_relay_id) || stopped.has(queueKey(row.home_relay_id, row.project_id));

  // A job's definitive result to its home; `stopped` as the write queues use
  // it. Answers whether a request went out (a hold or a refusal here sends none).
  async function deliverRecheck(row, check, stopped) {
    // Ended while its check ran (the slice was reopened, or a newer verify came).
    if (!['queued', 'held'].includes(row?.state)) return false;
    const home = row.home_relay_id;
    if (isStopped(stopped, row)) return false;
    const result = await rechecker.deliver(row, check);
    const sent = !result?.unsent;
    if (result?.held) {
      stmts().hold.run(home);
      stopped.add(home);
      return sent;
    }
    if (row.state === 'held') stmts().unhold.run(home);
    if (result?.stop) {
      stopped.add(result.stop === 'project' ? queueKey(home, row.project_id) : home);
      return sent;
    }
    settleRecheck(row.seq, result?.applied ? 'applied' : 'refused', result || {});
    if (text(result?.movedTo) && result.movedTo !== home) retarget(home, row.project_id, result.movedTo);
    return sent;
  }

  // The jobs due in this pass, one at a time: a run when the last one is an
  // hour old, a delivery when the job holds a definitive result. At most
  // rechecksPerPass of them run git or send a request; a delivery to a home
  // stopped in this pass is skipped and does not count. The rest wait.
  async function runRechecks(stopped) {
    if (!rechecker) return;
    const nowMs = now();
    const due = [];
    for (const row of stmts().rechecks.all()) {
      const check = heldCheck(row);
      const age = nowMs - Date.parse(row.queued_at);
      if (isDefinitive(check) ? age > limits.keepMs : age > limits.recheckKeepMs) {
        settleRecheck(row.seq, 'expired', { code: REMOTE_RELAY_PROJECT_OUTBOX_CODES.recheckExpired });
        continue;
      }
      // The first run counts from the job's start: the verify just checked.
      const last = Date.parse(row.last_attempt_at || row.queued_at);
      if (isDefinitive(check) || !Number.isFinite(last) || nowMs - last >= limits.recheckEveryMs) due.push(row);
    }
    let used = 0;
    for (const row of due) {
      if (used >= limits.rechecksPerPass) break;
      const held = heldCheck(row);
      const runs = !isDefinitive(held);
      if (runs) used += 1;
      try {
        // eslint-disable-next-line no-await-in-loop -- one check at a time
        const check = runs ? await runCheck(row) : held;
        // eslint-disable-next-line no-await-in-loop -- one delivery at a time
        if (isDefinitive(check) && (await deliverRecheck(stmts().bySeq.get(row.seq), check, stopped)) && !runs) used += 1;
      } catch (error) {
        if (!runs) used += 1;
        warn(`recheck ${shortId(row.write_id)} failed: ${text(error?.code) || 'error'}`);
      }
    }
  }

  /**
   * The owner's "Check again" for the live job of a slice on `home`: null
   * when there is none or it holds a definitive result already (it only
   * delivers then). Within checkAgainMs of its last run it answers the
   * check it holds (or `pending`) and runs nothing; else it runs the check
   * now. A definitive result is delivered by the next pass, soon. A job
   * past its week answers { expired: true } and runs nothing, also before
   * the sweep has settled it.
   */
  async function checkAgain(home, projectId, sliceId) {
    if (!available() || !rechecker) return null;
    const latest = stmts().lastRecheckOf.get(text(home), text(projectId), text(sliceId));
    if (!latest) return null;
    const live = ['queued', 'held'].includes(latest.state);
    const pastWeek = live && !isDefinitive(heldCheck(latest)) && now() - Date.parse(latest.queued_at) > limits.recheckKeepMs;
    if (latest.state === 'expired' || pastWeek) return { expired: true };
    const row = live ? latest : null;
    if (!row || isDefinitive(heldCheck(row))) return null;
    const last = Date.parse(row.last_attempt_at || '');
    if (Number.isFinite(last) && now() - last < limits.checkAgainMs) {
      return { check: heldCheck(row) || { result: 'pending', checkedAt: null }, ran: false };
    }
    const check = await runCheck(row);
    if (!['queued', 'held'].includes(stmts().bySeq.get(row.seq)?.state)) return null;
    if (isDefinitive(check)) kick();
    return { check: check || { result: 'pending', checkedAt: null }, ran: true };
  }

  // ─── The sweep ─────────────────────────────────────────────────────────────

  // The rows past their time, settled now, by queue: told with what the same
  // pass replays of that queue.
  function expireStale() {
    const cutoff = new Date(now() - limits.keepMs).toISOString();
    const byQueue = new Map();
    for (const row of stmts().stale.all(cutoff)) {
      const settled = settle(row, 'expired', { code: REMOTE_RELAY_PROJECT_OUTBOX_CODES.expired });
      if (!settled) continue;
      const key = queueKey(row.home_relay_id, row.project_id);
      if (!byQueue.has(key)) byQueue.set(key, []);
      byQueue.get(key).push(settled);
    }
    return byQueue;
  }

  // One queue, head first, until it is empty or stops: 'home' (the home did
  // not answer, slows down, answered a 5xx, or is not paired), 'project'
  // (moving), or null. `expired`: the rows of it this pass gave up.
  async function runQueue(home, projectId, expired = []) {
    const settled = [...expired];
    let stop = null;
    let movedTo = null;
    try {
      for (;;) {
        const row = stmts().head.get(home, projectId);
        if (!row) break;
        stmts().attempt.run(new Date(now()).toISOString(), row.seq);
        let result;
        try {
          // eslint-disable-next-line no-await-in-loop -- one request at a time per home
          result = await (isLocal(home) ? local.replay(row) : replayer.replay(row));
        } catch (error) {
          warn(`replay ${shortId(row.write_id)} failed: ${text(error?.code) || 'error'}`);
          result = { stop: 'home' };
        }
        if (result?.held) {
          stmts().hold.run(home);
          stop = 'home';
          break;
        }
        if (row.state === 'held') stmts().unhold.run(home);
        if (result?.stop) {
          stop = result.stop;
          break;
        }
        settled.push(settle(row, result.applied ? 'applied' : 'refused', result));
        if (text(result.movedTo) && result.movedTo !== home) {
          retarget(home, projectId, result.movedTo);
          movedTo = result.movedTo;
          break;
        }
      }
    } finally {
      // One event per queue and pass, also when the queue failed midway: what
      // settled so far is told now, and the rest in the pass that settles it.
      tell(home, projectId, settled, replayer?.relayName?.(home));
    }
    return { stop, movedTo };
  }

  async function runHome(home, projects, stopped, expired) {
    for (const projectId of projects) {
      const key = queueKey(home, projectId);
      const given = expired.get(key) || [];
      // Told with the queue, also when it fails: the pass's end tells only the rest.
      expired.delete(key);
      // eslint-disable-next-line no-await-in-loop -- one request at a time per home
      const { stop, movedTo } = await runQueue(home, projectId, given);
      if (movedTo) again = true;
      if (stop === 'project') stopped.add(key);
      if (stop === 'home') {
        stopped.add(home);
        return;
      }
    }
  }

  async function runPass() {
    const stopped = new Set();
    if (!available() || (!replayer && !rechecker)) return { stopped };
    let expired = new Map();
    try {
      if (!replayer) {
        await runRechecks(stopped);
        return { stopped };
      }
      expired = expireStale();
      const homes = new Map();
      for (const queue of stmts().queues.all()) {
        if (!homes.has(queue.home)) homes.set(queue.home, []);
        homes.get(queue.home).push(queue.project);
      }
      // All homes end before the rest is told, a home that failed too.
      const ends = await Promise.allSettled([...homes].map(([home, projects]) => runHome(home, projects, stopped, expired)));
      for (const end of ends) {
        if (end.status === 'rejected') warn(`pass failed: ${text(end.reason?.code) || text(end.reason?.name) || 'error'}`);
      }
      // The re-check jobs after the writes, in the same pass: a pass never
      // overlaps another (pass()), so a slow check holds the next sweep back.
      await runRechecks(stopped);
    } catch (error) {
      warn(`pass failed: ${text(error?.code) || text(error?.name) || 'error'}`);
    }
    // The queues this pass did not run (all given up, or their home stopped).
    for (const [key, settled] of expired) {
      const [home, projectId] = key.split('\n');
      tell(home, projectId, settled, replayer?.relayName?.(home));
    }
    return { stopped };
  }

  // The open moves' sweep, also when it throws before its first await.
  function sweepMoves() {
    if (!sweeping && moverOpen()) {
      sweeping = Promise.resolve()
        .then(() => mover.sweep())
        .catch((error) => warn(`move sweep failed: ${text(error?.code) || text(error?.name) || 'error'}`))
        .finally(() => { sweeping = null; });
    }
    return sweeping;
  }

  /**
   * One pass: the writes and re-checks, then the move sweep. A call while
   * the writes run gets that pass, and another follows it. `rows` on the
   * answer settles once the writes and re-checks did, before the sweep.
   */
  function pass() {
    if (running) {
      again = true;
      return current;
    }
    running = runPass().finally(() => {
      running = null;
      if (again) {
        again = false;
        kick();
      }
    });
    current = running.then(async (result) => {
      await sweepMoves();
      return result;
    }).finally(arm);
    current.rows = running;
    return current;
  }

  function hasWaiting() {
    try {
      return (available() && !!stmts().anyWaiting.get()) || moverOpen();
    } catch {
      return moverOpen();
    }
  }

  // The timer runs only while rows wait or a move is open.
  function arm() {
    if (!started || timer || !hasWaiting()) return;
    timer = setTimer(() => {
      timer = null;
      void pass();
    }, limits.passMs);
  }

  /** A pass soon: a call reached `home` (one timer, however many kicks). */
  function kick() {
    if (!started || kickTimer || !hasWaiting()) return;
    kickTimer = setTimer(() => {
      kickTimer = null;
      void pass();
    }, 0);
  }

  /**
   * A new update for a project whose queue is not empty: the queue runs
   * first. True when it emptied within `waitMs`; false otherwise (the
   * update then waits behind it, or is refused).
   */
  async function drain(home, projectId, waitMs = limits.drainWaitMs) {
    if (!waiting(home, projectId).length) return true;
    if (!replayer) return false;
    const until = now() + waitMs;
    for (let round = 0; round < 3; round += 1) {
      const left = until - now();
      if (left <= 0) return false;
      let expired = null;
      // The rows only: a move-status a hanging peer holds up is not waited for.
      const result = await Promise.race([
        pass().rows,
        new Promise((resolve) => { expired = setTimer(() => resolve(null), left); }),
      ]);
      if (expired) clearTimer(expired);
      if (!result) return false;
      if (!waiting(home, projectId).length) return true;
      if (result.stopped.has(home) || result.stopped.has(`${home}\n${projectId}`)) return false;
    }
    return !waiting(home, projectId).length;
  }

  function start() {
    if (started) return;
    started = true;
    kick();
    arm();
  }

  function stop() {
    started = false;
    if (timer) clearTimer(timer);
    if (kickTimer) clearTimer(kickTimer);
    timer = null;
    kickTimer = null;
  }

  return {
    available,
    remember,
    resolveIds,
    knownRepo,
    knownView,
    enqueue,
    waiting: (home, projectId) => waiting(home, projectId).length,
    pending,
    retarget,
    replayStep,
    keepReplayStep,
    setReplayer(next) {
      replayer = next && typeof next.replay === 'function' ? next : null;
    },
    /** `home()` names this relay; `replay(row)` answers as a replay does, for rows queued under it. */
    setLocal(next) {
      local = next && typeof next.replay === 'function' && typeof next.home === 'function' ? next : null;
    },
    addRecheck,
    endRechecks,
    recheckOf,
    heldCheck,
    checkAgain,
    /** `run(row)` → { check } | { refused: code }; `deliver(row, check)` → as a replay answers. */
    setRechecker(next) {
      rechecker = next && typeof next.run === 'function' && typeof next.deliver === 'function' ? next : null;
    },
    /** `open()` → a move is open; `sweep()` resolves the due ones. */
    setMover(next) {
      mover = next && typeof next.open === 'function' && typeof next.sweep === 'function' ? next : null;
      kick();
    },
    pass,
    drain,
    kick,
    start,
    stop,
  };
}
