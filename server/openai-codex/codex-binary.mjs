// Verifies the pinned Codex build before every spawn, fail closed. The build
// is the platform package the agent-SDK store installed (pins folder
// server/agent-sdks/codex/); OAR never runs a `codex` from PATH or from the
// user's own install, and has no override for it.
//
// The gate, in order:
//   1. a ready store folder (else `.sdk_missing`) and an allow-list row for
//      this version and platform (else `.unsupported`);
//   2. the vendor folder lies inside the store folder after links are
//      resolved, and holds exactly the files of the row: no file missing, no
//      file more, no link, nothing but files and folders (`.hash`);
//   3. permissions (`.writable`, `.not_executable`): on POSIX every file and
//      folder of the vendor tree is owned by the relay user or root and not
//      writable by group or other, and the entrypoint is executable; on
//      Windows the entrypoint and its folder pass the agy ACL check (owner and
//      DACL by SID, gemini-plan/agy-binary.mjs);
//   4. every file's sha256 equals the row's (`.hash`), hashes cached by
//      dev+ino+size+mtime+ctime, so a touched file is hashed again
//      (createCodexHashCache: never for a file changed within the file
//      system's timestamp granularity of the hash);
//   5. after `initialize`, the version in its userAgent equals the row's
//      (`.version`, checkCodexVersion).
import fs from 'node:fs';
import path from 'node:path';

import {
  OPENAI_CODEX_CODES,
  OPENAI_CODEX_VERSION,
  codexPlatformKey,
  codexVendorRel,
  codexVersionFromUserAgent,
  findCodexAllowEntry,
  supportedCodexVersions,
} from '../../shared/openai-codex.mjs';
import { GEMINI_PLAN_CODES } from '../../shared/gemini-plan.mjs';
import { checkAgyPermissions, sha256File } from '../gemini-plan/agy-binary.mjs';
import { tServer } from '../i18n.mjs';

/** Settings' code for the not-installed sentence (SRV-ERRORS-UI); sends keep checking `code`. */
export const OPENAI_CODEX_NOT_INSTALLED_CODE = 'OPENAI_CODEX_NOT_INSTALLED';

function refusal(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

const CODE_FROM_AGY = Object.freeze({
  [GEMINI_PLAN_CODES.agyMissing]: OPENAI_CODEX_CODES.sdkMissing,
  [GEMINI_PLAN_CODES.agyWritable]: OPENAI_CODEX_CODES.writable,
  [GEMINI_PLAN_CODES.agyNotExecutable]: OPENAI_CODEX_CODES.notExecutable,
});

function fromAgyRefusal(result) {
  return refusal(CODE_FROM_AGY[result.code] || OPENAI_CODEX_CODES.writable,
    String(result.message || '').replace(/\bagy\b/g, 'Codex'), result.path ? { path: result.path } : {});
}

function isInside(child, parent, pathImpl) {
  const rel = pathImpl.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !pathImpl.isAbsolute(rel));
}

/** Every entry under `dir` as forward-slash relative paths; throws on a link or a special file. */
function listTree(dir, fsImpl, pathImpl) {
  const files = [];
  const dirs = [];
  const walk = (abs, rel) => {
    for (const entry of fsImpl.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = pathImpl.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw Object.assign(new Error(`${childRel} is a link`), { rel: childRel });
      if (entry.isDirectory()) {
        dirs.push(childRel);
        walk(childAbs, childRel);
      } else if (entry.isFile()) {
        files.push(childRel);
      } else {
        throw Object.assign(new Error(`${childRel} is not a file`), { rel: childRel });
      }
    }
  };
  walk(dir, '');
  return { files: files.sort(), dirs };
}

function defaultUid() {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

function checkPosixTree(vendorDir, tree, { fsImpl, pathImpl, uid }) {
  for (const rel of ['', ...tree.dirs, ...tree.files]) {
    const target = rel ? pathImpl.join(vendorDir, ...rel.split('/')) : vendorDir;
    let stat;
    try { stat = fsImpl.statSync(target); } catch {
      return refusal(OPENAI_CODEX_CODES.sdkMissing, `${target} could not be read`, { path: target });
    }
    if (stat.uid !== uid && stat.uid !== 0) {
      return refusal(OPENAI_CODEX_CODES.writable, `${target} is owned by another user (uid ${stat.uid}); reinstall the Codex engine in Settings → Providers → OpenAI API`, { path: target });
    }
    if ((stat.mode & 0o022) !== 0) {
      return refusal(OPENAI_CODEX_CODES.writable, `${target} is writable by group or other; reinstall the Codex engine in Settings → Providers → OpenAI API`, { path: target });
    }
  }
  return null;
}

// File systems with one-second timestamps leave dev+ino+size+mtime+ctime
// unchanged by a same-size rewrite within that second. A hash is kept only
// when the file's last change lies this far before the moment it was hashed
// (Git's "racy" rule), so such a rewrite is always hashed again.
export const CODEX_HASH_SETTLED_MS = 2000;

/** A hash cache keyed by path and dev+ino+size+mtime+ctime that never keeps a hash of a just-changed file. */
export function createCodexHashCache({ hashFile = sha256File, now = () => Date.now() } = {}) {
  const entries = new Map();
  return {
    hash(file, stat, opts) {
      const key = `${stat.dev}:${stat.ino}:${stat.size}:${Number(stat.mtimeMs)}:${Number(stat.ctimeMs)}`;
      const hit = entries.get(file);
      if (hit && hit.key === key) return hit.digest;
      const hashedAt = now();
      const digest = hashFile(file, opts);
      if (hashedAt - Math.max(Number(stat.mtimeMs), Number(stat.ctimeMs)) >= CODEX_HASH_SETTLED_MS) entries.set(file, { key, digest });
      else entries.delete(file);
      return digest;
    },
    clear() { entries.clear(); },
  };
}

const defaultHashCache = createCodexHashCache();

/**
 * @param {object} opts
 * @param {string|null} opts.storeDir the ready store folder of the codex pin (findReadyAgentSdkDir), or null
 * @returns {{ ok: true, command: string, vendorDir: string, pathDir: string, resourcesDir: string, entry: object, platformKey: string }
 *   | { ok: false, code: string, message: string, path?: string }}
 */
export function resolveCodexBinary({
  storeDir,
  version = OPENAI_CODEX_VERSION,
  platform = process.platform,
  arch = process.arch,
  fsImpl = fs,
  hashCache = defaultHashCache,
  allowList,
  readAcl,
  readOwners,
  userSid,
  userUid = defaultUid,
} = {}) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  // reasonCode is status-only: Settings maps it to its errors.* key; code stays what sends check.
  if (!storeDir) return refusal(OPENAI_CODEX_CODES.sdkMissing, tServer('en', 'errors.openaiCodexNotInstalled', 'The Codex engine is not installed; install it in Settings → Providers → OpenAI API'), { reasonCode: OPENAI_CODEX_NOT_INSTALLED_CODE });
  const platformKey = codexPlatformKey(platform, arch);
  const entry = platformKey ? findCodexAllowEntry(version, platformKey, ...(allowList ? [allowList] : [])) : null;
  if (!entry) {
    return refusal(OPENAI_CODEX_CODES.unsupported,
      `OAR has no verified Codex ${version} build for ${platformKey || `${platform}-${arch}`} yet (supported: ${supportedCodexVersions().join(', ')} on linux-x64, win32-x64)`);
  }
  const rel = codexVendorRel(platformKey);
  let storeReal;
  let vendorDir;
  try {
    storeReal = fsImpl.realpathSync(storeDir);
    vendorDir = fsImpl.realpathSync(pathImpl.join(storeDir, ...rel.vendorDir.split('/')));
  } catch {
    return refusal(OPENAI_CODEX_CODES.sdkMissing, `the Codex install in ${storeDir} has no ${rel.packageName} build; reinstall the Codex engine in Settings → Providers → OpenAI API`, { path: storeDir });
  }
  if (!isInside(vendorDir, storeReal, pathImpl)) {
    return refusal(OPENAI_CODEX_CODES.hash, `${vendorDir} lies outside the Codex install folder`, { path: vendorDir });
  }
  let tree;
  try {
    tree = listTree(vendorDir, fsImpl, pathImpl);
  } catch (error) {
    return refusal(OPENAI_CODEX_CODES.hash, `the Codex install is not the pinned build (${error?.message || error}); reinstall the Codex engine in Settings → Providers → OpenAI API`, { path: vendorDir });
  }
  const expected = Object.keys(entry.files).sort();
  const missing = expected.filter((file) => !tree.files.includes(file));
  const extra = tree.files.filter((file) => !Object.prototype.hasOwnProperty.call(entry.files, file));
  if (missing.length || extra.length) {
    const what = [missing.length ? `missing ${missing.slice(0, 3).join(', ')}` : '', extra.length ? `not part of it: ${extra.slice(0, 3).join(', ')}` : ''].filter(Boolean).join('; ');
    return refusal(OPENAI_CODEX_CODES.hash, `the Codex install is not the pinned build (${what}); reinstall the Codex engine in Settings → Providers → OpenAI API`, { path: vendorDir });
  }
  const command = pathImpl.join(vendorDir, ...entry.entrypoint.split('/'));
  const aclOptions = { ...(readAcl ? { readAcl } : {}), ...(readOwners ? { readOwners } : {}), ...(userSid ? { userSid } : {}) };
  const entryCheck = checkAgyPermissions(command, { fsImpl, platform, ...aclOptions, userUid });
  if (entryCheck) return fromAgyRefusal(entryCheck);
  if (platform !== 'win32') {
    let uid;
    try { uid = typeof userUid === 'function' ? userUid() : userUid; } catch { uid = undefined; }
    if (!Number.isInteger(uid) || uid < 0) return refusal(OPENAI_CODEX_CODES.writable, 'the relay user\'s uid could not be read');
    const treeCheck = checkPosixTree(vendorDir, tree, { fsImpl, pathImpl, uid });
    if (treeCheck) return treeCheck;
  }
  for (const file of expected) {
    const abs = pathImpl.join(vendorDir, ...file.split('/'));
    let digest;
    try {
      digest = hashCache.hash(abs, fsImpl.statSync(abs), { fsImpl });
    } catch {
      return refusal(OPENAI_CODEX_CODES.notExecutable, `${abs} could not be read`, { path: abs });
    }
    if (digest !== entry.files[file]) {
      return refusal(OPENAI_CODEX_CODES.hash, `${file} of the Codex install does not match the pinned build; reinstall the Codex engine in Settings → Providers → OpenAI API`, { path: abs });
    }
  }
  return {
    ok: true,
    command,
    vendorDir,
    pathDir: pathImpl.join(vendorDir, 'codex-path'),
    resourcesDir: pathImpl.join(vendorDir, 'codex-resources'),
    entry,
    platformKey,
  };
}

/** The version half of the gate, after spawn: the initialize answer's userAgent names the row's version. */
export function checkCodexVersion(initializeResult, entry) {
  const found = codexVersionFromUserAgent(initializeResult?.userAgent);
  if (!entry || !found || found !== entry.version) {
    return refusal(OPENAI_CODEX_CODES.version,
      `${found ? `Codex ${found}` : 'a Codex build without a version'} is not the pinned build (supported: ${supportedCodexVersions().join(', ')})`,
      { found: found || null });
  }
  return { ok: true, version: found };
}

/** A failed spawn of a verified Codex, as a refusal. */
export function classifyCodexSpawnError(error) {
  const code = String(error?.code || '');
  if (code === 'ENOENT') return refusal(OPENAI_CODEX_CODES.sdkMissing, 'Codex is gone (the install was moved or removed)');
  return refusal(OPENAI_CODEX_CODES.notExecutable,
    `Codex could not be started (${code || error?.message || 'unknown error'}${code === 'EACCES' || code === 'ENOEXEC' || code === 'EPERM' ? ': a noexec mount, a wrong architecture or missing permissions' : ''})`);
}
