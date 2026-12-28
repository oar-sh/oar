// The parts of scripts/relay-smoke.mjs that decide, not drive: the result
// table and its exit code, the JSON summary, the redaction every printed or
// written line passes through, and the guard that refuses a scratch relay
// whose folders are not its own.
//
// Nothing here starts a process or reads a key; the unit tests
// (relay-smoke-lib.test.mjs) hold each rule.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { redactRelayLog } from '../tests/relay-server-harness.mjs';
import { resolveOarRoot } from '../server/services/oar-state-root.mjs';
import { getLegacyManagedConfigDir } from '../server/services/oar-state-layout.mjs';
import { DB_FILE_NAMES, databaseFiles } from '../server/services/database-file.mjs';

export const PASS = 'PASS';
export const FAIL = 'FAIL';
export const SKIP = 'SKIP';
const STATUSES = new Set([PASS, FAIL, SKIP]);

export const SUMMARY_SCHEMA = 'oar-relay-smoke/1';

// Key-shaped text, whatever provider it belongs to: Anthropic, OpenAI and
// DeepSeek `sk-…`, Google `AIza…`, xAI `xai-…`, GitHub tokens, OAR's own
// `oar?1_…` credentials, Bearer values, and any other long run of key
// characters (40 or more, mixed letters and digits) that no word has.
const KEY_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bxai-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
];
const LONG_TOKEN = /[A-Za-z0-9_+/=-]{40,}/g;
const looksRandom = (text) => /[A-Za-z]/.test(text) && /[0-9]/.test(text) && !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(text);

export const REDACTED = '[redacted]';

/**
 * `text` with every secret in `secrets` and every key-shaped run replaced.
 * Commit ids (40 or 64 hex digits) stay: the report names the commit tested.
 */
export function redact(text, secrets = []) {
  let out = redactRelayLog(String(text ?? ''), secrets.filter((value) => typeof value === 'string' && value.length >= 8));
  for (const shape of KEY_SHAPES) out = out.replace(shape, REDACTED);
  out = out.replace(LONG_TOKEN, (match) => {
    // A path keeps its folders: only a segment long and random enough for a key goes.
    if (match.includes('/')) return match.split('/').map((part) => (part.length >= 32 && looksRandom(part) ? REDACTED : part)).join('/');
    return looksRandom(match) ? REDACTED : match;
  });
  return out;
}

/** Every string in a JSON-able value, redacted (keys too). */
export function redactDeep(value, secrets = []) {
  if (typeof value === 'string') return redact(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key, secrets), redactDeep(item, secrets)]));
  }
  return value;
}

/**
 * The result table. `add(provider, check, status, reason, extra)`; provider
 * is `relay` for the checks that belong to no provider.
 */
export function createResults({ secrets = () => [] } = {}) {
  const rows = [];
  return {
    rows,
    add(provider, check, status, reason = '', extra = {}) {
      if (!STATUSES.has(status)) throw new Error(`unknown status ${status}`);
      const row = {
        provider: String(provider),
        check: String(check),
        status,
        reason: redact(String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 300), secrets()),
        ...redactDeep(extra, secrets()),
      };
      rows.push(row);
      return row;
    },
    /** Marks every live check of `provider` SKIP with one reason. */
    skipAll(provider, checks, reason) {
      for (const check of checks) this.add(provider, check, SKIP, reason);
    },
  };
}

/** Counts and the exit code: 1 when any row failed, else 0 (SKIP alone is 0). */
export function summarize(rows) {
  const counts = { [PASS]: 0, [FAIL]: 0, [SKIP]: 0 };
  for (const row of rows) counts[row.status] += 1;
  return { pass: counts[PASS], fail: counts[FAIL], skip: counts[SKIP], exitCode: counts[FAIL] > 0 ? 1 : 0 };
}

/** One printed line per row: status, provider, check, reason. */
export function formatRow(row, secrets = []) {
  const cost = typeof row.costUsd === 'number' ? ` (cost $${row.costUsd.toFixed(4)})` : '';
  return redact(`${row.status.padEnd(4)}  ${row.provider.padEnd(12)}  ${row.check.padEnd(22)}  ${row.reason || ''}${cost}`.trimEnd(), secrets);
}

/** The machine-readable summary written to --json. */
export function buildSummary({ rows, commit = null, platform = process.platform, startedAt, endedAt, providers = [], costs = {}, secrets = [] }) {
  const totals = summarize(rows);
  return redactDeep({
    schema: SUMMARY_SCHEMA,
    commit,
    platform,
    startedAt,
    endedAt,
    providers,
    totals: { pass: totals.pass, fail: totals.fail, skip: totals.skip },
    exitCode: totals.exitCode,
    costUsd: costs,
    results: rows.map((row) => ({ ...row })),
  }, secrets);
}

// ─── The scratch guard ─────────────────────────────────────────────────────

const pathOf = (platform) => (platform === 'win32' ? path.win32 : path.posix);
const comparable = (value, platform) => {
  const resolved = pathOf(platform).resolve(String(value));
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/** Whether `target` is `root` or below it (by the rules of `platform`'s paths). */
export function isInsideDir(root, target, platform = process.platform) {
  const sep = pathOf(platform).sep;
  const rootKey = comparable(root, platform);
  const key = comparable(target, platform);
  return key === rootKey || key.startsWith(rootKey.endsWith(sep) ? rootKey : rootKey + sep);
}

/**
 * The account's own home folder, from the user database (os.userInfo), not
 * $HOME: a scratch or changed $HOME does not move the account's real login
 * and relay folders. os.homedir() only when the user database has none.
 */
export function accountHomedir({ userInfo = () => os.userInfo(), homedir = () => os.homedir() } = {}) {
  try {
    const home = String(userInfo()?.homedir || '').trim();
    if (home) return home;
  } catch {}
  return homedir();
}

/**
 * The folders a live relay on this host may use, from the host's own
 * environment (the one this tool was started with, which inside a relay
 * session names that relay's folders): the folders it names, the OAR state
 * root and the pre-OAR managed config folder of the account, both from its
 * real home (accountHomedir) and from $HOME when that differs, and the
 * default data folder of every checkout given. `extra` is what --live-dir
 * and --keys-from add.
 */
export function liveRelayDirs({ hostEnv = process.env, platform = process.platform, homedir = accountHomedir(), checkouts = [], extra = [] } = {}) {
  const named = ['COPILOT_WEB_RELAY_DATA_DIR', 'COPILOT_WEB_RELAY_LOG_DIR', 'OAR_STATE_ROOT']
    .map((key) => String(hostEnv[key] || '').trim()).filter(Boolean);
  const config = String(hostEnv.COPILOT_WEB_RELAY_CONFIG || '').trim();
  // What the account's own relay finds through its environment (APPDATA,
  // XDG_CONFIG_HOME, OAR_STATE_ROOT; the home of os.homedir(), which follows
  // $HOME) ...
  let oarRoot = '';
  try { oarRoot = resolveOarRoot(hostEnv, platform); } catch {}
  const legacy = (() => { try { return getLegacyManagedConfigDir(hostEnv, { platform }); } catch { return ''; } })();
  // ... and the default folders of each home: the real one and $HOME.
  const p = pathOf(platform);
  const homes = [...new Set([homedir, hostEnv.HOME, hostEnv.USERPROFILE].map((home) => String(home || '').trim()).filter(Boolean))];
  const perHome = homes.flatMap((home) => (platform === 'win32'
    ? [p.join(home, 'AppData', 'Roaming', 'oar'), p.join(home, 'AppData', 'Local', 'copilot-remote')]
    : [p.join(home, '.oar'), p.join(home, '.config', 'copilot-remote')]));
  const dirs = [
    ...named,
    ...(config ? [path.dirname(config)] : []),
    oarRoot,
    legacy,
    ...perHome,
    ...checkouts.flatMap((root) => [path.join(root, 'server', 'data'), path.join(root, 'server', 'config.json')]),
    ...extra,
  ].filter(Boolean).map((dir) => path.resolve(dir));
  return [...new Set(dirs)];
}

/**
 * Why a --claude-config-dir may not be used, or null: it is, holds or lies
 * inside the account's own Claude login (~/.claude of the real home and of
 * $HOME, and $CLAUDE_CONFIG_DIR: the defaults of `homes` and
 * `claudeConfigDir`), or a relay folder this tool knows of
 * (liveRelayDirs: data, config, state root, --keys-from, --live-dir).
 */
export function claudeConfigDirProblem(dir, { homes = [accountHomedir(), os.homedir()], claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || '', liveDirs = [], platform = process.platform } = {}) {
  const p = pathOf(platform);
  const own = [...homes.filter(Boolean).map((home) => p.join(String(home), '.claude')), ...(claudeConfigDir ? [String(claudeConfigDir)] : [])];
  const around = (a, b) => isInsideDir(a, b, platform) || isInsideDir(b, a, platform);
  if (own.some((ownDir) => around(ownDir, dir))) return 'it is the account\'s own Claude login folder, inside it or around it';
  const live = liveDirs.find((liveDir) => around(liveDir, dir));
  if (live) return `it is a relay folder, inside one or around one (${live})`;
  return null;
}

/**
 * Refuses a scratch relay unless its data folder, config file and HOME are
 * set, all inside `scratchRoot`, and neither the scratch root nor any of them
 * is a live folder or inside one (nor a live folder inside the scratch root:
 * deleting the scratch would delete it). Returns the list of problems;
 * empty means the relay may start.
 */
export function scratchPathProblems({ scratchRoot, env, liveDirs = [], platform = process.platform }) {
  const problems = [];
  if (!scratchRoot) return ['the scratch root is unset'];
  const pinned = {
    COPILOT_WEB_RELAY_DATA_DIR: env?.COPILOT_WEB_RELAY_DATA_DIR,
    COPILOT_WEB_RELAY_CONFIG: env?.COPILOT_WEB_RELAY_CONFIG,
    HOME: env?.HOME,
    ...(platform === 'win32' ? { USERPROFILE: env?.USERPROFILE } : {}),
  };
  for (const [key, value] of Object.entries(pinned)) {
    const text = String(value || '').trim();
    if (!text) { problems.push(`${key} is unset`); continue; }
    if (!isInsideDir(scratchRoot, text, platform)) problems.push(`${key} is outside the scratch root`);
  }
  for (const live of liveDirs) {
    if (isInsideDir(live, scratchRoot, platform)) problems.push(`the scratch root is inside a live relay folder (${live})`);
    else if (isInsideDir(scratchRoot, live, platform)) problems.push(`a live relay folder is inside the scratch root (${live})`);
    for (const [key, value] of Object.entries(pinned)) {
      const text = String(value || '').trim();
      if (text && isInsideDir(live, text, platform)) problems.push(`${key} points into a live relay folder (${live})`);
    }
  }
  return [...new Set(problems)];
}

// ─── Who listens on a port ─────────────────────────────────────────────────

/** The inodes of the sockets listening on `port`, from /proc/net/tcp{,6} text. */
export function linuxListenInodes(tables, port) {
  const hex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const inodes = new Set();
  for (const table of tables) {
    for (const line of String(table || '').split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const local = cols[1] || '';
      if (local.slice(local.lastIndexOf(':') + 1).toUpperCase() === hex && cols[3] === '0A') inodes.add(cols[9]);
    }
  }
  return inodes;
}

/** The pids `netstat -ano` text names as listening on `port` (Windows). */
export function netstatListenPids(text, port) {
  const pids = new Set();
  for (const line of String(text || '').split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5 || !/^TCP/i.test(cols[0]) || !/LISTEN/i.test(cols[3])) continue;
    if (cols[1].slice(cols[1].lastIndexOf(':') + 1) === String(port)) pids.add(Number(cols[4]));
  }
  return pids;
}

/**
 * Whether the relay to be stopped is ours: some process of `ownPids` (the
 * child the tool spawned and its descendants) listens on `port`, by
 * `listenerPidsOf(port, ownPids)`. A shutdown goes out only when this holds.
 */
export async function isOwnListener({ port, ownPids, listenerPidsOf }) {
  const own = new Set((ownPids || []).map(Number).filter((pid) => pid > 0));
  if (!own.size || !port) return false;
  let listeners;
  try { listeners = await listenerPidsOf(port, [...own]); } catch { return false; }
  return [...(listeners || [])].some((pid) => own.has(Number(pid)));
}

// ─── Clean-up on a stop ────────────────────────────────────────────────────

/**
 * Clean-ups that also run when the tool is stopped (SIGINT, SIGTERM,
 * SIGHUP: a Ctrl-C, a wrapper's time limit): the relay is stopped, kept
 * keys are removed and the scratch deleted before the exit. Each clean-up
 * runs once, whichever comes first, the stop or the run's own end.
 */
export function createCleanups({ on = (signal, fn) => process.once(signal, fn), exit = (code) => process.exit(code) } = {}) {
  const pending = new Set();
  const once = (fn) => {
    let done = null;
    const run = () => (done ||= Promise.resolve().then(fn).catch(() => {}).finally(() => pending.delete(run)));
    return run;
  };
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    on(signal, async () => {
      for (const run of [...pending].reverse()) await run();
      exit(code);
    });
  }
  return {
    /** Registers `fn`; returns the once-only runner for the normal path. */
    add(fn) {
      const run = once(fn);
      pending.add(run);
      return run;
    },
    get size() { return pending.size; },
  };
}

// ─── A kept state root ─────────────────────────────────────────────────────

/**
 * Deletes the database of a kept state root's data folder: every file of
 * either database name (main, -wal, -shm, -journal), so no key byte stays in
 * a freed page. Only files inside `stateRoot`. `{ removed, failed }`;
 * failed lists the files still there (the caller fails the run loudly).
 */
export function dropDatabaseFiles({ stateRoot, dataDir, fsImpl = fs, platform = process.platform }) {
  const removed = [];
  const failed = [];
  if (!stateRoot || !dataDir || !isInsideDir(stateRoot, dataDir, platform)) {
    return { removed, failed: [`${dataDir || '(no data folder)'} is not inside the kept state root`] };
  }
  const files = [...new Set(DB_FILE_NAMES.flatMap((name) => databaseFiles(path.join(dataDir, name), { fsImpl })))];
  for (const file of files) {
    if (!isInsideDir(stateRoot, file, platform)) { failed.push(`${file} (outside the kept state root)`); continue; }
    let there = false;
    try { fsImpl.lstatSync(file); there = true; } catch {}
    if (!there) continue;
    try { fsImpl.rmSync(file, { force: true }); } catch {}
    let still = false;
    try { fsImpl.lstatSync(file); still = true; } catch {}
    (still ? failed : removed).push(file);
  }
  return { removed, failed };
}

/**
 * The end of a state root: deleted (`cleanup`), or with `keep` kept without
 * its database (dropDatabaseFiles). `{ kept, failed }`.
 */
export function finishStateRoot({ keep, stateRoot, dataDir, cleanup, fsImpl = fs, platform = process.platform }) {
  if (!keep) {
    cleanup();
    return { kept: false, failed: [] };
  }
  return { kept: true, failed: dropDatabaseFiles({ stateRoot, dataDir, fsImpl, platform }).failed };
}

// ─── A process left behind ─────────────────────────────────────────────────

/**
 * The command that ends process `pid` with everything it started: on
 * Windows taskkill /T /F (a worker's console and its children), elsewhere
 * none (a signal to the pid does, and tmux kill-server ends the rest).
 * `[file, args]` or null.
 */
export function treeKillCommand(pid, { platform = process.platform, systemRoot = process.env.SystemRoot } = {}) {
  const number = Number(pid);
  if (platform !== 'win32' || !Number.isInteger(number) || number <= 0) return null;
  return [path.win32.join(systemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(number)]];
}

// ─── A part of the run ─────────────────────────────────────────────────────

/**
 * Runs one part of the run (static, live). A throw becomes a FAIL row
 * `relay <name>` with its first line, so the summary is still written and
 * the exit is 1; the value is then null. A refusal (process.exit) is not
 * caught here.
 */
export async function runPart(results, name, fn) {
  try {
    return await fn();
  } catch (error) {
    const first = String(error?.message || error || 'unknown error').split('\n')[0];
    results.add('relay', name, FAIL, `the ${name} part stopped: ${first}`);
    return null;
  }
}

// ─── The tmux socket folder ────────────────────────────────────────────────

/** The prefix of the scratch relay's own short TMUX_TMPDIR (mkdtemp adds 6 characters). */
export const TMUX_DIR_PREFIX = 't-';
// A Unix socket path holds at most 104 bytes on macOS and 108 on Linux, the NUL included.
export const SOCKET_PATH_MAX = 103;

/** The path of tmux's socket for TMUX_TMPDIR `dir` and user `uid`. */
export function tmuxSocketPath(dir, uid) {
  return `${dir}/tmux-${uid}/default`;
}

/**
 * Why the scratch folder cannot hold the relay's tmux socket, or null: the
 * socket of its TMUX_TMPDIR (`<scratch>/t-XXXXXX`) would be longer than a
 * Unix socket path may be, and every worker launch would fail. Windows runs
 * no tmux.
 */
export function tmuxDirProblem({ scratchParent, uid, platform = process.platform }) {
  if (platform === 'win32' || uid === undefined || uid === null) return null;
  const socket = tmuxSocketPath(path.posix.join(String(scratchParent), `${TMUX_DIR_PREFIX}XXXXXX`), uid);
  if (socket.length <= SOCKET_PATH_MAX) return null;
  return `the scratch folder is too deep for the relay's tmux socket (${socket.length} characters, at most ${SOCKET_PATH_MAX}): pass a shorter --scratch`;
}

// ─── Arguments ─────────────────────────────────────────────────────────────

/**
 * `--name value` and `--flag` arguments; repeated names collect. Anything
 * not named in flags, values or repeated is refused, as is a bare word.
 */
export function parseArgs(argv, { flags = [], values = [], repeated = [] } = {}) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--') || item === '--') throw new Error(`unexpected argument ${JSON.stringify(item)}`);
    const [rawName, inline] = item.slice(2).split(/=(.*)/s, 2);
    if (flags.includes(rawName)) {
      if (inline !== undefined) throw new Error(`--${rawName} takes no value`);
      out[rawName] = true;
      continue;
    }
    if (!values.includes(rawName) && !repeated.includes(rawName)) throw new Error(`unknown flag --${rawName}`);
    const value = inline !== undefined ? inline : argv[++index];
    if (value === undefined) throw new Error(`--${rawName} needs a value`);
    if (repeated.includes(rawName)) (out[rawName] ||= []).push(value);
    else out[rawName] = value;
  }
  return out;
}
