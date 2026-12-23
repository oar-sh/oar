'use strict';

// A pipeline's own scripts and their revisions (migration 0076): plain
// statements, no rules. The rules (names, versions, limits, revisions) are
// in services/pipeline-script-service.mjs, which runs every write in one
// transaction of its own and calls only these.
//
// Revisions are append-only: this file has an INSERT for them and no UPDATE
// or DELETE. `PIPELINE_SCRIPT_SQL` is the full statement list (a test reads it).

import { PIPELINE_SCRIPT_REVISIONS_TABLE, PIPELINE_SCRIPTS_TABLE } from '../migrations/0076-pipeline-scripts.mjs';

const S = PIPELINE_SCRIPTS_TABLE;
const R = PIPELINE_SCRIPT_REVISIONS_TABLE;
// A script without its code: what lists and checks read.
const FACTS = `id, pipeline_id, name, version, created_by_json, created_at, updated_at, deleted_at,
  length(CAST(code AS BLOB)) AS size,
  CASE WHEN code = '' THEN 0 ELSE length(code) - length(replace(code, char(10), '')) + (substr(code, -1) <> char(10)) END AS lines,
  trim(code, ' ' || char(9, 10, 13)) = '' AS empty,
  substr(code, 1, 2) = '#!' AS shebang`;

export const PIPELINE_SCRIPT_SQL = Object.freeze({
  scriptById: `SELECT * FROM ${S} WHERE id = ?`,
  scriptByName: `SELECT * FROM ${S} WHERE pipeline_id = ? AND name = ? COLLATE NOCASE AND deleted_at IS NULL`,
  deletedByName: `SELECT * FROM ${S} WHERE pipeline_id = ? AND name = ? COLLATE NOCASE AND deleted_at IS NOT NULL ORDER BY deleted_at DESC, id LIMIT 1`,
  listScripts: `SELECT ${FACTS} FROM ${S} WHERE pipeline_id = ? AND deleted_at IS NULL ORDER BY name COLLATE NOCASE, id`,
  listAllScripts: `SELECT ${FACTS} FROM ${S} WHERE pipeline_id = ? ORDER BY name COLLATE NOCASE, created_at, id`,
  countScripts: `SELECT COUNT(*) AS n FROM ${S} WHERE pipeline_id = ? AND deleted_at IS NULL`,
  insertScript: `
    INSERT INTO ${S} (id, pipeline_id, name, code, version, created_by_json, created_at, updated_at, deleted_at)
    VALUES (@id, @pipeline_id, @name, @code, 1, @created_by_json, @created_at, @updated_at, NULL)`,
  updateScript: `
    UPDATE ${S} SET name = @name, code = @code, version = @version, updated_at = @updated_at, deleted_at = @deleted_at
    WHERE id = @id`,

  insertRevision: `
    INSERT INTO ${R} (script_id, rev, action, actor_json, name, code, diff_text, note, created_at)
    VALUES (@script_id, @rev, @action, @actor_json, @name, @code, @diff_text, @note, @created_at)`,
  revision: `SELECT * FROM ${R} WHERE script_id = ? AND rev = ?`,
  lastRevision: `SELECT * FROM ${R} WHERE script_id = ? ORDER BY rev DESC LIMIT 1`,
  // A page of the history, newest first, without the code.
  revisionsBefore: `
    SELECT script_id, rev, action, actor_json, name, note, created_at, length(diff_text) AS diff_length
    FROM ${R} WHERE script_id = ? AND rev < ? ORDER BY rev DESC LIMIT ?`,
});

export function createPipelineScriptRepository(db) {
  const prepared = new Map();
  const stmt = (name) => {
    let found = prepared.get(name);
    if (!found) {
      found = db.prepare(PIPELINE_SCRIPT_SQL[name]);
      prepared.set(name, found);
    }
    return found;
  };
  // SQLite answers 0 or 1 for the comparisons.
  const facts = (row) => ({ ...row, empty: row.empty === 1, shebang: row.shebang === 1 });

  return {
    scriptById: (id) => stmt('scriptById').get(id) || null,
    /** The script of the pipeline that holds `name` now (any case); a deleted one holds none. */
    scriptByName: (pipelineId, name) => stmt('scriptByName').get(pipelineId, name) || null,
    /** The script of the pipeline deleted last under `name`. */
    deletedByName: (pipelineId, name) => stmt('deletedByName').get(pipelineId, name) || null,
    /** The pipeline's scripts without their code (`deleted`: the deleted ones too): size, lines, empty, shebang. */
    listScripts: (pipelineId, { deleted = false } = {}) => stmt(deleted ? 'listAllScripts' : 'listScripts').all(pipelineId).map(facts),
    countScripts: (pipelineId) => stmt('countScripts').get(pipelineId).n,
    insertScript: (row) => stmt('insertScript').run(row),
    updateScript: (row) => stmt('updateScript').run(row).changes,

    insertRevision: (row) => stmt('insertRevision').run(row),
    revision: (scriptId, rev) => stmt('revision').get(scriptId, rev) || null,
    lastRevision: (scriptId) => stmt('lastRevision').get(scriptId) || null,
    revisionsBefore: (scriptId, beforeRev, limit) => stmt('revisionsBefore').all(scriptId, beforeRev, limit),
  };
}
