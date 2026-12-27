// scripts/npm-trust-check.mjs, offline: registry documents of invented
// packages through an injected fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { clearGitConfigEnv } from '../tests/helpers/git-env.mjs';
import {
  EXCEPTIONS_FILE, checkTrust, formatReport, isPrerelease, lockPaths, lockShapeProblems, lockedPackages, main,
  parseExceptions, parseLock, readRef, readTree, registryUrl, skippedEntries, trustDowngrade, trustEvidence, trustFailed,
} from './npm-trust-check.mjs';

// The registry's version-entry shape the check reads (pnpm's trustChecks.ts).
const NONE = {};
const PROVENANCE = { dist: { attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/x', provenance: { predicateType: 'https://slsa.dev/provenance/v1' } } } };
const TRUSTED = { _npmUser: { name: 'GitHub Actions', trustedPublisher: { id: 'github', oidcConfigId: 'oidc:demo' } }, ...PROVENANCE };
const STAGED = { _npmUser: { name: 'demo-maintainer', approver: { name: 'demo-approver' } } };

/** A registry document: [version, evidence, day of December 2026] in publish order. */
function doc(name, rows) {
  const versions = {};
  const time = { created: '2026-12-01T00:00:00.000Z', modified: '2026-12-31T00:00:00.000Z' };
  for (const [version, evidence, day] of rows) {
    versions[version] = { name, version, ...structuredClone(evidence) };
    time[version] = `2026-12-${String(day).padStart(2, '0')}T12:00:00.000Z`;
  }
  return { name, versions, time };
}

function lockOf(entries) {
  const packages = { '': { name: 'demo-root', version: '1.0.0' } };
  for (const [key, version, resolved] of entries) {
    const name = key.slice(key.lastIndexOf('node_modules/') + 13);
    const base = name.split('/').pop();
    packages[key] = { version, resolved: resolved ?? `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`, integrity: 'sha512-AAAA' };
  }
  return { name: 'demo-root', version: '1.0.0', lockfileVersion: 3, packages };
}

function fakeFetch(docs, calls = []) {
  return async (url, options) => {
    calls.push(url);
    assert.equal(options.headers.accept, 'application/json');
    assert.ok(options.signal, 'every fetch has a timeout');
    const name = decodeURIComponent(url.slice('https://registry.npmjs.org/'.length));
    if (!docs[name]) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => structuredClone(docs[name]) };
  };
}

test('trust evidence: staged publish > trusted publisher (with provenance) > provenance > none', () => {
  assert.equal(trustEvidence(STAGED), 'stagedPublish');
  assert.equal(trustEvidence({ ...TRUSTED, ...STAGED }), 'stagedPublish');
  assert.equal(trustEvidence(TRUSTED), 'trustedPublisher');
  assert.equal(trustEvidence({ _npmUser: TRUSTED._npmUser }), undefined, 'a trusted publisher without provenance is no evidence');
  assert.equal(trustEvidence(PROVENANCE), 'provenance');
  assert.equal(trustEvidence({ dist: { attestations: { url: 'x' } } }), undefined);
  assert.equal(trustEvidence(NONE), undefined);
  assert.equal(trustEvidence(undefined), undefined);
});

test('a version below the strongest earlier evidence is a downgrade; equal or stronger is not', () => {
  const d = doc('demo-a', [['1.0.0', NONE, 1], ['1.1.0', PROVENANCE, 2], ['1.2.0', TRUSTED, 3], ['1.3.0', PROVENANCE, 4], ['1.4.0', NONE, 5], ['1.5.0', TRUSTED, 6]]);
  assert.equal(trustDowngrade(d, '1.0.0'), null, 'nothing before it');
  assert.equal(trustDowngrade(d, '1.1.0'), null);
  assert.equal(trustDowngrade(d, '1.2.0'), null);
  assert.deepEqual(trustDowngrade(d, '1.3.0'), { earlier: 'trustedPublisher', current: 'provenance' });
  assert.deepEqual(trustDowngrade(d, '1.4.0'), { earlier: 'trustedPublisher', current: undefined });
  assert.equal(trustDowngrade(d, '1.5.0'), null);
  assert.equal(trustDowngrade(doc('demo-none', [['1.0.0', NONE, 1], ['2.0.0', NONE, 2]]), '2.0.0'), null, 'no evidence ever: nothing to lose');
});

test('history is ordered by publish time, not by semver', () => {
  // A backport 1.0.1 published after 2.0.0 (trusted) without evidence.
  const d = doc('demo-b', [['1.0.0', NONE, 1], ['2.0.0', TRUSTED, 2], ['1.0.1', NONE, 3]]);
  assert.deepEqual(trustDowngrade(d, '1.0.1'), { earlier: 'trustedPublisher', current: undefined });
  // A 3.0.0 published before the trusted 2.0.0 counts nothing from it.
  const e = doc('demo-c', [['3.0.0', NONE, 1], ['2.0.0', TRUSTED, 2]]);
  assert.equal(trustDowngrade(e, '3.0.0'), null);
});

test('a stable version ignores earlier prereleases; a prerelease compares with all', () => {
  const d = doc('demo-d', [['1.0.0', NONE, 1], ['2.0.0-beta.1', TRUSTED, 2], ['2.0.0', NONE, 3], ['2.1.0-rc.0', NONE, 4]]);
  assert.equal(trustDowngrade(d, '2.0.0'), null, 'only the prerelease had evidence');
  assert.deepEqual(trustDowngrade(d, '2.1.0-rc.0'), { earlier: 'trustedPublisher', current: undefined });
  assert.equal(isPrerelease('2.0.0-beta.1'), true);
  assert.equal(isPrerelease('2.0.0'), false);
  assert.equal(isPrerelease('2.0.0+build-7'), false);
  // semver.prerelease(version, true), as pnpm reads it: the loose grammar.
  assert.equal(isPrerelease('1.0.0beta1'), true);
  assert.equal(isPrerelease('1.0.10'), false);
  assert.equal(isPrerelease('1.2.3-'), true, 'loosely, "-" is the prerelease part');
  assert.equal(isPrerelease('v1.2.3-alpha'), true);
  assert.equal(isPrerelease('not-a-version'), false);
});

test('staged publish: an approver outranks everything, and losing it is a downgrade', () => {
  const d = doc('demo-e', [['1.0.0', STAGED, 1], ['1.1.0', TRUSTED, 2], ['1.2.0', STAGED, 3]]);
  assert.deepEqual(trustDowngrade(d, '1.1.0'), { earlier: 'stagedPublish', current: 'trustedPublisher' });
  assert.equal(trustDowngrade(d, '1.2.0'), null);
});

test('a document that cannot date or hold the version fails closed', () => {
  const d = doc('demo-f', [['1.0.0', NONE, 1]]);
  assert.throws(() => trustDowngrade({ ...d, time: undefined }, '1.0.0'), /no "time"/);
  assert.throws(() => trustDowngrade(d, '9.9.9'), /no time for 9\.9\.9/);
  const noEntry = structuredClone(d);
  delete noEntry.versions['1.0.0'];
  assert.throws(() => trustDowngrade(noEntry, '1.0.0'), /no version 1\.0\.0/);
  const junk = structuredClone(d);
  junk.time['1.0.0'] = 'yesterday-ish';
  assert.throws(() => trustDowngrade(junk, '1.0.0'), /time for 1\.0\.0 is not a date: "yesterday-ish"/);
});

test('lock parsing: registry entries only, nested and aliased names, no root, no links, no bundled', () => {
  const lock = lockOf([
    ['node_modules/demo-a', '1.0.0'],
    ['node_modules/@demo/scoped', '2.0.0'],
    ['node_modules/demo-a/node_modules/demo-b', '3.0.0'],
    ['node_modules/demo-git', '1.0.0', 'git+https://example.com/demo-git.git'],
  ]);
  lock.packages['node_modules/demo-alias'] = { name: 'demo-real', version: '4.0.0', resolved: 'https://registry.npmjs.org/demo-real/-/demo-real-4.0.0.tgz' };
  lock.packages['node_modules/demo-link'] = { link: true, resolved: 'packages/demo-link' };
  lock.packages['node_modules/demo-a/node_modules/demo-inside'] = { version: '1.0.0', inBundle: true };
  lock.packages['node_modules/demo-nowhere'] = { version: '1.0.0' };
  assert.deepEqual(lockedPackages(lock), [
    { name: 'demo-a', version: '1.0.0' },
    { name: '@demo/scoped', version: '2.0.0' },
    { name: 'demo-b', version: '3.0.0' },
    { name: 'demo-real', version: '4.0.0' },
  ]);
  assert.equal(skippedEntries(lock), 2, 'the link and the bundled entry');
  // An entry from elsewhere is not passed over unseen: it fails the check.
  assert.deepEqual(lockShapeProblems({ file: 'package-lock.json', lock }), [
    { id: 'package-lock.json node_modules/demo-git', problem: 'resolves to git+https://example.com/demo-git.git, not https://registry.npmjs.org/' },
    { id: 'package-lock.json node_modules/demo-nowhere', problem: 'resolves to nothing, not https://registry.npmjs.org/' },
  ]);
  for (const bad of [{ ...lock, lockfileVersion: 1 }, { lockfileVersion: 3 }, { lockfileVersion: 3, packages: [] }, null]) {
    assert.match(lockShapeProblems({ file: 'demo-lock.json', lock: bad })[0].problem, /not a lockfileVersion 2 or 3 lock with a "packages" object/);
  }
  assert.deepEqual(lockPaths(['package-lock.json', 'pnpm-lock.yaml', 'server/agent-sdks/demo/pin-lock.json', 'server/agent-sdks/demo/pin.json', 'x/package-lock.json']),
    ['pnpm-lock.yaml', 'server/agent-sdks/demo/pin-lock.json'], 'the root lock is pnpm-lock.yaml; a root package-lock.json is not one');
  assert.equal(registryUrl('@demo/scoped'), 'https://registry.npmjs.org/@demo%2Fscoped');
  assert.equal(registryUrl('demo-a'), 'https://registry.npmjs.org/demo-a');
});

test('exceptions: name@version with a reason, nothing else', () => {
  assert.deepEqual(parseExceptions('[]'), []);
  assert.deepEqual(parseExceptions('[{"package":"@demo/x@1.0.0","reason":"moved CI"}]'), [{ package: '@demo/x@1.0.0', reason: 'moved CI' }]);
  assert.throws(() => parseExceptions('{}'), /array/);
  assert.throws(() => parseExceptions('[{"package":"demo-x","reason":"r"}]'), /name@version/);
  assert.throws(() => parseExceptions('[{"package":"demo-x@1.0.0"}]'), /needs a "reason"/);
  assert.throws(() => parseExceptions('[{"package":"demo-x@1.0.0","reason":"  "}]'), /needs a "reason"/);
});

test('the committed exceptions list parses', () => {
  const repo = path.resolve(import.meta.dirname, '..');
  parseExceptions(fs.readFileSync(path.join(repo, EXCEPTIONS_FILE), 'utf8'));
});

test('checkTrust: one fetch per package, findings, exceptions, unused entries, fetch failures', async () => {
  const docs = {
    'demo-ok': doc('demo-ok', [['1.0.0', TRUSTED, 1], ['1.1.0', TRUSTED, 2]]),
    'demo-bad': doc('demo-bad', [['1.0.0', TRUSTED, 1], ['1.1.0', NONE, 2]]),
    'demo-excused': doc('demo-excused', [['1.0.0', PROVENANCE, 1], ['2.0.0', NONE, 2]]),
    '@demo/scoped': doc('@demo/scoped', [['1.0.0', NONE, 1]]),
  };
  const calls = [];
  const locks = [
    { file: 'package-lock.json', lock: lockOf([['node_modules/demo-ok', '1.1.0'], ['node_modules/demo-bad', '1.1.0'], ['node_modules/@demo/scoped', '1.0.0']]) },
    { file: 'server/agent-sdks/demo/pin-lock.json', lock: lockOf([['node_modules/demo-ok', '1.0.0'], ['node_modules/demo-bad', '1.1.0'], ['node_modules/demo-excused', '2.0.0'], ['node_modules/demo-gone', '1.0.0']]) },
  ];
  const exceptions = [
    { package: 'demo-excused@2.0.0', reason: 'left CI publishing on purpose' },
    { package: 'demo-ok@1.1.0', reason: 'no longer needed' },
    { package: 'demo-absent@1.0.0', reason: 'not in any lock' },
  ];
  const result = await checkTrust({ locks, exceptions, fetchImpl: fakeFetch(docs, calls), concurrency: 2 });
  assert.equal(calls.length, 5, 'one document per package, however many locks and versions');
  assert.equal(new Set(calls).size, 5);
  assert.ok(calls.includes('https://registry.npmjs.org/@demo%2Fscoped'));
  assert.equal(result.packages, 5);
  assert.equal(result.versions, 5);
  assert.deepEqual(result.findings, [{ id: 'demo-bad@1.1.0', files: ['package-lock.json', 'server/agent-sdks/demo/pin-lock.json'], earlier: 'trustedPublisher', current: undefined }]);
  assert.deepEqual(result.excepted.map((e) => e.id), ['demo-excused@2.0.0']);
  assert.deepEqual(result.unused, ['demo-ok@1.1.0', 'demo-absent@1.0.0']);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].problem, /could not read https:\/\/registry\.npmjs\.org\/demo-gone: HTTP 404/);
  const lines = formatReport(result, 2);
  assert.match(lines[0], /^DOWNGRADE demo-bad@1\.1\.0 \(package-lock\.json, server\/agent-sdks\/demo\/pin-lock\.json\): earlier versions had trusted publisher, this one has no trust evidence$/);
  assert.ok(lines.some((line) => /^FAILED demo-gone: could not read/.test(line)));
  assert.ok(lines.some((line) => /^excepted demo-excused@2\.0\.0: provenance attestation before, no trust evidence now \(left CI publishing on purpose\)$/.test(line)));
  assert.ok(lines.some((line) => /^unused exception demo-absent@1\.0\.0/.test(line)));
  assert.deepEqual(result.levels, { stagedPublish: 0, trustedPublisher: 2, provenance: 0, none: 3 });
  assert.match(lines.at(-2), /5 versions of 5 packages in 2 locks: 1 downgrades, 1 unreadable, 1 excepted, 0 lock entries passed over \(links, bundled\)$/);
  assert.equal(lines.at(-1), 'locked versions by evidence: 0 staged publish, 2 trusted publisher, 0 provenance, 3 none');
});

test('checkTrust: a thrown fetch, a bad document and a version missing from it fail closed', async () => {
  const locks = [{ file: 'package-lock.json', lock: lockOf([['node_modules/demo-net', '1.0.0'], ['node_modules/demo-unpub', '2.0.0']]) }];
  const fetchImpl = async (url) => {
    if (url.endsWith('demo-net')) throw new Error('network down');
    return { ok: true, status: 200, json: async () => doc('demo-unpub', [['1.0.0', NONE, 1]]) };
  };
  const result = await checkTrust({ locks, fetchImpl });
  assert.deepEqual(result.failures.map((f) => f.id), ['demo-net', 'demo-unpub@2.0.0']);
  assert.match(result.failures[0].problem, /network down/);
  assert.match(result.failures[1].problem, /no time for 2\.0\.0/);
});

test('checkTrust: after a network failure no new fetch starts; the cause code is printed', async () => {
  const locks = [{ file: 'package-lock.json', lock: lockOf(['demo-a', 'demo-b', 'demo-c', 'demo-d'].map((n) => [`node_modules/${n}`, '1.0.0'])) }];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  };
  const result = await checkTrust({ locks, fetchImpl, concurrency: 1 });
  assert.equal(calls.length, 1);
  assert.deepEqual(result.failures.map((f) => f.id), ['demo-a', 'registry']);
  assert.equal(result.failures[0].problem, 'could not read https://registry.npmjs.org/demo-a: fetch failed (ECONNRESET)');
  assert.match(result.failures[1].problem, /network failure reaching the npm registry \(https:\/\/registry\.npmjs\.org\/\); 3 packages not checked/);
});

test('checkTrust: one run-wide limit; when the registry hangs it fails naming the registry', async () => {
  const locks = [{ file: 'package-lock.json', lock: lockOf(['demo-a', 'demo-b', 'demo-c'].map((n) => [`node_modules/${n}`, '1.0.0'])) }];
  const calls = [];
  const hang = (url, { signal }) => new Promise((resolve, reject) => {
    calls.push(url);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const started = Date.now();
  const result = await checkTrust({ locks, fetchImpl: hang, concurrency: 2, timeoutMs: 100 });
  assert.ok(Date.now() - started < 5_000);
  assert.equal(calls.length, 2, 'no fetch starts after the limit');
  assert.deepEqual(result.failures.map((f) => f.id), ['registry']);
  assert.equal(result.failures[0].problem, 'the npm registry (https://registry.npmjs.org/) did not answer within the check\'s limit of 0.1 s; 3 packages not checked');
});

test('checkTrust: an unknown lock shape and a run that checks no version fail', async () => {
  const fetchImpl = fakeFetch({});
  const shape = await checkTrust({ locks: [{ file: 'demo-lock.json', lock: { lockfileVersion: 1, dependencies: {} } }], fetchImpl });
  assert.deepEqual(shape.failures.map((f) => f.id), ['demo-lock.json']);
  const empty = await checkTrust({ locks: [{ file: 'package-lock.json', lock: lockOf([]) }], fetchImpl });
  assert.deepEqual(empty.failures, [{ id: 'locks', problem: 'no locked version was checked' }]);
  assert.equal(formatReport(empty, 1).at(-2), 'npm-trust-check: 0 versions of 0 packages in 1 locks: 0 downgrades, 1 unreadable, 0 excepted, 0 lock entries passed over (links, bundled)');
});

// A root pnpm-lock.yaml holding demo-ok@1.0.0.
const DEMO_OK_PNPM_LOCK = [
  "lockfileVersion: '9.0'", '', 'importers:', '  .:', '    dependencies:', '      demo-ok:', '        specifier: 1.0.0', '        version: 1.0.0', '',
  'packages:', '  demo-ok@1.0.0:', '    resolution: {integrity: sha512-YQ==}', '', 'snapshots:', '  demo-ok@1.0.0: {}', '',
].join('\n');

function treeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-trust-check-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  write('pnpm-lock.yaml', DEMO_OK_PNPM_LOCK);
  write('server/agent-sdks/demo/pin-lock.json', lockOf([['node_modules/demo-bad', '1.1.0']]));
  write('server/agent-sdks/demo/pin.json', { name: 'demo' });
  write(EXCEPTIONS_FILE, '[]');
  return { dir, write };
}

const treeDocs = {
  'demo-ok': doc('demo-ok', [['1.0.0', NONE, 1]]),
  'demo-bad': doc('demo-bad', [['1.0.0', TRUSTED, 1], ['1.1.0', NONE, 2]]),
};

test('readTree and main read the root lock, the pin locks and the exceptions of a tree', async (t) => {
  const { dir, write } = treeFixture(t);
  assert.deepEqual(readTree(dir).locks.map((l) => l.file), ['pnpm-lock.yaml', 'server/agent-sdks/demo/pin-lock.json']);
  write('package-lock.json', lockOf([['node_modules/demo-bad', '1.1.0']]));
  assert.deepEqual(readTree(dir).locks.map((l) => l.file), ['pnpm-lock.yaml', 'server/agent-sdks/demo/pin-lock.json'], 'a root package-lock.json is not read');
  const out = [];
  const err = [];
  const run = (argv) => main(argv, { repo: dir, fetchImpl: fakeFetch(treeDocs), out: (s) => out.push(s), error: (s) => err.push(s) });
  assert.equal(await run([]), 1);
  assert.match(err[0], /^DOWNGRADE demo-bad@1\.1\.0 \(server\/agent-sdks\/demo\/pin-lock\.json\)/);
  write(EXCEPTIONS_FILE, [{ package: 'demo-bad@1.1.0', reason: 'demo' }]);
  err.length = 0;
  assert.equal(await run([]), 0);
  assert.deepEqual(err, []);
  assert.match(out.at(-2), /2 versions of 2 packages in 2 locks: 0 downgrades, 0 unreadable, 1 excepted/);
  // Named files: only those, under the tree's exceptions; an exception for
  // another lock is not "unused" there (agent-sdk-lock.mjs names one lock).
  out.length = 0;
  assert.equal(await run([path.join(dir, 'pnpm-lock.yaml')]), 0);
  assert.match(out.at(-2), /1 versions of 1 packages in 1 locks/);
  assert.deepEqual(out.filter((line) => /unused exception/.test(line)), []);
  assert.deepEqual(err, []);
  // The whole tree without the excepted version: the exception is unused.
  write('server/agent-sdks/demo/pin-lock.json', lockOf([['node_modules/demo-ok', '1.0.0']]));
  out.length = 0;
  assert.equal(await run([]), 0);
  assert.ok(out.some((line) => /^unused exception demo-bad@1\.1\.0: it skips nothing/.test(line)));
  assert.equal(await run(['--nope']), 2);
  assert.match(err.pop(), /unknown option --nope/);
});

test('readRef reads a commit\'s locks and exceptions, not the working tree', (t) => {
  clearGitConfigEnv();
  const { dir, write } = treeFixture(t);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'demo');
  write('server/agent-sdks/demo/pin-lock.json', lockOf([['node_modules/demo-other', '9.0.0']]));
  const { locks, exceptions } = readRef('HEAD', { repo: dir });
  assert.deepEqual(locks.map((l) => l.file), ['pnpm-lock.yaml', 'server/agent-sdks/demo/pin-lock.json']);
  assert.deepEqual(lockedPackages(locks[1].lock), [{ name: 'demo-bad', version: '1.1.0' }]);
  assert.deepEqual(exceptions, []);
});

// pnpm-lock.yaml (lockfileVersion 9.0):
// the hand-written fixtures of tests/fixtures/pnpm-lock/.
const pnpmFixture = (name) => fs.readFileSync(path.resolve(import.meta.dirname, '..', 'tests', 'fixtures', 'pnpm-lock', name), 'utf8');

test('a pnpm lock: every entry of every document counts, scoped and peer-free', () => {
  const lock = parseLock('pnpm-lock.yaml', pnpmFixture('two-documents.yaml'));
  assert.deepEqual(lockedPackages(lock), [{ name: 'demo-pm', version: '11.0.0' }, { name: 'demo-a', version: '1.0.0' }]);
  assert.equal(skippedEntries(lock), 0);
  assert.deepEqual(lockShapeProblems({ file: 'pnpm-lock.yaml', lock }), []);
  const plain = parseLock('pnpm-lock.yaml', pnpmFixture('plain.yaml'));
  assert.equal(lockedPackages(plain).length, 9, 'dev and per-platform entries are checked too');
  assert.deepEqual(lockPaths(['pnpm-lock.yaml', 'package-lock.json', 'x/pnpm-lock.yaml']), ['pnpm-lock.yaml']);
  assert.throws(() => parseLock('pnpm-lock.yaml', 'lockfileVersion: 5.4\n'), /lockfileVersion 5\.4, this reader reads '9\.0' only/);
});

test('a pnpm lock with a tarball, a git or a folder entry, or one without integrity, fails the check', async () => {
  const fetchImpl = fakeFetch({ 'demo-a': doc('demo-a', [['1.0.0', NONE, 1]]) });
  const failed = async (text) => (await checkTrust({ locks: [{ file: 'pnpm-lock.yaml', lock: parseLock('pnpm-lock.yaml', text) }], fetchImpl })).failures;
  assert.deepEqual(await failed(pnpmFixture('tarball-entry.yaml')), [{
    id: 'pnpm-lock.yaml demo-a@1.0.0',
    problem: 'resolves to a tarball (https://mirror.example.com/demo-a/-/demo-a-1.0.0.tgz), not https://registry.npmjs.org/',
  }]);
  assert.deepEqual((await failed(pnpmFixture('no-integrity.yaml'))).map((f) => f.problem), ['has no sha512 integrity']);
  const git = await failed(pnpmFixture('git-entry.yaml'));
  assert.ok(git.some((f) => /^pnpm-lock\.yaml demo-repo@git\+https:.* resolves to a git repository/.test(`${f.id} ${f.problem}`)));
  assert.ok(git.some((f) => /^pnpm-lock\.yaml demo-git@https:.* resolves to a tarball/.test(`${f.id} ${f.problem}`)));
  assert.equal(trustFailed({ findings: [], failures: git }), true);
  // A git reference in a snapshot is no registry version: the lock is not read.
  const ref = pnpmFixture('plain.yaml').replace('demo-util: 1.2.0\n      demo-view', 'demo-util: git+https://example.com/example-org/demo-util.git#0123abc\n      demo-view');
  assert.throws(() => parseLock('pnpm-lock.yaml', ref), /not a version from the registry/);
});

test('a lock pnpm wrote: all 8 entries are checked, a downgrade in it is found', async () => {
  const lock = parseLock('pnpm-lock.yaml', pnpmFixture('real-trimmed.yaml'));
  assert.deepEqual(lockShapeProblems({ file: 'pnpm-lock.yaml', lock }), []);
  const locked = lockedPackages(lock);
  assert.deepEqual(locked.map(({ name, version }) => `${name}@${version}`).sort(), ['debug@4.4.3', 'fsevents@2.3.2', 'ms@2.1.3',
    'playwright-core@1.62.1', 'playwright@1.62.1', 'socket.io-adapter@2.5.8', 'ws@8.21.3', 'ws@8.22.1']);
  const docs = {};
  for (const { name, version } of locked) docs[name] = doc(name, [...(docs[name] ? Object.keys(docs[name].versions) : []), version].map((v, i) => [v, PROVENANCE, i + 1]));
  const locks = [{ file: 'pnpm-lock.yaml', lock }];
  const ok = await checkTrust({ locks, fetchImpl: fakeFetch(docs) });
  assert.equal(trustFailed(ok), false);
  assert.deepEqual([ok.packages, ok.versions, ok.levels.provenance], [7, 8, 8]);
  docs.ws = doc('ws', [['8.21.3', PROVENANCE, 1], ['8.22.1', NONE, 2]]);
  const bad = await checkTrust({ locks, fetchImpl: fakeFetch(docs) });
  assert.equal(trustFailed(bad), true);
  assert.deepEqual(bad.findings.map((f) => f.id), ['ws@8.22.1']);
  // a packages key with a peer suffix: no name@version the check could read
  const peered = parseLock('pnpm-lock.yaml', pnpmFixture('real-trimmed.yaml').replace('  ms@2.1.3:\n',
    '  demo-p@1.0.0(ms@2.1.3):\n    resolution: {integrity: sha512-ZGVtbw==}\n\n  ms@2.1.3:\n'));
  const result = await checkTrust({ locks: [{ file: 'pnpm-lock.yaml', lock: peered }], fetchImpl: fakeFetch(docs) });
  assert.deepEqual(result.failures, [{ id: 'pnpm-lock.yaml demo-p@1.0.0(ms@2.1.3)', problem: 'is not a registry name@version' }]);
  assert.equal(trustFailed(result), true);
});

test('readTree, readRef and main read pnpm-lock.yaml beside the pin locks', async (t) => {
  clearGitConfigEnv();
  const { dir, write } = treeFixture(t);
  write('pnpm-lock.yaml', pnpmFixture('conflict.yaml'));
  assert.deepEqual(readTree(dir).locks.map((l) => l.file), ['pnpm-lock.yaml', 'server/agent-sdks/demo/pin-lock.json']);
  const docs = { ...treeDocs };
  for (const name of ['demo-a', 'demo-b', 'demo-c', 'demo-d']) docs[name] = doc(name, [['1.0.0', NONE, 1], ['2.0.0', NONE, 2]]);
  docs['demo-c'] = doc('demo-c', [['1.0.0', TRUSTED, 1], ['2.0.0', NONE, 2]]);
  const err = [];
  const run = (argv) => main(argv, { repo: dir, fetchImpl: fakeFetch(docs), out: () => {}, error: (s) => err.push(s) });
  assert.equal(await run([]), 1);
  assert.deepEqual(err.filter((line) => line.startsWith('DOWNGRADE')).map((line) => line.split(':')[0]),
    ['DOWNGRADE demo-bad@1.1.0 (server/agent-sdks/demo/pin-lock.json)', 'DOWNGRADE demo-c@2.0.0 (pnpm-lock.yaml)']);
  err.length = 0;
  write('pnpm-lock.yaml', pnpmFixture('tarball-entry.yaml'));
  assert.equal(await run([path.join(dir, 'pnpm-lock.yaml')]), 1);
  assert.ok(err.some((line) => /^FAILED \S*pnpm-lock\.yaml demo-a@1\.0\.0: resolves to a tarball/.test(line)));
  write('pnpm-lock.yaml', pnpmFixture('two-documents.yaml'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'demo');
  const { locks } = readRef('HEAD', { repo: dir });
  assert.deepEqual(locks.map((l) => l.file), ['pnpm-lock.yaml', 'server/agent-sdks/demo/pin-lock.json']);
  assert.deepEqual(lockedPackages(locks[0].lock).map((p) => p.name), ['demo-pm', 'demo-a']);
});
