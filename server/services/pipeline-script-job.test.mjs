import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';

import { SCRIPT_JOB_KEEPER_ARGS, startScriptJob } from './pipeline-script-job.mjs';
import { startScript } from './pipeline-script-runner.mjs';

const NODE = process.execPath;

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};
const until = async (check, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
};
const gone = (pid) => until(() => !alive(pid));

function place(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-script-job-')));
  // Retried: on Windows a handle in the folder (a step log, a process that just ended) can close a moment after the step.
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const root = path.join(base, 'root');
  const work = path.join(root, 'work');
  const data = path.join(base, 'data');
  for (const dir of [work, data]) fs.mkdirSync(dir, { recursive: true });
  const script = (name, body) => {
    const file = path.join(work, name);
    fs.writeFileSync(file, body);
    return file;
  };
  return { base, root, work, data, script };
}

// A script that starts a process of its own (not tied to its output) and
// writes both pids; `then` is what the script does after that. It waits a
// moment first: the relay puts the script into its job right after the start.
const leaderScript = (pidFile, then) => `
  const { spawn } = require('node:child_process');
  setTimeout(() => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ leader: process.pid, child: child.pid }));
    ${then}
  }, 300);
`;
const readPids = async (pidFile) => {
  assert.equal(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').includes('child')), true, 'the script wrote its pids');
  return JSON.parse(fs.readFileSync(pidFile, 'utf8'));
};

// -- the keeper's protocol, on a fake process ------------------------------------------

function fakeKeeper({ answers = {}, ready = true, exitBeforeReady = false } = {}) {
  const spawned = [];
  const spawnImpl = (file, args, options) => {
    const keeper = new EventEmitter();
    keeper.pid = 9100;
    keeper.stdout = new PassThrough();
    keeper.stderr = new PassThrough();
    keeper.stdin = new PassThrough();
    keeper.killed = false;
    keeper.kill = () => { keeper.killed = true; };
    keeper.lines = [];
    keeper.ended = false;
    let buffer = '';
    keeper.stdin.on('data', (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        keeper.lines.push(line);
        const answer = answers[line.split(' ')[0]];
        if (answer !== null) keeper.stdout.write(`${answer ?? (line.startsWith('assign') ? 'assigned' : 'killed')}\r\n`);
      }
    });
    keeper.stdin.on('finish', () => { keeper.ended = true; });
    spawned.push({ file, args, options, keeper });
    setImmediate(() => {
      if (exitBeforeReady) {
        keeper.stderr.write('Add-Type: no compiler\n');
        setImmediate(() => keeper.emit('exit', 1));
      } else if (ready) keeper.stdout.write('ready\r\n');
    });
    return keeper;
  };
  return { spawned, spawnImpl };
}

const logger = () => {
  const warned = [];
  return { warned, warn: (message) => warned.push(message) };
};

test('job keeper: ready, then one answer per command; the end of its stdin ends it', async () => {
  const fake = fakeKeeper();
  const log = logger();
  const job = await startScriptJob({ spawnImpl: fake.spawnImpl, logger: log });
  assert.ok(job, 'the job is there');
  const { file, args, options, keeper } = fake.spawned[0];
  assert.equal(file, 'powershell.exe');
  assert.deepEqual(args, SCRIPT_JOB_KEEPER_ARGS);
  assert.equal(options.windowsHide, true);
  const script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /0x2000; \/\/ JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/);
  assert.match(script, /AssignProcessToJobObject/);
  assert.match(script, /TerminateJobObject/);

  assert.equal(await job.assign(4321), true);
  assert.equal(await job.kill(), true);
  assert.equal(await job.assign(0), false, 'no pid, nothing asked');
  assert.deepEqual(keeper.lines, ['assign 4321', 'kill']);
  job.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(keeper.ended, true);
  assert.deepEqual(log.warned, []);
});

test('job keeper: a refused assign answers false and is told; a keeper that dies before ready or never gets ready gives no job', async () => {
  const refusing = fakeKeeper({ answers: { assign: 'failed AssignProcessToJobObject 5' } });
  const log = logger();
  const job = await startScriptJob({ spawnImpl: refusing.spawnImpl, logger: log });
  assert.equal(await job.assign(4321), false);
  assert.match(log.warned.join('\n'), /assign failed AssignProcessToJobObject 5/);

  const dying = logger();
  assert.equal(await startScriptJob({ spawnImpl: fakeKeeper({ exitBeforeReady: true }).spawnImpl, logger: dying }), null);
  assert.match(dying.warned.join('\n'), /runs without a job object: its keeper ended \(exit 1\): Add-Type: no compiler/);

  const slow = fakeKeeper({ ready: false });
  const waited = logger();
  assert.equal(await startScriptJob({ spawnImpl: slow.spawnImpl, readyTimeoutMs: 30, logger: waited }), null);
  assert.match(waited.warned.join('\n'), /was not ready within/);
  assert.equal(slow.spawned[0].keeper.killed, true, 'the keeper that never got ready is ended');

  const throwing = logger();
  assert.equal(await startScriptJob({ spawnImpl: () => { throw new Error('EPERM'); }, logger: throwing }), null);
  assert.match(throwing.warned.join('\n'), /did not start \(EPERM\)/);

  const silent = fakeKeeper({ answers: { kill: null } });
  const quiet = await startScriptJob({ spawnImpl: silent.spawnImpl, answerTimeoutMs: 30, logger: logger() });
  assert.equal(await quiet.kill(), false, 'no answer in time');
  assert.equal(await quiet.assign(7), false, 'its next answer is taken as the late one: a keeper out of step is not trusted again');
});

test('startScript with a job: the pid goes into it, a cancel ends the job, the step\'s end ends the keeper; no pid taken, no job', async (t) => {
  const p = place(t);
  const fakeJob = (assigned = true) => {
    const calls = [];
    const job = {
      assign: async (pid) => { calls.push(['assign', pid]); return assigned; },
      kill: async () => { calls.push(['kill']); return true; },
      end: () => calls.push(['end']),
    };
    return { calls, scriptJob: async () => job };
  };

  const used = fakeJob();
  const started = await startScript({
    dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_j', cwd: 'work', command: [NODE, '-e', 'setInterval(() => {}, 1000)'], scriptJob: used.scriptJob,
  });
  assert.equal(started.ok, true);
  assert.deepEqual(used.calls, [['assign', started.pid]]);
  started.kill('cancelled');
  assert.equal((await started.done).code, 'cancelled');
  assert.deepEqual(used.calls, [['assign', started.pid], ['kill'], ['end']]);

  const refused = fakeJob(false);
  const other = await startScript({
    dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_k', cwd: 'work', command: [NODE, '-e', ''], scriptJob: refused.scriptJob,
  });
  await other.done;
  assert.deepEqual(refused.calls, [['assign', other.pid], ['end']], 'ended once, then the script runs without it');
});

// -- this system ------------------------------------------------------------------------

test('on this system: a process a script left running ends with its step, though the script exited first', async (t) => {
  const p = place(t);
  const pidFile = path.join(p.work, 'pids.json');
  const leader = p.script('leader.js', leaderScript(pidFile, 'setTimeout(() => process.exit(0), 300);'));
  const started = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_l', cwd: 'work', command: [NODE, leader] });
  assert.equal(started.ok, true, JSON.stringify(started));
  const pids = await readPids(pidFile);
  await started.done;
  assert.equal(await gone(pids.leader), true, 'the script is gone');
  assert.equal(await gone(pids.child), true, 'what it left running is gone with its step');
});

test('Windows: a cancel ends a process whose parent already exited (taskkill /T alone cannot find it)', { skip: process.platform !== 'win32' && 'job objects are Windows only' }, async (t) => {
  const p = place(t);
  const pidFile = path.join(p.work, 'pids.json');
  // The leader starts a middle process that starts the last one and exits: the
  // last one's parent is gone while the leader still runs. Detached: Node puts a
  // child it starts otherwise into a job of its own that ends with that parent.
  const middle = p.script('middle.js', `
    const { spawn } = require('node:child_process');
    const last = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
    last.unref();
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ leader: Number(process.argv[2]), child: last.pid }));
    process.exit(0);
  `);
  const leader = p.script('leader.js', `
    setTimeout(() => require('node:child_process').spawn(process.execPath, [${JSON.stringify(middle)}, String(process.pid)], { stdio: 'ignore' }), 300);
    setInterval(() => {}, 1000);
  `);
  const started = await startScript({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_w', cwd: 'work', command: [NODE, leader] });
  assert.equal(started.ok, true, JSON.stringify(started));
  let pids = null;
  try {
    pids = await readPids(pidFile);
    assert.equal(alive(pids.child), true);
    started.kill('cancelled');
    assert.equal((await started.done).code, 'cancelled');
    assert.equal(await gone(pids.child), true, 'the orphaned process is ended with the job');
  } finally {
    // A failed check leaves nothing running: the script, its keeper, the last one.
    started.kill('cancelled');
    await started.done;
    try { if (pids?.child) process.kill(pids.child); } catch {}
  }
});

test('Windows: a relay that goes away without a shutdown takes its scripts\' processes with it', { skip: process.platform !== 'win32' && 'job objects are Windows only' }, async (t) => {
  const p = place(t);
  const pidFile = path.join(p.work, 'pids.json');
  const leader = p.script('leader.js', leaderScript(pidFile, 'setInterval(() => {}, 1000);'));
  // A stand-in relay: starts the script, says so, and is then killed from outside.
  const relayFile = path.join(p.base, 'relay.mjs');
  fs.writeFileSync(relayFile, `
    import { startScript } from ${JSON.stringify(new URL('./pipeline-script-runner.mjs', import.meta.url).href)};
    const started = await startScript(${JSON.stringify({ dataDir: p.data, workspaceRoot: p.root, runId: 'run_1', stepId: 'stp_r', cwd: 'work', command: [NODE, leader] })});
    console.log(started.ok ? 'started' : JSON.stringify(started));
    setInterval(() => {}, 1000);
  `);
  const relay = spawn(NODE, [relayFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { relay.kill(); } catch {} });
  let said = '';
  relay.stdout.on('data', (chunk) => { said += chunk; });
  relay.stderr.on('data', (chunk) => { said += chunk; });
  const pids = await readPids(pidFile);
  assert.equal(await until(() => said.includes('started'), 30_000), true, said);
  assert.equal(alive(pids.leader) && alive(pids.child), true);
  relay.kill('SIGKILL'); // TerminateProcess: no shutdown, no tree kill
  assert.equal(await gone(pids.leader), true, 'the script ended with its relay');
  assert.equal(await gone(pids.child), true, 'and the process it started too');
});
