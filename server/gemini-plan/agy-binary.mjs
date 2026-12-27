// Finds the user's own agy install and verifies it before every spawn, fail
// closed: the file and its folder are not writable by group or other, the
// file's sha256 is the allow-list's binary hash for this platform, and (after
// spawn) agy's initialize answer names that row's version. OAR never runs an
// unverified binary, not even to ask its version.
//
// The only file reads of the gemini-plan host are here, and only of the agy
// binary itself (and its pinned copy). Nothing under agy's data dir is opened.
//
// Acquisition is the user's: Google's installer (Settings links it). A later
// opt-in download of the official release asset would hook in before
// locateAgy as one more candidate; it is not built.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  AGY_ACP_PROTOCOL_VERSION,
  GEMINI_PLAN_CODES,
  agyInstallCommand,
  agyPlatformKey,
  agyReleaseUrl,
  agyRequiredCpuFlags,
  agyPlatformListed,
  findAgyAllowEntry,
  supportedAgyVersions,
} from '../../shared/gemini-plan.mjs';
import { agyPinnedDir, requireWindowsSystemTool, resolvedWindowsSystemRoot } from './agy-paths.mjs';

const HASH_CHUNK_BYTES = 1 << 20;

function supportedText() {
  return `supported: ${supportedAgyVersions().join(', ')}`;
}

/**
 * What an agy_hash refusal tells the owner to do: the versions OAR takes,
 * each one's official release page, and Google's install command. Only
 * Google's own hosts are named.
 */
export function agyHashGuidance(platform = process.platform) {
  const pages = supportedAgyVersions().map((version) => `${version}: ${agyReleaseUrl(version)}`).join(', ');
  return `Install a supported agy (${pages}) or run Google's installer: ${agyInstallCommand(platform)}`;
}

function refusal(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/** The official install location of agy for this platform, or ''. */
export function defaultAgyInstallPath({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (platform === 'win32') {
    const local = String(env?.LOCALAPPDATA || '').trim();
    return local ? path.win32.join(local, 'agy', 'bin', 'agy.exe') : '';
  }
  return homedir ? path.posix.join(homedir, '.local', 'bin', 'agy') : '';
}

function isFile(fsImpl, candidate) {
  try {
    return fsImpl.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findOnPath({ env, platform, fsImpl }) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const rawPath = String(env?.PATH ?? env?.Path ?? '');
  const names = platform === 'win32' ? ['agy.exe'] : ['agy'];
  for (const dir of rawPath.split(platform === 'win32' ? ';' : ':')) {
    if (!dir || !pathImpl.isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = pathImpl.join(dir, name);
      if (isFile(fsImpl, candidate)) return candidate;
    }
  }
  return '';
}

/**
 * Locates agy: the Settings override when set (and then only it: a missing
 * override never falls back to another binary), else the official install
 * location, else PATH. Links are resolved to the real file.
 * @returns {{ found: true, path: string, realPath: string, source: 'setting'|'install'|'path' }
 *   | { found: false, path: string, source: string }}
 */
export function locateAgy({
  settingPath = '',
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  fsImpl = fs,
} = {}) {
  const resolve = (candidate, source) => {
    try {
      return { found: true, path: candidate, realPath: fsImpl.realpathSync(candidate), source };
    } catch {
      return { found: false, path: candidate, source };
    }
  };
  const override = String(settingPath || '').trim();
  if (override) {
    const pathImpl = platform === 'win32' ? path.win32 : path.posix;
    if (!pathImpl.isAbsolute(override) || !isFile(fsImpl, override)) return { found: false, path: override, source: 'setting' };
    return resolve(override, 'setting');
  }
  const installed = defaultAgyInstallPath({ platform, env, homedir });
  if (installed && isFile(fsImpl, installed)) return resolve(installed, 'install');
  const onPath = findOnPath({ env, platform, fsImpl });
  if (onPath) return resolve(onPath, 'path');
  return { found: false, path: '', source: 'none' };
}

// Windows ACLs are read as SDDL (`icacls <path> /save <file>`), never from
// icacls' display: the display names principals in the system language
// ("Everyone" is "Jeder" on a German Windows), SDDL names them by SID or by a
// fixed alias. A DACL is owner-only when every allow entry that carries a
// write, delete, ownership or permission-change right names the relay user,
// SYSTEM, Administrators, TrustedInstaller or CREATOR OWNER. Deny entries are
// ignored (an allow that a deny partly covers still counts), inherit-only
// entries count too, and anything unparsed counts as writable.
const SDDL_TRUSTED_WRITERS = new Set([
  'SY', 'S-1-5-18', // SYSTEM
  'BA', 'S-1-5-32-544', // Administrators
  'CO', 'S-1-3-0', // CREATOR OWNER (inherit-only: the creator of a child)
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', // TrustedInstaller
]);
const SDDL_RIGHTS = Object.freeze({
  GA: 0x10000000, GR: 0x80000000, GW: 0x40000000, GX: 0x20000000,
  RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000,
  CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
});
// Write data / add file, append / add folder, write EA, delete child, write
// attributes, delete, write DAC, write owner, maximum allowed, generic all/write.
const SDDL_WRITE_MASK = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x2000000 | 0x10000000 | 0x40000000;
const SDDL_ALLOW_TYPES = new Set(['A', 'OA', 'XA', 'ZA']);
const SDDL_DENY_TYPES = new Set(['D', 'OD', 'XD']);

function sddlRightsMask(rights) {
  const text = String(rights || '').trim().toUpperCase();
  if (/^0X[0-9A-F]+$/.test(text)) return Number.parseInt(text.slice(2), 16);
  if (!text || text.length % 2 !== 0) return null;
  let mask = 0;
  for (let i = 0; i < text.length; i += 2) {
    const bit = SDDL_RIGHTS[text.slice(i, i + 2)];
    if (bit === undefined) return null;
    mask |= bit;
  }
  return mask;
}

/**
 * Whether an SDDL DACL lets anyone but the relay user (`userSid`), SYSTEM,
 * Administrators, TrustedInstaller or CREATOR OWNER write, delete or re-permission
 * the object. A missing or null DACL, or an entry that does not parse, is writable.
 */
export function sddlGrantsUntrustedWrite(sddl, { userSid = '' } = {}) {
  // The first `D:` is the DACL's: owner and group parts (`O:BAG:DU`) hold none.
  const text = String(sddl || '');
  const dacl = /D:((?:P|AI|AR|NO_ACCESS_CONTROL)*)((?:\([^)]*\))*)/i.exec(text);
  if (!dacl || /NO_ACCESS_CONTROL/i.test(dacl[1])) return true;
  const rest = text.slice(dacl.index + dacl[0].length).trim();
  if (rest && !/^S:/i.test(rest)) return true; // a cut or malformed entry list
  const own = String(userSid || '').trim().toUpperCase();
  for (const [, ace] of dacl[2].matchAll(/\(([^)]*)\)/g)) {
    const fields = ace.split(';');
    if (fields.length < 6) return true;
    const type = fields[0].trim().toUpperCase();
    if (SDDL_DENY_TYPES.has(type)) continue;
    if (!SDDL_ALLOW_TYPES.has(type)) {
      if (/^(?:AU|AL|OU|OL|ML|SP|RA|XU|ZU)$/.test(type)) continue; // audit, label, policy entries grant nothing
      return true;
    }
    const mask = sddlRightsMask(fields[2]);
    if (mask === null) return true;
    if ((mask & SDDL_WRITE_MASK) === 0) continue;
    const sid = fields[5].trim().toUpperCase();
    if (SDDL_TRUSTED_WRITERS.has(sid) || (own && sid === own)) continue;
    return true;
  }
  return false;
}

/** The SDDL line of an `icacls /save` file (UTF-16LE; first line the name, then the SDDL). */
export function parseIcaclsSave(buffer) {
  let text = Buffer.isBuffer(buffer) ? buffer.toString('utf16le') : String(buffer || '');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part, index) => index > 0 && /^D:/i.test(part));
  if (!line) throw new Error('icacls /save gave no DACL');
  return line;
}

function defaultReadAcl(target) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-agy-acl-'));
  try {
    const out = path.join(dir, 'acl.txt');
    const result = spawnSync(requireWindowsSystemTool('icacls'), [target, '/save', out], { windowsHide: true, encoding: 'utf8', shell: false });
    if (result.status !== 0) throw new Error(`icacls failed (${result.status})`);
    return parseIcaclsSave(fs.readFileSync(out));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The owner of agy and of its folder: `icacls /save` writes only the DACL,
// so the owner comes from PowerShell's Get-Acl as SDDL (`O:<SID or alias>`),
// which names it by SID or a fixed alias in every system language. The owner
// may always rewrite the DACL, so it must be the relay user, SYSTEM,
// Administrators or TrustedInstaller (CREATOR OWNER means nothing as an
// owner). Anything else, or an owner that cannot be read, fails closed.
const SDDL_TRUSTED_OWNERS = new Set([
  'SY', 'S-1-5-18',
  'BA', 'S-1-5-32-544',
  'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
]);
export const AGY_OWNER_PATHS_ENV = 'OAR_AGY_OWNER_PATHS';
// One SDDL line per path, read from the environment (no path is ever part of
// the command text). Get-Acl is named with its module, so no other module on
// the path can stand in for it.
const OWNER_SCRIPT = "$ErrorActionPreference='Stop'; foreach ($p in ($env:" + AGY_OWNER_PATHS_ENV
  + " -split \"`n\")) { [Console]::Out.WriteLine((Microsoft.PowerShell.Security\\Get-Acl -LiteralPath $p).Sddl) }";

/** The owner of one SDDL string (`O:BA`, `O:S-1-5-21-…`), upper-cased, or '' when it has none. */
export function sddlOwner(sddl) {
  const match = /^O:([A-Z]{2}|S-1-[0-9]+(?:-[0-9]+)+)(?=G:|D:|S:|$)/i.exec(String(sddl || '').trim());
  return match ? match[1].toUpperCase() : '';
}

/** Whether an owner (from sddlOwner) is the relay user or a trusted system principal. */
export function agyOwnerTrusted(owner, { userSid = '' } = {}) {
  const value = String(owner || '').trim().toUpperCase();
  if (!value) return false;
  const own = String(userSid || '').trim().toUpperCase();
  return SDDL_TRUSTED_OWNERS.has(value) || (own !== '' && value === own);
}

/**
 * The PowerShell call that reads the owners of `targets`: full path, no
 * shell, paths in the environment. The child gets only the system root and
 * Windows PowerShell's own module folder, never the relay's environment: a
 * PowerShell 7 PSModulePath would make Windows PowerShell load the wrong
 * Security module, and the relay's variables are none of its business.
 */
export function windowsOwnerCommand(targets, { env = process.env, existsImpl } = {}) {
  return {
    command: requireWindowsSystemTool('powershell', { env, ...(existsImpl ? { existsImpl } : {}) }),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', OWNER_SCRIPT],
    options: {
      windowsHide: true,
      encoding: 'utf8',
      shell: false,
      env: windowsOwnerEnv(targets, env),
    },
  };
}

/** The whole environment of the owner read: four names, none from the parent but the system root. */
export function windowsOwnerEnv(targets, env = process.env) {
  const root = resolvedWindowsSystemRoot(env);
  return {
    SystemRoot: root,
    windir: root,
    PSModulePath: `${root}\\System32\\WindowsPowerShell\\v1.0\\Modules`,
    [AGY_OWNER_PATHS_ENV]: targets.join('\n'),
  };
}

/** Parses the PowerShell output: one owner per target, or throws. */
export function parseWindowsOwners(stdout, count) {
  const lines = String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== count) throw new Error('Get-Acl gave no owner for every path');
  return lines.map((line) => {
    const owner = sddlOwner(line);
    if (!owner) throw new Error('Get-Acl gave an SDDL without an owner');
    return owner;
  });
}

function defaultReadOwners(targets) {
  if (targets.some((target) => /[\r\n]/.test(target))) throw new Error('a path with a line break');
  const { command, args, options } = windowsOwnerCommand(targets);
  const result = spawnSync(command, args, options);
  if (result.status !== 0) throw new Error(`Get-Acl failed (${result.status})`);
  return parseWindowsOwners(result.stdout, targets.length);
}

let cachedUserSid = '';

/** The relay user's SID (`whoami /user`, CSV: the same in every system language). */
export function defaultWindowsUserSid() {
  if (cachedUserSid) return cachedUserSid;
  const result = spawnSync(requireWindowsSystemTool('whoami'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'utf8', shell: false });
  const sid = result.status === 0 ? /"(S-1-[0-9-]+)"\s*$/m.exec(String(result.stdout || ''))?.[1] : '';
  if (!sid) throw new Error('whoami gave no SID');
  cachedUserSid = sid;
  return sid;
}

function defaultPosixUid() {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

/**
 * The permission half of the gate: the file and its folder owned by the relay
 * user or root (on Windows: or SYSTEM, Administrators, TrustedInstaller),
 * writable only by their owner, and the file executable. Returns null when fine, else a refusal.
 */
export function checkAgyPermissions(realPath, {
  fsImpl = fs,
  platform = process.platform,
  readAcl = defaultReadAcl,
  readOwners = defaultReadOwners,
  userSid = defaultWindowsUserSid,
  userUid = defaultPosixUid,
} = {}) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const dir = pathImpl.dirname(realPath);
  let fileStat;
  let dirStat;
  try {
    fileStat = fsImpl.statSync(realPath);
    dirStat = fsImpl.statSync(dir);
  } catch {
    return refusal(GEMINI_PLAN_CODES.agyMissing, `agy was not found at ${realPath}`, { path: realPath });
  }
  if (!fileStat.isFile()) return refusal(GEMINI_PLAN_CODES.agyNotExecutable, `${realPath} is not a file`, { path: realPath });
  if (platform === 'win32') {
    let sid;
    try {
      sid = typeof userSid === 'function' ? userSid() : String(userSid || '');
    } catch {
      sid = '';
    }
    if (!/^S-1-[0-9-]+$/i.test(String(sid || ''))) {
      return refusal(GEMINI_PLAN_CODES.agyWritable, 'the relay user\'s SID could not be read, so the permissions of agy cannot be checked', { path: realPath });
    }
    let owners;
    try {
      owners = readOwners([realPath, dir]);
    } catch {
      owners = null;
    }
    if (!Array.isArray(owners) || owners.length !== 2) {
      return refusal(GEMINI_PLAN_CODES.agyWritable, `the owner of ${realPath} or its folder could not be read`, { path: realPath });
    }
    for (const [index, target] of [realPath, dir].entries()) {
      if (!agyOwnerTrusted(owners[index], { userSid: sid })) {
        return refusal(GEMINI_PLAN_CODES.agyWritable,
          `${target} is owned by another user (${owners[index] || 'unknown'}); its owner must be the relay user, SYSTEM, Administrators or TrustedInstaller`,
          { path: target });
      }
    }
    for (const target of [realPath, dir]) {
      let acl;
      try {
        acl = readAcl(target);
      } catch {
        return refusal(GEMINI_PLAN_CODES.agyWritable, `the permissions of ${target} could not be read`, { path: target });
      }
      if (sddlGrantsUntrustedWrite(acl, { userSid: sid })) {
        return refusal(GEMINI_PLAN_CODES.agyWritable, `${target} is writable by other users; remove that write permission`, { path: target });
      }
    }
    return null;
  }
  // The owner may chmod at will, so it must be the relay user or root.
  let uid;
  try {
    uid = typeof userUid === 'function' ? userUid() : userUid;
  } catch {
    uid = undefined;
  }
  if (!Number.isInteger(uid) || uid < 0) {
    return refusal(GEMINI_PLAN_CODES.agyWritable, 'the relay user\'s uid could not be read, so the owner of agy cannot be checked', { path: realPath });
  }
  for (const [target, stat] of [[realPath, fileStat], [dir, dirStat]]) {
    if (stat.uid !== uid && stat.uid !== 0) {
      return refusal(GEMINI_PLAN_CODES.agyWritable,
        `${target} is owned by another user (uid ${stat.uid}); its owner must be the relay user or root`,
        { path: target });
    }
  }
  for (const [target, stat] of [[realPath, fileStat], [dir, dirStat]]) {
    if ((stat.mode & 0o022) !== 0) {
      return refusal(GEMINI_PLAN_CODES.agyWritable, `${target} is writable by group or other; run chmod go-w on it`, { path: target });
    }
  }
  if ((fileStat.mode & 0o111) === 0) {
    return refusal(GEMINI_PLAN_CODES.agyNotExecutable, `${realPath} is not executable`, { path: realPath });
  }
  try {
    fsImpl.accessSync(realPath, fs.constants.X_OK);
  } catch {
    return refusal(GEMINI_PLAN_CODES.agyNotExecutable, `${realPath} is not executable for the relay user`, { path: realPath });
  }
  return null;
}

/** sha256 of a file, read in chunks. */
export function sha256File(file, { fsImpl = fs } = {}) {
  const hash = crypto.createHash('sha256');
  const fd = fsImpl.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(HASH_CHUNK_BYTES);
    for (;;) {
      const read = fsImpl.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * A hash cache keyed by path and dev+ino+size+mtime+ctime: any of them
 * changing (an update, a reinstall, a touched file, a write that set the
 * mtime back) means a fresh hash.
 */
export function createAgyHashCache({ hashFile = sha256File } = {}) {
  const entries = new Map();
  return {
    hash(file, stat, opts) {
      const key = `${stat.dev}:${stat.ino}:${stat.size}:${Number(stat.mtimeMs)}:${Number(stat.ctimeMs)}`;
      const hit = entries.get(file);
      if (hit && hit.key === key) return hit.digest;
      const digest = hashFile(file, opts);
      entries.set(file, { key, digest });
      return digest;
    },
    clear() { entries.clear(); },
  };
}

const defaultHashCache = createAgyHashCache();

/**
 * Verifies one agy file: permissions, then the hash against the allow-list.
 * @returns {{ ok: true, path: string, entry: object, platformKey: string }
 *   | { ok: false, code: string, message: string, path?: string }}
 */
export function verifyAgyFile(realPath, {
  fsImpl = fs,
  platform = process.platform,
  arch = process.arch,
  readAcl,
  readOwners,
  userSid,
  hashCache = defaultHashCache,
  allowList,
  readCpuinfo,
} = {}) {
  const platformKey = agyPlatformKey(platform, arch);
  const permissions = checkAgyPermissions(realPath, {
    fsImpl, platform, ...(readAcl ? { readAcl } : {}), ...(readOwners ? { readOwners } : {}), ...(userSid ? { userSid } : {}),
  });
  if (permissions) return permissions;
  if (!platformKey || !agyPlatformListed(platformKey, ...(allowList ? [allowList] : []))) {
    return refusal(GEMINI_PLAN_CODES.agyHash,
      `OAR has no verified agy build for ${platformKey || `${platform}/${arch}`} yet (${supportedText()})`, { path: realPath });
  }
  let digest;
  try {
    digest = hashCache.hash(realPath, fsImpl.statSync(realPath), { fsImpl });
  } catch {
    return refusal(GEMINI_PLAN_CODES.agyNotExecutable, `${realPath} could not be read`, { path: realPath });
  }
  const entry = findAgyAllowEntry(digest, platformKey, ...(allowList ? [allowList] : []));
  if (!entry) {
    return refusal(GEMINI_PLAN_CODES.agyHash,
      `this agy build is not on OAR's list (${supportedText()}); if agy was updated, that version is not supported by OAR yet. ${agyHashGuidance(platform)}`,
      { path: realPath });
  }
  const cpu = checkAgyCpu(entry, { platform, ...(readCpuinfo ? { readCpuinfo } : {}) });
  if (cpu) return { ...cpu, path: realPath };
  return { ok: true, path: realPath, entry, platformKey };
}

function runIcacls(args) {
  const result = spawnSync(requireWindowsSystemTool('icacls'), args, { windowsHide: true, encoding: 'utf8', shell: false });
  if (result.status !== 0) throw new Error(`icacls failed (${result.status})`);
}

/** Windows `principal` is `*<SID>`: the file and its folder get read and execute for it alone, the file the read-only attribute. */
function defaultMarkReadOnlyWindows(target, principal) {
  spawnSync(requireWindowsSystemTool('attrib'), ['+R', target], { windowsHide: true, shell: false });
  runIcacls([target, '/inheritance:r', '/grant:r', `${principal}:(RX)`]);
  runIcacls([path.dirname(target), '/inheritance:r', '/grant:r', `${principal}:(RX)`]);
}

/** Undoes defaultMarkReadOnlyWindows so a wrong copy can be replaced (the owner may always rewrite an ACL). */
function defaultUnlockWindows(target, principal, { fsImpl = fs } = {}) {
  const dir = path.dirname(target);
  if (fsImpl.existsSync(dir)) runIcacls([dir, '/grant:r', `${principal}:(OI)(CI)(F)`]);
  if (fsImpl.existsSync(target)) {
    spawnSync(requireWindowsSystemTool('attrib'), ['-R', target], { windowsHide: true, shell: false });
    runIcacls([target, '/grant:r', `${principal}:(F)`]);
  }
}

/**
 * The read-only pinned copy of a verified install (Settings switch, off by
 * default): `<dataDir>/gemini-plan/bin/<version>-<platform>/agy[.exe]`, folder
 * and file 0555 (Windows: read-only attribute, and file and folder ACLs with
 * read and execute for the relay user only). An existing copy is reused only
 * when it has the right hash and passes the permission check; else it is
 * replaced. The copy is checked again after it is written.
 */
export function ensureAgyPinnedCopy(verified, dataDir, {
  fsImpl = fs,
  platform = process.platform,
  hashCache = defaultHashCache,
  readAcl,
  readOwners,
  userSid = defaultWindowsUserSid,
  markReadOnlyWindows = defaultMarkReadOnlyWindows,
  unlockWindows = defaultUnlockWindows,
} = {}) {
  const { entry, platformKey } = verified;
  const dir = agyPinnedDir(dataDir, entry.version, platformKey);
  const target = path.join(dir, platform === 'win32' ? 'agy.exe' : 'agy');
  const sid = platform === 'win32' ? String(typeof userSid === 'function' ? userSid() : userSid || '').trim() : '';
  if (platform === 'win32' && !/^S-1-[0-9-]+$/i.test(sid)) throw new Error('gemini-plan: no user SID for the pinned copy ACL');
  const intact = () => {
    try {
      const stat = fsImpl.statSync(target);
      if (!stat.isFile() || hashCache.hash(target, stat, { fsImpl }) !== entry.binarySha256) return false;
      return checkAgyPermissions(target, {
        fsImpl, platform, ...(readAcl ? { readAcl } : {}), ...(readOwners ? { readOwners } : {}), userSid: sid,
      }) === null;
    } catch {
      return false;
    }
  };
  if (intact()) return target;
  if (platform === 'win32') {
    unlockWindows(target, `*${sid}`, { fsImpl });
  } else {
    try { fsImpl.chmodSync(dir, 0o700); } catch {}
    try { fsImpl.chmodSync(target, 0o700); } catch {}
  }
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fsImpl.rmSync(target, { force: true });
  fsImpl.copyFileSync(verified.path, target, fs.constants.COPYFILE_EXCL);
  if (platform === 'win32') {
    markReadOnlyWindows(target, `*${sid}`);
  } else {
    fsImpl.chmodSync(target, 0o555);
    fsImpl.chmodSync(dir, 0o555);
  }
  if (!intact()) throw new Error('gemini-plan: the pinned copy does not match its hash or is writable');
  return target;
}

/**
 * The whole gate in one call: locate, verify, pinned copy when switched on.
 * @returns {{ ok: true, command: string, installPath: string, entry: object, platformKey: string, pinned: boolean, source: string }
 *   | { ok: false, code: string, message: string, path?: string }}
 */
export function resolveAgyBinary({
  settingPath = '',
  pinCopy = false,
  dataDir = '',
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  homedir = os.homedir(),
  fsImpl = fs,
  readAcl,
  readOwners,
  userSid,
  hashCache,
  allowList,
  readCpuinfo,
  pinnedCopy = ensureAgyPinnedCopy,
} = {}) {
  const located = locateAgy({ settingPath, env, platform, homedir, fsImpl });
  if (!located.found) {
    const where = located.source === 'setting' ? ` at ${located.path}` : '';
    return refusal(GEMINI_PLAN_CODES.agyMissing, `agy was not found${where}; install it with Google's installer (see Settings)`,
      located.path ? { path: located.path } : {});
  }
  const aclOptions = { ...(readAcl ? { readAcl } : {}), ...(readOwners ? { readOwners } : {}), ...(userSid ? { userSid } : {}) };
  const verified = verifyAgyFile(located.realPath, {
    fsImpl, platform, arch, allowList, ...aclOptions, ...(hashCache ? { hashCache } : {}), ...(readCpuinfo ? { readCpuinfo } : {}),
  });
  if (!verified.ok) return verified;
  let command = verified.path;
  if (pinCopy) {
    try {
      command = pinnedCopy(verified, dataDir, { fsImpl, platform, ...aclOptions, ...(hashCache ? { hashCache } : {}) });
    } catch (error) {
      return refusal(GEMINI_PLAN_CODES.agyNotExecutable, `the read-only copy of agy could not be made: ${error?.message || error}`,
        { path: verified.path });
    }
  }
  return {
    ok: true,
    command,
    installPath: verified.path,
    entry: verified.entry,
    platformKey: verified.platformKey,
    pinned: !!pinCopy,
    source: located.source,
  };
}

/**
 * The version half of the gate, after spawn: agy's initialize answer must name
 * the allow-list row's version and protocol version 1.
 */
export function checkAgentInfo(initializeResult, entry) {
  const found = String(initializeResult?.agentInfo?.version || '').trim();
  const protocol = initializeResult?.protocolVersion;
  if (!entry || found !== entry.version || protocol !== AGY_ACP_PROTOCOL_VERSION) {
    const what = found ? `agy ${found}` : 'an agy build without a version';
    return refusal(GEMINI_PLAN_CODES.agyUnsupported,
      `${what} is not supported by OAR (${supportedText()}${protocol !== AGY_ACP_PROTOCOL_VERSION ? `, protocol ${protocol}` : ''})`,
      { found: found || null });
  }
  return { ok: true, version: found };
}

// What agy's Go runtime prints when its build needs an instruction the CPU
// lacks: "This binary was compiled with pclmul enabled, but this feature is
// not available on this processor (go/sigill-fail-fast)", then SIGILL.
const CPU_UNSUPPORTED_PATTERN = /compiled with \w+ enabled, but this feature is not available on this processor|go\/sigill-fail-fast/i;
const SIGILL_EXIT_CODE = 132;

const AGY_CPU_NEEDS = 'this agy build needs CPU instructions this machine\'s processor does not have (PCLMUL, among others; a newer x86-64 CPU)';
export const AGY_CPU_UNSUPPORTED_MESSAGE = `${AGY_CPU_NEEDS} (agy stopped at start with SIGILL)`;

/**
 * A verified agy that stopped right after it started, as a refusal when the
 * cause is the CPU (a SIGILL exit, a shell's 128+4, or agy's own line on
 * stderr); null for any other exit.
 * @param {{ code?: number|null, signal?: string|null, stderr?: string }} exit
 */
export function classifyAgyExit({ code = null, signal = null, stderr = '' } = {}) {
  if (signal === 'SIGILL' || code === SIGILL_EXIT_CODE || CPU_UNSUPPORTED_PATTERN.test(String(stderr || ''))) {
    return refusal(GEMINI_PLAN_CODES.cpuUnsupported, AGY_CPU_UNSUPPORTED_MESSAGE);
  }
  return null;
}

/** /proc/cpuinfo's text, or '' when it cannot be read. */
export function readLinuxCpuinfo(fsImpl = fs) {
  try {
    return String(fsImpl.readFileSync('/proc/cpuinfo', 'utf8'));
  } catch {
    return '';
  }
}

/**
 * Before the spawn, on Linux: the CPU flags an allow-listed build needs,
 * against the first `flags` line of /proc/cpuinfo. A refusal when one is
 * missing; null when all are there, when the build needs none, on another
 * platform, or when cpuinfo has no flags line (then the SIGILL exit mapping
 * still answers).
 */
export function checkAgyCpu(entry, { platform = process.platform, readCpuinfo = readLinuxCpuinfo } = {}) {
  const needed = agyRequiredCpuFlags(entry);
  if (!needed.length || platform !== 'linux') return null;
  const line = String(readCpuinfo() || '').split('\n').find((row) => /^flags\s*:/.test(row));
  if (!line) return null;
  const flags = new Set(line.slice(line.indexOf(':') + 1).trim().split(/\s+/));
  const missing = needed.filter((flag) => !flags.has(flag));
  if (!missing.length) return null;
  return refusal(GEMINI_PLAN_CODES.cpuUnsupported, `${AGY_CPU_NEEDS} (missing: ${missing.join(', ')})`, { missing });
}

/** A failed spawn of a verified agy, as a refusal code. */
export function classifySpawnError(error) {
  const code = String(error?.code || '');
  if (code === 'ENOENT') return refusal(GEMINI_PLAN_CODES.agyMissing, 'agy is gone (it was moved or removed)');
  if (code === 'EACCES' || code === 'ENOEXEC' || code === 'EPERM') {
    return refusal(GEMINI_PLAN_CODES.agyNotExecutable,
      `agy could not be started (${code}: a noexec mount, a wrong architecture or missing permissions)`);
  }
  return refusal(GEMINI_PLAN_CODES.agyNotExecutable, `agy could not be started (${code || error?.message || 'unknown error'})`);
}
