import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { buildSessionWorkerLaunchEnv, createSessionWorkerLaunchEnv } from './session-worker-launch-env.mjs';
import {
  AGENT_TOKEN_ENV,
  STEP_TOKEN_ENV,
  STEP_TOKEN_PREFIX,
  TOOLS_POLICY_ENV,
  mintAgentTokenWithKey,
  mintStepTokenWithKey,
} from '../../shared/relay-credentials.mjs';

// A session worker's launch environment with a tools policy (S3.7): the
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
function makeLaunch({ provider = 'claude', policies = {}, base = {}, mintStepToken = null, session = { sdk: 'sdk-1', conversation: 'conv-1' } } = {}) {
  const asked = { policy: [], step: [] };
  const row = session ? { conversation_id: session.conversation, provider_type: provider, provider_model: 'model-x' } : null;
  const stmts = {
    getRuntimeSessionBySdkSessionId: { get: (id) => (row && id === session.sdk ? row : undefined) },
    getRuntimeSessionByConversation: { get: (id) => (row && id === session.conversation ? row : undefined) },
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
  });
  return { launch, asked };
}

test('no tools policy: the agent token alone, neither OAR_TOOLS_POLICY nor OAR_STEP_TOKEN (S3.7)', () => {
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

test('a policy under an enforcing provider: OAR_TOOLS_POLICY and the conversation\'s own step token (S3.7)', () => {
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

test('a policy under a provider that cannot enforce it: the launch throws, its message holds no token (S3.7)', () => {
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

test('a step token that cannot be made: the launch throws without a token, and no half environment (S3.7)', () => {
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

test('an inherited OAR_STEP_TOKEN or OAR_TOOLS_POLICY never reaches a worker (S3.7)', () => {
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

test('no policy reader or step token minter: the launch env is never made (fails closed, S3.7)', () => {
  const deps = { stmts: {}, agentTokenForConversation: () => '', readToolsPolicy: () => '', mintStepToken: () => '' };
  assert.doesNotThrow(() => createSessionWorkerLaunchEnv(deps));
  for (const name of ['readToolsPolicy', 'mintStepToken']) {
    for (const value of [undefined, null, '', 'decision']) {
      assert.throws(() => createSessionWorkerLaunchEnv({ ...deps, [name]: value }), new RegExp(`requires ${name}`), `${name}: ${String(value)}`);
    }
  }
});
