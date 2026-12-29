import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { PIPELINE_RUN_ERRORS, PipelineRunError, createPipelineEngine } from './pipeline-engine.mjs';
import {
  CHILD_STOPPED_CODE,
  FAILURE_SKIP_EXEMPT_CODES,
  FAILURE_SKIPPED_CODES,
  RELAY_OFFLINE_CODE,
  failureMaySkip,
  skippedByPolicy,
  skipsOnFailure,
} from './pipeline-relay-offline.mjs';
import { SEGMENT_STEP_ERRORS, registerSegmentHandlers } from './pipeline-segments.mjs';
import { IMAGE_STEP_ERRORS } from './pipeline-image-segment.mjs';
import { AUDIO_STEP_ERRORS } from './pipeline-audio-segment.mjs';
import { HTTP_STEP_ERRORS } from './pipeline-http-request.mjs';
import { REMOTE_CALL_CODES } from './pipeline-remote-calls.mjs';
import { PIPELINE_SCRIPTS_OFF } from './pipeline-scripts.mjs';
import { RELAY_HOLD_REFUSED_CODE, RELAY_REBOOT_FAILED_CODE } from './pipeline-relay-hold-segment.mjs';
import { MAINTENANCE_HOLD_CODES } from './relay-maintenance-hold.mjs';
import { PIPELINE_ERRORS } from './pipeline-service.mjs';
import { CALL_ERRORS } from '../../shared/pipeline-calls.mjs';
import { SCRIPT_REF_RELAY } from '../../shared/pipeline-local-segments.mjs';
import { OPENAI_AUDIO_DAILY_CAP_REACHED_CODE } from '../../shared/openai-audio-spend.mjs';
import { OPENAI_IMAGE_DAILY_CAP_REACHED_CODE } from '../../shared/openai-image-spend.mjs';

// -- every code a step can fail with is judged: skipped or exempt --------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TABLES = { SEGMENT_STEP_ERRORS, IMAGE_STEP_ERRORS, AUDIO_STEP_ERRORS, HTTP_STEP_ERRORS, REMOTE_CALL_CODES, CALL_ERRORS };
const CONSTANTS = { PIPELINE_SCRIPTS_OFF, SCRIPT_REF_RELAY, OPENAI_AUDIO_DAILY_CAP_REACHED_CODE, OPENAI_IMAGE_DAILY_CAP_REACHED_CODE, CHILD_STOPPED_CODE };

// What a child's trigger answers when it does not start (here or on the paired relay).
const TRIGGER_CODES = ['child_skipped', 'input_check', 'no_handler', PIPELINE_RUN_ERRORS.invalid, PIPELINE_ERRORS.notFound, PIPELINE_ERRORS.deleted, ...Object.values(CALL_ERRORS)];

// What a script's run gives (pipeline-scripts.mjs, here or on the paired relay); a file error may carry its own code.
const SCRIPT_CODES = ['script_exit', 'script_start', 'script_unknown', 'script_args_cmd', 'script_relay', 'placeholder', 'input_file', 'cancelled', PIPELINE_SCRIPTS_OFF];

// Fail sites whose code is not one literal or constant: the codes each can give, and why.
// Keyed by file and the code expression (or the whole argument when it names no code).
const DYNAMIC_SITES = {
  'pipeline-engine.mjs: error': { codes: [], why: 'ctx.fail itself: the handlers\' sites are walked here one by one' },
  'pipeline-run-finally.mjs: error': { codes: ['stopped_by_control', 'cancelled_by_control'], why: 'cutFinally: stopped_by_control by default, or the stuck finally step cut by a stop or a cancel' },
  'pipeline-engine.mjs: hook === \'restore\' ? \'lost_on_restart\' : \'handler_error\'': { codes: ['lost_on_restart', 'handler_error'], why: 'a handler threw' },
  'pipeline-calls.mjs: { ...refused, retry: false }': { codes: Object.values(CALL_ERRORS), why: 'callGuard refuses with a CALL_ERRORS code' },
  'pipeline-calls.mjs: code': { codes: ['call_failed', ...TRIGGER_CODES], why: 'the child run could not start: the trigger\'s code' },
  'pipeline-calls.mjs: child.state === \'skipped\' ? \'child_skipped\' : \'child_failed\'': { codes: ['child_skipped', 'child_failed'], why: 'the child run ended' },
  'pipeline-remote-calls.mjs: text(status.code) || \'child_skipped\'': { codes: TRIGGER_CODES, why: 'the child there did not start: that relay\'s trigger code' },
  'pipeline-remote-calls.mjs: state === \'skipped\' ? \'child_skipped\' : \'child_failed\'': { codes: ['child_skipped', 'child_failed'], why: 'the child there ended' },
  'pipeline-remote-calls.mjs: failure': { codes: [PIPELINE_SCRIPTS_OFF, ...Object.values(REMOTE_CALL_CODES), CALL_ERRORS.tooDeep, CALL_ERRORS.cycle], why: 'peerFailure: the other relay refused or failed' },
  'pipeline-remote-calls.mjs: where.failure': { codes: [REMOTE_CALL_CODES.relay], why: 'no such paired relay' },
  'pipeline-scripts.mjs: failureOf(status)': { codes: SCRIPT_CODES, why: 'the script on the paired relay failed: the code that relay gave' },
  'pipeline-scripts.mjs: where.failure || { code: \'script_relay\', message: `relay "${relayName}" is no longer paired with this one` }': { codes: ['script_relay'], why: 'the paired relay is gone' },
  'pipeline-scripts.mjs: failureOf(started)': { codes: SCRIPT_CODES, why: 'the launch failed: the runner\'s own code, else script_exit' },
  'pipeline-scripts.mjs: failureOf(result)': { codes: SCRIPT_CODES, why: 'the script failed: its own code, else script_exit' },
  'pipeline-scripts.mjs: failure': { codes: [PIPELINE_SCRIPTS_OFF, 'script_relay'], why: 'peerFailure: the other relay refused or failed' },
  'pipeline-scripts.mjs: peerFailure(name, error)': { codes: [PIPELINE_SCRIPTS_OFF, 'script_relay'], why: 'peerFailure: the other relay refused or failed' },
  'pipeline-scripts.mjs: failureOf(plan)': { codes: SCRIPT_CODES, why: 'the script could not be prepared' },
  'pipeline-scripts.mjs: where.failure': { codes: ['script_relay'], why: 'no such paired relay' },
  'pipeline-scripts.mjs: failureOf(checked)': { codes: SCRIPT_CODES, why: 'its inputs could not be placed' },
  'pipeline-executors.mjs: own ? error.code : \'executor_failed\'': { codes: ['executor_failed', OPENAI_IMAGE_DAILY_CAP_REACHED_CODE], why: 'the executor\'s own executor_*/checker_* codes (walked below)' },
  'pipeline-executors.mjs: error?.code || \'executor_failed\'': { codes: ['executor_failed'], why: 'the delivery failed: the executor\'s own code' },
  'pipeline-image-hold.mjs: `${what.code}_limit`': { codes: ['image_limit', 'audio_limit'], why: 'stopped at the limit card, the stop did not go through' },
  'pipeline-image-segment.mjs: error?.code || IMAGE_STEP_ERRORS.input': { codes: [IMAGE_STEP_ERRORS.input, 'input_file'], why: 'an input image could not be read' },
  'pipeline-image-segment.mjs: error?.code || \'executor_placeholder\'': { codes: ['executor_untrusted', 'executor_placeholder'], why: 'the executor model or effort, filled before the limits are held, was refused' },
  'pipeline-image-segment.mjs: capped.code': { codes: [OPENAI_IMAGE_DAILY_CAP_REACHED_CODE], why: 'the relay\'s daily cap' },
  'pipeline-image-segment.mjs: held.failed': { codes: ['image_limits', OPENAI_IMAGE_DAILY_CAP_REACHED_CODE], why: 'the limits could not be checked, or the cap' },
  'pipeline-audio-segment.mjs: capped.code': { codes: [OPENAI_AUDIO_DAILY_CAP_REACHED_CODE], why: 'the relay\'s daily cap' },
  'pipeline-audio-segment.mjs: held.failed': { codes: ['audio_limits', OPENAI_AUDIO_DAILY_CAP_REACHED_CODE], why: 'the limits could not be checked, or the cap' },
  'pipeline-audio-segment.mjs: { ...error, message: scrubKey(error.message, flight.apiKey) }': { codes: Object.values(AUDIO_STEP_ERRORS), why: 'the speech request failed with an AUDIO_STEP_ERRORS code' },
  'pipeline-segments.mjs: out.code': { codes: Object.values(HTTP_STEP_ERRORS), why: 'the http request failed' },
  'pipeline-relay-hold-segment.mjs: RELAY_HOLD_REFUSED_CODE': { codes: [RELAY_HOLD_REFUSED_CODE], why: 'a run from a paired relay may not hold this relay or reboot its host' },
  'pipeline-relay-hold-segment.mjs: RELAY_REBOOT_FAILED_CODE': { codes: [RELAY_REBOOT_FAILED_CODE], why: 'the relay came back but the host did not reboot, or it restarted before the reboot was asked' },
  'pipeline-relay-hold-segment.mjs: text(answer.code) || RELAY_REBOOT_FAILED_CODE': { codes: [RELAY_REBOOT_FAILED_CODE, MAINTENANCE_HOLD_CODES.none, MAINTENANCE_HOLD_CODES.notIdle, MAINTENANCE_HOLD_CODES.unsupported, MAINTENANCE_HOLD_CODES.failed], why: 'the maintenance hold refused the reboot or could not start it: its own code' },
  'pipeline-segments.mjs: error?.code || \'input_file\'': { codes: ['input_file'], why: 'an input file could not be placed' },
};
// Codes no fail site names: failStep's own default.
const DEFAULT_CODES = ['failed'];

/** The argument text of the call whose "(" is at `open`, with strings and templates skipped over. */
function callArgument(source, open) {
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    const ch = source[at];
    if (ch === '\'' || ch === '"' || ch === '`') {
      for (at += 1; at < source.length && source[at] !== ch; at += 1) if (source[at] === '\\') at += 1;
    } else if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch) && (depth -= 1) === 0) return source.slice(open + 1, at);
  }
  return '';
}

/** A call's argument text split at its top-level commas. */
function topLevelArguments(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text[at];
    if (ch === '\'' || ch === '"' || ch === '`') {
      for (at += 1; at < text.length && text[at] !== ch; at += 1) if (text[at] === '\\') at += 1;
    } else if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(from, at));
      from = at + 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

/** The expression of the object literal's own `code:` key, or null. */
function codeExpression(argument) {
  const text = argument.trim();
  if (!text.startsWith('{')) return null;
  let depth = 0;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text[at];
    if (ch === '\'' || ch === '"' || ch === '`') {
      for (at += 1; at < text.length && text[at] !== ch; at += 1) if (text[at] === '\\') at += 1;
    } else if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (depth === 1 && /[\s{,]/.test(text[at - 1] || ' ') && /^code\s*[,}]/.test(text.slice(at))) return 'code';
    else if (depth === 1 && /[\s{,]/.test(text[at - 1] || ' ') && text.startsWith('code:', at)) {
      let end = at + 5;
      for (let inner = 0; end < text.length; end += 1) {
        const c = text[end];
        if (c === '\'' || c === '"' || c === '`') {
          for (end += 1; end < text.length && text[end] !== c; end += 1) if (text[end] === '\\') end += 1;
        } else if ('([{'.includes(c)) inner += 1;
        else if (')]}'.includes(c)) {
          if (inner === 0) break;
          inner -= 1;
        } else if (c === ',' && inner === 0) break;
      }
      return text.slice(at + 5, end).trim();
    }
  }
  return null;
}

function resolveStatic(expression) {
  const literal = expression.match(/^'([^'\\]+)'$/);
  if (literal) return [literal[1]];
  const member = expression.match(/^([A-Z_]+)\.(\w+)$/);
  if (member && TABLES[member[1]]?.[member[2]]) return [TABLES[member[1]][member[2]]];
  if (CONSTANTS[expression]) return [CONSTANTS[expression]];
  return null;
}

function walkFailSites() {
  const files = fs.readdirSync(HERE).filter((name) => /^pipeline-.*\.mjs$/.test(name) && !name.includes('.test.'));
  const sites = [];
  for (const file of files) {
    const source = fs.readFileSync(path.join(HERE, file), 'utf8');
    for (const match of source.matchAll(/\b(ctx\.fail|failStep)\(/g)) {
      if (source.slice(Math.max(0, match.index - 9), match.index) === 'function ') continue;
      if (/^\s*(\/\/|\*)/.test(source.slice(source.lastIndexOf('\n', match.index) + 1, match.index))) continue;
      const args = topLevelArguments(callArgument(source, match.index + match[0].length - 1));
      // failStep(step, error, patch); ctx.fail(error).
      const argument = (match[1] === 'failStep' ? args[1] : args[0]).replace(/\s+/g, ' ').trim();
      const expression = codeExpression(argument);
      const line = source.slice(0, match.index).split('\n').length;
      sites.push({ file, line, key: `${file}: ${expression ?? argument}`, codes: expression === null ? null : resolveStatic(expression) });
    }
  }
  return sites;
}

test('every code a step can fail with is in exactly one list: skipped by failure.skip, or exempt', () => {
  const skipped = new Set(FAILURE_SKIPPED_CODES);
  const exempt = new Set(FAILURE_SKIP_EXEMPT_CODES);
  assert.equal(skipped.size, FAILURE_SKIPPED_CODES.length, 'no code twice in the skipped list');
  assert.equal(exempt.size, FAILURE_SKIP_EXEMPT_CODES.length, 'no code twice in the exempt list');
  assert.deepEqual([...skipped].filter((code) => exempt.has(code)), [], 'no code in both lists');

  const found = new Map();
  const add = (code, where) => { if (!found.has(code)) found.set(code, where); };
  const usedDynamic = new Set();
  const unknownSites = [];
  for (const site of walkFailSites()) {
    const where = `${site.file}:${site.line}`;
    if (site.codes) {
      for (const code of site.codes) add(code, where);
      continue;
    }
    const known = DYNAMIC_SITES[site.key];
    if (!known) {
      unknownSites.push(`${where}: ${site.key}`);
      continue;
    }
    usedDynamic.add(site.key);
    for (const code of known.codes) add(code, where);
  }
  assert.deepEqual(unknownSites, [], 'a fail site whose code is not a literal or a known constant: judge it in DYNAMIC_SITES');
  assert.deepEqual(Object.keys(DYNAMIC_SITES).filter((key) => !usedDynamic.has(key)), [], 'no DYNAMIC_SITES entry without its site');
  for (const [name, table] of Object.entries(TABLES)) for (const code of Object.values(table)) add(code, name);
  for (const [name, code] of Object.entries(CONSTANTS)) add(code, name);
  for (const code of DEFAULT_CODES) add(code, 'failStep default');
  // The executor's own codes (executor_*, checker_*) reach failStep through its catch.
  const executors = fs.readFileSync(path.join(HERE, 'pipeline-executors.mjs'), 'utf8');
  for (const match of executors.matchAll(/['`]((?:executor|checker)_[a-z_]+)['`]/g)) add(match[1], 'pipeline-executors.mjs');

  const unjudged = [...found].filter(([code]) => !skipped.has(code) && !exempt.has(code)).map(([code, where]) => `${code} (${where})`);
  assert.deepEqual(unjudged, [], 'a new failure code: put it into FAILURE_SKIPPED_CODES or FAILURE_SKIP_EXEMPT_CODES');
  const stale = [...skipped, ...exempt].filter((code) => !found.has(code));
  assert.deepEqual(stale, [], 'a listed code no fail site gives any more');
});

test('the rule: exempt codes never skip, others do; skip needs no then; the policy skip covers offline and failure', () => {
  for (const code of FAILURE_SKIP_EXEMPT_CODES) assert.equal(failureMaySkip(code), false, code);
  for (const code of FAILURE_SKIPPED_CODES) assert.equal(failureMaySkip(code), true, code);
  assert.equal(failureMaySkip('stopped_by_control'), false, 'a finally step a stop cut short never skips');
  assert.equal(failureMaySkip('a_script_own_code'), true, 'a code in neither list (a script\'s own) skips');
  assert.equal(skipsOnFailure({ skip: true }), true);
  assert.equal(skipsOnFailure({ skip: true, then: 'a' }), false);
  assert.equal(skipsOnFailure({ skip: false }), false);
  assert.equal(skipsOnFailure(null), false);
  assert.equal(skippedByPolicy({ code: RELAY_OFFLINE_CODE }), true);
  assert.equal(skippedByPolicy({ code: 'timeout', after: 'failure' }), true);
  assert.equal(skippedByPolicy({ code: 'branch' }), false);
  assert.equal(skippedByPolicy(null), false);
});

// -- the engine ---------------------------------------------------------------------------

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const header = (key, ...body) => lines('---', `pipeline: ${key}`, 'version: 1', ...body, '---', '');
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };

// a may skip after one retry; side runs beside it; b needs a.x, opt reads it optionally.
const SKIPPY = header('skippy',
  'segments:',
  '  a:',
  '    type: agent',
  '    outputs: [{ name: x, type: text }]',
  '    failure: { retries: 1, skip: true }',
  '  side:',
  '    type: agent',
  '    outputs: [{ name: s, type: text }]',
  '  b:',
  '    type: agent',
  '    inputs: { x: a.x }',
  '    outputs: [{ name: y, type: text }]',
  '  opt:',
  '    type: agent',
  '    inputs: { x: { from: a.x, required: false }, s: side.s }',
  'outputs:',
  '  - { name: x, type: text, from: a.x }',
  '  - { name: s, type: text, from: side.s }',
);

// One step that skips at once; its timeout is the engine's (no onEvent).
const ALONE = header('alone',
  'segments:',
  '  only:',
  '    type: agent',
  '    timeout_minutes: 1',
  '    outputs: [{ name: n, type: number }]',
  '    failure: { skip: true }',
);

// A branch that fails to pick (no else) and skips; what it would route to is skipped too.
const BRANCHY = header('branchy',
  'inputs:',
  '  - { name: n, type: number }',
  'segments:',
  '  pick:',
  '    type: branch',
  '    inputs: { n: inputs.n }',
  '    when: [{ if: "n > 1", then: big }]',
  '    failure: { skip: true }',
  '  big:',
  '    type: agent',
);

// A held policy (no skip) to compare with.
const HOLDY = header('holdy',
  'segments:',
  '  a:',
  '    type: agent',
  '    outputs: [{ name: x, type: text }]',
);

function setup(texts, { onEvent = false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-17T08:00:00.000Z');
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId: 'relay-a', now: () => clock, randomId, logger: QUIET });
  for (const text of texts) pipelines.create(OWNER, { text, state: 'active' });
  const due = [];
  const timers = {
    setTimeout: (fn, ms) => {
      const entry = { fn, at: clock + ms, done: false };
      due.push(entry);
      return entry;
    },
    clearTimeout: (entry) => { if (entry) entry.done = true; },
    setInterval: () => null,
    clearInterval: () => {},
  };
  const raised = [];
  const engine = createPipelineEngine({
    db,
    pipelines,
    selfRelayId: 'relay-a',
    bus: createPipelineEventBus({ now: () => clock, logger: QUIET }),
    cards: { raise: (card) => { raised.push(card); return `ask_${raised.length}`; }, withdraw() {}, status: () => ({ status: 'pending' }), answer() {} },
    emit() {},
    onChange() {},
    now: () => clock,
    randomId,
    timers,
    logger: QUIET,
  });
  const started = [];
  const cancelled = [];
  const handler = {
    start(ctx) { started.push(ctx); },
    cancel(ctx) { cancelled.push(ctx.step.id); },
    restore() {},
    ...(onEvent ? { onEvent() {} } : {}),
  };
  for (const type of ['agent', 'branch']) engine.registerHandler(type, handler);
  const h = { db, engine, started, cancelled, raised };
  h.ctxOf = (segment) => [...started].reverse().find((ctx) => ctx.step.segment === segment);
  h.start = async (pipeline, inputs = {}) => {
    const answer = engine.trigger({ pipeline, source: MANUAL, inputs });
    await engine.idle();
    return answer.runId;
  };
  h.finish = async (segment, outputs = {}) => {
    h.ctxOf(segment).complete(outputs);
    await engine.idle();
  };
  h.failNow = async (segment, error = { code: 'boom', message: 'it broke' }) => {
    h.ctxOf(segment).fail(error);
    await engine.idle();
  };
  h.run = (id) => engine.readRun(id);
  h.step = (id, segment) => h.run(id).steps.filter((step) => step.segment === segment).at(-1);
  h.states = (id) => h.run(id).steps.map((step) => `${step.segment}#${step.attempt}:${step.state}`);
  h.tick = async (ms) => {
    clock += ms;
    for (const entry of due) {
      if (!entry.done && entry.at <= clock) {
        entry.done = true;
        entry.fn();
      }
    }
    await engine.idle();
  };
  return h;
}

function refused(fn, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PipelineRunError, `expected a PipelineRunError, got ${error?.stack || error}`);
    assert.equal(error.code, code, error.message);
    return error;
  }
  return assert.fail(`expected ${code}`);
}

test('the retries come first; then the step ends as skipped with its error, the siblings go on and the run succeeds without its outputs', async () => {
  const h = setup([SKIPPY]);
  const runId = await h.start('skippy');
  await h.failNow('a');
  assert.equal(h.step(runId, 'a').attempt, 2, 'the retry first');
  assert.equal(h.run(runId).run.state, 'running');
  await h.failNow('a', { code: 'agent_failed', message: 'still broken', findings: ['one'] });
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'skipped');
  assert.deepEqual(a.error, { code: 'agent_failed', message: 'still broken', findings: ['one'], after: 'failure' });
  assert.equal(a.outputs, null);
  assert.deepEqual(h.raised, [], 'no card');
  // b needs a.x: skipped; opt reads it optionally and waits only for side.
  assert.equal(h.step(runId, 'b').state, 'skipped');
  assert.equal(h.step(runId, 'b').error, null, 'a skip that follows is no failure of its own');
  await h.finish('side', { s: 'ok' });
  assert.deepEqual(h.ctxOf('opt').inputs, { s: 'ok' });
  await h.finish('opt');
  const read = h.run(runId);
  assert.deepEqual([read.run.state, read.run.outputs, read.run.skippedAfterFailure], ['succeeded', { s: 'ok' }, 1]);
});

test('a run whose only step failed and was skipped ends succeeded, and says so', async () => {
  const h = setup([ALONE]);
  const runId = await h.start('alone');
  h.ctxOf('only').setSession({ conversationId: 'conv-step' });
  const answer = h.engine.submitStepResult({ run: runId, step: h.ctxOf('only').step.id, status: 'failed', outputs: { n: 1 }, note: 'gave up', caller: { conversationId: 'conv-step' } });
  assert.equal(answer.ok, false);
  await h.engine.idle();
  const read = h.run(runId);
  assert.deepEqual([read.run.state, read.run.skippedAfterFailure], ['succeeded', 1]);
  assert.deepEqual([read.steps[0].state, read.steps[0].error.code, read.steps[0].outputs], ['skipped', 'agent_failed', null], 'kept outputs of a failed result are left out');
  assert.equal(h.engine.readRun(runId, { view: 'compact' }).run.skippedAfterFailure, 1);
});

test('port_check and the engine\'s timeout skip; the timeout stops the work first, as for a failed step; a late step_result is refused', async () => {
  const h = setup([ALONE]);
  const checked = await h.start('alone');
  await h.finish('only', { n: 'not a number' });
  assert.deepEqual([h.step(checked, 'only').state, h.step(checked, 'only').error.code], ['skipped', 'port_check']);

  const timed = await h.start('alone');
  const ctx = h.ctxOf('only');
  ctx.setSession({ conversationId: 'conv-late' });
  await h.tick(60_000);
  const step = h.step(timed, 'only');
  assert.deepEqual([step.state, step.error.code, step.error.after], ['skipped', 'timeout', 'failure']);
  assert.deepEqual(h.cancelled, [step.id], 'its work was told to stop');
  // The agent answers late: refused, the row stays as it is, nothing is fed.
  refused(() => h.engine.submitStepResult({ run: timed, step: step.id, status: 'ok', outputs: { n: 3 }, caller: { conversationId: 'conv-late' } }), PIPELINE_RUN_ERRORS.stepNotRunning);
  assert.equal(ctx.complete({ n: 3 }), false, 'a handler\'s late completion is ignored');
  assert.equal(ctx.fail({ code: 'boom' }), false);
  await h.engine.idle();
  const after = h.step(timed, 'only');
  assert.deepEqual([after.state, after.error.code, after.outputs], ['skipped', 'timeout', null]);
  assert.equal(h.run(timed).run.state, 'succeeded');
});

test('exempt codes hold as without the key: a bug, no handler, a cancel by control, a child cancelled or stopped', async () => {
  for (const code of ['handler_error', 'no_handler', 'child_cancelled', CHILD_STOPPED_CODE, 'interrupted_not_resent']) {
    const h = setup([ALONE]);
    const runId = await h.start('alone');
    await h.failNow('only', { code, message: 'no' });
    const read = h.run(runId);
    assert.deepEqual([read.run.state, read.steps[0].state, read.steps[0].error.after], ['holding', 'failed', undefined], code);
  }
  const h = setup([ALONE]);
  const runId = await h.start('alone');
  h.engine.controlRun(runId, { action: 'cancel_step', step: h.ctxOf('only').step.id, actor: OWNER });
  await h.engine.idle();
  assert.deepEqual([h.run(runId).run.state, h.step(runId, 'only').state, h.step(runId, 'only').error.code], ['holding', 'failed', 'cancelled_by_control']);
});

test('an agent step with failure.skip whose run the relay cannot read holds the run (run_unreadable)', async () => {
  const h = setup([ALONE]);
  const reached = [];
  // The real agent handler, over an engine whose readRun fails as the step starts.
  const unreadable = { registerHandler: (type, handler) => h.engine.registerHandler(type, handler), readRun: () => { throw new Error('the database is busy'); } };
  registerSegmentHandlers(unreadable, { executors: () => ({ start: async () => { reached.push('start'); return true; } }) });
  const runId = await h.start('alone');
  const read = h.run(runId);
  assert.deepEqual([read.run.state, read.steps[0].state, read.steps[0].error.code, read.steps[0].error.after], ['holding', 'failed', 'run_unreadable', undefined]);
  assert.equal(read.run.skippedAfterFailure || 0, 0);
  assert.deepEqual(reached, [], 'nothing reached an executor');
});

test('a refusal without retry (retry: false) skips at once, retries left or not', async () => {
  const h = setup([SKIPPY]);
  const runId = await h.start('skippy');
  await h.failNow('a', { code: CALL_ERRORS.cycle, message: 'calls itself', retry: false });
  assert.deepEqual([h.step(runId, 'a').attempt, h.step(runId, 'a').state, h.step(runId, 'a').error.code], [1, 'skipped', CALL_ERRORS.cycle]);
});

test('a branch that fails skips with what it would route to', async () => {
  const h = setup([BRANCHY]);
  const runId = await h.start('branchy', { n: 0 });
  await h.failNow('pick', { code: SEGMENT_STEP_ERRORS.branchNoMatch, message: 'no branch matches' });
  assert.deepEqual(h.states(runId), ['pick#1:skipped', 'big#1:skipped']);
  assert.equal(h.run(runId).run.state, 'succeeded');
});

test('the marker is the engine\'s: a step\'s own error or skip detail cannot set it; send_back re-runs a skipped step, retry_step refuses it', async () => {
  const held = setup([HOLDY]);
  const holdRun = await held.start('holdy');
  await held.failNow('a', { code: 'boom', message: 'x', after: 'failure' });
  assert.deepEqual([held.step(holdRun, 'a').state, held.step(holdRun, 'a').error.after], ['failed', undefined]);
  assert.equal(held.run(holdRun).run.state, 'holding');

  const own = setup([HOLDY]);
  const ownRun = await own.start('holdy');
  own.ctxOf('a').skip({ code: 'mine', message: 'skipped by its handler', detail: { after: 'failure', relay: 'relay B' } });
  await own.engine.idle();
  assert.deepEqual(own.step(ownRun, 'a').error, { relay: 'relay B', code: 'mine', message: 'skipped by its handler' });
  assert.equal(own.run(ownRun).run.skippedAfterFailure, undefined);

  const h = setup([SKIPPY]);
  const runId = await h.start('skippy');
  await h.failNow('a', { code: 'boom', message: 'x', retry: false });
  const skipped = h.step(runId, 'a');
  refused(() => h.engine.controlRun(runId, { action: 'retry_step', step: skipped.id, actor: OWNER }), PIPELINE_RUN_ERRORS.runState);
  // Still running (side): the owner sends the work back to a.
  h.engine.controlRun(runId, { action: 'send_back', step: skipped.id, segment: 'a', actor: OWNER });
  await h.engine.idle();
  assert.deepEqual([h.step(runId, 'a').attempt, h.step(runId, 'a').state], [2, 'running']);
  await h.finish('a', { x: 'now' });
  assert.equal(h.step(runId, 'b').state, 'running', 'b runs on the new attempt');
});
