'use strict';

// The pipeline file: one Markdown text per pipeline. A header between two
// `---` lines holds the wiring and the properties in a YAML subset
// (shared/pipeline-yaml.mjs); after it comes one section per segment,
// `## <segment key>`, whose text up to the next such heading is that
// segment's prompt. Text before the first section is the pipeline's intro.
// A heading inside a prompt is written `###` or deeper; a `## ` line inside a
// fenced code block is not a heading.
//
// The model is the header as plain data, with each segment's section as its
// `prompt` (absent when the segment has no section) and the intro as `intro`
// (absent when empty):
//
//   { pipeline, title, version, executor, run, limits, triggers, inputs,
//     segments: { <key>: { type, inputs, outputs, ..., prompt } }, schemas,
//     mirror, layout, project, intro }
//
// `version` is the file format's version (1), not the stored pipeline's
// write version, which lives in the database alone.
//
// What is checked here, each error with its line: the header's syntax, the
// top-level keys (HEADER_KEYS, from the property table; any other is
// refused), the shape of each (map, list, text), the `mirror` path, the
// segment keys and types (SEGMENT_TYPES), and that every section names a
// segment once. The properties inside (shared/pipeline-properties.mjs), the
// ports, schemas, wiring and routes are checked on the model by
// shared/pipeline-ports.mjs, as problems a draft may keep;
// validatePipelineText runs both.
//
// Round trip: parsePipelineText(writePipelineText(model)).model equals the
// model (prompts and the intro without blank lines at their ends), and
// writePipelineText(model, { base: text }) keeps every line of `text` whose
// entry or section the model did not change, comments and order included,
// so writing an unchanged model over its own text answers that text. A
// prompt or intro that could not read back the same (a `## ` line outside a
// code fence, a fence left open) is refused by the writer, and
// pipelineModelDifference tells where a model read back differs from the
// one written.
//
// No dependency and no Node API, so the browser can load this file too.

import { YamlSubsetError, parseYamlSubset, writeYamlSubset, yamlLineOf } from './pipeline-yaml.mjs';
import { checkPipelineModel } from './pipeline-ports.mjs';
import { PIPELINE_PROPERTY_SCOPES, SEGMENT_TYPES } from './pipeline-properties.mjs';

export { SEGMENT_TYPES };

const HEADER_PROPERTIES = PIPELINE_PROPERTY_SCOPES.pipeline.properties;

export const PIPELINE_FORMAT_VERSION = 1;
/**
 * The version of what validatePipelineText reports as problems: the port,
 * pattern, schema, wiring and route checks and the property table. Any
 * change to what they find bumps it, so problems stored under an older one
 * are found again when read.
 */
export const PIPELINE_CHECKS_VERSION = 13;
export const HEADER_KEYS = Object.freeze(Object.keys(HEADER_PROPERTIES));
export const PIPELINE_KEY_RE = new RegExp(HEADER_PROPERTIES.pipeline.pattern);
export const SEGMENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Names the placeholders and the wiring use for something else.
export const RESERVED_SEGMENT_KEYS = Object.freeze(['inputs', 'run', 'secret', 'controls']);
export const MIRROR_PATH_MAX = 400;

const MAP_KEYS = HEADER_KEYS.filter((key) => ['map', 'segments', 'schemas'].includes(HEADER_PROPERTIES[key].kind));
const LIST_KEYS = HEADER_KEYS.filter((key) => ['list', 'ports'].includes(HEADER_PROPERTIES[key].kind));

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function trimBlank(lines) {
  let from = 0;
  let to = lines.length;
  while (from < to && lines[from].trim() === '') from += 1;
  while (to > from && lines[to - 1].trim() === '') to -= 1;
  return lines.slice(from, to);
}

const normalText = (value) => trimBlank(String(value ?? '').replace(/\r\n?/g, '\n').split('\n')).join('\n');

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^##[ \t]+(.*\S)[ \t]*$/;

/** The fence still open after `line` (a code fence mark opens or closes one); `fence` is the one open before. */
function fenceAfter(fence, line) {
  const mark = FENCE_RE.exec(line);
  if (!mark) return fence;
  if (!fence) return mark[1];
  return mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim() ? null : fence;
}

/**
 * Why a prompt or the intro cannot be written so that it reads back the
 * same, or '': a `## ` line outside a code fence would open a section, and
 * a fence left open would hide the sections after it.
 */
function sectionTextProblem(text) {
  let fence = null;
  let opened = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const next = fenceAfter(fence, lines[i]);
    if (next && !fence) opened = i + 1;
    if (!fence && !FENCE_RE.test(lines[i]) && HEADING_RE.test(lines[i])) {
      return `its line ${i + 1} (${JSON.stringify(lines[i].slice(0, 40))}) would open a section: a heading inside it needs ### or deeper`;
    }
    fence = next;
  }
  if (fence) return `the code fence opened in its line ${opened} (${fence}) is not closed, so it would hide what follows it`;
  return '';
}

/** Why a mirror path is refused, or '' when it may be used: a relative path that stays inside its folder. */
export function mirrorPathProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return 'mirror must be a file path';
  if (value.length > MIRROR_PATH_MAX) return `mirror is longer than ${MIRROR_PATH_MAX} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value)) return 'mirror holds a control character';
  if (/^[\\/]/.test(value) || /^[A-Za-z]:/.test(value)) return 'mirror must be a relative path inside the pipeline\'s cwd';
  const parts = value.split(/[\\/]/);
  if (parts.includes('..')) return 'mirror must stay inside the pipeline\'s cwd (no ..)';
  if (parts.some((part) => part === '' || part === '.')) return 'mirror has an empty path part';
  return '';
}

class FormatStop extends Error {
  constructor(message, line, column = null, code = 'format') {
    super(message);
    this.line = line;
    this.column = column;
    this.code = code;
  }
}

/**
 * The file's parts, the header read but not checked: { lines, close, doc,
 * preambleEnd, intro, sections: [{ key, start, end, text }] } with line
 * indexes into `lines` (0-based). Throws FormatStop when the fences or the
 * YAML fail.
 */
function splitFile(text) {
  const lines = String(text ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').split('\n');
  if (lines[0].trimEnd() !== '---') throw new FormatStop('a pipeline file starts with a line of three dashes (---) that opens its header', 1);
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trimEnd() === '---') {
      close = i;
      break;
    }
  }
  if (close === -1) throw new FormatStop('the header is not closed: a line of three dashes (---) is missing after it', 1);
  let doc;
  try {
    doc = parseYamlSubset(lines.slice(1, close).join('\n'), { firstLine: 2 });
  } catch (error) {
    if (error instanceof YamlSubsetError) throw new FormatStop(error.message, error.line, error.column, 'yaml');
    // The reader keeps its own depth limit; this is the last guard against a stack overflow.
    if (error instanceof RangeError) throw new FormatStop('the header cannot be read: it nests too deep', 2, null, 'yaml');
    throw error;
  }
  const sections = [];
  let fence = null;
  let preambleEnd = lines.length;
  for (let i = close + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (FENCE_RE.test(line)) {
      fence = fenceAfter(fence, line);
      continue;
    }
    if (fence) continue;
    const heading = HEADING_RE.exec(line);
    if (!heading) continue;
    if (sections.length) sections[sections.length - 1].end = i;
    else preambleEnd = i;
    sections.push({ key: heading[1], start: i, end: lines.length });
  }
  for (const section of sections) section.text = trimBlank(lines.slice(section.start + 1, section.end)).join('\n');
  const intro = trimBlank(lines.slice(close + 1, preambleEnd)).join('\n');
  return { lines, close, doc, preambleEnd, intro, sections };
}

function checkHeader(header, add) {
  for (const key of Object.keys(header)) {
    if (!HEADER_KEYS.includes(key)) add([key], `unknown header key ${JSON.stringify(key)} (known: ${HEADER_KEYS.join(', ')})`, 'unknown_key');
  }
  if (typeof header.pipeline !== 'string' || !PIPELINE_KEY_RE.test(header.pipeline)) {
    add(['pipeline'], 'pipeline must be the pipeline\'s key: lowercase letters, digits, - and _, at most 40, starting with a letter or digit', 'pipeline_key');
  }
  if (header.title !== undefined && typeof header.title !== 'string') add(['title'], 'title must be text', 'shape');
  if (header.version !== undefined && header.version !== PIPELINE_FORMAT_VERSION) {
    add(['version'], `version is the file format's version and must be ${PIPELINE_FORMAT_VERSION}`, 'format_version');
  }
  for (const key of MAP_KEYS) {
    if (header[key] !== undefined && !isMap(header[key])) add([key], `${key} must be a map (key: value lines)`, 'shape');
  }
  for (const key of LIST_KEYS) {
    if (header[key] !== undefined && !Array.isArray(header[key])) add([key], `${key} must be a list`, 'shape');
  }
  if (header.mirror !== undefined) {
    const problem = mirrorPathProblem(header.mirror);
    if (problem) add(['mirror'], problem, 'mirror_path');
  }
  if (isMap(header.segments)) {
    for (const [key, segment] of Object.entries(header.segments)) {
      const at = ['segments', key];
      if (!SEGMENT_KEY_RE.test(key)) add(at, `segment key ${JSON.stringify(key)}: letters, digits, - and _ only, at most 64, starting with a letter or digit`, 'segment_key');
      else if (RESERVED_SEGMENT_KEYS.includes(key)) add(at, `${JSON.stringify(key)} cannot name a segment (the placeholders use it)`, 'segment_key');
      if (!isMap(segment)) {
        add(at, `segment ${key} must be a map with its type`, 'shape');
        continue;
      }
      if (!SEGMENT_TYPES.includes(segment.type)) {
        add(Object.hasOwn(segment, 'type') ? [...at, 'type'] : at, `segment ${key}: type must be one of ${SEGMENT_TYPES.join(', ')}`, 'segment_type');
      }
      if (Object.hasOwn(segment, 'prompt')) add([...at, 'prompt'], `segment ${key}: the prompt is the text of its section (## ${key}), not a header key`, 'prompt_in_header');
    }
  }
}

/**
 * Reads a pipeline file. Answers { ok, model, errors, lineOf }: the model
 * (null when there is any error), the errors as [{ line, column?, code,
 * message }] in line order, and lineOf(path), the file line of a model path
 * such as ['segments', 'design', 'inputs', 'refs'] (null when unknown).
 */
export function parsePipelineText(text) {
  const errors = [];
  let parts;
  try {
    parts = splitFile(text);
  } catch (error) {
    if (!(error instanceof FormatStop)) throw error;
    errors.push({ line: error.line, ...(error.column ? { column: error.column } : {}), code: error.code, message: error.message });
    return { ok: false, model: null, errors, lineOf: () => null };
  }
  const { doc, sections } = parts;
  const sectionOf = new Map();
  const lineOf = (path) => {
    if (!Array.isArray(path)) return null;
    if (path.length === 1 && path[0] === 'intro') return parts.close + 2;
    if (path.length === 3 && path[0] === 'segments' && path[2] === 'prompt' && sectionOf.has(path[1])) {
      return sectionOf.get(path[1]).start + 1;
    }
    return yamlLineOf(doc, path);
  };
  const add = (path, message, code) => errors.push({ line: lineOf(path) ?? 2, code, message });

  const header = doc.value;
  if (doc.node.kind !== 'map') {
    errors.push({ line: 2, code: 'shape', message: 'the header must be a map (key: value lines)' });
    return { ok: false, model: null, errors, lineOf };
  }
  checkHeader(header, add);
  const segments = isMap(header.segments) ? header.segments : {};
  for (const section of sections) {
    const line = section.start + 1;
    if (!Object.hasOwn(segments, section.key)) {
      errors.push({ line, code: 'section_unknown', message: `no segment is named ${JSON.stringify(section.key)}: a ## heading opens a segment's section (a heading inside a prompt needs ### or deeper)` });
    } else if (sectionOf.has(section.key)) {
      errors.push({ line, code: 'section_twice', message: `segment ${section.key} has a second section here (the first is at line ${sectionOf.get(section.key).start + 1})` });
    } else {
      sectionOf.set(section.key, section);
    }
  }
  errors.sort((a, b) => a.line - b.line);
  if (errors.length) return { ok: false, model: null, errors, lineOf };

  const model = header;
  for (const [key, section] of sectionOf) {
    if (isMap(model.segments[key])) model.segments[key].prompt = section.text;
  }
  if (parts.intro) model.intro = parts.intro;
  return { ok: true, model, errors, lineOf };
}

const blockPath = (path) => path.length === 1 || (path.length === 2 && path[0] === 'segments');

/**
 * Writes a model as a pipeline file. With `base` (the text the model came
 * from), every header entry, the intro and every section the model did not
 * change keep their lines; a base that cannot be read is ignored.
 */
export function writePipelineText(model, { base = null } = {}) {
  if (!isMap(model)) throw new TypeError('the pipeline model must be a map');
  const { intro: rawIntro, ...header } = model;
  const prompts = new Map();
  if (isMap(header.segments)) {
    header.segments = Object.fromEntries(Object.entries(header.segments).map(([key, segment]) => {
      if (!isMap(segment)) return [key, segment];
      const { prompt, ...rest } = segment;
      if (typeof prompt === 'string') {
        const text = normalText(prompt);
        const problem = sectionTextProblem(text);
        if (problem) throw new TypeError(`the prompt of segment ${key} cannot be written: ${problem}`);
        prompts.set(key, text);
      }
      return [key, rest];
    }));
  }
  const intro = normalText(rawIntro);
  const introProblem = sectionTextProblem(intro);
  if (introProblem) throw new TypeError(`the intro cannot be written: ${introProblem}`);

  let parts = null;
  if (typeof base === 'string') {
    try {
      parts = splitFile(base);
    } catch (error) {
      if (!(error instanceof FormatStop)) throw error;
    }
  }
  const out = [parts ? parts.lines[0] : '---'];
  const yaml = writeYamlSubset(header, { base: parts ? parts.doc : null, block: blockPath });
  if (yaml !== '' || (parts && parts.close > 1)) out.push(...yaml.split('\n'));
  out.push(parts ? parts.lines[parts.close] : '---');

  // Whether the last lines written are the base's own last lines.
  let baseTail = false;
  // Where the base lines written last ended: lines that follow them there need no blank line between.
  let keptEnd = parts ? parts.close + 1 : null;
  const fresh = (lines) => {
    if (out[out.length - 1] !== '') out.push('');
    out.push(...lines);
    baseTail = false;
    keptEnd = null;
  };
  const kept = (from, to) => {
    if (from !== keptEnd && out[out.length - 1] !== '') out.push('');
    out.push(...parts.lines.slice(from, to));
    baseTail = to === parts.lines.length;
    keptEnd = to;
  };
  if (parts && parts.intro === intro) kept(parts.close + 1, parts.preambleEnd);
  else if (intro) fresh(intro.split('\n'));

  const baseSections = new Map();
  for (const section of parts ? parts.sections : []) {
    if (!baseSections.has(section.key)) baseSections.set(section.key, section);
  }
  const order = [...baseSections.keys()].filter((key) => prompts.has(key));
  for (const key of prompts.keys()) {
    if (!baseSections.has(key)) order.push(key);
  }
  for (const key of order) {
    const prompt = prompts.get(key);
    const section = baseSections.get(key);
    if (section && section.text === prompt) kept(section.start, section.end);
    else fresh(prompt ? [`## ${key}`, '', ...prompt.split('\n')] : [`## ${key}`]);
  }
  if (baseTail) return out.join('\n');
  while (out[out.length - 1] === '') out.pop();
  return `${out.join('\n')}\n`;
}

/**
 * Reads and checks a pipeline file whole. Answers { ok, model, errors,
 * problems, lineOf }: `errors` are what parsePipelineText refuses (no
 * model then); `problems` are the port, schema, wiring and route findings
 * of checkPipelineModel, each with its `line`. A pipeline with problems may
 * be kept as a draft; it cannot be active or run. `context` goes to
 * checkPipelineModel (the pipeline's own scripts and their platform).
 */
export function validatePipelineText(text, context = null) {
  try {
    const parsed = parsePipelineText(text);
    if (!parsed.ok) return { ...parsed, problems: [] };
    // In the order of the file; problems of the same line keep the order they were found in.
    const problems = checkPipelineModel(parsed.model, context)
      .map((problem) => ({ line: parsed.lineOf(problem.path), ...problem }))
      .sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    return { ...parsed, problems };
  } catch (error) {
    // The readers limit their depth; this is the last guard against a stack overflow.
    if (!(error instanceof RangeError)) throw error;
    return { ok: false, model: null, errors: [{ line: 1, code: 'format', message: 'the file cannot be read: it nests too deep' }], problems: [], lineOf: () => null };
  }
}

/** A model as writePipelineText keeps it: prompts and the intro without blank lines at their ends, an empty intro and a null prompt left out. */
function writtenForm(model) {
  const out = { ...model };
  const intro = model.intro == null ? '' : normalText(model.intro);
  if (intro) out.intro = intro;
  else delete out.intro;
  if (isMap(model.segments)) {
    out.segments = Object.fromEntries(Object.entries(model.segments).map(([key, segment]) => {
      if (!isMap(segment) || !Object.hasOwn(segment, 'prompt')) return [key, segment];
      const { prompt, ...rest } = segment;
      if (prompt == null) return [key, rest];
      return [key, { ...rest, prompt: typeof prompt === 'string' ? normalText(prompt) : prompt }];
    }));
  }
  return out;
}

function firstDifference(a, b, path) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return path;
    for (let i = 0; i < a.length; i += 1) {
      const found = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (found) return found;
    }
    return '';
  }
  if (isMap(a) || isMap(b)) {
    if (!isMap(a) || !isMap(b)) return path;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((key) => a[key] !== undefined || b[key] !== undefined));
    for (const key of keys) {
      const found = firstDifference(a[key], b[key], path ? `${path}.${key}` : key);
      if (found) return found;
    }
    return '';
  }
  return Object.is(a, b) || (a === 0 && b === 0) ? '' : path || '(the model)';
}

/**
 * Where `reread` (the model read back from what writePipelineText wrote for
 * `sent`) differs from `sent`, as a path such as `segments.b.prompt`; ''
 * when it is the same. The order of keys does not count.
 */
export function pipelineModelDifference(sent, reread) {
  if (!isMap(sent) || !isMap(reread)) return '(the model)';
  return firstDifference(writtenForm(sent), reread, '');
}
