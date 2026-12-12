#!/usr/bin/env node
// Packs a release tarball of a commit with npm-shrinkwrap.json in it, written
// from package-lock.json at that moment and nowhere else: the checkout keeps
// package-lock.json only, and no install runs a script for it.
//
// npm never packs package-lock.json and ignores one inside a package, so
// without this every `npm install -g @oar-sh/oar` (the oar.sh installers,
// `oar update`) resolved the dependencies of dependencies afresh, at whatever
// was newest that day. npm 11 installs a published package's tree from its
// shrinkwrap (the registry marks it `_hasShrinkwrap`); npm 12 ignores a
// shrinkwrap inside a package and resolves as before, so the exact pins in
// package.json are what holds there.
//
// The shrinkwrap is the lockfile's runtime part: no devDependency, nothing
// per platform (a shrinkwrap installs every platform's build it lists),
// everything from registry.npmjs.org, better-sqlite3's "gypfile": false kept.
// npm 11 packs the file (`files` lists it); npm 12 leaves it out, so packing
// fails on npm 12 instead of shipping a tarball without it.
//
//   node scripts/pack-release.mjs [--ref <commit>] [--out <dir>]
//
// prints the tarball's path; publish exactly that file (`npm publish <tgz>`).
// Before it packs, it runs the trust-downgrade check (npm-trust-check.mjs)
// on that commit's locks and refuses to pack on a finding or a registry
// document it cannot read; there is no switch to skip it.
// OAR_PACK_NPM_CLI (a path to npm-cli.js) picks the npm that packs, else the
// npm beside this Node.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { assertTrustedTree } from './npm-trust-check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SHRINKWRAP = 'npm-shrinkwrap.json';
const REGISTRY = 'https://registry.npmjs.org/';

/**
 * The shipped shrinkwrap of a package-lock.json (lockfileVersion 2 or 3):
 * the root entry without its devDependencies and every entry that is not
 * dev-only. Throws when the runtime part holds a per-platform build or an
 * entry from somewhere other than registry.npmjs.org.
 */
export function shrinkwrapFromLock(lock) {
  if (!lock?.packages?.['']) throw new Error('package-lock.json has no packages[""] (lockfileVersion 2 or newer)');
  const packages = {};
  const problems = [];
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === '') {
      const { devDependencies: _dev, ...root } = entry;
      packages[key] = root;
      continue;
    }
    if (entry.dev) continue;
    if (entry.os || entry.cpu || entry.libc) problems.push(`${key} is a per-platform build`);
    if (!entry.link && (!String(entry.resolved || '').startsWith(REGISTRY) || !/^sha512-/.test(String(entry.integrity || '')))) {
      problems.push(`${key} does not resolve to ${REGISTRY} with an integrity hash`);
    }
    packages[key] = entry;
  }
  if (problems.length) throw new Error(`the lockfile's runtime part cannot ship:\n${problems.join('\n')}`);
  if (packages['node_modules/better-sqlite3'] && packages['node_modules/better-sqlite3'].gypfile !== false) {
    throw new Error('the better-sqlite3 entry lost "gypfile": false (server/npm-install-scripts.test.mjs)');
  }
  const { name, version, lockfileVersion, requires } = lock;
  return { name, version, lockfileVersion, requires, packages };
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...options }, (error, stdout, stderr) => {
      if (error) {
        error.message = `${command} ${args.join(' ')} failed: ${error.message}\n${String(stdout).slice(-2000)}\n${String(stderr).slice(-2000)}`;
        reject(error);
      } else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// host-platform: npm is a .cmd on Windows; npm-cli.js runs as a script.
function npmCommand(env) {
  if (env.OAR_PACK_NPM_CLI) return [process.execPath, [path.resolve(env.OAR_PACK_NPM_CLI)]];
  const beside = process.platform === 'win32' // host-platform: the npm installed with this Node
    ? path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(beside)) return [process.execPath, [beside]];
  return process.platform === 'win32' // host-platform: see above
    ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm']]
    : ['npm', []];
}

// host-platform: Windows' own tar (bsdtar); a Git for Windows tar earlier
// in PATH reads "C:\..." as a remote host.
const TAR = process.platform === 'win32' // host-platform: the pack runs on this host
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
  : 'tar';

/**
 * Packs `ref` of `repo` (its tracked files, LF line ends) with the shipped
 * shrinkwrap into `out`; returns the tarball's path. `trustCheck(dir,
 * { fetchImpl, ...trustOptions })` runs on the commit's tree before the
 * pack and throws to stop it; the tests inject it (or only `fetchImpl`) to
 * stay offline. `trustOptions.timeoutMs` is the check's run-wide limit.
 */
export async function packRelease({
  repo = repoRoot, ref = 'HEAD', out, env = process.env,
  fetchImpl = fetch,
  trustCheck = assertTrustedTree,
  trustOptions = {},
  log = (text) => process.stderr.write(`${text}\n`),
} = {}) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-release-'));
  try {
    const src = path.join(work, 'src');
    fs.mkdirSync(src);
    const tar = path.join(work, 'src.tar');
    await run('git', ['-C', repo, '-c', 'core.autocrlf=false', 'archive', '--format=tar', '-o', tar, '--end-of-options', ref]);
    await run(TAR, ['-xf', tar, '-C', src]);
    const manifest = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
    if (!manifest.files?.includes(SHRINKWRAP)) throw new Error(`package.json "files" does not list ${SHRINKWRAP}`);
    if (fs.existsSync(path.join(src, SHRINKWRAP))) throw new Error(`${ref} has a committed ${SHRINKWRAP}; the lockfile is package-lock.json`);
    const lock = JSON.parse(fs.readFileSync(path.join(src, 'package-lock.json'), 'utf8'));
    if (lock.version !== manifest.version) throw new Error(`package-lock.json is for ${lock.version}, package.json says ${manifest.version}`);
    fs.writeFileSync(path.join(src, SHRINKWRAP), `${JSON.stringify(shrinkwrapFromLock(lock), null, 2)}\n`);
    for (const line of await trustCheck(src, { fetchImpl, ...trustOptions }) || []) log(line);

    const dest = path.resolve(out || repo);
    fs.mkdirSync(dest, { recursive: true });
    const [command, prefix] = npmCommand(env);
    if (/cmd(\.exe)?$/i.test(command) && /[&|<>^%"!]/.test(dest)) throw new Error(`--out must not hold cmd metacharacters: ${dest}`);
    const { stdout } = await run(command, [...prefix, 'pack', '--json', '--ignore-scripts', '--pack-destination', dest], { cwd: src, env });
    const parsed = JSON.parse(stdout);
    const packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
    const tgz = path.join(dest, packed.filename);
    if (!packed.files.some((file) => file.path === SHRINKWRAP)) {
      fs.rmSync(tgz, { force: true });
      const { stdout: version } = await run(command, [...prefix, '--version'], { cwd: src, env });
      throw new Error(`npm ${version.trim()} left ${SHRINKWRAP} out of the tarball (npm 12 never packs one): pack the release with npm 11`);
    }
    return tgz;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  packRelease({ ref: option('--ref') || 'HEAD', out: option('--out') }).then(
    (tgz) => { process.stdout.write(`${tgz}\n`); },
    (error) => { process.stderr.write(`${error.message}\n`); process.exit(1); },
  );
}
