'use strict';

// Fan-out and join (plan S13): which segments form a fanout's body, the
// item keys of its scopes, and the model checks of S13.3. Pure functions
// over a pipeline model; shared by the model check (pipeline-ports.mjs),
// the engine (server/services/pipeline-engine.mjs) and the editor.
//
// - A `fanout` segment takes one list input `items` and runs its body once
//   per item, in the scope `<fanout>#<index>`.
// - Its body is every segment that reads `<fanout>.item` or `<fanout>.index`,
//   directly or through other body segments, up to its join. Routes do not
//   add to a body: a route target in a body must be wired into it.
// - A `join` segment names its fanout (`fanout: <key>`); each of its inputs
//   reads a body port and gives a list of that port's values in item order.
//
// This file imports nothing: the caller hands in how to read an input
// (pipeline-ports.mjs:readSegmentInput), so the model check can use it
// without an import cycle.

export const FANOUT_TYPE = 'fanout';
export const JOIN_TYPE = 'join';
export const FANOUT_ITEMS_INPUT = 'items';
/** The fanout's per-item ports, read only inside an item scope (E4). */
export const FANOUT_ITEM_PORTS = Object.freeze(['item', 'index']);

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The item key of item `index` of fanout `fanout`, inside `parent` ('' at the top). */
export function itemKeyOf(fanout, index, parent = '') {
  const own = `${fanout}#${index}`;
  return parent ? `${parent}/${own}` : own;
}

/** The innermost fanout and index of an item key: { fanout, index } or null for ''. */
export function readItemKey(itemKey) {
  const text = typeof itemKey === 'string' ? itemKey : '';
  if (!text) return null;
  const last = text.slice(text.lastIndexOf('/') + 1);
  const cut = last.lastIndexOf('#');
  if (cut <= 0) return null;
  const index = Number(last.slice(cut + 1));
  return Number.isInteger(index) && index >= 0 ? { fanout: last.slice(0, cut), index } : null;
}

/** Orders item keys by their item index (numbers, not text: #2 before #10). */
export function compareItemKeys(a, b) {
  if (a === b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const left = readItemKey(a);
  const right = readItemKey(b);
  if (left && right && left.fanout === right.fanout) return left.index - right.index;
  return a < b ? -1 : 1;
}

/**
 * The fanouts of a model with their bodies and joins:
 * { fanouts: Map<key, { key, body: Set, joins: [key] }>, bodyOf: Map<segment, [fanout]>, joinOf: Map<join, fanout|null> }.
 * `readInput(raw)` answers { source: { kind, segment?, port? } }.
 */
export function fanoutPlan(model, readInput) {
  const segments = isMap(model?.segments) ? Object.entries(model.segments).filter(([, segment]) => isMap(segment)) : [];
  const types = new Map(segments.map(([key, segment]) => [key, segment.type]));
  const sourcesOf = new Map();
  for (const [key, segment] of segments) {
    const list = [];
    for (const [name, raw] of Object.entries(isMap(segment.inputs) ? segment.inputs : {})) {
      const source = readInput(raw)?.source || { kind: 'none' };
      if (source.kind === 'segment') list.push({ name, segment: source.segment, port: source.port });
    }
    sourcesOf.set(key, list);
  }

  const fanouts = new Map();
  const bodyOf = new Map();
  const joinOf = new Map();
  for (const [key, type] of types) {
    if (type === JOIN_TYPE) {
      const named = model.segments[key].fanout;
      joinOf.set(key, typeof named === 'string' && types.get(named) === FANOUT_TYPE ? named : null);
    }
  }
  for (const [key, type] of types) {
    if (type !== FANOUT_TYPE) continue;
    const joins = [...joinOf].filter(([, fanout]) => fanout === key).map(([join]) => join);
    const body = new Set();
    // Grow the body until nothing more reads from it: a join of this fanout ends it.
    for (let grew = true; grew;) {
      grew = false;
      for (const [segment, sources] of sourcesOf) {
        // A join is never in a body: its own fanout's join closes the body, another's is a wrong wire.
        if (body.has(segment) || segment === key || joinOf.has(segment)) continue;
        const reads = sources.some((source) => (source.segment === key && FANOUT_ITEM_PORTS.includes(source.port)) || body.has(source.segment));
        if (reads) {
          body.add(segment);
          grew = true;
        }
      }
    }
    fanouts.set(key, { key, body, joins });
    for (const segment of body) {
      if (!bodyOf.has(segment)) bodyOf.set(segment, []);
      bodyOf.get(segment).push(key);
    }
  }
  return { fanouts, bodyOf, joinOf, sourcesOf, types };
}

/** The route targets a segment names: [{ target, via, path }]. */
function routesOf(segment) {
  const out = [];
  if (isMap(segment.on)) for (const [choice, target] of Object.entries(segment.on)) if (typeof target === 'string') out.push({ target, via: 'on', path: ['on', choice] });
  if (Array.isArray(segment.when)) {
    segment.when.forEach((rule, index) => {
      if (isMap(rule) && typeof rule.then === 'string') out.push({ target: rule.then, via: 'when', path: ['when', index, 'then'] });
    });
  }
  if (typeof segment.else === 'string') out.push({ target: segment.else, via: 'else', path: ['else'] });
  if (isMap(segment.failure) && typeof segment.failure.then === 'string' && segment.failure.then !== 'stop') {
    out.push({ target: segment.failure.then, via: 'failure', path: ['failure', 'then'] });
  }
  return out;
}

/**
 * The fan-out problems of a model (S13.3), refused on `active` like wiring
 * problems: [{ code, message, path }]. `sourcePortOf(segmentKey, raw)` gives
 * the port an input reads (null when unknown), for the items list check.
 */
export function checkFanouts(model, { readInput, sourcePortOf = () => null } = {}) {
  const out = [];
  const add = (code, message, path) => out.push({ code, message, path });
  if (!isMap(model?.segments)) return out;
  const plan = fanoutPlan(model, readInput);
  const { fanouts, bodyOf, joinOf, sourcesOf, types } = plan;

  for (const [key, fanout] of fanouts) {
    const segment = model.segments[key];
    const at = ['segments', key];
    const inputs = isMap(segment.inputs) ? segment.inputs : {};
    for (const name of Object.keys(inputs)) {
      if (name !== FANOUT_ITEMS_INPUT) add('fanout_items_list', `segment ${key}: a fanout takes one input, ${FANOUT_ITEMS_INPUT}; ${name} is not one`, [...at, 'inputs', name]);
    }
    if (!Object.hasOwn(inputs, FANOUT_ITEMS_INPUT)) {
      add('fanout_items_list', `segment ${key}: a fanout needs the input ${FANOUT_ITEMS_INPUT}, a list`, at);
    } else {
      const port = sourcePortOf(key, inputs[FANOUT_ITEMS_INPUT]);
      if (port && port.type !== undefined && port.type !== 'list') {
        add('fanout_items_list', `segment ${key}: ${FANOUT_ITEMS_INPUT} must be a list, but it reads ${port.type}`, [...at, 'inputs', FANOUT_ITEMS_INPUT]);
      }
    }
    if (fanout.joins.length !== 1) {
      add('fanout_join', fanout.joins.length
        ? `segment ${key}: a fanout has exactly one join, but ${fanout.joins.join(', ')} name it`
        : `segment ${key}: no join names this fanout (a join segment with fanout: ${key})`, at);
    }
    for (const member of fanout.body) {
      if (types.get(member) === FANOUT_TYPE) add('fanout_nested', `segment ${member}: a fanout inside the body of fanout ${key} (one level of fan-out in 0.9.45)`, ['segments', member]);
    }
  }

  for (const [segment, list] of bodyOf) {
    if (list.length > 1) add('fanout_nested', `segment ${segment}: it is in the bodies of ${list.join(' and ')}; a segment belongs to one fanout`, ['segments', segment]);
  }

  for (const [key, fanout] of joinOf) {
    const segment = model.segments[key];
    const at = ['segments', key];
    if (!fanout) {
      add('fanout_join', `segment ${key}: fanout must name a fanout segment`, [...at, 'fanout']);
      continue;
    }
    const body = fanouts.get(fanout).body;
    const inputs = isMap(segment.inputs) ? segment.inputs : {};
    for (const [name, raw] of Object.entries(inputs)) {
      const source = readInput(raw)?.source || { kind: 'none' };
      if (source.kind !== 'segment' || !body.has(source.segment)) {
        add('join_input_not_body', `segment ${key}, input ${name}: a join input reads a port of a segment in the body of ${fanout}`, [...at, 'inputs', name]);
      }
    }
  }

  // Body ports leave a body only through its join; a body never reads its own join.
  for (const [key, sources] of sourcesOf) {
    const own = bodyOf.get(key) || [];
    for (const source of sources) {
      const from = bodyOf.get(source.segment) || [];
      const at = ['segments', key, 'inputs', source.name];
      for (const fanout of from) {
        if (own.includes(fanout) || joinOf.get(key) === fanout) continue;
        add('wire_out_of_fanout', `segment ${key}, input ${source.name}: ${source.segment}.${source.port} is in the body of ${fanout}; outside the body read it through the join`, at);
      }
      for (const fanout of own) {
        if (joinOf.get(source.segment) === fanout) add('wire_out_of_fanout', `segment ${key}, input ${source.name}: a segment in the body of ${fanout} cannot read its join ${source.segment}`, at);
      }
    }
  }

  // Routes stay inside one body, and none comes in from outside.
  for (const [key, segment] of Object.entries(model.segments)) {
    if (!isMap(segment)) continue;
    const own = bodyOf.get(key) || [];
    for (const route of routesOf(segment)) {
      if (!types.has(route.target)) continue;
      const target = bodyOf.get(route.target) || [];
      const at = ['segments', key, ...route.path];
      if (own.length && !own.some((fanout) => target.includes(fanout))) {
        add('route_into_fanout', `segment ${key}: a route from the body of ${own.join(', ')} goes to ${route.target}, which is not in that body`, at);
      } else if (!own.length && target.length) {
        add('route_into_fanout', `segment ${key}: a route goes into the body of ${target.join(', ')} (to ${route.target}); a body is entered only through its fanout`, at);
      }
    }
  }
  return out;
}

/**
 * The fan-out warnings the editor shows (S13.1, S13.2, S13.6): they never
 * block a save or `active`, as the model check has no warning channel of
 * its own yet (S13.10 shows them). [{ code, message, path }]:
 * - fanout_parallel_over_steps: max_parallel above run.max_steps (items
 *   then wait for step slots, not for max_parallel);
 * - join_reads_route_target: a join input reads a segment a route may skip
 *   (those items go into `skipped`);
 * - fanout_gate_cards: a gate in the body while max_items is above
 *   max_parallel (at most max_parallel gate cards show at once).
 */
export function fanoutWarnings(model, readInput, defaults = { maxSteps: 4, maxParallel: 4, maxItems: 100 }) {
  const out = [];
  if (!isMap(model?.segments)) return out;
  const { fanouts, joinOf } = fanoutPlan(model, readInput);
  const whole = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback);
  const maxSteps = whole(model.run?.max_steps, defaults.maxSteps);
  const targets = new Set();
  for (const segment of Object.values(model.segments)) {
    if (!isMap(segment)) continue;
    for (const route of routesOf(segment)) if (route.via !== 'failure') targets.add(route.target);
  }
  for (const [key, { body }] of fanouts) {
    const segment = model.segments[key];
    const maxParallel = whole(segment.max_parallel, defaults.maxParallel);
    const maxItems = whole(segment.max_items, defaults.maxItems);
    if (maxParallel > maxSteps) {
      out.push({ code: 'fanout_parallel_over_steps', message: `segment ${key}: max_parallel ${maxParallel} is above run.max_steps ${maxSteps}; at most ${maxSteps} steps run at once`, path: ['segments', key, 'max_parallel'] });
    }
    const gates = [...body].filter((member) => model.segments[member]?.type === 'owner_gate');
    if (gates.length && maxItems > maxParallel) {
      out.push({ code: 'fanout_gate_cards', message: `segment ${key}: the body has the gate ${gates.join(', ')}; with up to ${maxItems} items, at most ${maxParallel} gate cards show at once`, path: ['segments', key] });
    }
  }
  for (const [join, fanout] of joinOf) {
    if (!fanout) continue;
    for (const [name, raw] of Object.entries(isMap(model.segments[join].inputs) ? model.segments[join].inputs : {})) {
      const source = readInput(raw)?.source;
      if (source?.kind === 'segment' && targets.has(source.segment)) {
        out.push({ code: 'join_reads_route_target', message: `segment ${join}, input ${name}: ${source.segment} is a route target; items where it is skipped go into skipped`, path: ['segments', join, 'inputs', name] });
      }
    }
  }
  return out;
}
