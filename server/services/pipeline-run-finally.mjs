'use strict';

// The finally segment of a pipeline run (pipeline-engine.mjs): the segment a
// cancelled or stopped run still runs once before it ends. The engine passes
// its own functions in `deps` and calls these through the object returned.

import { FINALLY_REFUSED_TYPES, PIPELINE_PAUSED_WAIT } from '../../shared/pipeline-properties.mjs';

export function createRunFinally(deps) {
  const {
    repo, iso, json, text, isMap, parseJson, scopeKey, ACTIVE_STEP_STATES,
    runRevision, graphOf, planOf, counters, currentSteps, holdsOf, holding, holdReason, dropHolds,
    cancelStep, failStep, callHandler, insertStep, resolveInputs, beforeStart, startStep, endStep, endRun, tell, schedule, stopTurn,
  } = deps;

  // -- finally: the segment a cancelled or stopped run still runs ----------------------

  /** The run's `finally:` segment, or null (none, or one the check refuses). */
  function finallyOf(run) {
    const key = text(runRevision(run).model?.finally);
    const graph = graphOf(run);
    if (!key || !graph.has(key) || planOf(run).bodyOf.has(key) || FINALLY_REFUSED_TYPES.includes(graph.segment(key)?.type)) return null;
    return key;
  }

  /** How a run that runs its finally segment ends: { state, error, actor, segment }, or null. */
  function endingOf(run) {
    const value = counters(run).ending;
    return isMap(value) ? value : null;
  }

  /**
   * Cancel and stop: the run ends as `state`, after its finally segment ran
   * once with the outputs there are so far. A finally segment whose step
   * already ended (it ran where the graph puts it) is not started again; a
   * missing required input skips it. Every other active step is cancelled,
   * its session's turn stopped (stopTurn); the finally step starts once those
   * stops have answered (advance waits for them).
   */
  function endOrFinally(run, state, error, actor) {
    const key = finallyOf(run);
    let current = currentSteps(repo.stepsOfRun(run.id));
    let row = key ? current.get(scopeKey(key, '')) : null;
    if (!key || (row && !ACTIVE_STEP_STATES.includes(row.state))) return endRun(run, state, error, actor);
    const ending = { state, error, actor, segment: key };
    // The finally step itself waits on its card or stalls (that card's Stop, the stall card's Stop run): it is cut, not kept.
    const stuck = row && (row.state === 'held' || holdsOf(run).some((entry) => entry.kind === 'stall' && entry.stepId === row.id));
    repo.updateRun(run.id, { state: 'running', wait_reason: endingReason(ending), counters_json: json({ ...counters(run), ending }) }, iso());
    // Every hold but the finally step's own card and stall entry ends (its card withdrawn, onHoldEnded told).
    dropHolds(run.id, (entry) => !(row && entry.stepId === row.id && ['step', 'stall'].includes(entry.kind)));
    for (const other of repo.stepsOfRun(run.id)) {
      const fresh = repo.stepById(other.id);
      if (fresh.id !== row?.id && !fresh.superseded_at && ACTIVE_STEP_STATES.includes(fresh.state)) cancelStep(fresh, {}, { stopTurn: true });
    }
    if (!row) {
      current = currentSteps(repo.stepsOfRun(run.id));
      const fresh = repo.runById(run.id);
      const { problems } = resolveInputs(fresh, { segment: key, item_key: '', parent_step_id: null, rev: fresh.rev }, current);
      const missing = problems.filter((problem) => problem.code === 'input_missing').map((problem) => problem.message);
      row = insertStep(fresh, missing.length
        ? { segment: key, state: 'skipped', error: { code: 'input_missing', message: `finally segment skipped: ${missing.join('; ')}`.slice(0, 2000) } }
        : { segment: key });
    }
    tell('run_ending', repo.runById(run.id), row, { actor, to: state });
    if (stuck) cutFinally(repo.runById(run.id), ending, { code: `${error.code === 'stopped' ? 'stopped' : 'cancelled'}_by_control`, message: 'the finally step was held or stalled when the run ended; cut short' });
    schedule(run.id);
    return repo.runById(run.id);
  }

  /** Stop on a run that ends: the finally step is cut short (failed, its turn stopped, its handler told, its card and stall entry gone); the run then ends. */
  function cutFinally(run, ending, error = { code: 'stopped_by_control', message: 'the finally segment was cut short by stop' }) {
    const row = currentSteps(repo.stepsOfRun(run.id)).get(scopeKey(ending.segment, ''));
    if (row && ACTIVE_STEP_STATES.includes(row.state)) {
      if (row.state === 'running' || row.state === 'held') {
        stopTurn(row.id);
        callHandler(row.id, 'cancel');
      }
      failStep(repo.stepById(row.id), error);
    }
    schedule(run.id);
  }

  const endingReason = (ending) => `${ending.error?.code === 'stopped' ? 'stopped' : 'cancelled'}: running finally segment ${ending.segment}`;

  /** advance() for a run that ends: start the finally step, or end the run once it has ended. */
  function advanceFinally(run, ending) {
    const row = currentSteps(repo.stepsOfRun(run.id)).get(scopeKey(ending.segment, ''));
    if (!row || !ACTIVE_STEP_STATES.includes(row.state)) {
      const error = parseJson(row?.error_json, null);
      const outcome = row ? { segment: row.segment, step: row.id, state: row.state, ...(error ? { error: { code: error.code, message: error.message } } : {}) } : { segment: ending.segment, state: 'missing' };
      return endRun(run, ending.state, { ...ending.error, finally: outcome }, ending.actor || null);
    }
    // As in advance(): the finally step's own card (ctx.hold) makes the run hold for the owner.
    const holds = holdsOf(run).filter((entry) => entry.kind === 'step' && entry.stepId === row.id);
    const wanted = holding(holds) ? 'holding' : 'running';
    const reason = wanted === 'holding' ? `${endingReason(ending)}; ${holdReason(holds)}` : endingReason(ending);
    if (wanted !== run.state || (run.wait_reason || null) !== reason) {
      repo.updateRun(run.id, { state: wanted, wait_reason: reason }, iso());
      if (wanted !== run.state) tell(wanted === 'holding' ? 'run_holding' : 'run_resumed', repo.runById(run.id));
    }
    if (row.state !== 'ready' && row.state !== 'waiting') return;
    const wait = beforeStart(row, run);
    // A paused project: it is skipped, not waited for, so the run ends now.
    if (String(wait || '').startsWith(PIPELINE_PAUSED_WAIT)) {
      const why = wait.slice(PIPELINE_PAUSED_WAIT.length).split(', the step')[0].trim();
      endStep(row, 'skipped', { error_json: json({ code: 'project_paused', message: `finally segment skipped: project ${why}` }) });
      return schedule(run.id);
    }
    if (wait) {
      if (row.state !== 'waiting' || row.wait_reason !== wait) {
        repo.updateStep(row.id, { state: 'waiting', wait_reason: wait }, iso());
        tell('step_waiting', run, repo.stepById(row.id));
      }
      return;
    }
    startStep(run, row, currentSteps(repo.stepsOfRun(run.id)));
  }

  return { finallyOf, endingOf, endOrFinally, cutFinally, advanceFinally };
}
