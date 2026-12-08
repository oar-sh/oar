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
// relay's own rows. When the line is missing or malformed, or the origin was
// not bound (`verified: false`), or the line is longer than LINEAGE_MAX, or a
// walk loops, or an entry of this relay is not found here, the lineage is
// unknown and the service refuses the call. lineGap(conversationId) names the
// row whose bound origin carries no line at all (a session created before
// lines were recorded): project-lineage.mjs asks its creating relay for it.
//
// checkForVerify({conversationId, repo, commit}) runs the commit check of
// project-commit-check.mjs in the session's checkout: the workspace of the
// session's latest compaction, read from this relay's database, never from
// the call. That path stays inside this module; the answer has no path in it.
// A cloud session and a session without a workspace answer `pending` with the
// reason `no_checkout` without running git.

import {
  COMMIT_CHECK_LIMIT,
  CommitCheckInputError,
  commitCheckEvidence,
  createCommitChecker,
} from './project-commit-check.mjs';
import { LINEAGE_MAX, PROJECT_ERRORS, ProjectError, readLineage } from './project-service.mjs';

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

  // A session's line, walked from this relay's rows. `walk.gap`: the first
  // row whose bound origin from another relay carries no line (a session
  // created before lines were recorded), for project-lineage.mjs to ask its
  // creating relay about.
  function walkLine(conversationId) {
    const start = text(conversationId);
    const first = follow(start, 'compacted_from');
    const rootId = first.row?.id || start;
    const walk = { rootId, lineage: [], unknown: brokenChain(first), gap: null, walked: new Set() };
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
      walk.unknown = true;
      return;
    }
    walk.lineage.push(Object.freeze({ relayId: entry.relayId, conversationId: entry.conversationId }));
  }

  // The line from `row` (already walked and added) toward the person.
  function walkFrom(start, walk) {
    let row = start;
    while (row && !walk.unknown) {
      // Only a row without an origin (a person's own session) ends the line;
      // one that cannot be read is not known to have none.
      if (!text(row.origin_json)) return;
      const origin = parseOrigin(row.origin_json);
      if (!origin) {
        walk.unknown = true;
        return;
      }
      // An origin no key or loopback bound names a creator nobody checked.
      if (origin.verified === false) {
        walk.unknown = true;
        return;
      }
      const creatorId = text(origin.conversationId);
      const creatorRelay = text(origin.relayId);
      // An origin that names no creator session cannot be followed.
      if (!creatorId) {
        walk.unknown = true;
        return;
      }
      if (origin.local === true || creatorRelay === self) {
        const creator = follow(creatorId, 'compacted_from');
        if (brokenChain(creator) || walk.walked.has(creator.row.id)) {
          walk.unknown = true;
          return;
        }
        walk.walked.add(creator.row.id);
        add(walk, { relayId: self, conversationId: creator.row.id });
        row = creator.row;
        continue;
      }
      if (!creatorRelay) {
        walk.unknown = true;
        return;
      }
      add(walk, { relayId: creatorRelay, conversationId: creatorId });
      const remote = origin.lineage == null ? null : readLineage(origin.lineage);
      if (!remote) {
        walk.unknown = true;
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
          walk.unknown = true;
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
  async function checkForVerify({ conversationId, repo, commit, signal, refProof = false } = {}) {
    if (!repo) return null;
    const hex = text(commit).toLowerCase();
    const cwd = checkoutOf(conversationId);
    if (!cwd) return answerOf({ result: 'pending', reason: 'no_checkout' }, hex);
    let check;
    try {
      check = await checker.checkCommit({ cwd, repo, commit: hex, signal, ...(refProof === true ? { refProof: true } : {}) });
    } catch (error) {
      if (!(error instanceof CommitCheckInputError)) throw error;
      if (error.code === 'invalid_commit' || error.code === 'not_a_commit') {
        throw new ProjectError(PROJECT_ERRORS.invalid, 'pass the full commit id', { field: 'commit' });
      }
      throw new ProjectError(PROJECT_ERRORS.invalid, 'the project\'s repo cannot be checked: its url or branch is not usable', { field: 'repo' });
    }
    return answerOf(check, hex);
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

  return { verifierContext, lineGap, checkForVerify, checkoutOf, readRepoLine };
}
