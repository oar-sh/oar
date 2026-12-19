import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { validatePipelineText } from '../../shared/pipeline-format.mjs';
import { RESOURCES_OUTPUTS } from '../../shared/pipeline-local-segments.mjs';
import { checkStepOutputs } from './pipeline-engine.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import {
  NEEDS_GPU_RULE,
  createResourcesHandler,
  gpuShortfall,
  parseLoadavg,
  parseMeminfo,
  readResources,
  relayHasGpu,
  resourcesOutputs,
  resourcesShortfall,
} from './pipeline-resources-segment.mjs';

// The resources segment: what this relay has free now, read-only, never a
// failed step because a value is unknown.

const QUIET = { warn() {}, log() {} };
const OWNER = { kind: 'person' };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');
const SEGMENT = { type: 'resources' };

const MEMINFO = lines('MemTotal:       16303976 kB', 'MemFree:         1203980 kB', 'MemAvailable:    9437184 kB', 'Buffers:          123 kB', '');
const fakeOs = (over = {}) => ({
  freemem: () => 2048 * 1024 * 1024,
  totalmem: () => 8192 * 1024 * 1024,
  availableParallelism: () => 12,
  cpus: () => new Array(12).fill({}),
  loadavg: () => [0, 0, 0],
  ...over,
});

test('/proc readers: MemAvailable and MemTotal in MB, the 1-minute load; anything else is null', () => {
  assert.deepEqual(parseMeminfo(MEMINFO), { avail: 9216, total: 15921 });
  assert.equal(parseMeminfo('MemTotal: 100 kB\n'), null, 'an old kernel without MemAvailable');
  assert.equal(parseMeminfo(''), null);
  assert.equal(parseLoadavg('0.42 0.30 0.20 1/234 5678\n'), 0.42);
  assert.equal(parseLoadavg(''), null);
  assert.equal(parseLoadavg('x y z'), null);
});

test('Linux reads /proc; Windows reads node os and has no load; the GPU line gives busy and queue', async () => {
  const files = { '/proc/meminfo': MEMINFO, '/proc/loadavg': '1.234 0.5 0.2 1/2 3\n' };
  const line = [{ position: 1, granted: true }, { position: 2, granted: false }, { position: 3, granted: false, peer: true }];
  const linux = await readResources({ platform: 'linux', readFile: (file) => files[file], osApi: fakeOs(), gpu: () => true, gpuLine: () => line });
  assert.deepEqual(linux, { mem_avail_mb: 9216, mem_total_mb: 15921, cpus: 12, load_1m: 1.23, disk_free_mb: null, gpu: true, gpu_busy: true, gpu_queue: 2 });

  // A Linux without /proc (a container): node os, os.loadavg().
  const bare = await readResources({ platform: 'linux', readFile: () => { throw new Error('ENOENT'); }, osApi: fakeOs({ loadavg: () => [0.5, 0, 0] }), gpu: () => false });
  assert.deepEqual([bare.mem_avail_mb, bare.mem_total_mb, bare.load_1m], [2048, 8192, 0.5]);

  const windows = await readResources({ platform: 'win32', readFile: () => { throw new Error('no /proc'); }, osApi: fakeOs(), gpu: () => false, gpuLine: () => [] });
  assert.deepEqual(windows, { mem_avail_mb: 2048, mem_total_mb: 8192, cpus: 12, load_1m: null, disk_free_mb: null, gpu: false, gpu_busy: false, gpu_queue: 0 });

  // Everything throws: nulls, never a throw; a GPU source that throws is not checked.
  const broken = { freemem: () => { throw new Error('x'); }, totalmem: () => { throw new Error('x'); }, cpus: () => { throw new Error('x'); }, loadavg: () => { throw new Error('x'); } };
  const none = await readResources({ platform: 'darwin', osApi: broken, gpu: () => { throw new Error('x'); }, gpuLine: () => { throw new Error('x'); } });
  assert.deepEqual(none, { mem_avail_mb: null, mem_total_mb: null, cpus: null, load_1m: null, disk_free_mb: null, gpu: null, gpu_busy: false, gpu_queue: 0 });
});

test('disk: statfs of an absolute path, bavail x bsize in MB; a relative path or a failed statfs is null', async () => {
  const asked = [];
  const statfs = async (dir) => { asked.push(dir); if (dir.includes('gone')) throw new Error('ENOENT'); return { bavail: 5 * 1024 * 256, bsize: 4096 }; };
  const base = { platform: 'win32', osApi: fakeOs(), gpu: () => false, statfs };
  const abs = os.platform() === 'win32' ? 'D:\\builds' : '/home/dev/builds';
  assert.equal((await readResources({ ...base, diskPath: abs })).disk_free_mb, 5120);
  assert.equal((await readResources({ ...base, diskPath: 'builds' })).disk_free_mb, null);
  assert.equal((await readResources({ ...base, diskPath: `${abs}gone` })).disk_free_mb, null);
  assert.deepEqual(asked, [abs, `${abs}gone`], 'a relative path is not even read');

  // The real call on this machine answers a number for the temp folder.
  const real = await readResources({ diskPath: os.tmpdir() });
  assert.equal(typeof real.disk_free_mb, 'number');
  assert.ok(real.mem_avail_mb > 0 && real.mem_total_mb >= real.mem_avail_mb && real.cpus >= 1, JSON.stringify(real));
  assert.equal(real.gpu, null, 'no GPU source by default');
});

test('limits: the first one missed is why (mem, disk, load, gpu); unknown memory or disk misses; unknown load is not checked; no limits is enough', () => {
  const values = { mem_avail_mb: 3000, mem_total_mb: 8000, cpus: 8, load_1m: 2.5, disk_free_mb: 1000, gpu: true, gpu_busy: false, gpu_queue: 0 };
  assert.equal(resourcesShortfall(values, SEGMENT), null);
  assert.equal(resourcesShortfall(values, { min_mem_mb: 2000, min_disk_mb: 500, max_load: 3, needs_gpu: true }), null);
  const allMissed = { ...values, gpu_busy: true };
  const every = { min_mem_mb: 4000, min_disk_mb: 5000, max_load: 1, needs_gpu: true };
  assert.equal(resourcesShortfall(allMissed, every), 'free memory 3000 MB is below min_mem_mb 4000');
  assert.equal(resourcesShortfall(allMissed, { ...every, min_mem_mb: 1 }), 'free disk 1000 MB is below min_disk_mb 5000');
  assert.equal(resourcesShortfall(allMissed, { ...every, min_mem_mb: 1, min_disk_mb: 1 }), 'load 2.5 is above max_load 1');
  assert.equal(resourcesShortfall(allMissed, { ...every, min_mem_mb: 1, min_disk_mb: 1, max_load: 9 }), 'the GPU slot is taken');
  // Windows: no load, so max_load is not checked (zeros are never a load).
  assert.equal(resourcesShortfall({ ...values, load_1m: null }, { max_load: 1 }), null);
  assert.equal(resourcesShortfall({ ...values, disk_free_mb: null }, { min_disk_mb: 1 }), 'free disk is unknown (give an absolute path input that exists)');
  assert.equal(resourcesShortfall({ ...values, mem_avail_mb: null }, { min_mem_mb: 1 }), 'free memory is unknown on this relay');
  // needs_gpu: the relay's GPU, and its slot free now; an unknown GPU is not checked.
  assert.equal(NEEDS_GPU_RULE, 'free');
  assert.equal(resourcesShortfall({ ...values, gpu: null, gpu_busy: true, gpu_queue: 2 }, { needs_gpu: true }), null);
  assert.equal(gpuShortfall({ gpu: null, gpu_busy: true, gpu_queue: 1 }, 'present'), null);
  assert.equal(resourcesShortfall({ ...values, gpu: false }, { needs_gpu: true }), 'this relay has no GPU');
  assert.equal(resourcesShortfall({ ...values, gpu_queue: 2 }, { needs_gpu: true }), '2 steps wait for the GPU');
  assert.equal(gpuShortfall({ gpu: true, gpu_busy: false, gpu_queue: 1 }), '1 step waits for the GPU');
  assert.equal(resourcesShortfall({ ...values, gpu_busy: true }, { needs_gpu: false }), null, 'needs_gpu false asks nothing');
  // The other rule (the GPU alone) is one switch away.
  assert.equal(gpuShortfall({ gpu: true, gpu_busy: true, gpu_queue: 3 }, 'present'), null);
  assert.equal(gpuShortfall({ gpu: false, gpu_busy: false, gpu_queue: 0 }, 'present'), 'this relay has no GPU');
});

test('gpu is not checked by default: null, left out of its port, and needs_gpu passes even with the slot taken and a queue', async () => {
  assert.equal(relayHasGpu(), null);
  const line = [{ position: 1, granted: true }, { position: 2, granted: false }];
  const values = await readResources({ platform: 'win32', osApi: fakeOs(), gpuLine: () => line });
  assert.deepEqual([values.gpu, values.gpu_busy, values.gpu_queue], [null, true, 1], 'busy and queue stay real');
  const outputs = resourcesOutputs(values, { type: 'resources', needs_gpu: true });
  assert.deepEqual([outputs.enough, 'why' in outputs, outputs.all.why, 'gpu' in outputs, outputs.all.gpu], [true, false, null, false, null]);
  assert.deepEqual([outputs.gpu_busy, outputs.gpu_queue], [true, 1]);
  assert.deepEqual(checkStepOutputs({ type: 'resources' }, outputs), []);
  // Only a boolean counts as an answer.
  assert.equal((await readResources({ platform: 'win32', osApi: fakeOs(), gpu: () => 'yes' })).gpu, null);
  // A source that answers: the free rule checks the slot, false is no GPU.
  const has = await readResources({ platform: 'win32', osApi: fakeOs(), gpu: () => true, gpuLine: () => line });
  assert.equal(resourcesShortfall(has, { needs_gpu: true }), 'the GPU slot is taken');
  const queued = await readResources({ platform: 'win32', osApi: fakeOs(), gpu: () => true, gpuLine: () => [{ granted: false }] });
  assert.equal(resourcesShortfall(queued, { needs_gpu: true }), '1 step waits for the GPU');
  const without = await readResources({ platform: 'win32', osApi: fakeOs(), gpu: () => false, gpuLine: () => [] });
  assert.equal(resourcesShortfall(without, { needs_gpu: true }), 'this relay has no GPU');
});

test('outputs: known values in their ports, unknown ones left out, all of them in all; the ports check passes', () => {
  const values = { mem_avail_mb: 3000, mem_total_mb: 8000, cpus: 8, load_1m: null, disk_free_mb: null, gpu: true, gpu_busy: false, gpu_queue: 0 };
  // Windows-like: no load (max_load unchecked), no path; enough, why none.
  const windows = resourcesOutputs(values, { type: 'resources', max_load: 2 });
  assert.equal('load_1m' in windows, false);
  assert.equal('disk_free_mb' in windows, false);
  assert.equal('why' in windows, false);
  assert.equal(windows.enough, true);
  assert.deepEqual(windows.all, { ...values, enough: true, why: null });
  assert.deepEqual(checkStepOutputs({ type: 'resources' }, windows), []);
  const short = resourcesOutputs(values, { type: 'resources', min_mem_mb: 4000 });
  assert.deepEqual([short.enough, short.why, short.all.why], [false, 'free memory 3000 MB is below min_mem_mb 4000', short.why]);
  assert.deepEqual(checkStepOutputs({ type: 'resources' }, short), []);
  assert.deepEqual(RESOURCES_OUTPUTS.map((port) => port.name), ['mem_avail_mb', 'mem_total_mb', 'cpus', 'load_1m', 'disk_free_mb', 'gpu', 'gpu_busy', 'gpu_queue', 'enough', 'why', 'all']);
  const full = resourcesOutputs({ ...values, load_1m: 0.5, disk_free_mb: 10 }, SEGMENT);
  assert.deepEqual([full.load_1m, full.disk_free_mb, full.enough], [0.5, 10, true]);
  assert.deepEqual(checkStepOutputs({ type: 'resources' }, full), []);
});

test('the handler completes with the path input, also from a ref; a read that throws still completes', async () => {
  const seen = [];
  const handler = createResourcesHandler({
    gpuLine: () => [{ granted: true }],
    read: async ({ diskPath, gpuLine }) => {
      seen.push(diskPath);
      return { mem_avail_mb: 1, mem_total_mb: 2, cpus: 1, load_1m: null, disk_free_mb: 7, gpu: true, gpu_busy: gpuLine().some((entry) => entry.granted), gpu_queue: 0 };
    },
  });
  const ctx = (inputs, segment = SEGMENT) => {
    const out = { inputs, segment, step: { state: 'running' }, completed: null };
    out.complete = (outputs) => { out.completed = outputs; };
    return out;
  };
  const a = ctx({ path: ' /data ' });
  await handler.start(a);
  const b = ctx({ path: { path: '/srv/x', relay: 'this' } }, { type: 'resources', needs_gpu: true });
  await handler.start(b);
  const c = ctx({});
  await handler.restore(c);
  assert.deepEqual(seen, ['/data', '/srv/x', '']);
  assert.equal(a.completed.disk_free_mb, 7);
  assert.deepEqual([b.completed.enough, b.completed.why], [false, 'the GPU slot is taken']);
  assert.ok(c.completed, 'a restored running step reads again');

  const failing = createResourcesHandler({ read: async () => { throw new Error('boom'); } });
  const d = ctx({});
  await failing.start(d);
  assert.deepEqual(d.completed.all, { mem_avail_mb: null, mem_total_mb: null, cpus: null, load_1m: null, disk_free_mb: null, gpu: null, gpu_busy: false, gpu_queue: 0, enough: true, why: null });
});

// ─── the file ────────────────────────────────────────────────────────────────

const problemsOf = (text) => {
  const checked = validatePipelineText(text);
  return [...(checked.errors || []), ...(checked.problems || [])].map((problem) => problem.message);
};

const ROOM = lines('---', 'pipeline: room', 'version: 1',
  'segments:',
  '  room:',
  '    type: resources',
  '    inputs: { path: { value: /home/dev/builds } }',
  '    min_mem_mb: 4000',
  '    min_disk_mb: 20000',
  '    max_load: 4',
  '    needs_gpu: false',
  '  route:',
  '    type: branch',
  '    inputs: { enough: room.enough }',
  '    when:',
  '      - if: enough == true',
  '        then: build',
  '    else: wait',
  '  build:',
  '    type: agent',
  '    inputs: { mem: room.mem_avail_mb, all: room.all }',
  '  wait:',
  '    type: agent',
  '    inputs: { why: room.why }',
  '---', '');

test('the file: limits and the path input save clean; bad limits and a disk limit without a path are problems', () => {
  assert.deepEqual(problemsOf(ROOM), []);
  assert.deepEqual(problemsOf(ROOM.replace('    inputs: { path: { value: /home/dev/builds } }\n', '')), [
    'segment room: min_disk_mb needs a path input: the folder whose disk is measured',
  ]);
  assert.ok(problemsOf(ROOM.replace('min_mem_mb: 4000', 'min_mem_mb: -1')).some((message) => /min_mem_mb must be a number, 0 or more/.test(message)));
  assert.ok(problemsOf(ROOM.replace('needs_gpu: false', 'needs_gpu: maybe')).some((message) => /needs_gpu must be true or false/.test(message)));
  assert.ok(problemsOf(ROOM.replace('max_load: 4', 'max_cpu: 4')).some((message) => /unknown property "max_cpu"/.test(message)));
  // It reads this relay only: relay: is a save problem.
  assert.deepEqual(problemsOf(ROOM.replace('    max_load: 4\n', '    max_load: 4\n    relay: build-box\n')), [
    'segment room: relay is a property of script, pipeline segments, not of resources',
  ]);
  // A fixed output cannot be declared again.
  assert.ok(problemsOf(ROOM.replace('    needs_gpu: false\n', '    needs_gpu: false\n    outputs: [{ name: gpu, type: boolean }]\n'))
    .some((message) => /always has the output gpu/.test(message)));
  // Wiring checks the fixed ports' types.
  assert.ok(problemsOf(ROOM.replace('inputs: { mem: room.mem_avail_mb, all: room.all }', 'inputs: { mem: { from: room.mem_avail_mb, type: text } }'))
    .some((message) => /it takes text, but room.mem_avail_mb gives number/.test(message)));
});

test('a run: the resources step reads this relay and the branch goes on by enough', async (t) => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, logger: QUIET });
  t.after(() => { parts.close(); db.close(); });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {} });
  const text = ROOM.replace('/home/dev/builds', JSON.stringify(os.tmpdir().replace(/\\/g, '/'))).replace('min_mem_mb: 4000', 'min_mem_mb: 1').replace('min_disk_mb: 20000', 'min_disk_mb: 1').replace('    max_load: 4\n', '');
  assert.deepEqual(problemsOf(text), []);
  parts.service().create(OWNER, { text, state: 'active' });
  const answer = parts.engine().trigger({ pipeline: 'room', source: MANUAL, inputs: {} });
  await parts.engine().idle();
  const steps = Object.fromEntries(parts.engine().readRun(answer.runId).steps.map((step) => [step.segment, step]));
  assert.equal(steps.room.state, 'succeeded', JSON.stringify(steps.room.error));
  const out = steps.room.outputs;
  assert.equal(out.enough, true, out.why);
  assert.ok(out.mem_avail_mb > 0 && out.cpus >= 1 && out.disk_free_mb > 0, JSON.stringify(out));
  assert.equal(out.gpu_queue, 0);
  assert.equal(out.gpu_busy, false);
  assert.equal(steps.route.state, 'succeeded');
  assert.equal(steps.wait.state, 'skipped');
  const build = started.find((ctx) => ctx.step.segment === 'build');
  assert.deepEqual(build.inputs.all, out.all);
});

test('a run: values the relay does not give are left out; a wire with required: false still runs its step, a short wire fails with has no value', async (t) => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, logger: QUIET });
  t.after(() => { parts.close(); db.close(); });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {} });
  // A Windows-like read without a path: no load, no disk, the GPU not checked.
  parts.engine().registerHandler('resources', createResourcesHandler({
    read: async () => ({ mem_avail_mb: 2048, mem_total_mb: 8192, cpus: 4, load_1m: null, disk_free_mb: null, gpu: null, gpu_busy: false, gpu_queue: 0 }),
  }));
  const text = lines('---', 'pipeline: wired', 'version: 1',
    'segments:',
    '  room: { type: resources }',
    '  long:',
    '    type: agent',
    '    inputs:',
    '      load: { from: room.load_1m, required: false }',
    '      disk: { from: room.disk_free_mb, required: false }',
    '      gpu: { from: room.gpu, required: false }',
    '      mem: room.mem_avail_mb',
    '  short:',
    '    type: agent',
    '    inputs: { load: room.load_1m }',
    '---', '');
  assert.deepEqual(problemsOf(text), []);
  parts.service().create(OWNER, { text, state: 'active' });
  const answer = parts.engine().trigger({ pipeline: 'wired', source: MANUAL, inputs: {} });
  await parts.engine().idle();
  const steps = Object.fromEntries(parts.engine().readRun(answer.runId).steps.map((step) => [step.segment, step]));
  assert.equal(steps.room.state, 'succeeded', JSON.stringify(steps.room.error));
  assert.deepEqual(['load_1m', 'disk_free_mb', 'gpu'].map((name) => name in steps.room.outputs), [false, false, false]);
  const long = started.find((ctx) => ctx.step.segment === 'long');
  assert.ok(long, 'the step with required: false wires runs');
  assert.deepEqual(long.inputs, { mem: 2048 });
  assert.equal(started.some((ctx) => ctx.step.segment === 'short'), false);
  assert.equal(steps.short.state, 'failed');
  assert.match(JSON.stringify(steps.short.error), /input load has no value/);
});
