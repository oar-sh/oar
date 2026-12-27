'use strict';

// The pipeline engine: runs and steps,
// sequencing, step results, the failure policy, the queue and `parallel`,
// paused and autostart, restart recovery and the change events. It moves a
// run from segment to segment; segment handlers do the steps.
//
// State lives in the tables of migration 0062 (repositories/pipeline-run-
// repository.mjs); every transition is a synchronous write, so two events
// never interleave inside one. Handler calls (start, onEvent, cancel,
// restore) are made after the transition that asked for them, never inside
// it, and their ctx calls are transitions of their own. After every
// transition the run is advanced: segments whose inputs are there get a
// step, and ready steps start up to the run's step limit.
//
// Revisions: a run is pinned to the head revision when it is triggered and
// re-pinned to the head when it starts; runRevision(run) is the one read of
// that pin and applies to new attempts. A child run is never
// re-pinned: it takes its revision from its root's pins_json, written when
// the root starts. A step records the revision it
// started on (`rev`), and a started step reads only that one. With its
// revision a run takes the newest revision of each of the pipeline's own
// scripts its segments name (`scripts_json`, { <name>: { id, rev } }); a
// retry in the same run and a restart keep that code. A root's pins_json
// holds those of every pipeline in its tree too (`scripts`, by pipeline id),
// and a child takes them at its start.
//
// Holds: `hold_json` is a list of entries { id, kind, stepId, itemKey,
// cardId, cardDeferred, dismissed, pending, options, target, since, gate }. The run
// holds while an entry is not pending; a pause asked while a step runs is a
// pending entry that the next step boundary turns into a hold.
//
// Handlers: SEGMENT_HANDLERS[type] = { start(ctx), onEvent(ctx, event),
// cancel(ctx), restore(ctx), onResult?(ctx, outputs, { note }) }. onResult,
// when given, takes a step_result whose outputs passed the port checks
// instead of the engine: it is called synchronously and must decide with
// ctx.complete(outputs, options) or ctx.fail({ code, message, findings });
// its return value is not read. A throw, or a step it leaves running, fails
// the attempt (handler_error). restore must read its turn first (finished:
// handle it as that turn's end; still running: attach again). A run whose
// pipeline uses a type without a handler is skipped at trigger. Handlers
// filter turn_end by their own queue message id (event.data.queueMessageIds).
//
// Hooks (use({...}); each a list called in order): beforeStart(step, run) ->
// null | { wait } (`last: true` puts it after the others: a hook that takes
// a resource asks only once every other hook let the step start, so it never
// holds the resource while the step waits for something else),
// onStepStarted, onStepSession (ctx.setSession named another
// conversation), onStepEnded, onRunEnded (at least once:
// a boot runs them again for rows not settled), onStall with stallAfterMs,
// beforeOwnerCard(step, card, run) -> null | { defer, note } (not asked for
// an owner_gate step's card; a note without defer goes into the card),
// onHoldEnded(hold, run, { actor }) (a failure or route-loop hold ended
// short of the run's end; actor is the control's, or null), beforeResult(step, outputs, { ports, run }) ->
// null | { outputs, problems }: after the port checks, before the result is
// taken; outputs replace the step's, problems refuse it like a port check.

import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';

import { PIPELINE_SEGMENT_TYPE, runOutputs } from '../../shared/pipeline-calls.mjs';
import { WAIT_CONTROL_TYPE, controlPortType, controlWaitText, declaredControl, switchInput, switchValue } from '../../shared/pipeline-controls.mjs';
import { parsePipelineText } from '../../shared/pipeline-format.mjs';
import { scriptUses } from '../../shared/pipeline-local-segments.mjs';
import { FANOUT_ITEM_PORTS, FANOUT_TYPE, JOIN_TYPE, compareItemKeys, fanoutPlan, itemKeyOf, readItemKey } from '../../shared/pipeline-fanout.mjs';
import { checkPortValue, readSegmentInput, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { FINALLY_REFUSED_TYPES } from '../../shared/pipeline-properties.mjs';
import { createPipelineRunRepository } from '../repositories/pipeline-run-repository.mjs';
import { createPipelineActiveSessions } from './pipeline-active-sessions.mjs';
import { fanoutState, gatherJoin, itemProgress, progressText, withDropped } from './pipeline-fanout.mjs';
import { pipelineGraph } from './pipeline-graph.mjs';
import { SKIPPED_AFTER_FAILURE, failureMaySkip, skippedAfterFailure, skippedByPolicy, skipsOnFailure } from './pipeline-relay-offline.mjs';

export const PIPELINE_RUN_ID_PREFIX = 'run_';
export const PIPELINE_STEP_ID_PREFIX = 'stp_';
export const PIPELINE_TRIGGER_KINDS = Object.freeze(['manual', 'agent', 'schedule', 'webhook', 'event', 'pipeline', 'chat', 'mail']);
export const PIPELINE_CONTROL_ACTIONS = Object.freeze(['pause', 'resume', 'cancel', 'retry_step', 'send_back', 'stop', 'cancel_step', 'continue', 'retry_item', 'drop_item', 'keep_waiting']);
export const PIPELINE_CARD_SYSTEM = 'pipeline_hold';
// A stalled step's card (Keep waiting / Cancel step / Stop run); its hold entry does not hold the run.
export const PIPELINE_STALL_SYSTEM = 'pipeline_stall';
// An owner_gate step's own card: no beforeOwnerCard hook defers it.
export const PIPELINE_GATE_SYSTEM = 'pipeline_gate';
export const PIPELINE_CHANGED_SOCKET_EVENT = 'pipelines_changed';
// `stall` (the pipeline_stall card) is shown but does not hold the run.
export const PIPELINE_HOLD_KINDS = Object.freeze(['failure', 'route_loop', 'step', 'paused', 'pipeline_paused', 'stall']);

export const PIPELINE_ENGINE_LIMITS = Object.freeze({
  stepResult: 64 * 1024,
  runInputs: 256 * 1024,
  routeLoops: 20,
  refusals: 5,
  sendBackOptions: 6,
  runsPage: 20,
  runsPageMax: 200,
  // The runs a call tree shows; a root's tree holds at most this many.
  runTree: 1000,
  stallCheckMs: 60_000,
  deadlineGraceMs: 2 * 60_000,
});

// The defaults the engine reads when the file leaves a property out.
export const PIPELINE_ENGINE_DEFAULTS = Object.freeze({
  autostart: true,
  parallel: 1,
  queueCap: 10,
  retries: 0,
  then: 'stop',
  maxSendbacks: 2,
  // run.max_steps, read from the run's pin.
  stepLimit: 4,
  maxParallel: 4,
  maxItems: 100,
});

export const PIPELINE_RUN_ERRORS = Object.freeze({
  runNotFound: 'PIPELINE_RUN_NOT_FOUND',
  stepNotFound: 'PIPELINE_STEP_NOT_FOUND',
  stepNotRunning: 'PIPELINE_STEP_NOT_RUNNING',
  stepNotYours: 'PIPELINE_STEP_NOT_YOURS',
  stepTooBig: 'PIPELINE_STEP_TOO_BIG',
  stepOutputs: 'PIPELINE_STEP_OUTPUTS',
  runState: 'PIPELINE_RUN_STATE',
  invalid: 'PIPELINE_RUN_INVALID',
  holdGone: 'PIPELINE_HOLD_GONE',
});

const STATUS = Object.freeze({
  PIPELINE_RUN_NOT_FOUND: 404,
  PIPELINE_STEP_NOT_FOUND: 404,
  PIPELINE_STEP_NOT_RUNNING: 409,
  PIPELINE_STEP_NOT_YOURS: 403,
  PIPELINE_STEP_TOO_BIG: 413,
  PIPELINE_STEP_OUTPUTS: 422,
  PIPELINE_RUN_STATE: 409,
  PIPELINE_RUN_INVALID: 400,
  PIPELINE_HOLD_GONE: 409,
});

export class PipelineRunError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'PipelineRunError';
    this.code = code;
    this.status = STATUS[code] || 400;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, status: this.status, message: this.message, details: this.details };
  }
}

function fail(code, message, details) {
  throw new PipelineRunError(code, message, details);
}

const ACTIVE_STEP_STATES = Object.freeze(['ready', 'waiting', 'running', 'held']);
// Step error codes of a placeholder that cannot be filled: they hold the run, never retry or send back.
const TEMPLATE_ERROR_CODES = Object.freeze(['placeholder', 'executor_placeholder']);
const ENDED_RUN_STATES = Object.freeze(['succeeded', 'failed', 'cancelled', 'skipped']);
// A run held only on these steps' answers takes no `parallel` slot.
const GATE_SEGMENT_TYPES = Object.freeze(['owner_gate', 'maintainer_gate']);
// A step's deadline that comes during a storage hold is tried again this much later.
const HELD_RETRY_MS = 30_000;
// read_run compact: a step's error message is clipped to this many characters.
const COMPACT_ERROR_CHARS = 300;
// Hold kinds tied to one step row; they end when the row is superseded.
const SUPERSEDED_HOLD_KINDS = Object.freeze(['failure', 'route_loop', 'step', 'stall']);
// Hold kinds the owner answers on a card (or in the run view).
const CARD_HOLD_KINDS = Object.freeze(['failure', 'route_loop', 'step', 'stall']);
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const json = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
const digest = (value) => createHash('sha256').update(String(value)).digest('hex');
function parseJson(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
const utf8Bytes = (value) => Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
const scopeKey = (segment, itemKey = '') => `${segment}\u0000${itemKey}`;
const counterKey = (segment, itemKey = '') => `${segment}|${itemKey}`;
const ordinal = (n) => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;

/**
 * What in a step's outputs does not fit its segment's output ports:
 * [{ code, message }]. Every port check of a result goes through here.
 * For step_result a problem refuses the call (so
 * the agent fixes it in the same turn; a turn that ends without an accepted
 * result is a failed attempt); for outputs a handler hands in it is a
 * failed attempt at once.
 */
export function checkStepOutputs(segment, outputs, schemas = {}, model = null) {
  const problems = [];
  // With the model, a join's list ports are derived from its wiring.
  const ports = segmentOutputPorts(segment, model);
  const known = new Set(ports.map((port) => port.name));
  for (const key of Object.keys(outputs)) {
    if (!known.has(key)) problems.push({ code: 'port_unknown', message: `output ${key}: the segment has no such output port (ports: ${[...known].join(', ') || 'none'})` });
  }
  for (const port of ports) {
    const value = outputs[port.name];
    if (value === undefined) {
      if (port.required !== false && port.default === undefined) problems.push({ code: 'port_missing', message: `output ${port.name} is required` });
      continue;
    }
    for (const problem of checkPortValue(port, value, { schemas, at: `output ${port.name}` })) problems.push(problem);
  }
  return problems;
}

// A port's limits on what this relay measures of a file itself.
const MEASURED_FILE_LIMITS = Object.freeze(['maxBytes', 'mime', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight']);

/**
 * checkPortValue's `measure` from this relay's own look at a file,
 * `measureFile(ref)` (pipeline-files.mjs measureRef): null for none. A local
 * ref on a port with a size, type or pixel limit is checked on what the
 * relay read from the file, never on its claims; a file it cannot read
 * there is refused; a relative path, or one outside the folders the relay
 * reads here, waits for the step: those limits are checked on the file's
 * registry row there (its working directory places it). Another relay's
 * ref keeps its claims.
 */
export function fileMeasure(measureFile) {
  if (typeof measureFile !== 'function') return null;
  return (ref, { constraints = {} } = {}) => {
    if (!MEASURED_FILE_LIMITS.some((name) => constraints[name] !== undefined)) return null;
    let seen;
    try {
      seen = measureFile(ref);
    } catch {
      seen = { ok: false, code: 'unreadable', message: 'cannot be read' };
    }
    if (!seen) return null;
    if (!seen.ok) return seen.code === 'relative' || seen.code === 'outside' ? { later: true } : { refused: `${ref.path} ${seen.message || seen.code}` };
    const out = { ...ref };
    for (const field of ['bytes', 'mime', 'width', 'height']) {
      if (seen[field] === null || seen[field] === undefined) delete out[field];
      else out[field] = seen[field];
    }
    return { ref: out };
  };
}

/**
 * The pipeline's input values with their defaults, and what does not fit:
 * { values, problems }. `measure`: fileMeasure's, for this relay's files.
 */
export function checkRunInputs(model, given, { measure = null } = {}) {
  const problems = [];
  const values = {};
  const ports = Array.isArray(model?.inputs) ? model.inputs.filter(isMap) : [];
  const inputs = isMap(given) ? given : {};
  const names = new Set(ports.map((port) => port.name));
  for (const key of Object.keys(inputs)) {
    if (!names.has(key)) problems.push({ code: 'input_unknown', message: `input ${key}: the pipeline has no such input` });
  }
  const schemas = isMap(model?.schemas) ? model.schemas : {};
  for (const port of ports) {
    const value = inputs[port.name] !== undefined ? inputs[port.name] : port.default;
    if (value === undefined) {
      if (port.required !== false) problems.push({ code: 'input_missing', message: `input ${port.name} is required` });
      continue;
    }
    // A file of this relay is checked on what the relay measures (`measure`), another relay's on its claims;
    // the registry row is checked again at the step (files.checkFileRef). The value goes on as given.
    for (const problem of checkPortValue(port, value, { schemas, at: `input ${port.name}`, measure })) problems.push(problem);
    values[port.name] = value;
  }
  return { values, problems };
}

/** A step's relay as the engine compares it: '' for this relay ('', 'self', 'this' or its id), else the id. */
export function stepRelayId(relay, selfRelayId) {
  const id = text(relay);
  return !id || id === 'self' || id === 'this' || id === text(selfRelayId) ? '' : id;
}

/** A pipeline whose executors include one permanent session runs serially. */
export function hasPermanentExecutor(model) {
  if (model?.executor?.kind === 'permanent') return true;
  return Object.values(isMap(model?.segments) ? model.segments : {}).some((segment) => segment?.executor?.kind === 'permanent');
}

/**
 * @param {object} options
 * @param {object} options.db              better-sqlite3 database (0061 and 0062 applied)
 * @param {object} options.pipelines       the pipeline service (read, revision)
 * @param {string} [options.selfRelayId]   this relay's id (a step without a relay runs here)
 * @param {object} [options.bus]           pipeline-events.mjs bus; the engine listens on it
 * @param {object} [options.cards]         { raise(card) -> askId|null, withdraw(askId), status(askId) -> { status, choice, answer, conversationId } | null }
 * @param {Function} [options.emit]        socket emit(event, payload)
 * @param {Function} [options.onChange]    relay events: onChange(detail, { level: 'run'|'step' })
 * @param {Function} [options.liveConversationId] follows compacted_into to the live conversation id
 * @param {Function} [options.sessionActivity]    a session's last activity (ms) from the activity tracker, or null
 * @param {Function} [options.measureFile]        (ref) => this relay's own look at a file ref (pipeline-files.mjs measureRef), or null
 */
export function createPipelineEngine({
  db,
  repository = createPipelineRunRepository(db),
  pipelines,
  selfRelayId = '',
  bus = null,
  cards = null,
  emit = null,
  onChange = null,
  // The sub-pipeline calls (server/services/pipeline-calls.mjs); without them a run calls nothing.
  calls = null,
  liveConversationId = (id) => id,
  sessionActivity = () => null,
  measureFile = null,
  now = () => Date.now(),
  randomId = (prefix) => `${prefix}${randomBytes(9).toString('base64url')}`,
  timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
  },
  // The storage hold: while true no run advances, no deadline fires and no
  // stall is told (each writes); poke() after it advances what waited.
  isHeld = () => false,
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineEngine needs db');
  if (!pipelines) throw new Error('createPipelineEngine needs the pipeline service');
  const repo = repository;
  // A local file ref's size, type and pixels as this relay reads them (run start, a step's inputs).
  const measure = fileMeasure(measureFile);
  const iso = () => new Date(now()).toISOString();
  const handlers = new Map();
  const hooks = { beforeStart: [], beforeStartLast: [], onStepStarted: [], onStepSession: [], onStepEnded: [], onRunEnded: [], onStall: [], beforeOwnerCard: [], onHoldEnded: [], beforeResult: [] };
  // The actor of the control being applied (onHoldEnded tells it).
  let holdActor = null;
  const warn = (message) => logger?.warn?.(`[pipelines] ${message}`);
  // The sessions a run's live steps work in, for the socket payloads (the browsers' pipeline pill).
  const activeSessions = createPipelineActiveSessions(db, { warn });

  // -- revisions --------------------------------------------------------------

  const models = new Map();
  const graphs = new Map();
  function modelAt(pipelineId, rev) {
    const key = `${pipelineId}:${rev}`;
    if (!models.has(key)) {
      const found = pipelines.revision(pipelineId, rev, { deleted: true });
      const parsed = parsePipelineText(found.text);
      if (!parsed.ok) throw new Error(`revision ${rev} of ${pipelineId} cannot be read`);
      models.set(key, parsed.model);
    }
    return models.get(key);
  }
  function graphAt(pipelineId, rev) {
    const key = `${pipelineId}:${rev}`;
    if (!graphs.has(key)) graphs.set(key, pipelineGraph(modelAt(pipelineId, rev)));
    return graphs.get(key);
  }

  /** The ONE read of a run's pinned revision: { rev, model }. New attempts use it. */
  function runRevision(run) {
    return { rev: run.rev, model: modelAt(run.pipeline_id, run.rev) };
  }
  const graphOf = (run) => graphAt(run.pipeline_id, runRevision(run).rev);
  // The fanouts of a revision with their bodies and joins.
  const plans = new Map();
  function planAt(pipelineId, rev) {
    const key = `${pipelineId}:${rev}`;
    if (!plans.has(key)) plans.set(key, fanoutPlan(modelAt(pipelineId, rev), readSegmentInput));
    return plans.get(key);
  }
  const planOf = (run) => planAt(run.pipeline_id, runRevision(run).rev);
  /**
   * The scripts a run keeps for `model`: those of `kept` it names, and the
   * newest revision of the others; null when it names none.
   */
  function scriptPins(pipelineId, model, kept = null) {
    const names = [...scriptUses(model).keys()];
    if (!names.length || typeof pipelines.scripts?.pinned !== 'function') return null;
    const have = isMap(kept) ? kept : {};
    const fresh = pipelines.scripts.pinned(pipelineId, names.filter((name) => !isMap(have[name])));
    const out = {};
    for (const name of names) if (isMap(have[name]) || fresh[name]) out[name] = have[name] || fresh[name];
    return out;
  }
  /**
   * The scripts each pipeline of a root's call tree keeps at its pinned
   * revision ({ <id>: rev }): { <id>: { <name>: { id, rev } } }, those of
   * `kept` ({ <id>: { <name>: pin } }) kept. Pipelines that name none are left out.
   */
  function treeScriptPins(pins, kept = null) {
    const out = {};
    for (const [pipelineId, rev] of Object.entries(isMap(pins) ? pins : {})) {
      const found = scriptPins(pipelineId, modelAt(pipelineId, rev), isMap(kept) ? kept[pipelineId] : null);
      if (found) out[pipelineId] = found;
    }
    return out;
  }
  /** The scripts the root's pin tree keeps for child run `run`'s pipeline, or null (none, or a tree pinned without them). */
  function childScriptPins(run) {
    const root = repo.runById(run.root_run_id || run.parent_run_id);
    const pins = parseJson(root?.pins_json, null);
    return isMap(pins?.scripts) && isMap(pins.scripts[run.pipeline_id]) ? pins.scripts[run.pipeline_id] : null;
  }
  /** The fanout whose body holds `segment`, or null. */
  const bodyFanout = (plan, segment) => plan.bodyOf.get(segment)?.[0] || null;
  /** A started step reads the revision it started on. */
  const stepModel = (step, run) => modelAt(run.pipeline_id, step.rev);

  /** The pipeline's head (the pipelines row): its view, or null when it is gone. */
  function head(pipelineId) {
    try {
      return pipelines.read(pipelineId, { deleted: true });
    } catch {
      return null;
    }
  }

  // -- reading ------------------------------------------------------------------

  function loadRun(runId) {
    const run = repo.runById(text(runId));
    if (!run) fail(PIPELINE_RUN_ERRORS.runNotFound, 'no such run', { run: text(runId) });
    return run;
  }

  const holdsOf = (run) => {
    const list = parseJson(run?.hold_json, []);
    return Array.isArray(list) ? list : [];
  };
  // A `stall` entry (the pipeline_stall card) is shown but does not hold the run.
  const holdsRun = (entry) => !entry.pending && entry.kind !== 'stall';
  const holding = (holds) => holds.some(holdsRun);

  function runView(row) {
    return {
      id: row.id,
      pipelineId: row.pipeline_id,
      pipelineKey: repo.pipelineHead(row.pipeline_id)?.key || '',
      seq: row.seq,
      rev: row.rev,
      state: row.state,
      manualStart: !!row.manual_start,
      trigger: parseJson(row.trigger_json),
      inputs: parseJson(row.inputs_json, {}),
      outputs: parseJson(row.outputs_json),
      error: parseJson(row.error_json),
      holds: holdsOf(row),
      waitReason: row.wait_reason || null,
      counters: parseJson(row.counters_json, {}),
      parentRunId: row.parent_run_id,
      parentStepId: row.parent_step_id,
      rootRunId: row.root_run_id,
      depth: row.depth,
      // The pipeline's own scripts the run keeps; left out when it uses none.
      ...(row.scripts_json ? { scripts: parseJson(row.scripts_json, {}) } : {}),
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    };
  }

  function stepView(row) {
    return {
      id: row.id,
      runId: row.run_id,
      segment: row.segment,
      itemKey: row.item_key,
      attempt: row.attempt,
      rev: row.rev,
      parentStepId: row.parent_step_id,
      state: row.state,
      waitReason: row.wait_reason || null,
      executor: parseJson(row.executor_json),
      conversationId: row.conversation_id,
      relay: row.relay,
      inputs: parseJson(row.inputs_json),
      outputs: parseJson(row.outputs_json),
      error: parseJson(row.error_json),
      feedback: parseJson(row.feedback_json),
      // The last refused step_result of this attempt ({ problems, at, count }), or null.
      refusal: handlerState(row).__refusal || null,
      route: row.route,
      superseded: !!row.superseded_at,
      supersededBy: row.superseded_by,
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      // A branch's relay rules: the relays it read when it chose (pipeline-segments createBranchHandler).
      ...(Array.isArray(handlerState(row).relays) ? { relays: handlerState(row).relays } : {}),
    };
  }

  /** The newest step not superseded per (segment, item_key), from the run's rows in insert order. */
  function currentSteps(rows) {
    const current = new Map();
    for (const row of rows) if (!row.superseded_at) current.set(scopeKey(row.segment, row.item_key), row);
    return current;
  }

  function currentIn(current, segment, itemKey) {
    // The step's own scope, else the enclosing ones ('split#3/x#1' -> 'split#3' -> '').
    let scope = itemKey;
    for (;;) {
      const found = current.get(scopeKey(segment, scope));
      if (found) return found;
      if (!scope) return null;
      const cut = scope.lastIndexOf('/');
      scope = cut === -1 ? '' : scope.slice(0, cut);
    }
  }

  const handlerState = (step) => parseJson(step?.handler_json, {}) || {};

  // -- change events ------------------------------------------------------------

  // Socket payloads, one per run per tick; relay events go out at once.
  const socketQueue = new Map();
  let socketFlush = false;
  function flushSockets() {
    socketFlush = false;
    const payloads = [...socketQueue.values()];
    socketQueue.clear();
    for (const payload of payloads) {
      // Read at the flush, after every change of the tick: the run's sessions now ([] once it ended).
      payload.sessions = activeSessions.ofRun(payload.runId);
      try { emit?.(PIPELINE_CHANGED_SOCKET_EVENT, payload); } catch (error) { warn(`socket emit failed: ${error?.message || error}`); }
    }
  }

  function queueSocket(payload, { replace = true } = {}) {
    if (!replace && socketQueue.has(payload.runId)) return;
    socketQueue.set(payload.runId, payload);
    if (!socketFlush && emit) {
      socketFlush = true;
      pending += 1;
      Promise.resolve().then(flushSockets).finally(() => {
        pending -= 1;
        settleIdle();
      });
    }
  }

  function socketPayload(change, run, step = null, extra = {}) {
    const top = repo.pipelineHead(run.pipeline_id);
    return {
      pipelineId: run.pipeline_id,
      key: top?.key || '',
      title: top?.title || '',
      version: top?.version ?? run.rev,
      action: 'run',
      rev: run.rev,
      runId: run.id,
      runSeq: run.seq,
      rootRunId: run.root_run_id || run.id,
      // extra.itemKey: the item an event on the fanout step is about (item_dropped).
      ...(step ? { stepId: step.id, itemKey: extra.itemKey ?? step.item_key, segment: step.segment } : {}),
      change,
      state: run.state,
      ...(step ? { stepState: step.state } : {}),
    };
  }

  /**
   * A step's session changed without an edge of its own (a session made or
   * taken, moved, rebound): the browsers get the run's sessions, as
   * change 'step_session' unless an edge of the run already goes out.
   */
  function tellSessions(runId) {
    const run = runId ? repo.runById(runId) : null;
    if (run) queueSocket(socketPayload('step_session', run), { replace: false });
  }

  function tell(change, run, step = null, extra = {}) {
    const top = repo.pipelineHead(run.pipeline_id);
    queueSocket(socketPayload(change, run, step, extra));
    try {
      onChange?.({
        pipelineId: run.pipeline_id,
        pipelineKey: top?.key || '',
        runId: run.id,
        runSeq: run.seq,
        rootRunId: run.root_run_id || run.id,
        ...(step ? { stepId: step.id, segment: step.segment, itemKey: extra.itemKey ?? step.item_key } : {}),
        change,
        ...(extra.from ? { from: extra.from, to: extra.to } : {}),
        ...(extra.actor ? { actor: extra.actor } : {}),
        ...(extra.caseId ? { caseId: extra.caseId, caseState: extra.caseState || '' } : {}),
        ...(run.parent_run_id ? { parentRun: run.parent_run_id } : {}),
        // A run's edge told with the step that caused it is still a run edge.
      }, { level: String(change).startsWith('step_') ? 'step' : 'run' });
    } catch (error) {
      warn(`pipeline_changed record failed: ${error?.message || error}`);
    }
  }

  function callHooks(name, ...args) {
    for (const hook of hooks[name]) {
      try {
        hook(...args);
      } catch (error) {
        warn(`${name} hook failed: ${error?.message || error}`);
      }
    }
  }

  // -- async work (handler calls) and the advance queue ---------------------------

  let pending = 0;
  const idleWaiters = [];
  function settleIdle() {
    if (pending === 0 && !dirty.size) while (idleWaiters.length) idleWaiters.shift()();
  }
  function later(work) {
    pending += 1;
    Promise.resolve().then(work).catch((error) => warn(`async work failed: ${error?.stack || error}`)).finally(() => {
      pending -= 1;
      settleIdle();
    });
  }

  const dirty = new Set();
  let flushing = false;
  function schedule(runId) {
    dirty.add(runId);
    if (flushing) return;
    flushing = true;
    pending += 1;
    Promise.resolve().then(() => {
      while (dirty.size) {
        const [next] = dirty;
        dirty.delete(next);
        try {
          advance(next);
        } catch (error) {
          warn(`advancing run ${next} failed: ${error?.stack || error}`);
        }
      }
    }).finally(() => {
      flushing = false;
      // A run marked between the loop's end and here would wait for no one.
      if (dirty.size) {
        const [next] = dirty;
        schedule(next);
      }
      pending -= 1;
      settleIdle();
    });
  }

  /** Resolves once no handler call, advance or socket flush is pending (tests, shutdown). */
  function idle() {
    return new Promise((resolve) => {
      idleWaiters.push(resolve);
      settleIdle();
    });
  }

  // -- watched sessions, activity, stalls -------------------------------------------

  let watched = new Set();
  function refreshWatched() {
    try {
      watched = new Set(repo.watchedConversations());
    } catch (error) {
      warn(`could not read the watched sessions: ${error?.message || error}`);
    }
  }
  /** The bus tap asks this before it forwards a session's event (nit 9). */
  const watches = (conversationId) => watched.has(text(conversationId));

  // In-memory per running step: its last activity, the stall it was told, its timeout timer.
  const activity = new Map();
  const stallTold = new Set();
  const deadlines = new Map();
  function touch(stepId) {
    activity.set(stepId, now());
    stallTold.delete(stepId);
  }
  /** Activity from outside the step's own events (a maintainer's nudge): a running step's quiet period starts again. */
  function noteActivity(stepId) {
    if (!activity.has(stepId)) return false;
    touch(stepId);
    return true;
  }

  // -- the step context -----------------------------------------------------------

  function stepIsLive(stepId, attempt) {
    const step = repo.stepById(stepId);
    if (!step || step.superseded_at || !ACTIVE_STEP_STATES.includes(step.state) || step.attempt !== attempt) return null;
    return step;
  }

  // `checked`: the context of a step_result the beforeResult hooks already
  // looked at (onResult); else ctx.complete runs them itself.
  function contextFor(step, run, { checked = false } = {}) {
    const model = stepModel(step, run);
    const segment = model.segments?.[step.segment] || {};
    const guard = (name, fn) => (...args) => {
      const live = stepIsLive(step.id, step.attempt);
      if (!live) {
        warn(`${name} on step ${step.id} ignored: it ended`);
        return false;
      }
      return fn(live, ...args);
    };
    return {
      run: runView(run),
      step: stepView(step),
      segment,
      model,
      inputs: parseJson(step.inputs_json, {}),
      feedback: parseJson(step.feedback_json, []),
      pipeline: { id: run.pipeline_id, key: repo.pipelineHead(run.pipeline_id)?.key || '' },
      state: () => handlerState(repo.stepById(step.id)),
      complete: guard('complete', (live, outputs, options) => completeStep(live, outputs, { ...(isMap(options) ? options : {}), checked })),
      fail: guard('fail', (live, error) => failStep(live, error)),
      // A running step ends as skipped with its reason (offline: skip); its dependents skip as for any skipped step.
      skip: guard('skip', (live, reason) => skipStep(live, reason)),
      wait: guard('wait', (live, reason, options) => setWaitReason(live, reason, options)),
      hold: guard('hold', (live, card) => holdStep(live, card)),
      resume: guard('resume', (live) => resumeStep(live)),
      setState: guard('setState', (live, patch) => {
        const merged = { ...handlerState(live), ...(isMap(patch) ? patch : {}) };
        repo.updateStep(live.id, { handler_json: json(merged) }, iso());
        return true;
      }),
      setDeadline: guard('setDeadline', (live, ms) => setDeadline(live, ms)),
      // What the step spent, onto the run's counters (not guarded: see addRunCounts).
      count: (key, amounts) => addRunCounts(step.run_id, key, amounts),
      setSession: guard('setSession', (live, { conversationId = null, relay = null, executor = null } = {}) => {
        repo.updateStep(live.id, {
          conversation_id: text(conversationId) || null,
          relay: text(relay) || null,
          executor_json: executor === null ? live.executor_json : json(executor),
        }, iso());
        refreshWatched();
        if ((text(conversationId) || null) !== (live.conversation_id || null)) {
          tellSessions(live.run_id);
          callHooks('onStepSession', stepView(repo.stepById(live.id)), runView(repo.runById(live.run_id)));
        }
        return true;
      }),
      touch: guard('touch', (live) => {
        touch(live.id);
        return true;
      }),
      /** The last refused step_result's problems ({ problems, at }), or null. */
      refusal: () => handlerState(repo.stepById(step.id)).__refusal || null,
      turnEndedWithoutResult: guard('turnEndedWithoutResult', (live) => turnEndedWithoutResult(live)),
    };
  }

  function callHandler(stepId, hook, event = null) {
    later(async () => {
      const step = repo.stepById(stepId);
      if (!step) return;
      const run = repo.runById(step.run_id);
      const type = stepModel(step, run).segments?.[step.segment]?.type;
      const handler = handlers.get(type);
      const fn = handler?.[hook];
      if (typeof fn !== 'function') {
        if (hook === 'start') failStep(step, { code: 'no_handler', message: `segment type ${type} cannot run on this relay` });
        else if (hook === 'restore') failStep(step, { code: 'lost_on_restart', message: 'the relay restarted and this step could not be picked up again' });
        else if (hook === 'onEvent' && event?.kind === 'timeout') timeoutDefault(step);
        return;
      }
      try {
        await fn.call(handler, contextFor(step, run), ...(event ? [event] : []));
      } catch (error) {
        if (hook === 'cancel') {
          warn(`cancel of step ${stepId} failed: ${error?.message || error}`);
          return;
        }
        const live = stepIsLive(step.id, step.attempt);
        if (live) failStep(live, { code: hook === 'restore' ? 'lost_on_restart' : 'handler_error', message: String(error?.message || error).slice(0, 2000) });
      }
    });
  }

  // -- deadlines ------------------------------------------------------------------

  function clearDeadline(stepId) {
    const handle = deadlines.get(stepId);
    if (handle) timers.clearTimeout(handle);
    deadlines.delete(stepId);
  }

  function armDeadline(step, at) {
    clearDeadline(step.id);
    const ms = Math.max(0, Date.parse(at) - now());
    const handle = timers.setTimeout(() => {
      deadlines.delete(step.id);
      if (isHeld()) return armDeadline(step, new Date(now() + HELD_RETRY_MS).toISOString());
      const live = stepIsLive(step.id, step.attempt);
      if (!live || live.state !== 'running') return;
      callHandler(live.id, 'onEvent', routedEvent(live, { kind: 'timeout', at: iso() }));
    }, ms);
    handle?.unref?.();
    deadlines.set(step.id, handle);
  }

  function setDeadline(step, ms) {
    if (ms === null || ms === undefined) {
      clearDeadline(step.id);
      repo.updateStep(step.id, { deadline_at: null }, iso());
      return true;
    }
    const at = new Date(now() + Math.max(0, Number(ms) || 0)).toISOString();
    repo.updateStep(step.id, { deadline_at: at }, iso());
    armDeadline(step, at);
    return true;
  }

  function timeoutDefault(step) {
    const live = stepIsLive(step.id, step.attempt);
    if (!live || live.state !== 'running') return;
    callHandler(live.id, 'cancel');
    failStep(live, { code: 'timeout', message: 'the step ran past its timeout' });
  }

  // -- holds ------------------------------------------------------------------------

  let holdSerial = 0;
  function writeHolds(runId, list) {
    repo.updateRun(runId, { hold_json: list.length ? json(list) : null }, iso());
  }

  function addHold(run, entry) {
    const list = holdsOf(repo.runById(run.id));
    const made = { id: `h${Date.parse(iso()).toString(36)}${(holdSerial += 1).toString(36)}`, since: iso(), ...entry };
    list.push(made);
    writeHolds(run.id, list);
    return made;
  }

  function updateHold(runId, holdId, patch) {
    const list = holdsOf(repo.runById(runId)).map((entry) => (entry.id === holdId ? { ...entry, ...patch } : entry));
    writeHolds(runId, list);
  }

  /** Ends hold entries (all that match) and withdraws their cards. */
  function dropHolds(runId, match) {
    const list = holdsOf(repo.runById(runId));
    const keep = [];
    for (const entry of list) {
      if (match(entry)) {
        if (entry.cardId) withdrawCard(entry.cardId);
      } else keep.push(entry);
    }
    if (keep.length !== list.length) writeHolds(runId, keep);
    const ended = list.filter((entry) => !keep.includes(entry) && ['failure', 'route_loop'].includes(entry.kind));
    if (ended.length) {
      const view = runView(repo.runById(runId));
      for (const entry of ended) callHooks('onHoldEnded', { kind: entry.kind, stepId: entry.stepId }, view, { actor: holdActor });
    }
    return list.length - keep.length;
  }

  function holdReason(list) {
    const live = list.filter(holdsRun);
    if (!live.length) return null;
    if (live.some((entry) => entry.kind === 'pipeline_paused')) return 'the pipeline is paused';
    if (live.some((entry) => entry.kind === 'paused')) return 'paused';
    if (live.some((entry) => entry.dismissed)) return 'waiting for the owner (card dismissed)';
    return 'waiting for the owner';
  }

  /**
   * The card's homes in order: the step's session, then the
   * session that triggered the run; a child run's go on with its parent
   * step's and run's, up to the root.
   */
  function cardHomes(run, step) {
    const homes = [];
    const seen = new Set();
    for (let at = run, atStep = step; at && !seen.has(at.id);) {
      seen.add(at.id);
      homes.push(text(atStep?.conversation_id), text(parseJson(at.trigger_json, {})?.actor?.conversationId));
      atStep = at.parent_step_id ? repo.stepById(at.parent_step_id) : null;
      at = at.parent_run_id ? repo.runById(at.parent_run_id) : null;
    }
    return [...new Set(homes.filter(Boolean))];
  }

  /**
   * Raises the card at its first live home; with none (a gate, a run started
   * by hand, a schedule, a webhook or an event, or every home gone) it is an
   * Inbox card of no session.
   */
  function raiseCardAt(run, step, card, skip = []) {
    if (!cards?.raise) return null;
    const homes = cardHomes(run, step).filter((conversationId) => !skip.includes(conversationId));
    for (const conversationId of [...homes, null]) {
      try {
        const id = cards.raise({
          system: card.system || PIPELINE_CARD_SYSTEM,
          runId: run.id,
          stepId: step?.id || null,
          kind: card.kind,
          conversationId,
          question: card.question.slice(0, 500),
          options: card.options.slice(0, 8),
          detail: String(card.detail || '').slice(0, 2000),
          ...(card.recommendation ? { recommendation: card.recommendation } : {}),
        });
        if (id) return id;
      } catch (error) {
        warn(`the owner's card for run ${run.id} could not be raised ${conversationId ? `in ${conversationId}` : 'in the Inbox'}: ${error?.message || error}`);
      }
    }
    return null;
  }

  function withdrawCard(cardId) {
    if (!cardId || !cards?.withdraw) return;
    try { cards.withdraw(cardId); } catch (error) { warn(`card ${cardId} could not be withdrawn: ${error?.message || error}`); }
  }

  function cardFor(run, entry) {
    const step = entry.stepId ? repo.stepById(entry.stepId) : null;
    const key = repo.pipelineHead(run.pipeline_id)?.key || '';
    const error = step ? parseJson(step.error_json, {}) || {} : {};
    let question;
    if (entry.kind === 'route_loop') question = `Pipeline ${key}, run ${run.seq}: ${step?.segment} routed back ${PIPELINE_ENGINE_LIMITS.routeLoops} times. Continue?`;
    else if (entry.kind === 'step') question = entry.question || `Pipeline ${key}, run ${run.seq}: step ${step?.segment} needs you`;
    else if (entry.kind === 'stall') question = `Pipeline ${key}, run ${run.seq}: step ${step?.segment} has shown no activity for ${entry.quietMinutes || '?'} min. What now?`;
    else question = `Pipeline ${key}, run ${run.seq}: step ${step?.segment} failed (attempt ${step?.attempt}). What now?`;
    // A card of an item step names its item ("split item 3 of 10").
    const label = itemLabel(step);
    if (label) question = `${question} [${label}]`;
    // A step hold's own detail (a maintainer_gate's note from its case after it), else the error.
    const detail = [entry.kind === 'step' ? String(entry.detail || '') : error.message ? `${error.code || 'error'}: ${error.message}` : '', text(entry.deferNote)].filter(Boolean).join('\n\n');
    const system = entry.gate ? PIPELINE_GATE_SYSTEM : entry.kind === 'stall' ? PIPELINE_STALL_SYSTEM : PIPELINE_CARD_SYSTEM;
    return { kind: entry.kind, system, question, options: (entry.options || []).map((option) => (typeof option === 'string' ? option : option.label)), detail };
  }

  /** Raises the entry's card unless a beforeOwnerCard hook defers it; an owner_gate's card is not asked. */
  function raiseHoldCard(run, entry, { askHooks = true, skip = [], recommendation = '' } = {}) {
    const step = entry.stepId ? repo.stepById(entry.stepId) : null;
    const card = cardFor(run, entry);
    if (card.options.includes(text(recommendation))) card.recommendation = text(recommendation);
    if (askHooks && step && !entry.gate) {
      for (const hook of hooks.beforeOwnerCard) {
        try {
          const answer = hook(stepView(step), card, runView(run));
          if (answer?.defer) {
            updateHold(run.id, entry.id, { cardDeferred: true, deferNote: text(answer.note) || null, cardId: null });
            return null;
          }
          if (text(answer?.note)) card.detail = [card.detail, text(answer.note)].filter(Boolean).join('\n\n');
        } catch (error) {
          warn(`beforeOwnerCard hook failed: ${error?.message || error}`);
        }
      }
    }
    const cardId = raiseCardAt(run, step, card, skip);
    updateHold(run.id, entry.id, { cardId, cardDeferred: false, dismissed: false, answeredAt: null });
    return cardId;
  }

  /** "split item 3 of 10 (index 2)" for a step of a fanout item, else ''. */
  function itemLabel(step) {
    const item = readItemKey(step?.item_key);
    if (!item) return '';
    const fanoutStep = step.parent_step_id ? repo.stepById(step.parent_step_id) : null;
    const count = fanoutState(fanoutStep)?.count;
    return `${item.fanout} item ${item.index + 1}${Number.isInteger(count) ? ` of ${count}` : ''} (index ${item.index})`;
  }

  function holdOptions(run, step, kind) {
    if (kind === 'route_loop') return [{ label: 'Continue (20 more)', action: 'continue', step: step.id }, { label: 'Stop run', action: 'stop' }];
    // An item out of retries: retry its failed step, drop the item, or stop.
    if (readItemKey(step.item_key)) {
      return [
        { label: 'Retry this item', action: 'retry_item', step: step.id, item: step.item_key },
        { label: 'Drop this item and go on', action: 'drop_item', item: step.item_key },
        { label: 'Stop run', action: 'stop' },
      ];
    }
    const options = [{ label: `Retry ${step.segment}`, action: 'retry_step', step: step.id }];
    const graph = graphOf(run);
    const upstream = [...graph.upstream(step.segment)].sort((a, b) => graph.index.get(a) - graph.index.get(b));
    for (const segment of upstream.slice(-PIPELINE_ENGINE_LIMITS.sendBackOptions)) options.push({ label: `Send back to ${segment}`, action: 'send_back', segment, step: step.id });
    options.push({ label: 'Stop run', action: 'stop' });
    return options;
  }

  /** A failure or route-loop hold of the run, with the owner's card. */
  function holdRun(run, { kind, step, target = null }) {
    const entry = addHold(run, { kind, stepId: step.id, itemKey: step.item_key, options: holdOptions(run, step, kind), ...(target ? { target } : {}) });
    const held = repo.runById(run.id);
    tell('run_holding', held, repo.stepById(step.id));
    raiseHoldCard(held, entry);
    schedule(run.id);
  }

  /** Raise a deferred hold card now (the maintainer gave up or timed out); a recommendation names one of its options. */
  function raiseOwnerCard(runId, stepId = null, { note = '', recommendation = '' } = {}) {
    const run = loadRun(runId);
    const entry = holdsOf(run).find((hold) => hold.cardDeferred && (!stepId || hold.stepId === stepId));
    if (!entry) return { ok: false, reason: 'no deferred card' };
    if (text(note)) updateHold(run.id, entry.id, { deferNote: text(note) });
    const cardId = raiseHoldCard(repo.runById(run.id), { ...entry, deferNote: text(note) || entry.deferNote }, { askHooks: false, recommendation });
    return { ok: true, cardId };
  }

  /**
   * A stalled running step's card (S16.4): a `stall` hold entry, one per step,
   * that shows but does not hold the run; it ends with the step or keep_waiting.
   */
  function raiseStallCard(runId, stepId, { note = '', recommendation = '', quietMinutes = null } = {}) {
    const run = loadRun(runId);
    const step = stepOf(run, stepId);
    if (ENDED_RUN_STATES.includes(run.state) || step.superseded_at || step.state !== 'running') return { ok: false, reason: `the step is ${step.state}` };
    if (holdsOf(run).some((hold) => hold.kind === 'stall' && hold.stepId === step.id)) return { ok: false, reason: 'a stall card is up' };
    const quiet = quietMinutes ?? Math.max(1, Math.round((now() - (activity.get(step.id) ?? now())) / 60_000));
    const options = [{ label: 'Keep waiting', action: 'keep_waiting', step: step.id }, { label: 'Cancel step', action: 'cancel_step', step: step.id }, { label: 'Stop run', action: 'stop' }];
    const entry = addHold(run, { kind: 'stall', stepId: step.id, itemKey: step.item_key, options, quietMinutes: quiet, ...(text(note) ? { deferNote: text(note) } : {}) });
    const cardId = raiseHoldCard(repo.runById(run.id), entry, { askHooks: false, recommendation });
    tell('step_stalled', repo.runById(run.id), repo.stepById(step.id));
    return { ok: true, cardId, holdId: entry.id };
  }

  /** A maintainer case opened or closed: a run-level pipeline_changed edge with its id and state. */
  function noteCase(runId, stepId, change, { caseId, caseState } = {}) {
    const run = repo.runById(runId);
    if (run) tell(change, run, stepId ? repo.stepById(stepId) : null, { caseId, caseState });
  }

  // -- step transitions -----------------------------------------------------------

  function insertStep(run, { segment, itemKey = '', parentStepId = null, state = 'ready', feedback = null, activation = false, error = null }) {
    const at = iso();
    const row = {
      id: randomId(PIPELINE_STEP_ID_PREFIX),
      run_id: run.id,
      segment,
      item_key: itemKey,
      // MAX+1 over every row of the key, superseded and skipped ones too (nit 6).
      attempt: repo.maxAttempt(run.id, segment, itemKey) + 1,
      rev: run.rev,
      parent_step_id: parentStepId,
      state,
      wait_reason: null,
      executor_json: null,
      conversation_id: null,
      relay: null,
      inputs_json: null,
      outputs_json: null,
      error_json: error ? json(error) : null,
      feedback_json: feedback && feedback.length ? json(feedback) : null,
      route: null,
      handler_json: activation ? json({ __activation: true }) : null,
      deadline_at: null,
      superseded_at: null,
      superseded_by: null,
      created_at: at,
      started_at: null,
      ended_at: state === 'skipped' ? at : null,
      settled_at: null,
      updated_at: at,
    };
    repo.insertStep(row);
    // A new attempt of a fanout supersedes the rows under its earlier
    // attempts (a Retry, failure.retries, lost_on_restart): its items start
    // afresh, and the old ones neither count as current in their item
    // scopes nor take max_parallel slots. A fanout that failed or was
    // cancelled keeps its items' own states until then.
    if (graphAt(run.pipeline_id, run.rev).segment(segment)?.type === FANOUT_TYPE) {
      const earlier = repo.stepsOfRun(run.id)
        .filter((other) => other.id !== row.id && other.segment === segment && other.item_key === itemKey && !other.superseded_at)
        .map((other) => other.id);
      if (earlier.length) supersedeItems(run.id, earlier, row.id);
    }
    const stored = repo.stepById(row.id);
    if (state === 'skipped') settleStep(stored, run, 'step_skipped');
    return stored;
  }

  function settleStep(step, run, change) {
    tell(change, run, step);
    callHooks('onStepEnded', stepView(step), runView(run), { actor: holdActor });
    repo.updateStep(step.id, { settled_at: iso() }, iso());
  }

  function endStep(step, state, patch = {}) {
    const at = iso();
    repo.updateStep(step.id, { state, wait_reason: null, ended_at: at, deadline_at: null, ...patch }, at);
    clearDeadline(step.id);
    activity.delete(step.id);
    stallTold.delete(step.id);
    // Its own hold (a card it raised) and its stall entry end with it.
    dropHolds(step.run_id, (entry) => (entry.kind === 'step' || entry.kind === 'stall') && entry.stepId === step.id);
    refreshWatched();
    const ended = repo.stepById(step.id);
    settleStep(ended, repo.runById(step.run_id), `step_${state}`);
    // A container's items end with it (a fanout failed, cancelled or superseded).
    for (const row of repo.stepsOfRun(step.run_id)) {
      if (row.parent_step_id === step.id && !row.superseded_at && ACTIVE_STEP_STATES.includes(row.state)) cancelStep(row);
    }
    return ended;
  }

  /**
   * Supersedes every row under the given container steps, nested item
   * scopes included; active ones are cancelled. Answers the rows it reached.
   */
  function supersedeItems(runId, containerIds, by) {
    const under = new Set(containerIds);
    const reached = [];
    for (let grew = true; grew;) {
      grew = false;
      for (const row of repo.stepsOfRun(runId)) {
        if (!under.has(row.parent_step_id) || under.has(row.id)) continue;
        under.add(row.id);
        reached.push(row);
        grew = true;
      }
    }
    const at = iso();
    for (const row of reached) {
      const fresh = repo.stepById(row.id);
      if (fresh.superseded_at) continue;
      const patch = { superseded_at: at, superseded_by: by };
      if (ACTIVE_STEP_STATES.includes(fresh.state)) cancelStep(fresh, patch);
      else repo.updateStep(row.id, patch, at);
      tell('step_superseded', repo.runById(runId), repo.stepById(row.id));
    }
    dropSupersededHolds(runId, reached.map((row) => row.id));
    return reached;
  }

  /**
   * A superseded row's holds end with it (a failed step's card, a route loop,
   * its own card or stall): they would keep the run held with options that no
   * longer apply. Their cards are withdrawn; run-wide holds (paused,
   * pipeline_paused) stay.
   */
  function dropSupersededHolds(runId, stepIds) {
    const ids = new Set(stepIds);
    if (ids.size) dropHolds(runId, (entry) => SUPERSEDED_HOLD_KINDS.includes(entry.kind) && ids.has(entry.stepId));
  }

  function setWaitReason(step, reason, { children = false } = {}) {
    const value = reason === null || reason === undefined ? null : String(reason).slice(0, 300);
    const state = handlerState(step);
    const wantChildren = !!(value && children);
    if (value === (step.wait_reason || null) && !!state.__children === wantChildren) return true;
    if (wantChildren) state.__children = true;
    else delete state.__children;
    repo.updateStep(step.id, { wait_reason: value, handler_json: json(state) }, iso());
    if (value) activity.delete(step.id);
    else touch(step.id);
    tell('step_waiting', repo.runById(step.run_id), repo.stepById(step.id));
    schedule(step.run_id);
    return true;
  }

  /** Records a result; answers { ok, state, problems? }. Port problems make it a failed attempt. */
  // `checked`: the beforeResult hooks already looked at the outputs (a
  // step_result); else they run here (a script, http or join result), and
  // their problems fail the step.
  function completeStep(step, outputsInput, { route = null, note = '', checked = false } = {}) {
    if (step.state !== 'running' && step.state !== 'held') return { ok: false, state: step.state };
    const run = repo.runById(step.run_id);
    const model = stepModel(step, run);
    const segment = model.segments?.[step.segment] || {};
    let outputs = outputsInput === undefined || outputsInput === null ? {} : outputsInput;
    if (!isMap(outputs)) {
      failStep(step, { code: 'port_check', message: 'the outputs must be a JSON object keyed by output port names' });
      return { ok: false, state: 'failed', problems: [{ code: 'port_shape', message: 'the outputs must be a JSON object' }] };
    }
    // A `pipeline` step's outputs are its child run's, checked against the child's `outputs:` at its end.
    const problems = segment.type === PIPELINE_SEGMENT_TYPE ? [] : checkStepOutputs(segment, outputs, isMap(model.schemas) ? model.schemas : {}, model);
    if (!problems.length && !checked) ({ outputs } = beforeResult(step, run, segment, outputs, problems));
    if (problems.length) {
      failStep(step, { code: 'port_check', message: problems.map((problem) => problem.message).join('; ').slice(0, 2000), findings: problems.map((problem) => problem.message) });
      return { ok: false, state: 'failed', problems };
    }
    const graph = graphAt(run.pipeline_id, step.rev);
    const chosen = text(route) || null;
    const routeEntry = chosen ? graph.routes(step.segment).find((entry) => entry.target === chosen && entry.via !== 'failure') : null;
    if (chosen && !routeEntry) {
      failStep(step, { code: 'handler_error', message: `route ${chosen} is not among the segment's routes` });
      return { ok: false, state: 'failed', problems: [{ code: 'route_unknown', message: `route ${chosen} is not among the segment's routes` }] };
    }
    const ended = endStep(step, 'succeeded', { outputs_json: json(outputs), route: chosen });
    if (routeEntry?.backward && !endingOf(run)) routeBack(ended, chosen, segment.type, note);
    schedule(step.run_id);
    return { ok: true, state: 'succeeded' };
  }

  // `patch`: more columns for the ended row (the outputs a failed result keeps).
  function failStep(step, errorInput, patch = {}) {
    if (!ACTIVE_STEP_STATES.includes(step.state)) return false;
    // An attempt that ends after a refused result (deadline, cancel, ...)
    // hands the kept problems on as findings.
    const kept = handlerState(step).__refusal?.problems;
    const findings = Array.isArray(errorInput?.findings) ? errorInput.findings : (Array.isArray(kept) && kept.length ? kept : null);
    const error = {
      code: text(errorInput?.code) || 'failed',
      message: String(errorInput?.message || errorInput?.code || 'the step failed').slice(0, 2000),
      ...(findings ? { findings: findings.slice(0, 50).map((entry) => String(entry).slice(0, 500)) } : {}),
    };
    // `retry: false` (a refused call, a child cancelled by hand) skips the retries left.
    const retry = errorInput?.retry !== false;
    // failure.skip: no retry left, the step ends as skipped, its outputs left out.
    if (skipsAfterFailure(step, error.code, retry)) {
      endStep(step, 'skipped', { ...patch, outputs_json: null, error_json: json({ ...error, after: SKIPPED_AFTER_FAILURE }) });
      schedule(step.run_id);
      return true;
    }
    const ended = endStep(step, 'failed', { ...patch, error_json: json(error) });
    applyFailurePolicy(ended, { retry });
    schedule(step.run_id);
    return true;
  }

  // A running step skipped by its handler: no retry, no hold, no card. `reason`: { code, message, detail? }, detail's keys kept beside them.
  function skipStep(step, reason) {
    if (step.state !== 'running' && step.state !== 'held') return false;
    // `after` is the engine's own marker (failure.skip): a detail cannot set it.
    const detail = isMap(reason?.detail) ? { ...reason.detail } : {};
    delete detail.after;
    const error = {
      ...detail,
      code: text(reason?.code) || 'skipped',
      message: String(reason?.message || reason?.code || 'the step was skipped').slice(0, 2000),
    };
    endStep(step, 'skipped', { error_json: json(error) });
    schedule(step.run_id);
    return true;
  }

  function holdStep(step, card) {
    if (step.state !== 'running') return false;
    repo.updateStep(step.id, { state: 'held', wait_reason: null }, iso());
    activity.delete(step.id);
    const held = repo.stepById(step.id);
    const run = repo.runById(step.run_id);
    // An owner_gate's hold is the owner's decision itself: its card is the
    // `pipeline_gate` system's, and no beforeOwnerCard hook defers it.
    const gate = stepModel(step, run).segments?.[step.segment]?.type === 'owner_gate';
    const entry = addHold(run, {
      kind: 'step',
      stepId: step.id,
      itemKey: step.item_key,
      ...(gate ? { gate: true } : {}),
      question: text(card?.question) || null,
      detail: card?.detail ? String(card.detail) : '',
      options: Array.isArray(card?.options) ? card.options.map(String) : [],
    });
    tell('step_held', repo.runById(run.id), held);
    raiseHoldCard(repo.runById(run.id), entry);
    schedule(run.id);
    return true;
  }

  function resumeStep(step) {
    if (step.state !== 'held') return false;
    dropHolds(step.run_id, (entry) => entry.kind === 'step' && entry.stepId === step.id);
    repo.updateStep(step.id, { state: 'running' }, iso());
    touch(step.id);
    tell('step_running', repo.runById(step.run_id), repo.stepById(step.id));
    schedule(step.run_id);
    return true;
  }

  /** Stops an active step that is no longer wanted (superseded, run ended): cancelled, its handler told. */
  function cancelStep(step, patch = {}) {
    const wasRunning = step.state === 'running' || step.state === 'held';
    const ended = endStep(step, 'cancelled', patch);
    if (wasRunning) callHandler(step.id, 'cancel');
    return ended;
  }

  // -- failure policy, send-back -----------------------------------------------------

  // The run's counters: send-backs and route loops, and what its steps
  // spent (addRunCounts: images, audio), kept when the others change.
  function counters(run) {
    const value = parseJson(run.counters_json, {}) || {};
    return { ...(isMap(value) ? value : {}), sendbacks: isMap(value.sendbacks) ? value.sendbacks : {}, routeLoops: Number(value.routeLoops) || 0 };
  }

  /**
   * Adds `amounts` (numbers) to the run's counters under `key` ("audio":
   * { clips, seconds, usd }). Counted even after the step ended: a try
   * cancelled mid-way was still spent.
   */
  function addRunCounts(runId, key, amounts = {}) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(String(key || '')) || ['sendbacks', 'routeLoops', 'ending'].includes(key) || !isMap(amounts)) return false;
    const run = repo.runById(runId);
    if (!run) return false;
    const count = counters(run);
    const entry = isMap(count[key]) ? { ...count[key] } : {};
    for (const [name, value] of Object.entries(amounts)) {
      if (!Number.isFinite(value)) continue;
      entry[name] = Math.round(((Number(entry[name]) || 0) + value) * 1e6) / 1e6;
    }
    count[key] = entry;
    repo.updateRun(runId, { counters_json: json(count) }, iso());
    return true;
  }

  /**
   * The failed attempts of the step's segment in its scope that count
   * against its retries: newest first, until it last succeeded, was
   * superseded or an owner's Retry started a fresh activation.
   * lost_on_restart does not count; cancel_step does. `endingCode`: the
   * step itself is still active and counts as failed with that code.
   */
  function failedInARow(step, endingCode = null) {
    const rows = repo.stepsOfRun(step.run_id).filter((row) => row.segment === step.segment && row.item_key === step.item_key);
    let count = 0;
    for (let at = rows.length - 1; at >= 0; at -= 1) {
      const row = rows[at];
      const ending = endingCode !== null && row.id === step.id;
      if (row.superseded_at || (row.state !== 'failed' && !ending)) break;
      if ((ending ? endingCode : parseJson(row.error_json, {})?.code) !== 'lost_on_restart') count += 1;
      if (handlerState(row).__activation) break;
    }
    return count;
  }

  function feedbackOf(step) {
    const error = parseJson(step.error_json, {}) || {};
    return [{ fromStep: step.id, segment: step.segment, attempt: step.attempt, error: { code: error.code, message: error.message }, findings: error.findings || [] }];
  }

  // failure.skip for a step failing with `code`: the run goes on, the code may skip and no retry is left.
  function skipsAfterFailure(step, code, retry) {
    const run = repo.runById(step.run_id);
    if (!['running', 'holding'].includes(run.state) || endingOf(run)) return false;
    const policy = stepModel(step, run).segments?.[step.segment]?.failure;
    if (!skipsOnFailure(policy) || !failureMaySkip(code)) return false;
    const retries = Number.isInteger(policy.retries) ? policy.retries : PIPELINE_ENGINE_DEFAULTS.retries;
    return !retry || failedInARow(step, code) > retries;
  }

  function applyFailurePolicy(step, { retry = true } = {}) {
    const run = repo.runById(step.run_id);
    // A run that ends with its finally segment retries and sends back nothing.
    if (!['running', 'holding'].includes(run.state) || endingOf(run)) return;
    const segment = stepModel(step, run).segments?.[step.segment] || {};
    const policy = isMap(segment.failure) ? segment.failure : {};
    const retries = Number.isInteger(policy.retries) ? policy.retries : PIPELINE_ENGINE_DEFAULTS.retries;
    const then = text(policy.then) || PIPELINE_ENGINE_DEFAULTS.then;
    const maxSendbacks = Number.isInteger(policy.max_sendbacks) ? policy.max_sendbacks : PIPELINE_ENGINE_DEFAULTS.maxSendbacks;
    const code = parseJson(step.error_json, {})?.code;
    const lost = code === 'lost_on_restart';
    // A template error (a placeholder with no value) is the pipeline's own:
    // no retry or send-back fixes it, so the run holds at once.
    const template = TEMPLATE_ERROR_CODES.includes(code);
    if (lost || (!template && retry && failedInARow(step) <= retries)) {
      insertStep(run, { segment: step.segment, itemKey: step.item_key, parentStepId: step.parent_step_id, feedback: feedbackOf(step) });
      return;
    }
    if (!template && then !== 'stop' && graphOf(run).has(then)) {
      const count = counters(run);
      const key = counterKey(step.segment, step.item_key);
      const made = Number(count.sendbacks[key]) || 0;
      if (made < maxSendbacks) {
        count.sendbacks[key] = made + 1;
        repo.updateRun(run.id, { counters_json: json(count) }, iso());
        sendBack(repo.runById(run.id), step, then, feedbackOf(step));
        return;
      }
    }
    holdRun(repo.runById(run.id), { kind: 'failure', step });
  }

  /**
   * A send-back to `target` from `from`: in the sender's
   * scope, `target` and what depends on it are superseded; active steps
   * among them are cancelled; `target` gets a new attempt.
   */
  function sendBack(run, from, target, feedback = [], { activation = false } = {}) {
    const graph = graphOf(run);
    // The scope the send-back works in: the sender's, or the enclosing one
    // when the target is outside the sender's fanout body.
    const item = readItemKey(from.item_key);
    const inBody = item && bodyFanout(planOf(run), target) === item.fanout;
    const itemKey = item && !inBody ? from.item_key.slice(0, Math.max(0, from.item_key.lastIndexOf('/'))) : from.item_key;
    const parentStepId = itemKey === from.item_key ? from.parent_step_id : null;
    const rows = repo.stepsOfRun(run.id);
    const current = currentSteps(rows);
    const live = (segment) => {
      const row = current.get(scopeKey(segment, itemKey));
      return !!row && ACTIVE_STEP_STATES.includes(row.state);
    };
    const set = graph.dependents(target, { live });
    const at = iso();
    // A superseded fanout takes its items along: every row under it is
    // superseded, and their send-back counts start fresh.
    const containers = new Set();
    const superseded = [];
    const supersede = (row) => {
      superseded.push(row.id);
      const patch = { superseded_at: at, superseded_by: from.id };
      const fresh = repo.stepById(row.id);
      if (fresh.superseded_at) return;
      if (ACTIVE_STEP_STATES.includes(fresh.state)) cancelStep(fresh, patch);
      else repo.updateStep(row.id, patch, at);
      tell('step_superseded', run, repo.stepById(row.id));
    };
    for (const row of rows) {
      if (row.superseded_at || row.item_key !== itemKey || !set.has(row.segment)) continue;
      if (graph.segment(row.segment)?.type === FANOUT_TYPE) containers.add(row.id);
      supersede(row);
    }
    dropSupersededHolds(run.id, superseded);
    if (containers.size) {
      // An active fanout's items went with it in endStep; the rows under
      // an ended one are superseded here. Nested item scopes included.
      const reached = supersedeItems(run.id, [...containers], from.id);
      const count = counters(repo.runById(run.id));
      for (const row of reached) delete count.sendbacks[counterKey(row.segment, row.item_key)];
      repo.updateRun(run.id, { counters_json: json(count) }, iso());
    }
    insertStep(repo.runById(run.id), { segment: target, itemKey, parentStepId, feedback, activation });
  }

  /** A routing step chose a segment it depends on (gate redo -> design): a send-back. */
  function routeBack(step, target, type, noteInput = '') {
    const run = repo.runById(step.run_id);
    // The router's note (a gate's "redo: darker") is the target's feedback.
    const note = typeof noteInput === 'string' && noteInput.trim() ? [noteInput.trim().slice(0, 2000)] : [];
    const feedback = [{ fromStep: step.id, segment: step.segment, attempt: step.attempt, route: target, findings: note }];
    // The owner's own routes (gates) are no loop to guard against.
    if (type !== 'owner_gate') {
      const count = counters(run);
      if (count.routeLoops >= PIPELINE_ENGINE_LIMITS.routeLoops) {
        holdRun(run, { kind: 'route_loop', step, target });
        return;
      }
      count.routeLoops += 1;
      repo.updateRun(run.id, { counters_json: json(count) }, iso());
    }
    sendBack(repo.runById(run.id), step, target, feedback);
  }

  // -- inputs -------------------------------------------------------------------------

  function resolveInputs(run, step, current) {
    const model = stepModel(step, run);
    const graph = graphAt(run.pipeline_id, step.rev);
    const schemas = isMap(model.schemas) ? model.schemas : {};
    const runInputs = parseJson(run.inputs_json, {}) || {};
    const pipelinePorts = Array.isArray(model.inputs) ? model.inputs.filter(isMap) : [];
    const values = {};
    const problems = [];
    for (const input of graph.inputs(step.segment)) {
      const { name, source, port } = input;
      let value;
      let sourcePort = null;
      if (source.kind === 'segment') {
        const item = readItemKey(step.item_key);
        if (item && item.fanout === source.segment && FANOUT_ITEM_PORTS.includes(source.port)) {
          // In an item scope: F.item is element i of the items the fanout step resolved, F.index is i.
          const fanoutStep = step.parent_step_id ? repo.stepById(step.parent_step_id) : null;
          const items = parseJson(fanoutStep?.inputs_json, {})?.items;
          value = source.port === 'index' ? item.index : (Array.isArray(items) ? items[item.index] : undefined);
        } else {
          const from = currentIn(current, source.segment, step.item_key);
          const outputs = from?.state === 'succeeded' ? parseJson(from.outputs_json, {}) || {} : {};
          value = outputs[source.port];
        }
        sourcePort = segmentOutputPorts(graph.segment(source.segment), model).find((entry) => entry.name === source.port) || null;
      } else if (source.kind === 'input') {
        value = runInputs[source.name];
        sourcePort = pipelinePorts.find((entry) => entry.name === source.name) || null;
      } else if (source.kind === 'control') {
        // Read when the step starts: a later flip does not reach a step already running.
        const control = declaredControl(model, source.name);
        const stored = control ? controlValueOf(run, source.name, model) : null;
        value = stored === null ? undefined : switchInput(stored);
        sourcePort = control ? { name: source.name, type: controlPortType(control.type) } : null;
      } else if (source.kind === 'literal') {
        value = source.value;
      }
      if (value === undefined && port?.default !== undefined) value = port.default;
      if (value === undefined) {
        if (port?.required !== false) problems.push({ code: 'input_missing', message: `input ${name} has no value` });
        continue;
      }
      const declared = port && port.type !== undefined ? { name, ...port } : null;
      const checkAgainst = declared || sourcePort;
      // A file of this relay on what the relay measures, another relay's on its claims; its registry row is checked at the step (files.checkFileRef).
      if (checkAgainst) for (const problem of checkPortValue(checkAgainst, value, { schemas, at: `input ${name}`, measure })) problems.push(problem);
      values[name] = value;
    }
    return { values, problems };
  }

  // -- the scheduler ---------------------------------------------------------------

  const inputRequired = (input) => input.port?.required !== false && input.port?.default === undefined;

  /** What a segment without a current step is now: 'ready', 'skip' or 'wait'. */
  function decide(graph, current, key, itemKey, plan = null) {
    // A join is ready when its fanout step has succeeded; it
    // gathers its inputs from the item scopes itself.
    const joined = plan?.joinOf.get(key);
    if (joined) {
      const fanoutStep = currentIn(current, joined, itemKey);
      if (fanoutStep?.state === 'succeeded') return 'ready';
      return fanoutStep?.state === 'skipped' ? 'skip' : 'wait';
    }
    const item = readItemKey(itemKey);
    const routers = graph.routersOf(key);
    if (routers.length) {
      // Skipped only when every router decided against it (nit 7).
      let chosen = false;
      let decided = true;
      for (const router of routers) {
        const step = currentIn(current, router, itemKey);
        if (!step || !['succeeded', 'skipped'].includes(step.state)) decided = false;
        else if (step.state === 'succeeded' && step.route === key) chosen = true;
      }
      if (!chosen) return decided ? 'skip' : 'wait';
    }
    let verdict = 'ready';
    for (const input of graph.inputs(key)) {
      if (input.source.kind !== 'segment' || !graph.has(input.source.segment)) continue;
      // In an item scope the scope's own fanout gives item and index.
      if (item && item.fanout === input.source.segment && FANOUT_ITEM_PORTS.includes(input.source.port)) continue;
      const step = currentIn(current, input.source.segment, itemKey);
      if (step?.state === 'succeeded') continue;
      if (step?.state === 'skipped') {
        if (inputRequired(input)) return 'skip';
        continue;
      }
      verdict = 'wait';
    }
    return verdict;
  }

  /** run.max_steps of the run's pinned revision, default 4. */
  function stepLimit(run) {
    const value = runRevision(run).model?.run?.max_steps;
    return Number.isInteger(value) && value > 0 ? value : PIPELINE_ENGINE_DEFAULTS.stepLimit;
  }

  /**
   * Holds that stop new steps. A step held on the owner (kind
   * step) and a stall entry do not. A pause still pending does (the
   * run holds at the next step boundary): the running steps finish, no new
   * one starts.
   */
  const blocksStarts = (holds) => holds.some((entry) => (holdsRun(entry) && entry.kind !== 'step')
    || (entry.pending && (entry.kind === 'paused' || entry.kind === 'pipeline_paused')));

  /**
   * The item scopes of a run's live fanout steps: one per item that
   * is not dropped, each with the fanout's body segments, in item order.
   */
  function itemScopes(run, graph, plan, current) {
    const scopes = [];
    for (const [fanout, { body }] of plan.fanouts) {
      const fanoutStep = current.get(scopeKey(fanout, ''));
      const state = fanoutStep && fanoutStep.state === 'running' ? fanoutState(fanoutStep) : null;
      if (!state) continue;
      const segments = graph.order.filter((key) => body.has(key));
      for (let index = 0; index < state.count; index += 1) {
        if (!state.dropped.has(index)) scopes.push({ itemKey: itemKeyOf(fanout, index), parentStepId: fanoutStep.id, segments });
      }
    }
    return scopes;
  }

  /**
   * Keeps each running fanout step's progress, and completes it once every
   * item has ended; answers true when one completed. The step's
   * result is { count }, written here, not port-checked:
   * item and index are per-scope ports and never stored on the fanout row.
   */
  function settleFanouts(run, plan, current) {
    let completed = false;
    for (const [fanout, { body }] of plan.fanouts) {
      const fanoutStep = current.get(scopeKey(fanout, ''));
      if (!fanoutStep || fanoutStep.state !== 'running' || !fanoutState(fanoutStep)) continue;
      const progress = itemProgress({ fanoutStep, body: [...body], current: (segment, itemKey) => current.get(scopeKey(segment, itemKey)) || null });
      if (progress.ended) {
        endStep(fanoutStep, 'succeeded', { outputs_json: json({ count: progress.count }) });
        completed = true;
        continue;
      }
      const reason = progressText(progress);
      if (fanoutStep.wait_reason !== reason) setWaitReason(fanoutStep, reason, { children: true });
    }
    return completed;
  }

  /** The item keys of dropped items, for the run's end rule. */
  function droppedItems(plan, current) {
    const out = new Set();
    for (const [fanout] of plan.fanouts) {
      const state = fanoutState(current.get(scopeKey(fanout, '')));
      if (state) for (const index of state.dropped) out.add(itemKeyOf(fanout, index));
    }
    return out;
  }

  /**
   * Whether the run may start steps now: the scheduler's rule, which the GPU
   * line reads too (startsAllowedFor), so a wait it passes over is exactly one
   * the scheduler would not start. A run that holds only on a step's gate
   * still starts its other steps; a hold that blocksStarts does not.
   */
  const startsAllowed = (run) => !!run && ['running', 'holding'].includes(run.state) && !blocksStarts(holdsOf(run));

  /** startsAllowed by run id (the GPU line's eligibility). */
  function startsAllowedFor(runId) {
    return startsAllowed(repo.runById(text(runId)));
  }

  /** A control's value for `run` ('on', 'off'), or null when `model` declares no such control. */
  function controlValueOf(run, key, model) {
    if (typeof pipelines.controlValue !== 'function') return null;
    try {
      return pipelines.controlValue(run.pipeline_id, key, model);
    } catch (error) {
      warn(`control ${key} could not be read: ${error?.message || error}`);
      return null;
    }
  }

  /**
   * The control as the pipeline's head declares it, with its value: an
   * object, null when the head no longer declares it (a later save removed
   * or renamed it), or undefined when that cannot be told (no such reader).
   */
  function headControlOf(pipelineId, key) {
    if (typeof pipelines.headControl !== 'function') return undefined;
    try {
      return pipelines.headControl(pipelineId, key);
    } catch (error) {
      warn(`control ${key} could not be read: ${error?.message || error}`);
      return undefined;
    }
  }

  /**
   * A wait_control step not started yet: its wait text while the control
   * has not the value it waits for, else null (it may start). The step
   * starts on the run's pin, so that revision declares the control; the
   * value is the one set on the head. A control the head no longer declares
   * can never be flipped: the step starts and fails with the reason.
   */
  function controlWait(step, run) {
    const { model } = runRevision(run);
    const segment = model.segments?.[step.segment] || {};
    const waitFor = switchValue(segment.wait_for) || 'on';
    const control = declaredControl(model, segment.control);
    if (!control) return null; // the check refuses this; started, the step fails with its reason
    const current = headControlOf(run.pipeline_id, control.key);
    if (current === null) return null;
    const value = current ? current.value : controlValueOf(run, control.key, model);
    return value === null || value === waitFor ? null : controlWaitText(current || control, value);
  }

  function beforeStart(step, run) {
    for (const hook of [...hooks.beforeStart, ...hooks.beforeStartLast]) {
      try {
        const answer = hook(stepView(step), runView(run));
        if (answer?.wait) return String(answer.wait).slice(0, 300);
      } catch (error) {
        warn(`beforeStart hook failed: ${error?.message || error}`);
      }
    }
    return null;
  }

  function startStep(run, step, current) {
    const at = iso();
    // The attempt starts on the run's pin: from here on it reads only this revision.
    repo.updateStep(step.id, { state: 'running', rev: run.rev, wait_reason: null, started_at: at }, at);
    const running = repo.stepById(step.id);
    const segment = stepModel(running, run).segments?.[step.segment] || {};
    // A join reads its inputs per item when it starts, not from its own scope.
    const { values, problems } = segment.type === JOIN_TYPE ? { values: {}, problems: [] } : resolveInputs(run, running, current);
    repo.updateStep(step.id, { inputs_json: json(values) }, iso());
    const started = repo.stepById(step.id);
    touch(step.id);
    tell('step_started', run, started, { from: step.state, to: 'running' });
    callHooks('onStepStarted', stepView(started), runView(run));
    if (problems.length) {
      failStep(started, { code: 'input_check', message: problems.map((problem) => problem.message).join('; ').slice(0, 2000), findings: problems.map((problem) => problem.message) });
      return;
    }
    if (Number.isInteger(segment.timeout_minutes) && segment.timeout_minutes > 0) setDeadline(started, segment.timeout_minutes * 60_000);
    callHandler(step.id, 'start');
  }

  function advance(runId) {
    if (isHeld()) return;
    let run = repo.runById(runId);
    if (!run || !['running', 'holding'].includes(run.state)) return;
    const ending = endingOf(run);
    if (ending) return advanceFinally(run, ending);
    const graph = graphOf(run);
    const plan = planOf(run);
    const topSegments = graph.order.filter((key) => !plan.bodyOf.has(key));

    // Segments that can now be decided get a step: ready, or skipped. The
    // run's own scope holds the segments outside every fanout body; each
    // item of a running fanout is a scope of its body.
    for (let changed = true; changed;) {
      changed = false;
      const current = currentSteps(repo.stepsOfRun(run.id));
      const scopes = [{ itemKey: '', parentStepId: null, segments: topSegments }, ...itemScopes(run, graph, plan, current)];
      for (const scope of scopes) {
        for (const key of scope.segments) {
          if (current.has(scopeKey(key, scope.itemKey))) continue;
          const verdict = decide(graph, current, key, scope.itemKey, plan);
          if (verdict === 'wait') continue;
          insertStep(run, { segment: key, itemKey: scope.itemKey, parentStepId: scope.parentStepId, state: verdict === 'skip' ? 'skipped' : 'ready' });
          changed = true;
        }
      }
      if (!changed && settleFanouts(run, plan, currentSteps(repo.stepsOfRun(run.id)))) changed = true;
    }

    let current = currentSteps(repo.stepsOfRun(run.id));
    let live = [...current.values()].filter((row) => ACTIVE_STEP_STATES.includes(row.state));
    // What takes one of run.max_steps. A container (a fanout waiting on
    // its items) and a step held on the owner (a gate, ctx.hold) do not
    // (R1, reading (a)). A step that waits in beforeStart for a resource
    // (session cap, GPU queue) does: the resource is freed from outside the
    // run, so this cannot deadlock.
    // A wait_control step takes no slot either: it does no work and waits on
    // the owner, so a control left off never keeps other steps from starting.
    const controlGate = (row) => graph.segment(row.segment)?.type === WAIT_CONTROL_TYPE;
    const counted = (row) => ['running', 'waiting'].includes(row.state) && !(row.state === 'running' && handlerState(row).__children) && !controlGate(row);

    // A step boundary: pending holds (a pause asked while a step ran) take effect
    // once no counted step runs any more.
    let holds = holdsOf(run);
    if (holds.some((entry) => entry.pending) && !live.some((row) => row.state === 'running' && counted(row))) {
      holds = holds.map((entry) => (entry.pending ? { ...entry, pending: false } : entry));
      writeHolds(run.id, holds);
    }

    // The run's state follows from its holds (a cache; a boot recomputes it).
    const wanted = holding(holds) ? 'holding' : 'running';
    const reason = holdReason(holds);
    if (wanted !== run.state || (run.wait_reason || null) !== reason) {
      repo.updateRun(run.id, { state: wanted, wait_reason: reason }, iso());
      const before = run.state;
      run = repo.runById(run.id);
      if (wanted !== before) tell(wanted === 'holding' ? 'run_holding' : 'run_resumed', run);
    }

    if (startsAllowed(run)) {
      let occupied = live.filter(counted).length;
      const limit = stepLimit(run);
      // max_parallel counts items in flight (started, not ended, not dropped), not steps.
      const inFlight = new Map();
      for (const [fanout, { body }] of plan.fanouts) {
        const fanoutStep = current.get(scopeKey(fanout, ''));
        if (!fanoutStep || fanoutStep.state !== 'running') continue;
        const progress = itemProgress({ fanoutStep, body: [...body], current: (segment, itemKey) => current.get(scopeKey(segment, itemKey)) || null });
        const max = graph.segment(fanout)?.max_parallel;
        inFlight.set(fanout, { items: progress.inFlight, max: Number.isInteger(max) && max > 0 ? max : PIPELINE_ENGINE_DEFAULTS.maxParallel });
      }
      // Order: segment order in the file, then the item index (#2 before #10).
      const candidates = live.filter((row) => row.state === 'ready' || row.state === 'waiting')
        .sort((a, b) => (graph.index.get(a.segment) - graph.index.get(b.segment)) || compareItemKeys(a.item_key, b.item_key));
      for (const row of candidates) {
        // A ready row at the limit waits, but the pass goes on: a later step that
        // already waits for a resource (it holds its slot) must be asked again,
        // or the head of a GPU line never takes the slot that was freed for it.
        const gateRow = controlGate(row);
        if (row.state === 'ready' && occupied >= limit && !gateRow) continue;
        const item = readItemKey(row.item_key);
        const gate = item ? inFlight.get(item.fanout) : null;
        if (gate && row.state === 'ready' && !gate.items.has(item.index)) {
          if (gate.items.size >= gate.max) continue;
          gate.items.add(item.index);
        }
        const wait = gateRow ? controlWait(row, run) : beforeStart(row, run);
        if (wait) {
          if (row.state === 'ready' && !gateRow) occupied += 1;
          if (row.state !== 'waiting' || row.wait_reason !== wait) {
            repo.updateStep(row.id, { state: 'waiting', wait_reason: wait }, iso());
            tell('step_waiting', run, repo.stepById(row.id));
          }
          continue;
        }
        if (row.state === 'ready' && !gateRow) occupied += 1;
        startStep(run, row, current);
        run = repo.runById(run.id);
        if (!startsAllowed(run)) return;
      }
      current = currentSteps(repo.stepsOfRun(run.id));
      // The fanouts' progress after the starts ("items 0/4 done, 2 running").
      if (settleFanouts(run, plan, current)) schedule(run.id);
      current = currentSteps(repo.stepsOfRun(run.id));
      live = [...current.values()].filter((row) => ACTIVE_STEP_STATES.includes(row.state));
    }

    // Nothing active, nothing left to decide, nothing that holds (a stall entry does not): the run has ended.
    run = repo.runById(run.id);
    if (!live.length && run.state === 'running' && !holding(holdsOf(run))) {
      // A failed step that no policy picked up never ends a run as a success;
      // a dropped item's failed step does not count.
      const dropped = droppedItems(plan, current);
      const failed = [...current.values()].find((row) => row.state === 'failed' && !dropped.has(row.item_key));
      if (failed) endRun(run, 'failed', { code: 'step_failed', message: `step ${failed.segment} failed`, stepId: failed.id });
      else endSucceeded(run, current);
      return;
    }
    // A run that now waits only on a gate frees its slot: the queue moves at once.
    if (repo.countInStates(run.pipeline_id, ['queued']) && !takesSlot(run)) promoteQueued(run.pipeline_id);
  }

  /** A run ends as a success; one whose pipeline declares `outputs:` ends with them, or failed when one is missing. */
  function endSucceeded(run, current) {
    const { model } = runRevision(run);
    if (!Array.isArray(model.outputs)) return endRun(run, 'succeeded');
    const valueOf = (segment, port) => {
      const row = current.get(scopeKey(segment, ''));
      return row?.state === 'succeeded' ? parseJson(row.outputs_json, {})?.[port] : undefined;
    };
    // An output read from a step skipped by its own policy is left out, required or not (offline: skip, failure.skip).
    const offlineSkipped = (segment) => {
      const row = current.get(scopeKey(segment, ''));
      return row?.state === 'skipped' && skippedByPolicy(parseJson(row.error_json, {}));
    };
    const { outputs, missing, problems } = runOutputs(model, valueOf, { helpers: { checkPortValue }, offlineSkipped });
    if (missing.length) return endRun(run, 'failed', { code: 'output_missing', message: `output ${missing.join(', ')} missing` });
    if (problems.length) return endRun(run, 'failed', { code: 'output_check', message: problems.map((problem) => problem.message).join('; ').slice(0, 2000) });
    repo.updateRun(run.id, { outputs_json: json(outputs) }, iso());
    return endRun(repo.runById(run.id), 'succeeded');
  }

  // -- runs -------------------------------------------------------------------------------

  function settleRun(run) {
    callHooks('onRunEnded', runView(run));
    repo.updateRun(run.id, { settled_at: iso() }, iso());
  }

  function endRun(run, state, error = null, actor = null) {
    const at = iso();
    for (const entry of holdsOf(run)) if (entry.cardId) withdrawCard(entry.cardId);
    repo.updateRun(run.id, { hold_json: null }, at);
    for (const row of repo.stepsOfRun(run.id)) {
      if (!row.superseded_at && ACTIVE_STEP_STATES.includes(row.state)) cancelStep(row);
    }
    repo.updateRun(run.id, { state, ended_at: at, wait_reason: null, error_json: json(error) }, at);
    const ended = repo.runById(run.id);
    tell('run_ended', ended, null, { from: run.state, to: state, ...(actor ? { actor } : {}) });
    settleRun(ended);
    promoteQueued(run.pipeline_id);
    return ended;
  }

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
   * missing required input skips it. Every other active step is cancelled.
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
      if (fresh.id !== row?.id && !fresh.superseded_at && ACTIVE_STEP_STATES.includes(fresh.state)) cancelStep(fresh);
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

  /** Stop on a run that ends: the finally step is cut short (failed, its handler told, its card and stall entry gone); the run then ends. */
  function cutFinally(run, ending, error = { code: 'stopped_by_control', message: 'the finally segment was cut short by stop' }) {
    const row = currentSteps(repo.stepsOfRun(run.id)).get(scopeKey(ending.segment, ''));
    if (row && ACTIVE_STEP_STATES.includes(row.state)) {
      if (row.state === 'running' || row.state === 'held') callHandler(row.id, 'cancel');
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
    if (wait) {
      if (row.state !== 'waiting' || row.wait_reason !== wait) {
        repo.updateStep(row.id, { state: 'waiting', wait_reason: wait }, iso());
        tell('step_waiting', run, repo.stepById(row.id));
      }
      return;
    }
    startStep(run, row, currentSteps(repo.stepsOfRun(run.id)));
  }

  function effectiveParallel(pipeline) {
    const model = pipeline.model || {};
    if (hasPermanentExecutor(model)) return 1;
    const value = model.run?.parallel;
    return Number.isInteger(value) && value > 0 ? value : PIPELINE_ENGINE_DEFAULTS.parallel;
  }

  /**
   * Whether a live run takes one of its pipeline's `parallel` slots. A run
   * whose only open steps are gate holds (an owner_gate or maintainer_gate
   * step held on its answer, a wait_control step waiting on its switch; a
   * fanout counts by its items) waits on a person and does not. Any other
   * open step, or any other hold (a failure, a pause, a route loop), keeps
   * the slot; an answered gate or a flipped switch takes it again.
   */
  function takesSlot(run) {
    if (!['running', 'holding'].includes(run.state)) return false;
    const gates = new Set();
    for (const row of currentSteps(repo.stepsOfRun(run.id)).values()) {
      if (!ACTIVE_STEP_STATES.includes(row.state)) continue;
      const type = stepModel(row, run).segments?.[row.segment]?.type;
      if ((row.state === 'held' && GATE_SEGMENT_TYPES.includes(type)) || (row.state === 'waiting' && type === WAIT_CONTROL_TYPE)) gates.add(row.id);
      else if (!(row.state === 'running' && type === FANOUT_TYPE && handlerState(row).__children)) return true;
    }
    return !gates.size || holdsOf(run).some((entry) => entry.kind !== 'stall' && !(entry.kind === 'step' && gates.has(entry.stepId)));
  }

  // A permanent executor's runs share one session: there every live run keeps its slot.
  function slotsTaken(pipeline) {
    const live = repo.runsInStates(pipeline.id, ['running', 'holding']);
    return hasPermanentExecutor(pipeline.model || {}) ? live.length : live.filter(takesSlot).length;
  }

  /**
   * A queued run starts: re-pinned to the head and its inputs checked again.
   * A check that fails ends it as failed, with the reason.
   */
  function startQueuedRun(run, top) {
    const at = iso();
    // A child keeps the revision its root pinned; a root that calls
    // pipelines pins its call tree with its start, or waits for it.
    const rev = run.parent_run_id ? run.rev : top.version;
    const model = run.parent_run_id ? modelAt(run.pipeline_id, rev) : top.model;
    const tree = calls && !run.parent_run_id ? calls.pinTree(model) : { pins: null };
    if (tree.wait) {
      if (run.wait_reason !== tree.wait) repo.updateRun(run.id, { wait_reason: tree.wait }, at);
      return null;
    }
    // The tree's pins take the scripts of each pipeline in it, in the same write (none: left out).
    const treeScripts = tree.pins ? treeScriptPins(tree.pins.pins) : {};
    const pins = tree.pins ? { pins_json: json({ ...tree.pins, ...(Object.keys(treeScripts).length ? { scripts: treeScripts } : {}) }) } : {};
    const checked = checkRunInputs(model, parseJson(run.inputs_json, {}), { measure });
    if (checked.problems.length) {
      repo.updateRun(run.id, { rev, state: 'running', started_at: at }, at);
      return endRun(repo.runById(run.id), 'failed', {
        code: 'input_check',
        message: `the inputs do not fit revision ${rev}: ${checked.problems.map((problem) => problem.message).join('; ')}`.slice(0, 2000),
        problems: checked.problems,
      });
    }
    // Its scripts are taken with its revision, in the same write; a child
    // takes those its root pinned with its revision.
    const scripts_json = json(scriptPins(run.pipeline_id, model, run.parent_run_id ? childScriptPins(run) : null));
    repo.updateRun(run.id, { rev, ...pins, scripts_json, inputs_json: json(checked.values), state: 'running', started_at: at, wait_reason: null }, at);
    const started = repo.runById(run.id);
    tell('run_started', started, null, { from: 'queued', to: 'running' });
    schedule(run.id);
    return started;
  }

  /**
   * Starts queued runs of a pipeline while it has free slots;
   * reads the head only. A run that fails its input check at start ends, and
   * that end asks for promotion again: the call inside is noted and done once
   * the outer pass is through, never on that pass's stale list.
   */
  const promoting = new Set();
  const promoteAgain = new Set();
  function promoteQueued(pipelineId) {
    if (promoting.has(pipelineId)) {
      promoteAgain.add(pipelineId);
      return;
    }
    promoting.add(pipelineId);
    try {
      do {
        promoteAgain.delete(pipelineId);
        promotePass(pipelineId);
      } while (promoteAgain.has(pipelineId));
    } finally {
      promoting.delete(pipelineId);
      promoteAgain.delete(pipelineId);
    }
  }

  function promotePass(pipelineId) {
    const top = head(pipelineId);
    if (!top || top.deletedAt) return;
    const queued = repo.runsInStates(pipelineId, ['queued']);
    if (!queued.length) return;
    const note = (run, reason) => { if (run.wait_reason !== reason) repo.updateRun(run.id, { wait_reason: reason }, iso()); };
    if (top.paused) {
      for (const run of queued) note(run, run.parent_run_id ? 'child pipeline paused' : run.manual_start ? 'waiting for a manual start' : 'the pipeline is paused');
      return;
    }
    // A child runs its root's pin: the head's draft or problems do not hold it.
    const usable = top.state === 'active' && top.usable;
    const parallel = effectiveParallel(top);
    let place = 0;
    for (const listed of queued) {
      // Each row read again, the slots counted again: a start may have ended a run.
      const run = repo.runById(listed.id);
      if (!run || run.state !== 'queued') continue;
      if (!usable && !run.parent_run_id) {
        note(run, 'pipeline not usable');
        continue;
      }
      if (run.manual_start) {
        note(run, 'waiting for a manual start');
        continue;
      }
      if (slotsTaken(top) < parallel) {
        startQueuedRun(run, top);
      } else {
        place += 1;
        note(run, `in the queue (${ordinal(place)} in line)`);
      }
    }
  }

  function insertSkipped(base, code, message, details = {}) {
    const at = iso();
    const row = { ...base, state: 'skipped', manual_start: 0, error_json: json({ code, message, ...details }), ended_at: at, settled_at: at, dedupe_key: null };
    repo.insertRun(row);
    const stored = repo.runById(row.id);
    tell('run_skipped', stored);
    return { ok: false, runId: stored.id, seq: stored.seq, state: 'skipped', reason: message, code, ...details };
  }

  /**
   * A trigger: a new run of the pipeline, queued or started, or a skipped
   * row with the reason. Answers { ok, runId, seq, state, duplicate?, reason?, code?, problems? }.
   */
  function trigger({ pipeline: ref, source = {}, inputs = {}, dedupeKey = null, parent = null, skip = null } = {}) {
    const kind = text(source?.kind);
    if (!PIPELINE_TRIGGER_KINDS.includes(kind)) fail(PIPELINE_RUN_ERRORS.invalid, `source.kind must be one of ${PIPELINE_TRIGGER_KINDS.join(', ')}`, { field: 'source.kind' });
    const top = pipelines.read(ref);
    if (utf8Bytes(inputs ?? {}) > PIPELINE_ENGINE_LIMITS.runInputs) fail(PIPELINE_RUN_ERRORS.invalid, `the inputs are larger than ${PIPELINE_ENGINE_LIMITS.runInputs} bytes`, { field: 'inputs' });
    const dedupe = text(dedupeKey).slice(0, 500) || null;
    const parentRun = parent?.runId ? repo.runById(parent.runId) : null;
    // A child takes the revision its root pinned, never the head's.
    const pin = parentRun && calls ? calls.childPin(parentRun, top.key) : null;
    const runId = randomId(PIPELINE_RUN_ID_PREFIX);
    const at = iso();
    const base = {
      id: runId,
      pipeline_id: top.id,
      rev: pin?.pipelineId === top.id ? pin.rev : top.version,
      seq: 0,
      state: 'queued',
      manual_start: 0,
      trigger_json: json({ ...(isMap(source) ? source : {}), kind, ...(dedupe ? { dedupeKey: dedupe } : {}) }),
      inputs_json: json(isMap(inputs) ? inputs : {}),
      outputs_json: null,
      error_json: null,
      hold_json: null,
      counters_json: '{}',
      wait_reason: null,
      project_ref_json: null,
      parent_run_id: parentRun?.id || null,
      parent_step_id: parentRun ? text(parent.stepId) || null : null,
      root_run_id: parentRun ? (parentRun.root_run_id || parentRun.id) : null,
      depth: parentRun ? parentRun.depth + 1 : 0,
      pins_json: null,
      dedupe_key: dedupe,
      created_at: at,
      started_at: null,
      ended_at: null,
      settled_at: null,
      updated_at: at,
    };
    const duplicate = (existing) => ({ ok: true, runId: existing.id, seq: existing.seq, state: existing.state, duplicate: true });
    // Lookup, seq and insert in one synchronous transaction.
    const answer = db.transaction(() => {
      if (dedupe) {
        const existing = repo.runByDedupe(top.id, dedupe);
        if (existing) return duplicate(existing);
      }
      // A call too deep, in a cycle or over the tree's size leaves no row.
      const refused = parentRun && calls ? calls.guard(parentRun, top.id) : null;
      if (refused) return { ok: false, state: null, code: refused.code, reason: refused.message };
      base.seq = repo.nextSeq(top.id);
      // A trigger the caller already refused (an event loop) is a skip with its reason.
      if (isMap(skip) && !parentRun) return insertSkipped(base, text(skip.code) || 'skipped', text(skip.message).slice(0, 2000) || 'skipped');
      // A child runs its pin: the head's draft, problems or pause queue it (promotePass) but never skip it.
      if (!parentRun && (top.state !== 'active' || !top.usable)) {
        return insertSkipped(base, 'pipeline_unusable', top.state !== 'active' ? 'the pipeline is a draft' : 'the pipeline has problems');
      }
      if (top.paused && !parentRun) return insertSkipped(base, 'paused', 'paused');
      const model = modelAt(top.id, base.rev);
      const missing = [...new Set(Object.values(model.segments || {}).map((segment) => segment?.type).filter((type) => !handlers.has(type)))];
      if (missing.length) return insertSkipped(base, 'no_handler', `segment type ${missing.join(', ')} cannot run on this relay yet`);
      const checked = checkRunInputs(model, inputs, { measure });
      if (checked.problems.length) {
        return insertSkipped(base, 'input_check', checked.problems.map((problem) => problem.message).join('; ').slice(0, 2000), { problems: checked.problems });
      }
      base.inputs_json = json(checked.values);
      const autostart = typeof model.run?.autostart === 'boolean' ? model.run.autostart : PIPELINE_ENGINE_DEFAULTS.autostart;
      // The owner's manual Run is itself the start; a call from another run
      // is no trigger; everything else obeys autostart.
      const manual = kind !== 'manual' && kind !== 'pipeline' && !autostart;
      const parallel = effectiveParallel(top);
      const active = slotsTaken(top);
      const waiting = repo.runsInStates(top.id, ['queued']);
      const startsNow = !manual && active < parallel && !waiting.some((run) => !run.manual_start);
      if (!startsNow && !parentRun) {
        const cap = Number.isInteger(model.run?.queue_cap) ? model.run.queue_cap : PIPELINE_ENGINE_DEFAULTS.queueCap;
        if (repo.countQueuedTop(top.id) >= cap) return insertSkipped(base, 'queue_full', `the queue is full (${cap} runs wait)`);
      }
      base.manual_start = manual ? 1 : 0;
      base.wait_reason = manual ? 'waiting for a manual start' : null;
      try {
        repo.insertRun(base);
      } catch (error) {
        const existing = dedupe && /UNIQUE/.test(String(error?.message)) ? repo.runByDedupe(top.id, dedupe) : null;
        if (existing) return duplicate(existing);
        throw error;
      }
      tell('run_queued', repo.runById(runId));
      promoteQueued(top.id);
      const run = repo.runById(runId);
      return { ok: true, runId: run.id, seq: run.seq, state: run.state };
    }).immediate();
    return answer;
  }

  /** A person's Start of a run that waits for one (autostart off). */
  function startRun(runId, actor = null) {
    const run = loadRun(runId);
    if (run.state !== 'queued') fail(PIPELINE_RUN_ERRORS.runState, `run ${run.seq} is ${run.state}, not queued`, { state: run.state });
    repo.updateRun(run.id, { manual_start: 0, wait_reason: null }, iso());
    tell('run_released', repo.runById(run.id), null, { actor: actor?.kind || null });
    promoteQueued(run.pipeline_id);
    const after = repo.runById(run.id);
    return { ok: true, runId: after.id, state: after.state };
  }

  function stepOf(run, stepId) {
    const step = repo.stepById(text(stepId));
    if (!step || step.run_id !== run.id) fail(PIPELINE_RUN_ERRORS.stepNotFound, 'no such step in this run', { step: text(stepId) });
    return step;
  }

  const failureHoldOf = (run, stepId) => holdsOf(run).find((entry) => ['failure', 'route_loop'].includes(entry.kind) && (!stepId || entry.stepId === stepId));

  /**
   * The run controls (control_run, the hold card, the run view): pause,
   * resume, cancel, retry_step, send_back, stop, cancel_step, continue.
   */
  function controlRun(runId, options = {}) {
    const before = holdActor;
    holdActor = options.actor || null;
    try {
      return applyControl(runId, options);
    } finally {
      holdActor = before;
    }
  }

  function applyControl(runId, { action, step: stepId = null, segment = null, item = null, actor = null } = {}) {
    if (!PIPELINE_CONTROL_ACTIONS.includes(action)) fail(PIPELINE_RUN_ERRORS.invalid, `action must be one of ${PIPELINE_CONTROL_ACTIONS.join(', ')}`, { field: 'action' });
    const run = loadRun(runId);
    if (!['queued', 'running', 'holding'].includes(run.state)) fail(PIPELINE_RUN_ERRORS.runState, `run ${run.seq} has ended (${run.state})`, { state: run.state });
    const actorClass = actor?.kind || null;
    const needsStarted = () => {
      if (run.state === 'queued') fail(PIPELINE_RUN_ERRORS.runState, `run ${run.seq} has not started`, { state: run.state });
    };
    const ending = endingOf(run);
    if (ending && !['stop', 'cancel_step', 'keep_waiting'].includes(action)) {
      fail(PIPELINE_RUN_ERRORS.runState, `run ${run.seq} is ending already: its finally segment ${ending.segment} runs; stop cuts it short`, { state: run.state });
    }
    switch (action) {
      case 'pause': {
        needsStarted();
        if (holdsOf(run).some((entry) => entry.kind === 'paused')) fail(PIPELINE_RUN_ERRORS.runState, `run ${run.seq} is paused already`, { state: run.state });
        const running = repo.stepsOfRun(run.id).some((row) => !row.superseded_at && row.state === 'running');
        addHold(run, { kind: 'paused', pending: running });
        tell(running ? 'run_pause_asked' : 'run_holding', repo.runById(run.id), null, { actor: actorClass });
        schedule(run.id);
        break;
      }
      case 'resume': {
        needsStarted();
        if (!dropHolds(run.id, (entry) => entry.kind === 'paused')) fail(PIPELINE_RUN_ERRORS.runState, `run ${run.seq} is not paused`, { state: run.state });
        schedule(run.id);
        break;
      }
      case 'cancel': {
        if (run.state === 'queued') {
          repo.updateRun(run.id, { state: 'cancelled', ended_at: iso(), settled_at: iso(), wait_reason: null, error_json: json({ code: 'cancelled', message: 'cancelled before it started' }) }, iso());
          tell('run_ended', repo.runById(run.id), null, { from: 'queued', to: 'cancelled', actor: actorClass });
          promoteQueued(run.pipeline_id);
          break;
        }
        endOrFinally(run, 'cancelled', { code: 'cancelled', message: 'the run was cancelled' }, actorClass);
        break;
      }
      case 'stop': {
        needsStarted();
        if (ending) cutFinally(run, ending);
        else endOrFinally(run, 'failed', { code: 'stopped', message: 'the run was stopped' }, actorClass);
        break;
      }
      case 'retry_step': {
        needsStarted();
        const hold = failureHoldOf(run, stepId);
        const step = stepOf(run, stepId || hold?.stepId);
        if (step.state !== 'failed' || step.superseded_at || !hold) fail(PIPELINE_RUN_ERRORS.runState, 'only the failed step a run holds for can be retried', { state: step.state });
        dropHolds(run.id, (entry) => entry.id === hold.id);
        // The owner's Retry starts a fresh activation.
        insertStep(repo.runById(run.id), { segment: step.segment, itemKey: step.item_key, parentStepId: step.parent_step_id, feedback: feedbackOf(step), activation: true });
        schedule(run.id);
        break;
      }
      case 'continue': {
        needsStarted();
        const hold = holdsOf(run).find((entry) => entry.kind === 'route_loop' && (!stepId || entry.stepId === stepId));
        if (!hold) fail(PIPELINE_RUN_ERRORS.runState, 'the run holds for no route loop', { state: run.state });
        dropHolds(run.id, (entry) => entry.id === hold.id);
        repo.updateRun(run.id, { counters_json: json({ ...counters(run), routeLoops: 0 }) }, iso());
        const step = stepOf(run, hold.stepId);
        routeBack(step, hold.target, null);
        schedule(run.id);
        break;
      }
      case 'send_back': {
        needsStarted();
        const hold = failureHoldOf(run, stepId);
        const from = stepOf(run, stepId || hold?.stepId);
        const target = text(segment);
        const graph = graphOf(run);
        if (!graph.has(target)) fail(PIPELINE_RUN_ERRORS.invalid, `no segment ${target} in this run's pipeline`, { field: 'segment' });
        if (target !== from.segment && !graph.upstream(from.segment).has(target)) {
          fail(PIPELINE_RUN_ERRORS.invalid, `${target} is not before ${from.segment}; a send-back goes to a segment the step depends on`, { field: 'segment' });
        }
        if (hold) dropHolds(run.id, (entry) => entry.id === hold.id);
        sendBack(repo.runById(run.id), from, target, from.state === 'failed' ? feedbackOf(from) : [], { activation: true });
        schedule(run.id);
        break;
      }
      case 'retry_item': {
        // A fresh activation of the item's failed step only, not of the whole item.
        needsStarted();
        const itemKey = text(item);
        if (!readItemKey(itemKey)) fail(PIPELINE_RUN_ERRORS.invalid, 'item must be an item key such as split#3', { field: 'item' });
        const hold = holdsOf(run).find((entry) => entry.kind === 'failure' && entry.itemKey === itemKey && (!stepId || entry.stepId === stepId));
        const step = hold ? stepOf(run, hold.stepId) : null;
        if (!step || step.state !== 'failed' || step.superseded_at) fail(PIPELINE_RUN_ERRORS.runState, `item ${itemKey} holds for no failed step`, { item: itemKey });
        dropHolds(run.id, (entry) => entry.id === hold.id);
        insertStep(repo.runById(run.id), { segment: step.segment, itemKey: step.item_key, parentStepId: step.parent_step_id, feedback: feedbackOf(step), activation: true });
        schedule(run.id);
        break;
      }
      case 'drop_item': {
        // The item's running steps are cancelled (not failed), its index
        // kept on the fanout step; the join and recover read it there.
        needsStarted();
        const itemKey = text(item);
        const parsed = readItemKey(itemKey);
        if (!parsed) fail(PIPELINE_RUN_ERRORS.invalid, 'item must be an item key such as split#3', { field: 'item' });
        const current = currentSteps(repo.stepsOfRun(run.id));
        const fanoutStep = current.get(scopeKey(parsed.fanout, itemKey.slice(0, Math.max(0, itemKey.lastIndexOf('/')))));
        const state = fanoutStep?.state === 'running' ? fanoutState(fanoutStep) : null;
        if (!state || parsed.index >= state.count) fail(PIPELINE_RUN_ERRORS.runState, `no running fanout has the item ${itemKey}`, { item: itemKey });
        if (state.dropped.has(parsed.index)) fail(PIPELINE_RUN_ERRORS.runState, `item ${itemKey} was dropped already`, { item: itemKey });
        repo.updateStep(fanoutStep.id, { handler_json: withDropped(fanoutStep, parsed.index) }, iso());
        for (const row of repo.stepsOfRun(run.id)) {
          if (row.item_key === itemKey && !row.superseded_at && ACTIVE_STEP_STATES.includes(row.state)) cancelStep(row);
        }
        dropHolds(run.id, (entry) => entry.itemKey === itemKey && ['failure', 'route_loop', 'step'].includes(entry.kind));
        tell('item_dropped', repo.runById(run.id), repo.stepById(fanoutStep.id), { actor: actorClass, itemKey });
        schedule(run.id);
        break;
      }
      case 'keep_waiting': {
        // A stalled step: its stall card goes and its quiet period starts again.
        needsStarted();
        const step = stepOf(run, stepId || holdsOf(run).find((entry) => entry.kind === 'stall')?.stepId || null);
        if (step.state !== 'running' || step.superseded_at) fail(PIPELINE_RUN_ERRORS.stepNotRunning, `step ${step.segment} is ${step.state}`, { state: step.state });
        dropHolds(run.id, (entry) => entry.kind === 'stall' && entry.stepId === step.id);
        touch(step.id);
        break;
      }
      case 'cancel_step': {
        needsStarted();
        const step = stepOf(run, stepId);
        if (!['running', 'waiting', 'held'].includes(step.state) || step.superseded_at) fail(PIPELINE_RUN_ERRORS.stepNotRunning, `step ${step.segment} is ${step.state}`, { state: step.state });
        if (step.state === 'running' || step.state === 'held') callHandler(step.id, 'cancel');
        failStep(step, { code: 'cancelled_by_control', message: 'the step was cancelled' });
        break;
      }
      default:
        break;
    }
    const after = repo.runById(run.id);
    return { ok: true, runId: after.id, state: after.state };
  }

  // -- step results and events ------------------------------------------------------

  const sameRelay = (a, b) => stepRelayId(a, selfRelayId) === stepRelayId(b, selfRelayId);
  const live = (id) => {
    try {
      return text(liveConversationId(text(id))) || text(id);
    } catch {
      return text(id);
    }
  };

  /**
   * step_result { run, step, outputs, status: ok|failed, note } from the
   * step's own session. Structural errors refuse the call; a port check
   * that fails is a failed attempt.
   */
  function submitStepResult({ run: runId, step: stepId, outputs, status = 'ok', note = '', caller = {} } = {}) {
    const run = loadRun(runId);
    const step = stepOf(run, stepId);
    const liveStep = live(step.conversation_id);
    const liveCaller = live(caller?.conversationId);
    if (!liveCaller || liveCaller !== liveStep || !sameRelay(caller?.relayId, step.relay)) {
      fail(PIPELINE_RUN_ERRORS.stepNotYours, 'a step result comes only from the step\'s own session', {});
    }
    if (status !== 'ok' && status !== 'failed') fail(PIPELINE_RUN_ERRORS.invalid, 'status must be ok or failed', { field: 'status' });
    if (status === 'ok' && !isMap(outputs)) fail(PIPELINE_RUN_ERRORS.invalid, 'outputs must be a JSON object keyed by output port names', { field: 'outputs' });
    if (outputs !== undefined && outputs !== null && utf8Bytes(outputs) > PIPELINE_ENGINE_LIMITS.stepResult) {
      fail(PIPELINE_RUN_ERRORS.stepTooBig, `the outputs are larger than ${PIPELINE_ENGINE_LIMITS.stepResult} bytes`, { max: PIPELINE_ENGINE_LIMITS.stepResult });
    }
    // The same accepted result sent again answers the same success, also when
    // a beforeResult fill or an onResult completion stored other outputs.
    const sent = status === 'ok' ? json(outputs) : null;
    if (step.state === 'succeeded' && !step.superseded_at && sent !== null && (sent === step.outputs_json || handlerState(step).__raw === digest(sent))) {
      return { ok: true, run: run.id, step: step.id, state: 'succeeded', attempt: step.attempt, runState: repo.runById(run.id).state };
    }
    if (step.state === 'failed' && !step.superseded_at && handlerState(step).__refusal) {
      // A late result for an attempt its refusal already failed.
      fail(PIPELINE_RUN_ERRORS.stepNotRunning, `attempt ${step.attempt} already failed after a refusal`, { state: step.state, attempt: step.attempt });
    }
    if (step.state !== 'running' || step.superseded_at) fail(PIPELINE_RUN_ERRORS.stepNotRunning, `step ${step.segment} is ${step.superseded_at ? 'superseded' : step.state}, not running`, { state: step.state });
    if (liveStep && liveStep !== text(step.conversation_id)) {
      repo.updateStep(step.id, { conversation_id: liveStep }, iso());
      refreshWatched();
      tellSessions(step.run_id);
    }
    touch(step.id);
    const current = repo.stepById(step.id);
    const model = stepModel(current, run);
    const segment = model.segments?.[current.segment] || {};
    const problems = isMap(outputs) ? checkStepOutputs(segment, outputs, isMap(model.schemas) ? model.schemas : {}, model) : [{ code: 'invalid', message: 'outputs: not a map' }];
    if (status === 'failed') {
      // status failed: a failed attempt at once. Its outputs are kept for
      // display only when they pass the port checks, else dropped.
      failStep(current, { code: 'agent_failed', message: String(note || 'the agent reported a failure').slice(0, 2000) }, { outputs_json: problems.length ? null : json(outputs) });
      return failedAnswer(run, current);
    }
    if (!problems.length) ({ outputs } = beforeResult(current, run, segment, outputs, problems));
    if (problems.length) {
      // Refused: no outputs, no state change, the step keeps
      // running; the problems stay on the row for the turn's end, a restart
      // or the deadline (turnEndedWithoutResult, failStep). The fifth
      // refusal of one attempt fails it at once.
      const messages = problems.map((problem) => problem.message);
      const count = (Number(handlerState(current).__refusal?.count) || 0) + 1;
      const state = { ...handlerState(current), __refusal: { problems: messages, at: iso(), count } };
      repo.updateStep(current.id, { handler_json: json(state) }, iso());
      if (count >= PIPELINE_ENGINE_LIMITS.refusals) {
        const refused = repo.stepById(current.id);
        failStep(refused, { code: 'port_check', message: `${count} results refused in one attempt: ${messages.join('; ')}`.slice(0, 2000), findings: messages });
        return failedAnswer(run, refused, problems);
      }
      fail(PIPELINE_RUN_ERRORS.stepOutputs, `the outputs do not fit the ports: ${messages.join('; ')}`.slice(0, 2000), {
        refusals: count,
        refusalsLeft: PIPELINE_ENGINE_LIMITS.refusals - count,
        problems,
        attempt: current.attempt,
        hint: 'fix the outputs and call step_result again in this turn; a turn that ends without an accepted result is a failed attempt',
      });
    }
    const handler = handlers.get(segment.type);
    if (typeof handler?.onResult === 'function') return rememberSent(current, sent, resultByHandler(run, current, handler, outputs, note));
    const result = completeStep(current, outputs, { checked: true });
    if (!result.ok) return failedAnswer(run, current, result.problems || []);
    return rememberSent(current, sent, { ok: true, run: run.id, step: step.id, state: 'succeeded', attempt: step.attempt, runState: repo.runById(run.id).state });
  }

  // A step that succeeded with other outputs than the ones sent keeps the
  // sent ones' digest, so the same result sent again is not refused.
  function rememberSent(step, sent, answer) {
    const after = repo.stepById(step.id);
    if (after?.state === 'succeeded' && after.attempt === step.attempt && sent !== null && sent !== after.outputs_json) {
      repo.updateStep(after.id, { handler_json: json({ ...handlerState(after), __raw: digest(sent) }) }, iso());
    }
    return answer;
  }

  /**
   * The beforeResult hooks in order, each over the outputs the one before
   * answered; their problems go into `problems` (a hook that throws is one),
   * then the output ports' problems on the filled outputs. Answers { outputs }.
   */
  function beforeResult(step, run, segment, outputs, problems) {
    const ports = segmentOutputPorts(segment);
    for (const hook of hooks.beforeResult) {
      let answer = null;
      try {
        answer = hook(stepView(step), outputs, { ports, run: runView(run) });
      } catch (error) {
        warn(`beforeResult hook failed: ${error?.message || error}`);
        problems.push({ code: 'before_result', message: `the result could not be looked at: ${String(error?.message || error).slice(0, 300)}` });
        break;
      }
      if (Array.isArray(answer?.problems) && answer.problems.length) {
        for (const problem of answer.problems) problems.push(isMap(problem) ? problem : { code: 'before_result', message: String(problem) });
        break;
      }
      if (isMap(answer?.outputs)) outputs = answer.outputs;
    }
    // The ports again on what the hooks filled in: a file's size, type and dimensions are the relay's, not the claim's.
    if (!problems.length && hooks.beforeResult.length && segment.type !== PIPELINE_SEGMENT_TYPE) {
      const model = stepModel(step, run);
      problems.push(...checkStepOutputs(segment, outputs, isMap(model.schemas) ? model.schemas : {}, model));
    }
    return { outputs };
  }

  /**
   * A handler's onResult decides on outputs that passed the port checks (it
   * calls ctx.complete or ctx.fail; its return value is not read). A throw,
   * or a step it leaves running, fails the attempt (handler_error). Answers
   * as submitStepResult: the success, or failedAnswer with the findings.
   */
  function resultByHandler(run, step, handler, outputs, note) {
    try {
      const returned = handler.onResult(contextFor(step, run, { checked: true }), outputs, { note: String(note || '') });
      if (typeof returned?.then === 'function') returned.then(null, (error) => warn(`onResult of step ${step.id} failed late: ${error?.message || error}`));
    } catch (error) {
      const live = stepIsLive(step.id, step.attempt);
      if (live) failStep(live, { code: 'handler_error', message: String(error?.message || error).slice(0, 2000) });
    }
    const left = stepIsLive(step.id, step.attempt);
    if (left) failStep(left, { code: 'handler_error', message: 'the step\'s handler took the result but neither completed nor failed the step' });
    const after = repo.stepById(step.id);
    if (after.state === 'succeeded') return { ok: true, run: run.id, step: step.id, state: 'succeeded', attempt: step.attempt, runState: repo.runById(run.id).state };
    const findings = parseJson(after.error_json, {})?.findings;
    return failedAnswer(run, after, (Array.isArray(findings) ? findings : []).map((message) => ({ message })));
  }

  function failedAnswer(run, step, problems = []) {
    const rows = repo.stepsOfRun(run.id);
    const next = rows.find((row) => row.segment === step.segment && row.item_key === step.item_key && row.attempt === step.attempt + 1 && !row.superseded_at) || null;
    return {
      ok: false,
      run: run.id,
      step: step.id,
      state: 'failed',
      attempt: step.attempt,
      findings: problems.map((problem) => problem.message),
      message: next ? `attempt ${step.attempt} failed; attempt ${step.attempt + 1} comes as a new prompt` : `attempt ${step.attempt} failed`,
      nextStep: next ? next.id : null,
      runState: repo.runById(run.id).state,
    };
  }

  /**
   * The step's turn ended without an accepted step_result (the agent handler
   * calls this through ctx once it knows the turn was its own). After a
   * refused result it is a failed attempt at once, the refusal's problems in
   * the feedback, no reminder; else the handler decides (one
   * reminder, then "no result"). Answers 'failed' or 'no_call'.
   */
  function turnEndedWithoutResult(stepInput) {
    // Read from the row: the refusal may predate a restart.
    const step = repo.stepById(stepInput?.id) || stepInput;
    const refusal = handlerState(step).__refusal;
    if (!refusal) return 'no_call';
    failStep(step, { code: 'port_check', message: `the turn ended without an accepted result: ${refusal.problems.join('; ')}`.slice(0, 2000), findings: refusal.problems });
    return 'failed';
  }

  function routedEvent(step, event) {
    return { kind: event.kind, runId: step.run_id, stepId: step.id, itemKey: step.item_key, conversationId: step.conversation_id || null, at: event.at || iso(), data: event };
  }

  // Card answers that come before recover has finished wait for it.
  let recovering = false;
  const heldAnswers = [];

  /** An event from the bus: to the step it names, or to every active step of the session it names. */
  function noteEvent(event) {
    if (!isMap(event)) return 0;
    if (event.kind === 'card_answered' || event.kind === 'card_closed') {
      if (recovering) {
        heldAnswers.push(event);
        return 0;
      }
      return (event.kind === 'card_closed' ? cardClosed(event) : cardAnswered(event)) ? 1 : 0;
    }
    if (event.kind === 'session_moved' && text(event.conversationId) && text(event.to)) {
      const moved = repo.activeStepsOfConversation(text(event.conversationId));
      for (const step of moved) repo.updateStep(step.id, { conversation_id: text(event.to) }, iso());
      refreshWatched();
      for (const runId of new Set(moved.map((step) => step.run_id))) tellSessions(runId);
      event = { ...event, conversationId: text(event.to) };
    }
    let steps = [];
    if (text(event.stepId)) {
      const step = repo.stepById(text(event.stepId));
      if (step && !step.superseded_at && ['waiting', 'running', 'held'].includes(step.state)) steps = [step];
    } else if (text(event.conversationId)) {
      steps = repo.activeStepsOfConversation(text(event.conversationId));
    }
    for (const step of steps) {
      if (step.state === 'running') touch(step.id);
      callHandler(step.id, 'onEvent', routedEvent(step, event));
    }
    return steps.length;
  }

  function findCard(askId) {
    for (const run of repo.liveRuns()) {
      const entry = holdsOf(run).find((hold) => hold.cardId === askId);
      if (entry) return { run, entry };
    }
    return null;
  }

  /** An answer applies only while a hold still holds that card. */
  function cardAnswered(event) {
    const askId = text(event.askId);
    const found = askId ? findCard(askId) : null;
    if (!found) return false;
    return applyAnswer(found.run, found.entry, event);
  }

  /** The owner's answer to a hold, from its card or the run view. */
  function applyAnswer(run, entry, event) {
    const askId = text(event.askId) || entry.id;
    if (event.dismissed) {
      updateHold(run.id, entry.id, { cardId: null, dismissed: true });
      schedule(run.id);
      return true;
    }
    if (entry.kind === 'step') {
      // The handler takes it a moment later: until then the hold is answered.
      updateHold(run.id, entry.id, { cardId: null, answeredAt: iso() });
      const step = repo.stepById(entry.stepId);
      if (step && step.state === 'held') callHandler(step.id, 'onEvent', routedEvent(step, event));
      return true;
    }
    const label = text(event.choice) || text(event.answer);
    const option = (entry.options || []).find((candidate) => candidate.label === label);
    updateHold(run.id, entry.id, { cardId: null });
    if (!option) {
      warn(`card ${askId} answered with ${JSON.stringify(label)}, which is none of its options; the run keeps holding`);
      updateHold(run.id, entry.id, { dismissed: true });
      schedule(run.id);
      return true;
    }
    try {
      controlRun(run.id, { action: option.action, step: option.step || null, segment: option.segment || null, item: option.item || null, actor: { kind: 'person' } });
    } catch (error) {
      warn(`the answer to card ${askId} could not be applied: ${error?.message || error}`);
    }
    return true;
  }

  /** A card cancelled under the run (its session deleted): raised again at the next home. */
  function cardClosed(event) {
    const askId = text(event.askId);
    const found = askId ? findCard(askId) : null;
    if (!found) return false;
    const { run, entry } = found;
    updateHold(run.id, entry.id, { cardId: null });
    raiseHoldCard(repo.runById(run.id), { ...entry, cardId: null }, { askHooks: false, skip: [text(event.conversationId)].filter(Boolean) });
    schedule(run.id);
    return true;
  }

  /** relay-ask-service onSystemAnswer for a pipeline card (answered or dismissed). */
  function answerCard(ask) {
    return noteEvent({
      kind: 'card_answered', askId: ask?.id, choice: ask?.choice ?? null, answer: ask?.answer ?? '', dismissed: ask?.status === 'dismissed', system: ask?.system || null,
    }) > 0;
  }

  /** relay-ask-service onSystemClosed for a pipeline card that was cancelled. */
  function cardCancelled(ask) {
    return noteEvent({ kind: 'card_closed', askId: ask?.id, conversationId: ask?.conversationId || null }) > 0;
  }

  /**
   * The person's answer in the run view to hold `holdId` of run `runId`
   * ({ choice, answer }). A hold with a card is answered through its card, so
   * the card closes everywhere; one without (deferred, dismissed) here. A hold
   * that ended or was answered meanwhile is refused (PIPELINE_HOLD_GONE).
   */
  function answerHold(runId, holdId, { choice = '', answer = '' } = {}) {
    const run = loadRun(text(runId));
    const entry = holdsOf(run).find((hold) => hold.id === text(holdId));
    if (!entry || entry.pending || entry.answeredAt || !CARD_HOLD_KINDS.includes(entry.kind) || ENDED_RUN_STATES.includes(run.state)) {
      fail(PIPELINE_RUN_ERRORS.holdGone, 'this hold was answered or has ended', { run: run.id, hold: text(holdId) });
    }
    const picked = text(choice);
    const typed = String(answer ?? '').trim().slice(0, 2000);
    const labels = (entry.options || []).map((option) => (typeof option === 'string' ? option : option.label));
    if (picked && !labels.includes(picked)) fail(PIPELINE_RUN_ERRORS.invalid, 'the choice is none of the hold\'s options', { options: labels });
    if (!picked && (entry.kind !== 'step' || !typed)) fail(PIPELINE_RUN_ERRORS.invalid, entry.kind === 'step' ? 'pick an option or type an answer' : 'pick an option', { options: labels });
    if (entry.cardId && cards?.answer) {
      try {
        cards.answer(entry.cardId, { choice: picked, answer: typed });
        return { ok: true, runId: run.id, holdId: entry.id };
      } catch (error) {
        // Answered from the Inbox meanwhile: the card is closed.
        if (error?.code === 'closed') fail(PIPELINE_RUN_ERRORS.holdGone, 'this hold was answered or has ended', { run: run.id, hold: entry.id });
        if (error?.code === 'invalid') fail(PIPELINE_RUN_ERRORS.invalid, text(error.message) || 'the answer does not fit the card', { options: labels });
        if (error?.code !== 'notFound') throw error;
        // The card is gone from the store: answered here.
      }
    }
    if (entry.cardId) withdrawCard(entry.cardId);
    applyAnswer(run, entry, { kind: 'card_answered', askId: entry.cardId || null, choice: picked || null, answer: typed, dismissed: false });
    return { ok: true, runId: run.id, holdId: entry.id };
  }

  // -- pipeline changes, restart, stalls ---------------------------------------------

  /** The pipeline service's onChange: paused flips and deletes reach the runs. */
  function pipelineChanged({ pipelineId, action } = {}) {
    const id = text(pipelineId);
    if (!id) return;
    if (action === 'delete') {
      for (const run of repo.runsInStates(id, ['queued'])) {
        repo.updateRun(run.id, { state: 'cancelled', ended_at: iso(), settled_at: iso(), wait_reason: null, error_json: json({ code: 'pipeline_deleted', message: 'the pipeline was deleted' }) }, iso());
        tell('run_ended', repo.runById(run.id), null, { from: 'queued', to: 'cancelled' });
      }
      return;
    }
    const top = head(id);
    const paused = !!top?.paused;
    for (const run of repo.runsInStates(id, ['running', 'holding'])) {
      const has = holdsOf(run).some((entry) => entry.kind === 'pipeline_paused');
      if (paused && !has) {
        const running = repo.stepsOfRun(run.id).some((row) => !row.superseded_at && row.state === 'running');
        addHold(run, { kind: 'pipeline_paused', pending: running });
      } else if (!paused && has) {
        dropHolds(run.id, (entry) => entry.kind === 'pipeline_paused');
      }
      schedule(run.id);
    }
    promoteQueued(id);
    // A root waiting for a pipeline of its call tree may start after this save.
    if (calls) for (const other of new Set(repo.liveRuns().filter((run) => run.state === 'queued').map((run) => run.pipeline_id))) promoteQueued(other);
  }

  /**
   * Boot: end hooks of rows not settled run again;
   * running and held steps are picked up by their handlers; overdue
   * deadlines get a grace; hold cards are reconciled; queued runs stay queued.
   */
  function recover() {
    recovering = true;
    let restored = 0;
    try {
      for (const step of repo.unsettledSteps()) {
        const run = repo.runById(step.run_id);
        if (run) settleStep(step, run, `step_${step.state}`);
      }
      for (const run of repo.unsettledRuns()) settleRun(run);
      refreshWatched();
      const pipelineIds = new Set();
      for (const run of repo.liveRuns()) {
        pipelineIds.add(run.pipeline_id);
        if (run.state === 'queued') continue;
        for (const step of repo.stepsOfRun(run.id)) {
          if (step.superseded_at || !['running', 'held'].includes(step.state)) continue;
          if (step.state === 'running') {
            const seen = Number(sessionActivity(step.conversation_id)) || Date.parse(step.updated_at) || now();
            activity.set(step.id, seen);
          }
          if (step.deadline_at) {
            const due = Date.parse(step.deadline_at);
            const at = due < now() ? new Date(now() + PIPELINE_ENGINE_LIMITS.deadlineGraceMs).toISOString() : step.deadline_at;
            if (at !== step.deadline_at) repo.updateStep(step.id, { deadline_at: at }, iso());
            armDeadline(step, at);
          }
          callHandler(step.id, 'restore');
          restored += 1;
        }
        reconcileCards(run);
        schedule(run.id);
      }
      for (const id of pipelineIds) promoteQueued(id);
    } finally {
      recovering = false;
    }
    while (heldAnswers.length) noteEvent(heldAnswers.shift());
    return { restored };
  }

  function reconcileCards(run) {
    for (const entry of holdsOf(run)) {
      if (entry.cardDeferred) {
        raiseHoldCard(repo.runById(run.id), entry);
        continue;
      }
      // A hold that got no card (it had no home before Inbox cards): raised once now.
      if (!entry.cardId && !entry.dismissed && !entry.pending && CARD_HOLD_KINDS.includes(entry.kind)) {
        raiseHoldCard(repo.runById(run.id), entry, { askHooks: false });
        continue;
      }
      if (!entry.cardId || !cards?.status) continue;
      let status = null;
      try {
        status = cards.status(entry.cardId);
      } catch (error) {
        warn(`card ${entry.cardId} could not be read: ${error?.message || error}`);
        continue;
      }
      const state = text(status?.status);
      if (state === 'answered' || state === 'dismissed') {
        cardAnswered({ askId: entry.cardId, choice: status.choice ?? null, answer: status.answer ?? '', dismissed: state === 'dismissed' });
      } else if (state !== 'pending') {
        cardClosed({ askId: entry.cardId, conversationId: status?.conversationId || null });
      }
    }
  }

  /** Tells onStall once per quiet period for a running step without a wait_reason. */
  function checkStalls() {
    if (!hooks.onStall.length || isHeld()) return 0;
    let told = 0;
    for (const [stepId, mark] of activity) {
      if (stallTold.has(stepId)) continue;
      const step = repo.stepById(stepId);
      if (!step || step.state !== 'running' || step.wait_reason || step.superseded_at) continue;
      const last = Math.max(mark, Number(sessionActivity(step.conversation_id)) || 0);
      const run = repo.runById(step.run_id);
      for (const hook of hooks.onStall) {
        const after = Number(hook.stallAfterMs(stepView(step), runView(run)));
        if (!(after > 0) || now() - last < after) continue;
        stallTold.add(stepId);
        try {
          hook.onStall(stepView(step), runView(run));
          told += 1;
        } catch (error) {
          warn(`onStall hook failed: ${error?.message || error}`);
        }
        break;
      }
    }
    return told;
  }
  let stallTimer = null;

  /**
   * A run re-pinned to another revision of its pipeline; one write. Running steps keep theirs.
   * `inTx`: inside the caller's transaction, which calls the answer's `after()` once it committed.
   */
  function repinRun(runId, rev, actor = null, { inTx = false } = {}) {
    const run = loadRun(runId);
    const wanted = Number(rev);
    if (!Number.isInteger(wanted) || wanted < 1) fail(PIPELINE_RUN_ERRORS.invalid, 'rev must be a revision number', { field: 'rev' });
    const model = modelAt(run.pipeline_id, wanted);
    // The scripts it keeps stay; one only the new revision names is taken now.
    const scripts = run.state === 'queued' ? {} : { scripts_json: json(scriptPins(run.pipeline_id, model, parseJson(run.scripts_json, null))) };
    repo.updateRun(run.id, { rev: wanted, ...scripts }, iso());
    const after = () => {
      tell('run_repinned', repo.runById(run.id), null, { from: String(run.rev), to: String(wanted), ...(actor?.kind ? { actor: actor.kind } : {}) });
      schedule(run.id);
    };
    if (!inTx) after();
    return { ok: true, runId: run.id, rev: wanted, from: run.rev, ...(inTx ? { after } : {}) };
  }

  /** A maintainer's nudge (S16.5): the session of the step's live running row, else refused. */
  function nudgeTarget(runId, stepId) {
    const run = loadRun(runId);
    const step = stepOf(run, stepId);
    if (ENDED_RUN_STATES.includes(run.state) || step.superseded_at || step.state !== 'running' || !text(step.conversation_id)) {
      fail(PIPELINE_RUN_ERRORS.runState, step.superseded_at ? 'the step was superseded: nudge its newer attempt' : `the step is ${step.state}, not running: only a running step's session takes a nudge`, { state: step.state });
    }
    return { runId: run.id, stepId: step.id, segment: step.segment, conversationId: live(step.conversation_id), relay: text(step.relay) };
  }

  // -- reading runs ---------------------------------------------------------------------

  function readRun(runId, { view = 'full' } = {}) {
    const run = loadRun(runId);
    const rows = repo.stepsOfRun(run.id);
    const steps = rows.map(stepView);
    // The run's place in its call tree ({ parent, root, children }).
    const tree = calls ? calls.treeOf(run) : {};
    // How many steps (items too) failure.skip ended as skipped: a run that succeeded may still have some.
    const skipped = rows.filter((row) => !row.superseded_at && row.state === 'skipped' && skippedAfterFailure(parseJson(row.error_json, {}))).length;
    const head = (view) => (skipped ? { ...view, skippedAfterFailure: skipped } : view);
    if (view === 'compact') {
      // A fanout's item steps fold into counts per body segment and
      // state (the newest attempt per item); the fanout's own step shows
      // its result ({ count }) as a result, not as ports. A step with an
      // error shows its code and a clipped message, a routed step its route.
      const clip = (message) => (message.length > COMPACT_ERROR_CHARS ? `${message.slice(0, COMPACT_ERROR_CHARS)}… [clipped, ${message.length} chars]` : message);
      const compact = steps.filter((step) => !step.itemKey).map(({ id, segment, itemKey, attempt, state, waitReason, superseded, conversationId, outputs, error, route }) => ({
        id, segment, itemKey, attempt, state, waitReason, superseded, conversationId,
        ...(graphOf(run).segment(segment)?.type === FANOUT_TYPE && state === 'succeeded' ? { result: outputs } : {}),
        ...(isMap(error) ? { error: { ...(error.code ? { code: String(error.code) } : {}), ...(typeof error.message === 'string' ? { message: clip(error.message) } : {}) } } : {}),
        ...(route ? { route } : {}),
      }));
      const folded = new Map();
      for (const row of currentSteps(repo.stepsOfRun(run.id)).values()) {
        const item = readItemKey(row.item_key);
        if (!item) continue;
        const key = `${item.fanout}\u0000${row.segment}`;
        if (!folded.has(key)) folded.set(key, { fanout: item.fanout, segment: row.segment, items: 0, states: {} });
        const entry = folded.get(key);
        entry.items += 1;
        entry.states[row.state] = (entry.states[row.state] || 0) + 1;
      }
      return { run: head(runView(run)), ...tree, steps: compact, ...(folded.size ? { items: [...folded.values()] } : {}) };
    }
    return { run: head(withHoldQuestions(run, runView(run))), ...tree, steps };
  }

  // The full view's answerable holds carry their card's words (`ask`), so
  // the run view can answer them where the card would.
  function withHoldQuestions(row, view) {
    if (ENDED_RUN_STATES.includes(row.state)) return view;
    const holds = view.holds.map((entry) => {
      if (entry.pending || entry.answeredAt || !CARD_HOLD_KINDS.includes(entry.kind)) return entry;
      try {
        const card = cardFor(row, entry);
        return { ...entry, ask: { question: card.question, detail: card.detail || '', options: card.options, typed: entry.kind === 'step' } };
      } catch {
        return entry;
      }
    });
    return { ...view, holds };
  }

  function listRuns({ pipeline: ref, states = null, limit = PIPELINE_ENGINE_LIMITS.runsPage, before = null } = {}) {
    const top = pipelines.read(ref, { deleted: true });
    const size = Math.min(Math.max(1, Number(limit) || PIPELINE_ENGINE_LIMITS.runsPage), PIPELINE_ENGINE_LIMITS.runsPageMax);
    const from = Number.isInteger(Number(before)) && Number(before) > 0 ? Number(before) : Number.MAX_SAFE_INTEGER;
    const rows = repo.runsPage({ pipelineId: top.id, before: from, limit: size + 1, states: Array.isArray(states) && states.length ? states : null });
    const page = rows.slice(0, size);
    return { pipelineId: top.id, runs: page.map(runView), nextBefore: rows.length > size ? page[page.length - 1].seq : null };
  }

  /** The pipeline list's run facts: pipeline id → its newest run, and its queued top runs against queue_cap. */
  function runFacts() {
    const facts = new Map();
    for (const row of repo.runFacts()) {
      const queueCap = Number.isInteger(row.queue_cap) ? row.queue_cap : PIPELINE_ENGINE_DEFAULTS.queueCap;
      const queued = Number(row.queued) || 0;
      facts.set(row.pipeline_id, { last: { seq: row.seq, state: row.state, at: row.at }, queued, queueCap, full: queued >= queueCap });
    }
    return facts;
  }

  // A run as the run viewer links it: { runId, seq, pipelineId, pipelineKey, state }.
  function runRefOf(row, keys = new Map()) {
    if (!keys.has(row.pipeline_id)) keys.set(row.pipeline_id, repo.pipelineHead(row.pipeline_id)?.key || '');
    return { runId: row.id, seq: row.seq, pipelineId: row.pipeline_id, pipelineKey: keys.get(row.pipeline_id), state: row.state };
  }

  /** Run `runId` as a link ({ runId, seq, pipelineId, pipelineKey, state }), or null. */
  function runRef(runId) {
    const row = repo.runById(text(runId));
    return row ? runRefOf(row) : null;
  }

  /**
   * The call tree run `runId` is in, read from its root: { rootRunId,
   * runs: [{ ...link, parentRunId, parentStepId, depth }] with the root
   * first, then by depth, and truncated when it holds more than the limit.
   */
  function runTree(runId) {
    const run = loadRun(runId);
    const rootRunId = run.root_run_id || run.id;
    const rows = repo.runTree(rootRunId, PIPELINE_ENGINE_LIMITS.runTree + 1);
    const keys = new Map();
    const runs = rows.slice(0, PIPELINE_ENGINE_LIMITS.runTree).map((row) => ({
      ...runRefOf(row, keys),
      parentRunId: row.parent_run_id || null,
      parentStepId: row.parent_step_id || null,
      depth: Number(row.depth) || 0,
    }));
    return { rootRunId, runs, truncated: rows.length > PIPELINE_ENGINE_LIMITS.runTree };
  }

  // -- registration -----------------------------------------------------------------------

  function registerHandler(type, handler) {
    if (!text(type) || !handler || typeof handler.start !== 'function') throw new Error('a handler needs a type and start(ctx)');
    handlers.set(type, handler);
  }

  function use(entries = {}) {
    for (const name of ['beforeStart', 'onStepStarted', 'onStepSession', 'onStepEnded', 'onRunEnded', 'beforeOwnerCard', 'onHoldEnded', 'beforeResult']) {
      if (typeof entries[name] !== 'function') continue;
      if (name === 'beforeStart' && entries.last === true) hooks.beforeStartLast.push(entries[name]);
      else hooks[name].push(entries[name]);
    }
    if (typeof entries.onStall === 'function') {
      hooks.onStall.push({ onStall: entries.onStall, stallAfterMs: typeof entries.stallAfterMs === 'function' ? entries.stallAfterMs : () => 0 });
      if (!stallTimer && timers.setInterval) {
        stallTimer = timers.setInterval(() => checkStalls(), PIPELINE_ENGINE_LIMITS.stallCheckMs);
        stallTimer?.unref?.();
      }
    }
  }

  /**
   * Re-runs the scheduler of every live run (a resource was freed). A run
   * that holds only on a step's gate still starts its other steps (advance
   * asks blocksStarts), so it is asked too.
   */
  function poke() {
    for (const run of repo.liveRuns()) if (['running', 'holding'].includes(run.state)) schedule(run.id);
  }

  function close() {
    for (const handle of deadlines.values()) timers.clearTimeout(handle);
    deadlines.clear();
    if (stallTimer) timers.clearInterval?.(stallTimer);
    stallTimer = null;
    unsubscribe?.();
  }

  // -- fanout and join: built-in handlers; the scopes are the engine's ----------------

  /** A join's outputs, gathered per item from the scopes of its fanout step. */
  function joinOutputs(stepId) {
    const step = repo.stepById(stepId);
    const run = repo.runById(step.run_id);
    const graph = graphAt(run.pipeline_id, step.rev);
    const fanout = planAt(run.pipeline_id, step.rev).joinOf.get(step.segment);
    const current = currentSteps(repo.stepsOfRun(run.id));
    const fanoutStep = fanout ? currentIn(current, fanout, step.item_key) : null;
    const sources = graph.inputs(step.segment).filter((input) => input.source.kind === 'segment')
      .map((input) => ({ name: input.name, segment: input.source.segment, port: input.source.port }));
    return gatherJoin({ fanoutStep, sources, current: (segment, itemKey) => current.get(scopeKey(segment, itemKey)) || null });
  }

  handlers.set(FANOUT_TYPE, {
    start(ctx) {
      const items = ctx.inputs.items;
      if (!Array.isArray(items)) return ctx.fail({ code: 'input_check', message: 'items must be a list' });
      const max = Number.isInteger(ctx.segment.max_items) ? ctx.segment.max_items : PIPELINE_ENGINE_DEFAULTS.maxItems;
      if (items.length > max) return ctx.fail({ code: 'fanout_too_many', message: `${items.length} items, more than max_items (${max})` });
      ctx.setState({ __fanout: { count: items.length, dropped: [] } });
      // A container: no step slot, no stall (R1); advance() starts the items and keeps the progress.
      return ctx.wait(`items 0/${items.length} done`, { children: true });
    },
    // The progress and the item set come back from the item rows and handler_json.
    restore(ctx) {
      if (!fanoutState(repo.stepById(ctx.step.id))) return this.start(ctx);
      schedule(ctx.run.id);
      return true;
    },
  });
  handlers.set(JOIN_TYPE, {
    start(ctx) { return ctx.complete(joinOutputs(ctx.step.id)); },
    restore(ctx) { return this.start(ctx); },
  });
  // wait_control: advance() keeps it waiting until its control has the value
  // it waits for (controlWait); started, it lets the run on at once.
  handlers.set(WAIT_CONTROL_TYPE, {
    start(ctx) {
      const control = declaredControl(ctx.model, ctx.segment.control);
      if (!control) return ctx.fail({ code: 'control_unknown', message: `the pipeline declares no control ${ctx.segment.control}` });
      if (headControlOf(ctx.pipeline.id, control.key) === null) {
        return ctx.fail({
          code: 'control_unknown',
          message: `control ${control.key} was removed or renamed after this run started, so it can no longer be flipped and this gate cannot open; cancel the run, or declare ${control.key} again and retry this step`,
        });
      }
      return ctx.complete({ value: (switchValue(ctx.segment.wait_for) || 'on') === 'on' });
    },
    restore(ctx) { return this.start(ctx); },
  });

  const unsubscribe = bus?.on ? bus.on((event) => noteEvent(event)) : null;
  refreshWatched();

  return {
    trigger,
    startRun,
    controlRun,
    submitStepResult,
    readRun,
    listRuns,
    runFacts,
    runRef,
    runTree,
    runRevision: (run) => {
      const row = typeof run === 'string' ? loadRun(run) : (run?.pipeline_id ? run : loadRun(run?.id));
      return runRevision(row);
    },
    repinRun,
    nudgeTarget,
    treeScriptPins,
    /** A kept revision of a pipeline's script: { name, code } or null. */
    scriptRevision: (scriptId, rev) => pipelines.scripts?.revisionCode?.(scriptId, rev) ?? null,
    raiseOwnerCard,
    raiseStallCard,
    noteActivity,
    noteCase,
    pipelineChanged,
    answerCard,
    cardCancelled,
    answerHold,
    noteEvent,
    watches,
    poke,
    startsAllowedFor,
    recover,
    checkStalls,
    registerHandler,
    use,
    idle,
    close,
  };
}
