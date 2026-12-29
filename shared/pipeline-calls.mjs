'use strict';

// Sub-pipelines: a `pipeline` segment calls another pipeline of
// the same relay. Pure functions over pipeline models; shared by the model
// check, the service's save check (server/services/pipeline-calls.mjs),
// the engine and the editor.
//
// - A pipeline's `outputs:` are ports with `from: <segment>.<port>`; a run
//   fills them when its steps are done. A pipeline that is called must
//   declare them (an empty list is a declaration).
// - A `pipeline` segment names its child (`pipeline: <key>`). Its inputs are
//   the child's input ports, wired as usual; its outputs are the child's
//   outputs, so it declares none of its own.
// - The call graph is relay-wide: no pipeline calls itself, directly or
//   through others, and no call chain has more than CALL_LIMITS.levels
//   levels (parent → child → grandchild).
//
// Checks that need other pipelines take `lookup(key)` → { key, state,
// model } | null. This file imports only pipeline-controls.mjs (which
// imports nothing): the caller hands in the port
// helpers of pipeline-ports.mjs (readInput, outputPorts, checkPortDef,
// checkPortValue, portTypesMatch, portTypeText), so the model check can use
// it without an import cycle. A `pipeline` segment with `relay: <paired
// relay>` calls a pipeline there (pipeline-relay-rules.mjs, which imports
// nothing): it is no call of this relay, so none of these checks see it.

import { controlPortType, declaredControl } from './pipeline-controls.mjs';
import { segmentRelayName } from './pipeline-relay-rules.mjs';

export const PIPELINE_SEGMENT_TYPE = 'pipeline';
/** levels: parent → child → grandchild; maxDepth: a run's `depth` runs 0..2; treeRuns: runs per root's call tree. */
export const CALL_LIMITS = Object.freeze({ levels: 3, maxDepth: 2, treeRuns: 1000 });
/** A `pipeline` step's errors at run time; each fails the step without retry. */
export const CALL_ERRORS = Object.freeze({
  tooDeep: 'CALL_TOO_DEEP',
  cycle: 'CALL_CYCLE',
  treeFull: 'CALL_TREE_FULL',
});
/** The problem codes that need other pipelines (all start with `call_`). */
export const CALL_PROBLEMS = Object.freeze({
  missing: 'call_missing',
  childDraft: 'call_child_draft',
  childOutputs: 'call_child_outputs',
  outputsDeclared: 'call_outputs_declared',
  inputUnknown: 'call_input_unknown',
  inputUnwired: 'call_input_unwired',
  inputType: 'call_input_type',
  outputUnknown: 'call_output_unknown',
  outputType: 'call_output_type',
  otherRelay: 'call_other_relay',
  cycle: 'call_cycle',
  tooDeep: 'call_too_deep',
});
/** Call problems that refuse an active save outright; the others make it unusable like any problem. */
export const CALL_GRAPH_PROBLEMS = Object.freeze([CALL_PROBLEMS.cycle, CALL_PROBLEMS.tooDeep]);
/** Fields of run_pipeline itself; given inside its inputs they are refused with a pointer to the field. */
export const RUN_FIELDS = Object.freeze(['dedupe_key']);

/**
 * A value given to a pipeline's input (by run_pipeline, a trigger or a
 * calling pipeline), as the input takes it: a finite number into a text
 * input is its decimal text, the text "true" or "false" into a boolean input
 * is that boolean. Anything else stays as given; the port check refuses
 * what does not fit (NaN, Infinity, an object or a list into text, any
 * other text into a boolean).
 */
export function callInputValue(port, value) {
  if (port?.type === 'text' && typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (port?.type === 'boolean' && (value === 'true' || value === 'false')) return value === 'true';
  return value;
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const segmentsOf = (model) => (isMap(model?.segments) ? Object.entries(model.segments).filter(([, segment]) => isMap(segment)) : []);
const portsOf = (list) => (Array.isArray(list) ? list.filter(isMap) : []);
const requiredPort = (port) => port.required !== false && port.default === undefined;

/** True for a problem code that depends on other pipelines. */
export const isCallProblem = (problem) => typeof problem?.code === 'string' && problem.code.startsWith('call_');

/** The calls of a model, in segment order: [{ segment, key }]. */
export function modelCalls(model) {
  const out = [];
  for (const [segment, value] of segmentsOf(model)) {
    if (value.type === PIPELINE_SEGMENT_TYPE && typeof value.pipeline === 'string' && value.pipeline && !segmentRelayName(model, segment)) out.push({ segment, key: value.pipeline });
  }
  return out;
}

/** The distinct pipeline keys a model calls, in segment order. */
export const callKeys = (model) => [...new Set(modelCalls(model).map((call) => call.key))];

/** The keys `next` calls that `previous` did not (the save checks run rights on these). */
export function callsAdded(previous, next) {
  const had = new Set(callKeys(previous));
  return callKeys(next).filter((key) => !had.has(key));
}

/** A pipeline's output ports as a caller sees them (without `from`). */
export function pipelineOutputPorts(model) {
  return portsOf(model?.outputs).map(({ from, ...port }) => port);
}

/**
 * The output ports of segment `key` in `model`: a `pipeline` segment has
 * its child's outputs (null when the child is unknown to `lookup`), every
 * other segment what `helpers.outputPorts` says.
 */
export function callOutputPorts(model, key, { lookup = null, helpers }) {
  const segment = model?.segments?.[key];
  if (!isMap(segment)) return null;
  if (segment.type !== PIPELINE_SEGMENT_TYPE) return helpers.outputPorts(segment, model);
  // A call on a paired relay: its ports are known there only.
  if (segmentRelayName(model, key)) return null;
  const child = typeof lookup === 'function' && typeof segment.pipeline === 'string' ? lookup(segment.pipeline) : null;
  return child ? pipelineOutputPorts(child.model) : null;
}

function readFrom(from) {
  const match = typeof from === 'string' ? /^([A-Za-z0-9][A-Za-z0-9_-]*)\.([A-Za-z_][A-Za-z0-9_-]*)$/.exec(from) : null;
  return match && match[1] !== 'inputs' ? { segment: match[1], port: match[2] } : null;
}

/**
 * The pipeline-level `outputs:`: a list of ports, each with
 * `from: <segment>.<port>` naming a segment of this pipeline and one of its
 * outputs of a fitting type. Without `lookup`, outputs read from a
 * `pipeline` segment are checked for their shape only (the save check
 * does the rest). Answers [{ code, message, path }].
 */
export function checkPipelineOutputs(model, { lookup = null, helpers }) {
  const out = [];
  if (model?.outputs === undefined) return out;
  const add = (code, message, path) => out.push({ code, message, path });
  if (!Array.isArray(model.outputs)) {
    add('shape', 'outputs must be a list of ports, each with from: <segment>.<port>', ['outputs']);
    return out;
  }
  const schemas = isMap(model.schemas) ? model.schemas : {};
  const names = new Set();
  model.outputs.forEach((raw, index) => {
    const at = ['outputs', index];
    if (!isMap(raw)) {
      add('port_shape', 'a port must be a map with its name and type', at);
      return;
    }
    const { from, ...port } = raw;
    out.push(...helpers.checkPortDef(port, { schemas, path: at }));
    const label = `output ${typeof port.name === 'string' ? port.name : index + 1}`;
    if (typeof port.name === 'string') {
      if (names.has(port.name)) add('port_twice', `the pipeline has the output ${port.name} twice`, at);
      names.add(port.name);
    }
    const source = readFrom(from);
    if (!source) {
      add('output_from', `${label}: from must be <segment>.<port>, the segment output it takes`, [...at, 'from']);
      return;
    }
    const segment = model.segments?.[source.segment];
    if (!isMap(segment)) {
      add('output_unknown_segment', `${label}: no segment is named ${source.segment}`, [...at, 'from']);
      return;
    }
    if (segment.type === PIPELINE_SEGMENT_TYPE && typeof lookup !== 'function') return;
    const ports = callOutputPorts(model, source.segment, { lookup, helpers });
    if (!ports) return; // an unknown child is the segment's own problem (call_missing)
    const sourcePort = ports.find((entry) => entry.name === source.port);
    if (!sourcePort) {
      add(segment.type === PIPELINE_SEGMENT_TYPE ? CALL_PROBLEMS.outputUnknown : 'output_unknown_port', `${label}: segment ${source.segment} has no output ${source.port}`, [...at, 'from']);
    } else if (typeof port.type === 'string' && !helpers.portTypesMatch(sourcePort, port)) {
      add(segment.type === PIPELINE_SEGMENT_TYPE ? CALL_PROBLEMS.outputType : 'output_type', `${label}: it is ${helpers.portTypeText(port)}, but ${from} gives ${helpers.portTypeText(sourcePort)}`, [...at, 'from']);
    }
  });
  return out;
}

/** The segments some route may pick (`on:`, `when:`/`else`, `failure.then`): they may not run. */
function routeTargets(model) {
  const targets = new Set();
  for (const [, segment] of segmentsOf(model)) {
    if (isMap(segment.on)) for (const target of Object.values(segment.on)) if (typeof target === 'string') targets.add(target);
    if (Array.isArray(segment.when)) for (const entry of segment.when) if (typeof entry?.then === 'string') targets.add(entry.then);
    if (typeof segment.else === 'string') targets.add(segment.else);
    if (typeof segment.failure?.then === 'string' && segment.failure.then !== 'stop') targets.add(segment.failure.then);
  }
  return targets;
}

/** Editor warnings (they block nothing): an output taken from a segment that only a route starts. */
export function outputWarnings(model) {
  const targets = routeTargets(model);
  const out = [];
  portsOf(model?.outputs).forEach((port, index) => {
    const source = readFrom(port.from);
    if (!source || !targets.has(source.segment)) return;
    out.push({
      code: 'output_route_target',
      message: `output ${port.name}: ${source.segment} runs only when a route picks it; a run that skips it ${requiredPort(port) ? `fails with "output ${port.name} missing"` : `has no ${port.name}`}`,
      path: ['outputs', index, 'from'],
    });
  });
  return out;
}

/**
 * A run's outputs when its steps are done. `valueOf(segment, port)`
 * answers the value of the newest succeeded step, or undefined. A missing
 * value takes the port's default; a required one without default is
 * `missing`, unless `offlineSkipped(segment)` says its segment was skipped
 * by its own policy (offline: skip, failure.skip): then it is left out.
 * Answers { outputs, missing: [name], problems: [{ code, message }] }.
 */
export function runOutputs(model, valueOf, { helpers, offlineSkipped = null }) {
  const outputs = {};
  const missing = [];
  const problems = [];
  const schemas = isMap(model?.schemas) ? model.schemas : {};
  for (const raw of portsOf(model?.outputs)) {
    const { from, ...port } = raw;
    const source = readFrom(from);
    let value = source ? valueOf(source.segment, source.port) : undefined;
    if (value === undefined && port.default !== undefined) value = port.default;
    if (value === undefined) {
      if (port.required !== false && !(source && offlineSkipped?.(source.segment))) missing.push(port.name);
      continue;
    }
    const found = helpers.checkPortValue(port, value, { schemas, at: `output ${port.name}` });
    if (found.length) problems.push(...found);
    else outputs[port.name] = value;
  }
  return { outputs, missing, problems };
}

/**
 * The checks of each `pipeline` segment against the pipeline it calls:
 * the child exists and is active, declares its outputs;
 * the segment declares no outputs; its inputs are the child's input ports
 * with fitting types, the required ones all wired; every wire and output
 * that reads the segment names one of the child's outputs, of a fitting
 * type. Answers [{ code, message, path }], codes from CALL_PROBLEMS.
 */
export function callPortProblems(model, { lookup, helpers }) {
  const out = [];
  const add = (code, message, path) => out.push({ code, message, path });
  const pipelineInputs = portsOf(model?.inputs);
  const segments = segmentsOf(model);
  const childOf = new Map();
  for (const { segment, key } of modelCalls(model)) childOf.set(segment, lookup(key));

  // The port a wire reads, or null when it cannot be told here.
  const sourcePortOf = (source) => {
    if (source.kind === 'input') return pipelineInputs.find((port) => port.name === source.name) || null;
    if (source.kind === 'control') {
      const control = declaredControl(model, source.name);
      return control ? { name: source.name, type: controlPortType(control.type) } : null;
    }
    if (source.kind !== 'segment' || !isMap(model.segments?.[source.segment])) return null;
    return (callOutputPorts(model, source.segment, { lookup, helpers }) || []).find((port) => port.name === source.port) || null;
  };

  for (const [key, segment] of segments) {
    const at = ['segments', key];
    if (segment.type === PIPELINE_SEGMENT_TYPE && childOf.has(key)) {
      const child = childOf.get(key);
      // The child is a pipeline of this relay; one on a paired relay is refused.
      const remoteKey = /[/@:]/.test(segment.pipeline);
      if (remoteKey) add(CALL_PROBLEMS.otherRelay, `segment ${key}: ${segment.pipeline} names a pipeline on another relay; a pipeline segment calls a pipeline of this relay only`, [...at, 'pipeline']);
      if (isMap(segment.executor) && segment.executor.relay !== undefined) {
        add(CALL_PROBLEMS.otherRelay, `segment ${key}: a pipeline segment runs its pipeline on this relay with that pipeline's own executors; it takes no relay`, [...at, 'executor', 'relay']);
      }
      if (segment.outputs !== undefined) add(CALL_PROBLEMS.outputsDeclared, `segment ${key}: a pipeline segment's outputs are those of ${segment.pipeline}; it declares none`, [...at, 'outputs']);
      if (!child) {
        if (!remoteKey) add(CALL_PROBLEMS.missing, `segment ${key}: no pipeline is named ${segment.pipeline} on this relay`, [...at, 'pipeline']);
      } else {
        if (child.state !== 'active') add(CALL_PROBLEMS.childDraft, `segment ${key}: pipeline ${child.key} is a draft; a pipeline that calls it cannot be active`, [...at, 'pipeline']);
        if (!Array.isArray(child.model?.outputs)) add(CALL_PROBLEMS.childOutputs, `segment ${key}: pipeline ${child.key} declares no outputs; a pipeline that is called must (outputs: [] for none)`, [...at, 'pipeline']);
        const childInputs = portsOf(child.model?.inputs);
        const wired = isMap(segment.inputs) ? segment.inputs : {};
        for (const [name, raw] of Object.entries(wired)) {
          const here = [...at, 'inputs', name];
          const port = childInputs.find((entry) => entry.name === name);
          if (!port) {
            add(CALL_PROBLEMS.inputUnknown, `segment ${key}, input ${name}: pipeline ${child.key} has no input ${name}`, here);
            continue;
          }
          const { source } = helpers.readInput(raw);
          if (source.kind === 'literal') {
            for (const problem of helpers.checkPortValue(port, callInputValue(port, source.value), { schemas: isMap(child.model?.schemas) ? child.model.schemas : {} })) {
              add(CALL_PROBLEMS.inputType, `segment ${key}, input ${name}: the value does not fit ${child.key}'s input: ${problem.message}`, here);
            }
            continue;
          }
          const sourcePort = sourcePortOf(source);
          if (sourcePort && !helpers.portTypesMatch(sourcePort, port)) {
            add(CALL_PROBLEMS.inputType, `segment ${key}, input ${name}: ${child.key} takes ${helpers.portTypeText(port)}, but the wire gives ${helpers.portTypeText(sourcePort)}`, here);
          }
        }
        for (const port of childInputs) {
          if (requiredPort(port) && !Object.hasOwn(wired, port.name)) {
            add(CALL_PROBLEMS.inputUnwired, `segment ${key}: pipeline ${child.key} needs its input ${port.name}; wire it, give it a value, or give the port a default there`, [...at, 'inputs']);
          }
        }
      }
    }
    // Wires that read a pipeline segment: the child must have that output.
    for (const [name, raw] of Object.entries(isMap(segment.inputs) ? segment.inputs : {})) {
      const { source, port } = helpers.readInput(raw);
      if (source.kind !== 'segment' || model.segments?.[source.segment]?.type !== PIPELINE_SEGMENT_TYPE) continue;
      const child = childOf.get(source.segment);
      if (!child) continue;
      const here = [...at, 'inputs', name];
      const sourcePort = pipelineOutputPorts(child.model).find((entry) => entry.name === source.port);
      if (!sourcePort) {
        add(CALL_PROBLEMS.outputUnknown, `segment ${key}, input ${name}: pipeline ${child.key} (segment ${source.segment}) has no output ${source.port}`, here);
      } else if (port && typeof port.type === 'string' && !helpers.portTypesMatch(sourcePort, { name, ...port })) {
        add(CALL_PROBLEMS.outputType, `segment ${key}, input ${name}: it takes ${helpers.portTypeText({ name, ...port })}, but ${source.segment}.${source.port} gives ${helpers.portTypeText(sourcePort)}`, here);
      }
    }
  }
  // Pipeline outputs read from a pipeline segment.
  out.push(...checkPipelineOutputs(model, { lookup, helpers }).filter(isCallProblem));
  return out;
}

/**
 * The call-graph checks of pipeline `key` with `model` against
 * `heads` (Map key → { key, state, model }, the other pipelines as stored):
 * a call back to `key` (directly or through others) is `call_cycle`; a
 * chain through `key` longer than CALL_LIMITS.levels is `call_too_deep`.
 * Downwards every call counts, upwards only active callers do: a draft
 * caller is checked again when it is made active.
 */
export function callGraphProblems(key, model, heads) {
  const out = [];
  const callsOf = (name) => {
    if (name === key) return callKeys(model);
    const head = heads.get(name);
    return head ? callKeys(head.model) : [];
  };
  const firstPath = new Map();
  for (const call of modelCalls(model)) if (!firstPath.has(call.key)) firstPath.set(call.key, ['segments', call.segment, 'pipeline']);

  // Cycles through `key`: the first path back to it, per called key.
  for (const [child, path] of firstPath) {
    const seen = new Set();
    const walk = (name, chain) => {
      if (name === key) return chain;
      if (seen.has(name)) return null;
      seen.add(name);
      for (const next of callsOf(name)) {
        const found = walk(next, [...chain, next]);
        if (found) return found;
      }
      return null;
    };
    const loop = walk(child, [key, child]);
    if (loop) {
      out.push({
        code: CALL_PROBLEMS.cycle,
        message: loop.length === 2 ? `pipeline ${key} calls itself` : `the calls form a cycle (${loop.join(' → ')}); a pipeline never calls itself, directly or through others`,
        path,
      });
    }
  }
  if (out.length) return out;

  // The longest chain below `key` and the longest chain of active callers
  // above it, each cut at `cap` pipelines (one past the limit is enough to
  // tell it is too deep) and kept per name and room left, so a graph of
  // many shared layers is walked once. A cycle among the others (drafts may
  // keep one) runs into the cap and counts as too deep.
  const cap = CALL_LIMITS.levels + 1;
  const longest = (next, memo) => {
    const walk = (name, room) => {
      if (room === 0) return [];
      const id = `${name}\u0000${room}`;
      if (memo.has(id)) return memo.get(id);
      let best = [];
      for (const other of next(name)) {
        const chain = [other, ...walk(other, room - 1)];
        if (chain.length > best.length) best = chain;
      }
      memo.set(id, best);
      return best;
    };
    return (name) => walk(name, cap);
  };
  const below = longest(callsOf, new Map());
  const callers = new Map();
  for (const [name, head] of heads) {
    if (name === key || head.state !== 'active') continue;
    for (const called of callKeys(head.model)) {
      if (!callers.has(called)) callers.set(called, []);
      callers.get(called).push(name);
    }
  }
  const above = longest((name) => callers.get(name) || [], new Map());
  const up = above(key).reverse();
  const deepest = below(key);
  const chain = [...up, key, ...deepest];
  if (chain.length > CALL_LIMITS.levels) {
    const cut = up.length === cap || deepest.length === cap;
    out.push({
      code: CALL_PROBLEMS.tooDeep,
      message: `the call chain ${chain.join(' → ')} has ${cut ? 'at least ' : ''}${chain.length} levels; at most ${CALL_LIMITS.levels} (parent → child → grandchild)`,
      path: deepest.length && firstPath.has(deepest[0]) ? firstPath.get(deepest[0]) : (firstPath.values().next().value || ['pipeline']),
    });
  }
  return out;
}

/** Every call problem of pipeline `key` with `model`: the ports, then the graph. */
export function callProblems(key, model, { heads, helpers }) {
  const lookup = (name) => (name === key ? { key, state: 'draft', model } : heads.get(name) || null);
  return [...callPortProblems(model, { lookup, helpers }), ...callGraphProblems(key, model, heads)];
}
