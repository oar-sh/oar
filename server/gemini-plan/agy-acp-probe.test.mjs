import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildAgyArgs } from './agy-args.mjs';
import { buildAgyEnv } from './agy-env.mjs';
import { logoutAgy, modelsOfSessionNew, probeAgyStatus } from './agy-acp-probe.mjs';

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/fake-agy-acp-probe.mjs');
const tempDirs = [];
after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function setup(fakeEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-agy-probe-'));
  tempDirs.push(dir);
  const logFile = path.join(dir, 'methods.log');
  const launch = {
    ok: true,
    command: '/opt/fake/agy',
    args: buildAgyArgs({ mode: 'acp' }),
    env: buildAgyEnv({ PATH: process.env.PATH, GEMINI_API_KEY: 'fake', OAR_AGENT_TOKEN: 'fake' }, { privateHome: dir }),
    entry: { version: '9.9.9' },
  };
  const spawns = [];
  const kills = [];
  const spawnImpl = (command, args, options) => {
    // On Windows the client ends the process tree with the System32 taskkill
    // on dispose; that one runs for real (it ends the fake) and is not agy.
    if (/[\\/]taskkill\.exe$/i.test(command)) {
      kills.push({ command, args, options });
      return spawn(command, args, options);
    }
    spawns.push({ command, args, options });
    const child = spawn(process.execPath, [FIXTURE, ...args], { ...options, env: { ...options.env, FAKE_AGY_LOG: logFile, ...fakeEnv } });
    spawns[spawns.length - 1].pid = child.pid;
    return child;
  };
  const methods = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : []);
  return { launch, spawnImpl, spawns, kills, methods, cwd: dir };
}

test('signed in: session/new answers a session, which is closed at once; models come back', async () => {
  const s = setup();
  const result = await probeAgyStatus(s.launch, { cwd: s.cwd, spawnImpl: s.spawnImpl });
  assert.equal(result.state, 'signed_in');
  assert.deepEqual(result.models.availableModels.map((m) => m.modelId), ['gemini-helium-high', 'gemini-helium-low']);
  assert.equal(result.models.currentModelId, 'gemini-helium-high');
  assert.deepEqual(s.methods(), ['initialize', 'session/new', 'session/close']);
  assert.equal(s.spawns.length, 1);
  assert.equal(s.spawns[0].command, '/opt/fake/agy');
  assert.deepEqual(s.spawns[0].args, ['acp', '--disable-telemetry']);
  // The launch env, not AcpClient's Grok defaults.
  assert.equal(s.spawns[0].options.env, s.launch.env);
  assert.equal(s.spawns[0].options.env.GROK_DISABLE_AUTOUPDATER, undefined);
  assert.equal(s.spawns[0].options.shell, false);
  // A tree kill, if any (Windows), names only that agy process.
  for (const kill of s.kills) assert.deepEqual(kill.args, ['/pid', String(s.spawns[0].pid), '/t', '/f']);
});

test('auth required (-32000) is signed out; nothing else is asked', async () => {
  const s = setup({ FAKE_AGY_SIGNED: 'out' });
  const result = await probeAgyStatus(s.launch, { cwd: s.cwd, spawnImpl: s.spawnImpl });
  assert.deepEqual(result, { state: 'signed_out' });
  assert.deepEqual(s.methods(), ['initialize', 'session/new']);
});

test('a version mismatch at initialize is agy_unsupported and stops before session/new', async () => {
  const s = setup({ FAKE_AGY_VERSION: '9.9.8' });
  const result = await probeAgyStatus(s.launch, { cwd: s.cwd, spawnImpl: s.spawnImpl });
  assert.equal(result.state, 'unknown');
  assert.equal(result.agy.code, 'gemini-plan.agy_unsupported');
  assert.equal(result.agy.found, '9.9.8');
  assert.deepEqual(s.methods(), ['initialize']);
  const p = setup({ FAKE_AGY_PROTOCOL: '2' });
  assert.equal((await probeAgyStatus(p.launch, { cwd: p.cwd, spawnImpl: p.spawnImpl })).agy.code, 'gemini-plan.agy_unsupported');
});

test('no answer in time is unknown, and the process is ended', async () => {
  const s = setup({ FAKE_AGY_HANG: '1' });
  let child;
  const spawnImpl = (...args) => { child = s.spawnImpl(...args); return child; };
  const result = await probeAgyStatus(s.launch, { cwd: s.cwd, spawnImpl, timeoutMs: 300 });
  assert.equal(result.state, 'unknown');
  // On Windows the client ends the tree with taskkill, so child.killed stays
  // false and the exit lands a little later: wait for it (bounded).
  if (!child.killed && child.exitCode === null && child.signalCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  assert.ok(child.killed || child.exitCode !== null || child.signalCode !== null);
});

test('a spawn failure maps to a stable code', async () => {
  const s = setup();
  const spawnImpl = (command, args, options) => spawn(path.join(s.cwd, 'no-such-agy'), args, options);
  const result = await probeAgyStatus(s.launch, { cwd: s.cwd, spawnImpl });
  assert.equal(result.state, 'unknown');
  assert.equal(result.agy.code, 'gemini-plan.agy_missing');
});

test('a launch other than the verified one is never spawned', async () => {
  const s = setup();
  let spawned = 0;
  const result = await probeAgyStatus({ ...s.launch, args: ['acp'] }, { cwd: s.cwd, spawnImpl: () => { spawned += 1; } });
  assert.equal(result.state, 'unknown');
  assert.equal(spawned, 0);
});

test('logout is the ACP logout call', async () => {
  const s = setup();
  assert.deepEqual(await logoutAgy(s.launch, { cwd: s.cwd, spawnImpl: s.spawnImpl }), { ok: true });
  assert.deepEqual(s.methods(), ['initialize', 'logout']);
});

test('a failed status check keeps a stderr tail with every link removed', async () => {
  const s = setup({ FAKE_AGY_SIGNED: 'error' });
  const result = await probeAgyStatus(s.launch, { cwd: s.cwd, spawnImpl: s.spawnImpl });
  assert.equal(result.state, 'unknown');
  assert.equal(result.errorCode, -32603);
  assert.match(result.stderr, /backend failed: see \[link removed\] and \[link removed\] now/);
  assert.doesNotMatch(result.stderr, /https?:|example\.com|localhost|4\/0Fake/);
  assert.doesNotMatch(result.message, /https?:|example\.com/);
  assert.match(result.message, /\[link removed\]/);
});

test('an agy that dies of SIGILL at start is cpu_unsupported, not a generic crash', { skip: process.platform === 'win32' }, async () => {
  const s = setup({ FAKE_AGY_SIGILL: '1' });
  const result = await probeAgyStatus(s.launch, { cwd: s.cwd, spawnImpl: s.spawnImpl });
  assert.equal(result.state, 'unknown');
  assert.equal(result.agy.code, 'gemini-plan.cpu_unsupported');
  assert.match(result.message, /PCLMUL/);
});

test('models that need telemetry are left out of the probe\'s list, as the current one too', () => {
  const listed = modelsOfSessionNew({ models: {
    availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }, { modelId: 'claude-fable-5-1-high', name: 'Claude Fable 5.1 (High)' },
      { modelId: 'x-model', name: 'Claude Fable 5' }],
    currentModelId: 'claude-fable-5-1-high',
  } });
  assert.deepEqual(listed, { availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }], currentModelId: null });
  assert.equal(modelsOfSessionNew({ models: { availableModels: [], currentModelId: 'gemini-helium-high' } }).currentModelId, 'gemini-helium-high');
  // An opaque id named for such a model: left out of the list and not kept as the current one.
  assert.deepEqual(modelsOfSessionNew({ models: {
    availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }, { modelId: 'MODEL_PLACEHOLDER_M26', name: 'Claude Fable 5' }],
    currentModelId: 'MODEL_PLACEHOLDER_M26',
  } }), { availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }], currentModelId: null });
});

test('model lists are read defensively', () => {
  assert.deepEqual(modelsOfSessionNew({}), { availableModels: [], currentModelId: null });
  assert.deepEqual(modelsOfSessionNew({ models: { availableModels: [{ modelId: ' a ' }, { name: 'x' }, null] } }),
    { availableModels: [{ modelId: 'a', name: 'a' }], currentModelId: null });
});
