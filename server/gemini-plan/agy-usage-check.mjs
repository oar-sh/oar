// "Check quota now" on the Gemini (Google AI plan) usage card: one
// `agy usage --json` per click of the owner's, never on a timer, a card open,
// a refresh or a turn. agy has no switch to keep that call's telemetry off,
// which is why it runs only on a click (the owner's decision on the usage
// slice). The launch is the usual one (agy-launch.mjs, quotaCheck): the
// verified binary, the scrubbed env with HOME at the private agy home and
// AGY_CLI_DISABLE_AUTO_UPDATE=true. OAR reads agy's stdout only; it never
// opens anything in agy's home.
//
// agy 1.5.24's answer (`agy usage --json`):
//   { command: { data: { groups: [{ description?, buckets: [
//       { id, name, window, remaining_fraction, reset_time } ] }] } } }
// Plus has one bucket, `gemini-weekly`. Since agy 1.5.28 a bucket leaves out
// remaining_fraction and remaining_amount when it has no data for them, and a
// count-based bucket carries remaining_amount (a count left) instead of the
// fraction: both are read, each null when absent.
import { spawn } from 'node:child_process';

import { agyLaunchSpawn } from './agy-launch.mjs';
import { scrubAgyPaths, scrubAgyText } from './agy-scrub.mjs';

export const AGY_USAGE_TIMEOUT_MS = 30_000;
const STDOUT_MAX_BYTES = 256 * 1024;
const STDERR_TAIL_CHARS = 600;
const TEXT_MAX = 200;

function text(value, max = TEXT_MAX) {
  return String(value ?? '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);
}

function fraction(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
}

// A count left: a whole number at or above 0, else null.
function amount(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function iso(value) {
  const ms = Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * The buckets of agy's usage answer, or null when the text is not one.
 * @returns {{ buckets: Array<{ id: string, name: string, window: string,
 *   remainingFraction: number|null, remainingAmount: number|null,
 *   resetAt: string|null }>, note: string } | null}
 */
export function parseAgyUsageJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ''));
  } catch {
    return null;
  }
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const buckets = [];
  const notes = [];
  for (const group of groups) {
    const description = text(group?.description, 400);
    if (description) notes.push(description);
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const id = text(bucket?.id);
      if (!id) continue;
      buckets.push({
        id,
        name: text(bucket?.name) || id,
        window: text(bucket?.window),
        remainingFraction: fraction(bucket?.remaining_fraction),
        remainingAmount: amount(bucket?.remaining_amount),
        resetAt: iso(bucket?.reset_time),
      });
    }
  }
  return { buckets, note: notes.join(' ') };
}

/**
 * Runs `agy usage --json` once and answers what it said.
 * @param {object} launch resolveAgyLaunch({ mode: 'usage', quotaCheck: true }) when ok
 * @returns {Promise<{ ok: true, buckets: object[], note: string } | { ok: false, code: string, message: string }>}
 */
export function runAgyUsage(launch, { cwd, spawnImpl = spawn, timeoutMs = AGY_USAGE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = agyLaunchSpawn(launch, spawnImpl)(launch.command, launch.args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, code: 'gemini-plan.quota_check_failed', message: text(error?.message || 'agy did not start') });
      return;
    }
    const out = [];
    let outBytes = 0;
    let err = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, code: 'gemini-plan.quota_check_timeout', message: 'agy usage did not answer in time' });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes <= STDOUT_MAX_BYTES) out.push(chunk);
    });
    child.stderr?.on('data', (chunk) => { err = `${err}${chunk}`.slice(-4 * STDERR_TAIL_CHARS); });
    child.on('error', (error) => finish({ ok: false, code: 'gemini-plan.quota_check_failed', message: text(error?.message || 'agy did not start') }));
    child.on('close', (code) => {
      const parsed = outBytes <= STDOUT_MAX_BYTES ? parseAgyUsageJson(Buffer.concat(out).toString('utf8')) : null;
      if (code === 0 && parsed) {
        finish({ ok: true, ...parsed });
        return;
      }
      const tail = scrubAgyText(err, '', { links: 'remove' }).trim().slice(-STDERR_TAIL_CHARS);
      finish({
        ok: false,
        code: 'gemini-plan.quota_check_failed',
        message: code === 0 ? 'agy usage answered something OAR cannot read' : `agy usage ended with code ${code}${tail ? `: ${tail}` : ''}`,
      });
    });
  });
}

/**
 * The relay's one quota check: `check()` runs agy once per call (a call
 * while one runs gets that one's answer, no second agy), `last()` is the
 * latest answer, kept in memory until the next click.
 *
 * @param {object} deps
 * @param {() => object} deps.launch resolveAgyLaunch for a quota check
 * @param {() => string} deps.cwd the scratch cwd agy runs in
 * @param {Function} [deps.run] runAgyUsage
 * @param {() => number} [deps.now]
 */
export function createAgyQuotaCheck({ launch, cwd, run = runAgyUsage, now = Date.now, runOptions = {} } = {}) {
  let latest = null;
  let inFlight = null;

  async function once() {
    const resolved = launch();
    if (!resolved?.ok) {
      return { ok: false, code: String(resolved?.code || 'gemini-plan.quota_check_failed'), message: text(resolved?.message || 'agy is not ready', 400) };
    }
    return run(resolved, { cwd: cwd(), ...runOptions });
  }

  function check() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      let result;
      try {
        result = await once();
      } catch (error) {
        result = { ok: false, code: 'gemini-plan.quota_check_failed', message: text(error?.message || 'the quota check failed', 400) };
      }
      if (!result?.ok && result?.message) result = { ...result, message: scrubAgyPaths(result.message) };
      latest = { ...result, checkedAt: new Date(now()).toISOString() };
      return latest;
    })().finally(() => { inFlight = null; });
    return inFlight;
  }

  return {
    check,
    last: () => (latest ? { ...latest } : null),
    running: () => inFlight !== null,
  };
}

/**
 * The reset the latest successful check named, while it is still ahead:
 * the soonest of the buckets with the least left. Null otherwise.
 */
export function quotaResetOf(result, nowMs = Date.now()) {
  if (!result?.ok || !Array.isArray(result.buckets)) return null;
  const ahead = result.buckets.filter((bucket) => Date.parse(bucket.resetAt || '') > nowMs);
  if (!ahead.length) return null;
  // A count-based bucket (no fraction) counts as used up at an amount of 0.
  const leftOf = (bucket) => bucket.remainingFraction ?? (bucket.remainingAmount === 0 ? 0 : 1);
  const least = Math.min(...ahead.map(leftOf));
  const resetAt = ahead
    .filter((bucket) => leftOf(bucket) === least)
    .map((bucket) => bucket.resetAt)
    .sort()[0];
  return { resetAt, checkedAt: result.checkedAt || null };
}
