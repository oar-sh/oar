'use strict';

// The commit check: is commit X on the project's target branch, as the
// verifier's checkout last fetched it?
//
// The checkout belongs to an agent, and so does everything in its `.git`:
// config, includes, hooks, refs. The check therefore runs read-only git with
// a fixed set of commands (buildGitArgs), an environment built from scratch
// (buildGitEnv), the git binary resolved to an absolute path from the relay's
// PATH (never from the checkout), no shell, a time limit that ends the whole
// process tree, and capped output. It never fetches, checks out or writes.
//
// What it proves is bounded by the checkout (COMMIT_CHECK_LIMIT): an agent can
// move its own remote-tracking ref or add alternates. The check catches honest
// mistakes; it does not prove that the remote holds the commit.
//
// Result: { result, reason?, detail?, remote?, ref?, objectFormat?,
// gitVersion?, checkedAt }. `missing` and `not_on_target` are definitive and
// come only from a clean answer of git; every other failure is `pending`
// with a reason (COMMIT_CHECK_PENDING_REASONS) and, where git said something
// unexpected, the first line of what it said (`detail`).

import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readEnvValue, windowsSystemRoot, windowsSystemToolPath } from '../../shared/windows-system-tools.mjs';
import { checkKillTarget } from '../../shared/process-kill-guard.mjs';

export const COMMIT_CHECK_RESULTS = Object.freeze(['ok', 'pending', 'missing', 'not_on_target']);
export const COMMIT_CHECK_PENDING_REASONS = Object.freeze([
  'no_checkout',
  'not_a_repo',
  'remote_mismatch',
  'ref_missing',
  'ref_symbolic',
  'shallow',
  'partial_clone',
  'git_unavailable',
  'git_too_old',
  'timeout',
  'dubious_ownership',
]);

// GIT_CONFIG_GLOBAL came in 2.32: older git reads the user's global config.
export const MIN_GIT_VERSION = '2.32.0';
// GIT_NO_LAZY_FETCH came in 2.44: older git may fetch from a promisor remote.
export const LAZY_FETCH_GIT_VERSION = '2.44.0';

export const COMMAND_TIMEOUT_MS = 10_000;
export const OUTPUT_CAP_BYTES = 64 * 1024;
export const MAX_CONCURRENT_CHECKS = 2;
const DETAIL_MAX = 200;

const HEX_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OBJECT_FORMAT_LENGTH = Object.freeze({ sha1: 40, sha256: 64 });
const REMOTE_REF_PREFIX = 'refs/remotes/';

const REMOTE_URL_KEYS = '^remote\\..*\\.url$';
// The tip of a remote-tracking ref and its committer time, for a refusal's words only.
const REF_TIP_FORMAT = '--format=%(refname) %(objectname) %(committerdate:unix)';
const PARTIAL_CLONE_KEYS = '^(extensions\\.partialclone|remote\\..*\\.promisor)$';

// Before every repo command: no pager, no fsmonitor, no hooks, no untracked cache.
const HARDENING_ARGS = Object.freeze([
  '--no-pager',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.hooksPath=',
  '-c', 'core.untrackedCache=false',
]);

const FIXED_REPO_COMMANDS = Object.freeze([
  ['rev-parse', '--show-object-format'],
  ['rev-parse', '--is-shallow-repository'],
  ['rev-parse', '--show-toplevel'],
  ['config', '--get-regexp', REMOTE_URL_KEYS],
  ['config', '--get-regexp', PARTIAL_CLONE_KEYS],
  // The repository hint on a new project: origin and the current branch.
  ['config', '--get', 'remote.origin.url'],
  ['symbolic-ref', '--short', 'HEAD'],
]);

/** A refused input: `code` for the tool error, `message` for the caller. */
export class CommitCheckInputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CommitCheckInputError';
    this.code = code;
  }
}

const FULL_COMMIT_TEXT = 'pass the full commit id';

// ---------------------------------------------------------------------------
// Names and URLs

/**
 * Whether `ref` passes git's ref-name rules (check-ref-format), applied here
 * rather than by running git: no empty, `.`-led or `.lock`-ended component,
 * no `..`, `@{`, `//`, control character, space, `~ ^ : ? * [ \`, not `@`, not
 * starting or ending with `/`, not ending with `.`.
 */
export function isValidRefName(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 1024) return false;
  if (ref === '@' || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.')) return false;
  if (ref.includes('..') || ref.includes('@{') || ref.includes('//')) return false;
  if (/[\u0000- \u007f~^:?*[\\]/.test(ref)) return false;
  return ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** A branch name as the project stores it: the ref-name rules, and no leading `-`. */
export function isValidBranchName(branch) {
  return typeof branch === 'string' && !branch.startsWith('-') && isValidRefName(branch);
}

/** `refs/remotes/<remote>/<branch>`, the whole of it checked, or null. */
export function remoteTrackingRef(remote, branch) {
  if (typeof remote !== 'string' || !remote || remote.startsWith('-')) return null;
  if (!isValidBranchName(branch)) return null;
  const ref = `${REMOTE_REF_PREFIX}${remote}/${branch}`;
  return isValidRefName(ref) ? ref : null;
}

function isRemoteTrackingRef(ref) {
  if (typeof ref !== 'string' || !ref.startsWith(REMOTE_REF_PREFIX) || !isValidRefName(ref)) return false;
  const rest = ref.slice(REMOTE_REF_PREFIX.length);
  return rest.includes('/') && !rest.startsWith('-');
}

const DEFAULT_PORTS = Object.freeze({ http: '80', https: '443', ssh: '22', 'git+ssh': '22', 'ssh+git': '22', git: '9418' });

function trimRepoPath(value) {
  let text = value.replace(/\/{2,}/g, '/');
  for (;;) {
    const before = text;
    text = text.replace(/\/+$/, '');
    if (/\.git$/i.test(text)) text = text.slice(0, -4);
    if (text === before) return text;
  }
}

function localRepoKey(value) {
  let text = value.replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(text)) text = text.slice(1);
  if (/^localhost\//i.test(text)) text = text.slice('localhost'.length);
  if (/^[A-Za-z]:\//.test(text)) text = text[0].toLowerCase() + text.slice(1);
  const trimmed = trimRepoPath(text);
  return trimmed ? `file:${trimmed}` : null;
}

/**
 * One key per repository for a remote URL, so that two spellings of one repo
 * compare equal: the scheme, the user info, the host's case, a default port
 * and a trailing `.git` or `/` do not count, and the scp-like `user@host:path`
 * form is the same repo as `ssh://user@host/path` and `https://host/path`.
 * A local path (or `file://`) gives a `file:` key. Null for no URL.
 */
export function normalizeRepoUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(raw);
  let host;
  let port = '';
  let repoPath;
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const rest = raw.slice(schemeMatch[0].length);
    if (scheme === 'file') return localRepoKey(rest);
    const slash = rest.indexOf('/');
    let authority = slash < 0 ? rest : rest.slice(0, slash);
    repoPath = slash < 0 ? '' : rest.slice(slash);
    authority = authority.slice(authority.lastIndexOf('@') + 1);
    const hostPort = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(authority);
    if (!hostPort || !hostPort[1]) return null;
    host = hostPort[1].toLowerCase();
    port = hostPort[2] || '';
    if (port === DEFAULT_PORTS[scheme]) port = '';
  } else {
    const colon = raw.indexOf(':');
    const slash = raw.search(/[\\/]/);
    const scpLike = colon > 0 && (slash < 0 || colon < slash) && !/^[A-Za-z]:([\\/]|$)/.test(raw);
    if (!scpLike) return localRepoKey(raw);
    const authority = raw.slice(0, colon);
    host = authority.slice(authority.lastIndexOf('@') + 1).toLowerCase();
    repoPath = raw.slice(colon + 1);
    if (!host) return null;
  }
  const trimmed = trimRepoPath(repoPath.replace(/^\/+/, ''));
  if (!trimmed) return null;
  return `${host}${port ? `:${port}` : ''}/${trimmed}`;
}

// ---------------------------------------------------------------------------
// Commands, environment, binary

function refuseCommand(args) {
  const shown = Array.isArray(args) ? args.map(String).join(' ').slice(0, 120) : typeof args;
  const error = new Error(`git command not allowed: ${shown}`);
  error.code = 'command_not_allowed';
  return error;
}

function sameArgs(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isAllowedRepoCommand(args) {
  if (FIXED_REPO_COMMANDS.some((fixed) => sameArgs(fixed, args))) return true;
  if (args.length === 4 && args[0] === 'cat-file' && args[1] === '-t' && args[2] === '--end-of-options') {
    return HEX_RE.test(args[3]);
  }
  if (args.length === 5 && args[0] === 'merge-base' && args[1] === '--is-ancestor' && args[2] === '--end-of-options') {
    return HEX_RE.test(args[3]) && isRemoteTrackingRef(args[4]);
  }
  // Whether a remote-tracking ref resolves (a full `refs/remotes/…` name: never an option).
  if (args.length === 4 && args[0] === 'show-ref' && args[1] === '--verify' && args[2] === '--quiet') {
    return isRemoteTrackingRef(args[3]);
  }
  // The tip of that ref and its commit time (a failed check's words): one ref name.
  if (args.length === 3 && args[0] === 'for-each-ref' && args[1] === REF_TIP_FORMAT) {
    return isRemoteTrackingRef(args[2]);
  }
  // Whether that ref is symbolic (a remote's HEAD): read only, one ref name.
  if (args.length === 3 && args[0] === 'symbolic-ref' && args[1] === '-q') {
    return isRemoteTrackingRef(args[2]);
  }
  return false;
}

/**
 * The argv for one git invocation, or a throw (`command_not_allowed`) for
 * anything off the allowlist: `--version` alone without a repo, or one of
 * the repo commands, which get the hardening flags and `-C <cwd>` in front.
 */
export function buildGitArgs(cwd, args) {
  if (!Array.isArray(args) || !args.length || !args.every((arg) => typeof arg === 'string')) throw refuseCommand(args);
  if (args.length === 1 && args[0] === '--version') {
    if (cwd !== null && cwd !== undefined) throw refuseCommand(args);
    return ['--version'];
  }
  if (typeof cwd !== 'string' || !cwd || /[\u0000]/.test(cwd)) throw refuseCommand(args);
  if (!isAllowedRepoCommand(args)) throw refuseCommand(args);
  return [...HARDENING_ARGS, '-C', cwd, ...args];
}

/**
 * The whole environment git runs with: PATH, HOME (and SYSTEMROOT on
 * Windows) from the relay, and git's own switches. Nothing else of the
 * relay's environment passes, so no GIT_DIR, GIT_CONFIG_PARAMETERS and the
 * like.
 */
export function buildGitEnv({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const windows = platform === 'win32';
  const read = (name) => (windows ? readEnvValue(env, name) : env?.[name]) || '';
  const out = {};
  const pathValue = read('PATH');
  if (pathValue) out.PATH = pathValue;
  out.HOME = read('HOME') || homedir;
  if (windows) out.SYSTEMROOT = windowsSystemRoot(env);
  Object.assign(out, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: windows ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    // No legacy info/grafts file: like replace refs, it could make a foreign commit look reachable.
    GIT_GRAFT_FILE: windows ? 'NUL' : '/dev/null',
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
  });
  return out;
}

function isFile(file, statImpl) {
  try {
    return statImpl(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The git binary as an absolute path, from the relay's PATH: absolute
 * entries only, in order, `git` (POSIX) or `git.exe` (Windows). Null when
 * there is none. A `.cmd` or `.bat` never counts: without a shell it cannot
 * run, and with one it would.
 */
export function resolveGitBinary({ platform = process.platform, env = process.env, statImpl = fs.statSync } = {}) {
  const windows = platform === 'win32';
  const pathImpl = windows ? path.win32 : path.posix;
  const pathValue = (windows ? readEnvValue(env, 'PATH') : env?.PATH) || '';
  const name = windows ? 'git.exe' : 'git';
  for (const rawEntry of pathValue.split(windows ? ';' : ':')) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!entry || !pathImpl.isAbsolute(entry)) continue;
    const candidate = pathImpl.join(entry, name);
    if (isFile(candidate, statImpl)) return candidate;
  }
  return null;
}

/** `{ major, minor, patch, text }` from `git version 2.44.1…`, or null. */
export function parseGitVersion(text) {
  const match = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text || ''));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] || 0), text: match[0].slice('git version '.length) };
}

function versionBelow(version, floor) {
  const want = parseGitVersion(`git version ${floor}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (version[key] !== want[key]) return version[key] < want[key];
  }
  return false;
}

// ---------------------------------------------------------------------------
// Config parsing

// git's boolean: an empty value after `=` is false; no `=` at all is true.
function gitBoolean(value) {
  if (value === null) return true;
  const text = value.trim().toLowerCase();
  if (['true', 'yes', 'on'].includes(text)) return true;
  if (['false', 'no', 'off', ''].includes(text)) return false;
  const number = /^([-+]?\d+)[kmg]?$/.exec(text);
  if (number) return Number(number[1]) !== 0;
  return true; // a value git cannot read: treated as set
}

function outputLines(stdout, { complete }) {
  const lines = String(stdout || '').split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines.at(-1) === '') lines.pop();
  else if (!complete) lines.pop(); // a cut-off last line is dropped
  return lines;
}

/** Whether the partial-clone / promisor config read says the repo may fetch lazily. */
export function readPartialCloneConfig(stdout, { complete = true } = {}) {
  let partialClone = false;
  let promisor = false;
  let unreadable = !complete;
  for (const line of outputLines(stdout, { complete })) {
    const lower = line.toLowerCase();
    if (lower === 'extensions.partialclone' || lower.startsWith('extensions.partialclone ')) {
      partialClone = true;
      continue;
    }
    const match = /^remote\..+?\.promisor(?: ([\s\S]*))?$/i.exec(line);
    if (!match) {
      unreadable = true;
      continue;
    }
    if (gitBoolean(match[1] === undefined ? null : match[1])) promisor = true;
  }
  return { partialClone, promisor, unreadable };
}

/** `[{ name, url }]` from `config --get-regexp ^remote\..*\.url$`. */
export function readRemoteUrls(stdout, { complete = true } = {}) {
  const remotes = [];
  for (const line of outputLines(stdout, { complete })) {
    const match = /^remote\.(.+?)\.url (.*)$/i.exec(line);
    if (match) remotes.push({ name: match[1], url: match[2] });
  }
  return remotes;
}

/**
 * `{ commit, committedAt }` of `ref` from the for-each-ref tip read (the line
 * that names exactly that ref: a pattern also matches refs below it), or null.
 */
export function readRefTip(stdout, ref) {
  for (const line of outputLines(stdout, { complete: true })) {
    const match = /^(\S+) ([0-9a-f]{40}|[0-9a-f]{64}) (\d{1,12})$/.exec(line);
    if (!match || match[1] !== ref) continue;
    return { commit: match[2], committedAt: new Date(Number(match[3]) * 1000).toISOString() };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Evidence wording

export const COMMIT_CHECK_LIMIT = "The check reads only the verifier's checkout as it was last fetched, so it does not prove that the remote holds the commit.";

const PENDING_WORDING = Object.freeze({
  no_checkout: 'not checked yet: the verifier has no local checkout',
  not_a_repo: "not checked yet: the verifier's working directory is not a git work tree (its session's cwd is to be a checkout)",
  remote_mismatch: "not checked yet: the verifier's checkout has no remote for the project's repository",
  ref_missing: "not checked yet: the verifier's checkout has not fetched the target branch",
  ref_symbolic: "not checked yet: the target branch is a symbolic ref in the verifier's checkout, which proves nothing",
  shallow: "not checked yet: the verifier's checkout is shallow, and its history may not reach the commit",
  partial_clone: "not checked yet: the verifier's checkout is a partial clone, which the check does not read",
  git_unavailable: 'not checked yet: git could not be run or gave an unexpected answer',
  git_too_old: `not checked yet: git is too old (${MIN_GIT_VERSION} or later is needed)`,
  timeout: 'not checked yet: git took too long',
  dubious_ownership: 'not checked yet: git refused the checkout because another user owns it',
});

function targetName(result) {
  const ref = typeof result?.ref === 'string' ? result.ref : '';
  return ref.startsWith(REMOTE_REF_PREFIX) ? ref.slice(REMOTE_REF_PREFIX.length) : 'the target branch';
}

/** The evidence line for one result, in plain words. */
export function commitCheckEvidence(result) {
  const target = targetName(result);
  switch (result?.result) {
    case 'ok':
      return `on ${target} as the verifier's checkout last fetched it`;
    case 'not_on_target':
      return `not on ${target} as the verifier's checkout last fetched it`;
    case 'missing':
      return "not found in the verifier's checkout";
    case 'pending':
      return PENDING_WORDING[result.reason] || 'not checked yet';
    default:
      return 'not checked';
  }
}

const HOUR_MS = 3600 * 1000;

function ageText(fromIso, toIso) {
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < HOUR_MS) return 'under an hour';
  const hours = Math.floor(ms / HOUR_MS);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${Math.floor(hours / 24)} days`;
}

// A path as one shell word: bare when it needs no quoting (cmd: % unquoted, escaped).
function shellWord(value, windows) {
  if (/^[A-Za-z0-9_./:\\@+-]+$/.test(value)) return value;
  return windows ? `"${value.replace(/"/g, '""').replace(/%/g, '"^%"')}"` : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The words a missing or not_on_target refusal adds for the calling agent
 * (on the relay that ran the check only; never sent):
 * the checkout read, the tip of its remote-tracking ref and how old that
 * tip's commit is, and the fetch to run there. Text only: nothing is run.
 * `check`: the checker's result ({ result, remote, ref, refTip?, checkedAt }).
 * Empty for any other result or a check without its remote and ref.
 */
export function commitCheckRefusalHint({ checkout, check, platform = process.platform } = {}) {
  if (!['missing', 'not_on_target'].includes(check?.result)) return '';
  const remote = typeof check.remote === 'string' ? check.remote : '';
  const ref = typeof check.ref === 'string' ? check.ref : '';
  const prefix = `${REMOTE_REF_PREFIX}${remote}/`;
  if (typeof checkout !== 'string' || !checkout || /[\0-\x1f\x7f]/.test(checkout) || !remote || !ref.startsWith(prefix)) return '';
  const branch = ref.slice(prefix.length);
  const tracking = `${remote}/${branch}`;
  const tip = check.refTip;
  let state;
  if (tip?.commit) {
    const age = ageText(tip.committedAt, check.checkedAt);
    state = `its ${tracking} is at ${tip.commit.slice(0, 12)}, committed ${tip.committedAt}${age ? ` (${age} before the check)` : ''}`;
  } else {
    state = `the tip of its ${tracking} could not be read`;
  }
  const word = (value) => shellWord(value, platform === 'win32');
  return `The check read the checkout ${JSON.stringify(checkout)} on this relay: ${state}. `
    + `A booker's working directory is to be a freshly fetched checkout of the project's repository: if the commit is on ${branch} there, run git -C ${word(checkout)} fetch ${word(remote)} ${word(branch)} and book again.`;
}

/** A refusal's message with a refusal hint after it, as one more sentence. */
export function withRefusalHint(message, hint) {
  const said = typeof message === 'string' ? message.trim() : '';
  if (!hint) return said;
  return said ? `${said.replace(/[.\s]+$/, '')}. ${hint}` : hint;
}

// ---------------------------------------------------------------------------
// Running git

function abortError(signal) {
  if (signal?.reason !== undefined) return signal.reason;
  const error = new Error('The commit check was aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function createLimiter(max) {
  let active = 0;
  const queue = [];
  return {
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(abortError(signal));
      if (active < max) {
        active += 1;
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const entry = {
          resolve: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          const index = queue.indexOf(entry);
          if (index >= 0) queue.splice(index, 1);
          reject(abortError(signal));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(entry);
      });
    },
    release() {
      const next = queue.shift();
      if (next) next.resolve(); // the slot passes on
      else active -= 1;
    },
    get active() { return active; },
    get queued() { return queue.length; },
  };
}

// A token of git's message that is an absolute path outside the repo.
function redactDetail(line, keep) {
  return line.split(/(\s+)/).map((token) => {
    const bare = token.replace(/^['"]|['":,.]+$/g, '').replace(/^file:\/\/(?:localhost)?/i, '');
    const isPath = /^(?:[A-Za-z]:)?[\\/]/.test(bare) || /^\/?[A-Za-z]:[\\/]/.test(bare);
    if (!isPath) return token;
    const plain = bare.replace(/\\/g, '/').replace(/^\/(?=[A-Za-z]:)/, '').toLowerCase();
    return keep.some((root) => root && (plain === root || plain.startsWith(`${root}/`))) ? token : '<path>';
  }).join('');
}

/**
 * A commit checker: `checkCommit` plus what tests reach. Options are seams:
 * `gitFile` (an absolute git binary, default: from PATH), `gitPrefixArgs`
 * (put before the argv, for a fake git script), `gitVersion` (a version text
 * instead of asking git), `timeoutMs`, `maxConcurrent`, `platform`, `env`
 * (the relay's, for PATH/HOME/SYSTEMROOT only), `now`, `spawnImpl`.
 */
export function createCommitChecker({
  gitFile = null,
  gitPrefixArgs = [],
  gitVersion = null,
  timeoutMs = COMMAND_TIMEOUT_MS,
  maxConcurrent = MAX_CONCURRENT_CHECKS,
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  now = () => Date.now(),
  spawnImpl = nodeSpawn,
  statImpl = fs.statSync,
} = {}) {
  const windows = platform === 'win32';
  const pathImpl = windows ? path.win32 : path.posix;
  const gitEnv = buildGitEnv({ platform, env, homedir });
  const limiter = createLimiter(Math.max(1, Math.trunc(maxConcurrent) || 1));
  let resolvedGit = null;
  let cachedVersion = gitVersion ? parseGitVersion(gitVersion) : null;

  function gitBinary() {
    if (resolvedGit) return resolvedGit;
    if (gitFile) {
      if (/\.(cmd|bat)$/i.test(gitFile) || !pathImpl.isAbsolute(gitFile)) return null;
      resolvedGit = gitFile;
    } else {
      resolvedGit = resolveGitBinary({ platform, env, statImpl });
    }
    return resolvedGit;
  }

  // Ends git and everything it started: taskkill /T on Windows, the
  // process group (git leads its own) elsewhere.
  function killTree(child) {
    const pid = child?.pid;
    if (!pid) return;
    if (!checkKillTarget(pid, { tree: true, by: 'project-commit-check' })) return;
    if (windows) {
      try {
        const killer = spawnImpl(windowsSystemToolPath('taskkill', { env: gitEnv }), ['/PID', String(pid), '/T', '/F'], {
          env: gitEnv, stdio: 'ignore', windowsHide: true, shell: false,
        });
        killer.once('error', () => { try { child.kill(); } catch {} });
        killer.once('exit', (code) => { if (code !== 0) { try { child.kill(); } catch {} } });
      } catch {
        try { child.kill(); } catch {}
      }
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
  }

  // { code, signal, stdout, stderr, complete } | { timedOut } | { spawnError }
  function runGit(cwd, args, signal, limitMs = timeoutMs) {
    const argv = buildGitArgs(cwd, args);
    const binary = gitBinary();
    if (!binary) return Promise.resolve({ spawnError: 'no git binary on PATH' });
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise((resolve, reject) => {
      let settled = false;
      let child = null;
      let timer = null;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => {
        killTree(child);
        settle(reject, abortError(signal));
      };
      // Each stream keeps at most OUTPUT_CAP_BYTES; past that git is ended.
      const streams = { stdout: [], stderr: [] };
      const sizes = { stdout: 0, stderr: 0 };
      let overflow = false;
      const text = (name) => Buffer.concat(streams[name]).toString('utf8');
      const collect = (name) => (chunk) => {
        if (overflow) return;
        const room = OUTPUT_CAP_BYTES - sizes[name];
        if (chunk.length > room) {
          streams[name].push(chunk.subarray(0, room));
          sizes[name] += room;
          overflow = true;
          killTree(child);
          settle(resolve, { code: null, signal: null, stdout: text('stdout'), stderr: text('stderr'), complete: false });
          return;
        }
        streams[name].push(chunk);
        sizes[name] += chunk.length;
      };
      try {
        // An argv array and no shell. No `cwd` option: the repo goes only in
        // `-C`, and the binary is an absolute path. On POSIX git leads its own
        // process group, so a kill reaches what it started.
        child = spawnImpl(binary, [...gitPrefixArgs, ...argv], {
          env: gitEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          detached: !windows,
        });
      } catch (error) {
        settle(resolve, { spawnError: error?.code || 'spawn failed' });
        return;
      }
      child.stdout?.on('data', collect('stdout'));
      child.stderr?.on('data', collect('stderr'));
      child.once('error', (error) => settle(resolve, { spawnError: error?.code || 'spawn failed' }));
      child.once('close', (code, exitSignal) => {
        settle(resolve, {
          code: typeof code === 'number' ? code : null,
          signal: exitSignal || null,
          stdout: text('stdout'),
          stderr: text('stderr'),
          complete: true,
        });
      });
      timer = setTimeout(() => {
        killTree(child);
        settle(resolve, { timedOut: true });
      }, limitMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function readVersion(signal) {
    if (cachedVersion) return { version: cachedVersion };
    const run = await runGit(null, ['--version'], signal);
    if (run.timedOut) return { reason: 'timeout' };
    if (run.spawnError) return { reason: 'git_unavailable', detail: String(run.spawnError) };
    const version = run.code === 0 ? parseGitVersion(run.stdout) : null;
    if (!version) return { reason: 'git_unavailable', detail: firstLine(run.stderr || run.stdout) };
    cachedVersion = version;
    return { version };
  }

  // The first line of what git said, past its `hint:` lines (git hints on
  // every read of the graft file, even the null device).
  function firstLine(text, keep = []) {
    const line = String(text || '').split(/\r?\n/).map((part) => part.trim()).find((part) => part && !/^hint:/i.test(part)) || '';
    return redactDetail(line, keep).slice(0, DETAIL_MAX);
  }

  async function runCheck({ cwd, branch, target, hex, signal, refProof = false }) {
    const known = {};
    let keepRoots = [];
    const finish = (result, reason, detail) => ({
      result,
      ...(reason ? { reason } : {}),
      ...(detail ? { detail } : {}),
      ...known,
      checkedAt: new Date(now()).toISOString(),
    });
    const pending = (reason, detail) => finish('pending', reason, detail);
    // A failed run as a pending result, or null when the run gave an answer.
    const failure = (run, fallback) => {
      if (run.timedOut) return pending('timeout');
      if (run.spawnError) return pending('git_unavailable', String(run.spawnError));
      if (/dubious ownership/i.test(run.stderr || '')) return pending('dubious_ownership', firstLine(run.stderr, keepRoots));
      if (!run.complete) return pending(fallback, 'git gave more output than the check reads');
      return null;
    };
    const unexpected = (run, reason) => pending(reason, firstLine(run.stderr || run.stdout, keepRoots)
      || (run.signal ? `git ended by ${run.signal}` : `git exited with ${run.code}`));

    if (typeof cwd !== 'string' || !cwd || !pathImpl.isAbsolute(cwd)) return pending('no_checkout');
    try {
      if (!statImpl(cwd).isDirectory()) return pending('no_checkout');
    } catch {
      return pending('no_checkout');
    }

    const versionRead = await readVersion(signal);
    if (!versionRead.version) return pending(versionRead.reason, versionRead.detail);
    const version = versionRead.version;
    known.gitVersion = version.text;
    if (versionBelow(version, MIN_GIT_VERSION)) return pending('git_too_old');
    const lazyFetchOff = !versionBelow(version, LAZY_FETCH_GIT_VERSION);
    const git = (args) => runGit(cwd, args, signal);
    const rootKey = (value) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    keepRoots = [rootKey(cwd)];

    let run = await git(['rev-parse', '--show-toplevel']);
    let failed = failure(run, 'not_a_repo');
    if (failed) return failed;
    if (run.code !== 0) return unexpected(run, 'not_a_repo');
    const toplevel = run.stdout.trim();
    if (toplevel) keepRoots.push(rootKey(toplevel));

    run = await git(['rev-parse', '--show-object-format']);
    failed = failure(run, 'git_unavailable');
    if (failed) return failed;
    const objectFormat = run.stdout.trim();
    if (run.code !== 0 || !OBJECT_FORMAT_LENGTH[objectFormat]) return unexpected(run, 'git_unavailable');
    known.objectFormat = objectFormat;
    if (hex.length !== OBJECT_FORMAT_LENGTH[objectFormat]) {
      throw new CommitCheckInputError('invalid_commit', FULL_COMMIT_TEXT);
    }

    run = await git(['config', '--get-regexp', PARTIAL_CLONE_KEYS]);
    if (run.timedOut || run.spawnError) return failure(run, 'partial_clone');
    if (/dubious ownership/i.test(run.stderr || '')) return failure(run, 'partial_clone');
    const noneSet = run.code === 1 && !run.stdout.trim();
    if (!noneSet) {
      if (run.code !== 0 && run.complete) return unexpected(run, 'partial_clone');
      const config = readPartialCloneConfig(run.stdout, { complete: run.complete });
      if (config.unreadable || config.partialClone || (config.promisor && !lazyFetchOff)) return pending('partial_clone');
    }

    run = await git(['config', '--get-regexp', REMOTE_URL_KEYS]);
    if (run.timedOut || run.spawnError || /dubious ownership/i.test(run.stderr || '')) return failure(run, 'remote_mismatch');
    // A cut-off list may lack the remote that holds the commit: no answer from part of it.
    if (!run.complete) return pending('remote_mismatch', 'remote list too long');
    if (run.code !== 0 && run.code !== 1) return unexpected(run, 'remote_mismatch');
    const matching = [...new Set(readRemoteUrls(run.stdout)
      .filter((remote) => normalizeRepoUrl(remote.url) === target && remoteTrackingRef(remote.name, branch))
      .map((remote) => remote.name))]
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (!matching.length) return pending('remote_mismatch');
    known.remote = matching[0];
    known.ref = remoteTrackingRef(matching[0], branch);

    const shallowOr = async (result) => {
      const shallowRun = await git(['rev-parse', '--is-shallow-repository']);
      const shallowFailed = failure(shallowRun, 'git_unavailable');
      if (shallowFailed) return shallowFailed;
      const answer = shallowRun.stdout.trim();
      if (shallowRun.code !== 0 || (answer !== 'true' && answer !== 'false')) return unexpected(shallowRun, 'git_unavailable');
      return answer === 'true' ? pending('shallow') : finish(result);
    };

    // A missing or not_on_target answer is final before this read: the
    // ref's tip and commit time only go into the refusal's words, and a
    // read that fails in any way leaves them out (never the result).
    const withRefTip = async (checked) => {
      if (refProof || !['missing', 'not_on_target'].includes(checked.result) || !isRemoteTrackingRef(checked.ref)) return checked;
      try {
        const tipRun = await git(['for-each-ref', REF_TIP_FORMAT, checked.ref]);
        if (tipRun.timedOut || tipRun.spawnError || tipRun.code !== 0 || !tipRun.complete) return checked;
        const refTip = readRefTip(tipRun.stdout, checked.ref);
        return refTip ? { ...checked, refTip } : checked;
      } catch {
        return checked;
      }
    };

    run = await git(['cat-file', '-t', '--end-of-options', hex]);
    failed = failure(run, 'git_unavailable');
    if (failed) return failed;
    if (run.code === 0) {
      const type = run.stdout.trim();
      if (['tree', 'blob', 'tag'].includes(type)) throw new CommitCheckInputError('not_a_commit', FULL_COMMIT_TEXT);
      if (type !== 'commit') return unexpected(run, 'git_unavailable');
    } else if (run.code === 128 && /could not get object info|not a valid object name/i.test(run.stderr)) {
      // The drift watch proves nothing from an absent object: it may be a
      // pruned or re-cloned checkout. `commit_gone` never leaves this relay.
      if (refProof) return pending('commit_gone');
      return withRefTip(await shallowOr('missing'));
    } else {
      return unexpected(run, 'git_unavailable');
    }

    // Each matching remote in name order: ok if any is. not_on_target only
    // when every one answered cleanly (merge-base exit 0 or 1); else pending
    // with the first unclean reason in name order.
    let firstDefinitive = null;
    let firstPending = null;
    for (const remote of matching) {
      const ref = remoteTrackingRef(remote, branch);
      const ancestorRun = await git(['merge-base', '--is-ancestor', '--end-of-options', hex, ref]);
      const ancestorFailed = failure(ancestorRun, 'git_unavailable');
      let outcome;
      if (ancestorFailed) {
        if (ancestorFailed.reason === 'timeout' || ancestorFailed.reason === 'dubious_ownership') {
          Object.assign(known, { remote, ref });
          return { ...ancestorFailed, remote, ref };
        }
        outcome = { pending: ancestorFailed.reason, detail: ancestorFailed.detail };
      } else if (ancestorRun.code === 0) {
        Object.assign(known, { remote, ref });
        return finish('ok');
      } else if (ancestorRun.code === 1) {
        outcome = { definitive: 'not_on_target' };
        // The drift watch: only against the remote-tracking ref as last
        // fetched, which must resolve by its full name and not be symbolic
        // (a remote's HEAD names whatever branch it points at).
        if (refProof) {
          const refRun = await git(['show-ref', '--verify', '--quiet', ref]);
          const refFailed = failure(refRun, 'git_unavailable');
          if (refFailed) outcome = { pending: refFailed.reason, detail: refFailed.detail };
          else if (refRun.code !== 0) outcome = { pending: 'ref_missing' };
          else {
            const symRun = await git(['symbolic-ref', '-q', ref]);
            const symFailed = failure(symRun, 'git_unavailable');
            if (symFailed) outcome = { pending: symFailed.reason, detail: symFailed.detail };
            else if (symRun.code === 0) outcome = { pending: 'ref_symbolic' };
            else if (symRun.code !== 1) outcome = { pending: 'git_unavailable', detail: unexpected(symRun, 'git_unavailable').detail };
          }
        }
      } else if (ancestorRun.code === 128 && /not a valid object name/i.test(ancestorRun.stderr) && ancestorRun.stderr.includes(ref)) {
        outcome = { pending: 'ref_missing' };
      } else {
        outcome = { pending: 'git_unavailable', detail: unexpected(ancestorRun, 'git_unavailable').detail };
      }
      if (outcome.definitive && !firstDefinitive) firstDefinitive = { remote, ref, ...outcome };
      if (outcome.pending && !firstPending) firstPending = { remote, ref, ...outcome };
    }
    if (firstPending) {
      Object.assign(known, { remote: firstPending.remote, ref: firstPending.ref });
      return pending(firstPending.pending, firstPending.detail);
    }
    Object.assign(known, { remote: firstDefinitive.remote, ref: firstDefinitive.ref });
    return withRefTip(await shallowOr(firstDefinitive.definitive));
  }

  /**
   * Checks `commit` against `repo.branch` of the remote whose URL matches
   * `repo.url`, in the checkout at `cwd` (the relay's own record, never a
   * tool argument). Throws CommitCheckInputError for a bad commit id or
   * branch; rejects with the abort reason when `signal` aborts. With
   * `refProof` (the drift watch) it never answers `missing`: a commit absent
   * from the checkout is `pending` (commit_gone), and `not_on_target` needs
   * every matching `refs/remotes/<remote>/<branch>` to resolve and none to be
   * symbolic (`ref_symbolic`).
   */
  async function checkCommit({ cwd, repo, commit, signal, refProof = false } = {}) {
    const branch = repo?.branch;
    if (!isValidBranchName(branch)) throw new CommitCheckInputError('invalid_branch', 'the branch is not a valid branch name');
    const target = normalizeRepoUrl(repo?.url);
    if (!target) throw new CommitCheckInputError('invalid_repo', 'the repository URL is not a usable git URL');
    const hex = typeof commit === 'string' ? commit.toLowerCase() : '';
    if (!HEX_RE.test(hex)) throw new CommitCheckInputError('invalid_commit', FULL_COMMIT_TEXT);
    await limiter.acquire(signal);
    try {
      return await runCheck({ cwd, branch, target, hex, signal, refProof: refProof === true });
    } finally {
      limiter.release();
    }
  }

  /**
   * The origin URL and current branch of the checkout at `cwd`, as git has
   * them (credentials included: the caller strips them):
   * `{ url, branch }`, null where there is none (no origin, a detached HEAD),
   * or `{ reason }` (no_checkout, not_a_repository, timeout, dubious_ownership,
   * git_unavailable). Only the two fixed reads, with the hardening flags.
   */
  async function readRepoLine(cwd, { timeoutMs: limitMs = timeoutMs, signal } = {}) {
    if (typeof cwd !== 'string' || !cwd || !pathImpl.isAbsolute(cwd)) return { reason: 'no_checkout' };
    try {
      if (!statImpl(cwd).isDirectory()) return { reason: 'no_checkout' };
    } catch {
      return { reason: 'no_checkout' };
    }
    await limiter.acquire(signal);
    try {
      const failed = (run) => {
        if (run.timedOut) return { reason: 'timeout' };
        if (run.spawnError) return { reason: 'git_unavailable' };
        if (/dubious ownership/i.test(run.stderr || '')) return { reason: 'dubious_ownership' };
        if (/not a git repository/i.test(run.stderr || '')) return { reason: 'not_a_repository' };
        return null;
      };
      const urlRun = await runGit(cwd, ['config', '--get', 'remote.origin.url'], signal, limitMs);
      let failure = failed(urlRun);
      if (failure) return failure;
      if (urlRun.code !== 0 && urlRun.code !== 1) return { reason: 'git_unavailable' };
      const branchRun = await runGit(cwd, ['symbolic-ref', '--short', 'HEAD'], signal, limitMs);
      failure = failed(branchRun);
      if (failure) return failure;
      const url = urlRun.code === 0 && urlRun.complete ? urlRun.stdout.trim() || null : null;
      const branch = branchRun.code === 0 && branchRun.complete ? branchRun.stdout.trim() || null : null;
      return { url, branch };
    } finally {
      limiter.release();
    }
  }

  return {
    checkCommit,
    readRepoLine,
    gitBinary,
    get running() { return limiter.active; },
    get queued() { return limiter.queued; },
  };
}

let defaultChecker = null;

/** checkCommit on this process's checker (at most MAX_CONCURRENT_CHECKS at a time). */
export function checkCommit(input) {
  defaultChecker ??= createCommitChecker();
  return defaultChecker.checkCommit(input);
}

/** readRepoLine on this process's checker. */
export function readRepoLine(cwd, options) {
  defaultChecker ??= createCommitChecker();
  return defaultChecker.readRepoLine(cwd, options);
}
