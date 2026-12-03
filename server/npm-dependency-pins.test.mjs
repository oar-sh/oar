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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(repoRoot, name), 'utf8'));

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

test('every shipped dependency is pinned to the version the lockfile holds', () => {
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [name, spec] of Object.entries(pkg[field] || {})) {
      assert.match(spec, EXACT_VERSION, `${field}.${name} is "${spec}", not an exact version`);
      assert.equal(lock.packages[`node_modules/${name}`]?.version, spec, `${name}: package-lock.json holds another version`);
      assert.equal(lock.packages['']?.[field]?.[name], spec, `${name}: the lockfile's root entry names another range`);
    }
  }
});

// The development tools too: a bump is an edit of package.json, which the
// .npmrc age rule then checks (DEVELOPING.md, Dependencies and the npm policy).
test('every devDependency is pinned to the version the lockfile holds', () => {
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  for (const [name, spec] of Object.entries(pkg.devDependencies || {})) {
    assert.match(spec, EXACT_VERSION, `devDependencies.${name} is "${spec}", not an exact version`);
    assert.equal(lock.packages[`node_modules/${name}`]?.version, spec, `${name}: package-lock.json holds another version`);
  }
});

// The project .npmrc holds the policy for every npm command in the checkout:
// 21 days before a new version can be picked, the registry only, no install
// scripts. An urgent fix younger than that goes in with a flag on that one
// command (DEVELOPING.md), never by loosening this file.
test('the project .npmrc keeps the npm policy, and package.json asks for an npm that applies it', () => {
  const lines = fs.readFileSync(path.join(repoRoot, '.npmrc'), 'utf8').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[#;]/.test(line));
  assert.deepEqual(lines.sort(), ['allow-git=none', 'allow-remote=none', 'ignore-scripts=true', 'min-release-age=21']);
  assert.deepEqual(readJson('package.json').devEngines?.packageManager, { name: 'npm', version: '>=11.15.0', onFail: 'warn' });
});
