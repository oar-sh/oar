'use strict';

/**
 * Script segments: the engine's `script` handler, the GPU line's
 * engine hooks and the paired-relay side of a script step.
 *
 * - Which relay: the segment's `relay`, else its executor's (the pipeline's
 *   executor map under the segment's), else this relay (C1). That relay runs
 *   the command and holds its own GPU line.
 * - Placeholders: `command` and the executor's `cwd` are filled from the
 *   step's inputs, the upstream segments' outputs in the step's item scope and
 *   `run.id` / `run.marker` / `run.relay` (this relay's name, read as the step
 *   starts; the script gets it as OAR_RELAY, on a paired relay too); any
 *   problem fails the step (`placeholder`) before anything runs.
 * - Untrusted values (shared/pipeline-untrusted.mjs): a placeholder of
 *   `command`, `program`, `args` or the executor's `cwd` that reads one fails
 *   the step (`executor_untrusted`) before anything runs; such data goes in as
 *   a wired input (OAR_STEP_INPUTS). A step with a marked input marks all its
 *   outputs (UNTRUSTED_OUTPUTS_STATE), so they pick no later model or cwd.
 * - A stored script (`script:` instead of `command`): the step runs the
 *   revision its run keeps (the run's `scripts`, taken with its revision), never
 *   a newer one. Its program is found when it starts, the run's scripts are
 *   written to `<run dir>/<step id>.scripts/` and the command is
 *   `<program...> <script path> <args...>` (pipeline-script-files.mjs); `args`
 *   and a program list are filled as `command` is. cmd (the named program, or
 *   a list whose program is cmd) reads its line again, so a filled argument, a
 *   list item after the program or the path with one of & | < > ^ % ! " or a
 *   line break is refused (`script_args_cmd`); the line cmd gets is built here
 *   (cmdCommand). Only on this relay: a step whose relay is another one
 *   fails with `script_ref_relay` before anything is sent.
 * - Here: pipeline-script-runner.mjs runs it; the GPU slot was taken in
 *   beforeStart (pipeline-resources.mjs) and is freed when the step ends. The
 *   engine's step deadline ends the process tree (`timeout`); a cancel ends it
 *   too. A restart cannot pick a process up again. The step keeps the pid and
 *   the process's start time; on restore a process that is gone makes the
 *   step a lost attempt (`lost_on_restart`, a new attempt follows), one whose
 *   pid and start time both match is ended (its tree) first. When they do not
 *   match or cannot be read, nothing is killed: the step keeps the GPU and
 *   waits, with the reason, until that pid ends (or the owner cancels it), so
 *   two runs of a script never overlap.
 * - On a paired relay: only with permission "full" for it here; there, only
 *   when its owner turned on "run pipeline scripts for <this relay>" for the
 *   pairing (`pipelineScripts`), else PIPELINE_SCRIPTS_OFF. The step starts a
 *   ticket there (POST /api/remote-pipeline-script/call, op `start`) and
 *   reads its status every 5 s, then less often up to every 30 s; the
 *   ticket's wait (the GPU line there) shows as the step's wait reason. A
 *   cancel or timeout here cancels the ticket there. A restart here polls
 *   again; a ticket the other relay no longer knows is `lost_on_restart`.
 * - The ticket side: `peer:<relay id>:<step id>` in this relay's GPU line,
 *   files under <data>/pipelines/peer-runs/<relay hash>/<run>/, its cwd
 *   confined to this relay's pipeline folder (its workspace root when none is
 *   set; the calling relay's setting never travels) (C2); tickets live in memory and
 *   end with a restart. A ticket's process that outlives it keeps the GPU and
 *   blocks that step's next ticket until it ends (pipeline-script-holdover.mjs).
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { SCRIPT_CMD_UNSAFE_RE, SCRIPT_REF_RELAY, scriptRefRelayText } from '../../shared/pipeline-local-segments.mjs';
import { PLACEHOLDER_RUN_FIELDS, isEmptyForDefault, placeholderDefault, placeholderPattern } from '../../shared/pipeline-placeholders.mjs';
import { FILE_PORT_TYPES, checkPortDef, listItemPort, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { stripSgr } from '../../shared/task-output-text.mjs';
import { UNTRUSTED_OUTPUTS_STATE, untrustedMarks, untrustedPlaceholders, untrustedReads, upstreamMarkedRefs } from '../../shared/pipeline-untrusted.mjs';
import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LOCAL_ALIAS,
  REMOTE_RELAY_PIPELINE_SCRIPT_PATH,
  normalizeRemoteRelayPermission,
} from '../../shared/remote-relay-contract.mjs';
import { createPipelineRunRepository } from '../repositories/pipeline-run-repository.mjs';
import { PIPELINE_PEER_TICKET_PREFIX, pipelineResourceHooks, resourceWaitText, segmentNeeds } from './pipeline-resources.mjs';
import { pipelineRealPath, pipelineRootOf } from './pipeline-root.mjs';
import { createScriptHoldover } from './pipeline-script-holdover.mjs';
import { cmdCommand, resolveScriptProgram } from './pipeline-script-files.mjs';
import { checkCommand, createProcessProbe, scriptEnv, scriptPaths, startScript, validScriptId } from './pipeline-script-runner.mjs';
import {
  createLaterCancels,
  createRelaySeen,
  isLocalRelayName,
  isRelayOfflineError,
  lostLongEnough,
  offlineSkipAfterMs,
  pairingOf,
  relayOfflineReason,
  skipsWhenOffline,
  stepCancelStore,
} from './pipeline-relay-offline.mjs';
import { currentPeerPairing, principalOf } from './relay-principal.mjs';
import { REMOTE_INBOUND_DISABLED_RESPONSE, remoteRelayInboundEnabled } from './remote-relay-inbound.mjs';
import { readRange, readTail } from './task-output-service.mjs';
import { redactSecretsInText } from './worker-secret-redaction.mjs';

export const PIPELINE_SCRIPTS_OFF = 'PIPELINE_SCRIPTS_OFF';
export const PIPELINE_SCRIPT_OPS = Object.freeze(['start', 'status', 'cancel', 'log']);
export const PIPELINE_SCRIPT_LIMITS = Object.freeze({
  pollFirstMs: 5_000,
  pollMaxMs: 30_000,
  callTimeoutMs: 30_000,
  ticketsPerRelay: 50,
  endedKeepMs: 60 * 60_000,
  logChunkBytes: 64 * 1024,
  touchEveryMs: 5_000,
  timeoutMaxMs: 1440 * 60_000,
  orphanPollMs: 30_000,
  // A tree just ended at a restart takes a moment to exit (a killed leader
  // counts as alive until it is reaped): looked at this often, this long,
  // before the orphan look above.
  exitWaitMs: 5_000,
  exitPollMs: 100,
  // A ticket whose home relay has not asked about it this long is cancelled.
  ticketIdleMs: 10 * 60_000,
  // How often open tickets are checked against the pairing and for idleness.
  ticketSweepMs: 15_000,
  // read_run's logTail: the end of a script step's log here.
  logTailLines: 20,
  logTailBytes: 4 * 1024,
});
/** How long a running script step's polls there may keep failing before offline: skip skips it. */
export const OFFLINE_SKIP_AFTER_MS = offlineSkipAfterMs(PIPELINE_SCRIPT_LIMITS.pollMaxMs);

// Lane A's resolveExecutor (pipeline-executors.mjs) replaces this once it lands.
const EXECUTOR_DEFAULTS = Object.freeze({ kind: 'temporary', scope: 'step', relay: 'this', tools: true });

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isPlain = (value) => isMap(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const filled = (value) => value !== undefined && value !== null && !(typeof value === 'string' && !value.trim());
const parseJson = (value, fallback = null) => {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
};
const reply = (status, body) => ({ status, body });
const refusal = (status, code, error) => reply(status, { ok: false, code, error });
const failureOf = (result) => ({
  code: text(result?.code) || 'script_exit',
  message: text(result?.message) || 'the script failed',
  ...(Array.isArray(result?.findings) && result.findings.length ? { findings: result.findings } : {}),
});

/** The executor a segment runs with: the defaults, the pipeline's map, the segment's (empty values skipped). */
export function resolveExecutor(model, segmentKey) {
  const own = (map) => (isMap(map) ? Object.fromEntries(Object.entries(map).filter(([, value]) => filled(value))) : {});
  return { ...EXECUTOR_DEFAULTS, ...own(model?.executor), ...own(model?.segments?.[segmentKey]?.executor) };
}

/** The relay a script segment runs on (its name as this relay knows it; 'this' for here). */
export function scriptRelayName(model, segmentKey) {
  return text(model?.segments?.[segmentKey]?.relay) || text(resolveExecutor(model, segmentKey).relay) || REMOTE_RELAY_LOCAL_ALIAS;
}

// -- placeholders (a private copy of the shared placeholder filler; the
// token pattern, the run fields and the default come from the shared one) --

const SECRET_PROBLEM = "secrets are filled only in an http segment's url, headers and body";
const isRef = (value) => isMap(value) && typeof value.path === 'string' && typeof value.relay === 'string';

function walk(value, parts) {
  let at = value;
  for (const part of parts) {
    if (Array.isArray(at) && /^\d+$/.test(part)) at = at[Number(part)];
    else if (isMap(at) && Object.hasOwn(at, part)) at = at[part];
    else return undefined;
  }
  return at;
}

function asText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (isRef(value)) return value.path;
  // A list of refs: one path per line (as the shared placeholder filler renders it).
  if (Array.isArray(value) && value.length && value.every(isRef)) return value.map((item) => item.path).join('\n');
  return JSON.stringify(value);
}

function lookup(name, scope, secret) {
  const [head, ...rest] = name.split('.');
  const none = { problem: `{{${name}}} has no value`, missing: true };
  const unknown = { problem: `{{${name}}} names no input, upstream port or run field` };
  const found = (value) => (value === undefined || value === null ? none : { value });
  if (head === 'secret') {
    if (typeof secret !== 'function' || rest.length !== 1) return { problem: SECRET_PROBLEM };
    return found(secret(rest[0]));
  }
  if (head === 'run') return rest.length === 1 && PLACEHOLDER_RUN_FIELDS.includes(rest[0]) ? found(scope?.run?.[rest[0]]) : unknown;
  if (head === 'inputs') {
    if (!rest.length) return unknown;
    return found(walk(scope?.inputs, rest));
  }
  if (rest.length && isMap(scope?.upstream) && Object.hasOwn(scope.upstream, head)) return found(walk(scope.upstream[head], rest));
  return unknown;
}

/**
 * Fills `{{ name }}` in every text of `value` (lists and plain maps at any
 * depth; keys stay). Answers { value, problems, used }; a placeholder with a
 * problem stays as written. Filled text is not read again.
 */
export function fillPlaceholders(value, scope = {}, { secret = null } = {}) {
  const problems = [];
  const used = new Set();
  const told = new Set();
  const fillText = (input) => input.replace(placeholderPattern(), (whole, name, raw) => {
    used.add(name);
    const { fallback, error } = placeholderDefault(name, raw);
    const found = error ? { problem: error } : lookup(name, scope, secret);
    // A default fills in for a missing or empty value, never for a wrong name.
    if (fallback !== undefined && (found.missing || (!found.problem && isEmptyForDefault(found.value)))) return fallback;
    if (!found.problem) return asText(found.value);
    if (!told.has(name)) {
      told.add(name);
      problems.push({ code: 'placeholder', message: found.problem, name });
    }
    return whole;
  });
  const fill = (entry) => {
    if (typeof entry === 'string') return fillText(entry);
    if (Array.isArray(entry)) return entry.map(fill);
    if (isPlain(entry)) return Object.fromEntries(Object.entries(entry).map(([key, item]) => [key, fill(item)]));
    return entry;
  };
  return { value: fill(value), problems, used: [...used] };
}

/** `{{run.marker}}`: the pipeline's key and the run's number (`<key>#<seq>`). */
export const runMarker = (run) => `${text(run?.pipelineKey) || text(run?.pipelineId)}#${run?.seq ?? ''}`;

/**
 * The upstream outputs a step sees: per segment of the model, the outputs of
 * its current succeeded step in the step's item scope or an enclosing one
 * ({} when it has none).
 */
export function upstreamOf(steps, model, itemKey = '') {
  const current = new Map();
  for (const row of steps || []) if (!row.superseded_at) current.set(`${row.segment}\u0000${row.item_key || ''}`, row);
  const upstream = {};
  for (const key of Object.keys(isMap(model?.segments) ? model.segments : {})) {
    let scope = text(itemKey);
    let row = null;
    for (;;) {
      row = current.get(`${key}\u0000${scope}`) || null;
      if (row || !scope) break;
      const cut = scope.lastIndexOf('/');
      scope = cut === -1 ? '' : scope.slice(0, cut);
    }
    upstream[key] = row?.state === 'succeeded' ? parseJson(row.outputs_json, {}) || {} : {};
  }
  return upstream;
}

// The input ports a home relay sends with a script start (`inputPorts`): wire input, read within bounds.
const INPUT_PORTS_MAX = 64;
const INPUT_PORTS_MAX_CHARS = 16 * 1024;
const INPUT_PORT_KEYS = Object.freeze(['name', 'type', 'constraints', 'items']);
const fileType = (type) => FILE_PORT_TYPES.includes(type) || type === 'folder';

/** A step's file ports (a list's too) with what a check of its files needs, as a home relay sends them. */
export function fileInputPorts(ports) {
  return (Array.isArray(ports) ? ports : [])
    .filter((port) => isMap(port) && fileType(port.type === 'list' ? listItemPort(port)?.type : port.type))
    .map((port) => Object.fromEntries(INPUT_PORT_KEYS.filter((key) => port[key] !== undefined).map((key) => [key, port[key]])));
}

/**
 * The `inputPorts` of a script start: `{ ok: true, ports }` (none sent: [],
 * its files are then checked as plain files), or `{ ok: false, message }`
 * when it is not a list of at most 64 well-formed file ports. Keys other
 * than name, type, constraints and items are left out; nothing is widened.
 */
export function readInputPorts(value) {
  if (value === undefined || value === null) return { ok: true, ports: [] };
  const bad = { ok: false, message: `inputPorts must be a list of at most ${INPUT_PORTS_MAX} file ports, each with its name, type and constraints` };
  let chars = Infinity;
  try { chars = JSON.stringify(value).length; } catch {}
  if (!Array.isArray(value) || value.length > INPUT_PORTS_MAX || !(chars <= INPUT_PORTS_MAX_CHARS)) return bad;
  const ports = fileInputPorts(value.filter(isPlain));
  if (ports.length !== value.length || ports.some((port) => checkPortDef(port).length)) return bad;
  // Each port once: a second one of a name could not be told from the first.
  if (new Set(ports.map((port) => port.name)).size !== ports.length) return bad;
  return { ok: true, ports };
}

/** A remote ticket's file refs name that relay as this relay knows it. */
function refsOf(outputs, relayName) {
  const mark = (value) => (isRef(value) && value.relay === REMOTE_RELAY_LOCAL_ALIAS ? { ...value, relay: relayName } : value);
  if (!isMap(outputs)) return outputs;
  return Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, Array.isArray(value) ? value.map(mark) : mark(value)]));
}

export function createPipelineScripts({
  db,
  engine,
  resources,
  dataDir,
  // The pipeline root (pipeline-root.mjs), read at each start: a path or { root, kind, workspace }.
  workspaceRoot = () => '',
  registry = null,
  client = () => null,
  selfName = () => '',
  envSource = process.env,
  // Where this relay runs scripts: a stored script's program is found for it.
  platform = process.platform,
  // (scriptId, rev) => { name, code } | null: a kept revision of a pipeline's script.
  revisionCode = (scriptId, rev) => engine.scriptRevision?.(scriptId, rev) ?? null,
  // A stored script's program (pipeline-script-files.mjs resolveScriptProgram).
  resolveProgram = resolveScriptProgram,
  timers = { setTimeout, clearTimeout },
  now = () => Date.now(),
  logger = console,
  runScript = startScript,
  readLogRange = readRange,
  readLogTail = readTail,
  // The provider keys (saved and from the environment) a log tail, and a failed script's stderr tail, must not show.
  logSecrets = () => [],
  processProbe = createProcessProbe(),
  holdoverFs = undefined,
  // ({ runId, stepId, inputs, home, ports }) => { ok, inputs } | a refusal: a ticket's input files copied
  // here, each checked on what this relay measured against the home's file port `ports` names.
  placeInputs = null,
  // ({ ctx, cwd }) => { ok, inputs, ports } | a refusal: the step's inputs with this relay's files
  // checked on what it measured (`cwd`: the script's here, null when it runs elsewhere).
  checkInputs = null,
  // offline: skip — what a lost relay had started is cancelled once it answers again (pipeline-relay-offline.mjs).
  laterCancels = null,
  // The last good call to each paired relay (a skip's lastSeenAt).
  relaySeen = null,
  // The remote pipeline calls' ops ({ ops, peer }), served after this route's checks (pipeline-remote-calls.mjs).
  callOps = null,
} = {}) {
  if (!db || !engine || !resources) throw new Error('createPipelineScripts needs db, engine and resources');
  const cancelsLater = laterCancels || createLaterCancels({ registry, timers, now, logger });
  const seen = relaySeen || createRelaySeen({ now });
  const cancelStore = stepCancelStore(db, 'script');
  // offline: skip — since when a running step's polls fail: stepId → { attempt, since }.
  const lostSince = new Map();
  const repo = createPipelineRunRepository(db);
  const warn = (message) => logger?.warn?.(`[pipelines] ${message}`);
  const limits = PIPELINE_SCRIPT_LIMITS;
  const running = new Map();
  const polls = new Map();
  // Steps restored while a process of theirs may still run (no confirmed match).
  const orphans = new Set();
  const tickets = new Map();
  // A ticket's process that outlives a restart of this relay (pipeline-script-holdover.mjs).
  const holdover = createScriptHoldover({
    dataDir, resources, processProbe, timers, pollMs: limits.orphanPollMs, exitWaitMs: limits.exitWaitMs, exitPollMs: limits.exitPollMs, onReleased: () => serveTickets(), logger, fsImpl: holdoverFs,
  });

  const isLocalName = (name) => {
    const query = text(name).replace(/^@/, '').toLowerCase();
    return !query || query === REMOTE_RELAY_LOCAL_ALIAS || query === text(selfName()).toLowerCase();
  };

  function resolveRelay(name) {
    if (isLocalName(name)) return { local: true };
    const resolved = registry?.resolve?.(name);
    if (resolved?.relay && !resolved.relay.inboundOnly) return { relay: resolved.relay };
    return { failure: { code: 'script_relay', message: resolved?.error === 'ambiguous' ? `"${name}" names more than one paired relay` : `no paired relay is called "${name}"` } };
  }

  // -- the home side: the engine's handler ------------------------------------------

  const argText = (value) => (typeof value === 'string' ? value : asText(value));

  /**
   * A stored script's command and files: { ok, command, scripts } or a
   * failure. The run's kept revisions only; `args` and `program` filled.
   */
  function storedScript(ctx, fill) {
    const name = ctx.segment.script;
    const kept = isMap(ctx.run.scripts) ? ctx.run.scripts : {};
    if (!isMap(kept[name])) return { ok: false, code: 'script_unknown', message: `this run keeps no revision of script ${name}; a new run takes the pipeline's scripts as they are then` };
    const scripts = [];
    for (const [keptName, pin] of Object.entries(kept)) {
      const found = isMap(pin) ? revisionCode(pin.id, pin.rev) : null;
      if (!found) return { ok: false, code: 'script_start', message: `revision ${pin?.rev} of script ${keptName}, which this run keeps, cannot be read` };
      scripts.push({ name: keptName, code: found.code });
    }
    const args = fill(Array.isArray(ctx.segment.args) ? ctx.segment.args : []);
    const program = Array.isArray(ctx.segment.program) ? fill(ctx.segment.program) : { value: ctx.segment.program ?? 'auto', problems: [] };
    const problems = [...args.problems, ...program.problems];
    if (problems.length) return { ok: false, code: 'placeholder', message: problems.map((problem) => problem.message).join('; '), findings: problems.map((problem) => problem.message) };
    const code = scripts.find((entry) => entry.name === name).code;
    const found = resolveProgram({
      program: Array.isArray(program.value) ? program.value.map(argText) : program.value,
      name,
      shebang: code.startsWith('#!'),
      platform,
      env: scriptEnv(envSource),
    });
    if (!found.ok) return found;
    const file = path.join(scriptPaths(dataDir, ctx.run.id, ctx.step.id).scripts, name);
    const tail = [file, ...args.value.map(argText)];
    if (!found.cmd) return { ok: true, command: [...found.argv, ...tail], scripts };
    // cmd: the program list's own arguments, the path and the arguments, all on the line cmd reads again.
    const own = Array.isArray(program.value) ? found.argv.slice(1) : [];
    const checked = [...own.map((entry, index) => [entry, `program[${index + 1}]`]), [file, `the script's path ${file}`], ...tail.slice(1).map((entry, index) => [entry, `args[${index}]`])];
    const unsafe = checked.find(([entry]) => SCRIPT_CMD_UNSAFE_RE.test(entry));
    if (unsafe) return { ok: false, code: 'script_args_cmd', message: `${unsafe[1]}: cmd reads its line again, so it may hold none of & | < > ^ % ! " and no line break` };
    return { ok: true, command: cmdCommand(found.argv, tail), verbatim: true, scripts };
  }

  function prepare(ctx, inputs = ctx.inputs) {
    const key = ctx.step.segment;
    const executor = resolveExecutor(ctx.model, key);
    // The run's own relay, read as the step starts: a paired relay that runs the script gets it too.
    const runRelay = text(selfName());
    const scope = {
      inputs: isMap(inputs) ? inputs : {},
      upstream: upstreamOf(repo.stepsOfRun(ctx.run.id), ctx.model, ctx.step.itemKey),
      run: { id: ctx.run.id, marker: runMarker(ctx.run), relay: runRelay },
    };
    const stored = ctx.segment.script !== undefined;
    const command = stored ? { value: null, problems: [] } : fillPlaceholders(ctx.segment.command, scope);
    const cwd = fillPlaceholders(typeof executor.cwd === 'string' ? executor.cwd : '', scope);
    const problems = [...command.problems, ...cwd.problems];
    if (problems.length) {
      return { ok: false, code: 'placeholder', message: problems.map((problem) => problem.message).join('; '), findings: problems.map((problem) => problem.message) };
    }
    const script = stored ? storedScript(ctx, (value) => fillPlaceholders(value, scope)) : null;
    if (script && !script.ok) return script;
    const minutes = Number(ctx.segment.timeout_minutes);
    return {
      ok: true,
      relayName: scriptRelayName(ctx.model, key),
      command: script ? script.command : command.value,
      ...(script ? { scripts: script.scripts } : {}),
      ...(script?.verbatim ? { verbatim: true } : {}),
      cwd: cwd.value,
      runRelay,
      // No timeout, or a longer one, is the longest a script may run (1440 min).
      timeoutMs: Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes * 60_000, limits.timeoutMaxMs) : limits.timeoutMaxMs,
      needs: segmentNeeds(ctx.segment),
      ports: segmentOutputPorts(ctx.segment),
      inputs,
    };
  }

  // What runs, and where, takes no untrusted value; a marked input marks the step's outputs. The refusal, or null.
  function checkMarks(ctx) {
    let rows = null;
    try { rows = engine.readRun(ctx.run.id)?.steps; } catch { rows = null; }
    if (!Array.isArray(rows)) return 'the run could not be read, so it is not known which of its values are untrusted; the script was not started';
    const marks = untrustedMarks(ctx.model, { inputs: ctx.run?.trigger?.untrusted, refs: upstreamMarkedRefs(rows, ctx.step) });
    const textsOf = (value) => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(textsOf) : isMap(value) ? Object.values(value).flatMap(textsOf) : []);
    const fields = { command: ctx.segment.command, program: ctx.segment.program, args: ctx.segment.args, cwd: resolveExecutor(ctx.model, ctx.step.segment).cwd };
    for (const [field, value] of Object.entries(fields)) {
      const refs = [...new Set(textsOf(value).flatMap((entry) => untrustedPlaceholders(ctx.segment, marks, entry)).map((read) => read.ref))];
      if (refs.length) return `the ${field} reads untrusted text (${refs.join(', ')}): an untrusted value can't build what a script runs or where; wire it as an input instead`;
    }
    if (untrustedReads({ inputs: ctx.segment.inputs }, marks).length) ctx.setState({ [UNTRUSTED_OUTPUTS_STATE]: segmentOutputPorts(ctx.segment).map((port) => port.name) });
    return null;
  }

  async function startHere(ctx, plan) {
    const step = ctx.step;
    let touchedAt = 0;
    // The engine's deadline ends it (onEvent timeout); the runner has a bound of its own only
    // where the engine's is missing or longer than the longest a script may run.
    const minutes = ctx.segment?.timeout_minutes;
    const engineBound = Number.isInteger(minutes) && minutes > 0 && minutes * 60_000 <= limits.timeoutMaxMs;
    const started = await runScript({
      timeoutMs: engineBound ? 0 : plan.timeoutMs,
      dataDir,
      workspaceRoot: workspaceRoot(),
      runId: ctx.run.id,
      stepId: step.id,
      command: plan.command,
      cwd: plan.cwd,
      inputs: plan.inputs,
      ...(plan.scripts ? { scripts: plan.scripts } : {}),
      ...(plan.verbatim ? { verbatim: true } : {}),
      ports: plan.ports,
      relay: REMOTE_RELAY_LOCAL_ALIAS,
      runRelay: plan.runRelay,
      envSource,
      // Not in a failure's stderr tail either.
      secrets: logSecrets,
      onOutput: () => {
        const at = now();
        if (at - touchedAt < limits.touchEveryMs) return;
        touchedAt = at;
        ctx.touch();
      },
      // The pid is stored before the runner awaits anything after the spawn (the job assign
      // on Windows): a relay that dies then leaves a pid restoreHere watches, not a second copy.
      onSpawn: (pid) => { ctx.setState({ where: 'here', pid }); },
    });
    if (!started.ok) return ctx.fail(failureOf(started));
    const entry = { attempt: step.attempt, kill: started.kill, stopped: false };
    running.set(step.id, entry);
    // handler_json: where it runs, its pid and its real, confined cwd (the files check reads it).
    ctx.setState({ where: 'here', pid: started.pid ?? null, cwd: started.cwd || null });
    started.done.then((result) => {
      entry.ended = true;
      if (running.get(step.id) === entry) running.delete(step.id);
      if (entry.stopped) return;
      if (result.ok) ctx.complete(result.outputs);
      else ctx.fail(failureOf(result));
    }, (error) => {
      entry.ended = true;
      if (running.get(step.id) === entry) running.delete(step.id);
      if (!entry.stopped) ctx.fail({ code: 'script_exit', message: String(error?.message || error) });
    });
    // Its start time, so that a restart ends this process only (and no other
    // that got its pid). Until it is written, a restart finds no match and kills nothing.
    if (started.pid) {
      let startedAt = null;
      try {
        startedAt = await processProbe.startedAt(started.pid);
      } catch {}
      if (startedAt && !entry.ended && !entry.stopped) ctx.setState({ startedAt });
    }
    return true;
  }

  /**
   * A restored step whose process may still run: it waits (keeping its GPU
   * slot) until that pid is gone, looked at every orphanPollMs; `soonMs`
   * first every exitPollMs. `ended`: this restart ended its tree.
   */
  function watchOrphan(ctx, pid, reason, { ended = false, soonMs = 0 } = {}) {
    orphans.add(ctx.step.id);
    ctx.wait(reason);
    stopPolling(ctx.step.id);
    const look = (leftMs) => {
      const handle = timers.setTimeout(() => {
        polls.delete(ctx.step.id);
        if (!stepLive(ctx)) {
          orphans.delete(ctx.step.id);
          return;
        }
        if (processProbe.alive(pid)) {
          if (leftMs > limits.exitPollMs) look(leftMs - limits.exitPollMs);
          else watchOrphan(ctx, pid, reason, { ended });
          return;
        }
        orphans.delete(ctx.step.id);
        ctx.fail({
          code: 'lost_on_restart',
          message: ended ? treeEnded(pid) : `the relay restarted while the script ran; its process (pid ${pid}) has ended since, so the attempt is lost`,
        });
      }, leftMs > 0 ? limits.exitPollMs : limits.orphanPollMs);
      handle?.unref?.();
      polls.set(ctx.step.id, handle);
    };
    look(soonMs);
  }

  const treeEnded = (pid) => `the relay restarted while the script ran; its processes (pid ${pid}) were ended and the attempt is lost`;

  /** Restore of a script that ran here: end it only when its pid and start time both match. */
  async function restoreHere(ctx, state) {
    const pid = Number(state?.pid);
    const lost = (message) => ctx.fail({ code: 'lost_on_restart', message });
    if (!Number.isSafeInteger(pid) || pid <= 0 || !processProbe.alive(pid)) {
      return lost('the relay restarted while the script ran; its process is gone, so the attempt is lost');
    }
    const expected = text(state.startedAt);
    let actual = null;
    try {
      actual = await processProbe.startedAt(pid);
    } catch {}
    if (!expected || !actual || expected !== actual) {
      const why = !expected || !actual
        ? `its start time cannot be confirmed (pid ${pid})`
        : `pid ${pid} now belongs to a process that started at another time`;
      warn(`script step ${ctx.step.id}: not ended after the restart, ${why}`);
      return watchOrphan(ctx, pid, `an earlier run of this script may still be running: ${why}, so it was not ended; this step waits until that pid ends (cancel it to go on)`);
    }
    await processProbe.killTree(pid);
    if (processProbe.alive(pid)) {
      return watchOrphan(ctx, pid, `the earlier run of this script (pid ${pid}) was ended after the restart; waiting for it to exit`, { ended: true, soonMs: limits.exitWaitMs });
    }
    return lost(treeEnded(pid));
  }

  const callPeerRaw = (relay, body) => client()?.request(relay, 'POST', REMOTE_RELAY_PIPELINE_SCRIPT_PATH, { body, timeoutMs: limits.callTimeoutMs });
  // A good answer is the relay seen; the cancels it could not take yet are tried again then.
  const callPeer = async (relay, body) => {
    const answer = await callPeerRaw(relay, body);
    seen.note(relay?.name);
    if (cancelsLater.waitsFor(relay?.name)) cancelsLater.tryAll(relay.name).catch(() => {});
    return answer;
  };

  /** A refusal or failure of the other relay, as a step error; `lasting` when asking again will not help. */
  function peerFailure(relayName, error) {
    const body = isMap(error?.remoteBody) ? error.remoteBody : null;
    const code = text(body?.code) || text(error?.code);
    const status = Number(error?.status) || 0;
    if (code === PIPELINE_SCRIPTS_OFF) return { lasting: true, code, message: text(body?.error) || `relay "${relayName}" does not run pipeline scripts for this relay` };
    if (code === REMOTE_RELAY_ERROR_CODES.notFound || status === 404) {
      return { lasting: true, code: 'script_relay', message: `relay "${relayName}" runs an OAR without pipeline scripts for paired relays` };
    }
    const lasting = status >= 400 && status < 500 && ![408, 429].includes(status);
    return { lasting, code: 'script_relay', message: text(body?.error) || text(error?.message) || `relay "${relayName}" did not answer as expected` };
  }

  /** A ticket there that a lost relay could not cancel yet; kept in the step's state (cancelThere) until it is gone. */
  function keepCancel(stepId, cancel) {
    const body = { op: 'cancel', runId: cancel.runId, stepId: cancel.stepId, attempt: cancel.attempt };
    cancelsLater.add(`script:${cancel.stepId}:${cancel.attempt}`, cancel.relay, (relay) => callPeerRaw(relay, body), {
      since: Date.parse(cancel.since) || now(),
      onDone: () => cancelStore.clear(stepId),
    });
  }
  // The step's cancel there is written when its start goes out, before the step can end any way
  // (a cancel, a timeout, a failure, a restart here); it goes once nothing is left to cancel there.
  const armedCancel = (ctx, relayName) => ({ kind: 'script', relay: relayName, runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt });
  const disarm = (ctx) => { ctx.setState({ cancelThere: null }); };
  /** The ticket of an ended step that the relay did not cancel (yet): written into the step's state, then kept. */
  function cancelLater(ctx, relayName) {
    const cancel = { kind: 'script', relay: relayName, runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt, since: new Date(now()).toISOString() };
    try {
      cancelStore.keep(ctx.step.id, cancel);
    } catch (error) {
      warn(`the cancel of step ${ctx.step.id} was not written: ${error?.message || error}`);
    }
    keepCancel(ctx.step.id, cancel);
  }

  /**
   * offline: skip and the relay lost: at the start (phase start, a start that timed out too) at once;
   * while running (phase running) once the pairing reads offline or the polls kept failing for
   * OFFLINE_SKIP_AFTER_MS. The step is skipped without waiting for the relay, and its ticket there is
   * cancelled once that relay answers again (never started twice). True when skipped.
   */
  function skipLost(ctx, relayName, error, phase) {
    if (!skipsWhenOffline(ctx.segment) || !isRelayOfflineError(error)) return false;
    if (phase === 'running') {
      let lost = lostSince.get(ctx.step.id);
      if (!lost || lost.attempt !== ctx.step.attempt) {
        lost = { attempt: ctx.step.attempt, since: now() };
        lostSince.set(ctx.step.id, lost);
      }
      if (!lostLongEnough({ registry, name: relayName, lostSince: lost.since, now: now(), skipAfterMs: offlineSkipAfterMs(limits.pollMaxMs) })) return false;
    }
    lostSince.delete(ctx.step.id);
    stopPolling(ctx.step.id);
    const cancel = { kind: 'script', relay: relayName, runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt, since: new Date(now()).toISOString() };
    ctx.setState({ cancelThere: cancel });
    if (!ctx.skip(relayOfflineReason(relayName, { entry: pairingOf(registry, relayName), seen, phase, error }))) return true;
    keepCancel(ctx.step.id, cancel);
    return true;
  }
  // The cancels a restart found in ended steps' states.
  try {
    for (const { stepId, cancel } of cancelStore.list()) keepCancel(stepId, cancel);
  } catch (error) {
    warn(`the cancels of lost relays were not read: ${error?.message || error}`);
  }

  const stepLive = (ctx) => {
    const row = repo.stepById(ctx.step.id);
    return !!row && !row.superseded_at && row.attempt === ctx.step.attempt && ['running', 'held'].includes(row.state);
  };

  function clearPoll(stepId) {
    const handle = polls.get(stepId);
    if (handle) timers.clearTimeout(handle);
    polls.delete(stepId);
  }

  /** No more polls for the step, and its output count there is forgotten. */
  function stopPolling(stepId) {
    clearPoll(stepId);
    outputThere.delete(stepId);
    lostSince.delete(stepId);
  }

  // A script on a paired relay is active while it writes output there: the bytes it
  // had written at the last poll, per step (and attempt). More since then is activity here.
  const outputThere = new Map();
  function heardThere(ctx, status) {
    const bytes = Number(status?.logBytes);
    if (!Number.isFinite(bytes)) return;
    const before = outputThere.get(ctx.step.id);
    outputThere.set(ctx.step.id, { attempt: ctx.step.attempt, bytes });
    // A step polled first after this relay's restart has nothing to compare with yet.
    if (before?.attempt === ctx.step.attempt && bytes > before.bytes) ctx.touch();
  }

  /** Applies a ticket's status to the step; true when the step ended with it. */
  function applyStatus(ctx, relayName, status) {
    const ended = applyState(ctx, relayName, status);
    if (ended) outputThere.delete(ctx.step.id);
    return ended;
  }

  function applyState(ctx, relayName, status) {
    const state = text(status?.state);
    // The ticket ended there (or that relay no longer knows it): nothing to cancel.
    if (['succeeded', 'failed', 'cancelled', 'unknown'].includes(state)) disarm(ctx);
    if (state === 'succeeded') {
      ctx.complete(refsOf(isMap(status.outputs) ? status.outputs : {}, relayName));
      return true;
    }
    if (state === 'failed' || state === 'cancelled') {
      ctx.fail(failureOf(status));
      return true;
    }
    if (state === 'unknown') {
      ctx.fail({ code: 'lost_on_restart', message: `relay "${relayName}" no longer knows this script step (it restarted)` });
      return true;
    }
    if (state === 'waiting' || state === 'running') {
      ctx.wait(state === 'waiting' ? `${text(status.waitReason) || 'waiting'} on relay "${relayName}"` : null);
      if (state === 'running') heardThere(ctx, status);
      return false;
    }
    ctx.fail({ code: 'script_relay', message: `relay "${relayName}" answered the script step with no known state` });
    cancelLater(ctx, relayName);
    return true;
  }

  function poll(ctx, relayName, delay, lastState = '') {
    clearPoll(ctx.step.id);
    const handle = timers.setTimeout(async () => {
      polls.delete(ctx.step.id);
      if (!stepLive(ctx)) return;
      const where = resolveRelay(relayName);
      if (!where.relay) {
        disarm(ctx);
        ctx.fail(where.failure || { code: 'script_relay', message: `relay "${relayName}" is no longer paired with this one` });
        return;
      }
      const next = Math.min(Math.max(delay * 2, limits.pollFirstMs), limits.pollMaxMs);
      let status;
      try {
        status = await callPeer(where.relay, { op: 'status', runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt });
      } catch (error) {
        const failure = peerFailure(relayName, error);
        if (failure.lasting) {
          // That relay refuses this relay's scripts now: a cancel would be refused as well.
          disarm(ctx);
          ctx.fail(failure);
          return;
        }
        if (!stepLive(ctx) || skipLost(ctx, relayName, error, 'running')) return;
        ctx.wait(`relay "${relayName}" does not answer: ${failure.message}`.slice(0, 300));
        poll(ctx, relayName, next, 'offline');
        return;
      }
      lostSince.delete(ctx.step.id);
      if (!stepLive(ctx) || applyStatus(ctx, relayName, status)) return;
      const state = text(status?.state);
      poll(ctx, relayName, state === lastState ? next : limits.pollFirstMs, state);
    }, delay);
    handle?.unref?.();
    polls.set(ctx.step.id, handle);
  }

  async function startThere(ctx, plan, relay) {
    const name = text(relay.name);
    if (normalizeRemoteRelayPermission(relay.permission) !== 'full') {
      return ctx.fail({
        code: PIPELINE_SCRIPTS_OFF,
        message: `relay "${name}" lets this relay do less than everything (permission "${normalizeRemoteRelayPermission(relay.permission)}"); a script there needs "full" here and "run pipeline scripts" for this relay there`,
      });
    }
    if (!client()?.request) return ctx.fail({ code: 'script_relay', message: 'paired relays cannot be reached from this relay right now' });
    ctx.setSession({ relay: name });
    ctx.setState({ where: 'there', relay: name, cancelThere: armedCancel(ctx, name) });
    let status;
    try {
      status = await callPeer(relay, {
        op: 'start',
        runId: ctx.run.id,
        stepId: ctx.step.id,
        attempt: ctx.step.attempt,
        command: plan.command,
        cwd: plan.cwd,
        inputs: plan.inputs ?? {},
        ports: plan.ports,
        // The step's file ports: that relay checks the files it places against them (an older one ignores them).
        ...(plan.inputPorts ? { inputPorts: plan.inputPorts } : {}),
        timeoutMs: plan.timeoutMs,
        needs: plan.needs,
        // OAR_RELAY there: this relay's name (an older relay ignores it).
        runRelay: plan.runRelay,
      });
    } catch (error) {
      // A start that timed out may have reached it: skipLost cancels it there later.
      if (skipLost(ctx, name, error, 'start')) return true;
      const live = stepLive(ctx);
      // A refusal started nothing there; a start without an answer may have reached it, and its ticket
      // there is cancelled once it answers.
      const unclear = isRelayOfflineError(error);
      if (live && !unclear) disarm(ctx);
      const failed = ctx.fail(peerFailure(name, error));
      if (live && unclear) cancelLater(ctx, name);
      return failed;
    }
    if (!stepLive(ctx)) {
      // Cancelled while the start was on its way: the ticket there goes too.
      Promise.resolve(callPeer(relay, { op: 'cancel', runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt })).then(() => cancelStore.clear(ctx.step.id), () => cancelLater(ctx, name));
      return false;
    }
    // Started here: any output there from now on is activity.
    outputThere.set(ctx.step.id, { attempt: ctx.step.attempt, bytes: 0 });
    if (applyStatus(ctx, name, status)) return true;
    poll(ctx, name, limits.pollFirstMs, text(status?.state));
    return true;
  }

  async function cancelThere(ctx) {
    stopPolling(ctx.step.id);
    const state = ctx.state();
    if (state?.where !== 'there' || !text(state.relay)) return;
    const where = resolveRelay(state.relay);
    if (!where.relay) {
      cancelStore.clear(ctx.step.id);
      return;
    }
    try {
      await callPeer(where.relay, { op: 'cancel', runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt });
      cancelStore.clear(ctx.step.id);
    } catch (error) {
      if (!isRelayOfflineError(error)) warn(`the script step ${ctx.step.id} on relay "${state.relay}" was not cancelled there yet: ${error?.message || error}`);
      cancelLater(ctx, text(state.relay));
    }
  }

  function stopHere(stepId) {
    const entry = running.get(stepId);
    if (!entry) return false;
    entry.stopped = true;
    running.delete(stepId);
    entry.kill('cancelled');
    return true;
  }

  const handler = {
    async start(ctx) {
      // A pipeline's own scripts run on its own relay only: refused before anything is sent.
      const relayName = scriptRelayName(ctx.model, ctx.step.segment);
      const stored = ctx.segment.script !== undefined;
      if (stored && !isLocalRelayName(relayName, selfName())) {
        return ctx.fail({ code: SCRIPT_REF_RELAY, message: scriptRefRelayText(relayName) });
      }
      const untrusted = checkMarks(ctx);
      if (untrusted) return ctx.fail({ code: 'executor_untrusted', message: untrusted });
      let plan = prepare(ctx);
      if (!plan.ok) return ctx.fail(failureOf(plan));
      const where = stored ? { local: true } : resolveRelay(plan.relayName);
      if (where.failure) return ctx.fail(where.failure);
      if (typeof checkInputs === 'function') {
        // This relay's files go on with what it measured, checked against the step's ports before any start;
        // another relay's are checked where they are placed. The command is filled with the checked inputs.
        const checked = await Promise.resolve()
          .then(() => checkInputs({ ctx, cwd: where.local ? plan.cwd : null }))
          .catch((error) => ({ ok: false, code: error?.code || 'input_file', message: String(error?.message || error) }));
        // Cancelled while its files were checked: nothing starts.
        if (!stepLive(ctx)) return false;
        if (!checked?.ok) return ctx.fail(failureOf(checked));
        plan = { ...prepare(ctx, checked.inputs), inputPorts: fileInputPorts(checked.ports) };
        if (!plan.ok) return ctx.fail(failureOf(plan));
      }
      return where.local ? startHere(ctx, plan) : startThere(ctx, plan, where.relay);
    },
    async onEvent(ctx, event) {
      if (event?.kind !== 'timeout') return;
      // A restored step waiting on a process it could not confirm keeps waiting:
      // its timeout ends no process, so it must not free the GPU for a second run.
      if (orphans.has(ctx.step.id)) return;
      stopHere(ctx.step.id);
      const minutes = Number(ctx.segment.timeout_minutes) || 0;
      ctx.fail({ code: 'timeout', message: `the script ran past its ${minutes ? `${minutes} min ` : ''}timeout; its processes were ended` });
      await cancelThere(ctx);
    },
    async cancel(ctx) {
      orphans.delete(ctx.step.id);
      stopHere(ctx.step.id);
      await cancelThere(ctx);
    },
    async restore(ctx) {
      const state = ctx.state();
      if (state?.where === 'there' && text(state.relay)) {
        poll(ctx, text(state.relay), 0, '');
        return;
      }
      // A process of this relay is not picked up again; see restoreHere.
      await restoreHere(ctx, state);
    },
  };

  /** What a step needs from this relay's lines: a local script segment's `needs`. */
  function needsOf(step, run) {
    try {
      const model = engine.runRevision(run.id).model;
      const segment = model?.segments?.[step.segment];
      if (segment?.type !== 'script') return [];
      return isLocalName(scriptRelayName(model, step.segment)) ? segmentNeeds(segment) : [];
    } catch (error) {
      warn(`the needs of step ${step.id} could not be read: ${error?.message || error}`);
      return [];
    }
  }

  const hooks = pipelineResourceHooks({ resources, needsOf });

  // -- the ticket side: a paired relay's script steps run here --------------------

  const peerRunsRoot = (relayId) => path.join(dataDir, 'pipelines', 'peer-runs', createHash('sha256').update(String(relayId)).digest('hex').slice(0, 16));
  const ticketIdOf = (relayId, stepId) => `${PIPELINE_PEER_TICKET_PREFIX}${relayId}:${stepId}`;

  function statusOf(ticket) {
    if (!ticket) return { ok: true, state: 'unknown' };
    const base = { ok: true, state: ticket.state };
    if (ticket.state === 'waiting') return { ...base, waitReason: ticket.waitReason || '' };
    if (ticket.state === 'succeeded') return { ...base, outputs: ticket.result?.outputs || {} };
    if (ticket.state === 'failed' || ticket.state === 'cancelled') return { ...base, ...failureOf(ticket.result) };
    // Running: the bytes of output its script has written so far (home counts growth as activity).
    return { ...base, logBytes: ticket.logBytes };
  }

  function endTicket(ticket, result) {
    if (ticket.endedAt) return;
    ticket.state = result?.ok ? 'succeeded' : (result?.code === 'cancelled' ? 'cancelled' : 'failed');
    ticket.result = result;
    ticket.endedAt = now();
    ticket.handle = null;
    resources.release(ticket.lineId);
    holdover.forget(ticket);
  }

  /** Stops a ticket; `result` (if given) is what it ends with instead of a plain cancel. */
  function stopTicket(ticket, result = null) {
    if (ticket.endedAt) return;
    if (ticket.state === 'running' && ticket.handle) {
      if (result && !ticket.stopResult) ticket.stopResult = result;
      ticket.handle.kill('cancelled');
    } else if (ticket.launching) {
      // Its process may already be starting: it keeps its GPU slot until that process has
      // ended. serve() ends it right after the launch, and the slot frees on its exit.
      if (!ticket.stopResult) ticket.stopResult = result || { ok: false, code: 'cancelled', message: 'the script step was cancelled' };
      ticket.stopAsked = true;
    } else if (ticket.state === 'waiting') {
      endTicket(ticket, result || { ok: false, code: 'cancelled', message: 'the script step was cancelled before it started' });
    }
  }

  /**
   * Why this relay's owner does not let `pairing`'s relay run scripts here, or
   * '' when it does: "run pipeline scripts" for it, and permission "full".
   */
  function scriptsRefusal(pairing, from) {
    const self = text(selfName()) || REMOTE_RELAY_LOCAL_ALIAS;
    if (pairing.entry?.pipelineScripts !== true) {
      return `The owner of relay "${self}" has not turned on "run pipeline scripts for ${from}" (Settings → Relays). Nothing was run.`;
    }
    const permission = normalizeRemoteRelayPermission(pairing.entry?.permission);
    if (permission !== 'full') {
      return `The owner of relay "${self}" lets relay "${from}" do less than everything here (permission "${permission}"); pipeline scripts need "full". Nothing was run.`;
    }
    return '';
  }

  /** A ticket may run only while the pairing it came with still lets it (read again, never cached). */
  function ticketRefusal(ticket) {
    const pairing = currentPeerPairing(registry, ticket.principal);
    if (!pairing || pairing.relayId !== ticket.relayId) return { ok: false, code: PIPELINE_SCRIPTS_OFF, message: `The pairing with relay "${ticket.from}" ended here; the script step was stopped.` };
    const why = scriptsRefusal(pairing, ticket.from);
    return why ? { ok: false, code: PIPELINE_SCRIPTS_OFF, message: why.replace(/ Nothing was run\.$/, ' The script step was stopped.') } : null;
  }

  async function serve(ticket) {
    if (ticket.state !== 'waiting' || ticket.launching) return;
    const refused = ticketRefusal(ticket);
    if (refused) {
      endTicket(ticket, refused);
      return;
    }
    if (holdover.heldOver(ticket)) return;
    if (!ticket.placed) {
      if (!ticket.placing) placeTicketInputs(ticket);
      return;
    }
    for (const resource of ticket.needs) {
      const answer = resources.take({ stepId: ticket.lineId, resource });
      if (!answer.granted) {
        ticket.waitReason = resourceWaitText({ resource, position: answer.position });
        return;
      }
    }
    ticket.launching = true;
    ticket.waitReason = '';
    let started;
    try {
      started = await runScript({
        dataDir,
        runsRoot: peerRunsRoot(ticket.relayId),
        workspaceRoot: workspaceRoot(),
        runId: ticket.runId,
        stepId: ticket.stepId,
        command: ticket.command,
        cwd: ticket.cwd,
        inputs: ticket.inputs,
        ports: ticket.ports,
        timeoutMs: ticket.timeoutMs,
        relay: REMOTE_RELAY_LOCAL_ALIAS,
        // Its refusals go back to that relay: they name this relay, not a path here.
        asRelay: text(selfName()),
        runRelay: ticket.runRelay,
        envSource,
        secrets: logSecrets,
        onOutput: (bytes) => { ticket.logBytes += Number(bytes) || 0; },
        // Its restart record (pid, no start time yet) before the runner awaits the job assign:
        // a relay that dies then holds the pid over at boot instead of running a second copy.
        onSpawn: (pid) => { holdover.record(ticket, { pid }); },
      });
    } catch (error) {
      started = { ok: false, code: 'script_start', message: String(error?.message || error) };
    }
    ticket.launching = false;
    if (ticket.state !== 'waiting') {
      if (started.ok) started.kill('cancelled');
      return;
    }
    if (!started.ok) {
      endTicket(ticket, ticket.stopAsked ? ticket.stopResult : started);
      return;
    }
    ticket.state = 'running';
    ticket.handle = started;
    // Its real, confined cwd: the files it writes there are read by that relay's run (ticketCwds).
    ticket.realCwd = started.cwd || '';
    holdover.record(ticket, started);
    // A ticket stopped for a reason (the pairing no longer lets it, nobody asks) ends with that reason.
    const ended = (result) => endTicket(ticket, !result?.ok && ticket.stopResult ? ticket.stopResult : result);
    started.done.then(ended, (error) => ended({ ok: false, code: 'script_exit', message: String(error?.message || error) }));
    // Stopped while it launched: ended now, its slot freed only once the process has exited.
    if (ticket.stopAsked) started.kill('cancelled');
  }

  /**
   * A ticket's input files that lie elsewhere (the home relay, a third one)
   * are copied here before it queues for its resources; the script sees the
   * local paths. A refused file ends the ticket with the refusal's code.
   */
  function placeTicketInputs(ticket) {
    ticket.placing = true;
    ticket.waitReason = 'copying its input files';
    Promise.resolve()
      .then(() => placeInputs({ runId: ticket.runId, stepId: ticket.stepId, inputs: ticket.inputs, home: ticket.relayId, ports: ticket.inputPorts }))
      .catch((error) => ({ ok: false, code: 'input_file', message: String(error?.message || error) }))
      .then((placed) => {
        ticket.placing = false;
        if (ticket.state !== 'waiting') return;
        ticket.waitReason = '';
        if (!placed?.ok) return endTicket(ticket, { ok: false, code: placed?.code || 'input_file', message: placed?.message || 'an input file could not be copied here' });
        ticket.inputs = placed.inputs;
        ticket.placed = true;
        return serve(ticket);
      })
      .catch((error) => warn(`a script ticket was not served: ${error?.message || error}`));
  }

  /** The line moved (a slot freed): waiting tickets try again, in order. */
  function serveTickets() {
    for (const ticket of tickets.values()) {
      if (ticket.state === 'waiting') serve(ticket).catch((error) => warn(`a script ticket was not served: ${error?.message || error}`));
    }
  }

  /**
   * Open tickets checked again: one the pairing no longer lets run (removed,
   * re-keyed, "run pipeline scripts" off, permission below "full") is stopped
   * with PIPELINE_SCRIPTS_OFF; one its home relay has not asked about for
   * ticketIdleMs is cancelled.
   */
  function sweepTickets() {
    const at = now();
    for (const ticket of tickets.values()) {
      if (ticket.endedAt) continue;
      const refused = ticketRefusal(ticket);
      if (refused) stopTicket(ticket, refused);
      else if (at - ticket.polledAt >= limits.ticketIdleMs) {
        stopTicket(ticket, { ok: false, code: 'cancelled', message: `relay "${ticket.from}" has not asked about this script step for ${Math.round(limits.ticketIdleMs / 60_000)} minutes; it was cancelled` });
      }
    }
  }

  function prune() {
    sweepTickets();
    const before = now() - limits.endedKeepMs;
    for (const [id, ticket] of tickets) if (ticket.endedAt && ticket.endedAt < before) tickets.delete(id);
  }

  // The sweep runs on a timer while a ticket is open (and on every call of the peer route).
  let sweepTimer = null;
  function armSweep() {
    if (sweepTimer) return;
    sweepTimer = timers.setTimeout(() => {
      sweepTimer = null;
      try {
        prune();
      } catch (error) {
        warn(`the script tickets were not checked: ${error?.message || error}`);
      }
      if ([...tickets.values()].some((ticket) => !ticket.endedAt)) armSweep();
    }, limits.ticketSweepMs);
    sweepTimer?.unref?.();
  }

  async function ticketStart(pairing, from, body, principal) {
    const id = ticketIdOf(pairing.relayId, body.stepId);
    const attempt = Number.isSafeInteger(body.attempt) && body.attempt > 0 ? body.attempt : 1;
    const old = tickets.get(id);
    if (old && old.runId === body.runId && old.attempt === attempt) return statusOf(old);
    if (old) {
      stopTicket(old);
      tickets.delete(id);
    }
    const open = [...tickets.values()].filter((ticket) => ticket.relayId === pairing.relayId && !ticket.endedAt).length;
    if (open >= limits.ticketsPerRelay) return null;
    const timeoutMs = Number(body.timeoutMs);
    const ticket = {
      id,
      // In the GPU line per run and attempt: an old attempt's end, or another run's, never frees a newer one's slot.
      lineId: `${PIPELINE_PEER_TICKET_PREFIX}${pairing.relayId}:${body.runId}:${body.stepId}:${attempt}`,
      relayId: pairing.relayId,
      // The pairing it came with, asked again before it starts and while it runs.
      principal: { kind: 'peer', entryId: text(principal?.entryId), epoch: Number(principal?.epoch) || 0, relayId: text(principal?.relayId) },
      from,
      runId: body.runId,
      stepId: body.stepId,
      attempt,
      polledAt: now(),
      stopResult: null,
      state: 'waiting',
      waitReason: '',
      command: body.command,
      cwd: typeof body.cwd === 'string' ? body.cwd : '',
      // OAR_RELAY: the home relay's own name; from an older one, the name its pairing has here.
      runRelay: text(body.runRelay).slice(0, 200) || text(from),
      inputs: isMap(body.inputs) ? body.inputs : {},
      placed: typeof placeInputs !== 'function',
      placing: false,
      ports: Array.isArray(body.ports) ? body.ports.filter(isMap) : [],
      // The home's file ports (read by readInputPorts): its files placed here are checked against them.
      inputPorts: Array.isArray(body.inputPorts) ? body.inputPorts : [],
      // No timeout, or a longer one, is the longest a script may run here.
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, limits.timeoutMaxMs) : limits.timeoutMaxMs,
      needs: segmentNeeds({ needs: body.needs }),
      handle: null,
      result: null,
      endedAt: 0,
      launching: false,
      stopAsked: false,
      logBytes: 0,
    };
    tickets.set(id, ticket);
    armSweep();
    const command = checkCommand(ticket.command);
    if (!command.ok) endTicket(ticket, command);
    else await serve(ticket);
    return statusOf(ticket);
  }

  /**
   * A paired relay's script step (POST /api/remote-pipeline-script/call
   * `{ op, runId, stepId, attempt, ... }`). Resolves { status, body }; never throws.
   */
  async function peer({ req, inbound = null } = {}) {
    const principal = principalOf(req);
    const pairing = currentPeerPairing(registry, principal);
    if (!pairing) {
      return refusal(403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired, 'This route takes calls only with the key of a current pairing with this relay. Nothing was done.');
    }
    if (!remoteRelayInboundEnabled(inbound)) return reply(403, { ok: false, ...REMOTE_INBOUND_DISABLED_RESPONSE });
    const from = text(pairing.entry?.name) || pairing.relayId;
    // "run pipeline scripts" for that relay, and this relay's own permission for it is "full".
    const refused = scriptsRefusal(pairing, from);
    if (refused) return refusal(403, PIPELINE_SCRIPTS_OFF, refused);
    const body = isMap(req?.body) ? req.body : {};
    const op = text(body.op);
    // A remote pipeline call (pipeline-remote-calls.mjs) takes this way with its own ops.
    const callOp = Array.isArray(callOps?.ops) && callOps.ops.includes(op);
    if (!PIPELINE_SCRIPT_OPS.includes(op) && !callOp) {
      return refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `op must be one of ${[...PIPELINE_SCRIPT_OPS, ...(callOps?.ops || [])].join(', ')}`);
    }
    if (!validScriptId(body.runId) || !validScriptId(body.stepId)) {
      return refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, 'runId and stepId must be plain ids (letters, digits, _ and -)');
    }
    try {
      if (callOp) return await callOps.peer({ pairing, from, op, body });
      const id = ticketIdOf(pairing.relayId, body.stepId);
      const mine = (ticket) => (ticket && ticket.runId === body.runId && (body.attempt === undefined || ticket.attempt === body.attempt) ? ticket : null);
      // Any call about a ticket is its home relay still asking.
      const asked = mine(tickets.get(id));
      if (asked) asked.polledAt = now();
      prune();
      if (op === 'start') {
        // The home's file ports are wire input: a malformed field is refused, never read as fewer limits.
        const inputPorts = readInputPorts(body.inputPorts);
        if (!inputPorts.ok) return refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, inputPorts.message);
        const status = await ticketStart(pairing, from, { ...body, inputPorts: inputPorts.ports }, principal);
        if (!status) return refusal(429, REMOTE_RELAY_ERROR_CODES.rateLimited, `Relay "${from}" already has ${limits.ticketsPerRelay} script steps open here.`);
        return reply(200, status);
      }
      if (op === 'status') {
        const ticket = mine(tickets.get(id));
        if (ticket?.state === 'waiting') await serve(ticket);
        return reply(200, statusOf(ticket));
      }
      if (op === 'cancel') {
        const ticket = mine(tickets.get(id));
        if (ticket) stopTicket(ticket);
        return reply(200, statusOf(ticket));
      }
      const file = scriptPaths(dataDir, body.runId, body.stepId, peerRunsRoot(pairing.relayId)).log;
      const read = await readLogRange(file, { start: Math.max(0, Number(body.start) || 0), maxBytes: Math.min(Math.max(1, Number(body.maxBytes) || limits.logChunkBytes), limits.logChunkBytes) });
      return reply(200, read?.ok ? { ok: true, offset: read.offset, endOffset: read.endOffset, size: read.size, text: read.text } : { ok: true, missing: true });
    } catch (error) {
      warn(`a script call from relay "${from}" failed: ${error?.message || error}`);
      return refusal(500, REMOTE_RELAY_ERROR_CODES.internal, 'The script call failed on this relay; see its server log.');
    }
  }

  /**
   * A script step's log for the run view: { ok, offset, endOffset, size, text }
   * from this relay's file, or from the relay that runs it.
   */
  async function readLog({ runId, stepId, start = 0, maxBytes = limits.logChunkBytes } = {}) {
    if (!validScriptId(runId) || !validScriptId(stepId)) return { ok: false, code: 'script_ids' };
    const step = repo.stepById(stepId);
    if (!step || step.run_id !== runId) return { ok: false, code: 'not_found' };
    const size = Math.min(Math.max(1, Number(maxBytes) || limits.logChunkBytes), limits.logChunkBytes);
    const state = parseJson(step.handler_json, {}) || {};
    if (state.where === 'there' && text(state.relay)) {
      const where = resolveRelay(state.relay);
      if (!where.relay) return { ok: false, code: 'script_relay' };
      try {
        return await callPeer(where.relay, { op: 'log', runId, stepId, start, maxBytes: size });
      } catch (error) {
        return { ok: false, code: 'script_relay', error: peerFailure(state.relay, error).message };
      }
    }
    const read = await readLogRange(scriptPaths(dataDir, runId, stepId).log, { start: Math.max(0, Number(start) || 0), maxBytes: size });
    return read?.ok ? { ok: true, offset: read.offset, endOffset: read.endOffset, size: read.size, text: read.text } : { ok: true, missing: true };
  }

  /**
   * The end of a script step's log for read_run's full view, without a call
   * to another relay: `{ where }` (the relay's name) for a step a paired relay
   * runs; `{ tail: { text, size, truncated } }` for one run here, the last
   * lines within logTailBytes, cleaned and credentials scrubbed (readTail),
   * without colours and with the provider keys (logSecrets) replaced; null
   * for any other step, a log that is not there or keys that cannot be read.
   */
  async function logTail({ runId, stepId } = {}) {
    if (!validScriptId(runId) || !validScriptId(stepId)) return null;
    const step = repo.stepById(stepId);
    if (!step || step.run_id !== runId) return null;
    const state = parseJson(step.handler_json, {}) || {};
    if (state.where === 'there') return text(state.relay) ? { where: text(state.relay) } : null;
    if (state.where !== 'here') return null;
    const read = await readLogTail(scriptPaths(dataDir, runId, stepId).log, { lines: limits.logTailLines, maxBytes: limits.logTailBytes });
    if (!read?.ok) return null;
    let secrets;
    try {
      secrets = logSecrets();
    } catch {
      return null;
    }
    return { tail: { text: redactSecretsInText(stripSgr(read.text), secrets), size: read.size, truncated: read.startOffset > 0 } };
  }

  function close() {
    if (sweepTimer) timers.clearTimeout(sweepTimer);
    sweepTimer = null;
    for (const handle of polls.values()) timers.clearTimeout(handle);
    polls.clear();
    orphans.clear();
    for (const stepId of [...running.keys()]) stopHere(stepId);
    for (const ticket of tickets.values()) stopTicket(ticket);
    holdover.close();
    if (!laterCancels) cancelsLater.close();
  }

  // The scripts a paired relay (by id) ran here for its run and may still read back: its pairing lets it now.
  const ticketsOf = (caller, runId) => {
    const who = text(caller);
    if (!who || !text(runId)) return [];
    return [...tickets.values()].filter((ticket) => ticket.runId === runId && ticket.realCwd && ticket.relayId === who && !ticketRefusal(ticket));
  };
  const realRoot = () => {
    const { root, problem } = pipelineRootOf(workspaceRoot());
    try { return root && !problem ? pipelineRealPath(root, fs) : ''; } catch { return ''; }
  };
  // Their own working directories; one that is the pipeline root itself (no cwd of its own) is none.
  const ticketCwds = ({ caller, runId } = {}) => {
    const root = realRoot();
    // A pipeline folder that cannot be used (or read) now leaves nothing to read: never the root itself as a cwd.
    if (!root && pipelineRootOf(workspaceRoot()).kind === 'pipeline') return [];
    return [...new Set(ticketsOf(caller, runId).filter((ticket) => ticket.realCwd !== root).map((ticket) => ticket.realCwd))];
  };
  // The files a script with no working directory of its own named in its result, inside the pipeline root: these alone by path.
  const ticketFiles = ({ caller, runId } = {}) => {
    const root = realRoot();
    if (!root) return [];
    const refs = ticketsOf(caller, runId).filter((ticket) => ticket.realCwd === root && ticket.state === 'succeeded')
      .flatMap((ticket) => Object.values(ticket.result?.outputs || {}).flat());
    return [...new Set(refs.filter((ref) => ref?.files === undefined).map((ref) => text(ref?.path)).filter((at) => at.startsWith(root + path.sep)))];
  };
  return { handler, hooks, needsOf, peer, serveTickets, readLog, logTail, close, ticketCwds, ticketFiles, restoreTickets: () => holdover.restore(), tickets: () => [...tickets.values()].map((ticket) => ({ id: ticket.id, from: ticket.from, state: ticket.state, waitReason: ticket.waitReason })) };
}
