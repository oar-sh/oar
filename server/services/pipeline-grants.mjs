'use strict';

/**
 * A session's grants for single pipelines:
 * what a conversation's agent may do with one pipeline besides reading it.
 *
 * - A grant has a level (PIPELINE_GRANT_LEVELS of the contract, broadest
 *   first); a level covers the relay_tool actions PIPELINE_GRANT_ACTIONS
 *   lists. `edit`: change, delete, revert, run and control the pipeline, the
 *   commands of its script segments included, without asking again. `run`:
 *   run and control it as it is. The card asks for the narrowest that covers
 *   the call; edit covers all that run does.
 * - A grant belongs to the conversation it was given to: no other session,
 *   also one of the same lane, has it. It ends with its session (an archived
 *   or gone conversation's grants are revoked when read), a compaction moves
 *   it to the new conversation (carry), and revoke() ends it.
 * - The session that created a pipeline holds an edit grant for it
 *   (grantCreator).
 * - Without one, ensure() asks the owner on the calling turn with the
 *   caller context's pipeline card (PIPELINE_GRANT_CHOICES): once allows the
 *   call, "for this session" stores the grant, no refuses. Parallel calls of
 *   one conversation for one pipeline wait on one card.
 * - Resolvers (addResolver) may grant on other grounds, e.g. a pipeline's
 *   maintainer session: `({ pipelineId, conversationId, action,
 *   level }) => true` grants, anything else passes on. A resolver that
 *   throws grants nothing.
 *
 * Rows live in `pipeline_grants` (migration 0061); a revoked row keeps its
 * `revoked_at`, so who had which grant stays readable.
 */

import {
  PIPELINE_GRANT_ACTIONS,
  PIPELINE_GRANT_DESCRIPTIONS,
  PIPELINE_GRANT_LEVELS,
  REMOTE_RELAY_ERROR_CODES,
} from '../../shared/remote-relay-contract.mjs';

const ABANDONED = Symbol('abandoned');
const ABANDONED_TEXT = 'The tool call was abandoned before the user answered.';
// The kinds of granted_by_json: the owner's card, the pipeline's creation.
export const PIPELINE_GRANT_SOURCES = Object.freeze(['card', 'creator']);

const text = (value) => String(value ?? '').trim();

function untilAbandoned(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(ABANDONED);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABANDONED);
    signal.addEventListener('abort', onAbort, { once: true });
    const settle = (finish) => (value) => {
      signal.removeEventListener('abort', onAbort);
      finish(value);
    };
    promise.then(settle(resolve), settle(reject));
  });
}

/** The levels that cover `action` (in PIPELINE_GRANT_LEVELS order); none for an action no level covers. */
export function pipelineGrantLevelsFor(action) {
  return PIPELINE_GRANT_LEVELS.filter((level) => (PIPELINE_GRANT_ACTIONS[level] || []).includes(action));
}

/** The keys of a pipeline model's segments that run a command (script segments, a relay_hold's busy_command), for the card. */
export function pipelineScriptSegments(model) {
  const segments = model && typeof model.segments === 'object' && !Array.isArray(model.segments) ? model.segments : {};
  return Object.entries(segments).filter(([, segment]) => segment?.type === 'script' || segment?.busy_command !== undefined).map(([key]) => key);
}

/**
 * `db`: the relay database. `requestApproval`: the caller context's card
 * (null: nothing can be asked, so nothing is granted by a card).
 */
export function createPipelineGrants({
  db,
  requestApproval = null,
  now = () => new Date(),
  logger = console,
} = {}) {
  if (!db) throw new Error('pipeline grants need the database');
  const sql = {
    active: db.prepare(`SELECT id, level FROM pipeline_grants WHERE pipeline_id = ? AND conversation_id = ? AND revoked_at IS NULL`),
    insert: db.prepare(`INSERT INTO pipeline_grants (pipeline_id, conversation_id, level, granted_by_json, created_at) VALUES (?, ?, ?, ?, ?)`),
    revokeOne: db.prepare(`UPDATE pipeline_grants SET revoked_at = ? WHERE pipeline_id = ? AND conversation_id = ? AND revoked_at IS NULL`),
    revokeConversation: db.prepare(`UPDATE pipeline_grants SET revoked_at = ? WHERE conversation_id = ? AND revoked_at IS NULL`),
    revokePipeline: db.prepare(`UPDATE pipeline_grants SET revoked_at = ? WHERE pipeline_id = ? AND revoked_at IS NULL`),
    move: db.prepare(`UPDATE pipeline_grants SET conversation_id = ? WHERE conversation_id = ? AND revoked_at IS NULL`),
    list: db.prepare(`SELECT pipeline_id, conversation_id, level, granted_by_json, created_at FROM pipeline_grants
      WHERE pipeline_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id DESC`),
    conversation: db.prepare('SELECT archived FROM conversations WHERE id = ?'),
  };
  const resolvers = new Set();
  // Open cards by conversation and pipeline: `{ result, ownerCallAbandoned }`.
  const openCards = new Map();

  function at() {
    return now().toISOString();
  }

  /**
   * 'live' (there and not archived), 'gone' (missing or archived) or
   * 'unknown' (the lookup threw): an unknown session's grants count for
   * nothing until it can be read again, and are not revoked for it.
   */
  function liveness(conversationId) {
    try {
      const row = sql.conversation.get(conversationId);
      return row && Number(row.archived || 0) !== 1 ? 'live' : 'gone';
    } catch (error) {
      logger?.warn?.(`[pipelines] a session's grants are not honoured: its lookup failed: ${error?.message || error}`);
      return 'unknown';
    }
  }

  /** The levels `conversationId` holds for `pipelineId` (a dead session's are revoked on the way). */
  function levelsHeld(pipelineId, conversationId) {
    const rows = sql.active.all(pipelineId, conversationId);
    if (!rows.length) return [];
    const live = liveness(conversationId);
    if (live !== 'live') {
      if (live === 'gone') try { sql.revokeConversation.run(at(), conversationId); } catch {}
      return [];
    }
    // In PIPELINE_GRANT_LEVELS order, whichever was granted first.
    return PIPELINE_GRANT_LEVELS.filter((level) => rows.some((row) => row.level === level));
  }

  function resolved(request) {
    for (const resolver of resolvers) {
      try {
        if (resolver(request) === true) return true;
      } catch (error) {
        logger?.warn?.(`[pipelines] a grant resolver failed: ${error?.message || error}`);
      }
    }
    return false;
  }

  /** May this conversation's agent do `action` on the pipeline without a card? */
  function isAllowed({ pipelineId, conversationId, action } = {}) {
    const id = text(conversationId);
    const pipeline = text(pipelineId);
    const levels = pipelineGrantLevelsFor(action);
    if (!id || !pipeline || !levels.length) return false;
    if (levelsHeld(pipeline, id).some((level) => levels.includes(level))) return true;
    return levels.some((level) => resolved({ pipelineId: pipeline, conversationId: id, action, level }));
  }

  function record(pipelineId, conversationId, level, grantedBy) {
    if (!PIPELINE_GRANT_LEVELS.includes(level)) return false;
    if (sql.active.all(pipelineId, conversationId).some((row) => row.level === level)) return false;
    sql.insert.run(pipelineId, conversationId, level, JSON.stringify(grantedBy), at());
    return true;
  }

  /** The creating session's edit grant for the pipeline it created. */
  function grantCreator({ pipelineId, conversationId } = {}) {
    const id = text(conversationId);
    const pipeline = text(pipelineId);
    if (!id || !pipeline) return false;
    return record(pipeline, id, 'edit', { kind: 'creator' });
  }

  function refusal(pipeline, level, decision) {
    const noTurn = text(decision?.code) === REMOTE_RELAY_ERROR_CODES.noTurn;
    const reason = text(decision?.error);
    const what = PIPELINE_GRANT_DESCRIPTIONS[level] || 'change';
    const key = text(pipeline?.key) || text(pipeline?.id);
    return {
      allowed: false,
      code: noTurn ? REMOTE_RELAY_ERROR_CODES.noTurn : REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired,
      error: reason
        ? `${reason} The agent may not ${what} the pipeline "${key}" without the owner's Allow.`
        : `The owner did not allow this session to ${what} the pipeline "${key}". Go on without it, or ask the user.`,
    };
  }

  async function ask({ pipeline, level, conversationId, callerContext, relay, signal, action }) {
    let decision;
    try {
      decision = typeof requestApproval === 'function'
        ? await requestApproval({
          conversationId,
          callerContext,
          relay,
          action,
          signal,
          pipelineGrant: {
            key: text(pipeline.key) || text(pipeline.id),
            level,
            scripts: Array.isArray(pipeline.scripts) ? pipeline.scripts : [],
            // Its calls of pipelines on paired relays, shown like its script segments.
            ...(Array.isArray(pipeline.remoteCalls) && pipeline.remoteCalls.length ? { remoteCalls: pipeline.remoteCalls } : {}),
            // The pipeline's own script this call writes, named on the card.
            ...(text(pipeline.script) ? { script: text(pipeline.script) } : {}),
          },
        })
        : { approved: false, error: 'No approval card can be shown on this relay.' };
    } catch (error) {
      decision = { approved: false, error: `The approval card could not be shown (${text(error?.message) || 'error'}).` };
    }
    if (decision?.approved !== true) return refusal(pipeline, level, decision);
    const scope = decision.scope === 'session' ? 'session' : 'once';
    if (scope === 'session') record(pipeline.id, conversationId, level, { kind: 'card', messageId: text(callerContext?.processingRowId) || null });
    return { allowed: true, asked: true, scope };
  }

  /**
   * The gate. `pipeline`: `{ id, key, scripts, remoteCalls?, script? }`
   * (scripts: its script segments' keys; script: the name of its own script
   * the call writes; both for the card). Resolves `{ allowed:true, asked, scope }`
   * (scope 'session' for a held grant or that answer, 'resolver', 'once') or
   * `{ allowed:false, code, error }`.
   */
  async function ensure({ pipeline, action, conversationId, callerContext = null, relay = null, signal } = {}) {
    const id = text(conversationId);
    const pipelineId = text(pipeline?.id);
    const levels = pipelineGrantLevelsFor(action);
    if (!levels.length) {
      return { allowed: false, code: REMOTE_RELAY_ERROR_CODES.invalidInput, error: `No pipeline grant covers "${text(action).slice(0, 40)}".` };
    }
    if (!id || !pipelineId) return { allowed: false, code: REMOTE_RELAY_ERROR_CODES.invalidInput, error: 'A pipeline grant needs the calling conversation and the pipeline.' };
    // The card asks for the narrowest level that covers the action.
    const level = levels[levels.length - 1];
    const key = `${id}\n${pipelineId}\n${level}`;
    for (;;) {
      if (levelsHeld(pipelineId, id).some((held) => levels.includes(held))) return { allowed: true, asked: false, scope: 'session' };
      if (levels.some((wanted) => resolved({ pipelineId, conversationId: id, action, level: wanted }))) return { allowed: true, asked: false, scope: 'resolver' };
      const open = openCards.get(key);
      if (!open) break;
      // Another call's card is open: its "once" covers that call only.
      const shared = await untilAbandoned(open, signal);
      if (shared === ABANDONED) return refusal(pipeline, level, { error: ABANDONED_TEXT });
      if (shared.ownerCallAbandoned) continue;
      const { result } = shared;
      if (!result.allowed) return result;
      if (result.scope !== 'once') return { allowed: true, asked: false, scope: result.scope };
    }
    if (signal?.aborted) return refusal(pipeline, level, { error: ABANDONED_TEXT });
    const asking = ask({ pipeline: { ...pipeline, id: pipelineId }, level, conversationId: id, callerContext, relay, signal, action })
      .catch((error) => refusal(pipeline, level, { error: `The answer could not be stored (${text(error?.message) || 'error'}).` }))
      .then((result) => ({ result, ownerCallAbandoned: !result.allowed && signal?.aborted === true }))
      .finally(() => {
        if (openCards.get(key) === asking) openCards.delete(key);
      });
    openCards.set(key, asking);
    return (await asking).result;
  }

  /** The live grants of a pipeline, newest first: `[{ conversationId, level, grantedBy, since }]`. */
  function list(pipelineId) {
    const grants = [];
    const seen = new Map();
    for (const row of sql.list.all(text(pipelineId))) {
      if (!seen.has(row.conversation_id)) seen.set(row.conversation_id, liveness(row.conversation_id));
      const live = seen.get(row.conversation_id);
      if (live !== 'live') {
        if (live === 'gone') try { sql.revokeConversation.run(at(), row.conversation_id); } catch {}
        continue;
      }
      let grantedBy = null;
      try { grantedBy = JSON.parse(row.granted_by_json || 'null'); } catch {}
      grants.push({ conversationId: row.conversation_id, level: row.level, grantedBy: grantedBy?.kind || null, since: row.created_at });
    }
    return grants;
  }

  /** Ends one session's grants for one pipeline; true when there were any. */
  function revoke({ pipelineId, conversationId } = {}) {
    return sql.revokeOne.run(at(), text(pipelineId), text(conversationId)).changes > 0;
  }

  /** A deleted pipeline: no grant for it stays. */
  function revokePipeline(pipelineId) {
    return sql.revokePipeline.run(at(), text(pipelineId)).changes;
  }

  /** A compaction: the new conversation holds the grants from then on. */
  function carry(sourceId, targetId) {
    const from = text(sourceId);
    const to = text(targetId);
    if (!from || !to || from === to) return 0;
    try {
      return sql.move.run(to, from).changes;
    } catch {
      return 0;
    }
  }

  /** Adds a resolver; answers the function that removes it. */
  function addResolver(resolver) {
    if (typeof resolver !== 'function') return () => {};
    resolvers.add(resolver);
    return () => resolvers.delete(resolver);
  }

  /** The levels a session holds for a pipeline (what read_pipeline shows it). */
  function levels(pipelineId, conversationId) {
    const id = text(conversationId);
    const pipeline = text(pipelineId);
    if (!id || !pipeline) return [];
    try {
      return levelsHeld(pipeline, id);
    } catch {
      return [];
    }
  }

  return { isAllowed, ensure, grantCreator, levels, list, revoke, revokePipeline, carry, addResolver };
}
