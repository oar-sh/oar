'use strict';

// Segment types that need no script, no agent and no other relay:
//
// - `resources`: what this relay has free right now (memory, CPUs, load,
//   disk for a path, the GPU and its line), and with limits on the segment
//   whether that is enough. The server reads the values
//   (server/services/pipeline-resources-segment.mjs).
// - `pick`: the merge node after branches. Its inputs are named candidates
//   (objects), all of them optional: one whose source was skipped or gave
//   nothing is left out, not an error, and does not skip the pick. `where`
//   filters them (one condition on the candidate's fields, the same grammar
//   and evaluator as a branch rule), `order_by` ranks them by a number,
//   `prefer` breaks ties. Nothing left: `chosen: none`, and the step still
//   succeeds (server/services/pipeline-pick.mjs).
//
// This file holds what the property table, the save check and the engine
// share: the fixed output ports, the save problems and the pick rule. No
// Node API, so the browser can load it too.

import { evaluateCondition, parseCondition } from './pipeline-conditions.mjs';
import { lookupPlaceholder } from './pipeline-placeholders.mjs';

export const RESOURCES_SEGMENT_TYPE = 'resources';
export const PICK_SEGMENT_TYPE = 'pick';
export const PICK_NONE = 'none';

/** The input of a resources segment whose free disk it measures (optional). */
export const RESOURCES_PATH_INPUT = 'path';

// A value the OS does not give (the load on Windows, the disk without a
// path) or that is not checked (the GPU, by default) is left out of its
// port, and is null in `all`.
export const RESOURCES_OUTPUTS = Object.freeze([
  { name: 'mem_avail_mb', type: 'number', required: false },
  { name: 'mem_total_mb', type: 'number', required: false },
  { name: 'cpus', type: 'number', required: false },
  { name: 'load_1m', type: 'number', required: false },
  { name: 'disk_free_mb', type: 'number', required: false },
  { name: 'gpu', type: 'boolean', required: false },
  { name: 'gpu_busy', type: 'boolean' },
  { name: 'gpu_queue', type: 'number' },
  { name: 'enough', type: 'boolean' },
  // The first limit missed; none (null in `all`) when every limit is met.
  { name: 'why', type: 'text', required: false },
  // Every value above in one object (unknown ones null): wire it into a pick.
  { name: 'all', type: 'json' },
]);

export const PICK_OUTPUTS = Object.freeze([
  { name: 'chosen', type: 'text' },
  { name: 'value', type: 'json' },
  { name: 'reason', type: 'text' },
  { name: 'considered', type: 'list', items: { type: 'json' } },
]);

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const FIELD = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
const ORDER_BY = new RegExp(`^(${FIELD})\\s+(asc|desc)$`);

/** `order_by` read: { field, direction }, or null when it is not "<field> asc|desc". */
export function parseOrderBy(text) {
  const match = typeof text === 'string' ? ORDER_BY.exec(text.trim()) : null;
  return match ? { field: match[1], direction: match[2] } : null;
}

/**
 * The save problems of these segment types, past what the property table
 * checks: `add(code, where, message, path)` as checkPipelineProperties calls it.
 */
export function checkLocalSegments(model, add) {
  const segments = isMap(model?.segments) ? model.segments : {};
  for (const [key, segment] of Object.entries(segments)) {
    if (!isMap(segment)) continue;
    const where = `segment ${key}`;
    const at = ['segments', key];
    const inputs = isMap(segment.inputs) ? segment.inputs : {};
    if (segment.type === RESOURCES_SEGMENT_TYPE) {
      if (segment.min_disk_mb !== undefined && !Object.hasOwn(inputs, RESOURCES_PATH_INPUT)) {
        add('property_value', where, `min_disk_mb needs a ${RESOURCES_PATH_INPUT} input: the folder whose disk is measured`, [...at, 'min_disk_mb']);
      }
      continue;
    }
    if (segment.type !== PICK_SEGMENT_TYPE) continue;
    const names = Object.keys(inputs);
    if (!names.length) add('property_missing', where, 'a pick needs at least one input: the candidates it chooses from', at);
    if (names.includes(PICK_NONE)) add('property_value', where, `an input may not be named ${PICK_NONE}: chosen is ${PICK_NONE} when nothing passed`, [...at, 'inputs', PICK_NONE]);
    if (typeof segment.order_by === 'string' && !parseOrderBy(segment.order_by)) {
      add('property_value', where, 'order_by is "<field> asc" or "<field> desc", e.g. "mem_avail_mb desc"', [...at, 'order_by']);
    }
    if (Array.isArray(segment.prefer)) {
      segment.prefer.forEach((name, index) => {
        if (typeof name === 'string' && !names.includes(name)) {
          add('property_value', where, `prefer[${index}] names ${JSON.stringify(name)}, which is no input of this pick (inputs: ${names.join(', ') || 'none'})`, [...at, 'prefer', index]);
        }
      });
    }
  }
}

/** A segment of this type takes every input as optional: a skipped or missing source is left out, it does not skip the step. */
export function takesMissingInputs(segment) {
  return segment?.type === PICK_SEGMENT_TYPE;
}

const ordinal = (n) => {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;
};
const clip = (value, max) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * The pick rule: which candidate goes on. Pure.
 *
 * Candidates are tried in the prefer order, then the order of `inputs`. One
 * that is missing (absent or null), skipped (its source step was skipped)
 * or not an object is left out; so is one whose `where` field is missing or
 * whose `where` does not hold. `order_by` ranks the rest by a number; a
 * candidate without a number there sorts last, with a note. Ties keep the
 * prefer order, then the input order.
 *
 * @param {object}   args
 * @param {string[]} args.names       the input names, in the order of `inputs`
 * @param {object}   args.candidates  input name → value
 * @param {string[]} [args.skipped]   input names whose source step was skipped
 * @param {string}   [args.where]     one condition on a candidate's fields
 * @param {string}   [args.orderBy]   "<field> asc|desc"
 * @param {string[]} [args.prefer]    the tie-break order of input names
 * @param {Function} [args.match]     the matcher of a `matches` condition (time-boxed on the relay)
 * @param {Function} [args.relayOnline] answers a `relay <name> online|offline` where (the branch's form): it holds for every candidate or for none
 * @returns {{ chosen, value, reason, considered: [{ input, ok, why }] }}
 */
export function pickCandidate({ names = [], candidates = {}, skipped = [], where = '', orderBy = '', prefer = [], match, relayOnline } = {}) {
  const inputs = [...new Set(names.filter((name) => typeof name === 'string'))];
  const preferred = (Array.isArray(prefer) ? prefer : []).filter((name) => inputs.includes(name));
  const rank = [...new Set([...preferred, ...inputs])];
  const skippedSet = new Set(Array.isArray(skipped) ? skipped : []);
  const whereText = typeof where === 'string' ? where.trim() : '';
  const condition = whereText ? parseCondition(whereText) : null;
  const order = typeof orderBy === 'string' && orderBy.trim() ? parseOrderBy(orderBy) : null;
  const verdicts = new Map();
  const passed = [];

  for (const name of rank) {
    // Own keys only: an input named toString or constructor that has no value is missing.
    const value = isMap(candidates) && Object.hasOwn(candidates, name) ? candidates[name] : undefined;
    if (value === undefined || value === null) {
      verdicts.set(name, { ok: false, why: skippedSet.has(name) ? 'skipped' : 'missing' });
      continue;
    }
    if (!isMap(value)) {
      verdicts.set(name, { ok: false, why: 'not an object' });
      continue;
    }
    if (condition) {
      if (!condition.ok) {
        verdicts.set(name, { ok: false, why: `where: ${condition.error}` });
        continue;
      }
      if (condition.condition.op !== 'relay' && lookupPlaceholder(`inputs.${condition.condition.name}`, { inputs: value }) === undefined) {
        verdicts.set(name, { ok: false, why: `field ${condition.condition.name} missing` });
        continue;
      }
      let holds = false;
      try {
        holds = evaluateCondition(condition.condition, value, { ...(match ? { match } : {}), relayOnline });
      } catch (error) {
        verdicts.set(name, { ok: false, why: `where: ${error?.message || 'the match failed'}` });
        continue;
      }
      if (!holds) {
        verdicts.set(name, { ok: false, why: `where ${whereText} does not hold` });
        continue;
      }
    }
    const key = order ? lookupPlaceholder(`inputs.${order.field}`, { inputs: value }) : undefined;
    passed.push({ name, value, key: typeof key === 'number' && Number.isFinite(key) ? key : null, place: passed.length });
  }

  if (order) {
    // Numbers by value; no number sorts last; a tie keeps the prefer order, then the input order.
    const sign = order.direction === 'desc' ? -1 : 1;
    passed.sort((a, b) => {
      if ((a.key === null) !== (b.key === null)) return a.key === null ? 1 : -1;
      const diff = a.key === null ? 0 : sign * (a.key - b.key);
      return diff !== 0 ? diff : a.place - b.place;
    });
  }
  passed.forEach((entry, index) => {
    let why = index === 0 ? 'chosen' : `passed, ranked ${ordinal(index + 1)}`;
    if (order) why += entry.key === null ? ` (no number in ${order.field}, sorted last)` : ` (${order.field} ${entry.key})`;
    verdicts.set(entry.name, { ok: true, why });
  });

  const considered = inputs.map((name) => ({ input: name, ...verdicts.get(name) }));
  const leftOut = considered.filter((entry) => !entry.ok).map((entry) => `${entry.input} (${entry.why})`);
  const outText = leftOut.length ? `; left out: ${leftOut.join(', ')}` : '';
  const winner = passed[0] || null;
  if (!winner) return { chosen: PICK_NONE, value: null, reason: clip(`nothing passed${outText}`, 2000), considered };
  let why;
  if (order && winner.key !== null) why = `${order.direction === 'desc' ? 'highest' : 'lowest'} ${order.field} (${winner.key})`;
  else if (order) why = `first in prefer order; none has a number in ${order.field}`;
  else why = passed.length === 1 ? 'the only one that passed' : 'first in prefer order that passed';
  if (order && winner.key !== null && passed.length > 1 && passed[1].key === winner.key) why += ', tie kept in prefer order';
  return { chosen: winner.name, value: winner.value, reason: clip(`${winner.name}: ${why}${outText}`, 2000), considered };
}
