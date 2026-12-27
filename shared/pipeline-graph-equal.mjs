'use strict';

// A pipeline's graph for the maintainer's fixes (docs/pipelines.md, the
// maintainer): segment keys and types in file order, ports, wires, routes
// (on, each when rule's if and then, else, failure.then), the fanout/join pairing and the
// fanout's item limit, `pipeline:` targets, and each executor's tools, kind,
// relay and session id. A save that keeps the graph moves the run of a case
// to the new revision; one that changes it applies to new runs only.
//
// And the keys a maintainer's save may not change: the pipeline header's
// triggers, run, limits, project, maintainer and mirror, and an executor's
// relay, tools, kind and session (the pipeline default and each segment's;
// a new segment's keys count as changes).

import { EXECUTOR_SEGMENT_TYPES, effectiveExecutor } from './pipeline-properties.mjs';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const MAINTAINER_REFUSED_HEADER_KEYS = Object.freeze(['triggers', 'run', 'limits', 'project', 'maintainer', 'mirror']);
export const MAINTAINER_REFUSED_EXECUTOR_KEYS = Object.freeze(['relay', 'tools', 'kind', 'session']);

/** JSON with sorted map keys: equal values give equal strings. */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (isMap(value)) return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return value === undefined ? 'null' : JSON.stringify(value);
}

function segmentGraph(model, key, segment) {
  const routes = {
    on: isMap(segment.on) ? segment.on : null,
    when: Array.isArray(segment.when) ? segment.when.map((rule) => (isMap(rule) ? { if: rule.if ?? null, then: rule.then ?? null } : null)) : null,
    else: segment.else ?? null,
    failure: isMap(segment.failure) ? segment.failure.then ?? null : null,
  };
  const exec = EXECUTOR_SEGMENT_TYPES.includes(segment.type) ? effectiveExecutor(model, key) : null;
  return {
    key,
    type: segment.type ?? null,
    inputs: segment.inputs ?? null,
    outputs: segment.outputs ?? null,
    routes,
    fanout: segment.fanout ?? null,
    max_items: segment.max_items ?? null,
    pipeline: segment.type === 'pipeline' ? { pipeline: segment.pipeline ?? null, relay: segment.relay ?? null } : null,
    executor: exec ? Object.fromEntries(MAINTAINER_REFUSED_EXECUTOR_KEYS.map((name) => [name, name === 'session' && exec.kind !== 'permanent' ? null : exec[name] ?? null])) : null,
  };
}

/** The graph of a model, as plain data in a fixed order. */
export function pipelineGraphOf(model) {
  const segments = isMap(model?.segments) ? Object.entries(model.segments).filter(([, segment]) => isMap(segment)) : [];
  return {
    inputs: model?.inputs ?? null,
    outputs: model?.outputs ?? null,
    segments: segments.map(([key, segment]) => segmentGraph(model, key, segment)),
  };
}

/** The first place where the graphs of two models differ ('' when they are equal): `inputs`, `segments` or `segments.<key>.<part>`. */
export function pipelineGraphDifference(before, after) {
  const a = pipelineGraphOf(before);
  const b = pipelineGraphOf(after);
  for (const part of ['inputs', 'outputs']) if (stable(a[part]) !== stable(b[part])) return part;
  if (stable(a.segments.map((one) => one.key)) !== stable(b.segments.map((one) => one.key))) return 'segments';
  for (let at = 0; at < a.segments.length; at += 1) {
    for (const part of Object.keys(a.segments[at])) {
      if (stable(a.segments[at][part]) !== stable(b.segments[at][part])) return `segments.${a.segments[at].key}.${part}`;
    }
  }
  return '';
}

export const pipelineGraphEqual = (before, after) => pipelineGraphDifference(before, after) === '';

/** The keys a maintainer's save changes that stay the owner's: [] when it may save. */
export function maintainerRefusedKeys(before, after) {
  const out = [];
  const old = isMap(before) ? before : {};
  const next = isMap(after) ? after : {};
  for (const key of MAINTAINER_REFUSED_HEADER_KEYS) if (stable(old[key]) !== stable(next[key])) out.push(key);
  const executorKeys = (from, to, prefix) => {
    for (const key of MAINTAINER_REFUSED_EXECUTOR_KEYS) {
      if (stable(isMap(from) ? from[key] : undefined) !== stable(isMap(to) ? to[key] : undefined)) out.push(`${prefix}executor.${key}`);
    }
  };
  executorKeys(old.executor, next.executor, '');
  const oldSegments = isMap(old.segments) ? old.segments : {};
  for (const [key, segment] of Object.entries(isMap(next.segments) ? next.segments : {})) {
    const was = Object.hasOwn(oldSegments, key) && isMap(oldSegments[key]) ? oldSegments[key] : null;
    executorKeys(was?.executor, isMap(segment) ? segment.executor : null, `segments.${key}.`);
  }
  return out;
}
