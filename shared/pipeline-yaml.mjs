'use strict';

// The YAML subset of a pipeline file's header (shared/pipeline-format.mjs):
// a reader that keeps where every entry stands, and a writer.
//
// Inside the subset:
// - block maps (`key: value`, nested by indentation with spaces) and block
//   lists (`- item`, also `- key: value` with further keys below it);
// - flow maps and lists (`{ a: 1, b: [x, y] }`), also over several lines;
// - plain scalars on one line: `null` and `~`, `true` and `false`, decimal
//   numbers, everything else text (so `yes`, `no`, `on` and `off` are text);
// - quoted scalars on one line: "..." with the escapes \" \\ \/ \n \t \r \0
//   \b \f \xHH \uHHHH \UHHHHHHHH, and '...' with '' for a quote;
// - block strings `|` and `>` with `-` or `+`;
// - comments (`#` at the start of a line or after a space).
//
// Outside it, each refused with its line (YamlSubsetError): anchors and
// aliases (`&`, `*`), tags (`!`), document markers and directives (`---`,
// `...`, `%`), complex and merge keys (`? `, `<<`), tabs as indentation,
// plain or quoted scalars over several lines, indentation indicators on
// block strings (`|2`), a key twice in one map, keys that are whole numbers
// (a map keeps its keys in the order written, which such keys would not)
// and number or word forms another YAML reader would take differently
// (`0x1F`, `1_000`, `+1`, `007`, `.5`, `.inf`, `True`, `NULL`): quote those
// or write them plainly.
//
// No dependency and no Node API, so the browser can load this file too.

export class YamlSubsetError extends Error {
  constructor(message, line, column = null) {
    super(message);
    this.name = 'YamlSubsetError';
    this.line = line;
    this.column = column;
  }
}

const INT_KEY_RE = /^(0|[1-9]\d*)$/;
const NUMBER_RE = /^-?(0|[1-9]\d*)(\.\d+)?([eE][-+]?\d+)?$/;
const OTHER_NUMBER_RE = /^[-+]?(\d[\d_]*(\.[\d_]*)?|\.\d+)([eE][-+]?\d+)?$|^[-+]?0x[0-9a-fA-F_]+$|^[-+]?0o[0-7_]+$|^[-+]?\.(inf|Inf|INF)$|^\.(nan|NaN|NAN)$/;
const OTHER_WORD_RE = /^(Null|NULL|True|TRUE|False|FALSE)$/;

/** What a plain scalar is: 'null', 'boolean', 'number', 'refused' or 'text'. */
function plainKind(text) {
  if (text === 'null' || text === '~') return 'null';
  if (text === 'true' || text === 'false') return 'boolean';
  if (NUMBER_RE.test(text)) return Number.isFinite(Number(text)) ? 'number' : 'refused';
  if (OTHER_NUMBER_RE.test(text) || OTHER_WORD_RE.test(text)) return 'refused';
  return 'text';
}

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isComment = (line, col) => line[col] === '#' && (col === 0 || line[col - 1] === ' ');

/** How deep maps and lists may nest, block and flow counted together; deeper is refused with its line. */
export const YAML_MAX_DEPTH = 64;

/** How deep a value nests (a scalar is 0), measured without recursion; stops counting past `limit`. */
export function yamlDepthOf(value, limit = YAML_MAX_DEPTH) {
  let deepest = 0;
  const stack = [[value, 0]];
  while (stack.length) {
    const [item, depth] = stack.pop();
    if (!Array.isArray(item) && !isMap(item)) continue;
    if (depth + 1 > deepest) deepest = depth + 1;
    if (deepest > limit) return deepest;
    for (const child of Array.isArray(item) ? item : Object.values(item)) stack.push([child, depth + 1]);
  }
  return deepest;
}

class Reader {
  constructor(text, firstLine) {
    this.raw = String(text).split('\n');
    this.firstLine = firstLine;
    this.depth = 0;
    this.pos = 0;
    // The last line an entry took: the next entry's comments start after it.
    this.last = -1;
    this.pending = null;
    this.cached = null;
  }

  fail(message, idx, col = null) {
    throw new YamlSubsetError(message, idx + this.firstLine, col == null ? null : col + 1);
  }

  /** One level deeper into a map or list; refused past YAML_MAX_DEPTH. Pair with `this.depth -= 1`. */
  deeper(idx, col) {
    this.depth += 1;
    if (this.depth > YAML_MAX_DEPTH) this.fail(`maps and lists nest deeper than ${YAML_MAX_DEPTH} levels here`, idx, col);
  }

  /** The next line that holds content, comments and blank lines skipped. */
  peek() {
    if (this.pending) return this.pending;
    if (this.cached) return this.cached;
    while (this.pos < this.raw.length) {
      const line = this.raw[this.pos];
      const indent = line.search(/[^ ]/);
      if (indent === -1 || line[indent] === '#') {
        this.pos += 1;
        continue;
      }
      if (line[indent] === '\t') {
        if (!line.trim()) {
          this.pos += 1;
          continue;
        }
        this.fail('a tab cannot indent a line: use spaces', this.pos, indent);
      }
      if (indent === 0 && /^(---|\.\.\.)(\s|$)/.test(line)) {
        this.fail('a second document (--- or ...) is outside the subset: one header per file', this.pos);
      }
      if (indent === 0 && line[0] === '%') this.fail('directives (%) are outside the subset', this.pos);
      this.cached = { idx: this.pos, indent, text: line.slice(indent).trimEnd() };
      return this.cached;
    }
    return null;
  }

  take() {
    const line = this.peek();
    if (this.pending) this.pending = null;
    else {
      this.cached = null;
      this.pos = line.idx + 1;
    }
    this.last = Math.max(this.last, line.idx);
    return line;
  }

  /** The rest of the line from `col` on must be blank or a comment. */
  endOfLine(idx, col) {
    const line = this.raw[idx];
    let c = col;
    while (line[c] === ' ' || line[c] === '\t') c += 1;
    if (c >= line.length) return;
    if (line[c] === '#' && c > col) return;
    this.fail('unexpected text after the value', idx, c);
  }

  refuseIndicator(line, col, idx) {
    const ch = line[col];
    const spaced = col + 1 >= line.length || line[col + 1] === ' ';
    if (ch === '&') this.fail('anchors (&) are outside the subset', idx, col);
    if (ch === '*') this.fail('aliases (*) are outside the subset: quote the text if it is meant as text', idx, col);
    if (ch === '!') this.fail('tags (!) are outside the subset: quote the text if it is meant as text', idx, col);
    if (ch === '@' || ch === '`') this.fail(`a value cannot start with ${ch}: quote the text`, idx, col);
    if (ch === '%') this.fail('a value cannot start with %: quote the text', idx, col);
    if (ch === ',' || ch === ']' || ch === '}') this.fail(`unexpected ${ch}`, idx, col);
    if (ch === '?' && spaced) this.fail('complex keys (? ) are outside the subset', idx, col);
    if (ch === '-' && spaced) this.fail('a list item cannot start here: put the list on the lines below the key', idx, col);
    if (ch === '|' || ch === '>') this.fail('a block string cannot start here', idx, col);
  }

  checkKey(key, quoted, obj, idx, col) {
    if (!quoted) {
      if (key === '') this.fail('a key is missing before the colon', idx, col);
      if (key === '?' || key.startsWith('? ')) this.fail('complex keys (? ) are outside the subset', idx, col);
      if (key === '<<') this.fail('merge keys (<<) are outside the subset', idx, col);
      if (key[0] === '&' || key[0] === '*' || key[0] === '!') this.fail(`a key cannot start with ${key[0]}: anchors, aliases and tags are outside the subset`, idx, col);
    }
    if (INT_KEY_RE.test(key)) this.fail(`the key ${key} is a whole number: such keys are outside the subset`, idx, col);
    if (key === '__proto__') this.fail('the key __proto__ is not allowed', idx, col);
    if (Object.hasOwn(obj, key)) this.fail(`the key ${JSON.stringify(key)} is here twice`, idx, col);
  }

  plain(text, idx, col) {
    const kind = plainKind(text);
    if (kind === 'null') return null;
    if (kind === 'boolean') return text === 'true';
    if (kind === 'number') return Number(text);
    if (kind === 'refused') {
      this.fail(`${JSON.stringify(text)} is outside the subset: write a plain decimal number, true, false or null, or quote it as text`, idx, col);
    }
    return text;
  }

  /** A quoted scalar that starts at raw[idx][col]; `end` is the column after its closing quote. */
  quoted(idx, col) {
    const line = this.raw[idx];
    const quote = line[col];
    let out = '';
    let i = col + 1;
    for (;;) {
      if (i >= line.length) this.fail('the quoted text is not closed on its line', idx, col);
      const ch = line[i];
      if (quote === '\'') {
        if (ch !== '\'') {
          out += ch;
          i += 1;
        } else if (line[i + 1] === '\'') {
          out += '\'';
          i += 2;
        } else return { value: out, end: i + 1 };
        continue;
      }
      if (ch === '"') return { value: out, end: i + 1 };
      if (ch !== '\\') {
        out += ch;
        i += 1;
        continue;
      }
      const esc = line[i + 1];
      const simple = { n: '\n', t: '\t', r: '\r', 0: '\0', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/', ' ': ' ' };
      if (esc !== undefined && Object.hasOwn(simple, esc)) {
        out += simple[esc];
        i += 2;
        continue;
      }
      const width = { x: 2, u: 4, U: 8 }[esc];
      const hex = width ? line.slice(i + 2, i + 2 + width) : '';
      if (!width || hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex) || parseInt(hex, 16) > 0x10ffff) {
        this.fail(`unknown escape \\${esc ?? ''} in the quoted text`, idx, i);
      }
      out += width === 8 ? String.fromCodePoint(parseInt(hex, 16)) : String.fromCharCode(parseInt(hex, 16));
      i += 2 + width;
    }
  }

  // -- flow collections ---------------------------------------------------

  /** Skips blanks, comments and line ends inside a flow collection; answers the next character. */
  flowSkip(cur, start) {
    for (;;) {
      const line = this.raw[cur.idx];
      while (line[cur.col] === ' ' || line[cur.col] === '\t') cur.col += 1;
      if (cur.col < line.length && !isComment(line, cur.col)) return line[cur.col];
      cur.idx += 1;
      cur.col = 0;
      if (cur.idx >= this.raw.length) this.fail('the { or [ that opens here is not closed', start.idx, start.col);
    }
  }

  flowKey(cur, start, obj) {
    const line = this.raw[cur.idx];
    const at = cur.col;
    let key;
    if (line[at] === '"' || line[at] === '\'') {
      const q = this.quoted(cur.idx, at);
      key = q.value;
      cur.col = q.end;
      if (this.flowSkip(cur, start) !== ':') this.fail('a colon is missing after the key', cur.idx, cur.col);
      this.checkKey(key, true, obj, cur.idx, at);
      cur.col += 1;
      return key;
    }
    let i = at;
    for (;; i += 1) {
      const ch = line[i];
      if (ch === undefined || ',[]{}'.includes(ch) || isComment(line, i)) this.fail('expected "key: value" here', cur.idx, at);
      if (ch === ':' && (i + 1 >= line.length || line[i + 1] === ' ')) break;
    }
    key = line.slice(at, i).trimEnd();
    this.checkKey(key, false, obj, cur.idx, at);
    cur.col = i + 1;
    return key;
  }

  flowValue(cur, start) {
    const ch = this.flowSkip(cur, start);
    const line = this.raw[cur.idx];
    const open = { idx: cur.idx, col: cur.col };
    if (ch === '{' || ch === '[') {
      this.deeper(cur.idx, cur.col);
      const value = this.flowCollection(cur, ch, open);
      this.depth -= 1;
      return value;
    }
    if (ch === '"' || ch === '\'') {
      const q = this.quoted(cur.idx, cur.col);
      cur.col = q.end;
      return q.value;
    }
    this.refuseIndicator(line, cur.col, cur.idx);
    let i = cur.col;
    for (; i < line.length; i += 1) {
      const c = line[i];
      if (',]}'.includes(c) || isComment(line, i)) break;
      if (c === '[' || c === '{') this.fail('text with brackets or braces inside { } or [ ] must be quoted', cur.idx, i);
      if (c === ':' && (i + 1 >= line.length || ' ,]}'.includes(line[i + 1]))) {
        this.fail('a colon followed by a space inside a plain value: quote the text', cur.idx, i);
      }
    }
    const text = line.slice(cur.col, i).trimEnd();
    if (!text) this.fail('a value is missing here', cur.idx, cur.col);
    const value = this.plain(text, cur.idx, cur.col);
    cur.col = i;
    return value;
  }

  flowCollection(cur, ch, open) {
    if (ch === '{') {
      cur.col += 1;
      const obj = {};
      for (;;) {
        if (this.flowSkip(cur, open) === '}') break;
        const key = this.flowKey(cur, open, obj);
        const next = this.flowSkip(cur, open);
        obj[key] = next === ',' || next === '}' ? null : this.flowValue(cur, open);
        const after = this.flowSkip(cur, open);
        if (after === ',') cur.col += 1;
        else if (after !== '}') this.fail('expected , or } here', cur.idx, cur.col);
      }
      cur.col += 1;
      return obj;
    }
    cur.col += 1;
    const list = [];
    for (;;) {
      if (this.flowSkip(cur, open) === ']') break;
      list.push(this.flowValue(cur, open));
      const after = this.flowSkip(cur, open);
      if (after === ',') cur.col += 1;
      else if (after !== ']') this.fail('expected , or ] here', cur.idx, cur.col);
    }
    cur.col += 1;
    return list;
  }

  // -- block strings ------------------------------------------------------

  blockString(idx, col, parentIndent) {
    const line = this.raw[idx];
    let header = line.slice(col);
    const hash = header.search(/ #/);
    if (hash !== -1) header = header.slice(0, hash);
    header = header.trimEnd();
    const match = /^([|>])([-+]?)$/.exec(header);
    if (!match) {
      if (/\d/.test(header)) this.fail('indentation indicators on a block string are outside the subset', idx, col);
      this.fail('after | or > only - or + may follow; the text starts on the next line', idx, col);
    }
    const [, style, chomp] = match;
    const lines = [];
    let blockIndent = null;
    let i = idx + 1;
    for (; i < this.raw.length; i += 1) {
      const raw = this.raw[i];
      const indent = raw.search(/[^ ]/);
      if (indent === -1) {
        lines.push(blockIndent !== null && raw.length > blockIndent ? raw.slice(blockIndent) : '');
        continue;
      }
      if (blockIndent === null) {
        if (indent <= parentIndent) break;
        if (raw[indent] === '\t') this.fail('a tab cannot indent a line: use spaces', i, indent);
        blockIndent = indent;
      } else if (indent < blockIndent) {
        if (indent > parentIndent) this.fail('this line is indented less than the block string it is in', i, indent);
        break;
      }
      lines.push(raw.slice(blockIndent));
    }
    let trailing = 0;
    while (trailing < lines.length && lines[lines.length - 1 - trailing].trim() === '') trailing += 1;
    const body = lines.slice(0, lines.length - trailing);
    this.pos = i;
    this.cached = null;
    this.last = Math.max(this.last, i - 1 - (chomp === '+' ? 0 : trailing));
    let text = style === '|' ? body.join('\n') : foldLines(body);
    if (chomp === '+') text += body.length ? '\n'.repeat(trailing + 1) : '\n'.repeat(trailing);
    else if (chomp === '' && body.length) text += '\n';
    return { kind: 'scalar', value: text };
  }

  // -- block nodes --------------------------------------------------------

  /** The value written on a line from `col` on (the line is taken already); null when nothing is there. */
  inline(idx, col, parentIndent) {
    const line = this.raw[idx];
    let c = col;
    while (line[c] === ' ' || line[c] === '\t') c += 1;
    if (c >= line.length || isComment(line, c)) return null;
    const ch = line[c];
    if (ch === '|' || ch === '>') return this.blockString(idx, c, parentIndent);
    if (ch === '{' || ch === '[') {
      const cur = { idx, col: c };
      const value = this.flowValue(cur, cur);
      this.endOfLine(cur.idx, cur.col);
      this.pos = Math.max(this.pos, cur.idx + 1);
      this.cached = null;
      this.last = Math.max(this.last, cur.idx);
      return { kind: 'flow', value };
    }
    if (ch === '"' || ch === '\'') {
      const q = this.quoted(idx, c);
      this.endOfLine(idx, q.end);
      return { kind: 'scalar', value: q.value };
    }
    this.refuseIndicator(line, c, idx);
    let end = line.length;
    for (let i = c; i < line.length; i += 1) {
      if (isComment(line, i)) {
        end = i;
        break;
      }
      if (line[i] === ':' && (i + 1 >= line.length || line[i + 1] === ' ')) {
        this.fail('a colon followed by a space inside a plain value: quote the text', idx, i);
      }
    }
    const text = line.slice(c, end).trimEnd();
    return { kind: 'scalar', value: this.plain(text, idx, c) };
  }

  /** `key:` at the start of a line's text; null when the text is not a map entry. */
  splitKey(line) {
    const { text, idx, indent } = line;
    if (text[0] === '"' || text[0] === '\'') {
      const q = this.quoted(idx, indent);
      let j = q.end;
      const raw = this.raw[idx];
      while (raw[j] === ' ') j += 1;
      if (raw[j] !== ':' || (j + 1 < raw.length && raw[j + 1] !== ' ')) return null;
      return { key: q.value, quoted: true, rest: j + 1 };
    }
    if (text[0] === '{' || text[0] === '[') return null;
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '#' && i > 0 && text[i - 1] === ' ') return null;
      if (text[i] === ':' && (i + 1 >= text.length || text[i + 1] === ' ')) {
        return { key: text.slice(0, i).trimEnd(), quoted: false, rest: indent + i + 1 };
      }
    }
    return null;
  }

  isDash(line) {
    return line.text === '-' || line.text.startsWith('- ');
  }

  node(indent) {
    const line = this.peek();
    this.deeper(line.idx, line.indent);
    const node = this.isDash(line) ? this.seq(indent) : this.map(indent);
    this.depth -= 1;
    return node;
  }

  /** What follows a key or a dash that has nothing after it on its line. */
  below(indent) {
    const next = this.peek();
    if (next && next.indent > indent) return this.node(next.indent);
    return null;
  }

  map(indent) {
    const entries = [];
    const seen = {};
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) this.fail('unexpected indentation', line.idx, line.indent);
      if (this.isDash(line)) this.fail('a list item where a "key: value" line is expected', line.idx, line.indent);
      const split = this.splitKey(line);
      if (!split) {
        this.refuseIndicator(this.raw[line.idx], line.indent, line.idx);
        this.fail('expected a "key: value" line (text over several lines needs | or quotes on one line)', line.idx, line.indent);
      }
      this.checkKey(split.key, split.quoted, seen, line.idx, line.indent);
      seen[split.key] = true;
      const first = Math.min(line.idx, this.last + 1);
      this.take();
      let node = this.inline(line.idx, split.rest, indent);
      if (!node) {
        const next = this.peek();
        // A list may stand at its key's own indentation.
        if (next && next.indent === indent && this.isDash(next)) node = this.seq(indent);
        else node = this.below(indent) || { kind: 'scalar', value: null };
      }
      entries.push({ key: split.key, first, line: line.idx, last: this.last, node });
    }
    return { kind: 'map', indent, entries };
  }

  seq(indent) {
    const items = [];
    for (;;) {
      const line = this.peek();
      if (!line || line.indent < indent) break;
      if (line.indent > indent) this.fail('unexpected indentation', line.idx, line.indent);
      if (!this.isDash(line)) break;
      const first = Math.min(line.idx, this.last + 1);
      this.take();
      let spaces = 1;
      while (line.text[spaces] === ' ') spaces += 1;
      const inner = line.text.slice(spaces);
      const innerCol = indent + spaces;
      let node;
      if (!inner || inner[0] === '#') {
        node = this.below(indent) || { kind: 'scalar', value: null };
      } else {
        const virtual = { idx: line.idx, indent: innerCol, text: inner };
        if (this.isDash(virtual) || this.splitKey(virtual)) {
          this.pending = virtual;
          node = this.node(innerCol);
        } else {
          node = this.inline(line.idx, innerCol, indent);
        }
      }
      items.push({ first, line: line.idx, last: this.last, node });
    }
    return { kind: 'seq', indent, items };
  }
}

function foldLines(body) {
  let out = '';
  let lastText = null;
  for (let k = 0; k < body.length; k += 1) {
    const cur = body[k];
    if (cur === '') {
      out += '\n';
      continue;
    }
    if (lastText === null) out += cur;
    else if (body[k - 1] === '') out += (lastText.startsWith(' ') || cur.startsWith(' ') ? '\n' : '') + cur;
    else out += (lastText.startsWith(' ') || cur.startsWith(' ') ? '\n' : ' ') + cur;
    lastText = cur;
  }
  return out;
}

/** The plain value of a node the reader made. */
export function yamlNodeValue(node) {
  if (node.kind === 'map') {
    const out = {};
    for (const entry of node.entries) out[entry.key] = yamlNodeValue(entry.node);
    return out;
  }
  if (node.kind === 'seq') return node.items.map((item) => yamlNodeValue(item.node));
  return node.value;
}

/**
 * Reads a text of the subset. Answers { node, value, raw, firstLine, tail }:
 * the tree with each entry's lines (0-based into `raw`), its plain value,
 * and where the lines after the last entry start. `firstLine` is the number
 * of the text's first line in its file, for the errors. Throws
 * YamlSubsetError.
 */
export function parseYamlSubset(text, { firstLine = 1 } = {}) {
  const reader = new Reader(text, firstLine);
  const first = reader.peek();
  let node = { kind: 'map', indent: 0, entries: [] };
  if (first) {
    if (first.indent !== 0) reader.fail('the first entry must start in the first column', first.idx, first.indent);
    node = reader.node(0);
    const rest = reader.peek();
    if (rest) reader.fail(node.kind === 'seq' ? 'a "key: value" line after a list' : 'unexpected indentation', rest.idx, rest.indent);
  }
  return { node, value: yamlNodeValue(node), raw: reader.raw, firstLine, tail: reader.last + 1 };
}

/** The file line of the entry at `path` (keys and list indexes), or of the nearest entry above it; null for the root. */
export function yamlLineOf(doc, path) {
  let node = doc.node;
  let line = null;
  for (const step of path) {
    let found = null;
    if (node.kind === 'map') found = node.entries.find((entry) => entry.key === step);
    else if (node.kind === 'seq') found = node.items[step];
    if (!found) break;
    line = found.line;
    node = found.node;
  }
  return line == null ? null : line + doc.firstLine;
}

// -- the writer -----------------------------------------------------------

const WIDTH = 100;
const PLAIN_TEXT_RE = /^[A-Za-z0-9_./][A-Za-z0-9_./ +=@~^$()*?|\\<>-]*$/;
const PLAIN_KEY_RE = /^[A-Za-z_][A-Za-z0-9_./-]*$/;

function textOf(value) {
  if (PLAIN_TEXT_RE.test(value) && !value.endsWith(' ') && plainKind(value) === 'text') return value;
  return JSON.stringify(value);
}

function keyText(key) {
  if (INT_KEY_RE.test(key) || key === '__proto__') throw new TypeError(`the key ${key} cannot be written`);
  return PLAIN_KEY_RE.test(key) ? key : JSON.stringify(key);
}

function scalarText(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('a number that is not finite cannot be written');
    return Object.is(value, -0) ? '-0' : String(value);
  }
  if (typeof value === 'string') return textOf(value);
  throw new TypeError(`a ${typeof value} cannot be written`);
}

const keysOf = (value) => Object.keys(value).filter((key) => value[key] !== undefined);

function flowText(value) {
  if (Array.isArray(value)) return value.length ? `[${value.map(flowText).join(', ')}]` : '[]';
  if (isMap(value)) {
    const keys = keysOf(value);
    return keys.length ? `{ ${keys.map((key) => `${keyText(key)}: ${flowText(value[key])}`).join(', ')} }` : '{}';
  }
  return scalarText(value);
}

/** Text of several lines that a `|` block holds as it is. */
function literalOk(value) {
  return value.includes('\n')
    && value[0] !== ' ' && value[0] !== '\n'
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u0009\u000b-\u001f\u007f\u0085\u2028\u2029\ufeff]/.test(value)
    && !/^ +$/m.test(value);
}

function emitLiteral(out, head, value, indent) {
  const trailing = /\n*$/.exec(value)[0].length;
  out.push(`${head}|${trailing === 0 ? '-' : trailing === 1 ? '' : '+'}`);
  const pad = ' '.repeat(indent);
  for (const line of value.slice(0, value.length - trailing).split('\n')) out.push(line ? pad + line : '');
  for (let n = 1; n < trailing; n += 1) out.push('');
}

function emitEntry(out, key, value, indent, path, block) {
  const pad = ' '.repeat(indent);
  const head = `${pad}${keyText(key)}:`;
  if (Array.isArray(value) || isMap(value)) {
    const empty = Array.isArray(value) ? !value.length : !keysOf(value).length;
    const inline = `${head} ${flowText(value)}`;
    if (empty || (!(isMap(value) && block(path)) && inline.length <= WIDTH)) {
      out.push(inline);
      return;
    }
    out.push(head);
    if (Array.isArray(value)) emitSeq(out, value, indent + 2);
    else emitMap(out, value, indent + 2, path, block);
    return;
  }
  if (typeof value === 'string' && literalOk(value)) emitLiteral(out, `${head} `, value, indent + 2);
  else out.push(`${head} ${scalarText(value)}`);
}

function emitMap(out, value, indent, path, block) {
  for (const key of keysOf(value)) emitEntry(out, key, value[key], indent, [...path, key], block);
}

const neverBlock = () => false;

function emitSeq(out, list, indent) {
  const pad = ' '.repeat(indent);
  for (const item of list) {
    const inline = `${pad}- ${flowText(item)}`;
    const collection = Array.isArray(item) || isMap(item);
    const empty = collection && (Array.isArray(item) ? !item.length : !keysOf(item).length);
    if (!collection || empty || inline.length <= WIDTH) {
      out.push(inline);
    } else if (Array.isArray(item)) {
      out.push(`${pad}-`);
      emitSeq(out, item, indent + 2);
    } else {
      const sub = [];
      emitMap(sub, item, indent + 2, [], neverBlock);
      sub[0] = `${pad}- ${sub[0].slice(indent + 2)}`;
      out.push(...sub);
    }
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** A map over the text it was read from: an entry whose value did not change keeps its lines. */
function emitMapKeeping(out, value, base, doc, indent, path, block) {
  for (const key of keysOf(value)) {
    const next = value[key];
    const here = [...path, key];
    const entry = base.entries.find((candidate) => candidate.key === key);
    if (!entry) {
      emitEntry(out, key, next, indent, here, block);
    } else if (same(yamlNodeValue(entry.node), next)) {
      out.push(...doc.raw.slice(entry.first, entry.last + 1));
    } else if (entry.node.kind === 'map' && isMap(next) && keysOf(next).length) {
      out.push(...doc.raw.slice(entry.first, entry.line + 1));
      emitMapKeeping(out, next, entry.node, doc, entry.node.indent, here, block);
    } else {
      // The entry is written anew; the comment lines above it stay.
      out.push(...doc.raw.slice(entry.first, entry.line));
      emitEntry(out, key, next, indent, here, block);
    }
  }
}

/**
 * Writes a map as text of the subset (no line end after the last line).
 * `block(path)` says which maps are written as blocks whatever their size
 * (default: the top-level values); other maps and lists stay on one line
 * while they fit. With `base` (what parseYamlSubset answered for the text
 * the value came from), every entry whose value is unchanged keeps its
 * lines, comments included, and a changed entry keeps the comments above it.
 */
export function writeYamlSubset(value, { base = null, block = (path) => path.length === 1 } = {}) {
  if (!isMap(value)) throw new TypeError('the value to write must be a map');
  if (yamlDepthOf(value) > YAML_MAX_DEPTH) throw new TypeError(`maps and lists nest deeper than ${YAML_MAX_DEPTH} levels`);
  const out = [];
  if (base && base.node.kind === 'map') {
    emitMapKeeping(out, value, base.node, base, 0, [], block);
    out.push(...base.raw.slice(base.tail));
  } else {
    emitMap(out, value, 0, [], block);
  }
  return out.join('\n');
}
