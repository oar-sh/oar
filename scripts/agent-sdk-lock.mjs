#!/usr/bin/env node
// Writes the lockfile of each pins folder in server/agent-sdks/ (the agent
// SDKs, and koffi, that the relay installs on demand with `npm ci`). A folder
// ships its manifest as pin.json and the lockfile as pin-lock.json, never as
// package.json (a dependency scanner would list the SDKs as OAR's own); the
// store and this script hand them to npm under the npm names.
//
//   node scripts/agent-sdk-lock.mjs            every folder
//   node scripts/agent-sdk-lock.mjs claude     one folder
//   node scripts/agent-sdk-lock.mjs claude --min-release-age-exclude=<pkg>
//                                              a pin under 21 days old
//
// npm runs under the repository .npmrc, so the pins follow the same 21-day
// release-age rule as the root package, with the same one-command override
// (npm 11.15.0 or newer; the exclude needs 11.17.0). The new lock then
// passes the trust-downgrade check (npm-trust-check.mjs, network) before it
// replaces pin-lock.json; on a finding the old lock stays.
//
// Linux only: npm on Windows leaves the `libc` field out of the Linux
// platform entries it writes, and `npm ci` from such a lock installs the
// glibc and the musl binary side by side. The lock lists every platform's
// optional packages whatever the host, so one generated on Linux serves all.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { AGENT_SDK_PIN_FILES } from '../server/services/agent-sdk-paths.mjs';

export const PIN_MANIFEST = AGENT_SDK_PIN_FILES['package.json'];
export const PIN_LOCK = AGENT_SDK_PIN_FILES['package-lock.json'];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const AGENT_SDK_PINS_DIR = path.join(repoRoot, 'server', 'agent-sdks');

// zod before 4.6.6 has the CVE the 0.9.23 round removed.
const MIN_ZOD = [4, 6, 6];

const PUBLIC_REGISTRY = 'https://registry.npmjs.org/';
const TRUST_CHECK = path.join(repoRoot, 'scripts', 'npm-trust-check.mjs');

// The first npm that applies all four rules of the repository .npmrc, and
// the first that knows --min-release-age-exclude (DEVELOPING.md).
export const MIN_NPM = [11, 15, 0];
export const MIN_NPM_EXCLUDE = [11, 17, 0];
export const EXCLUDE_FLAG = '--min-release-age-exclude=';

function versionBelow(version, min) {
  const parts = String(version || '').split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < min.length; index += 1) {
    const value = Number.isFinite(parts[index]) ? parts[index] : 0;
    if (value !== min[index]) return value < min[index];
  }
  return false;
}

function packageName(key) {
  return key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
}

/**
 * What is wrong with a pins folder's lockfile, as readable lines (none: it
 * may ship). `id` is the folder name, `pkg` its manifest (pin.json).
 */
export function lockProblems(id, pkg, lock) {
  const problems = [];
  const packages = lock?.packages || {};
  const root = packages[''] || {};
  if (lock?.name !== pkg?.name || root.name !== pkg?.name) problems.push(`the lock names ${lock?.name}, ${PIN_MANIFEST} ${pkg?.name}`);
  const wanted = pkg?.dependencies || {};
  if (JSON.stringify(root.dependencies || {}) !== JSON.stringify(wanted)) problems.push(`the lock root lists other dependencies than ${PIN_MANIFEST}`);
  for (const [name, version] of Object.entries(wanted)) {
    const installed = packages[`node_modules/${name}`]?.version;
    if (installed !== version) problems.push(`${name}: the lock holds ${installed}, ${PIN_MANIFEST} pins ${version}`);
  }
  const withScripts = [];
  for (const [key, entry] of Object.entries(packages)) {
    if (!key) continue;
    const name = packageName(key);
    if (entry.hasInstallScript) withScripts.push(`${name}@${entry.version}`);
    if (name === 'zod' && versionBelow(entry.version, MIN_ZOD)) problems.push(`${key} is zod ${entry.version}, below ${MIN_ZOD.join('.')}`);
    // npm writes `libc` only where the package declares it; a musl build
    // without it would install beside the glibc one.
    if ((entry.os || []).includes('linux') && /musl/.test(name) && !(entry.libc || []).includes('musl')) {
      problems.push(`${key} has no "libc": ["musl"]; generate the lock on Linux`);
    }
    // The same rule as the root lockfile (npm-install-scripts.test.mjs):
    // the public registry, with a sha512 hash.
    if (!entry.link) {
      if (!String(entry.resolved || '').startsWith(PUBLIC_REGISTRY)) problems.push(`${key} resolves to ${entry.resolved || 'nothing'}, not ${PUBLIC_REGISTRY}`);
      if (!/^sha512-/.test(String(entry.integrity || ''))) problems.push(`${key} has no sha512 integrity`);
    }
  }
  // The installs run with --ignore-scripts, which would hide a package that
  // needs its script. Each exception names one package at its exact version,
  // so a bump fails here until the new version is checked again.
  // koffi does without its script: its binary comes from its prebuilt
  // optional package, which the store requires.
  const allowed = {
    koffi: ['koffi@3.3.4'],
    // protobufjs (under @google/genai): the postinstall only checks its optional CLI's version; never run.
    gemini: ['protobufjs@7.6.6'],
  }[id] || [];
  if (JSON.stringify(withScripts.sort()) !== JSON.stringify(allowed)) {
    problems.push(`packages with an install script: ${withScripts.join(', ') || 'none'} (expected ${allowed.join(', ') || 'none'})`);
  }
  return problems;
}

export function listPinsFolders(dir = AGENT_SDK_PINS_DIR) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, PIN_MANIFEST)))
    .map((entry) => entry.name)
    .sort();
}

function npmCommand() {
  const beside = path.join(path.dirname(process.execPath), 'npm');
  return fs.existsSync(beside) ? beside : 'npm';
}

function npmEnv() {
  return { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}` };
}

/**
 * Splits the arguments into pins folder ids and the
 * --min-release-age-exclude=<pkg> flags handed on to npm.
 */
export function parseArgs(argv) {
  const ids = [];
  const excludes = [];
  for (const arg of argv) {
    if (arg.startsWith(EXCLUDE_FLAG) && arg.length > EXCLUDE_FLAG.length) excludes.push(arg);
    else if (arg.startsWith('-')) return { error: `unknown option ${arg} (only ${EXCLUDE_FLAG}<package>)` };
    else ids.push(arg);
  }
  return { ids, excludes };
}

/** Why this npm may not write a pins lock, or null. */
export function npmVersionProblem(version, { excludes = [] } = {}) {
  const text = String(version || '').trim();
  if (!/^\d+\.\d+\.\d+/.test(text)) return `could not read the npm version (${text || 'no output'})`;
  if (versionBelow(text, MIN_NPM)) {
    return `npm ${text} ignores the repository .npmrc age rule without a word; use npm ${MIN_NPM.join('.')} or newer (${MIN_NPM_EXCLUDE.join('.')} for ${EXCLUDE_FLAG}<package>)`;
  }
  if (excludes.length && versionBelow(text, MIN_NPM_EXCLUDE)) {
    return `npm ${text} knows no ${EXCLUDE_FLAG}<package>; use npm ${MIN_NPM_EXCLUDE.join('.')} or newer`;
  }
  return null;
}

/**
 * Runs the trust-downgrade check on one lockfile (its own process, as the
 * script is async); throws when it refuses the lock or cannot read the
 * registry.
 */
export function checkLockTrust(lockFile, { spawnSyncImpl = spawnSync } = {}) {
  const result = spawnSyncImpl(process.execPath, [TRUST_CHECK, lockFile], { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`the npm trust check refused the new lock (exit ${result.status})`);
}

/**
 * Writes one pins folder's lock. npm runs on a copy in a temporary folder,
 * under the repository .npmrc (min-release-age, allow-git, allow-remote,
 * ignore-scripts), with the exclude flags the caller passed. The lock
 * replaces pin-lock.json only when `trustCheckImpl(lockFile)` passes (by
 * default checkLockTrust through the same `spawnSyncImpl`).
 */
export function generate(id, {
  pinsDir = AGENT_SDK_PINS_DIR,
  npmrc = path.join(repoRoot, '.npmrc'),
  excludes = [],
  spawnSyncImpl = spawnSync,
  npm = npmCommand(),
  env = npmEnv(),
  tmpDir = os.tmpdir(),
  log = (text) => console.log(text),
  trustCheckImpl = (lockFile) => checkLockTrust(lockFile, { spawnSyncImpl }),
} = {}) {
  const folder = path.join(pinsDir, id);
  const pkg = JSON.parse(fs.readFileSync(path.join(folder, PIN_MANIFEST), 'utf8'));
  const work = fs.mkdtempSync(path.join(tmpDir, `oar-sdk-lock-${id}-`));
  try {
    // npm reads and writes the npm names; the pins folder keeps its own.
    fs.copyFileSync(path.join(folder, PIN_MANIFEST), path.join(work, 'package.json'));
    // The project config npm reads in the work folder: the root's rules.
    fs.copyFileSync(npmrc, path.join(work, '.npmrc'));
    const result = spawnSyncImpl(npm, [
      'install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', '--lockfile-version=3',
      ...excludes,
    ], { cwd: work, stdio: 'inherit', env });
    if (result.status !== 0) throw new Error(`npm install --package-lock-only failed for ${id} (exit ${result.status})`);
    const text = fs.readFileSync(path.join(work, 'package-lock.json'), 'utf8');
    const problems = lockProblems(id, pkg, JSON.parse(text));
    if (problems.length) throw new Error(`${id}: ${problems.join('; ')}`);
    try {
      trustCheckImpl(path.join(work, 'package-lock.json'));
    } catch (error) {
      throw new Error(`${id}: ${error.message}; ${PIN_LOCK} stays as it was`);
    }
    fs.writeFileSync(path.join(folder, PIN_LOCK), text.endsWith('\n') ? text : `${text}\n`);
    log(`${id}: ${PIN_LOCK} written`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function main(argv, {
  platform = process.platform,
  spawnSyncImpl = spawnSync,
  npm = npmCommand(),
  env = npmEnv(),
  pinsDir = AGENT_SDK_PINS_DIR,
  error = (text) => console.error(text),
  generateImpl = generate,
} = {}) {
  if (platform !== 'linux') {
    error('agent-sdk-lock: run this on Linux (npm elsewhere leaves "libc" out of the Linux entries).');
    return 2;
  }
  const parsed = parseArgs(argv);
  if (parsed.error) {
    error(`agent-sdk-lock: ${parsed.error}`);
    return 2;
  }
  const known = listPinsFolders(pinsDir);
  const ids = parsed.ids.length ? parsed.ids : known;
  for (const id of ids) {
    if (!known.includes(id)) {
      error(`agent-sdk-lock: no pins folder server/agent-sdks/${id}/`);
      return 2;
    }
  }
  const version = spawnSyncImpl(npm, ['--version'], { encoding: 'utf8', env });
  const problem = npmVersionProblem(version?.stdout, { excludes: parsed.excludes });
  if (problem) {
    error(`agent-sdk-lock: ${problem}`);
    return 2;
  }
  for (const id of ids) generateImpl(id, { pinsDir, excludes: parsed.excludes, spawnSyncImpl, npm, env });
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
