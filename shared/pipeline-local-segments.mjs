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
//
// It also holds the rules of a `script` segment that runs one of its
// pipeline's own scripts (`script: <name>` instead of `command`): the name
// rule of a stored script, the programs and the file endings `program: auto`
// reads, which segments use which script, and the save problems of those
// fields. The store keeps the scripts (server/services/pipeline-script-service.mjs);
// the script step writes and runs them.

import { evaluateCondition, parseCondition } from './pipeline-conditions.mjs';
import { lookupPlaceholder, placeholderDefault, placeholderPattern } from './pipeline-placeholders.mjs';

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

// -- the maintenance hold ------------------------------------------------------

// The gate that holds the relay until it is idle, and the reboot that may
// follow it in the same run (docs/host-maintenance.md).
export const RELAY_HOLD_SEGMENT_TYPE = 'relay_hold';
export const RELAY_REBOOT_SEGMENT_TYPE = 'relay_reboot';
/** The input of a relay_reboot segment: the gate's hold_id. */
export const RELAY_HOLD_ID_INPUT = 'hold_id';
/** Inputs of a relay_hold segment that stand in for its properties when wired. */
export const RELAY_HOLD_INPUTS = Object.freeze(['deadline', 'settle_seconds', 'lease_minutes', 'watcher_hours']);
export const RELAY_HOLD_DEFAULTS = Object.freeze({ deadline_minutes: 60, settle_seconds: 120, lease_minutes: 10, watcher_hours: 6, poll_seconds: 15 });

export const RELAY_HOLD_OUTPUTS = Object.freeze([
  { name: 'idle', type: 'boolean' },
  // Not idle: the last blockers, or why the wait ended; idle: how long it held still.
  { name: 'reason', type: 'text' },
  { name: 'waited_s', type: 'number' },
  // The key to the reboot; left out when the relay is not held any more.
  { name: 'hold_id', type: 'text', required: false },
]);

export const RELAY_REBOOT_OUTPUTS = Object.freeze([
  { name: 'rebooted', type: 'boolean' },
  { name: 'dry_run', type: 'boolean' },
  { name: 'reason', type: 'text' },
]);

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const FIELD = '[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*';
const ORDER_BY = new RegExp(`^(${FIELD})\\s+(asc|desc)$`);

/** `order_by` read: { field, direction }, or null when it is not "<field> asc|desc". */
export function parseOrderBy(text) {
  const match = typeof text === 'string' ? ORDER_BY.exec(text.trim()) : null;
  return match ? { field: match[1], direction: match[2] } : null;
}

// -- a pipeline's own scripts -------------------------------------------------

export const SCRIPT_SEGMENT_TYPE = 'script';
export const SCRIPT_NAME_MAX = 64;
// A script's id starts with this; a lookup takes such a text as an id first.
export const SCRIPT_ID_PREFIX = 'psc_';
// Letters, digits, _ and -, with dots between them; starts with a letter or digit.
export const SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;
// Names Windows keeps for devices, with or without an ending (con, con.txt).
export const SCRIPT_RESERVED_NAMES = Object.freeze([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 10 }, (_, n) => `com${n}`),
  ...Array.from({ length: 10 }, (_, n) => `lpt${n}`),
]);

/** Why `name` cannot name a stored script, or '' when it can. */
export function scriptNameProblem(name) {
  if (typeof name !== 'string' || !name) return 'a script needs a name';
  if (name.length > SCRIPT_NAME_MAX) return `a script name is at most ${SCRIPT_NAME_MAX} characters`;
  if (name.includes('..')) return 'a script name has no ..';
  if (!SCRIPT_NAME_RE.test(name)) return 'a script name has letters, digits, _ and -, with dots between them, and starts with a letter or digit';
  if (SCRIPT_RESERVED_NAMES.includes(name.split('.')[0].toLowerCase())) return `${name.split('.')[0]} is a device name on Windows and cannot name a script`;
  if (name.toLowerCase().startsWith(SCRIPT_ID_PREFIX)) return `a script name does not start with ${SCRIPT_ID_PREFIX}, which starts a script id`;
  return '';
}

// `program:` of a script segment: auto (by the file ending), one of these
// names, or a list (the program and its own arguments) for anything else.
export const SCRIPT_PROGRAMS = Object.freeze(['auto', 'python', 'bash', 'node', 'powershell', 'cmd']);
export const SCRIPT_PROGRAM_ENDINGS = Object.freeze({
  python: Object.freeze(['.py']),
  bash: Object.freeze(['.sh', '.bash']),
  node: Object.freeze(['.js', '.mjs', '.cjs']),
  powershell: Object.freeze(['.ps1']),
  cmd: Object.freeze(['.cmd', '.bat']),
});
// cmd reads its line again: an argument with one of these is refused, never quoted by guess.
export const SCRIPT_CMD_UNSAFE_RE = /[&|<>^%!"\r\n]/;
/** A program list's program is cmd: cmd or cmd.exe, any case, with or without a folder. */
export const isCmdProgram = (file) => typeof file === 'string' && /^cmd(\.exe)?$/i.test(file.trim().split(/[\\/]/).pop());
// A step that runs one of its pipeline's own scripts on another relay: a
// problem at save when its relay is known then, else a refusal at its start.
export const SCRIPT_REF_RELAY = 'script_ref_relay';
export const scriptRefRelayText = (relay) => `this pipeline's own scripts run on its own relay only; call a pipeline on relay ${relay} instead`;

const endingOf = (name) => {
  const dot = typeof name === 'string' ? name.lastIndexOf('.') : -1;
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
};

/** The program `auto` picks by the ending of `name` alone, or '' when the ending names none. */
export function scriptProgramByEnding(name) {
  const ending = endingOf(name);
  if (!ending) return '';
  return Object.keys(SCRIPT_PROGRAM_ENDINGS).find((program) => SCRIPT_PROGRAM_ENDINGS[program].includes(ending)) || '';
}

/**
 * What `program: auto` runs for a script: { program } (one of
 * SCRIPT_PROGRAMS but auto, or 'self' when the file is its own program by its
 * `#!` line), or { problem } with the message of script_program. `platform`
 * is process.platform where the step runs ('' when unknown: the rules of one
 * platform are left out); `shebang` whether the code starts with `#!`.
 */
export function autoScriptProgram(name, { platform = '', shebang = false } = {}) {
  const windows = platform === 'win32';
  const posix = !!platform && !windows;
  const program = scriptProgramByEnding(name);
  if (program === 'bash' && windows) return { problem: `choose a program for ${name}: on Windows auto never picks bash (it could be WSL, where the path is another)` };
  if (program === 'cmd' && posix) return { problem: `${name} runs with cmd, which is on Windows only: choose a program for it` };
  if (program) return { program };
  if (shebang && !windows) return { program: 'self' };
  return { problem: `choose a program for ${name}` };
}

/** Script name → the keys of the script segments that name it (exact names), in segment order. */
export function scriptUses(model) {
  const out = new Map();
  for (const [key, segment] of Object.entries(isMap(model?.segments) ? model.segments : {})) {
    if (!isMap(segment) || segment.type !== SCRIPT_SEGMENT_TYPE || typeof segment.script !== 'string' || !segment.script) continue;
    if (!out.has(segment.script)) out.set(segment.script, []);
    out.get(segment.script).push(key);
  }
  return out;
}

// The text cmd may get as written: a placeholder's value is checked when it is
// filled (script_args_cmd at run), but its default is the author's text, here.
const withoutPlaceholders = (value) => value
  .replace(placeholderPattern(), (whole, name, raw) => placeholderDefault(name, raw).fallback ?? '')
  .replace(/\{\{[\s\S]*?\}\}/g, '');

/**
 * The save problems of a script segment's `script`, `args` and `program`,
 * past the property table. `context.scripts` is the pipeline's scripts
 * ([{ name, empty, shebang }]); without it (a text checked alone) the checks
 * that need them are left out. `context.platform` as for autoScriptProgram.
 */
function checkScriptSegment(segment, { where, at, add, context }) {
  const hasScript = segment.script !== undefined;
  if (hasScript && segment.command !== undefined) {
    add('property_value', where, 'script and command exclude each other: a step runs a script of this pipeline or a program on the relay, not both', [...at, 'script']);
  }
  for (const name of ['args', 'program']) {
    if (segment[name] !== undefined && !hasScript) add('property_value', where, `${name} goes with script (a command holds its arguments in its own list)`, [...at, name]);
  }
  // A placeholder is told by the property table (plainLine): a step names its script, never fills it.
  if (!hasScript || typeof segment.script !== 'string' || !segment.script.trim() || segment.script.includes('{{')) return;
  const nameProblem = scriptNameProblem(segment.script);
  if (nameProblem) add('property_value', where, `script: ${nameProblem}`, [...at, 'script']);
  const program = segment.program === undefined ? 'auto' : segment.program;
  if (typeof program === 'string') {
    if (!SCRIPT_PROGRAMS.includes(program)) add('property_value', where, `program must be one of ${SCRIPT_PROGRAMS.join(', ')}, or a list: the program and its own arguments`, [...at, 'program']);
  } else if (!Array.isArray(program) || !program.length || !program.every((part) => typeof part === 'string')) {
    add('property_kind', where, `program must be one of ${SCRIPT_PROGRAMS.join(', ')}, or a list of texts: the program and its own arguments`, [...at, 'program']);
  } else if (!program[0].trim()) {
    add('property_value', where, 'program must start with the program', [...at, 'program', 0]);
  }
  const cmdList = Array.isArray(program) && isCmdProgram(program[0]);
  const runsCmd = program === 'cmd' || cmdList || (program === 'auto' && scriptProgramByEnding(segment.script) === 'cmd');
  const cmdUnsafe = (value) => typeof value === 'string' && SCRIPT_CMD_UNSAFE_RE.test(withoutPlaceholders(value));
  if (cmdList) {
    program.forEach((part, index) => {
      if (index > 0 && cmdUnsafe(part)) add('script_args_cmd', where, `program[${index}]: cmd reads its line again, so it holds none of & | < > ^ % ! " and no line break`, [...at, 'program', index]);
    });
  }
  if (runsCmd && Array.isArray(segment.args)) {
    segment.args.forEach((arg, index) => {
      if (cmdUnsafe(arg)) {
        add('script_args_cmd', where, `args[${index}]: cmd reads its line again, so an argument holds none of & | < > ^ % ! " and no line break`, [...at, 'args', index]);
      }
    });
  }
  if (!Array.isArray(context?.scripts) || nameProblem) return;
  const scripts = context.scripts.map((entry) => (typeof entry === 'string' ? { name: entry } : entry)).filter((entry) => isMap(entry) && typeof entry.name === 'string');
  const found = scripts.find((entry) => entry.name === segment.script);
  if (!found) {
    const near = scripts.find((entry) => entry.name.toLowerCase() === segment.script.toLowerCase());
    const names = scripts.map((entry) => entry.name);
    add('script_unknown', where, `script names ${JSON.stringify(segment.script)}, which is no script of this pipeline${near ? ` (did you mean ${near.name}?)` : names.length ? ` (scripts: ${names.join(', ')})` : ' (it has none)'}`, [...at, 'script']);
    return;
  }
  if (found.empty) add('script_empty', where, `script ${found.name} is empty`, [...at, 'script']);
  const platform = typeof context.platform === 'string' ? context.platform : '';
  if (program === 'auto') {
    const auto = autoScriptProgram(found.name, { platform, shebang: found.shebang === true });
    if (auto.problem) add('script_program', where, auto.problem, [...at, segment.program === undefined ? 'script' : 'program']);
  } else if (program === 'cmd' && platform && platform !== 'win32') {
    add('script_program', where, 'program cmd runs on Windows only', [...at, 'program']);
  }
}

/**
 * The save problems of these segment types, past what the property table
 * checks: `add(code, where, message, path)` as checkPipelineProperties calls it.
 * `context`: the pipeline's scripts and the platform (checkScriptSegment).
 */
export function checkLocalSegments(model, add, context = null) {
  const segments = isMap(model?.segments) ? model.segments : {};
  for (const [key, segment] of Object.entries(segments)) {
    if (!isMap(segment)) continue;
    const where = `segment ${key}`;
    const at = ['segments', key];
    const inputs = isMap(segment.inputs) ? segment.inputs : {};
    if (segment.type === SCRIPT_SEGMENT_TYPE) {
      checkScriptSegment(segment, { where, at, add, context });
      continue;
    }
    if (segment.type === RESOURCES_SEGMENT_TYPE) {
      if (segment.min_disk_mb !== undefined && !Object.hasOwn(inputs, RESOURCES_PATH_INPUT)) {
        add('property_value', where, `min_disk_mb needs a ${RESOURCES_PATH_INPUT} input: the folder whose disk is measured`, [...at, 'min_disk_mb']);
      }
      continue;
    }
    if (segment.type === RELAY_REBOOT_SEGMENT_TYPE) {
      if (!Object.hasOwn(inputs, RELAY_HOLD_ID_INPUT)) {
        add('property_missing', where, `a relay_reboot needs a ${RELAY_HOLD_ID_INPUT} input: the hold_id output of this pipeline's relay_hold gate`, at);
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
