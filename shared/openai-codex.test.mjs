// The Codex pin (server/agent-sdks/codex/), its lockfile and the allow-list of
// every file of the pinned build (shared/openai-codex.mjs), and the app-server
// schema fixture the worker's client is written against.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CODEX_ALLOW_LIST,
  OPENAI_CODEX_CODES,
  OPENAI_CODEX_PACKAGE,
  OPENAI_CODEX_VERSION,
  codexPlatformKey,
  codexVendorRel,
  codexVersionFromUserAgent,
  findCodexAllowEntry,
  supportedCodexVersions,
} from './openai-codex.mjs';
import { platformPackageFor, readAgentSdkPin } from '../server/services/agent-sdk-paths.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));

// The 6b verdict (2026-12-26): the lockfile integrity it adopted, and the
// executables' sha256 it compared with the GitHub release and sigstore.
const VERDICT_SHA512 = {
  'node_modules/@openai/codex': 'sha512-lPOTUPn9688OtXstkfYbllzTrvOjdQQO5n6Z9k6+H6R4G8Yn6ZIJULBlDoDCEmZkQkRhJB0eohT2i7PjjYjxTQ==',
  'node_modules/@openai/codex-linux-x64': 'sha512-QLkH+KleMFfkEZpVojdhbJkjSKpVi01CHu43KM8aeQ/prbp+6q1184cs061kFRdpSVI94xnKG85+iVfXAj0L8Q==',
  'node_modules/@openai/codex-win32-x64': 'sha512-mtEih+wFTZwiWqY+zpuf7PIknEDUUAob5s3Cr5uRu4YeNYUZr9kJrNEZGLmYLs23gUj4Xu4kja1MpKiEr7DlEQ==',
};
const VERDICT_EXECUTABLES = {
  'linux-x64': {
    'bin/codex': '3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f',
    'bin/codex-code-mode-host': '97fccc459ee93f9592217edeb50b203165f7a30792d817afbe5759ce159c02b1',
    'codex-resources/bwrap': '512b7d47b27de10e13e86525a03d43c1a85422021b013bb15dc6384ae51f6425',
    'codex-path/rg': 'a60f4ad2206cb0234c077d9789231fd8a0f9895ff2e2dbbb3d2c944dc14b2613',
  },
  'win32-x64': {
    'bin/codex.exe': '943ad74573ce3d54e8d052600ce1a43e2aeeba8b9622743915ec4505c94409c4',
    'bin/codex-code-mode-host.exe': '6d736b787fb5c873e7357ee0ec252e1cf93fc523efb2b8668e00b03a7371d148',
    'codex-resources/codex-command-runner.exe': 'a47c6b16299b2cb9659c233ecb24aaafb2330fbf894380672f00568f98e6299a',
    'codex-resources/codex-windows-sandbox-setup.exe': '5ec6df756e2c09bd03ad1d7c44283aa154aff234d8a912a650f9a5f1ac2b3e3c',
    'codex-path/rg.exe': 'a140ac0ec5346e6aa59e13bdb09f001237632bafcede54c13b885e08efcecf64',
  },
};

test('the pin is @openai/codex 0.174.0 exactly, with the lockfile integrity the 6b check adopted', () => {
  assert.equal(OPENAI_CODEX_VERSION, '0.174.0');
  const pin = readJson('server/agent-sdks/codex/pin.json');
  assert.deepEqual(pin.dependencies, { [OPENAI_CODEX_PACKAGE]: OPENAI_CODEX_VERSION });
  const lock = readJson('server/agent-sdks/codex/pin-lock.json');
  for (const [key, integrity] of Object.entries(VERDICT_SHA512)) assert.equal(lock.packages[key]?.integrity, integrity, key);
  const platformKeys = Object.keys(lock.packages).filter((key) => key.startsWith('node_modules/@openai/codex-'));
  assert.deepEqual(platformKeys.sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'].map((p) => `node_modules/@openai/codex-${p}`));
  for (const key of platformKeys) {
    const entry = lock.packages[key];
    // npm installs an optional package only where os and cpu match: without
    // them `npm ci` would fetch every platform's binaries (~3 GB).
    assert.equal(entry.optional, true, key);
    assert.equal(entry.os?.length, 1, `${key} names its os`);
    assert.equal(entry.cpu?.length, 1, `${key} names its cpu`);
    assert.equal(entry.name, OPENAI_CODEX_PACKAGE, `${key} is an alias of the main package`);
    assert.equal(entry.version, `${OPENAI_CODEX_VERSION}-${key.slice('node_modules/@openai/codex-'.length)}`);
    assert.equal(entry.hasInstallScript, undefined, key);
  }
  assert.equal(lock.packages['node_modules/@openai/codex'].hasInstallScript, undefined);
  assert.deepEqual(Object.keys(lock.packages).filter((key) => key && !key.startsWith('node_modules/@openai/codex')), [], 'no other package');
});

test('the store picks exactly the host\'s platform package, and none where Codex has no build', () => {
  const hosts = [
    [{ platform: 'linux', arch: 'x64', libc: 'glibc' }, '@openai/codex-linux-x64'],
    [{ platform: 'linux', arch: 'x64', libc: 'musl' }, '@openai/codex-linux-x64'],
    [{ platform: 'linux', arch: 'arm64', libc: 'glibc' }, '@openai/codex-linux-arm64'],
    [{ platform: 'darwin', arch: 'arm64', libc: null }, '@openai/codex-darwin-arm64'],
    [{ platform: 'darwin', arch: 'x64', libc: null }, '@openai/codex-darwin-x64'],
    [{ platform: 'win32', arch: 'x64', libc: null }, '@openai/codex-win32-x64'],
    [{ platform: 'win32', arch: 'arm64', libc: null }, '@openai/codex-win32-arm64'],
    [{ platform: 'freebsd', arch: 'x64', libc: null }, null],
    [{ platform: 'linux', arch: 'ia32', libc: 'glibc' }, null],
  ];
  for (const [host, expected] of hosts) {
    const pin = readAgentSdkPin('codex', { host });
    assert.equal(pin.version, OPENAI_CODEX_VERSION);
    assert.equal(platformPackageFor(pin), expected, JSON.stringify(host));
    if (expected) {
      const lockMatches = Object.entries(pin.lock.packages).filter(([key, entry]) => key.startsWith('node_modules/@openai/codex-')
        && entry.os.includes(host.platform) && entry.cpu.includes(host.arch));
      assert.equal(lockMatches.length, 1, `npm ci installs one platform package on ${host.platform}-${host.arch}`);
    }
  }
});

test('the allow-list covers every file of the linux-x64 and win32-x64 builds; every other platform fails closed', () => {
  assert.deepEqual(supportedCodexVersions(), [OPENAI_CODEX_VERSION]);
  assert.deepEqual(CODEX_ALLOW_LIST.map((row) => row.platform), ['linux-x64', 'win32-x64']);
  for (const [platform, executables] of Object.entries(VERDICT_EXECUTABLES)) {
    const row = findCodexAllowEntry(OPENAI_CODEX_VERSION, platform);
    assert.ok(row, platform);
    for (const [rel, digest] of Object.entries(executables)) assert.equal(row.files[rel], digest, `${platform} ${rel}`);
    assert.equal(row.binarySha256, executables[row.entrypoint]);
    // The voice host and its libraries are hashed too (condition 2): the
    // whole vendor folder is on the list, so nothing in it loads unchecked.
    assert.ok(Object.keys(row.files).some((rel) => rel.startsWith('codex-resources/voice/bin/codex-voice-host')), `${platform} voice host`);
    for (const [rel, digest] of Object.entries(row.files)) {
      assert.match(digest, /^[0-9a-f]{64}$/, `${platform} ${rel}`);
      assert.ok(!rel.startsWith('/') && !rel.includes('\\') && !rel.split('/').includes('..'), `${platform} ${rel} is a plain relative path`);
    }
  }
  assert.equal(Object.keys(findCodexAllowEntry(OPENAI_CODEX_VERSION, 'linux-x64').files).length, 43);
  assert.equal(Object.keys(findCodexAllowEntry(OPENAI_CODEX_VERSION, 'win32-x64').files).length, 45);
  for (const platform of ['linux-arm64', 'darwin-x64', 'darwin-arm64', 'win32-arm64', '']) {
    assert.equal(findCodexAllowEntry(OPENAI_CODEX_VERSION, platform), null, platform || 'no platform');
  }
  assert.equal(findCodexAllowEntry('0.175.0', 'linux-x64'), null, 'another version');
  // A row with one short hash fails closed as a whole.
  const row = CODEX_ALLOW_LIST[0];
  const broken = [{ ...row, files: { ...row.files, 'codex-path/rg': 'abc' } }];
  assert.equal(findCodexAllowEntry(OPENAI_CODEX_VERSION, row.platform, broken), null);
});

test('platform keys and vendor folders follow the platform packages', () => {
  assert.equal(codexPlatformKey('linux', 'x64'), 'linux-x64');
  assert.equal(codexPlatformKey('win32', 'arm64'), 'win32-arm64');
  assert.equal(codexPlatformKey('linux', 'ia32'), '');
  assert.deepEqual(codexVendorRel('linux-x64'), {
    packageName: '@openai/codex-linux-x64',
    vendorDir: 'node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl',
    triple: 'x86_64-unknown-linux-musl',
  });
  assert.equal(codexVendorRel('win32-x64').vendorDir, 'node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc');
  assert.equal(codexVendorRel(''), null);
  assert.deepEqual(Object.values(OPENAI_CODEX_CODES).sort(), [
    'openai-codex.foreign_config', 'openai-codex.hash', 'openai-codex.key_missing', 'openai-codex.not_executable',
    'openai-codex.sdk_missing', 'openai-codex.unsupported', 'openai-codex.version', 'openai-codex.writable',
  ]);
});

test('the version comes from initialize\'s userAgent (app-server has no version field)', () => {
  assert.equal(codexVersionFromUserAgent('oar/0.174.0 (Linux 6.1.0; x86_64) xterm-256color (oar; 1)'), '0.174.0');
  assert.equal(codexVersionFromUserAgent('codex_cli_rs/0.174.0'), '0.174.0');
  assert.equal(codexVersionFromUserAgent('oar/0.175.0-alpha.1 (Windows 10.0.26100; x86_64)'), '0.175.0-alpha.1');
  for (const text of ['', 'oar', 'oar/latest', '0.174.0', 'oar/0.174 (Linux)', null]) assert.equal(codexVersionFromUserAgent(text), '', String(text));
});

test('the schema fixture is the pinned build\'s, with every method and event the worker relies on', () => {
  const schema = readJson(`tests/fixtures/codex-app-server-schema-${OPENAI_CODEX_VERSION}.json`);
  const defs = schema.definitions;
  const methods = (name) => (defs[name].oneOf || defs[name].anyOf).map((entry) => entry.properties?.method?.enum?.[0]).filter(Boolean);
  const client = methods('ClientRequest');
  for (const method of ['initialize', 'thread/start', 'thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt', 'turn/settings/update',
    'thread/compact/start', 'model/list', 'thread/backgroundTerminals/list', 'collaborationMode/list']) {
    assert.ok(client.includes(method), `client request ${method}`);
  }
  assert.deepEqual(methods('ClientNotification'), ['initialized']);
  const server = methods('ServerNotification');
  for (const method of ['error', 'turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta',
    'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta', 'item/commandExecution/outputDelta', 'thread/tokenUsage/updated', 'thread/compacted']) {
    assert.ok(server.includes(method), `server notification ${method}`);
  }
  const requests = methods('ServerRequest');
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval']) {
    assert.ok(requests.includes(method), `server request ${method}`);
  }
  assert.deepEqual(defs.InitializeResponse.required.sort(), ['codexHome', 'platformFamily', 'platformOs', 'userAgent']);
});
