import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineCalls } from './pipeline-calls.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createRelayNameCheck } from './pipeline-relay-names.mjs';
import { createPipelineResources } from './pipeline-resources.mjs';
import { resolveScriptProgram } from './pipeline-script-files.mjs';
import { scriptPaths } from './pipeline-script-runner.mjs';
import { createPipelineScripts } from './pipeline-scripts.mjs';
import { createPipelineService } from './pipeline-service.mjs';

// Running a pipeline's own scripts: the revisions a run keeps (over an edit,
// a retry and a restart), the command and files a step gets, and the refusal
// for another relay, over the real service, engine and script handler with a
// fake runner.

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');

const scripted = ({ key = 'demo', relay = '', executorRelay = '', script = 'room.py', args = '[--machine, "{{inputs.on}}"]', program = '' } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  'inputs:',
  '  - { name: on, type: text }',
  ...(executorRelay ? ['executor:', `  relay: ${executorRelay}`] : []),
  'segments:',
  '  a:',
  '    type: script',
  `    script: ${script}`,
  `    args: ${args}`,
  ...(program ? [`    program: ${program}`] : []),
  ...(relay ? [`    relay: ${relay}`] : []),
  '    inputs: { on: inputs.on }',
  '    outputs: [{ name: n, type: number }]',
  '  b:',
  '    type: script',
  '    script: lib.py',
  '    inputs: { n: a.n }',
  '---',
  '',
);
const plain = (relay) => lines(
  '---',
  'pipeline: plain',
  'segments:',
  '  a:',
  '    type: script',
  '    command: [python3, a.py]',
  ...(relay ? [`    relay: ${relay}`] : []),
  '---',
  '',
);

const flush = async (engine) => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await engine?.idle();
  }
};

function fakeRunner() {
  const calls = [];
  const runScript = async (options) => {
    const call = { options };
    call.done = new Promise((ok) => { call.end = ok; });
    calls.push(call);
    return { ok: true, pid: null, cwd: '/ws', paths: {}, done: call.done, kill: () => call.end({ ok: false, code: 'cancelled', message: 'stopped' }) };
  };
  return { calls, runScript, last: () => calls.at(-1) };
}

const probe = { alive: () => false, startedAt: async () => null, killTree: async () => true };

// A PATH with a python3 in it (POSIX).
function binDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-stored-run-'));
  fs.writeFileSync(path.join(dir, 'python3'), '#!/bin/sh\n', { mode: 0o755 });
  return dir;
}
const BIN = process.platform === 'win32' ? '' : binDir(); // host-platform: a real executable in a real PATH
process.on('exit', () => { if (BIN) fs.rmSync(BIN, { recursive: true, force: true }); });
const PYTHON = path.join(BIN, 'python3');

function relay({
  name = 'home',
  scriptsSelf = null,
  platform = 'linux',
  registry = null,
  client = null,
  envSource = { PATH: BIN },
  resolveProgram = resolveScriptProgram,
} = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  let now = Date.parse('2026-12-20T08:00:00.000Z');
  const clock = () => (now += 10);
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({
    db, selfRelayId: 'relay-a', now: clock, randomId, platform, logger: QUIET,
    relayCheck: createRelayNameCheck({ selfName: () => name, registry }),
  });
  const runner = fakeRunner();
  const sent = [];
  const peer = client || {
    async request(target, method, route, { body } = {}) {
      sent.push({ target: target.name, body });
      return { state: 'running' };
    },
  };
  const r = { db, pipelines, scripts: pipelines.scripts, runner, sent };
  r.build = () => {
    const bus = createPipelineEventBus({ now: clock, logger: QUIET });
    let engine = null;
    // The sub-pipeline calls as pipeline-parts wires them.
    const calls = createPipelineCalls({ db, engine: () => engine, now: clock, logger: QUIET });
    engine = createPipelineEngine({
      db, pipelines, selfRelayId: 'relay-a', bus, emit: () => {}, onChange: (detail, options) => calls.onChange(detail, options), calls, now: clock, randomId, logger: QUIET,
    });
    calls.register();
    const resources = createPipelineResources({ db, relayKey: () => 'relay-a', now: clock, logger: QUIET, onFreed: () => engine.poke() });
    const handler = createPipelineScripts({
      db, engine, resources, dataDir: '/data', workspaceRoot: () => '/ws', registry, client: () => peer,
      selfName: () => scriptsSelf ?? name, envSource, platform, resolveProgram,
      logger: QUIET, runScript: runner.runScript, processProbe: probe,
    });
    engine.registerHandler('script', handler.handler);
    engine.use(handler.hooks);
    Object.assign(r, { engine, handler, calls });
    return r;
  };
  r.build();
  // A pipeline with its scripts, then active.
  r.make = (text, scripts = { 'room.py': 'print("v1")\n', 'lib.py': 'LIB = 1\n' }) => {
    const made = pipelines.create(OWNER, { text });
    for (const [scriptName, code] of Object.entries(scripts)) r.scripts.create(OWNER, made.key, { name: scriptName, code });
    pipelines.update(OWNER, made.key, { state: 'active', version: pipelines.read(made.key).version });
    return pipelines.read(made.key);
  };
  r.start = async (pipeline, inputs = { on: 'm1' }) => {
    const answer = r.engine.trigger({ pipeline, source: MANUAL, inputs });
    await flush(r.engine);
    return answer.runId;
  };
  r.step = (runId, segment) => [...r.engine.readRun(runId).steps].reverse().find((step) => step.segment === segment);
  r.restart = async () => {
    r.handler.close();
    r.engine.close();
    r.build();
    r.engine.recover();
    await flush(r.engine);
  };
  return r;
}

const scriptFile = (runId, stepId, name) => path.join(scriptPaths('/data', runId, stepId).scripts, name);
const codes = (call) => Object.fromEntries(call.options.scripts.map((entry) => [entry.name, entry.code]));
const posixOnly = { skip: process.platform === 'win32' };

test('a run keeps the newest revisions when it starts: the step gets them as files and runs <program> <script> <args>', posixOnly, async () => {
  const home = relay();
  home.make(scripted());
  const runId = await home.start('demo');
  const a = home.step(runId, 'a');
  const call = home.runner.last();
  assert.deepEqual(call.options.command, [PYTHON, scriptFile(runId, a.id, 'room.py'), '--machine', 'm1']);
  // Every script the run keeps, so one can load another.
  assert.deepEqual(call.options.scripts, [{ name: 'room.py', code: 'print("v1")\n' }, { name: 'lib.py', code: 'LIB = 1\n' }]);
  const ids = Object.fromEntries(home.scripts.list('demo').scripts.map((entry) => [entry.name, entry.id]));
  // The run view's shape: { <name>: { id, rev } } as stored.
  assert.deepEqual(home.engine.readRun(runId).run.scripts, { 'room.py': { id: ids['room.py'], rev: 1 }, 'lib.py': { id: ids['lib.py'], rev: 1 } });
  assert.deepEqual(JSON.parse(home.db.prepare('SELECT scripts_json FROM pipeline_runs WHERE id = ?').get(runId).scripts_json), home.engine.readRun(runId).run.scripts);
});

test('a script change leaves the pipeline version alone; a running run keeps the old code over a step, a retry and a restart; the next run uses the new one', posixOnly, async () => {
  const home = relay();
  home.make(scripted());
  const version = home.pipelines.read('demo').version;
  const first = await home.start('demo');
  home.scripts.update(OWNER, 'demo', 'room.py', { code: 'print("v2")\n', version: 1 });
  home.scripts.update(OWNER, 'demo', 'lib.py', { code: 'LIB = 2\n', version: 1 });
  assert.equal(home.pipelines.read('demo').version, version, 'the pipeline\'s version stays');

  home.runner.last().end({ ok: true, outputs: { n: 1 } });
  await flush(home.engine);
  const b = home.step(first, 'b');
  assert.equal(b.state, 'running');
  assert.deepEqual(codes(home.runner.last()), { 'room.py': 'print("v1")\n', 'lib.py': 'LIB = 1\n' }, 'the next step of the running run');

  home.runner.last().end({ ok: false, code: 'script_exit', message: 'exit 1' });
  await flush(home.engine);
  home.engine.controlRun(first, { action: 'retry_step', actor: OWNER });
  await flush(home.engine);
  assert.equal(home.step(first, 'b').attempt, 2);
  assert.deepEqual(codes(home.runner.last()), { 'room.py': 'print("v1")\n', 'lib.py': 'LIB = 1\n' }, 'a retry in the same run');

  // A restart: the running attempt is lost and the next one reads the kept revisions from the database.
  const before = home.runner.calls.length;
  await home.restart();
  assert.equal(home.runner.calls.length, before + 1);
  assert.equal(home.step(first, 'b').attempt, 3);
  assert.deepEqual(codes(home.runner.last()), { 'room.py': 'print("v1")\n', 'lib.py': 'LIB = 1\n' }, 'over a restart');
  assert.deepEqual(Object.values(home.engine.readRun(first).run.scripts).map((pin) => pin.rev), [1, 1]);

  // The next run waits in the queue and takes the scripts when it starts.
  const second = await home.start('demo');
  assert.equal(home.engine.readRun(second).run.state, 'queued');
  home.runner.last().end({ ok: true, outputs: {} });
  await flush(home.engine);
  assert.equal(home.engine.readRun(first).run.state, 'succeeded');
  assert.deepEqual(codes(home.runner.last()), { 'room.py': 'print("v2")\n', 'lib.py': 'LIB = 2\n' }, 'the next run');
  assert.deepEqual(Object.values(home.engine.readRun(second).run.scripts).map((pin) => pin.rev), [2, 2]);
});

test('a run that uses no stored script has no scripts field and writes none', async () => {
  const home = relay();
  home.make(plain(''), {});
  const runId = await home.start('plain', {});
  assert.equal(Object.hasOwn(home.engine.readRun(runId).run, 'scripts'), false);
  assert.equal(home.db.prepare('SELECT scripts_json FROM pipeline_runs WHERE id = ?').get(runId).scripts_json, null);
  assert.deepEqual(home.runner.last().options.command, ['python3', 'a.py']);
  assert.equal(Object.hasOwn(home.runner.last().options, 'scripts'), false);
});

test('a script the run does not keep fails the step: script_unknown, nothing runs', posixOnly, async () => {
  const home = relay();
  home.make(scripted());
  const runId = await home.start('demo');
  home.db.prepare('UPDATE pipeline_runs SET scripts_json = ? WHERE id = ?').run('{"lib.py":{"id":"psc_x","rev":1}}', runId);
  home.runner.last().end({ ok: false, code: 'script_exit', message: 'exit 1' });
  await flush(home.engine);
  const calls = home.runner.calls.length;
  home.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
  await flush(home.engine);
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', 'script_unknown']);
  assert.match(a.error.message, /^this run keeps no revision of script room\.py/);
  assert.equal(home.runner.calls.length, calls);
});

test('program not found when the step starts: script_program with what was looked for, nothing runs', async () => {
  const home = relay({ envSource: { PATH: '/nowhere' } });
  home.make(scripted());
  const runId = await home.start('demo');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', 'script_program']);
  assert.equal(a.error.message, 'program python was not found on this relay (looked for python3, python in the PATH of a script step)');
  assert.equal(home.runner.calls.length, 0);
});

test('cmd: a filled argument with a character cmd reads again is refused (script_args_cmd); a plain one runs through cmd /d /s /c on a line built here', async () => {
  const cmd = 'C:\\Windows\\System32\\cmd.exe';
  const resolveProgram = (options) => resolveScriptProgram({ ...options, env: { Path: 'C:\\Windows\\System32' }, isFile: (file) => file === cmd });
  const home = relay({ platform: 'win32', resolveProgram, envSource: {} });
  home.make(scripted({ script: 'go.cmd', args: '["{{inputs.on}}"]' }), { 'go.cmd': '@echo off\n', 'lib.py': 'x\n' });
  const refused = await home.start('demo', { on: 'a&b' });
  const a = home.step(refused, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', 'script_args_cmd']);
  assert.match(a.error.message, /^args\[0\]: cmd reads its line again/);
  assert.equal(home.runner.calls.length, 0);
  // A failed run holds; each is cancelled so the next one starts.
  const cancel = async (runId) => {
    home.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
    await flush(home.engine);
  };
  await cancel(refused);
  for (const bad of ['a|b', 'a>b', '%PATH%', 'a!b', 'say "hi"', 'a\nb', 'a^b', 'a<b']) {
    const runId = await home.start('demo', { on: bad });
    assert.equal(home.step(runId, 'a').error?.code, 'script_args_cmd', JSON.stringify(bad));
    await cancel(runId);
  }
  const runId = await home.start('demo', { on: 'plain words' });
  const step = home.step(runId, 'a');
  assert.equal(step.state, 'running');
  assert.deepEqual(home.runner.last().options.command, [cmd, '/d', '/s', '/c', `""${scriptFile(runId, step.id, 'go.cmd')}" "plain words""`]);
  assert.equal(home.runner.last().options.verbatim, true);
});

test('cmd as a program list: its items after the program, the path and the arguments are checked as for cmd; without such a character it runs', async () => {
  const cmd = 'C:\\Windows\\System32\\cmd.exe';
  const resolveProgram = (options) => resolveScriptProgram({ ...options, env: { Path: 'C:\\Windows\\System32' }, isFile: (file) => file.toLowerCase() === cmd.toLowerCase() });
  const home = relay({ platform: 'win32', resolveProgram, envSource: {} });
  home.make(scripted({ script: 'go.cmd', args: '["{{inputs.on}}"]', program: '[cmd, /d, /c]' }), { 'go.cmd': '@echo off\n', 'lib.py': 'x\n' });
  const refused = await home.start('demo', { on: 'a&b' });
  const a = home.step(refused, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', 'script_args_cmd']);
  assert.match(a.error.message, /^args\[0\]: cmd reads its line again/);
  assert.equal(home.runner.calls.length, 0);
  home.engine.controlRun(refused, { action: 'cancel', actor: OWNER });
  await flush(home.engine);
  const runId = await home.start('demo', { on: 'plain words' });
  const step = home.step(runId, 'a');
  assert.equal(step.state, 'running');
  assert.deepEqual(home.runner.last().options.command, [cmd, '/d', '/c', `""${scriptFile(runId, step.id, 'go.cmd')}" "plain words""`]);
  assert.equal(home.runner.last().options.verbatim, true);

  // A filled list item after the program is checked too.
  const other = relay({ platform: 'win32', resolveProgram, envSource: {} });
  other.make(scripted({ key: 'listed', script: 'go.cmd', args: '[x]', program: '[CMD.EXE, /d, /c, "{{inputs.on}}"]' }), { 'go.cmd': '@echo off\n', 'lib.py': 'x\n' });
  const bad = await other.start('listed', { on: 'a|b' });
  const b = other.step(bad, 'a');
  assert.deepEqual([b.state, b.error.code], ['failed', 'script_args_cmd']);
  assert.match(b.error.message, /^program\[3\]: cmd reads its line again/);
  assert.equal(other.runner.calls.length, 0);
});

test('cmd as a program list: a problem at save for a list item or an argument with such a character, as for cmd', () => {
  const home = relay();
  const problemsOf = (key) => home.pipelines.read(key).problems.filter((problem) => problem.code === 'script_args_cmd').map((problem) => problem.path);
  home.pipelines.create(OWNER, { text: scripted({ key: 'one', script: 'go.cmd', args: '["a&b", "{{inputs.on}}"]', program: '[C:/Windows/System32/Cmd.exe, /d, /c, "x>y"]' }) });
  assert.deepEqual(problemsOf('one'), [['segments', 'a', 'args', 0], ['segments', 'a', 'program', 3]]);
  // Another program is not read by cmd.
  home.pipelines.create(OWNER, { text: scripted({ key: 'two', script: 'go.cmd', args: '["a&b"]', program: '[cmdx, "x>y"]' }) });
  assert.deepEqual(problemsOf('two'), []);
});

test('another relay: a problem at save, by the segment\'s relay or its executor\'s', () => {
  const home = relay();
  const codesOf = (key) => home.pipelines.read(key).problems.filter((problem) => problem.code === 'script_ref_relay');
  home.pipelines.create(OWNER, { text: scripted({ key: 'far', relay: 'gpu-box' }) });
  assert.deepEqual(codesOf('far').map((problem) => [problem.message, problem.path]), [
    ["segment a: this pipeline's own scripts run on its own relay only; call a pipeline on relay gpu-box instead", ['segments', 'a', 'relay']],
  ]);
  home.pipelines.create(OWNER, { text: scripted({ key: 'farexec', executorRelay: 'gpu-box' }) });
  // Both script steps run on the pipeline executor's relay.
  assert.deepEqual(codesOf('farexec').map((problem) => problem.path), [['segments', 'a', 'script'], ['segments', 'b', 'script']]);
  // An active pipeline with it is refused.
  assert.throws(() => home.make(scripted({ key: 'faractive', relay: 'gpu-box' })), /own relay only/);
  // A plain command there is no problem.
  home.pipelines.create(OWNER, { text: plain('gpu-box') });
  assert.deepEqual(codesOf('plain'), []);
});

test('relay: this, self and this relay\'s own name count as here: no problem and the step runs here', posixOnly, async () => {
  for (const [key, relayName] of [['here1', 'this'], ['here2', 'self'], ['here3', 'home'], ['here4', 'HOME']]) {
    const home = relay();
    home.make(scripted({ key, relay: relayName }));
    assert.deepEqual(home.pipelines.read(key).problems, [], relayName);
    const runId = await home.start(key);
    assert.equal(home.step(runId, 'a').state, 'running', relayName);
    assert.equal(home.runner.calls.length, 1, relayName);
    assert.deepEqual(home.sent, []);
  }
});

test('another relay known only at the start: the step fails script_ref_relay and nothing is sent or run', async () => {
  const target = { name: 'home', permission: 'full', inboundOnly: false };
  const registry = { resolve: (name) => (name.toLowerCase() === 'home' ? { relay: target } : { error: 'not_found' }) };
  // Saved while "home" was this relay's name; the relay is called otherwise when the step starts.
  for (const options of [{ relay: 'home' }, { executorRelay: 'home' }]) {
    const home = relay({ scriptsSelf: 'renamed', registry });
    home.make(scripted({ key: 'later', ...options }));
    const runId = await home.start('later');
    const a = home.step(runId, 'a');
    assert.deepEqual([a.state, a.error.code], ['failed', 'script_ref_relay']);
    assert.equal(a.error.message, "this pipeline's own scripts run on its own relay only; call a pipeline on relay home instead");
    assert.deepEqual(home.sent, [], 'nothing sent');
    assert.equal(home.runner.calls.length, 0, 'nothing run');
  }
});

test('a plain command on a paired relay runs there as before', async () => {
  const target = { name: 'gpu-box', permission: 'full', inboundOnly: false };
  const registry = { resolve: (name) => (name === 'gpu-box' ? { relay: target } : { error: 'not_found' }) };
  const home = relay({ registry });
  home.make(plain('gpu-box'), {});
  const runId = await home.start('plain', {});
  assert.equal(home.step(runId, 'a').state, 'running');
  assert.equal(home.runner.calls.length, 0);
  assert.deepEqual(home.sent.map((call) => [call.target, call.body.op, call.body.command]), [['gpu-box', 'start', ['python3', 'a.py']]]);
  assert.equal(Object.hasOwn(home.sent[0].body, 'scripts'), false);
});

test('a re-pin keeps the scripts the run has and takes only one the new revision adds', posixOnly, async () => {
  const home = relay();
  home.make(scripted(), { 'room.py': 'print("v1")\n', 'lib.py': 'LIB = 1\n', 'extra.py': 'E = 1\n' });
  const runId = await home.start('demo');
  home.scripts.update(OWNER, 'demo', 'room.py', { code: 'print("v2")\n', version: 1 });
  home.scripts.update(OWNER, 'demo', 'extra.py', { code: 'E = 2\n', version: 1 });
  const read = home.pipelines.read('demo');
  home.pipelines.update(OWNER, 'demo', { text: read.text.replace('    script: lib.py', '    script: extra.py'), version: read.version });
  home.engine.repinRun(runId, home.pipelines.read('demo').version);
  const kept = home.engine.readRun(runId).run.scripts;
  assert.deepEqual(Object.fromEntries(Object.entries(kept).map(([name, pin]) => [name, pin.rev])), { 'room.py': 1, 'extra.py': 2 });
});

test('a kept revision that cannot be read fails the step: script_start, nothing runs', posixOnly, async () => {
  const home = relay();
  home.make(scripted());
  const runId = await home.start('demo');
  const kept = home.engine.readRun(runId).run.scripts;
  home.db.prepare('UPDATE pipeline_runs SET scripts_json = ? WHERE id = ?').run(JSON.stringify({ ...kept, 'lib.py': { id: kept['lib.py'].id, rev: 99 } }), runId);
  home.runner.last().end({ ok: false, code: 'script_exit', message: 'exit 1' });
  await flush(home.engine);
  const calls = home.runner.calls.length;
  home.engine.controlRun(runId, { action: 'retry_step', actor: OWNER });
  await flush(home.engine);
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code, a.error.message], ['failed', 'script_start', 'revision 99 of script lib.py, which this run keeps, cannot be read']);
  assert.equal(home.runner.calls.length, calls);
});

// A root that calls a child after a first step; the child runs one of its own scripts.
const KID = lines(
  '---',
  'pipeline: kid',
  'inputs:',
  '  - { name: go, type: text }',
  'segments:',
  '  s:',
  '    type: script',
  '    script: kid.py',
  '    inputs: { go: inputs.go }',
  'outputs: []',
  '---',
  '',
);
const TOP = lines(
  '---',
  'pipeline: top',
  'inputs:',
  '  - { name: on, type: text }',
  'segments:',
  '  pre:',
  '    type: script',
  '    command: [python3, pre.py]',
  '    inputs: { on: inputs.on }',
  '    outputs: [{ name: go, type: text }]',
  '  call: { type: pipeline, pipeline: kid, inputs: { go: pre.go } }',
  '---',
  '',
);
const pinsOf = (home, runId) => JSON.parse(home.db.prepare('SELECT pins_json FROM pipeline_runs WHERE id = ?').get(runId).pins_json);

async function calling() {
  const home = relay();
  const kid = home.make(KID, { 'kid.py': 'print("kid v1")\n' });
  home.make(TOP, {});
  const root = await home.start('top');
  assert.equal(home.step(root, 'pre').state, 'running');
  return { home, kid, root, kidScript: home.scripts.list('kid').scripts[0] };
}
const childStarts = async (home, root) => {
  home.runner.last().end({ ok: true, outputs: { go: 'x' } });
  await flush(home.engine);
  const child = home.engine.readRun(root).children.at(-1)?.runId;
  assert.ok(child, 'a child run');
  assert.equal(home.step(child, 's').state, 'running');
  return child;
};

test('a child run keeps the scripts its root pinned at the root\'s start: an edit while the root runs is not the child\'s', posixOnly, async () => {
  const { home, kid, root, kidScript } = await calling();
  // The root's pin tree holds the child's scripts, in the same write as its revision.
  assert.deepEqual(pinsOf(home, root).scripts, { [kid.id]: { 'kid.py': { id: kidScript.id, rev: 1 } } });
  assert.equal(pinsOf(home, root).pins[kid.id], kid.version);
  home.scripts.update(OWNER, 'kid', 'kid.py', { code: 'print("kid v2")\n', version: 1 });
  const child = await childStarts(home, root);
  assert.deepEqual(codes(home.runner.last()), { 'kid.py': 'print("kid v1")\n' });
  assert.deepEqual(home.engine.readRun(child).run.scripts, { 'kid.py': { id: kidScript.id, rev: 1 } });
});

test('a child run keeps its pinned script over a rename while the root runs: the old name and the old code', posixOnly, async () => {
  const { home, kid, root, kidScript } = await calling();
  home.scripts.rename(OWNER, 'kid', 'kid.py', { name: 'renamed.py', version: 1, pipelineVersion: kid.version });
  home.scripts.update(OWNER, 'kid', 'renamed.py', { code: 'print("kid v3")\n', version: 2 });
  assert.equal(home.pipelines.read('kid').version, kid.version + 1, 'the rename rewrote the child\'s text');
  const child = await childStarts(home, root);
  const call = home.runner.last();
  assert.deepEqual(codes(call), { 'kid.py': 'print("kid v1")\n' });
  assert.equal(call.options.command[1], scriptFile(child, home.step(child, 's').id, 'kid.py'));
  assert.deepEqual(home.engine.readRun(child).run.scripts, { 'kid.py': { id: kidScript.id, rev: 1 } });
});

test('a root stored without the scripts in its pins (from before) still starts its child, with the newest scripts', posixOnly, async () => {
  const { home, kid, root, kidScript } = await calling();
  const { scripts, ...older } = pinsOf(home, root);
  assert.ok(scripts);
  home.db.prepare('UPDATE pipeline_runs SET pins_json = ? WHERE id = ?').run(JSON.stringify(older), root);
  home.scripts.update(OWNER, 'kid', 'kid.py', { code: 'print("kid v2")\n', version: 1 });
  const child = await childStarts(home, root);
  assert.deepEqual(codes(home.runner.last()), { 'kid.py': 'print("kid v2")\n' });
  assert.deepEqual(home.engine.readRun(child).run.scripts, { 'kid.py': { id: kidScript.id, rev: 2 } });
  assert.equal(pinsOf(home, root).pins[kid.id], kid.version);
});

test('a root\'s pin of a child moved to another revision takes the child\'s scripts along: those it keeps stay, a new one is taken then', posixOnly, async () => {
  const { home, kid, root, kidScript } = await calling();
  home.scripts.update(OWNER, 'kid', 'kid.py', { code: 'print("kid v2")\n', version: 1 });
  home.scripts.create(OWNER, 'kid', { name: 'more.py', code: 'print("more")\n' });
  const more = home.scripts.list('kid').scripts.find((entry) => entry.name === 'more.py');
  const next = KID.replace("  s:\n", "  t:\n    type: script\n    script: more.py\n  s:\n");
  home.pipelines.update(OWNER, 'kid', { text: next, version: home.pipelines.read('kid').version });
  const rev = home.pipelines.read('kid').version;
  assert.equal(home.calls.updateRootPin(root, kid.id, rev), true);
  assert.equal(pinsOf(home, root).pins[kid.id], rev);
  assert.deepEqual(pinsOf(home, root).scripts[kid.id], { 'kid.py': { id: kidScript.id, rev: 1 }, 'more.py': { id: more.id, rev: 1 } });
});
