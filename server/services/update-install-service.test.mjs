import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  UPDATE_ATTEMPT_SETTING_KEY,
  UPDATE_OUTCOME_SETTING_KEY,
  createUpdateInstallService,
  reconcileUpdateAttempt,
} from './update-install-service.mjs';
import { finishSelfUpdateBuild } from './native-addon-build-service.mjs';

function settingsStore(initial = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    readSetting: (key) => rows.get(key) || '',
    writeSetting: (key, value) => rows.set(key, String(value)),
    deleteSetting: (key) => rows.delete(key),
  };
}

/** A fake npm process the test scripts: emits output, then exits. */
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: () => {} };
  child.exitCode = null;
  child.pid = 4242;
  child.kill = () => { child.emit('close', null); };
  return child;
}

function createService(store, { exitCode = 0, output = ['added 1 package'], ...overrides } = {}) {
  const spawned = [];
  const shutdowns = [];
  const events = [];
  const service = createUpdateInstallService({
    runningVersion: '0.9.1',
    installMethod: 'npm-global',
    env: {},
    platform: 'linux',
    // better-sqlite3 ships a binary for linux-x64: nothing to build.
    arch: 'x64',
    // No npm beside this Node, so the plain `npm` from PATH is spawned.
    execPath: '/opt/absent/bin/node',
    existsImpl: () => false,
    readSetting: store.readSetting,
    writeSetting: (key, value) => { events.push(`write:${key}`); store.writeSetting(key, value); },
    deleteSetting: store.deleteSetting,
    requestRelayShutdown: (options) => { events.push('shutdown'); shutdowns.push(options); },
    // Short delays (the 250ms log flush) run on the microtask queue; long ones
    // (runToCompletion's 10-min timeout) never fire.
    setTimeoutImpl: (fn, delay) => { if (delay <= 1000) queueMicrotask(fn); return { unref: () => {} }; },
    clearTimeoutImpl: () => {},
    spawnImpl: (command, args) => {
      spawned.push([command, ...args]);
      const child = fakeChild();
      queueMicrotask(() => {
        for (const chunk of output) child.stdout.emit('data', Buffer.from(chunk));
        child.exitCode = exitCode;
        child.emit('close', exitCode);
      });
      return child;
    },
    logger: { warn: () => {} },
    // Where no binding ships: the build can run, and no binding is saved (the
    // tests of the fallback below set their own).
    prepareNativeBuild: async () => { events.push('prepare'); return { ok: true, saved: null }; },
    ...overrides,
  });
  return { service, spawned, shutdowns, events };
}

test('where no SQLite binary ships, the binding is built after npm and before the restart', async () => {
  const store = settingsStore();
  const builds = [];
  const { service, shutdowns, events } = createService(store, {
    platform: 'android',
    arch: 'arm64',
    packageRoot: '/data/prefix/lib/node_modules/@oar-sh/oar',
    buildNativeAddons: async (options) => {
      events.push('build');
      builds.push(options);
      options.onOutput('gyp info ok\n');
      options.logger.log('[oar] The SQLite binding is built.');
      return { ok: true, status: 'built' };
    },
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, true);
  assert.equal(builds.length, 1);
  assert.equal(builds[0].packageRoot, '/data/prefix/lib/node_modules/@oar-sh/oar');
  assert.equal(builds[0].platform, 'android');
  assert.deepEqual(events, ['prepare', 'build', `write:${UPDATE_ATTEMPT_SETTING_KEY}`, 'shutdown']);
  assert.equal(shutdowns.length, 1);
  assert.match(service.getSnapshot().log, /gyp info ok\n\[oar\] The SQLite binding is built\.\n$/);
});

test('a binding that does not build ends the update in an error and keeps the relay running', async () => {
  const store = settingsStore();
  const { service, shutdowns } = createService(store, {
    platform: 'android',
    arch: 'arm64',
    buildNativeAddons: async () => ({ ok: false, status: 'failed', error: 'node-gyp exited with code 1' }),
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.equal(result.error, '@oar-sh/oar@0.9.2 is installed, but its SQLite binding did not build (node-gyp exited with code 1). Run oar build-native, then restart the relay.');
  assert.equal(service.getSnapshot().state, 'error');
  assert.equal(shutdowns.length, 0);
  assert.equal(store.rows.has(UPDATE_ATTEMPT_SETTING_KEY), false);
});

test('a build that fails with a hint (no node-gyp) puts the hint in the error the UI shows', async () => {
  const { service } = createService(settingsStore(), {
    platform: 'android',
    arch: 'arm64',
    buildNativeAddons: async () => ({
      ok: false,
      status: 'failed',
      error: 'node-gyp was not found',
      hint: 'Install node-gyp: npm install -g --ignore-scripts node-gyp, then run oar build-native again.',
    }),
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.equal(result.error, '@oar-sh/oar@0.9.2 is installed, but its SQLite binding did not build (node-gyp was not found). Install node-gyp: npm install -g --ignore-scripts node-gyp, then run oar build-native again. Then restart the relay.');
  assert.equal(service.getSnapshot().error, result.error);
});

test('where the binding cannot be built (no node-gyp), the update is refused before npm installs anything', async () => {
  const store = settingsStore();
  const prepared = [];
  const { service, spawned, shutdowns } = createService(store, {
    platform: 'android',
    arch: 'arm64',
    packageRoot: '/data/prefix/lib/node_modules/@oar-sh/oar',
    prepareNativeBuild: async (options) => {
      prepared.push(options);
      return { ok: false, error: 'node-gyp was not found', reason: 'its SQLite binding could not be built here (node-gyp was not found)', hint: 'Install node-gyp: npm install -g --ignore-scripts node-gyp, then update again.' };
    },
    buildNativeAddons: async () => assert.fail('no build'),
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.equal(result.error, '@oar-sh/oar@0.9.2 was not installed: its SQLite binding could not be built here (node-gyp was not found). Install node-gyp: npm install -g --ignore-scripts node-gyp, then update again. @oar-sh/oar@0.9.1 keeps running, unchanged.');
  assert.deepEqual(spawned, [], 'npm never ran');
  assert.equal(prepared[0].packageRoot, '/data/prefix/lib/node_modules/@oar-sh/oar');
  assert.equal(prepared[0].platform, 'android');
  const snapshot = service.getSnapshot();
  assert.equal(snapshot.state, 'error');
  assert.equal(snapshot.error, result.error);
  assert.match(snapshot.log, /\[oar\] Not installing 0\.9\.2: its SQLite binding could not be built here \(node-gyp was not found\)\./);
  assert.equal(shutdowns.length, 0);
  assert.equal(store.rows.has(UPDATE_ATTEMPT_SETTING_KEY), false);
});

// The fallback after a failed build, with the real finishSelfUpdateBuild and
// a fake restore (its folder work has its own tests).
function fallback({ restores }) {
  const discarded = [];
  return {
    discarded,
    finishNativeBuild: (options) => finishSelfUpdateBuild({
      ...options,
      restoreImpl: async () => restores.shift(),
      discardImpl: (saved) => discarded.push(saved),
    }),
  };
}

test('fallback: a failed build on the same better-sqlite3 keeps the running binding; the update goes on to the restart', async () => {
  const store = settingsStore();
  const saved = { version: '13.0.0', file: '/tmp/b/better_sqlite3.node', holder: '/tmp/b' };
  const { finishNativeBuild, discarded } = fallback({ restores: [{ ok: true, version: '13.0.0' }] });
  const { service, spawned, shutdowns } = createService(store, {
    platform: 'android',
    arch: 'arm64',
    prepareNativeBuild: async () => ({ ok: true, saved }),
    buildNativeAddons: async () => ({ ok: false, status: 'failed', error: 'node-gyp exited with code 1' }),
    finishNativeBuild,
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, true);
  assert.equal(spawned.length, 1, 'one npm install, no reinstall');
  assert.equal(shutdowns.length, 1);
  assert.equal(JSON.parse(store.rows.get(UPDATE_ATTEMPT_SETTING_KEY)).attemptedVersion, '0.9.2');
  assert.match(service.getSnapshot().log, /same better-sqlite3 \(13\.0\.0\): it keeps the SQLite binding this relay runs on/);
  assert.deepEqual(discarded, [saved]);
});

test('fallback: a failed build on a new better-sqlite3 installs the running version again and restarts nothing', async () => {
  const store = settingsStore();
  const saved = { version: '13.0.0', file: '/tmp/b/better_sqlite3.node', holder: '/tmp/b' };
  const { finishNativeBuild, discarded } = fallback({ restores: [
    { ok: false, reason: 'it comes with better-sqlite3 13.1.0, not 13.0.0' },
    { ok: true, version: '13.0.0' },
  ] });
  const { service, spawned, shutdowns } = createService(store, {
    platform: 'android',
    arch: 'arm64',
    prepareNativeBuild: async () => ({ ok: true, saved }),
    buildNativeAddons: async () => ({
      ok: false,
      status: 'failed',
      error: 'make: not found',
      hint: 'Install the build tools first: pkg install python clang make, then run oar build-native again.',
    }),
    finishNativeBuild,
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.deepEqual(spawned.map((args) => args.at(-1)), ['@oar-sh/oar@0.9.2', '@oar-sh/oar@0.9.1']);
  assert.ok(spawned.every((args) => args.includes('--ignore-scripts')), 'the reinstall runs no script either');
  assert.equal(result.error, '@oar-sh/oar@0.9.2 was not kept: its SQLite binding did not build (make: not found), so @oar-sh/oar@0.9.1 is installed again and keeps running. Install the build tools first: pkg install python clang make, then update again.');
  assert.equal(service.getSnapshot().state, 'error');
  assert.equal(shutdowns.length, 0);
  assert.equal(store.rows.has(UPDATE_ATTEMPT_SETTING_KEY), false);
  assert.match(service.getSnapshot().log, /Installing 0\.9\.1 again \.\.\.[\s\S]*0\.9\.1 is installed again, with the SQLite binding it runs on\./);
  assert.deepEqual(discarded, [saved]);
});

test('fallback: when the reinstall fails too, the error says so and still names oar build-native', async () => {
  const saved = { version: '13.0.0', file: '/tmp/b/better_sqlite3.node', holder: '/tmp/b' };
  const { finishNativeBuild } = fallback({ restores: [{ ok: false, reason: 'other version' }] });
  let installs = 0;
  const { service } = createService(settingsStore(), {
    platform: 'android',
    arch: 'arm64',
    prepareNativeBuild: async () => ({ ok: true, saved }),
    buildNativeAddons: async () => ({ ok: false, status: 'failed', error: 'node-gyp exited with code 1' }),
    finishNativeBuild,
    // The update installs; the reinstall of 0.9.1 fails (registry gone).
    spawnImpl: () => {
      installs += 1;
      const code = installs === 1 ? 0 : 1;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => { child.exitCode = code; child.emit('close', code); });
      return child;
    },
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.equal(installs, 2);
  assert.equal(result.error, '@oar-sh/oar@0.9.2 is installed, but its SQLite binding did not build (node-gyp exited with code 1). Installing @oar-sh/oar@0.9.1 again failed too (npm exited with code 1). Run oar build-native, then restart the relay.');
});

test('fallback: reinstalled, but its binding could not be put back: the error names the running version', async () => {
  const saved = { version: '13.0.0', file: '/tmp/b/better_sqlite3.node', holder: '/tmp/b' };
  const { finishNativeBuild } = fallback({ restores: [
    { ok: false, reason: 'it comes with better-sqlite3 13.1.0, not 13.0.0' },
    { ok: false, reason: 'the saved binding does not load: invalid ELF header' },
  ] });
  const { service, spawned, shutdowns } = createService(settingsStore(), {
    platform: 'android',
    arch: 'arm64',
    prepareNativeBuild: async () => ({ ok: true, saved }),
    buildNativeAddons: async () => ({ ok: false, status: 'failed', error: 'node-gyp exited with code 1' }),
    finishNativeBuild,
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.deepEqual(spawned.map((args) => args.at(-1)), ['@oar-sh/oar@0.9.2', '@oar-sh/oar@0.9.1']);
  assert.equal(result.error, '@oar-sh/oar@0.9.2 was not kept: its SQLite binding did not build (node-gyp exited with code 1). @oar-sh/oar@0.9.1 is installed again, but its SQLite binding could not be put back (the saved binding does not load: invalid ELF header). This relay keeps running on the binding it has loaded. Run oar build-native, then restart the relay.');
  assert.doesNotMatch(result.error, /0\.9\.2 is installed/);
  assert.equal(shutdowns.length, 0);
});

test('a binding that could not be copied aside refuses the update in its own words, before npm', async () => {
  const { service, spawned } = createService(settingsStore(), {
    platform: 'android',
    arch: 'arm64',
    prepareNativeBuild: async () => ({
      ok: false,
      error: 'ENOSPC: no space left on device, mkdtemp \'/tmp/oar-sqlite-binding-XXXXXX\'',
      reason: 'the SQLite binding this relay runs on could not be copied aside (ENOSPC: no space left on device, mkdtemp \'/tmp/oar-sqlite-binding-XXXXXX\')',
      hint: 'Make room in the temporary folder (or point TMPDIR at one with room), then update again.',
    }),
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.deepEqual(spawned, []);
  assert.equal(result.error, '@oar-sh/oar@0.9.2 was not installed: the SQLite binding this relay runs on could not be copied aside (ENOSPC: no space left on device, mkdtemp \'/tmp/oar-sqlite-binding-XXXXXX\'). Make room in the temporary folder (or point TMPDIR at one with room), then update again. @oar-sh/oar@0.9.1 keeps running, unchanged.');
  assert.doesNotMatch(result.error, /could not be built/);
});

test('an npm failure after the binding was saved discards the copy', async () => {
  const saved = { version: '13.0.0', file: '/tmp/b/better_sqlite3.node', holder: '/tmp/b' };
  const discarded = [];
  const { service } = createService(settingsStore(), {
    exitCode: 1,
    platform: 'android',
    arch: 'arm64',
    prepareNativeBuild: async () => ({ ok: true, saved }),
    discardNativeBuild: (copy) => discarded.push(copy),
    buildNativeAddons: async () => assert.fail('no build after a failed install'),
  });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.deepEqual(discarded, [saved]);
});

test('a successful update persists the attempt before requesting the restart', async () => {
  const store = settingsStore();
  const { service, spawned, shutdowns, events } = createService(store);
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, true);
  assert.deepEqual(spawned, [['npm', 'install', '-g', '--ignore-scripts', '@oar-sh/oar@0.9.2']]);
  assert.equal(shutdowns.length, 1);
  assert.equal(shutdowns[0].restart, true);

  const attempt = JSON.parse(store.rows.get(UPDATE_ATTEMPT_SETTING_KEY));
  assert.equal(attempt.attemptedVersion, '0.9.2');
  assert.equal(attempt.fromVersion, '0.9.1');
  assert.match(attempt.logTail, /added 1 package/);

  const attemptWriteIndex = events.indexOf(`write:${UPDATE_ATTEMPT_SETTING_KEY}`);
  const shutdownIndex = events.indexOf('shutdown');
  assert.ok(attemptWriteIndex >= 0 && attemptWriteIndex < shutdownIndex, 'attempt row lands before the restart request');

  const snapshot = service.getSnapshot();
  assert.equal(snapshot.state, 'success');
  assert.ok(snapshot.logSeq > 0);
  assert.match(snapshot.log, /added 1 package/);
});

test('an npm failure keeps the log, writes no attempt, requests no restart', async () => {
  const store = settingsStore();
  const { service, shutdowns } = createService(store, { exitCode: 1, output: ['npm ERR! EACCES'] });
  const result = await service.startUpdate({ version: '0.9.2' });
  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 500);
  assert.equal(shutdowns.length, 0);
  assert.equal(store.rows.has(UPDATE_ATTEMPT_SETTING_KEY), false);
  const snapshot = service.getSnapshot();
  assert.equal(snapshot.state, 'error');
  assert.match(snapshot.log, /EACCES/);
});

test('git checkouts, bad versions, and disabled spawns are refused up front', async () => {
  const store = settingsStore();
  const { service: checkoutService, spawned } = createService(store, { installMethod: 'git-checkout' });
  const checkout = await checkoutService.startUpdate({ version: '0.9.2' });
  assert.equal(checkout.statusCode, 400);
  assert.match(checkout.error, /git checkout/);
  assert.deepEqual(spawned, []);

  const { service: badVersionService } = createService(store);
  const bad = await badVersionService.startUpdate({ version: '0.9.2; rm -rf /' });
  assert.equal(bad.statusCode, 400);

  const { service: disabledService } = createService(store, { env: { COPILOT_WEB_RELAY_DISABLE_CLI_SPAWN: '1' } });
  const disabled = await disabledService.startUpdate({ version: '0.9.2' });
  assert.equal(disabled.statusCode, 503);
});

test('a second start while running is a 409 single-flight rejection', async () => {
  const store = settingsStore();
  let releaseChild = null;
  const { service } = createService(store, {
    spawnImpl: () => {
      const child = fakeChild();
      releaseChild = () => { child.exitCode = 0; child.emit('close', 0); };
      return child;
    },
  });
  const first = service.startUpdate({ version: '0.9.2' });
  await new Promise((resolve) => setImmediate(resolve));
  const second = await service.startUpdate({ version: '0.9.3' });
  assert.equal(second.statusCode, 409);
  releaseChild();
  await first;
});

test('win32 runs this Node with its npm-cli.js, no shell; without it npm.cmd by full path, quoted, through a shell', async () => {
  const nodeDir = 'C:\\Program Files\\nodejs';
  const cli = `${nodeDir}\\node_modules\\npm\\bin\\npm-cli.js`;
  const run = async (present) => {
    const commands = [];
    const { service } = createService(settingsStore(), {
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32' },
      execPath: `${nodeDir}\\node.exe`,
      existsImpl: (candidate) => present.includes(candidate),
      spawnImpl: (command, args, options) => {
        commands.push({ command, args, shell: options.shell === true });
        const child = fakeChild();
        queueMicrotask(() => { child.exitCode = 0; child.emit('close', 0); });
        return child;
      },
    });
    await service.startUpdate({ version: '0.9.2' });
    return commands;
  };
  assert.deepEqual(await run([cli, `${nodeDir}\\npm.cmd`]), [{
    command: `${nodeDir}\\node.exe`, args: [cli, 'install', '-g', '--ignore-scripts', '@oar-sh/oar@0.9.2'], shell: false,
  }]);
  assert.deepEqual(await run([`${nodeDir}\\npm.cmd`]), [{
    command: `"${nodeDir}\\npm.cmd" "install" "-g" "--ignore-scripts" "@oar-sh/oar@0.9.2"`, args: [], shell: true,
  }]);
});

test('the update runs the npm beside this Node, into the prefix the package sits in', async () => {
  const store = settingsStore();
  const calls = [];
  const { service } = createService(store, {
    env: { PATH: '/usr/bin:/bin' },
    execPath: '/home/dev/.oar/runtime/node/bin/node',
    existsImpl: (candidate) => candidate === '/home/dev/.oar/runtime/node/bin/npm',
    packageRoot: '/home/dev/.oar/npm/lib/node_modules/@oar-sh/oar',
    spawnImpl: (command, args, options) => {
      calls.push({ command, args, path: options.env.PATH });
      const child = fakeChild();
      queueMicrotask(() => { child.exitCode = 0; child.emit('close', 0); });
      return child;
    },
  });
  await service.startUpdate({ version: '0.9.2' });
  assert.deepEqual(calls, [{
    command: '/home/dev/.oar/runtime/node/bin/npm',
    args: ['install', '-g', '--ignore-scripts', '--prefix', '/home/dev/.oar/npm', '@oar-sh/oar@0.9.2'],
    path: '/home/dev/.oar/runtime/node/bin:/usr/bin:/bin',
  }]);
});

test('reconcile: matching version becomes a success outcome and clears the attempt', () => {
  const store = settingsStore({
    [UPDATE_ATTEMPT_SETTING_KEY]: JSON.stringify({
      attemptedVersion: '0.9.2', fromVersion: '0.9.1', startedAt: '2026-09-05T11:59:00Z', logTail: 'ok',
    }),
  });
  const outcome = reconcileUpdateAttempt({
    ...store, runningVersion: '0.9.2', nowMs: Date.parse('2026-09-05T12:00:00Z'),
  });
  assert.equal(outcome.status, 'success');
  assert.equal(store.rows.has(UPDATE_ATTEMPT_SETTING_KEY), false);
  assert.equal(JSON.parse(store.rows.get(UPDATE_OUTCOME_SETTING_KEY)).status, 'success');
});

test('reconcile: an unchanged version becomes a failure carrying the npm log tail', () => {
  const store = settingsStore({
    [UPDATE_ATTEMPT_SETTING_KEY]: JSON.stringify({
      attemptedVersion: '0.9.2', fromVersion: '0.9.1', startedAt: '2026-09-05T11:59:00Z', logTail: 'npm output here',
    }),
  });
  const outcome = reconcileUpdateAttempt({
    ...store, runningVersion: '0.9.1', nowMs: Date.parse('2026-09-05T12:00:00Z'),
  });
  assert.equal(outcome.status, 'failure');
  assert.equal(outcome.logTail, 'npm output here');
  assert.equal(store.rows.has(UPDATE_ATTEMPT_SETTING_KEY), false, 'the attempt settles exactly once');
});

test('reconcile: stale or absent attempts settle quietly with no outcome', () => {
  const empty = settingsStore();
  assert.equal(reconcileUpdateAttempt({ ...empty, runningVersion: '0.9.1' }), null);

  // The default window is a week: queue-idle restarts can defer for hours, so
  // only genuinely ancient leftovers drop without an outcome.
  const stale = settingsStore({
    [UPDATE_ATTEMPT_SETTING_KEY]: JSON.stringify({
      attemptedVersion: '0.9.2', fromVersion: '0.9.1', startedAt: '2026-08-01T00:00:00Z', logTail: 'old',
    }),
  });
  const outcome = reconcileUpdateAttempt({
    ...stale, runningVersion: '0.9.1', nowMs: Date.parse('2026-09-05T12:00:00Z'),
  });
  assert.equal(outcome, null);
  assert.equal(stale.rows.has(UPDATE_ATTEMPT_SETTING_KEY), false);
  assert.equal(stale.rows.has(UPDATE_OUTCOME_SETTING_KEY), false);
});

test('reconcile: a v-prefixed manifest version still matches the installed package.json', () => {
  const store = settingsStore({
    [UPDATE_ATTEMPT_SETTING_KEY]: JSON.stringify({
      attemptedVersion: 'v0.9.2', fromVersion: '0.9.1', startedAt: '2026-09-05T11:59:00Z', logTail: 'ok',
    }),
  });
  const outcome = reconcileUpdateAttempt({
    ...store, runningVersion: '0.9.2', nowMs: Date.parse('2026-09-05T12:00:00Z'),
  });
  assert.equal(outcome.status, 'success', 'triple-equality, not string-equality');
});

test('clearOutcome removes a persisted outcome', () => {
  const store = settingsStore({ [UPDATE_OUTCOME_SETTING_KEY]: JSON.stringify({ status: 'failure' }) });
  const { service } = createService(store);
  assert.equal(service.getSnapshot().lastOutcome.status, 'failure');
  service.clearOutcome();
  assert.equal(service.getSnapshot().lastOutcome, null);
});

test('the log says, before npm installs, whether the next start backs up the database', async () => {
  const store = settingsStore();
  const line = '[backup] The next start backs up the database (351.0 MB) to /home/dev/.oar/backups before the new version\'s migrations.';
  const { service } = createService(store, { output: ['added 1 package'], describeNextBackup: () => line });
  await service.startUpdate({ version: '0.9.2' });
  const { log } = service.getSnapshot();
  assert.ok(log.indexOf(line) >= 0 && log.indexOf(line) < log.indexOf('added 1 package'), 'the line comes first');
  const attempt = JSON.parse(store.rows.get(UPDATE_ATTEMPT_SETTING_KEY));
  assert.match(attempt.logTail, /The next start backs up the database/);

  const broken = createService(settingsStore(), { describeNextBackup: () => { throw new Error('statfs failed'); } });
  assert.equal((await broken.service.startUpdate({ version: '0.9.2' })).ok, true, 'never stops the update');
  assert.match(broken.service.getSnapshot().log, /could not be told \(statfs failed\)/);
});
