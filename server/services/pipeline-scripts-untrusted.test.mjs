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
import { createPipelineExecutors } from './pipeline-executors.mjs';
import { createRelayNameCheck } from './pipeline-relay-names.mjs';
import { createPipelineResources } from './pipeline-resources.mjs';
import { createPipelineScripts } from './pipeline-scripts.mjs';
import { createPipelineService } from './pipeline-service.mjs';

// Untrusted values and script steps: a placeholder of `command`, `program`,
// `args` or the executor's `cwd` that reads a marked value is refused
// (`executor_untrusted`) before anything runs; a marked value wired in as an
// input runs, and marks the step's outputs, so they pick no later step's
// command, model or cwd. Over the real service, engine and script handler
// with a fake runner.

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');
const posixOnly = { skip: process.platform === 'win32' };

// Step `a` reads the untrusted input `on`; `b` (when given) reads a's output.
const pipeline = ({ a, b = [], body = '' }) => lines(
  '---',
  'pipeline: demo',
  'inputs:',
  '  - { name: on, type: text, untrusted: true }',
  '  - { name: safe, type: text }',
  'segments:',
  '  a:',
  '    type: script',
  ...a.map((line) => `    ${line}`),
  '    inputs: { on: inputs.on, safe: inputs.safe }',
  '    outputs: [{ name: n, type: text }]',
  ...b.map((line) => `  ${line}`),
  '---',
  '',
  body,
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
const BIN = process.platform === 'win32' ? '' : fs.mkdtempSync(path.join(os.tmpdir(), 'oar-untrusted-run-')); // host-platform: a real executable in a real PATH
if (BIN) fs.writeFileSync(path.join(BIN, 'python3'), '#!/bin/sh\n', { mode: 0o755 });
process.on('exit', () => { if (BIN) fs.rmSync(BIN, { recursive: true, force: true }); });

function relay() {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  let now = Date.parse('2026-12-20T08:00:00.000Z');
  const clock = () => (now += 10);
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({
    db, selfRelayId: 'relay-a', now: clock, randomId, platform: 'linux', logger: QUIET,
    relayCheck: createRelayNameCheck({ selfName: () => 'home', registry: null }),
  });
  const runner = fakeRunner();
  const seen = [];
  const bus = createPipelineEventBus({ now: clock, logger: QUIET });
  let engine = null;
  const calls = createPipelineCalls({ db, engine: () => engine, now: clock, logger: QUIET });
  engine = createPipelineEngine({
    db, pipelines, selfRelayId: 'relay-a', bus, emit: () => {}, onChange: (detail, options) => calls.onChange(detail, options), calls, now: clock, randomId, logger: QUIET,
  });
  calls.register();
  const resources = createPipelineResources({ db, relayKey: () => 'relay-a', now: clock, logger: QUIET, onFreed: () => engine.poke() });
  const handler = createPipelineScripts({
    db, engine, resources, dataDir: '/data', workspaceRoot: () => '/ws', registry: null, client: () => null,
    selfName: () => 'home', envSource: { PATH: BIN }, platform: 'linux',
    logger: QUIET, runScript: runner.runScript, processProbe: probe,
  });
  engine.registerHandler('script', handler.handler);
  engine.use(handler.hooks);
  // An agent step records its start: the executor it would get is read from it.
  engine.registerHandler('agent', { start(ctx) { seen.push(ctx); }, cancel() {}, restore() {} });
  const r = { db, engine, runner, seen };
  r.make = (text, scripts = {}) => {
    const made = pipelines.create(OWNER, { text });
    for (const [name, code] of Object.entries(scripts)) pipelines.scripts.create(OWNER, made.key, { name, code });
    pipelines.update(OWNER, made.key, { state: 'active', version: pipelines.read(made.key).version });
  };
  r.start = async (inputs = { on: 'attacker text', safe: 'fine' }) => {
    const answer = engine.trigger({ pipeline: 'demo', source: MANUAL, inputs });
    await flush(engine);
    return answer.runId;
  };
  r.step = (runId, segment) => [...engine.readRun(runId).steps].reverse().find((step) => step.segment === segment);
  return r;
}

// Step a of a run of `text`, refused before the runner was called.
async function refused(text, scripts) {
  const home = relay();
  home.make(text, scripts);
  const runId = await home.start();
  const a = home.step(runId, 'a');
  assert.equal(home.runner.calls.length, 0, 'nothing ran');
  assert.equal(a.state, 'failed');
  assert.equal(a.error?.code, 'executor_untrusted');
  return a.error.message;
}

test('a script command whose placeholder reads an untrusted input is refused before it runs', posixOnly, async () => {
  for (const placeholder of ['{{inputs.on}}', '{{ inputs.on }}']) {
    const message = await refused(pipeline({ a: [`command: [python3, a.py, "--on=${placeholder}"]`] }));
    assert.match(message, /^the command reads untrusted text \(inputs\.on\)/);
    assert.match(message, /wire it as an input instead/);
  }
});

test('a stored script\'s program that reads an untrusted input is refused before it runs', posixOnly, async () => {
  const message = await refused(pipeline({ a: ['script: a.py', 'program: [python3, "-X{{inputs.on}}"]'] }), { 'a.py': 'print(1)\n' });
  assert.match(message, /^the program reads untrusted text \(inputs\.on\)/);
  assert.match(message, /wire it as an input instead/);
});

test('a stored script\'s args that read an untrusted input are refused before it runs', posixOnly, async () => {
  const message = await refused(pipeline({ a: ['script: a.py', 'args: [--safe, "{{inputs.safe}}", --on, "{{inputs.on}}"]'] }), { 'a.py': 'print(1)\n' });
  assert.match(message, /^the args reads untrusted text \(inputs\.on\)/);
  assert.match(message, /wire it as an input instead/);
});

test('a script executor cwd that reads an untrusted input is refused before it runs', posixOnly, async () => {
  const message = await refused(pipeline({ a: ['command: [python3, a.py]', 'executor: { cwd: "work/{{inputs.on}}" }'] }));
  assert.match(message, /^the cwd reads untrusted text \(inputs\.on\)/);
  assert.match(message, /wire it as an input instead/);
});

test('an untrusted value wired in as an input runs, and marks the step\'s outputs', posixOnly, async () => {
  const home = relay();
  home.make(pipeline({ a: ['command: [python3, a.py, "{{inputs.safe}}"]'] }));
  const runId = await home.start();
  assert.equal(home.runner.calls.length, 1);
  assert.deepEqual(home.runner.last().options.command.slice(-2), ['a.py', 'fine']);
  home.runner.last().end({ ok: true, outputs: { n: 'from the attacker' } });
  await flush(home.engine);
  const a = home.step(runId, 'a');
  assert.equal(a.state, 'succeeded');
  assert.deepEqual(a.untrusted?.outputs, ['n']);
});

test('a script step that reads no untrusted value leaves its outputs unmarked', posixOnly, async () => {
  const home = relay();
  home.make(pipeline({ a: ['command: [python3, a.py, "{{inputs.safe}}"]'] }).replace('inputs: { on: inputs.on, safe: inputs.safe }', 'inputs: { safe: inputs.safe }'));
  const runId = await home.start();
  home.runner.last().end({ ok: true, outputs: { n: 'fine' } });
  await flush(home.engine);
  assert.equal(home.step(runId, 'a').untrusted?.outputs?.length ?? 0, 0);
});

// Step a ran with the untrusted input and returned `n`; step b follows.
async function after(b, body = '') {
  const home = relay();
  home.make(pipeline({ a: ['command: [python3, a.py]'], b, body }));
  const runId = await home.start();
  home.runner.last().end({ ok: true, outputs: { n: 'attacker-picked' } });
  await flush(home.engine);
  return { home, runId };
}

test('a marked script output can\'t build a later script\'s command or cwd', posixOnly, async () => {
  for (const [b, field] of [
    [['b:', '  type: script', '  command: [python3, b.py, "{{a.n}}"]', '  inputs: { n: a.n }'], 'command'],
    [['b:', '  type: script', '  command: [python3, b.py, "{{inputs.n}}"]', '  inputs: { n: a.n }'], 'command'],
    [['b:', '  type: script', '  command: [python3, b.py]', '  inputs: { n: a.n }', '  executor: { cwd: "work/{{inputs.n}}" }'], 'cwd'],
  ]) {
    const { home, runId } = await after(b);
    const step = home.step(runId, 'b');
    assert.equal(home.runner.calls.length, 1, 'only a ran');
    assert.equal(step.error?.code, 'executor_untrusted', b.join(' '));
    assert.match(step.error.message, new RegExp(`^the ${field} reads untrusted text \\(a\\.n\\)`));
  }
});

test('a marked script output can\'t pick a later agent step\'s model or cwd', posixOnly, async () => {
  const untrustedFrom = (ref) => (error) => error?.code === 'executor_untrusted' && error.message.includes(`(${ref})`);
  for (const executor of [
    '{ provider: claude, model: "{{ a.n }}" }',
    '{ provider: claude, model: "{{ inputs.n }}" }',
    '{ provider: claude, model: claude-opus-5, cwd: "work/{{ a.n }}" }',
  ]) {
    const { home, runId } = await after(['b:', '  type: agent', '  inputs: { n: a.n }', `  executor: ${executor}`], '## b\n\nRead it.\n');
    const ctx = home.seen.find((entry) => entry.run.id === runId && entry.step.segment === 'b');
    assert.ok(ctx, 'b started');
    const executors = createPipelineExecutors({ db: home.db, engine: home.engine, logger: QUIET });
    if (executor.includes('cwd')) await assert.rejects(executors.plannedCwd(ctx), untrustedFrom('a.n'), executor);
    else assert.throws(() => executors.filledExecutor(ctx), untrustedFrom('a.n'), executor);
  }
});

test('a script step whose run can\'t be read does not start: it fails closed', posixOnly, async () => {
  for (const unreadable of [() => null, () => { throw new Error('gone'); }]) {
    const home = relay();
    home.make(pipeline({ a: ['command: [python3, a.py]'] }).replace('inputs: { on: inputs.on, safe: inputs.safe }', 'inputs: { safe: inputs.safe }'));
    const readRun = home.engine.readRun;
    home.engine.readRun = unreadable;
    const answer = home.engine.trigger({ pipeline: 'demo', source: MANUAL, inputs: { on: 'x', safe: 'y' } });
    await flush(home.engine);
    home.engine.readRun = readRun;
    const a = home.step(answer.runId, 'a');
    assert.equal(home.runner.calls.length, 0);
    assert.equal(a.error?.code, 'executor_untrusted');
    assert.match(a.error.message, /the run could not be read/);
  }
});
