'use strict';

// What a project's `verified` needs from the verifying session's own relay:
// the session's line of ancestors, and the commit check in its checkout.
//
// verifierContext(conversationId) answers { conversationId (the lineage
// root), lineage, lineageUnknown } for the actor of the call. The lineage is
// the root itself, then the session that created it, then that one's creator,
// at most LINEAGE_MAX entries. A creator on this relay is walked here; a
// creator on another relay adds its own entry and the lineage its relay
// recorded in `origin_json.lineage`. An entry of that line that names this
// relay is not taken on the other relay's word: it is walked here, from this
// relay's own rows. A session this relay's pipeline engine made (its bound
// local origin names PIPELINE_ENGINE_CREATOR) goes on at the sessions that
// started its runs (`trigger_json.actor`), and ends like a person's own
// session when no run names one. When the line is missing or malformed, or the origin was
// not bound (`verified: false`), or the line is longer than LINEAGE_MAX, or a
// walk loops, or an entry of this relay is not found here, the lineage is
// unknown and the service refuses the call. lineGap(conversationId) names the
// row whose bound origin carries no line at all (a session created before
// lines were recorded): project-lineage.mjs asks its creating relay for it.
//
// checkForVerify({conversationId, repo, targetBranch?, commit}) runs the commit check of
// project-commit-check.mjs in the session's checkout: the workspace of the
// session's latest compaction, read from this relay's database, never from
// the call. That path stays inside this module; the answer has no path in it
// (refusalHint gives a failed check's words, with it, to this relay's caller).
// A cloud session and a session without a workspace answer `pending` with the
// reason `no_checkout` without running git.

import {
  COMMIT_CHECK_LIMIT,
  CommitCheckInputError,
  commitCheckEvidence,
  commitCheckRefusalHint,
  createCommitChecker,
} from './project-commit-check.mjs';
import { LINEAGE_MAX, PROJECT_ERRORS, ProjectError, readLineage } from './project-service.mjs';
import { PIPELINE_ENGINE_CREATOR } from './project-slice-rules.mjs';
import { sliceCheckRepo } from './project-slice-target.mjs';

// The longest compaction chain a walk follows before it gives up.
const CHAIN_MAX = 256;
const NO_CHECKOUT_PROVIDERS = new Set(['claude-cloud']);

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseOrigin(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const sameEntry = (a, b) => a.relayId === b.relayId && a.conversationId === b.conversationId;

export function createProjectVerifier({
  db,
  selfRelayId,
  checker = createCommitChecker(),
  now = () => Date.now(),
} = {}) {
  const self = text(selfRelayId);
  if (!self) throw new Error('createProjectVerifier needs selfRelayId');
  // A failed check's words for its refusal (refusalHint), by its answer:
  // they name this relay's checkout, so they stay here, never in the answer.
  const hints = new WeakMap();

  const conversationStmt = db.prepare(`
    SELECT id, compacted_from, compacted_into, origin_json,
      runtime_workspace_root_path, configured_workspace_root_path
    FROM conversations WHERE id = ?`);
  let providerStmt;
  function providerOf(conversationId) {
    try {
      providerStmt ??= db.prepare('SELECT provider_type FROM runtime_sessions WHERE conversation_id = ?');
      return text(providerStmt.get(conversationId)?.provider_type).toLowerCase() || 'github';
    } catch {
      return 'github';
    }
  }

  const conversation = (id) => (id ? conversationStmt.get(id) || null : null);

  // Follows `compacted_from` (toward the root) or `compacted_into` (toward the
  // latest). Answers { row, loop, dangling }; row is null when `id` is
  // unknown. `dangling` is set when the chain names a row that is gone: the
  // last row found is then not the true end of the chain.
  function follow(id, column) {
    let row = conversation(id);
    const seen = new Set();
    while (row) {
      seen.add(row.id);
      const nextId = text(row[column]);
      if (!nextId) return { row, loop: false, dangling: false };
      if (seen.has(nextId) || seen.size >= CHAIN_MAX) return { row, loop: true, dangling: false };
      const next = conversation(nextId);
      if (!next) return { row, loop: false, dangling: true };
      row = next;
    }
    return { row: null, loop: false, dangling: false };
  }

  // A root whose predecessor row is gone cannot show its line: the gone row
  // may be the one that implemented.
  const brokenChain = (walk) => !walk.row || walk.loop || walk.dangling;
  // Why a broken chain stops a walk: it loops, or a row of it is not here.
  const chainStop = (walk) => (walk.loop ? 'loop' : 'missing');

  // Ends a walk unknown, keeping the first reason it stopped for: 'overflow'
  // (an entry past LINEAGE_MAX), 'missing' (a row of this relay not found),
  // 'loop', 'no_line' (a bound origin from another relay without a line) or
  // 'unread' (an origin that cannot be read or followed, or was not bound).
  function stop(walk, reason) {
    if (!walk.unknown) walk.stop = reason;
    walk.unknown = true;
  }

  // A session's line, walked from this relay's rows. `walk.gap`: the first
  // row whose bound origin from another relay carries no line (a session
  // created before lines were recorded), for project-lineage.mjs to ask its
  // creating relay about.
  function walkLine(conversationId) {
    const start = text(conversationId);
    const first = follow(start, 'compacted_from');
    const rootId = first.row?.id || start;
    const walk = { rootId, lineage: [], unknown: false, stop: null, gap: null, walked: new Set() };
    if (brokenChain(first)) stop(walk, chainStop(first));
    if (rootId) add(walk, { relayId: self, conversationId: rootId });
    if (first.row) {
      walk.walked.add(first.row.id);
      walkFrom(first.row, walk);
    }
    return walk;
  }

  function add(walk, entry) {
    if (walk.lineage.some((item) => sameEntry(item, entry))) return;
    if (walk.lineage.length >= LINEAGE_MAX) {
      stop(walk, 'overflow');
      return;
    }
    walk.lineage.push(Object.freeze({ relayId: entry.relayId, conversationId: entry.conversationId }));
  }

  // The line from `row` (already walked and added) toward the person.
  function walkFrom(start, walk) {
    let row = start;
    while (row && !walk.unknown) {
      // Only a row without an origin (a person's own session), or one this
      // relay's pipeline engine made (below), ends the line; one that cannot
      // be read is not known to have none.
      if (!text(row.origin_json)) return;
      const origin = parseOrigin(row.origin_json);
      if (!origin) {
        stop(walk, 'unread');
        return;
      }
      // An origin no key or loopback bound names a creator nobody checked.
      if (origin.verified === false) {
        stop(walk, 'unread');
        return;
      }
      const creatorId = text(origin.conversationId);
      const creatorRelay = text(origin.relayId);
      // An origin that names no creator session cannot be followed.
      if (!creatorId) {
        stop(walk, 'unread');
        return;
      }
      // A session this relay's pipeline engine made (a step session): the
      // engine is no conversation, so the line goes on at the sessions that
      // started the session's runs (walkStarters) and ends there, or here
      // when no run names one (a timer, an event, a start by hand). Only the
      // loopback stores `local`, and only the engine names this creator; no
      // conversation may take its id, and one that has it anyway is walked
      // as any creator. A step session's siblings are not in its line.
      if (origin.local === true && creatorId === PIPELINE_ENGINE_CREATOR && !conversation(creatorId)) {
        walkStarters(row, walk);
        return;
      }
      if (origin.local === true || creatorRelay === self) {
        const creator = follow(creatorId, 'compacted_from');
        if (brokenChain(creator) || walk.walked.has(creator.row.id)) {
          stop(walk, brokenChain(creator) ? chainStop(creator) : 'loop');
          return;
        }
        walk.walked.add(creator.row.id);
        add(walk, { relayId: self, conversationId: creator.row.id });
        row = creator.row;
        continue;
      }
      if (!creatorRelay) {
        stop(walk, 'unread');
        return;
      }
      add(walk, { relayId: creatorRelay, conversationId: creatorId });
      const remote = origin.lineage == null ? null : readLineage(origin.lineage);
      if (!remote) {
        stop(walk, origin.lineage == null ? 'no_line' : 'unread');
        if (origin.lineage == null && origin.verified === true && text(origin.entryId) && !walk.gap) {
          walk.gap = { conversationId: row.id, origin };
        }
        return;
      }
      for (const entry of remote) {
        if (walk.unknown) return;
        if (entry.relayId !== self) {
          add(walk, entry);
          continue;
        }
        // Another relay's word about a session of this relay is not taken:
        // this relay walks it from its own rows. One it cannot find, or the
        // walked session itself named as its own ancestor (a loop), leaves
        // the line unknown. One walked already (a line that crossed between
        // the relays more than once names it again) added its line then.
        const own = follow(entry.conversationId, 'compacted_from');
        if (brokenChain(own) || own.row.id === walk.rootId) {
          stop(walk, brokenChain(own) ? chainStop(own) : 'loop');
          return;
        }
        if (walk.walked.has(own.row.id)) continue;
        walk.walked.add(own.row.id);
        add(walk, { relayId: self, conversationId: own.row.id });
        walkFrom(own.row, walk);
      }
      return;
    }
  }

  // The sessions that started the runs a session of the engine serves now
  // (for a run another run called, the caller's too): each run's
  // `trigger_json.actor`. A kept session serves many runs; only the current
  // ones count, so its line does not grow with every run it ever served. The
  // current runs: every run not ended (queued, running, holding) it has a
  // step in, all of them, since runs of one pipeline overlap and a step that
  // is held or failed keeps its run open while another run's step works in
  // the session; else the run of its latest step, else of its latest
  // executor row. Whether it may verify a slice it implemented in an
  // earlier run is the implementer's check (project-service.mjs), not this
  // line's. [] on a relay without pipeline tables; null when a run it names
  // cannot be read.
  let starterStmts = null;
  function startersOf(rootId) {
    try {
      starterStmts ??= {
        open: db.prepare(`SELECT DISTINCT s.run_id FROM pipeline_steps s JOIN pipeline_runs r ON r.id = s.run_id
          WHERE s.conversation_id = ? AND r.state IN ('queued', 'running', 'holding')`),
        step: db.prepare(`SELECT run_id FROM pipeline_steps WHERE conversation_id = ?
          ORDER BY COALESCE(started_at, created_at) DESC, rowid DESC LIMIT 1`),
        session: db.prepare(`SELECT run_id FROM pipeline_sessions WHERE conversation_id = ? AND run_id <> ''
          ORDER BY created_at DESC, rowid DESC LIMIT 1`),
        run: db.prepare('SELECT trigger_json, parent_run_id FROM pipeline_runs WHERE id = ?'),
      };
    } catch {
      return [];
    }
    // The session's rows from its root on: a step may name a later one, and
    // the latest row's step is the current one.
    const ids = [];
    for (let row = conversation(rootId); row && !ids.includes(row.id) && ids.length < CHAIN_MAX; row = conversation(text(row.compacted_into))) ids.push(row.id);
    const starters = [];
    try {
      const open = ids.flatMap((id) => starterStmts.open.all(id).map((item) => text(item.run_id))).filter(Boolean);
      const latest = (stmt) => [...ids].reverse().map((id) => text(stmt.get(id)?.run_id)).find(Boolean);
      const queue = open.length ? open : [latest(starterStmts.step) || latest(starterStmts.session)].filter(Boolean);
      const seen = new Set();
      while (queue.length) {
        const runId = queue.shift();
        if (seen.has(runId)) continue;
        seen.add(runId);
        const run = starterStmts.run.get(runId);
        const trigger = run && (text(run.trigger_json) ? parseOrigin(run.trigger_json) : {});
        if (!trigger) return null;
        const actor = trigger.actor && typeof trigger.actor === 'object' ? trigger.actor : null;
        if (text(actor?.conversationId)) starters.push({ relayId: text(actor.relayId), conversationId: text(actor.conversationId) });
        if (text(run.parent_run_id)) queue.push(text(run.parent_run_id));
      }
    } catch {
      return null;
    }
    return starters;
  }

  // The line of an engine's session goes on at its runs' starters: a session
  // that implemented a slice and starts a run is in the line of the run's
  // check step. A starter on another relay is recorded without its line, so
  // the line is then unknown.
  function walkStarters(row, walk) {
    const starters = startersOf(row.id);
    if (!starters) {
      stop(walk, 'unread');
      return;
    }
    for (const starter of starters) {
      if (walk.unknown) return;
      if (starter.relayId && starter.relayId !== self) {
        add(walk, starter);
        stop(walk, 'no_line');
        return;
      }
      const own = follow(starter.conversationId, 'compacted_from');
      if (brokenChain(own)) {
        stop(walk, chainStop(own));
        return;
      }
      if (walk.walked.has(own.row.id)) continue;
      walk.walked.add(own.row.id);
      add(walk, { relayId: self, conversationId: own.row.id });
      walkFrom(own.row, walk);
    }
  }

  /** The actor fields of a session of this relay: its root and its line. */
  function verifierContext(conversationId) {
    const walk = walkLine(conversationId);
    return Object.freeze({ conversationId: walk.rootId, lineage: Object.freeze(walk.lineage), lineageUnknown: walk.unknown });
  }

  /**
   * Why a session's line is unknown only for want of a line another relay
   * holds: `{ conversationId, origin }` of the first row whose bound origin
   * carries none (null when the line is known, or unknown for another reason).
   */
  function lineGap(conversationId) {
    const walk = walkLine(conversationId);
    if (!walk.unknown || !walk.gap) return null;
    return walk.gap;
  }

  /**
   * Why a session's walk stopped unknown: 'overflow', 'missing', 'loop',
   * 'no_line' or 'unread' (see stop), the first reason met; null when the
   * line is known.
   */
  function lineStop(conversationId) {
    const walk = walkLine(conversationId);
    return walk.unknown ? walk.stop : null;
  }

  // The answer of a check as the service stores it: no detail of git's.
  function answerOf(check, commit) {
    const out = {
      result: check.result,
      ...(check.result === 'pending' && check.reason ? { reason: check.reason } : {}),
      ...(typeof check.remote === 'string' && check.remote ? { remote: check.remote } : {}),
      ...(typeof check.ref === 'string' && check.ref ? { ref: check.ref } : {}),
      commit,
      checkedAt: typeof check.checkedAt === 'string' ? check.checkedAt : new Date(now()).toISOString(),
      relayId: self,
    };
    return { ...out, evidence: commitCheckEvidence(out), limit: COMMIT_CHECK_LIMIT };
  }

  /**
   * The commit check of a `verified` call by `conversationId`, or null on a
   * project without a repo. Throws PROJECT_INVALID for a commit or repo the
   * check cannot use. `refProof`: the drift watch's stricter `missing`
   * (project-commit-check.mjs).
   */
  async function checkForVerify({ conversationId, repo, targetBranch = null, commit, signal, refProof = false } = {}) {
    if (!repo) return null;
    const hex = text(commit).toLowerCase();
    const cwd = checkoutOf(conversationId);
    if (!cwd) return answerOf({ result: 'pending', reason: 'no_checkout' }, hex);
    let check;
    try {
      // The slice's own target branch when it names one, else the project's (project-slice-target.mjs).
      check = await checker.checkCommit({ cwd, repo: sliceCheckRepo(repo, { targetBranch }), commit: hex, signal, ...(refProof === true ? { refProof: true } : {}) });
    } catch (error) {
      if (!(error instanceof CommitCheckInputError)) throw error;
      if (error.code === 'invalid_commit' || error.code === 'not_a_commit') {
        throw new ProjectError(PROJECT_ERRORS.invalid, 'pass the full commit id', { field: 'commit' });
      }
      throw new ProjectError(PROJECT_ERRORS.invalid, 'the project\'s repo cannot be checked: its url or branch is not usable', { field: 'repo' });
    }
    const answer = answerOf(check, hex);
    const hint = commitCheckRefusalHint({ checkout: cwd, check });
    if (hint) hints.set(answer, hint);
    return answer;
  }

  /**
   * The words a PROJECT_COMMIT_CHECK_FAILED refusal adds for the calling
   * agent when `answer` (from checkForVerify, the same object) answered
   * missing or not_on_target: the checkout it read on this relay, its
   * ref's tip and age, and the fetch to run. '' for any other answer.
   */
  function refusalHint(answer) {
    return (answer && typeof answer === 'object' && hints.get(answer)) || '';
  }

  /**
   * The checkout of `conversationId`'s latest session, or '' (none, or a
   * session whose checkout is not on this machine).
   */
  function checkoutOf(conversationId) {
    const latest = follow(text(conversationId), 'compacted_into').row;
    const cwd = latest ? text(latest.runtime_workspace_root_path) || text(latest.configured_workspace_root_path) : '';
    return !latest || !cwd || NO_CHECKOUT_PROVIDERS.has(providerOf(latest.id)) ? '' : cwd;
  }

  /** The origin and current branch of a checkout, by the checker's read-only git (project-commit-check.mjs). */
  async function readRepoLine(cwd, options) {
    if (typeof checker?.readRepoLine !== 'function') return { reason: 'git_unavailable' };
    return checker.readRepoLine(cwd, options);
  }

  return { verifierContext, lineGap, lineStop, checkForVerify, refusalHint, checkoutOf, readRepoLine };
}
