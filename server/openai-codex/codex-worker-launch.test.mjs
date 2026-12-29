import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { MODEL_BRIDGE_API_KEY_ENV, applyModelBridgeProviderEnvironment } from '../services/model-bridge-launch.mjs';
import { CODEX_WORKER_ENV, takeCodexWorkerEnv } from '../openai-codex-worker/codex-session-worker.mjs';
import {
  OPENAI_CODEX_DISABLED_MESSAGE,
  OPENAI_CODEX_WORKER_AGENT_SDKS,
  OPENAI_CODEX_WORKER_DESCRIPTORS,
  OPENAI_CODEX_WORKER_ENV_VARS,
  OPENAI_CODEX_WORKER_SECRET_ENV_VARS,
  applyCodexPlanProviderEnvironment,
  applyOpenAICodexLaunch,
  applyOpenAICodexProviderEnvironment,
  openAICodexLaunchSettings,
  resolveOpenAICodexWorkerScriptPath,
} from './codex-worker-launch.mjs';

const KEY = 'sk-fake-codex-launch-1';
const DATA = path.resolve('/home/dev/oar data');

function settings(rows) {
  return (key) => rows[key] ?? '';
}

test('descriptor: one kind, its script by override, package root or server folder; the Codex SDK', () => {
  assert.deepEqual(Object.keys(OPENAI_CODEX_WORKER_DESCRIPTORS), ['openai-codex', 'codex-plan']);
  const descriptor = OPENAI_CODEX_WORKER_DESCRIPTORS['openai-codex'];
  assert.equal(descriptor.windowsTitle, 'OpenAI Codex Worker');
  assert.equal(descriptor.resolveScriptPath, resolveOpenAICodexWorkerScriptPath);
  assert.equal(resolveOpenAICodexWorkerScriptPath({ COPILOT_WEB_RELAY_OPENAI_CODEX_WORKER_PATH: ' /x/w.mjs ', COPILOT_WEB_RELAY_ROOT: '/opt/oar' }), '/x/w.mjs');
  assert.equal(resolveOpenAICodexWorkerScriptPath({ COPILOT_WEB_RELAY_ROOT: '/opt/oar', COPILOT_WEB_RELAY_SERVER_DIR: '/s' }), path.join('/opt/oar', 'server', 'openai-codex-worker', 'codex-session-worker.mjs'));
  assert.equal(resolveOpenAICodexWorkerScriptPath({ COPILOT_WEB_RELAY_SERVER_DIR: '/s' }), path.join('/s', 'openai-codex-worker', 'codex-session-worker.mjs'));
  assert.deepEqual(OPENAI_CODEX_WORKER_AGENT_SDKS, { 'openai-codex': 'codex', 'codex-plan': 'codex' });
  // The names the worker reads are the ones the launch sets.
  assert.deepEqual(OPENAI_CODEX_WORKER_SECRET_ENV_VARS, [MODEL_BRIDGE_API_KEY_ENV]);
  assert.equal(CODEX_WORKER_ENV.apiKey, MODEL_BRIDGE_API_KEY_ENV);
  assert.deepEqual(OPENAI_CODEX_WORKER_ENV_VARS, ['OPENAI_CODEX_RELAY_MODEL', 'OPENAI_CODEX_BASE_URL', 'OPENAI_CODEX_MODE', 'OPENAI_CODEX_BILLING_RESUME']);
});

test('applier: sets kind, key, model, base URL and data dir; drops the host OPENAI_* and CODEX_*', () => {
  const env = applyOpenAICodexProviderEnvironment({
    PATH: '/bin', OPENAI_API_KEY: 'host', OPENAI_BASE_URL: 'https://elsewhere.example.com', CODEX_HOME: '/home/dev/.codex', OPENAI_CODEX_RELAY_MODEL: 'stale',
  }, { enabled: true, apiKey: ` ${KEY} `, model: ' gpt-6.2-sol ', baseUrl: 'https://openai.example.com/v1', dataDir: DATA });
  assert.deepEqual(env, {
    PATH: '/bin',
    COPILOT_WEB_RELAY_WORKER_KIND: 'openai-codex',
    [MODEL_BRIDGE_API_KEY_ENV]: KEY,
    COPILOT_WEB_RELAY_DATA_DIR: DATA,
    OPENAI_CODEX_RELAY_MODEL: 'gpt-6.2-sol',
    OPENAI_CODEX_BASE_URL: 'https://openai.example.com/v1',
  });
  // What the worker takes out of that environment.
  const taken = takeCodexWorkerEnv({ ...env });
  assert.equal(taken.apiKey, KEY);
  assert.equal(taken.model, 'gpt-6.2-sol');
  assert.equal(taken.baseUrl, 'https://openai.example.com/v1');
  assert.equal(taken.dataDir, DATA);
  // No model, no base URL: neither variable.
  const bare = applyOpenAICodexProviderEnvironment({}, { enabled: true, apiKey: KEY, dataDir: DATA });
  assert.equal(Object.hasOwn(bare, 'OPENAI_CODEX_RELAY_MODEL'), false);
  assert.equal(Object.hasOwn(bare, 'OPENAI_CODEX_BASE_URL'), false);
});

test('applier refuses without a key or a data dir', () => {
  assert.throws(() => applyOpenAICodexProviderEnvironment({}, { enabled: true, dataDir: DATA }), /^Error: openai-codex\.key_missing/);
  assert.throws(() => applyOpenAICodexProviderEnvironment({}, { enabled: true, apiKey: '  ', dataDir: DATA }), /openai-codex\.key_missing/);
  assert.throws(() => applyOpenAICodexProviderEnvironment({}, { enabled: true, apiKey: KEY }), /openai-codex-data-dir-not-configured/);
});

test('clear is kind-guarded: a Codex launch loses kind and key, a bridge launch keeps its own', () => {
  const codex = { COPILOT_WEB_RELAY_WORKER_KIND: 'openai-codex', [MODEL_BRIDGE_API_KEY_ENV]: KEY, OPENAI_CODEX_RELAY_MODEL: 'm', OPENAI_CODEX_BASE_URL: 'u', PATH: '/bin' };
  assert.deepEqual(applyOpenAICodexProviderEnvironment(codex), { PATH: '/bin' });
  const bridge = { COPILOT_WEB_RELAY_WORKER_KIND: 'openai-api', [MODEL_BRIDGE_API_KEY_ENV]: KEY, MODEL_BRIDGE_RELAY_MODEL: 'm' };
  assert.deepEqual(applyOpenAICodexProviderEnvironment(bridge), bridge);
  // And the bridge kinds' clear leaves a Codex launch's kind alone.
  const cleared = applyModelBridgeProviderEnvironment({ COPILOT_WEB_RELAY_WORKER_KIND: 'openai-codex', OPENAI_CODEX_RELAY_MODEL: 'm' });
  assert.equal(cleared.COPILOT_WEB_RELAY_WORKER_KIND, 'openai-codex');
  assert.equal(cleared.OPENAI_CODEX_RELAY_MODEL, 'm');
});

test('launch settings are the openai-api rows: one key, base URL and switch for both', () => {
  const rows = { openai_api_key: KEY, openai_api_enabled: 'true', openai_base_url: 'https://openai.example.com/v1' };
  assert.deepEqual(openAICodexLaunchSettings(settings(rows)), { configured: true, enabled: true, apiKey: KEY, baseUrl: 'https://openai.example.com/v1' });
  const env = applyOpenAICodexLaunch({}, { readSetting: settings(rows), model: 'gpt-6.2-sol', dataDir: DATA });
  assert.equal(env[MODEL_BRIDGE_API_KEY_ENV], KEY);
  assert.equal(env.OPENAI_CODEX_BASE_URL, 'https://openai.example.com/v1');
  assert.equal(env.OPENAI_CODEX_RELAY_MODEL, 'gpt-6.2-sol');
  // A saved key switched off: refused before any worker.
  assert.throws(() => applyOpenAICodexLaunch({}, { readSetting: settings({ ...rows, openai_api_enabled: 'false' }), dataDir: DATA }), (error) => error.message === OPENAI_CODEX_DISABLED_MESSAGE);
  // OpenAI API chats' own switch, once written, wins over the bridge's both ways.
  assert.throws(() => applyOpenAICodexLaunch({}, { readSetting: settings({ ...rows, openai_codex_enabled: 'false' }), dataDir: DATA }), (error) => error.message === OPENAI_CODEX_DISABLED_MESSAGE);
  assert.equal(openAICodexLaunchSettings(settings({ ...rows, openai_api_enabled: 'false', openai_codex_enabled: 'true' })).enabled, true);
  // No key: key_missing, not "switched off".
  assert.throws(() => applyOpenAICodexLaunch({}, { readSetting: settings({}), dataDir: DATA }), /openai-codex\.key_missing/);
  // No base URL saved: OpenAI's own.
  assert.equal(applyOpenAICodexLaunch({}, { readSetting: settings({ openai_api_key: KEY, openai_api_enabled: 'true' }), dataDir: DATA }).OPENAI_CODEX_BASE_URL, 'https://api.openai.com/v1');
});

test('the shared key is a Codex worker\'s own secret: carried in its secret file, kept from no other kind', async () => {
  const { workerSecretEnvVarsFor, withoutForeignWorkerSecrets } = await import('../services/session-worker-launch-service.mjs');
  const codex = { COPILOT_WEB_RELAY_WORKER_KIND: 'openai-codex', [MODEL_BRIDGE_API_KEY_ENV]: KEY };
  assert.ok(workerSecretEnvVarsFor(codex).includes(MODEL_BRIDGE_API_KEY_ENV));
  assert.equal(withoutForeignWorkerSecrets(codex)[MODEL_BRIDGE_API_KEY_ENV], KEY);
  const claude = { COPILOT_WEB_RELAY_WORKER_KIND: 'claude', [MODEL_BRIDGE_API_KEY_ENV]: KEY };
  assert.equal(workerSecretEnvVarsFor(claude).includes(MODEL_BRIDGE_API_KEY_ENV), false);
  assert.equal(MODEL_BRIDGE_API_KEY_ENV in withoutForeignWorkerSecrets(claude), false);
});

test('a billing switch\'s launch names the thread to resume, in either mode; no other launch does, and a stale one is cleared', () => {
  const thread = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0003';
  const key = applyOpenAICodexProviderEnvironment({}, { enabled: true, apiKey: KEY, dataDir: DATA, billingResume: ` ${thread} ` });
  assert.equal(key.OPENAI_CODEX_BILLING_RESUME, thread);
  assert.equal(takeCodexWorkerEnv({ ...key }).billingResume, thread);
  const plan = applyCodexPlanProviderEnvironment({ [MODEL_BRIDGE_API_KEY_ENV]: KEY }, { enabled: true, dataDir: DATA, billingResume: thread });
  assert.equal(plan.OPENAI_CODEX_BILLING_RESUME, thread);
  assert.equal(Object.hasOwn(plan, MODEL_BRIDGE_API_KEY_ENV), false, 'a plan launch drops a key it is handed');
  assert.equal(Object.values(plan).includes(KEY), false);
  assert.equal(takeCodexWorkerEnv({ ...plan }).billingResume, thread);
  // Without a switch: neither mode carries the variable, and one left in the environment goes.
  const stale = { OPENAI_CODEX_BILLING_RESUME: 'stale-thread' };
  assert.equal(Object.hasOwn(applyOpenAICodexProviderEnvironment(stale, { enabled: true, apiKey: KEY, dataDir: DATA }), 'OPENAI_CODEX_BILLING_RESUME'), false);
  assert.equal(Object.hasOwn(applyCodexPlanProviderEnvironment(stale, { enabled: true, dataDir: DATA }), 'OPENAI_CODEX_BILLING_RESUME'), false);
  assert.equal(Object.hasOwn(applyOpenAICodexProviderEnvironment(stale), 'OPENAI_CODEX_BILLING_RESUME'), false);
  assert.equal(Object.hasOwn(applyCodexPlanProviderEnvironment(stale), 'OPENAI_CODEX_BILLING_RESUME'), false);
  assert.equal(applyOpenAICodexLaunch({}, { readSetting: settings({ openai_api_key: KEY, openai_api_enabled: 'true' }), dataDir: DATA, billingResume: thread }).OPENAI_CODEX_BILLING_RESUME, thread);
});
