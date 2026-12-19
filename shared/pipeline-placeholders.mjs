'use strict';

// Placeholders in a pipeline's values (plan S1.2, S4): a segment's prompt, an
// http segment's url, headers and body, a script's argv, the executor's cwd.
//
//   {{ inputs.<port>[.<path>] }}       a pipeline input
//   {{ <segment>.<port>[.<path>] }}    an output of an upstream segment
//   {{ run.id }}  {{ run.marker }}     the run
//   {{ secret.<NAME> }}                a value of the relay's secret store,
//                                      only where the caller passes a resolver
//                                      (an http segment's url, headers, body)
//
// A name is [A-Za-z0-9_.-]+, spaces inside the braces are allowed. Nothing
// else is evaluated. The text is filled in one pass: a filled value is never
// scanned again, so a value that holds `{{ ... }}` stays as it is (an
// upstream output cannot pull in a secret or another port).
//
// A value renders as text: a string as it is, a number or boolean as
// written, a file or folder ref ({ relay, path, ... }) as its `path`, a list
// of refs as their paths one per line, anything else as JSON. The caller
// hands in a scope whose refs are already local paths on the relay that runs
// the step. A placeholder that cannot be filled stays in the text as it was
// and is reported in `problems`; the caller decides whether that fails the
// step.
//
// No dependency and no Node API, so the browser can load this file too.

const PLACEHOLDER_SOURCE = '\\{\\{\\s*([A-Za-z0-9_.-]+)\\s*\\}\\}';
// Same as server/services/relay-secret-service.mjs (its test keeps them equal).
export const PLACEHOLDER_SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
export const PLACEHOLDER_PROBLEMS = Object.freeze({
  unknown: 'placeholder_unknown',
  secretNotAllowed: 'secret_not_allowed',
  secretName: 'secret_name',
  secretMissing: 'secret_missing',
});

const RUN_FIELDS = new Set(['id', 'marker']);
const MAX_DEPTH = 64;

/** A fresh global pattern (a shared one would carry its lastIndex). */
export function placeholderPattern() {
  return new RegExp(PLACEHOLDER_SOURCE, 'g');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A file or folder ref: { relay, path, ... }. */
export function isFileRef(value) {
  return isPlainObject(value) && typeof value.path === 'string' && typeof value.relay === 'string';
}

/** The text a value fills in, or undefined when it has none. */
export function renderPlaceholderValue(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined;
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (isFileRef(value)) return value.path;
  if (Array.isArray(value) && value.length && value.every(isFileRef)) return value.map((ref) => ref.path).join('\n');
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : undefined;
  } catch {
    return undefined;
  }
}

function walk(value, parts) {
  let at = value;
  for (const part of parts) {
    if (Array.isArray(at)) {
      if (!/^\d+$/.test(part)) return undefined;
      at = at[Number(part)];
    } else if (isPlainObject(at)) {
      if (!Object.hasOwn(at, part)) return undefined;
      at = at[part];
    } else {
      return undefined;
    }
  }
  return at;
}

/**
 * The value a name stands for in `scope` ({ inputs, upstream: { <segment>:
 * { <port>: value } }, run: { id, marker } }), or undefined. Not for secrets.
 */
export function lookupPlaceholder(name, scope = {}) {
  const parts = String(name ?? '').split('.');
  if (parts.some((part) => !part)) return undefined;
  const [root, ...rest] = parts;
  if (root === 'secret') return undefined;
  if (root === 'inputs') return rest.length ? walk(scope?.inputs, rest) : undefined;
  if (root === 'run') return rest.length === 1 && RUN_FIELDS.has(rest[0]) ? walk(scope?.run, rest) : undefined;
  return rest.length ? walk(scope?.upstream, parts) : undefined;
}

function eachString(value, visit, depth = 0) {
  if (typeof value === 'string') { visit(value); return; }
  if (depth >= MAX_DEPTH) return;
  if (Array.isArray(value)) { for (const item of value) eachString(item, visit, depth + 1); return; }
  if (isPlainObject(value)) for (const item of Object.values(value)) eachString(item, visit, depth + 1);
}

/** The placeholder names in a value (strings, lists, map values), each once, in order. */
export function placeholderNames(value) {
  const names = [];
  const seen = new Set();
  eachString(value, (text) => {
    for (const match of text.matchAll(placeholderPattern())) {
      if (!seen.has(match[1])) { seen.add(match[1]); names.push(match[1]); }
    }
  });
  return names;
}

/** The secret names a value refers to ({{ secret.NAME }}), each once, valid or not. */
export function secretPlaceholderNames(value) {
  return placeholderNames(value)
    .filter((name) => name.startsWith('secret.'))
    .map((name) => name.slice('secret.'.length));
}

/**
 * Fills the placeholders of a value: a string, or lists and maps of them
 * (map keys stay as they are; other values pass through).
 *
 * @param {*} value
 * @param {object} scope   { inputs, upstream, run }
 * @param {object} [options]
 * @param {Function|null} [options.secret]  (NAME) => the value, or undefined
 *   when not set; without it `{{ secret.NAME }}` is a problem.
 * @returns {{ value: *, problems: Array<{code, name, message}>, used: string[] }}
 */
export function fillPlaceholders(value, scope = {}, { secret = null } = {}) {
  const problems = [];
  const reported = new Set();
  const used = [];
  const usedSeen = new Set();
  const problem = (code, name, message) => {
    const key = `${code}\u0000${name}`;
    if (reported.has(key)) return;
    reported.add(key);
    problems.push({ code, name, message });
  };
  const resolve = (name) => {
    if (name.startsWith('secret.')) {
      const secretName = name.slice('secret.'.length);
      if (typeof secret !== 'function') {
        problem(PLACEHOLDER_PROBLEMS.secretNotAllowed, name, 'secrets are filled only in an http segment\'s url, headers and body');
        return undefined;
      }
      if (!PLACEHOLDER_SECRET_NAME.test(secretName)) {
        problem(PLACEHOLDER_PROBLEMS.secretName, name, `${secretName} is not a secret name (a capital letter, then capital letters, digits or _)`);
        return undefined;
      }
      const text = secret(secretName);
      if (typeof text !== 'string') {
        problem(PLACEHOLDER_PROBLEMS.secretMissing, name, `secret ${secretName} is not set`);
        return undefined;
      }
      return text;
    }
    const text = renderPlaceholderValue(lookupPlaceholder(name, scope));
    if (text === undefined) problem(PLACEHOLDER_PROBLEMS.unknown, name, `{{ ${name} }} has no value in this run`);
    return text;
  };
  const fillText = (text) => text.replace(placeholderPattern(), (whole, name) => {
    const filled = resolve(name);
    if (filled === undefined) return whole;
    if (!usedSeen.has(name)) { usedSeen.add(name); used.push(name); }
    return filled;
  });
  const fill = (item, depth) => {
    if (typeof item === 'string') return fillText(item);
    if (depth >= MAX_DEPTH) return item;
    if (Array.isArray(item)) return item.map((entry) => fill(entry, depth + 1));
    if (isPlainObject(item)) {
      const out = {};
      for (const [key, entry] of Object.entries(item)) {
        Object.defineProperty(out, key, { value: fill(entry, depth + 1), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return item;
  };
  return { value: fill(value, 0), problems, used };
}
