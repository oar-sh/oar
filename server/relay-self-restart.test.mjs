import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { RELAY_STOP_EXIT_CODE } from './relay-exit-codes.mjs';
import { relayRuntimeNodeFlags } from './relay-heap-guard.mjs';
import {
  LAUNCHER_BACKOFF_STEPS_MS, RELAY_LAUNCHER_LOOP_FLAG, RELAY_RUNTIME_FLAG, createLauncherBackoff, formatUptime, runDirectRelaySupervisor,
  spawnRelayRuntime, withoutLauncherLoopArg, withoutTokenArg,
} from './relay-self-restart.mjs';
import { RELAY_RESTART_EXIT_CODE } from './relay-exit-codes.mjs';

const MINUTE = 60 * 1000;

// Never a real systemctl: a test that reaches one fails. The full suite may
// run inside a worker of a relay's own systemd service.
const NO_SYSTEMCTL = (command, args) => { throw new Error(`unexpected ${command} ${args.join(' ')}`); };

// Runs the supervisor over runtimes that each exit with the next code, or
// the next [code, signal]. `runMs` is how long each runtime runs (a fake
// clock); `onDelay` runs during each wait before a relaunch. Not under
// systemd unless `hosting` says so; `systemctl` answers the handover's calls.
async function supervise(exits, {
  runMs = 1000, onDelay = () => {}, hosting = { systemd: false }, systemctl = NO_SYSTEMCTL, delay = null, pid = 4321,
  args = [], launcherBackoff = null,
  // How a runtime's exit is delivered: on the next turn by default; the
  // handover tests deliver it from an I/O callback, as a real child's is.
  deliverExit = setImmediate,
} = {}) {
  const spawned = [];
  const logs = [];
  const calls = [];
  const signals = new EventEmitter();
  let clock = 0;
  let exitCode = null;
  let logsAtExit = null;
  await runDirectRelaySupervisor({
    hosting,
    pid,
    handoverWaitMs: 30_000,
    spawnSyncImpl: (command, argv, options) => {
      calls.push([command, ...argv].join(' '));
      return systemctl(command, argv, { signals, options });
    },
    scriptPath: 'server.js',
    args,
    launcherBackoff,
    spawnImpl: () => {
      const child = Object.assign(new EventEmitter(), { pid: spawned.length + 1, exitCode: null, stdout: null, stderr: null });
      spawned.push(child);
      const next = exits[spawned.length - 1];
      const [code, signal] = Array.isArray(next) ? next : [next, null];
      deliverExit(() => { clock += runMs; child.emit('exit', code, signal); });
      return child;
    },
    nodeFlags: () => ({ flags: [] }),
    delay: delay ? (ms) => delay(ms, signals) : async () => { onDelay(signals); },
    exitImpl: (code) => { exitCode = code; logsAtExit = logs.slice(); },
    logger: { log: (line) => logs.push(line), error: (line) => logs.push(line) },
    signals,
    now: () => clock,
    stdout: null,
    stderr: null,
  });
  assert.equal(signals.listenerCount('SIGINT'), 0, 'its handlers are taken off');
  assert.equal(signals.listenerCount('exit'), 0);
  return { spawned: spawned.length, exitCode, logs, calls, logsAtExit };
}

test('a runtime that stops on purpose is not restarted, and its code goes on', async () => {
  assert.equal(RELAY_STOP_EXIT_CODE, 78);
  const { spawned, exitCode, logs } = await supervise([RELAY_STOP_EXIT_CODE]);
  assert.equal(spawned, 1, 'started once');
  assert.equal(exitCode, RELAY_STOP_EXIT_CODE);
  assert.ok(!logs.some((line) => /crash/.test(line)), 'not a crash');
});

test('a crash is still retried up to the limit, and the limit exits 1', async () => {
  const { spawned, exitCode, logs } = await supervise([1, 1, 1]);
  assert.equal(spawned, 3);
  assert.equal(exitCode, 1, 'systemd Restart=on-failure needs a failure');
  assert.ok(logs.some((line) => /crash limit reached/.test(line)));
});

test('a runtime killed by a signal (an out-of-memory abort) is a crash and is relaunched', async () => {
  const { spawned, exitCode, logs } = await supervise([[null, 'SIGABRT'], 0]);
  assert.equal(spawned, 2, 'relaunched, not taken for a clean exit');
  assert.equal(exitCode, 0);
  assert.ok(logs.includes('[relay] runtime crashed with signal SIGABRT (crash 1/3).'), logs.join('\n'));
});

test('signal exits count toward the crash limit, which exits 1', async () => {
  const { spawned, exitCode } = await supervise([[null, 'SIGKILL'], [null, 'SIGABRT'], [null, 'SIGKILL']]);
  assert.equal(spawned, 3);
  assert.equal(exitCode, 1);
});

test('a Ctrl-C that reaches the runtime first is not relaunched', async () => {
  // The runtime dies of SIGINT; the supervisor's own SIGINT arrives during the wait.
  const { spawned, exitCode } = await supervise([[null, 'SIGINT'], 0], { onDelay: (signals) => signals.emit('SIGINT') });
  assert.equal(spawned, 1);
  assert.equal(exitCode, 0);
});

test('a runtime that ran 10 minutes before it crashed starts the crash count afresh', async () => {
  const long = await supervise([1, 1, 1, 1, 0], { runMs: 11 * MINUTE });
  assert.equal(long.spawned, 5);
  assert.equal(long.exitCode, 0);
  assert.ok(!long.logs.some((line) => /crash 2\/3/.test(line)), long.logs.join('\n'));
});

// ─── exit 75 under a systemd user service ────────────────────────────────────

const USER_UNIT = { systemd: true, userManager: true, unit: 'oar.service' };

// systemctl of the user manager: this supervisor (pid 4321) is the unit's
// main process; `restart` answers `restartStatus`, and its stop (SIGTERM)
// comes `sigterm` ('now': during the call, 'never', or after the call).
function userManager({ mainPid = 4321, restartStatus = 0, sigterm = 'now', showStatus = 0 } = {}) {
  return (command, args, { signals }) => {
    assert.equal(command, 'systemctl');
    if (args.includes('show')) return { status: showStatus, stdout: showStatus === 0 ? `${mainPid}\n` : '', stderr: showStatus ? 'Failed to connect to bus' : '' };
    if (args.includes('reset-failed')) return { status: 0 };
    if (args.includes('restart')) {
      if (restartStatus === 0 && sigterm === 'now') signals.emit('SIGTERM');
      if (restartStatus === 0 && sigterm === 'later') setTimeout(() => signals.emit('SIGTERM'), 5);
      return { status: restartStatus, stderr: restartStatus ? 'Access denied' : '' };
    }
    throw new Error(`unexpected systemctl ${args.join(' ')}`);
  };
}

const HANDOVER = [
  'systemctl --user show -p MainPID --value oar.service',
  'systemctl --user reset-failed oar.service',
  'systemctl --user restart --no-block oar.service',
];

test('under a user service, exit 75 hands the restart to systemd and ends on its SIGTERM', async () => {
  const { spawned, exitCode, logs, calls } = await supervise([75], { hosting: USER_UNIT, systemctl: userManager() });
  assert.equal(spawned, 1, 'no relaunch here');
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, HANDOVER);
  assert.ok(logs.some((line) => /restart handed to systemd: oar\.service/.test(line)), logs.join('\n'));
  assert.ok(!logs.some((line) => /relaunching/.test(line)));
});

test('the SIGTERM may come a while after the restart call', async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms === 30_000 ? 200 : 0));
  const { spawned, exitCode, calls } = await supervise([75], { hosting: USER_UNIT, systemctl: userManager({ sigterm: 'later' }), delay: wait });
  assert.equal(spawned, 1);
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, HANDOVER);
});

test('a stop that comes in during the handover wins: no restart is sent', async () => {
  const manager = userManager();
  const stopDuringShow = (command, args, context) => {
    const answer = manager(command, args, context);
    if (args.includes('show')) context.signals.emit('SIGTERM');
    return answer;
  };
  const { spawned, exitCode, logs, calls } = await supervise([75, 0], { hosting: USER_UNIT, systemctl: stopDuringShow });
  assert.equal(spawned, 1, 'no relaunch');
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, HANDOVER.slice(0, 2), 'no restart --no-block');
  assert.ok(logs.some((line) => /a stop came in; not restarting oar\.service/.test(line)), logs.join('\n'));
});

test('a stop that arrives during reset-failed is seen once the loop has polled: no restart is sent', async (t) => {
  // As on a real host: the runtime's exit comes from an I/O callback (here an
  // fs.stat's), and the SIGTERM that arrives during the blocking reset-failed
  // waits as I/O too (here a byte on a loopback socket, written during the
  // call, which then blocks a while like spawnSync does). The stop is seen
  // only after the loop's next poll: one setImmediate is too early for it.
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = net.connect(server.address().port, '127.0.0.1');
  const [[peer]] = await Promise.all([once(server, 'connection'), once(client, 'connect')]);
  t.after(() => { client.destroy(); peer.destroy(); server.close(); });
  let raise = null;
  peer.on('data', () => raise?.());
  const manager = userManager();
  const stopDuringResetFailed = (command, args, context) => {
    const answer = manager(command, args, context);
    if (args.includes('reset-failed')) {
      raise = () => context.signals.emit('SIGTERM');
      client.write('x');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    return answer;
  };
  const { spawned, exitCode, logs, calls } = await supervise([75, 0], {
    hosting: USER_UNIT,
    systemctl: stopDuringResetFailed,
    deliverExit: (fn) => fs.stat(fileURLToPath(import.meta.url), () => fn()),
  });
  assert.deepEqual(calls, HANDOVER.slice(0, 2), 'no restart --no-block');
  assert.equal(spawned, 1, 'no relaunch');
  assert.equal(exitCode, 0);
  assert.ok(logs.some((line) => /a stop came in; not restarting oar\.service/.test(line)), logs.join('\n'));
});

test('no SIGTERM within the wait: the runtime is relaunched here, with a log line', async () => {
  const { spawned, exitCode, logs, calls } = await supervise([75, 0], { hosting: USER_UNIT, systemctl: userManager({ sigterm: 'never' }) });
  assert.equal(spawned, 2);
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, HANDOVER);
  assert.ok(logs.some((line) => /systemd did not stop oar\.service within 30 s/.test(line)), logs.join('\n'));
  assert.ok(logs.some((line) => /runtime requested restart; relaunching/.test(line)));
});

test('a failing systemctl restart relaunches at once', async () => {
  const { spawned, exitCode, logs, calls } = await supervise([75, 0], { hosting: USER_UNIT, systemctl: userManager({ restartStatus: 1 }) });
  assert.equal(spawned, 2);
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, HANDOVER);
  assert.ok(logs.some((line) => /restart --no-block oar\.service failed \(status 1: Access denied\)/.test(line)), logs.join('\n'));
});

test('a supervisor that is not the unit\'s main process never restarts the unit', async () => {
  // A relay started inside a worker that still sits in the service's cgroup:
  // it looks like the service, but the service's main process is another one.
  for (const manager of [userManager({ mainPid: 999 }), userManager({ showStatus: 1 }), userManager({ mainPid: 0 })]) {
    const { spawned, exitCode, logs, calls } = await supervise([75, 0], { hosting: USER_UNIT, systemctl: manager });
    assert.equal(spawned, 2, 'relaunched as today');
    assert.equal(exitCode, 0);
    assert.deepEqual(calls, ['systemctl --user show -p MainPID --value oar.service'], 'no reset-failed, no restart');
    assert.ok(logs.some((line) => /not handed to systemd, oar\.service is not this supervisor's \(pid 4321/.test(line)), logs.join('\n'));
  }
});

test('not under a user service, exit 75 relaunches the runtime and calls no systemctl', async () => {
  for (const hosting of [
    { systemd: false },
    { systemd: true, userManager: false, unit: 'oar.service' },
    { systemd: true, userManager: true, unit: '' },
  ]) {
    const { spawned, exitCode, calls, logs } = await supervise([75, 75, 0], { hosting });
    assert.equal(spawned, 3);
    assert.equal(exitCode, 0);
    assert.deepEqual(calls, []);
    assert.ok(logs.some((line) => /runtime requested restart; relaunching/.test(line)));
  }
});

test('under a user service, crashes and exit 78 are still the supervisor\'s', async () => {
  const crashes = await supervise([1, 1, 1], { hosting: USER_UNIT });
  assert.equal(crashes.spawned, 3);
  assert.equal(crashes.exitCode, 1);
  assert.deepEqual(crashes.calls, []);
  const stopped = await supervise([RELAY_STOP_EXIT_CODE], { hosting: USER_UNIT });
  assert.equal(stopped.exitCode, RELAY_STOP_EXIT_CODE);
  assert.deepEqual(stopped.calls, []);
  // A handover that falls back resets the crash count, as a relaunch does.
  const mixed = await supervise([1, 75, 1, 1, 0], { hosting: USER_UNIT, systemctl: userManager({ restartStatus: 1 }) });
  assert.equal(mixed.spawned, 5);
  assert.equal(mixed.exitCode, 0);
});

function spawnArgs({ execArgv = [], env = {} } = {}) {
  let args = null;
  const fsImpl = { readFileSync() { throw new Error('no config'); }, mkdirSync() {}, statfsSync: () => ({ bavail: 1e9, bsize: 4096 }), readdirSync: () => [] };
  spawnRelayRuntime({
    env: { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/.oar/data', ...env },
    scriptPath: '/home/dev/oar/server/server.js',
    execArgv,
    spawnImpl: (command, spawned) => { args = spawned; return { pid: 7 }; },
    nodeFlags: (options) => relayRuntimeNodeFlags({ ...options, fsImpl, totalMem: 8 * 1024 ** 3, constrainedMem: 0, heapSizeLimit: 2240 * 1024 ** 2 }),
    logger: { log() {} },
  });
  return args;
}

test('spawnRelayRuntime starts the runtime with the heap limit and snapshot flags', () => {
  const args = spawnArgs({ execArgv: ['--enable-source-maps'] });
  assert.equal(args[0], '--max-old-space-size=4864');
  assert.equal(args[1], '--heapsnapshot-near-heap-limit=1');
  assert.match(args[2], /^--diagnostic-dir=.*diagnostics$/);
  assert.deepEqual(args.slice(3), ['--enable-source-maps', '/home/dev/oar/server/server.js', RELAY_RUNTIME_FLAG]);
});

test("spawnRelayRuntime keeps the operator's heap limit, once", () => {
  for (const [options, kept] of [
    [{ execArgv: ['--max-old-space-size=3000'] }, '--max-old-space-size=3000'],
    [{ env: { NODE_OPTIONS: '--max-old-space-size=4096' } }, null],
  ]) {
    const heapFlags = spawnArgs(options).filter((arg) => /max-old-space-size/.test(arg));
    assert.deepEqual(heapFlags, kept ? [kept] : [], JSON.stringify(options));
  }
});

test('spawnRelayRuntime still starts the runtime when the heap guard throws', () => {
  let args = null;
  const logs = [];
  spawnRelayRuntime({
    env: {},
    scriptPath: '/home/dev/oar/server/server.js',
    execArgv: ['--enable-source-maps'],
    spawnImpl: (command, spawned) => { args = spawned; return { pid: 7 }; },
    nodeFlags: () => { throw new Error('no statfs'); },
    logger: { log: (line) => logs.push(line) },
  });
  assert.deepEqual(args, ['--enable-source-maps', '/home/dev/oar/server/server.js', RELAY_RUNTIME_FLAG]);
  assert.deepEqual(logs.filter((line) => line.includes('heap')), ['[relay] starting the runtime without heap flags: no statfs']);
  assert.deepEqual(logs.filter((line) => line.includes('launched')), ['[supervisor] launched runtime pid=7 script=server.js']);
});

test('--token goes to the first runtime only: a restart or a crash relaunches without it', async () => {
  const secret = `t-${process.pid}-${Date.now()}`;
  const launches = [];
  const exits = [RELAY_RESTART_EXIT_CODE, 1, 0];
  await runDirectRelaySupervisor({
    hosting: { systemd: false },
    spawnSyncImpl: NO_SYSTEMCTL,
    scriptPath: 'server.js',
    args: ['--port', '4999', '--token', secret, '--owner-pid', '7'],
    spawnImpl: (_command, argv) => {
      launches.push(argv);
      const child = Object.assign(new EventEmitter(), { pid: launches.length, exitCode: null, stdout: null, stderr: null });
      const code = exits[launches.length - 1];
      setImmediate(() => child.emit('exit', code, null));
      return child;
    },
    nodeFlags: () => ({ flags: [] }),
    delay: async () => {},
    exitImpl: () => {},
    logger: { log() {}, error() {} },
    signals: new EventEmitter(),
  });
  assert.equal(launches.length, 3);
  assert.equal(launches[0].includes(secret), true, 'the first start may move it into relay-secrets.json');
  for (const argv of launches.slice(1)) {
    assert.equal(argv.includes('--token'), false);
    assert.equal(argv.includes(secret), false);
    assert.deepEqual(argv.slice(argv.indexOf(RELAY_RUNTIME_FLAG) + 1), ['--port', '4999', '--owner-pid', '7'], 'the other arguments stay');
  }
  assert.deepEqual(withoutTokenArg(['--token=x', '--port', '1', '--token']), ['--port', '1']);
});

// ─── what the supervisor logs ────────────────────────────────────────────────

test('every runtime exit is logged with its code, signal and uptime, a clean one too', async () => {
  const { spawned, exitCode, logs } = await supervise([75, 1, [null, 'SIGKILL'], 0], { runMs: 90 * 1000 });
  assert.equal(spawned, 4);
  assert.equal(exitCode, 0);
  assert.deepEqual(logs.filter((line) => line.startsWith('[supervisor] runtime exited')), [
    '[supervisor] runtime exited code=75 signal=none after=1m30s',
    '[supervisor] runtime exited code=1 signal=none after=1m30s',
    '[supervisor] runtime exited code=none signal=SIGKILL after=1m30s',
    '[supervisor] runtime exited code=0 signal=none after=1m30s',
  ]);
  const stopped = await supervise([RELAY_STOP_EXIT_CODE], { runMs: 4200 });
  assert.ok(stopped.logs.includes('[supervisor] runtime exited code=78 signal=none after=4.2s'), stopped.logs.join('\n'));
  assert.deepEqual([formatUptime(0), formatUptime(3 * 3600_000 + 7 * 60_000), formatUptime(52 * 3600_000)], ['0.0s', '3h07m', '2d04h']);
});

test('the supervisor logs why it exits before it exits (crash limit, launch failure, stop)', async () => {
  const exiting = (result) => result.logsAtExit.filter((line) => line.startsWith('[supervisor] supervisor exiting'));
  assert.deepEqual(exiting(await supervise([1, 1, 1])), ['[supervisor] supervisor exiting code=1 reason=crash-limit']);
  assert.deepEqual(exiting(await supervise([0])), ['[supervisor] supervisor exiting code=0 reason=stop']);
  assert.deepEqual(exiting(await supervise([RELAY_STOP_EXIT_CODE])), ['[supervisor] supervisor exiting code=78 reason=stopped-on-purpose']);
  const signalled = await supervise([1, 0], { onDelay: (signals) => signals.emit('SIGTERM') });
  assert.deepEqual(exiting(signalled), ['[supervisor] supervisor exiting code=0 reason=signal signal=SIGTERM']);

  // The runtime cannot be started at all.
  const logs = [];
  let exitCode = null;
  let logsAtExit = null;
  await runDirectRelaySupervisor({
    hosting: { systemd: false },
    spawnSyncImpl: NO_SYSTEMCTL,
    scriptPath: 'server.js',
    spawnImpl: () => {
      const child = Object.assign(new EventEmitter(), { pid: undefined, exitCode: null, stdout: null, stderr: null });
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' })));
      return child;
    },
    nodeFlags: () => ({ flags: [] }),
    exitImpl: (code) => { exitCode = code; logsAtExit = logs.slice(); },
    logger: { log: (line) => logs.push(line), error: (line) => logs.push(line) },
    signals: new EventEmitter(),
    stdout: null,
    stderr: null,
  });
  assert.equal(exitCode, 1);
  assert.deepEqual(logsAtExit.slice(-2), [
    '[supervisor] runtime launch failed: spawn node ENOENT',
    '[supervisor] supervisor exiting code=1 reason=launch-failed',
  ]);

  // Any other way out (here an 'exit' while it still runs) is said too, once.
  const other = await supervise([1, 0], { onDelay: (signals) => signals.emit('exit', 7) });
  assert.ok(other.logs.includes('[supervisor] supervisor exiting code=7 reason=unexpected'), other.logs.join('\n'));
  assert.equal(other.logs.filter((line) => /reason=unexpected/.test(line)).length, 1);
});

test('an EPIPE on the supervisor\'s stdout is logged once and does not end it; the runtime keeps running', async () => {
  const fakeStream = () => Object.assign(new EventEmitter(), { written: [], write(chunk) { this.written.push(String(chunk)); return true; } });
  const stdout = fakeStream();
  const stderr = fakeStream();
  const fileLines = [];
  let child = null;
  let killed = false;
  let exitCode = null;
  await runDirectRelaySupervisor({
    hosting: { systemd: false },
    spawnSyncImpl: NO_SYSTEMCTL,
    scriptPath: 'server.js',
    spawnImpl: () => {
      child = Object.assign(new EventEmitter(), { pid: 5, exitCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { killed = true; } });
      setImmediate(() => {
        child.stdout.emit('data', 'before\n');
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        stdout.emit('error', epipe);
        stdout.emit('error', epipe);
        child.stdout.emit('data', 'after\n');
        child.stderr.emit('data', 'still here\n');
        child.emit('exit', 0, null);
      });
      return child;
    },
    nodeFlags: () => ({ flags: [] }),
    exitImpl: (code) => { exitCode = code; },
    logger: { log() {}, error() {} },
    signals: new EventEmitter(),
    stdout,
    stderr,
    fileLog: { write: (level, line) => fileLines.push(`${level} ${line}`) },
  });
  assert.equal(killed, false, 'the runtime is left alone');
  assert.equal(exitCode, 0, 'it ended when the runtime did, not before');
  assert.deepEqual(stdout.written, ['before\n'], 'nothing more goes to the failed stream');
  assert.deepEqual(stderr.written, ['still here\n'], 'the other stream is still served');
  assert.deepEqual(fileLines, ["error [supervisor] stdout failed (EPIPE); the runtime's output is no longer relayed to it."]);
  assert.equal(stdout.listenerCount('error'), 0, 'its handler is taken off');
});

test('a real supervisor whose stdout reader goes away keeps running, and its runtime runs to the end', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-supervisor-epipe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const done = path.join(dir, 'runtime-done');
  const logPath = path.join(dir, 'logs', 'relay-supervisor.log');
  const runtime = path.join(dir, 'runtime.mjs');
  // The runtime prints for a while after the reader is gone, then exits 0.
  fs.writeFileSync(runtime, `import fs from 'node:fs';
let n = 0;
const timer = setInterval(() => {
  process.stdout.write('line ' + (n += 1) + '\\n');
  if (n >= 40) { clearInterval(timer); fs.writeFileSync(${JSON.stringify(done)}, 'ok'); process.exit(0); }
}, 25);
`);
  const supervisorScript = path.join(dir, 'supervisor.mjs');
  fs.writeFileSync(supervisorScript, `import { runDirectRelaySupervisor } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('./relay-self-restart.mjs', import.meta.url))).href)};
import { installRelayConsoleLog } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('./services/relay-console-log.mjs', import.meta.url))).href)};
const fileLog = installRelayConsoleLog({ logPath: ${JSON.stringify(logPath)}, env: {} });
await runDirectRelaySupervisor({
  scriptPath: ${JSON.stringify(runtime)},
  env: {}, execArgv: [], hosting: { systemd: false }, spawnSyncImpl: () => ({ status: 1 }),
  nodeFlags: () => ({ flags: [] }), logger: console, fileLog,
});
`);
  const supervisor = spawn(process.execPath, [supervisorScript], { cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
  // Gone after its first line: the next writes fail with EPIPE.
  supervisor.stdout.once('data', () => supervisor.stdout.destroy());
  const [code, signal] = await once(supervisor, 'exit');
  const log = fs.readFileSync(logPath, 'utf8');
  assert.equal(signal, null, log);
  assert.equal(code, 0, log);
  assert.equal(fs.existsSync(done), true, 'the runtime ran to its end');
  assert.equal(log.match(/stdout failed \(EPIPE\)/g)?.length, 1, log);
  assert.match(log, /\[supervisor\] runtime exited code=0 signal=none after=/);
  assert.match(log, /\[supervisor\] supervisor exiting code=0 reason=stop/);
});

// ─── the Windows launcher's loop (--launcher-loop) ───────────────────────────

// A state file in memory, for createLauncherBackoff.
function memoryFs() {
  const files = new Map();
  return {
    files,
    mkdirSync() {},
    readFileSync(file) { if (!files.has(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return files.get(file); },
    writeFileSync(file, text) { files.set(file, String(text)); },
  };
}

const STATE = '/home/dev/.oar/data/relay-supervisor-state.json';

test('a relaunch soon after an unclean end waits by the backoff steps', async () => {
  let clock = 1_000_000;
  const fsImpl = memoryFs();
  const backoff = createLauncherBackoff({ statePath: STATE, fsImpl, now: () => clock, bootTime: () => 0 });
  const waits = [];
  for (let start = 0; start < 7; start += 1) {
    waits.push(backoff.begin().waitMs);
    // Killed a minute later: no end() is ever said.
    clock += 60_000;
  }
  assert.deepEqual(waits, [0, 10_000, 30_000, 60_000, 120_000, 300_000, 300_000], 'capped at 5 min, never given up');
  assert.deepEqual(LAUNCHER_BACKOFF_STEPS_MS, [10_000, 30_000, 60_000, 120_000, 300_000]);

  // The supervisor waits that long before it spawns, and says so.
  const logs = [];
  const delays = [];
  let spawned = 0;
  let exitCode = null;
  await runDirectRelaySupervisor({
    hosting: { systemd: false },
    spawnSyncImpl: NO_SYSTEMCTL,
    scriptPath: 'server.js',
    args: ['--launcher-loop'],
    launcherBackoff: { begin: () => ({ streak: 2, waitMs: 30_000 }), end() {} },
    spawnImpl: () => {
      spawned += 1;
      const child = Object.assign(new EventEmitter(), { pid: 9, exitCode: null, stdout: null, stderr: null });
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    },
    nodeFlags: () => ({ flags: [] }),
    delay: async (ms) => { delays.push([ms, spawned]); },
    exitImpl: (code) => { exitCode = code; },
    logger: { log: (line) => logs.push(line), error: (line) => logs.push(line) },
    signals: new EventEmitter(),
    stdout: null,
    stderr: null,
  });
  assert.deepEqual(delays, [[30_000, 0]], 'the wait comes before the first spawn');
  assert.equal(spawned, 1);
  assert.equal(exitCode, 0);
  assert.ok(logs.includes('[supervisor] the relay ended uncleanly 2 times in a row within 10 min; waiting 30 s before it starts again'), logs.join('\n'));
});

test('a first start in this boot and a start after a clean exit do not wait', async () => {
  const fsImpl = memoryFs();
  let clock = 5_000_000;
  const make = (bootTime = 0) => createLauncherBackoff({ statePath: STATE, fsImpl, now: () => clock, bootTime: () => bootTime });
  // No state at all.
  assert.deepEqual(make().begin(), { streak: 0, waitMs: 0 });
  clock += 60_000;
  assert.equal(make().begin().streak, 1, 'unclean and soon: it grows');
  // A start before this boot.
  clock += 60_000;
  assert.deepEqual(make(clock - 1000).begin(), { streak: 0, waitMs: 0 });
  // A clean end (0, 78, a stop) resets it.
  clock += 60_000;
  assert.equal(make().begin().streak, 1);
  const cleanRun = make();
  clock += 60_000;
  assert.equal(cleanRun.begin().streak, 2);
  cleanRun.end(true);
  assert.equal(JSON.parse(fsImpl.files.get(STATE)).clean, true);
  clock += 60_000;
  assert.deepEqual(make().begin(), { streak: 0, waitMs: 0 });
  // A start more than 10 minutes after the one before.
  clock += 11 * MINUTE;
  assert.deepEqual(make().begin(), { streak: 0, waitMs: 0 });
  // A state file that cannot be read is no earlier start.
  fsImpl.files.set(STATE, '{not json');
  clock += 1000;
  assert.deepEqual(make().begin(), { streak: 0, waitMs: 0 });

  // The supervisor says how it ended: clean for 0, 78 and a stop by signal; not for a crash limit.
  for (const [exits, clean] of [[[0], true], [[RELAY_STOP_EXIT_CODE], true], [[1, 1, 1], false]]) {
    const ends = [];
    await supervise(exits, { launcherBackoff: { begin: () => ({ streak: 0, waitMs: 0 }), end: (value) => ends.push(value) }, args: ['--launcher-loop'] });
    assert.deepEqual(ends, [clean], String(exits));
  }
});

test('SIGTERM during the wait exits 0 without a runtime', async () => {
  const signals = new EventEmitter();
  const logs = [];
  let spawned = 0;
  let exitCode = null;
  let ended = null;
  await runDirectRelaySupervisor({
    hosting: { systemd: false },
    spawnSyncImpl: NO_SYSTEMCTL,
    scriptPath: 'server.js',
    args: ['--launcher-loop'],
    launcherBackoff: { begin: () => ({ streak: 4, waitMs: 120_000 }), end: (clean) => { ended = clean; } },
    spawnImpl: () => { spawned += 1; throw new Error('no runtime expected'); },
    nodeFlags: () => ({ flags: [] }),
    // The wait never ends by itself; the stop comes during it.
    delay: (ms) => { if (ms === 120_000) setImmediate(() => signals.emit('SIGTERM')); return new Promise(() => {}); },
    exitImpl: (code) => { exitCode = code; },
    logger: { log: (line) => logs.push(line), error: (line) => logs.push(line) },
    signals,
    stdout: null,
    stderr: null,
  });
  assert.equal(spawned, 0);
  assert.equal(exitCode, 0);
  assert.equal(ended, true, 'a stop is a clean end');
  assert.ok(logs.includes('[supervisor] supervisor exiting code=0 reason=signal signal=SIGTERM'), logs.join('\n'));
});

test('--launcher-loop does not reach the runtime', async () => {
  const launches = [];
  await runDirectRelaySupervisor({
    hosting: { systemd: false },
    spawnSyncImpl: NO_SYSTEMCTL,
    scriptPath: 'server.js',
    args: ['--port', '4999', '--launcher-loop', '--owner-pid', '7'],
    launcherBackoff: { begin: () => ({ streak: 0, waitMs: 0 }), end() {} },
    spawnImpl: (_command, argv) => {
      launches.push(argv);
      const child = Object.assign(new EventEmitter(), { pid: launches.length, exitCode: null, stdout: null, stderr: null });
      setImmediate(() => child.emit('exit', launches.length === 1 ? 1 : 0, null));
      return child;
    },
    nodeFlags: () => ({ flags: [] }),
    delay: async () => {},
    exitImpl: () => {},
    logger: { log() {}, error() {} },
    signals: new EventEmitter(),
    stdout: null,
    stderr: null,
  });
  assert.equal(launches.length, 2, 'the first start and the relaunch after a crash');
  for (const argv of launches) assert.deepEqual(argv.slice(argv.indexOf(RELAY_RUNTIME_FLAG) + 1), ['--port', '4999', '--owner-pid', '7']);
  assert.deepEqual(withoutLauncherLoopArg(['--launcher-loop', '--x']), ['--x']);
  assert.equal(RELAY_LAUNCHER_LOOP_FLAG, '--launcher-loop');
});
