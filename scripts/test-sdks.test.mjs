// `npm run test:sdks`: fills a checkout's test SDK folder through the store.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
      dispose: () => { disposed += 1; },
    };
  };
  return { createStore, made, installs, disposed: () => disposed };
}

async function run(options) {
  const stdout = output();
  const stderr = output();
  const code = await runTestSdks({ argv: [], env: {}, stdout, stderr, now: () => 0, ...options });
  return { code, out: stdout.text, err: stderr.text };
}

test('linux fills claude and cursor into the test folder, with --prefer-offline', async () => {
  const packageRoot = checkoutRoot();
  const fake = fakeStore({ states: { cursor: 'ready' } });
  const { code, out, err } = await run({ packageRoot, platform: 'linux', createStore: fake.createStore, env: { OAR_SDK_DIR: '/home/dev/relay-sdks' } });
  assert.equal(code, 0, err);
  assert.equal(fake.made.length, 1);
  assert.equal(fake.made[0].root, path.join(path.resolve(packageRoot), '.oar-test-sdks'), 'the test folder, never OAR_SDK_DIR');
  assert.deepEqual(fake.made[0].ids, ['claude', 'cursor']);
  assert.deepEqual(fake.made[0].npmArgs, { preferOffline: true });
  assert.equal(fake.made[0].platform, 'linux');
  assert.deepEqual(fake.installs, [{ id: 'claude', force: false }], 'the ready one is left alone');
  assert.equal(fake.disposed(), 1);
  assert.equal(out, [
    `Test SDK folder: ${path.join(path.resolve(packageRoot), '.oar-test-sdks')}`,
    '  claude  1.0.6    installed (npm ci from pin-lock.json, 0 s)',
    '  cursor  1.0.6    already there',
    '  koffi   not needed on linux',
    'npm test will load the SDKs from this folder.',
    '',
  ].join('\n'));
});

test('win32 fills koffi too; OAR_TEST_SDK_DIR names the folder; --reinstall forces every one', async () => {
  const packageRoot = checkoutRoot();
  const named = path.join(checkoutRoot({ git: false }), 'ci-sdks');
  const fake = fakeStore({ states: { claude: 'ready', cursor: 'ready', koffi: 'ready' } });
  const { code, out } = await run({ packageRoot, platform: 'win32', argv: ['--reinstall'], env: { OAR_TEST_SDK_DIR: named }, createStore: fake.createStore });
  assert.equal(code, 0);
  assert.equal(fake.made[0].root, named);
  assert.deepEqual(fake.made[0].ids, ['claude', 'cursor', 'koffi']);
  assert.deepEqual(fake.installs.map((call) => call.force), [true, true, true]);
  assert.doesNotMatch(out, /not needed/);
});

test('an SDK the host cannot run is skipped, not failed', async () => {
  const fake = fakeStore({ states: { claude: 'unsupported' } });
  const { code, out } = await run({ packageRoot: checkoutRoot(), platform: 'linux', createStore: fake.createStore });
  assert.equal(code, 0);
  assert.match(out, /claude {2}1\.0\.6 {4}skipped: No build for this platform\./);
  assert.deepEqual(fake.installs.map((call) => call.id), ['cursor']);
});

test('a failure exits 1 with the cause and the end of npm\'s log', async () => {
  const fake = fakeStore({ outcomes: { claude: { state: 'error', kind: 'network', error: 'The root is too long: set OAR_SDK_DIR to a shorter folder.', log: 'npm http fetch GET\nnpm error code ETIMEDOUT\n' } } });
  const { code, out, err } = await run({ packageRoot: checkoutRoot(), platform: 'linux', createStore: fake.createStore });
  assert.equal(code, 1);
  assert.match(out, /claude {2}1\.0\.6 {4}failed: network: The root is too long: set OAR_TEST_SDK_DIR to a shorter folder\./);
  assert.match(out, /cursor .*installed/, 'the others still fill');
  assert.doesNotMatch(out, /npm test will load/);
  assert.match(err, / {4}npm error code ETIMEDOUT\n/);
  assert.match(err, /test-sdks: an install failed; run npm run test:sdks again/);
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
  assert.equal(path.dirname(path.dirname(calls[0].options.cwd)), path.join(path.resolve(packageRoot), '.oar-test-sdks'));
  assert.match(out, /claude .*failed: /);
  assert.match(err, /npm error code E404/);
});
