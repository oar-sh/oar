'use strict';

// Pipelines, their revisions and their grants (migration 0061): plain
// statements, no rules. The rules (versions, revisions, what may be saved)
// are in services/pipeline-service.mjs, which runs every write in one
// transaction of its own and calls only these.
//
// Revisions are append-only: this file has an INSERT for them and no UPDATE
// or DELETE. `PIPELINE_SQL` is the full statement list (a test reads it).

export const PIPELINE_SQL = Object.freeze({
  pipelineById: `SELECT * FROM pipelines WHERE id = ?`,
  pipelineByKey: `SELECT * FROM pipelines WHERE key = ? COLLATE NOCASE AND deleted_at IS NULL`,
  deletedByKey: `SELECT * FROM pipelines WHERE key = ? COLLATE NOCASE AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 1`,
  listPipelines: `SELECT * FROM pipelines WHERE deleted_at IS NULL ORDER BY key COLLATE NOCASE, id`,
  listAllPipelines: `SELECT * FROM pipelines ORDER BY key COLLATE NOCASE, created_at, id`,
  insertPipeline: `
    INSERT INTO pipelines (id, key, title, text_md, model_json, problems_json, problems_version, state, paused, version, home_relay_id,
      mirror_json, created_by_json, created_at, updated_at, deleted_at)
    VALUES (@id, @key, @title, @text_md, @model_json, @problems_json, @problems_version, @state, @paused, 1, @home_relay_id,
      NULL, @created_by_json, @created_at, @updated_at, NULL)`,
  updatePipeline: `
    UPDATE pipelines SET key = @key, title = @title, text_md = @text_md, model_json = @model_json,
      problems_json = @problems_json, problems_version = @problems_version, state = @state,
      paused = @paused, version = @version, updated_at = @updated_at, deleted_at = @deleted_at
    WHERE id = @id`,
  setMirror: `UPDATE pipelines SET mirror_json = ? WHERE id = ?`,
  setProblems: `UPDATE pipelines SET problems_json = ?, problems_version = ? WHERE id = ?`,

  insertRevision: `
    INSERT INTO pipeline_revisions (pipeline_id, rev, action, actor_json, text_md, diff_text, note, created_at)
    VALUES (@pipeline_id, @rev, @action, @actor_json, @text_md, @diff_text, @note, @created_at)`,
  revision: `SELECT * FROM pipeline_revisions WHERE pipeline_id = ? AND rev = ?`,
  lastRevision: `SELECT * FROM pipeline_revisions WHERE pipeline_id = ? ORDER BY rev DESC LIMIT 1`,
  // A page of the history, newest first, without the texts.
  revisionsBefore: `
    SELECT pipeline_id, rev, action, actor_json, note, created_at, length(diff_text) AS diff_length
    FROM pipeline_revisions WHERE pipeline_id = ? AND rev < ? ORDER BY rev DESC LIMIT ?`,
});

export function createPipelineRepository(db) {
  const prepared = new Map();
  const stmt = (name) => {
    let found = prepared.get(name);
    if (!found) {
      found = db.prepare(PIPELINE_SQL[name]);
      prepared.set(name, found);
    }
    return found;
  };

  return {
    pipelineById: (id) => stmt('pipelineById').get(id) || null,
    /** The pipeline that holds `key` now; a deleted one holds none. */
    pipelineByKey: (key) => stmt('pipelineByKey').get(key) || null,
    /** The pipeline deleted last under `key`, for a caller that still names it so. */
    deletedByKey: (key) => stmt('deletedByKey').get(key) || null,
    listPipelines: ({ deleted = false } = {}) => stmt(deleted ? 'listAllPipelines' : 'listPipelines').all(),
    insertPipeline: (row) => stmt('insertPipeline').run(row),
    updatePipeline: (row) => stmt('updatePipeline').run(row).changes,
    /** The mirror's state; not a change of the pipeline (no version, no revision). */
    setMirror: (id, mirrorJson) => stmt('setMirror').run(mirrorJson, id).changes,
    setProblems: (id, problemsJson, problemsVersion) => stmt('setProblems').run(problemsJson, problemsVersion, id).changes,

    insertRevision: (row) => stmt('insertRevision').run(row),
    revision: (pipelineId, rev) => stmt('revision').get(pipelineId, rev) || null,
    lastRevision: (pipelineId) => stmt('lastRevision').get(pipelineId) || null,
    revisionsBefore: (pipelineId, beforeRev, limit) => stmt('revisionsBefore').all(pipelineId, beforeRev, limit),
  };
}
