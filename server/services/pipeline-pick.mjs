'use strict';

/**
 * The `pick` segment's handler (the rule is pickCandidate in
 * shared/pipeline-local-segments.mjs). Its inputs are the candidates; the
 * engine hands them as they stand, every one optional (pipeline-graph.mjs),
 * so a candidate whose source was skipped is simply absent here. The handler
 * tells "skipped" from "missing" by the source step's state, runs the rule
 * (a `matches` in `where` time-boxed as in a branch) and completes; nothing
 * passing is `chosen: none`, a step that succeeds.
 */

import { parseRelayCondition } from '../../shared/pipeline-conditions.mjs';
import { pickCandidate } from '../../shared/pipeline-local-segments.mjs';
import { readSegmentInput } from '../../shared/pipeline-ports.mjs';
import { relayRead } from './pipeline-relay-offline.mjs';
import { regexTestWithin } from './pipeline-segments.mjs';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The inputs of the step whose source segment's current step was skipped:
 * the newest step of that segment that is not superseded, of the step's own
 * fan-out item or outside every item. `steps` is readRun's list.
 */
export function skippedSources(segment, steps, step) {
  const inputs = isMap(segment?.inputs) ? segment.inputs : {};
  const rows = Array.isArray(steps) ? steps : [];
  const out = [];
  for (const [name, raw] of Object.entries(inputs)) {
    const { source } = readSegmentInput(raw);
    if (source.kind !== 'segment') continue;
    const own = rows.filter((row) => row && row.segment === source.segment && !row.superseded && (row.itemKey || '') === (step?.itemKey || ''));
    const outer = rows.filter((row) => row && row.segment === source.segment && !row.superseded && !row.itemKey);
    const current = (own.length ? own : outer).at(-1);
    if (current?.state === 'skipped') out.push(name);
  }
  return out;
}

/**
 * @param {{ steps?: Function, relayStates?: object }} deps  steps(ctx) => the run's steps (readRun's list);
 *   relayStates (pipeline-relay-offline.mjs createRelayStates) answers a `where: relay <name> online|offline`
 */
export function createPickHandler({ steps = () => [], relayStates = null } = {}) {
  // `where: relay <name> online|offline` (a branch's form): the relay's state is read once,
  // kept in the step (`relays`, as a branch keeps it) and holds for every candidate or none.
  function begin(ctx) {
    const found = relayStates ? parseRelayCondition(ctx.segment?.where) : null;
    if (!found) return start(ctx);
    return relayStates.statesOf([found.relay]).then((states) => {
      ctx.setState({ relays: [...states.values()].map(relayRead) });
      start(ctx, (name) => states.get(String(name).toLowerCase())?.online === true);
    });
  }

  function start(ctx, relayOnline = undefined) {
    const segment = ctx.segment || {};
    let rows = [];
    try {
      rows = steps(ctx) || [];
    } catch {
      rows = [];
    }
    const picked = pickCandidate({
      names: Object.keys(isMap(segment.inputs) ? segment.inputs : {}),
      candidates: isMap(ctx.inputs) ? ctx.inputs : {},
      skipped: skippedSources(segment, rows, ctx.step),
      where: segment.where,
      orderBy: segment.order_by,
      prefer: segment.prefer,
      match: regexTestWithin,
      relayOnline,
    });
    ctx.complete(picked);
  }
  return Object.freeze({
    start: begin,
    restore(ctx) {
      if (ctx.step?.state === 'running') return begin(ctx);
      return undefined;
    },
    cancel() {},
  });
}
