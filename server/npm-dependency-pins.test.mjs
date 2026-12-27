// The package names exact versions for what it depends on itself: a range
// let every install fetch whatever was newest that day, versions no release
// was tested with. npm ignores a package-lock.json inside an installed
// package, so the direct dependencies are pinned in package.json, at the
// versions of the lockfile. The release tarball also carries the lockfile's
// runtime part as npm-shrinkwrap.json (scripts/pack-release.mjs), which npm 11
// installs from; npm 12 ignores it, and there the dependencies of
// dependencies still follow their own ranges.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PNPM_LOCK, readPnpmLock } from '../scripts/pnpm-lock.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(repoRoot, name), 'utf8'));

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHIPPED = ['dependencies', 'optionalDependencies'];

/** The checkout's lockfile, pnpm-lock.yaml. */
function rootLock(dir = repoRoot) {
  return { file: PNPM_LOCK, lock: readPnpmLock(fs.readFileSync(path.join(dir, PNPM_LOCK), 'utf8')) };
}

/**
 * Where the pins of package.json leave the lock: [message]. The lock's
 * importer names each one's specifier and version.
 */
function pinProblems(pkg, { file, lock }) {
  const problems = [];
  const check = (field, name, spec) => {
    if (!EXACT_VERSION.test(spec)) problems.push(`${field}.${name} is "${spec}", not an exact version`);
    const locked = lock.importer[field]?.[name];
    if (locked?.version !== spec || locked?.name !== name) problems.push(`${name}: ${file} holds another version (${locked?.id ?? 'none'})`);
    if (locked?.specifier !== spec) problems.push(`${name}: the lockfile's importer names another specifier (${locked?.specifier})`);
  };
  for (const field of SHIPPED) for (const [name, spec] of Object.entries(pkg[field] || {})) check(field, name, spec);
  // The development tools too: a bump is an edit of package.json, which the
  // age rule then checks (DEVELOPING.md, Dependencies: pnpm and the npm tools).
  for (const [name, spec] of Object.entries(pkg.devDependencies || {})) check('devDependencies', name, spec);
  return problems;
}

test('every dependency and devDependency is pinned to the version the lockfile holds', () => {
  assert.deepEqual(pinProblems(readJson('package.json'), rootLock()), []);
});

test('the pin check on a pnpm lock (fixtures)', () => {
  const text = fs.readFileSync(path.join(repoRoot, 'tests', 'fixtures', 'pnpm-lock', 'plain.yaml'), 'utf8');
  const pnpm = { file: PNPM_LOCK, lock: readPnpmLock(text) };
  const pkg = { dependencies: { 'better-sqlite3': '13.0.3', 'demo-server': '1.0.0' }, devDependencies: { 'demo-test': '2.0.0', 'demo-watch': '1.0.0' } };
  assert.deepEqual(pinProblems(pkg, pnpm), []);
  assert.deepEqual(pinProblems({ ...pkg, dependencies: { 'demo-server': '^1.0.0' }, devDependencies: { 'demo-test': '2.0.1' } }, pnpm), [
    'dependencies.demo-server is "^1.0.0", not an exact version',
    'demo-server: pnpm-lock.yaml holds another version (demo-server@1.0.0)',
    'demo-server: the lockfile\'s importer names another specifier (1.0.0)',
    'demo-test: pnpm-lock.yaml holds another version (demo-test@2.0.0)',
    'demo-test: the lockfile\'s importer names another specifier (2.0.0)',
  ]);
});

// The project .npmrc holds the policy for every npm command the checkout
// still runs (SDK pin locks, test SDKs, the release pack): 21 days before a
// new version can be picked, the registry only, no install scripts. An urgent
// fix younger than that goes in with a flag on that one command
// (DEVELOPING.md), never by loosening this file. pnpm, which installs the
// checkout, reads pnpm-workspace.yaml instead (server/pnpm-workspace.test.mjs).
test('the project .npmrc keeps the npm policy', () => {
  const lines = fs.readFileSync(path.join(repoRoot, '.npmrc'), 'utf8').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[#;]/.test(line));
  assert.deepEqual(lines.sort(), ['allow-git=none', 'allow-remote=none', 'ignore-scripts=true', 'min-release-age=21']);
});
