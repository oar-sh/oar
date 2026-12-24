// Markdown, as agents write it, turned into Telegram formatting: plain text
// with message entities (bold, italic, strikethrough, inline code, code
// blocks, links, quotes). No parse_mode is sent, so the text itself needs no
// escaping and no mark of the Markdown is left in it; the entities say what
// is formatted, by UTF-16 offsets (a JavaScript string's indices).
//
// Headings become a bold line, list bullets "• ", a table one plain line per
// row with its cells joined by " · " (the separator row dropped), a rule a
// short line. A link keeps its URL only when it is http(s), tg: or mailto:;
// any other shows as "label (target)".
//
// Emphasis follows CommonMark's flanking rules, and stricter: a mark with a
// word character right next to it on the outside never opens or closes, so
// snake_case and 2*3*4 keep their characters. A bare URL, and a word that is
// a path with a mark next to a slash (src/**/*.mjs, cache/*; emphasis that
// wraps the whole word, as in **server/**, does not count), is copied as it
// is, marks and all; inline code is literal. A mark that does not close stays as
// it was written.
//
// The conversion is bounded: a text over MARKDOWN_MAX_CHARS, marks nested
// deeper than MARKDOWN_MAX_NESTING or a scan past its step budget throws a
// MarkdownLimitError, and the caller sends the text plain.
//
// Splitting at Telegram's limit, and the plain fallback a refused piece goes
// out as, are the API client's (telegram-api.mjs).

export const MARKDOWN_MAX_CHARS = 40_000;
export const MARKDOWN_MAX_NESTING = 16;
const STEP_BUDGET = 2_000_000;

const ESCAPABLE = /[!-/:-@[-`{-~]/;
const LINK_URL_RE = /^(?:https?:\/\/|tg:\/\/|mailto:)\S+$/i;
const BARE_URL_RE = /(?:https?:\/\/|tg:\/\/|mailto:|www\.)[^\s<>]+/iy;
const TOKEN_RE = /[^\s`[\]]+(?=\s|$)/y;
const PATH_MARK_RE = /\/[*_~]|[*_~]\//;
// One run of up to three marks around a whole word, the same on both sides,
// with quotes or brackets and punctuation outside it: **/api/health**,
// "**docs/**", **server/**. Its second group is the word inside.
const WRAPPED_WORD_RE = /^["'(\[{«“‘]*([*_~]{1,3})(?![*_~])(.*[^*_~])\1[.,:;!?"')\]}»”’]*$/u;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RULE_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/;
const BULLET_RE = /^([ \t]*)[-*+][ \t]+(.*)$/;
const TABLE_SEPARATOR_RE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const RULE_TEXT = '———';
const CELL_JOIN = ' · ';

/** The text is too long, too deeply nested or too costly to convert: send it plain. */
export class MarkdownLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MarkdownLimitError';
  }
}

let budget = null;

function tick(steps = 1) {
  if (budget && (budget.left -= steps) < 0) throw new MarkdownLimitError('the Markdown is too costly to convert');
}

function withBudget(run) {
  if (budget) return run();
  budget = { left: STEP_BUDGET };
  try { return run(); } finally { budget = null; }
}

function isSpace(ch) {
  return ch === undefined || /\s/.test(ch);
}

function isWordChar(ch) {
  return ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
}

function isPunct(ch) {
  return ch !== undefined && /[\p{P}\p{S}]/u.test(ch);
}

/** A run of text with its entities, offsets from the run's start. */
function createBuilder() {
  let text = '';
  const entities = [];
  return {
    get length() { return text.length; },
    append(value) { text += value; },
    appendFormatted(part, type = null, extra = null) {
      const start = text.length;
      text += part.text;
      for (const entity of part.entities) entities.push({ ...entity, offset: entity.offset + start });
      if (type && part.text.length) entities.push({ type, offset: start, length: part.text.length, ...(extra || {}) });
    },
    done: () => ({ text, entities }),
  };
}

function runLength(str, i) {
  let n = 0;
  while (str[i + n] === str[i]) n += 1;
  tick(n);
  return n;
}

// The end of the code span that starts at `i` (a run of backticks), or -1.
// A run length that found no end from some point finds none further on.
function codeSpanEnd(str, i, cache) {
  const n = runLength(str, i);
  const failed = cache.code.get(n);
  if (failed !== undefined && i >= failed) return -1;
  let j = i + n;
  while (j < str.length) {
    tick();
    if (str[j] !== '`') { j += 1; continue; }
    const m = runLength(str, j);
    if (m === n) return j;
    j += m;
  }
  cache.code.set(n, Math.min(failed ?? Infinity, i));
  return -1;
}

// A bare URL without what follows it in the sentence: trailing punctuation
// and marks, and a closing parenthesis it did not open.
function urlLength(url) {
  let end = url.length;
  let open = 0;
  let close = 0;
  for (const ch of url) {
    if (ch === '(') open += 1;
    else if (ch === ')') close += 1;
  }
  while (end > 0) {
    const ch = url[end - 1];
    if ('*_~.,:;!?\'"'.includes(ch)) end -= 1;
    else if (ch === ')' && close > open) { end -= 1; close -= 1; }
    else break;
  }
  return end;
}

// The length of the bare URL at `i`, or of a word there that is a path with
// a mark next to a slash (src/**/*.mjs), or 0: either is copied as written.
// One run of marks that wraps the word on both sides is its emphasis, not
// part of the path, so **/api/health** and **server/** still format; a run
// on one side only (cache/*, **/node_modules) is a glob, and so is a word
// wrapped around a slash at both ends (**/api/**).
function literalAt(str, i) {
  const ch = str[i];
  if ('hHtTmMwW'.includes(ch) && !isWordChar(str[i - 1])) {
    BARE_URL_RE.lastIndex = i;
    const match = BARE_URL_RE.exec(str);
    if (match) {
      tick(match[0].length);
      return urlLength(match[0]);
    }
  }
  if (isSpace(str[i - 1]) || str[i - 1] === '(') {
    TOKEN_RE.lastIndex = i;
    const match = TOKEN_RE.exec(str);
    if (match) {
      tick(match[0].length);
      const pair = WRAPPED_WORD_RE.exec(match[0]);
      const word = pair && !(pair[2].startsWith('/') && pair[2].endsWith('/')) ? pair[2] : match[0];
      if (PATH_MARK_RE.test(word)) return match[0].length;
    }
  }
  return 0;
}

// The CommonMark flanking of the run of marks [start, end), with a word
// character outside the run ruling it out either way.
function canOpen(str, start, end) {
  const before = str[start - 1];
  const after = str[end];
  if (isSpace(after) || isWordChar(before)) return false;
  const left = !isPunct(after) || isSpace(before) || isPunct(before);
  if (!left) return false;
  if (str[start] === '_') {
    const right = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
    if (right && !isPunct(before)) return false;
  }
  return true;
}

function canClose(str, start, end) {
  const before = str[start - 1];
  const after = str[end];
  if (isSpace(before) || isWordChar(after)) return false;
  const right = !isPunct(before) || isSpace(after) || isPunct(after);
  if (!right) return false;
  if (str[start] === '_') {
    const left = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
    if (left && !isPunct(after)) return false;
  }
  return true;
}

// Where a mark of `n` times `ch` closes after `from`, or -1: a run of exactly
// `n` (or of three or more, for `***`), its last `n` characters. Code spans,
// bare URLs, paths and escapes are passed over. A mark that found no closer from
// some point finds none further on.
function findCloser(str, from, ch, n, cache) {
  const key = `${ch}${n}`;
  const failed = cache.closers.get(key);
  if (failed !== undefined && from >= failed) return -1;
  let j = from;
  while (j < str.length) {
    tick();
    const c = str[j];
    if (c === '\\' && ESCAPABLE.test(str[j + 1] ?? '')) { j += 2; continue; }
    if (c === '`') {
      const end = codeSpanEnd(str, j, cache);
      j = end > 0 ? end + runLength(str, end) : j + runLength(str, j);
      continue;
    }
    const url = literalAt(str, j);
    if (url) { j += url; continue; }
    if (c === ch) {
      const run = runLength(str, j);
      const fits = run === n || (ch !== '~' && run >= 3);
      if (fits && canClose(str, j, j + run)) return j + run - n;
      j += run;
      continue;
    }
    j += 1;
  }
  cache.closers.set(key, Math.min(failed ?? Infinity, from));
  return -1;
}

// `[label](target)` with `[` at `i`: its parts and where it ends, or null.
// Brackets in the label and parentheses in the target are balanced.
function linkAt(str, i, cache) {
  let depth = 0;
  let j = i;
  for (; j < str.length; j += 1) {
    tick();
    const ch = str[j];
    if (ch === '\\') { j += 1; continue; }
    if (ch === '`') {
      const end = codeSpanEnd(str, j, cache);
      if (end > 0) { j = end + runLength(str, end) - 1; continue; }
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (j >= str.length || str[j + 1] !== '(') return null;
  let k = j + 2;
  let parens = 0;
  for (; k < str.length; k += 1) {
    tick();
    const ch = str[k];
    if (ch === '\\') { k += 1; continue; }
    if (ch === '(') parens += 1;
    else if (ch === ')') {
      if (parens === 0) break;
      parens -= 1;
    } else if (/\s/.test(ch)) return null;
  }
  if (k >= str.length) return null;
  const target = str.slice(j + 2, k).replace(/^<(.*)>$/, '$1');
  if (!target) return null;
  return { label: str.slice(i + 1, j), target, end: k + 1 };
}

const MARKS = Object.freeze({ '*': ['italic', 'bold'], _: ['italic', 'bold'], '~': [null, 'strikethrough'] });

function inline(str, depth) {
  if (depth > MARKDOWN_MAX_NESTING) throw new MarkdownLimitError('the Markdown is nested too deeply');
  const cache = { code: new Map(), closers: new Map() };
  const out = createBuilder();
  let plain = '';
  const flush = () => {
    if (plain) out.append(plain);
    plain = '';
  };
  let i = 0;
  while (i < str.length) {
    tick();
    const ch = str[i];
    if (ch === '\\' && ESCAPABLE.test(str[i + 1] ?? '')) {
      plain += str[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const n = runLength(str, i);
      const end = codeSpanEnd(str, i, cache);
      if (end < 0) {
        plain += str.slice(i, i + n);
        i += n;
        continue;
      }
      let code = str.slice(i + n, end);
      if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
      flush();
      out.appendFormatted({ text: code, entities: [] }, 'code');
      i = end + n;
      continue;
    }
    if (ch === '[' || (ch === '!' && str[i + 1] === '[')) {
      const link = linkAt(str, ch === '!' ? i + 1 : i, cache);
      if (link) {
        flush();
        const label = inline(link.label, depth + 1);
        if (LINK_URL_RE.test(link.target)) {
          out.appendFormatted(label.text.trim() ? label : { text: link.target, entities: [] }, 'text_link', { url: link.target });
        } else {
          out.appendFormatted(label);
          out.append(label.text.trim() ? ` (${link.target})` : link.target);
        }
        i = link.end;
        continue;
      }
    }
    const url = literalAt(str, i);
    if (url) {
      plain += str.slice(i, i + url);
      i += url;
      continue;
    }
    if (MARKS[ch]) {
      const run = runLength(str, i);
      const n = ch === '~' ? (run === 2 ? 2 : 0) : Math.min(run, 2);
      if (n && canOpen(str, i, i + run)) {
        const close = findCloser(str, i + run, ch, n, cache);
        if (close > 0) {
          const inner = inline(str.slice(i + n, close), depth + 1);
          if (inner.text.trim()) {
            flush();
            out.appendFormatted(inner, MARKS[ch][n - 1]);
            i = close + n;
            continue;
          }
        }
      }
      // A mark that does not open here is text, all of its run.
      plain += str.slice(i, i + run);
      i += run;
      continue;
    }
    plain += ch;
    i += 1;
  }
  flush();
  return out.done();
}

/** One line (or a cell) of inline Markdown: `{ text, entities }`. */
export function inlineMarkdown(source) {
  return withBudget(() => inline(String(source ?? ''), 0));
}

function tableCells(line) {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells = [];
  let cell = '';
  for (let i = 0; i < row.length; i += 1) {
    if (row[i] === '\\' && row[i + 1] === '|') { cell += '|'; i += 1; continue; }
    if (row[i] === '|') { cells.push(cell.trim()); cell = ''; continue; }
    cell += row[i];
  }
  cells.push(cell.trim());
  return cells;
}

function isTableRow(line) {
  return /^ {0,3}\|/.test(line) || (line.includes('|') && line.trim().length > 0);
}

// Offsets and lengths that stay inside the text, entities that are empty
// dropped, the text without blanks at its ends; sorted by offset, the outer
// of two at the same offset first.
export function trimFormatted({ text, entities = [] }) {
  const value = String(text ?? '');
  const lead = value.length - value.trimStart().length;
  const body = value.trim();
  const out = [];
  for (const entity of entities) {
    const start = Math.max(0, entity.offset - lead);
    const end = Math.min(body.length, entity.offset + entity.length - lead);
    if (end > start) out.push({ ...entity, offset: start, length: end - start });
  }
  out.sort((a, b) => a.offset - b.offset || b.length - a.length);
  return { text: body, entities: out };
}

/**
 * Markdown to Telegram formatting: `{ text, entities }`, the text trimmed.
 * The entities go to sendMessage as they are, with no parse_mode. Throws a
 * MarkdownLimitError past the size, nesting or cost limits.
 */
export function markdownToTelegram(markdown) {
  const source = String(markdown ?? '');
  if (source.length > MARKDOWN_MAX_CHARS) throw new MarkdownLimitError('the Markdown is too long to convert');
  return withBudget(() => blocks(source));
}

function blocks(source) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out = createBuilder();
  let first = true;
  const newline = () => {
    if (!first) out.append('\n');
    first = false;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const body = [];
      i += 1;
      while (i < lines.length) {
        const close = lines[i].trim();
        if (close.length >= marker.length && close.startsWith(marker) && /^[`~]+$/.test(close) && close[0] === marker[0]) { i += 1; break; }
        body.push(lines[i]);
        i += 1;
      }
      const code = body.join('\n');
      newline();
      if (code.trim()) out.appendFormatted({ text: code, entities: [] }, 'pre', fence[2] ? { language: fence[2] } : null);
      continue;
    }
    if (isTableRow(line) && i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const rows = [line];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(lines[i++]);
      for (const row of rows) {
        newline();
        out.appendFormatted(inlineMarkdown(tableCells(row).filter((cell, n, all) => cell || (n > 0 && n < all.length - 1)).join(CELL_JOIN)));
      }
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      newline();
      out.appendFormatted(inlineMarkdown(heading[2]), 'bold');
      i += 1;
      continue;
    }
    if (RULE_RE.test(line)) {
      newline();
      out.append(RULE_TEXT);
      i += 1;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const quote = createBuilder();
      let firstQuoted = true;
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        if (!firstQuoted) quote.append('\n');
        firstQuoted = false;
        quote.appendFormatted(inlineMarkdown(QUOTE_RE.exec(lines[i])[1]));
        i += 1;
      }
      newline();
      out.appendFormatted(trimFormatted(quote.done()), 'blockquote');
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    newline();
    if (bullet) {
      out.append(`${bullet[1]}• `);
      out.appendFormatted(inlineMarkdown(bullet[2]));
    } else {
      out.appendFormatted(inlineMarkdown(line));
    }
    i += 1;
  }
  return trimFormatted(out.done());
}
