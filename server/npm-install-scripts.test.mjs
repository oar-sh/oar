// The self-update runs `npm install -g --ignore-scripts`, and npm 12 runs no
// install script it was not told to allow. No shipped dependency has one now
// (NPM_INSTALL_SCRIPT_PACKAGES is empty), so the updater and the installers
// on oar.sh pass no allow list; a dependency that gains an install script
// would install without what that script makes and only fail at runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PNPM_LOCK, pnpmLockProblems, readPnpmLock, shrinkwrapFromPnpmLock } from '../scripts/pnpm-lock.mjs';
import { installedPackages, isPnpmTree, npmRunsInstall, skipOrFailInCi } from '../tests/helpers/pnpm-installed-tree.mjs';
import { NPM_INSTALL_SCRIPT_PACKAGES } from './services/oar-cli-helpers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readPnpm = (file = path.join(repoRoot, PNPM_LOCK)) => readPnpmLock(fs.readFileSync(file, 'utf8'));
const pnpmFixture = (name) => readPnpm(path.join(repoRoot, 'tests', 'fixtures', 'pnpm-lock', name));

// pnpm-lock.yaml marks no install script, and the shipped shrinkwrap carries
// no hasInstallScript: the installed manifests tell, read as npm reads them.
test('every shipped dependency with an install script is on the allow list', (t) => {
  if (!isPnpmTree(repoRoot)) return skipOrFailInCi(t, 'node_modules is not a pnpm tree (run pnpm install --frozen-lockfile)');
  const runtime = new Set(Object.values(readPnpm().packages).filter((pkg) => !pkg.dev).map((pkg) => `${pkg.name}@${pkg.version}`));
  const installed = installedPackages(repoRoot).filter((pkg) => runtime.has(`${pkg.name}@${pkg.version}`));
  const found = new Set(installed.map((pkg) => `${pkg.name}@${pkg.version}`));
  assert.deepEqual([...runtime].filter((id) => !found.has(id)), [], 'every runtime package of the lock is installed');
  const withScripts = [...new Set(installed.filter(npmRunsInstall).map((pkg) => pkg.name))].sort();
  assert.deepEqual(withScripts, [...NPM_INSTALL_SCRIPT_PACKAGES].sort());
});

// better-sqlite3 13 ships a binding.gyp beside its prebuilt binaries and says
// "gypfile": false, so npm does not run node-gyp for it. npm installing from
// the shipped shrinkwrap reads its entry as the package, which then needs
// gypfile: false too, or the install would run node-gyp rebuild, and that
// needs make and a compiler even where the prebuilt binary is used.
test('the shipped shrinkwrap keeps "gypfile": false on better-sqlite3', () => {
  // pnpm-lock.yaml has no such key: the shrinkwrap converter writes it.
  const wrap = shrinkwrapFromPnpmLock(readPnpm(), JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')));
  assert.equal(wrap.packages['node_modules/better-sqlite3']?.gypfile, false);
});

// The self-update passes --ignore-scripts, so an allow list could not help:
// a shipped dependency that needs its install script has to be replaced, or
// its build done by OAR itself, as native-addon-build-service.mjs does for
// better-sqlite3 where it ships no binary.
test('no shipped dependency needs an install script', () => {
  assert.deepEqual([...NPM_INSTALL_SCRIPT_PACKAGES], []);
});

// Every package comes from the public npm registry, with its integrity hash
// (.npmrc refuses git and tarball URLs). pnpm-lock.yaml stores no registry:
// every resolution must be an integrity alone, never a tarball URL, a git
// repository or a folder; the shrinkwrap converter writes the
// https://registry.npmjs.org/ URL of each.
test('every package in the lock resolves to registry.npmjs.org with an integrity hash', () => {
  assert.deepEqual(pnpmLockProblems(readPnpm()), []);
});
test('the pnpm-lock form of these checks (fixtures)', () => {
  assert.deepEqual(pnpmLockProblems(pnpmFixture('plain.yaml')), []);
  assert.match(pnpmLockProblems(pnpmFixture('tarball-entry.yaml'))[0].problem, /resolves to a tarball/);
  assert.match(pnpmLockProblems(pnpmFixture('no-integrity.yaml'))[0].problem, /no sha512 integrity/);
  const plain = pnpmFixture('plain.yaml');
  const wrap = shrinkwrapFromPnpmLock(plain, { name: 'demo-root', version: '1.0.0', dependencies: { 'better-sqlite3': '13.0.3', 'demo-server': '1.0.0' } });
  assert.equal(wrap.packages['node_modules/better-sqlite3'].gypfile, false);
});
