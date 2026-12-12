// The check before `npm test`: the agent SDKs the unit suite loads are in the
// checkout's test SDK folder (or hand-installed in node_modules).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readAgentSdkPin } from '../server/services/agent-sdk-paths.mjs';
import { inspectTestSdks, runCheckTestSdks, testSdkIds } from './check-test-sdks.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LINUX = { platform: 'linux', arch: 'x64', libc: 'glibc' };
const WINDOWS = { platform: 'win32', arch: 'x64', libc: null };

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function checkoutRoot({ git = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-check-test-sdks-'));
  tempDirs.push(root);
  if (git) fs.mkdirSync(path.join(root, '.git'));
  return root;
}

// A finished install in a store-layout root: the pinned folder, or another
// version's folder (`dirName`).
function installed(root, id, host, { dirName, version } = {}) {
  const pin = readAgentSdkPin(id, { host });
  const dir = path.join(root, id, dirName || pin.dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'entry.mjs'), 'export {};\n');
  fs.writeFileSync(path.join(dir, 'oar-sdk.json'), JSON.stringify({
    format: 1, id, version: version || pin.version, hash: dirName ? 'e'.repeat(64) : pin.hash, ...host, libc: host.libc || null,
    installedAt: new Date().toISOString(), files: { 'entry.mjs': fs.statSync(path.join(dir, 'entry.mjs')).size },
  }));
  return dir;
}

function run(options) {
  let out = '';
  let err = '';
  const code = runCheckTestSdks({ env: {}, stdout: { write: (text) => { out += text; } }, stderr: { write: (text) => { err += text; } }, ...options });
  return { code, out, err };
}

test('the suite needs claude and cursor, and koffi on Windows', () => {
  assert.deepEqual(testSdkIds('linux'), ['claude', 'cursor']);
  assert.deepEqual(testSdkIds('win32'), ['claude', 'cursor', 'koffi']);
});

test('every SDK in the test folder: silent, exit 0', () => {
  const packageRoot = checkoutRoot();
  for (const id of ['claude', 'cursor']) installed(path.join(packageRoot, '.oar-test-sdks'), id, LINUX);
  assert.deepEqual(run({ packageRoot, platform: 'linux', host: LINUX }), { code: 0, out: '', err: '' });

  const named = checkoutRoot({ git: false });
  for (const id of ['claude', 'cursor', 'koffi']) installed(named, id, WINDOWS);
  assert.deepEqual(run({ packageRoot, env: { OAR_TEST_SDK_DIR: named }, platform: 'win32', host: WINDOWS }), { code: 0, out: '', err: '' }, 'OAR_TEST_SDK_DIR');
});

test('a missing SDK: exit 1 with the command; a folder of older pins says the pins changed', () => {
  const packageRoot = checkoutRoot();
  const folder = path.join(packageRoot, '.oar-test-sdks');
  installed(folder, 'cursor', LINUX, { dirName: '0.0.1-abcdef12', version: '0.0.1' });
  const claude = readAgentSdkPin('claude', { host: LINUX }).version;
  const cursor = readAgentSdkPin('cursor', { host: LINUX }).version;
  const { code, out, err } = run({ packageRoot, platform: 'linux', host: LINUX });
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.equal(err, [
    'The unit suite needs the agent SDKs pinned in server/agent-sdks/.',
    `Missing from this checkout's test SDK folder (.oar-test-sdks): claude ${claude}, cursor ${cursor} (the pins changed since the last fill)`,
    'Fill it once; npm\'s cache serves what it already has:',
    '',
    '  npm run test:sdks',
    '',
  ].join('\n'));
  assert.equal(inspectTestSdks({ packageRoot, platform: 'linux', host: LINUX, env: {} }).rows.find((row) => row.id === 'claude').stale, false);
});

test('a hand copy of another version: a note, exit 0', () => {
  const packageRoot = checkoutRoot();
  installed(path.join(packageRoot, '.oar-test-sdks'), 'cursor', LINUX);
  const dir = path.join(packageRoot, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.0.1-hand' }));
  const pin = readAgentSdkPin('claude', { host: LINUX }).version;
  assert.deepEqual(run({ packageRoot, platform: 'linux', host: LINUX }), { code: 0, out: `note: claude comes from node_modules (0.0.1-hand; the pin is ${pin})\n`, err: '' });

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: pin }));
  assert.deepEqual(run({ packageRoot, platform: 'linux', host: LINUX }), { code: 0, out: '', err: '' }, 'the pinned version: silent');
});

test('outside a checkout it checks nothing; OAR_AGENT_SDK_SOURCE=store is refused', () => {
  assert.deepEqual(run({ packageRoot: checkoutRoot({ git: false }), platform: 'linux', host: LINUX }), { code: 0, out: '', err: '' });
  const { code, err } = run({ packageRoot: checkoutRoot(), env: { OAR_AGENT_SDK_SOURCE: 'store' }, platform: 'linux', host: LINUX });
  assert.equal(code, 1);
  assert.match(err, /OAR_AGENT_SDK_SOURCE=store/);
});

test('git ignores the test SDK folder', () => {
  const lines = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8').split(/\r?\n/);
  assert.ok(lines.includes('/.oar-test-sdks/'));
});
