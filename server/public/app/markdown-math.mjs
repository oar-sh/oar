// Maths in Markdown: which stretches of a reply are formulas.
//
// A formula is read from its delimiters, never guessed from what stands in a
// parenthesis: `$…$` and `\(…\)` inline, `$$…$$` and `\[…\]` as a display, and
// a fenced `math` block. The rules are tokenizers of the Markdown library, so
// code spans, code blocks, link targets and HTML are out of reach by
// construction, and the formula text reaches KaTeX as it was written (Markdown
// never sees its `\,`, `*` or `_`).
//
// The rules, in full:
// - A boundary stands before an opening delimiter: the start of the text,
//   whitespace, one of `( [ { " ' -`, a non-ASCII character, a line break or
//   an HTML tag. `C:\Program Files\(x86)` and `A$B` open nothing.
// - `$…$`: a non-space after the opening sign; only the next unescaped `$`
//   closes, after a non-space, and before the end, whitespace, punctuation, an
//   HTML tag, a non-ASCII character or an ordinal ending (`$n$th`). At most one line break
//   inside, no backtick. `$5 and $9`, `$HOME/$PATH`, `$(a)$(b)` and the two
//   signs of `/^a$/ or /^b$/` stay text.
// - `$5 or 10$`: a number first, a plain word between spaces and nothing of
//   TeX is a pair of prices. This is the one rule that looks at the content.
// - `\(…\)`: closes within one line break.
// - `$$…$$` inside a line: no space inside either end.
// - `\[ … \]` on one line, wherever it stands: a space inside both ends, as
//   `\[1\]`, `\[x\]` and `## \[Unreleased\]` are escaped brackets.
// - A display that opens at the start of a line runs to a line that ends with
//   its closer. One that opens at the end of a line ("So: $$") runs to a line
//   that is the closer alone. One of `. , ; :` may follow the closer.
// - Nothing but dots is no formula: `$...$` is talk about the notation.
// - A bare `\begin{env}` at the start of a line, for an environment KaTeX
//   sets as a display (align, cases, pmatrix …), is a display up to the line
//   that ends with its `\end{env}`, nesting counted. `\begin{itemize}` and a
//   `\begin` inside a sentence are text.
// What KaTeX then refuses is shown as the source it was (router.js).

const MAX_INLINE_CHARS = 1000;
const MAX_BRACKET_LINE_CHARS = 2000;
const MAX_DISPLAY_CHARS = 10_000;
/** A longer message is rendered without maths, at the Markdown library's own speed. */
export const MATH_MESSAGE_MAX_CHARS = 100_000;

const OPEN_BOUNDARY = /[\s(\[{"'\-]/;
const CLOSE_BOUNDARY = /^[\s.,;:!?)\]}"'\-<]/;
const ORDINAL_ENDING = /^(?:th|st|nd|rd)\b/;
const ONLY_DOTS = /^(?:[.\u2026\s]|\\l?dots)+$/;
const PRICE_START = /^\d/;
const TEX_CHARACTER = /[\\^_{}]/;
const PLAIN_WORD = /(?:^|\s)[A-Za-z]{2,}(?=\s|$)/;
const BLANK_REST = /^[ \t]*(?:\n|$)/;
const FENCE_LINE = /^\s*(?:`{3,}|~{3,})/;
const CLOSING_LINE = /^(.*?)(\$\$|\\\])([.,;:]?)[ \t]*$/;
const MATH_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*math[ \t]*(?:\n|$)/;
const ENVIRONMENT_OPEN = /^\\begin\{([A-Za-z]+\*?)\}/;

/**
 * The environments the bundled KaTeX (0.19.1, src/environments) sets in
 * display mode. A bare `\begin{…}` of any other name (document, itemize,
 * tabular, multline) is text.
 */
export const MATH_ENVIRONMENTS = Object.freeze([
  'equation', 'equation*',
  'align', 'align*', 'aligned', 'split',
  'alignat', 'alignat*', 'alignedat',
  'gather', 'gather*', 'gathered',
  'cases', 'dcases', 'rcases', 'drcases',
  'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix',
  'matrix*', 'pmatrix*', 'bmatrix*', 'Bmatrix*', 'vmatrix*', 'Vmatrix*',
  'smallmatrix', 'subarray',
  'array', 'darray',
  'CD',
]);
const MATH_ENVIRONMENT_SET = new Set(MATH_ENVIRONMENTS);

function isSpace(char) {
  return char === undefined || char === '' || /\s/.test(char);
}

function boundaryBefore(prev) {
  return !prev || OPEN_BOUNDARY.test(prev) || prev.charCodeAt(0) > 127;
}

function boundaryAfter(rest) {
  return rest === '' || CLOSE_BOUNDARY.test(rest) || rest.charCodeAt(0) > 127 || ORDINAL_ENDING.test(rest);
}

function isFormula(tex) {
  return Boolean(tex) && !ONLY_DOTS.test(tex);
}

function looksLikePrices(tex) {
  return PRICE_START.test(tex) && !TEX_CHARACTER.test(tex) && PLAIN_WORD.test(tex);
}

/**
 * The index of `closer` behind `from`, or -1. `closer` is `$`, `$$`, `\)` or
 * `\]`. A backslash escapes the next character. The search ends at the cap,
 * at a second line break (`lineBreaks` allows that many), at a blank line and,
 * for the dollar closers, at a backtick or at a `$` that is not the closer.
 */
function findCloser(src, from, closer, maxChars, lineBreaks) {
  const escapedCloser = closer[0] === '\\';
  const end = Math.min(src.length, from + maxChars);
  let breaks = 0;
  for (let i = from; i < end; i += 1) {
    const char = src[i];
    if (char === '\n') {
      breaks += 1;
      if (breaks > lineBreaks || BLANK_REST.test(src.slice(i + 1, i + 200))) return -1;
      continue;
    }
    if (char === '\\') {
      if (escapedCloser && src[i + 1] === closer[1]) return i;
      i += 1;
      continue;
    }
    if (escapedCloser) continue;
    if (char === '`') return -1;
    if (char === '$') {
      if (closer === '$') return i;
      return src[i + 1] === '$' ? i : -1;
    }
  }
  return -1;
}

/** The closing line `line` is for `closer`, as { texLength, trail }, or null. */
function closingOf(line, closer, closerAlone) {
  const closing = CLOSING_LINE.exec(line);
  if (!closing || closing[2] !== closer || closing[1].includes(closer)) return null;
  if (closerAlone && closing[1].trim()) return null;
  return { texLength: closing[1].length, trail: closing[3] };
}

/**
 * Walks whole lines from `from` to the one that ends the display.
 * @returns {{ texEnd: number, end: number, trail: string } | { stoppedAt: number, hard: boolean }}
 *   the hit, or where the search gave up. `hard`: a blank line, a code
 *   fence, a stray closer or the end of the text ended it, not the size cap.
 */
function findClosingLine(src, from, closer, { closerAlone = false, limitFrom = from } = {}) {
  let lineStart = from;
  while (lineStart < src.length) {
    if (lineStart - limitFrom > MAX_DISPLAY_CHARS) return { stoppedAt: lineStart, hard: false };
    let lineEnd = src.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = src.length;
    const line = src.slice(lineStart, lineEnd);
    if (!line.trim() || FENCE_LINE.test(line)) return { stoppedAt: lineStart, hard: true };
    const closing = closingOf(line, closer, closerAlone);
    if (closing) return { texEnd: lineStart + closing.texLength, end: lineEnd, trail: closing.trail };
    // A closer in the middle of a line belongs to another formula.
    if (line.includes(closer)) return { stoppedAt: lineStart, hard: true };
    lineStart = lineEnd + 1;
  }
  return { stoppedAt: src.length, hard: true };
}

/**
 * How far a search from the start of `text` can read: the lines that start
 * within the size cap of a display, with the line break that ends the last.
 * The cap sits two characters past the environment walk's bound (that walk
 * reads only lines that start within the cap itself), so for an environment
 * the reach compared here can take in one or two more lines than the walk
 * reads (those starting one or two characters past the cap): at most a memo
 * miss, never a wrong answer.
 */
function searchReach(text) {
  const end = text.indexOf('\n', MAX_DISPLAY_CHARS + 2);
  return end < 0 ? text.length : end + 1;
}

/** What a search that stopped at `at` read: up to there, and for a `hard` stop the line there too. */
function readUpTo(text, at, hard) {
  if (!hard) return at;
  const end = text.indexOf('\n', at);
  return end < 0 ? text.length : end + 1;
}

/** Whether `text` reads as the end of the block memo's text from `start` to `end`. */
function readsAsKnown(known, text, end, start = 0) {
  const at = known.text.length - text.length;
  return at >= 0 && text.slice(start, end) === known.text.slice(at + start, at + end);
}

/**
 * A display over lines, `src` starting with its opener: from the opener's
 * own line (`closerAlone` false: it may close there, as in `$$ x $$`) to
 * the line that ends with the closer.
 *
 * `memo` remembers, per closer, the whole lines a failed search found without
 * a closing line, so a paragraph of many unclosed openers is walked once.
 * Places are kept as the length of the text still ahead, which names a place
 * whatever `src` is cut to.
 *
 * `blockMemo` does the same on the block path, in `blockMemo.known`, whose
 * `text` is the one it was made from: there the texts handed over need not
 * end one another (a quote is read in parts into one token list). What it
 * remembers is taken only where `src` reads as that text over the lines it
 * speaks for. What a search finds is kept only where `src` read as that
 * text up to where the search stopped; else the memo starts anew from `src`.
 */
function matchDisplayOverLines(src, closer, { closerAlone = false, memo = null, blockMemo = null } = {}) {
  let firstEnd = src.indexOf('\n', 2);
  if (firstEnd < 0) firstEnd = src.length;
  const firstLine = src.slice(2, firstEnd);
  let hit = null;
  let closingFirst = closerAlone ? null : closingOf(firstLine, closer, false);
  if (closingFirst && closer === '\\]') {
    // On one line, brackets without blanks inside are escaped brackets.
    const inner = firstLine.slice(0, closingFirst.texLength);
    if (!(isSpace(inner[0]) && isSpace(inner[inner.length - 1]))) return null;
  }
  if (closingFirst) {
    hit = { texEnd: 2 + closingFirst.texLength, end: firstEnd, trail: closingFirst.trail };
  } else {
    if (firstLine.includes(closer) || firstEnd >= src.length) return null;
    let from = firstEnd + 1;
    const ahead = src.length - from;
    const known = closerAlone ? null : (blockMemo ? blockMemo.known : memo)?.[closer];
    let covered = Boolean(known) && known.until < ahead && ahead <= known.from;
    let checked = 0;
    if (covered && blockMemo) {
      checked = readUpTo(src, src.length - known.until, known.hard);
      covered = readsAsKnown(blockMemo.known, src, checked);
      if (!covered) checked = 0;
    }
    if (covered) {
      if (known.hard) return null;
      from = src.length - known.until;
    }
    hit = findClosingLine(src, from, closer, { closerAlone, limitFrom: 2 });
    if (hit.texEnd === undefined) {
      let keep = closerAlone ? null : memo;
      if (blockMemo) {
        const read = readUpTo(src, hit.stoppedAt, hit.hard);
        if (!blockMemo.known || !readsAsKnown(blockMemo.known, src, read, checked)) blockMemo.known = { text: src };
        keep = blockMemo.known;
      }
      if (keep) keep[closer] = { from: covered ? known.from : ahead, until: src.length - hit.stoppedAt, hard: hit.hard };
      return null;
    }
  }
  const tex = src.slice(2, hit.texEnd).trim();
  if (!isFormula(tex)) return null;
  return { raw: src.slice(0, hit.texEnd + closer.length), rawEnd: hit.end, tex, display: true, trail: hit.trail };
}

/** Whether the `\` at `index` is a command's own, not the second half of `\\`. */
function commandAt(text, index) {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 0;
}

/**
 * A bare environment, `src` starting with `\begin{env}` for one of
 * MATH_ENVIRONMENTS: a display up to the line that ends with the matching
 * `\end{env}` (environments of the same name inside it are counted; one of
 * `. , ; :` may follow). A blank line, a code fence or the size cap ends the
 * search, as for `$$`. The TeX is the source as written, `\begin` to `\end`.
 *
 * `memo` keeps the environments of the text paired (see environmentPairs),
 * so a paragraph of many openers is read once, not once per opener.
 * @returns {{ raw: string, rawEnd: number, tex: string, display: true, trail: string } | null}
 */
function matchEnvironment(src, memo = null) {
  const open = ENVIRONMENT_OPEN.exec(src);
  if (!open || !MATH_ENVIRONMENT_SET.has(open[1])) return null;
  if (memo) return pairedEnvironment(src, open[1], memo);
  const begin = `\\begin{${open[1]}}`;
  const end = `\\end{${open[1]}}`;
  let depth = 0;
  let lineStart = 0;
  while (lineStart < src.length && lineStart <= MAX_DISPLAY_CHARS) {
    let lineEnd = src.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = src.length;
    const line = src.slice(lineStart, lineEnd);
    if (lineStart > 0 && (!line.trim() || FENCE_LINE.test(line))) return null;
    let at = 0;
    while (at < line.length) {
      const nextBegin = line.indexOf(begin, at);
      const nextEnd = line.indexOf(end, at);
      if (nextBegin < 0 && nextEnd < 0) break;
      if (nextBegin >= 0 && (nextEnd < 0 || nextBegin < nextEnd)) {
        if (commandAt(line, nextBegin)) depth += 1;
        at = nextBegin + begin.length;
        continue;
      }
      at = nextEnd + end.length;
      if (!commandAt(line, nextEnd)) continue;
      depth -= 1;
      if (depth > 0) continue;
      const closing = /^([.,;:]?)[ \t]*$/.exec(line.slice(at));
      if (!closing) return null;
      const texEnd = lineStart + at;
      return { raw: src.slice(0, texEnd), rawEnd: lineEnd, tex: src.slice(0, texEnd), display: true, trail: closing[1] };
    }
    lineStart = lineEnd + 1;
  }
  return null;
}

const ENVIRONMENT_TAG = /\\(begin|end)\{([A-Za-z]+\*?)\}/g;

/**
 * Every `\begin{env}` of `text` with the `\end{env}` that brings its count
 * back to zero, as the search of matchEnvironment counts: one pass, a stack
 * per environment, escaped tags left out. Also per pair, whether a blank
 * line or a code fence stands between them (a stop line). Places are kept
 * as the length of the text still ahead, as in matchDisplayOverLines.
 * @returns {Map<number, { name: string, end: number, lineStart: number, lineEnd: number, stopped: boolean }>}
 *   per `\begin` (keyed by the text ahead of it); `end` -1: none.
 */
function environmentPairs(text) {
  const pairs = new Map();
  const opened = new Map();
  let lineStart = 0;
  let lineEnd = text.indexOf('\n');
  if (lineEnd < 0) lineEnd = text.length;
  // Stop lines from the first line on; a pair whose two lines differ in it has one between.
  let stops = 0;
  for (const tag of text.matchAll(ENVIRONMENT_TAG)) {
    const name = tag[2];
    if (!MATH_ENVIRONMENT_SET.has(name) || !commandAt(text, tag.index)) continue;
    while (lineEnd < tag.index) {
      lineStart = lineEnd + 1;
      lineEnd = text.indexOf('\n', lineStart);
      if (lineEnd < 0) lineEnd = text.length;
      const line = text.slice(lineStart, lineEnd);
      if (!line.trim() || FENCE_LINE.test(line)) stops += 1;
    }
    let stack = opened.get(name);
    if (!stack) {
      stack = [];
      opened.set(name, stack);
    }
    if (tag[1] === 'begin') {
      const pair = { name, end: -1, lineStart: -1, lineEnd: -1, stopped: false };
      pairs.set(text.length - tag.index, pair);
      stack.push({ pair, stops });
      continue;
    }
    const begin = stack.pop();
    if (!begin) continue;
    begin.pair.end = text.length - (tag.index + tag[0].length);
    begin.pair.lineStart = text.length - lineStart;
    begin.pair.lineEnd = text.length - lineEnd;
    begin.pair.stopped = begin.stops !== stops;
  }
  return pairs;
}

/**
 * matchEnvironment with the text's pairs in `memo`: the same result as its
 * search, read in constant time. The pairs hold for any `src` the text ends
 * with; a `src` they do not know (a longer one) is paired anew.
 */
function pairedEnvironment(src, name, memo) {
  let pair = memo.environments?.get(src.length);
  if (!pair || pair.name !== name) {
    memo.environments = environmentPairs(src);
    pair = memo.environments.get(src.length);
  }
  return environmentOf(src, pair);
}

/** The display `pair` (one of environmentPairs) makes of `src`, which starts with its `\begin`, or null. */
function environmentOf(src, pair) {
  if (pair.end < 0 || pair.stopped) return null;
  // The search reads lines that start within the size cap; the opener's own starts at 0.
  if (src.length - pair.lineStart > MAX_DISPLAY_CHARS) return null;
  const texEnd = src.length - pair.end;
  const rawEnd = src.length - pair.lineEnd;
  const closing = /^([.,;:]?)[ \t]*$/.exec(src.slice(texEnd, rawEnd));
  if (!closing) return null;
  return { raw: src.slice(0, texEnd), rawEnd, tex: src.slice(0, texEnd), display: true, trail: closing[1] };
}

/**
 * matchEnvironment on the block path, with the pairs of the block memo's
 * text (see matchDisplayOverLines). They are taken where `src` reads as that
 * text's end as far as the search reads: to the line of the end, or as far
 * as the size cap lets it. Else the memo starts anew from `src`.
 */
function blockEnvironment(src, blockMemo) {
  const open = ENVIRONMENT_OPEN.exec(src);
  if (!open || !MATH_ENVIRONMENT_SET.has(open[1])) return null;
  const pairAhead = (known) => {
    known.environments ??= environmentPairs(known.text);
    return known.environments.get(src.length);
  };
  let known = blockMemo.known;
  let pair = known && known.text.length >= src.length ? pairAhead(known) : undefined;
  const reach = pair && pair.end >= 0 && src.length - pair.lineStart <= MAX_DISPLAY_CHARS
    ? Math.min(src.length, src.length - pair.lineEnd + 1)
    : searchReach(src);
  if (!known || !readsAsKnown(known, src, reach)) {
    known = { text: src };
    blockMemo.known = known;
    pair = pairAhead(known);
  }
  // None where the memo's text has a backslash before this `\begin`: there it is no command.
  return pair ? environmentOf(src, pair) : matchEnvironment(src);
}

/**
 * The formula `src` starts with, or null. `prev` is the character before it
 * ('' at the start of the text). `atLineStart` says whether only blanks stand
 * between the last line break and `src`.
 * @returns {{ raw: string, tex: string, display: boolean } | null}
 */
export function matchInlineMath(src, prev = '', { atLineStart = !prev || prev === '\n', memo = null } = {}) {
  const text = String(src ?? '');
  const first = text[0];
  if (first !== '$' && first !== '\\') return null;
  if (!boundaryBefore(prev)) return null;
  const opener = text.slice(0, 2);

  if (text.startsWith('\\begin{')) {
    // A bare environment is a display only where it starts its line.
    if (!atLineStart) return null;
    const environment = matchEnvironment(text, memo);
    return environment ? { raw: environment.raw, tex: environment.tex, display: true } : null;
  }

  if (opener === '\\(') {
    const close = findCloser(text, 2, '\\)', MAX_INLINE_CHARS, 1);
    if (close < 0) return null;
    const tex = text.slice(2, close).trim();
    return isFormula(tex) ? { raw: text.slice(0, close + 2), tex, display: false } : null;
  }

  if (opener === '$$' || opener === '\\[') {
    const closer = opener === '$$' ? '$$' : '\\]';
    // The opener starts its line, or ends it ("So: $$"): the display runs over lines.
    const opensAtLineEnd = !atLineStart && BLANK_REST.test(text.slice(2, 200)) && text.indexOf('\n', 2) >= 0;
    if (atLineStart || opensAtLineEnd) {
      const overLines = matchDisplayOverLines(text, closer, { closerAlone: opensAtLineEnd, memo });
      if (overLines) return { raw: overLines.raw, tex: overLines.tex, display: true };
    }
    const close = findCloser(text, 2, closer, opener === '$$' ? MAX_DISPLAY_CHARS : MAX_BRACKET_LINE_CHARS, 0);
    if (close < 0) return null;
    const inner = text.slice(2, close);
    if (opener === '$$') {
      if (isSpace(inner[0]) || isSpace(inner[inner.length - 1])) return null;
      if (text[close + 2] === '$' || !boundaryAfter(text.slice(close + 2, close + 5))) return null;
    } else if (!(isSpace(inner[0]) && isSpace(inner[inner.length - 1]))) {
      return null;
    }
    const tex = inner.trim();
    return isFormula(tex) ? { raw: text.slice(0, close + 2), tex, display: true } : null;
  }

  if (first !== '$' || isSpace(text[1])) return null;
  const close = findCloser(text, 1, '$', MAX_INLINE_CHARS, 1);
  if (close < 0 || isSpace(text[close - 1]) || text[close + 1] === '$') return null;
  if (!boundaryAfter(text.slice(close + 1, close + 4))) return null;
  const tex = text.slice(1, close);
  if (!isFormula(tex) || looksLikePrices(tex)) return null;
  return { raw: text.slice(0, close + 1), tex, display: false };
}

function matchMathFence(src) {
  const open = MATH_FENCE_OPEN.exec(src);
  if (!open) return null;
  const fence = open[1];
  let lineStart = open[0].length;
  while (lineStart < src.length) {
    let lineEnd = src.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = src.length;
    const line = src.slice(lineStart, lineEnd).trim();
    if (line.length >= fence.length && line[0] === fence[0] && line === line[0].repeat(line.length)) {
      const tex = src.slice(open[0].length, lineStart).trim();
      if (!tex) return null;
      return { raw: src.slice(0, Math.min(src.length, lineEnd + 1)), source: src.slice(0, lineEnd), tex, display: true, trail: '' };
    }
    lineStart = lineEnd + 1;
  }
  // Not closed yet (a reply still streaming): the library shows it as code.
  return null;
}

/**
 * The display block `src` starts with, or null: `$$` or `\[` at the start of
 * a line up to the line that ends with the closer, or a fenced `math` block.
 * `raw` takes the rest of the closing line with it; `source` is the formula
 * as written, up to its closer, and `trail` the punctuation behind that.
 *
 * `memo`, an object the caller keeps over the texts it hands over, lets a
 * run of openers no display closes be read once, not once per opener. The
 * texts need not end one another: what it holds is taken only where they do.
 * @returns {{ raw: string, source: string, tex: string, display: true, trail: string } | null}
 */
export function matchMathBlock(src, { memo = null } = {}) {
  const text = String(src ?? '');
  const fence = matchMathFence(text);
  if (fence) return fence;
  const bare = /^ {0,3}(?=\\begin\{)/.exec(text);
  if (bare) {
    const body = text.slice(bare[0].length);
    const environment = memo ? blockEnvironment(body, memo) : matchEnvironment(body);
    if (!environment) return null;
    return {
      raw: text.slice(0, Math.min(text.length, bare[0].length + environment.rawEnd + 1)),
      source: environment.raw,
      tex: environment.tex,
      display: true,
      trail: environment.trail,
    };
  }
  const open = /^ {0,3}(\$\$|\\\[)/.exec(text);
  if (!open) return null;
  const closer = open[1] === '$$' ? '$$' : '\\]';
  const indent = open[0].length - 2;
  const match = matchDisplayOverLines(text.slice(indent), closer, { blockMemo: memo });
  if (!match) return null;
  return {
    raw: text.slice(0, Math.min(text.length, indent + match.rawEnd + 1)),
    source: match.raw,
    tex: match.tex,
    display: true,
    trail: match.trail,
  };
}

/**
 * The TeX handed to KaTeX. In a one-line formula a bare `%` is escaped: TeX
 * reads it as the start of a comment, so `$50%$` came out as "50".
 */
export function texForKatex(tex) {
  const text = String(tex ?? '');
  if (text.includes('\n') || !text.includes('%')) return text;
  return text.replace(/\\[\s\S]|%/g, (match) => (match === '%' ? '\\%' : match));
}

/** Whether `source` holds anything a formula could start with. */
export function sourceHasMathDelimiters(source) {
  const text = String(source ?? '');
  return text.includes('$') || text.includes('\\(') || text.includes('\\[') || text.includes('\\begin{')
    || /(?:`{3,}|~{3,})[ \t]*math/.test(text);
}

/** Maths applies to `source`: it has a delimiter and is not over the size cap. */
export function mathAppliesTo(source) {
  const text = String(source ?? '');
  return text.length <= MATH_MESSAGE_MAX_CHARS && sourceHasMathDelimiters(text);
}

let mathEnabled = true;

/** Switches the tokenizers off for the next parse (a message without maths, or one over the cap). */
export function setMathEnabled(enabled) {
  mathEnabled = Boolean(enabled);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * A formula as a placeholder: its source as text, its TeX in `data-tex`.
 * KaTeX fills it in after the HTML is sanitised (router.js); where KaTeX is
 * missing or refuses the formula, the placeholder stays, and reads as the
 * source that was written.
 */
export function mathPlaceholderHtml({ raw, tex, display }) {
  const mode = display ? 'display' : 'inline';
  return `<span data-math="${mode}" data-tex="${escapeHtml(tex)}">${escapeHtml(String(raw ?? '').trim())}</span>`;
}

// Per list of inline tokens: the text the tokenizer was handed on its last
// call, what failed searches for a closing line found, and the text's
// environments paired. The library asks
// the tokenizer at every step of its inline loop, so the text handed over
// last ends where the current one begins, and the character before `src` is
// read in constant time. (The last token's own `raw` grows by concatenation;
// reading its end is quadratic over a long paragraph.)
const inlineRuns = new WeakMap();

function inlineMathTokenizer(src, tokens) {
  if (!mathEnabled) return undefined;
  let run = inlineRuns.get(tokens);
  const before = run ? run.src : null;
  if (!run) {
    run = { src, memo: {}, nextOpenerAhead: undefined };
    inlineRuns.set(tokens, run);
  } else {
    run.src = src;
  }
  activeRun = run;
  const first = src[0];
  if (first !== '$' && first !== '\\') return undefined;

  let prev = '';
  let atLineStart = true;
  const last = tokens.length ? tokens[tokens.length - 1] : null;
  if (before !== null && !(last && (last.type === 'html' || last.type === 'br'))) {
    let index = before.length - src.length - 1;
    prev = index >= 0 ? before[index] : '';
    while (index >= 0 && (before[index] === ' ' || before[index] === '\t')) index -= 1;
    atLineStart = index < 0 ? !prev : before[index] === '\n';
  }
  const match = matchInlineMath(src, prev, { atLineStart, memo: run.memo });
  return match ? { type: 'mathInline', ...match } : undefined;
}

function opensAt(src, index) {
  const next = src[index + 1];
  return next === '(' || next === '[' || src.startsWith('\\begin{', index);
}

/** The index of the next `$`, `\(`, `\[` or `\begin{` in `src`, or undefined. */
function nextOpenerIndex(src) {
  const dollar = src.indexOf('$');
  // Backslashes are looked for before the dollar only: a search past it read
  // the rest of the message on every `$`.
  const before = dollar < 0 ? src : src.slice(0, dollar);
  let backslash = before.indexOf('\\');
  while (backslash >= 0 && !opensAt(src, backslash)) {
    // `\\(` is an escaped backslash before a parenthesis, not an opener.
    backslash = before.indexOf('\\', backslash + (src[backslash + 1] === '\\' ? 2 : 1));
  }
  if (backslash >= 0) return backslash;
  return dollar < 0 ? undefined : dollar;
}

// The run whose tokenizer call came last. The library asks `start` in the
// same step of the same inline loop, with that call's text less its first
// character, which is how the run is recognised here.
let activeRun = null;

/**
 * Where the library's text rule has to stop: the next possible opener. The
 * library asks at every step of a paragraph; the answer is kept per run as
 * the length of the text behind the opener, so a long paragraph is searched
 * once and not once per step.
 */
function inlineMathStart(src) {
  if (!mathEnabled) return undefined;
  const run = activeRun && activeRun.src.length === src.length + 1 && activeRun.src[1] === src[0] ? activeRun : null;
  if (run && run.nextOpenerAhead !== undefined) {
    if (run.nextOpenerAhead < 0) return undefined;
    if (run.nextOpenerAhead <= src.length) return src.length - run.nextOpenerAhead;
  }
  const index = nextOpenerIndex(src);
  if (run) run.nextOpenerAhead = index === undefined ? -1 : src.length - index;
  return index;
}

// Per list of block tokens: the block rule's memo (matchMathBlock). The
// library hands the rule the rest of the text at every step; a quote whose
// lines run on without `>` is read in parts into one list.
const blockRuns = new WeakMap();

function blockMathTokenizer(src, tokens) {
  if (!mathEnabled) return undefined;
  const first = src[0];
  if (first !== '$' && first !== '\\' && first !== ' ' && first !== '`' && first !== '~') return undefined;
  let memo = blockRuns.get(tokens);
  if (!memo) {
    memo = {};
    blockRuns.set(tokens, memo);
  }
  const match = matchMathBlock(src, { memo });
  return match ? { type: 'mathBlock', ...match } : undefined;
}

function holdsMath(tokens) {
  return Array.isArray(tokens)
    && tokens.some((token) => token.type === 'mathInline' || token.type === 'mathBlock' || holdsMath(token.tokens));
}

/**
 * An image's alternative text is an attribute: a formula placeholder in it
 * would end the attribute and spill its rest into the page. Such an alt text
 * is read again without the maths rules, as the library reads it alone.
 *
 * Runs once over the finished token tree. (The library's own `walkTokens`
 * gathers its callbacks' results by concatenation, which is quadratic in the
 * number of tokens of a long message.)
 */
function imageAltsWithoutMath(tokens, lexInline) {
  if (!Array.isArray(tokens)) return;
  for (const token of tokens) {
    if (token.type === 'image') {
      if (holdsMath(token.tokens)) token.tokens = lexInline(token.text);
      continue;
    }
    imageAltsWithoutMath(token.tokens, lexInline);
    imageAltsWithoutMath(token.items, lexInline);
    if (token.type === 'table') {
      for (const cell of token.header) imageAltsWithoutMath(cell.tokens, lexInline);
      for (const row of token.rows) for (const cell of row) imageAltsWithoutMath(cell.tokens, lexInline);
    }
  }
}

/** Installs the maths rules on a Markdown library; false when it cannot take them. */
export function useMathMarkdown(markdown) {
  if (!markdown || typeof markdown.use !== 'function') return false;
  const Lexer = markdown.Lexer;
  markdown.use({
    hooks: {
      processAllTokens(tokens) {
        if (!mathEnabled) return tokens;
        imageAltsWithoutMath(tokens, (text) => {
          if (typeof Lexer !== 'function') return [{ type: 'text', raw: text, text }];
          mathEnabled = false;
          try {
            // With the document's link definitions, as the first reading had them.
            const lexer = new Lexer(this.options);
            if (tokens.links) lexer.tokens.links = tokens.links;
            return lexer.inlineTokens(text);
          } finally {
            mathEnabled = true;
          }
        });
        return tokens;
      },
    },
    extensions: [
      {
        name: 'mathBlock',
        level: 'block',
        tokenizer: blockMathTokenizer,
        renderer: (token) => `<p>${mathPlaceholderHtml({ ...token, raw: token.source })}${escapeHtml(token.trail || '')}</p>\n`,
      },
      {
        name: 'mathInline',
        level: 'inline',
        start: inlineMathStart,
        tokenizer: inlineMathTokenizer,
        renderer: (token) => mathPlaceholderHtml(token),
      },
    ],
  });
  return true;
}
