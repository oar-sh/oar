'use strict';

// Untrusted marks of a pipeline: which values came from outside and go into
// a step prompt only inside a fence (shared/pipeline-fence.mjs).
//
// - `untrusted: true` on a pipeline input port marks `inputs.<name>`
//   (source `input`). A child run gets the names of its inputs that its
//   parent fed from a marked value in `trigger.untrusted`; those are marked
//   inside the child the same way.
// - Every output of an http segment (`status`, `body`) is marked (`http`),
//   and every output of a step whose executor names MCP servers
//   (`executor.mcp`, not empty; source `mcp`).
// - Derived: a value handed on unchanged keeps the mark of what it came
//   from: a fanout's `item` from a marked `items` list, a join's list of a
//   marked body port, and a pick's `value`, `considered` and `reason` when
//   any candidate is marked.
// - An agent's own output is not marked, even when it was written from
//   marked text: marks are not carried through agents (unless its
//   executor names MCP servers, above).
// - Run time: a `pipeline` step that ended keeps the names of its outputs
//   the child took from a marked value in its state (UNTRUSTED_OUTPUTS_STATE;
//   a paired relay's answer says them, an older one's counts as all). Those
//   `<segment>.<port>` refs are marked (`call`) and carry on as above.
//
// The marks are refs: `inputs.<name>` or `<segment>.<port>`. A step reads a
// marked value through an input wired from one, or through a placeholder
// whose first two names are one (`{{ fetch.body.items.0 }}` reads
// `fetch.body`; `{{ inputs.note }}` reads what the step's port `note` is
// wired from). The editor warns when an agent or check step reads a
// marked value while its executor's tools are not `decision`.
//
// No dependency and no Node API, so the browser can load this file too.

import { FANOUT_ITEMS_INPUT, FANOUT_TYPE, JOIN_TYPE } from './pipeline-fanout.mjs';
import { PICK_SEGMENT_TYPE } from './pipeline-local-segments.mjs';
import { placeholderNames } from './pipeline-placeholders.mjs';
import { readSegmentInput, segmentOutputPorts } from './pipeline-ports.mjs';
import { executorUsesMcp } from './pipeline-mcp.mjs';
import { EXECUTOR_SEGMENT_TYPES, effectiveExecutor } from './pipeline-properties.mjs';

export const UNTRUSTED_SOURCES = Object.freeze({ input: 'input', http: 'http', mcp: 'mcp', call: 'call' });
export const UNTRUSTED_WARNING = 'untrusted_tools_open';
// A `pipeline` step's state: the names of its outputs that are marked.
export const UNTRUSTED_OUTPUTS_STATE = '__untrustedOutputs';
const HTTP_TYPE = 'http';
const PICK_MARKED_OUTPUTS = Object.freeze(['value', 'considered', 'reason']);
const PROMPT_TYPES = Object.freeze(['agent', 'check']);

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The ref an entry of a segment's `inputs` reads (`inputs.<name>`, `<segment>.<port>`), or null for a literal or a control. */
export function inputSourceRef(raw) {
  const { source } = readSegmentInput(raw);
  if (source.kind === 'input') return `inputs.${source.name}`;
  if (source.kind === 'segment') return `${source.segment}.${source.port}`;
  return null;
}

/** The ref a placeholder name reads (its first two names), or null for run, secret and short names. */
export function placeholderRef(name) {
  const parts = String(name ?? '').split('.');
  if (parts.length < 2 || !parts[0] || !parts[1] || parts[0] === 'run' || parts[0] === 'secret') return null;
  return `${parts[0]}.${parts[1]}`;
}

/**
 * The ref a placeholder of a segment's prompt reads. In a prompt `inputs.<port>`
 * is the segment's own input, so it reads what that port is wired from (null
 * for a literal, a control or a port the segment does not have).
 */
export function promptRef(segment, name) {
  const ref = placeholderRef(name);
  if (!ref || !ref.startsWith('inputs.')) return ref;
  const inputs = isMap(segment?.inputs) ? segment.inputs : {};
  const port = ref.slice('inputs.'.length);
  return Object.hasOwn(inputs, port) ? inputSourceRef(inputs[port]) : null;
}

/**
 * The marked values of a model: Map<ref, source>. `inputs` lists input names
 * marked for this run besides the ports' own marks (a child run's
 * `trigger.untrusted`); `refs` the `<segment>.<port>` refs marked at run
 * time (the outputs of called pipelines, upstreamMarkedRefs).
 */
export function untrustedMarks(model, { inputs = [], refs = [] } = {}) {
  const marks = new Map();
  const extra = new Set(Array.isArray(inputs) ? inputs.filter((name) => typeof name === 'string') : []);
  for (const port of Array.isArray(model?.inputs) ? model.inputs : []) {
    if (!isMap(port) || typeof port.name !== 'string') continue;
    if (port.untrusted === true || extra.has(port.name)) marks.set(`inputs.${port.name}`, UNTRUSTED_SOURCES.input);
  }
  for (const ref of Array.isArray(refs) ? refs : []) {
    if (typeof ref === 'string' && /^[^.]+\.[^.]+$/.test(ref) && !ref.startsWith('inputs.') && !marks.has(ref)) marks.set(ref, UNTRUSTED_SOURCES.call);
  }
  const segments = isMap(model?.segments) ? Object.entries(model.segments).filter(([, segment]) => isMap(segment)) : [];
  for (const [key, segment] of segments) {
    if (segment.type === HTTP_TYPE) {
      for (const port of segmentOutputPorts(segment, model)) marks.set(`${key}.${port.name}`, UNTRUSTED_SOURCES.http);
    } else if (EXECUTOR_SEGMENT_TYPES.includes(segment.type) && executorUsesMcp(effectiveExecutor(model, key))) {
      // A step that may call MCP servers writes its outputs from what they returned.
      for (const port of segmentOutputPorts(segment, model)) marks.set(`${key}.${port.name}`, UNTRUSTED_SOURCES.mcp);
    }
  }
  const mark = (ref, source) => {
    if (marks.has(ref)) return false;
    marks.set(ref, source);
    return true;
  };
  // Until nothing more is marked: a derived value can feed another (a join of a pick).
  for (let grew = true, rounds = 0; grew && rounds <= segments.length; rounds += 1) {
    grew = false;
    for (const [key, segment] of segments) {
      const inputs = isMap(segment.inputs) ? segment.inputs : {};
      const marked = Object.entries(inputs)
        .map(([name, raw]) => [name, marks.get(inputSourceRef(raw))])
        .filter(([, source]) => source);
      if (!marked.length) continue;
      if (segment.type === FANOUT_TYPE) {
        const items = marked.find(([name]) => name === FANOUT_ITEMS_INPUT);
        if (items && mark(`${key}.item`, items[1])) grew = true;
      } else if (segment.type === JOIN_TYPE) {
        for (const [name, source] of marked) if (mark(`${key}.${name}`, source)) grew = true;
      } else if (segment.type === PICK_SEGMENT_TYPE) {
        for (const port of PICK_MARKED_OUTPUTS) if (mark(`${key}.${port}`, marked[0][1])) grew = true;
      }
    }
  }
  return marks;
}

/**
 * The marked values an agent or check segment reads: [{ via: 'input' |
 * 'placeholder', name, ref, source }], an input by its port name, a
 * placeholder of its prompt by its full name.
 */
export function untrustedReads(segment, marks) {
  const out = [];
  if (!isMap(segment) || !(marks instanceof Map) || !marks.size) return out;
  for (const [name, raw] of Object.entries(isMap(segment.inputs) ? segment.inputs : {})) {
    const ref = inputSourceRef(raw);
    if (ref && marks.has(ref)) out.push({ via: 'input', name, ref, source: marks.get(ref) });
  }
  for (const name of placeholderNames(typeof segment.prompt === 'string' ? segment.prompt : '')) {
    const ref = promptRef(segment, name);
    if (ref && marks.has(ref)) out.push({ via: 'placeholder', name, ref, source: marks.get(ref) });
  }
  return out;
}

/** The names of a pipeline's own outputs (`outputs:`) taken from a marked value. */
export function markedOutputs(model, marks) {
  if (!(marks instanceof Map) || !marks.size || !Array.isArray(model?.outputs)) return [];
  return model.outputs.filter((port) => isMap(port) && typeof port.name === 'string' && typeof port.from === 'string' && marks.has(port.from)).map((port) => port.name);
}

/**
 * A step's marked reads and outputs for read_run: { inputs, outputs }.
 * `inputs`: its ports wired from a marked value, and the marked values a
 * placeholder of its prompt reads (`fetch.body`; an `inputs.<port>`
 * placeholder is its port, listed already). `outputs`: its marked outputs
 * (`own`: a `pipeline` step's UNTRUSTED_OUTPUTS_STATE). Null when none is.
 */
export function stepMarks(segmentKey, segment, marks, own = null) {
  const reads = untrustedReads(segment, marks);
  const inputs = [...new Set(reads.filter((read) => read.via === 'input' || !read.name.startsWith('inputs.')).map((read) => (read.via === 'input' ? read.name : read.ref)))];
  const outputs = new Set(Array.isArray(own) ? own.filter((name) => typeof name === 'string') : []);
  const prefix = `${segmentKey}.`;
  if (marks instanceof Map) for (const ref of marks.keys()) if (ref.startsWith(prefix)) outputs.add(ref.slice(prefix.length));
  return inputs.length || outputs.size ? { inputs, outputs: [...outputs] } : null;
}

/**
 * The run-time marked refs a step reads: `<segment>.<port>` for each marked
 * output (read_run's `untrusted.outputs`) of the steps whose outputs it
 * sees, as upstreamOutputs picks them: the newest succeeded step of each
 * segment, of its own fan-out item or outside every item.
 */
export function upstreamMarkedRefs(steps, step) {
  const refs = new Set();
  for (const row of Array.isArray(steps) ? steps : []) {
    if (!row || row.superseded || row.state !== 'succeeded' || row.id === step?.id) continue;
    if (row.itemKey && row.itemKey !== (step?.itemKey || '')) continue;
    for (const port of Array.isArray(row.untrusted?.outputs) ? row.untrusted.outputs : []) refs.add(`${row.segment}.${port}`);
  }
  return [...refs];
}

/**
 * The placeholders of `value` (a text of `segment`, read as its prompt is)
 * that read a marked value: [{ name, ref, source }]. An executor's model or
 * effort takes none of them.
 */
export function untrustedPlaceholders(segment, marks, value) {
  if (!(marks instanceof Map) || !marks.size || typeof value !== 'string') return [];
  return placeholderNames(value)
    .map((name) => ({ name, ref: promptRef(segment, name) }))
    .filter(({ ref }) => ref && marks.has(ref))
    .map((read) => ({ ...read, source: marks.get(read.ref) }));
}

/**
 * Editor warnings (they block nothing): an agent or check step that reads a
 * marked value while its executor's tools are not `decision`.
 */
export function untrustedWarnings(model) {
  const out = [];
  const marks = untrustedMarks(model);
  if (!marks.size) return out;
  for (const [key, segment] of Object.entries(isMap(model?.segments) ? model.segments : {})) {
    if (!isMap(segment) || !PROMPT_TYPES.includes(segment.type)) continue;
    const reads = untrustedReads(segment, marks);
    if (!reads.length) continue;
    const tools = effectiveExecutor(model, key).tools;
    if (tools === 'decision') continue;
    const names = [...new Set(reads.map((read) => read.ref))].join(', ');
    out.push({
      code: UNTRUSTED_WARNING,
      message: `segment ${key}: it reads untrusted text (${names}) with executor tools ${JSON.stringify(tools)}; tools: decision keeps such a step to its decision`,
      path: ['segments', key],
    });
  }
  return out;
}
