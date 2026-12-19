import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';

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

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-script-restart-'));
  fs.mkdirSync(path.join(root, 'ws', 'work'), { recursive: true });
  fs.writeFileSync(path.join(root, 'leader.mjs'), LEADER);
  const pids = [];
  t.after(() => {
    // Only the pids this test recorded, never by pattern.
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });
  const starts = path.join(root, 'starts.jsonl');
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
    `    command: [${JSON.stringify(process.execPath)}, ${JSON.stringify(path.join(root, 'leader.mjs'))}, ${JSON.stringify(starts)}]`,
    '    outputs: [{ name: n, type: number }]',
    '---',
    '',
  ].join('\n');
  return {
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
  };
}

const partsOn = (db, box) => createPipelineParts({
  db,
  selfRelayId: () => 'relay-a',
  dataDir: path.join(box.root, 'data'),
  workspaceRoot: () => path.join(box.root, 'ws'),
  logger: QUIET,
});

const openDb = (file) => {
  const db = new Database(file);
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

test('a relay killed while its script runs: after the restart the old copy is gone and exactly one runs', async (t) => {
  const box = scratch(t);
  // The relay that crashes: a process of its own, killed without a shutdown.
  const standIn = path.join(box.root, 'relay.mjs');
  fs.writeFileSync(standIn, [
    "import { createRequire } from 'node:module';",
    'const c = JSON.parse(process.argv[2]);',
    "const Database = createRequire(c.from)('better-sqlite3');",
    'const { applySchema } = await import(c.schema);',
    'const { createPipelineParts } = await import(c.parts);',
    'const db = new Database(c.db);',
    'applySchema(db);',
    "const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', dataDir: c.data, workspaceRoot: () => c.ws, logger: { warn() {}, log() {} } });",
    'parts.recover();',
    "parts.service().create({ kind: 'person' }, { text: c.text, state: 'active' });",
    "const { runId } = parts.engine().trigger({ pipeline: 'gpu', source: c.manual, inputs: { id: 'one' } });",
    "const read = db.prepare(\"SELECT id, handler_json FROM pipeline_steps WHERE run_id = ? AND segment = 'a' AND superseded_at IS NULL\");",
    'const poll = setInterval(() => {',
    '  const row = read.get(runId);',
    "  const state = row ? JSON.parse(row.handler_json || '{}') : {};",
    '  if (!state.startedAt) return;',
    '  clearInterval(poll);',
    "  process.stdout.write(JSON.stringify({ runId, stepId: row.id, pid: state.pid }) + '\\n');",
    '}, 100);',
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  const config = {
    from: import.meta.url,
    schema: new URL('../db-schema.mjs', import.meta.url).href,
    parts: new URL('./pipeline-parts.mjs', import.meta.url).href,
    db: box.dbFile,
    data: path.join(box.root, 'data'),
    ws: path.join(box.root, 'ws'),
    text: box.text,
    manual: MANUAL,
  };
  const relay = spawn(process.execPath, [standIn, JSON.stringify(config)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  box.pids.push(relay.pid);
  let out = '';
  let err = '';
  relay.stdout.on('data', (chunk) => { out += chunk; });
  relay.stderr.on('data', (chunk) => { err += chunk; });
  const exited = new Promise((resolve) => relay.on('exit', resolve));
  const started = await until(() => {
    if (relay.exitCode !== null) throw new Error(`the stand-in relay ended: ${err}`);
    const line = out.split('\n').find((entry) => entry.startsWith('{"runId"'));
    return line ? JSON.parse(line) : null;
  }, 'the stand-in relay\'s script');
  const [one] = await until(() => (box.starts().length === 1 ? box.starts() : null), 'the first copy');
  assert.equal(one.leader, started.pid);

  relay.kill('SIGKILL');
  await exited;
  if (process.platform === 'win32') { // host-platform: the real job object (Windows) or the real POSIX process tree is under test
    // Its job object closes with the relay: the tree ends at once.
    await until(() => goneBoth(one), 'the killed relay\'s job object to end its script');
  } else {
    assert.ok(alive(one.leader), 'on POSIX the script outlives the relay that started it');
  }

  const db = openDb(box.dbFile);
  t.after(() => db.close());
  const second = partsOn(db, box);
  second.recover();
  await until(() => {
    const found = stepA(second, started.runId);
    return found?.attempt === 2 && found.state === 'running' && box.starts().length === 2 ? found : null;
  }, 'the new attempt');
  assert.ok(goneBoth(one), 'the old copy and its child are gone');
  const lost = rowOf(second, started.runId, started.stepId);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
  // POSIX: ended by its stored pid and start time (gone at once, or found gone at the next look).
  assert.match(lost.error.message, process.platform === 'win32' ? /its process is gone/ : /\(pid \d+\) (were ended|has ended since)/); // host-platform: how the real host ended the old tree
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
