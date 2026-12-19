'use strict';

// A branch segment's conditions (plan S4.3): `when:` rules, each
// `{ if, then }`, tried in order, then `else`.
//
//   if: "<port>[.<path>] <op> <literal>"
//
//   ==  !=               JSON equality with the literal
//   <  <=  >  >=         numbers only; anything else does not match
//   contains             a substring of a text, or an element of a list
//   matches /re/flags    a regular expression (flags i, m, s, u), at most
//                        200 characters, no backreferences and no quantified
//                        group that holds a quantifier; the input is cut at
//                        4 000 characters. A pattern can still backtrack
//                        badly ((a|a)*, \d*\d*x), so the relay runs the
//                        match through a time-boxed matcher (the `match`
//                        option; pipeline-segments.mjs) and fails the branch
//                        when it runs out of time
//   exists               not missing and not null (no literal)
//
// The literal is JSON (a number, "a string", true, false, null) or a bare
// word, read as a string. Nothing is evaluated as code. The property check
// uses conditionProblem() so a bad `if` is refused when the pipeline is
// saved; the branch handler uses pickBranchRoute() at run time.
//
// No dependency but the placeholder lookup and no Node API, so the browser
// can load this file too.

import { lookupPlaceholder } from './pipeline-placeholders.mjs';

export const CONDITION_OPS = Object.freeze(['==', '!=', '<', '<=', '>', '>=', 'contains', 'matches', 'exists']);
export const CONDITION_LIMITS = Object.freeze({ patternMax: 200, inputMax: 4000, textMax: 1000 });

const NAME = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
const SYMBOL_FORM = new RegExp(`^(${NAME})\\s*(==|!=|<=|>=|<|>)\\s*(\\S.*)$`);
const WORD_FORM = new RegExp(`^(${NAME})\\s+(contains|matches)\\s+(\\S.*)$`);
const EXISTS_FORM = new RegExp(`^(${NAME})\\s+exists$`);
const REGEX_FLAGS = /^[imsu]*$/;

function fail(error) {
  return { ok: false, error };
}

function parseLiteral(text) {
  if (/^["\d-]/.test(text) || text === 'true' || text === 'false' || text === 'null') {
    let value;
    try { value = JSON.parse(text); } catch { return fail(`${text} is not a JSON value; quote a text ("...")`); }
    if (value !== null && typeof value === 'object') return fail('the literal is a number, a quoted text, true, false or null');
    return { ok: true, value };
  }
  if (/^[[{]/.test(text)) return fail('the literal is a number, a quoted text, true, false or null');
  if (/\s/.test(text)) return fail(`quote a text with spaces: "${text}"`);
  return { ok: true, value: text };
}

// Refuses what can backtrack badly: a backreference, or a quantified group
// that holds a quantifier ((a+)+, (\w*)*, (x{2,}){3}).
function regexProblem(source) {
  if (/\\[1-9]|\\k</.test(source)) return 'backreferences are not allowed';
  const groups = [];
  let inClass = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '\\') { i += 1; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') { groups.push(false); continue; }
    const isQuantifier = ch === '*' || ch === '+' || ch === '{' || (ch === '?' && i > 0 && source[i - 1] !== '(');
    if (ch === ')') {
      const held = groups.pop();
      const next = source[i + 1];
      if (held && (next === '*' || next === '+' || next === '{')) return 'a quantified group may not hold a quantifier';
      if (groups.length && held) groups[groups.length - 1] = true;
      continue;
    }
    if (isQuantifier && groups.length) groups[groups.length - 1] = true;
  }
  return null;
}

function parseRegex(text) {
  const match = /^\/(.*)\/([A-Za-z]*)$/s.exec(text);
  if (!match) return fail('matches takes /pattern/flags');
  const [, source, flags] = match;
  if (!source) return fail('the pattern is empty');
  if (source.length > CONDITION_LIMITS.patternMax) return fail(`the pattern is longer than ${CONDITION_LIMITS.patternMax} characters`);
  if (!REGEX_FLAGS.test(flags)) return fail('the flags may only be i, m, s and u');
  const problem = regexProblem(source);
  if (problem) return fail(problem);
  try {
    return { ok: true, regex: new RegExp(source, flags) };
  } catch {
    return fail('the pattern is not a valid regular expression');
  }
}

// `relay <name> online|offline`: exactly three words, the state last. A name
// that is an operator word (relay contains online) stays a port condition.
const RELAY_FORM = /^relay\s+(\S+)\s+(online|offline)$/;
const RELAY_NAME_MAX = 100;

/**
 * `relay <name> online|offline` → { relay, online } (online: true for the
 * `online` form), or null for any other text. The relay's live state is the
 * relay's to say; evaluateCondition reads it through `relayOnline`.
 */
export function parseRelayCondition(text) {
  const match = typeof text === 'string' ? RELAY_FORM.exec(text.trim()) : null;
  if (!match || CONDITION_OPS.includes(match[1]) || [...match[1]].length > RELAY_NAME_MAX) return null;
  return { relay: match[1], online: match[2] === 'online' };
}

/** The relay names the `relay … online|offline` conditions among `texts` name, each once (first spelling kept). */
export function conditionRelayNames(texts) {
  const seen = new Map();
  for (const text of Array.isArray(texts) ? texts : []) {
    const found = parseRelayCondition(text);
    if (found && !seen.has(found.relay.toLowerCase())) seen.set(found.relay.toLowerCase(), found.relay);
  }
  return [...seen.values()];
}

/** `{ ok: true, condition: { port, path, op, value?, regex? } }` (a relay condition: { op: 'relay', relay, online }), or `{ ok: false, error }`. */
export function parseCondition(text) {
  if (typeof text !== 'string' || !text.trim()) return fail('the condition is empty');
  const source = text.trim();
  if (source.length > CONDITION_LIMITS.textMax) return fail(`the condition is longer than ${CONDITION_LIMITS.textMax} characters`);
  const relay = parseRelayCondition(source);
  if (relay) return { ok: true, condition: { op: 'relay', ...relay } };
  let match = EXISTS_FORM.exec(source);
  if (match) return { ok: true, condition: { name: match[1], op: 'exists' } };
  match = SYMBOL_FORM.exec(source) || WORD_FORM.exec(source);
  if (!match) return fail('write "<port>[.<path>] <op> <literal>", op one of ' + CONDITION_OPS.join(' '));
  const [, name, op, rest] = match;
  if (op === 'matches') {
    const parsed = parseRegex(rest.trim());
    return parsed.ok ? { ok: true, condition: { name, op, regex: parsed.regex } } : parsed;
  }
  const literal = parseLiteral(rest.trim());
  if (!literal.ok) return literal;
  if (['<', '<=', '>', '>='].includes(op) && typeof literal.value !== 'number') return fail(`${op} compares numbers; the literal is not one`);
  return { ok: true, condition: { name, op, value: literal.value } };
}

/** The error of a condition, or null when it parses (for the property check). */
export function conditionProblem(text) {
  const parsed = parseCondition(text);
  return parsed.ok ? null : parsed.error;
}

function sameJson(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}

const plainMatch = (regex, input) => {
  regex.lastIndex = 0;
  return regex.test(input);
};

/**
 * Whether a parsed condition holds for the branch's inputs ({ port: value }).
 * `match(regex, input)` answers a `matches` (default: the regex's own test,
 * not time-boxed); it may throw, and so does this function then.
 * `relayOnline(name)` answers a relay condition: true, false, or anything
 * else for a state it does not know, which throws.
 */
export function evaluateCondition(condition, inputs, { match = plainMatch, relayOnline = null } = {}) {
  if (condition.op === 'relay') {
    const online = typeof relayOnline === 'function' ? relayOnline(condition.relay) : undefined;
    if (typeof online !== 'boolean') throw new Error(`the state of relay ${condition.relay} is not known here`);
    return online === condition.online;
  }
  const value = lookupPlaceholder(`inputs.${condition.name}`, { inputs });
  switch (condition.op) {
    case 'exists': return value !== undefined && value !== null;
    case '==': return sameJson(value, condition.value);
    case '!=': return !sameJson(value, condition.value);
    case '<': return typeof value === 'number' && value < condition.value;
    case '<=': return typeof value === 'number' && value <= condition.value;
    case '>': return typeof value === 'number' && value > condition.value;
    case '>=': return typeof value === 'number' && value >= condition.value;
    case 'contains':
      if (typeof value === 'string') return typeof condition.value === 'string' && value.includes(condition.value);
      if (Array.isArray(value)) return value.some((item) => sameJson(item, condition.value));
      return false;
    case 'matches':
      if (typeof value !== 'string') return false;
      return match(condition.regex, value.slice(0, CONDITION_LIMITS.inputMax)) === true;
    default: return false;
  }
}

/**
 * The route of a branch: the `then` of the first rule whose `if` holds, else
 * `elseRoute`, else null. `{ route, rule }` (rule: its index, or 'else', or
 * null), or `{ route: null, rule: null, error }` for a rule that does not
 * parse (the property check refuses those before a run) or whose match
 * failed (a time-boxed `match` that ran out of time).
 */
export function pickBranchRoute(rules, elseRoute, inputs, { match = plainMatch, relayOnline = null } = {}) {
  const list = Array.isArray(rules) ? rules : [];
  for (let index = 0; index < list.length; index += 1) {
    const parsed = parseCondition(list[index]?.if);
    if (!parsed.ok) return { route: null, rule: null, error: `when ${index + 1}: ${parsed.error}` };
    let holds;
    try {
      holds = evaluateCondition(parsed.condition, inputs, { match, relayOnline });
    } catch (error) {
      return { route: null, rule: null, error: `when ${index + 1}: ${error?.message || 'the match failed'}` };
    }
    if (holds) return { route: list[index].then ?? null, rule: index };
  }
  if (elseRoute !== undefined && elseRoute !== null && elseRoute !== '') return { route: elseRoute, rule: 'else' };
  return { route: null, rule: null };
}
