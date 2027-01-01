'use strict';

// Pipeline ports: their types and constraints, the JSON-schema subset of
// `json` ports, and the wiring check of a pipeline model
// (shared/pipeline-format.mjs).
//
// A port is { name, type, required (default true), default, constraints,
// description }. The types and their constraints are in PORT_CONSTRAINTS.
// `schema` (json) and `items` (list) may also stand on the port itself:
// { name: facts, type: json, schema: design-facts }.
//
// The pipeline's `inputs` and a segment's `outputs` are lists of ports. A
// segment's `inputs` is a map, one entry per input port:
//
//   inputs:
//     refs: inputs.refs                 # the pipeline input `refs`
//     drawboard: design.drawboard       # output `drawboard` of segment `design`
//     mode: fast                        # a literal
//     sheet: { from: design.sheet, type: image, required: false }
//     tag: { value: "v1.2" }            # a literal, said outright
//
// In the short form the port takes its source's type and is required. The
// long form is a map with `from` or `value` and the port's own type,
// required, default, constraints and description; types are compared only
// where the input names one. A plain text of the shape `name.name` is ALWAYS
// a reference (an unknown segment or port is an error, never a literal), so
// a literal text that has that shape must be written as { value: ... }. Any
// other scalar or a list is a literal.
//
// Wires must connect the same type (a list of T feeds a list of T; no
// conversion). A required input must be wired or have a default. Plain
// wires must not form a cycle; a run goes back only through a route: `on:`
// of an owner gate, a check or a branch, a branch's `when`/`else`, or a
// failure policy's `then`.
//
// The value checks here look at a value as it is handed over (a file's ref,
// not the file): whether a file exists and what its size and hash are is
// found where the step ran, and the ref carries it.
//
// No dependency and no Node API, so the browser can load this file too.

import { controlPortType, declaredControl } from './pipeline-controls.mjs';
import { PIPELINE_SEGMENT_TYPE, checkPipelineOutputs } from './pipeline-calls.mjs';
import { FANOUT_ITEMS_INPUT, FANOUT_TYPE, JOIN_TYPE, checkFanouts, fanoutPlan } from './pipeline-fanout.mjs';
import { FINALLY_REFUSED_TYPES, IMPLICIT_OUTPUTS, ROUTING_SEGMENT_TYPES, SEGMENT_TYPE_PROPERTIES, checkPipelineProperties, effectiveExecutor } from './pipeline-properties.mjs';
import { PLACEHOLDER_RUN_FIELDS, placeholderNames, placeholderSyntaxProblems } from './pipeline-placeholders.mjs';

export const PORT_TYPES = Object.freeze(['text', 'number', 'boolean', 'json', 'file', 'image', 'model3d', 'audio', 'video', 'folder', 'list']);
export const FILE_PORT_TYPES = Object.freeze(['file', 'image', 'model3d', 'audio', 'video']);
export const MODEL3D_EXTENSIONS = Object.freeze(['glb', 'gltf', 'vrm', 'fbx', 'obj']);
// The segment types whose steps fill their executor's cwd.
const EXECUTOR_CWD_TYPES = Object.freeze(['agent', 'check', 'script']);
// The steps that run in a session, whose executor model and effort a step fills.
const EXECUTOR_SESSION_TYPES = Object.freeze(['agent', 'check', 'image']);
export const PORT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const REFERENCE_RE = /^([A-Za-z0-9][A-Za-z0-9_-]*)\.([A-Za-z_][A-Za-z0-9_-]*)$/;
// A control of the pipeline (shared/pipeline-controls.mjs): its key follows the segment-key rule.
export const CONTROL_REFERENCE_RE = /^controls\.([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;

// Per type: constraint name → the kind of its value.
export const PORT_CONSTRAINTS = Object.freeze({
  text: { minLength: 'count', maxLength: 'count', pattern: 'pattern', enum: 'texts' },
  number: { minimum: 'number', maximum: 'number', integer: 'boolean' },
  boolean: {},
  json: { schema: 'schema' },
  file: { mime: 'mime', maxBytes: 'count', extension: 'extension' },
  image: { mime: 'mime', maxBytes: 'count', minWidth: 'count', minHeight: 'count', maxWidth: 'count', maxHeight: 'count' },
  model3d: { extension: 'extension', maxBytes: 'count' },
  audio: { mime: 'mime', maxBytes: 'count', maxSeconds: 'number' },
  video: { mime: 'mime', maxBytes: 'count', maxSeconds: 'number' },
  folder: { minFiles: 'count', extension: 'extension' },
  list: { items: 'items', minItems: 'count', maxItems: 'count' },
});
const RANGES = [['minLength', 'maxLength'], ['minimum', 'maximum'], ['minWidth', 'maxWidth'], ['minHeight', 'maxHeight'], ['minItems', 'maxItems']];
const PORT_KEYS = ['name', 'type', 'required', 'default', 'constraints', 'description', 'schema', 'items'];
const INPUT_KEYS = ['from', 'value', ...PORT_KEYS.filter((key) => key !== 'name')];

export const SCHEMA_KEYWORDS = Object.freeze(['type', 'properties', 'required', 'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'additionalProperties']);
export const SCHEMA_TYPES = Object.freeze(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

// Segment types whose `on:` routes a run, and the ports a type always has,
// both from the property table.
export { IMPLICIT_OUTPUTS, ROUTING_SEGMENT_TYPES };

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isInteger(value) && value >= 0;
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const lengthOf = (value) => [...value].length;

// -- patterns ---------------------------------------------------------------
//
// An author's `pattern` (a text port's constraint, the schema keyword) runs
// on values the relay checks, so it must not be able to take long on any
// text. A pattern is read once when the pipeline is saved and refused,
// with its line, when it could backtrack without end: a back-reference, a
// repeated part that holds another repeat which can take the same
// characters ((a+)+, (a*b?)*), alternatives inside a repeat that can start
// with the same character ((a|ab)*), more than a few such alternatives in
// all, a count above 1000, or a pattern longer than PATTERN_LIMITS.length.
//
// Two repeats one after the other that can take the same characters
// (\d+\d*, .*foo.*, [^@]+\.[^@]+) are a pair: on a text that does not match,
// every split between them is tried, so the time grows with the square of
// the value's length. One such pair is allowed (PATTERN_LIMITS.pairs); a
// second one multiplies it again (\S+@\S+\.\S+ takes seconds on 4096
// characters) and is refused. A pattern that does not start with ^ is tried
// from every position of the value, which counts as its pair once it has a
// repeat. With its pair used, a pattern may hold at most
// PATTERN_LIMITS.ambiguousWithPair groups of alternatives that can start
// with the same character, since each of them doubles the time.
// The check is conservative: a pattern it refuses can usually be written so
// that its repeats do not overlap ([^@.]+\.[^@.]+ for [^@]+\.[^@]+). A value
// longer than PATTERN_LIMITS.value is not tested; it does not fit.

export const PATTERN_LIMITS = Object.freeze({ length: 256, value: 4096, count: 1000, ambiguous: 8, pairs: 1, ambiguousWithPair: 2 });

// The characters a part of a pattern can take, exactly: a sorted list of
// [from, to] code-point ranges that neither overlap nor touch. Patterns run
// with the `u` flag only, so no case folding widens them. A property escape
// (\p{...}, \P{...}) counts as every character.
const MAX_CODE_POINT = 0x10ffff;
const NO_CHARS = Object.freeze([]);
const ALL_CHARS = Object.freeze([[0, MAX_CODE_POINT]]);

function charSet(ranges) {
  const sorted = ranges.map(([from, to]) => [from, to]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

function unionOf(a, b) {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  return charSet([...a, ...b]);
}

function complementOf(set) {
  const out = [];
  let next = 0;
  for (const [from, to] of set) {
    if (from > next) out.push([next, from - 1]);
    next = to + 1;
  }
  if (next <= MAX_CODE_POINT) out.push([next, MAX_CODE_POINT]);
  return out;
}

function overlap(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i][1] < b[j][0]) i += 1;
    else if (b[j][1] < a[i][0]) j += 1;
    else return true;
  }
  return false;
}

const DIGIT_CHARS = charSet([[0x30, 0x39]]);
const WORD_CHARS = charSet([[0x30, 0x39], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a]]);
const SPACE_CHARS = charSet([[0x09, 0x0d], [0x20, 0x20], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a],
  [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]]);
const DOT_CHARS = complementOf(charSet([[0x0a, 0x0a], [0x0d, 0x0d], [0x2028, 0x2029]]));
const CLASS_ESCAPES = {
  d: DIGIT_CHARS, D: complementOf(DIGIT_CHARS),
  w: WORD_CHARS, W: complementOf(WORD_CHARS),
  s: SPACE_CHARS, S: complementOf(SPACE_CHARS),
};
const CONTROL_ESCAPES = { t: 0x09, n: 0x0a, v: 0x0b, f: 0x0c, r: 0x0d, 0: 0x00 };

class PatternRefusal extends Error {}

/** The tree of a pattern that `new RegExp(pattern, 'u')` accepted. */
function parsePattern(pattern) {
  let i = 0;
  const refuse = (message) => {
    throw new PatternRefusal(message);
  };
  const atom = (start, set) => ({ kind: 'char', source: pattern.slice(start, i), set });
  const hex = (from, to) => Number.parseInt(pattern.slice(from, to), 16);
  // One character, or an escape (its backslash at `at`): { end, set, code } with code for a single code point.
  const readChar = (at) => {
    const one = (code, end) => ({ end, code, set: [[code, code]] });
    if (pattern[at] !== '\\') {
      const code = pattern.codePointAt(at);
      return one(code, at + (code > 0xffff ? 2 : 1));
    }
    const ch = pattern[at + 1];
    if (CLASS_ESCAPES[ch]) return { end: at + 2, set: CLASS_ESCAPES[ch] };
    if (ch === 'p' || ch === 'P') return { end: pattern.indexOf('}', at) + 1, set: ALL_CHARS, any: true };
    if (ch in CONTROL_ESCAPES) return one(CONTROL_ESCAPES[ch], at + 2);
    if (ch === 'b') return one(0x08, at + 2); // a backspace, inside a class
    if (ch === 'c') return one(pattern.charCodeAt(at + 2) % 32, at + 3);
    if (ch === 'x') return one(hex(at + 2, at + 4), at + 4);
    if (ch === 'u' && pattern[at + 2] === '{') {
      const close = pattern.indexOf('}', at);
      return one(hex(at + 3, close), close + 1);
    }
    if (ch === 'u') {
      const code = hex(at + 2, at + 6);
      // With the u flag, 😀 is one character.
      if (code >= 0xd800 && code <= 0xdbff && /^\\u[dD][c-fC-F][0-9a-fA-F]{2}/.test(pattern.slice(at + 6, at + 12))) {
        return one(0x10000 + ((code - 0xd800) << 10) + (hex(at + 8, at + 12) - 0xdc00), at + 12);
      }
      return one(code, at + 6);
    }
    const code = pattern.codePointAt(at + 1);
    return one(code, at + 1 + (code > 0xffff ? 2 : 1));
  };
  // A class at `i`: a union of characters and ranges, the complement when negated.
  const readClass = () => {
    let at = i + 1;
    const negated = pattern[at] === '^';
    if (negated) at += 1;
    let set = NO_CHARS;
    let any = false;
    while (pattern[at] !== ']') {
      const from = readChar(at);
      at = from.end;
      if (pattern[at] === '-' && pattern[at + 1] !== ']' && from.code !== undefined) {
        const to = readChar(at + 1);
        at = to.end;
        set = unionOf(set, [[from.code, to.code]]);
      } else {
        set = unionOf(set, from.set);
        any ||= Boolean(from.any);
      }
    }
    i = at + 1;
    // A property escape in a class may stand for anything, negated or not.
    if (any) return ALL_CHARS;
    return negated ? complementOf(set) : set;
  };
  function alternation() {
    const start = i;
    const branches = [sequence()];
    while (pattern[i] === '|') {
      i += 1;
      branches.push(sequence());
    }
    return branches.length === 1 ? branches[0] : { kind: 'alt', branches, source: pattern.slice(start, i) };
  }
  function sequence() {
    const items = [];
    while (i < pattern.length && pattern[i] !== '|' && pattern[i] !== ')') items.push(quantified());
    return { kind: 'seq', items };
  }
  function quantified() {
    const start = i;
    const body = single();
    let min;
    let max;
    const ch = pattern[i];
    if (ch === '*') [min, max] = [0, Infinity];
    else if (ch === '+') [min, max] = [1, Infinity];
    else if (ch === '?') [min, max] = [0, 1];
    else if (ch === '{') {
      const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      min = Number(match[1]);
      max = match[2] === undefined ? min : match[3] === '' ? Infinity : Number(match[3]);
      if (min > PATTERN_LIMITS.count || (max !== Infinity && max > PATTERN_LIMITS.count)) refuse(`a count above ${PATTERN_LIMITS.count} in ${match[0]}`);
      i += match[0].length - 1;
    } else return body;
    i += 1;
    if (pattern[i] === '?') i += 1;
    return { kind: 'quant', body, min, max, source: pattern.slice(start, i) };
  }
  function single() {
    const start = i;
    const ch = pattern[i];
    if (ch === '(') {
      i += 1;
      let look = false;
      if (pattern[i] === '?') {
        const head = pattern.slice(i, i + 3);
        if (head.startsWith('?:')) i += 2;
        else if (head.startsWith('?=') || head.startsWith('?!')) [i, look] = [i + 2, true];
        else if (head === '?<=' || head === '?<!') [i, look] = [i + 3, true];
        else if (head.startsWith('?<')) i = pattern.indexOf('>', i) + 1;
        else refuse(`the group form (${head}... is not allowed`);
      }
      const inner = alternation();
      i += 1;
      return { kind: look ? 'look' : 'group', inner, source: pattern.slice(start, i) };
    }
    if (ch === '[') {
      const set = readClass();
      return atom(start, set);
    }
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (/[1-9]/.test(next) || next === 'k') refuse('back-references (\\1, \\k<name>) are not allowed');
      if (next === 'b' || next === 'B') {
        i += 2;
        return { kind: 'zero' };
      }
      const escape = readChar(i);
      i = escape.end;
      return atom(start, escape.set);
    }
    if (ch === '^' || ch === '$') {
      i += 1;
      return { kind: 'zero', anchor: ch };
    }
    if (ch === '.') {
      i += 1;
      return atom(start, DOT_CHARS);
    }
    const literal = readChar(i);
    i = literal.end;
    return atom(start, literal.set);
  }
  const tree = alternation();
  return tree;
}

function nullableOf(node) {
  switch (node.kind) {
    case 'char': return false;
    case 'seq': return node.items.every(nullableOf);
    case 'alt': return node.branches.some(nullableOf);
    case 'group': return nullableOf(node.inner);
    case 'quant': return node.min === 0 || nullableOf(node.body);
    default: return true;
  }
}

/** The characters `node` can start with. */
function firstOf(node) {
  switch (node.kind) {
    case 'char': return node.set;
    case 'seq': {
      let chars = NO_CHARS;
      for (const item of node.items) {
        chars = unionOf(chars, firstOf(item));
        if (!nullableOf(item)) break;
      }
      return chars;
    }
    case 'alt': return node.branches.reduce((chars, branch) => unionOf(chars, firstOf(branch)), NO_CHARS);
    case 'group': return firstOf(node.inner);
    case 'quant': return firstOf(node.body);
    default: return NO_CHARS;
  }
}

const shortSource = (text) => (text.length > 24 ? `${text.slice(0, 21)}...` : text);

/** Whether every way through `node` starts with ^ (lookarounds before it take no characters). */
function startsAnchored(node) {
  switch (node.kind) {
    case 'zero': return node.anchor === '^';
    case 'seq': {
      for (const item of node.items) {
        if (item.kind === 'look') continue;
        return startsAnchored(item);
      }
      return false;
    }
    case 'alt': return node.branches.every(startsAnchored);
    case 'group': return startsAnchored(node.inner);
    default: return false;
  }
}

/** Whether `node` holds a repeat whose count is not fixed (*, +, ?, {n,m}). */
function hasVariableRepeat(node) {
  switch (node.kind) {
    case 'seq': return node.items.some(hasVariableRepeat);
    case 'alt': return node.branches.some(hasVariableRepeat);
    case 'group':
    case 'look': return hasVariableRepeat(node.inner);
    case 'quant': return node.min !== node.max || hasVariableRepeat(node.body);
    default: return false;
  }
}

/** Every character `node` can take. */
function charsOf(node) {
  switch (node.kind) {
    case 'char': return node.set;
    case 'seq': return node.items.reduce((chars, item) => unionOf(chars, charsOf(item)), NO_CHARS);
    case 'alt': return node.branches.reduce((chars, branch) => unionOf(chars, charsOf(branch)), NO_CHARS);
    case 'group': return charsOf(node.inner);
    case 'quant': return charsOf(node.body);
    default: return NO_CHARS;
  }
}

/** The characters the repeats in `node` whose count is not fixed can take, lookarounds included. */
function repeatCharsOf(node) {
  switch (node.kind) {
    case 'seq': return node.items.reduce((chars, item) => unionOf(chars, repeatCharsOf(item)), NO_CHARS);
    case 'alt': return node.branches.reduce((chars, branch) => unionOf(chars, repeatCharsOf(branch)), NO_CHARS);
    case 'group':
    case 'look': return repeatCharsOf(node.inner);
    case 'quant': return node.min !== node.max ? charsOf(node.body) : repeatCharsOf(node.body);
    default: return NO_CHARS;
  }
}

const REWRITE_HINT ='make the repeats not overlap, e.g. [^@.]+ instead of [^@]+';
const UNANCHORED_NOTE = '; a pattern that does not start with ^ counts as one';

/** Refuses when the pattern has more pairs than allowed, or ambiguous alternatives on top of its pair. */
function checkPairBudget(ctx, at) {
  const unanchored = ctx.unanchored ? UNANCHORED_NOTE : '';
  if (ctx.pairs > PATTERN_LIMITS.pairs) {
    throw new PatternRefusal(`two repeats can take the same characters one after the other in more than one place (at ${at})${unanchored}; ${REWRITE_HINT}`);
  }
  if (ctx.pairs > 0 && ctx.ambiguous.size > PATTERN_LIMITS.ambiguousWithPair) {
    throw new PatternRefusal(`more than ${PATTERN_LIMITS.ambiguousWithPair} groups of alternatives that can start with the same character in a pattern where two repeats can take the same characters one after the other${unanchored}`);
  }
}

/**
 * Walks the tree in matching order. `open` are the characters an earlier
 * repeat may still give back; a repeat that can take one of them overlaps
 * it. A part that must match a character none of them is stops them.
 */
function walkPattern(node, open, ctx) {
  ctx.steps += 1;
  if (ctx.steps > 20_000) throw new PatternRefusal('the pattern is too complex to check');
  switch (node.kind) {
    case 'char':
      return overlap(node.set, open) ? open : NO_CHARS;
    case 'seq':
      return node.items.reduce((chars, item) => walkPattern(item, chars, ctx), open);
    case 'group':
      return walkPattern(node.inner, open, ctx);
    case 'look':
      // A lookaround runs again at every split the repeats before it try: its repeats pair with them.
      walkPattern(node.inner, open, ctx);
      // Inside a repeated part it runs again in every round, and a repeat in it reads over what the
      // rounds take: that pairs with the repeated part (each walk of the part sees it; count it once).
      if (!ctx.roundLooks.has(node) && overlap(repeatCharsOf(node.inner), ctx.rounds)) {
        ctx.roundLooks.add(node);
        ctx.pairs += 1;
        checkPairBudget(ctx, shortSource(node.source));
      }
      return open;
    case 'alt': {
      const firsts = node.branches.map(firstOf);
      const ambiguous = node.branches.filter(nullableOf).length > 1
        || firsts.some((chars, k) => firsts.slice(k + 1).some((other) => overlap(chars, other)));
      if (ambiguous) {
        if (ctx.repeat > 0) throw new PatternRefusal(`alternatives that can start with the same character inside a repeated part (${shortSource(node.source)})`);
        ctx.ambiguous.add(node);
        if (ctx.ambiguous.size > PATTERN_LIMITS.ambiguous) throw new PatternRefusal(`more than ${PATTERN_LIMITS.ambiguous} groups of alternatives that can start with the same character`);
        checkPairBudget(ctx, shortSource(node.source));
      }
      return node.branches.reduce((chars, branch) => unionOf(chars, walkPattern(branch, open, ctx)), NO_CHARS);
    }
    case 'quant': {
      const { body } = node;
      const first = firstOf(body);
      if (node.max > 1) {
        if (nullableOf(body)) throw new PatternRefusal(`a repeated part that can match empty text (${shortSource(node.source)})`);
        ctx.repeat += 1;
        const rounds = ctx.rounds;
        ctx.rounds = unionOf(rounds, charsOf(body));
        // A second round after the first: a repeat inside that can take what the first round may give back overlaps.
        const once = walkPattern(body, NO_CHARS, ctx);
        try {
          walkPattern(body, once, ctx);
        } catch (error) {
          if (error instanceof PatternRefusal && error.message.startsWith('two repeats')) {
            throw new PatternRefusal(`a repeated part holds a repeat that can take the same characters (${shortSource(node.source)})`);
          }
          throw error;
        }
        ctx.repeat -= 1;
        ctx.rounds = rounds;
      }
      const variable = node.min !== node.max;
      if (variable && overlap(first, open)) {
        const at = shortSource(node.source);
        // Inside a repeated part the pair comes back with every round: never allowed there.
        if (ctx.repeat > 0) throw new PatternRefusal(`two repeats can take the same characters one after the other (at ${at}); ${REWRITE_HINT}`);
        ctx.pairs += 1;
        checkPairBudget(ctx, at);
      }
      let chars = walkPattern(body, open, ctx);
      if (node.min >= 2) chars = walkPattern(body, chars, ctx);
      if (node.min === 0) chars = unionOf(chars, open);
      if (variable) chars = unionOf(chars, first);
      return chars;
    }
    default:
      return open;
  }
}

const patternCache = new Map();

/** Why `pattern` cannot be used as a port's or a schema's pattern, or '' when it can. */
export function patternProblem(pattern) {
  if (typeof pattern !== 'string') return 'pattern must be a regular expression';
  if (patternCache.has(pattern)) return patternCache.get(pattern);
  let problem = '';
  if (pattern.length > PATTERN_LIMITS.length) problem = `pattern is longer than ${PATTERN_LIMITS.length} characters`;
  else {
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern, 'u');
    } catch {
      problem = 'pattern must be a regular expression';
    }
    if (!problem) {
      try {
        const tree = parsePattern(pattern);
        // Without ^ the value is tried from every position: that counts as the pattern's pair once it has a repeat.
        const unanchored = !startsAnchored(tree) && hasVariableRepeat(tree);
        walkPattern(tree, NO_CHARS, { steps: 0, repeat: 0, rounds: NO_CHARS, roundLooks: new Set(), ambiguous: new Set(), pairs: unanchored ? 1 : 0, unanchored });
      } catch (error) {
        if (!(error instanceof PatternRefusal)) throw error;
        problem = `pattern is not allowed: ${error.message}; a pattern must not be able to take long on some texts`;
      }
    }
  }
  if (patternCache.size < 1000 && pattern.length <= PATTERN_LIMITS.length) patternCache.set(pattern, problem);
  return problem;
}

/** Whether `value` matches `pattern`, run only for a pattern patternProblem allows: a problem text, or '' when it fits. */
function patternMiss(pattern, value) {
  const problem = patternProblem(pattern);
  if (problem) return `cannot be tested: ${problem}`;
  if (value.length > PATTERN_LIMITS.value) return `is longer than ${PATTERN_LIMITS.value} characters, too long to test against the pattern ${pattern}`;
  return new RegExp(pattern, 'u').test(value) ? '' : `must match ${pattern}`;
}

function sameJson(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  }
  if (isMap(a) && isMap(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
  }
  return false;
}

function jsonKind(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string' || typeof value === 'boolean') return typeof value;
  if (isNumber(value)) return 'number';
  return 'unknown';
}

// -- the JSON-schema subset -------------------------------------------------

/** What is wrong with a schema as written: [{ code, message, path }]; keywords outside SCHEMA_KEYWORDS are refused. */
export function checkSchemaDef(schema, path = [], out = []) {
  const add = (message, at = path) => out.push({ code: 'schema_def', message, path: at });
  if (!isMap(schema)) {
    add('a schema must be a map');
    return out;
  }
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYWORDS.includes(key)) add(`schema keyword ${JSON.stringify(key)} is outside the subset (${SCHEMA_KEYWORDS.join(', ')})`, [...path, key]);
  }
  const { type } = schema;
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    if (!types.length || types.some((name) => !SCHEMA_TYPES.includes(name))) add(`type must be one of ${SCHEMA_TYPES.join(', ')}, or a list of them`, [...path, 'type']);
  }
  if (schema.properties !== undefined) {
    if (!isMap(schema.properties)) add('properties must be a map of schemas', [...path, 'properties']);
    else for (const [name, sub] of Object.entries(schema.properties)) checkSchemaDef(sub, [...path, 'properties', name], out);
  }
  if (schema.required !== undefined && !(Array.isArray(schema.required) && schema.required.every((name) => typeof name === 'string'))) {
    add('required must be a list of property names', [...path, 'required']);
  }
  if (schema.items !== undefined) checkSchemaDef(schema.items, [...path, 'items'], out);
  if (schema.enum !== undefined && !(Array.isArray(schema.enum) && schema.enum.length)) add('enum must be a list with at least one value', [...path, 'enum']);
  for (const key of ['minimum', 'maximum']) {
    if (schema[key] !== undefined && !isNumber(schema[key])) add(`${key} must be a number`, [...path, key]);
  }
  for (const key of ['minLength', 'maxLength']) {
    if (schema[key] !== undefined && !isCount(schema[key])) add(`${key} must be a whole number, 0 or more`, [...path, key]);
  }
  if (schema.pattern !== undefined) {
    const problem = patternProblem(schema.pattern);
    if (problem) add(problem, [...path, 'pattern']);
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    checkSchemaDef(schema.additionalProperties, [...path, 'additionalProperties'], out);
  }
  return out;
}

/** What in `value` does not fit `schema`: [{ at, message }], `at` like `value.palette[0]`. */
export function checkJsonSchema(schema, value, at = 'value', out = []) {
  if (!isMap(schema)) return out;
  const add = (message) => out.push({ at, message: `${at}: ${message}` });
  const kind = jsonKind(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const fits = types.some((name) => name === kind || (name === 'integer' && kind === 'number' && Number.isInteger(value)));
    if (!fits) {
      add(`expected ${types.join(' or ')}, got ${kind === 'number' && types.includes('integer') ? 'a number that is not whole' : kind}`);
      return out;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => sameJson(option, value))) add(`must be one of ${JSON.stringify(schema.enum)}`);
  if (kind === 'number') {
    if (isNumber(schema.minimum) && value < schema.minimum) add(`must be ${schema.minimum} or more`);
    if (isNumber(schema.maximum) && value > schema.maximum) add(`must be ${schema.maximum} or less`);
  }
  if (kind === 'string') {
    if (isCount(schema.minLength) && lengthOf(value) < schema.minLength) add(`must have ${schema.minLength} characters or more`);
    if (isCount(schema.maxLength) && lengthOf(value) > schema.maxLength) add(`must have ${schema.maxLength} characters or fewer`);
    const miss = typeof schema.pattern === 'string' ? patternMiss(schema.pattern, value) : '';
    if (miss) add(miss);
  }
  if (kind === 'array' && schema.items !== undefined) {
    value.forEach((item, index) => checkJsonSchema(schema.items, item, `${at}[${index}]`, out));
  }
  if (kind === 'object') {
    for (const name of Array.isArray(schema.required) ? schema.required : []) {
      if (!Object.hasOwn(value, name)) add(`${name} is missing`);
    }
    const properties = isMap(schema.properties) ? schema.properties : {};
    for (const [name, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, name)) checkJsonSchema(properties[name], item, `${at}.${name}`, out);
      else if (schema.additionalProperties === false) add(`${name} is not allowed`);
      else if (isMap(schema.additionalProperties)) checkJsonSchema(schema.additionalProperties, item, `${at}.${name}`, out);
    }
  }
  return out;
}

// -- port definitions -------------------------------------------------------

/** A port's constraints, with `schema` and `items` written on the port itself. */
export function portConstraints(port) {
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

/** A port's type as text: `text`, `list<image>`, `list<?>` for a list without items. */
export function portTypeText(port) {
  if (port?.type !== 'list') return String(port?.type ?? '?');
  const item = listItemPort(port);
  return `list<${item ? portTypeText(item) : '?'}>`;
}

/** Whether a value of port `from` may go into port `to`: the same type; lists by their items. */
export function portTypesMatch(from, to) {
  if (from?.type !== to?.type) return false;
  if (from.type !== 'list') return true;
  const a = listItemPort(from);
  const b = listItemPort(to);
  return !a || !b || portTypesMatch(a, b);
}

const listOf = (value) => (Array.isArray(value) ? value : [value]);

function checkConstraint(kind, name, value, type, schemas, path, out) {
  const add = (message) => out.push({ code: 'port_constraint', message, path });
  switch (kind) {
    case 'count':
      if (!isCount(value)) add(`${name} must be a whole number, 0 or more`);
      break;
    case 'number':
      if (!isNumber(value)) add(`${name} must be a number`);
      break;
    case 'boolean':
      if (typeof value !== 'boolean') add(`${name} must be true or false`);
      break;
    case 'pattern': {
      const problem = patternProblem(value);
      if (problem) add(problem);
      break;
    }
    case 'texts':
      if (!Array.isArray(value) || !value.length || value.some((item) => typeof item !== 'string')) add(`${name} must be a list of texts`);
      break;
    case 'mime':
      if (!listOf(value).length || listOf(value).some((item) => typeof item !== 'string' || !/^[a-z0-9.+-]+\/(\*|[a-z0-9.+-]+)$/i.test(item))) {
        add(`${name} must be a media type such as image/png or image/*, or a list of them`);
      }
      break;
    case 'extension': {
      const list = listOf(value);
      if (!list.length || list.some((item) => typeof item !== 'string' || !/^[A-Za-z0-9]+$/.test(item))) {
        add(`${name} must be a file extension without the dot, or a list of them`);
      } else if (type === 'model3d' && list.some((item) => !MODEL3D_EXTENSIONS.includes(item.toLowerCase()))) {
        add(`${name} of a model3d port must be among ${MODEL3D_EXTENSIONS.join(', ')}`);
      }
      break;
    }
    case 'schema':
      if (typeof value !== 'string' || !value) add('schema must be the name of a schema under schemas:');
      else if (!Object.hasOwn(schemas, value)) out.push({ code: 'schema_unknown', message: `no schema is named ${JSON.stringify(value)} under schemas:`, path });
      break;
    case 'items':
      if (typeof value === 'string') {
        if (!PORT_TYPES.includes(value)) add(`items must be a port type (${PORT_TYPES.join(', ')}) or a map with its type and constraints`);
      } else if (isMap(value)) {
        checkPortShape(value, { schemas, path, named: false, keys: PORT_KEYS.filter((key) => !['name', 'required', 'default'].includes(key)) }, out);
      } else add('items must be a port type or a map with its type and constraints');
      break;
    default:
      break;
  }
}

function checkPortShape(port, { schemas, path, named, keys }, out) {
  const add = (code, message, at = path) => out.push({ code, message, path: at });
  for (const key of Object.keys(port)) {
    if (!keys.includes(key)) add('port_key', `unknown port key ${JSON.stringify(key)} (known: ${keys.join(', ')})`, [...path, key]);
  }
  if (named && (typeof port.name !== 'string' || !PORT_NAME_RE.test(port.name))) {
    add('port_name', 'a port needs a name: letters, digits, - and _, starting with a letter or _');
  }
  const label = typeof port.name === 'string' ? `port ${port.name}` : 'the port';
  if (!PORT_TYPES.includes(port.type)) {
    add('port_type', `${label}: type must be one of ${PORT_TYPES.join(', ')}`, Object.hasOwn(port, 'type') ? [...path, 'type'] : path);
    return;
  }
  if (port.required !== undefined && typeof port.required !== 'boolean') add('port_shape', `${label}: required must be true or false`, [...path, 'required']);
  if (port.description !== undefined && typeof port.description !== 'string') add('port_shape', `${label}: description must be text`, [...path, 'description']);
  if (port.constraints !== undefined && !isMap(port.constraints)) {
    add('port_shape', `${label}: constraints must be a map`, [...path, 'constraints']);
    return;
  }
  for (const key of ['schema', 'items']) {
    if (port[key] !== undefined && port.constraints?.[key] !== undefined) add('port_constraint', `${label}: ${key} is written twice (on the port and in constraints)`, [...path, key]);
  }
  const allowed = PORT_CONSTRAINTS[port.type];
  const constraints = portConstraints(port);
  const before = out.length;
  for (const [name, value] of Object.entries(constraints)) {
    const at = port.constraints?.[name] !== undefined ? [...path, 'constraints', name] : [...path, name];
    if (!Object.hasOwn(allowed, name)) {
      const known = Object.keys(allowed);
      add('port_constraint', `${label}: ${/^[aeiou]/.test(port.type) ? 'an' : 'a'} ${port.type} port has no constraint ${JSON.stringify(name)} (${known.length ? `it takes ${known.join(', ')}` : 'it takes none'})`, at);
    } else {
      const found = [];
      checkConstraint(allowed[name], name, value, port.type, schemas, at, found);
      for (const problem of found) out.push({ ...problem, message: problem.message.startsWith(label) ? problem.message : `${label}: ${problem.message}` });
    }
  }
  for (const [low, high] of RANGES) {
    if (isNumber(constraints[low]) && isNumber(constraints[high]) && constraints[low] > constraints[high]) {
      add('port_constraint', `${label}: ${low} is above ${high}`, [...path, 'constraints']);
    }
  }
  if (port.default !== undefined && out.length === before) {
    for (const problem of checkPortValue(port, port.default, { schemas })) {
      add('port_default', `${label}: the default does not fit: ${problem.message}`, [...path, 'default']);
    }
  }
}

/**
 * What is wrong with a port as written (a pipeline input or a segment output): [{ code, message, path }].
 * `untrusted: true` (shared/pipeline-untrusted.mjs) is a mark of the pipeline's input ports alone (`input`).
 */
export function checkPortDef(port, { schemas = {}, path = [], input = false } = {}) {
  const out = [];
  if (!isMap(port)) {
    out.push({ code: 'port_shape', message: 'a port must be a map with its name and type', path });
    return out;
  }
  checkPortShape(port, { schemas, path, named: true, keys: [...PORT_KEYS, 'untrusted'] }, out);
  if (port.untrusted === undefined) return out;
  const label = typeof port.name === 'string' ? `port ${port.name}` : 'the port';
  const at = [...path, 'untrusted'];
  if (!input) out.push({ code: 'port_untrusted', message: `${label}: untrusted marks a pipeline input; an http segment's outputs are untrusted always, other ports are not marked`, path: at });
  else if (typeof port.untrusted !== 'boolean') out.push({ code: 'port_shape', message: `${label}: untrusted must be true or false`, path: at });
  return out;
}

// -- values -----------------------------------------------------------------

const extensionOf = (filePath) => {
  const name = String(filePath).split(/[\\/]/).pop();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};
const mimeFits = (wanted, mime) => listOf(wanted).some((item) => {
  const pattern = String(item).toLowerCase();
  const got = String(mime).toLowerCase();
  return pattern.endsWith('/*') ? got.startsWith(pattern.slice(0, -1)) : got === pattern;
});
const extensionFits = (wanted, extension) => listOf(wanted).some((item) => String(item).toLowerCase() === extension);

// The limits on what a relay measures of a file itself (checkPortValue's `measure`).
const MEASURED_FILE_LIMITS = Object.freeze(['maxBytes', 'mime', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight']);

function checkFileRef(type, value, constraints, add, measure = null) {
  if (!isMap(value) || typeof value.relay !== 'string' || !value.relay || typeof value.path !== 'string' || !value.path) {
    const bare = typeof value === 'string' ? '; a bare path is not one' : '';
    add(`expected a ${type === 'folder' ? 'folder' : 'file'} ref with relay and path, as {"relay": "this", "path": "/home/dev/work/a.png"}${bare}`);
    return;
  }
  // A file this relay measures itself: its size, type and pixels from the
  // measure, never from the ref's claims (null: the ref as it is, another relay's).
  const measured = type !== 'folder' && typeof measure === 'function' ? measure(value, { type, constraints }) : null;
  if (measured?.refused) {
    add(measured.refused);
    return;
  }
  if (measured?.ref) value = measured.ref;
  if (measured?.later) constraints = Object.fromEntries(Object.entries(constraints).filter(([name]) => !MEASURED_FILE_LIMITS.includes(name)));
  if (type === 'folder') {
    if (value.files !== undefined && !isCount(value.files)) add('files must be a whole number');
    if (constraints.minFiles !== undefined && !(isCount(value.files) && value.files >= constraints.minFiles)) {
      add(`needs ${constraints.minFiles} files or more, has ${isCount(value.files) ? value.files : 'an unknown number'}`);
    }
    // The extensions of a folder's files are on its ref only where the step that made it listed them.
    if (constraints.extension !== undefined && Array.isArray(value.extensions)) {
      const off = value.extensions.filter((item) => !extensionFits(constraints.extension, String(item).toLowerCase()));
      if (off.length) add(`holds files of other types (${off.join(', ')}); allowed: ${listOf(constraints.extension).join(', ')}`);
    }
    return;
  }
  if (value.bytes !== undefined && !isCount(value.bytes)) add('bytes must be a whole number');
  if (value.sha256 !== undefined && !(typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(value.sha256))) add('sha256 must be 64 hex digits');
  if (constraints.maxBytes !== undefined && !(isCount(value.bytes) && value.bytes <= constraints.maxBytes)) {
    add(isCount(value.bytes) ? `is ${value.bytes} bytes, above the ${constraints.maxBytes} allowed` : 'its size is not known');
  }
  if (constraints.mime !== undefined && !(typeof value.mime === 'string' && mimeFits(constraints.mime, value.mime))) {
    add(`is ${typeof value.mime === 'string' ? value.mime : 'of an unknown media type'}; allowed: ${listOf(constraints.mime).join(', ')}`);
  }
  const extension = extensionOf(value.path);
  if (constraints.extension !== undefined && !extensionFits(constraints.extension, extension)) {
    add(`has the extension ${extension || '(none)'}; allowed: ${listOf(constraints.extension).join(', ')}`);
  } else if (type === 'model3d' && constraints.extension === undefined && !MODEL3D_EXTENSIONS.includes(extension)) {
    add(`has the extension ${extension || '(none)'}; a 3D model is one of ${MODEL3D_EXTENSIONS.join(', ')}`);
  }
  for (const [name, field, above] of [['minWidth', 'width', false], ['maxWidth', 'width', true], ['minHeight', 'height', false], ['maxHeight', 'height', true]]) {
    if (constraints[name] === undefined) continue;
    const got = value[field];
    if (!isNumber(got)) add(`its ${field} is not known`);
    else if (above ? got > constraints[name] : got < constraints[name]) add(`its ${field} is ${got}, ${above ? 'above' : 'below'} the ${constraints[name]} ${above ? 'allowed' : 'needed'}`);
  }
  if (constraints.maxSeconds !== undefined) {
    if (!isNumber(value.seconds)) add('its length is not known');
    else if (value.seconds > constraints.maxSeconds) add(`is ${value.seconds} s long, above the ${constraints.maxSeconds} allowed`);
  }
}

/**
 * What in `value` does not fit the port: [{ code: 'port_value', message }].
 * `schemas` are the pipeline's named schemas. A value that is missing is
 * the caller's to judge (required, default). `measure(ref, { type,
 * constraints })`, optional, for each file ref (a list's items too): null
 * checks the ref as it is; `{ ref }` checks that ref in its place (the
 * relay's own size, type and pixels); `{ refused: message }` refuses it;
 * `{ later: true }` leaves its size, type and pixel limits to the step.
 */
export function checkPortValue(port, value, { schemas = {}, at = '', measure = null } = {}) {
  const out = [];
  const add = (message) => out.push({ code: 'port_value', message: at ? `${at}: ${message}` : message });
  const constraints = portConstraints(port);
  const type = port?.type;
  if (type === 'text') {
    if (typeof value !== 'string') add(`expected text, got ${jsonKind(value)}`);
    else {
      if (isCount(constraints.minLength) && lengthOf(value) < constraints.minLength) add(`must have ${constraints.minLength} characters or more`);
      if (isCount(constraints.maxLength) && lengthOf(value) > constraints.maxLength) add(`must have ${constraints.maxLength} characters or fewer`);
      const miss = typeof constraints.pattern === 'string' ? patternMiss(constraints.pattern, value) : '';
      if (miss) add(miss);
      if (Array.isArray(constraints.enum) && !constraints.enum.includes(value)) add(`must be one of ${constraints.enum.join(', ')}`);
    }
  } else if (type === 'number') {
    if (!isNumber(value)) add(`expected a number, got ${jsonKind(value)}`);
    else {
      if (constraints.integer === true && !Number.isInteger(value)) add('must be a whole number');
      if (isNumber(constraints.minimum) && value < constraints.minimum) add(`must be ${constraints.minimum} or more`);
      if (isNumber(constraints.maximum) && value > constraints.maximum) add(`must be ${constraints.maximum} or less`);
    }
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') add(`expected true or false, got ${jsonKind(value)}`);
  } else if (type === 'json') {
    if (jsonKind(value) === 'unknown') add('expected a JSON value');
    else if (typeof constraints.schema === 'string') {
      if (!Object.hasOwn(schemas, constraints.schema)) add(`no schema is named ${JSON.stringify(constraints.schema)}`);
      else for (const problem of checkJsonSchema(schemas[constraints.schema], value)) add(problem.message);
    }
  } else if (FILE_PORT_TYPES.includes(type) || type === 'folder') {
    checkFileRef(type, value, constraints, add, measure);
  } else if (type === 'list') {
    if (!Array.isArray(value)) add(`expected a list, got ${jsonKind(value)}`);
    else {
      if (isCount(constraints.minItems) && value.length < constraints.minItems) add(`needs ${constraints.minItems} items or more, has ${value.length}`);
      if (isCount(constraints.maxItems) && value.length > constraints.maxItems) add(`takes ${constraints.maxItems} items at most, has ${value.length}`);
      const item = listItemPort(port);
      if (item) {
        value.forEach((entry, index) => {
          for (const problem of checkPortValue(item, entry, { schemas, at: `item ${index + 1}`, measure })) add(problem.message);
        });
      }
    }
  } else {
    add(`unknown port type ${JSON.stringify(type)}`);
  }
  return out;
}

// -- wiring -----------------------------------------------------------------

/**
 * One entry of a segment's `inputs` map, read: { source, port, problems }.
 * `source` is { kind: 'segment', segment, port } | { kind: 'input', name } |
 * { kind: 'control', name } (controls.<key>) | { kind: 'literal', value } |
 * { kind: 'none' }; `port` is what the long
 * form says about the port (type, required, ...), null for the short form.
 */
export function readSegmentInput(raw) {
  const problems = [];
  const reference = (text) => {
    const control = CONTROL_REFERENCE_RE.exec(text);
    if (control) return { kind: 'control', name: control[1] };
    const match = REFERENCE_RE.exec(text);
    if (!match) return null;
    return match[1] === 'inputs' ? { kind: 'input', name: match[2] } : { kind: 'segment', segment: match[1], port: match[2] };
  };
  if (!isMap(raw)) {
    const source = typeof raw === 'string' ? reference(raw) : null;
    return { source: source || { kind: 'literal', value: raw }, port: null, problems };
  }
  for (const key of Object.keys(raw)) {
    if (!INPUT_KEYS.includes(key)) problems.push({ code: 'port_key', message: `unknown input key ${JSON.stringify(key)} (known: ${INPUT_KEYS.join(', ')})`, at: [key] });
  }
  const { from, value, ...port } = raw;
  let source = { kind: 'none' };
  if (from !== undefined && value !== undefined) {
    problems.push({ code: 'input_source', message: 'an input takes from or value, not both', at: ['from'] });
  }
  if (from !== undefined) {
    source = typeof from === 'string' ? reference(from) : null;
    if (!source) {
      problems.push({ code: 'input_source', message: 'from must be <segment>.<port>, inputs.<name> or controls.<key>', at: ['from'] });
      source = { kind: 'none', broken: true };
    }
  } else if (value !== undefined) {
    source = { kind: 'literal', value };
  }
  return { source, port, problems };
}

/**
 * A segment's output ports: the ones its type always has, then the ones it
 * declares. With the model, the ports a fanout and a join take from the
 * wiring are derived: the fanout's `item` has the item type of the
 * list wired into `items`, and each join input `x` reading a port of type T
 * gives an output `x` of type list<T> (before `dropped` and `skipped`).
 * Without the model `item` stays json and a join has only its fixed ports.
 */
export function segmentOutputPorts(segment, model = null, seen = new Set()) {
  const declared = Array.isArray(segment?.outputs) ? segment.outputs.filter(isMap) : [];
  const fixed = IMPLICIT_OUTPUTS[segment?.type] || [];
  if (!isMap(model) || !isMap(segment) || (segment.type !== FANOUT_TYPE && segment.type !== JOIN_TYPE) || seen.has(segment)) return [...fixed, ...declared];
  const inner = new Set(seen).add(segment);
  const sourcePort = (raw) => wiredSourcePort(model, raw, inner);
  const inputs = isMap(segment.inputs) ? segment.inputs : {};
  if (segment.type === FANOUT_TYPE) {
    const list = Object.hasOwn(inputs, FANOUT_ITEMS_INPUT) ? sourcePort(inputs[FANOUT_ITEMS_INPUT]) : null;
    const item = list?.type === 'list' ? listItemPort(list) : null;
    return [...fixed.map((port) => (port.name === 'item' && item ? { ...item, name: 'item' } : port)), ...declared];
  }
  const lists = [];
  for (const [name, raw] of Object.entries(inputs)) {
    const from = sourcePort(raw);
    if (!from) {
      // A pipeline segment's outputs are its child's: a list of them, items not known here.
      const { source } = readSegmentInput(raw);
      if (source.kind === 'segment' && model.segments?.[source.segment]?.type === PIPELINE_SEGMENT_TYPE) lists.push({ name, type: 'list', items: { type: 'json' } });
      continue;
    }
    if (from.type === undefined) continue;
    const { name: _name, required: _required, default: _default, description: _description, ...items } = from;
    lists.push({ name, type: 'list', items });
  }
  return [...lists, ...fixed, ...declared];
}

/** The port an input reads, from the pipeline's inputs or another segment's outputs; null when unknown. */
function wiredSourcePort(model, raw, seen = new Set()) {
  const { source } = readSegmentInput(raw);
  if (source.kind === 'input') {
    return (Array.isArray(model?.inputs) ? model.inputs : []).find((port) => isMap(port) && port.name === source.name) || null;
  }
  if (source.kind === 'control') {
    const control = declaredControl(model, source.name);
    return control ? { name: source.name, type: controlPortType(control.type) } : null;
  }
  if (source.kind !== 'segment') return null;
  const from = isMap(model?.segments) ? model.segments[source.segment] : null;
  if (!isMap(from)) return null;
  return segmentOutputPorts(from, model, seen).find((port) => port.name === source.port) || null;
}

/**
 * `finally: <segment>`: the segment a cancelled or stopped run still runs,
 * once for the run. A name that is no segment is the property table's
 * problem. Here: a type that does no cleanup of its own (a gate, a branch,
 * a fanout or join), and a segment in a fanout body, which has its inputs
 * only per item (it reads <fanout>.item, .index or a body segment), never
 * once for the run. Wires point only upstream (a cycle is refused), so a
 * segment outside every body can always get what its sources gave.
 */
function checkFinally(model) {
  const key = model.finally;
  const segment = typeof key === 'string' && isMap(model.segments) ? model.segments[key] : null;
  if (!isMap(segment)) return [];
  const out = [];
  if (FINALLY_REFUSED_TYPES.includes(segment.type)) {
    out.push({ code: 'finally_segment', message: `finally: segment ${key} is of type ${segment.type}, which does no cleanup of its own; name a segment that does the work (${FINALLY_REFUSED_TYPES.join(', ')} are refused)`, path: ['finally'] });
  }
  const fanout = fanoutPlan(model, readSegmentInput).bodyOf.get(key)?.[0];
  if (fanout) {
    out.push({ code: 'finally_inputs', message: `finally: segment ${key} is in the body of fanout ${fanout}, so it gets its inputs only per item, never once for the run; read the join's lists instead`, path: ['finally'] });
  }
  return out;
}

/**
 * Checks a pipeline model: its properties against the property table
 * (shared/pipeline-properties.mjs, routes included), its ports and schemas
 * as written, every wire (the source exists, the types match, required
 * inputs are wired or have a default), and that plain wires form no cycle.
 * Answers [{ code, message, path }], `path` into the model. `context`: the
 * pipeline's own scripts and the platform they run on ({ scripts: [{ name,
 * empty, shebang }], platform }); without it a text checked alone leaves out
 * the checks that need them (script_unknown, script_empty, script_program).
 */
/** A segment's texts that take placeholders: [[field, value, path]]. */
function placeholderFields(model, key, segment) {
  const own = Object.hasOwn(SEGMENT_TYPE_PROPERTIES, segment.type) ? SEGMENT_TYPE_PROPERTIES[segment.type].properties : {};
  const fields = [['prompt', segment.prompt, ['segments', key, 'prompt']]];
  for (const [prop, spec] of Object.entries(own)) {
    if (spec.placeholders === true || spec.values?.placeholders === true) fields.push([prop, segment[prop], ['segments', key, prop]]);
  }
  const names = [
    ...(EXECUTOR_CWD_TYPES.includes(segment.type) ? ['cwd'] : []),
    ...(EXECUTOR_SESSION_TYPES.includes(segment.type) ? ['model', 'effort'] : []),
  ];
  const exec = names.length ? effectiveExecutor(model, key) : {};
  for (const name of names) {
    const own = isMap(segment.executor) && typeof segment.executor[name] === 'string';
    fields.push([`executor.${name}`, exec[name], own ? ['segments', key, 'executor', name] : ['executor', name]]);
  }
  return fields;
}

/**
 * Editor warnings (they block nothing): a `{{ name | ... }}` that is not a
 * placeholder, for example another filter than default. A run leaves such
 * text as it is, so a pipeline saved before defaults existed runs unchanged.
 * And a name no run fills (placeholder_name): a bare one, a root that is not
 * inputs, run, secret or a segment, an unknown run field; a default would
 * hide the typo.
 */
export function placeholderSyntaxWarnings(model) {
  const out = [];
  const segments = isMap(model?.segments) ? model.segments : {};
  for (const [key, segment] of Object.entries(segments)) {
    if (!isMap(segment)) continue;
    for (const [field, value, path] of placeholderFields(model, key, segment)) {
      for (const bad of placeholderSyntaxProblems(value)) {
        if (!bad.blocking) out.push({ code: 'placeholder_syntax', message: `segment ${key}, ${field}: ${bad.message}`, path });
      }
      for (const name of placeholderNames(value)) {
        const [root, ...rest] = name.split('.');
        const known = rest.length > 0 && rest.every(Boolean) && (root === 'run'
          ? rest.length === 1 && PLACEHOLDER_RUN_FIELDS.includes(rest[0])
          : root === 'inputs' || root === 'secret' || Object.hasOwn(segments, root));
        if (!known) out.push({ code: 'placeholder_name', message: `segment ${key}, ${field}: {{ ${name} }} names no input, segment port or run field (${PLACEHOLDER_RUN_FIELDS.map((f) => `run.${f}`).join(', ')}), so no run fills it`, path });
      }
    }
  }
  return out;
}

export function checkPipelineModel(model, context = null) {
  if (!isMap(model)) return [{ code: 'shape', message: 'the pipeline model must be a map', path: [] }];
  const out = checkPipelineProperties(model, context);
  const add = (code, message, path) => out.push({ code, message, path });
  const schemas = isMap(model.schemas) ? model.schemas : {};
  for (const [name, schema] of Object.entries(schemas)) checkSchemaDef(schema, ['schemas', name], out);

  function checkPortList(list, path, owner, input = false) {
    const names = new Set();
    list.forEach((port, index) => {
      const at = [...path, index];
      out.push(...checkPortDef(port, { schemas, path: at, input }));
      if (!isMap(port) || typeof port.name !== 'string') return;
      if (names.has(port.name)) add('port_twice', `${owner} has the port ${port.name} twice`, at);
      names.add(port.name);
    });
  }
  const pipelineInputs = Array.isArray(model.inputs) ? model.inputs : [];
  checkPortList(pipelineInputs, ['inputs'], 'the pipeline', true);
  const inputPort = (name) => pipelineInputs.find((port) => isMap(port) && port.name === name) || null;

  const segments = isMap(model.segments) ? Object.entries(model.segments).filter(([, segment]) => isMap(segment)) : [];
  const segmentOf = new Map(segments);
  // Plain wires, source segment → the segments it feeds.
  const wires = new Map(segments.map(([key]) => [key, []]));

  for (const [key, segment] of segments) {
    const at = ['segments', key];
    if (segment.outputs !== undefined && !Array.isArray(segment.outputs)) add('shape', `segment ${key}: outputs must be a list of ports`, [...at, 'outputs']);
    else if (segment.outputs) {
      checkPortList(segment.outputs, [...at, 'outputs'], `segment ${key}`);
      for (const fixed of IMPLICIT_OUTPUTS[segment.type] || []) {
        const index = segment.outputs.findIndex((port) => isMap(port) && port.name === fixed.name);
        if (index !== -1) add('port_twice', `segment ${key}: a ${segment.type} segment always has the output ${fixed.name}; it cannot be declared again`, [...at, 'outputs', index]);
      }
    }

    if (segment.inputs !== undefined && !isMap(segment.inputs)) {
      add('shape', `segment ${key}: inputs must be a map, one entry per input port`, [...at, 'inputs']);
    }
    for (const [name, raw] of Object.entries(isMap(segment.inputs) ? segment.inputs : {})) {
      const here = [...at, 'inputs', name];
      const label = `segment ${key}, input ${name}`;
      if (!PORT_NAME_RE.test(name)) add('port_name', `${label}: a port name has letters, digits, - and _, starting with a letter or _`, here);
      const input = readSegmentInput(raw);
      for (const problem of input.problems) add(problem.code, `${label}: ${problem.message}`, [...here, ...problem.at]);
      const declared = input.port && input.port.type !== undefined ? { name, ...input.port } : null;
      // A literal is checked only against a port written without problems.
      let declaredOk = false;
      if (input.port) {
        if (declared) {
          const found = [];
          checkPortShape(declared, { schemas, path: here, named: false, keys: PORT_KEYS }, found);
          declaredOk = found.length === 0;
          for (const problem of found) out.push({ ...problem, message: `segment ${key}: ${problem.message}` });
        } else {
          if (input.port.required !== undefined && typeof input.port.required !== 'boolean') add('port_shape', `${label}: required must be true or false`, [...here, 'required']);
          if (input.port.constraints !== undefined || input.port.schema !== undefined || input.port.items !== undefined) {
            add('port_type', `${label}: constraints need the port's type`, here);
          }
        }
      }
      const { source } = input;
      let sourcePort = null;
      if (source.kind === 'input') {
        sourcePort = inputPort(source.name);
        if (!sourcePort) add('wire_unknown_input', `${label}: the pipeline has no input ${source.name}`, here);
      } else if (source.kind === 'segment') {
        const from = segmentOf.get(source.segment);
        if (!from) {
          add('wire_unknown_segment', `${label}: no segment is named ${source.segment} (a literal text of the shape name.name is written as { value: ... })`, here);
        } else {
          wires.get(source.segment).push({ to: key, path: here });
          // A pipeline segment's outputs are its child's: the save checks them (call_output_*).
          if (from.type !== PIPELINE_SEGMENT_TYPE) {
            sourcePort = segmentOutputPorts(from, model).find((port) => port.name === source.port) || null;
            if (!sourcePort) add('wire_unknown_port', `${label}: segment ${source.segment} has no output ${source.port}`, here);
          }
        }
      } else if (source.kind === 'control') {
        const control = declaredControl(model, source.name);
        if (!control) add('wire_unknown_control', `${label}: the pipeline declares no control ${source.name} under controls:`, here);
        else sourcePort = { name: source.name, type: controlPortType(control.type) };
      } else if (source.kind === 'literal') {
        if (declared && declaredOk) {
          for (const problem of checkPortValue(declared, source.value, { schemas })) add('port_value', `${label}: the value does not fit: ${problem.message}`, here);
        }
      } else if (!source.broken && input.port.required !== false && input.port.default === undefined) {
        add('input_unwired', `${label}: a required input must be wired (from), given a value or have a default`, here);
      }
      if (sourcePort && declared && PORT_TYPES.includes(declared.type) && PORT_TYPES.includes(sourcePort.type) && !portTypesMatch(sourcePort, declared)) {
        add('wire_type', `${label}: it takes ${portTypeText(declared)}, but ${typeof raw === 'string' ? raw : raw.from} gives ${portTypeText(sourcePort)}`, here);
      }
    }
  }

  // {{ inputs.<port> }} reads the segment's own input ports, never the
  // pipeline's: each one its prompt, its placeholder fields or its executor's
  // cwd uses must be mapped under its inputs:.
  for (const [key, segment] of segments) {
    const mapped = new Set(isMap(segment.inputs) ? Object.keys(segment.inputs) : []);
    for (const [field, value, path] of placeholderFields(model, key, segment)) {
      // Only a bad default blocks; other filters are warnings (placeholderSyntaxWarnings).
      for (const bad of placeholderSyntaxProblems(value)) if (bad.blocking) add('placeholder_syntax', `segment ${key}, ${field}: ${bad.message}`, path);
      // A default covers a missing value, not a wiring mistake: still unmapped.
      for (const name of placeholderNames(value)) {
        const [root, port] = name.split('.');
        if (root !== 'inputs' || (port && mapped.has(port))) continue;
        const hint = port ? ` (map it under inputs:, e.g. ${port}: inputs.${port})` : '';
        add('placeholder_unmapped', `segment ${key}, ${field}: {{ ${name} }} names no input of this segment${hint}`, path);
      }
    }
  }

  // Cycles through plain wires: each one is told once, at the wire that closes it.
  const state = new Map();
  const stack = [];
  const visit = (key) => {
    state.set(key, 'open');
    stack.push(key);
    for (const wire of wires.get(key)) {
      const seen = state.get(wire.to);
      if (seen === 'open') {
        const loop = [...stack.slice(stack.indexOf(wire.to)), wire.to];
        add('wire_cycle', `the wires form a cycle (${loop.join(' → ')}): a run goes back only through a route (on:, when:, failure.then), never through a plain wire`, wire.path);
      } else if (!seen) visit(wire.to);
    }
    stack.pop();
    state.set(key, 'done');
  };
  for (const [key] of segments) {
    if (!state.has(key)) visit(key);
  }
  // Fan-out and join: bodies, joins, wires and routes across them.
  out.push(...checkFanouts(model, { readInput: readSegmentInput, sourcePortOf: (key, raw) => wiredSourcePort(model, raw) }));
  out.push(...checkFinally(model));
  // The pipeline's outputs; those read from a pipeline segment only for their shape here.
  out.push(...checkPipelineOutputs(model, {
    helpers: { readInput: readSegmentInput, outputPorts: segmentOutputPorts, checkPortDef, checkPortValue, portTypesMatch, portTypeText },
  }));
  return out;
}
