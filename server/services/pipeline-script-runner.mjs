'use strict';

/**
 * Runs one script step's command on this relay: an argv list
 * started without a shell, in a working directory inside the relay's
 * pipeline folder (its workspace root when none is set), with the step's
 * environment, its output captured to the run log and its result read from
 * a file.
 *
 * - ids: the run and step ids build file names, so they must be plain
 *   (`[A-Za-z0-9_-]`, at most 80); anything else is refused before a path
 *   is made from it.
 * - cwd: the segment's cwd (relative to that root, or absolute),
 *   resolved through symlinks and junctions, must stay inside the root's own
 *   real path; otherwise `cwd_refused`.
 * - files: `<data>/pipelines/runs/<run>/` holds `<step>.log` (stdout and
 *   stderr as they come), `<step>.inputs.json` (the resolved inputs,
 *   OAR_STEP_INPUTS) and `<step>.outputs.json` (where the script writes its
 *   result, OAR_STEP_OUTPUTS; an old one is removed before the start); a
 *   step that runs a stored script also `<step>.scripts/`, the scripts its
 *   run keeps, written fresh for each attempt (pipeline-script-files.mjs).
 * - env: only the names in ENV_ALLOWED (and the CUDA_ / NVIDIA_ ones) pass
 *   from the relay's environment, so the relay's tokens, peer keys and
 *   provider keys never reach a script; then OAR_RUN_ID, OAR_STEP_ID,
 *   OAR_STEP_INPUTS, OAR_STEP_OUTPUTS, OAR_RUN_DIR and OAR_RELAY (the run's
 *   own relay name; for a paired relay's ticket, that relay's).
 * - end: exit 0 and a valid result is success. A non-zero exit
 *   (`script_exit`), a missing or unreadable result (`script_result`), a
 *   result path outside the cwd or the run directory (`script_result`), a
 *   start failure (`script_start`) and the timeout (`timeout`, the whole
 *   process tree killed) are failed attempts. A `script_exit` or `timeout`
 *   message ends with the last of the script's stderr (stderrTail: at most
 *   20 lines and 2000 characters, secrets replaced, control characters
 *   out); stdout never goes there, and the log stays whole. A failed script may
 *   leave `{ "findings": [text, ...] }` in OAR_STEP_OUTPUTS: the step error
 *   carries them (failureFindings), so a send-back passes its reasons on.
 * - processes: what a script starts ends with its step, a process whose
 *   parent has exited included: on POSIX its process group, on Windows its
 *   job object (pipeline-script-job.mjs), which also ends with this relay.
 * - result: a JSON object keyed by output port names. A file, image, model3d,
 *   audio or video port's value is a path (or `{ path, mime, width, height,
 *   seconds }`), a folder port's a path; each becomes a ref `{ relay, path,
 *   bytes, sha256, ... }` (folder: `{ relay, path, files }`) with the real
 *   path, which must be inside the cwd or the run directory.
 */

import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { StringDecoder } from 'node:string_decoder';

import { FILE_PORT_TYPES, listItemPort } from '../../shared/pipeline-ports.mjs';
import { stripSgr } from '../../shared/task-output-text.mjs';
import { restoreSqliteTempEnv } from './database-file.mjs';
import { PIPELINE_FILE_REFUSALS, inspectFile } from './pipeline-files.mjs';
import { pipelineRealPathAsync, pipelineRootLabel, pipelineRootOf } from './pipeline-root.mjs';
import { scriptsDirOf, writeScriptFiles } from './pipeline-script-files.mjs';
import { startScriptJob } from './pipeline-script-job.mjs';
import { readEnvProviderKeys, redactSecretsInText } from './worker-secret-redaction.mjs';

export const SCRIPT_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
export const SCRIPT_RESULT_MAX_BYTES = 64 * 1024;
export const SCRIPT_ARG_MAX_CHARS = 32 * 1024;
export const SCRIPT_ARGS_MAX = 200;
// The end of a failed script's stderr its step error carries: at most this
// many lines and characters, and the whole message within the step error's
// own bound (the engine keeps 2000 characters of it).
export const STDERR_TAIL_MAX_LINES = 20;
export const STDERR_TAIL_MAX_CHARS = 2000;
export const SCRIPT_ERROR_MESSAGE_MAX = 2000;
export const SCRIPT_FINDINGS_MAX = 50;
export const SCRIPT_FINDING_MAX_CHARS = 500;
export const STDERR_TAIL_LABEL = '; its stderr ended with:\n';
// What is held of stderr while the script runs: a fixed bound above the
// tail's, so a secret cut at the tail's start is still whole in what is held.
const STDERR_HELD_MAX_CHARS = 4 * STDERR_TAIL_MAX_CHARS;
// The control characters a stderr tail loses: C0 (ESC and CR too) but tab and newline, DEL, C1.
const STDERR_CONTROL_PATTERN = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// What a script inherits from the relay's environment: what a program needs
// to find itself, its temp and home folders, the locale and the GPU. Nothing
// else, so no token or key of the relay reaches it.
export const ENV_ALLOWED = Object.freeze([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'OS',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER',
  'USER', 'USERNAME', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'TZ',
  'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'DISPLAY',
]);
export const ENV_ALLOWED_PREFIXES = Object.freeze(['CUDA_', 'NVIDIA_']);

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const failure = (code, message) => ({ ok: false, code, message: String(message).slice(0, 2000) });

export const validScriptId = (value) => typeof value === 'string' && SCRIPT_ID_PATTERN.test(value);

/**
 * The environment a script gets: the allowed names of `source` plus `extra`.
 * The temp folder the relay points into its data folder for SQLite
 * (pointSqliteTempDir) is not the script's: it gets the one from before.
 */
export function scriptEnv(source = process.env, extra = {}) {
  const allowed = new Set(ENV_ALLOWED);
  const env = {};
  for (const [name, value] of Object.entries(restoreSqliteTempEnv({ ...source }, { env: source }))) {
    if (typeof value !== 'string') continue;
    const upper = name.toUpperCase();
    if (allowed.has(upper) || ENV_ALLOWED_PREFIXES.some((prefix) => upper.startsWith(prefix))) env[name] = value;
  }
  return { ...env, ...extra };
}

/** `dir` is `root` or below it (both real paths); a child named `..foo` is inside. */
export function isInside(root, dir, pathImpl = path) {
  const rel = pathImpl.relative(root, dir);
  return rel === '' || (!!rel && rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel));
}

/**
 * The real working directory for `cwd` under `root`: { ok, dir } or a
 * `cwd_refused` failure. `root` is the pipeline root (pipeline-root.mjs): the
 * pipeline folder when one is set, else the workspace root (a bare path is
 * the workspace root). A relative cwd is read from the root; links are
 * followed before the check, so a link out of the root is refused. A set
 * pipeline folder that is gone refuses; there is no fallback to the
 * workspace root.
 */
export async function confineCwd(root, cwd, { fsImpl = fs, pathImpl = path, asRelay = null } = {}) {
  const { root: base, kind, problem } = pipelineRootOf(root);
  if (!base) return failure('cwd_refused', 'this relay has no workspace root, so it runs no scripts');
  // `asRelay` (this relay's name): the step runs for a paired relay, so its texts
  // name this relay and never a path here; this relay's own steps show the folder.
  const paired = typeof asRelay === 'string';
  const where = pipelineRootLabel(kind, paired ? asRelay : null);
  const shown = paired ? where : `${where} ${base}`;
  // A folder that breaks the path rules (resolve()'s problem) runs no step, with no fallback.
  if (problem) return failure('cwd_refused', `${shown} cannot be used: ${problem}`);
  const gone = `${shown} does not exist or cannot be read`;
  if (kind === 'pipeline' && !pathImpl.isAbsolute(base)) return failure('cwd_refused', `${shown} is not an absolute path`);
  let realRoot;
  try {
    realRoot = await pipelineRealPathAsync(base, fsImpl);
    if (kind === 'pipeline' && !(await fsImpl.promises.stat(realRoot)).isDirectory()) return failure('cwd_refused', gone);
  } catch {
    return failure('cwd_refused', kind === 'pipeline' ? gone : (paired ? `${where} cannot be read` : 'the workspace root of this relay cannot be read'));
  }
  const wanted = text(cwd);
  const target = !wanted ? realRoot : pathImpl.resolve(realRoot, wanted);
  let real;
  try {
    real = await pipelineRealPathAsync(target, fsImpl);
  } catch {
    return failure('cwd_refused', `the working directory ${wanted || '.'} does not exist on this relay`);
  }
  if (!isInside(realRoot, real, pathImpl)) return failure('cwd_refused', `the working directory ${wanted} is outside ${where}`);
  try {
    if (!(await fsImpl.promises.stat(real)).isDirectory()) return failure('cwd_refused', `the working directory ${wanted} is not a folder`);
  } catch {
    return failure('cwd_refused', `the working directory ${wanted} cannot be read`);
  }
  return { ok: true, dir: real, root: realRoot };
}

/** A command as the segment gives it, filled: a list of 1..200 texts. */
export function checkCommand(command) {
  if (!Array.isArray(command) || !command.length) return failure('script_command', 'command must be a list of texts with the program first');
  if (command.length > SCRIPT_ARGS_MAX) return failure('script_command', `command has more than ${SCRIPT_ARGS_MAX} entries`);
  if (command.some((entry) => typeof entry !== 'string' || entry.length > SCRIPT_ARG_MAX_CHARS || entry.includes('\0'))) {
    return failure('script_command', 'every command entry must be text without NUL, at most 32 KB');
  }
  if (!command[0].trim()) return failure('script_command', 'the program (the first command entry) is empty');
  return { ok: true };
}

/** `runsRoot`: where run folders go (default <data>/pipelines/runs; a paired relay's own folder for its tickets). */
export function scriptPaths(dataDir, runId, stepId, runsRoot = '') {
  const runDir = path.join(text(runsRoot) || path.join(dataDir, 'pipelines', 'runs'), runId);
  return {
    runDir,
    log: path.join(runDir, `${stepId}.log`),
    inputs: path.join(runDir, `${stepId}.inputs.json`),
    outputs: path.join(runDir, `${stepId}.outputs.json`),
    scripts: scriptsDirOf(runDir, stepId),
  };
}

/** Ends the process and every process it started. */
export function killTree(child, { platform = process.platform, spawnImpl = nodeSpawn } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (platform === 'win32' && pid) {
    try {
      const killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on?.('error', () => {
        try { child.kill('SIGKILL'); } catch {}
      });
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
    return;
  }
  try {
    if (pid) process.kill(-pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

/** Linux /proc/<pid>/stat → its start time in clock ticks since boot (field 22), or null. */
export function statStartTicks(stat) {
  const close = typeof stat === 'string' ? stat.lastIndexOf(')') : -1;
  if (close === -1) return null;
  // After the name: field 3 (state) is index 0, so field 22 is index 19.
  const ticks = stat.slice(close + 2).split(' ')[19];
  return /^\d+$/.test(ticks || '') ? ticks : null;
}

/**
 * Who a script's process is across a restart of this relay: its pid and the
 * time it started (Linux: the boot id and the start tick; Windows: the
 * creation time; other systems: ps's start time). A relay that restarts ends
 * a process tree it started only when both still match, and
 * only by that pid: the group on POSIX, taskkill /T /F on Windows.
 * startedAt answers null when it cannot tell; alive answers false only for a
 * pid (and, on POSIX, a process group) that is gone.
 */
export function createProcessProbe({
  platform = process.platform,
  execFileImpl = nodeExecFile,
  spawnImpl = nodeSpawn,
  readFileImpl = (file) => fs.promises.readFile(file, 'utf8'),
  killImpl = (pid, signal) => process.kill(pid, signal),
} = {}) {
  const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0;
  const output = (file, args) => new Promise((resolve) => {
    try {
      execFileImpl(file, args, { windowsHide: true, timeout: 15_000 }, (error, stdout) => resolve(error ? '' : String(stdout || '').trim()));
    } catch {
      resolve('');
    }
  });
  const exists = (target) => {
    try {
      killImpl(target, 0);
      return true;
    } catch (error) {
      return error?.code === 'EPERM';
    }
  };
  return {
    alive(pid) {
      if (!validPid(pid)) return false;
      return exists(pid) || (platform !== 'win32' && exists(-pid));
    },
    async startedAt(pid) {
      if (!validPid(pid)) return null;
      try {
        if (platform === 'linux') {
          const ticks = statStartTicks(await readFileImpl(`/proc/${pid}/stat`));
          const boot = text(await readFileImpl('/proc/sys/kernel/random/boot_id'));
          return ticks && boot ? `linux:${boot}:${ticks}` : null;
        }
        if (platform === 'win32') {
          const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') }`;
          const at = await output('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
          return at ? `win32:${at}` : null;
        }
        const at = await output('ps', ['-o', 'lstart=', '-p', String(pid)]);
        return at ? `ps:${at.replace(/\s+/g, ' ')}` : null;
      } catch {
        return null;
      }
    },
    /** Ends the tree of `pid`; resolves when the kill was sent (true) or could not be (false). */
    async killTree(pid) {
      if (!validPid(pid)) return false;
      if (platform === 'win32') {
        return new Promise((resolve) => {
          try {
            const killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => resolve(false));
            killer.on('exit', (code) => resolve(code === 0));
          } catch {
            resolve(false);
          }
        });
      }
      try {
        killImpl(-pid, 'SIGKILL');
        return true;
      } catch {
        try {
          killImpl(pid, 'SIGKILL');
          return true;
        } catch {
          return false;
        }
      }
    },
  };
}

async function sha256Of(file) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    fs.createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('end', resolve).on('error', reject);
  });
  return hash.digest('hex');
}

/** A result's path → its real path inside one of `roots`, or a problem text. */
async function placedPath(value, cwd, roots) {
  const given = text(value);
  if (!given) return { problem: 'has no path' };
  let real;
  try {
    real = await fs.promises.realpath(path.resolve(cwd, given));
  } catch {
    return { problem: `names ${given}, which does not exist` };
  }
  if (!roots.some((root) => isInside(root, real))) return { problem: `names ${given}, which is outside the working directory and the run directory` };
  return { real };
}

async function fileRef(type, value, { cwd, roots, relay }) {
  const given = isMap(value) ? value : { path: value };
  const { real, problem } = await placedPath(given.path, cwd, roots);
  if (problem) return { problem };
  const stat = await fs.promises.stat(real);
  if (type === 'folder') {
    if (!stat.isDirectory()) return { problem: `names ${given.path}, which is not a folder` };
    const entries = await fs.promises.readdir(real, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile());
    const extensions = [...new Set(files.map((entry) => path.extname(entry.name).slice(1).toLowerCase()).filter(Boolean))];
    return { ref: { relay, path: real, files: files.length, ...(extensions.length ? { extensions } : {}) } };
  }
  if (!stat.isFile()) return { problem: `names ${given.path}, which is not a file` };
  // Type, dimensions and length as the file registry measures them, never the result's claims or the name;
  // a length the relay could not measure stays the claim.
  const seen = inspectFile(real, { roots });
  if (!seen.ok) return { problem: `names ${given.path}, which ${PIPELINE_FILE_REFUSALS[seen.code]}` };
  const ref = { relay, path: real, bytes: stat.size, sha256: await sha256Of(real) };
  for (const field of ['mime', 'width', 'height', 'seconds']) if (seen[field] !== null && seen[field] !== undefined) ref[field] = seen[field];
  if (ref.seconds === undefined && Number.isFinite(given.seconds)) ref.seconds = given.seconds;
  return { ref };
}

/** The result's file and folder ports turned into refs; [problems] when one is off. */
export async function placeResultFiles(outputs, ports, { cwd, runDir, relay }) {
  const roots = [];
  for (const dir of [cwd, runDir]) {
    try { roots.push(await fs.promises.realpath(dir)); } catch {}
  }
  const placed = { ...outputs };
  const problems = [];
  const fileType = (type) => FILE_PORT_TYPES.includes(type) || type === 'folder';
  for (const port of Array.isArray(ports) ? ports : []) {
    const name = port?.name;
    if (!name || !Object.hasOwn(outputs, name) || outputs[name] === null) continue;
    const value = outputs[name];
    if (fileType(port.type)) {
      const { ref, problem } = await fileRef(port.type, value, { cwd, roots, relay });
      if (problem) problems.push(`${name} ${problem}`);
      else placed[name] = ref;
    } else if (port.type === 'list' && fileType(listItemPort(port)?.type) && Array.isArray(value)) {
      // The item type as the ports read it: `items: image` or `items: { type: image }`.
      const itemType = listItemPort(port).type;
      const list = [];
      for (const [index, item] of value.entries()) {
        const { ref, problem } = await fileRef(itemType, item, { cwd, roots, relay });
        if (problem) problems.push(`${name}[${index}] ${problem}`);
        else list.push(ref);
      }
      placed[name] = list;
    }
  }
  return problems.length ? { ok: false, problems } : { ok: true, outputs: placed };
}

async function readResult(file) {
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    return failure('script_result', 'the script exited 0 but wrote no result to OAR_STEP_OUTPUTS');
  }
  if (stat.size > SCRIPT_RESULT_MAX_BYTES) return failure('script_result', `the result in OAR_STEP_OUTPUTS is above ${SCRIPT_RESULT_MAX_BYTES / 1024} KB`);
  let parsed;
  try {
    parsed = JSON.parse((await fs.promises.readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch (error) {
    return failure('script_result', `the result in OAR_STEP_OUTPUTS is not valid JSON: ${error?.message || error}`);
  }
  if (!isMap(parsed)) return failure('script_result', 'the result in OAR_STEP_OUTPUTS must be a JSON object keyed by output port names');
  return { ok: true, outputs: parsed };
}

/**
 * The findings a script that exited non-zero left in OAR_STEP_OUTPUTS
 * (`findings`: texts), within the result's size cap: at most
 * SCRIPT_FINDINGS_MAX of SCRIPT_FINDING_MAX_CHARS each, on one line, secrets
 * replaced and control characters out as in the stderr tail; [] for none.
 */
export async function failureFindings(file, secrets = []) {
  const result = await readResult(file);
  const list = result.ok && Array.isArray(result.outputs.findings) ? result.outputs.findings : [];
  return list.filter((entry) => typeof entry === 'string').slice(0, SCRIPT_FINDINGS_MAX)
    .map((entry) => redactSecretsInText(stripSgr(redactSecretsInText(entry, secrets)).replace(STDERR_CONTROL_PATTERN, ''), secrets).replace(/\s+/g, ' ').trim().slice(0, SCRIPT_FINDING_MAX_CHARS))
    .filter(Boolean);
}

/**
 * The last of a script's stderr as it comes, held within a fixed bound.
 * `text(secrets)` is its end for the step error: every secret replaced
 * (redactSecretsInText), escape codes and control characters other than
 * newline and tab taken out, at most STDERR_TAIL_MAX_LINES lines and
 * STDERR_TAIL_MAX_CHARS characters; '' when nothing but blanks is left.
 */
export function stderrTail() {
  const decoder = new StringDecoder('utf8');
  let held = '';
  const keep = (piece) => {
    held += piece;
    if (held.length > STDERR_HELD_MAX_CHARS) held = held.slice(-STDERR_HELD_MAX_CHARS);
  };
  return {
    add(chunk) {
      keep(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    },
    text(secrets = []) {
      keep(decoder.end());
      // Secrets out of the text as it came (a secret escape codes cut in two included),
      // then colour codes and each other control character out one by one (no printable
      // character with them), then secrets out once more: what is kept is what was
      // searched, so a secret a control character cut, joined again here, goes too.
      const shown = stripSgr(redactSecretsInText(held, secrets)).replace(STDERR_CONTROL_PATTERN, '');
      const clean = redactSecretsInText(shown, secrets);
      const lines = clean.split('\n').map((line) => line.trimEnd());
      while (lines.length && !lines.at(-1)) lines.pop();
      const tail = lines.slice(-STDERR_TAIL_MAX_LINES).join('\n');
      return tail.trim() ? tail.slice(-STDERR_TAIL_MAX_CHARS) : '';
    },
  };
}

// `message` with the end of the script's stderr after a fixed label, within
// SCRIPT_ERROR_MESSAGE_MAX; `message` as it is when there is none.
function withStderr(message, tail) {
  if (!tail) return message;
  const room = SCRIPT_ERROR_MESSAGE_MAX - message.length - STDERR_TAIL_LABEL.length;
  return room > 0 ? `${message}${STDERR_TAIL_LABEL}${tail.slice(-room)}` : message;
}

/**
 * Starts a script. Resolves { ok: false, code, message } when it cannot start,
 * else { ok: true, pid, paths, done, kill(reason) } where `done` resolves the
 * end: { ok: true, outputs } or { ok: false, code, message }. `kill('cancelled')`
 * or the timeout end the process tree; `onOutput` hears each piece of output;
 * `onSpawn(pid)` hears the pid synchronously after the spawn, before the job assign.
 */
export async function startScript({
  dataDir,
  runsRoot = '',
  workspaceRoot,
  runId,
  stepId,
  command,
  cwd = '',
  inputs = {},
  // A stored script's step: the scripts the run keeps ([{ name, code }]), written to paths.scripts.
  scripts = null,
  // Windows: the command's line is built already (cmd, cmdCommand) and goes as it is.
  verbatim = false,
  ports = [],
  timeoutMs = 0,
  relay = 'this',
  // This relay's name when the step runs for a paired relay (a ticket): the cwd refusals name it, no path (confineCwd).
  asRelay = null,
  // OAR_RELAY: the name of the relay whose run this step is.
  runRelay = '',
  envSource = process.env,
  onOutput = null,
  // Called with the child's pid right after a successful spawn, before anything is awaited.
  onSpawn = null,
  // The secret values a failed script's stderr tail must not show (a list, or a function
  // read at the end); the provider keys in the script's environment are added.
  secrets = [],
  spawnImpl = nodeSpawn,
  platform = process.platform,
  // Windows: the job object the script's tree runs in (null: none).
  scriptJob = platform === 'win32' ? startScriptJob : null,
  timers = { setTimeout, clearTimeout },
} = {}) {
  if (!validScriptId(runId) || !validScriptId(stepId)) return failure('script_ids', 'the run and step ids must be plain ids (letters, digits, _ and -)');
  if (!text(dataDir)) return failure('script_start', 'this relay has no data folder for run logs');
  const commandCheck = checkCommand(command);
  if (!commandCheck.ok) return commandCheck;
  const place = await confineCwd(workspaceRoot, cwd, { asRelay });
  if (!place.ok) return place;
  const paths = scriptPaths(dataDir, runId, stepId, runsRoot);
  try {
    await fs.promises.mkdir(paths.runDir, { recursive: true });
    await fs.promises.rm(paths.outputs, { force: true });
    await fs.promises.writeFile(paths.inputs, JSON.stringify(inputs ?? {}, null, 2));
  } catch (error) {
    return failure('script_start', `the run directory could not be prepared: ${error?.message || error}`);
  }
  if (Array.isArray(scripts)) {
    try {
      await writeScriptFiles(paths.scripts, scripts, { platform });
    } catch (error) {
      return failure('script_start', `the scripts folder could not be written: ${error?.message || error}`);
    }
  }
  const log = fs.createWriteStream(paths.log, { flags: 'w' });
  log.write(`# ${JSON.stringify(command)} in ${place.dir}\n`);
  const env = scriptEnv(envSource, {
    OAR_RUN_ID: runId,
    OAR_STEP_ID: stepId,
    OAR_STEP_INPUTS: paths.inputs,
    OAR_STEP_OUTPUTS: paths.outputs,
    OAR_RUN_DIR: paths.runDir,
    OAR_RELAY: typeof runRelay === 'string' ? runRelay : '',
  });

  let job = scriptJob ? await scriptJob() : null;
  let child;
  try {
    child = spawnImpl(command[0], command.slice(1), {
      cwd: place.dir,
      env,
      shell: false,
      windowsHide: true,
      ...(verbatim && platform === 'win32' ? { windowsVerbatimArguments: true, argv0: `"${command[0]}"` } : {}),
      detached: platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    job?.end();
    log.end(`# could not start: ${error?.message || error}\n`);
    return failure('script_start', `the command could not start: ${error?.message || error}`);
  }
  // Before any await: the caller stores the pid now, so a relay that dies during
  // job.assign (Windows: the child is not in the job yet and survives) leaves a pid
  // that the next boot watches instead of starting a second copy.
  if (child.pid) {
    try { onSpawn?.(child.pid); } catch {}
  }
  if (job && !(child.pid && await job.assign(child.pid))) {
    job.end();
    job = null;
  }

  let stopped = null;
  let timer = null;
  const kill = (reason = 'cancelled') => {
    if (stopped) return;
    stopped = reason;
    job?.kill();
    killTree(child, { platform, spawnImpl });
  };
  // The step ended: what it left running ends too (the group; the job's last handle).
  const endLeftovers = () => {
    if (job) return job.end();
    if (platform === 'win32' || !child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  };
  if (Number(timeoutMs) > 0) {
    timer = timers.setTimeout(() => kill('timeout'), Number(timeoutMs));
    timer?.unref?.();
  }
  const heard = (chunk) => {
    log.write(chunk);
    try { onOutput?.(chunk.length); } catch {}
  };
  const errors = stderrTail();
  child.stdout?.on('data', heard);
  child.stderr?.on('data', heard);
  child.stderr?.on('data', (chunk) => errors.add(chunk));
  // A failure message with the stderr tail, scrubbed before it is kept; as it is when the secrets cannot be read.
  // The secrets to scrub, null when they cannot be read (then no stderr tail and no findings).
  const secretList = () => {
    let given;
    try {
      given = typeof secrets === 'function' ? secrets() : secrets;
    } catch {
      return null;
    }
    return [...(Array.isArray(given) ? given : []), ...readEnvProviderKeys(env)];
  };
  const withReason = (message, list = secretList()) => (list ? withStderr(message, errors.text(list)) : message);

  const done = new Promise((resolve) => {
    let startError = null;
    child.on('error', (error) => {
      startError = error;
    });
    child.on('close', (code, signal) => {
      if (timer) timers.clearTimeout(timer);
      endLeftovers();
      const tail = startError ? `# could not start: ${startError.message}\n` : `# exit ${code === null ? `signal ${signal}` : code}${stopped ? ` (${stopped})` : ''}\n`;
      log.end(tail, async () => {
        if (stopped === 'timeout') return resolve(failure('timeout', withReason(`the script ran past its ${Math.round(Number(timeoutMs) / 60_000) || 1} min timeout; its processes were ended`)));
        if (stopped) return resolve(failure('cancelled', 'the script was stopped'));
        if (startError) return resolve(failure('script_start', `the command could not start: ${startError.message}`));
        if (code !== 0) {
          const list = secretList();
          const findings = list ? await failureFindings(paths.outputs, list) : [];
          return resolve({ ...failure('script_exit', withReason(`the script exited with ${code === null ? `signal ${signal}` : `code ${code}`}`, list)), ...(findings.length ? { findings } : {}) });
        }
        const result = await readResult(paths.outputs);
        if (!result.ok) return resolve(result);
        try {
          const placed = await placeResultFiles(result.outputs, ports, { cwd: place.dir, runDir: paths.runDir, relay });
          if (!placed.ok) return resolve({ ...failure('script_result', placed.problems.join('; ')), findings: placed.problems });
          return resolve({ ok: true, outputs: placed.outputs });
        } catch (error) {
          return resolve(failure('script_result', `the result's files could not be read: ${error?.message || error}`));
        }
      });
    });
  });

  return { ok: true, pid: child.pid ?? null, paths, cwd: place.dir, done, kill };
}
