'use strict';

// The pipeline engine's pure checks: a step's outputs against its ports, a
// run's inputs, this relay's own look at a file, a step's relay and whether
// a pipeline runs serially. pipeline-engine.mjs re-exports them all.

import { callInputValue, RUN_FIELDS } from '../../shared/pipeline-calls.mjs';
import { checkPortValue, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');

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
    if (names.has(key)) continue;
    const hint = RUN_FIELDS.includes(key) ? `; pass it as the top-level ${key} of run_pipeline, not inside inputs` : '';
    problems.push({ code: 'input_unknown', message: `input ${key}: the pipeline has no such input${hint}` });
  }
  const schemas = isMap(model?.schemas) ? model.schemas : {};
  for (const port of ports) {
    // A number into text goes on as its decimal text, "true"/"false" into a boolean as the boolean.
    const value = callInputValue(port, inputs[port.name] !== undefined ? inputs[port.name] : port.default);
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
