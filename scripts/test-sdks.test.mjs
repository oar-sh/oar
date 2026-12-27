// `pnpm run test:sdks`: fills a checkout's test SDK folder through the store.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sharedTestSdkDir } from '../server/services/agent-sdk-paths.mjs';
import { agentSdkNpmArgs } from '../server/services/agent-sdk-store.mjs';
import { runTestSdks } from './test-sdks.mjs';

const LINUX = { platform: 'linux', arch: 'x64', libc: 'glibc' };

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function checkoutRoot({ git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-test-sdks-'));
  tempDirs.push(root);
  if (git) fs.mkdirSync(path.join(root, '.git'));
  return root;
}

// The user's cache folder for these tests: never the real one.
const CACHE = checkoutRoot({ git: false });
const HOME_ENV = { HOME: CACHE, USERPROFILE: CACHE, XDG_CACHE_HOME: CACHE, LOCALAPPDATA: CACHE };
const SHARED = sharedTestSdkDir({ env: HOME_ENV });

function output() {
  const sink = { text: '', write: (chunk) => { sink.text += chunk; } };
  return sink;
}

// A store stand-in: `states` per SDK before the fill, `outcome` per SDK after.
function fakeStore({ states = {}, outcomes = {} } = {}) {
  const made = [];
  const installs = [];
  let disposed = 0;
  const statusOf = (id, state, extra = {}) => ({ id, pinned: `1.0.${id.length}`, state, ...extra });
  const createStore = (options) => {
    made.push(options);
    return {
      status: (id) => statusOf(id, states[id] || 'missing', states[id] === 'unsupported' ? { error: 'No build for this platform.' } : {}),
      install: (id, { force } = {}) => {
        installs.push({ id, force });
        if (states[id] === 'ready' && !force) return { ok: true, ready: true, status: statusOf(id, 'ready') };
        return { ok: true, reused: false, status: statusOf(id, 'installing') };
      },
      ensure: async (id) => {
        const outcome = outcomes[id] || { state: 'ready' };
        return statusOf(id, outcome.state, outcome);
      },
      reconcile: async () => {},
      dispose: () => { disposed += 1; },
    };
  };
  return { createStore, made, installs, disposed: () => disposed };
}

async function run(options) {
  const stdout = output();
  const stderr = output();
  const code = await runTestSdks({ argv: [], stdout, stderr, now: () => 0, ...options, env: { ...HOME_ENV, ...options.env } });
  return { code, out: stdout.text, err: stderr.text };
}

test('linux fills claude, cursor, openai and gemini into the test folder, with --prefer-offline', async () => {
  const packageRoot = checkoutRoot();
  const fake = fakeStore({ states: { cursor: 'ready', openai: 'ready', gemini: 'ready' } });
  const { code, out, err } = await run({ packageRoot, platform: 'linux', createStore: fake.createStore, env: { OAR_SDK_DIR: '/home/dev/relay-sdks' } });
  assert.equal(code, 0, err);
  assert.equal(fake.made.length, 1);
  assert.equal(fake.made[0].root, SHARED, 'the machine-wide test folder, never OAR_SDK_DIR');
  assert.deepEqual(fake.made[0].ids, ['claude', 'cursor', 'openai', 'gemini']);
  assert.deepEqual(fake.made[0].npmArgs, { preferOffline: true });
  assert.equal(fake.made[0].platform, 'linux');
  assert.deepEqual(fake.installs, [{ id: 'claude', force: false }], 'the ready one is left alone');
  assert.equal(fake.disposed(), 1);
  assert.equal(out, [
    `Test SDK folder: ${SHARED}`,
    '  claude  1.0.6    installed (npm ci from pin-lock.json, 0 s)',
    '  cursor  1.0.6    already there',
    '  openai  1.0.6    already there',
    '  gemini  1.0.6    already there',
    '  koffi   not needed on linux',
    'pnpm test will load the SDKs from this folder.',
    '',
  ].join('\n'));
});

test('win32 fills koffi too; OAR_TEST_SDK_DIR names the folder; --reinstall forces every one', async () => {
  const packageRoot = checkoutRoot();
  const named = path.join(checkoutRoot({ git: false }), 'ci-sdks');
  const fake = fakeStore({ states: { claude: 'ready', cursor: 'ready', openai: 'ready', gemini: 'ready', koffi: 'ready' } });
  const { code, out } = await run({ packageRoot, platform: 'win32', argv: ['--reinstall'], env: { OAR_TEST_SDK_DIR: named }, createStore: fake.createStore });
  assert.equal(code, 0);
  assert.equal(fake.made[0].root, named);
  assert.deepEqual(fake.made[0].ids, ['claude', 'cursor', 'openai', 'gemini', 'koffi']);
  assert.deepEqual(fake.installs.map((call) => call.force), [true, true, true, true, true]);
  assert.doesNotMatch(out, /not needed/);
});

test('an SDK the host cannot run is skipped, not failed', async () => {
  const fake = fakeStore({ states: { claude: 'unsupported' } });
  const { code, out } = await run({ packageRoot: checkoutRoot(), platform: 'linux', createStore: fake.createStore });
  assert.equal(code, 0);
  assert.match(out, /claude {2}1\.0\.6 {4}skipped: No build for this platform\./);
  assert.deepEqual(fake.installs.map((call) => call.id), ['cursor', 'openai', 'gemini']);
});

test('a failure exits 1 with the cause and the end of npm\'s log', async () => {
  const fake = fakeStore({ outcomes: { claude: { state: 'error', kind: 'network', error: 'The root is too long: set OAR_SDK_DIR to a shorter folder.', log: 'npm http fetch GET\nnpm error code ETIMEDOUT\n' } } });
  const { code, out, err } = await run({ packageRoot: checkoutRoot(), platform: 'linux', createStore: fake.createStore });
  assert.equal(code, 1);
  assert.match(out, /claude {2}1\.0\.6 {4}failed: network: The root is too long: set OAR_TEST_SDK_DIR to a shorter folder\./);
  assert.match(out, /cursor .*installed/, 'the others still fill');
  assert.doesNotMatch(out, /pnpm test will load/);
  assert.match(err, / {4}npm error code ETIMEDOUT\n/);
  assert.match(err, /test-sdks: an install failed; run pnpm run test:sdks again/);
  assert.equal(fake.disposed(), 1);
});

test('outside a checkout, or with an unknown argument, it exits 2 and makes no store', async () => {
  const fake = fakeStore();
  const outside = await run({ packageRoot: checkoutRoot({ git: false }), platform: 'linux', createStore: fake.createStore });
  assert.deepEqual(outside, { code: 2, out: '', err: 'test-sdks: not a git checkout\n' });
  const unknown = await run({ packageRoot: checkoutRoot(), platform: 'linux', argv: ['--force'], createStore: fake.createStore });
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /unknown argument --force/);
  assert.equal(fake.made.length, 0);
});

// The real store with npm faked: what npm is run with, and where.
test('the store runs npm ci with --prefer-offline in a folder under the test folder', async () => {
  const packageRoot = checkoutRoot();
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, { pid: 41_000 + calls.length, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end() {} }, kill: () => true });
    calls.push({ command, args, options });
    setImmediate(() => {
      child.stderr.emit('data', Buffer.from('npm error code E404\n'));
      child.exitCode = 1;
      child.emit('close', 1);
    });
    return child;
  };
  const { code, out, err } = await run({
    packageRoot,
    platform: 'linux',
    storeOptions: {
      host: LINUX,
      spawnImpl,
      processKillImpl: () => true,
      npmInvocation: () => ({ command: '/opt/node/bin/npm', env: { PATH: '/opt/node/bin' } }),
      lockFactory: () => ({ acquire() {}, release() {} }),
      holderMayRun: () => false,
      identityOf: () => ({ start: 'ticks:1' }),
      bootIdOf: () => 'boot-test',
      retryDelaysMs: [],
    },
  });
  assert.equal(code, 1);
  assert.ok(calls.length >= 1);
  assert.deepEqual(calls[0].args, agentSdkNpmArgs({ preferOffline: true }));
  assert.equal(path.dirname(path.dirname(calls[0].options.cwd)), SHARED);
  assert.match(out, /claude .*failed: /);
  assert.match(err, /npm error code E404/);
});

// ─── One machine-wide folder, several checkouts ──────────────────────────────

// npm faked as `npm ci` would leave the folder, a few ticks late so two fills overlap.
function slowNpm(host) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    Object.assign(child, { pid: 42_000 + calls.length, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end() {} }, kill: () => true });
    calls.push({ command, args, options });
    setTimeout(() => {
      const write = (name, version) => {
        const file = path.join(options.cwd, 'node_modules', ...name.split('/'), 'package.json');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ name, version }));
      };
      let code = 0;
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(options.cwd, 'package.json'), 'utf8'));
        const lock = JSON.parse(fs.readFileSync(path.join(options.cwd, 'package-lock.json'), 'utf8'));
        for (const [name, version] of Object.entries(pkg.dependencies || {})) write(name, version);
        const fits = (list, value) => !Array.isArray(list) || list.includes(value);
        for (const [key, entry] of Object.entries(lock.packages || {})) {
          if (!entry.os || !key.startsWith('node_modules/')) continue;
          if (fits(entry.os, host.platform) && fits(entry.cpu, host.arch) && (!entry.libc || fits(entry.libc, host.libc))) write(key.slice('node_modules/'.length), entry.version);
        }
      } catch (error) {
        // Its folder went from under it, as npm would see it.
        child.stderr.emit('data', Buffer.from(`npm error ${error.code || error.message}\n`));
        code = 1;
      }
      child.exitCode = code;
      child.emit('close', code);
    }, 20);
    return child;
  };
  return { calls, spawnImpl };
}

// The cross-process lock, in this process: a path held by one store is busy for the other.
function sharedLocks() {
  const held = new Set();
  return (lockPath) => ({
    acquire() {
      if (held.has(lockPath)) throw Object.assign(new Error('held'), { code: 'ERELAYLOCKED' });
      held.add(lockPath);
    },
    release() { held.delete(lockPath); },
  });
}

function realStoreOptions({ npm, lockFactory, live = new Set(), pid }) {
  return {
    host: LINUX,
    pid,
    spawnImpl: npm.spawnImpl,
    processKillImpl: () => true,
    npmInvocation: () => ({ command: '/opt/node/bin/npm', env: { PATH: '/opt/node/bin' } }),
    lockFactory,
    holderMayRun: (record) => live.has(Number(record?.pid)),
    identityOf: (who) => ({ start: `ticks:${who}` }),
    bootIdOf: () => 'boot-test',
    retryDelaysMs: [],
    lockPollMs: 5,
  };
}

function homeEnvOf(cache) {
  return { HOME: cache, USERPROFILE: cache, XDG_CACHE_HOME: cache, LOCALAPPDATA: cache };
}

test('two checkouts fill the same pins at once: one npm run, both find the folder ready', async () => {
  const cache = checkoutRoot({ git: false });
  const env = homeEnvOf(cache);
  const npm = slowNpm(LINUX);
  const lockFactory = sharedLocks();
  const [first, second] = await Promise.all([
    run({ packageRoot: checkoutRoot(), platform: 'linux', env, storeOptions: realStoreOptions({ npm, lockFactory, pid: 51_001 }) }),
    run({ packageRoot: checkoutRoot(), platform: 'linux', env, storeOptions: realStoreOptions({ npm, lockFactory, pid: 51_002 }) }),
  ]);
  assert.equal(first.code, 0, first.out + first.err);
  assert.equal(second.code, 0, second.out + second.err);
  assert.deepEqual(npm.calls.map((call) => path.basename(path.dirname(call.options.cwd))).sort(), ['claude', 'cursor', 'gemini', 'openai'], 'each SDK installed once, by one of them');
  const shared = sharedTestSdkDir({ env });
  for (const id of ['claude', 'cursor', 'openai', 'gemini']) {
    const names = fs.readdirSync(path.join(shared, id)).filter((name) => !name.startsWith('.'));
    assert.equal(names.length, 1, `${id}: one finished folder, no partial: ${names}`);
    assert.ok(fs.existsSync(path.join(shared, id, names[0], 'oar-sdk.json')), 'the marker, written last');
  }
});

test('the shared folder after a killed fill and beside other checkouts\' pins', async () => {
  const cache = checkoutRoot({ git: false });
  const env = homeEnvOf(cache);
  const claudeDir = path.join(sharedTestSdkDir({ env }), 'claude');
  // What a killed fill left: a partial folder whose npm no longer runs.
  const partial = path.join(claudeDir, '9.9.9-deadbeef.partial-abc123');
  fs.mkdirSync(path.join(partial, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(partial, '.owner.json'), JSON.stringify({ format: 2, pid: 61_000, startedAt: new Date().toISOString() }));
  // Folders other checkouts filled from other pins; the oldest is in use by a test there.
  const other = (name, installedAt) => {
    const dir = path.join(claudeDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'oar-sdk.json'), JSON.stringify({ format: 1, id: 'claude', version: name.split('-')[0], hash: 'e'.repeat(64), ...LINUX, installedAt, files: {} }));
    return dir;
  };
  const leased = other('0.0.1-aaaaaaa1', '2026-01-01T00:00:00.000Z');
  const unused = other('0.0.2-aaaaaaa2', '2026-02-01T00:00:00.000Z');
  const newest = other('0.0.3-aaaaaaa3', '2026-03-01T00:00:00.000Z');
  const leaseDir = path.join(claudeDir, '.leases', path.basename(leased));
  fs.mkdirSync(leaseDir, { recursive: true });
  const lease = path.join(leaseDir, '62000-abcdef.json');
  fs.writeFileSync(lease, JSON.stringify({ format: 2, pid: 62_000, holder: { start: 'ticks:62000' }, startedAt: '2026-01-01T00:00:00.000Z' }));
  fs.utimesSync(lease, new Date('2026-01-01'), new Date('2026-01-01'));

  const npm = slowNpm(LINUX);
  const { code, out, err } = await run({ packageRoot: checkoutRoot(), platform: 'linux', env, storeOptions: realStoreOptions({ npm, lockFactory: sharedLocks(), live: new Set([62_000]), pid: 51_003 }) });
  assert.equal(code, 0, out + err);
  assert.equal(fs.existsSync(partial), false, 'the partial folder of the killed fill is gone');
  assert.ok(fs.existsSync(leased), 'a folder a test of another checkout leases stays');
  assert.ok(fs.existsSync(newest), 'the newest other folder stays');
  assert.equal(fs.existsSync(unused), false, 'an older folder nobody leases goes');
});

test('a run with nothing to fill still clears the leases of ended test processes', async () => {
  const cache = checkoutRoot({ git: false });
  const env = homeEnvOf(cache);
  const npm = slowNpm(LINUX);
  const options = (pid) => ({ packageRoot: checkoutRoot(), platform: 'linux', env, storeOptions: realStoreOptions({ npm, lockFactory: sharedLocks(), live: new Set([63_001]), pid }) });
  assert.equal((await run(options(51_004))).code, 0);
  const claudeDir = path.join(sharedTestSdkDir({ env }), 'claude');
  const [folder] = fs.readdirSync(claudeDir).filter((name) => !name.startsWith('.'));
  const leaseDir = path.join(claudeDir, '.leases', folder);
  fs.mkdirSync(leaseDir, { recursive: true });
  const lease = (pid) => {
    const file = path.join(leaseDir, `${pid}-abcdef.json`);
    fs.writeFileSync(file, JSON.stringify({ format: 2, pid, holder: { start: `ticks:${pid}` }, startedAt: '2026-01-01T00:00:00.000Z' }));
    fs.utimesSync(file, new Date('2026-01-01'), new Date('2026-01-01'));
    return file;
  };
  const ended = lease(63_000);
  const running = lease(63_001);
  const again = await run(options(51_005));
  assert.equal(again.code, 0, again.out + again.err);
  assert.match(again.out, /claude\s+\S+\s+already there/);
  assert.equal(npm.calls.length, 4, 'nothing installed again');
  assert.equal(fs.existsSync(ended), false, 'the lease of an ended test process goes');
  assert.ok(fs.existsSync(running), 'a running one stays');
  assert.ok(fs.existsSync(path.join(claudeDir, folder)), 'the pinned folder stays');
});
