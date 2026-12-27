import test from 'node:test';
import assert from 'node:assert/strict';
import { supportedAgyVersions } from '../../shared/gemini-plan.mjs';
import path from 'node:path';

import { GEMINI_PLAN_STATUS_TTL_MS, createGeminiPlanSettingsService } from './gemini-plan-settings-service.mjs';

const DATA = path.resolve('/srv/oar/data');

function harness({ launchResult, probeResult = { state: 'signed_in' }, initial = {}, quota = undefined } = {}) {
  const store = new Map(Object.entries(initial));
  const writes = [];
  let clock = 1_000;
  let probes = 0;
  let launches = [];
  const okLaunch = { ok: true, command: '/opt/agy/agy', args: ['acp', '--disable-telemetry'], env: {}, entry: { version: '9.9.9' }, installPath: '/opt/agy/agy', pinned: false };
  let probeImpl = async () => probeResult;
  const service = createGeminiPlanSettingsService({
    readSetting: (key) => store.get(key) ?? '',
    writeSetting: (key, value) => { store.set(key, value); writes.push([key, value]); },
    dataDir: DATA,
    env: {},
    now: () => clock,
    resolveLaunch: (opts) => { launches.push(opts); return launchResult || { ...okLaunch, mode: opts.mode }; },
    probe: async (...args) => { probes += 1; return probeImpl(...args); },
    logout: async () => ({ ok: true }),
    ensureProbeDir: () => path.join(DATA, 'gemini-plan', 'probe'),
    ...(quota ? { quota } : {}),
  });
  return {
    service, store, writes,
    tick: (ms) => { clock += ms; },
    probes: () => probes,
    launches: () => launches,
    setProbe: (fn) => { probeImpl = fn; },
  };
}

test('the payload has the agreed shape and names no account', async () => {
  const h = harness({ initial: { gemini_plan_enabled: '1' } });
  const payload = await h.service.payload({ probe: true });
  assert.deepEqual(Object.keys(payload).sort(), ['agy', 'agyPath', 'availableModels', 'enabled', 'install', 'login', 'models', 'pinCopy']);
  assert.equal(payload.enabled, true);
  assert.deepEqual(payload.agy, { state: 'ok', version: '9.9.9', path: '/opt/agy/agy', pinned: false, supported: supportedAgyVersions() });
  assert.equal(payload.login.state, 'signed_in');
  assert.equal(payload.login.account, null);
  assert.equal(payload.login.flow.state, 'idle');
  assert.equal(payload.install.docsUrl, 'https://antigravity.google/docs/install.md');
});

test('a refused agy shows its state and code, and the probe is not run', async () => {
  const h = harness({ launchResult: { ok: false, code: 'gemini-plan.agy_hash', message: 'not on the list', path: '/opt/agy/agy' } });
  const payload = await h.service.payload({ probe: true });
  assert.equal(payload.agy.state, 'hash');
  assert.equal(payload.agy.code, 'gemini-plan.agy_hash');
  assert.equal(payload.login.state, 'unknown');
  assert.equal(h.probes(), 0);
  const missing = harness({ launchResult: { ok: false, code: 'gemini-plan.agy_missing', message: 'x' } });
  assert.equal(missing.service.agyState().state, 'missing');
});

test('status is cached 5 minutes, runs once at a time, and force skips the cache', async () => {
  const h = harness();
  let release;
  h.setProbe(() => new Promise((resolve) => { release = () => resolve({ state: 'signed_in' }); }));
  const a = h.service.status();
  const b = h.service.status();
  await new Promise((r) => setImmediate(r));
  release();
  assert.deepEqual(await a, await b);
  assert.equal(h.probes(), 1);
  h.setProbe(async () => ({ state: 'signed_in' }));
  await h.service.status();
  assert.equal(h.probes(), 1);
  h.tick(GEMINI_PLAN_STATUS_TTL_MS + 1);
  await h.service.status();
  assert.equal(h.probes(), 2);
  await h.service.status({ force: true });
  assert.equal(h.probes(), 3);
});

test('a probe answer that arrives after an invalidation is not cached', async () => {
  const h = harness();
  let release;
  h.setProbe(() => new Promise((resolve) => { release = () => resolve({ state: 'signed_in' }); }));
  const pending = h.service.status();
  await new Promise((r) => setImmediate(r));
  h.service.markSignedOut();
  release();
  await pending;
  assert.equal((await h.service.status()).state, 'signed_out');
});

test('a worker\'s auth-required flips the status to signed out without a probe', async () => {
  const h = harness({ initial: { gemini_plan_enabled: '1' } });
  await h.service.status();
  assert.equal(h.service.isReady(), true);
  h.service.markSignedOut();
  assert.equal((await h.service.status()).state, 'signed_out');
  assert.equal(h.probes(), 1);
  assert.equal(h.service.isReady(), false);
});

test('ready needs enabled, a verified agy and signed in', async () => {
  const h = harness({ initial: { gemini_plan_enabled: '0' } });
  await h.service.status();
  assert.equal(h.service.isReady(), false);
  h.service.update({ enabled: true });
  assert.equal(h.service.isReady(), true);
  const out = harness({ initial: { gemini_plan_enabled: '1' }, probeResult: { state: 'signed_out' } });
  await out.service.status();
  assert.equal(out.service.isReady(), false);
});

test('the model list from the probe is cached and the enabled list filters it', async () => {
  const h = harness({ probeResult: { state: 'signed_in', models: { availableModels: [{ modelId: 'gemini-helium-high', name: 'Helium (High)' }, { modelId: 'gemini-helium-low', name: 'Helium (Low)' }] } } });
  await h.service.status();
  assert.deepEqual(JSON.parse(h.store.get('gemini_plan_models')).map((m) => m.modelId), ['gemini-helium-high', 'gemini-helium-low']);
  assert.equal((await h.service.payload()).models.length, 2);
  assert.deepEqual(h.service.update({ enabledModels: ['gemini-helium-low', ' gemini-helium-low '] }), { ok: true });
  const payload = await h.service.payload();
  assert.deepEqual(payload.models.map((m) => m.modelId), ['gemini-helium-low']);
  assert.equal(payload.availableModels.length, 2);
});

test('update saves the known fields and refuses anything else', () => {
  const h = harness();
  assert.deepEqual(h.service.update({ enabled: true, pinCopy: false, agyPath: ' /opt/agy/agy ' }), { ok: true });
  assert.equal(h.store.get('gemini_plan_enabled'), '1');
  assert.equal(h.store.get('gemini_plan_pin_copy'), '0');
  assert.equal(h.store.get('gemini_plan_agy_path'), '/opt/agy/agy');
  assert.equal(h.service.update({ agyPath: 'relative/agy' }).error, 'bad_agy_path');
  assert.equal(h.service.update({ agyPath: '/opt/a\ngy' }).error, 'bad_agy_path');
  assert.equal(h.service.update({ enabled: 'yes' }).error, 'bad_enabled');
  assert.equal(h.service.update({ pinCopy: 1 }).error, 'bad_pin_copy');
  assert.equal(h.service.update({ enabledModels: 'x' }).error, 'bad_models');
  assert.equal(h.service.update({ baseUrl: 'https://gateway.example.com' }).error, 'unknown_field');
  assert.equal(h.service.update({ agyPath: '' }).ok, true);
  assert.equal(h.store.get('gemini_plan_agy_path'), '');
  assert.equal(h.service.readSettings().pinCopy, false);
});

test('pin copy defaults off; the launch gets the saved path and the switch', () => {
  const h = harness({ initial: { gemini_plan_agy_path: '/opt/agy/agy', gemini_plan_pin_copy: '1' } });
  h.service.launch('login');
  assert.deepEqual(h.launches().at(-1), { mode: 'login', settings: { agyPath: '/opt/agy/agy', pinCopy: true }, dataDir: DATA, env: {} });
  assert.equal(harness().service.readSettings().pinCopy, false);
});

test('logout calls ACP logout and probes again', async () => {
  const h = harness();
  const result = await h.service.logout();
  assert.equal(result.ok, true);
  assert.equal(result.login.state, 'signed_in');
  assert.equal(h.probes(), 1);
});

test('a saved model list never offers a model that needs telemetry, its efforts neither', async () => {
  const { geminiPlanOfferedModels, geminiPlanEffortsForModel } = await import('./gemini-plan-provider.mjs');
  const settings = { models: [{ modelId: 'gemini-helium-high' }, { modelId: 'claude-fable-5-1-high', name: 'Claude Fable 5.1 (High)' }, 'claude-fable-5-1-low', { modelId: 'odd', name: 'Claude Fable 5' }] };
  assert.deepEqual(geminiPlanOfferedModels(settings), ['gemini-helium', 'gemini-helium-high']);
  assert.equal(geminiPlanEffortsForModel('claude-fable-5-1', settings), null);
  // Only a refused model saved: every offerable model instead, never none.
  assert.deepEqual(geminiPlanOfferedModels({ ...settings, enabledModels: ['claude-fable-5-1-high'] }), ['gemini-helium', 'gemini-helium-high']);
});

test('a saved selection agy no longer lists falls back to every listed model: payload and offered models', async () => {
  const { geminiPlanOfferedModels } = await import('./gemini-plan-provider.mjs');
  const h = harness({ probeResult: { state: 'signed_in', models: { availableModels: [{ modelId: 'new-pro-high', name: 'New Pro (High)' }] } } });
  await h.service.status();
  assert.deepEqual(h.service.update({ enabledModels: ['old-pro-high'] }), { ok: true });
  const payload = await h.service.payload();
  assert.deepEqual(payload.models.map((m) => m.modelId), ['new-pro-high']);
  assert.deepEqual(geminiPlanOfferedModels(h.service.readSettings()), ['new-pro', 'new-pro-high']);
  // One saved id still listed: only that one.
  const two = { models: [{ modelId: 'new-pro-high' }, { modelId: 'new-flash-low' }], enabledModels: ['old-pro-high', 'new-flash-low'] };
  assert.deepEqual(geminiPlanOfferedModels(two), ['new-flash', 'new-flash-low']);
  // Nothing listed yet: empty, so any id passes on to agy (unchanged).
  assert.deepEqual(geminiPlanOfferedModels({ models: [], enabledModels: ['old-pro-high'] }), []);
});

test('Check quota now: one usage launch and one agy run per call, none from the payload, the status or the agy state', async () => {
  const runs = [];
  const h = harness({
    initial: { gemini_plan_enabled: '1' },
    quota: { run: async (launch, opts) => { runs.push({ launch, opts }); return { ok: true, buckets: [], note: '' }; } },
  });
  await h.service.payload({ probe: true });
  h.service.agyState();
  await h.service.status({ force: true });
  assert.equal(runs.length, 0);
  assert.equal(h.launches().filter((opts) => opts.mode === 'usage').length, 0);
  assert.equal(h.service.lastQuota(), null);
  const result = await h.service.checkQuota();
  assert.equal(result.ok, true);
  assert.equal(runs.length, 1);
  const usageLaunches = h.launches().filter((opts) => opts.mode === 'usage');
  assert.equal(usageLaunches.length, 1);
  assert.equal(usageLaunches[0].quotaCheck, true);
  assert.equal(runs[0].opts.cwd, path.join(DATA, 'gemini-plan', 'probe'));
  assert.equal(h.service.lastQuota().ok, true);
  // Only acp and login launches ever lack the mark.
  assert.ok(h.launches().filter((opts) => opts.mode !== 'usage').every((opts) => opts.quotaCheck === undefined));
});

test('Check quota now runs nothing while the provider is off or the relay spawns no CLI', async () => {
  let runs = 0;
  const off = harness({ quota: { run: async () => { runs += 1; return { ok: true, buckets: [] }; } } });
  const answer = await off.service.checkQuota();
  assert.deepEqual([answer.ok, /switched off/.test(answer.message)], [false, true]);
  const noSpawn = harness({ initial: { gemini_plan_enabled: '1' }, quota: { cliSpawnDisabled: true, run: async () => { runs += 1; return { ok: true, buckets: [] }; } } });
  assert.match((await noSpawn.service.checkQuota()).message, /CLI spawns off/);
  assert.equal(runs, 0);
});
