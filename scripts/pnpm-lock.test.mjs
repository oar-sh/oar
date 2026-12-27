// scripts/pnpm-lock.mjs on hand-written lockfileVersion 9.0 fixtures
// (tests/fixtures/pnpm-lock/): the reader, the shrinkwrap converter and its
// self-check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertShrinkwrapResolves, lookup, placeRuntimeTree, pnpmLockProblems, readPnpmLock, registryTarball,
  shrinkwrapFromPnpmLock, splitDocuments, splitKey,
} from './pnpm-lock.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNPM_FIXTURES = path.join(repoRoot, 'tests', 'fixtures', 'pnpm-lock');
const fixtureText = (name) => fs.readFileSync(path.join(PNPM_FIXTURES, name), 'utf8');
const fixture = (name) => readPnpmLock(fixtureText(name));

/** A package.json whose pins are the lock importer's specifiers. */
function manifestOf(lock, extra = {}) {
  const dependencies = {};
  for (const [alias, ref] of Object.entries(lock.importer.dependencies)) dependencies[alias] = ref.specifier;
  return { name: 'demo-root', version: '1.0.0', license: 'MIT', dependencies, ...extra };
}

test('keys: name@version with a peer suffix, scoped names, and what is not a registry version', () => {
  assert.deepEqual(splitKey('demo-a@1.0.0'), { name: 'demo-a', version: '1.0.0', peers: '' });
  assert.deepEqual(splitKey('@demo/tool@1.0.0-rc.1(demo-web@2.0.0)(demo-b@1.0.0(demo-web@2.0.0))'),
    { name: '@demo/tool', version: '1.0.0-rc.1', peers: '(demo-web@2.0.0)(demo-b@1.0.0(demo-web@2.0.0))' });
  for (const bad of ['demo-a', 'demo-a@^1.0.0', 'demo-a@link:../a', 'demo-a@file:demo.tgz', 'demo-a@1.0.0(x@1.0.0',
    'demo-a@git+https://example.com/example-org/demo.git#abc', 'Demo A@1.0.0']) {
    assert.equal(splitKey(bad), null, bad);
  }
});

test('a plain lock: importer, snapshots, dev by reach, platform fields, peers and npm aliases', () => {
  const lock = fixture('plain.yaml');
  assert.equal(lock.format, 'pnpm-lock');
  assert.deepEqual(Object.keys(lock.importer.dependencies), ['better-sqlite3', 'demo-server']);
  assert.deepEqual(lock.importer.devDependencies['demo-test'], { id: 'demo-test@2.0.0', name: 'demo-test', version: '2.0.0', specifier: '2.0.0' });
  const dev = Object.values(lock.packages).filter((pkg) => pkg.dev).map((pkg) => pkg.id).sort();
  assert.deepEqual(dev, ['demo-dev-only@1.0.0', 'demo-test@2.0.0', 'demo-watch@1.0.0'], 'demo-util is runtime though a dev package needs it too');
  assert.deepEqual(lock.packages['demo-watch@1.0.0'].os, ['darwin']);
  const view = lock.packages['demo-view@3.0.0(demo-util@1.2.0)'];
  assert.equal(view.version, '3.0.0');
  assert.deepEqual(view.dependencies, { 'demo-util': 'demo-util@1.2.0' });
  assert.equal(lock.packages['demo-server@1.0.0'].dependencies['demo-width-cjs'], 'demo-width@4.2.3', 'an npm alias');
  assert.equal(lock.packages['better-sqlite3@13.0.3'].integrity, 'sha512-c3FsaXRlLWJldHRlcg==');
  assert.deepEqual(pnpmLockProblems(lock), []);
});

test('a second YAML document (pnpm\'s own tool versions) is read for its entries, not for the tree', () => {
  assert.deepEqual(splitDocuments('---\na: 1\n---\n\nb: 2\n').map((doc) => doc.firstLine), [2, 4]);
  const lock = fixture('two-documents.yaml');
  assert.deepEqual(Object.keys(lock.packages), ['demo-a@1.0.0']);
  assert.deepEqual(lock.entries.map((entry) => `${entry.key} ${entry.document}`), ['demo-pm@11.0.0 document 1', 'demo-a@1.0.0 project']);
  const twoProjects = `${fixtureText('conflict.yaml')}\n---\n${fixtureText('plain.yaml')}`;
  assert.throws(() => readPnpmLock(twoProjects), /2 documents: expected the project's document/);
});

test('the reader fails closed on any other shape', () => {
  const plain = fixtureText('plain.yaml');
  const cases = [
    [plain.replace("lockfileVersion: '9.0'", "lockfileVersion: '6.0'"), /lockfileVersion "6\.0", this reader reads '9\.0' only/],
    [plain.replace('  .:\n', '  packages/demo:\n'), /one importer "\." only/],
    [plain.replace('      demo-util: 1.2.0\n      demo-view', '      demo-util: link:../util\n      demo-view'), /demo-util is "link:\.\.\/util", not a version from the registry/],
    [plain.replace('demo-width-cjs: demo-width@4.2.3', 'demo-width-cjs: demo-width@4.2.4'), /names demo-width@4\.2\.4, which has no snapshot/],
    [plain.replace('  demo-util@1.2.0:\n    resolution: {integrity: sha512-dXRpbA==}\n', ''), /snapshot "demo-util@1\.2\.0" has no packages entry/],
    [plain.replace('demo-addon-api@8.0.0: {}', 'demo-addon-api@8.0.0: &anchor {}'), /pnpm-lock\.yaml: .*\(line \d+\)/],
    [`${plain}...\n`, /pnpm-lock\.yaml: /],
  ];
  for (const [text, pattern] of cases) assert.throws(() => readPnpmLock(text), pattern);
});

test('only an integrity resolution passes; tarball, git, folder and no integrity are problems', () => {
  assert.deepEqual(pnpmLockProblems(fixture('tarball-entry.yaml')), [
    { key: 'demo-a@1.0.0', problem: 'resolves to a tarball (https://mirror.example.com/demo-a/-/demo-a-1.0.0.tgz), not https://registry.npmjs.org/' },
  ]);
  assert.deepEqual(pnpmLockProblems(fixture('no-integrity.yaml')), [{ key: 'demo-a@1.0.0', problem: 'has no sha512 integrity' }]);
  const git = pnpmLockProblems(fixture('git-entry.yaml')).map(({ problem }) => problem);
  assert.equal(git.length, 4);
  assert.ok(git.some((p) => /^resolves to a git repository \(https:\/\/example\.com\/example-org\/demo-repo\.git\)/.test(p)));
  assert.ok(git.some((p) => /^resolves to a tarball \(https:\/\/codeload\.example\.com\//.test(p)));
  assert.equal(git.filter((p) => p === 'is not a registry name@version').length, 2);
  const folder = readPnpmLock(fixtureText('no-integrity.yaml').replace('resolution: {}', 'resolution: {directory: ../demo, type: directory}'));
  assert.match(pnpmLockProblems(folder)[0].problem, /^resolves to a folder \(\.\.\/demo\)/);
  const sha1 = readPnpmLock(fixtureText('no-integrity.yaml').replace('resolution: {}', 'resolution: {integrity: sha1-YQ==}'));
  assert.equal(pnpmLockProblems(sha1)[0].problem, 'has no sha512 integrity');
});

test('the shrinkwrap of a plain lock: runtime only, registry URLs, gypfile false, peers and aliases', () => {
  const lock = fixture('plain.yaml');
  const wrap = shrinkwrapFromPnpmLock(lock, manifestOf(lock, { bin: { demo: 'bin/demo.js' }, devDependencies: { 'demo-test': '2.0.0' } }));
  assert.deepEqual(Object.keys(wrap), ['name', 'version', 'lockfileVersion', 'requires', 'packages']);
  assert.deepEqual(wrap.packages[''], {
    name: 'demo-root', version: '1.0.0', license: 'MIT',
    dependencies: { 'better-sqlite3': '13.0.3', 'demo-server': '1.0.0' }, bin: { demo: 'bin/demo.js' },
  });
  assert.deepEqual(Object.keys(wrap.packages), ['', 'node_modules/better-sqlite3', 'node_modules/demo-addon-api',
    'node_modules/demo-server', 'node_modules/demo-util', 'node_modules/demo-view', 'node_modules/demo-width-cjs']);
  for (const [place, entry] of Object.entries(wrap.packages)) {
    if (!place) continue;
    const name = entry.name || place.slice('node_modules/'.length);
    assert.equal(entry.resolved, registryTarball(name, entry.version), place);
    assert.match(entry.integrity, /^sha512-/, place);
    assert.equal(entry.dev, undefined, place);
  }
  assert.equal(wrap.packages['node_modules/better-sqlite3'].gypfile, false);
  assert.equal(wrap.packages['node_modules/demo-server'].gypfile, undefined);
  assert.deepEqual(wrap.packages['node_modules/demo-server'].dependencies,
    { 'demo-util': '1.2.0', 'demo-view': '3.0.0', 'demo-width-cjs': 'npm:demo-width@4.2.3' });
  assert.deepEqual(wrap.packages['node_modules/demo-width-cjs'], {
    name: 'demo-width', version: '4.2.3', resolved: 'https://registry.npmjs.org/demo-width/-/demo-width-4.2.3.tgz', integrity: 'sha512-d2lkdGg=',
  });
  const view = wrap.packages['node_modules/demo-view'];
  assert.equal(view.dependencies, undefined, 'a resolved peer is no dependency of its own');
  assert.deepEqual(view.peerDependencies, { 'demo-util': '>=1' });
  assert.equal(registryTarball('@demo/tool', '1.0.0'), 'https://registry.npmjs.org/@demo/tool/-/tool-1.0.0.tgz');
});

test('a version conflict nests under its dependent; the hoist is the same every time', () => {
  const lock = fixture('conflict.yaml');
  const wrap = shrinkwrapFromPnpmLock(lock, manifestOf(lock));
  const tree = Object.fromEntries(Object.entries(wrap.packages).filter(([place]) => place).map(([place, entry]) => [place, entry.version]));
  assert.deepEqual(tree, {
    'node_modules/demo-a': '1.0.0',
    'node_modules/demo-a/node_modules/demo-c': '1.0.0',
    'node_modules/demo-a/node_modules/demo-c/node_modules/demo-d': '2.0.0',
    'node_modules/demo-b': '1.0.0',
    'node_modules/demo-c': '2.0.0',
    'node_modules/demo-d': '1.0.0',
  });
  assert.deepEqual(shrinkwrapFromPnpmLock(fixture('conflict.yaml'), manifestOf(lock)), wrap);
  const placed = new Set(Object.keys(wrap.packages));
  assert.equal(lookup(placed, 'node_modules/demo-a/node_modules/demo-c', 'demo-d'), 'node_modules/demo-a/node_modules/demo-c/node_modules/demo-d');
  assert.equal(lookup(placed, 'node_modules/demo-a', 'demo-d'), 'node_modules/demo-d');
  assert.equal(lookup(placed, '', 'demo-x'), null);
});

test('the self-check refuses a tree that does not resolve as the lock does', () => {
  const lock = fixture('conflict.yaml');
  const placements = placeRuntimeTree(lock);
  const good = shrinkwrapFromPnpmLock(lock, manifestOf(lock)).packages;
  assert.doesNotThrow(() => assertShrinkwrapResolves({ packages: good, placements, lock }));
  const variant = (change) => {
    const packages = structuredClone(good);
    change(packages);
    return () => assertShrinkwrapResolves({ packages, placements, lock });
  };
  const nested = 'node_modules/demo-a/node_modules/demo-c/node_modules/demo-d';
  assert.throws(variant((p) => { p[nested].version = '1.0.0'; }),
    /node_modules\/demo-a\/node_modules\/demo-c \(demo-c@1\.0\.0\): demo-d resolves to .*demo-d \(demo-d@1\.0\.0\), the lock names demo-d@2\.0\.0/);
  assert.throws(variant((p) => { delete p[nested]; }), /demo-d resolves to node_modules\/demo-d \(demo-d@1\.0\.0\), the lock names demo-d@2\.0\.0/);
  assert.throws(variant((p) => { delete p['node_modules/demo-a/node_modules/demo-c']; }), /demo-c@1\.0\.0 is placed nowhere/);
  assert.throws(variant((p) => { p['node_modules/demo-c'].version = '1.0.0'; }), /the root: demo-c resolves to node_modules\/demo-c \(demo-c@1\.0\.0\), the lock names demo-c@2\.0\.0/);
  assert.throws(variant((p) => { p['node_modules/demo-e'] = { version: '1.0.0' }; }), /node_modules\/demo-e is no placed runtime package/);
});

test('the converter refuses what cannot ship: per-platform runtime, exotic entries, pins off the lock', () => {
  const platform = fixture('platform-runtime.yaml');
  assert.throws(() => shrinkwrapFromPnpmLock(platform, manifestOf(platform)), /demo-native-linux-x64@1\.0\.0 is a per-platform build/);
  for (const name of ['tarball-entry.yaml', 'no-integrity.yaml', 'git-entry.yaml']) {
    const lock = fixture(name);
    assert.throws(() => shrinkwrapFromPnpmLock(lock, manifestOf(lock)), /the pnpm-lock\.yaml runtime part cannot ship:\n.*(tarball|integrity|git)/, name);
  }
  const plain = fixture('plain.yaml');
  assert.throws(() => shrinkwrapFromPnpmLock(plain, manifestOf(plain, { dependencies: { 'demo-server': '1.0.1' } })),
    /dependencies\.demo-server: package\.json says 1\.0\.1, the lock 1\.0\.0\ndependencies\.better-sqlite3: package\.json says nothing, the lock 13\.0\.3/);
  assert.throws(() => shrinkwrapFromPnpmLock({ packages: {} }, {}), /not a pnpm lock/);
});

// real-trimmed.yaml: entries pnpm itself wrote (`pnpm import`), trimmed to a
// nested version conflict, a darwin-only optional dev entry and peers.
test('a lock pnpm wrote: the reader, the nested ws, the dev-only fsevents and the integrity carried over', () => {
  const text = fixtureText('real-trimmed.yaml');
  assert.equal(splitDocuments(text).length, 1);
  const lock = readPnpmLock(text);
  const ids = (refs) => Object.fromEntries(Object.entries(refs).map(([alias, ref]) => [alias, ref.id ?? ref]));
  assert.deepEqual(ids(lock.importer.dependencies), { 'socket.io-adapter': 'socket.io-adapter@2.5.8', ws: 'ws@8.22.1' });
  assert.deepEqual(ids(lock.importer.devDependencies), { playwright: 'playwright@1.62.1' });
  const shape = Object.fromEntries(Object.entries(lock.packages).map(([id, p]) => [id,
    [p.dev, p.optional, p.os ?? null, ids(p.dependencies), ids(p.optionalDependencies)]]));
  assert.deepEqual(shape, {
    'debug@4.4.3': [false, false, null, { ms: 'ms@2.1.3' }, {}],
    'fsevents@2.3.2': [true, true, ['darwin'], {}, {}],
    'ms@2.1.3': [false, false, null, {}, {}],
    'playwright-core@1.62.1': [true, false, null, {}, {}],
    'playwright@1.62.1': [true, false, null, { 'playwright-core': 'playwright-core@1.62.1' }, { fsevents: 'fsevents@2.3.2' }],
    'socket.io-adapter@2.5.8': [false, false, null, { debug: 'debug@4.4.3', ws: 'ws@8.21.3' }, {}],
    'ws@8.21.3': [false, false, null, {}, {}],
    'ws@8.22.1': [false, false, null, {}, {}],
  });
  assert.deepEqual(lock.packages['debug@4.4.3'].peerDependenciesMeta, { 'supports-color': { optional: true } });
  assert.deepEqual(pnpmLockProblems(lock), []);

  const wrap = shrinkwrapFromPnpmLock(lock, manifestOf(lock, { devDependencies: { playwright: '1.62.1' } }));
  const tree = Object.fromEntries(Object.entries(wrap.packages).filter(([place]) => place).map(([place, entry]) => [place, entry.version]));
  assert.deepEqual(tree, {
    'node_modules/debug': '4.4.3',
    'node_modules/ms': '2.1.3',
    'node_modules/socket.io-adapter': '2.5.8',
    'node_modules/socket.io-adapter/node_modules/ws': '8.21.3',
    'node_modules/ws': '8.22.1',
  }, 'runtime only: playwright and fsevents stay out');
  assert.equal(wrap.packages['node_modules/socket.io-adapter/node_modules/ws'].integrity,
    'sha512-201TZ/kPWxoPr/OKWjquZR1SWKXcvxdH+e1xrx89b3YbmzLMFCLfnaG1HFIgWzJOEWZ7MvpK++odZufgYR50Rw==');
  for (const [place, entry] of Object.entries(wrap.packages)) {
    if (!place) continue;
    const name = place.slice(place.lastIndexOf('node_modules/') + 'node_modules/'.length);
    assert.equal(entry.integrity, lock.packages[`${name}@${entry.version}`].integrity, place);
    assert.equal(entry.resolved, registryTarball(name, entry.version), place);
  }
  assert.deepEqual(wrap.packages['node_modules/socket.io-adapter'].dependencies, { debug: '4.4.3', ws: '8.21.3' });
  assert.doesNotThrow(() => assertShrinkwrapResolves({ packages: wrap.packages, placements: placeRuntimeTree(lock), lock }));
});

test('the reader takes the keys pnpm writes only: other sections and fields throw, patches too', () => {
  const real = fixtureText('real-trimmed.yaml');
  const edit = (from, to) => {
    assert.ok(real.includes(from), from);
    return real.replace(from, to);
  };
  const cases = [
    // a patched package: pnpm installs the patched code, the shrinkwrap would ship the tarball
    [edit('importers:\n', 'patchedDependencies:\n  ms@2.1.3:\n    hash: abc123\n    path: patches/ms.patch\n\nimporters:\n'),
      /patchedDependencies at line 1: a patched package installs other code than its registry tarball/],
    [edit('  ms@2.1.3: {}', '  ms@2.1.3(patch_hash=abc123): {}'), /snapshots\["ms@2\.1\.3\(patch_hash=abc123\)"\]: a patched package/],
    [edit('      ms: 2.1.3\n', '      ms: 2.1.3(patch_hash=abc123)\n'), /ms is "2\.1\.3\(patch_hash=abc123\)": a patched package/],
    [edit('  ms@2.1.3: {}', '  ms@2.1.3:\n    patched: true'), /snapshots\["ms@2\.1\.3"\]: a patched package/],
    // a section, a setting or a field this reader does not know
    [edit('importers:\n', 'catalogs:\n  default:\n    ms:\n      specifier: 2.1.3\n      version: 2.1.3\n\nimporters:\n'),
      /the document at line 1: unknown "catalogs"; this reader knows lockfileVersion, settings, overrides, importers, packages, snapshots/],
    [edit('  excludeLinksFromLockfile: false\n', '  excludeLinksFromLockfile: false\n  injectWorkspacePackages: true\n'), /settings: unknown "injectWorkspacePackages"/],
    [edit('    devDependencies:\n', '    dependenciesMeta:\n      ws:\n        injected: true\n    devDependencies:\n'), /importers\["\."\]: unknown "dependenciesMeta"/],
    [edit('        specifier: 8.22.1\n', '        specifier: 8.22.1\n        dependenciesMeta: {}\n'), /importers\["\."\]\.dependencies\.ws: unknown "dependenciesMeta"/],
    [edit('  ms@2.1.3:\n    resolution:', '  ms@2.1.3:\n    bundledDependencies: [demo-inner]\n    resolution:'), /packages\["ms@2\.1\.3"\]: unknown "bundledDependencies"/],
    [edit('  ms@2.1.3:\n    resolution:', '  ms@2.1.3:\n    version: 2.1.3\n    resolution:'), /packages\["ms@2\.1\.3"\]: unknown "version"/],
    [edit('  ms@2.1.3: {}', '  ms@2.1.3:\n    id: ms@2.1.3'), /snapshots\["ms@2\.1\.3"\]: unknown "id"; this reader knows dependencies, optionalDependencies, transitivePeerDependencies, optional/],
    // a snapshot key it cannot read, even one nothing names
    [edit('  ms@2.1.3: {}', '  ms@2.1.3: {}\n\n  demo-x@^1.0.0: {}'), /snapshot "demo-x@\^1\.0\.0" is not name@version/],
    [edit('  ms@2.1.3: {}', '  ms@2.1.3: {}\n\n  demo-x@1.0.0(demo-y): {}'), /snapshot "demo-x@1\.0\.0\(demo-y\)" is not name@version/],
  ];
  for (const [text, pattern] of cases) assert.throws(() => readPnpmLock(text), pattern);
  assert.equal(splitKey('ms@2.1.3(patch_hash=abc123)'), null);
  assert.equal(splitKey('demo-a@1.0.0(demo-b@1.0.0)x'), null);
  assert.equal(splitKey('demo-a@1.0.0()'), null);
  assert.deepEqual(splitKey('demo-a@1.0.0(demo-b@1.0.0(demo-c@2.0.0))(demo-c@2.0.0)')?.peers, '(demo-b@1.0.0(demo-c@2.0.0))(demo-c@2.0.0)');
});

test('a packages key with a peer suffix is no registry name@version', () => {
  const text = fixtureText('real-trimmed.yaml').replace('  ms@2.1.3:\n',
    '  demo-p@1.0.0(ms@2.1.3):\n    resolution: {integrity: sha512-ZGVtbw==}\n\n  ms@2.1.3:\n');
  const lock = readPnpmLock(text);
  assert.deepEqual(pnpmLockProblems(lock), [{ key: 'demo-p@1.0.0(ms@2.1.3)', problem: 'is not a registry name@version' }]);
  assert.equal(lock.entries.find((e) => e.key.startsWith('demo-p')).version, undefined);
});
