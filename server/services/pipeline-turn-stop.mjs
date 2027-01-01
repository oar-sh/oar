'use strict';

// The running turn of a step the run no longer wants (pipeline-engine.mjs): a
// run cancelled or stopped, and cancel_step. The step's handler stops its
// session's turn (`stopTurn(ctx)`; the agent and check handlers do it with
// relay_tool stop, pipeline-executors.mjs) and answers { outcome, acknowledgement,
// message, after? } or null (nothing to stop); `after`, a promise of the same,
// is what came of a send still out at the stop once it landed: recorded again
// then, while the run goes on. Until every stop of a run has answered,
// the run starts nothing new, its finally segment neither. What each stop came
// to is kept on the step (`turnStop` in read_run), told as change
// step_turn_stop and written to the relay's log; a session that ignored the
// stop (`ignored`), a prompt left queued on a paired relay (`not_withdrawn`)
// or a stop that failed is a warning there.

export const TURN_STOP_OUTCOMES = Object.freeze(['stopped', 'idle', 'ignored', 'not_withdrawn', 'failed']);
export const TURN_STOP_STATE = '__turnStop';

const SAYS = Object.freeze({
  stopped: 'its session stopped its turn',
  idle: 'its session ran no turn of it',
  ignored: 'its session did not stop its turn',
  not_withdrawn: 'its queued prompt was not withdrawn',
  failed: 'the stop of its turn failed',
});

export function createTurnStops({ repo, iso, json, parseJson, isMap, text, handlerOf, contextFor, later, schedule, tell, warn, log }) {
  const pending = new Map(); // run id -> the stops not answered yet

  const stopping = (runId) => (pending.get(runId) || 0) > 0;

  /** Asks the step's handler to stop its session's turn; true when one was asked. */
  function stopTurn(stepId) {
    const step = repo.stepById(stepId);
    if (!step || !text(step.conversation_id)) return false;
    const run = repo.runById(step.run_id);
    const handler = handlerOf(step, run);
    if (typeof handler?.stopTurn !== 'function') return false;
    const runId = step.run_id;
    pending.set(runId, (pending.get(runId) || 0) + 1);
    later(async () => {
      let result;
      try {
        result = await handler.stopTurn(contextFor(step, run));
      } catch (error) {
        result = { outcome: 'failed', message: String(error?.message || error) };
      }
      try {
        record(stepId, result);
        // A send still out at the stop: its turn's stop once it landed is recorded again then,
        // without holding the run.
        if (typeof result?.after?.then === 'function') {
          later(async () => {
            let then;
            try {
              then = await result.after;
            } catch (error) {
              then = { outcome: 'failed', message: String(error?.message || error) };
            }
            record(stepId, then);
          });
        }
      } finally {
        const left = (pending.get(runId) || 1) - 1;
        if (left > 0) pending.set(runId, left);
        else pending.delete(runId);
        schedule(runId);
      }
    });
    return true;
  }

  function record(stepId, result) {
    if (!isMap(result)) return;
    const row = repo.stepById(stepId);
    if (!row) return;
    const outcome = TURN_STOP_OUTCOMES.includes(result.outcome) ? result.outcome : 'failed';
    const entry = {
      outcome,
      at: iso(),
      ...(text(result.acknowledgement) ? { acknowledgement: text(result.acknowledgement) } : {}),
      ...(text(result.message) ? { message: text(result.message).slice(0, 300) } : {}),
    };
    repo.updateStep(row.id, { handler_json: json({ ...(parseJson(row.handler_json, {}) || {}), [TURN_STOP_STATE]: entry }) }, iso());
    const run = repo.runById(row.run_id);
    const line = `run ${run?.seq} step ${row.segment} (${row.id}): ${SAYS[outcome]} (session ${row.conversation_id}${entry.acknowledgement ? `, ${entry.acknowledgement}` : ''})${entry.message ? `: ${entry.message}` : ''}`;
    if (outcome === 'stopped' || outcome === 'idle') log(line);
    else warn(line);
    if (run) tell('step_turn_stop', run, repo.stepById(row.id));
  }

  return { stopTurn, stopping };
}
