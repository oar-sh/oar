'use strict';

// Pipeline runs and their steps (migration 0062): plain statements, no
// rules. The rules (what a run or step may move to, the failure policy, the
// scheduler) are in services/pipeline-engine.mjs, which calls only these.
// `PIPELINE_RUN_SQL` is the full statement list (a test reads it).

const RUN_COLUMNS = `id, pipeline_id, seq, rev, state, manual_start, trigger_json, inputs_json, outputs_json, error_json, hold_json,
  counters_json, wait_reason, project_ref_json, parent_run_id, parent_step_id, root_run_id, depth, pins_json, dedupe_key,
  created_at, started_at, ended_at, settled_at, updated_at`;
const STEP_COLUMNS = `id, run_id, segment, item_key, attempt, rev, parent_step_id, state, wait_reason, executor_json, conversation_id, relay,
  inputs_json, outputs_json, error_json, feedback_json, route, handler_json, deadline_at, superseded_at, superseded_by,
  created_at, started_at, ended_at, settled_at, updated_at`;
const named = (columns) => columns.split(',').map((name) => `@${name.trim()}`).join(', ');

// Columns a run or step update may set (every other one is fixed once written).
export const RUN_MUTABLE = Object.freeze([
  'rev', 'state', 'manual_start', 'inputs_json', 'outputs_json', 'error_json', 'hold_json', 'counters_json', 'wait_reason', 'project_ref_json',
  'pins_json', 'scripts_json', 'started_at', 'ended_at', 'settled_at',
]);
export const STEP_MUTABLE = Object.freeze([
  'rev', 'settled_at', 'state', 'wait_reason', 'executor_json', 'conversation_id', 'relay', 'inputs_json', 'outputs_json', 'error_json', 'feedback_json',
  'route', 'handler_json', 'deadline_at', 'superseded_at', 'superseded_by', 'started_at', 'ended_at',
]);

export const PIPELINE_RUN_SQL = Object.freeze({
  runById: `SELECT * FROM pipeline_runs WHERE id = ?`,
  runByDedupe: `SELECT * FROM pipeline_runs WHERE pipeline_id = ? AND dedupe_key = ?`,
  nextSeq: `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM pipeline_runs WHERE pipeline_id = ?`,
  insertRun: `INSERT INTO pipeline_runs (${RUN_COLUMNS}) VALUES (${named(RUN_COLUMNS)})`,
  runsInStates: `SELECT * FROM pipeline_runs WHERE pipeline_id = ? AND state IN (SELECT value FROM json_each(?)) ORDER BY seq`,
  liveRuns: `SELECT * FROM pipeline_runs WHERE state IN ('queued', 'running', 'holding') ORDER BY pipeline_id, seq`,
  countInStates: `SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ? AND state IN (SELECT value FROM json_each(?))`,
  // The queue_cap count: queued runs that are no child of another run.
  countQueuedTop: `SELECT COUNT(*) AS n FROM pipeline_runs WHERE pipeline_id = ? AND state = 'queued' AND parent_run_id IS NULL`,
  // Ended runs and steps whose end hooks have not run yet (a boot runs them).
  unsettledRuns: `SELECT * FROM pipeline_runs WHERE settled_at IS NULL AND state IN ('succeeded', 'failed', 'cancelled')`,
  unsettledSteps: `SELECT * FROM pipeline_steps WHERE settled_at IS NULL AND state IN ('succeeded', 'failed', 'cancelled', 'skipped') ORDER BY rowid`,
  // The sessions of live steps (the bus tap forwards only their events).
  watchedConversations: `SELECT DISTINCT conversation_id AS id FROM pipeline_steps WHERE conversation_id IS NOT NULL AND state IN ('waiting', 'running', 'held') AND superseded_at IS NULL`,
  pipelineHead: `SELECT id, key, version, title FROM pipelines WHERE id = ?`,
  // A page of a pipeline's runs, newest first; `states` NULL for all.
  runsPage: `
    SELECT * FROM pipeline_runs WHERE pipeline_id = @pipeline_id AND seq < @before
      AND (@states IS NULL OR state IN (SELECT value FROM json_each(@states)))
    ORDER BY seq DESC LIMIT @limit`,
  // The list's run facts, one row per pipeline with runs: its newest run (the
  // bare columns come from the MAX(seq) row, the only MIN/MAX here), its
  // queued top runs (as countQueuedTop) and the queue_cap of its head model.
  runFacts: `
    SELECT r.pipeline_id, MAX(r.seq) AS seq, r.state, COALESCE(r.ended_at, r.started_at, r.created_at) AS at,
      SUM(CASE WHEN r.state = 'queued' AND r.parent_run_id IS NULL THEN 1 ELSE 0 END) AS queued,
      json_extract(p.model_json, '$.run.queue_cap') AS queue_cap
    FROM pipeline_runs r JOIN pipelines p ON p.id = r.pipeline_id
    GROUP BY r.pipeline_id`,
  // A root run and the runs of its call tree, the root first, then by depth.
  runTree: `SELECT * FROM pipeline_runs WHERE id = @root OR root_run_id = @root ORDER BY depth, created_at, seq LIMIT @limit`,

  stepById: `SELECT * FROM pipeline_steps WHERE id = ?`,
  stepsOfRun: `SELECT * FROM pipeline_steps WHERE run_id = ? ORDER BY rowid`,
  maxAttempt: `SELECT COALESCE(MAX(attempt), 0) AS attempt FROM pipeline_steps WHERE run_id = ? AND segment = ? AND item_key = ?`,
  insertStep: `INSERT INTO pipeline_steps (${STEP_COLUMNS}) VALUES (${named(STEP_COLUMNS)})`,
  // Steps a session event may concern.
  activeStepsOfConversation: `
    SELECT s.* FROM pipeline_steps s JOIN pipeline_runs r ON r.id = s.run_id
    WHERE s.conversation_id = ? AND s.state IN ('waiting', 'running', 'held') AND s.superseded_at IS NULL
    ORDER BY s.rowid`,
});

export function createPipelineRunRepository(db) {
  const prepared = new Map();
  const stmt = (name) => {
    let found = prepared.get(name);
    if (!found) {
      found = db.prepare(PIPELINE_RUN_SQL[name]);
      prepared.set(name, found);
    }
    return found;
  };
  const updates = new Map();
  const updater = (table, allowed, keys) => {
    const bad = keys.filter((key) => !allowed.includes(key));
    if (bad.length) throw new Error(`${table}: ${bad.join(', ')} cannot be changed`);
    const id = `${table}:${keys.join(',')}`;
    let found = updates.get(id);
    if (!found) {
      found = db.prepare(`UPDATE ${table} SET ${keys.map((key) => `${key} = @${key}`).join(', ')}, updated_at = @updated_at WHERE id = @id`);
      updates.set(id, found);
    }
    return found;
  };

  return {
    runById: (id) => stmt('runById').get(id) || null,
    runByDedupe: (pipelineId, key) => stmt('runByDedupe').get(pipelineId, key) || null,
    nextSeq: (pipelineId) => stmt('nextSeq').get(pipelineId).seq,
    insertRun: (row) => stmt('insertRun').run(row),
    runsInStates: (pipelineId, states) => stmt('runsInStates').all(pipelineId, JSON.stringify(states)),
    liveRuns: () => stmt('liveRuns').all(),
    countInStates: (pipelineId, states) => stmt('countInStates').get(pipelineId, JSON.stringify(states)).n,
    countQueuedTop: (pipelineId) => stmt('countQueuedTop').get(pipelineId).n,
    unsettledRuns: () => stmt('unsettledRuns').all(),
    unsettledSteps: () => stmt('unsettledSteps').all(),
    watchedConversations: () => stmt('watchedConversations').all().map((row) => row.id),
    pipelineHead: (pipelineId) => stmt('pipelineHead').get(pipelineId) || null,
    runsPage: ({ pipelineId, before, limit, states }) => stmt('runsPage').all({
      pipeline_id: pipelineId, before, limit, states: states ? JSON.stringify(states) : null,
    }),
    runFacts: () => stmt('runFacts').all(),
    runTree: (root, limit) => stmt('runTree').all({ root, limit }),
    /** Sets the given columns of a run (RUN_MUTABLE only) and updated_at. */
    updateRun: (id, patch, at) => updater('pipeline_runs', RUN_MUTABLE, Object.keys(patch)).run({ ...patch, id, updated_at: at }).changes,

    stepById: (id) => stmt('stepById').get(id) || null,
    stepsOfRun: (runId) => stmt('stepsOfRun').all(runId),
    maxAttempt: (runId, segment, itemKey) => stmt('maxAttempt').get(runId, segment, itemKey).attempt,
    insertStep: (row) => stmt('insertStep').run(row),
    activeStepsOfConversation: (conversationId) => stmt('activeStepsOfConversation').all(conversationId),
    /** Sets the given columns of a step (STEP_MUTABLE only) and updated_at. */
    updateStep: (id, patch, at) => updater('pipeline_steps', STEP_MUTABLE, Object.keys(patch)).run({ ...patch, id, updated_at: at }).changes,
  };
}
