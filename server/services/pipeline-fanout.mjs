'use strict';

// Fan-out and join at run time: pure functions over a
// run's step rows that the engine (pipeline-engine.mjs) calls. The engine
// owns every write; nothing here touches a table.
//
// A fanout step that started keeps `{ count, dropped: [index] }` under
// `__fanout` in its handler_json. Item i runs in the scope `<fanout>#<i>`;
// its rows carry the fanout step's id as parent_step_id.

import { itemKeyOf } from '../../shared/pipeline-fanout.mjs';
import { skippedAfterFailure } from './pipeline-relay-offline.mjs';

const ACTIVE = Object.freeze(['ready', 'waiting', 'running', 'held']);
const STARTED = Object.freeze(['waiting', 'running', 'held', 'succeeded', 'failed', 'cancelled']);

function parseJson(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** The fanout state of a fanout step's row: { count, dropped: Set } or null before it started its items. */
export function fanoutState(step) {
  const state = parseJson(step?.handler_json, {})?.__fanout;
  if (!state || !Number.isInteger(state.count) || state.count < 0) return null;
  return { count: state.count, dropped: new Set(Array.isArray(state.dropped) ? state.dropped.filter(Number.isInteger) : []) };
}

/** The handler_json of a fanout step with `index` dropped. */
export function withDropped(step, index) {
  const all = parseJson(step?.handler_json, {}) || {};
  const state = all.__fanout || { count: 0, dropped: [] };
  const dropped = [...new Set([...(state.dropped || []), index])].sort((a, b) => a - b);
  return JSON.stringify({ ...all, __fanout: { ...state, dropped } });
}

/**
 * Where each item of a fanout step stands. `current(segment, itemKey)` gives
 * the newest row not superseded in exactly that scope; `body` lists the body
 * segments. An item has ended when it was dropped or when every body segment
 * has a row that succeeded or was skipped (a branch took another path, or
 * failure.skip: such a done item counts in `skipped` too).
 * Answers { count, done, failed, skipped, running, dropped, ended, inFlight: Set<index> }.
 */
export function itemProgress({ fanoutStep, body, current }) {
  const state = fanoutState(fanoutStep);
  const out = { count: state?.count || 0, done: 0, failed: 0, skipped: 0, running: 0, dropped: state?.dropped.size || 0, ended: false, inFlight: new Set() };
  if (!state) return out;
  for (let index = 0; index < state.count; index += 1) {
    if (state.dropped.has(index)) continue;
    const key = itemKeyOf(fanoutStep.segment, index);
    const rows = body.map((segment) => current(segment, key));
    if (rows.every((row) => row && (row.state === 'succeeded' || row.state === 'skipped'))) {
      out.done += 1;
      if (rows.some((row) => row.state === 'skipped' && skippedAfterFailure(parseJson(row.error_json, {})))) out.skipped += 1;
      continue;
    }
    if (rows.some((row) => row && row.state === 'failed')) out.failed += 1;
    if (rows.some((row) => row && ACTIVE.includes(row.state) && row.state !== 'ready')) out.running += 1;
    if (rows.some((row) => row && (STARTED.includes(row.state) || row.started_at))) out.inFlight.add(index);
  }
  out.ended = out.done + out.dropped === out.count;
  return out;
}

/** The wait reason a fanout step shows while its items run. */
export function progressText(progress) {
  const parts = [`items ${progress.done}/${progress.count} done`];
  if (progress.running) parts.push(`${progress.running} running`);
  if (progress.failed) parts.push(`${progress.failed} failed`);
  if (progress.skipped) parts.push(`${progress.skipped} skipped after failure`);
  if (progress.dropped) parts.push(`${progress.dropped} dropped`);
  return parts.join(', ');
}

/**
 * The join's outputs, gathered in item
 * order, never in finishing order:
 * - a dropped item adds nothing to any list and its index goes into
 *   `dropped`;
 * - an item in which the source segment of ANY join input was skipped (a
 *   branch took another path) adds nothing to ANY list of the join, and its
 *   index goes once into `skipped`, so every list holds the same items in
 *   the same order;
 * - an item that is both dropped and skipped is listed in `dropped` only.
 * `sources` is [{ name, segment, port }] for the join's inputs;
 * `current(segment, itemKey)` as for itemProgress.
 */
export function gatherJoin({ fanoutStep, sources, current }) {
  const state = fanoutState(fanoutStep) || { count: 0, dropped: new Set() };
  const lists = Object.fromEntries(sources.map((source) => [source.name, []]));
  const dropped = [];
  const skipped = [];
  for (let index = 0; index < state.count; index += 1) {
    if (state.dropped.has(index)) {
      dropped.push(index);
      continue;
    }
    const key = itemKeyOf(fanoutStep.segment, index);
    const rows = sources.map((source) => current(source.segment, key));
    if (rows.some((row) => !row || row.state !== 'succeeded')) {
      skipped.push(index);
      continue;
    }
    sources.forEach((source, at) => {
      const outputs = parseJson(rows[at].outputs_json, {}) || {};
      lists[source.name].push(outputs[source.port] === undefined ? null : outputs[source.port]);
    });
  }
  return { ...lists, dropped, skipped };
}
