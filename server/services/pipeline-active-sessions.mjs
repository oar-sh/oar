'use strict';

// Which sessions work for a pipeline right now: a session runs a step of a
// run that has not ended (the step running, held or waiting, not superseded;
// the run queued, running or holding). The conversation list and a
// conversation's detail carry it as `pipelineActive`; the engine's socket
// payloads (pipelines_changed, action 'run') carry a run's sessions as
// `sessions`, so the browsers move the pill without asking again.
//
// `pipelineActive`: [{ pipelineId, pipelineKey, title, runId, run }], the
// oldest run first, one entry per run; null for none.

const LIVE_STEP = `s.state IN ('waiting', 'running', 'held') AND s.superseded_at IS NULL`;
const LIVE_RUN = `r.state IN ('queued', 'running', 'holding')`;

export const PIPELINE_ACTIVE_SESSIONS_SQL = Object.freeze({
  all: `
    SELECT s.conversation_id AS conversation_id, r.id AS run_id, r.seq AS seq, r.pipeline_id AS pipeline_id,
      p.key AS pipeline_key, p.title AS title
    FROM pipeline_steps s
    JOIN pipeline_runs r ON r.id = s.run_id
    LEFT JOIN pipelines p ON p.id = r.pipeline_id
    WHERE s.conversation_id IS NOT NULL AND ${LIVE_STEP} AND ${LIVE_RUN}
    ORDER BY r.created_at, r.seq, s.rowid`,
  ofRun: `
    SELECT s.conversation_id AS conversation_id
    FROM pipeline_steps s
    JOIN pipeline_runs r ON r.id = s.run_id
    WHERE s.run_id = ? AND s.conversation_id IS NOT NULL AND ${LIVE_STEP} AND ${LIVE_RUN}
    ORDER BY s.rowid`,
});

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** Rows of PIPELINE_ACTIVE_SESSIONS_SQL.all → Map conversationId → pipelineActive. */
export function activePipelinesBySession(rows = []) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const conversationId = text(row?.conversation_id);
    const runId = text(row?.run_id);
    const pipelineId = text(row?.pipeline_id);
    if (!conversationId || !runId || !pipelineId) continue;
    const list = out.get(conversationId) || [];
    if (list.some((entry) => entry.runId === runId)) continue;
    const seq = Number(row.seq);
    list.push({
      pipelineId,
      pipelineKey: text(row.pipeline_key) || pipelineId,
      title: text(row.title),
      runId,
      run: Number.isInteger(seq) && seq > 0 ? seq : null,
    });
    out.set(conversationId, list);
  }
  return out;
}

/**
 * The reads, on `db`. A database without the pipeline tables (or a broken
 * read) answers nothing: the list and the socket go on without the pill.
 */
export function createPipelineActiveSessions(db, { warn = () => {} } = {}) {
  const prepared = new Map();
  // Said once: a database without the tables would say it on every read.
  let told = false;
  const warnOnce = (message) => {
    if (told) return;
    told = true;
    warn(message);
  };
  const stmt = (name) => {
    if (!prepared.has(name)) prepared.set(name, db.prepare(PIPELINE_ACTIVE_SESSIONS_SQL[name]));
    return prepared.get(name);
  };
  return {
    /** Map conversationId → pipelineActive, for every session working for a run now. */
    bySession() {
      try {
        return activePipelinesBySession(stmt('all').all());
      } catch (error) {
        warnOnce(`could not read the pipelines' sessions: ${error?.message || error}`);
        return new Map();
      }
    },
    /** The sessions working for `runId` now, each once; [] once the run ended. */
    ofRun(runId) {
      try {
        return [...new Set(stmt('ofRun').all(String(runId || '')).map((row) => text(row.conversation_id)).filter(Boolean))];
      } catch (error) {
        warnOnce(`could not read the run's sessions: ${error?.message || error}`);
        return [];
      }
    },
  };
}
