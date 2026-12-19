'use strict';

// The file registry of pipeline runs and the copies between relays
// (migration 0067): plain statements, no rules. The rules (containment,
// hashing, what a ref may name) are in services/pipeline-files.mjs.
// `PIPELINE_FILE_SQL` is the full statement list (a test reads it).

const FILE_COLUMNS = `id, run_id, step_id, port, idx, relay, path, kind, bytes, sha256, mime, width, height, seconds, files, mtime_ms,
  state, error, created_at, updated_at`;
const COPY_COLUMNS = 'id, run_id, file_id, source_relay, local_path, bytes, sha256, state, error, created_at, updated_at';
const named = (columns) => columns.split(',').map((name) => `@${name.trim()}`).join(', ');

// Columns an update may set (the key and where the file is stay as written).
export const FILE_MUTABLE = Object.freeze(['bytes', 'sha256', 'mime', 'width', 'height', 'seconds', 'files', 'mtime_ms', 'state', 'error']);
export const COPY_MUTABLE = Object.freeze(['local_path', 'bytes', 'sha256', 'state', 'error']);

export const PIPELINE_FILE_SQL = Object.freeze({
  fileById: 'SELECT * FROM pipeline_files WHERE id = ?',
  fileByKey: 'SELECT * FROM pipeline_files WHERE step_id = ? AND port = ? AND idx = ?',
  filesOfRun: 'SELECT * FROM pipeline_files WHERE run_id = ? ORDER BY rowid',
  filesOfStep: 'SELECT * FROM pipeline_files WHERE step_id = ? ORDER BY port, idx',
  // The newest row of a run for a file where it lies (a consumer reads the hash by it).
  fileByPath: 'SELECT * FROM pipeline_files WHERE run_id = ? AND relay = ? AND path = ? ORDER BY rowid DESC LIMIT 1',
  // The same, in any run of a call tree (its root: root_run_id, else the run itself).
  fileByPathInRoot: `SELECT f.* FROM pipeline_files f JOIN pipeline_runs r ON r.id = f.run_id
    WHERE COALESCE(r.root_run_id, r.id) = ? AND f.relay = ? AND f.path = ? ORDER BY f.rowid DESC LIMIT 1`,
  // Rows a boot hashes again (the hashing of the last process ended with it).
  hashingFiles: "SELECT * FROM pipeline_files WHERE state = 'hashing' ORDER BY rowid",
  insertFile: `INSERT INTO pipeline_files (${FILE_COLUMNS}) VALUES (${named(FILE_COLUMNS)})`,
  deleteFilesOfRun: 'DELETE FROM pipeline_files WHERE run_id = ?',
  // A step that hands on a result again replaces its rows (the newer result counts).
  deleteFileByKey: 'DELETE FROM pipeline_files WHERE step_id = ? AND port = ? AND idx = ?',

  copyById: 'SELECT * FROM pipeline_file_copies WHERE id = ?',
  copyOf: 'SELECT * FROM pipeline_file_copies WHERE run_id = ? AND file_id = ?',
  copiesOfRun: 'SELECT * FROM pipeline_file_copies WHERE run_id = ? ORDER BY rowid',
  insertCopy: `INSERT INTO pipeline_file_copies (${COPY_COLUMNS}) VALUES (${named(COPY_COLUMNS)})`,
  deleteCopiesOfRun: 'DELETE FROM pipeline_file_copies WHERE run_id = ?',
});

export function createPipelineFileRepository(db) {
  const prepared = new Map();
  const stmt = (name) => {
    let found = prepared.get(name);
    if (!found) {
      found = db.prepare(PIPELINE_FILE_SQL[name]);
      prepared.set(name, found);
    }
    return found;
  };
  const updates = new Map();
  const update = (table, allowed, id, changes, at) => {
    const keys = Object.keys(changes);
    const bad = keys.filter((key) => !allowed.includes(key));
    if (bad.length) throw new Error(`${table}: ${bad.join(', ')} cannot be changed`);
    if (!keys.length) return { changes: 0 };
    const name = `${table}:${keys.join(',')}`;
    let found = updates.get(name);
    if (!found) {
      found = db.prepare(`UPDATE ${table} SET ${keys.map((key) => `${key} = @${key}`).join(', ')}, updated_at = @updated_at WHERE id = @id`);
      updates.set(name, found);
    }
    return found.run({ ...changes, id, updated_at: at });
  };

  return {
    fileById: (id) => stmt('fileById').get(id) || null,
    fileByKey: (stepId, port, idx) => stmt('fileByKey').get(stepId, port, idx) || null,
    filesOfRun: (runId) => stmt('filesOfRun').all(runId),
    filesOfStep: (stepId) => stmt('filesOfStep').all(stepId),
    fileByPath: (runId, relay, filePath) => stmt('fileByPath').get(runId, relay, filePath) || null,
    fileByPathInRoot: (rootId, relay, filePath) => stmt('fileByPathInRoot').get(rootId, relay, filePath) || null,
    hashingFiles: () => stmt('hashingFiles').all(),
    insertFile: (row) => stmt('insertFile').run(row),
    updateFile: (id, changes, at) => update('pipeline_files', FILE_MUTABLE, id, changes, at),
    deleteFilesOfRun: (runId) => stmt('deleteFilesOfRun').run(runId).changes,
    deleteFileByKey: (stepId, port, idx) => stmt('deleteFileByKey').run(stepId, port, idx).changes,

    copyById: (id) => stmt('copyById').get(id) || null,
    copyOf: (runId, fileId) => stmt('copyOf').get(runId, fileId) || null,
    copiesOfRun: (runId) => stmt('copiesOfRun').all(runId),
    insertCopy: (row) => stmt('insertCopy').run(row),
    updateCopy: (id, changes, at) => update('pipeline_file_copies', COPY_MUTABLE, id, changes, at),
    deleteCopiesOfRun: (runId) => stmt('deleteCopiesOfRun').run(runId).changes,
    transaction: (fn) => db.transaction(fn)(),
  };
}
