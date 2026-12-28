import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import {
  GEMINI_PLAN_WORKER_DESCRIPTORS,
  GEMINI_PLAN_WORKER_ENV_VARS,
  applyGeminiPlanProviderEnvironment,
  geminiPlanDisabledMessage,
  resolveGeminiPlanWorkerScriptPath,
} from './gemini-plan-launch.mjs';
import { createSessionWorkerLaunchEnv } from './session-worker-launch-env.mjs';
import { TMUX_WORKER_EXPORTED_ENV_VARS, WORKER_SECRET_ENV_VARS, resolveWorkerKind } from './session-worker-launch-service.mjs';
import { mintAgentTokenWithKey, mintStepTokenWithKey } from '../../shared/relay-credentials.mjs';
import { prepareGeminiPlanWorkerEnv } from '../gemini-plan-worker/gemini-plan-tool-hooks.mjs';
import { resolveAgyLaunch } from '../gemini-plan-worker/agy-host-interface.mjs';
import { fakeAgyInstall } from '../gemini-plan-worker/gemini-plan-test-harness.mjs';

// The relay's launch of a gemini-plan worker, and what of it reaches agy.
// Every credential is made at run time; no agy runs.

const KEY = crypto.randomBytes(32);
const FAKE_KEY = 'k'.repeat(40);
const DATA_DIR = '/home/dev/.oar-test-data';

test('the env apply: kind, the resolved data dir, model, path and copy; nothing else added', () => {
  const env = applyGeminiPlanProviderEnvironment({ PATH: '/usr/bin' }, {
    enabled: true, model: 'gemini-helium-high', agyPath: '/opt/agy/agy', pinCopy: true, dataDir: 'relative/data',
  });
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    COPILOT_WEB_RELAY_WORKER_KIND: 'gemini-plan',
    COPILOT_WEB_RELAY_DATA_DIR: path.resolve('relative/data'),
    GEMINI_PLAN_RELAY_MODEL: 'gemini-helium-high',
    GEMINI_PLAN_AGY_PATH: '/opt/agy/agy',
    GEMINI_PLAN_PIN_COPY: '1',
  });
  // No API key from the relay's environment rides along.
  const keyless = applyGeminiPlanProviderEnvironment({ GEMINI_API_KEY: 'x', GOOGLE_API_KEY: 'y', GOOGLE_APPLICATION_CREDENTIALS: '/home/dev/c.json', PATH: '/usr/bin' }, { enabled: true, dataDir: '/home/dev/data' });
  assert.deepEqual(Object.keys(keyless).sort(), ['COPILOT_WEB_RELAY_DATA_DIR', 'COPILOT_WEB_RELAY_WORKER_KIND', 'PATH']);
  // Without a data dir the launch refuses: the worker never guesses one.
  assert.throws(() => applyGeminiPlanProviderEnvironment({}, { enabled: true, dataDir: '' }), /gemini-plan-data-dir-not-configured/);
  // Off: its own variables go, the rest stays.
  const cleared = applyGeminiPlanProviderEnvironment({ ...env, OTHER: 'x' });
  assert.deepEqual(cleared, { PATH: '/usr/bin', COPILOT_WEB_RELAY_DATA_DIR: path.resolve('relative/data'), OTHER: 'x' });
  assert.match(geminiPlanDisabledMessage(), /^gemini-plan-disabled: .*Settings → Gemini → Google AI plan$/);
});

test('the launch service knows the kind: its descriptor, its script by path, its variables exported under tmux', () => {
  assert.equal(resolveWorkerKind({ COPILOT_WEB_RELAY_WORKER_KIND: 'gemini-plan' }), 'gemini-plan');
  assert.equal(GEMINI_PLAN_WORKER_DESCRIPTORS['gemini-plan'].windowsTitle, 'Gemini Plan Worker');
  for (const name of GEMINI_PLAN_WORKER_ENV_VARS) {
    assert.ok(TMUX_WORKER_EXPORTED_ENV_VARS.includes(name), name);
    assert.equal(WORKER_SECRET_ENV_VARS.includes(name), false, `${name} is no secret`);
  }
  assert.equal(resolveGeminiPlanWorkerScriptPath({ COPILOT_WEB_RELAY_ROOT: '/repo' }), path.join('/repo', 'server', 'gemini-plan-worker', 'gemini-plan-session-worker.mjs'));
  assert.equal(resolveGeminiPlanWorkerScriptPath({ COPILOT_WEB_RELAY_GEMINI_PLAN_WORKER_PATH: '/x/w.mjs' }), '/x/w.mjs');
});

function launchEnvFor({ appSettings = { gemini_plan_enabled: '1' }, base = {}, policy = '' } = {}) {
  const row = { conversation_id: 'conv-1', provider_type: 'gemini-plan', provider_model: 'gemini-helium' };
  const launch = createSessionWorkerLaunchEnv({
    stmts: {
      getRuntimeSessionBySdkSessionId: { get: (id) => (id === 'sdk-1' ? row : undefined) },
      getRuntimeSessionByConversation: { get: (id) => (id === 'conv-1' ? row : undefined) },
      getConvAnyStatus: { get: () => undefined },
    },
    config: {},
    sessionWorkerLaunchEnv: {
      PATH: process.env.PATH,
      COPILOT_SDK_PATH: '/opt/example/copilot-sdk',
      COPILOT_WEB_RELAY_SERVER_DIR: '/repo/server',
      GEMINI_API_KEY: FAKE_KEY,
      GOOGLE_API_KEY: FAKE_KEY,
      OPENAI_API_KEY: FAKE_KEY,
      ...base,
    },
    dataDir: DATA_DIR,
    getCursorProviderSettings: () => ({ apiKey: FAKE_KEY }),
    getDeepSeekProviderSettings: () => ({ apiKey: FAKE_KEY, baseUrl: 'https://api.example.com' }),
    getClaudeApiProviderSettings: () => ({ apiKey: FAKE_KEY }),
    readGrokApiKey: () => FAKE_KEY,
    getOpenAIProviderSettings: () => ({ apiKey: FAKE_KEY, baseUrl: 'https://api.example.com' }),
    agentTokenForConversation: (id) => mintAgentTokenWithKey(KEY, { kind: 's', subject: id }),
    readToolsPolicy: () => policy,
    mintStepToken: (id) => mintStepTokenWithKey(KEY, id),
    readAppSettingValue: (key) => appSettings[key] ?? null,
  });
  return launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
}

test('the relay launch: the default data dir set like the Cursor launch, the model passed, no provider key set by it', () => {
  const env = launchEnvFor();
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'gemini-plan');
  assert.equal(env.COPILOT_WEB_RELAY_DATA_DIR, path.resolve(DATA_DIR));
  assert.equal(env.GEMINI_PLAN_RELAY_MODEL, 'gemini-helium');
  for (const name of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY', 'COPILOT_PROVIDER_API_KEY', 'CURSOR_API_KEY', 'DEEPSEEK_API_KEY', 'MODEL_BRIDGE_API_KEY', 'OAR_CLAUDE_API_KEY', 'XAI_API_KEY', 'ANTHROPIC_API_KEY']) {
    assert.equal(name in env, false, name);
  }
  // Switched off: the launch refuses with its code.
  assert.throws(() => launchEnvFor({ appSettings: {} }), /^Error: gemini-plan-disabled:/);
});

test('what reaches agy from that launch: no key, no OAR_* or COPILOT_WEB_RELAY_* variable, telemetry off', () => {
  const install = fakeAgyInstall();
  // The relay's real base env carries the Windows USERNAME (the private home's
  // ACL names that user); this stub base has to carry it too.
  const windowsUser = process.platform === 'win32' ? { USERNAME: process.env.USERNAME || os.userInfo().username } : {}; // host-platform: the real icacls runs on this host
  const relayEnv = launchEnvFor({ policy: 'decision', base: { HTTPS_PROXY: 'http://proxy.example.com:3128', ...windowsUser } });
  assert.ok(relayEnv.OAR_AGENT_TOKEN && relayEnv.OAR_STEP_TOKEN, 'the worker itself has its tokens');
  const { launchEnv } = prepareGeminiPlanWorkerEnv(relayEnv);
  const launch = resolveAgyLaunch({
    mode: 'acp',
    settings: { agyPath: install.file },
    dataDir: install.dataDir,
    env: launchEnv,
    binaryOptions: { allowList: install.allowList, ...install.aclOptions },
  });
  assert.equal(launch.ok, true, launch.message);
  assert.ok(launch.args.includes('--disable-telemetry'), launch.args.join(' '));
  assert.equal(launch.args[0], 'acp');
  assert.equal(launch.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  const leaked = Object.keys(launch.env).filter((name) => /^(OAR_|COPILOT_)|_API_KEY$|TOKEN/i.test(name));
  assert.deepEqual(leaked, []);
  assert.equal(Object.values(launch.env).some((value) => value === FAKE_KEY || /^oar[a-z]1_/.test(value)), false);
  assert.equal(launch.env.HTTPS_PROXY, 'http://proxy.example.com:3128', 'the network settings pass');
});
