// `oar start` and `oar setup --start` bring the relay of a global install up
// without a Copilot session tied to it. Runs the real ensureRelayRunning with
// fake spawn, systemctl and fetch; every writable path points into a temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import net from 'node:net';
import { spawn } from 'node:child_process';

import { ensureRelayRunning, findFreePort, isPortFree, probeRelayPort } from '../bin/oar.js';
import { cliAgentToken } from './services/oar-cli-helpers.mjs';
import { useTestSdkStore } from '../tests/helpers/test-sdk-store.mjs';

function makeLayout(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-relay-start-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { checkout: false, root, configDir: root, dataDir: path.join(root, 'data') };
}

// The relay's own answer to its status call.
const relayStatus = () => ({ ok: true, json: async () => ({ cliOnline: false, pendingCount: 0 }) });

// No systemd user manager answers, whatever the host running the test has.
const noSystemd = () => ({ status: 1 });

test('findFreePort takes the first port nothing holds', async () => {
  const taken = new Set([3333, 3334]);
  assert.equal(await findFreePort(3333, { isPortFreeImpl: async (port) => !taken.has(port) }), 3335);
  assert.equal(await findFreePort(4000, { isPortFreeImpl: async () => true }), 4000);
  // Nothing free in the window: the start port, so the relay reports the clash itself.
  assert.equal(await findFreePort(3333, { attempts: 3, isPortFreeImpl: async () => false }), 3333);
});

test('a relay that already answers is left alone', async (t) => {
  const layout = makeLayout(t);
  const spawned = [];
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'),
    layout,
    configPath: path.join(layout.root, 'config.json'),
    config: { port: 4011, authToken: 'tok' },
    env: {},
    spawnImpl: (...args) => { spawned.push(args); },
    spawnSyncImpl: noSystemd,
    fetchImpl: async () => relayStatus(),
    logger: { log() {}, error() {} },
  });
  assert.equal(result.ok, true);
  assert.equal(result.how, 'already');
  assert.deepEqual(spawned, []);
});

test('the port probe tells this relay from another program and from nothing', async () => {
  const probe = (fetchImpl) => probeRelayPort({ statusUrl: 'http://localhost:4020/api/status', token: 'tok', fetchImpl });
  assert.equal(await probe(async () => relayStatus()), 'oar');
  // Another program: any answer without the relay's status shape, a refused
  // token, or a port that is held but silent.
  assert.equal(await probe(async () => ({ ok: true, json: async () => ({ hello: 'world' }) })), 'taken');
  assert.equal(await probe(async () => ({ ok: true, json: async () => { throw new Error('not json'); } })), 'taken');
  assert.equal(await probe(async () => ({ ok: false, status: 401 })), 'taken');
  assert.equal(await probe(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }), 'taken');
  assert.equal(await probe(async () => { throw new Error('connection refused'); }), 'none');
});

test('another program on the port stops the start with a message naming the port', async (t) => {
  const layout = makeLayout(t);
  const spawned = [];
  const errors = [];
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'),
    layout,
    configPath: path.join(layout.root, 'config.json'),
    config: { port: 4014, authToken: 'tok' },
    env: {},
    spawnImpl: (...args) => { spawned.push(args); },
    spawnSyncImpl: noSystemd,
    fetchImpl: async () => ({ ok: false, status: 401 }),
    logger: { log() {}, error: (line) => errors.push(line) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.how, 'port-taken');
  assert.deepEqual(spawned, []);
  assert.match(errors.join('\n'), /Port 4014 is in use/);
  assert.match(errors.join('\n'), /oar setup --port/);
});

test('a leftover lock with a live process id is removed and the relay is started', async (t) => {
  const layout = makeLayout(t);
  fs.mkdirSync(layout.dataDir, { recursive: true });
  const lockPath = path.join(layout.dataDir, 'relay-server.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 4242, startedAt: '2031-01-01T00:00:00.000Z' }));
  const spawned = [];
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'),
    layout,
    configPath: path.join(layout.root, 'config.json'),
    config: { port: 4015, authToken: 'tok' },
    env: {},
    spawnImpl: (command, args) => {
      spawned.push(args);
      return { exitCode: null, unref() {} };
    },
    spawnSyncImpl: noSystemd,
    fetchImpl: async () => {
      if (!spawned.length) throw new Error('connection refused');
      return relayStatus();
    },
    // The process id of the lock now belongs to some other program.
    isProcessAliveImpl: (pid) => pid === 4242,
    lockGraceMs: 20,
    logger: { log() {}, error() {} },
  });
  assert.equal(result.ok, true);
  assert.equal(result.how, 'detached');
  assert.equal(spawned.length, 1);
  assert.equal(fs.existsSync(lockPath), false, 'the leftover lock is gone before the server starts');
});

// Pinned as it is: a lock without the format comes only from a relay of
// 0.9.13 or older. With its pid alive and nothing on this install's port, a
// start removes it and starts the server; with a relay answering there, it
// stays. Which CLI may get this far is the version check's matter, not this.
test('a lock as 0.9.1 wrote it, its pid alive, is removed by a start only when nothing answers on the port', async (t) => {
  for (const answers of [false, true]) {
    const layout = makeLayout(t);
    fs.mkdirSync(layout.dataDir, { recursive: true });
    const lockPath = path.join(layout.dataDir, 'relay-server.lock');
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: 4242, tokenHash: 'a'.repeat(64), startedAt: '2031-01-01T00:00:00.000Z' }, null, 2)}\n`);
    const spawned = [];
    const logged = [];
    const result = await ensureRelayRunning({
      packageRoot: path.join(layout.root, 'pkg'),
      layout,
      configPath: path.join(layout.root, 'config.json'),
      config: { port: 4016, authToken: 'tok' },
      env: {},
      spawnImpl: (command, args) => {
        spawned.push(args);
        return { exitCode: null, unref() {} };
      },
      spawnSyncImpl: noSystemd,
      fetchImpl: async () => {
        if (!answers && !spawned.length) throw new Error('connection refused');
        return relayStatus();
      },
      // Alive as an elevated relay looks to a user shell (kill(0): EPERM).
      isProcessAliveImpl: (pid) => pid === 4242,
      lockGraceMs: 20,
      logger: { log: (line) => logged.push(line), error() {} },
    });
    assert.equal(result.ok, true);
    if (answers) {
      assert.equal(result.how, 'already');
      assert.equal(spawned.length, 0);
      assert.equal(fs.existsSync(lockPath), true, 'a relay answers: its lock stays');
    } else {
      assert.equal(result.how, 'detached');
      assert.equal(spawned.length, 1);
      assert.equal(fs.existsSync(lockPath), false, 'nothing answers: removed before the server starts');
      assert.equal(logged.filter((line) => line.includes('Removing a leftover relay lock')).length, 1);
    }
  }
});

test('a relay that is still starting behind its lock is waited for, not started twice', async (t) => {
  const layout = makeLayout(t);
  fs.mkdirSync(layout.dataDir, { recursive: true });
  const lockPath = path.join(layout.dataDir, 'relay-server.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 4343, startedAt: '2031-01-01T00:00:00.000Z' }));
  const spawned = [];
  let probes = 0;
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'),
    layout,
    configPath: path.join(layout.root, 'config.json'),
    config: { port: 4016, authToken: 'tok' },
    env: {},
    spawnImpl: (...args) => { spawned.push(args); },
    spawnSyncImpl: noSystemd,
    fetchImpl: async () => {
      probes += 1;
      if (probes < 2) throw new Error('connection refused');
      return relayStatus();
    },
    isProcessAliveImpl: (pid) => pid === 4343,
    logger: { log() {}, error() {} },
  });
  assert.equal(result.how, 'already');
  assert.deepEqual(spawned, []);
  assert.equal(fs.existsSync(lockPath), true);
});

// ─── A relay bringing over its earlier database does not answer for minutes ──

// A lock as this version writes it, by a live relay that does not answer.
function heldLock(layout, pid) {
  fs.mkdirSync(layout.dataDir, { recursive: true });
  const lockPath = path.join(layout.dataDir, 'relay-server.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ format: 2, pid, tokenHash: 'x', startedAt: '2031-01-01T00:00:00.000Z', holder: null }));
  return lockPath;
}
const bringingOver = (layout, pid) => fs.writeFileSync(path.join(layout.dataDir, 'earlier-database-progress.json'), JSON.stringify({
  pid, from: path.join(layout.root, 'pkg', 'server', 'data', 'copilot.db'), bytes: 630 * 1048576, step: 'copy',
}));
const silentRelay = (spawned, onSpawn = () => {}) => ({
  spawnImpl: (command, args) => { spawned.push(args); onSpawn(); return { exitCode: null, unref() {} }; },
  spawnSyncImpl: noSystemd,
  fetchImpl: async () => { throw new Error('connection refused'); },
  lockGraceMs: 20,
  readyWaitMs: 200,
});

test('a second start while the relay brings over its database leaves its lock, starts nothing, and says so', async (t) => {
  const layout = makeLayout(t);
  const lockPath = heldLock(layout, 4545);
  bringingOver(layout, 4545);
  const before = fs.readFileSync(lockPath, 'utf8');
  const spawned = [];
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'), layout, configPath: path.join(layout.root, 'config.json'),
    config: { port: 4017, authToken: 'tok' }, env: {}, ...silentRelay(spawned),
    isProcessAliveImpl: (pid) => pid === 4545,
    logger: { log() {}, error() {} },
  });
  assert.equal(result.how, 'bringing-over');
  assert.equal(result.takeover.pid, 4545);
  assert.deepEqual(spawned, []);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), before, 'its lock is left as it is');
});

test('a lock this version wrote is never removed by a start: the server tells a stale one itself', async (t) => {
  const layout = makeLayout(t);
  const lockPath = heldLock(layout, 4646);
  const spawned = [];
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'), layout, configPath: path.join(layout.root, 'config.json'),
    config: { port: 4018, authToken: 'tok' }, env: {}, ...silentRelay(spawned),
    isProcessAliveImpl: (pid) => pid === 4646,
    logger: { log() {}, error() {} },
  });
  assert.equal(spawned.length, 1, 'the server is started, and refuses or recovers the lock');
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(lockPath), true);
});

test('a relay this start launched that is bringing over its database is said to be running, not to have failed', async (t) => {
  const layout = makeLayout(t);
  const spawned = [];
  // The relay takes its lock, then the takeover begins: no answer for minutes.
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'), layout, configPath: path.join(layout.root, 'config.json'),
    config: { port: 4019, authToken: 'tok' }, env: {},
    ...silentRelay(spawned, () => { heldLock(layout, 4747); bringingOver(layout, 4747); }),
    isProcessAliveImpl: (pid) => pid === 4747,
    logger: { log() {}, error() {} },
  });
  assert.equal(spawned.length, 1);
  assert.equal(result.how, 'bringing-over');
  assert.equal(result.takeover.pid, 4747);
});

test('a progress file whose pid now belongs to another process is no take-over: the server is started', async (t) => {
  useTestSdkStore(t);
  const layout = makeLayout(t);
  // A crash in the middle left lock and progress file; the pid went to an
  // unrelated program that runs on.
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => other.kill());
  await new Promise((resolve) => other.once('spawn', resolve));
  fs.mkdirSync(layout.dataDir, { recursive: true });
  const lockPath = path.join(layout.dataDir, 'relay-server.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ format: 2, pid: other.pid, tokenHash: 'x', holder: { start: 'ticks:1' } }));
  bringingOver(layout, other.pid);
  const spawned = [];
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'), layout, configPath: path.join(layout.root, 'config.json'),
    config: { port: 4021, authToken: 'tok' }, env: {}, ...silentRelay(spawned),
    logger: { log() {}, error() {} },
  });
  assert.equal(result.how, 'detached');
  assert.equal(spawned.length, 1, 'the server recovers the stale lock itself');
});

test('a progress file is a take-over only with its pid alive and the lock\'s', async (t) => {
  // The relay this start launched: its pid is gone.
  const gone = makeLayout(t);
  const spawnedGone = [];
  const ended = await ensureRelayRunning({
    packageRoot: path.join(gone.root, 'pkg'), layout: gone, configPath: path.join(gone.root, 'config.json'),
    config: { port: 4022, authToken: 'tok' }, env: {},
    ...silentRelay(spawnedGone, () => { heldLock(gone, 4848); bringingOver(gone, 4848); }),
    isProcessAliveImpl: () => false,
    logger: { log() {}, error() {} },
  });
  assert.equal(ended.how, 'detached');
  // Another pid than the lock's.
  const mismatch = makeLayout(t);
  heldLock(mismatch, 4545);
  bringingOver(mismatch, 1111);
  const spawnedMismatch = [];
  const other = await ensureRelayRunning({
    packageRoot: path.join(mismatch.root, 'pkg'), layout: mismatch, configPath: path.join(mismatch.root, 'config.json'),
    config: { port: 4023, authToken: 'tok' }, env: {}, ...silentRelay(spawnedMismatch),
    isProcessAliveImpl: (pid) => pid === 4545 || pid === 1111,
    logger: { log() {}, error() {} },
  });
  assert.equal(other.how, 'detached');
  assert.equal(spawnedMismatch.length, 1);
});

test('a relay that stopped on purpose (exit 78, e.g. an unreadable relay-secrets.json) is reported as that, not retried', async (t) => {
  const layout = makeLayout(t);
  const spawned = [];
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'), layout, configPath: path.join(layout.root, 'config.json'),
    config: { port: 4026, authToken: 'tok' }, env: {},
    ...silentRelay(spawned),
    spawnImpl: (command, args) => { spawned.push(args); return { exitCode: 78, unref() {} }; },
    logger: { log() {}, error() {} },
  });
  assert.equal(result.ok, false);
  assert.equal(result.stoppedOnPurpose, true);
  assert.equal(spawned.length, 1, 'started once');
});

test('a relay that did not come up beside a live lock says how to clear it', async (t) => {
  const layout = makeLayout(t);
  const lockPath = heldLock(layout, 4646);
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'), layout, configPath: path.join(layout.root, 'config.json'),
    config: { port: 4024, authToken: 'tok' }, env: {}, ...silentRelay([]),
    isProcessAliveImpl: (pid) => pid === 4646,
    logger: { log() {}, error() {} },
  });
  assert.deepEqual(result.lock, { pid: 4646, path: lockPath, startedAt: '2031-01-01T00:00:00.000Z', known: false });
});

test('a relay this user may not signal (EPERM) counts as alive: its take-over is seen, nothing is started', async (t) => {
  const layout = makeLayout(t);
  const lockPath = heldLock(layout, 4545);
  bringingOver(layout, 4545);
  const realKill = process.kill;
  process.kill = (pid, signal) => {
    if (pid === 4545) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    return realKill.call(process, pid, signal);
  };
  const spawned = [];
  let result;
  try {
    // No isProcessAliveImpl: the CLI's own liveness check.
    result = await ensureRelayRunning({
      packageRoot: path.join(layout.root, 'pkg'), layout, configPath: path.join(layout.root, 'config.json'),
      config: { port: 4025, authToken: 'tok' }, env: {}, ...silentRelay(spawned),
      logger: { log() {}, error() {} },
    });
  } finally {
    process.kill = realKill;
  }
  assert.equal(result.how, 'bringing-over');
  assert.deepEqual(spawned, []);
  assert.equal(fs.existsSync(lockPath), true);
});

test('a port something listens on is not free, on either loopback address', async (t) => {
  for (const host of ['127.0.0.1', '::1']) {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.on('end', () => socket.end());
    });
    const listening = await new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(0, host, () => resolve(true));
    });
    // A machine without that address family has nothing to check here.
    if (!listening) continue;
    t.after(() => server.close());
    assert.equal(await isPortFree(server.address().port), false, `${host} listener`);
  }
});

test('without a service the server is started detached on the config of the install', async (t) => {
  const layout = makeLayout(t);
  const packageRoot = path.join(layout.root, 'pkg');
  const configPath = path.join(layout.root, 'config.json');
  const spawned = [];
  const probes = [];
  const result = await ensureRelayRunning({
    packageRoot,
    layout,
    configPath,
    config: { port: 4012 },
    cwd: '/home/dev',
    env: { PATH: '/usr/bin' },
    nodeBin: '/opt/node/bin/node',
    spawnImpl: (command, args, options) => {
      spawned.push({ command, args, options });
      // A first start makes the secrets file the CLI's token comes from.
      fs.mkdirSync(layout.dataDir, { recursive: true });
      fs.writeFileSync(path.join(layout.dataDir, 'relay-secrets.json'), JSON.stringify({
        version: 1,
        owner: { hash: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z', rotatedAt: null, legacyPlaintext: false },
        agentKey: Buffer.from('agent-key-material-for-this-test').toString('base64url'),
      }));
      return { exitCode: null, unref() {} };
    },
    spawnSyncImpl: noSystemd,
    fetchImpl: async (url, options) => {
      probes.push({ url, auth: options?.headers?.Authorization || null });
      if (!spawned.length) throw new Error('connection refused');
      return relayStatus();
    },
    logger: { log() {}, error() {} },
  });
  assert.equal(result.ok, true);
  assert.equal(result.how, 'detached');
  assert.equal(spawned.length, 1);
  const [{ command, args, options }] = spawned;
  assert.equal(command, '/opt/node/bin/node');
  assert.deepEqual(args, [path.join(packageRoot, 'server', 'server.js')]);
  assert.equal(options.detached, true);
  assert.equal(options.cwd, layout.root);
  assert.equal(options.env.COPILOT_WEB_RELAY_CONFIG, configPath);
  assert.equal(options.env.COPILOT_WEB_RELAY_DATA_DIR, layout.dataDir);
  assert.equal(options.env.COPILOT_WEB_RELAY_LOG_DIR, path.join(layout.root, 'logs'));
  assert.equal(options.env.COPILOT_WORKSPACE_ROOT, '/home/dev');
  // The cli agent token, looked up again once the relay had made its key.
  assert.equal(probes[0].auth, 'Bearer ');
  assert.deepEqual(probes.at(-1), { url: 'http://localhost:4012/api/status', auth: `Bearer ${cliAgentToken({ dataDir: layout.dataDir })}` });
  assert.match(probes.at(-1).auth, /^Bearer oara1_c\./);
});

test('a server that exits before it answers is reported as not started', async (t) => {
  const layout = makeLayout(t);
  const result = await ensureRelayRunning({
    packageRoot: path.join(layout.root, 'pkg'),
    layout,
    configPath: path.join(layout.root, 'config.json'),
    config: { port: 4013, authToken: 'tok' },
    env: {},
    spawnImpl: () => ({ exitCode: 1, unref() {} }),
    spawnSyncImpl: noSystemd,
    fetchImpl: async () => { throw new Error('connection refused'); },
    logger: { log() {}, error() {} },
  });
  assert.equal(result.ok, false);
  assert.equal(result.how, 'detached');
});
