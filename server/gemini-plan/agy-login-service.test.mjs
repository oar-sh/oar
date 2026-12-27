import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildAgyArgs } from './agy-args.mjs';
import { buildAgyEnv } from './agy-env.mjs';
import { AGY_LOGIN_STATES, createAgyLoginService, parseAgyLoginInput } from './agy-login-service.mjs';

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/fake-agy-login.mjs');
const HOME = path.resolve('/home/dev/.oar/data/gemini-plan/home');

function launch(env = {}) {
  return {
    ok: true,
    command: '/opt/fake/agy',
    args: buildAgyArgs({ mode: 'login' }),
    env: { ...buildAgyEnv({ PATH: process.env.PATH, GOOGLE_API_KEY: 'fake' }, { privateHome: HOME, mode: 'login' }), ...env },
    privateHome: process.cwd(),
  };
}

/** Runs the fake login agent with node in place of agy, recording each spawn. */
function harness({ mode = 'normal', status = 'signed_in', ...rest } = {}) {
  const spawns = [];
  const stdinWrites = [];
  const spawnImpl = (command, args, options) => {
    spawns.push({ command, args, options });
    const child = spawn(process.execPath, [FIXTURE, ...args], { ...options, env: { ...options.env, FAKE_AGY_LOGIN_MODE: mode } });
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...more) => { stdinWrites.push(String(chunk)); return write(chunk, ...more); };
    return child;
  };
  let probes = 0;
  let changes = 0;
  const service = createAgyLoginService({
    resolveLaunch: () => launch(),
    probeStatus: async () => { probes += 1; return { state: status }; },
    onStatusChange: () => { changes += 1; },
    spawnImpl,
    ...rest,
  });
  return { service, spawns, stdinWrites, probes: () => probes, changes: () => changes };
}

async function until(predicate, ms = 5_000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('input parsing: a code, a landing address with code=, and one without', () => {
  assert.deepEqual(parseAgyLoginInput('  4/0fake-code-ok  '), { ok: true, code: '4/0fake-code-ok' });
  assert.deepEqual(parseAgyLoginInput('https://antigravity.google/oauth-callback?state=s&code=4%2F0fake-code-ok&scope=x'),
    { ok: true, code: '4/0fake-code-ok' });
  assert.deepEqual(parseAgyLoginInput('antigravity.google/oauth-callback?code=fake-code-ok'), { ok: true, code: 'fake-code-ok' });
  assert.equal(parseAgyLoginInput('https://antigravity.google/oauth-callback').error, 'no_code');
  assert.match(parseAgyLoginInput('https://antigravity.google/oauth-callback?state=x').message, /has no code/);
  assert.equal(parseAgyLoginInput('').error, 'empty');
  assert.equal(parseAgyLoginInput('two words').error, 'bad_code');
  assert.equal(parseAgyLoginInput('x'.repeat(5000)).error, 'too_long');
});

test('sign-in: link, one code written once, exit 0, probe says signed in', async () => {
  const h = harness();
  const started = h.service.start();
  assert.equal(started.ok, true);
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  const { url } = h.service.snapshot();
  assert.match(url, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?/);
  // Reopening Settings returns the same link, no second process.
  assert.equal(h.service.start().url, url);
  assert.equal(h.spawns.length, 1);
  assert.deepEqual(h.spawns[0].args, ['acp', '--login', '--disable-telemetry']);
  assert.equal(h.spawns[0].options.env.GOOGLE_API_KEY, undefined);
  assert.equal(h.spawns[0].options.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(h.spawns[0].options.shell, false);

  assert.deepEqual(h.service.submitCode('https://antigravity.google/oauth-callback?code=4%2F0fake-code-ok'), { ok: true, state: 'exchanging' });
  const again = h.service.submitCode('4/0fake-code-ok');
  assert.deepEqual([again.status, again.error], [409, 'already_sent']);
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.SUCCESS);
  assert.deepEqual(h.stdinWrites, ['4/0fake-code-ok\n']);
  assert.equal(h.probes(), 1);
  assert.equal(h.service.submitCode('4/0fake-code-ok').status, 409);
});

test('a landing address without a code is refused locally and the process lives on', async () => {
  const h = harness();
  h.service.start();
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  const refused = h.service.submitCode('https://antigravity.google/oauth-callback');
  assert.deepEqual([refused.status, refused.error], [400, 'no_code']);
  assert.deepEqual(h.stdinWrites, []);
  assert.equal(h.service.snapshot().state, AGY_LOGIN_STATES.AWAITING_CODE);
  assert.equal(h.service.submitCode('fake-code-ok').ok, true);
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.SUCCESS);
});

test('a rejected code ends in error with a scrubbed tail; only a new link goes on', async () => {
  const h = harness();
  h.service.start();
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  h.service.submitCode('4/0wrongCodeABCDEFGH');
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.ERROR);
  const { error } = h.service.snapshot();
  assert.match(error, /did not accept that code/);
  assert.match(error, /invalid_grant/);
  assert.doesNotMatch(error, /wrongCode|1\/\/fakeRefresh|https?:\/\//);
  assert.equal(h.service.submitCode('fake-code-ok').error, 'no_login');
  h.service.start();
  assert.equal(h.spawns.length, 2);
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  h.service.cancel();
});

test('a rejected code that is not Google-shaped never reaches the error tail', async () => {
  const h = harness();
  h.service.start();
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  h.service.submitCode('notGoogleShapedXYZ789');
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.ERROR);
  const { error } = h.service.snapshot();
  assert.match(error, /invalid_grant/);
  assert.match(error, /\[redacted\]/);
  assert.doesNotMatch(error, /notGoogleShaped|XYZ789|1\/\/fakeRefresh/);
  h.service.cancel();
});

test('agy dying before the code is an error, never a silent restart', async () => {
  const h = harness({ mode: 'die-before-code' });
  h.service.start();
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.ERROR);
  assert.match(h.service.snapshot().error, /ended before the sign-in finished/);
  assert.doesNotMatch(h.service.snapshot().error, /ya29\./);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(h.spawns.length, 1);
});

/** Timers the test fires by hand: [{ fn, ms }]. */
function manualTimers() {
  const timers = [];
  return {
    timers,
    setTimeoutImpl: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimeoutImpl: (t) => { if (t) t.cleared = true; },
    fire: (ms) => { for (const t of timers) if (t.ms === ms && !t.cleared) { t.cleared = true; t.fn(); } },
  };
}

test('no link in time is an error; the 10 minute timeout kills a waiting sign-in', async () => {
  const link = manualTimers();
  const h = harness({ mode: 'no-url', linkTimeoutMs: 111, setTimeoutImpl: link.setTimeoutImpl, clearTimeoutImpl: link.clearTimeoutImpl });
  h.service.start();
  link.fire(111);
  assert.equal(h.service.snapshot().state, AGY_LOGIN_STATES.ERROR);
  assert.match(h.service.snapshot().error, /no sign-in link/);

  const clock = manualTimers();
  const kills = [];
  const t = harness({ setTimeoutImpl: clock.setTimeoutImpl, clearTimeoutImpl: clock.clearTimeoutImpl,
    killChild: (child, signal) => { kills.push(signal); child.kill(signal); } });
  t.service.start();
  assert.ok(clock.timers.some((timer) => timer.ms === 10 * 60 * 1000));
  await until(() => t.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  clock.fire(10 * 60 * 1000);
  assert.equal(t.service.snapshot().code, 'timeout');
  assert.match(t.service.snapshot().error, /timed out/);
  assert.deepEqual(kills, ['SIGTERM']);
  assert.equal(t.service.submitCode('fake-code-ok').error, 'no_login');
});

test('cancel kills the process and resets to idle', async () => {
  const kills = [];
  const h = harness({ killChild: (child, signal) => { kills.push(signal); child.kill(signal); } });
  h.service.start();
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  assert.equal(h.service.cancel().state, 'idle');
  assert.deepEqual(kills, ['SIGTERM']);
  assert.equal(h.service.submitCode('fake-code-ok').error, 'no_login');
});

test('exit 0 but the probe disagrees is an error', async () => {
  const h = harness({ status: 'signed_out' });
  h.service.start();
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.AWAITING_CODE);
  h.service.submitCode('fake-code-ok');
  await until(() => h.service.snapshot().state === AGY_LOGIN_STATES.ERROR);
  assert.match(h.service.snapshot().error, /status check says signed_out/);
});

test('a launch that is not ready, or spawns off, never starts a process', () => {
  let spawned = 0;
  const notReady = createAgyLoginService({
    resolveLaunch: () => ({ ok: false, code: 'gemini-plan.agy_hash', message: 'not on the list' }),
    probeStatus: async () => ({}),
    spawnImpl: () => { spawned += 1; },
  });
  const result = notReady.start();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'gemini-plan.agy_hash');
  const badArgs = createAgyLoginService({
    resolveLaunch: () => ({ ...launch(), args: ['acp', '--login'] }), probeStatus: async () => ({}), spawnImpl: () => { spawned += 1; },
  });
  assert.equal(badArgs.start().ok, false);
  assert.match(badArgs.snapshot().error, /disable-telemetry/);
  const off = createAgyLoginService({ cliSpawnDisabled: true, resolveLaunch: () => launch(), probeStatus: async () => ({}), spawnImpl: () => { spawned += 1; } });
  assert.equal(off.start().ok, false);
  assert.equal(spawned, 0);
});
