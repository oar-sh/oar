'use strict';

// The run-time graph of a pipeline model, as the engine reads it
// (services/pipeline-engine.mjs). Pure functions over the model; the model
// itself was checked when it was saved (shared/pipeline-ports.mjs).
//
// - Wires: a segment's `inputs` entry that reads `<segment>.<port>` is a
//   wire from that segment. `inputs.<name>` and literals are no wires.
// - Routes: `on:` values, `when[].then`, `else` (the routing steps), and
//   `failure.then` (a failure's send-back target).
// - A route R -> T is backward when T is R itself, when R depends on T
//   through plain wires, or when T comes before R in the file and does not
//   depend on R; else it is forward. A forward target of a routing
//   segment runs only when a step of a router chose it ("route-gated").
//   `failure.then` is always backward.
// - The segments that depend on X (decision 29, E5): X and every segment
//   reachable from X through wires and forward routes. Backward routes are
//   no dependency: they lead back to what X depends on.

import { takesMissingInputs } from '../../shared/pipeline-local-segments.mjs';
import { readSegmentInput } from '../../shared/pipeline-ports.mjs';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The route targets a segment names, with where: [{ target, via: 'on'|'when'|'else'|'failure' }]. */
export function segmentRoutes(segment) {
  const out = [];
  if (!isMap(segment)) return out;
  if (isMap(segment.on)) for (const target of Object.values(segment.on)) if (typeof target === 'string') out.push({ target, via: 'on' });
  if (Array.isArray(segment.when)) for (const rule of segment.when) if (isMap(rule) && typeof rule.then === 'string') out.push({ target: rule.then, via: 'when' });
  if (typeof segment.else === 'string') out.push({ target: segment.else, via: 'else' });
  if (isMap(segment.failure) && typeof segment.failure.then === 'string' && segment.failure.then !== 'stop') out.push({ target: segment.failure.then, via: 'failure' });
  return out;
}

export function pipelineGraph(model) {
  const segments = isMap(model?.segments) ? Object.entries(model.segments).filter(([, segment]) => isMap(segment)) : [];
  const order = segments.map(([key]) => key);
  const index = new Map(order.map((key, at) => [key, at]));
  const byKey = new Map(segments);

  // Inputs per segment, read once: [{ name, raw, source, port }].
  const inputs = new Map();
  // Plain wires: source -> the segments it feeds.
  const feeds = new Map(order.map((key) => [key, new Set()]));
  const sources = new Map(order.map((key) => [key, new Set()]));
  for (const [key, segment] of segments) {
    const list = [];
    // A pick takes every input as optional: a skipped source leaves that candidate out, it does not skip the pick.
    const optional = takesMissingInputs(segment);
    for (const [name, raw] of Object.entries(isMap(segment.inputs) ? segment.inputs : {})) {
      const read = readSegmentInput(raw);
      list.push({ name, raw, source: read.source, port: optional ? { ...(read.port || {}), required: false } : read.port });
      if (read.source.kind === 'segment' && byKey.has(read.source.segment)) {
        feeds.get(read.source.segment).add(key);
        sources.get(key).add(read.source.segment);
      }
    }
    inputs.set(key, list);
  }

  const closure = (start, next) => {
    const seen = new Set();
    const stack = [start];
    while (stack.length) {
      const key = stack.pop();
      for (const to of next(key)) {
        if (!seen.has(to)) {
          seen.add(to);
          stack.push(to);
        }
      }
    }
    return seen;
  };
  const wireReachCache = new Map();
  /** The segments that read from `key` through plain wires, directly or not. */
  const wireReach = (key) => {
    if (!wireReachCache.has(key)) wireReachCache.set(key, closure(key, (at) => feeds.get(at) || []));
    return wireReachCache.get(key);
  };
  /** The segments `key` reads from through plain wires, directly or not. */
  const upstream = (key) => closure(key, (at) => sources.get(at) || []);

  function isBackward(router, target) {
    if (router === target) return true;
    if (wireReach(target).has(router)) return true;
    if (wireReach(router).has(target)) return false;
    return (index.get(target) ?? Infinity) < (index.get(router) ?? -1);
  }

  const routes = new Map(segments.map(([key, segment]) => [key, segmentRoutes(segment).filter((route) => byKey.has(route.target))
    .map((route) => ({ ...route, backward: route.via === 'failure' || isBackward(key, route.target) }))]));
  // Forward route targets -> the routers that may choose them.
  const routers = new Map();
  for (const [key, list] of routes) {
    for (const route of list) {
      if (route.backward) continue;
      if (!routers.has(route.target)) routers.set(route.target, new Set());
      routers.get(route.target).add(key);
    }
  }

  /**
   * X and every segment reachable from X through wires and forward routes
   * (E5, decision 29). `live(key)` names segments with a live step in the
   * scope: a route to one of them is a send-back and is not followed.
   * failure.then and routes to upstream segments are never followed.
   */
  function dependents(key, { live = () => false } = {}) {
    const set = closure(key, (at) => [
      ...(feeds.get(at) || []),
      ...(routes.get(at) || []).filter((route) => !route.backward && !live(route.target)).map((route) => route.target),
    ]);
    set.add(key);
    return set;
  }

  return {
    order,
    index,
    has: (key) => byKey.has(key),
    segment: (key) => byKey.get(key) || null,
    inputs: (key) => inputs.get(key) || [],
    sources: (key) => [...(sources.get(key) || [])],
    upstream,
    routes: (key) => routes.get(key) || [],
    /** The routers that gate `key` (it is their forward target); empty when it is not route-gated. */
    routersOf: (key) => [...(routers.get(key) || [])],
    isBackward,
    dependents,
  };
}
