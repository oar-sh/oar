'use strict';

// The drift watch: on the relay of the session that verified, a commit whose
// check answered `ok` is checked again about daily for 30 days, to see
// whether it is still on the slice's target branch (its own, else the
// project's: project-slice-target.mjs).
//
// A watch is a settled `recheck` row of the tracker outbox
// (project-outbox.mjs) whose outcome carries { watch: { until, lastRunAt } }:
// an `ok` verify leaves one (watchVerified), and so does a re-check that
// delivered `ok` (watchOf, through project-recheck.mjs). The outbox's own
// pass never reads settled rows; this runner does, on its own timer, a few
// watches per run. Each run reads the verifying session's checkout as it was
// last fetched and never fetches (project-commit-check.mjs `refProof`): a
// missing checkout, remote-tracking ref or commit object proves nothing and
// is recorded as `unknown`. Only `not_on_target` (or `missing`) is sent to
// the project's relay, under the row's write id with `:drift`, where it is
// kept beside the check as the slice's drift (project-service.mjs
// applyCommitRecheck); the slice stays verified.
//
// A watch ends when that relay answers `superseded` (the slice was reopened,
// or its commit or check changed), when a newer re-check or watch of the
// same slice exists (a new verify), when the project's repo changed as last
// read, when its project is gone here, after a drift was delivered, and
// after 30 days.

import { PROJECT_OUTBOX_TABLE } from '../migrations/0046-project-outbox.mjs';
import { DRIFT_WRITE_SUFFIX, ProjectError } from './project-service.mjs';
import { RECHECK_ACTION } from './project-outbox.mjs';
import { shortId } from './remote-relay-replies.mjs';

const HOUR_MS = 60 * 60 * 1000;
export const DRIFT_WATCH_KEEP_MS = 30 * 24 * HOUR_MS;
export const DRIFT_WATCH_EVERY_MS = 24 * HOUR_MS;
export const DRIFT_WATCH_FIRST_MS = 5 * 60 * 1000;
export const DRIFT_WATCH_TICK_MS = HOUR_MS;
export const DRIFT_WATCH_PER_TICK = 3;
export { DRIFT_WRITE_SUFFIX };
const DRIFTED = new Set(['missing', 'not_on_target']);
const LOG_PREFIX = '[remote-relays]';
const PROJECT_ID_RE = /^prj_[A-Za-z0-9_-]{1,190}$/;
const SLICE_ID_RE = /^slc_[A-Za-z0-9_-]{1,190}$/;
const GONE = new Set(['PROJECT_NOT_FOUND', 'PROJECT_DELETED', 'PROJECT_MOVED']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parse(value) {
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const sameRepo = (left, right) => text(left?.url) === text(right?.url) && text(left?.branch) === text(right?.branch);

/**
 * `parts` from createProjectParts (database, service, verifier,
 * selfRelayId); `outbox` the tracker outbox (or null: no watches);
 * `deliver(row, check)` the re-check's delivery (project-recheck.mjs).
 */
export function createProjectDriftWatch({
  parts,
  outbox = null,
  deliver = async () => ({ stop: 'home' }),
  now = () => Date.now(),
  logger = console,
  firstMs = DRIFT_WATCH_FIRST_MS,
  tickMs = DRIFT_WATCH_TICK_MS,
  everyMs = DRIFT_WATCH_EVERY_MS,
  keepMs = DRIFT_WATCH_KEEP_MS,
  perTick = DRIFT_WATCH_PER_TICK,
  setTimer = (fn, delay) => setTimeout(fn, delay),
  clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  let sql = null;
  let timer = null;
  let stopped = true;
  let running = null;

  function warn(line) {
    try { logger?.warn?.(`${LOG_PREFIX} drift watch ${line}`); } catch {}
  }

  const available = () => !!outbox?.available?.() && !!parts?.database?.();

  function stmts() {
    const db = parts.database();
    sql ??= {
      insert: db.prepare(`INSERT INTO ${PROJECT_OUTBOX_TABLE}
        (home_relay_id, project_id, kind, write_id, action, body_json, conversation_id, lineage_root, queued_at, state, outcome_json, settled_at)
        VALUES (?, ?, 'recheck', ?, '${RECHECK_ACTION}', ?, ?, ?, ?, 'applied', ?, ?)`),
      watches: db.prepare(`SELECT * FROM ${PROJECT_OUTBOX_TABLE} WHERE kind = 'recheck' AND state = 'applied'
        AND json_valid(outcome_json) AND json_type(outcome_json, '$.watch') = 'object'
        AND json_type(outcome_json, '$.watch.ended') IS NULL ORDER BY seq`),
      newer: db.prepare(`SELECT 1 FROM ${PROJECT_OUTBOX_TABLE} WHERE kind = 'recheck' AND home_relay_id = ? AND project_id = ?
        AND json_extract(body_json, '$.sliceId') = ? AND seq > ? LIMIT 1`),
      note: db.prepare(`UPDATE ${PROJECT_OUTBOX_TABLE} SET outcome_json = ? WHERE seq = ? AND state = 'applied'`),
    };
    return sql;
  }

  /** The watch a delivered `ok` leaves on its row's outcome: { until, lastRunAt }. */
  function watchOf(check) {
    if (check?.result !== 'ok') return null;
    const at = now();
    return { until: new Date(at + keepMs).toISOString(), lastRunAt: text(check.checkedAt) || new Date(at).toISOString() };
  }

  /**
   * A `verified` the home took (applied, or waiting on the owner) with this
   * relay's `ok` check: a watch row, settled from the start. Same inputs as
   * project-recheck.mjs noteVerified, plus the new row's `writeId`.
   */
  function watchVerified({ home, projectId, sliceId, commitCheck, repo, targetBranch = null, conversationId, root, writeId, answer } = {}) {
    if (!available() || commitCheck?.result !== 'ok') return false;
    const step = (Array.isArray(answer?.done) ? answer.done : []).find((item) => item?.step === 'state') || answer;
    if (!(step?.state === 'verified' || step?.status === 'awaiting_owner')) return false;
    if (!text(home) || !PROJECT_ID_RE.test(text(projectId)) || !SLICE_ID_RE.test(text(sliceId)) || !isPlainObject(repo) || !text(writeId)) return false;
    const at = new Date(now()).toISOString();
    const check = {
      result: 'ok',
      checkedAt: text(commitCheck.checkedAt) || at,
      ...(text(commitCheck.remote) ? { remote: commitCheck.remote } : {}),
      ...(text(commitCheck.ref) ? { ref: commitCheck.ref } : {}),
    };
    const body = { commit: text(commitCheck.commit).toLowerCase(), repo, ...(text(targetBranch) ? { targetBranch: text(targetBranch) } : {}), conversationId: text(root) || text(conversationId), sliceId: text(sliceId) };
    stmts().insert.run(text(home), text(projectId), text(writeId), JSON.stringify(body), text(conversationId), text(root) || null, at,
      JSON.stringify({ check, watch: watchOf(check) }), at);
    return true;
  }

  function save(row, outcome, watch) {
    stmts().note.run(JSON.stringify({ ...outcome, watch }), row.seq);
  }

  // Why a watch ends before it runs, or '' while it goes on.
  function endReason(row, body, watch, nowMs) {
    if (!(Date.parse(watch.until) > nowMs)) return 'expired';
    if (stmts().newer.get(row.home_relay_id, row.project_id, text(body.sliceId), row.seq)) return 'replaced';
    if (row.home_relay_id === parts.selfRelayId()) {
      let view;
      try {
        view = parts.service().readProject(row.project_id, { historyLimit: 0 });
      } catch (error) {
        if (error instanceof ProjectError && GONE.has(error.code)) return 'gone';
        throw error;
      }
      if (!sameRepo(view.project.repo, body.repo)) return 'repo';
      const slice = (view.milestones || []).flatMap((milestone) => milestone.slices || []).find((item) => item.id === body.sliceId);
      if (!slice) return 'gone';
      // The slice's own target branch changed since: the watch checks another branch now.
      if (text(slice.targetBranch) !== text(body.targetBranch)) return 'repo';
      const waiting = slice.state === 'implemented' && slice.awaitingOwner === true;
      if (slice.state !== 'verified' && !waiting) return 'reopened';
      if (slice.state === 'verified' && text(slice.verified?.check?.commit).toLowerCase() !== text(body.commit)) return 'replaced';
      return '';
    }
    const known = outbox.knownRepo?.(row.home_relay_id, row.project_id);
    if (known && !sameRepo(known.repo, body.repo)) return 'repo';
    return '';
  }

  // The drift to the project's relay; answers the watch as it stands after.
  async function send(row, check, watch) {
    const result = await deliver({ ...row, write_id: `${row.write_id}${DRIFT_WRITE_SUFFIX}` }, check);
    if (result?.held || result?.stop) return { ...watch, drift: check };
    const { drift: _sent, ...rest } = watch;
    if (result?.superseded) return { ...rest, ended: 'superseded' };
    if (result?.applied) return { ...rest, ended: 'drift' };
    return { ...rest, ended: 'refused' };
  }

  async function runOne(row) {
    const outcome = parse(row.outcome_json);
    const body = parse(row.body_json);
    let watch = { ...outcome.watch };
    const at = now();
    const reason = endReason(row, body, watch, at);
    if (reason) {
      save(row, outcome, { ...watch, ended: reason });
      return;
    }
    if (isPlainObject(watch.drift)) {
      save(row, outcome, await send(row, watch.drift, watch));
      return;
    }
    let check = null;
    try {
      check = await parts.verifier().checkForVerify({ conversationId: text(body.conversationId), repo: body.repo, targetBranch: text(body.targetBranch) || null, commit: text(body.commit), refProof: true });
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      check = null;
    }
    watch = { ...watch, lastRunAt: new Date(at).toISOString(), last: DRIFTED.has(check?.result) || check?.result === 'ok' ? check.result : 'unknown' };
    if (!DRIFTED.has(check?.result)) {
      save(row, outcome, watch);
      return;
    }
    const sent = {
      result: check.result,
      checkedAt: text(check.checkedAt) || new Date(at).toISOString(),
      ...(text(check.remote) ? { remote: check.remote } : {}),
      ...(text(check.ref) ? { ref: check.ref } : {}),
    };
    // Kept before it goes out: a send that fails is tried again next run.
    save(row, outcome, { ...watch, drift: sent });
    save(row, outcome, await send(row, sent, watch));
  }

  /** One run: the watches that ended are closed, and up to `perTick` due ones run. */
  async function tick() {
    if (!available()) return 0;
    const nowMs = now();
    let used = 0;
    for (const row of stmts().watches.all()) {
      if (used >= perTick) break;
      const watch = parse(row.outcome_json).watch;
      const last = Date.parse(text(watch.lastRunAt) || row.settled_at || row.queued_at);
      const due = isPlainObject(watch.drift) || !(Date.parse(watch.until) > nowMs) || !Number.isFinite(last) || nowMs - last >= everyMs;
      if (!due) continue;
      used += 1;
      try {
        // eslint-disable-next-line no-await-in-loop -- one check at a time
        await runOne(row);
      } catch (error) {
        warn(`${shortId(row.write_id)} failed: ${text(error?.code) || 'error'}`);
      }
    }
    return used;
  }

  function schedule(delay) {
    if (stopped) return;
    timer = setTimer(async () => {
      timer = null;
      running = tick().catch(() => 0);
      await running;
      running = null;
      schedule(tickMs);
    }, delay);
    timer?.unref?.();
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    schedule(firstMs);
  }

  function stop() {
    stopped = true;
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  return { watchOf, watchVerified, tick, start, stop, idle: () => running || Promise.resolve(0) };
}
