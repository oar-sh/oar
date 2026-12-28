import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { AGY_QUOTA_CHECK_ARGS, buildAgyArgs } from './agy-args.mjs';
import { buildAgyEnv } from './agy-env.mjs';
import { createAgyQuotaCheck, parseAgyUsageJson, quotaResetOf, runAgyUsage } from './agy-usage-check.mjs';

// "Check quota now": one `agy usage --json` per click, through the usual
// launch (the verified binary, the scrubbed env), read from stdout only.

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/fake-agy-usage.mjs');
const tempDirs = [];
const children = [];
// The hang case's child is killed on timeout, but on Windows its exit (and the
// release of its cwd inside the temp folder) lands later: wait for every child
// to end before removing the folders, or rmSync fails with EPERM.
const exited = (child) => (child.exitCode !== null || child.signalCode !== null
  ? Promise.resolve()
  : new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  }));
after(async () => {
  await Promise.all(children.map(exited));
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function setup(fakeEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-agy-usage-'));
  tempDirs.push(dir);
  const logFile = path.join(dir, 'runs.log');
  const launch = {
    ok: true,
    command: '/opt/fake/agy',
    args: buildAgyArgs({ mode: 'usage', quotaCheck: true }),
    env: buildAgyEnv({ PATH: process.env.PATH, HOME: '/home/dev', GEMINI_API_KEY: 'fake', OAR_AGENT_TOKEN: 'fake' }, { privateHome: dir, mode: 'usage' }),
    entry: { version: '9.9.9' },
    quotaCheck: true,
  };
  const spawns = [];
  const spawnImpl = (command, args, options) => {
    spawns.push({ command, args, options });
    const child = spawn(process.execPath, [FIXTURE, ...args], { ...options, env: { ...options.env, FAKE_AGY_LOG: logFile, ...fakeEnv } });
    children.push(child);
    return child;
  };
  const runs = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { dir, launch, spawnImpl, spawns, runs };
}

test('the answer is parsed into buckets: fraction, reset, name, and the group note', () => {
  const parsed = parseAgyUsageJson(JSON.stringify({ command: { data: { groups: [
    { description: 'Plus has a weekly limit.', buckets: [{ id: 'gemini-weekly', name: 'Gemini weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: '2031-01-08T00:00:00Z' }] },
  ] } } }));
  assert.deepEqual(parsed, {
    buckets: [{ id: 'gemini-weekly', name: 'Gemini weekly', window: 'weekly', remainingFraction: 0.25, remainingAmount: null, resetAt: '2031-01-08T00:00:00.000Z' }],
    note: 'Plus has a weekly limit.',
  });
  // Out of range and missing figures are clamped or left unknown.
  const odd = parseAgyUsageJson(JSON.stringify({ command: { data: { groups: [{ buckets: [{ id: 'b', remaining_fraction: 1.7 }, { id: 'c' }, { name: 'no id' }] }] } } }));
  assert.deepEqual(odd.buckets.map((b) => [b.id, b.name, b.remainingFraction, b.resetAt]), [['b', 'b', 1, null], ['c', 'c', null, null]]);
  assert.equal(parseAgyUsageJson('not json'), null);
  assert.equal(parseAgyUsageJson(JSON.stringify({ command: {} })), null);
});

test('agy 1.5.28+: a count-based bucket carries remaining_amount without a fraction; both are read', async () => {
  const s = setup({ FAKE_AGY_USAGE: 'count' });
  const result = await runAgyUsage(s.launch, { cwd: s.dir, spawnImpl: s.spawnImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(result.buckets.map((b) => [b.id, b.remainingFraction, b.remainingAmount, b.resetAt]), [
    ['gemini-weekly', 0.42, null, '2031-01-08T00:00:00.000Z'],
    ['sample-requests', null, 12, '2031-01-02T00:00:00.000Z'],
  ]);
  // Odd amounts: negative, not a number, a boolean or a blank string are unknown; a fraction of a count is cut.
  const odd = parseAgyUsageJson(JSON.stringify({ command: { data: { groups: [{ buckets: [
    { id: 'a', remaining_amount: -1 }, { id: 'b', remaining_amount: 'lots' }, { id: 'c', remaining_amount: true }, { id: 'd', remaining_amount: '7.9' }, { id: 'e', remaining_amount: 0 },
    { id: 'f', remaining_amount: '   ' }, { id: 'g', remaining_amount: '' },
  ] }] } } }));
  assert.deepEqual(odd.buckets.map((b) => [b.id, b.remainingAmount]), [['a', null], ['b', null], ['c', null], ['d', 7], ['e', 0], ['f', null], ['g', null]]);
});

test('quotaResetOf: a count-based bucket at 0 counts as used up, one with a count left as not', () => {
  const now = Date.parse('2031-01-01T00:00:00Z');
  const quota = (amount) => ({ ok: true, checkedAt: '2031-01-01T00:00:00.000Z', buckets: [
    { id: 'w', remainingFraction: 0.5, remainingAmount: null, resetAt: '2031-01-08T00:00:00.000Z' },
    { id: 'r', remainingFraction: null, remainingAmount: amount, resetAt: '2031-01-02T00:00:00.000Z' },
  ] });
  assert.equal(quotaResetOf(quota(0), now).resetAt, '2031-01-02T00:00:00.000Z');
  assert.equal(quotaResetOf(quota(12), now).resetAt, '2031-01-08T00:00:00.000Z');
});

test('one run spawns agy once with exactly usage --json, the private HOME and the update switch, no OAR or Google variables', async () => {
  const s = setup();
  const result = await runAgyUsage(s.launch, { cwd: s.dir, spawnImpl: s.spawnImpl });
  assert.equal(result.ok, true);
  assert.deepEqual(result.buckets.map((b) => [b.id, b.remainingFraction, b.resetAt]), [['gemini-weekly', 0.375, '2031-01-08T00:00:00.000Z']]);
  assert.equal(s.spawns.length, 1);
  assert.deepEqual(s.spawns[0].args, ['usage', '--json']);
  assert.deepEqual(AGY_QUOTA_CHECK_ARGS, ['usage', '--json']);
  assert.equal(s.spawns[0].options.shell, false);
  assert.equal(s.spawns[0].options.env, s.launch.env);
  const [run] = s.runs();
  assert.deepEqual(run, { argv: ['usage', '--json'], home: s.dir, autoUpdate: 'true', names: [] });
});

test('a launch with other arguments is refused before anything runs', async () => {
  const s = setup();
  const bad = await runAgyUsage({ ...s.launch, args: ['usage', '--json', '--verbose'] }, { cwd: s.dir, spawnImpl: s.spawnImpl });
  assert.equal(bad.ok, false);
  assert.equal(s.spawns.length, 0);
  // Without the quota-check mark, usage stays refused (fail closed).
  const unmarked = await runAgyUsage({ ...s.launch, quotaCheck: false }, { cwd: s.dir, spawnImpl: s.spawnImpl });
  assert.equal(unmarked.ok, false);
  assert.match(unmarked.message, /telemetry off/);
  assert.equal(s.spawns.length, 0);
});

test('failures: an exit with a scrubbed stderr tail, an unreadable answer, a hang', async () => {
  const fail = setup({ FAKE_AGY_USAGE: 'fail' });
  const failed = await runAgyUsage(fail.launch, { cwd: fail.dir, spawnImpl: fail.spawnImpl });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'gemini-plan.quota_check_failed');
  assert.match(failed.message, /ended with code 1/);
  assert.doesNotMatch(failed.message, /ya29\.fake/);
  const garbage = setup({ FAKE_AGY_USAGE: 'garbage' });
  assert.match((await runAgyUsage(garbage.launch, { cwd: garbage.dir, spawnImpl: garbage.spawnImpl })).message, /cannot read/);
  const hang = setup({ FAKE_AGY_USAGE: 'hang' });
  const hung = await runAgyUsage(hang.launch, { cwd: hang.dir, spawnImpl: hang.spawnImpl, timeoutMs: 300 });
  assert.deepEqual([hung.ok, hung.code], [false, 'gemini-plan.quota_check_timeout']);
});

test('the check runs agy exactly once per call, never on its own; a call during a run joins it', async () => {
  let runs = 0;
  let release;
  const check = createAgyQuotaCheck({
    launch: () => ({ ok: true }),
    cwd: () => '/tmp/none',
    now: () => Date.parse('2031-01-01T10:00:00Z'),
    run: () => { runs += 1; return new Promise((resolve) => { release = () => resolve({ ok: true, buckets: [], note: '' }); }); },
  });
  // Made, read and asked whether it runs: no agy.
  assert.equal(check.last(), null);
  assert.equal(check.running(), false);
  assert.equal(runs, 0);
  const first = check.check();
  const second = check.check();
  assert.equal(runs, 1);
  assert.equal(check.running(), true);
  release();
  assert.deepEqual(await first, await second);
  assert.equal((await first).checkedAt, '2031-01-01T10:00:00.000Z');
  assert.equal(check.last().ok, true);
  assert.equal(runs, 1);
  const third = check.check();
  assert.equal(runs, 2);
  release();
  await third;
  check.last();
  assert.equal(runs, 2);
});

test('a refused launch is the answer, with no run', async () => {
  let runs = 0;
  const check = createAgyQuotaCheck({ launch: () => ({ ok: false, code: 'gemini-plan.agy_hash', message: 'hash differs' }), cwd: () => '/tmp/none', run: () => { runs += 1; } });
  const result = await check.check();
  assert.deepEqual([result.ok, result.code, result.message], [false, 'gemini-plan.agy_hash', 'hash differs']);
  assert.equal(runs, 0);
});

test('a failed check keeps no absolute path in its message (card, API answer and remote read this)', async () => {
  const check = createAgyQuotaCheck({
    launch: () => ({ ok: true }),
    cwd: () => '/tmp/none',
    run: () => { throw Object.assign(new Error("EPERM: operation not permitted, symlink '/home/dev/.oar/gemini-plan/home' -> '/home/dev/.oar/gemini-plan/usage-home/.gemini'"), { code: 'EPERM' }); },
  });
  const result = await check.check();
  assert.equal(result.ok, false);
  assert.equal(result.message, "EPERM: operation not permitted, symlink '…/home' -> '…/.gemini'");
  assert.equal(check.last().message, result.message);
  const win = createAgyQuotaCheck({
    launch: () => ({ ok: true }),
    cwd: () => '/tmp/none',
    run: async () => ({ ok: false, code: 'gemini-plan.quota_check_failed', message: 'agy usage ended with code 1: cannot open C:\\Users\\dev\\AppData\\Local\\oar\\gemini-plan\\home' }),
  });
  assert.equal((await win.check()).message, 'agy usage ended with code 1: cannot open …/home');
  assert.doesNotMatch(win.last().message, /dev|Users/);
});

test('the reset a check named: the soonest of the buckets with the least left, only while ahead', () => {
  const now = Date.parse('2031-01-01T10:00:00Z');
  const result = {
    ok: true,
    checkedAt: '2031-01-01T09:00:00.000Z',
    buckets: [
      { id: 'a', remainingFraction: 0.5, resetAt: '2031-01-02T00:00:00.000Z' },
      { id: 'b', remainingFraction: 0, resetAt: '2031-01-08T00:00:00.000Z' },
      { id: 'c', remainingFraction: 0, resetAt: '2031-01-05T00:00:00.000Z' },
      { id: 'd', remainingFraction: 0, resetAt: '2030-12-31T00:00:00.000Z' },
    ],
  };
  assert.deepEqual(quotaResetOf(result, now), { resetAt: '2031-01-05T00:00:00.000Z', checkedAt: '2031-01-01T09:00:00.000Z' });
  assert.equal(quotaResetOf({ ...result, ok: false }, now), null);
  assert.equal(quotaResetOf({ ok: true, buckets: [{ id: 'd', remainingFraction: 0, resetAt: '2030-12-31T00:00:00.000Z' }] }, now), null);
  assert.equal(quotaResetOf(null, now), null);
});
