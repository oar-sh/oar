'use strict';

// The resource line of a relay (migration 0063's pipeline_resource_waits):
// plain statements, no rules. The rules (who may take the slot, when the busy
// switch blocks it) are in services/pipeline-resources.mjs.
//
// A row is one step (or one paired relay's ticket) waiting for or holding a
// resource: queued, then granted, then released. Open rows (released_at NULL)
// form the line, served in queued_at order (rowid breaks ties). A local
// step's row joins its step and run, so the line can tell which waits can
// take the slot now (`step_state`, `run_state`; NULL for a ticket).

export const PIPELINE_RESOURCE_WAIT_SQL = Object.freeze({
  insert: `INSERT INTO pipeline_resource_waits (id, relay, resource, step_id, run_id, queued_at, granted_at, released_at)
    VALUES (@id, @relay, @resource, @step_id, @run_id, @queued_at, NULL, NULL)`,
  openOfStep: `SELECT * FROM pipeline_resource_waits WHERE step_id = ? AND resource = ? AND released_at IS NULL`,
  line: `
    SELECT w.*, w.rowid AS seq, s.state AS step_state, s.superseded_at AS step_superseded_at, r.state AS run_state
    FROM pipeline_resource_waits w
    LEFT JOIN pipeline_steps s ON s.id = w.step_id
    LEFT JOIN pipeline_runs r ON r.id = s.run_id
    WHERE w.relay = ? AND w.resource = ? AND w.released_at IS NULL
    ORDER BY w.queued_at, w.rowid`,
  grant: `UPDATE pipeline_resource_waits SET granted_at = ? WHERE id = ? AND released_at IS NULL AND granted_at IS NULL`,
  release: `UPDATE pipeline_resource_waits SET released_at = ? WHERE id = ? AND released_at IS NULL`,
  releaseOfStep: `UPDATE pipeline_resource_waits SET released_at = ? WHERE step_id = ? AND released_at IS NULL`,
  openAll: `SELECT * FROM pipeline_resource_waits WHERE released_at IS NULL ORDER BY queued_at, rowid`,
});

export function createPipelineResourceWaitRepository(db) {
  const prepared = new Map();
  const stmt = (name) => {
    let found = prepared.get(name);
    if (!found) {
      found = db.prepare(PIPELINE_RESOURCE_WAIT_SQL[name]);
      prepared.set(name, found);
    }
    return found;
  };
  return {
    transaction: (fn) => db.transaction(fn)(),
    insert: (row) => stmt('insert').run(row),
    openOfStep: (stepId, resource) => stmt('openOfStep').get(stepId, resource) || null,
    line: (relay, resource) => stmt('line').all(relay, resource),
    grant: (id, at) => stmt('grant').run(at, id).changes > 0,
    release: (id, at) => stmt('release').run(at, id).changes > 0,
    releaseOfStep: (stepId, at) => stmt('releaseOfStep').run(at, stepId).changes,
    openAll: () => stmt('openAll').all(),
  };
}
