import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BRIDGE_LEVER_VARIANTS,
  DEFAULT_BRIDGE_LEVERS,
  bridgeLeverEnv,
  cappedAutoCompactWindow,
  resolveBridgeLevers,
} from './bridge-levers.mjs';
import { createBridgeUsageLedger } from './usage-ledger.mjs';
import { steerAgentLabelForProvider, DEFAULT_STEER_AGENT_LABEL } from '../../shared/steer-settle-failure.mjs';

test('levers: the defaults keep the cheap settings, under the 272K price step', () => {
  assert.deepEqual({ ...DEFAULT_BRIDGE_LEVERS }, {
    subagentModel: 'helper', explorePlanAgents: false, simpleSystemPrompt: false, autoCompactWindow: 250000, relayTool: true, preview: true,
  });
  assert.ok(DEFAULT_BRIDGE_LEVERS.autoCompactWindow < 272000);
  assert.equal(BRIDGE_LEVER_VARIANTS.levers, DEFAULT_BRIDGE_LEVERS);
  assert.deepEqual({ ...BRIDGE_LEVER_VARIANTS.switches }, {
    subagentModel: 'session', explorePlanAgents: true, simpleSystemPrompt: false, autoCompactWindow: null, relayTool: true, preview: true,
  });
});

test('levers: overrides over the defaults; wrong keys and types are named, not taken', () => {
  assert.deepEqual(resolveBridgeLevers({ preview: false, autoCompactWindow: null }).levers.preview, false);
  assert.equal(resolveBridgeLevers('{"autoCompactWindow":120000}').levers.autoCompactWindow, 120000);
  const { levers, errors } = resolveBridgeLevers({ subagentModel: 'gpt-6-sol', relayTool: 'no', autoCompactWindow: 10, extra: 1 });
  assert.deepEqual(errors.sort(), ['autoCompactWindow', 'extra', 'relayTool', 'subagentModel']);
  assert.deepEqual({ ...levers }, { ...DEFAULT_BRIDGE_LEVERS });
  assert.deepEqual({ ...resolveBridgeLevers('not json').levers }, { ...DEFAULT_BRIDGE_LEVERS });
});

test('levers: the CLI env names the helper as sub-agent model and drops Explore/Plan', () => {
  const ids = { sessionCliModel: 'gpt-6.2-sol[1m]', helperCliModel: 'gpt-6-luna[1m]' };
  assert.deepEqual(bridgeLeverEnv(DEFAULT_BRIDGE_LEVERS, ids), {
    CLAUDE_CODE_SUBAGENT_MODEL: 'gpt-6-luna[1m]', CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS: '1',
  });
  assert.deepEqual(bridgeLeverEnv(BRIDGE_LEVER_VARIANTS.switches, ids), { CLAUDE_CODE_SUBAGENT_MODEL: 'gpt-6.2-sol[1m]' });
  assert.equal(bridgeLeverEnv({ ...DEFAULT_BRIDGE_LEVERS, simpleSystemPrompt: true }, ids).CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT, '1');
});

test('levers: a session\'s auto-compact window never goes above the cap', () => {
  assert.equal(cappedAutoCompactWindow(null, DEFAULT_BRIDGE_LEVERS), 250000);
  assert.equal(cappedAutoCompactWindow(900000, DEFAULT_BRIDGE_LEVERS), 250000);
  assert.equal(cappedAutoCompactWindow(100000, DEFAULT_BRIDGE_LEVERS), 100000);
  assert.equal(cappedAutoCompactWindow(900000, BRIDGE_LEVER_VARIANTS.switches), 900000);
});

test('ledger: every call is booked with its cached tokens, priced at its own size', () => {
  const ledger = createBridgeUsageLedger({ provider: 'openai-api', now: () => new Date('2026-12-26T00:00:00Z') });
  ledger.record({ model: 'gpt-6.2-sol[1m]', usage: { input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 100 }, vendorUsage: { reasoning_tokens: 40 } });
  // Above 272K the whole call costs the long-context price.
  ledger.record({ model: 'gpt-6.2-sol', usage: { input_tokens: 300000, cache_read_input_tokens: 0, output_tokens: 0 } });
  const taken = ledger.take('gpt-6.2-sol');
  assert.equal(taken.calls, 2);
  assert.equal(taken.cacheReadTokens, 9000);
  assert.equal(taken.reasoningTokens, 40);
  const small = (1000 * 2 + 9000 * 0.1 + 100 * 10) / 1e6;
  const large = (300000 * 4) / 1e6;
  assert.ok(Math.abs(taken.costUsd - (small + large)) < 1e-9, String(taken.costUsd));
  assert.equal(ledger.take('gpt-6.2-sol'), null);
});

test('ledger: a model without a price is booked as unknown, never as $0', () => {
  const ledger = createBridgeUsageLedger({ provider: 'openai-api' });
  ledger.record({ model: 'gpt-unlisted', usage: { input_tokens: 10, output_tokens: 1 } });
  assert.equal(ledger.peek('gpt-unlisted').costUnknown, true);
});

test('steer label: each provider by name, openai-api as OpenAI API', () => {
  assert.equal(steerAgentLabelForProvider('openai-api'), 'OpenAI API');
  assert.equal(steerAgentLabelForProvider(' OpenAI-API '), 'OpenAI API');
  assert.equal(steerAgentLabelForProvider('openai'), 'Copilot');
  assert.equal(steerAgentLabelForProvider('claude-api'), 'Claude API');
  assert.equal(steerAgentLabelForProvider('deepseek'), 'DeepSeek');
  assert.equal(steerAgentLabelForProvider(''), DEFAULT_STEER_AGENT_LABEL);
  assert.equal(steerAgentLabelForProvider('unknown'), DEFAULT_STEER_AGENT_LABEL);
});

test('openai-api backend: a variant\'s levers reach the CLI env, the key does not', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { startOpenAIApiBackend } = await import('./openai-api-backend.mjs');
  const { createEchoBridgeAdapter } = await import('./echo-bridge-adapter-test-fixtures.mjs');
  const key = ['sk', 'proj-FAKEFAKEFAKEFAKE0000wxyz'].join('-');
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-openai-api-backend-'));
  for (const variant of ['switches', 'levers']) {
    const adapter = createEchoBridgeAdapter({ id: 'echo' });
    adapter.catalog = { defaultModel: 'gpt-6.2-sol', helperModel: 'gpt-6-luna', contextWindow: () => 1050000 };
    const started = await startOpenAIApiBackend({ apiKey: key, model: 'gpt-6.2-sol', configDir, sessionId: `s-${variant}`, variant, adapter });
    try {
      const env = started.spawnEnv({ PATH: '/usr/bin', OPENAI_API_KEY: key }, { model: 'gpt-6.2-sol' });
      assert.equal(Object.values(env).some((value) => String(value).includes(key)), false, variant);
      assert.equal(JSON.stringify(started.liveFlagSettings(env)).includes(key), false, variant);
      assert.equal(env.CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS === '1', variant === 'levers', variant);
      assert.match(env.CLAUDE_CODE_SUBAGENT_MODEL, variant === 'levers' ? /^gpt-6-luna/ : /^gpt-6\.2-sol/);
      assert.equal(started.backend.autoCompactWindow(900000), variant === 'levers' ? 250000 : 900000);
    } finally {
      await started.close();
    }
  }
  await assert.rejects(startOpenAIApiBackend({ apiKey: key, configDir, variant: 'nope' }), /no lever variant/);
  fs.rmSync(configDir, { recursive: true, force: true });
});
