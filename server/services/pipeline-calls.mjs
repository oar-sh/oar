'use strict';

// Sub-pipelines on their relay: the call-graph check at save,
// the pins of a root run's call tree, the run-time guard, the `pipeline`
// segment's handler and the hooks that hand a child run's end back to its
// parent step. The pure checks are shared/pipeline-calls.mjs.
//
// - checkSave runs inside the service's write transaction, so two saves
//   that add calls to each other cannot both pass. An active save
//   that closes a cycle or makes a chain too deep is refused; a draft keeps
//   the problems and cannot be made active until they are fixed. The
//   callers of the saved pipeline get their call problems written again:
//   a port change that breaks an active caller makes it unusable, and the
//   saver is warned with the callers' keys.
// - A root run's call tree is pinned when it starts: { pins: { <id>: rev },
//   keys: { <key>: <id> }, scripts: { <id>: { <name>: { id, rev } } } } (the
//   engine adds the scripts). A child run takes its pipeline, revision and
//   scripts from there, also on retry, so a key deleted and used again meanwhile
//   changes nothing.
// - A `pipeline` step starts its child with engine.trigger({ parent }) and
//   waits as a container step; the child's end comes back through
//   onRunEnded as a `child_run_ended` event; the child's other run changes
//   (through the relay's onChange chain) update the step's wait reason.
//   A child cancelled by hand fails the step without retry; any end of the
//   parent step cancels the child, queued or running.
// - A child input fed from an untrusted value of the parent is untrusted
//   inside the child: its trigger lists it under `untrusted` (childMarks).
//   A child output taken from an untrusted value stays untrusted here: the
//   step keeps its name in UNTRUSTED_OUTPUTS_STATE (childMarkedOutputs).

import { parsePipelineText } from '../../shared/pipeline-format.mjs';
import {
  CALL_ERRORS,
  CALL_GRAPH_PROBLEMS,
  CALL_LIMITS,
  PIPELINE_SEGMENT_TYPE,
  callKeys,
  callPortProblems,
  callProblems,
  isCallProblem,
  outputWarnings,
} from '../../shared/pipeline-calls.mjs';
import { checkPortDef, checkPortValue, placeholderSyntaxWarnings, portTypeText, portTypesMatch, readSegmentInput, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { remoteChainOf } from '../../shared/pipeline-relay-rules.mjs';
import { UNTRUSTED_OUTPUTS_STATE, untrustedMarks, untrustedReads, untrustedWarnings, upstreamMarkedRefs } from '../../shared/pipeline-untrusted.mjs';
import { createPipelineRepository } from '../repositories/pipeline-repository.mjs';
import { createPipelineRunRepository } from '../repositories/pipeline-run-repository.mjs';
import { CHILD_STOPPED_CODE } from './pipeline-relay-offline.mjs';

/** The port helpers the shared checks are handed. */
export const CALL_HELPERS = Object.freeze({
  readInput: readSegmentInput,
  outputPorts: segmentOutputPorts,
  checkPortDef,
  checkPortValue,
  portTypesMatch,
  portTypeText,
});

const ENDED = Object.freeze(['succeeded', 'failed', 'cancelled', 'skipped']);
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// Problems in line order; ones without a line keep their place after the others.
/** Problems in the order of the file; those without a line last. */
export const problemsByLine = (a, b) => (Number.isInteger(a.line) ? a.line : Infinity) - (Number.isInteger(b.line) ? b.line : Infinity) || 0;
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const parseJson = (value, fallback = null) => {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

/**
 * The child's inputs fed from an untrusted value of the parent
 * (shared/pipeline-untrusted.mjs), for its trigger: { untrusted: [name] },
 * or {} when there are none. The child marks them as its own.
 */
export function childMarks(ctx, { refs = [] } = {}) {
  const marks = untrustedMarks(ctx?.model, { inputs: ctx?.run?.trigger?.untrusted, refs });
  const reads = untrustedReads({ inputs: ctx?.segment?.inputs }, marks);
  const names = [...new Set(reads.map((read) => read.name))];
  return names.length ? { untrusted: names } : {};
}

/**
 * childMarks with the run-time marks of the steps the call reads (a called
 * pipeline's marked outputs), from `readRun(runId)` (the engine's). When the
 * run cannot be read, every input of the call counts as marked.
 */
export function childMarksOf(readRun, ctx) {
  try {
    return childMarks(ctx, { refs: upstreamMarkedRefs(readRun(ctx.run.id)?.steps, ctx.step) });
  } catch {
    const names = Object.keys(isMap(ctx?.segment?.inputs) ? ctx.segment.inputs : {});
    return names.length ? { untrusted: names } : {};
  }
}

/**
 * The names of a succeeded child run's outputs it took from a marked value
 * (read_run's `untrusted.outputs`); every output when that cannot be read.
 */
export function childMarkedOutputs(readRun, childRunId, outputs) {
  try {
    const marked = readRun(childRunId, { view: 'compact' })?.run?.untrusted?.outputs;
    return Array.isArray(marked) ? marked.filter((name) => typeof name === 'string') : [];
  } catch {
    return Object.keys(isMap(outputs) ? outputs : {});
  }
}

/**
 * The run-time guard: null, or { code, message } when a run of
 * `pipelineId` called from `parentRun` would be too deep, close a cycle
 * (walking parent_run_id; a cycle forced into the database stops at the
 * first repeat) or overfill the root's call tree. `runs` needs runById and
 * treeSize(rootRunId) → the runs under the root, the root not counted.
 */
export function callGuard(runs, parentRun, pipelineId) {
  // A root a paired relay called brings the calls above it (pipeline-remote-calls.mjs): they count too.
  const rootRun = parentRun?.root_run_id ? runs.runById(parentRun.root_run_id) : parentRun;
  const above = remoteChainOf(rootRun);
  const depth = (Number(parentRun?.depth) || 0) + above.length;
  if (depth + 1 > CALL_LIMITS.maxDepth) {
    return { code: CALL_ERRORS.tooDeep, message: `a call from run ${parentRun.seq} would be level ${depth + 2}; at most ${CALL_LIMITS.levels} levels${above.length ? ', relays counted together' : ''}` };
  }
  const key = above.length && typeof runs.keyOf === 'function' ? runs.keyOf(pipelineId) : '';
  if (key && above.some((entry) => entry.relayId === runs.selfRelayId?.() && entry.pipelineKey === key)) {
    return { code: CALL_ERRORS.cycle, message: 'the called pipeline is already among the calling runs (on this relay, above a call from a paired relay)' };
  }
  const seen = new Set();
  for (let run = parentRun; run && !seen.has(run.id); run = run.parent_run_id ? runs.runById(run.parent_run_id) : null) {
    seen.add(run.id);
    if (run.pipeline_id === pipelineId) return { code: CALL_ERRORS.cycle, message: 'the called pipeline is already among the calling runs' };
  }
  const rootId = parentRun.root_run_id || parentRun.id;
  if (runs.treeSize(rootId) + 1 >= CALL_LIMITS.treeRuns) {
    return { code: CALL_ERRORS.treeFull, message: `the call tree of run ${rootId} holds ${CALL_LIMITS.treeRuns} runs already` };
  }
  return null;
}

/**
 * @param {object} options
 * @param {object} options.db          better-sqlite3 database (0061 and 0062 applied)
 * @param {object|Function} [options.engine]  the pipeline engine, or a function answering it (made after this)
 * @param {Function} [options.now]
 */
export function createPipelineCalls({
  db,
  engine = null,
  selfRelayId = () => '',
  repository = createPipelineRepository(db),
  runs = createPipelineRunRepository(db),
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineCalls needs db');
  const engineOf = () => (typeof engine === 'function' ? engine() : engine);
  const readRunOf = (runId, options) => engineOf().readRun(runId, options);
  const iso = () => new Date(now()).toISOString();
  const warn = (message) => {
    try { logger?.warn?.(`[pipelines] calls: ${message}`); } catch {}
  };
  const sql = {
    heads: db.prepare('SELECT id, key, state, version, model_json, problems_json, problems_version, text_md FROM pipelines WHERE deleted_at IS NULL ORDER BY key'),
    deletedKey: db.prepare('SELECT 1 FROM pipelines WHERE key = ? AND deleted_at IS NOT NULL LIMIT 1'),
    treeSize: db.prepare('SELECT COUNT(*) AS n FROM pipeline_runs WHERE root_run_id = ?'),
    children: db.prepare('SELECT * FROM pipeline_runs WHERE parent_run_id = ? ORDER BY created_at, seq'),
    childOfStep: db.prepare('SELECT * FROM pipeline_runs WHERE parent_step_id = ? ORDER BY created_at DESC LIMIT 1'),
    pinned: db.prepare(`SELECT * FROM pipeline_runs WHERE pins_json IS NOT NULL AND state IN ('queued', 'running', 'holding') ORDER BY created_at`),
    keyOf: db.prepare('SELECT key FROM pipelines WHERE id = ?'),
  };
  const guardRuns = {
    runById: (id) => runs.runById(id),
    treeSize: (rootId) => sql.treeSize.get(rootId).n,
    keyOf: (id) => sql.keyOf.get(id)?.key || '',
    selfRelayId: () => (typeof selfRelayId === 'function' ? String(selfRelayId() || '') : String(selfRelayId || '')),
  };

  // -- the relay's call graph -------------------------------------------------------

  /** The pipelines not deleted: Map key → { id, key, state, version, model, problems, problemsVersion, text }. */
  function heads() {
    const out = new Map();
    for (const row of sql.heads.all()) {
      out.set(row.key, {
        id: row.id,
        key: row.key,
        state: row.state,
        version: row.version,
        model: parseJson(row.model_json, {}) || {},
        problems: parseJson(row.problems_json, []) || [],
        problemsVersion: row.problems_version,
        text: row.text_md,
      });
    }
    return out;
  }

  const withLines = (problems, textMd) => {
    let lineOf = null;
    try {
      const parsed = parsePipelineText(textMd);
      lineOf = parsed.ok ? parsed.lineOf : null;
    } catch {
      lineOf = null;
    }
    return problems.map((problem) => ({ line: lineOf ? lineOf(problem.path) : null, ...problem }));
  };

  /**
   * The call check of one save, inside the service's write transaction.
   * `id` is the saved pipeline (null on create), `key` its key after the
   * save, `previousKey` before it; `deleted` for a delete. Answers
   * { problems, refused, callers, warnings }: `problems` are the saved
   * pipeline's call problems (with lines when `text` is given), `refused`
   * the ones that refuse an active save, `callers` the other pipelines whose
   * stored problems change ({ id, key, state, problems }; writeCallers
   * stores them), `warnings` are the saved pipeline's own (an output read
   * from a route target), then the active callers this save makes
   * unusable.
   */
  function checkSave({ id = null, key, previousKey = null, model = {}, text: textMd = '', state = 'draft', deleted = false } = {}) {
    const all = heads();
    const others = new Map([...all].filter(([, head]) => head.id !== id));
    const problems = deleted ? [] : withLines(callProblems(key, model, { heads: others, helpers: CALL_HELPERS }), textMd);
    const refused = state === 'active' ? problems.filter((problem) => CALL_GRAPH_PROBLEMS.includes(problem.code)) : [];
    const after = new Map(others);
    if (!deleted) after.set(key, { id, key, state, model, problems: [] });
    const named = new Set([key, previousKey].filter(Boolean));
    const callers = [];
    const warnings = deleted ? [] : withLines([...outputWarnings(model), ...untrustedWarnings(model), ...placeholderSyntaxWarnings(model)], textMd);
    for (const head of others.values()) {
      if (!callKeys(head.model).some((called) => named.has(called))) continue;
      const rest = new Map([...after].filter(([name]) => name !== head.key));
      const fresh = withLines(callProblems(head.key, head.model, { heads: rest, helpers: CALL_HELPERS }), head.text);
      const kept = head.problems.filter((problem) => !isCallProblem(problem));
      const next = [...kept, ...fresh].sort(problemsByLine);
      if (JSON.stringify(next) === JSON.stringify(head.problems)) continue;
      callers.push({ id: head.id, key: head.key, state: head.state, problems: next, problemsVersion: head.problemsVersion });
      const wasUsable = !head.problems.length;
      if (head.state === 'active' && wasUsable && next.length) {
        warnings.push({
          code: 'call_caller_broken',
          key: head.key,
          message: `pipeline ${head.key} calls ${key} and cannot run until it is fixed: ${fresh[0]?.message || next[0].message}`,
        });
      }
    }
    return { problems, refused, callers, warnings };
  }

  /** Stores the callers' problems checkSave answered (same transaction). */
  function writeCallers(callers) {
    for (const caller of callers || []) repository.setProblems(caller.id, JSON.stringify(caller.problems), caller.problemsVersion);
    return (callers || []).length;
  }

  /** What keeps a pipeline from being deleted: { callers: [key] (active), runs: [{ runId, seq, pipelineKey }] (not ended, pinning it from another pipeline's tree) }. */
  function inUse(pipelineId) {
    const all = heads();
    const self = [...all.values()].find((head) => head.id === pipelineId);
    const callers = self
      ? [...all.values()].filter((head) => head.id !== pipelineId && head.state === 'active' && callKeys(head.model).includes(self.key)).map((head) => head.key)
      : [];
    const pinning = [];
    for (const row of sql.pinned.all()) {
      if (row.pipeline_id === pipelineId) continue;
      const pins = parseJson(row.pins_json, {});
      if (isMap(pins?.pins) && Object.hasOwn(pins.pins, pipelineId)) {
        pinning.push({ runId: row.id, seq: row.seq, pipelineKey: sql.keyOf.get(row.pipeline_id)?.key || '' });
      }
    }
    return { callers, runs: pinning };
  }

  /** The pipelines a model calls and the ones that call `key`, drafts too: { calls: [key], calledBy: [key] } (read_pipeline). */
  function callsOf(key, model) {
    const all = heads();
    return {
      calls: callKeys(model),
      calledBy: [...all.values()].filter((head) => head.key !== key && callKeys(head.model).includes(key)).map((head) => head.key),
    };
  }

  // -- pins -------------------------------------------------------------------------

  /** The child a call problem at `path` is about: the pipeline segment there, or the one its wire or output reads. */
  function calledBy(model, path) {
    const childOf = (segment) => {
      const value = isMap(model?.segments) ? model.segments[segment] : null;
      return value?.type === PIPELINE_SEGMENT_TYPE ? text(value.pipeline) : '';
    };
    if (path?.[0] === 'outputs') return childOf(text(model?.outputs?.[path[1]]?.from).split('.')[0]);
    if (path?.[0] !== 'segments') return '';
    if (path[2] === 'inputs' && path.length > 3) {
      const { source } = readSegmentInput(model.segments?.[path[1]]?.inputs?.[path[3]]);
      if (source.kind === 'segment' && childOf(source.segment)) return childOf(source.segment);
    }
    return childOf(path[1]);
  }

  /**
   * The pins of a root run's call tree, resolved once from the heads:
   * { pins: null } when the root calls nothing, { pins: { pins,
   * keys } }, or { wait } with the reason a run waits when a pipeline in the tree
   * is a draft, deleted, has problems or no longer fits its caller.
   */
  function pinTree(model) {
    if (!callKeys(model).length) return { pins: null };
    const all = heads();
    const pins = {};
    const keys = {};
    const lookup = (name) => all.get(name) || null;
    const queue = [{ model, level: 1 }];
    const seen = new Set();
    while (queue.length) {
      const { model: caller, level } = queue.shift();
      for (const name of callKeys(caller)) {
        const head = all.get(name);
        if (!head) return { wait: `pipeline not usable: ${name} is ${sql.deletedKey.get(name) ? 'deleted' : 'missing'}` };
        if (head.state !== 'active') return { wait: `pipeline not usable: ${name} is a draft` };
        if (head.problems.length) return { wait: `pipeline not usable: ${name} has problems` };
      }
      const broken = callPortProblems(caller, { lookup, helpers: CALL_HELPERS })[0];
      if (broken) return { wait: `pipeline not usable: ${calledBy(caller, broken.path) || callKeys(caller)[0]} ports changed` };
      for (const name of callKeys(caller)) {
        const head = all.get(name);
        pins[head.id] = head.version;
        keys[name] = head.id;
        if (!seen.has(head.id) && level < CALL_LIMITS.levels) {
          seen.add(head.id);
          queue.push({ model: head.model, level: level + 1 });
        }
      }
    }
    return { pins: { pins, keys } };
  }

  /** The pipeline and revision a child run of `key` takes: the root's pin, else (no pins yet) the head. Null when there is none. */
  function childPin(parentRun, key) {
    const root = runs.runById(parentRun.root_run_id || parentRun.id) || parentRun;
    const pins = parseJson(root?.pins_json, null);
    const pinnedId = isMap(pins?.keys) ? pins.keys[key] : undefined;
    if (pinnedId && Number.isInteger(pins.pins?.[pinnedId])) return { pipelineId: pinnedId, rev: pins.pins[pinnedId], pinned: true };
    const head = heads().get(key);
    return head ? { pipelineId: head.id, rev: head.version, pinned: false } : null;
  }

  /**
   * A maintainer's graph-equal fix to a child: the root's pin of that pipeline
   * moves to `rev`, with its scripts (those it keeps stay, one only `rev`
   * names is taken now). Answers whether it changed.
   */
  function updateRootPin(rootRunId, pipelineId, rev) {
    const root = runs.runById(rootRunId);
    const pins = parseJson(root?.pins_json, null);
    if (!root || ENDED.includes(root.state) || !isMap(pins?.pins) || !Object.hasOwn(pins.pins, pipelineId)) return false;
    if (pins.pins[pipelineId] === rev) return false;
    const moved = { ...pins, pins: { ...pins.pins, [pipelineId]: rev } };
    const treeScriptPins = engineOf()?.treeScriptPins;
    if (isMap(pins.scripts) && typeof treeScriptPins === 'function') {
      const { [pipelineId]: kept, ...others } = pins.scripts;
      moved.scripts = { ...others, ...treeScriptPins({ [pipelineId]: rev }, { [pipelineId]: kept }) };
    }
    runs.updateRun(root.id, { pins_json: JSON.stringify(moved) }, iso());
    return true;
  }

  /**
   * A maintainer's graph-equal fix re-pins the run of its case: a child run
   * and its root's pin of the child's pipeline in one transaction, a root run
   * alone. Answers the engine's repin answer, `rootPin` added for a child.
   */
  function repinCaseRun(runId, rev, actor) {
    const engine = engineOf();
    const run = runs.runById(runId);
    const rootId = run?.root_run_id && run.root_run_id !== run.id ? run.root_run_id : null;
    if (!rootId) return engine.repinRun(runId, rev, actor);
    const done = db.transaction(() => {
      const moved = engine.repinRun(runId, rev, actor, { inTx: true });
      return { ...moved, rootPin: updateRootPin(rootId, run.pipeline_id, Number(rev)) };
    }).immediate();
    done.after?.();
    const { after: _after, ...answer } = done;
    return answer;
  }

  // -- the run tree -----------------------------------------------------------------

  const runRef = (row) => (row ? { runId: row.id, seq: row.seq, pipelineId: row.pipeline_id, pipelineKey: sql.keyOf.get(row.pipeline_id)?.key || '', state: row.state } : null);

  /** read_run's tree fields: { parent: { ...run, stepId } | null, root: run | null (null on a root), children: [{ ...run, stepId }] }. */
  function treeOf(runOrId) {
    const run = typeof runOrId === 'string' ? runs.runById(runOrId) : runOrId;
    if (!run) return { parent: null, root: null, children: [] };
    const parent = run.parent_run_id ? runs.runById(run.parent_run_id) : null;
    const root = run.root_run_id ? runs.runById(run.root_run_id) : null;
    return {
      parent: parent ? { ...runRef(parent), stepId: run.parent_step_id } : null,
      root: runRef(root),
      children: sql.children.all(run.id).map((row) => ({ ...runRef(row), stepId: row.parent_step_id })),
    };
  }

  /** The `pipeline_changed` detail field of a child run: { parentRun: runId } or {}. */
  function changeDetail(runId) {
    const run = runs.runById(text(runId));
    return run?.parent_run_id ? { parentRun: run.parent_run_id } : {};
  }

  // -- the `pipeline` segment -------------------------------------------------------

  function waitText(child) {
    const seq = child.seq;
    if (child.state === 'queued') return `child run ${seq} queued${child.wait_reason ? `: ${child.wait_reason}` : ''}`;
    if (child.state === 'holding') return `child run ${seq} waiting for the owner`;
    return `child run ${seq} ${child.state}`;
  }

  function startChild(ctx) {
    const key = text(ctx.segment?.pipeline);
    const parentRun = runs.runById(ctx.run.id);
    const pin = parentRun ? childPin(parentRun, key) : null;
    if (!pin) return ctx.fail({ code: 'call_missing', message: `no pipeline is named ${key} on this relay` });
    const refused = callGuard(guardRuns, parentRun, pin.pipelineId);
    if (refused) return ctx.fail({ ...refused, retry: false });
    let answer;
    try {
      answer = engineOf().trigger({
        pipeline: pin.pipelineId,
        source: { kind: 'pipeline', parentRunId: parentRun.id, parentStepId: ctx.step.id, segment: ctx.step.segment, ...childMarksOf(readRunOf, ctx) },
        inputs: isMap(ctx.inputs) ? ctx.inputs : {},
        parent: { runId: parentRun.id, stepId: ctx.step.id },
      });
    } catch (error) {
      const code = text(error?.code) || 'call_failed';
      return ctx.fail({ code, message: `the child run of ${key} could not start: ${error?.message || error}`, ...(Object.values(CALL_ERRORS).includes(code) ? { retry: false } : {}) });
    }
    if (!answer?.ok || answer.state === 'skipped') {
      const code = text(answer?.code) || 'child_skipped';
      return ctx.fail({ code, message: `the child run of ${key} did not start: ${answer?.reason || 'skipped'}`, ...(Object.values(CALL_ERRORS).includes(code) ? { retry: false } : {}) });
    }
    ctx.setState({ childRunId: answer.runId, childKey: key });
    const child = runs.runById(answer.runId);
    if (child && ENDED.includes(child.state)) return settle(ctx, child);
    return ctx.wait(waitText(child || { seq: answer.seq, state: answer.state }), { children: true });
  }

  /** The child ended: its outputs, or a failed attempt (a cancel by hand without retry). */
  function settle(ctx, child) {
    const key = text(ctx.state().childKey) || text(ctx.segment?.pipeline);
    if (child.state === 'succeeded') {
      // The outputs the child took from a marked value stay marked here.
      const outputs = parseJson(child.outputs_json, {}) || {};
      ctx.setState({ [UNTRUSTED_OUTPUTS_STATE]: childMarkedOutputs(readRunOf, child.id, outputs) });
      return ctx.complete(outputs);
    }
    const error = parseJson(child.error_json, {}) || {};
    const why = text(error.message) || text(error.code);
    if (child.state === 'cancelled') {
      return ctx.fail({ code: 'child_cancelled', message: `child run ${child.seq} of ${key} was cancelled${why ? `: ${why}` : ''}`, retry: false });
    }
    // Stopped by its owner: its own code, which failure.skip never skips.
    if (error.code === 'stopped') return ctx.fail({ code: CHILD_STOPPED_CODE, message: `child run ${child.seq} of ${key} was stopped${why ? `: ${why}` : ''}` });
    return ctx.fail({ code: child.state === 'skipped' ? 'child_skipped' : 'child_failed', message: `child run ${child.seq} of ${key} ${child.state}${why ? `: ${why}` : ''}` });
  }

  function childOf(ctx, event = null) {
    const state = ctx.state();
    const named = text(event?.data?.childRunId);
    if (named && state.childRunId && named !== state.childRunId) return null;
    const child = runs.runById(state.childRunId || named);
    return child && child.parent_step_id === ctx.step.id ? child : null;
  }

  const handler = {
    start(ctx) {
      startChild(ctx);
    },
    onEvent(ctx, event) {
      if (event?.kind !== 'child_run_ended' && event?.kind !== 'child_run_changed') return;
      const child = childOf(ctx, event);
      if (!child) return;
      if (ENDED.includes(child.state)) settle(ctx, child);
      else ctx.wait(waitText(child), { children: true });
    },
    cancel(ctx) {
      const child = childOf(ctx);
      if (!child || ENDED.includes(child.state)) return;
      try {
        engineOf().controlRun(child.id, { action: 'cancel', actor: { kind: 'pipeline', runId: ctx.run.id, stepId: ctx.step.id } });
      } catch (error) {
        warn(`child run ${child.id} was not cancelled: ${error?.message || error}`);
      }
    },
    restore(ctx) {
      let child = childOf(ctx);
      if (!child) {
        child = sql.childOfStep.get(ctx.step.id) || null;
        if (child) ctx.setState({ childRunId: child.id, childKey: text(ctx.segment?.pipeline) });
      }
      if (!child) return startChild(ctx);
      if (ENDED.includes(child.state)) return settle(ctx, child);
      return ctx.wait(waitText(child), { children: true });
    },
  };

  // -- hooks ------------------------------------------------------------------------

  /** onRunEnded: a child's end goes to its parent step (at least once; the handler ignores repeats). */
  function onRunEnded(run) {
    if (!run?.parentStepId) return;
    engineOf()?.noteEvent({ kind: 'child_run_ended', stepId: run.parentStepId, childRunId: run.id, state: run.state });
  }

  /**
   * The relay's onChange chain: a child's other run changes
   * refresh its parent step's wait reason. A run that ends while queued (a
   * cancel by hand) has no onRunEnded, so that run_ended goes too.
   */
  function onChange(detail, { level } = {}) {
    if (level !== 'run' || !detail?.runId || (detail.change === 'run_ended' && detail.from !== 'queued')) return;
    const run = runs.runById(text(detail.runId));
    if (!run?.parent_step_id) return;
    engineOf()?.noteEvent({ kind: 'child_run_changed', stepId: run.parent_step_id, childRunId: run.id });
  }

  /** Registers the `pipeline` handler and the end hook with the engine. */
  function register() {
    const target = engineOf();
    target.registerHandler(PIPELINE_SEGMENT_TYPE, handler);
    target.use({ onRunEnded });
  }

  return {
    heads,
    checkSave,
    writeCallers,
    inUse,
    callsOf,
    pinTree,
    childPin,
    updateRootPin,
    repinCaseRun,
    guard: (parentRun, pipelineId) => callGuard(guardRuns, parentRun, pipelineId),
    treeOf,
    changeDetail,
    handler,
    onRunEnded,
    onChange,
    register,
  };
}
