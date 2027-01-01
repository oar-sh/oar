import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildSessionWorkerLaunchEnv, createSessionWorkerLaunchEnv } from './session-worker-launch-env.mjs';
import { pointSqliteTempDir, sqliteTempEnvKeys } from './database-file.mjs';
import {
  AGENT_TOKEN_ENV,
  STEP_TOKEN_ENV,
  STEP_TOKEN_PREFIX,
  TOOLS_POLICY_ENV,
  mintAgentTokenWithKey,
  mintStepTokenWithKey,
} from '../../shared/relay-credentials.mjs';
import { SESSION_TOOLS_ENV } from '../../shared/session-tools.mjs';
import { REMOTE_RELAY_NOTIFY_ENV } from '../../shared/remote-relay-notify.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import { OPENAI_CODEX_WORKER_ENV } from '../../shared/openai-codex.mjs';
import { QWEN_SETTING_KEYS } from './qwen-provider-settings.mjs';

// A session worker's launch environment with a tools policy: the
// policy and the step token only for a conversation that has one, under a
// provider that can enforce it; inherited values never pass. Every
// credential here is made at run time.

const KEY = crypto.randomBytes(32);
const FAKE_API_KEY = 'k'.repeat(40);

/**
 * The launch env for one session: `provider` its provider, `policies` the
 * stored policy per conversation, `base` extra variables of the relay's base
 * environment. Records what the deps were asked for.
 */
function makeLaunch({ provider = 'claude', policies = {}, base = {}, mintStepToken = null, session = { sdk: 'sdk-1', conversation: 'conv-1' }, toolsJson = {}, hasTelegramBot = undefined, appSettings = {} } = {}) {
  const asked = { policy: [], step: [] };
  const row = session ? { conversation_id: session.conversation, provider_type: provider, provider_model: 'model-x' } : null;
  const stmts = {
    getRuntimeSessionBySdkSessionId: { get: (id) => (row && id === session.sdk ? row : undefined) },
    getRuntimeSessionByConversation: { get: (id) => (row && id === session.conversation ? row : undefined) },
    getConvAnyStatus: { get: (id) => (Object.hasOwn(toolsJson, id) ? { id, tools_json: toolsJson[id] } : undefined) },
  };
  const launch = createSessionWorkerLaunchEnv({
    stmts,
    config: {},
    sessionWorkerLaunchEnv: { PATH: '/usr/bin', COPILOT_SDK_PATH: '/opt/example/copilot-sdk', ...base },
    dataDir: '/home/dev/.oar-test-data',
    deepseekClaudeConfigDir: '/home/dev/.oar-test-data/deepseek-claude',
    getCursorProviderSettings: () => ({ apiKey: FAKE_API_KEY }),
    getDeepSeekProviderSettings: () => ({ apiKey: FAKE_API_KEY, baseUrl: 'https://api.example.com' }),
    getClaudeApiProviderSettings: () => ({ apiKey: FAKE_API_KEY }),
    readGrokApiKey: () => FAKE_API_KEY,
    getOpenAIProviderSettings: () => ({ apiKey: FAKE_API_KEY, baseUrl: 'https://api.example.com' }),
    agentTokenForConversation: (id) => mintAgentTokenWithKey(KEY, { kind: 's', subject: id }),
    readToolsPolicy: (id) => {
      asked.policy.push(id);
      return policies[id] || '';
    },
    mintStepToken: mintStepToken || ((id) => {
      asked.step.push(id);
      return mintStepTokenWithKey(KEY, id);
    }),
    readAppSettingValue: (key) => appSettings[key] ?? null,
    ...(hasTelegramBot ? { hasTelegramBot } : {}),
  });
  return { launch, asked };
}

test('no tools policy: the agent token alone, neither OAR_TOOLS_POLICY nor OAR_STEP_TOKEN', () => {
  for (const provider of ['claude', 'claude-api', 'deepseek', 'github', 'cursor']) {
    const { launch, asked } = makeLaunch({ provider });
    const env = launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
    assert.ok(env[AGENT_TOKEN_ENV].startsWith('oara1_s.'), provider);
    assert.equal(TOOLS_POLICY_ENV in env, false, provider);
    assert.equal(STEP_TOKEN_ENV in env, false, provider);
    assert.deepEqual(asked.policy, ['conv-1'], 'the policy is read for the session\'s conversation');
    assert.deepEqual(asked.step, [], 'no step token is made');
  }
});

test('a policy under an enforcing provider: OAR_TOOLS_POLICY and the conversation\'s own step token', () => {
  for (const provider of ['claude', 'claude-api', 'deepseek']) {
    for (const policy of ['decision', 'none']) {
      const { launch, asked } = makeLaunch({ provider, policies: { 'conv-1': policy } });
      const env = launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
      assert.equal(env[TOOLS_POLICY_ENV], policy, `${provider} ${policy}`);
      assert.equal(env[STEP_TOKEN_ENV], mintStepTokenWithKey(KEY, 'conv-1'), 'the step token of the session\'s conversation, not of its sdk session id');
      assert.ok(env[AGENT_TOKEN_ENV].startsWith('oara1_s.'), 'the agent token stays');
      assert.deepEqual(asked.step, ['conv-1']);
    }
  }
  // Looked up by conversation id as well.
  const { launch } = makeLaunch({ policies: { 'conv-1': 'decision' } });
  assert.equal(launch.buildSessionWorkerLaunchEnvWithAgentToken('conv-1')[STEP_TOKEN_ENV], mintStepTokenWithKey(KEY, 'conv-1'));
  // Another conversation's policy is not this one's.
  const other = makeLaunch({ policies: { 'conv-2': 'decision' } }).launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(STEP_TOKEN_ENV in other, false);
});

test('a policy under a provider that cannot enforce it: the launch throws, its message holds no token', () => {
  for (const provider of ['github', 'openai', 'cursor', 'grok']) {
    const { launch, asked } = makeLaunch({ provider, policies: { 'conv-1': 'decision' } });
    let error = null;
    try {
      launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
    } catch (caught) {
      error = caught;
    }
    assert.ok(error, `${provider}: refused`);
    assert.match(error.message, new RegExp(`which ${provider} cannot enforce; it is not started`));
    assert.equal(error.message.includes('oart1_'), false, 'no step token');
    assert.equal(error.message.includes('oara1_'), false, 'no agent token');
    assert.equal(error.message.includes(FAKE_API_KEY), false, 'no provider key');
    assert.deepEqual(asked.step, [], 'no step token was even made');
  }
  // A session with no runtime row binds to github: refused as well.
  const { launch } = makeLaunch({ policies: { 'conv-9': 'none' }, session: null });
  assert.throws(() => launch.buildSessionWorkerLaunchEnvWithAgentToken('conv-9'), (error) => /which github cannot enforce/.test(error.message) && !/oar[a-z]1_/.test(error.message));
});

test('gemini-plan enforces a tools policy: the step token and the policy, the data dir set, no key', () => {
  const { launch, asked } = makeLaunch({ provider: 'gemini-plan', policies: { 'conv-1': 'decision' }, appSettings: { gemini_plan_enabled: '1' } });
  const env = launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'gemini-plan');
  assert.equal(env[TOOLS_POLICY_ENV], 'decision');
  assert.equal(env[STEP_TOKEN_ENV], mintStepTokenWithKey(KEY, 'conv-1'));
  assert.deepEqual(asked.step, ['conv-1']);
  assert.equal(env.COPILOT_WEB_RELAY_DATA_DIR, path.resolve('/home/dev/.oar-test-data'));
  assert.equal(Object.values(env).includes(FAKE_API_KEY), false, 'no provider key');
  // Switched off: refused with its own code, no token in the message.
  const off = makeLaunch({ provider: 'gemini-plan', policies: { 'conv-1': 'decision' } }).launch;
  assert.throws(() => off.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => /^gemini-plan-disabled:/.test(error.message) && !/oar[a-z]1_/.test(error.message));
});

test('openai-codex launches its own worker on the openai-api key, with a tools policy; a stale Codex kind is cleared', () => {
  const keys = MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].settings;
  const on = { [keys.apiKey]: FAKE_API_KEY, [keys.enabled]: 'true' };
  const { launch, asked } = makeLaunch({ provider: 'openai-codex', policies: { 'conv-1': 'decision' }, appSettings: on, base: { OPENAI_API_KEY: 'host-key', CODEX_HOME: '/home/dev/.codex' } });
  const env = launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'openai-codex');
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.apiKey], FAKE_API_KEY);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.model], 'model-x');
  assert.equal(env.OPENAI_API_KEY, undefined, 'no host key reaches Codex');
  assert.equal(env.CODEX_HOME, undefined, 'no host Codex home');
  assert.equal(env[TOOLS_POLICY_ENV], 'decision');
  assert.deepEqual(asked.step, ['conv-1']);
  // Without a key: the key-missing code, nothing started, no key in the message.
  const keyless = makeLaunch({ provider: 'openai-codex', appSettings: { [keys.enabled]: 'true' } }).launch;
  assert.throws(() => keyless.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => /^openai-codex\.key_missing:/.test(error.message));
  // Switched off: refused with its own code.
  const off = makeLaunch({ provider: 'openai-codex', appSettings: { ...on, [keys.enabled]: 'false' } }).launch;
  assert.throws(() => off.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => /^openai-codex-disabled:/.test(error.message) && !error.message.includes(FAKE_API_KEY));
  // A base environment left on the Codex kind does not leak into a Claude launch.
  const claude = makeLaunch({ provider: 'claude', base: { COPILOT_WEB_RELAY_WORKER_KIND: 'openai-codex', [OPENAI_CODEX_WORKER_ENV.apiKey]: FAKE_API_KEY } }).launch;
  const claudeEnv = claude.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(claudeEnv.COPILOT_WEB_RELAY_WORKER_KIND, 'claude');
  assert.equal(Object.values(claudeEnv).includes(FAKE_API_KEY), false);
});

test('a step token that cannot be made: the launch throws without a token, and no half environment', () => {
  for (const mintStepToken of [() => '', () => { throw new Error(`key broke near ${mintStepTokenWithKey(KEY, 'conv-1')}`); }]) {
    const { launch } = makeLaunch({ policies: { 'conv-1': 'decision' }, mintStepToken });
    assert.throws(() => launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => {
      assert.match(error.message, /could not make its step token; it is not started/);
      assert.equal(error.message.includes(STEP_TOKEN_PREFIX), false);
      assert.equal(error.message.includes('oara1_'), false);
      return true;
    });
  }
});

test('an inherited OAR_STEP_TOKEN or OAR_TOOLS_POLICY never reaches a worker', () => {
  const inherited = { [STEP_TOKEN_ENV]: `${STEP_TOKEN_PREFIX}${'k'.repeat(20)}.${'k'.repeat(43)}`, [TOOLS_POLICY_ENV]: 'none', [AGENT_TOKEN_ENV]: `oara1_c.${'k'.repeat(4)}.${'k'.repeat(43)}` };
  // In the base environment the runtime hands over: dropped without a policy...
  const plain = makeLaunch({ provider: 'claude', base: inherited }).launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(STEP_TOKEN_ENV in plain, false);
  assert.equal(TOOLS_POLICY_ENV in plain, false);
  assert.notEqual(plain[AGENT_TOKEN_ENV], inherited[AGENT_TOKEN_ENV]);
  // ...for every provider...
  for (const provider of ['github', 'cursor', 'deepseek']) {
    const env = makeLaunch({ provider, base: inherited }).launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
    assert.equal(STEP_TOKEN_ENV in env, false, provider);
    assert.equal(TOOLS_POLICY_ENV in env, false, provider);
  }
  // ...and replaced by the session's own with one.
  const withPolicy = makeLaunch({ provider: 'claude', base: inherited, policies: { 'conv-1': 'decision' } }).launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(withPolicy[STEP_TOKEN_ENV], mintStepTokenWithKey(KEY, 'conv-1'));
  assert.equal(withPolicy[TOOLS_POLICY_ENV], 'decision');

  // The relay's base environment, built from its own process environment, drops them too.
  const saved = Object.fromEntries(Object.keys(inherited).map((name) => [name, process.env[name]]));
  try {
    Object.assign(process.env, inherited);
    const base = buildSessionWorkerLaunchEnv({ repoRoot: '/home/dev/oar', serverDir: '/home/dev/oar/server', configPath: '/home/dev/oar/config.json' });
    assert.equal(STEP_TOKEN_ENV in base, false);
    assert.equal(TOOLS_POLICY_ENV in base, false);
    assert.equal(AGENT_TOKEN_ENV in base, false);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('no policy reader or step token minter: the launch env is never made (fails closed)', () => {
  const deps = { stmts: {}, agentTokenForConversation: () => '', readToolsPolicy: () => '', mintStepToken: () => '' };
  assert.doesNotThrow(() => createSessionWorkerLaunchEnv(deps));
  for (const name of ['readToolsPolicy', 'mintStepToken']) {
    for (const value of [undefined, null, '', 'decision']) {
      assert.throws(() => createSessionWorkerLaunchEnv({ ...deps, [name]: value }), new RegExp(`requires ${name}`), `${name}: ${String(value)}`);
    }
  }
});

test('every launch carries the session\'s tool selection as OAR_SESSION_TOOLS: its map, every tool on for none; an inherited one never passes', () => {
  const allOn = { relay_tool: true, preview: true, 'builtin.shell': true, 'builtin.edit': true, 'builtin.read': true, 'builtin.web': true, 'builtin.subagents': true, 'builtin.skills': true };
  for (const provider of ['claude', 'github', 'cursor', 'grok']) {
    const { launch } = makeLaunch({ provider, toolsJson: { 'conv-1': '{"preview":false,"builtin.shell":false}' }, base: { [SESSION_TOOLS_ENV]: '{"preview":true}' } });
    const env = launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
    assert.deepEqual(JSON.parse(env[SESSION_TOOLS_ENV]), { ...allOn, preview: false, 'builtin.shell': false }, provider);
  }
  const { launch } = makeLaunch({ toolsJson: { 'conv-1': '' } });
  assert.deepEqual(JSON.parse(launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1')[SESSION_TOOLS_ENV]), allOn);
  const withPolicy = makeLaunch({ policies: { 'conv-1': 'decision' }, toolsJson: { 'conv-1': '{"relay_tool":false}' } });
  assert.equal(JSON.parse(withPolicy.launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1')[SESSION_TOOLS_ENV]).relay_tool, false);
});

test('workers keep the user\'s temp folder: the data folder\'s tmp/ the relay points SQLite at is not passed on', () => {
  const keys = sqliteTempEnvKeys();
  const saved = Object.fromEntries(keys.map((name) => [name, process.env[name]]));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-launch-temp-'));
  const userTemp = path.join(dir, 'user-temp');
  try {
    for (const name of keys) process.env[name] = userTemp;
    const pointed = pointSqliteTempDir(path.join(dir, 'data'), { logger: null });
    for (const name of keys) assert.equal(process.env[name], pointed, `the relay's own ${name}`);
    const base = buildSessionWorkerLaunchEnv({ repoRoot: '/home/dev/oar', serverDir: '/home/dev/oar/server', configPath: '/home/dev/oar/config.json' });
    for (const name of keys) assert.equal(base[name], userTemp, `a worker's ${name}`);
    const launched = makeLaunch({ provider: 'claude', base }).launch.buildSessionWorkerLaunchEnvForSession('sdk-1');
    for (const name of keys) assert.equal(launched[name], userTemp, `a claude session's ${name}`);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OAR_TELEGRAM_NOTIFY only while Telegram is set up; an inherited one never passes; a failing check counts as none', () => {
  const env = (options) => makeLaunch({ base: { [REMOTE_RELAY_NOTIFY_ENV]: '1' }, ...options }).launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(REMOTE_RELAY_NOTIFY_ENV in env({}), false, 'no check given');
  assert.equal(REMOTE_RELAY_NOTIFY_ENV in env({ hasTelegramBot: () => false }), false);
  assert.equal(REMOTE_RELAY_NOTIFY_ENV in env({ hasTelegramBot: () => { throw new Error('not wired yet'); } }), false);
  assert.equal(env({ hasTelegramBot: () => true })[REMOTE_RELAY_NOTIFY_ENV], '1');
});

test('a qwen conversation launches the image worker: kind image, no key, no Copilot SDK; off or not set up gives the launch note', () => {
  const on = { [QWEN_SETTING_KEYS.apiKey]: FAKE_API_KEY, [QWEN_SETTING_KEYS.workspaceId]: 'ws-example', [QWEN_SETTING_KEYS.enabled]: 'true' };
  const { launch } = makeLaunch({ provider: 'qwen', appSettings: on, base: { COPILOT_WEB_RELAY_WORKER_KIND: 'copilot-sdk' } });
  const env = launch.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'image');
  assert.equal(Object.values(env).includes(FAKE_API_KEY), false, 'the Qwen key stays in the relay');
  assert.equal(env.COPILOT_PROVIDER_TYPE, undefined, 'no Copilot provider binding');
  assert.ok(env[AGENT_TOKEN_ENV], 'the session\'s agent token');
  const off = makeLaunch({ provider: 'qwen', appSettings: { ...on, [QWEN_SETTING_KEYS.enabled]: 'false' } }).launch;
  assert.throws(() => off.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => /switched off/.test(error.message) && !error.message.includes(FAKE_API_KEY));
  const keyless = makeLaunch({ provider: 'qwen', appSettings: { [QWEN_SETTING_KEYS.enabled]: 'true' } }).launch;
  assert.throws(() => keyless.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => /Qwen API key/.test(error.message));
  const noWorkspace = makeLaunch({ provider: 'qwen', appSettings: { [QWEN_SETTING_KEYS.apiKey]: FAKE_API_KEY, [QWEN_SETTING_KEYS.enabled]: 'true' } }).launch;
  assert.throws(() => noWorkspace.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => /workspace id/.test(error.message));
  // An image kind left in the base environment does not leak into a Claude launch.
  const claude = makeLaunch({ provider: 'claude', base: { COPILOT_WEB_RELAY_WORKER_KIND: 'image' } }).launch;
  assert.equal(claude.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1').COPILOT_WEB_RELAY_WORKER_KIND, 'claude');
});
