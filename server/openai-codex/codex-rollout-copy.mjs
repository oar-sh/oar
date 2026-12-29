// Copies one Codex thread's rollout file from the home of one billing mode
// to the home of the other (the billing switch of a Codex chat,
// services/codex-billing-switch-service.mjs), so the worker of the other mode
// can resume the thread (`thread/resume` reads it from its own CODEX_HOME).
//
// The two homes (codex-paths.mjs): the chat's own home for the API key, the
// shared plan home for the ChatGPT plan. Codex keeps a thread's rollout under
// `<home>/sessions/`, in dated folders, as a file whose name ends in
// `-<threadId>.jsonl`.
//
// What this module will and will not do:
// - It copies exactly one regular file, the thread's rollout. Never auth.json,
//   never config.toml, never a folder, never anything outside `sessions/`.
// - The thread id is checked for its shape before it goes into any path or
//   pattern: one path segment of letters, digits, `_` and `-`.
// - Source and target are resolved inside the two homes. Links are never
//   followed: a link on the way (the home, `sessions`, a dated folder, the
//   file) refuses the copy, and so does a resolved path that leaves the home.
// - More than one file for the thread refuses the copy; none is picked.
// - The copy is written to a temporary file (0600, created exclusively) and
//   renamed into place; folders it makes are 0700. On Windows the homes carry
//   an owner-only ACL (ensureCodexHome, ensureCodexPlanHome) that new files
//   and folders inherit.
// - Errors name a code and a fixed text: no path, no file content.
import fs from 'node:fs';
import path from 'node:path';

import { CODEX_PLAN_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { codexHomeFor, codexPlanHome, ensureCodexHome, ensureCodexPlanHome } from './codex-paths.mjs';

export const CODEX_SESSIONS_DIR_NAME = 'sessions';
export const CODEX_ROLLOUT_SUFFIX = '.jsonl';
// Folders under sessions/ are year/month/day: nothing deeper is read.
const MAX_DEPTH = 4;
// A home with more entries than this under sessions/ is not searched further.
const MAX_ENTRIES = 200_000;

export const CODEX_ROLLOUT_CODES = Object.freeze({
  badThread: 'CODEX_ROLLOUT_BAD_THREAD',
  badMode: 'CODEX_ROLLOUT_BAD_MODE',
  missing: 'CODEX_ROLLOUT_MISSING',
  ambiguous: 'CODEX_ROLLOUT_AMBIGUOUS',
  outside: 'CODEX_ROLLOUT_OUTSIDE_HOME',
  failed: 'CODEX_ROLLOUT_COPY_FAILED',
});

const TEXTS = Object.freeze({
  [CODEX_ROLLOUT_CODES.badThread]: 'The chat\'s Codex thread id is not a thread id.',
  [CODEX_ROLLOUT_CODES.badMode]: 'A Codex chat runs on the ChatGPT plan or on the API key.',
  [CODEX_ROLLOUT_CODES.missing]: 'The chat\'s Codex thread has no rollout file in its home.',
  [CODEX_ROLLOUT_CODES.ambiguous]: 'The chat\'s Codex thread has more than one rollout file in its home.',
  [CODEX_ROLLOUT_CODES.outside]: 'The chat\'s Codex rollout does not lie inside its Codex home.',
  [CODEX_ROLLOUT_CODES.failed]: 'The chat\'s Codex rollout could not be copied.',
});

export class CodexRolloutError extends Error {
  constructor(code) {
    super(TEXTS[code] || TEXTS[CODEX_ROLLOUT_CODES.failed]);
    this.name = 'CodexRolloutError';
    this.code = TEXTS[code] ? code : CODEX_ROLLOUT_CODES.failed;
  }
}

// One path segment: no separator, no dot, no colon.
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** The thread id when it has a thread id's shape, else ''. */
export function codexThreadIdForPath(threadId) {
  const id = typeof threadId === 'string' ? threadId : '';
  return THREAD_ID.test(id) ? id : '';
}

function requireThreadId(threadId) {
  const id = codexThreadIdForPath(threadId);
  if (!id) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.badThread);
  return id;
}

/** The Codex home of a billing mode ('codex-plan' | 'openai-codex') for a chat. */
export function codexBillingHome(dataDir, conversationId, mode) {
  if (mode === CODEX_PLAN_PROVIDER_ID) return codexPlanHome(dataDir);
  if (mode === OPENAI_CODEX_PROVIDER_ID) return codexHomeFor(dataDir, conversationId);
  throw new CodexRolloutError(CODEX_ROLLOUT_CODES.badMode);
}

function lstatOrNull(fsImpl, target) {
  try { return fsImpl.lstatSync(target); } catch { return null; }
}

// A real folder (no link) whose resolved path is the one asked for.
function requireRealDir(fsImpl, pathImpl, dir, root) {
  const stat = lstatOrNull(fsImpl, dir);
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
  requireInside(fsImpl, pathImpl, dir, root);
  return true;
}

function isInside(pathImpl, candidate, root) {
  const relative = pathImpl.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !pathImpl.isAbsolute(relative));
}

// The resolved path stays inside the resolved root (a link or a junction on
// the way would lead elsewhere).
function requireInside(fsImpl, pathImpl, candidate, root) {
  let realRoot = '';
  let real = '';
  try {
    realRoot = fsImpl.realpathSync(root);
    real = fsImpl.realpathSync(candidate);
  } catch {
    throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
  }
  if (!isInside(pathImpl, real, realRoot)) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
}

/**
 * The thread's rollout inside `home`: `{ file, relative }` (`relative`: its
 * path segments under the home), or null when the home has none. Throws a
 * CodexRolloutError for a bad id, for more than one file and for a link.
 */
export function findCodexRollout(home, threadId, { fsImpl = fs, pathImpl = path } = {}) {
  const id = requireThreadId(threadId);
  const wanted = `-${id}${CODEX_ROLLOUT_SUFFIX}`;
  const homeStat = lstatOrNull(fsImpl, home);
  if (!homeStat) return null;
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
  const sessions = pathImpl.join(home, CODEX_SESSIONS_DIR_NAME);
  if (!requireRealDir(fsImpl, pathImpl, sessions, home)) return null;
  const found = [];
  let seen = 0;
  const walk = (dir, segments) => {
    let entries = [];
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      throw new CodexRolloutError(CODEX_ROLLOUT_CODES.failed);
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > MAX_ENTRIES) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.failed);
      const name = String(entry.name || '');
      const isMatch = name.endsWith(wanted);
      if (entry.isSymbolicLink()) {
        // A link is never followed; one under the thread's name is refused.
        if (isMatch) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
        continue;
      }
      if (entry.isDirectory()) {
        if (segments.length < MAX_DEPTH) walk(pathImpl.join(dir, name), [...segments, name]);
        continue;
      }
      if (isMatch && entry.isFile()) found.push([...segments, name]);
    }
  };
  walk(sessions, [CODEX_SESSIONS_DIR_NAME]);
  if (!found.length) return null;
  if (found.length > 1) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.ambiguous);
  const relative = found[0];
  const file = pathImpl.join(home, ...relative);
  const stat = lstatOrNull(fsImpl, file);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
  requireInside(fsImpl, pathImpl, file, home);
  return { file, relative };
}

function ensureHomeOf(mode, dataDir, conversationId, options) {
  return mode === CODEX_PLAN_PROVIDER_ID
    ? ensureCodexPlanHome(dataDir, options)
    : ensureCodexHome(dataDir, conversationId, options);
}

// Folders under the home for the copy, each a real folder, 0700.
function ensureFolders(fsImpl, pathImpl, home, segments, platform) {
  let dir = home;
  for (const segment of segments) {
    dir = pathImpl.join(dir, segment);
    const stat = lstatOrNull(fsImpl, dir);
    if (!stat) {
      fsImpl.mkdirSync(dir, { mode: 0o700 });
      if (platform !== 'win32') fsImpl.chmodSync(dir, 0o700);
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
    }
    requireInside(fsImpl, pathImpl, dir, home);
  }
  return dir;
}

/**
 * Copies the thread's rollout from the home of `from` to the home of `to`
 * (each 'codex-plan' or 'openai-codex'), to the same place under it.
 * Returns `{ copied: true, remove() }`; `remove()` deletes what this call
 * wrote (a failed switch), and nothing else. Throws a CodexRolloutError.
 *
 * A rollout of the thread already in the target home (an earlier switch) is
 * replaced: the source is the thread as it stands now.
 */
export function copyCodexRollout({
  dataDir,
  conversationId,
  threadId,
  from,
  to,
  fsImpl = fs,
  pathImpl = path,
  platform = process.platform,
  env = process.env,
  runAcl = undefined,
  pid = process.pid,
} = {}) {
  const id = requireThreadId(threadId);
  if (from === to) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.badMode);
  let sourceHome = '';
  let targetHome = '';
  try {
    sourceHome = codexBillingHome(dataDir, conversationId, from);
    codexBillingHome(dataDir, conversationId, to);
  } catch (error) {
    if (error instanceof CodexRolloutError) throw error;
    throw new CodexRolloutError(CODEX_ROLLOUT_CODES.failed);
  }
  const source = findCodexRollout(sourceHome, id, { fsImpl, pathImpl });
  if (!source) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.missing);
  let temp = '';
  try {
    targetHome = ensureHomeOf(to, dataDir, conversationId, { fsImpl, platform, env, ...(runAcl ? { runAcl } : {}) });
    const homeStat = lstatOrNull(fsImpl, targetHome);
    if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory()) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
    // An older copy of the thread in the target home, under any date.
    const stale = findCodexRollout(targetHome, id, { fsImpl, pathImpl });
    const folder = ensureFolders(fsImpl, pathImpl, targetHome, source.relative.slice(0, -1), platform);
    const name = source.relative[source.relative.length - 1];
    const target = pathImpl.join(folder, name);
    const targetStat = lstatOrNull(fsImpl, target);
    if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isFile())) throw new CodexRolloutError(CODEX_ROLLOUT_CODES.outside);
    temp = pathImpl.join(folder, `.${name}.${pid}.${Date.now()}.tmp`);
    // COPYFILE_EXCL: the temporary name must be new, so no link is written through.
    fsImpl.copyFileSync(source.file, temp, fs.constants.COPYFILE_EXCL);
    if (platform !== 'win32') fsImpl.chmodSync(temp, 0o600);
    fsImpl.renameSync(temp, target);
    temp = '';
    if (stale && stale.file !== target) {
      try { fsImpl.rmSync(stale.file, { force: true }); } catch {}
    }
    return {
      copied: true,
      remove() {
        try {
          const stat = lstatOrNull(fsImpl, target);
          if (stat && stat.isFile() && !stat.isSymbolicLink()) fsImpl.rmSync(target, { force: true });
          return true;
        } catch {
          return false;
        }
      },
    };
  } catch (error) {
    if (temp) {
      try { fsImpl.rmSync(temp, { force: true }); } catch {}
    }
    if (error instanceof CodexRolloutError) throw error;
    throw new CodexRolloutError(CODEX_ROLLOUT_CODES.failed);
  }
}
