import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AGENT_SDK_MISSING_CODE, AgentSdkMissingError, agentSdkDirEnvName, loadAgentSdk, resolveAgentSdkSource, setAgentSdkStore } from './agent-sdk-loader.mjs';
import { hostPlatform, readAgentSdkPin } from './services/agent-sdk-paths.mjs';

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
afterEach(() => setAgentSdkStore(null));

// A finished install as the store leaves it, whose entry exports `marker`.
function installedFolder(id, marker, { entries = { main: 'entry.mjs' }, valid = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-sdk-loader-'));
  tempDirs.push(root);
  const dir = path.join(root, id, `1.0.0-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = {};
  for (const [name, file] of Object.entries(entries)) {
    fs.writeFileSync(path.join(dir, file), `export const marker = ${JSON.stringify(`${marker}:${name}`)};\n`);
    files[file] = fs.statSync(path.join(dir, file)).size;
  }
  const host = hostPlatform();
  fs.writeFileSync(path.join(dir, 'oar-sdk.json'), JSON.stringify({
    format: 1, id, version: '1.0.0', hash: 'f'.repeat(64), ...host, libc: host.libc || null,
    installedAt: new Date().toISOString(), files: valid ? files : { ...files, 'entry.mjs': 1 },
  }));
  return dir;
}

test('a worker takes the folder it was launched with, and leases it', async () => {
  const dir = installedFolder('cursor', 'launched', { entries: { main: 'entry.mjs', sqlite: 'entry-sqlite.mjs' } });
  const env = { [agentSdkDirEnvName('cursor')]: dir };
  assert.equal(agentSdkDirEnvName('cursor'), 'OAR_AGENT_SDK_DIR_CURSOR');
  assert.deepEqual(resolveAgentSdkSource('cursor', { env, fromCheckout: false }), { source: 'env', dir });
  assert.equal((await loadAgentSdk('cursor', { env, fromCheckout: false })).marker, 'launched:main');
  assert.equal((await loadAgentSdk('cursor', { entry: 'sqlite', env, fromCheckout: false })).marker, 'launched:sqlite');
  const leases = fs.readdirSync(path.join(path.dirname(dir), '.leases', path.basename(dir)));
  assert.equal(leases.length, 1, 'one lease per folder and process');
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(dir), '.leases', path.basename(dir), leases[0]), 'utf8')).pid, process.pid);
});

test('a folder that does not check out is not imported', async () => {
  const dir = installedFolder('cursor', 'broken', { valid: false });
  await assert.rejects(
    loadAgentSdk('cursor', { env: { OAR_AGENT_SDK_DIR_CURSOR: dir }, fromCheckout: false }),
    (error) => error instanceof AgentSdkMissingError && error.code === AGENT_SDK_MISSING_CODE && error.sdk === 'cursor' && /not a finished install/.test(error.message),
  );
});

test('the relay takes the store\'s ready folder and never the environment\'s', async () => {
  const fromStore = installedFolder('claude', 'store');
  const fromEnv = installedFolder('claude', 'env');
  const store = { readyDir: (id) => (id === 'claude' ? fromStore : null) };
  setAgentSdkStore(store);
  const env = { OAR_AGENT_SDK_DIR_CLAUDE: fromEnv };
  assert.equal((await loadAgentSdk('claude', { env, fromCheckout: false })).marker, 'store:main');
  assert.equal(resolveAgentSdkSource('cursor', { env: { OAR_AGENT_SDK_DIR_CURSOR: fromEnv }, fromCheckout: false }), null, 'a relay with a store ignores the environment');
});

test('a checkout takes a hand copy; elsewhere a missing SDK is a typed error', async () => {
  assert.deepEqual(resolveAgentSdkSource('claude', { env: {}, fromCheckout: true }), { source: 'checkout', dir: null });
  await assert.rejects(loadAgentSdk('claude', { env: {}, fromCheckout: false }), { name: 'AgentSdkMissingError', message: 'Claude Agent SDK is not installed.' });
  await assert.rejects(loadAgentSdk('claude', { entry: 'sqlite', env: {} }), /Unknown agent SDK entry/);
});

const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

// The pinned folder of an SDK under a store-layout root, finished, whose
// entry exports `marker`.
function pinnedFolder(root, id, marker) {
  const pin = readAgentSdkPin(id);
  const dir = path.join(root, id, pin.dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'entry.mjs'), `export const marker = ${JSON.stringify(`${marker}:main`)};\n`);
  fs.writeFileSync(path.join(dir, 'oar-sdk.json'), JSON.stringify({
    format: 1, id, version: pin.version, hash: pin.hash, ...pin.host, libc: pin.host.libc || null,
    installedAt: new Date().toISOString(), files: { 'entry.mjs': fs.statSync(path.join(dir, 'entry.mjs')).size },
  }));
  return dir;
}

// A git checkout without any SDK in its node_modules (the root package names
// none), as after `npm ci`.
function checkoutRoot() {
  const root = tempDir('oar-sdk-loader-checkout-');
  fs.mkdirSync(path.join(root, '.git'));
  return root;
}

function handCopy(packageRoot, packageName) {
  const dir = path.join(packageRoot, 'node_modules', ...packageName.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: packageName, version: '0.0.1' }));
}

test('a checkout process outside the relay takes its test SDK folder', async () => {
  const packageRoot = checkoutRoot();
  const dir = pinnedFolder(path.join(packageRoot, '.oar-test-sdks'), 'claude', 'test');
  assert.deepEqual(resolveAgentSdkSource('claude', { env: {}, packageRoot }), { source: 'test', dir });
  assert.equal((await loadAgentSdk('claude', { env: {}, packageRoot })).marker, 'test:main');
  assert.equal(fs.existsSync(path.join(path.dirname(dir), '.leases')), false, 'a test process leases nothing');

  const elsewhere = tempDir('oar-sdk-loader-elsewhere-');
  const named = pinnedFolder(elsewhere, 'claude', 'named');
  assert.deepEqual(resolveAgentSdkSource('claude', { env: { OAR_TEST_SDK_DIR: elsewhere }, packageRoot }), { source: 'test', dir: named }, 'OAR_TEST_SDK_DIR names another folder');
});

test('a checkout process never reads the store of the state root', async () => {
  const packageRoot = checkoutRoot();
  const stateRoot = tempDir('oar-sdk-loader-state-');
  pinnedFolder(path.join(stateRoot, 'sdks'), 'claude', 'state');
  const sdkDir = tempDir('oar-sdk-loader-sdkdir-');
  pinnedFolder(sdkDir, 'claude', 'sdkdir');
  const env = { OAR_STATE_ROOT: stateRoot, OAR_SDK_DIR: sdkDir };
  assert.equal(resolveAgentSdkSource('claude', { env, packageRoot }), null);
  await assert.rejects(loadAgentSdk('claude', { env, packageRoot }), {
    name: 'AgentSdkMissingError',
    message: 'Claude Agent SDK is not installed (a checkout\'s tests load it from the test SDK folder; fill it once with: npm run test:sdks).',
  });
});

test('a hand copy wins over the test folder and the relay\'s store; OAR_AGENT_SDK_SOURCE=store skips both', () => {
  const packageRoot = checkoutRoot();
  pinnedFolder(path.join(packageRoot, '.oar-test-sdks'), 'claude', 'test');
  handCopy(packageRoot, '@anthropic-ai/claude-agent-sdk');
  assert.deepEqual(resolveAgentSdkSource('claude', { env: {}, packageRoot }), { source: 'checkout', dir: null });
  const fromStore = installedFolder('claude', 'store');
  assert.deepEqual(resolveAgentSdkSource('claude', { env: {}, packageRoot, store: { readyDir: () => fromStore } }), { source: 'checkout', dir: null }, 'in the relay too');
  assert.equal(resolveAgentSdkSource('claude', { env: { OAR_AGENT_SDK_SOURCE: 'store' }, packageRoot }), null, 'run as an install: no folder without the relay');
  assert.deepEqual(resolveAgentSdkSource('claude', { env: { OAR_AGENT_SDK_SOURCE: 'store' }, packageRoot, store: { readyDir: () => fromStore } }), { source: 'store', dir: fromStore });
});

test('the relay\'s store decides alone; an installed package never reads a test folder', async () => {
  const packageRoot = checkoutRoot();
  pinnedFolder(path.join(packageRoot, '.oar-test-sdks'), 'claude', 'test');
  assert.equal(resolveAgentSdkSource('claude', { env: {}, packageRoot, store: { readyDir: () => null } }), null);

  const installed = tempDir('oar-sdk-loader-installed-');
  const testDir = tempDir('oar-sdk-loader-testdir-');
  pinnedFolder(testDir, 'claude', 'test');
  const env = { OAR_TEST_SDK_DIR: testDir };
  assert.equal(resolveAgentSdkSource('claude', { env, packageRoot: installed }), null);
  await assert.rejects(loadAgentSdk('claude', { env, packageRoot: installed }), { name: 'AgentSdkMissingError', message: 'Claude Agent SDK is not installed.' });
});

// The real SDK, from this checkout's test SDK folder (npm run test:sdks).
test('in this checkout the Claude entry carries zod as z', async () => {
  const sdk = await loadAgentSdk('claude');
  assert.equal(typeof sdk.query, 'function');
  assert.equal(typeof sdk.z.object, 'function');
});
