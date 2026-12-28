// scripts/agent-sdk-lock.mjs runs npm under the repository .npmrc, so the
// pins follow the 21-day release-age rule, and hands on the override flags.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkLockTrust, generate, main, npmVersionProblem, parseArgs } from './agent-sdk-lock.mjs';

const EXCLUDE = '--min-release-age-exclude=@example/sdk';
// The trust check needs the registry; these tests stub it.
const TRUSTED = () => {};

function pinsFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-sdk-lock-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = { name: 'oar-agent-sdk-demo', private: true, dependencies: { '@example/sdk': '1.0.0' } };
  fs.mkdirSync(path.join(dir, 'pins', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pins', 'demo', 'pin.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(dir, '.npmrc'), 'min-release-age=21\nallow-git=none\nallow-remote=none\nignore-scripts=true\n');
  fs.mkdirSync(path.join(dir, 'tmp'));
  const lock = {
    name: pkg.name,
    lockfileVersion: 3,
    packages: {
      '': { name: pkg.name, dependencies: pkg.dependencies },
      'node_modules/@example/sdk': {
        version: '1.0.0',
        resolved: 'https://registry.npmjs.org/@example/sdk/-/sdk-1.0.0.tgz',
        integrity: 'sha512-AAAA',
      },
    },
  };
  return { dir, pinsDir: path.join(dir, 'pins'), npmrc: path.join(dir, '.npmrc'), tmpDir: path.join(dir, 'tmp'), lock };
}

test('parseArgs separates the pins folders from the exclude flags', () => {
  assert.deepEqual(parseArgs(['claude', EXCLUDE]), { ids: ['claude'], excludes: [EXCLUDE] });
  assert.deepEqual(parseArgs([]), { ids: [], excludes: [] });
  assert.match(parseArgs(['claude', '--force']).error, /unknown option --force/);
  assert.match(parseArgs(['--min-release-age-exclude=']).error, /unknown option/);
});

test('npmVersionProblem refuses an npm that ignores the age rule or knows no exclude', () => {
  assert.match(npmVersionProblem('11.7.0\n'), /npm 11\.7\.0 ignores .*11\.15\.0 or newer \(11\.17\.0 for --min-release-age-exclude/);
  assert.match(npmVersionProblem('10.9.2'), /ignores/);
  assert.equal(npmVersionProblem('11.15.0'), null);
  assert.match(npmVersionProblem('11.16.1', { excludes: [EXCLUDE] }), /knows no --min-release-age-exclude.*11\.17\.0/);
  assert.equal(npmVersionProblem('11.17.0', { excludes: [EXCLUDE] }), null);
  assert.equal(npmVersionProblem('12.0.0', { excludes: [EXCLUDE] }), null);
  assert.match(npmVersionProblem(''), /could not read the npm version/);
});

test('generate runs npm under the repository .npmrc and passes the exclude flags on', (t) => {
  const fixture = pinsFixture(t);
  const calls = [];
  const spawnSyncImpl = (command, args, options) => {
    calls.push({ command, args, npmrc: fs.readFileSync(path.join(options.cwd, '.npmrc'), 'utf8'), pkg: fs.readFileSync(path.join(options.cwd, 'package.json'), 'utf8') });
    fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify(fixture.lock, null, 2));
    return { status: 0 };
  };
  generate('demo', { pinsDir: fixture.pinsDir, npmrc: fixture.npmrc, excludes: [EXCLUDE], spawnSyncImpl, npm: 'npm', env: {}, tmpDir: fixture.tmpDir, log: () => {}, trustCheckImpl: TRUSTED });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].npmrc, fs.readFileSync(fixture.npmrc, 'utf8'));
  assert.match(calls[0].pkg, /oar-agent-sdk-demo/);
  assert.deepEqual(calls[0].args.slice(0, 2), ['install', '--package-lock-only']);
  assert.equal(calls[0].args.at(-1), EXCLUDE);
  // Scripts off: the flag, and nothing that turns them back on.
  assert.ok(calls[0].args.includes('--ignore-scripts'));
  assert.ok(!calls[0].args.some((arg) => /^--(no-ignore-scripts|ignore-scripts=false|allow-scripts)/.test(arg)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.pinsDir, 'demo', 'pin-lock.json'), 'utf8')), fixture.lock);
  assert.deepEqual(fs.readdirSync(fixture.tmpDir), [], 'the work folder is gone');
});

test('the repository .npmrc the lock run copies keeps scripts off', () => {
  const npmrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.npmrc'), 'utf8');
  assert.match(npmrc, /^ignore-scripts=true$/m);
});

test('generate writes no lock that resolves off the public registry', (t) => {
  const fixture = pinsFixture(t);
  fixture.lock.packages['node_modules/@example/sdk'].resolved = 'https://mirror.example.com/@example/sdk/-/sdk-1.0.0.tgz';
  const spawnSyncImpl = (command, args, options) => {
    fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify(fixture.lock));
    return { status: 0 };
  };
  assert.throws(
    () => generate('demo', { pinsDir: fixture.pinsDir, npmrc: fixture.npmrc, spawnSyncImpl, npm: 'npm', env: {}, tmpDir: fixture.tmpDir, log: () => {}, trustCheckImpl: TRUSTED }),
    /not https:\/\/registry\.npmjs\.org\//,
  );
  assert.equal(fs.existsSync(path.join(fixture.pinsDir, 'demo', 'pin-lock.json')), false);
});

test('generate keeps the old pin-lock.json when the trust check refuses the new one', (t) => {
  const fixture = pinsFixture(t);
  const lockPath = path.join(fixture.pinsDir, 'demo', 'pin-lock.json');
  fs.writeFileSync(lockPath, '{"old":true}\n');
  const spawnSyncImpl = (command, args, options) => {
    fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify(fixture.lock));
    return { status: 0 };
  };
  const checked = [];
  const trustCheckImpl = (lockFile) => {
    checked.push(JSON.parse(fs.readFileSync(lockFile, 'utf8')));
    throw new Error('the npm trust check refused the new lock (exit 1)');
  };
  assert.throws(
    () => generate('demo', { pinsDir: fixture.pinsDir, npmrc: fixture.npmrc, spawnSyncImpl, npm: 'npm', env: {}, tmpDir: fixture.tmpDir, log: () => {}, trustCheckImpl }),
    /^Error: demo: the npm trust check refused the new lock \(exit 1\); pin-lock\.json stays as it was$/,
  );
  assert.deepEqual(checked, [fixture.lock], 'the check read the new lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '{"old":true}\n');
  assert.deepEqual(fs.readdirSync(fixture.tmpDir), [], 'the work folder is gone');
});

test('generate without an injected check runs npm-trust-check.mjs through its spawnSyncImpl; a non-zero exit keeps the old lock', (t) => {
  const fixture = pinsFixture(t);
  const lockPath = path.join(fixture.pinsDir, 'demo', 'pin-lock.json');
  fs.writeFileSync(lockPath, '{"old":true}\n');
  const calls = [];
  const spawnSyncImpl = (command, args, options) => {
    calls.push({ command, args, cwd: options?.cwd });
    if (command === 'npm') {
      fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify(fixture.lock));
      return { status: 0 };
    }
    return { status: 1 };
  };
  assert.throws(
    () => generate('demo', { pinsDir: fixture.pinsDir, npmrc: fixture.npmrc, spawnSyncImpl, npm: 'npm', env: {}, tmpDir: fixture.tmpDir, log: () => {} }),
    /^Error: demo: the npm trust check refused the new lock \(exit 1\); pin-lock\.json stays as it was$/,
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1].command, process.execPath);
  assert.match(calls[1].args[0], /scripts[\\/]npm-trust-check\.mjs$/);
  assert.equal(calls[1].args[1], path.join(calls[0].cwd, 'package-lock.json'), 'the work folder\'s new lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), '{"old":true}\n');
  assert.deepEqual(fs.readdirSync(fixture.tmpDir), []);
});

test('checkLockTrust runs npm-trust-check.mjs on the lock with this Node, and throws on a non-zero exit', () => {
  const calls = [];
  const spawnSyncImpl = (command, args) => { calls.push({ command, args }); return { status: calls.length === 1 ? 0 : 1 }; };
  checkLockTrust('/tmp/demo/package-lock.json', { spawnSyncImpl });
  assert.equal(calls[0].command, process.execPath);
  assert.match(calls[0].args[0], /scripts[\\/]npm-trust-check\.mjs$/);
  assert.equal(calls[0].args[1], '/tmp/demo/package-lock.json');
  assert.throws(() => checkLockTrust('/tmp/demo/package-lock.json', { spawnSyncImpl }), /refused the new lock \(exit 1\)/);
});

test('main refuses an old npm before it writes anything, and hands the excludes to generate', (t) => {
  const fixture = pinsFixture(t);
  const errors = [];
  const generated = [];
  const run = (version, argv) => main(argv, {
    platform: 'linux',
    spawnSyncImpl: () => ({ status: 0, stdout: `${version}\n` }),
    npm: 'npm',
    env: {},
    pinsDir: fixture.pinsDir,
    error: (text) => errors.push(text),
    generateImpl: (id, options) => generated.push({ id, excludes: options.excludes }),
  });
  assert.equal(run('11.7.0', ['demo']), 2);
  assert.match(errors.pop(), /npm 11\.7\.0 ignores/);
  assert.equal(run('11.16.0', ['demo', EXCLUDE]), 2);
  assert.match(errors.pop(), /knows no --min-release-age-exclude/);
  assert.deepEqual(generated, []);
  assert.equal(run('11.17.0', ['demo', EXCLUDE]), 0);
  assert.deepEqual(generated, [{ id: 'demo', excludes: [EXCLUDE] }]);
  assert.equal(run('11.17.0', ['nope']), 2);
  assert.match(errors.pop(), /no pins folder/);
  assert.equal(main(['demo'], { platform: 'win32', error: (text) => errors.push(text) }), 2);
  assert.match(errors.pop(), /run this on Linux/);
});
