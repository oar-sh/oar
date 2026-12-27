import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AGY_ALLOW_LIST,
  AGY_CLIENT_CAPABILITIES,
  AGY_INSTALL,
  GEMINI_PLAN_CODES,
  agyInstallCommand,
  agyPlatformKey,
  agyPlatformListed,
  agyReleaseUrl,
  findAgyAllowEntry,
  geminiPlanModelNeedsTelemetry,
  supportedAgyVersions,
} from './gemini-plan.mjs';

// The retired 1.5.24 builds (linux_x64, windows_x64).
const RETIRED_LINUX_X64_BINARY = '4ac9bb6eb4814e0e9ecaa24b0b053214274cf17913e0395b288ed787f7fb29b9';
const RETIRED_WINDOWS_X64_BINARY = '1f9bb9c4f41f20af8dd1f9abedbc9d05c11c52c0cdcd84f8eba17f444a2dc826';
// 1.6.4: the member files of the official release archives.
const LINUX_X64_BINARY_164 = '043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9';
const WINDOWS_X64_BINARY_164 = 'a96005a611213c9136a0d54c3b842076c2ee93ee7fd40455e24bd84da1203018';
// 1.6.4 archive digests of the GitHub release assets, per platform.
const ARCHIVES_164 = {
  linux_x64: '67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0',
  linux_arm64: 'eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564',
  mac_x64: '9429e0cc40d6c7cca1318101afb1896cfd5ac841b27ae7100b5293fa034ef5d7',
  mac_arm64: '3efb2d78bd8f0d22fa8114b04c915b242511fe7c857ebba16ab70a7126fa5ad8',
  windows_x64: 'a8b1416142140342d262122c5047fc48a34d7dd8f9f0eb13f7454a5f528b1883',
  windows_arm64: '6be256cb9d37cab785113119020a53035896c51cea8f431652ca4518f5c77df1',
};

test('the allow-list holds exact versions only, one row per platform, full digests or null', () => {
  assert.deepEqual(supportedAgyVersions(), ['1.6.4']);
  const keys = AGY_ALLOW_LIST.map((entry) => `${entry.version}/${entry.platform}`);
  assert.equal(new Set(keys).size, keys.length);
  for (const entry of AGY_ALLOW_LIST) {
    assert.match(entry.version, /^\d+\.\d+\.\d+$/);
    assert.match(entry.archiveSha256, /^[0-9a-f]{64}$/);
    assert.ok(entry.binarySha256 === null || /^[0-9a-f]{64}$/.test(entry.binarySha256));
    assert.ok(Object.isFrozen(entry));
  }
  assert.ok(Object.isFrozen(AGY_ALLOW_LIST));
});

test('1.6.4: six archive digests, binary hashes for linux_x64 and windows_x64 only', () => {
  const rows = AGY_ALLOW_LIST.filter((entry) => entry.version === '1.6.4');
  assert.deepEqual(Object.fromEntries(rows.map((entry) => [entry.platform, entry.archiveSha256])), ARCHIVES_164);
  assert.deepEqual(rows.filter((entry) => entry.binarySha256).map((entry) => entry.platform), ['linux_x64', 'windows_x64']);
  assert.equal(findAgyAllowEntry(LINUX_X64_BINARY_164, 'linux_x64')?.version, '1.6.4');
  assert.equal(findAgyAllowEntry(WINDOWS_X64_BINARY_164, 'windows_x64')?.version, '1.6.4');
  // A build's hash names its own version only, and only on its own platform.
  assert.equal(findAgyAllowEntry(LINUX_X64_BINARY_164, 'windows_x64'), null);
  assert.equal(findAgyAllowEntry(WINDOWS_X64_BINARY_164, 'linux_x64'), null);
  assert.equal(findAgyAllowEntry(LINUX_X64_BINARY_164, 'linux_arm64'), null);
  // An archive digest is never taken as a binary hash.
  for (const [platform, digest] of Object.entries(ARCHIVES_164)) assert.equal(findAgyAllowEntry(digest, platform), null, platform);
});

test('only the linux_x64 and windows_x64 binary hashes are known; every other platform fails closed', () => {
  assert.equal(findAgyAllowEntry(LINUX_X64_BINARY_164.toUpperCase(), 'linux_x64')?.version, '1.6.4');
  for (const key of ['linux_arm64', 'mac_x64', 'mac_arm64', 'windows_arm64']) {
    assert.equal(agyPlatformListed(key), false, key);
  }
  assert.equal(agyPlatformListed('linux_x64'), true);
  assert.equal(agyPlatformListed('windows_x64'), true);
  assert.equal(findAgyAllowEntry('', 'linux_x64'), null);
  assert.equal(findAgyAllowEntry(LINUX_X64_BINARY_164.slice(0, 63), 'linux_x64'), null);
});

test('1.5.24 is retired: its builds are refused', () => {
  assert.equal(AGY_ALLOW_LIST.some((entry) => entry.version === '1.5.24'), false);
  assert.equal(findAgyAllowEntry(RETIRED_LINUX_X64_BINARY, 'linux_x64'), null);
  assert.equal(findAgyAllowEntry(RETIRED_WINDOWS_X64_BINARY, 'windows_x64'), null);
});

test('a row with a null or short binary hash never matches', () => {
  const list = [{ version: '9.9.9', platform: 'linux_x64', archiveSha256: null, binarySha256: null },
    { version: '9.9.8', platform: 'linux_x64', archiveSha256: null, binarySha256: 'abc' }];
  assert.equal(findAgyAllowEntry('abc', 'linux_x64', list), null);
  assert.equal(agyPlatformListed('linux_x64', list), false);
});

test('platform keys follow the release asset names', () => {
  assert.equal(agyPlatformKey('linux', 'x64'), 'linux_x64');
  assert.equal(agyPlatformKey('darwin', 'arm64'), 'mac_arm64');
  assert.equal(agyPlatformKey('win32', 'x64'), 'windows_x64');
  assert.equal(agyPlatformKey('freebsd', 'x64'), '');
  assert.equal(agyPlatformKey('linux', 'ia32'), '');
});

test('install links point at Google hosts only; capabilities offer no fs and no terminal', () => {
  assert.equal(new URL(AGY_INSTALL.docsUrl).host, 'antigravity.google');
  assert.equal(new URL(AGY_INSTALL.releasesUrl).host, 'github.com');
  assert.match(AGY_INSTALL.releasesUrl, /^https:\/\/github\.com\/google-antigravity\//);
  assert.equal(AGY_INSTALL.commands.posix, 'curl -fsSL https://antigravity.google/cli/install.sh | bash');
  assert.equal(AGY_INSTALL.commands.windows, 'irm https://antigravity.google/cli/install.ps1 | iex');
  assert.equal(agyReleaseUrl('1.6.4'), 'https://github.com/google-antigravity/antigravity-cli/releases/tag/1.6.4');
  assert.equal(new URL(agyReleaseUrl('1.6.4/../x')).pathname, '/google-antigravity/antigravity-cli/releases/tag/1.6.4%2F..%2Fx');
  assert.equal(agyInstallCommand('win32'), AGY_INSTALL.commands.windows);
  assert.equal(agyInstallCommand('linux'), AGY_INSTALL.commands.posix);
  assert.equal(agyInstallCommand('darwin'), AGY_INSTALL.commands.posix);
  assert.deepEqual(AGY_CLIENT_CAPABILITIES, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
});

test('models that need telemetry: the Fable family by id or name, nothing else', () => {
  assert.equal(GEMINI_PLAN_CODES.modelNeedsTelemetry, 'gemini-plan.model_needs_telemetry');
  for (const model of ['claude-fable-5', 'claude-fable-5-1-high', 'fable-5.1', 'FABLE', 'Fable_5',
    'fable5', 'claude-fable5-high', 'Claude Fable5.1', { modelId: 'x', name: 'Fable5 (Low)' },
    { modelId: 'x-1', name: 'Claude Fable 5.1 (High)' }, { id: 'claude-fable-5' }, { modelId: 'fable-5', name: 'n' }]) {
    assert.equal(geminiPlanModelNeedsTelemetry(model), true, JSON.stringify(model));
  }
  for (const model of ['', null, undefined, 'gemini-helium-high', 'claude-opus-5-5-high', 'claude-sonnet-5-5',
    'fables-1', 'unfable', 'affable-2', 'fabled-3', 'claude-affable5', 'gemini-4-neon-xhigh', { modelId: 'gemini-neon', name: 'Gemini Neon' }, {}]) {
    assert.equal(geminiPlanModelNeedsTelemetry(model), false, JSON.stringify(model));
  }
});

test('an opaque model id is judged by its entry in the list it comes with', () => {
  const list = [{ modelId: 'MODEL_PLACEHOLDER_M26', name: 'Claude Fable 5' }, { modelId: 'MODEL_PLACEHOLDER_M27', name: 'Gemini Neon' },
    'MODEL_PLACEHOLDER_M28', null, { id: 'MODEL_PLACEHOLDER_M29', name: 'claude-fable5-high' }];
  assert.equal(geminiPlanModelNeedsTelemetry('MODEL_PLACEHOLDER_M26'), false);
  assert.equal(geminiPlanModelNeedsTelemetry('MODEL_PLACEHOLDER_M26', list), true);
  assert.equal(geminiPlanModelNeedsTelemetry(' MODEL_PLACEHOLDER_M26 ', list), true);
  assert.equal(geminiPlanModelNeedsTelemetry('MODEL_PLACEHOLDER_M29', list), true);
  assert.equal(geminiPlanModelNeedsTelemetry({ modelId: 'MODEL_PLACEHOLDER_M26' }, list), true);
  for (const id of ['MODEL_PLACEHOLDER_M27', 'MODEL_PLACEHOLDER_M28', 'MODEL_PLACEHOLDER_M30', '']) {
    assert.equal(geminiPlanModelNeedsTelemetry(id, list), false, id);
  }
  assert.equal(geminiPlanModelNeedsTelemetry('claude-fable-5', []), true);
});
