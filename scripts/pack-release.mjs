#!/usr/bin/env node
// Packs a release tarball of a commit with npm-shrinkwrap.json in it, written
// from the commit's lockfile at that moment and nowhere else: from
// pnpm-lock.yaml (scripts/pnpm-lock.mjs converts it). The checkout keeps the
// lockfile only, and no install runs a script for it.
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
// The packed package.json drops devDependencies to agree with it.
// npm 11 packs the file (`files` lists it); npm 12 leaves it out, so packing
// fails on npm 12 instead of shipping a tarball without it.
//
//   node scripts/pack-release.mjs [--ref <commit>] [--out <dir>]
//
// prints the tarball's path; publish exactly that file (`npm publish <tgz>`).
// The tarball's CHANGELOG.md is the commit's, cut to [Unreleased] and the
// newest releases with a link to the full one (changelog-trim.mjs); its
// server/public/index.html has the inline style without comments,
// indentation and blank lines (index-html-trim.mjs).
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

import { CHANGELOG, trimChangelog } from './changelog-trim.mjs';
import { INDEX_HTML, trimIndexHtml } from './index-html-trim.mjs';
import { assertTrustedTree } from './npm-trust-check.mjs';
import { PNPM_LOCK, readPnpmLock, shrinkwrapFromPnpmLock } from './pnpm-lock.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SHRINKWRAP = 'npm-shrinkwrap.json';

/** The shrinkwrap of an extracted tree, from its pnpm-lock.yaml. */
export function shrinkwrapOfTree(src, manifest) {
  const pnpmLock = path.join(src, PNPM_LOCK);
  if (!fs.existsSync(pnpmLock)) throw new Error(`the tree has no ${PNPM_LOCK} to write ${SHRINKWRAP} from`);
  return shrinkwrapFromPnpmLock(readPnpmLock(fs.readFileSync(pnpmLock, 'utf8')), manifest);
}

/**
 * The package.json that is packed: the commit's without devDependencies, so
 * it agrees with the shrinkwrap (the runtime part only) and `npm ci
 * --omit=dev` in the unpacked package installs exactly its pins.
 */
export function packedManifest(manifest) {
  const packed = { ...manifest };
  delete packed.devDependencies;
  return packed;
}

/**
 * Why this npm cannot pack a release, or null: npm 12 leaves the shrinkwrap
 * out, and the npm policy of .npmrc needs 11.17.0 or newer (DEVELOPING.md).
 */
export function packNpmProblem(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || '').trim());
  if (!match) return `could not read the npm version (${JSON.stringify(String(version || '').trim())}); the release pack needs npm 11.17.0 or newer, below 12`;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major === 11 && minor >= 17) return null;
  return `npm ${match[0]} cannot pack the release: it needs npm 11.17.0 or newer, below 12${major >= 12 ? ' (npm 12 never packs a shrinkwrap)' : ''}`;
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
  // The npm gate comes first: a wrong npm stops the pack before any file is
  // written and before the trust check reaches the registry.
  const [command, prefix] = npmCommand(env);
  const { stdout: npmVersion } = await run(command, [...prefix, '--version'], { cwd: repo, env });
  const npmProblem = packNpmProblem(npmVersion);
  if (npmProblem) throw new Error(npmProblem);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-release-'));
  try {
    const src = path.join(work, 'src');
    fs.mkdirSync(src);
    const tar = path.join(work, 'src.tar');
    await run('git', ['-C', repo, '-c', 'core.autocrlf=false', 'archive', '--format=tar', '-o', tar, '--end-of-options', ref]);
    await run(TAR, ['-xf', tar, '-C', src]);
    const manifest = packedManifest(JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')));
    if (!manifest.files?.includes(SHRINKWRAP)) throw new Error(`package.json "files" does not list ${SHRINKWRAP}`);
    if (fs.existsSync(path.join(src, SHRINKWRAP))) throw new Error(`${ref} has a committed ${SHRINKWRAP}; the release pack writes it from the lockfile`);
    fs.writeFileSync(path.join(src, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    fs.writeFileSync(path.join(src, SHRINKWRAP), `${JSON.stringify(shrinkwrapOfTree(src, manifest), null, 2)}\n`);
    // The package ships the newest releases of the changelog and a link to
    // the full one (changelog-trim.mjs); the commit keeps the full file.
    const changelog = path.join(src, CHANGELOG);
    if (manifest.files.includes(CHANGELOG) && fs.existsSync(changelog)) {
      fs.writeFileSync(changelog, trimChangelog(fs.readFileSync(changelog, 'utf8'), manifest));
    }
    // The app shell ships its inline style trimmed (index-html-trim.mjs); the
    // commit keeps the commented source.
    const indexHtml = path.join(src, INDEX_HTML);
    if (fs.existsSync(indexHtml)) fs.writeFileSync(indexHtml, trimIndexHtml(fs.readFileSync(indexHtml, 'utf8')));
    for (const line of await trustCheck(src, { fetchImpl, ...trustOptions }) || []) log(line);

    const dest = path.resolve(out || repo);
    fs.mkdirSync(dest, { recursive: true });
    if (/cmd(\.exe)?$/i.test(command) && /[&|<>^%"!]/.test(dest)) throw new Error(`--out must not hold cmd metacharacters: ${dest}`);
    const { stdout } = await run(command, [...prefix, 'pack', '--json', '--ignore-scripts', '--pack-destination', dest], { cwd: src, env });
    const parsed = JSON.parse(stdout);
    const packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
    const tgz = path.join(dest, packed.filename);
    if (!packed.files.some((file) => file.path === SHRINKWRAP)) {
      fs.rmSync(tgz, { force: true });
      throw new Error(`npm ${npmVersion.trim()} left ${SHRINKWRAP} out of the tarball (npm 12 never packs one): pack the release with npm 11`);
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
