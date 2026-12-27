// Where OAR keeps what the gemini-plan provider needs under the relay's data
// dir, and the one place a path into agy's private home is joined.
//
//   <dataDir>/gemini-plan/home/    agy's private home (0700). OAR creates it and
//                                  never reads, lists or copies anything in it:
//                                  only agy writes there (its sign-in, config,
//                                  conversations). State copies leave it out.
//   <dataDir>/gemini-plan/usage-home/
//                                  HOME of "Check quota now" (agy usage has no
//                                  --gemini-dir and reads $HOME/.gemini): one
//                                  link, .gemini -> the private home (a junction
//                                  on Windows). Private like the home itself.
//   <dataDir>/gemini-plan/probe/   the empty cwd the status probe runs in.
//   <dataDir>/gemini-plan/bin/<version>-<platform>/
//                                  the read-only pinned copy (off by default).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { windowsSystemRoot, windowsSystemToolPath } from '../../shared/windows-system-tools.mjs';

export const GEMINI_PLAN_DIR_NAME = 'gemini-plan';
export const AGY_HOME_DIR_NAME = 'home';
export const AGY_USAGE_HOME_DIR_NAME = 'usage-home';
const AGY_DEFAULT_GEMINI_DIR = '.gemini';
const PROBE_DIR_NAME = 'probe';
const BIN_DIR_NAME = 'bin';

function requireDataDir(dataDir) {
  const dir = String(dataDir || '');
  if (!dir || !path.isAbsolute(dir)) throw new Error('gemini-plan: the data dir must be an absolute path');
  return dir;
}

export function geminiPlanRoot(dataDir) {
  return path.join(requireDataDir(dataDir), GEMINI_PLAN_DIR_NAME);
}

export function agyPrivateHome(dataDir) {
  return path.join(geminiPlanRoot(dataDir), AGY_HOME_DIR_NAME);
}

export function agyUsageHome(dataDir) {
  return path.join(geminiPlanRoot(dataDir), AGY_USAGE_HOME_DIR_NAME);
}

export function agyProbeDir(dataDir) {
  return path.join(geminiPlanRoot(dataDir), PROBE_DIR_NAME);
}

export function agyPinnedDir(dataDir, version, platformKey) {
  const name = `${String(version)}-${String(platformKey)}`;
  if (!/^[0-9A-Za-z._-]+$/.test(name) || name.includes('..')) throw new Error('gemini-plan: bad pinned dir name');
  return path.join(geminiPlanRoot(dataDir), BIN_DIR_NAME, name);
}

/**
 * Whether `candidate` is the private agy home or inside it, for any data dir:
 * a `gemini-plan/home` (or `gemini-plan/usage-home`, its door for agy usage)
 * pair of path segments. State copies skip such paths.
 */
export function isAgyPrivatePath(candidate) {
  const parts = path.resolve(String(candidate || '')).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 1) {
    if (parts[i] === GEMINI_PLAN_DIR_NAME && (parts[i + 1] === AGY_HOME_DIR_NAME || parts[i + 1] === AGY_USAGE_HOME_DIR_NAME)) return true;
  }
  return false;
}

/** icacls: drop inherited entries and grant only the relay user full control. */
export function windowsOwnerOnlyAclArgs(dir, user) {
  return [dir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`];
}

/**
 * %SystemRoot% (else %windir%) when it is a drive path (`X:\\...`), else
 * C:\\Windows. A UNC path (`\\\\host\\share`) or a rooted path without a drive
 * (`\\Windows`) is not taken: system tools are never run from a share.
 */
export function resolvedWindowsSystemRoot(env = process.env) {
  const root = windowsSystemRoot(env);
  return /^[A-Za-z]:\\/.test(root) ? root : 'C:\\Windows';
}

/**
 * A Windows system tool (icacls, attrib, whoami, powershell) by its full path
 * (shared windowsSystemToolPath), never by bare name: a bare name is looked
 * up in the cwd and on PATH first. A SystemRoot that is not a drive path
 * counts as C:\\Windows; a tool that is not where Windows keeps it throws
 * instead of falling back to the bare name.
 */
export function requireWindowsSystemTool(name, { env = process.env, existsImpl } = {}) {
  const full = windowsSystemToolPath(name, {
    env: { SystemRoot: resolvedWindowsSystemRoot(env) },
    ...(existsImpl ? { existsImpl } : {}),
  });
  if (!path.win32.isAbsolute(full)) throw new Error(`gemini-plan: ${name} was not found under the Windows system folder`);
  return full;
}

function defaultRunAcl(args) {
  const result = spawnSync(requireWindowsSystemTool('icacls'), args, { windowsHide: true, encoding: 'utf8', shell: false });
  if (result.status !== 0) throw new Error(`icacls failed (${result.status})`);
}

/**
 * Creates (or tightens) the private agy home: mode 0700 on POSIX, an ACL for
 * the relay user only on Windows. Writes nothing inside it except, on Windows,
 * the two profile folders agy's HOME override points at. Returns the path.
 */
export function ensureAgyPrivateHome(dataDir, {
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
  runAcl = defaultRunAcl,
} = {}) {
  const home = agyPrivateHome(dataDir);
  fsImpl.mkdirSync(geminiPlanRoot(dataDir), { recursive: true, mode: 0o700 });
  fsImpl.mkdirSync(home, { recursive: true, mode: 0o700 });
  if (platform === 'win32') {
    const user = String(env?.USERNAME || '').trim();
    if (!user) throw new Error('gemini-plan: no USERNAME for the private home ACL');
    runAcl(windowsOwnerOnlyAclArgs(home, user));
    fsImpl.mkdirSync(path.join(home, 'AppData', 'Roaming'), { recursive: true });
    fsImpl.mkdirSync(path.join(home, 'AppData', 'Local'), { recursive: true });
  } else {
    // mkdir's mode is masked by the umask and leaves an existing dir as it was.
    fsImpl.chmodSync(home, 0o700);
  }
  return home;
}

/**
 * Creates the quota check's HOME: a 0700 folder with `.gemini`, a link to
 * the private home (and on Windows the two profile folders), so `agy usage` (which has no
 * --gemini-dir) finds the sign-in acp keeps there. A link that points
 * elsewhere, or anything else by that name, is replaced. The folder itself is
 * never followed: a link or a file in its place is removed (not what it points
 * at) and a real folder made. Owner-only like the private home (0700, or the
 * relay user's ACL on Windows, where agy usage writes its profile folders
 * under it). Returns the path.
 */
export function ensureAgyUsageHome(dataDir, privateHome, {
  fsImpl = fs,
  platform = process.platform,
  env = process.env,
  runAcl = defaultRunAcl,
} = {}) {
  const usageHome = agyUsageHome(dataDir);
  const target = path.resolve(String(privateHome || ''));
  let existing = null;
  try {
    existing = fsImpl.lstatSync(usageHome);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) fsImpl.unlinkSync(usageHome);
  fsImpl.mkdirSync(usageHome, { recursive: true, mode: 0o700 });
  if (platform === 'win32') {
    const user = String(env?.USERNAME || '').trim();
    if (!user) throw new Error('gemini-plan: no USERNAME for the usage home ACL');
    runAcl(windowsOwnerOnlyAclArgs(usageHome, user));
    // The profile folders agy's env points at (buildAgyEnv, HOME override).
    fsImpl.mkdirSync(path.join(usageHome, 'AppData', 'Roaming'), { recursive: true });
    fsImpl.mkdirSync(path.join(usageHome, 'AppData', 'Local'), { recursive: true });
  } else {
    fsImpl.chmodSync(usageHome, 0o700);
  }
  const link = path.join(usageHome, AGY_DEFAULT_GEMINI_DIR);
  let current = null;
  try {
    current = fsImpl.lstatSync(link);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (current) {
    if (current.isSymbolicLink() && path.resolve(usageHome, fsImpl.readlinkSync(link)) === target) return usageHome;
    // A stale link or a folder an older usage run made: never followed, only removed.
    fsImpl.rmSync(link, { recursive: !current.isSymbolicLink(), force: true });
  }
  fsImpl.symlinkSync(target, link, platform === 'win32' ? 'junction' : 'dir');
  return usageHome;
}

/** Creates the probe's empty cwd. */
export function ensureAgyProbeDir(dataDir, { fsImpl = fs } = {}) {
  const dir = agyProbeDir(dataDir);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
