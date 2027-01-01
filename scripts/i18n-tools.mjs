/**
 * OAR's i18n tooling: the extractor (en.json from the code), the bundler (one
 * catalog per language) and the gate's checks. No dependency and no parser:
 * a small hand-written tokenizer reads JavaScript, a small tag scanner reads
 * index.html, one file at a time.
 *
 * The pure parts take text and maps, so the tests drive them with fixtures;
 * loadRepoState() and the write helpers are the only file-system parts.
 *
 *   pnpm run i18n:extract [--area <key>]   en.json from the code, then the bundles
 *   pnpm run i18n:bundle                   dist/<lang>.json from the area catalogs
 *   pnpm run i18n:check                    the gate (server/public/app/i18n-gate.test.mjs)
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  PLURAL_SUFFIXES,
  PSEUDO_LOCALE,
  TRANSLATED_LOCALES,
  catalogFileName,
  createTranslator,
  placeholderNames,
  pluralCategoriesOf,
} from '../server/public/app/i18n-core.mjs';
import { RULE_LEVEL, lintTranslation } from './i18n-rules.mjs';
import { isAllowed } from './i18n-stay.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEB_CATALOG_ROOT = 'server/public/app/i18n';
export const SERVER_CATALOG_ROOT = 'server/i18n';
export const BUNDLE_ROOT = 'server/public/app/i18n/dist';
export const AREAS_FILE = 'server/public/app/i18n/areas.mjs';
export const LANGS = Object.freeze(TRANSLATED_LOCALES.map(catalogFileName));
export const LANG_LOCALE = Object.freeze(Object.fromEntries(TRANSLATED_LOCALES.map((locale) => [catalogFileName(locale), locale])));
export const IGNORE_MARK = 'i18n-ignore:';

const KEY_SEGMENT = /^[a-z][a-zA-Z0-9]*$/;
const CALLS = Object.freeze({
  t: { kind: 'text', skip: 0 },
  tHtml: { kind: 'html', skip: 0 },
  tp: { kind: 'plural', skip: 0 },
  tServer: { kind: 'text', skip: 1 },
  tpServer: { kind: 'plural', skip: 1 },
});

// ─── Tokenizer ───────────────────────────────────────────────────────────────

const KEYWORDS_BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof']);
const PUNCT_NO_REGEX = new Set([')', ']']);

function isIdStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 36 || code === 95 || code > 127;
}
function isIdPart(code) {
  return isIdStart(code) || (code >= 48 && code <= 57);
}
function isSpace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12 || code === 0xa0 || code === 0xfeff || code === 0x2028 || code === 0x2029;
}

function cookEscape(source, i) {
  // source[i] is the character after the backslash; returns [text, next index].
  const ch = source[i];
  switch (ch) {
    case 'n': return ['\n', i + 1];
    case 't': return ['\t', i + 1];
    case 'r': return ['\r', i + 1];
    case 'b': return ['\b', i + 1];
    case 'f': return ['\f', i + 1];
    case 'v': return ['\v', i + 1];
    case '0': return ['\0', i + 1];
    case '\r': return ['', source[i + 1] === '\n' ? i + 2 : i + 1];
    case '\n': return ['', i + 1];
    case 'x': return [String.fromCharCode(parseInt(source.slice(i + 1, i + 3), 16)), i + 3];
    case 'u': {
      if (source[i + 1] === '{') {
        const end = source.indexOf('}', i + 2);
        return [String.fromCodePoint(parseInt(source.slice(i + 2, end), 16)), end + 1];
      }
      return [String.fromCharCode(parseInt(source.slice(i + 1, i + 5), 16)), i + 5];
    }
    default: return [ch ?? '', i + 1];
  }
}

/**
 * JavaScript source → tokens: { type, value, start, line }.
 * Types: id, num, str (value cooked), tpl (a template without substitutions,
 * value cooked), tplStart / tplMid / tplEnd (the static parts of one with
 * substitutions; the expressions' tokens come between them), regex, punct.
 * Comments are not tokens; lines with `// i18n-ignore: <reason>` are listed
 * in `ignoreLines` (1-based).
 */
export function tokenize(source) {
  const tokens = [];
  const ignoreLines = new Set();
  const length = source.length;
  let i = 0;
  let line = 1;
  // One entry per template whose ${…} we are in: the brace depth inside it.
  const templateDepth = [];
  const prevSignificant = () => tokens[tokens.length - 1];
  const regexAllowed = () => {
    const prev = prevSignificant();
    if (!prev) return true;
    if (prev.type === 'punct') return !PUNCT_NO_REGEX.has(prev.value);
    if (prev.type === 'id') return KEYWORDS_BEFORE_REGEX.has(prev.value);
    return prev.type === 'tplStart' || prev.type === 'tplMid';
  };
  const countLines = (from, to) => {
    for (let k = from; k < to; k += 1) if (source.charCodeAt(k) === 10) line += 1;
  };

  // Reads template text from `from` (just past ` or }); returns the next index.
  const readTemplate = (from, startType) => {
    let text = '';
    let j = from;
    const startLine = line;
    while (j < length) {
      const ch = source[j];
      if (ch === '\\') {
        const [cooked, next] = cookEscape(source, j + 1);
        text += cooked;
        countLines(j, next);
        j = next;
        continue;
      }
      if (ch === '`') {
        tokens.push({ type: startType === 'start' ? 'tpl' : 'tplEnd', value: text, start: from, line: startLine });
        return j + 1;
      }
      if (ch === '$' && source[j + 1] === '{') {
        tokens.push({ type: startType === 'start' ? 'tplStart' : 'tplMid', value: text, start: from, line: startLine });
        templateDepth.push(0);
        return j + 2;
      }
      if (ch === '\n') line += 1;
      text += ch;
      j += 1;
    }
    tokens.push({ type: startType === 'start' ? 'tpl' : 'tplEnd', value: text, start: from, line: startLine });
    return length;
  };

  while (i < length) {
    const code = source.charCodeAt(i);
    if (isSpace(code)) {
      if (code === 10) line += 1;
      i += 1;
      continue;
    }
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      let end = source.indexOf('\n', i);
      if (end < 0) end = length;
      if (source.slice(i + 2, end).includes(IGNORE_MARK)) ignoreLines.add(line);
      i = end;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      let end = source.indexOf('*/', i + 2);
      end = end < 0 ? length : end + 2;
      if (source.slice(i, end).includes(IGNORE_MARK)) ignoreLines.add(line);
      countLines(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let text = '';
      let j = i + 1;
      const startLine = line;
      while (j < length && source[j] !== ch && source[j] !== '\n') {
        if (source[j] === '\\') {
          const [cooked, next] = cookEscape(source, j + 1);
          text += cooked;
          countLines(j, next);
          j = next;
          continue;
        }
        text += source[j];
        j += 1;
      }
      tokens.push({ type: 'str', value: text, start: i, line: startLine });
      i = j + 1;
      continue;
    }
    if (ch === '`') {
      i = readTemplate(i + 1, 'start');
      continue;
    }
    if (templateDepth.length && (ch === '{' || ch === '}')) {
      if (ch === '{') {
        templateDepth[templateDepth.length - 1] += 1;
      } else if (templateDepth[templateDepth.length - 1] === 0) {
        templateDepth.pop();
        i = readTemplate(i + 1, 'mid');
        continue;
      } else {
        templateDepth[templateDepth.length - 1] -= 1;
      }
      tokens.push({ type: 'punct', value: ch, start: i, line });
      i += 1;
      continue;
    }
    if (ch === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < length && source[j] !== '\n') {
        const c = source[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) break;
        j += 1;
      }
      j += 1;
      while (j < length && isIdPart(source.charCodeAt(j))) j += 1;
      tokens.push({ type: 'regex', value: source.slice(i, j), start: i, line });
      i = j;
      continue;
    }
    if (isIdStart(code)) {
      let j = i + 1;
      while (j < length && isIdPart(source.charCodeAt(j))) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), start: i, line });
      i = j;
      continue;
    }
    if (code >= 48 && code <= 57) {
      let j = i + 1;
      while (j < length && (isIdPart(source.charCodeAt(j)) || source[j] === '.')) j += 1;
      tokens.push({ type: 'num', value: source.slice(i, j), start: i, line });
      i = j;
      continue;
    }
    if (ch === '.' && source[i + 1] === '.' && source[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...', start: i, line });
      i += 3;
      continue;
    }
    if (ch === '?' && source[i + 1] === '.') {
      tokens.push({ type: 'punct', value: '?.', start: i, line });
      i += 2;
      continue;
    }
    if (ch === '=' && source[i + 1] === '>') {
      tokens.push({ type: 'punct', value: '=>', start: i, line });
      i += 2;
      continue;
    }
    tokens.push({ type: 'punct', value: ch, start: i, line });
    i += 1;
  }
  return { tokens, ignoreLines };
}

const OPENERS = { '(': ')', '[': ']', '{': '}' };

/** The arguments of the call whose `(` is tokens[open]: [token lists], and the index past `)`. */
export function callArguments(tokens, open) {
  const args = [];
  let current = [];
  let depth = 0;
  for (let k = open + 1; k < tokens.length; k += 1) {
    const token = tokens[k];
    const isPunct = token.type === 'punct';
    if (token.type === 'tplStart') depth += 1;
    if (token.type === 'tplEnd') depth -= 1;
    if (isPunct && OPENERS[token.value]) depth += 1;
    if (isPunct && (token.value === ')' || token.value === ']' || token.value === '}')) {
      if (depth === 0 && token.value === ')') {
        if (current.length) args.push(current);
        return { args, end: k + 1 };
      }
      depth -= 1;
    }
    if (isPunct && token.value === ',' && depth === 0) {
      args.push(current);
      current = [];
      continue;
    }
    current.push(token);
  }
  return { args, end: tokens.length };
}

function literalOf(arg) {
  if (arg?.length === 1 && (arg[0].type === 'str' || arg[0].type === 'tpl')) return arg[0].value;
  return undefined;
}

/** `{ one: '…', other: '…' }` → its forms, or undefined when it is not all literals. */
function formsOf(arg) {
  if (!arg?.length || arg[0].value !== '{' || arg[arg.length - 1].value !== '}') return undefined;
  const forms = {};
  const inner = arg.slice(1, -1);
  let k = 0;
  while (k < inner.length) {
    const name = inner[k];
    const colon = inner[k + 1];
    const value = inner[k + 2];
    if (!name || (name.type !== 'id' && name.type !== 'str') || colon?.value !== ':' || !value || (value.type !== 'str' && value.type !== 'tpl')) return undefined;
    forms[name.value] = value.value;
    k += 3;
    if (k < inner.length) {
      if (inner[k].value !== ',') return undefined;
      k += 1;
    }
  }
  return forms;
}

/**
 * The t*() calls of a JavaScript file: { key, english | forms, kind, file,
 * line, problem? }. A call whose key is not a literal is { dynamic: true }.
 * A call on a line marked `// i18n-ignore: <reason>` is left out (the keys
 * of static markup that applyI18n passes on, say).
 */
export function extractFromJs(source, file = '') {
  const { tokens, ignoreLines } = tokenize(source);
  const found = [];
  for (let k = 0; k < tokens.length - 1; k += 1) {
    const token = tokens[k];
    if (token.type !== 'id' || !Object.hasOwn(CALLS, token.value) || ignoreLines.has(token.line)) continue;
    const next = tokens[k + 1];
    if (next.type !== 'punct' || next.value !== '(') continue;
    const prev = tokens[k - 1];
    if (prev && ((prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) || (prev.type === 'id' && prev.value === 'function'))) continue;
    const spec = CALLS[token.value];
    const { args } = callArguments(tokens, k + 1);
    const keyArg = args[spec.skip];
    const textArg = args[spec.skip + 1];
    const key = literalOf(keyArg);
    const entry = { fn: token.value, kind: spec.kind, file, line: token.line };
    if (key === undefined) {
      found.push({ ...entry, dynamic: true, keyHint: keyArg?.[0]?.type === 'tplStart' ? keyArg[0].value : '' });
      continue;
    }
    entry.key = key;
    if (spec.kind === 'plural') {
      const forms = formsOf(textArg);
      if (!forms) entry.problem = 'its English forms are not an object of literal strings';
      else entry.forms = forms;
    } else {
      const english = literalOf(textArg);
      if (english === undefined) entry.problem = 'its English is not a literal string';
      else entry.english = english;
    }
    found.push(entry);
  }
  return found;
}

// ─── index.html ──────────────────────────────────────────────────────────────

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', '#39': "'" };
export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (whole, name) => {
    if (name[0] === '#') {
      const value = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function collapse(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** Parses one tag's attributes from `text` (between the name and `>`). */
function parseAttributes(text) {
  const attrs = new Map();
  let i = 0;
  while (i < text.length) {
    while (i < text.length && isSpace(text.charCodeAt(i))) i += 1;
    let j = i;
    while (j < text.length && !isSpace(text.charCodeAt(j)) && text[j] !== '=' && text[j] !== '/' && text[j] !== '>') j += 1;
    const name = text.slice(i, j).toLowerCase();
    if (!name) { i = j + 1; continue; }
    while (j < text.length && isSpace(text.charCodeAt(j))) j += 1;
    let value = '';
    if (text[j] === '=') {
      j += 1;
      while (j < text.length && isSpace(text.charCodeAt(j))) j += 1;
      const quote = text[j];
      if (quote === '"' || quote === "'") {
        const end = text.indexOf(quote, j + 1);
        value = text.slice(j + 1, end < 0 ? text.length : end);
        j = end < 0 ? text.length : end + 1;
      } else {
        let end = j;
        while (end < text.length && !isSpace(text.charCodeAt(end)) && text[end] !== '>') end += 1;
        value = text.slice(j, end);
        j = end;
      }
    }
    attrs.set(name, decodeEntities(value));
    i = j;
  }
  return attrs;
}

const RAW_TEXT_TAGS = new Set(['script', 'style', 'template-raw']);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
export const TRANSLATED_ATTRIBUTES = Object.freeze(['title', 'placeholder', 'aria-label', 'alt']);

/**
 * Walks an HTML text: onTag({ name, attrs, start, end, line }) for each open
 * tag, onText({ text, parent, line }) for each text between tags (outside
 * script and style). Comments `<!-- i18n-ignore -->` are skipped like others.
 */
export function walkHtml(source, { onTag = () => {}, onText = () => {} } = {}) {
  const stack = [];
  let lower = null;
  let i = 0;
  let line = 1;
  const advance = (to) => {
    for (let k = i; k < to; k += 1) if (source.charCodeAt(k) === 10) line += 1;
    i = to;
  };
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    const textEnd = lt < 0 ? source.length : lt;
    if (textEnd > i) {
      const text = source.slice(i, textEnd);
      onText({ text, parent: stack[stack.length - 1] || null, line });
      advance(textEnd);
    }
    if (lt < 0) break;
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      advance(end < 0 ? source.length : end + 3);
      continue;
    }
    if (source[lt + 1] === '!' || source[lt + 1] === '?') {
      const end = source.indexOf('>', lt);
      advance(end < 0 ? source.length : end + 1);
      continue;
    }
    const closing = source[lt + 1] === '/';
    let j = lt + (closing ? 2 : 1);
    while (j < source.length && isIdPart(source.charCodeAt(j)) || source[j] === '-') j += 1;
    const name = source.slice(lt + (closing ? 2 : 1), j).toLowerCase();
    if (!name) {
      onText({ text: '<', parent: stack[stack.length - 1] || null, line });
      advance(lt + 1);
      continue;
    }
    // The tag's end: the first `>` outside a quoted attribute value.
    let k = j;
    let quote = '';
    while (k < source.length) {
      const c = source[k];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      k += 1;
    }
    const tagLine = line;
    if (closing) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s].name === name) { stack.length = s; break; }
      }
      advance(k + 1);
      continue;
    }
    const attrs = parseAttributes(source.slice(j, k));
    const tag = { name, attrs, start: lt, contentStart: k + 1, line: tagLine };
    onTag(tag);
    advance(k + 1);
    if (RAW_TEXT_TAGS.has(name)) {
      lower ??= source.toLowerCase();
      const end = lower.indexOf(`</${name}`, i);
      advance(end < 0 ? source.length : end);
      continue;
    }
    if (!VOID_TAGS.has(name) && source[k - 1] !== '/') stack.push(tag);
  }
}

/** The data-i18n* texts of index.html, as extractFromJs gives calls. */
export function extractFromHtml(source, file = 'index.html') {
  const found = [];
  walkHtml(source, {
    onTag(tag) {
      const { attrs } = tag;
      const contentEnd = () => {
        const end = source.indexOf(`</${tag.name}`, tag.contentStart);
        return end < 0 ? source.length : end;
      };
      if (attrs.has('data-i18n')) {
        const inner = source.slice(tag.contentStart, contentEnd());
        const entry = { fn: 'data-i18n', kind: 'text', key: attrs.get('data-i18n'), file, line: tag.line };
        if (inner.includes('<')) entry.problem = 'data-i18n is on an element with child tags; use data-i18n-html or a leaf element';
        else entry.english = collapse(decodeEntities(inner));
        found.push(entry);
      }
      if (attrs.has('data-i18n-html')) {
        const inner = source.slice(tag.contentStart, contentEnd());
        found.push({ fn: 'data-i18n-html', kind: 'html', key: attrs.get('data-i18n-html'), english: inner.trim(), file, line: tag.line });
      }
      if (attrs.has('data-i18n-attr')) {
        for (const item of attrs.get('data-i18n-attr').split(';')) {
          const at = item.indexOf(':');
          if (at <= 0) continue;
          const attr = item.slice(0, at).trim().toLowerCase();
          const key = item.slice(at + 1).trim();
          const entry = { fn: 'data-i18n-attr', kind: 'text', key, file, line: tag.line };
          if (!attrs.has(attr)) entry.problem = `data-i18n-attr names ${attr}, which the element does not have`;
          else entry.english = attrs.get(attr);
          found.push(entry);
        }
      }
    },
  });
  return found;
}

// ─── Areas, keys, catalogs ───────────────────────────────────────────────────

/** Whether `key` is well formed: 2-4 camelCase segments. */
export function keyProblem(key) {
  const segments = String(key).split('.');
  if (segments.length < 2 || segments.length > 4) return 'a key has 2 to 4 segments';
  if (!segments.every((segment) => KEY_SEGMENT.test(segment))) return 'each key segment is [a-z][a-zA-Z0-9]*';
  return '';
}

/** A plural catalog key → { base, category }, else null. */
export function splitPluralKey(key) {
  const at = key.lastIndexOf('_');
  if (at < 0) return null;
  const category = key.slice(at + 1);
  return PLURAL_SUFFIXES.includes(category) ? { base: key.slice(0, at), category } : null;
}

/** An area's catalog folder: <side root>/<dir>, `dir` defaulting to the key. */
export function catalogDir(area) {
  return `${area.side === 'server' ? SERVER_CATALOG_ROOT : WEB_CATALOG_ROOT}/${area.dir || area.key}`;
}

function sortedObject(map) {
  const out = {};
  for (const key of Object.keys(map).sort()) out[key] = map[key];
  return out;
}

/** The one way a catalog file is written: sorted keys, two spaces, a final newline. */
export function canonicalCatalogText(map) {
  return `${JSON.stringify(sortedObject(map), null, 2)}\n`;
}

/** Problems of a catalog's raw text (validity, flatness, order, form). */
export function catalogTextProblems(text) {
  if (text.charCodeAt(0) === 0xfeff) return ['starts with a byte order mark'];
  let parsed;
  try { parsed = JSON.parse(text); } catch (error) { return [`is not valid JSON (${error.message})`]; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return ['is not a JSON object'];
  const problems = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') problems.push(`${key}: the value is not a string (catalogs are flat)`);
    else if (value !== value.trim()) problems.push(`${key}: the value has leading or trailing spaces`);
  }
  if (!problems.length && text !== canonicalCatalogText(parsed)) {
    problems.push('is not in canonical form (sorted keys, no duplicates, 2-space indent, final newline): run pnpm run i18n:extract');
  }
  return problems;
}

/**
 * Builds each area's English catalog from the extracted calls.
 * Returns { english: Map(areaKey → {key: text}), kinds: Map(key → kind),
 * problems: [] }.
 */
export function buildEnglish(areas, calls) {
  const areaByKey = new Map(areas.map((area) => [area.key, area]));
  const english = new Map(areas.map((area) => [area.key, {}]));
  const kinds = new Map();
  const seen = new Map();
  const problems = [];
  const where = (call) => `${call.file}:${call.line}`;
  for (const call of calls) {
    if (call.dynamic) {
      const prefix = String(call.keyHint || '');
      const area = areaByKey.get(prefix.split('.')[0]);
      const declared = area?.dynamicKeys?.some((pattern) => prefix.startsWith(pattern.replace(/\*$/, '')) || pattern.replace(/\*$/, '').startsWith(prefix));
      if (!declared) problems.push(`${where(call)}: ${call.fn}() with a key built at run time ("${prefix}…"): declare its prefix in the area's dynamicKeys`);
      continue;
    }
    if (call.problem) { problems.push(`${where(call)}: ${call.key}: ${call.problem}`); continue; }
    const shape = keyProblem(call.key);
    if (shape) { problems.push(`${where(call)}: ${call.key}: ${shape}`); continue; }
    const area = areaByKey.get(call.key.split('.')[0]);
    if (!area) { problems.push(`${where(call)}: ${call.key}: no area has the key prefix "${call.key.split('.')[0]}" (areas.mjs)`); continue; }
    const entries = call.kind === 'plural'
      ? Object.entries(call.forms).map(([form, text]) => [`${call.key}_${form}`, text, form])
      : [[call.key, call.english, '']];
    if (call.kind === 'plural') {
      const badForm = Object.keys(call.forms).find((form) => !['zero', 'one', 'other'].includes(form));
      if (badForm || !Object.hasOwn(call.forms, 'other')) {
        problems.push(`${where(call)}: ${call.key}: English plural forms are zero, one and other (other required)`);
        continue;
      }
    }
    const previousKind = kinds.get(call.key);
    if (previousKind && previousKind !== call.kind) problems.push(`${where(call)}: ${call.key}: used as ${previousKind} and as ${call.kind}`);
    kinds.set(call.key, call.kind);
    for (const [catalogKey, text] of entries) {
      if (typeof text !== 'string' || text.trim() === '') { problems.push(`${where(call)}: ${catalogKey}: empty English`); continue; }
      if (text !== text.trim()) { problems.push(`${where(call)}: ${catalogKey}: English with leading or trailing spaces; keep spacing outside t()`); continue; }
      const earlier = seen.get(catalogKey);
      if (earlier && earlier.text !== text) {
        problems.push(`${where(call)}: ${catalogKey}: one key, two English texts ("${earlier.text}" at ${earlier.where}, "${text}" here)`);
        continue;
      }
      seen.set(catalogKey, { text, where: where(call) });
      english.get(area.key)[catalogKey] = text;
    }
  }
  return { english, kinds, problems };
}

/** The bundles: for each language, every area's catalog of that language merged, sorted. */
export function buildBundles(areas, catalogs) {
  const bundles = new Map();
  for (const lang of LANGS) {
    const merged = {};
    for (const area of areas) {
      const catalog = catalogs.get(area.key)?.get(lang)?.parsed;
      if (catalog && typeof catalog === 'object') Object.assign(merged, catalog);
    }
    bundles.set(lang, canonicalCatalogText(merged));
  }
  return bundles;
}

function englishBaseKeys(englishMap) {
  // base key → { categories (English), forms: {cat: text} } for plurals; text keys → { text }.
  const bases = new Map();
  for (const [key, text] of Object.entries(englishMap)) {
    const plural = splitPluralKey(key);
    if (plural) {
      const entry = bases.get(plural.base) || { plural: true, forms: {} };
      entry.forms[plural.category] = text;
      bases.set(plural.base, entry);
    } else {
      bases.set(key, { plural: false, text });
    }
  }
  return bases;
}

function isDynamicKey(area, key) {
  return (area.dynamicKeys || []).some((pattern) => key.startsWith(pattern.replace(/\*$/, '')));
}

/**
 * Gate checks 1, 3, 4, 5 and 7 over the catalogs of the areas:
 * `catalogs` is Map(areaKey → Map(lang → { text, parsed })) without en;
 * `english` the extracted English per area; `kinds` key → kind.
 * Returns { errors, notes, warnings } (notes: missing keys of areas not yet
 * strict; warnings: the findings of rules at level warning, see RULE_LEVEL).
 */
export function checkCatalogs({ areas, english, kinds, catalogs, committedEnglish = null }) {
  const errors = [];
  const notes = [];
  const warnings = [];
  for (const area of areas) {
    const dir = catalogDir(area);
    const englishMap = english.get(area.key) || {};
    // 2. en.json current
    if (committedEnglish) {
      const committed = committedEnglish.get(area.key);
      const expected = Object.keys(englishMap).length ? canonicalCatalogText(englishMap) : null;
      if ((committed?.text ?? null) !== expected) {
        errors.push(`${dir}/en.json is not current with the code: run pnpm run i18n:extract`);
      }
      if (committed?.text) for (const problem of catalogTextProblems(committed.text)) errors.push(`${dir}/en.json ${problem}`);
    }
    const bases = englishBaseKeys(englishMap);
    const strict = new Set((area.translated || []).map(catalogFileName));
    for (const lang of LANGS) {
      const file = `${dir}/${lang}.json`;
      const entry = catalogs.get(area.key)?.get(lang);
      // 1. validity
      if (entry) {
        const problems = catalogTextProblems(entry.text);
        for (const problem of problems) errors.push(`${file} ${problem}`);
        if (problems.length && !entry.parsed) continue;
      }
      const catalog = entry?.parsed || {};
      const locale = LANG_LOCALE[lang];
      const categories = pluralCategoriesOf(locale);
      const missing = [];
      const partial = [];
      const pluralNeeds = (info) => new Set([...categories, ...(info.forms.zero !== undefined ? ['zero'] : [])]);
      for (const [base, info] of bases) {
        if (info.plural) {
          const needed = [...pluralNeeds(info)];
          const absent = needed.filter((category) => !Object.hasOwn(catalog, `${base}_${category}`));
          missing.push(...absent.map((category) => `${base}_${category}`));
          if (absent.length && absent.length < needed.length) partial.push(base);
        } else if (!Object.hasOwn(catalog, base)) {
          missing.push(base);
        }
      }
      if (missing.length) {
        const line = `${file}: ${missing.length} key${missing.length === 1 ? '' : 's'} not translated (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', …' : ''})`;
        (strict.has(lang) ? errors : notes).push(line);
      }
      for (const [key, value] of Object.entries(catalog)) {
        if (typeof value !== 'string') continue;
        const plural = splitPluralKey(key);
        const base = plural ? plural.base : key;
        const info = bases.get(base);
        // 4. stale keys
        if (!info || (plural && !info.plural) || (!plural && info.plural)) {
          if (!isDynamicKey(area, key)) errors.push(`${file}: ${key} is not in en.json (stale): remove it`);
          continue;
        }
        if (!key.startsWith(`${area.key}.`)) errors.push(`${file}: ${key} does not start with the area's prefix ${area.key}.`);
        if (plural) {
          const allowed = new Set(categories);
          if (info.forms.zero !== undefined) allowed.add('zero');
          if (!allowed.has(plural.category)) errors.push(`${file}: ${key}: ${locale} has no plural category "${plural.category}" (it has ${categories.join(', ')})`);
        }
        // 5. placeholders, tags and the translation rules (scripts/i18n-rules.mjs)
        const englishText = plural ? (info.forms[plural.category] ?? info.forms.other) : info.text;
        if (plural && plural.category === 'other' && placeholderNames(info.forms.other).includes('count') && !placeholderNames(value).includes('count')) {
          errors.push(`${file}: ${key}: the "other" form needs {count}, as English has it`);
        }
        const findings = lintTranslation({
          lang, value, english: englishText, englishOther: plural ? info.forms.other : null, html: kinds?.get(base) === 'html', strict: strict.has(lang),
        });
        for (const { rule, message } of findings) {
          // A reviewer's allow entry quiets a warning; it never lifts an error.
          if (RULE_LEVEL[rule] !== 'error' && isAllowed(rule, lang, key)) continue;
          (RULE_LEVEL[rule] === 'error' ? errors : warnings).push(`${file}: ${key}: ${message} [${rule}]`);
        }
      }
      for (const base of partial) {
        const line = `${file}: ${base}: some plural categories but not all (${locale} has ${[...pluralNeeds(bases.get(base))].join(', ')}) [plurals]`;
        (RULE_LEVEL.plurals === 'error' ? errors : warnings).push(line);
      }
    }
    // 7. pseudo-locale smoke: placeholders survive the pseudo-locale.
    const pseudo = createTranslator(PSEUDO_LOCALE);
    const sample = pickSample(Object.keys(englishMap), 20, area.key);
    for (const key of sample) {
      const text = englishMap[key];
      const names = placeholderNames(text);
      const params = Object.fromEntries(names.map((name) => [name, `<${name}>`]));
      const rendered = pseudo.t(key, text, params);
      if (!rendered.startsWith('⟦') || !rendered.endsWith('⟧') || !names.every((name) => rendered.includes(`<${name}>`))) {
        errors.push(`${dir}: ${key}: its placeholders do not survive the pseudo-locale`);
      }
    }
  }
  return { errors, notes, warnings };
}

/** A deterministic sample of `count` items, seeded by `seed`. */
export function pickSample(items, count, seed = '') {
  if (items.length <= count) return items.slice();
  let state = 2166136261;
  for (const ch of String(seed)) state = Math.imul(state ^ ch.charCodeAt(0), 16777619) >>> 0;
  const pool = items.slice();
  const out = [];
  while (out.length < count) {
    state = Math.imul(state ^ (state >>> 15), 2246822507) >>> 0;
    out.push(pool.splice(state % pool.length, 1)[0]);
  }
  return out;
}

// ─── 6. English left outside t*() in converted areas ─────────────────────────

const SINK_PROPERTIES = new Set(['textContent', 'innerText', 'title', 'placeholder', 'ariaLabel', 'alt', 'label']);
const SINK_ATTRIBUTES = new Set(['title', 'placeholder', 'aria-label', 'alt', 'aria-description']);
const LOG_CALLEES = new Set(['log', 'warn', 'error', 'info', 'debug', 'trace']);
// The objects whose log calls are skipped (`console.warn(…)`, `logger?.warn?.(…)`,
// `log.error(…)`), and the names of the repo's log helpers called bare (`warn(…)`,
// `log('warn', …)`, `dbg(…)`): logs are read by people fixing the relay, in English.
// A bare helper is skipped only where the file defines it to forward to console
// or a logger (see logForwarders): a `warn()` that builds a warning a person
// reads is not a log.
const LOG_OBJECTS = new Set(['console', 'logger', 'log']);
const LOG_HELPERS = new Set(['log', 'warn', 'dbg', 'debugLog', 'logWarn', 'logError']);
// An error code: camelCase or UPPER_SNAKE, no spaces ('notFound', 'BOT_LOCALE_INVALID').
const CODE_LIKE = /^(?:[a-z][a-zA-Z0-9]*|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)$/;
// A literal whose first word is one of these, upper case, is SQL: never a text.
const SQL_KEYWORDS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'WITH', 'PRAGMA', 'REPLACE']);

/** Whether a literal (or a template's first piece) is SQL: its first word an upper-case SQL keyword. */
export function looksLikeSql(text) {
  const first = /^\s*([A-Za-z]+)/.exec(String(text));
  return !!first && SQL_KEYWORDS.has(first[1]);
}

const FORWARD_TARGETS = new Set(['console', 'logger']);
const BINDING_BEFORE = new Set(['const', 'let', 'var', ',', '{', '(']);

// The tokens a helper's definition spans from tokens[k] (its name): a
// `function name(…) { … }` to the end of its body, `name = …` (a declaration
// or a destructured default) to the next `,` `;` or closing bracket at its depth.
function definitionSpan(tokens, k) {
  const before = tokens[k - 1];
  let at = k + 1;
  if (before?.type === 'id' && before.value === 'function') {
    while (at < tokens.length && tokens[at].value !== '{') at += 1;
  } else if (!(tokens[at]?.value === '=' && BINDING_BEFORE.has(before?.value))) {
    return null;
  }
  const start = at;
  let depth = 0;
  for (; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.type === 'tplStart') depth += 1;
    if (token.type === 'tplEnd') depth -= 1;
    if (token.type !== 'punct') continue;
    if (OPENERS[token.value]) depth += 1;
    else if (token.value === ')' || token.value === ']' || token.value === '}') {
      depth -= 1;
      if (depth < 0) break;
      if (depth === 0 && before?.value === 'function') { at += 1; break; }
    } else if (depth === 0 && (token.value === ',' || token.value === ';')) break;
  }
  return { start, end: at };
}

/**
 * The bare log helpers (LOG_HELPERS) this file defines to forward to console
 * or a logger, directly or through another such helper: `const warn = (m) =>
 * logger?.warn?.(m)`, `function log(level, text) { logger?.[level]?.(…) }`,
 * `{ log = console.log }`. A helper the file does not define this way is not
 * skipped.
 */
function logForwarders(tokens) {
  const spans = [];
  for (let k = 0; k < tokens.length; k += 1) {
    if (tokens[k].type !== 'id' || !LOG_HELPERS.has(tokens[k].value)) continue;
    const span = definitionSpan(tokens, k);
    if (span) spans.push({ name: tokens[k].value, ...span });
  }
  const forwarders = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const { name, start, end } of spans) {
      if (forwarders.has(name)) continue;
      for (let s = start; s < end; s += 1) {
        const token = tokens[s];
        if (token.type !== 'id' || !(FORWARD_TARGETS.has(token.value) || (forwarders.has(token.value) && tokens[s + 1]?.value === '('))) continue;
        forwarders.add(name);
        grew = true;
        break;
      }
    }
  }
  return forwarders;
}

// The end of a call's arguments when tokens[k] starts a log call, else -1:
// `console.warn(`, `logger?.warn?.(`, `log.error(`, or a bare helper `warn(`
// that the file defines as a log forwarder.
function logCallEnd(tokens, k, forwarders) {
  const token = tokens[k];
  if (token.type !== 'id') return -1;
  const before = tokens[k - 1];
  if (before?.type === 'punct' && (before.value === '.' || before.value === '?.')) return -1;
  let at = k + 1;
  if (LOG_OBJECTS.has(token.value) && (tokens[at]?.value === '.' || tokens[at]?.value === '?.') && tokens[at + 1]?.type === 'id' && LOG_CALLEES.has(tokens[at + 1].value)) {
    at += 2;
    if (tokens[at]?.value === '?.') at += 1;
  } else if (!forwarders.has(token.value)) {
    return -1;
  }
  if (tokens[at]?.value !== '(') return -1;
  return callArguments(tokens, at).end;
}

/** Whether a literal reads like an English sentence: two or more words, one capitalized or a sentence end. */
export function looksLikeEnglish(text) {
  const value = String(text).trim();
  const words = value.match(/[A-Za-z][a-z']+/g) || [];
  if (words.length < 2) return false;
  if (!/[A-Za-z]+[ \u00a0][A-Za-z]+/.test(value)) return false;
  if (/^[\w$.-]+(\s+[\w$.-]+)*$/.test(value) && !/[A-Z]/.test(value[0])) return false;
  return /^[A-Z]/.test(value) || /[.!?:…]$/.test(value);
}

/**
 * The English literals of a converted area's source file that are not t*()
 * arguments: [{ line, text }]. Skips lines marked `// i18n-ignore: <reason>`,
 * imports, log calls (console.*, logger.*, log.* and the log helpers), thrown
 * errors, SQL (a literal or template that starts with an SQL keyword) and, in
 * a relay file (`server: true`: under server/, not server/public/), the
 * messages of `new …Error(…)` (the first argument only, or the second after a code-like first): the relay's errors stay English, and the ones
 * only the UI shows get client keys by their code.
 */
export function hardCodedEnglish(source, { server = false } = {}) {
  const { tokens, ignoreLines } = tokenize(source);
  const findings = [];
  const skip = new Set();
  const forwarders = logForwarders(tokens);
  for (let k = 0; k < tokens.length; k += 1) {
    const token = tokens[k];
    if (token.type === 'id' && Object.hasOwn(CALLS, token.value) && tokens[k + 1]?.value === '(') {
      const { end } = callArguments(tokens, k + 1);
      for (let s = k; s < end; s += 1) skip.add(s);
    }
    if (token.type === 'id' && (token.value === 'import' || token.value === 'export') && tokens[k + 1]?.type !== 'punct') {
      for (let s = k; s < tokens.length && !(tokens[s].type === 'punct' && tokens[s].value === ';'); s += 1) {
        skip.add(s);
        if (tokens[s].type === 'str' && s > k && tokens[s - 1].value === 'from') break;
      }
    }
    const logEnd = logCallEnd(tokens, k, forwarders);
    if (logEnd > k) for (let s = k; s < logEnd; s += 1) skip.add(s);
    if (server && token.type === 'id' && token.value === 'new' && tokens[k + 1]?.type === 'id' && /Error$/.test(tokens[k + 1].value) && tokens[k + 2]?.value === '(') {
      // Only the message, its first argument: `new BotServiceError('x', { title: … })`
      // can carry texts a person sees in its later ones.
      // Code first (`new RelayAskError('notFound', 'No such ask.')`): a code-like
      // first argument, then the message as the second (any expression but an
      // object, whose texts a card may show).
      const { args } = callArguments(tokens, k + 2);
      // The code is a literal ('notFound') or a name (`code`, `SECRET_ERRORS.ownerMade`).
      const first = args[0] || [];
      const codeName = first.length > 0 && first.length % 2 === 1
        && first.every((tok, n) => (n % 2 === 0 ? tok.type === 'id' : tok.value === '.'));
      const codeFirst = (codeName ? CODE_LIKE.test(first[first.length - 1].value)
        : first.length === 1 && first[0].type === 'str' && CODE_LIKE.test(first[0].value))
        && args[1]?.length > 0 && args[1][0].value !== '{';
      const message = (codeFirst ? args[1] : args[0]) || [];
      const last = message.length ? tokens.indexOf(message[message.length - 1], k + 3) : k + 2;
      for (let s = k; s <= last; s += 1) skip.add(s);
    }
    if (token.type === 'id' && token.value === 'throw') {
      for (let s = k; s < tokens.length && tokens[s].value !== ';' && tokens[s].line === token.line; s += 1) skip.add(s);
    }
  }
  // The templates we are in, innermost last: whether each one is SQL, so its
  // later pieces (`… WHERE id = ?` after a ${table}) are skipped with it.
  const sqlTemplates = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const token = tokens[k];
    let sql = false;
    if (token.type === 'str' || token.type === 'tpl') sql = looksLikeSql(token.value);
    else if (token.type === 'tplStart') { sql = looksLikeSql(token.value); sqlTemplates.push(sql); }
    else if (token.type === 'tplMid') sql = sqlTemplates[sqlTemplates.length - 1] === true;
    else if (token.type === 'tplEnd') sql = sqlTemplates.pop() === true;
    if (sql) continue;
    if (skip.has(k) || ignoreLines.has(token.line)) continue;
    if (!['str', 'tpl', 'tplStart', 'tplMid', 'tplEnd'].includes(token.type)) continue;
    const text = token.value;
    if (!/[A-Za-z]/.test(text)) continue;
    const prev = tokens[k - 1];
    const prev2 = tokens[k - 2];
    const intoSink = prev?.value === '=' && prev2?.type === 'id' && SINK_PROPERTIES.has(prev2.value) && tokens[k - 3]?.value === '.';
    const attrSink = prev?.value === ',' && tokens[k - 2]?.type === 'str' && SINK_ATTRIBUTES.has(tokens[k - 2].value)
      && tokens[k - 3]?.value === '(' && tokens[k - 4]?.value === 'setAttribute';
    // Object keys (`{ 'Some Key': … }`) are not texts.
    if (tokens[k + 1]?.value === ':' && (prev?.value === '{' || prev?.value === ',')) continue;
    if (intoSink || attrSink || looksLikeEnglish(text.replace(/<[^>]*>/g, ' '))) findings.push({ line: token.line, text: collapse(text).slice(0, 80) });
  }
  return findings;
}

// A value of one lowercase word ('open', 'title', 'merged') is a state or
// field id in tests as often as a text: never counted as a pin.
const ID_LIKE = /^[a-z]+$/;

/**
 * The English values a converted area's tests may not pin: its own area's
 * and common's (`english`: area key → its en map), never another area's.
 */
export function areaPinValues(english, areaKey) {
  return new Set([areaKey, 'common'].flatMap((key) => Object.values(english.get(key) || {})));
}

/** Whether a catalog value is a phrase: two or more words. */
export function isPhrase(value) {
  return /\S\s+\S/.test(String(value));
}

/**
 * What is wrong with one of an area's dataKeys globs, or '': a glob may not
 * take the whole area ('*', '<area>.*'), and a prefix ends in '.*', never in
 * a bare '*' ('cards.choice*' would take 'cards.choiceless' too).
 */
export function dataKeysProblem(areaKey, pattern) {
  const text = String(pattern ?? '');
  if (!text) return 'is empty';
  if (text === '*' || text === `${areaKey}.*`) return 'takes the whole area: name the keys whose English is data';
  if (text.endsWith('*') && !text.endsWith('.*')) return 'ends in a bare *: a prefix ends in .*';
  if (text.slice(0, -1).includes('*')) return 'has a * before its end';
  return '';
}

/** Whether `key` matches one of an area's key globs: 'cards.choice.*' (a prefix) or a whole key. */
export function matchesKeyGlob(patterns, key) {
  return (patterns || []).some((pattern) => (pattern.endsWith('*') ? key.startsWith(pattern.slice(0, -1)) : key === pattern));
}

/**
 * The values rule 6 looks for in tests, as two sets: `phrases`, every converted
 * area's (and common's) values of two or more words, looked for in every test
 * of the repository; `own(areaKey)`, what that area's own tests may not pin:
 * its and common's single words ('Send', 'Plan' are data elsewhere as often as
 * a text) and its dataKeys values. One lowercase word is never looked for (see
 * ID_LIKE). `converted`: area keys, or areas with optional `dataKeys`: keys
 * whose English is also a value the relay passes around as data (a card's
 * choice compared by text, a header a producer writes), left out of `phrases`.
 * `phrasesOf(areaKeys)`: the same phrases, of those converted areas and
 * common only (what a unit test is checked against, see testPhraseAreas).
 */
export function testPinValues(english, converted, { common = null } = {}) {
  const areas = converted.map((area) => (typeof area === 'string' ? { key: area } : area));
  const dataKeysOf = new Map([...areas, ...(common ? [common] : [])].map((area) => [area.key, area.dataKeys || []]));
  const entries = (areaKey) => [areaKey, 'common'].flatMap((key) => Object.entries(english.get(key) || {}).map(([k, value]) => ({ key: k, value, data: matchesKeyGlob(dataKeysOf.get(key), k) })));
  const convertedKeys = new Set(areas.map((area) => area.key));
  const phrasesOf = (areaKeys) => {
    const out = new Set();
    for (const key of ['common', ...areaKeys]) {
      if (key !== 'common' && !convertedKeys.has(key)) continue;
      for (const entry of entries(key)) if (!entry.data && isPhrase(entry.value)) out.add(entry.value);
    }
    return out;
  };
  const phrases = phrasesOf([...convertedKeys]);
  const own = (areaKey) => new Set(entries(areaKey).filter((entry) => entry.data || !isPhrase(entry.value)).map((entry) => entry.value));
  return { phrases, phrasesOf, own, words: own };
}

// `import x, { a, // note\n b } from '…'`, `import * as m from '…'`,
// `import '…'`, `export { a } from '…'`, `export * from '…'`: the braces may
// span lines and hold comments.
const STATIC_IMPORT = /(?:^|[;\n])[ \t]*(?:import|export)\s+(?:(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s*as\s+[\w$]+)?)?\s*from\s+)?(['"])([^'"\n]+)\1/g;
// `import('./x.mjs')`, `await import("../y.mjs")`: a string literal only; a
// computed specifier names no file the scan could follow.
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;

/**
 * The modules a source imports, in the order found: each static `import …
 * from '…'`, `import '…'` and `export … from '…'` specifier, then each
 * dynamic `import('…')` with a literal specifier.
 */
export function moduleImports(source) {
  const text = String(source);
  return [...text.matchAll(STATIC_IMPORT), ...text.matchAll(DYNAMIC_IMPORT)].map((match) => match[2]);
}

/**
 * The converted areas a unit test is checked against for phrases: the areas
 * whose own tests it is (`ownAreas`: test file → Set of area keys) and the
 * areas of the modules it imports itself, statically or by a literal dynamic
 * import (`fileAreas`: repository path → area key; relative specifiers
 * resolved from the test's folder). Imports are not followed further: an area
 * module reached only through a helper or a re-export of another file does
 * not count. An e2e spec is checked against every converted area instead
 * (see runGate).
 */
export function testPhraseAreas(file, source, { fileAreas = new Map(), ownAreas = new Map() } = {}) {
  const keys = new Set(ownAreas.get(file) || []);
  const dir = path.posix.dirname(file);
  for (const specifier of moduleImports(source)) {
    if (!specifier.startsWith('.')) continue;
    const key = fileAreas.get(path.posix.normalize(path.posix.join(dir, specifier)));
    if (key) keys.add(key);
  }
  return keys;
}

/** Whether a test file is an e2e spec (tests/**\/*.spec.mjs). */
export function isE2eSpec(file) {
  return file.startsWith('tests/') && /\.spec\.mjs$/.test(file);
}

/**
 * The literals of a test file that equal an English catalog value: [{ line,
 * text }]. `englishValues`: the values of the test's own area and common.
 */
export function pinnedEnglish(source, englishValues) {
  const { tokens, ignoreLines } = tokenize(source);
  const exempt = testWordsAt(tokens);
  const findings = [];
  for (const [index, token] of tokens.entries()) {
    if ((token.type !== 'str' && token.type !== 'tpl') || ignoreLines.has(token.line) || exempt.has(index)) continue;
    if (token.value.length >= 4 && !ID_LIKE.test(token.value) && englishValues.has(token.value)) findings.push({ line: token.line, text: token.value.slice(0, 80) });
  }
  return findings;
}

// A test's title: the first argument of describe/it/test/suite (and .skip,
// .only, .todo, .serial, .parallel, chained as in describe.serial.only). An
// assertion's message: the argument after the values an assert.* method
// compares (and a message-only fail()), expect()'s second.
const TITLE_CALLS = new Set(['describe', 'it', 'test', 'suite']);
const TITLE_VARIANTS = new Set(['skip', 'only', 'todo', 'serial', 'parallel']);
const ASSERT_VALUES = Object.freeze({
  ok: 1, equal: 2, notEqual: 2, strictEqual: 2, notStrictEqual: 2, deepEqual: 2, notDeepEqual: 2,
  deepStrictEqual: 2, notDeepStrictEqual: 2, match: 2, doesNotMatch: 2, partialDeepStrictEqual: 2,
  throws: 2, doesNotThrow: 2, rejects: 2, doesNotReject: 2, ifError: 1, fail: 0,
});
const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);

// The arguments of the call whose '(' is at `open`: [[from, to), …] token ranges.
function callArgs(tokens, open) {
  const args = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'tplStart') depth += 1;
    else if (token.type === 'tplEnd') depth -= 1;
    else if (token.type === 'punct' && OPEN.has(token.value)) depth += 1;
    else if (token.type === 'punct' && CLOSE.has(token.value)) {
      if (depth === 0) {
        if (i > from) args.push([from, i]);
        return args;
      }
      depth -= 1;
    } else if (token.type === 'punct' && token.value === ',' && depth === 0) {
      args.push([from, i]);
      from = i + 1;
    }
  }
  return args;
}

// An argument that is text alone: one string, or one template with what it holds.
function textArg(tokens, [from, to]) {
  const first = tokens[from];
  if (to - from === 1 && (first.type === 'str' || first.type === 'tpl')) return true;
  return first.type === 'tplStart' && tokens[to - 1].type === 'tplEnd';
}

/**
 * The token indexes of a test's titles and assertion messages: words for the
 * person reading the test run, not a text the app shows, so never a pin. A
 * value an assertion compares stays a pin.
 */
export function testWordsAt(tokens) {
  const exempt = new Set();
  const mark = (range) => {
    if (!range || !textArg(tokens, range)) return;
    for (let i = range[0]; i < range[1]; i += 1) exempt.add(i);
  };
  const isPunct = (i, value) => tokens[i]?.type === 'punct' && tokens[i].value === value;
  const isId = (i) => tokens[i]?.type === 'id';
  for (let i = 0; i < tokens.length; i += 1) {
    if (!isId(i)) continue;
    const name = tokens[i].value;
    if (TITLE_CALLS.has(name)) {
      let open = i + 1;
      while (isPunct(open, '.') && isId(open + 1) && TITLE_VARIANTS.has(tokens[open + 1].value)) open += 2;
      if (isPunct(open, '(')) mark(callArgs(tokens, open)[0]);
    } else if (name === 'assert') {
      let method = 'ok';
      let open = i + 1;
      if (isPunct(open, '.') && isId(open + 1)) {
        method = tokens[open + 1].value === 'strict' && isPunct(open + 2, '.') && isId(open + 3) ? tokens[open + 3].value : tokens[open + 1].value;
        open += method === tokens[open + 1].value ? 2 : 4;
      }
      if (!isPunct(open, '(') || !Object.hasOwn(ASSERT_VALUES, method)) continue;
      const args = callArgs(tokens, open);
      const values = ASSERT_VALUES[method];
      // throws(fn, 'message'): a string where the error goes is the message.
      if (args.length > values || (values === 2 && /^(throws|doesNotThrow|rejects|doesNotReject)$/.test(method) && args.length === 2)) mark(args[args.length - 1]);
    } else if (name === 'expect' && isPunct(i + 1, '(') && !isPunct(i - 1, '.')) {
      const args = callArgs(tokens, i + 1);
      if (args.length === 2) mark(args[1]);
    }
  }
  return exempt;
}

/** index.html once its area is converted: visible text and attributes without data-i18n*. */
export function untaggedHtmlText(source) {
  const findings = [];
  const tagged = (tag) => tag && (tag.attrs.has('data-i18n') || tag.attrs.has('data-i18n-html') || tag.attrs.has('translate') || tag.attrs.has('data-i18n-ignore'));
  // The <b>/<i>/<code> inside a data-i18n-html element are part of its text.
  const htmlRanges = [];
  const insideHtml = (tag) => tag && htmlRanges.some(([from, to]) => tag.start > from && tag.start < to);
  walkHtml(source, {
    onTag(tag) {
      if (tag.attrs.has('data-i18n-html')) {
        const end = source.indexOf(`</${tag.name}`, tag.contentStart);
        htmlRanges.push([tag.start, end < 0 ? source.length : end]);
      }
      if (tag.attrs.has('data-i18n-ignore')) return;
      const covered = new Set((tag.attrs.get('data-i18n-attr') || '').split(';').map((item) => item.split(':')[0].trim().toLowerCase()));
      for (const attr of TRANSLATED_ATTRIBUTES) {
        const value = tag.attrs.get(attr);
        if (value && /[A-Za-z]{2}/.test(value) && !covered.has(attr)) findings.push({ line: tag.line, text: `${attr}="${value.slice(0, 60)}"` });
      }
    },
    onText({ text, parent, line }) {
      const value = collapse(decodeEntities(text));
      if (!/[A-Za-z]{2}/.test(value) || tagged(parent) || insideHtml(parent)) return;
      findings.push({ line, text: value.slice(0, 80) });
    },
  });
  return findings;
}

/**
 * The findings of an area still 'todo' that has `htmlRegions` (the parts of
 * index.html already converted, slice by slice): only those inside a region.
 * A region is { from, to }: marker texts, from '' = the file's start, to ''
 * = its end; a marker that is not there is a finding of its own.
 */
export function regionFindings(source, regions, findings) {
  const lineOf = (index) => {
    let line = 1;
    for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
    return line;
  };
  const out = [];
  for (const { from = '', to = '' } of regions) {
    const start = from ? source.indexOf(from) : 0;
    const end = to ? source.indexOf(to, Math.max(start, 0)) : source.length;
    if (start < 0 || end < 0) { out.push({ line: 1, text: `htmlRegions marker not found: ${start < 0 ? from : to}` }); continue; }
    const first = lineOf(start);
    const last = lineOf(end);
    out.push(...findings.filter((finding) => finding.line >= first && finding.line <= last));
  }
  return out;
}

// ─── The repository ──────────────────────────────────────────────────────────

const SKIP_DIRS = new Set(['node_modules', 'data', 'logs', 'backups', 'uploads', 'vendor', 'fixtures', 'dist']);
const TEST_FILE = /(\.(test|spec)\.(mjs|js)$)|(-test-harness\.mjs$)|(-test-fixtures\.mjs$)|(-test-helper\.mjs$)/;

function walkFiles(root, dir, out) {
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkFiles(root, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
}

/** The files the extractor reads: the app, index.html and the relay's modules (no tests). */
export function listSourceFiles(root = REPO_ROOT) {
  const files = [];
  walkFiles(root, 'server', files);
  return files.filter((file) => (/\.(mjs|js)$/.test(file) || file === 'server/public/index.html') && !TEST_FILE.test(file)).sort();
}

export async function loadAreas(root = REPO_ROOT) {
  // The query names the file's content, so an edited manifest (i18n:merge-keys) loads again in the same process.
  const file = path.join(root, AREAS_FILE);
  const version = createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
  const { AREAS } = await import(`${pathToFileURL(file).href}?v=${version}`);
  return AREAS;
}

function readIfExists(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/**
 * The t*() calls with a literal key on a line marked i18n-ignore: the mark
 * hides them from extraction, so their keys reach no catalog. [{ line, fn, key }]
 */
export function hiddenCalls(source) {
  const { tokens, ignoreLines } = tokenize(source);
  const hidden = [];
  if (!ignoreLines.size) return hidden;
  for (let k = 0; k < tokens.length - 1; k += 1) {
    const token = tokens[k];
    if (token.type !== 'id' || !Object.hasOwn(CALLS, token.value) || !ignoreLines.has(token.line)) continue;
    const next = tokens[k + 1];
    if (next.type !== 'punct' || next.value !== '(') continue;
    const prev = tokens[k - 1];
    if (prev && ((prev.type === 'punct' && (prev.value === '.' || prev.value === '?.')) || (prev.type === 'id' && prev.value === 'function'))) continue;
    const key = literalOf(callArguments(tokens, k + 1).args[CALLS[token.value].skip]);
    if (key !== undefined) hidden.push({ line: token.line, fn: token.value, key });
  }
  return hidden;
}

const OWNED_BY = /i18n-ignore:\s*owned by\s+([A-Za-z][\w-]*)/;

/**
 * The `i18n-ignore: owned by <area>` marks that name a converted area (by
 * key or id): that area's English sits in its catalog now, so the pin reads
 * tEn(key) instead. [{ line, area }]
 */
export function staleIgnores(source, convertedAreas) {
  const byName = new Map();
  for (const area of convertedAreas) {
    byName.set(area.key, area.key);
    if (area.id) byName.set(String(area.id).toLowerCase(), area.key);
  }
  const stale = [];
  if (!source.includes(IGNORE_MARK)) return stale;
  source.split('\n').forEach((text, index) => {
    const name = OWNED_BY.exec(text)?.[1];
    const area = name && (byName.get(name) ?? byName.get(name.toLowerCase()));
    if (area) stale.push({ line: index + 1, area });
  });
  return stale;
}

/** Every t*() call and data-i18n* text of the repository. */
export function extractRepo(root = REPO_ROOT, files = listSourceFiles(root)) {
  const calls = [];
  for (const file of files) {
    const text = readIfExists(path.join(root, file));
    if (text === null) continue;
    if (file.endsWith('.html')) {
      if (text.includes('data-i18n')) calls.push(...extractFromHtml(text, file));
    } else if (text.includes('i18n')) {
      calls.push(...extractFromJs(text, file));
    }
  }
  return calls;
}

/** The committed catalogs: Map(areaKey → Map(lang → { text, parsed })) and the en.json texts. */
export function readCatalogs(areas, root = REPO_ROOT) {
  const catalogs = new Map();
  const committedEnglish = new Map();
  for (const area of areas) {
    const dir = path.join(root, catalogDir(area));
    const byLang = new Map();
    for (const lang of LANGS) {
      const text = readIfExists(path.join(dir, `${lang}.json`));
      if (text === null) continue;
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      byLang.set(lang, { text, parsed });
    }
    catalogs.set(area.key, byLang);
    const en = readIfExists(path.join(dir, 'en.json'));
    if (en !== null) committedEnglish.set(area.key, { text: en });
  }
  return { catalogs, committedEnglish };
}

/** The whole gate over the repository: { errors, notes, warnings, calls }. */
export async function runGate(root = REPO_ROOT) {
  const areas = await loadAreas(root);
  const errors = [];
  const keys = new Set();
  for (const area of areas) {
    if (keys.has(area.key)) errors.push(`areas.mjs: the key prefix ${area.key} is used twice`);
    keys.add(area.key);
    if (/(token|secret|credential|apikey|api-key)/i.test(area.key)) errors.push(`areas.mjs: ${area.key}: the npm pack guard refuses that word in a file name`);
  }
  const calls = extractRepo(root);
  const { english, kinds, problems } = buildEnglish(areas, calls);
  errors.push(...problems);
  const { catalogs, committedEnglish } = readCatalogs(areas, root);
  const checked = checkCatalogs({ areas, english, kinds, catalogs, committedEnglish });
  errors.push(...checked.errors);
  // Bundles current.
  for (const [lang, text] of buildBundles(areas, catalogs)) {
    const file = `${BUNDLE_ROOT}/${lang}.json`;
    if (readIfExists(path.join(root, file)) !== text) errors.push(`${file} is not current: run pnpm run i18n:bundle`);
  }
  // 6. converted areas: English outside t*(), and tests pinning English.
  // index.html regions already converted while the area is still 'todo'.
  for (const area of areas.filter((entry) => entry.status !== 'converted' && entry.htmlRegions?.length)) {
    for (const rel of (area.files || []).filter((name) => name.endsWith('.html'))) {
      const file = `server/public/${rel}`;
      const text = readIfExists(path.join(root, file));
      if (text === null) continue;
      for (const finding of regionFindings(text, area.htmlRegions, untaggedHtmlText(text))) errors.push(`${file}:${finding.line}: English outside data-i18n in a converted region of ${area.key}: "${finding.text}"`);
    }
  }
  const converted = areas.filter((entry) => entry.status === 'converted');
  for (const area of areas) {
    for (const pattern of area.dataKeys || []) {
      const problem = dataKeysProblem(area.key, pattern);
      if (problem) errors.push(`areas.mjs: ${area.key}: dataKeys "${pattern}" ${problem}`);
      else if (!Object.keys(english.get(area.key) || {}).some((key) => matchesKeyGlob([pattern], key))) errors.push(`areas.mjs: ${area.key}: dataKeys "${pattern}" matches no key of the area`);
    }
  }
  const pins = testPinValues(english, converted, { common: areas.find((area) => area.key === 'common') });
  if (pins.phrases.size) {
    // E2e specs: every converted area's phrases. A unit test: those of its own
    // area, of the areas whose modules it imports, and common's.
    const fileAreas = new Map();
    const ownAreas = new Map();
    for (const area of converted) {
      const base = area.side === 'server' ? 'server' : 'server/public';
      for (const rel of area.files || []) fileAreas.set(`${base}/${rel}`, area.key);
      for (const file of areaTestFiles(area, root)) {
        if (!ownAreas.has(file)) ownAreas.set(file, new Set());
        ownAreas.get(file).add(area.key);
      }
    }
    for (const file of listTestFiles(root)) {
      const text = readIfExists(path.join(root, file));
      if (text === null) continue;
      const values = isE2eSpec(file) ? pins.phrases : pins.phrasesOf([...testPhraseAreas(file, text, { fileAreas, ownAreas })]);
      for (const finding of pinnedEnglish(text, values)) errors.push(`${file}:${finding.line}: a test pins English "${finding.text}"; read it with tEn(key)`);
    }
  }
  for (const area of converted) {
    const englishValues = pins.own(area.key);
    const base = area.side === 'server' ? 'server' : 'server/public';
    for (const rel of area.files || []) {
      const file = `${base}/${rel}`;
      const text = readIfExists(path.join(root, file));
      if (text === null) { errors.push(`areas.mjs: ${area.key} lists ${file}, which does not exist`); continue; }
      const findings = file.endsWith('.html') ? untaggedHtmlText(text) : hardCodedEnglish(text, { server: file.startsWith('server/') && !file.startsWith('server/public/') });
      for (const finding of findings) errors.push(`${file}:${finding.line}: English outside t() in converted area ${area.key}: "${finding.text}" (wrap it, or mark the line // i18n-ignore: <reason>)`);
    }
    for (const file of areaTestFiles(area, root)) {
      const text = readIfExists(path.join(root, file));
      if (text === null) continue;
      for (const finding of pinnedEnglish(text, englishValues)) errors.push(`${file}:${finding.line}: a test pins English "${finding.text}"; read it with tEn(key)`);
    }
  }
  // 7. i18n-ignore marks that hide a t*() call, or name a converted area.
  const warnings = [...checked.warnings];
  const report = (rule, line) => (RULE_LEVEL[rule] === 'error' ? errors : warnings).push(`${line} [${rule}]`);
  for (const file of listSourceFiles(root)) {
    if (file.endsWith('.html')) continue;
    const text = readIfExists(path.join(root, file));
    if (text === null || !text.includes(IGNORE_MARK)) continue;
    for (const call of hiddenCalls(text)) report('hidden-call', `${file}:${call.line}: ${call.fn}('${call.key}') sits on a line marked i18n-ignore, which hides it from the catalogs; move the mark to its own line or drop it`);
  }
  for (const file of [...listSourceFiles(root), ...listTestFiles(root)]) {
    const text = readIfExists(path.join(root, file));
    if (text === null) continue;
    for (const mark of staleIgnores(text, converted)) report('stale-ignore', `${file}:${mark.line}: i18n-ignore names ${mark.area}, which is converted; read the text with tEn(key) and drop the mark`);
  }
  return { errors, notes: checked.notes, warnings, calls: calls.length };
}

/** Every test of the repository: each *.test.mjs, and tests/**\/*.spec.mjs. */
export function listTestFiles(root = REPO_ROOT) {
  const files = [];
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch {}
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) walkFiles(root, entry.name, files);
    else if (entry.isFile()) files.push(entry.name);
  }
  return files.filter((file) => /\.test\.mjs$/.test(file) || (file.startsWith('tests/') && /\.spec\.mjs$/.test(file))).sort();
}

/** A converted area's unit tests: each file's own `<name>*.test.mjs` beside it, and its listed tests. */
export function areaTestFiles(area, root = REPO_ROOT) {
  const base = area.side === 'server' ? 'server' : 'server/public';
  const out = new Set((area.tests || []).map(String));
  for (const rel of area.files || []) {
    const file = `${base}/${rel}`;
    const dir = path.posix.dirname(file);
    const stem = path.posix.basename(file).replace(/\.(mjs|js|html)$/, '');
    let names = [];
    try { names = fs.readdirSync(path.join(root, dir)); } catch {}
    for (const name of names) if (name.startsWith(`${stem}.`) && /\.test\.mjs$/.test(name)) out.add(`${dir}/${name}`);
  }
  return [...out].sort();
}

function writeIfChanged(file, text) {
  if (readIfExists(file) === text) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

/** Writes the bundles; returns the files it changed. */
export async function writeBundles(root = REPO_ROOT, areas = null) {
  const list = areas || await loadAreas(root);
  const { catalogs } = readCatalogs(list, root);
  const changed = [];
  for (const [lang, text] of buildBundles(list, catalogs)) {
    const file = `${BUNDLE_ROOT}/${lang}.json`;
    if (writeIfChanged(path.join(root, file), text)) changed.push(file);
  }
  return changed;
}

/**
 * Writes each area's en.json from the code (only `onlyArea` when given; an
 * area without keys has none), then the bundles. Returns { changed, problems }.
 */
export async function writeEnglish(root = REPO_ROOT, { onlyArea = '' } = {}) {
  const areas = await loadAreas(root);
  if (onlyArea && !areas.some((area) => area.key === onlyArea)) throw new Error(`no area ${onlyArea} in areas.mjs`);
  const { english, problems } = buildEnglish(areas, extractRepo(root));
  const changed = [];
  for (const area of areas) {
    if (onlyArea && area.key !== onlyArea) continue;
    const file = path.join(root, catalogDir(area), 'en.json');
    const map = english.get(area.key) || {};
    if (!Object.keys(map).length) {
      if (readIfExists(file) !== null) { fs.rmSync(file); changed.push(`${catalogDir(area)}/en.json`); }
      continue;
    }
    if (writeIfChanged(file, canonicalCatalogText(map))) changed.push(`${catalogDir(area)}/en.json`);
  }
  changed.push(...await writeBundles(root, areas));
  return { changed, problems };
}
