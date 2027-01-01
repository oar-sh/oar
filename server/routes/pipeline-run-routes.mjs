'use strict';

// The Pipelines view's run viewer: a pipeline's runs, one run with
// its steps, and a step's log tail, read from the run engine
// (pipeline-engine.mjs), and the person's answer to a held run. For the
// browser only: an agent token, and another relay's request, are refused
// (agents get read_run and control_run).
//
//   GET /api/pipelines/:pipelineId/runs      the runs, newest first
//                                            (`?before=<seq>&limit=&states=a,b`);
//                                            a child run has `parent`
//   GET /api/pipelines/:pipelineId/runs/:runId
//                                            one run with every step row and
//                                            `tree`, the call tree it is in
//   GET /api/pipelines/:pipelineId/runs/:runId/steps/:stepId/log
//                                            the step's run log, its last
//                                            lines (`?lines=`); { exists:
//                                            false } while it has none
//   POST /api/pipelines/:pipelineId/runs/:runId/holds/:holdId/answer
//                                            { choice?, answer? }: answers a
//                                            gate or failure hold as its card
//                                            would (the card closes too); a
//                                            hold already answered or gone
//                                            is 409 PIPELINE_HOLD_GONE
//   POST /api/pipelines/:pipelineId/runs/:runId/control
//                                            { action, step? }: pause, resume,
//                                            cancel, stop or retry_step, as
//                                            control_run does them; a run
//                                            that cannot is 409 PIPELINE_RUN_STATE
//
// withRunFacts() adds each pipeline's run facts to the editor's list
// (GET /api/pipelines): `runs: { last, queued, queueCap, full }`.
//
// A step's run log is `<data>/pipelines/runs/<run>/<step>.log`.
// A refusal is { ok: false, error, code, details } with the engine's status.

import path from 'node:path';

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { readRemoteRelayRequest } from '../services/remote-relay-inbound.mjs';
import { notPerson } from '../services/relay-principal.mjs';
import { PipelineError } from '../services/pipeline-service.mjs';
import { PIPELINE_RUN_ERRORS, PipelineRunError } from '../services/pipeline-engine.mjs';
import { readTail } from '../services/task-output-service.mjs';

export const PIPELINE_RUN_ROUTE_PATHS = Object.freeze({
  runs: '/api/pipelines/:pipelineId/runs',
  run: '/api/pipelines/:pipelineId/runs/:runId',
  stepLog: '/api/pipelines/:pipelineId/runs/:runId/steps/:stepId/log',
  holdAnswer: '/api/pipelines/:pipelineId/runs/:runId/holds/:holdId/answer',
  control: '/api/pipelines/:pipelineId/runs/:runId/control',
});

/** The run controls the run view has buttons for. */
export const PIPELINE_RUN_VIEW_CONTROLS = Object.freeze(['pause', 'resume', 'cancel', 'stop', 'retry_step', 'set_segment']);

export const PIPELINE_RUN_LOG_LINES = Object.freeze({ default: 80, max: 400 });

// Run and step ids are the engine's own (`run_…`, `stp_…`); nothing else
// reaches a file name.
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const toText = (value) => (typeof value === 'string' ? value.trim() : '');

/** The file a step's run log is in, or null for ids that are not the engine's. */
export function stepLogPath(dataDir, runId, stepId) {
  if (!dataDir || !ID_RE.test(String(runId || '')) || !ID_RE.test(String(stepId || ''))) return null;
  return path.join(dataDir, 'pipelines', 'runs', runId, `${stepId}.log`);
}

const NO_RUNS = Object.freeze({ last: null, queued: 0, queueCap: null, full: false });

/**
 * The pipeline list with each row's `runs`: its newest run ({ seq, state, at }
 * or null), its queued top runs, its queue_cap and whether the queue is full.
 * Without an engine, or when the facts cannot be read, the rows stay as they are.
 */
export function withRunFacts(pipelines, engine, logger = console) {
  if (!engine) return pipelines;
  let facts;
  try {
    facts = engine().runFacts();
  } catch (error) {
    try {
      logger?.warn?.(`[pipelines] run facts failed: ${String(error?.code || error?.name || 'error')}`);
    } catch {}
    return pipelines;
  }
  return pipelines.map((row) => ({ ...row, runs: facts.get(row.id) || NO_RUNS }));
}

/** `?states=a,b` as a list, or null. */
function statesOf(value) {
  const list = (Array.isArray(value) ? value.join(',') : String(value || '')).split(',').map((item) => item.trim()).filter(Boolean);
  return list.length ? list : null;
}

/**
 * @param {object} app      express app (or a test double)
 * @param {object} options
 * @param {Function} options.auth
 * @param {Function} options.engine    () => the run engine, made on first use
 * @param {Function} [options.dataDir] () => the relay's data directory
 * @param {object} [options.remoteRelayInbound]
 */
export function registerPipelineRunRoutes(app, {
  auth,
  engine,
  // () => the executors (pipeline-executors.mjs): set_segment's setSegment.
  executors = () => null,
  dataDir = () => null,
  remoteRelayInbound = null,
  readLogTail = readTail,
  logger = console,
} = {}) {
  function refuseRemote(req, res) {
    const request = readRemoteRelayRequest(req, remoteRelayInbound || {});
    if (!notPerson(req, request)) return false;
    res.status(403).json({ ok: false, error: 'Pipeline runs are read and answered by this relay\'s user here; agents use the relay_tool.', code: REMOTE_RELAY_ERROR_CODES.forbidden });
    return true;
  }

  function handle(what, run) {
    return async (req, res) => {
      if (refuseRemote(req, res)) return;
      try {
        res.json(await run(req));
      } catch (error) {
        if (error instanceof PipelineRunError || error instanceof PipelineError) {
          res.status(error.status).json({ ok: false, error: error.message, code: error.code, details: error.details });
          return;
        }
        try {
          logger?.warn?.(`[pipelines] ${what} failed: ${String(error?.code || error?.name || 'error')}`);
        } catch {}
        res.status(500).json({ ok: false, error: 'The run could not be read on this relay; see its server log.', code: REMOTE_RELAY_ERROR_CODES.internal });
      }
    };
  }

  // The run, when it is one of this pipeline's (by id or key).
  function runOf(req) {
    const answer = engine().readRun(toText(req.params.runId));
    const ref = toText(req.params.pipelineId);
    if (answer.run.pipelineId !== ref && answer.run.pipelineKey !== ref) {
      throw new PipelineRunError(PIPELINE_RUN_ERRORS.runNotFound, 'no such run in this pipeline', { run: answer.run.id });
    }
    return answer;
  }

  // A child run's row names its parent run ({ ...link, stepId }), read once per parent.
  function withParents(runs) {
    const parents = new Map();
    return runs.map((run) => {
      if (!run.parentRunId) return run;
      if (!parents.has(run.parentRunId)) parents.set(run.parentRunId, engine().runRef(run.parentRunId));
      const parent = parents.get(run.parentRunId);
      return parent ? { ...run, parent: { ...parent, stepId: run.parentStepId } } : run;
    });
  }

  app.get(PIPELINE_RUN_ROUTE_PATHS.runs, auth, handle('runs', (req) => {
    const answer = engine().listRuns({
      pipeline: toText(req.params.pipelineId),
      states: statesOf(req.query?.states),
      ...(req.query?.limit ? { limit: Number(req.query.limit) } : {}),
      ...(req.query?.before ? { before: Number(req.query.before) } : {}),
    });
    return { ok: true, ...answer, runs: withParents(answer.runs) };
  }));

  app.get(PIPELINE_RUN_ROUTE_PATHS.run, auth, handle('run', (req) => {
    const answer = runOf(req);
    return { ok: true, ...answer, tree: engine().runTree(answer.run.id) };
  }));

  app.get(PIPELINE_RUN_ROUTE_PATHS.stepLog, auth, handle('step log', async (req) => {
    const { run, steps } = runOf(req);
    const step = steps.find((row) => row.id === toText(req.params.stepId));
    if (!step) throw new PipelineRunError(PIPELINE_RUN_ERRORS.stepNotFound, 'no such step in this run', { step: toText(req.params.stepId) });
    const file = stepLogPath(dataDir(), run.id, step.id);
    const lines = Math.min(Math.max(1, Number(req.query?.lines) || PIPELINE_RUN_LOG_LINES.default), PIPELINE_RUN_LOG_LINES.max);
    const tail = file ? await readLogTail(file, { lines }) : null;
    if (!tail?.ok) return { ok: true, stepId: step.id, exists: false };
    return { ok: true, stepId: step.id, exists: true, text: tail.text, size: tail.size, hasMoreBefore: !!tail.hasMoreBefore };
  }));

  app.post(PIPELINE_RUN_ROUTE_PATHS.holdAnswer, auth, handle('hold answer', (req) => {
    const { run } = runOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    return engine().answerHold(run.id, toText(req.params.holdId), {
      choice: typeof body.choice === 'string' ? body.choice : '',
      answer: typeof body.answer === 'string' ? body.answer : '',
    });
  }));

  app.post(PIPELINE_RUN_ROUTE_PATHS.control, auth, handle('run control', (req) => {
    const { run } = runOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = toText(body.action);
    if (!PIPELINE_RUN_VIEW_CONTROLS.includes(action)) {
      throw new PipelineRunError(PIPELINE_RUN_ERRORS.invalid, `action must be one of ${PIPELINE_RUN_VIEW_CONTROLS.join(', ')}`, { field: 'action' });
    }
    if (action === 'set_segment') {
      const set = executors()?.setSegment;
      if (!set) throw new PipelineRunError(PIPELINE_RUN_ERRORS.invalid, 'set_segment is unavailable on this relay', { field: 'action' });
      const text = (key) => (body[key] == null ? undefined : toText(body[key]));
      return { ok: true, runId: run.id, action, ...set(run.id, { segment: toText(body.segment), model: text('model'), effort: text('effort'), delete: body.delete === true, actor: { kind: 'person' } }) };
    }
    const step = toText(body.step);
    engine().controlRun(run.id, { action, ...(step ? { step } : {}), actor: { kind: 'person' } });
    return { ok: true, runId: run.id, action };
  }));
}
