import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineResources } from './pipeline-resources.mjs';
import { PIPELINE_HOLDOVER_WAIT } from './pipeline-script-holdover.mjs';
import { scriptPaths } from './pipeline-script-runner.mjs';
import {
  PIPELINE_SCRIPTS_OFF,
  PIPELINE_SCRIPT_LIMITS,
  createPipelineScripts,
  fileInputPorts,
  fillPlaceholders,
  readInputPorts,
  resolveExecutor,
  runMarker,
  scriptRelayName,
  upstreamOf,
} from './pipeline-scripts.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { tagPrincipal } from './relay-principal.mjs';

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');
const SHA = 'ab'.repeat(32);

const gpuText = (key, { relay = '', timeout = 0, skip = false } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'inputs:',
  '  - { name: id, type: text }',
  ...(relay ? ['executor:', `  relay: ${relay}`] : ['executor:', '  cwd: "work/{{inputs.id}}"']),
  'segments:',
  '  a:',
  '    type: script',
  '    needs: [gpu]',
  '    inputs: { id: inputs.id }',
  '    command: ["python", "a.py", "{{inputs.id}}", "{{run.marker}}", "{{run.id}}"]',
  ...(timeout ? [`    timeout_minutes: ${timeout}`] : []),
  ...(skip ? ['    failure: { skip: true }'] : []),
  '    outputs: [{ name: n, type: number }, { name: mesh, type: file, required: false }]',
  '  b:',
  '    type: script',
  // b takes the id too: the pipeline's executor cwd reads the step's own inputs.
  '    inputs: { n: a.n, id: inputs.id }',
  '    command: ["python", "b.py", "{{inputs.n}}", "{{a.n}}"]',
  '---',
  '',
);

const flush = async (engine) => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await engine?.idle();
  }
};

// The fake processes: pid → { at (its start time), alive }; a kill ends one.
function fakeProbe() {
  const procs = new Map();
  const killed = [];
  return {
    procs,
    killed,
    alive: (pid) => !!procs.get(pid)?.alive,
    startedAt: async (pid) => (procs.get(pid)?.alive ? procs.get(pid).at : null),
    killTree: async (pid) => {
      killed.push(pid);
      if (procs.get(pid)) procs.get(pid).alive = false;
      return true;
    },
  };
}

// The fake runner: records each start; the test ends a script by hand. Its
// processes live in `probe` from the start until the script ends.
function fakeRunner(probe = fakeProbe()) {
  const calls = [];
  // A test may hold the launch: runScript then returns only once `release()` is called.
  let gate = null;
  const holdLaunch = () => {
    let release;
    gate = new Promise((ok) => { release = ok; });
    return () => { gate = null; release(); };
  };
  const runScript = async (options) => {
    if (gate) await gate;
    const call = { options, killed: null, pid: 4000 + calls.length + 1 };
    let resolve;
    call.done = new Promise((ok) => { resolve = ok; });
    call.end = (result) => {
      if (probe.procs.get(call.pid)) probe.procs.get(call.pid).alive = false;
      resolve(result);
    };
    call.kill = (reason) => {
      call.killed = reason;
      // A slow exit: the stop is asked, the process ends only with call.end().
      if (!self.slowKill) call.end({ ok: false, code: 'cancelled', message: 'the script was stopped' });
    };
    calls.push(call);
    if (options.command?.[0] === 'refuse') return { ok: false, code: 'cwd_refused', message: 'the working directory is outside' };
    probe.procs.set(call.pid, { at: `t${call.pid}`, alive: true });
    // As the real runner: the pid is told before anything else is awaited.
    options.onSpawn?.(call.pid);
    // A launch that never returns after the spawn (the job assign on Windows hangs, the relay dies).
    if (self.hangAfterSpawn) await new Promise(() => {});
    // The handle asks call.kill when it is used, so a test may swap in a slow exit.
    return { ok: true, pid: call.pid, cwd: `/ws/${options.cwd || ''}`, paths: {}, done: call.done, kill: (reason) => call.kill(reason) };
  };
  const self = { calls, runScript, probe, holdLaunch, slowKill: false, hangAfterSpawn: false, last: () => calls.at(-1) };
  return self;
}

// The files a relay keeps across a restart (the restart records of tickets), in memory.
function memoryFs() {
  const files = new Map();
  const key = (file) => String(file).replaceAll('\\', '/');
  const missing = (file) => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  return {
    files,
    mkdirSync() {},
    writeFileSync: (file, data) => { files.set(key(file), String(data)); },
    readFileSync: (file) => {
      if (!files.has(key(file))) throw missing(file);
      return files.get(key(file));
    },
    rmSync: (file) => { files.delete(key(file)); },
    readdirSync: (dir) => [...files.keys()].filter((file) => file.startsWith(`${key(dir)}/`)).map((file) => file.slice(key(dir).length + 1)),
  };
}

// One relay: its db, pipelines, engine, GPU line and script steps on shared fake timers.
function relay({ name = 'home', texts = [], registry = null, client = () => null, clock, runner = fakeRunner(), selfRelayId = 'relay-a', dataDir = '/data', workspaceRoot = '/ws', logSecrets, readLogTail, checkInputs = null, placeInputs = null } = {}) {
  const disk = memoryFs();
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId, now: clock.now, randomId, logger: QUIET });
  for (const text of texts) pipelines.create(OWNER, { text, state: 'active' });
  const bus = createPipelineEventBus({ now: clock.now, logger: QUIET });
  const r = { db, pipelines, runner, name, disk };
  r.build = () => {
    const engine = createPipelineEngine({
      db, pipelines, selfRelayId, bus, cards: null, emit: () => {}, onChange: () => {}, now: clock.now, randomId, timers: clock.timers, logger: QUIET,
    });
    let scripts = null;
    const resources = createPipelineResources({
      db,
      relayKey: () => selfRelayId,
      now: clock.now,
      logger: QUIET,
      onFreed: () => {
        engine.poke();
        scripts?.serveTickets();
      },
    });
    scripts = createPipelineScripts({
      db, engine, resources, dataDir, workspaceRoot: () => workspaceRoot, registry, client, selfName: () => r.name,
      timers: clock.timers, now: clock.now, logger: QUIET, runScript: runner.runScript, processProbe: runner.probe, holdoverFs: disk, logSecrets, readLogTail, checkInputs, placeInputs,
    });
    engine.registerHandler('script', scripts.handler);
    engine.use(scripts.hooks);
    Object.assign(r, { engine, resources, scripts });
    return r;
  };
  r.build();
  r.start = async (pipeline, inputs = { id: 'one' }) => {
    const answer = r.engine.trigger({ pipeline, source: MANUAL, inputs });
    await flush(r.engine);
    return answer.runId;
  };
  r.step = (runId, segment) => [...r.engine.readRun(runId).steps].reverse().find((step) => step.segment === segment);
  r.restart = async () => {
    r.scripts.close();
    r.engine.close();
    r.build();
    r.resources.sweep();
    r.scripts.restoreTickets();
    r.engine.recover();
    await flush(r.engine);
  };
  // A crash: no shutdown, so the scripts it ran keep running.
  r.crash = async () => {
    r.engine.close();
    clock.drop();
    r.build();
    r.resources.sweep();
    r.scripts.restoreTickets();
    r.engine.recover();
    await flush(r.engine);
  };
  return r;
}

function fakeClock() {
  let now = Date.parse('2026-12-18T08:00:00.000Z');
  const due = [];
  const clock = {
    now: () => now,
    // A crash: every pending timer of the old process is gone.
    drop: () => { for (const entry of due) entry.done = true; },
    timers: {
      setTimeout: (fn, ms) => {
        const entry = { fn, at: now + ms, done: false };
        due.push(entry);
        return entry;
      },
      clearTimeout: (entry) => { if (entry) entry.done = true; },
      setInterval: () => null,
      clearInterval: () => {},
    },
    async tick(ms, ...relays) {
      const until = now + ms;
      for (;;) {
        const next = due.filter((entry) => !entry.done && entry.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = Math.max(now, next.at);
        next.done = true;
        next.fn();
        for (const r of relays) await flush(r.engine);
      }
      now = until;
      for (const r of relays) await flush(r.engine);
    },
  };
  return clock;
}

test('placeholders: inputs, upstream ports, run fields and refs fill; unknown names stay and are told once', () => {
  const scope = {
    inputs: { id: 'one', n: 3, list: ['x', 'y'], ref: { relay: 'this', path: '/ws/a.png' }, deep: { k: [10, 20] } },
    upstream: { a: { n: 7, mesh: { relay: 'this', path: '/ws/m.glb' }, shots: [{ relay: 'this', path: '/ws/1.png' }, { relay: 'this', path: '/ws/2.png' }], mixed: [{ relay: 'this', path: '/ws/1.png' }, 'raw'] }, b: {} },
    run: { id: 'run_1', marker: 'gpu#4' },
  };
  const filled = fillPlaceholders(
    ['tool', '{{inputs.id}}', '--n={{ inputs.n }}', '{{inputs.list}}', '{{inputs.ref}}', '{{inputs.deep.k.1}}', '{{a.n}}', '{{a.mesh}}', '{{a.shots}}', '{{a.mixed}}', '{{run.id}}/{{run.marker}}', { keep: '{{inputs.id}}' }, 5],
    scope,
  );
  assert.deepEqual(filled.value, ['tool', 'one', '--n=3', '["x","y"]', '/ws/a.png', '20', '7', '/ws/m.glb', '/ws/1.png\n/ws/2.png', '[{"relay":"this","path":"/ws/1.png"},"raw"]', 'run_1/gpu#4', { keep: 'one' }, 5]);
  assert.deepEqual(filled.problems, []);
  const bad = fillPlaceholders(['{{nope}}', '{{inputs.missing}}', '{{b.x}}', '{{run.seq}}', '{{secret.key}}', '{{nope}}', '{{inputs}}'], scope);
  assert.deepEqual(bad.value, ['{{nope}}', '{{inputs.missing}}', '{{b.x}}', '{{run.seq}}', '{{secret.key}}', '{{nope}}', '{{inputs}}']);
  assert.deepEqual(bad.problems.map((problem) => [problem.name, problem.message]), [
    ['nope', '{{nope}} names no input, upstream port or run field'],
    ['inputs.missing', '{{inputs.missing}} has no value'],
    ['b.x', '{{b.x}} has no value'],
    ['run.seq', '{{run.seq}} names no input, upstream port or run field'],
    ['secret.key', "secrets are filled only in an http segment's url, headers and body"],
    ['inputs', '{{inputs}} names no input, upstream port or run field'],
  ]);
  // Filled text is not read again.
  assert.deepEqual(fillPlaceholders(['{{inputs.id}}'], { inputs: { id: '{{inputs.id}}' } }).value, ['{{inputs.id}}']);
  assert.equal(runMarker({ pipelineKey: 'gpu', seq: 4 }), 'gpu#4');
});

test('placeholders: a default fills a missing or empty value in a command, an arg and a cwd; never a wrong name or a secret', () => {
  const scope = { inputs: { blank: '', zero: 0, no: false, list: [] }, upstream: { a: {} }, run: { id: 'run_1', marker: 'gpu#4' } };
  const filled = fillPlaceholders(
    ['tool {{ inputs.absent | default: "all" }}', '--out={{a.mesh|default:"none"}}', '{{ inputs.blank | default: "x y" }}', '{{ inputs.list | default: "[]" }}', '{{ inputs.zero | default: "x" }}', '{{ inputs.no | default: "x" }}'],
    scope,
  );
  assert.deepEqual(filled, { value: ['tool all', '--out=none', 'x y', '[]', '0', 'false'], problems: [], used: ['inputs.absent', 'a.mesh', 'inputs.blank', 'inputs.list', 'inputs.zero', 'inputs.no'] });
  assert.equal(fillPlaceholders('/work/{{ inputs.slug | default: "shared" }}', scope).value, '/work/shared');
  const bad = fillPlaceholders(['{{ nope.x | default: "x" }}', '{{ run.seq | default: "x" }}', '{{ secret.KEY | default: "x" }}', `{{ inputs.blank | default: "${'y'.repeat(201)}" }}`], scope, { secret: () => 'v' });
  assert.deepEqual(bad.value, ['{{ nope.x | default: "x" }}', '{{ run.seq | default: "x" }}', '{{ secret.KEY | default: "x" }}', `{{ inputs.blank | default: "${'y'.repeat(201)}" }}`]);
  assert.deepEqual(bad.problems.map((problem) => [problem.code, problem.name, problem.message]), [
    ['placeholder', 'nope.x', '{{nope.x}} names no input, upstream port or run field'],
    ['placeholder', 'run.seq', '{{run.seq}} names no input, upstream port or run field'],
    ['placeholder', 'secret.KEY', '{{ secret.KEY }}: a secret takes no default'],
    ['placeholder', 'inputs.blank', '{{ inputs.blank }}: the default is longer than 200 characters'],
  ]);
});

test('upstream outputs: the current succeeded step in the item scope or an enclosing one', () => {
  const rows = [
    { segment: 'a', item_key: '', state: 'succeeded', outputs_json: '{"n":1}' },
    { segment: 'b', item_key: 'x', state: 'succeeded', outputs_json: '{"m":2}', superseded_at: '2026-12-18' },
    { segment: 'b', item_key: 'x', state: 'succeeded', outputs_json: '{"m":3}' },
    { segment: 'c', item_key: '', state: 'failed', outputs_json: '{"z":1}' },
  ];
  const model = { segments: { a: {}, b: {}, c: {}, d: {} } };
  assert.deepEqual(upstreamOf(rows, model, 'x/y'), { a: { n: 1 }, b: { m: 3 }, c: {}, d: {} });
  assert.deepEqual(upstreamOf(rows, model, ''), { a: { n: 1 }, b: {}, c: {}, d: {} });
});

test('which relay: the segment\'s relay, else its executor\'s, else this relay', () => {
  const model = { executor: { relay: 'box', cwd: 'w' }, segments: { a: { relay: 'gpu-box' }, b: { executor: { cwd: 'x', relay: '' } }, c: {} } };
  assert.equal(scriptRelayName(model, 'a'), 'gpu-box');
  assert.equal(scriptRelayName(model, 'b'), 'box');
  assert.equal(resolveExecutor(model, 'b').cwd, 'x');
  assert.equal(scriptRelayName({ segments: { c: {} } }, 'c'), 'this');
});

test('a script step here: filled command and cwd, its handler state, its result and the next step\'s placeholders', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu')], clock });
  const runId = await home.start('gpu');
  const first = home.runner.last();
  const seq = home.engine.readRun(runId).run.seq;
  assert.deepEqual(first.options.command, ['python', 'a.py', 'one', `gpu#${seq}`, runId]);
  assert.equal(first.options.cwd, 'work/one');
  assert.equal(first.options.workspaceRoot, '/ws');
  assert.equal(first.options.dataDir, '/data');
  assert.equal(first.options.runId, runId);
  assert.deepEqual(first.options.inputs, { id: 'one' });
  assert.deepEqual(first.options.ports.map((port) => port.name), ['n', 'mesh']);
  const a = home.step(runId, 'a');
  assert.equal(first.options.stepId, a.id);
  assert.equal(a.state, 'running');
  assert.deepEqual(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(a.id).handler_json && JSON.parse(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(a.id).handler_json), { where: 'here', pid: 4001, cwd: '/ws/work/one', startedAt: 't4001' });
  first.end({ ok: true, outputs: { n: 7 } });
  await flush(home.engine);
  assert.equal(home.step(runId, 'a').state, 'succeeded');
  assert.deepEqual(home.runner.last().options.command, ['python', 'b.py', '7', '7']);
  home.runner.last().end({ ok: true, outputs: {} });
  await flush(home.engine);
  assert.equal(home.engine.readRun(runId).run.state, 'succeeded');
  assert.deepEqual(home.resources.line(), [], 'the GPU slot is free again');
});

test('a placeholder problem or a runner refusal fails the step before anything runs', async () => {
  const clock = fakeClock();
  const text = gpuText('gpu').replace('"{{run.id}}"', '"{{run.nope}}"');
  const home = relay({ texts: [text], clock });
  const runId = await home.start('gpu');
  assert.equal(home.runner.calls.length, 0);
  const a = home.step(runId, 'a');
  assert.equal(a.state, 'failed');
  assert.equal(a.error.code, 'placeholder');
  assert.match(a.error.message, /\{\{run\.nope\}\} names no input, upstream port or run field/);
  assert.deepEqual(home.resources.line(), [], 'a failed step frees its slot');

  const refused = relay({ texts: [gpuText('gpu').replace('["python", "a.py"', '["refuse", "a.py"')], clock });
  const second = await refused.start('gpu');
  assert.deepEqual([refused.step(second, 'a').state, refused.step(second, 'a').error.code], ['failed', 'cwd_refused']);
});

test('the GPU line across runs: one step at a time, in order; a paused run is passed over; the wait reason shows', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu1'), gpuText('gpu2'), gpuText('gpu3')], clock });
  const run1 = await home.start('gpu1');
  const run2 = await home.start('gpu2');
  const run3 = await home.start('gpu3');
  assert.equal(home.runner.calls.length, 1);
  assert.equal(home.step(run1, 'a').state, 'running');
  assert.deepEqual([home.step(run2, 'a').state, home.step(run2, 'a').waitReason], ['waiting', 'waiting for GPU (2nd in line)']);
  assert.deepEqual([home.step(run3, 'a').state, home.step(run3, 'a').waitReason], ['waiting', 'waiting for GPU (3rd in line)']);

  // A paused run keeps its place but is passed over.
  home.engine.controlRun(run2, { action: 'pause', actor: OWNER });
  await flush(home.engine);
  home.runner.calls[0].end({ ok: true, outputs: { n: 1 } });
  await flush(home.engine);
  assert.equal(home.step(run1, 'a').state, 'succeeded');
  // run1's b needs no GPU and runs.
  assert.equal(home.step(run1, 'b').state, 'running');
  assert.equal(home.step(run3, 'a').state, 'running', 'the 3rd goes ahead of the paused 2nd');
  assert.notEqual(home.step(run2, 'a').state, 'running');
  home.engine.controlRun(run2, { action: 'resume', actor: OWNER });
  await flush(home.engine);
  assert.notEqual(home.step(run2, 'a').state, 'running', 'one holder at a time');
  home.runner.calls.find((call) => call.options.stepId === home.step(run3, 'a').id).end({ ok: true, outputs: { n: 3 } });
  await flush(home.engine);
  assert.equal(home.step(run2, 'a').state, 'running', 'the slot went to the 2nd when the 3rd ended');
});

test('timeout and cancel here end the process tree; a restart fails the attempt as lost_on_restart', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu', { timeout: 1 }), gpuText('other')], clock });
  const runId = await home.start('gpu');
  const call = home.runner.last();
  await clock.tick(60_000, home);
  assert.equal(call.killed, 'cancelled', 'the process tree is ended');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', 'timeout']);
  assert.match(a.error.message, /1 min timeout/);
  assert.deepEqual(home.resources.line(), []);

  const other = await home.start('other');
  const running = home.runner.last();
  home.engine.controlRun(other, { action: 'cancel', actor: OWNER });
  await flush(home.engine);
  assert.equal(running.killed, 'cancelled');
  assert.deepEqual(home.resources.line(), []);

  const third = await home.start('other', { id: 'two' });
  assert.equal(home.step(third, 'a').state, 'running');
  await home.restart();
  const lost = home.engine.readRun(third).steps.find((step) => step.segment === 'a' && step.attempt === 1);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
});

test('failure.skip: a script past its timeout is stopped as a failed one would be; a late exit changes nothing', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu', { timeout: 1, skip: true })], clock });
  home.runner.slowKill = true;
  const runId = await home.start('gpu');
  const call = home.runner.last();
  await clock.tick(60_000, home);
  assert.equal(call.killed, 'cancelled', 'the stop is asked as for a failed step');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code, a.error.after, a.outputs], ['skipped', 'timeout', 'failure', null]);
  // The process ends late with outputs: the skipped row keeps its error, nothing reads them.
  call.end({ ok: true, outputs: { n: 7 } });
  await clock.tick(1_000, home);
  const after = home.engine.readRun(runId);
  assert.deepEqual(after.steps.map((step) => [step.segment, step.state]), [['a', 'skipped'], ['b', 'skipped']]);
  assert.deepEqual([after.steps[0].error.code, after.steps[0].outputs], ['timeout', null]);
  assert.equal(home.runner.calls.length, 1, 'b never starts');
  assert.deepEqual([after.run.state, after.run.skippedAfterFailure], ['succeeded', 1]);
});

const handlerOf = (r, stepId) => JSON.parse(r.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(stepId).handler_json);
const rowOf = (r, runId, stepId) => r.engine.readRun(runId).steps.find((step) => step.id === stepId);
const gpuLine = (r) => r.resources.line().map((entry) => [entry.stepId, entry.granted]);

test('a crash while a script runs here: pid and start time match, so its tree is ended, the GPU freed and a new attempt runs; a second boot does nothing more', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu')], clock });
  const runId = await home.start('gpu');
  const first = home.step(runId, 'a');
  assert.equal(handlerOf(home, first.id).startedAt, 't4001');
  await home.crash();
  assert.deepEqual(home.runner.probe.killed, [4001]);
  const lost = rowOf(home, runId, first.id);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
  assert.match(lost.error.message, /\(pid 4001\) were ended/);
  const again = home.step(runId, 'a');
  assert.deepEqual([again.attempt, again.state], [2, 'running']);
  assert.deepEqual(gpuLine(home), [[again.id, true]], 'the GPU went from the ended run to the new attempt');
  assert.equal(home.runner.calls.length, 2);
  home.runner.last().end({ ok: true, outputs: { n: 1 } });
  await flush(home.engine);
  home.runner.last().end({ ok: true, outputs: {} });
  await flush(home.engine);
  assert.equal(home.engine.readRun(runId).run.state, 'succeeded');
  // A second boot: nothing to restore, nothing ended again, nothing started.
  await home.crash();
  assert.deepEqual(home.runner.probe.killed, [4001]);
  assert.equal(home.runner.calls.length, 3);
  assert.equal(home.engine.readRun(runId).run.state, 'succeeded');
});

// A tree ended at the restart that takes a moment to exit (a killed leader counts as alive until it is reaped).
const lingering = (probe) => {
  probe.killTree = async (pid) => {
    probe.killed.push(pid);
    return true;
  };
};

test('a crash, and the tree it ends takes a moment to exit: the new attempt follows within the short looks, not after the orphan look', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu')], clock });
  const runId = await home.start('gpu');
  const first = home.step(runId, 'a');
  lingering(home.runner.probe);
  await home.crash();
  assert.deepEqual(home.runner.probe.killed, [4001]);
  assert.match(home.step(runId, 'a').waitReason, /\(pid 4001\) was ended after the restart; waiting for it to exit/);
  await clock.tick(PIPELINE_SCRIPT_LIMITS.exitPollMs * 3, home);
  assert.equal(home.runner.calls.length, 1, 'no second copy while the first lives');
  home.runner.probe.procs.get(4001).alive = false;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.exitPollMs, home);
  const lost = rowOf(home, runId, first.id);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
  assert.match(lost.error.message, /\(pid 4001\) were ended/);
  assert.deepEqual([home.step(runId, 'a').attempt, home.step(runId, 'a').state], [2, 'running']);
  assert.deepEqual(gpuLine(home), [[home.step(runId, 'a').id, true]]);
});

test('a crash, and the tree it ends outlives the short looks: the step keeps the GPU and is looked at like an orphan', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu')], clock });
  const runId = await home.start('gpu');
  const first = home.step(runId, 'a');
  lingering(home.runner.probe);
  await home.crash();
  await clock.tick(PIPELINE_SCRIPT_LIMITS.exitWaitMs, home);
  home.runner.probe.procs.get(4001).alive = false;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.exitPollMs, home);
  assert.deepEqual([home.step(runId, 'a').id, home.step(runId, 'a').state], [first.id, 'running'], 'past the short looks, the next look is the orphan look');
  assert.deepEqual(gpuLine(home), [[first.id, true]]);
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs, home);
  assert.match(rowOf(home, runId, first.id).error.message, /\(pid 4001\) were ended/);
  assert.deepEqual([home.step(runId, 'a').attempt, home.step(runId, 'a').state], [2, 'running']);
});

test('a crash, then the pid belongs to another process: nothing is killed, the step keeps the GPU and waits; a second boot changes nothing; once that pid ends the line moves on', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu'), gpuText('gpu2')], clock });
  const runId = await home.start('gpu');
  const first = home.step(runId, 'a');
  home.runner.probe.procs.set(4001, { at: 'another start', alive: true });
  await home.crash();
  assert.deepEqual(home.runner.probe.killed, []);
  const held = home.step(runId, 'a');
  assert.deepEqual([held.id, held.state], [first.id, 'running']);
  assert.match(held.waitReason, /pid 4001 now belongs to a process that started at another time, so it was not ended/);
  assert.deepEqual(gpuLine(home), [[first.id, true]]);
  // Another run's GPU step waits behind it; nothing else starts.
  const other = await home.start('gpu2');
  assert.equal(home.step(other, 'a').state, 'waiting');
  assert.equal(home.runner.calls.length, 1);
  await home.crash();
  assert.deepEqual(home.runner.probe.killed, []);
  assert.deepEqual([home.step(runId, 'a').id, home.step(runId, 'a').state], [first.id, 'running']);
  assert.match(home.step(runId, 'a').waitReason, /now belongs to/);
  assert.equal(home.runner.calls.length, 1);
  // That pid ends: the attempt is lost and the GPU goes on, one step at a time.
  home.runner.probe.procs.get(4001).alive = false;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs, home);
  const lost = rowOf(home, runId, first.id);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
  assert.match(lost.error.message, /has ended since/);
  assert.equal(home.runner.calls.length, 2);
  assert.equal(gpuLine(home).filter(([, granted]) => granted).length, 1);
  assert.deepEqual(home.runner.probe.killed, []);
});

test('a crash before the start time was written: nothing is killed and the step waits, past its own timeout too', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('slow', { timeout: 1 })], clock });
  const runId = await home.start('slow');
  const first = home.step(runId, 'a');
  const state = handlerOf(home, first.id);
  delete state.startedAt;
  home.db.prepare('UPDATE pipeline_steps SET handler_json = ? WHERE id = ?').run(JSON.stringify(state), first.id);
  await home.crash();
  assert.match(home.step(runId, 'a').waitReason, /its start time cannot be confirmed \(pid 4001\)/);
  await clock.tick(2 * 60 * 60_000, home);
  assert.deepEqual([home.step(runId, 'a').id, home.step(runId, 'a').state], [first.id, 'running']);
  assert.deepEqual(home.runner.probe.killed, []);
  assert.deepEqual(gpuLine(home), [[first.id, true]]);
  // The owner cancels it: the slot is free.
  home.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
  await flush(home.engine);
  assert.deepEqual(gpuLine(home), []);
});

test('a waiting orphan step ended elsewhere: its next look finds the step over and stops, the pid is not looked at again', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu')], clock });
  const runId = await home.start('gpu');
  home.runner.probe.procs.set(4001, { at: 'another start', alive: true });
  await home.crash();
  const waiting = home.step(runId, 'a');
  assert.match(waiting.waitReason, /now belongs to/);
  // Ended without the handler hearing of it, so its look stays armed.
  home.db.prepare("UPDATE pipeline_steps SET state = 'cancelled' WHERE id = ?").run(waiting.id);
  const { probe } = home.runner;
  const alive = probe.alive;
  let looks = 0;
  probe.alive = (pid) => {
    if (pid === 4001) looks += 1;
    return alive.call(probe, pid);
  };
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs * 3, home);
  assert.equal(looks, 0);
  assert.equal(home.step(runId, 'a').state, 'cancelled');
});

test('a crash and the script\'s process is gone: no kill, the attempt is lost and a new one runs', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu')], clock });
  const runId = await home.start('gpu');
  const first = home.step(runId, 'a');
  home.runner.probe.procs.get(4001).alive = false;
  await home.crash();
  assert.deepEqual(home.runner.probe.killed, []);
  const lost = rowOf(home, runId, first.id);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
  assert.match(lost.error.message, /its process is gone/);
  const again = home.step(runId, 'a');
  assert.deepEqual([again.attempt, again.state], [2, 'running']);
  assert.deepEqual(gpuLine(home), [[again.id, true]]);
});

test('a crash while the launch still runs after the spawn (the job assign on Windows): the pid was stored at the spawn, so the step waits on it and no attempt 2 starts', async () => {
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu')], clock });
  home.runner.hangAfterSpawn = true;
  // Not home.start: its flush waits for the engine to be idle, and this start never returns.
  const { runId } = home.engine.trigger({ pipeline: 'gpu', source: MANUAL, inputs: { id: 'one' } });
  for (let i = 0; i < 50 && !home.runner.calls.length; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const first = home.step(runId, 'a');
  assert.equal(home.runner.calls.length, 1);
  const state = handlerOf(home, first.id);
  assert.deepEqual([state.where, state.pid, state.startedAt], ['here', 4001, undefined], 'stored by onSpawn, before runScript returned');
  home.runner.hangAfterSpawn = false;
  await home.crash();
  const held = home.step(runId, 'a');
  assert.deepEqual([held.id, held.attempt, held.state], [first.id, 1, 'running']);
  assert.match(held.waitReason, /its start time cannot be confirmed \(pid 4001\)/);
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs * 3, home);
  assert.equal(home.runner.calls.length, 1, 'no second copy started');
  assert.deepEqual(home.runner.probe.killed, []);
  assert.deepEqual(gpuLine(home), [[first.id, true]]);
  // The copy ends: the attempt is lost and only then attempt 2 runs.
  home.runner.probe.procs.get(4001).alive = false;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs, home);
  assert.match(rowOf(home, runId, first.id).error.message, /has ended since/);
  assert.equal(home.runner.calls.length, 2);
});

// Two relays: "home" runs the pipeline, "gpu-box" runs its scripts. The
// client of home calls gpu-box's peer route in process with a paired relay's
// principal, as the real client would over HTTP.
// A third relay's script ticket on gpu-box: it holds the GPU while it is granted.
const OTHER_TICKET = 'peer:relay-c:stp_other';

function pair({ permission = 'full', pipelineScripts = true, inbound = null, home: homeOptions = {}, box: boxOptions = {} } = {}) {
  const clock = fakeClock();
  const entry = { id: 'rr_home', relayId: 'relay-a', name: 'home', epoch: 0, pipelineScripts };
  const boxRegistry = { get: (id) => (id === entry.id ? entry : null) };
  const calls = [];
  const box = relay({ name: 'gpu-box', clock, registry: boxRegistry, selfRelayId: 'relay-b', ...boxOptions });
  const client = {
    async request(target, method, path, { body } = {}) {
      calls.push({ target: target.name, method, path, body });
      const req = tagPrincipal({ body: JSON.parse(JSON.stringify(body)) }, { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 });
      const answer = await box.scripts.peer({ req, inbound });
      if (answer.status >= 400) {
        const error = new Error(answer.body?.error || 'refused');
        Object.assign(error, { status: answer.status, remoteBody: answer.body, code: answer.body?.code });
        throw error;
      }
      return answer.body;
    },
  };
  const target = { name: 'gpu-box', permission, inboundOnly: false };
  const registry = { resolve: (name) => (name === 'gpu-box' ? { relay: target } : { error: 'not_found' }) };
  const home = relay({ clock, texts: [gpuText('far', { relay: 'gpu-box' })], registry, client: () => client, ...homeOptions });
  return { clock, home, box, entry, target, calls };
}

test('a pipeline folder is read at each script start here: a change applies to the next step, not to the running one', async () => {
  const clock = fakeClock();
  const root = { root: '/home/dev/pipelines', kind: 'pipeline', workspace: '/ws' };
  const home = relay({ texts: [gpuText('gpu')], clock, workspaceRoot: root });
  const runId = await home.start('gpu');
  const first = home.runner.last();
  assert.deepEqual(first.options.workspaceRoot, { root: '/home/dev/pipelines', kind: 'pipeline', workspace: '/ws' });
  root.root = '/home/dev/other';
  await flush(home.engine);
  assert.equal(home.runner.calls.length, 1);
  assert.equal(home.step(runId, 'a').state, 'running', 'the running step is neither stopped nor started again');
  first.end({ ok: true, outputs: { n: 7 } });
  await flush(home.engine);
  assert.equal(home.runner.calls.length, 2);
  assert.equal(home.runner.last().options.workspaceRoot.root, '/home/dev/other', 'the next step reads the folder as it is now');
});

test('a script this relay runs for a paired relay uses this relay\'s pipeline folder; the caller\'s never travels', async () => {
  const { clock, home, box, calls } = pair({
    home: { workspaceRoot: { root: '/home/dev/home-pipelines', kind: 'pipeline', workspace: '/ws' } },
    box: { workspaceRoot: { root: '/home/dev/box-pipelines', kind: 'pipeline', workspace: '' } },
  });
  await home.start('far');
  await flush(box.engine);
  assert.equal(box.runner.calls.length, 1);
  assert.deepEqual(box.runner.last().options.workspaceRoot, { root: '/home/dev/box-pipelines', kind: 'pipeline', workspace: '' });
  assert.equal(home.runner.calls.length, 0);
  const sent = JSON.stringify(calls.map((call) => call.body));
  assert.ok(!sent.includes('home-pipelines') && !/workspaceRoot|pipelineRoot/.test(sent), sent);
  await clock.tick(5_000, home, box);
});

test('a paired relay: without "full" here the step fails PIPELINE_SCRIPTS_OFF and nothing is sent', async () => {
  const { home, calls } = pair({ permission: 'prompt' });
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', PIPELINE_SCRIPTS_OFF]);
  assert.match(a.error.message, /permission "prompt"/);
  assert.equal(calls.length, 0);
  assert.equal(home.runner.calls.length, 0);
});

test('a paired relay: without the owner\'s "run pipeline scripts" there the step fails PIPELINE_SCRIPTS_OFF', async () => {
  const { home, box, calls } = pair({ pipelineScripts: false });
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', PIPELINE_SCRIPTS_OFF]);
  assert.match(a.error.message, /has not turned on "run pipeline scripts for home"/);
  assert.equal(calls.length, 1);
  assert.equal(box.runner.calls.length, 0, 'nothing ran there');
});

test('a paired relay runs the script in its own GPU line; home polls within the budget, gets refs named for it, and cancels there', async () => {
  const { clock, home, box, calls } = pair();
  // gpu-box's GPU is taken by a third relay's script: the step waits with its line's reason.
  assert.deepEqual(box.resources.take({ stepId: OTHER_TICKET }), { granted: true });
  const runId = await home.start('far');
  assert.equal(home.runner.calls.length, 0, 'nothing runs at home');
  assert.deepEqual(calls[0].body.op, 'start');
  assert.deepEqual(calls[0].body.command, ['python', 'a.py', 'one', `far#${home.engine.readRun(runId).run.seq}`, runId]);
  assert.deepEqual(calls[0].body.needs, ['gpu']);
  let a = home.step(runId, 'a');
  assert.equal(a.waitReason, 'waiting for GPU (2nd in line) on relay "gpu-box"');
  assert.equal(a.relay, 'gpu-box');
  assert.equal(box.runner.calls.length, 0);

  // Polling: 5 s, then doubling to at most 30 s while nothing changes.
  const at = () => calls.filter((call) => call.body.op === 'status').length;
  await clock.tick(5_000, home, box);
  assert.equal(at(), 1);
  await clock.tick(10_000, home, box);
  assert.equal(at(), 2);
  await clock.tick(20_000, home, box);
  assert.equal(at(), 3);
  await clock.tick(30_000, home, box);
  assert.equal(at(), 4);
  await clock.tick(30_000, home, box);
  assert.equal(at(), 5, 'never more often than every 30 s once settled');
  assert.ok(PIPELINE_SCRIPT_LIMITS.pollMaxMs === 30_000);

  // The GPU frees there: the ticket starts; the step's wait clears at the next poll.
  box.resources.release(OTHER_TICKET);
  await flush(box.engine);
  assert.equal(box.runner.calls.length, 1);
  const there = box.runner.last();
  assert.equal(there.options.workspaceRoot, '/ws');
  assert.match(there.options.runsRoot.replaceAll('\\', '/'), /^\/data\/pipelines\/peer-runs\/[0-9a-f]{16}$/);
  assert.deepEqual(box.resources.line().map((entry) => [entry.peer, entry.granted]), [[true, true]]);
  await clock.tick(30_000, home, box);
  a = home.step(runId, 'a');
  assert.equal(a.state, 'running');
  assert.equal(a.waitReason, null);

  // It succeeds there: the refs name gpu-box as home knows it.
  there.end({ ok: true, outputs: { n: 2, mesh: { relay: 'this', path: '/ws/m.glb', bytes: 1, sha256: SHA } } });
  await flush(box.engine);
  await clock.tick(5_000, home, box);
  a = home.step(runId, 'a');
  assert.equal(a.state, 'succeeded');
  assert.deepEqual(a.outputs, { n: 2, mesh: { relay: 'gpu-box', path: '/ws/m.glb', bytes: 1, sha256: SHA } });
  assert.deepEqual(box.resources.line(), [], 'the slot there is free again');

  // b runs there too; the owner cancels the run at home: the ticket there is cancelled.
  await flush(home.engine);
  const b = box.runner.last();
  assert.deepEqual(b.options.command, ['python', 'b.py', '2', '2']);
  home.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
  await flush(home.engine);
  await flush(box.engine);
  assert.equal(b.killed, 'cancelled');
  assert.ok(calls.some((call) => call.body.op === 'cancel' && call.body.stepId === home.step(runId, 'b').id));
});

test('a new home checks its own files before a paired script starts: a refusal there fails the step and nothing is sent to the older relay', async () => {
  const asked = [];
  const { home, calls } = pair({ home: { checkInputs: async (ask) => { asked.push(ask.cwd); return { ok: false, code: 'port_value', message: 'input f: is 5000 bytes, above the 100 allowed' }; } } });
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code, a.error.message], ['failed', 'port_value', 'input f: is 5000 bytes, above the 100 allowed'], 'a forged file of this relay is refused at home, whatever the relay there runs');
  assert.deepEqual(asked, [null], 'a step there is checked with no cwd of this relay');
  assert.equal(calls.length, 0, 'no start reaches the paired relay');
});

test('a paired script is started with the checked inputs and the step\'s file ports; the relay there places its files against those ports', async () => {
  const placed = [];
  const checked = { ok: true, inputs: { id: 'two' }, ports: [{ name: 'id', type: 'text' }, { name: 'f', type: 'file', constraints: { maxBytes: 100 }, description: 'left out' }, { name: 'shots', type: 'list', items: { type: 'image', constraints: { maxWidth: 100 } } }] };
  const { home, box, calls } = pair({
    home: { checkInputs: async () => checked },
    box: { placeInputs: async (ask) => { placed.push(ask.ports); return { ok: true, inputs: ask.inputs }; } },
  });
  const runId = await home.start('far');
  const start = calls.find((call) => call.body.op === 'start');
  assert.deepEqual(start.body.inputs, { id: 'two' }, 'the checked inputs are sent, not the claims');
  assert.equal(start.body.command[2], 'two', 'the command is filled with the checked inputs');
  const ports = [{ name: 'f', type: 'file', constraints: { maxBytes: 100 } }, { name: 'shots', type: 'list', items: { type: 'image', constraints: { maxWidth: 100 } } }];
  assert.deepEqual(start.body.inputPorts, ports, 'the step\'s file ports go with the start, nothing else of them');
  await flush(box.engine);
  assert.deepEqual(placed, [ports], 'the relay there places the files against the ports home sent');
  assert.equal(home.step(runId, 'a').state, 'running');
});

test('readInputPorts takes the home\'s file ports as untrusted wire input: none is no ports; a malformed field is refused, never read as fewer limits; unknown keys are left out', () => {
  assert.deepEqual(readInputPorts(undefined), { ok: true, ports: [] });
  assert.deepEqual(readInputPorts(null), { ok: true, ports: [] });
  const port = { name: 'f', type: 'file', constraints: { maxBytes: 100 } };
  assert.deepEqual(readInputPorts([{ ...port, note: 'x', from: 'a.f' }]), { ok: true, ports: [port] }, 'an unknown key of a port is left out');
  const malformed = {
    'not a list': { f: port },
    'a port without a name': [{ type: 'file', constraints: { maxBytes: 100 } }],
    'a constraint of the wrong kind': [{ ...port, constraints: { maxBytes: 'many' } }],
    'an unknown constraint': [{ ...port, constraints: { maxBytes: 100, ignoreLimits: true } }],
    'a port that is no file port': [{ name: 'n', type: 'number' }],
    'a port that is no map': ['f'],
    'a name twice': [port, { ...port, constraints: { maxBytes: 1e9 } }],
    'more than 64 ports': Array.from({ length: 65 }, (_, n) => ({ name: `p${n}`, type: 'file' })),
    'over 16 KiB': [{ ...port, constraints: { mime: Array.from({ length: 2000 }, (_, n) => `image/x-${n}`) } }],
  };
  for (const [what, value] of Object.entries(malformed)) assert.equal(readInputPorts(value).ok, false, `${what} is refused`);
  assert.deepEqual(fileInputPorts([{ name: 'id', type: 'text' }, port, { name: 'shots', type: 'list', items: 'image' }]), [port, { name: 'shots', type: 'list', items: 'image' }]);
});

test('a paired relay\'s script with no working directory of its own: that relay reads back by path only the files it named, while its pairing lets it', async (t) => {
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-ticket-files-')));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const out = path.join(ws, 'out.glb');
  fs.writeFileSync(out, 'mesh');
  fs.writeFileSync(path.join(ws, 'other.txt'), 'not named');
  const runner = fakeRunner();
  const launch = runner.runScript;
  // The real runner's cwd: the workspace root itself when the step names none.
  runner.runScript = async (options) => ({ ...(await launch(options)), cwd: options.cwd ? path.join(ws, options.cwd) : ws });
  const { clock, home, box, entry } = pair({ box: { workspaceRoot: ws, runner } });
  const runId = await home.start('far');
  box.runner.last().end({ ok: true, outputs: { n: 2, mesh: { relay: 'this', path: out, bytes: 4, sha256: SHA } } });
  await flush(box.engine);
  await clock.tick(5_000, home, box);
  assert.equal(home.step(runId, 'a').state, 'succeeded');
  // The workspace root is no working directory to read in; the named file alone is.
  assert.deepEqual(box.scripts.ticketCwds({ caller: 'relay-a', runId }), []);
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-a', runId }), [out]);
  // Matched on the relay's id only: its name, another relay or another run get nothing.
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'home', runId }), []);
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-c', runId }), []);
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-a', runId: 'run_other' }), []);
  // A file it names outside the workspace root is none to read back.
  const away = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-ticket-away-')));
  t.after(() => fs.rmSync(away, { recursive: true, force: true }));
  const outside = path.join(away, 'out.glb');
  fs.writeFileSync(outside, 'mesh');
  // The first run ends (its b), then a second run's script names a file outside the workspace root.
  box.runner.last().end({ ok: true, outputs: {} });
  await flush(box.engine);
  await clock.tick(5_000, home, box);
  assert.equal(home.engine.readRun(runId).run.state, 'succeeded');
  const second = await home.start('far', { id: 'two' });
  await flush(box.engine);
  const there = box.runner.calls.find((call) => call.options.command?.at(-1) === second);
  assert.ok(there, JSON.stringify(box.runner.calls.map((call) => call.options.command)));
  there.end({ ok: true, outputs: { n: 3, mesh: { relay: 'this', path: outside, bytes: 4, sha256: SHA } } });
  await flush(box.engine);
  await clock.tick(5_000, home, box);
  assert.equal(home.step(second, 'a').state, 'succeeded');
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-a', runId: second }), []);
  // The owner turns "run pipeline scripts" off: nothing is read back any more.
  entry.pipelineScripts = false;
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-a', runId }), []);
});

test('a paired relay\'s script, then this relay\'s pipeline folder cannot be used: no root to read in, no cwd and no file read back', async (t) => {
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-ticket-problem-')));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const out = path.join(ws, 'out.glb');
  fs.writeFileSync(out, 'mesh');
  const runner = fakeRunner();
  const launch = runner.runScript;
  runner.runScript = async (options) => ({ ...(await launch(options)), cwd: ws });
  const folder = { root: ws, kind: 'pipeline', workspace: '' };
  const { clock, home, box } = pair({ box: { workspaceRoot: folder, runner } });
  const runId = await home.start('far');
  box.runner.last().end({ ok: true, outputs: { n: 2, mesh: { relay: 'this', path: out, bytes: 4, sha256: SHA } } });
  await flush(box.engine);
  await clock.tick(5_000, home, box);
  assert.equal(home.step(runId, 'a').state, 'succeeded');
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-a', runId }), [out], 'while the folder is usable');
  // The owner's folder now breaks the path rules: the root is empty, so neither its files nor the root as a cwd are read.
  folder.problem = 'The pipeline folder breaks the path rules.';
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-a', runId }), []);
  assert.deepEqual(box.scripts.ticketCwds({ caller: 'relay-a', runId }), []);
  delete folder.problem;
  assert.deepEqual(box.scripts.ticketFiles({ caller: 'relay-a', runId }), [out]);
  box.runner.last().end({ ok: true, outputs: {} });
  await flush(box.engine);
  await clock.tick(5_000, home, box);
});

test('a paired relay: a timeout cancels there; a restart at home polls again; a ticket the other relay lost is lost_on_restart', async () => {
  const { clock, home, box, calls } = pair();
  home.pipelines.create(OWNER, { text: gpuText('slow', { relay: 'gpu-box', timeout: 1 }), state: 'active' });
  const slow = await home.start('slow');
  const ticket = box.runner.last();
  await clock.tick(60_000, home, box);
  assert.deepEqual([home.step(slow, 'a').state, home.step(slow, 'a').error.code], ['failed', 'timeout']);
  assert.equal(ticket.killed, 'cancelled');
  assert.ok(calls.some((call) => call.body.op === 'cancel'));

  const runId = await home.start('far');
  const step = home.step(runId, 'a');
  assert.equal(step.state, 'running');
  // Home restarts: the step polls again and keeps going.
  await home.restart();
  await clock.tick(0, home, box);
  assert.equal(home.step(runId, 'a').state, 'running');
  assert.equal(home.step(runId, 'a').id, step.id);
  // gpu-box restarts: its tickets are gone, so home's next poll answers unknown.
  box.scripts.close();
  box.build();
  box.resources.sweep();
  await clock.tick(30_000, home, box);
  const lost = home.engine.readRun(runId).steps.find((row) => row.id === step.id);
  assert.deepEqual([lost.state, lost.error.code], ['failed', 'lost_on_restart']);
});

test('a script on a paired relay: output it writes there moves the step\'s last activity here; while it is quiet the stall check tells it', async () => {
  const { clock, home, box } = pair();
  const stalls = [];
  home.engine.use({ onStall: (step) => stalls.push(step.id), stallAfterMs: () => 60_000 });
  const runId = await home.start('far');
  const there = box.runner.last();
  assert.equal(home.step(runId, 'a').state, 'running');
  // Three minutes of output there: each poll finds more, so the step never goes quiet here.
  for (let second = 0; second < 180; second += 10) {
    there.options.onOutput(100);
    await clock.tick(10_000, home, box);
    assert.equal(home.engine.checkStalls(), 0, `active at ${second + 10} s`);
  }
  // The output stops: polls go on (the ticket still runs) but no longer count as activity.
  for (let second = 0; second < 120; second += 10) {
    await clock.tick(10_000, home, box);
    home.engine.checkStalls();
  }
  assert.equal(home.step(runId, 'a').state, 'running');
  assert.deepEqual(stalls, [home.step(runId, 'a').id]);
});

test('the peer route: a current pairing, inbound on, plain ids and a known op only', async () => {
  const { box, entry } = pair();
  const call = (body, principal = { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 }, inbound = null) => box.scripts.peer({ req: principal ? tagPrincipal({ body }, principal) : { body }, inbound });
  const base = { op: 'status', runId: 'run_1', stepId: 'stp_1', attempt: 1 };
  assert.deepEqual([(await call(base, null)).status, (await call(base, null)).body.code], [403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired]);
  assert.equal((await call(base, { kind: 'owner' })).status, 403);
  assert.equal((await call(base, { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 1 })).status, 403, 'a re-keyed pairing');
  assert.equal((await call(base, undefined, { inboundEnabled: () => false })).status, 403);
  for (const bad of [{ ...base, runId: '../x' }, { ...base, stepId: 'a/b' }, { ...base, stepId: '' }, { ...base, op: 'exec' }]) {
    const answer = await call(bad);
    assert.deepEqual([answer.status, answer.body.code], [400, REMOTE_RELAY_ERROR_CODES.invalidInput], JSON.stringify(bad));
  }
  assert.deepEqual(await call(base), { status: 200, body: { ok: true, state: 'unknown' } });
  // A start with a bad command ends at once; nothing runs.
  const started = await call({ ...base, op: 'start', command: 'rm -rf /' });
  assert.deepEqual([started.status, started.body.state, started.body.code], [200, 'failed', 'script_command']);
  assert.equal(box.runner.calls.length, 0);
  entry.pipelineScripts = false;
  const off = await call(base);
  assert.deepEqual([off.status, off.body.code], [403, PIPELINE_SCRIPTS_OFF]);
});

test('logTail here: the last 20 lines within 4 KiB of the step\'s log, colours out and credentials scrubbed; none for a missing log, a step not started or another run\'s step', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-log-tail-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const clock = fakeClock();
  const home = relay({ texts: [gpuText('gpu'), gpuText('next')], clock, dataDir });
  const runId = await home.start('gpu');
  const waiting = await home.start('next');
  const a = home.step(runId, 'a');
  assert.equal(handlerOf(home, a.id).where, 'here');
  assert.equal(await home.scripts.logTail({ runId, stepId: a.id }), null, 'no log yet');
  assert.equal(await home.scripts.logTail({ runId: waiting, stepId: home.step(waiting, 'a').id }), null, 'a step waiting for the GPU');
  assert.equal(await home.scripts.logTail({ runId: waiting, stepId: a.id }), null, 'a step of another run');
  assert.equal(await home.scripts.logTail({ runId: '../x', stepId: a.id }), null);

  const file = scriptPaths(dataDir, runId, a.id).log;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const token = `ghp_${'x1'.repeat(18)}`;
  const body = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  body[28] = `\x1b[32mpushing with ${token}\x1b[0m`;
  body[29] = 'API_TOKEN=hunter2secret done';
  fs.writeFileSync(file, `${body.join('\n')}\n`);
  const long = await home.scripts.logTail({ runId, stepId: a.id });
  assert.equal(long.tail.size, fs.statSync(file).size);
  assert.equal(long.tail.truncated, true);
  assert.deepEqual(long.tail.text.replace(/\n$/, '').split('\n'), [
    ...body.slice(10, 28),
    'pushing with ghp_[redacted]',
    'API_TOKEN=[redacted] done',
  ]);
  assert.ok(!long.tail.text.includes(token) && !long.tail.text.includes('hunter2secret') && !long.tail.text.includes('\x1b'));

  fs.writeFileSync(file, 'one\ntwo\n');
  const short = await home.scripts.logTail({ runId, stepId: a.id });
  assert.deepEqual([short.tail.text.replace(/\n$/, ''), short.tail.size, short.tail.truncated], ['one\ntwo', 8, false]);

  // Long lines: no more than 4 KiB of the end.
  fs.writeFileSync(file, `${Array.from({ length: 3 }, (_, i) => `${i} ${'ab cd '.repeat(500)}`).join('\n')}\n`);
  const wide = await home.scripts.logTail({ runId, stepId: a.id });
  assert.ok(Buffer.byteLength(wide.tail.text) <= PIPELINE_SCRIPT_LIMITS.logTailBytes, `${Buffer.byteLength(wide.tail.text)} bytes`);
  assert.ok(wide.tail.text.length > 0);
  assert.equal(wide.tail.truncated, true);
  assert.deepEqual([PIPELINE_SCRIPT_LIMITS.logTailLines, PIPELINE_SCRIPT_LIMITS.logTailBytes], [20, 4096]);
});

test('logTail of a step a paired relay runs: only the relay\'s name, and nothing is asked there', async () => {
  const { home, calls } = pair();
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  assert.equal(handlerOf(home, a.id).where, 'there');
  const before = calls.length;
  assert.deepEqual(await home.scripts.logTail({ runId, stepId: a.id }), { where: 'gpu-box' });
  assert.equal(calls.length, before);
});

test('logTail: a provider key (logSecrets) in the log comes back [redacted], also split by colours; keys that cannot be read give no tail', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-log-keys-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // Not token-shaped and no NAME=value: only the key list can catch it.
  const key = `deep${'q7'.repeat(6)}`;
  const envKey = `envk${'z3'.repeat(5)}`;
  let keys = () => [key, envKey];
  const home = relay({ texts: [gpuText('gpu')], clock: fakeClock(), dataDir, logSecrets: () => keys() });
  const runId = await home.start('gpu');
  const a = home.step(runId, 'a');
  const file = scriptPaths(dataDir, runId, a.id).log;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `using ${key} now\n${key.slice(0, 6)}\x1b[1m${key.slice(6)}\x1b[0m again\nand ${envKey}\n`);
  const read = await home.scripts.logTail({ runId, stepId: a.id });
  assert.deepEqual(read.tail.text.replace(/\n$/, '').split('\n'), ['using [redacted] now', '[redacted] again', 'and [redacted]']);
  assert.ok(!read.tail.text.includes(key.slice(4)) && !read.tail.text.includes(envKey));

  keys = () => { throw new Error('settings unreadable'); };
  assert.equal(await home.scripts.logTail({ runId, stepId: a.id }), null, 'fail-closed');
});

test('logTail of a paired relay\'s step reads no log file here', async () => {
  const reads = [];
  const { home, calls } = pair({ home: { readLogTail: async (file) => { reads.push(file); return { ok: false }; } } });
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  const before = calls.length;
  assert.deepEqual(await home.scripts.logTail({ runId, stepId: a.id }), { where: 'gpu-box' });
  assert.deepEqual([reads, calls.length], [[], before]);
});

// gpu-box's peer route called by hand as home would, with home's current pairing.
function peerCalls(box, entry) {
  const principal = { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 };
  return (body) => box.scripts.peer({ req: tagPrincipal({ body }, principal) });
}
const ticketOf = (box) => box.scripts.tickets()[0];
const startBody = (extra = {}) => ({ op: 'start', runId: 'run_1', stepId: 'stp_1', attempt: 1, command: ['python', 'a.py'], needs: ['gpu'], ...extra });

test('the peer route: permission "prompt" there with "run pipeline scripts" on is refused, and nothing runs', async () => {
  const { box, entry } = pair();
  entry.permission = 'prompt';
  const answer = await peerCalls(box, entry)(startBody());
  assert.deepEqual(answer, {
    status: 403,
    body: {
      ok: false,
      code: PIPELINE_SCRIPTS_OFF,
      error: 'The owner of relay "gpu-box" lets relay "home" do less than everything here (permission "prompt"); pipeline scripts need "full". Nothing was run.',
    },
  });
  assert.equal(box.runner.calls.length, 0);
  assert.deepEqual(box.scripts.tickets(), []);
});

test('a ticket: "run pipeline scripts" turned off while it waits, then the slot frees: nothing runs and it ends PIPELINE_SCRIPTS_OFF', async () => {
  const { box, entry } = pair();
  const call = peerCalls(box, entry);
  box.resources.take({ stepId: OTHER_TICKET });
  assert.equal((await call(startBody())).body.state, 'waiting');
  entry.pipelineScripts = false;
  box.resources.release(OTHER_TICKET);
  await flush(box.engine);
  assert.equal(box.runner.calls.length, 0, 'nothing ran');
  assert.equal(ticketOf(box).state, 'failed');
  assert.deepEqual(box.resources.line(), [], 'its place in the line is given up');
  // Home asks: the route itself refuses now.
  const asked = await call({ op: 'status', runId: 'run_1', stepId: 'stp_1', attempt: 1 });
  assert.deepEqual([asked.status, asked.body.code], [403, PIPELINE_SCRIPTS_OFF]);
});

test('a ticket: the pairing taken below "full", or ended, while it runs: it is stopped within the sweep and ends PIPELINE_SCRIPTS_OFF', async () => {
  const { clock, box, entry } = pair();
  const call = peerCalls(box, entry);
  assert.equal((await call(startBody())).body.state, 'running');
  const first = box.runner.last();
  entry.permission = 'read';
  await clock.tick(PIPELINE_SCRIPT_LIMITS.ticketSweepMs, box);
  assert.equal(first.killed, 'cancelled');
  entry.permission = 'full';
  const ended = box.scripts.tickets()[0];
  assert.equal(ended.state, 'failed', 'the stop reason wins over a plain cancel');
  assert.deepEqual(box.resources.line(), []);
  // A re-keyed pairing (epoch moved): the next ticket stops too.
  assert.equal((await call(startBody({ stepId: 'stp_2' }))).body.state, 'running');
  entry.epoch = 1;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.ticketSweepMs, box);
  assert.equal(box.runner.last().killed, 'cancelled');
});

test('a ticket nobody asks about for 10 minutes is cancelled; one that is asked about keeps running', async () => {
  const { clock, box, entry } = pair();
  const call = peerCalls(box, entry);
  assert.equal(PIPELINE_SCRIPT_LIMITS.ticketIdleMs, 10 * 60_000);
  await call(startBody());
  await call(startBody({ stepId: 'stp_2', needs: [] }));
  const [asked, forgotten] = box.runner.calls;
  for (let minute = 1; minute <= 12; minute += 1) {
    await clock.tick(60_000, box);
    await call({ op: 'status', runId: 'run_1', stepId: 'stp_1', attempt: 1 });
  }
  assert.equal(forgotten.killed, 'cancelled');
  assert.equal(asked.killed, null, 'the one home still polls runs on');
  const states = Object.fromEntries(box.scripts.tickets().map((ticket) => [ticket.id.split(':').at(-1), ticket.state]));
  assert.deepEqual(states, { stp_1: 'running', stp_2: 'cancelled' });
});

test('timeouts: none, or one past 1440 min, is bounded at 1440 min on a ticket; at home a script without timeout_minutes gets that bound, one with it the engine\'s deadline only', async () => {
  const max = PIPELINE_SCRIPT_LIMITS.timeoutMaxMs;
  assert.equal(max, 1440 * 60_000);
  const { box, entry } = pair();
  const call = peerCalls(box, entry);
  await call(startBody({ needs: [] }));
  await call(startBody({ stepId: 'stp_2', needs: [], timeoutMs: 0 }));
  await call(startBody({ stepId: 'stp_3', needs: [], timeoutMs: 5 * max }));
  await call(startBody({ stepId: 'stp_4', needs: [], timeoutMs: 60_000 }));
  assert.deepEqual(box.runner.calls.map((one) => one.options.timeoutMs), [max, max, max, 60_000]);

  const clock = fakeClock();
  // At home: no timeout_minutes → the runner's own bound; one (at most 1440, the property's limit) → the engine's deadline alone.
  const home = relay({ clock, texts: [gpuText('none'), gpuText('short', { timeout: 1 }), gpuText('day', { timeout: 1440 })] });
  for (const key of ['none', 'short', 'day']) {
    await home.start(key);
    home.runner.last().end({ ok: true, outputs: { n: 1 } });
    await flush(home.engine);
  }
  const ofA = home.runner.calls.filter((one) => one.options.command[1] === 'a.py').map((one) => one.options.timeoutMs);
  assert.deepEqual(ofA, [max, 0, 0]);
});

test('a retried ticket (same step, next attempt) waits for the old attempt\'s process; the old end never frees the new one\'s GPU slot', async () => {
  const { box, entry } = pair();
  const call = peerCalls(box, entry);
  assert.equal((await call(startBody())).body.state, 'running');
  const first = box.runner.last();
  // The cancel is asked; the old process takes its time to exit.
  first.kill = (reason) => { first.killed = reason; };
  const retried = await call(startBody({ attempt: 2 }));
  assert.equal(first.killed, 'cancelled');
  assert.equal(retried.body.state, 'waiting', 'never two copies at once');
  assert.equal(box.runner.calls.length, 1);
  first.end({ ok: false, code: 'cancelled', message: 'stopped' });
  await flush(box.engine);
  assert.equal(box.runner.calls.length, 2, 'the new attempt runs once the old one is gone');
  assert.deepEqual(box.resources.line().map((row) => [row.stepId, row.granted]), [['peer:relay-a:run_1:stp_1:2', true]]);
  // Another waiter stays behind it.
  assert.deepEqual(box.resources.take({ stepId: 'peer:relay-c:run_9:stp_9:1', resource: 'gpu' }).granted, false);
});

const holdRow = 'peer:relay-a:stp_1#restart';
const lineOf = (box) => box.resources.line().map((row) => [row.stepId, row.granted]);
const recordsOf = (box) => [...box.disk.files.values()].map((one) => JSON.parse(one));

test('two runs\' tickets with the same step and attempt never share a GPU slot: the new run waits until the old one\'s process is gone', async () => {
  const { box, entry } = pair();
  const call = peerCalls(box, entry);
  assert.equal((await call(startBody())).body.state, 'running');
  const first = box.runner.last();
  first.kill = (reason) => { first.killed = reason; };
  const other = await call(startBody({ runId: 'run_2' }));
  assert.equal(first.killed, 'cancelled');
  assert.equal(other.body.state, 'waiting', 'the old run\'s process still holds the GPU');
  assert.equal(box.runner.calls.length, 1);
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_1:stp_1:1', true], ['peer:relay-a:run_2:stp_1:1', false]]);
  first.end({ ok: false, code: 'cancelled', message: 'stopped' });
  await flush(box.engine);
  assert.equal(box.runner.calls.length, 2);
  assert.equal(box.runner.last().options.runId, 'run_2');
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_2:stp_1:1', true]]);
});

test('a ticket stopped while its process launches keeps its GPU slot until that process has exited, then ends with the stop reason', async () => {
  const { clock, box, entry } = pair();
  const call = peerCalls(box, entry);
  box.runner.slowKill = true;
  const release = box.runner.holdLaunch();
  const starting = call(startBody());
  await flush(box.engine);
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_1:stp_1:1', true]], 'launching, with the slot');
  // The pairing is taken below "full" during the launch: the sweep stops the ticket.
  entry.permission = 'read';
  await clock.tick(PIPELINE_SCRIPT_LIMITS.ticketSweepMs, box);
  entry.permission = 'full';
  assert.equal(ticketOf(box).state, 'waiting', 'not ended while its process may be starting');
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_1:stp_1:1', true]], 'the slot stays');
  // The launch completes: the process is stopped at once and still holds the slot until it exits.
  release();
  await starting;
  const first = box.runner.last();
  assert.equal(first.killed, 'cancelled');
  assert.equal((await call(startBody({ stepId: 'stp_2' }))).body.state, 'waiting', 'another step waits for the GPU');
  assert.equal(box.runner.calls.length, 1);
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_1:stp_1:1', true], ['peer:relay-a:run_1:stp_2:1', false]]);
  first.end({ ok: false, code: 'cancelled', message: 'stopped' });
  await flush(box.engine);
  const stopped = (await call({ op: 'status', runId: 'run_1', stepId: 'stp_1', attempt: 1 })).body;
  assert.deepEqual([stopped.state, stopped.code], ['failed', PIPELINE_SCRIPTS_OFF], 'the stop reason wins');
  assert.equal(box.runner.calls.length, 2, 'the waiting step runs once the process is gone');
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_1:stp_2:1', true]]);
});

test('a ticket cancelled while its process launches: the process is stopped and the restart record written at the spawn is gone', async () => {
  const { box, entry } = pair();
  const call = peerCalls(box, entry);
  const release = box.runner.holdLaunch();
  const starting = call(startBody());
  await flush(box.engine);
  await call({ op: 'cancel', runId: 'run_1', stepId: 'stp_1', attempt: 1 });
  assert.equal(ticketOf(box).state, 'waiting', 'not ended while its process may be starting');
  release();
  await starting;
  await flush(box.engine);
  const first = box.runner.last();
  assert.equal(first.killed, 'cancelled');
  assert.deepEqual(recordsOf(box), []);
  assert.deepEqual(lineOf(box), []);
});

test('a ticket whose relay crashes while its script runs: after the restart the old process is ended by pid and start time, the hold freed, the next attempt runs', async () => {
  const { box, entry } = pair();
  const call = peerCalls(box, entry);
  assert.equal((await call(startBody())).body.state, 'running');
  await flush(box.engine);
  const first = box.runner.last();
  assert.deepEqual(recordsOf(box).map((one) => [one.id, one.attempt, one.pid, one.startedAt, one.needs]), [['peer:relay-a:stp_1', 1, first.pid, `t${first.pid}`, ['gpu']]]);

  await box.crash();
  assert.deepEqual(box.runner.probe.killed, [first.pid]);
  assert.deepEqual(lineOf(box), []);
  assert.deepEqual(recordsOf(box), []);
  assert.equal((await call(startBody({ attempt: 2 }))).body.state, 'running');
  assert.equal(box.runner.calls.length, 2);
  // Its end removes its record.
  box.runner.last().end({ ok: true, outputs: { n: 1 } });
  await flush(box.engine);
  assert.deepEqual(recordsOf(box), []);
});

test('a ticket whose relay crashes, and the process it ends takes a moment to exit: the hold goes within the short looks and the next attempt runs', async () => {
  const { clock, box, entry } = pair();
  const call = peerCalls(box, entry);
  await call(startBody());
  await flush(box.engine);
  const first = box.runner.last();
  lingering(box.runner.probe);

  await box.crash();
  assert.deepEqual(box.runner.probe.killed, [first.pid]);
  assert.deepEqual(lineOf(box), [[holdRow, true]]);
  assert.equal((await call(startBody({ attempt: 2 }))).body.state, 'waiting', 'never two copies at once');
  box.runner.probe.procs.get(first.pid).alive = false;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.exitPollMs, box);
  assert.equal(box.runner.calls.length, 2, 'the next attempt runs once that pid is gone');
  assert.deepEqual(recordsOf(box).map((one) => one.attempt), [2]);
});

test('a ticket whose relay crashes while the launch still runs after the spawn: the record was written at the spawn, so the pid is held over and the next attempt waits', async () => {
  const { clock, box, entry } = pair();
  const call = peerCalls(box, entry);
  box.runner.hangAfterSpawn = true;
  // Never answers: the launch hangs after the spawn.
  call(startBody());
  await flush(box.engine);
  const first = box.runner.last();
  assert.deepEqual(recordsOf(box).map((one) => [one.id, one.attempt, one.pid, one.startedAt]), [['peer:relay-a:stp_1', 1, first.pid, null]]);
  box.runner.hangAfterSpawn = false;

  await box.crash();
  assert.deepEqual(box.runner.probe.killed, [], 'no start time: not ended');
  assert.deepEqual(lineOf(box), [[holdRow, true]]);
  const retried = await call(startBody({ attempt: 2 }));
  assert.equal(retried.body.state, 'waiting', 'never two copies at once');
  assert.equal(ticketOf(box).waitReason, PIPELINE_HOLDOVER_WAIT);
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs, box);
  assert.equal(box.runner.calls.length, 1);
  box.runner.probe.procs.get(first.pid).alive = false;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs, box);
  assert.equal(box.runner.calls.length, 2, 'the next attempt runs once that pid is gone');
});

test('after a crash a ticket\'s pid belongs to a process that started at another time: it is not ended, it keeps the GPU, and the next attempt waits until that pid ends', async () => {
  const { clock, box, entry } = pair();
  const call = peerCalls(box, entry);
  await call(startBody());
  await flush(box.engine);
  const first = box.runner.last();
  box.runner.probe.procs.get(first.pid).at = 'another start';

  await box.crash();
  assert.deepEqual(box.runner.probe.killed, []);
  assert.deepEqual(lineOf(box), [[holdRow, true]]);
  const retried = await call(startBody({ attempt: 2 }));
  assert.equal(retried.body.state, 'waiting', 'never two copies at once');
  assert.equal(ticketOf(box).waitReason, PIPELINE_HOLDOVER_WAIT);
  // Another step's ticket waits for the GPU too.
  assert.equal((await call(startBody({ stepId: 'stp_2' }))).body.state, 'waiting');
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs, box);
  assert.equal(box.runner.calls.length, 1, 'held while that pid lives');
  assert.equal(recordsOf(box).length, 1);

  box.runner.probe.procs.get(first.pid).alive = false;
  await clock.tick(PIPELINE_SCRIPT_LIMITS.orphanPollMs, box);
  assert.deepEqual(box.runner.probe.killed, [], 'never ended by this relay');
  assert.deepEqual(recordsOf(box).map((one) => one.stepId), ['stp_2'], 'the old record is gone; the running ticket has one');
  // stp_2 was first in the GPU line; the retried attempt now waits behind it like any ticket.
  assert.equal(box.runner.calls.length, 2);
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_1:stp_2:1', true], ['peer:relay-a:run_1:stp_1:2', false]]);
  assert.notEqual(box.scripts.tickets().find((one) => one.id === 'peer:relay-a:stp_1').waitReason, PIPELINE_HOLDOVER_WAIT);
  box.runner.last().end({ ok: true, outputs: { n: 1 } });
  await flush(box.engine);
  assert.equal(box.runner.calls.length, 3, 'then the retried attempt runs');
  assert.deepEqual(lineOf(box), [['peer:relay-a:run_1:stp_1:2', true]]);
});

test('a ticket stopped at a shutdown leaves no record; a record whose pid is gone is dropped at boot', async () => {
  const { box, entry } = pair();
  const call = peerCalls(box, entry);
  await call(startBody());
  await flush(box.engine);
  await box.restart();
  assert.equal(box.runner.calls[0].killed, 'cancelled');
  assert.deepEqual(recordsOf(box), []);
  assert.deepEqual(lineOf(box), []);

  await call(startBody({ attempt: 2 }));
  await flush(box.engine);
  // A crash, and the process ends before the next boot.
  box.runner.probe.procs.get(box.runner.last().pid).alive = false;
  await box.crash();
  assert.deepEqual(recordsOf(box), []);
  assert.deepEqual(lineOf(box), []);
  assert.deepEqual(box.runner.probe.killed, []);
});

const relayText = (key, options) => gpuText(key, options).replace('"{{run.id}}"', '"{{run.relay}}"').replace('"{{a.n}}"', '"{{ run.relay }}"');

test('{{ run.relay }} and OAR_RELAY: this relay\'s name as it is, read as each step starts (a rename shows in the next step)', async () => {
  const clock = fakeClock();
  const home = relay({ name: 'relay A', texts: [relayText('gpu')], clock });
  const runId = await home.start('gpu');
  const first = home.runner.last();
  assert.deepEqual([first.options.command[4], first.options.runRelay], ['relay A', 'relay A']);
  home.name = 'relay Ä';
  first.end({ ok: true, outputs: { n: 7 } });
  await flush(home.engine);
  const second = home.runner.last();
  assert.deepEqual([second.options.command, second.options.runRelay], [['python', 'b.py', '7', 'relay Ä'], 'relay Ä']);
  assert.equal(home.step(runId, 'b').state, 'running');
});

test('a script on a paired relay: {{ run.relay }} and OAR_RELAY there name the run\'s relay, not the one that runs it; an older home\'s start gets the name its pairing has', async () => {
  const { home, box, calls, entry } = pair({ home: { name: 'relay A', texts: [relayText('far', { relay: 'gpu-box' })] } });
  await home.start('far');
  const start = calls.find((call) => call.body.op === 'start');
  assert.deepEqual([start.body.command[4], start.body.runRelay], ['relay A', 'relay A']);
  await flush(box.engine);
  assert.equal(box.runner.calls.length, 1);
  assert.equal(box.runner.last().options.runRelay, 'relay A', 'not gpu-box, and not the pairing\'s name');

  const older = pair();
  const answer = await peerCalls(older.box, older.entry)(startBody());
  assert.equal(answer.status, 200, JSON.stringify(answer));
  await flush(older.box.engine);
  assert.equal(older.box.runner.last().options.runRelay, 'home');
  assert.equal(entry.name, 'home');
});
