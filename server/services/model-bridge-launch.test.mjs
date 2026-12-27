import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createModelBridgeSessionCleanup } from '../model-bridge/bridge-session-cleanup.mjs';
import { modelBridgeClaudeConfigDir, modelBridgeSidecarPath } from '../model-bridge/bridge-paths.mjs';
import { applyModelBridgeProviderEnvironment, MODEL_BRIDGE_API_KEY_ENV, MODEL_BRIDGE_WORKER_DESCRIPTORS, resolveModelBridgeWorkerScriptPath } from './model-bridge-launch.mjs';
import { createModelBridgeSettingsService, parseModelBridgeSettingsUpdate } from './model-bridge-settings-service.mjs';
import { agentSdkForWorkerKind, resolveWorkerKind, withoutForeignWorkerSecrets, workerSecretEnvVarsFor } from './session-worker-launch-service.mjs';

const KEY = 'sk-fake-launch-key-0123';

test('the bridge kinds are node workers of the Claude SDK', () => {
  for (const kind of ['openai-api', 'gemini']) {
    assert.equal(resolveWorkerKind({ COPILOT_WEB_RELAY_WORKER_KIND: kind }), kind);
    assert.equal(agentSdkForWorkerKind(kind), 'claude');
    assert.ok(MODEL_BRIDGE_WORKER_DESCRIPTORS[kind].windowsTitle);
  }
  assert.equal(resolveModelBridgeWorkerScriptPath({ COPILOT_WEB_RELAY_ROOT: '/opt/oar' }), path.join('/opt/oar', 'server', 'model-bridge', 'bridge-session-worker.mjs'));
});

test('launch applier: sets kind, key, config dir; drops every GOOGLE_*; fails without key or folder', () => {
  const env = applyModelBridgeProviderEnvironment({ GOOGLE_API_KEY: 'x', GOOGLE_CLOUD_PROJECT: 'p', PATH: '/bin' }, {
    kind: 'gemini', enabled: true, apiKey: ` ${KEY} `, model: 'g-1', baseUrl: '', configDir: '/tmp/oar-test/gemini-claude',
  });
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'gemini');
  assert.equal(env[MODEL_BRIDGE_API_KEY_ENV], KEY);
  assert.equal(env.MODEL_BRIDGE_RELAY_MODEL, 'g-1');
  assert.equal(env.MODEL_BRIDGE_BASE_URL, undefined);
  assert.equal(env.MODEL_BRIDGE_CLAUDE_CONFIG_DIR, path.resolve('/tmp/oar-test/gemini-claude'));
  assert.deepEqual(Object.keys(env).filter((key) => key.startsWith('GOOGLE_')), []);
  assert.throws(() => applyModelBridgeProviderEnvironment({}, { kind: 'gemini', enabled: true, configDir: '/x' }), /gemini-api-key-not-configured/);
  assert.throws(() => applyModelBridgeProviderEnvironment({}, { kind: 'openai-api', enabled: true, apiKey: KEY }), /openai-api-config-dir-not-configured/);
  assert.throws(() => applyModelBridgeProviderEnvironment({}, { kind: 'openai', enabled: true, apiKey: KEY, configDir: '/x' }), /model-bridge-kind-unknown/);
});

test('launch applier disabled clears a bridge kind but leaves another kind alone', () => {
  const cleared = applyModelBridgeProviderEnvironment({ COPILOT_WEB_RELAY_WORKER_KIND: 'openai-api', [MODEL_BRIDGE_API_KEY_ENV]: KEY, MODEL_BRIDGE_RELAY_MODEL: 'm' });
  assert.deepEqual(cleared, {});
  assert.deepEqual(applyModelBridgeProviderEnvironment({ COPILOT_WEB_RELAY_WORKER_KIND: 'deepseek' }), { COPILOT_WEB_RELAY_WORKER_KIND: 'deepseek' });
});

test('per-kind secrets: the bridge key goes to the bridge kinds only', () => {
  for (const kind of ['openai-api', 'gemini']) assert.ok(workerSecretEnvVarsFor({ COPILOT_WEB_RELAY_WORKER_KIND: kind }).includes(MODEL_BRIDGE_API_KEY_ENV));
  for (const kind of ['claude', 'deepseek', 'claude-api', 'grok', 'cursor', '']) {
    assert.equal(workerSecretEnvVarsFor({ COPILOT_WEB_RELAY_WORKER_KIND: kind }).includes(MODEL_BRIDGE_API_KEY_ENV), false, kind || 'copilot');
  }
  assert.equal(withoutForeignWorkerSecrets({ COPILOT_WEB_RELAY_WORKER_KIND: 'claude', [MODEL_BRIDGE_API_KEY_ENV]: KEY })[MODEL_BRIDGE_API_KEY_ENV], undefined);
});

function store(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    readSetting: (key) => values.get(key) ?? '',
    writeSetting: (key, value) => values.set(key, String(value)),
    deleteSetting: (key) => values.delete(key),
  };
}

test('settings: parse validates key, enabled and base URL', () => {
  assert.equal(parseModelBridgeSettingsUpdate('gemini', { apiKey: 'short' }).ok, false);
  assert.equal(parseModelBridgeSettingsUpdate('gemini', { enabled: 'yes' }).ok, false);
  assert.equal(parseModelBridgeSettingsUpdate('gemini', { baseUrl: 'http://example.com' }).ok, false);
  assert.equal(parseModelBridgeSettingsUpdate('gemini', { baseUrl: 'https://user:pw@example.com' }).ok, false);
  assert.equal(parseModelBridgeSettingsUpdate('openai', { apiKey: KEY }).ok, false, 'the Copilot-key provider is not a bridge kind');
  const parsed = parseModelBridgeSettingsUpdate('openai-api', { apiKey: KEY, enabled: true, baseUrl: 'https://example.com/v1/' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.baseUrl, 'https://example.com/v1');
});

test('settings: enabled needs a key; describe never holds the key; the OpenAI key setting is shared', () => {
  const s = store();
  const service = createModelBridgeSettingsService(s);
  assert.equal(service.update('gemini', parseModelBridgeSettingsUpdate('gemini', { enabled: true })).ok, false);
  assert.equal(service.update('openai-api', parseModelBridgeSettingsUpdate('openai-api', { apiKey: KEY, enabled: true })).ok, true);
  assert.equal(s.values.get('openai_api_key'), KEY);
  assert.equal(service.getSettings('openai-api').enabled, true);
  assert.equal(service.getSettings('openai-api').apiKey, KEY);
  assert.equal(JSON.stringify(service.describeAll()).includes(KEY), false);
  assert.equal(service.getSettings('gemini').enabled, false);
});

test('cleanup: delete removes the sidecars and the CLI session under the kind\'s own folder; archive removes sidecars', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-bridge-cleanup-'));
  try {
    const configDir = modelBridgeClaudeConfigDir(root, 'gemini');
    const sidecar = modelBridgeSidecarPath(configDir, 'sdk-1');
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(sidecar, '{}\n', { mode: 0o600 });
    const calls = [];
    const cleanup = createModelBridgeSessionCleanup({
      dataDir: root,
      deleteClaudeCliSession: ({ resolveRoot }) => { calls.push(typeof resolveRoot); return { deleted: null }; },
    });
    assert.equal(cleanup.configDirFor('claude'), '');
    assert.equal(cleanup.configDirFor('gemini'), configDir);
    const outcome = cleanup.deleteCliSession({ conversation: {}, conversationId: 'conv-1', sdkSessionId: 'sdk-1', runtimeSession: { provider_type: 'gemini' } });
    assert.deepEqual(outcome, { deleted: true });
    assert.deepEqual(calls, ['function']);
    assert.equal(fs.existsSync(sidecar), false);
    assert.deepEqual(cleanup.deleteCliSession({ runtimeSession: { provider_type: 'claude' } }), { deleted: null });
    fs.writeFileSync(sidecar, '{}\n', { mode: 0o600 });
    assert.equal(cleanup.removeSidecars('gemini', ['sdk-1', 'conv-1']), 1);
    assert.equal(cleanup.removeSidecars('openai', ['sdk-1']), 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
