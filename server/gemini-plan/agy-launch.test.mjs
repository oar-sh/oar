import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { agyLaunchSpawn, resolveAgyLaunch } from './agy-launch.mjs';
import { buildAgyEnv } from './agy-env.mjs';
import { scrubAgyText } from './agy-scrub.mjs';

const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-agy-launch-'));
  tempDirs.push(dir);
  return dir;
}

const verified = (extra = {}) => () => ({
  ok: true, command: '/opt/agy/agy', installPath: '/opt/agy/agy', entry: { version: '9.9.9' }, platformKey: 'linux_x64', pinned: false, source: 'install', ...extra,
});

test('a launch is the verified binary, the built args and env, and the private home', () => {
  const dataDir = tempDir();
  const launch = resolveAgyLaunch({
    mode: 'acp', dataDir, env: { PATH: '/usr/bin', HOME: '/home/dev', GOOGLE_API_KEY: 'fake' }, platform: 'linux', resolveBinary: verified(),
  });
  assert.equal(launch.ok, true);
  assert.equal(launch.command, '/opt/agy/agy');
  assert.equal(launch.privateHome, path.join(dataDir, 'gemini-plan', 'home'));
  // The default keeps agy's state out of the agent's HOME: --gemini-dir.
  assert.deepEqual(launch.args, ['acp', '--disable-telemetry', '--gemini-dir', launch.privateHome]);
  assert.equal(launch.env.HOME, '/home/dev');
  assert.equal(launch.env.GOOGLE_API_KEY, undefined);
  assert.equal(launch.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(launch.homeMode, 'gemini-dir');
  const homeMode = resolveAgyLaunch({
    mode: 'acp', dataDir, env: { PATH: '/usr/bin', HOME: '/home/dev' }, platform: 'linux', resolveBinary: verified(), homeMode: 'home',
  });
  assert.deepEqual(homeMode.args, ['acp', '--disable-telemetry']);
  assert.equal(homeMode.env.HOME, homeMode.privateHome);
});

test('gemini-dir mode passes the private home as --gemini-dir; a usage launch is refused before anything runs', () => {
  const dataDir = tempDir();
  const common = { dataDir, env: { PATH: '/usr/bin', HOME: '/home/dev' }, platform: 'linux', resolveBinary: verified(), homeMode: 'gemini-dir' };
  const acp = resolveAgyLaunch({ ...common, mode: 'acp' });
  assert.deepEqual(acp.args, ['acp', '--disable-telemetry', '--gemini-dir', acp.privateHome]);
  assert.equal(acp.env.HOME, '/home/dev');
  let looked = 0;
  const usage = resolveAgyLaunch({ ...common, mode: 'usage', resolveBinary: () => { looked += 1; return verified()(); } });
  assert.deepEqual(usage, { ok: false, code: 'gemini-plan.usage_disabled', message: 'agy usage is off: it cannot run with telemetry off' });
  assert.equal(looked, 0);
  // The owner's "Check quota now": the verified binary, usage --json, HOME at
  // the usage home whose .gemini leads to the private home (agy usage has no
  // --gemini-dir and reads $HOME/.gemini), the update switch; marked so the
  // spawn lets it through.
  const linked = [];
  const ensureUsageHome = (data, home, opts) => { linked.push([data, home, opts.platform]); return path.join(data, 'gemini-plan', 'usage-home'); };
  const check = resolveAgyLaunch({ ...common, mode: 'usage', quotaCheck: true, ensureUsageHome });
  assert.equal(check.ok, true);
  assert.deepEqual(check.args, ['usage', '--json']);
  assert.equal(check.env.HOME, path.join(dataDir, 'gemini-plan', 'usage-home'));
  assert.deepEqual(linked, [[dataDir, check.privateHome, 'linux']]);
  // acp never makes it.
  resolveAgyLaunch({ ...common, mode: 'acp', ensureUsageHome });
  assert.equal(linked.length, 1);
  // Home mode keeps agy's state in HOME/.gemini already: HOME stays the private home.
  const homeCheck = resolveAgyLaunch({ ...common, homeMode: 'home', mode: 'usage', quotaCheck: true, ensureUsageHome: () => { throw new Error('not used'); } });
  assert.equal(homeCheck.env.HOME, homeCheck.privateHome);
  assert.equal(check.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(check.quotaCheck, true);
  assert.equal(acp.quotaCheck, undefined);
});

test('a refused binary is passed on and no home is made', () => {
  let made = 0;
  const result = resolveAgyLaunch({
    dataDir: tempDir(), resolveBinary: () => ({ ok: false, code: 'gemini-plan.agy_hash', message: 'x' }), ensureHome: () => { made += 1; },
  });
  assert.deepEqual(result, { ok: false, code: 'gemini-plan.agy_hash', message: 'x' });
  assert.equal(made, 0);
});

test('the spawn wrapper starts only the launch, with its env, and re-checks the args', () => {
  const launch = { command: '/opt/agy/agy', args: ['acp', '--disable-telemetry'], env: { HOME: '/h' } };
  const calls = [];
  const spawnLike = agyLaunchSpawn(launch, (...args) => { calls.push(args); return {}; });
  spawnLike('/opt/agy/agy', ['acp', '--disable-telemetry'], { cwd: '/w', env: { GROK_X: '1' }, shell: true });
  assert.deepEqual(calls[0][2], { cwd: '/w', env: { HOME: '/h' }, shell: false, windowsHide: true });
  assert.throws(() => spawnLike('/bin/sh', launch.args, {}), /another command/);
  assert.throws(() => spawnLike(launch.command, ['acp', '--disable-telemetry', '--sandbox'], {}), /other arguments/);
  const bad = agyLaunchSpawn({ ...launch, args: ['acp'] }, () => ({}));
  assert.throws(() => bad('/opt/agy/agy', ['acp'], {}), /disable-telemetry/);
});

test("the wrapper lets AcpClient's Windows tree kill through, for its own child only", () => {
  const launch = { command: 'C:\\agy\\agy.exe', args: ['acp', '--disable-telemetry'], env: { USERPROFILE: 'C:\\h' } };
  const killer = 'C:\\Windows\\System32\\taskkill.exe'; // platform-agnostic: a string check
  const calls = [];
  const spawnLike = agyLaunchSpawn(launch, (command, args, options) => { calls.push({ command, args, options }); return { pid: 4321 }; },
    { taskkillPath: () => killer });
  // Before the child exists there is nothing of ours to kill.
  assert.throws(() => spawnLike(killer, ['/pid', '4321', '/t', '/f'], {}), /another command/);
  spawnLike(launch.command, launch.args, {});
  // AcpClient.dispose's exact call (acp-client.mjs).
  spawnLike(killer, ['/pid', '4321', '/t', '/f'], { stdio: 'ignore', windowsHide: true, shell: true });
  assert.deepEqual(calls[1], { command: killer, args: ['/pid', '4321', '/t', '/f'], options: { stdio: 'ignore', windowsHide: true, shell: false, env: launch.env } });
  for (const [command, args] of [
    [killer, ['/pid', '999', '/t', '/f']],
    [killer, ['/pid', '4321', '/t']],
    [killer, ['/pid', '4321', '/f', '/t']],
    [killer, ['/pid', '4321', '/t', '/f', '/im', 'x.exe']],
    [killer, ['/pid', '04321', '/t', '/f']],
    [killer, ['/pid', '4321 & calc', '/t', '/f']],
    ['taskkill', ['/pid', '4321', '/t', '/f']],
    ['C:\\Temp\\taskkill.exe', ['/pid', '4321', '/t', '/f']],
    ['C:\\Windows\\System32\\cmd.exe', ['/c', 'taskkill', '/pid', '4321']],
  ]) {
    assert.throws(() => spawnLike(command, args, {}), /another command/, JSON.stringify([command, args]));
  }
  assert.equal(calls.length, 2);
  // A bare name (taskkill not found where Windows keeps it) is never run.
  const bare = agyLaunchSpawn(launch, () => ({ pid: 4321 }), { taskkillPath: () => 'taskkill' });
  bare(launch.command, launch.args, {});
  assert.throws(() => bare('taskkill', ['/pid', '4321', '/t', '/f'], {}), /another command/);
});

test('the tree kill runs in the scrubbed agy env, never the relay env', () => {
  const relayEnv = {
    PATH: 'C:\\Windows\\system32', SystemRoot: 'C:\\Windows', USERNAME: 'dev', // platform-agnostic: a string check
    OAR_AGENT_TOKEN: 'oarat1_fake', OAR_STEP_TOKEN: 'fake-step', OAR_TOOLS_POLICY: '{}',
    COPILOT_WEB_RELAY_DATA_DIR: 'C:\\Users\\dev\\.oar\\data', COPILOT_WEB_RELAY_CONFIG: 'C:\\Users\\dev\\.oar\\config.json', // platform-agnostic: a string check
    GOOGLE_API_KEY: 'fake',
  };
  const launch = {
    command: 'C:\\agy\\agy.exe', args: ['acp', '--disable-telemetry'], // platform-agnostic: a string check
    env: buildAgyEnv(relayEnv, { privateHome: 'C:\\Users\\dev\\.oar\\data\\gemini-plan\\home', platform: 'win32' }), // platform-agnostic: a string check
  };
  const killer = 'C:\\Windows\\System32\\taskkill.exe'; // platform-agnostic: a string check
  const seen = [];
  const spawnLike = agyLaunchSpawn(launch, (command, args, options) => { seen.push(options.env); return { pid: 77 }; }, { taskkillPath: () => killer });
  spawnLike(launch.command, launch.args, { env: relayEnv });
  // AcpClient passes no env for the kill, which would mean the relay's whole env.
  spawnLike(killer, ['/pid', '77', '/t', '/f'], { stdio: 'ignore', windowsHide: true });
  spawnLike(killer, ['/pid', '77', '/t', '/f'], { env: relayEnv });
  assert.equal(seen.length, 3);
  for (const env of seen) {
    assert.equal(env, launch.env);
    assert.deepEqual(Object.keys(env).filter((name) => /^(oar_|copilot_web_relay_|google_)/i.test(name)), []);
  }
});

test('scrubbing removes the pasted code in its URL-encoded form too', () => {
  const code = 'x7/Qz+abc=def';
  const out = scrubAgyText(`agy echoed code=${encodeURIComponent(code)} and ${code}`, code);
  assert.doesNotMatch(out, /x7%2FQz|x7\/Qz/);
  assert.equal(out, 'agy echoed code=[redacted] and [redacted]');
});

test('scrubbing removes Google codes, tokens, the pasted code and every link', () => {
  const text = 'code 4/0AeanS0fakeCODE123 token ya29.a0fakeTOKEN refresh 1//0gfakeREFRESH see https://accounts.google.com/o?x=1 pasted my-secret-code';
  const out = scrubAgyText(text, 'my-secret-code', { links: 'remove' });
  assert.doesNotMatch(out, /4\/0Aean|ya29\.a0|1\/\/0g|https:|my-secret-code/);
  assert.match(out, /\[link removed\]/);
});
