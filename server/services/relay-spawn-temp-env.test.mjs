import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import { createClaudeCloudRepoService } from './claude-cloud-repo-service.mjs';
import { createCloudflaredTunnelManager } from './cloudflared-tunnel-service.mjs';
import { createGitChangesService } from './git-changes-service.mjs';
import { createGitRemoteService } from './git-remote-service.mjs';
import { createGitHubCiActivityService } from './github-ci-activity-service.mjs';
import { createGitHubTokenResolver } from './github-token-resolver.mjs';
import { npmGlobalRoot, resolveNodeGypInvocation } from './native-addon-build-service.mjs';
import { assertSystemTemp as assertChildTemp, pointedWindowsEnv, pointedWindowsEnvCopy } from './sqlite-temp-test-harness.mjs';
import { createSshTunnelManager } from './ssh-tunnel-manager-service.mjs';
import { createUpdateInstallService } from './update-install-service.mjs';

// On Windows the relay points TMP and TEMP at the data folder's tmp/ for
// SQLite (pointSqliteTempDir). Its own git, gh and npm processes get the
// system's TEMP back, as the CLI workers do (restoreSqliteTempEnv). A service
// handed a copy of that environment does too: the copy is known by its values.

const QUIET = { warn() {}, log() {}, error() {} };

// child_process.execFile as the services call it: the env each spawn got.
function recordingExecFile() {
  const spawns = [];
  const execFileImpl = (file, args, options, callback) => {
    spawns.push({ file, env: options?.env });
    callback(new Error('not run in this test'), '', '');
  };
  return { spawns, execFileImpl };
}

function assertSystemTemp(spawns, files) {
  assert.deepEqual(spawns.map((spawn) => spawn.file), files);
  for (const spawn of spawns) {
    assertChildTemp(spawn.env, spawn.file);
    assert.match(spawn.env.Path, /C:\\Windows$/);
  }
}

test('gh auth token runs with the system\'s TEMP', async () => {
  const env = pointedWindowsEnv();
  const { spawns, execFileImpl } = recordingExecFile();
  const resolve = createGitHubTokenResolver({ env, execFile: execFileImpl });
  await new Promise((done) => resolve(() => done()));
  assertSystemTemp(spawns, ['gh']);
});

test('the git changes and git remote reads run with the system\'s TEMP', async () => {
  const env = pointedWindowsEnv();
  const { spawns, execFileImpl } = recordingExecFile();
  await createGitChangesService({ execFileImpl, env }).getStatus('C:\\work\\repo');
  const gitChangesService = { getStatus: async () => ({ ok: true, isRepo: true, upstream: 'origin/main' }) };
  await createGitRemoteService({ execFileImpl, env, gitChangesService }).describe('C:\\work\\repo');
  assertSystemTemp(spawns, ['git', 'git']);
});

test('the CI activity reads (git remote, gh run list) run with the system\'s TEMP', async () => {
  const env = pointedWindowsEnv();
  const spawns = [];
  const execFileImpl = (file, args, options, callback) => {
    spawns.push({ file, env: options?.env });
    callback(null, file === 'git' ? 'https://github.com/example-org/demo.git\n' : '[]', '');
  };
  await createGitHubCiActivityService({ execFileImpl, env, logger: QUIET }).describeRuns(['C:\\work\\repo']);
  assertSystemTemp(spawns, ['git', 'gh']);
});

test('git ls-remote for the cloud branch list runs with the system\'s TEMP and no prompt', async () => {
  const env = pointedWindowsEnv();
  const { spawns, execFileImpl } = recordingExecFile();
  const service = createClaudeCloudRepoService({ isEnabled: () => true, gitBranchLookup: true, execFileImpl, env, logger: QUIET });
  await service.listBranches('example-org/demo');
  assertSystemTemp(spawns, ['git']);
  assert.equal(spawns[0].env.GIT_TERMINAL_PROMPT, '0');
});

test('npm root -g and the node-gyp build run with the system\'s TEMP', async () => {
  const env = pointedWindowsEnv();
  const { spawns, execFileImpl } = recordingExecFile();
  await npmGlobalRoot({ env, platform: 'win32', execFileImpl });
  assertSystemTemp(spawns, ['npm']);

  env.npm_config_node_gyp = 'C:\\tools\\node-gyp\\bin\\node-gyp.js';
  const gyp = resolveNodeGypInvocation({ execPath: 'C:\\node\\node.exe', platform: 'win32', env, existsImpl: () => true });
  assertSystemTemp([{ file: 'node-gyp', env: gyp.env }], ['node-gyp']);
  assert.match(gyp.env.Path, /^C:\\node;/);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: () => {} };
  child.exitCode = null;
  child.kill = () => {};
  return child;
}

test('the self-update\'s npm install -g and its native build (where no binding ships) get the system\'s TEMP from a copy of the env', async () => {
  const spawned = [];
  const prepared = [];
  const built = [];
  const finished = [];
  const service = createUpdateInstallService({
    runningVersion: '0.9.1',
    installMethod: 'npm-global',
    env: pointedWindowsEnvCopy(),
    platform: 'win32',
    // No prebuilt binding for ia32: the build runs.
    arch: 'ia32',
    execPath: 'C:\\absent\\node.exe',
    existsImpl: () => false,
    readSetting: () => '',
    writeSetting: () => {},
    deleteSetting: () => {},
    requestRelayShutdown: () => {},
    setTimeoutImpl: (fn, delay) => { if (delay <= 1000) queueMicrotask(fn); return { unref: () => {} }; },
    clearTimeoutImpl: () => {},
    spawnImpl: (command, args, options) => {
      spawned.push(options.env);
      const child = fakeChild();
      queueMicrotask(() => { child.exitCode = 0; child.emit('close', 0); });
      return child;
    },
    logger: QUIET,
    prepareNativeBuild: async ({ env }) => { prepared.push(env); return { ok: true, saved: null }; },
    buildNativeAddons: async ({ env }) => { built.push(env); return { ok: true, status: 'built' }; },
    finishNativeBuild: async ({ env, build }) => { finished.push(env); return build(); },
  });
  await service.startUpdate({ version: '0.9.2' });
  assert.equal(spawned.length, 1);
  assertChildTemp(spawned[0], 'npm install -g');
  assert.equal(prepared.length, 1);
  assertChildTemp(prepared[0], 'the native build\'s preparation');
  assert.equal(built.length, 1);
  assertChildTemp(built[0], 'the native build');
  assert.equal(finished.length, 1);
  assertChildTemp(finished[0], 'the build\'s reinstall on a failure');
});

test('the cloudflared and ssh tunnels get the system\'s TEMP from a copy of the env', () => {
  const spawns = [];
  const spawnImpl = (command, args, options) => { spawns.push({ file: command, env: options.env }); return fakeChild(); };
  const timers = { setTimeoutImpl: () => ({ unref() {} }), clearTimeoutImpl: () => {} };
  createCloudflaredTunnelManager({
    tunnelConfig: { mode: 'managed', token: 'tok-abc', binary: 'C:\\tools\\cloudflared.exe' },
    env: pointedWindowsEnvCopy(),
    locateBinary: (binary) => binary,
    pathImpl: path.win32,
    platform: 'win32',
    spawnImpl,
    io: { emit() {} },
    ...timers,
    logger: QUIET,
  }).start();
  createSshTunnelManager({
    tunnelConfig: { mode: 'managed', user: 'dev', host: 'relay.example.com', remotePort: 4444, required: false },
    localPort: 3333,
    env: pointedWindowsEnvCopy(),
    platform: 'win32',
    spawnImpl,
    ...timers,
    logger: QUIET,
  }).start();
  assertSystemTemp(spawns, ['C:\\tools\\cloudflared.exe', 'ssh']);
});
