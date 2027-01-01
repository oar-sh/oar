// The pipeline editor's model operations: plain functions over a pipeline's
// model (the parsed file, shared/pipeline-format.mjs), DOM-free. The canvas,
// the properties panel and the text view all change the model through
// these; every one answers a new model and leaves the one it was given as
// it was. The server writes the model back as the file text over the text
// it came from (POST /api/pipelines/check), so lines the editor did not
// change keep their form and comments.
//
// Wires are written on the receiving segment, as the file does:
// `inputs: { <port>: <segment>.<port> | inputs.<name> }` (short form) or
// `{ from: ..., type: ..., ... }` (long form). Routes (`on:`, `when:`,
// `else`, `failure.then`) are not wires; the canvas draws them dashed.
//
// Positions live in the header's `layout: { <segment>: [x, y] }` so the
// text stays the single source.
//
// Mirrors portTypesMatch and listItemPort of shared/pipeline-ports.mjs,
// SEGMENT_KEY_RE / RESERVED_SEGMENT_KEYS of shared/pipeline-format.mjs and
// the bodies of fanoutPlan (shared/pipeline-fanout.mjs) in fanoutFrames,
// which the browser cannot import (pipeline-model-edit.test.mjs compares).

import { LAYOUT_ASPECT, LAYOUT_GAPS, NODE_GEOMETRY, layeredLayout } from './pipeline-layout.mjs';
import { placeCards } from './pipeline-place.mjs';
import { t } from './i18n-core.mjs';

export const SEGMENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const RESERVED_SEGMENT_KEYS = Object.freeze(['inputs', 'run', 'secret', 'controls']);
export const PORT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const REFERENCE_RE = /^([A-Za-z0-9][A-Za-z0-9_-]*)\.([A-Za-z_][A-Za-z0-9_-]*)$/;
const CONTROL_REFERENCE_RE = /^controls\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;

/** The pseudo segment of the pipeline's own inputs on the canvas. */
export const INPUTS_NODE = 'inputs';

// Grid of a segment placed among placed ones, in canvas units.
export const LAYOUT_GRID = Object.freeze({ x: 40, y: 40, columnWidth: 260, rowHeight: 150 });

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function segmentsOf(model) {
  return isMap(model?.segments) ? model.segments : {};
}

// ─── Ports ───────────────────────────────────────────────────────────────────

function portConstraints(port) {
  const out = isMap(port?.constraints) ? { ...port.constraints } : {};
  for (const key of ['schema', 'items']) {
    if (port?.[key] !== undefined && out[key] === undefined) out[key] = port[key];
  }
  return out;
}

/** The port of a list's items ({ type, ... }), or null when the list names none. */
export function listItemPort(port) {
  const { items } = portConstraints(port);
  if (typeof items === 'string') return { type: items };
  return isMap(items) ? items : null;
}

/** A port's type as text: `text`, `list<image>`, `list<?>`; '' when it has none. */
export function portTypeText(port) {
  if (!port?.type) return '';
  if (port.type !== 'list') return String(port.type);
  const item = listItemPort(port);
  return `list<${item ? portTypeText(item) || '?' : '?'}>`;
}

/** Whether a value of port `from` may go into port `to`: the same type; lists by their items. */
export function portTypesMatch(from, to) {
  if (from?.type !== to?.type) return false;
  if (from.type !== 'list') return true;
  const a = listItemPort(from);
  const b = listItemPort(to);
  return !a || !b || portTypesMatch(a, b);
}

/** An entry of a segment's `inputs`, read: { source, port } (see shared readSegmentInput). */
export function readInput(raw) {
  const reference = (text) => {
    const control = CONTROL_REFERENCE_RE.exec(text);
    if (control) return { kind: 'control', name: control[1] };
    const match = REFERENCE_RE.exec(text);
    if (!match) return null;
    return match[1] === 'inputs' ? { kind: 'input', name: match[2] } : { kind: 'segment', segment: match[1], port: match[2] };
  };
  if (!isMap(raw)) {
    const source = typeof raw === 'string' ? reference(raw) : null;
    return { source: source || { kind: 'literal', value: raw }, port: null };
  }
  const { from, value, ...port } = raw;
  let source = { kind: 'none' };
  if (from !== undefined) source = (typeof from === 'string' && reference(from)) || { kind: 'none' };
  else if (value !== undefined) source = { kind: 'literal', value };
  return { source, port };
}

/** The pipeline's input ports (the `inputs:` list), as the inputs node's outputs. */
export function pipelineInputPorts(model) {
  return (Array.isArray(model?.inputs) ? model.inputs : []).filter((port) => isMap(port) && typeof port.name === 'string');
}

/** A segment's output ports: the ones its type always has (`implicitOutputs` of the schema), then the declared ones. */
export function segmentOutputPorts(segment, schema) {
  const declared = Array.isArray(segment?.outputs) ? segment.outputs.filter((port) => isMap(port) && typeof port.name === 'string') : [];
  const fixed = (schema?.implicitOutputs?.[segment?.type] || []).map((port) => ({ ...port, fixed: true }));
  return [...fixed, ...declared];
}

/** A segment's input ports: one per `inputs` entry, with its type when the long form names one. */
export function segmentInputPorts(segment) {
  return Object.entries(isMap(segment?.inputs) ? segment.inputs : {}).map(([name, raw]) => {
    const { source, port } = readInput(raw);
    return { name, ...(port || {}), source };
  });
}

/** The output port `port` of node `node` (a segment's key, or INPUTS_NODE), or null. */
export function outputPortOf(model, schema, node, port) {
  const list = node === INPUTS_NODE ? pipelineInputPorts(model) : segmentOutputPorts(segmentsOf(model)[node], schema);
  return list.find((entry) => entry.name === port) || null;
}

// ─── Edges ───────────────────────────────────────────────────────────────────

/**
 * Every edge the canvas draws: plain wires { kind: 'wire', from: { node,
 * port }, to: { node, port } } and routes { kind: 'route', from, to, label }
 * (`on:` choices, `when` rules, `else`, `failure.then`). An edge to a
 * segment that is not there is left out (the problems list names it).
 */
export function edgesOf(model) {
  const segments = segmentsOf(model);
  const has = (key) => Object.hasOwn(segments, key) && isMap(segments[key]);
  const out = [];
  for (const [key, segment] of Object.entries(segments)) {
    if (!isMap(segment)) continue;
    for (const input of segmentInputPorts(segment)) {
      const { source } = input;
      if (source.kind === 'input') out.push({ kind: 'wire', from: { node: INPUTS_NODE, port: source.name }, to: { node: key, port: input.name } });
      else if (source.kind === 'segment' && has(source.segment)) out.push({ kind: 'wire', from: { node: source.segment, port: source.port }, to: { node: key, port: input.name } });
    }
    const route = (target, label) => {
      if (typeof target === 'string' && has(target)) out.push({ kind: 'route', from: { node: key }, to: { node: target }, label });
    };
    if (isMap(segment.on)) for (const [choice, target] of Object.entries(segment.on)) route(target, choice);
    if (Array.isArray(segment.when)) segment.when.forEach((rule, index) => route(rule?.then, isMap(rule) && typeof rule.if === 'string' ? rule.if : t('pipelineEditor.route.when', 'when {n}', { n: index + 1 })));
    route(segment.else, 'else');
    if (isMap(segment.failure)) route(segment.failure.then, t('pipelineEditor.route.onFailure', 'on failure'));
  }
  return out;
}

/**
 * The fan-outs the canvas frames: [{ fanout, body: [segment], join }]
 * in file order. The body is every segment that reads `<fanout>.item` or
 * `<fanout>.index`, directly or through other body segments; a join is never
 * in it. `join` is the first join naming the fanout, or null.
 */
export function fanoutFrames(model) {
  const segments = Object.entries(segmentsOf(model)).filter(([, segment]) => isMap(segment));
  const sourcesOf = new Map(segments.map(([key, segment]) => [key, segmentInputPorts(segment)
    .filter((input) => input.source.kind === 'segment').map((input) => input.source)]));
  const isJoin = (key) => segmentsOf(model)[key]?.type === 'join';
  const out = [];
  for (const [fanout, segment] of segments) {
    if (segment.type !== 'fanout') continue;
    const body = new Set();
    for (let grew = true; grew;) {
      grew = false;
      for (const [key, sources] of sourcesOf) {
        if (body.has(key) || key === fanout || isJoin(key)) continue;
        if (sources.some((source) => (source.segment === fanout && ['item', 'index'].includes(source.port)) || body.has(source.segment))) {
          body.add(key);
          grew = true;
        }
      }
    }
    const join = segments.find(([key, entry]) => entry.type === 'join' && entry.fanout === fanout)?.[0] || null;
    out.push({ fanout, body: segments.map(([key]) => key).filter((key) => body.has(key)), join });
  }
  return out;
}

// ─── Checking a wire before it is made ───────────────────────────────────────

/**
 * Whether a wire from output `from` ({ node, port }) to input `to` ({ node,
 * port? }) may be made: { ok, reason, port, name }. `name` is the input it
 * goes into (`to.port`, else a free name after the source port); `port` the
 * source port. Refused: a missing port, a segment wired to itself, a type
 * that does not fit, a plain-wire cycle.
 */
export function checkWire(model, schema, from, to) {
  const segments = segmentsOf(model);
  const refuse = (reason) => ({ ok: false, reason });
  if (!to?.node || to.node === INPUTS_NODE || !isMap(segments[to.node])) return refuse(t('pipelineEditor.wire.intoSegment', 'Wires go into a segment.'));
  if (from?.node !== INPUTS_NODE && !isMap(segments[from?.node])) return refuse(t('pipelineEditor.wire.noSource', 'The wire has no source.'));
  if (from.node === to.node) return refuse(t('pipelineEditor.wire.selfFeed', 'A segment cannot feed itself.'));
  const port = outputPortOf(model, schema, from.node, from.port);
  if (!port) return refuse(from.node === INPUTS_NODE
      ? t('pipelineEditor.wire.noPipelineOutput', 'The pipeline has no output {port}.', { port: from.port })
      : t('pipelineEditor.wire.noSegmentOutput', 'Segment {segment} has no output {port}.', { segment: from.node, port: from.port }));
  const target = segments[to.node];
  let name = to.port || '';
  if (name) {
    const raw = isMap(target.inputs) ? target.inputs[name] : undefined;
    const { port: declared } = raw === undefined ? { port: null } : readInput(raw);
    if (declared?.type && port.type && !portTypesMatch(port, declared)) {
      return refuse(t('pipelineEditor.wire.typeMismatch', 'Input {input} of {segment} takes {wants}, but {source} gives {gives}.', {
        input: name,
        segment: to.node,
        wants: portTypeText(declared),
        source: from.node === INPUTS_NODE ? `inputs.${from.port}` : `${from.node}.${from.port}`,
        gives: portTypeText(port),
      }));
    }
  } else {
    name = freeName(Object.keys(isMap(target.inputs) ? target.inputs : {}), from.port);
  }
  if (from.node !== INPUTS_NODE && reaches(model, to.node, from.node)) {
    return refuse(t('pipelineEditor.wire.cycle', 'That wire would close a cycle ({target} already feeds {source}); a run goes back only through a route.', { target: to.node, source: from.node }));
  }
  return { ok: true, port, name };
}

// Does `start` reach `goal` through plain wires?
function reaches(model, start, goal) {
  const next = new Map();
  for (const edge of edgesOf(model)) {
    if (edge.kind !== 'wire' || edge.from.node === INPUTS_NODE) continue;
    if (!next.has(edge.from.node)) next.set(edge.from.node, []);
    next.get(edge.from.node).push(edge.to.node);
  }
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const key = stack.pop();
    if (key === goal) return true;
    if (seen.has(key)) continue;
    seen.add(key);
    stack.push(...(next.get(key) || []));
  }
  return false;
}

function freeName(taken, wanted) {
  const base = PORT_NAME_RE.test(wanted) ? wanted : 'in';
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    if (!taken.includes(`${base}${n}`)) return `${base}${n}`;
  }
}

// ─── Changes ─────────────────────────────────────────────────────────────────

/** Makes the wire checkWire allowed; a refused one throws with its reason. */
export function connectWire(model, schema, from, to) {
  const check = checkWire(model, schema, from, to);
  if (!check.ok) throw new Error(check.reason);
  const next = clone(model);
  const segment = next.segments[to.node];
  const reference = `${from.node === INPUTS_NODE ? 'inputs' : from.node}.${from.port}`;
  const inputs = isMap(segment.inputs) ? segment.inputs : {};
  const raw = inputs[check.name];
  // The long form keeps its port facts; only `from` changes.
  if (isMap(raw)) {
    const { value: _dropped, ...rest } = raw;
    inputs[check.name] = { ...rest, from: reference };
  } else {
    inputs[check.name] = reference;
  }
  segment.inputs = inputs;
  return next;
}

// In place: the wire into `port` off; a long form that names its type keeps the port.
function dropInput(segment, port) {
  if (!isMap(segment) || !isMap(segment.inputs) || !Object.hasOwn(segment.inputs, port)) return;
  const raw = segment.inputs[port];
  if (isMap(raw) && raw.type !== undefined) {
    const { from: _dropped, ...rest } = raw;
    segment.inputs[port] = rest;
  } else {
    delete segment.inputs[port];
    if (!Object.keys(segment.inputs).length) delete segment.inputs;
  }
}

/** Takes the wire into input `port` of `node` off; the long form keeps its port, without `from`. */
export function disconnectWire(model, node, port) {
  const next = clone(model);
  dropInput(segmentsOf(next)[node], port);
  return next;
}

/** A free segment key for a new segment of `type`: `<type>`, then `<type>-2`, ... */
export function newSegmentKey(model, type) {
  const taken = new Set(Object.keys(segmentsOf(model)));
  const base = String(type || 'segment').replace(/_/g, '-');
  if (!taken.has(base) && !RESERVED_SEGMENT_KEYS.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  }
}

/**
 * The properties a new segment of `type` starts with: its type, and the
 * required ones the type has (from the schema), so it reads at once. A
 * control property takes the first control `model` declares, if any.
 */
export function newSegment(type, schema, model = null) {
  const segment = { type };
  const own = schema?.segmentTypeProperties?.[type]?.properties || {};
  for (const [key, spec] of Object.entries(own)) {
    if (!spec?.required) continue;
    if (spec.kind === 'argv') segment[key] = ['command'];
    else if (spec.kind === 'list') segment[key] = spec.items?.kind === 'text' ? ['ok'] : [];
    else if (spec.kind === 'text') segment[key] = spec.placeholders ? 'https://example.com' : 'value';
    else if (spec.kind === 'control' && isMap(model?.controls) && Object.keys(model.controls).length) segment[key] = Object.keys(model.controls)[0];
  }
  return segment;
}

/** Adds a segment of `type` at `at` ([x, y]): { model, key }. */
export function addSegment(model, schema, type, at = null) {
  const next = clone(model) || {};
  const key = newSegmentKey(next, type);
  next.segments = { ...segmentsOf(next), [key]: newSegment(type, schema, next) };
  const position = Array.isArray(at) ? at.map((n) => Math.round(Number(n) || 0)) : nextFreeSpot(next);
  next.layout = { ...(isMap(next.layout) ? next.layout : {}), [key]: position };
  return { model: next, key };
}

function nextFreeSpot(model) {
  const used = Object.values(isMap(model.layout) ? model.layout : {}).filter(Array.isArray);
  const right = used.reduce((max, [x]) => Math.max(max, Number(x) || 0), -LAYOUT_GRID.columnWidth + LAYOUT_GRID.x);
  return [right + LAYOUT_GRID.columnWidth, LAYOUT_GRID.y];
}

// Every place a segment key is named: wires, routes, the checker's other segment.
function eachReference(model, visit) {
  for (const [key, segment] of Object.entries(segmentsOf(model))) {
    if (!isMap(segment)) continue;
    if (isMap(segment.inputs)) {
      for (const [name, raw] of Object.entries(segment.inputs)) {
        const { source } = readInput(raw);
        if (source.kind === 'segment') visit({ kind: 'wire', owner: key, input: name, target: source.segment, port: source.port });
      }
    }
    if (isMap(segment.on)) for (const choice of Object.keys(segment.on)) visit({ kind: 'on', owner: key, choice, target: segment.on[choice] });
    if (Array.isArray(segment.when)) segment.when.forEach((rule, index) => visit({ kind: 'when', owner: key, index, target: rule?.then }));
    if (segment.else !== undefined) visit({ kind: 'else', owner: key, target: segment.else });
    if (isMap(segment.failure) && segment.failure.then !== undefined) visit({ kind: 'failure', owner: key, target: segment.failure.then });
    if (segment.executor_must_differ_from !== undefined) visit({ kind: 'differ', owner: key, target: segment.executor_must_differ_from });
  }
}

/**
 * Removes segment `key`, its layout entry, the wires it feeds and the
 * routes to it. What was taken off is answered too, for the confirm text:
 * { model, wires, routes }.
 */
export function removeSegment(model, key) {
  const next = clone(model);
  const segments = segmentsOf(next);
  if (!Object.hasOwn(segments, key)) return { model: next, wires: 0, routes: 0 };
  let wires = 0;
  let routes = 0;
  const hits = [];
  eachReference(next, (ref) => { if (ref.target === key && ref.owner !== key) hits.push(ref); });
  delete segments[key];
  for (const ref of hits) {
    const owner = segments[ref.owner];
    if (ref.kind === 'wire') {
      dropInput(owner, ref.input);
      wires += 1;
      continue;
    }
    routes += 1;
    if (ref.kind === 'on') {
      delete owner.on[ref.choice];
      if (!Object.keys(owner.on).length) delete owner.on;
    } else if (ref.kind === 'when') {
      owner.when[ref.index] = null;
    } else if (ref.kind === 'else') {
      delete owner.else;
    } else if (ref.kind === 'failure') {
      delete owner.failure.then;
      if (!Object.keys(owner.failure).length) delete owner.failure;
    } else if (ref.kind === 'differ') {
      delete owner.executor_must_differ_from;
    }
  }
  for (const segment of Object.values(segments)) {
    if (isMap(segment) && Array.isArray(segment.when)) {
      segment.when = segment.when.filter((rule) => rule !== null);
      if (!segment.when.length) delete segment.when;
    }
  }
  // The header's finally: names it too; that reference goes with it.
  if (next.finally === key) {
    delete next.finally;
    routes += 1;
  }
  if (isMap(next.layout)) {
    delete next.layout[key];
    if (!Object.keys(next.layout).length) delete next.layout;
  }
  return { model: next, wires, routes };
}

/** Why `to` cannot be the new key of a segment ('' when it can). */
export function segmentKeyProblem(model, from, to) {
  const key = String(to ?? '');
  if (!SEGMENT_KEY_RE.test(key)) return t('pipelineEditor.key.shape', 'Letters, digits, - and _ only, at most 64, starting with a letter or digit.');
  if (RESERVED_SEGMENT_KEYS.includes(key)) return t('pipelineEditor.key.reserved', '{key} cannot name a segment (the placeholders use it).', { key });
  if (key !== from && Object.hasOwn(segmentsOf(model), key)) return t('pipelineEditor.key.segmentTaken', 'A segment is named {key} already.', { key });
  return '';
}

/** Why `to` cannot name control `from` (the header's controls:), or ''. Keys follow the segment-key rules. */
export function controlKeyProblem(model, from, to) {
  const key = String(to ?? '');
  if (!SEGMENT_KEY_RE.test(key)) return t('pipelineEditor.key.shape', 'Letters, digits, - and _ only, at most 64, starting with a letter or digit.');
  if (key !== from && isMap(model?.controls) && Object.hasOwn(model.controls, key)) return t('pipelineEditor.key.controlTaken', 'A control is named {key} already.', { key });
  return '';
}

/**
 * Renames control `from` to `to` where the file names it: its key under
 * controls: (its place kept), a wait_control's control and every wire from
 * controls.<from>. The relay starts the new key off.
 */
export function renameControl(model, from, to) {
  const problem = controlKeyProblem(model, from, to);
  if (problem) throw new Error(problem);
  const next = clone(model);
  if (from === to || !isMap(next.controls) || !Object.hasOwn(next.controls, from)) return next;
  next.controls = Object.fromEntries(Object.entries(next.controls).map(([key, control]) => [key === from ? to : key, control]));
  const old = `controls.${from}`;
  for (const segment of Object.values(segmentsOf(next))) {
    if (!isMap(segment)) continue;
    if (segment.control === from && segment.type === 'wait_control') segment.control = to;
    if (!isMap(segment.inputs)) continue;
    for (const [name, raw] of Object.entries(segment.inputs)) {
      if (raw === old) segment.inputs[name] = `controls.${to}`;
      else if (isMap(raw) && raw.from === old) segment.inputs[name] = { ...raw, from: `controls.${to}` };
    }
  }
  return next;
}

/**
 * Removes control `key` as removeSegment removes a segment: its entry under
 * controls:, every wire from controls.<key>, and the control of each
 * wait_control gate on it (then not set: the check names the gate). Answers
 * { model, wires, gates }.
 */
export function removeControl(model, key) {
  const next = clone(model);
  if (!isMap(next.controls) || !Object.hasOwn(next.controls, key)) return { model: next, wires: 0, gates: 0 };
  delete next.controls[key];
  if (!Object.keys(next.controls).length) delete next.controls;
  const old = `controls.${key}`;
  let wires = 0;
  let gates = 0;
  for (const segment of Object.values(segmentsOf(next))) {
    if (!isMap(segment)) continue;
    if (segment.type === 'wait_control' && segment.control === key) {
      delete segment.control;
      gates += 1;
    }
    if (!isMap(segment.inputs)) continue;
    for (const [name, raw] of Object.entries(segment.inputs)) {
      if (raw === old || (isMap(raw) && raw.from === old)) {
        dropInput(segment, name);
        wires += 1;
      }
    }
  }
  return { model: next, wires, gates };
}

/** Renames segment `from` to `to` with every wire, route and layout entry; the order of segments stays. */
export function renameSegment(model, from, to) {
  const problem = segmentKeyProblem(model, from, to);
  if (problem) throw new Error(problem);
  const next = clone(model);
  if (from === to || !Object.hasOwn(segmentsOf(next), from)) return next;
  next.segments = Object.fromEntries(Object.entries(next.segments).map(([key, segment]) => [key === from ? to : key, segment]));
  const refs = [];
  eachReference(next, (ref) => { if (ref.target === from) refs.push(ref); });
  for (const ref of refs) {
    const owner = next.segments[ref.owner];
    if (ref.kind === 'wire') {
      const raw = owner.inputs[ref.input];
      const reference = `${to}.${ref.port}`;
      owner.inputs[ref.input] = isMap(raw) ? { ...raw, from: reference } : reference;
    } else if (ref.kind === 'on') owner.on[ref.choice] = to;
    else if (ref.kind === 'when') owner.when[ref.index].then = to;
    else if (ref.kind === 'else') owner.else = to;
    else if (ref.kind === 'failure') owner.failure.then = to;
    else if (ref.kind === 'differ') owner.executor_must_differ_from = to;
  }
  if (next.finally === from) next.finally = to;
  if (isMap(next.layout) && Object.hasOwn(next.layout, from)) {
    next.layout = Object.fromEntries(Object.entries(next.layout).map(([key, at]) => [key === from ? to : key, at]));
  }
  return next;
}

/** Moves a node (a segment, or the inputs node) to [x, y] in `layout`. */
export function moveNode(model, node, at) {
  const next = clone(model);
  next.layout = { ...(isMap(next.layout) ? next.layout : {}), [node]: at.map((n) => Math.round(Number(n) || 0)) };
  return next;
}

/** Sets the value at `path` (keys into the model); `undefined` removes it, and maps left empty go too. */
export function setAt(model, path, value) {
  const next = clone(model) || {};
  if (!Array.isArray(path) || !path.length) return next;
  const parents = [next];
  let node = next;
  for (const key of path.slice(0, -1)) {
    if (!isMap(node[key]) && !Array.isArray(node[key])) {
      if (value === undefined) return next;
      node[key] = typeof key === 'number' ? [] : {};
    }
    node = node[key];
    parents.push(node);
  }
  const last = path[path.length - 1];
  if (value === undefined) {
    if (Array.isArray(node) && typeof last === 'number') node.splice(last, 1);
    else delete node[last];
    // Empty maps above it go, but never the model or a segment itself.
    for (let depth = path.length - 1; depth > 0; depth -= 1) {
      const holder = parents[depth];
      if (!isMap(holder) || Object.keys(holder).length) break;
      if (depth === 2 && path[0] === 'segments') break;
      const owner = parents[depth - 1];
      delete owner[path[depth - 1]];
    }
  } else {
    node[last] = clone(value);
  }
  return next;
}

/** The value at `path`, or undefined. */
export function getAt(model, path) {
  let node = model;
  for (const key of path || []) {
    if (node == null || typeof node !== 'object') return undefined;
    node = node[key];
  }
  return node;
}

/**
 * Whether the pipeline's or a segment's executor is one permanent session:
 * such a pipeline runs serially. Mirrors hasPermanentExecutor of
 * server/services/pipeline-engine.mjs, which the browser cannot import.
 */
export function hasPermanentExecutor(model) {
  if (model?.executor?.kind === 'permanent') return true;
  return Object.values(segmentsOf(model)).some((segment) => segment?.executor?.kind === 'permanent');
}

// ─── Layout ──────────────────────────────────────────────────────────────────

/** A node's ports as the canvas lists them: { inputs, outputs }. */
export function nodePorts(model, schema, node) {
  if (node === INPUTS_NODE) return { inputs: [], outputs: pipelineInputPorts(model) };
  const segment = segmentsOf(model)[node];
  return { inputs: segmentInputPorts(segment), outputs: segmentOutputPorts(segment, schema) };
}

/** A node's size: the head, then one row per port on the taller side. */
export function nodeSize(model, schema, node) {
  const { inputs, outputs } = nodePorts(model, schema, node);
  const rows = Math.max(inputs.length, outputs.length, 1);
  return { width: NODE_GEOMETRY.width, height: NODE_GEOMETRY.head + rows * NODE_GEOMETRY.row + NODE_GEOMETRY.pad };
}

/**
 * The lines the canvas draws, in file order: [{ id, edge, fromAt, toAt }],
 * `edge` as edgesOf gives it, fromAt and toAt [x, y] on its two cards. A wire
 * leaves its output port on the right and goes into its input port on the
 * left (one with a port the card does not list is not drawn); a route leaves
 * at the bottom and goes into the top, several of one card spread along it.
 */
export function drawnLines(model, schema = null) {
  const edges = edgesOf(model);
  const cards = new Map();
  const cardOf = (node) => {
    if (!cards.has(node)) {
      const { inputs, outputs } = nodePorts(model, schema, node);
      const rows = (ports) => new Map(ports.map((port, index) => [port.name, NODE_GEOMETRY.head + index * NODE_GEOMETRY.row + NODE_GEOMETRY.row / 2]));
      cards.set(node, { ...nodeSize(model, schema, node), inputs: rows(inputs), outputs: rows(outputs), leaving: [], arriving: [] });
    }
    return cards.get(node);
  };
  for (const edge of edges) {
    if (edge.kind !== 'route') continue;
    cardOf(edge.from.node).leaving.push(edge);
    cardOf(edge.to.node).arriving.push(edge);
  }
  const along = (card, list, edge) => {
    const step = Math.min(28, (card.width - 40) / Math.max(1, list.length - 1));
    return card.width / 2 + (list.indexOf(edge) - (list.length - 1) / 2) * step;
  };
  const out = [];
  let routes = 0;
  for (const edge of edges) {
    const [from, to] = [cardOf(edge.from.node), cardOf(edge.to.node)];
    if (edge.kind === 'wire') {
      const [y1, y2] = [from.outputs.get(edge.from.port), to.inputs.get(edge.to.port)];
      if (y1 === undefined || y2 === undefined) continue;
      out.push({ id: `w:${edge.from.node}.${edge.from.port}>${edge.to.node}.${edge.to.port}`, edge, fromAt: [from.width, y1], toAt: [0, y2] });
    } else {
      out.push({ id: `r:${routes++}`, edge, fromAt: [along(from, from.leaving, edge), from.height], toAt: [along(to, to.arriving, edge), 0] });
    }
  }
  return out;
}

/** What the layouts need of a model: its nodes in file order, its lines, its fan-outs' members and the cards' sizes. */
function layoutInput(model, schema) {
  const segments = Object.keys(segmentsOf(model)).filter((key) => isMap(segmentsOf(model)[key]));
  const nodes = [...(pipelineInputPorts(model).length ? [INPUTS_NODE] : []), ...segments];
  const sizes = new Map(nodes.map((node) => [node, nodeSize(model, schema, node)]));
  return {
    nodes,
    edges: drawnLines(model, schema)
      .filter(({ edge }) => sizes.has(edge.from.node))
      .map(({ edge, fromAt, toAt }) => ({ from: edge.from.node, to: edge.to.node, wire: edge.kind === 'wire', fromAt, toAt, label: edge.kind === 'route' ? edge.label : '' })),
    groups: fanoutFrames(model).map(({ fanout, body, join }) => [fanout, ...body, ...(join ? [join] : [])]),
    sizes,
  };
}

/**
 * Arrange: every node in columns (pipeline-layout.mjs layeredLayout), left to
 * right along the lines, close together; a long row wraps into bands (`aspect`,
 * null for one row). Answers a Map node → [x, y]. `seed` picks another order
 * in the columns; 0 is the plain one.
 */
export function arrangedPositions(model, schema = null, { seed = 0, input = layoutInput(model, schema), aspect = LAYOUT_ASPECT } = {}) {
  return layeredLayout({
    nodes: input.nodes,
    edges: input.edges.map(({ from, to, wire, fromAt, toAt }) => (wire ? { from, to, fromY: fromAt[1], toY: toAt[1] } : { from, to })),
    sizeOf: (node) => input.sizes.get(node),
    groups: input.groups,
    first: input.nodes[0] === INPUTS_NODE ? INPUTS_NODE : null,
    seed,
    aspect,
  });
}

/**
 * Arrange+: a position for every node, so that the lines between them can run
 * as plain curves with no card in the way (pipeline-place.mjs, from the plain
 * columns). Answers a Map node → [x, y]. `seed` picks another placement.
 */
export function clearPositions(model, schema = null, { seed = 0 } = {}) {
  const input = layoutInput(model, schema);
  return placeCards({ ...input, sizeOf: (node) => input.sizes.get(node), start: arrangedPositions(model, schema, { input, aspect: null }), seed });
}

/** The model with every node arranged anew: in columns, or with `clear` as Arrange+ places them. */
export function arrangeModel(model, schema = null, { seed = 0, clear = false } = {}) {
  const next = clone(model);
  const positions = (clear ? clearPositions : arrangedPositions)(model, schema, { seed });
  if (!positions.size) return next;
  next.layout = Object.fromEntries(positions);
  return next;
}

/**
 * Positions for every node: the ones in `layout`. With none at all (a new
 * or an imported text), all are arranged (arrangedPositions); a node
 * without one among nodes with one goes in its wire-depth column, in the
 * first free room from the top. Answers a Map node → [x, y]; `placed` says
 * whether any node had no position.
 */
export function layoutOf(model, schema = null) {
  const segments = Object.keys(segmentsOf(model)).filter((key) => isMap(segmentsOf(model)[key]));
  const given = isMap(model?.layout) ? model.layout : {};
  const valid = (at) => Array.isArray(at) && at.length === 2 && at.every((n) => typeof n === 'number' && Number.isFinite(n));
  const out = new Map();
  const nodes = [...(pipelineInputPorts(model).length ? [INPUTS_NODE] : []), ...segments];
  const missing = nodes.filter((node) => !valid(given[node]));
  for (const node of nodes) if (valid(given[node])) out.set(node, [...given[node]]);
  if (!missing.length) return { positions: out, placed: false };
  if (missing.length === nodes.length) return { positions: arrangedPositions(model, schema), placed: true };

  const depth = new Map();
  const incoming = new Map(segments.map((key) => [key, []]));
  for (const edge of edgesOf(model)) {
    if (edge.kind === 'wire' && edge.from.node !== INPUTS_NODE) incoming.get(edge.to.node)?.push(edge.from.node);
  }
  const depthOf = (key, trail = new Set()) => {
    if (depth.has(key)) return depth.get(key);
    if (trail.has(key)) return 1;
    trail.add(key);
    const parents = incoming.get(key) || [];
    const value = parents.length ? 1 + Math.max(...parents.map((parent) => depthOf(parent, trail))) : 1;
    depth.set(key, value);
    return value;
  };
  const taken = [...out].map(([node, at]) => ({ x: at[0], y: at[1], ...nodeSize(model, schema, node) }));
  const gap = LAYOUT_GAPS.row;
  for (const node of missing) {
    const column = node === INPUTS_NODE ? 0 : depthOf(node);
    const x = LAYOUT_GRID.x + column * LAYOUT_GRID.columnWidth;
    const size = nodeSize(model, schema, node);
    // Down from the top, past every box this one (with the gap) would touch.
    let y = LAYOUT_GRID.y;
    for (let moved = true; moved;) {
      moved = false;
      for (const box of taken) {
        if (x < box.x + box.width + gap && box.x < x + size.width + gap && y < box.y + box.height + gap && box.y < y + size.height + gap) {
          y = box.y + box.height + gap;
          moved = true;
        }
      }
    }
    out.set(node, [x, y]);
    taken.push({ x, y, ...size });
  }
  return { positions: out, placed: true };
}

/** Writes positions for every node without one (the auto layout of an imported text) into `layout`. */
export function withAutoLayout(model, schema = null) {
  const { positions, placed } = layoutOf(model, schema);
  if (!placed) return model;
  const next = clone(model);
  next.layout = Object.fromEntries(positions);
  return next;
}

// ─── Problems ────────────────────────────────────────────────────────────────

/**
 * Problems and errors by where they sit: segment key → list, and the rest
 * (the pipeline's) under ''. A problem's `path` names it (['segments', key,
 * ...]); errors without a path stay the pipeline's.
 */
export function problemsByNode(problems) {
  const out = new Map();
  for (const problem of Array.isArray(problems) ? problems : []) {
    const node = Array.isArray(problem?.path) && problem.path[0] === 'segments' && typeof problem.path[1] === 'string' ? problem.path[1] : '';
    if (!out.has(node)) out.set(node, []);
    out.get(node).push(problem);
  }
  return out;
}
