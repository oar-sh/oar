'use strict';

/**
 * The `resources` segment (shared/pipeline-local-segments.mjs): what this
 * relay has free right now, read in milliseconds, read-only. No script, no
 * agent, no other relay.
 *
 * - Memory: Linux (WSL too) from /proc/meminfo (MemAvailable, MemTotal);
 *   elsewhere node's os.freemem() / os.totalmem(), which on Windows is the
 *   available physical memory.
 * - CPUs: os.availableParallelism(). Load: /proc/loadavg on Linux,
 *   os.loadavg() on macOS; Windows has none (null).
 * - Disk: fs.statfs of the `path` input (an absolute path), the space a
 *   normal user may still write; null without a path or when it cannot be
 *   read.
 * - GPU: `gpu` is not checked by default (null), like the load on Windows:
 *   relayHasGpu is the one place a GPU source goes. `gpu_busy` and
 *   `gpu_queue` come from the relay's GPU line (pipeline-resources.mjs).
 *
 * A value that cannot be read is null (left out of its port), never a
 * failed step. Limits on the segment give `enough` and `why`: the first
 * limit missed, in the order min_mem_mb, min_disk_mb, max_load, needs_gpu,
 * else null. Unknown memory or disk misses its limit (`why` says it is
 * unknown); an unknown load (Windows) leaves max_load unchecked, and an
 * unknown GPU leaves needs_gpu unchecked.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RESOURCES_OUTPUTS, RESOURCES_PATH_INPUT } from '../../shared/pipeline-local-segments.mjs';

const MB = 1024 * 1024;
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const roundMb = (bytes) => (isNumber(bytes) && bytes >= 0 ? Math.floor(bytes / MB) : null);

/**
 * What `needs_gpu` asks for once `gpu` is known. 'free': `gpu`, and the
 * GPU slot free now (nobody holds it, nobody waits); 'present': `gpu` alone.
 */
export const NEEDS_GPU_RULE = 'free';

/** /proc/meminfo's MemAvailable and MemTotal in MB, or null. */
export function parseMeminfo(text) {
  const read = (name) => {
    const match = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, 'm').exec(String(text || ''));
    return match ? Math.floor(Number(match[1]) / 1024) : null;
  };
  const avail = read('MemAvailable');
  const total = read('MemTotal');
  return avail === null || total === null ? null : { avail, total };
}

/** /proc/loadavg's 1-minute load, or null. */
export function parseLoadavg(text) {
  const first = Number(String(text || '').trim().split(/\s+/)[0]);
  return String(text || '').trim() && isNumber(first) ? first : null;
}

/**
 * Whether this relay has a GPU: true, false, or null (not checked). No
 * source is set up yet, so it is null; a GPU source changes only this.
 */
export function relayHasGpu() {
  return null;
}

/** Why the GPU does not meet `needs_gpu`, or null; an unknown `gpu` is not checked. */
export function gpuShortfall({ gpu, gpu_busy: busy, gpu_queue: queue }, rule = NEEDS_GPU_RULE) {
  if (typeof gpu !== 'boolean') return null;
  if (!gpu) return 'this relay has no GPU';
  if (rule === 'present') return null;
  if (busy) return 'the GPU slot is taken';
  if (queue > 0) return `${queue} step${queue === 1 ? '' : 's'} wait${queue === 1 ? 's' : ''} for the GPU`;
  return null;
}

/** The first limit of `segment` that `values` miss, or null (all met, or none set). */
export function resourcesShortfall(values, segment = {}, { gpuRule = NEEDS_GPU_RULE } = {}) {
  const limit = (key) => (isNumber(segment?.[key]) ? segment[key] : null);
  const minMem = limit('min_mem_mb');
  if (minMem !== null) {
    if (!isNumber(values.mem_avail_mb)) return 'free memory is unknown on this relay';
    if (values.mem_avail_mb < minMem) return `free memory ${values.mem_avail_mb} MB is below min_mem_mb ${minMem}`;
  }
  const minDisk = limit('min_disk_mb');
  if (minDisk !== null) {
    if (!isNumber(values.disk_free_mb)) return 'free disk is unknown (give an absolute path input that exists)';
    if (values.disk_free_mb < minDisk) return `free disk ${values.disk_free_mb} MB is below min_disk_mb ${minDisk}`;
  }
  // No load (Windows): max_load is not checked; zeros are never taken for a load.
  const maxLoad = limit('max_load');
  if (maxLoad !== null && isNumber(values.load_1m) && values.load_1m > maxLoad) return `load ${values.load_1m} is above max_load ${maxLoad}`;
  if (segment?.needs_gpu === true) return gpuShortfall(values, gpuRule);
  return null;
}

/** The path the `path` input names (a text, or a file or folder ref), or ''. */
function pathOf(value) {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && typeof value.path === 'string') return value.path.trim();
  return '';
}

/**
 * Reads the values: { mem_avail_mb, mem_total_mb, cpus, load_1m, disk_free_mb,
 * gpu, gpu_busy, gpu_queue }, null where unknown. Never throws.
 */
export async function readResources({
  diskPath = '',
  platform = process.platform,
  readFile = (file) => fs.readFileSync(file, 'utf8'),
  statfs = (dir) => fs.promises.statfs(dir),
  osApi = os,
  gpu = relayHasGpu,
  gpuLine = () => [],
} = {}) {
  const attempt = (fn, fallback = null) => {
    try { return fn(); } catch { return fallback; }
  };
  const linux = platform === 'linux';
  let mem = linux ? attempt(() => parseMeminfo(readFile('/proc/meminfo'))) : null;
  if (!mem) {
    const avail = roundMb(attempt(() => osApi.freemem()));
    const total = roundMb(attempt(() => osApi.totalmem()));
    mem = { avail, total };
  }
  const cpus = attempt(() => (typeof osApi.availableParallelism === 'function' ? osApi.availableParallelism() : osApi.cpus().length));
  // Windows: os.loadavg() answers zeros, which are no load.
  let load = null;
  if (linux) load = attempt(() => parseLoadavg(readFile('/proc/loadavg')));
  if (load === null && platform !== 'win32') {
    const first = attempt(() => osApi.loadavg()[0]);
    load = isNumber(first) ? first : null;
  }
  let disk = null;
  const dir = String(diskPath || '');
  if (dir && path.isAbsolute(dir)) {
    try {
      const stats = await statfs(dir);
      disk = roundMb(Number(stats.bavail) * Number(stats.bsize));
    } catch {
      disk = null;
    }
  }
  const line = attempt(() => gpuLine(), []);
  const waits = Array.isArray(line) ? line : [];
  return {
    mem_avail_mb: isNumber(mem.avail) ? mem.avail : null,
    mem_total_mb: isNumber(mem.total) ? mem.total : null,
    cpus: isNumber(cpus) && cpus > 0 ? cpus : null,
    load_1m: isNumber(load) ? Math.round(load * 100) / 100 : null,
    disk_free_mb: disk,
    gpu: attempt(() => { const has = gpu(); return typeof has === 'boolean' ? has : null; }),
    gpu_busy: waits.some((entry) => entry?.granted),
    gpu_queue: waits.filter((entry) => entry && !entry.granted).length,
  };
}

/** The step's outputs from the values: known values in their ports, all of them (null where unknown) in `all`. */
export function resourcesOutputs(values, segment = {}, options = {}) {
  const why = resourcesShortfall(values, segment, options);
  const all = { ...values, enough: why === null, why };
  const outputs = {};
  for (const port of RESOURCES_OUTPUTS) {
    if (port.name === 'all') continue;
    if (all[port.name] !== null && all[port.name] !== undefined) outputs[port.name] = all[port.name];
  }
  outputs.all = all;
  return outputs;
}

/**
 * The engine handler. `read` reads the values (readResources with the
 * relay's GPU line); `gpuRule` is NEEDS_GPU_RULE unless a test sets it.
 */
export function createResourcesHandler({ gpuLine = () => [], read = readResources, gpuRule = NEEDS_GPU_RULE } = {}) {
  async function start(ctx) {
    let values;
    try {
      values = await read({ diskPath: pathOf(ctx.inputs?.[RESOURCES_PATH_INPUT]), gpuLine });
    } catch {
      values = { mem_avail_mb: null, mem_total_mb: null, cpus: null, load_1m: null, disk_free_mb: null, gpu: null, gpu_busy: false, gpu_queue: 0 };
    }
    ctx.complete(resourcesOutputs(values, ctx.segment || {}, { gpuRule }));
  }
  return Object.freeze({
    start,
    // Read-only and quick: a step cut off by a restart reads again.
    restore(ctx) {
      if (ctx.step?.state === 'running') return start(ctx);
      return undefined;
    },
    cancel() {},
  });
}
