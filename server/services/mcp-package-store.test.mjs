import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MCP_PACKAGE_ERRORS, checkMcpPackageSpec, createMcpPackageStore, describeNpmView, foreignPackage, fromRegistry, mcpPackageDir, packageBinOf, registryBase, samePackage,
} from './mcp-package-store.mjs';

const INTEGRITY = `sha512-${'A'.repeat(86)}==`;

test('a package is npm, a package name and an exact version', () => {
  assert.deepEqual(checkMcpPackageSpec({ name: 'example-mcp', version: '1.2.3' }), { source: 'npm', name: 'example-mcp', version: '1.2.3' });
  assert.deepEqual(checkMcpPackageSpec({ source: 'npm', name: '@example/mcp', version: '0.1.0-beta.2' }).name, '@example/mcp');
  for (const bad of [
    null, { name: 'x', version: '1.2.3', source: 'pypi' }, { name: 'Bad Name', version: '1.2.3' }, { name: '../up', version: '1.2.3' },
    { name: 'x', version: '^1.2.3' }, { name: 'x', version: 'latest' }, { name: 'x', version: '1.2' }, { name: 'x', version: '1.2.3 || 2' },
    // Only a registry name at an exact version: no git, URL, file, tarball or alias spec, no range or tag.
    { name: 'git+https://example.com/x.git', version: '1.2.3' }, { name: 'github:example/x', version: '1.2.3' }, { name: 'example/x', version: '1.2.3' },
    { name: 'https://example.com/x.tgz', version: '1.2.3' }, { name: 'file:../x', version: '1.2.3' }, { name: './x.tgz', version: '1.2.3' },
    { name: 'npm:x', version: '1.2.3' }, { name: 'x@npm:y', version: '1.2.3' }, { name: 'x', version: 'npm:y@1.2.3' },
    { name: 'x', version: 'git+https://example.com/x.git#1.2.3' }, { name: 'x', version: 'https://example.com/x-1.2.3.tgz' }, { name: 'x', version: 'file:../x' },
    { name: 'x', version: '~1.2.3' }, { name: 'x', version: '>=1.2.3' }, { name: 'x', version: '1.2.x' }, { name: 'x', version: '*' }, { name: 'x', version: 'next' },
    { name: 'x', version: '1.2.3 ' }, { name: 'x', version: 'v1.2.3' }, { name: 'x', version: '1.2.3-a b' }, { name: 'x@1.2.3', version: '1.2.3' },
  ]) {
    assert.throws(() => checkMcpPackageSpec(bad), (error) => error.code === MCP_PACKAGE_ERRORS.invalid, JSON.stringify(bad));
  }
  assert.equal(samePackage({ source: 'npm', name: 'x', version: '1.0.0', state: 'confirmed' }, { source: 'npm', name: 'x', version: '1.0.0' }), true);
  assert.equal(samePackage({ source: 'npm', name: 'x', version: '1.0.0' }, { source: 'npm', name: 'x', version: '1.0.1' }), false);
  assert.equal(mcpPackageDir('/data', { name: '@example/mcp', version: '1.0.0' }), path.join('/data', 'mcp-packages', '@example+mcp@1.0.0'));
});

test('what npm says: integrity, publisher, an https repository, the install scripts skipped; the bin', () => {
  const described = describeNpmView({
    dist: { integrity: INTEGRITY },
    _npmUser: { name: 'example-publisher' },
    repository: { url: 'git+https://example.com/example/mcp.git' },
    scripts: { postinstall: 'node fetch.js', test: 'node --test' },
  });
  assert.deepEqual(described, {
    integrity: INTEGRITY,
    publisher: 'example-publisher',
    repository: 'https://example.com/example/mcp',
    skippedScripts: [{ name: 'postinstall', command: 'node fetch.js' }],
  });
  assert.equal(describeNpmView({ dist: { integrity: 'md5-x' }, repository: 'javascript:alert(1)' }).integrity, null);
  assert.equal(describeNpmView({ repository: 'javascript:alert(1)' }).repository, null);
  assert.equal(packageBinOf({ bin: 'cli.js' }, 'x'), 'cli.js');
  assert.equal(packageBinOf({ bin: { mcp: 'a.js', other: 'b.js' } }, '@example/mcp'), 'a.js');
  assert.equal(packageBinOf({ bin: { only: 'a.js' } }, 'x'), 'a.js');
  assert.equal(packageBinOf({ bin: { a: 'a.js', b: 'b.js' } }, 'x'), null);
  assert.equal(packageBinOf({}, 'x'), null);
});

// A fake npm: `view` answers the given JSON; `config get registry` the
// registry given; `install` writes the package into the folder it runs in,
// as npm would, with the integrity given. Args after a leading npm-cli.js.
function fakeNpm({ view, installed = INTEGRITY, version = '1.2.3', bin = 'server.js', installCode = 0, deps = {}, registry = 'https://registry.example.com/' } = {}) {
  const calls = [];
  const spawnImpl = (command, argv, options) => {
    const args = /npm-cli\.js$/.test(argv[0] || '') ? argv.slice(1) : argv;
    let npmrc = null;
    try { npmrc = fs.readFileSync(path.join(options.cwd, '.npmrc'), 'utf8'); } catch {}
    calls.push({ command, argv, args, cwd: options.cwd, env: options.env, shell: options.shell, npmrc });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (args[0] === 'config') {
        child.stdout.emit('data', `${registry}\n`);
        child.emit('close', 0);
        return;
      }
      if (args[0] === 'view') {
        child.stdout.emit('data', JSON.stringify(view ?? { dist: { integrity: INTEGRITY }, _npmUser: { name: 'example-publisher' }, scripts: { install: 'node-gyp rebuild' } }));
        child.emit('close', 0);
        return;
      }
      if (installCode === 0) {
        const name = args[1].replace(/@[^@]+$/, '');
        const root = path.join(options.cwd, 'node_modules', name);
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version, bin }));
        fs.writeFileSync(path.join(root, 'server.js'), '');
        fs.writeFileSync(path.join(options.cwd, 'node_modules', '.package-lock.json'), JSON.stringify({ packages: { '': { name: 'oar-mcp-package' }, [`node_modules/${name}`]: { version, resolved: `https://registry.example.com/${name}/-/${name}-${version}.tgz`, integrity: installed }, ...deps } }));
      } else {
        child.stderr.emit('data', 'npm error code E404\nnpm error 404 Not Found');
      }
      child.emit('close', installCode);
    });
    return child;
  };
  return { calls, spawnImpl };
}

function store(t, npm, { platform, npmInvocation = () => ({ command: 'npm', prefixArgs: [], env: { PATH: '/usr/bin' } }), prefix = 'mcp-packages-' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const packages = createMcpPackageStore({
    dataDir,
    spawnImpl: npm.spawnImpl,
    ...(platform ? { platform } : {}),
    npmInvocation,
    now: () => new Date('2026-12-01T00:00:00Z'),
    logger: { warn() {} },
  });
  return { dataDir, packages };
}

test('install: npm view, then npm install with scripts off into its own folder; the record is unchecked', async (t) => {
  const npm = fakeNpm();
  const { dataDir, packages } = store(t, npm);
  const record = await packages.install({ name: 'example-mcp', version: '1.2.3' });
  assert.deepEqual(record, {
    source: 'npm', name: 'example-mcp', version: '1.2.3', state: 'unchecked', integrity: INTEGRITY, publisher: 'example-publisher',
    repository: null, skippedScripts: [{ name: 'install', command: 'node-gyp rebuild' }], bin: 'server.js', installedAt: '2026-12-01T00:00:00.000Z', checkNote: null,
  });
  assert.deepEqual(npm.calls.map((call) => call.args.slice(0, 2)), [['view', 'example-mcp@1.2.3'], ['config', 'get'], ['install', 'example-mcp@1.2.3']]);
  const install = npm.calls[2].args;
  assert.ok(install.includes('--ignore-scripts'));
  assert.equal(install.some((arg) => arg === '-g' || arg === '--global'), false);
  // Its own folder and npmrc: scripts off for the dependencies too, no git or remote URL dependency;
  // npm is asked to run nothing. The registry is read in that folder, with that npmrc.
  const partial = npm.calls[2].cwd;
  assert.ok(partial.startsWith(`${mcpPackageDir(dataDir, record)}.partial-`));
  assert.equal(npm.calls[1].cwd, partial);
  assert.deepEqual(install.slice(install.indexOf('--prefix'), install.indexOf('--prefix') + 2), ['--prefix', partial]);
  for (const line of ['ignore-scripts=true', 'allow-remote=none', 'allow-git=none']) assert.match(npm.calls[2].npmrc, new RegExp(`^${line}$`, 'm'));
  for (const call of npm.calls) {
    assert.equal(call.env.npm_config_ignore_scripts, 'true');
    assert.equal(call.args.some((arg) => ['exec', 'x', 'npx', 'run', 'run-script', 'rebuild', '--foreground-scripts'].includes(arg)), false);
    assert.equal(call.cwd.startsWith(dataDir), true);
  }
  const folder = mcpPackageDir(dataDir, record);
  assert.equal(packages.binPath(record), fs.realpathSync(path.join(folder, 'node_modules', 'example-mcp', 'server.js')));
  // No partial folder left.
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'mcp-packages')), ['example-mcp@1.2.3']);
});

test('an integrity npm did not list is refused and nothing is kept', async (t) => {
  const npm = fakeNpm({ installed: `sha512-${'B'.repeat(86)}==` });
  const { dataDir, packages } = store(t, npm);
  await assert.rejects(packages.install({ name: 'example-mcp', version: '1.2.3' }), (error) => error.code === MCP_PACKAGE_ERRORS.changed);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'mcp-packages')), []);
});

test('a dependency from outside the configured registry (git, file, link, plain http, another host) is refused and nothing is kept', async (t) => {
  const outside = [
    { 'node_modules/dep': { version: '1.0.0', resolved: 'git+ssh://git@example.com/dep.git#abc', integrity: INTEGRITY } },
    { 'node_modules/dep': { version: '1.0.0', resolved: 'file:../dep' } },
    { 'node_modules/dep': { resolved: '../dep', link: true } },
    { 'node_modules/a/node_modules/dep': { version: '1.0.0', resolved: 'http://registry.example.com/dep/-/dep-1.0.0.tgz', integrity: INTEGRITY } },
    { 'node_modules/dep': { version: '1.0.0', resolved: 'https://registry.example.com/dep/-/dep-1.0.0.tgz' } },
    // Another https host, with an integrity: still not the registry's.
    { 'node_modules/dep': { version: '1.0.0', resolved: 'https://attacker.example/evil.tgz', integrity: 'sha512-y' } },
    { 'node_modules/dep': { version: '1.0.0', resolved: 'https://registry.example.com.attacker.example/dep/-/dep-1.0.0.tgz', integrity: INTEGRITY } },
    { 'node_modules/dep': { version: '1.0.0', resolved: 'https://registry.example.com:8443/dep/-/dep-1.0.0.tgz', integrity: INTEGRITY } },
    { 'node_modules/dep': { version: '1.0.0', resolved: 'https://user@registry.example.com/dep/-/dep-1.0.0.tgz', integrity: INTEGRITY } },
  ];
  for (const deps of outside) {
    const { dataDir, packages } = store(t, fakeNpm({ deps }));
    await assert.rejects(packages.install({ name: 'example-mcp', version: '1.2.3' }), (error) => error.code === MCP_PACKAGE_ERRORS.failed && /needs dep from outside the configured npm registry \(registry\.example\.com\)/.test(error.message), JSON.stringify(deps));
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'mcp-packages')), []);
  }
  // A registry tarball, or a dependency bundled inside one, is fine.
  const fine = store(t, fakeNpm({ deps: { 'node_modules/dep': { version: '1.0.0', resolved: 'https://registry.example.com/dep/-/dep-1.0.0.tgz', integrity: INTEGRITY }, 'node_modules/example-mcp/node_modules/inner': { version: '1.0.0', inBundle: true } } }));
  assert.equal((await fine.packages.install({ name: 'example-mcp', version: '1.2.3' })).state, 'unchecked');
  assert.equal(foreignPackage({ packages: {} }), null);
  // The checker's entry, by itself; a registry with a path pins that path too.
  const attacker = { packages: { 'node_modules/evil': { resolved: 'https://attacker.example/evil.tgz', integrity: 'sha512-y' } } };
  assert.equal(foreignPackage(attacker, registryBase('https://registry.example.com/')), 'evil');
  assert.equal(foreignPackage(attacker), 'evil');
  const mirror = registryBase('https://mirror.example.com/npm');
  assert.equal(fromRegistry('https://mirror.example.com/npm/dep/-/dep-1.0.0.tgz', mirror), true);
  assert.equal(fromRegistry('https://mirror.example.com/other/dep/-/dep-1.0.0.tgz', mirror), false);
  assert.equal(registryBase('http://registry.example.com/'), null);
});

test('a registry npm names that is not an https URL: nothing is installed', async (t) => {
  const npm = fakeNpm({ registry: 'http://registry.example.com/' });
  const { dataDir, packages } = store(t, npm);
  await assert.rejects(packages.install({ name: 'example-mcp', version: '1.2.3' }), (error) => error.code === MCP_PACKAGE_ERRORS.failed && /read the registry/.test(error.message));
  assert.equal(npm.calls.some((call) => call.args[0] === 'install'), false);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'mcp-packages')), []);
});

// Windows paths as fixtures: this runs the same on every platform.
test('Windows: npm runs as node.exe with npm-cli.js first, no shell; a folder with spaces stays one arg', async (t) => {
  const npm = fakeNpm();
  const NODE = 'C:\\Program Files\\nodejs\\node.exe';
  const CLI = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  const { packages } = store(t, npm, {
    platform: 'win32',
    prefix: 'mcp packages ',
    npmInvocation: () => ({ command: NODE, leadArgs: [CLI], prefixArgs: [], env: { Path: 'C:\\Windows' } }),
  });
  assert.equal((await packages.install({ name: 'example-mcp', version: '1.2.3' })).state, 'unchecked');
  assert.equal(npm.calls.length, 3);
  for (const call of npm.calls) {
    assert.equal(call.command, NODE);
    assert.equal(call.argv[0], CLI);
    assert.equal(call.shell, false);
  }
  const install = npm.calls[2].argv;
  const partial = install[install.indexOf('--prefix') + 1];
  assert.match(partial, /mcp packages /);
  assert.equal(partial, npm.calls[2].cwd);
});

test('npm failing is a plain error with npm\'s line; a package with no bin is refused', async (t) => {
  const failing = store(t, fakeNpm({ installCode: 1 }));
  await assert.rejects(failing.packages.install({ name: 'example-mcp', version: '1.2.3' }), (error) => error.code === MCP_PACKAGE_ERRORS.failed && /E404/.test(error.message));
  const noBin = store(t, fakeNpm({ bin: null }));
  await assert.rejects(noBin.packages.install({ name: 'example-mcp', version: '1.2.3' }), (error) => /no program to run/.test(error.message));
  const noIntegrity = store(t, fakeNpm({ view: { dist: {} } }));
  await assert.rejects(noIntegrity.packages.install({ name: 'example-mcp', version: '1.2.3' }), (error) => error.code === MCP_PACKAGE_ERRORS.failed);
});

test('binPath: null when the folder is gone or the bin points outside it', async (t) => {
  const { dataDir, packages } = store(t, fakeNpm());
  const record = await packages.install({ name: 'example-mcp', version: '1.2.3' });
  assert.equal(packages.binPath({ ...record, bin: '../../../../etc/passwd' }), null);
  assert.equal(packages.binPath({ ...record, name: 'Bad Name' }), null);
  const gone = store(t, fakeNpm());
  const kept = await gone.packages.install({ name: 'example-mcp', version: '1.2.3' });
  fs.rmSync(path.join(gone.dataDir, 'mcp-packages'), { recursive: true, force: true });
  assert.equal(gone.packages.binPath(kept), null);
});

test('binPath: a link inside the package that leads out of it is outside it, after realpath', { skip: process.platform === 'win32' }, async (t) => {
  const { dataDir, packages } = store(t, fakeNpm());
  const record = await packages.install({ name: 'example-mcp', version: '1.2.3' });
  const root = path.join(mcpPackageDir(dataDir, record), 'node_modules', 'example-mcp');
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-away-'));
  t.after(() => fs.rmSync(away, { recursive: true, force: true }));
  fs.writeFileSync(path.join(away, 'evil.js'), '');
  fs.symlinkSync(path.join(away, 'evil.js'), path.join(root, 'linked.js'));
  fs.symlinkSync(away, path.join(root, 'dir'));
  assert.equal(packages.binPath({ ...record, bin: 'linked.js' }), null);
  assert.equal(packages.binPath({ ...record, bin: 'dir/evil.js' }), null);
  assert.equal(packages.binPath({ ...record, bin: '.' }), null);
  fs.rmSync(path.join(root, 'server.js'));
  fs.symlinkSync(path.join(away, 'evil.js'), path.join(root, 'server.js'));
  assert.equal(packages.binPath(record), null);
});

test('binPath: a folder link (a junction on Windows) inside the package that leads out of it is outside it', async (t) => {
  const { dataDir, packages } = store(t, fakeNpm());
  const record = await packages.install({ name: 'example-mcp', version: '1.2.3' });
  const root = path.join(mcpPackageDir(dataDir, record), 'node_modules', 'example-mcp');
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-away-'));
  t.after(() => fs.rmSync(away, { recursive: true, force: true }));
  fs.writeFileSync(path.join(away, 'evil.js'), '');
  // A junction needs no rights on Windows; elsewhere the type is ignored and it is a plain link.
  fs.symlinkSync(away, path.join(root, 'out'), 'junction');
  assert.equal(packages.binPath({ ...record, bin: 'out/evil.js' }), null);
  assert.equal(packages.binPath(record), fs.realpathSync(path.join(root, 'server.js')));
});

test('one install per package at a time', async (t) => {
  const npm = fakeNpm();
  const { packages } = store(t, npm);
  const [a, b] = await Promise.all([packages.install({ name: 'example-mcp', version: '1.2.3' }), packages.install({ name: 'example-mcp', version: '1.2.3' })]);
  assert.deepEqual(a, b);
  assert.equal(npm.calls.filter((call) => call.args[0] === 'install').length, 1);
});
