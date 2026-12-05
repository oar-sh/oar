'use strict';

// What a project's `verified` needs from the verifying session's own relay:
// the session's line of ancestors, and the commit check in its checkout.
//
// verifierContext(conversationId) answers { conversationId (the lineage
// root), lineage, lineageUnknown } for the actor of the call. The lineage is
// the root itself, then the session that created it, then that one's creator,
// at most LINEAGE_MAX entries. A creator on this relay is walked here; a
// creator on another relay adds its own entry and the lineage its relay
// recorded in `origin_json.lineage`. When that is missing or malformed, or the
// origin was not bound (`verified: false`), or the
// line is longer than LINEAGE_MAX, or a walk loops, the lineage is unknown and
// the service refuses the call.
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

  /** The actor fields of a session of this relay: its root and its line. */
  function verifierContext(conversationId) {
    const start = text(conversationId);
    const first = follow(start, 'compacted_from');
    const rootId = first.row?.id || start;
    const lineage = [];
    let unknown = brokenChain(first);
    const add = (entry) => {
      if (lineage.some((item) => sameEntry(item, entry))) return;
      if (lineage.length >= LINEAGE_MAX) {
        unknown = true;
        return;
      }
      lineage.push(Object.freeze({ relayId: entry.relayId, conversationId: entry.conversationId }));
    };
    if (rootId) add({ relayId: self, conversationId: rootId });

    let row = first.row;
    const walked = new Set(row ? [row.id] : []);
    while (row && !unknown) {
      // Only a row without an origin (a person's own session) ends the line;
      // one that cannot be read is not known to have none.
      if (!text(row.origin_json)) break;
      const origin = parseOrigin(row.origin_json);
      if (!origin) {
        unknown = true;
        break;
      }
      // An origin no key or loopback bound names a creator nobody checked.
      if (origin.verified === false) { unknown = true; break; }
      const creatorId = text(origin.conversationId);
      const creatorRelay = text(origin.relayId);
      // An origin that names no creator session cannot be followed.
      if (!creatorId) {
        unknown = true;
        break;
      }
      if (origin.local === true || creatorRelay === self) {
        const creator = follow(creatorId, 'compacted_from');
        if (brokenChain(creator) || walked.has(creator.row.id)) {
          unknown = true;
          break;
        }
        walked.add(creator.row.id);
        add({ relayId: self, conversationId: creator.row.id });
        row = creator.row;
        continue;
      }
      if (!creatorRelay) {
        unknown = true;
        break;
      }
      add({ relayId: creatorRelay, conversationId: creatorId });
      const remote = origin.lineage == null ? null : readLineage(origin.lineage);
      if (!remote) {
        unknown = true;
        break;
      }
      for (const entry of remote) add(entry);
      break;
    }
    return Object.freeze({ conversationId: rootId, lineage: Object.freeze(lineage), lineageUnknown: unknown });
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
    const latest = follow(text(conversationId), 'compacted_into').row;
    const cwd = latest
      ? text(latest.runtime_workspace_root_path) || text(latest.configured_workspace_root_path)
      : '';
    if (!latest || !cwd || NO_CHECKOUT_PROVIDERS.has(providerOf(latest.id))) {
      return answerOf({ result: 'pending', reason: 'no_checkout' }, hex);
    }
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

  return { verifierContext, checkForVerify };
}
