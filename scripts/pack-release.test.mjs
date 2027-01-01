import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { execFileSync } from 'node:child_process';

import { clearGitConfigEnv } from '../tests/helpers/git-env.mjs';
import { CHANGELOG, shippedChangelogProblems } from './changelog-trim.mjs';
import { INDEX_HTML, trimIndexHtml } from './index-html-trim.mjs';
import { collectLocked, readTree } from './npm-trust-check.mjs';
import { SHRINKWRAP, packNpmProblem, packRelease, packedManifest, shrinkwrapOfTree } from './pack-release.mjs';
import { PNPM_LOCK, lookup, readPnpmLock, shrinkwrapFromPnpmLock } from './pnpm-lock.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(repoRoot, name), 'utf8'));
const ROOT_LOCK = PNPM_LOCK;
const pnpmFixture = (name) => fs.readFileSync(path.join(repoRoot, 'tests', 'fixtures', 'pnpm-lock', name), 'utf8');

// The tests that stop at the trust check pass the npm gate with a fake npm
// 11.19.1, whatever npm this Node has; it fails anything but --version.
const npm11 = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-npm11-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'npm-11.cjs');
  fs.writeFileSync(fake, "if (process.argv[2] === '--version') console.log('11.19.1'); else process.exit(3);\n");
  return { ...process.env, OAR_PACK_NPM_CLI: fake };
};

test('the shipped shrinkwrap is the pnpm lock\'s runtime tree', () => {
  const pkg = readJson('package.json');
  const lock = readPnpmLock(fs.readFileSync(path.join(repoRoot, PNPM_LOCK), 'utf8'));
  const wrap = shrinkwrapFromPnpmLock(lock, pkg);
  assert.equal(wrap.name, pkg.name);
  assert.equal(wrap.version, pkg.version);
  assert.deepEqual(wrap.packages[''].dependencies, pkg.dependencies);
  assert.equal(wrap.packages[''].devDependencies, undefined, 'no devDependencies in the root entry');
  for (const name of Object.keys(pkg.devDependencies || {})) assert.equal(wrap.packages[`node_modules/${name}`], undefined, `${name} is a devDependency`);
  assert.equal(wrap.packages['node_modules/better-sqlite3'].gypfile, false);
});

// Where the packed package.json and the packed shrinkwrap disagree, as `npm
// ci --omit=dev` in the unpacked package would see it. The package pins exact
// versions (npm-dependency-pins.test.mjs), so a range here is an exact one.
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DEP_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];
// devNames are the repository's devDependencies: none of them may be in the
// packed install, as a root entry or as a package the shrinkwrap installs.
function packAgreementProblems(manifest, wrap, devNames) {
  const problems = [];
  if (manifest.devDependencies !== undefined) problems.push('the packed package.json lists devDependencies');
  const root = wrap.packages[''] || {};
  if (root.devDependencies !== undefined) problems.push('the shrinkwrap\'s root lists devDependencies');
  for (const field of ['dependencies', 'optionalDependencies']) {
    if (JSON.stringify(root[field]) !== JSON.stringify(manifest[field])) problems.push(`the shrinkwrap's root ${field} differ from the packed package.json's`);
  }
  for (const name of devNames) {
    if (wrap.packages[`node_modules/${name}`]) problems.push(`node_modules/${name}: a devDependency is in the shrinkwrap`);
    for (const field of DEP_FIELDS) if (manifest[field]?.[name] !== undefined) problems.push(`${field}.${name}: a devDependency is in the packed package.json`);
  }
  for (const field of ['dependencies', 'optionalDependencies']) {
    for (const [name, range] of Object.entries(manifest[field] || {})) {
      const entry = wrap.packages[`node_modules/${name}`];
      if (!entry) problems.push(`${field}.${name}: no entry in the shrinkwrap`);
      else if (!EXACT.test(range)) problems.push(`${field}.${name}: "${range}" is not an exact version`);
      else if (entry.version !== range) problems.push(`${field}.${name}: the shrinkwrap has ${entry.version}, package.json ${range}`);
    }
  }
  // Every entry is reached from the root the way Node's lookup finds it.
  const placed = new Set(Object.keys(wrap.packages).filter((key) => key));
  const reached = new Set();
  const queue = [''];
  while (queue.length) {
    const from = queue.shift();
    const entry = from ? wrap.packages[from] : root;
    for (const field of DEP_FIELDS) {
      for (const alias of Object.keys(entry[field] || {})) {
        const found = lookup(placed, from, alias);
        if (found && !reached.has(found)) { reached.add(found); queue.push(found); }
      }
    }
  }
  for (const key of placed) if (!reached.has(key)) problems.push(`${key}: nothing requires it`);
  return problems;
}

test('the packed package.json and shrinkwrap agree: no devDependencies, every pin locked, nothing extra', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-agree-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  let manifest;
  let wrap;
  const trustCheck = async (dir) => {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    wrap = JSON.parse(fs.readFileSync(path.join(dir, SHRINKWRAP), 'utf8'));
    throw new Error('stopped by the test');
  };
  await assert.rejects(packRelease({ out, env: npm11(t), trustCheck }), /stopped by the test/);
  const repoPkg = readJson('package.json');
  assert.ok(Object.keys(repoPkg.devDependencies || {}).length > 0, 'the repository\'s package.json keeps its devDependencies');
  assert.deepEqual(manifest, packedManifest(repoPkg), 'the packed package.json is the repository\'s without devDependencies');
  assert.ok(Object.keys(manifest.dependencies).length > 0);
  const devNames = Object.keys(repoPkg.devDependencies);
  assert.deepEqual(packAgreementProblems(manifest, wrap, devNames), []);

  // The check bites: the repository's own package.json, a devDependency in
  // the packed install, a pin off, an orphan entry.
  assert.ok(packAgreementProblems(repoPkg, wrap, devNames).includes('the packed package.json lists devDependencies'));
  const [devName, devRange] = Object.entries(repoPkg.devDependencies)[0];
  const devVersion = devRange.replace(/^\D*/, '');
  const rootDev = structuredClone(wrap);
  rootDev.packages[''].devDependencies = { [devName]: devRange };
  assert.deepEqual(packAgreementProblems(manifest, rootDev, devNames), ['the shrinkwrap\'s root lists devDependencies']);
  // Required from the root, so the orphan check cannot see it: only the
  // devDependency check does.
  const leakedManifest = structuredClone(manifest);
  leakedManifest.dependencies[devName] = devVersion;
  const leaked = structuredClone(wrap);
  leaked.packages[''].dependencies[devName] = devVersion;
  leaked.packages[`node_modules/${devName}`] = { version: devVersion };
  assert.deepEqual(packAgreementProblems(leakedManifest, leaked, devNames), [
    `node_modules/${devName}: a devDependency is in the shrinkwrap`,
    `dependencies.${devName}: a devDependency is in the packed package.json`,
  ]);
  const [name, pin] = Object.entries(manifest.dependencies)[0];
  const off = structuredClone(wrap);
  off.packages[`node_modules/${name}`].version = `${pin}-off`;
  assert.deepEqual(packAgreementProblems(manifest, off, devNames), [`dependencies.${name}: the shrinkwrap has ${pin}-off, package.json ${pin}`]);
  const orphan = structuredClone(wrap);
  orphan.packages['node_modules/demo-orphan'] = { version: '1.0.0' };
  assert.deepEqual(packAgreementProblems(manifest, orphan, devNames), ['node_modules/demo-orphan: nothing requires it']);
  const missing = structuredClone(wrap);
  delete missing.packages[`node_modules/${name}`];
  assert.ok(packAgreementProblems(manifest, missing, devNames).includes(`dependencies.${name}: no entry in the shrinkwrap`));
});

// The shrinkwrap exists only inside a release tarball: the checkout's
// lockfile is pnpm-lock.yaml.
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
  assert.ok(locked.has(target), `${target} is in ${ROOT_LOCK}`);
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
  await assert.rejects(packRelease({ out, env: npm11(t), fetchImpl, log: (line) => logged.push(line) }),
    new RegExp(`the npm trust check refused the locks:\\nDOWNGRADE ${target}@[^ ]+ \\(${ROOT_LOCK.replaceAll('.', '\\.')}\\): earlier versions had trusted publisher, this one has no trust evidence`));
  assert.ok(fetched.includes(target) && fetched.length === locked.size, 'one fetch per locked package');
  assert.deepEqual(fs.readdirSync(out), [], 'nothing was packed');

  const offline = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(packRelease({ out, env: npm11(t), fetchImpl: offline, log: () => {} }), /FAILED [^:]+: could not read https:\/\/registry\.npmjs\.org\/.+: HTTP 503/);
  assert.deepEqual(fs.readdirSync(out), [], 'nothing was packed when the registry could not be read');
});

test('a registry that never answers fails the pack within the check\'s run-wide limit', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-trust-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  // The check's limit timer is unref'd and this fake fetch holds nothing open:
  // a ref'd timer keeps the event loop alive until the pack has failed, so the
  // file runs under a bare `node --test` too.
  const keepAlive = setInterval(() => {}, 2 ** 30);
  t.after(() => clearInterval(keepAlive));
  // Never resolves; rejects only when the check's signal aborts.
  const hang = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const started = Date.now();
  await assert.rejects(packRelease({ out, env: npm11(t), fetchImpl: hang, trustOptions: { timeoutMs: 200 }, log: () => {} }),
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
  await assert.rejects(packRelease({ out, env: npm11(t), trustCheck }), /refused by the test/);
  assert.ok(seen.includes(ROOT_LOCK) && seen.includes(SHRINKWRAP), 'the check runs on the extracted commit, after the shrinkwrap is written');
  assert.deepEqual(fs.readdirSync(out), []);
});

test('the tree that is packed holds the cut changelog; the checkout keeps the full one', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-changelog-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const before = fs.readFileSync(path.join(repoRoot, CHANGELOG), 'utf8');
  let shipped;
  let source;
  let manifest;
  const trustCheck = async (dir) => {
    shipped = fs.readFileSync(path.join(dir, CHANGELOG), 'utf8');
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    source = execFileSync('git', ['-C', repoRoot, 'show', `HEAD:${CHANGELOG}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    throw new Error('stopped by the test');
  };
  await assert.rejects(packRelease({ out, env: npm11(t), trustCheck }), /stopped by the test/);
  assert.deepEqual(shippedChangelogProblems(shipped, source, manifest), []);
  assert.ok(shipped.length < source.length, 'the packed changelog is the cut copy');
  assert.equal(fs.readFileSync(path.join(repoRoot, CHANGELOG), 'utf8'), before, 'the checkout\'s changelog is untouched');
});

test('the tree that is packed holds the trimmed index.html; the checkout keeps the commented one', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-index-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const before = fs.readFileSync(path.join(repoRoot, INDEX_HTML), 'utf8');
  let shipped;
  let source;
  const trustCheck = async (dir) => {
    shipped = fs.readFileSync(path.join(dir, INDEX_HTML), 'utf8');
    source = execFileSync('git', ['-C', repoRoot, 'show', `HEAD:${INDEX_HTML}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    throw new Error('stopped by the test');
  };
  await assert.rejects(packRelease({ out, env: npm11(t), trustCheck }), /stopped by the test/);
  assert.equal(shipped, trimIndexHtml(source), 'the packed index.html is the commit\'s, its style trimmed');
  assert.ok(source.length - shipped.length > 80_000, `the packed copy is ${source.length - shipped.length} bytes smaller`);
  assert.equal(fs.readFileSync(path.join(repoRoot, INDEX_HTML), 'utf8'), before, 'the checkout\'s index.html is untouched');
});

test('a tree ships the converter\'s shrinkwrap of its pnpm-lock.yaml, and a tree without one does not pack', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-pnpm-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manifest = { name: 'demo-root', version: '1.0.0', dependencies: { 'demo-a': '1.0.0', 'demo-b': '1.0.0', 'demo-c': '2.0.0' } };
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ name: 'demo-root', version: '1.0.0', lockfileVersion: 3, packages: { '': {} } }));
  assert.throws(() => shrinkwrapOfTree(dir, manifest), /the tree has no pnpm-lock\.yaml to write npm-shrinkwrap\.json from/, 'a package-lock.json alone is not read');
  fs.writeFileSync(path.join(dir, PNPM_LOCK), pnpmFixture('conflict.yaml'));
  const wrap = shrinkwrapOfTree(dir, manifest);
  assert.equal(wrap.packages['node_modules/demo-a/node_modules/demo-c/node_modules/demo-d'].version, '2.0.0');
  fs.writeFileSync(path.join(dir, PNPM_LOCK), pnpmFixture('tarball-entry.yaml'));
  assert.throws(() => shrinkwrapOfTree(dir, { ...manifest, dependencies: { 'demo-a': '1.0.0' } }), /resolves to a tarball/);
});

// npm 12 leaves the shrinkwrap out; the .npmrc policy needs 11.17.0 or newer.
test('only an npm from 11.17.0 up to below 12 packs the release', () => {
  assert.equal(packNpmProblem('11.17.0\n'), null);
  assert.equal(packNpmProblem('11.19.1'), null);
  assert.match(packNpmProblem('11.16.9'), /^npm 11\.16\.9 cannot pack the release: it needs npm 11\.17\.0 or newer, below 12$/);
  assert.match(packNpmProblem('10.9.2'), /needs npm 11\.17\.0 or newer, below 12/);
  assert.match(packNpmProblem('12.0.0'), /^npm 12\.0\.0 cannot pack the release: it needs npm 11\.17\.0 or newer, below 12 \(npm 12 never packs a shrinkwrap\)$/);
  assert.match(packNpmProblem(''), /could not read the npm version/);
});

test('packRelease refuses an npm outside 11.17 to below 12 before it packs', async (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-npm-test-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  for (const version of ['11.16.0', '12.0.0']) {
    const fake = path.join(out, `npm-${version}.cjs`);
    fs.writeFileSync(fake, `if (process.argv[2] === '--version') console.log(${JSON.stringify(version)}); else { console.error('packed'); process.exit(3); }\n`);
    let checked = false;
    await assert.rejects(packRelease({ out: path.join(out, 'dest'), env: { ...process.env, OAR_PACK_NPM_CLI: fake }, trustCheck: async () => { checked = true; return []; } }),
      new RegExp(`^Error: npm ${version.replaceAll('.', '\\.')} cannot pack the release: it needs npm 11\\.17\\.0 or newer, below 12`));
    assert.equal(checked, false, `npm ${version}: the trust check did not run`);
    assert.equal(fs.existsSync(path.join(out, 'dest')), false, `npm ${version}: nothing was written`);
  }
});

// The npm gate is the first step: a wrong npm stops the pack before git reads
// the commit, before any file is written and before the trust check fetches.
test('a wrong npm stops the pack before git, any file and the trust check', async (t) => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-npm-first-'));
  t.after(() => fs.rmSync(box, { recursive: true, force: true }));
  const fake = path.join(box, 'npm-12.cjs');
  fs.writeFileSync(fake, "if (process.argv[2] === '--version') console.log('12.0.0'); else process.exit(3);\n");
  // Not a git repository: had git archive run first, it would fail with git's error.
  const repo = path.join(box, 'not-a-repo');
  fs.mkdirSync(repo);
  const calls = [];
  await assert.rejects(packRelease({
    repo,
    out: path.join(box, 'dest'),
    env: { ...process.env, OAR_PACK_NPM_CLI: fake },
    fetchImpl: async () => { calls.push('fetch'); throw new Error('fetched'); },
    trustCheck: async () => { calls.push('trust check'); return []; },
    log: () => {},
  }), /^Error: npm 12\.0\.0 cannot pack the release/);
  assert.deepEqual(calls, [], 'neither the trust check nor a fetch ran');
  assert.deepEqual(fs.readdirSync(repo), [], 'nothing was written into the repository');
  assert.equal(fs.existsSync(path.join(box, 'dest')), false, 'no --out folder was made');
});

test('packRelease writes the shrinkwrap from a commit\'s pnpm-lock.yaml before the trust check', async (t) => {
  clearGitConfigEnv();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-pnpm-repo-'));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pack-pnpm-out-'));
  t.after(() => { for (const dir of [repo, out]) fs.rmSync(dir, { recursive: true, force: true }); });
  const manifest = { name: 'demo-root', version: '1.0.0', files: [SHRINKWRAP], dependencies: { 'demo-a': '1.0.0', 'demo-b': '1.0.0', 'demo-c': '2.0.0' } };
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(repo, PNPM_LOCK), pnpmFixture('conflict.yaml'));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'demo');
  let shipped;
  const trustCheck = async (dir) => {
    shipped = JSON.parse(fs.readFileSync(path.join(dir, SHRINKWRAP), 'utf8'));
    throw new Error('stopped by the test');
  };
  await assert.rejects(packRelease({ repo, out, env: npm11(t), trustCheck }), /stopped by the test/);
  assert.deepEqual(shipped, shrinkwrapFromPnpmLock(readPnpmLock(pnpmFixture('conflict.yaml')), manifest));
  assert.deepEqual(fs.readdirSync(out), []);
});
