import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectLocked, readTree } from './npm-trust-check.mjs';
import { SHRINKWRAP, packRelease, shrinkwrapFromLock } from './pack-release.mjs';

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

// The trust check (scripts/npm-trust-check.mjs) runs on the packed commit's
// locks before npm pack, and a finding stops the pack. Only the fetch is
// injected here: the check itself is the real one, as on a release.
test('a trust downgrade or an unreadable registry document stops the pack', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-trust-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const locked = collectLocked(readTree(repoRoot).locks);
  const target = 'better-sqlite3';
  assert.ok(locked.has(target), `${target} is in package-lock.json`);
  const day = (n) => new Date(Date.UTC(2020, 0, n)).toISOString();
  // Every locked version published without evidence, and for the target an
  // earlier release from a trusted publisher: its locked version is a downgrade.
  const documentOf = (name) => {
    const versions = {};
    const time = {};
    if (name === target) {
      versions['0.0.1'] = { name, version: '0.0.1', _npmUser: { name: 'ci', trustedPublisher: { id: 'github' } }, dist: { attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } } };
      time['0.0.1'] = day(1);
    }
    for (const version of locked.get(name)?.keys() || []) {
      versions[version] = { name, version, dist: {} };
      time[version] = day(2);
    }
    return { name, versions, time };
  };
  const fetched = [];
  const fetchImpl = async (url) => {
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length));
    fetched.push(name);
    return { ok: true, status: 200, json: async () => documentOf(name) };
  };
  const logged = [];
  await assert.rejects(packRelease({ out, fetchImpl, log: (line) => logged.push(line) }),
    new RegExp(`the npm trust check refused the locks:\\nDOWNGRADE ${target}@[^ ]+ \\(package-lock\\.json\\): earlier versions had trusted publisher, this one has no trust evidence`));
  assert.ok(fetched.includes(target) && fetched.length === locked.size, 'one fetch per locked package');
  assert.deepEqual(fs.readdirSync(out), [], 'nothing was packed');

  const offline = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(packRelease({ out, fetchImpl: offline, log: () => {} }), /FAILED [^:]+: could not read https:\/\/registry\.npmjs\.org\/.+: HTTP 503/);
  assert.deepEqual(fs.readdirSync(out), [], 'nothing was packed when the registry could not be read');
});

test('a registry that never answers fails the pack within the check\'s run-wide limit', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-trust-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  // Never resolves; rejects only when the check's signal aborts.
  const hang = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const started = Date.now();
  await assert.rejects(packRelease({ out, fetchImpl: hang, trustOptions: { timeoutMs: 200 }, log: () => {} }),
    /FAILED registry: the npm registry \(https:\/\/registry\.npmjs\.org\/\) did not answer within the check's limit of 0\.2 s; \d+ packages not checked/);
  assert.ok(Date.now() - started < 60_000, 'the pack fails within the bound');
  assert.deepEqual(fs.readdirSync(out), [], 'nothing was packed');
});

test('an injected trust check sees the commit\'s tree, and its refusal stops the pack', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-trust-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  let seen;
  const trustCheck = async (dir) => {
    seen = fs.readdirSync(dir);
    throw new Error('refused by the test');
  };
  await assert.rejects(packRelease({ out, trustCheck }), /refused by the test/);
  assert.ok(seen.includes('package-lock.json') && seen.includes(SHRINKWRAP), 'the check runs on the extracted commit, after the shrinkwrap is written');
  assert.deepEqual(fs.readdirSync(out), []);
});
