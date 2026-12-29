import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { PIPELINE_SCRIPT_LIMITS } from './pipeline-scripts.mjs';

// A relay that restarts while a script runs, with real processes: one copy of
// the script runs afterwards, never two, and a pid that now belongs to another
// process is never ended (pipeline-scripts.mjs restoreHere, the job object of
// pipeline-script-job.mjs on Windows, server-runtime's dispose list).

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };

const alive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};

async function until(check, what, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The script: starts a child of its own, writes both pids, and runs on.
const LEADER = [
  "import fs from 'node:fs';",
  "import { spawn } from 'node:child_process';",
  'const starts = process.argv[2];',
  "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
  "fs.appendFileSync(starts, JSON.stringify({ leader: process.pid, child: child.pid }) + '\\n');",
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

function scratch(t, { command = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-script-restart-'));
  fs.mkdirSync(path.join(root, 'ws', 'work'), { recursive: true });
  fs.writeFileSync(path.join(root, 'leader.mjs'), LEADER);
  const pids = [];
  const starts = path.join(root, 'starts.jsonl');
  const box = {};
  t.after(() => {
    // Only the pids this test recorded, never by pattern. The starts file is read once
    // more: a copy that started after the test's last look is ended too.
    let list = [];
    try { list = box.starts(); } catch {}
    // POSIX: each script leads a group of its own (detached), so a kill of the stand-in
    // relay leaves it running; the whole group ends here.
    if (process.platform !== 'win32') { // host-platform: the real POSIX process groups are cleaned up
      for (const entry of list) {
        try { process.kill(-entry.leader, 'SIGKILL'); } catch {}
      }
    }
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });
  const argv = command || [process.execPath, path.join(root, 'leader.mjs'), starts];
  const text = [
    '---',
    'pipeline: gpu',
    'version: 1',
    'inputs:',
    '  - { name: id, type: text }',
    'executor:',
    '  cwd: work',
    'segments:',
    '  a:',
    '    type: script',
    '    needs: [gpu]',
    '    inputs: { id: inputs.id }',
    `    command: [${argv.map((part) => JSON.stringify(part)).join(', ')}]`,
    '    outputs: [{ name: n, type: number }]',
    '---',
    '',
  ].join('\n');
  return Object.assign(box, {
    root,
    text,
    pids,
    dbFile: path.join(root, 'relay.db'),
    // Every copy of the script that started, in order; its pids are recorded for the clean-up.
    starts() {
      if (!fs.existsSync(starts)) return [];
      const list = fs.readFileSync(starts, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      for (const entry of list) for (const pid of [entry.leader, entry.child]) if (!pids.includes(pid)) pids.push(pid);
      return list;
    },
  });
}

const partsOn = (db, box) => createPipelineParts({
  db,
  selfRelayId: () => 'relay-a',
  dataDir: path.join(box.root, 'data'),
  workspaceRoot: () => path.join(box.root, 'ws'),
  logger: QUIET,
});

// No fsync, as in the stand-in: a relay that is killed or restarted keeps its
// writes without one (only a power loss needs it), and on a busy disk the
// schema alone took 60 s with them, most of each wait's budget.
const openDb = (file) => {
  const db = new Database(file);
  db.pragma('synchronous = OFF');
  applySchema(db);
  return db;
};

const stepA = (parts, runId) => [...parts.engine().readRun(runId).steps].reverse().find((step) => step.segment === 'a');
const handlerOf = (db, stepId) => JSON.parse(db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(stepId)?.handler_json || '{}');
const rowOf = (parts, runId, stepId) => parts.engine().readRun(runId).steps.find((step) => step.id === stepId);
const copiesAlive = (box) => box.starts().filter((entry) => alive(entry.leader) || alive(entry.child));
const goneBoth = (entry) => !alive(entry.leader) && !alive(entry.child);

async function startRun(parts, db, text) {
  parts.recover();
  parts.service().create(OWNER, { text, state: 'active' });
  const { runId } = parts.engine().trigger({ pipeline: 'gpu', source: MANUAL, inputs: { id: 'one' } });
  const step = await until(() => {
    const found = stepA(parts, runId);
    return found && handlerOf(db, found.id).startedAt ? found : null;
  }, 'the script and its start time');
  return { runId, step };
}

async function endRun(parts, runId, box) {
  parts.engine().controlRun(runId, { action: 'cancel', actor: OWNER });
  await until(() => !copiesAlive(box).length, 'the cancelled script to end');
  parts.dispose();
}

test('a relay shut down while its script runs: the script ends with it, and after the restart exactly one copy runs', async (t) => {
  const box = scratch(t);
  const db = openDb(box.dbFile);
  t.after(() => db.close());
  const first = partsOn(db, box);
  const { runId, step } = await startRun(first, db, box.text);
  const [one] = await until(() => (box.starts().length === 1 ? box.starts() : null), 'the first copy');
  assert.ok(alive(one.leader) && alive(one.child));

  first.dispose();
  await until(() => goneBoth(one), 'the shut-down relay\'s script and its child to end');
  assert.equal(db.prepare('SELECT state FROM pipeline_steps WHERE id = ?').get(step.id).state, 'running', 'a shutdown leaves the step to the next boot');

  const second = partsOn(db, box);
  second.recover();
  const again = await until(() => {
    const found = stepA(second, runId);
    return found?.attempt === 2 && found.state === 'running' && box.starts().length === 2 ? found : null;
  }, 'the new attempt');
  const lost = rowOf(second, runId, step.id);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
  assert.match(lost.error.message, /its process is gone/);
  assert.deepEqual(copiesAlive(box), [box.starts()[1]], 'exactly one copy runs');
  assert.deepEqual(second.resources().line().map((entry) => [entry.stepId, entry.granted]), [[again.id, true]]);
  await endRun(second, runId, box);
});

// The relay that crashes: a process of its own, killed without a shutdown. It
// writes one JSON line per phase (up, loaded, opened, triggered, pid, started); a step
// that leaves `running` is told at once ({ failed, error }) and it exits 1. The test
// builds its database before the spawn: the stand-in only opens it.
const STAND_IN = [
  "import { createRequire } from 'node:module';",
  'const c = JSON.parse(process.argv[2]);',
  "const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n');",
  "say({ phase: 'up' });",
  "const Database = createRequire(c.from)('better-sqlite3');",
  'const { createPipelineParts } = await import(c.parts);',
  "say({ phase: 'loaded' });",
  'const db = new Database(c.db);',
  "db.pragma('synchronous = OFF');",
  "say({ phase: 'opened' });",
  "const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', dataDir: c.data, workspaceRoot: () => c.ws, logger: { warn() {}, log() {} } });",
  'parts.recover();',
  "parts.service().create({ kind: 'person' }, { text: c.text, state: 'active' });",
  "const { runId } = parts.engine().trigger({ pipeline: 'gpu', source: c.manual, inputs: { id: 'one' } });",
  "say({ phase: 'triggered', runId });",
  "const read = db.prepare(\"SELECT id, handler_json FROM pipeline_steps WHERE run_id = ? AND segment = 'a' AND superseded_at IS NULL\");",
  'let told = null;',
  'let busy = false;',
  'const poll = setInterval(async () => {',
  '  if (busy) return;',
  '  busy = true;',
  '  try {',
  "    const step = [...parts.engine().readRun(runId).steps].reverse().find((one) => one.segment === 'a');",
  "    if (step && ['failed', 'cancelled', 'skipped', 'succeeded'].includes(step.state)) {",
  '      clearInterval(poll);',
  '      say({ failed: step.state, error: step.error || null });',
  '      process.exit(1);',
  '    }',
  '    const row = read.get(runId);',
  "    const state = row ? JSON.parse(row.handler_json || '{}') : {};",
  "    if (state.pid && told !== 'pid') { say({ phase: 'pid', pid: state.pid }); told = 'pid'; }",
  '    if (!state.startedAt) return;',
  '    clearInterval(poll);',
  "    say({ phase: 'started', runId, stepId: row.id, pid: state.pid });",
  '  } finally {',
  '    busy = false;',
  '  }',
  '}, 100);',
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

const sampleOfHost = () => {
  const load = os.loadavg().map((value) => value.toFixed(2)).join('/');
  return `loadavg ${load}, freemem ${Math.round(os.freemem() / 1048576)} MB of ${Math.round(os.totalmem() / 1048576)} MB, ${os.cpus().length} cpus`;
};

// Phases on a timer only, no imports and no database: it proves the wait
// itself, whatever the host. `gaps[i]` ms before phase `p<i + 1>`, after `up`.
const TICKER = [
  'const gaps = JSON.parse(process.argv[2]);',
  "const say = (line) => process.stdout.write(JSON.stringify(line) + '\\n');",
  "say({ phase: 'up' });",
  'for (const [index, ms] of gaps.entries()) {',
  '  await new Promise((resolve) => setTimeout(resolve, ms));',
  '  say({ phase: `p${index + 1}`, pid: process.pid });',
  '}',
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

const spawnFollowed = (box, file, arg, stallMs) => {
  const child = spawn(process.execPath, [file, arg], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  box.pids.push(child.pid);
  return follow(child, stallMs);
};

// The ticker, with a stall budget of `stallMs` per wait.
function startTicker(box, gaps, { stallMs = 60_000 } = {}) {
  const file = path.join(box.root, 'ticker.mjs');
  fs.writeFileSync(file, TICKER);
  return spawnFollowed(box, file, JSON.stringify(gaps), stallMs);
}

// The stand-in relay, on a database the test has built (the schema is not
// part of what it waits for).
function startStandIn(box, { stallMs = 60_000 } = {}) {
  openDb(box.dbFile).close();
  const file = path.join(box.root, 'relay.mjs');
  fs.writeFileSync(file, STAND_IN);
  const config = {
    from: import.meta.url,
    parts: new URL('./pipeline-parts.mjs', import.meta.url).href,
    db: box.dbFile,
    data: path.join(box.root, 'data'),
    ws: path.join(box.root, 'ws'),
    text: box.text,
    manual: MANUAL,
  };
  return spawnFollowed(box, file, JSON.stringify(config), stallMs);
}

/**
 * Follows a child's phases on its stdout and exit events. `phase(name)`
 * resolves that phase's line; it rejects at once when the step fails or the
 * child exits, and after `stallMs` with no new phase (not a total budget: a
 * slow host that keeps moving passes), naming the last phase, its age and a
 * load sample of this host. `phase(name, stallMs)` sets a budget for that one
 * wait.
 */
function follow(child, stallMs) {
  const seen = new Map();
  let last = { phase: '(spawned)', at: Date.now() };
  let problem = null;
  let killed = false;
  let buffer = '';
  let err = '';
  const waiters = new Set();
  let stallTimer = null;

  const settle = () => {
    for (const waiter of [...waiters]) {
      if (seen.has(waiter.name)) {
        waiters.delete(waiter);
        waiter.resolve(seen.get(waiter.name));
      } else if (problem) {
        waiters.delete(waiter);
        waiter.reject(problem);
      }
    }
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = null;
    if (!waiters.size || problem) return;
    const budget = Math.min(...[...waiters].map((waiter) => waiter.stallMs));
    stallTimer = setTimeout(() => {
      const age = ((Date.now() - last.at) / 1000).toFixed(1);
      const waiting = [...waiters].map((waiter) => waiter.name).join(', ');
      problem = new Error(`the stand-in relay stalled waiting for phase ${waiting}: no new phase for ${budget / 1000} s; last phase "${last.phase}" ${age} s ago; ${sampleOfHost()}; stderr: ${err.trim() || '(none)'}`);
      settle();
    }, Math.max(0, last.at + budget - Date.now()));
  };

  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.failed) {
        problem ||= new Error(`the stand-in relay's step ${entry.failed} after phase "${last.phase}": ${JSON.stringify(entry.error)}; stderr: ${err.trim() || '(none)'}`);
      } else if (entry.phase) {
        last = { phase: entry.phase, at: Date.now() };
        seen.set(entry.phase, entry);
      }
    }
    settle();
  });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => {
    if (!killed) problem ||= new Error(`the stand-in relay ended (${code === null ? `signal ${signal}` : `code ${code}`}) after phase "${last.phase}"; stderr: ${err.trim() || '(none)'}`);
    settle();
    resolve();
  }));

  const spawnedAt = Date.now();
  const times = {};
  child.stdout.on('data', () => {
    for (const name of seen.keys()) times[name] ??= Date.now() - spawnedAt;
  });
  return {
    child,
    exited,
    // ms from the spawn to each phase seen, for the test's diagnostics.
    timings: () => ({ ...times }),
    phase: (name, budget = stallMs) => new Promise((resolve, reject) => {
      waiters.add({ name, stallMs: budget, resolve, reject });
      settle();
    }),
    kill() {
      killed = true;
      for (const waiter of waiters) waiter.reject(new Error('the stand-in relay was killed by the test'));
      waiters.clear();
      if (stallTimer) clearTimeout(stallTimer);
      child.kill('SIGKILL');
      return exited;
    },
  };
}

test('the stand-in relay\'s wait: a slow start passes while phases keep coming, and fails fast, naming the phase, when they stop', async (t) => {
  // Four 1 s gaps under a 2.5 s stall budget: past the budget in total, never
  // stalled.
  const moving = scratch(t);
  const slow = startTicker(moving, [1_000, 1_000, 1_000, 1_000]);
  await slow.phase('up');
  const begun = Date.now();
  const last = await slow.phase('p4', 2_500);
  assert.ok(Date.now() - begun > 2_500, 'longer in total than the stall budget');
  assert.ok(last.pid > 0);
  await slow.kill();

  // A 10 s gap under a 1 s budget for that wait: it fails at its budget,
  // naming the phase. "At its budget" is measured against a second timer of
  // twice the budget, started in the same tick as the wait: timers of one
  // process fire in the order they are due, however late the host runs them,
  // so the wait's own timer ended it only if that second timer has not fired
  // yet (and the 10 s gap, five times further off, has not ended either).
  const stuck = scratch(t);
  const stalled = startTicker(stuck, [0, 10_000]);
  await stalled.phase('p1');
  let twiceTheBudget = false;
  const yardstick = setTimeout(() => { twiceTheBudget = true; }, 2_000);
  t.after(() => clearTimeout(yardstick));
  await assert.rejects(stalled.phase('p2', 1_000), (error) => {
    assert.match(error.message, /waiting for phase p2: no new phase for 1 s; last phase "p1" \d+\.\d s ago; loadavg [\d./]+, freemem \d+ MB/);
    return true;
  });
  assert.equal(twiceTheBudget, false, 'the wait failed later than its own stall budget');
  assert.equal('p2' in stalled.timings(), false, 'the wait ended with the ticker\'s gap, not at its stall budget');
  clearTimeout(yardstick);
  await stalled.kill();
});

test('the stand-in relay\'s wait: a step that fails is told at once, not after the stall budget', async (t) => {
  const box = scratch(t, { command: [path.join(os.tmpdir(), 'oar-no-such-program-here', 'missing.exe')] });
  const relay = startStandIn(box);
  await relay.phase('triggered');
  const from = Date.now();
  await assert.rejects(relay.phase('started'), (error) => {
    assert.match(error.message, /step failed after phase "triggered": \{"code":"\w+","message":/);
    return true;
  });
  assert.ok(Date.now() - from < 5_000, `told after ${Date.now() - from} ms`);
  await relay.exited;
});

test('a relay killed while its script runs: after the restart the old copy is gone and exactly one runs', async (t) => {
  const box = scratch(t);
  const relay = startStandIn(box);
  const started = await relay.phase('started');
  t.diagnostic(`stand-in phases (ms from spawn): ${JSON.stringify(relay.timings())}`);
  const [one] = await until(() => (box.starts().length === 1 ? box.starts() : null), 'the first copy');
  assert.equal(one.leader, started.pid);

  await relay.kill();
  if (process.platform === 'win32') { // host-platform: the real job object (Windows) or the real POSIX process tree is under test
    // Its job object closes with the relay: the tree ends at once.
    await until(() => goneBoth(one), 'the killed relay\'s job object to end its script');
  } else {
    assert.ok(alive(one.leader), 'on POSIX the script outlives the relay that started it');
  }

  const db = openDb(box.dbFile);
  t.after(() => db.close());
  const second = partsOn(db, box);
  const restarted = Date.now();
  second.recover();
  await until(() => {
    const found = stepA(second, started.runId);
    return found?.attempt === 2 && found.state === 'running' && box.starts().length === 2 ? found : null;
  }, 'the new attempt');
  // The new attempt follows the kill of the old tree, not the 30 s look for an orphan.
  const tookMs = Date.now() - restarted;
  t.diagnostic(`restart to the new attempt: ${tookMs} ms`);
  assert.ok(tookMs < PIPELINE_SCRIPT_LIMITS.orphanPollMs / 2, `the new attempt came ${tookMs} ms after the restart`);
  assert.ok(goneBoth(one), 'the old copy and its child are gone');
  const lost = rowOf(second, started.runId, started.stepId);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
  // POSIX: ended by its stored pid and start time (gone at once, or within the short looks after the kill).
  assert.match(lost.error.message, process.platform === 'win32' ? /its process is gone/ : /\(pid \d+\) were ended/); // host-platform: how the real host ended the old tree
  assert.deepEqual(copiesAlive(box), [box.starts()[1]], 'exactly one copy runs');
  await endRun(second, started.runId, box);
});

test('a restart finds the stored pid on a process that started at another time: it is not ended, nothing else starts, the step keeps the GPU', async (t) => {
  const box = scratch(t);
  const db = openDb(box.dbFile);
  t.after(() => db.close());
  const first = partsOn(db, box);
  const { runId, step } = await startRun(first, db, box.text);
  const [one] = await until(() => (box.starts().length === 1 ? box.starts() : null), 'the first copy');
  first.dispose();
  await until(() => goneBoth(one), 'the first copy to end');

  // Another process now has the pid the step stored (as after a reboot).
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  box.pids.push(bystander.pid);
  await until(() => alive(bystander.pid), 'the bystander');
  const state = handlerOf(db, step.id);
  db.prepare('UPDATE pipeline_steps SET handler_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...state, pid: bystander.pid, startedAt: `${String(state.startedAt).split(':')[0]}:another start` }), step.id);

  const second = partsOn(db, box);
  second.recover();
  const held = await until(() => {
    const found = stepA(second, runId);
    return /started at another time/.test(found?.waitReason || '') ? found : null;
  }, 'the step to wait on the pid');
  assert.deepEqual([held.id, held.attempt, held.state], [step.id, 1, 'running']);
  // Long enough for a kill or a start to show.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.ok(alive(bystander.pid), 'the process with that pid was not ended');
  assert.equal(box.starts().length, 1, 'no second copy started');
  assert.deepEqual(second.resources().line().map((entry) => [entry.stepId, entry.granted]), [[step.id, true]]);

  second.engine().controlRun(runId, { action: 'cancel', actor: OWNER });
  second.dispose();
  assert.ok(alive(bystander.pid), 'a cancel does not end it either');
  bystander.kill('SIGKILL');
  await until(() => !alive(bystander.pid), 'the bystander to end');
});
