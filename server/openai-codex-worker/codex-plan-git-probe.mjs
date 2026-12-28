/**
 * Git filters in plan mode (plan §3.12.2). A repository can name a program
 * git starts while it reads the working tree: `filter.<name>.clean` or
 * `.process`, for every file whose attributes say `filter=<name>`. No git
 * setting turns filters off alone without breaking LFS and the like, so OAR
 * looks before it accepts: when a filter driver is defined and a tracked file
 * of the command's scope carries it, the git commands that read the working
 * tree are declined, and reads from objects stay allowed.
 *
 * The probe runs as OAR, never through Codex, with the import session's git
 * env and config overrides (shared/import-session-guard.mjs): no fsmonitor,
 * no external diff, no hooks, no pager. It only lists config and attributes;
 * it never starts a filter. Results are cached per cwd and the mtimes of the
 * files that decide them. Any failure counts as "a filter is defined" (fail
 * closed).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IMPORT_GIT_CONFIG_OVERRIDES, importGitEnv } from '../../shared/import-session-guard.mjs';

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_BUFFER = 32 * 1024 * 1024;
const CACHE_MAX = 64;

const STAGED_WORDS = Object.freeze(['--cached', '--staged']);
const LS_FILES_WORKTREE = Object.freeze(['--modified', '--deleted', '--others']);
const LS_FILES_WORKTREE_LETTERS = 'mdo';

function hasShortLetter(args, letters) {
  return args.some((word) => /^-[A-Za-z]+$/.test(word) && [...word.slice(1)].some((letter) => letters.includes(letter)));
}

// blame's flags that take the next word as their value (the allow-list's
// `valued` letters for blame, codex-plan-commands.mjs: a cluster ends in one).
const BLAME_VALUED = 'L';

/** blame's operands among `flags`: no flag and no flag's value (`-L 1,5` names no revision). */
function blameOperands(flags) {
  const operands = [];
  for (let index = 0; index < flags.length; index += 1) {
    const word = flags[index];
    if (/^-[A-Za-z]+$/.test(word) && BLAME_VALUED.includes(word.at(-1))) { index += 1; continue; }
    if (!word.startsWith('-')) operands.push(word);
  }
  return operands;
}

/**
 * Whether git `args` (subcommand first, OAR's allow-list already passed)
 * read the working tree, where a filter could run: `{ pathspecs }` (the words
 * after `--`, or null for the whole tree), else null for a read from objects.
 */
export function gitWorktreeRead(args) {
  const [sub, ...rest] = Array.isArray(args) ? args : [];
  const end = rest.indexOf('--');
  const flags = end < 0 ? rest : rest.slice(0, end);
  const pathspecs = end < 0 || end === rest.length - 1 ? null : rest.slice(end + 1);
  switch (sub) {
    case 'status':
      return { pathspecs };
    case 'diff':
      return STAGED_WORDS.some((word) => flags.includes(word)) ? null : { pathspecs };
    case 'grep':
      return flags.includes('--cached') ? null : { pathspecs };
    case 'ls-files':
      return LS_FILES_WORKTREE.some((word) => flags.includes(word)) || hasShortLetter(flags, LS_FILES_WORKTREE_LETTERS) ? { pathspecs } : null;
    case 'blame': {
      // `blame <rev> [--] <file>` reads objects; `blame <file>` the working tree.
      const operands = blameOperands(flags);
      const named = end < 0 ? operands.length >= 2 : operands.length >= 1;
      return named ? null : { pathspecs };
    }
    default:
      return null;
  }
}

function runGit(cwd, args, { env, input, spawnImpl }) {
  const result = spawnImpl('git', [...IMPORT_GIT_CONFIG_OVERRIDES, ...args], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return { status: result.status, stdout: String(result.stdout || ''), error: result.error };
}

function mtimeOf(file, fsImpl) {
  try { return String(fsImpl.statSync(file).mtimeMs); } catch { return '-'; }
}

/** The filter drivers defined in git's config as this repository sees it: names, or null on failure. */
function definedFilters(cwd, options) {
  const listed = runGit(cwd, ['config', '--get-regexp', '^filter\\..*\\.(clean|process)$'], options);
  // Exit 1: no such key.
  if (listed.status === 1 && !listed.stdout.trim()) return [];
  if (listed.status !== 0) return null;
  const names = new Set();
  for (const line of listed.stdout.split(/\r?\n/)) {
    const key = line.split(/\s/, 1)[0] || '';
    const match = /^filter\.(.+)\.(?:clean|process)$/i.exec(key);
    if (match) names.add(match[1]);
  }
  return [...names];
}

/** The filters the tracked files of `pathspecs` carry (null: the whole tree), among `drivers`; null on failure. */
function filtersInUse(cwd, drivers, pathspecs, options) {
  // The whole tree from its top (`:/`): git status or diff in a subfolder covers it all.
  const files = runGit(cwd, ['ls-files', '-z', '--', ...(pathspecs || [':/'])], options);
  if (files.status !== 0) return null;
  if (!files.stdout) return [];
  const attrs = runGit(cwd, ['check-attr', '-z', '--stdin', 'filter'], { ...options, input: files.stdout });
  if (attrs.status !== 0) return null;
  // -z output: path NUL attribute NUL value NUL, repeated.
  const parts = attrs.stdout.split('\0');
  const used = new Set();
  for (let index = 0; index + 2 < parts.length; index += 3) {
    const value = parts[index + 2];
    if (drivers.includes(value)) used.add(value);
  }
  return [...used];
}

/**
 * A probe with its own cache: `probe(cwd, pathspecs)` → `{ filters: [names] }`
 * (empty: none in use), or `{ filters: null, error }` when it could not tell.
 */
export function createGitFilterProbe({ env = process.env, spawnImpl = spawnSync, fsImpl = fs, homeDir = os.homedir() } = {}) {
  const gitEnv = importGitEnv(env);
  const options = { env: gitEnv, spawnImpl };
  const repos = new Map();
  const cache = new Map();

  function repoOf(cwd) {
    if (repos.has(cwd)) return repos.get(cwd);
    const parsed = runGit(cwd, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'], options);
    const [top, gitDir, commonDir] = parsed.status === 0 ? parsed.stdout.split(/\r?\n/) : [];
    const repo = top && gitDir && commonDir
      ? { top, gitDir: path.resolve(cwd, gitDir), commonDir: path.resolve(cwd, commonDir) }
      : null;
    if (repo) repos.set(cwd, repo);
    return repo;
  }

  return function probe(cwd, pathspecs = null) {
    const dir = String(cwd || '');
    if (!dir || !path.isAbsolute(dir)) return { filters: null, error: 'no working directory' };
    const repo = repoOf(dir);
    if (!repo) return { filters: null, error: 'not a git repository' };
    const stamp = [
      path.join(repo.commonDir, 'config'),
      path.join(repo.top, '.gitattributes'),
      path.join(repo.commonDir, 'info', 'attributes'),
      path.join(repo.gitDir, 'index'),
      path.join(homeDir, '.gitconfig'),
    ].map((file) => mtimeOf(file, fsImpl)).join('|');
    const key = `${dir}\0${stamp}\0${JSON.stringify(pathspecs)}`;
    if (cache.has(key)) return cache.get(key);
    const drivers = definedFilters(dir, options);
    let answer;
    if (drivers === null) answer = { filters: null, error: 'git config could not be read' };
    else if (!drivers.length) answer = { filters: [] };
    else {
      const used = filtersInUse(dir, drivers, pathspecs, options);
      answer = used === null ? { filters: null, error: 'git attributes could not be read' } : { filters: used };
    }
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, answer);
    return answer;
  };
}

let defaultProbe = null;
/** The worker's one probe (its cache lives as long as the worker). */
export function defaultGitFilterProbe(cwd, pathspecs) {
  defaultProbe ||= createGitFilterProbe();
  return defaultProbe(cwd, pathspecs);
}

/**
 * Why a plan-mode git command is declined because of filters, or ''.
 * `words`: the command's words, program first (OAR's allow-list passed).
 */
export function planGitFilterRefusal(words, { cwd, probe = defaultGitFilterProbe } = {}) {
  if (!Array.isArray(words) || words[0] !== 'git') return '';
  const read = gitWorktreeRead(words.slice(1));
  if (!read) return '';
  const answer = probe(cwd, read.pathspecs);
  if (answer?.filters && !answer.filters.length) return '';
  const named = answer?.filters?.length ? answer.filters.map((name) => `filter.${name}`).join(', ') : `could not check (${answer?.error || 'no answer'})`;
  return `plan mode: this repository defines a git filter (${named}); use --cached or log/show`;
}
