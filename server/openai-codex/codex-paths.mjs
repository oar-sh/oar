// Where the openai-codex provider keeps Codex's state under the relay's data
// dir, one home per conversation:
//
//   <dataDir>/openai-codex/home/<conversationId>/   CODEX_HOME of that chat's
//       app-server (0700; Windows: an ACL for the relay user only). OAR writes
//       config.toml there before each spawn (codex-config.mjs); Codex writes
//       its rollouts (needed for thread/resume), SQLite state, logs and model
//       cache. Never auth.json (ephemeral credential store, no login), never
//       history.jsonl (history off), never the key or the tap token.
//
// One home per conversation: two chats never share SQLite files, resume reads
// the right rollouts, and purging a chat deletes one folder. State copies
// (oar-state-migration-service.mjs) leave every home out.
//
//   <dataDir>/openai-codex/plan/   the plan home: CODEX_HOME of the account
//       host and of every Codex chat on the ChatGPT plan (codex-account.mjs).
//       One auth.json (0600, Codex's file store) and one refresh token per
//       relay; never copied, never in a state copy or a backup.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { requireWindowsSystemTool, windowsOwnerOnlyAclArgs } from '../gemini-plan/agy-paths.mjs';

export const OPENAI_CODEX_DIR_NAME = 'openai-codex';
export const CODEX_HOME_DIR_NAME = 'home';
export const CODEX_PLAN_DIR_NAME = 'plan';
export const CODEX_CONFIG_FILE = 'config.toml';

// A conversation id as a single path segment: no separators, no dots only.
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function requireDataDir(dataDir) {
  const dir = String(dataDir || '');
  if (!dir || !path.isAbsolute(dir)) throw new Error('openai-codex: the data dir must be an absolute path');
  return dir;
}

function requireConversationId(conversationId) {
  const id = String(conversationId || '');
  if (!CONVERSATION_ID.test(id)) throw new Error('openai-codex: bad conversation id for a Codex home');
  return id;
}

export function openaiCodexRoot(dataDir) {
  return path.join(requireDataDir(dataDir), OPENAI_CODEX_DIR_NAME);
}

export function codexHomesDir(dataDir) {
  return path.join(openaiCodexRoot(dataDir), CODEX_HOME_DIR_NAME);
}

/** CODEX_HOME of one conversation. */
export function codexHomeFor(dataDir, conversationId) {
  return path.join(codexHomesDir(dataDir), requireConversationId(conversationId));
}

/** CODEX_HOME of the ChatGPT plan: the account host's and every plan chat's. */
export function codexPlanHome(dataDir) {
  return path.join(openaiCodexRoot(dataDir), CODEX_PLAN_DIR_NAME);
}

/**
 * Whether `candidate` is a Codex home folder or inside one, for any data dir:
 * an `openai-codex/home` or `openai-codex/plan` pair of path segments. State
 * copies skip such paths.
 */
export function isCodexPrivatePath(candidate) {
  const parts = path.resolve(String(candidate || '')).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 1) {
    if (parts[i] !== OPENAI_CODEX_DIR_NAME) continue;
    if (parts[i + 1] === CODEX_HOME_DIR_NAME || parts[i + 1] === CODEX_PLAN_DIR_NAME) return true;
  }
  return false;
}

function defaultRunAcl(args) {
  const result = spawnSync(requireWindowsSystemTool('icacls'), args, { windowsHide: true, encoding: 'utf8', shell: false });
  if (result.status !== 0) throw new Error(`icacls failed (${result.status})`);
}

/**
 * Creates (or tightens) the conversation's Codex home: 0700 for it and the
 * folders above it up to the data dir's openai-codex folder; on Windows the
 * owner-only ACL on the homes folder and the home. Returns the path.
 */
export function ensureCodexHome(dataDir, conversationId, {
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
  runAcl = defaultRunAcl,
} = {}) {
  const home = codexHomeFor(dataDir, conversationId);
  const chain = [openaiCodexRoot(dataDir), codexHomesDir(dataDir), home];
  for (const dir of chain) fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') {
    const user = String(env?.USERNAME || '').trim();
    if (!user) throw new Error('openai-codex: no USERNAME for the Codex home ACL');
    runAcl(windowsOwnerOnlyAclArgs(codexHomesDir(dataDir), user));
    runAcl(windowsOwnerOnlyAclArgs(home, user));
  } else {
    // mkdir's mode is masked by the umask and leaves an existing dir as it was.
    for (const dir of chain) fsImpl.chmodSync(dir, 0o700);
  }
  return home;
}

/**
 * Creates (or tightens) the plan home: 0700 for it and the openai-codex
 * folder; on Windows the owner-only ACL, which auth.json inherits. Returns the path.
 */
export function ensureCodexPlanHome(dataDir, {
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
  runAcl = defaultRunAcl,
} = {}) {
  const home = codexPlanHome(dataDir);
  const chain = [openaiCodexRoot(dataDir), home];
  for (const dir of chain) fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') {
    const user = String(env?.USERNAME || '').trim();
    if (!user) throw new Error('openai-codex: no USERNAME for the plan home ACL');
    runAcl(windowsOwnerOnlyAclArgs(home, user));
  } else {
    for (const dir of chain) fsImpl.chmodSync(dir, 0o700);
  }
  return home;
}

/** Deletes one conversation's Codex home (purge). True when it was there. */
export function removeCodexHome(dataDir, conversationId, { fsImpl = fs } = {}) {
  const home = codexHomeFor(dataDir, conversationId);
  if (!fsImpl.existsSync(home)) return false;
  fsImpl.rmSync(home, { recursive: true, force: true });
  return true;
}

/**
 * The system-wide Codex config files that would add settings OAR did not
 * write (managed config). The worker refuses to start while one exists
 * (`openai-codex.foreign_config`). Policies in the registry (Windows) or a
 * cloud requirement show in `app-server --print-startup-config` instead
 * (startupConfigProblem in codex-launch.mjs).
 */
export function codexForeignConfigPaths({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const data = String(env?.ProgramData || env?.PROGRAMDATA || '').trim() || 'C:\\ProgramData';
    return ['config.toml', 'requirements.toml', 'managed_config.toml'].map((name) => path.win32.join(data, 'OpenAI', 'Codex', name));
  }
  return ['/etc/codex/config.toml', '/etc/codex/requirements.toml', '/etc/codex/managed_config.toml'];
}

/** The first foreign config file present (system-wide, or a managed file in the home), or ''. */
export function findForeignCodexConfig({ home = '', platform = process.platform, env = process.env, fsImpl = fs } = {}) {
  const candidates = [...codexForeignConfigPaths({ platform, env })];
  if (home) for (const name of ['managed_config.toml', 'requirements.toml']) candidates.push(path.join(home, name));
  for (const candidate of candidates) {
    try {
      if (fsImpl.existsSync(candidate)) return candidate;
    } catch {}
  }
  return '';
}
