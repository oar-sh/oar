import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SHRINKWRAP, shrinkwrapFromLock } from './pack-release.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(repoRoot, name), 'utf8'));

test('the shipped shrinkwrap is the lockfile\'s runtime part, unchanged', () => {
  const lock = readJson('package-lock.json');
  const pkg = readJson('package.json');
  const wrap = shrinkwrapFromLock(lock);
  assert.equal(wrap.name, pkg.name);
  assert.equal(wrap.version, pkg.version);
  assert.equal(wrap.lockfileVersion, lock.lockfileVersion);
  assert.deepEqual(wrap.packages[''].dependencies, pkg.dependencies);
  assert.equal(wrap.packages[''].devDependencies, undefined, 'no devDependencies in the root entry');
  const runtime = Object.entries(lock.packages).filter(([key, entry]) => key && !entry.dev);
  assert.deepEqual(Object.keys(wrap.packages).filter(Boolean).sort(), runtime.map(([key]) => key).sort());
  for (const [key, entry] of runtime) assert.deepEqual(wrap.packages[key], entry, key);
  for (const name of Object.keys(pkg.devDependencies)) assert.equal(wrap.packages[`node_modules/${name}`], undefined, `${name} is a devDependency`);
  assert.equal(wrap.packages['node_modules/better-sqlite3'].gypfile, false);
});

test('a runtime entry per platform, off the registry or without gypfile: false cannot ship', () => {
  const base = () => ({
    name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'x', version: '1.0.0', dependencies: { a: '1.0.0' }, devDependencies: { d: '1.0.0' } },
      'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: 'sha512-x' },
      'node_modules/d': { version: '1.0.0', resolved: 'https://example.invalid/d.tgz', dev: true, os: ['linux'] },
    },
  });
  assert.deepEqual(Object.keys(shrinkwrapFromLock(base()).packages), ['', 'node_modules/a'], 'dev entries are left out, whatever they are');
  const perPlatform = base();
  perPlatform.packages['node_modules/a'].cpu = ['x64'];
  assert.throws(() => shrinkwrapFromLock(perPlatform), /node_modules\/a is a per-platform build/);
  const mirror = base();
  mirror.packages['node_modules/a'].resolved = 'https://mirror.example.invalid/a/-/a-1.0.0.tgz';
  assert.throws(() => shrinkwrapFromLock(mirror), /does not resolve to https:\/\/registry\.npmjs\.org/);
  const sqlite = base();
  sqlite.packages['node_modules/better-sqlite3'] = { version: '13.0.3', resolved: 'https://registry.npmjs.org/better-sqlite3/-/better-sqlite3-13.0.3.tgz', integrity: 'sha512-y' };
  assert.throws(() => shrinkwrapFromLock(sqlite), /gypfile/);
});

// The shrinkwrap exists only inside a release tarball: the checkout's
// lockfile is package-lock.json, which npm 11 and npm 12 both read.
test('no npm-shrinkwrap.json in the checkout; package.json lists it for the release pack', () => {
  assert.equal(fs.existsSync(path.join(repoRoot, SHRINKWRAP)), false);
  assert.ok(readJson('package.json').files.includes(SHRINKWRAP));
});
