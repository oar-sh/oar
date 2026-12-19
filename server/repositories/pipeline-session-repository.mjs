'use strict';

// The sessions pipeline executors reuse (migration 0063, `pipeline_sessions`)
// and the pipeline reference on a session (`conversations.pipeline_ref_json`):
// plain statements, no rules. The rules (which session a step takes, when a
// row is retired) are in services/pipeline-executors.mjs, which calls only
// these. `PIPELINE_SESSION_SQL` is the full statement list (a test reads it).

export const PIPELINE_SESSION_SQL = Object.freeze({
  live: `SELECT * FROM pipeline_sessions WHERE pipeline_id = ? AND role = ? AND run_id = ? AND item_key = ? AND retired_at IS NULL`,
  byId: `SELECT * FROM pipeline_sessions WHERE id = ?`,
  byConversation: `SELECT * FROM pipeline_sessions WHERE relay = ? AND conversation_id = ? ORDER BY created_at DESC, rowid DESC`,
  insert: `
    INSERT INTO pipeline_sessions (id, pipeline_id, role, run_id, item_key, relay, conversation_id, settings_hash, decision_only, created_at)
    VALUES (@id, @pipeline_id, @role, @run_id, @item_key, @relay, @conversation_id, @settings_hash, @decision_only, @created_at)`,
  retire: `UPDATE pipeline_sessions SET retired_at = ? WHERE id = ? AND retired_at IS NULL`,
  // A run's own row only (the fan-out retires an item's rows of its run).
  retireOfRun: `UPDATE pipeline_sessions SET retired_at = ? WHERE id = ? AND run_id = ? AND run_id <> '' AND retired_at IS NULL`,
  // The live rows of a run (its `scope: run` sessions), retired when it ends.
  liveOfRun: `SELECT * FROM pipeline_sessions WHERE run_id = ? AND run_id <> '' AND retired_at IS NULL ORDER BY created_at, rowid`,
  // A fan-out item's rows in a run, retired ones too, newest first.
  sessionsForItem: `SELECT * FROM pipeline_sessions WHERE run_id = ? AND item_key = ? ORDER BY created_at DESC, rowid DESC`,
  // A step still on a session: running or held, its executor key in executor_json.
  occupant: `
    SELECT id FROM pipeline_steps
    WHERE state IN ('running', 'held') AND superseded_at IS NULL AND id <> ?
      AND json_valid(executor_json) AND json_extract(executor_json, '$.key') = ?
    LIMIT 1`,
  // The steps a session ran in a run (temporary sessions archived at run end).
  sessionsOfRun: `
    SELECT conversation_id, relay, executor_json, state FROM pipeline_steps
    WHERE run_id = ? AND conversation_id IS NOT NULL AND json_valid(executor_json)
    ORDER BY rowid`,
  setRef: `UPDATE conversations SET pipeline_ref_json = ? WHERE id = ?`,
  ref: `SELECT pipeline_ref_json FROM conversations WHERE id = ?`,
});

export function createPipelineSessionRepository(db) {
  const prepared = new Map();
  const sql = (name) => {
    if (!prepared.has(name)) prepared.set(name, db.prepare(PIPELINE_SESSION_SQL[name]));
    return prepared.get(name);
  };
  return {
    live: (pipelineId, role, runId = '', itemKey = '') => sql('live').get(pipelineId, role, runId, itemKey) || null,
    byId: (id) => sql('byId').get(id) || null,
    byConversation: (relay, conversationId) => sql('byConversation').all(relay, conversationId),
    insert: (row) => sql('insert').run({ run_id: '', item_key: '', decision_only: 0, ...row, decision_only: row.decision_only ? 1 : 0 }),
    retire: (id, at) => sql('retire').run(at, id).changes > 0,
    retireOfRun: (runId, id, at) => sql('retireOfRun').run(at, id, runId).changes > 0,
    liveOfRun: (runId) => sql('liveOfRun').all(runId),
    sessionsForItem: (runId, itemKey = '') => sql('sessionsForItem').all(runId, itemKey),
    occupant: (key, stepId = '') => sql('occupant').get(stepId, key)?.id || null,
    sessionsOfRun: (runId) => sql('sessionsOfRun').all(runId),
    setRef: (conversationId, ref) => sql('setRef').run(ref === null ? null : JSON.stringify(ref), conversationId).changes > 0,
    ref(conversationId) {
      const raw = sql('ref').get(conversationId)?.pipeline_ref_json;
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },
  };
}
