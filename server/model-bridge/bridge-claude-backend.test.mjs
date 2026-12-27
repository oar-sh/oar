import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { estimateModelBridgeCost, priceRowAt } from '../../shared/model-bridge-pricing.mjs';
import { createBridgeFailureDescriber } from './anthropic-errors.mjs';
import { createBridgeClaudeBackend, isBridgeForeignCliVariable } from './bridge-claude-backend.mjs';
import { bridgeCliEnv, bridgeCliFlagSettings, DEFAULT_BRIDGE_CLI_SWITCHES, resolveBridgeCliSwitches } from './bridge-cli-env.mjs';
import { cliEffortFor, cliModelId, relayModelId, requestEffort } from './bridge-models.mjs';
import { modelBridgeClaudeConfigDir, modelBridgeSidecarPath, removeModelBridgeSidecar } from './bridge-paths.mjs';
import { startModelBridgeWorker, takeModelBridgeWorkerEnv } from './bridge-session-worker.mjs';
import { createEchoBridgeAdapter } from './echo-bridge-adapter-test-fixtures.mjs';
import { createSignatureSidecar } from './signature-carriage.mjs';
import { createBridgeUsageLedger } from './usage-ledger.mjs';
import { createClaudeTurnPublisher } from '../claude-worker/claude-turn-publisher.mjs';
import { createSpendCapCheck } from '../openai-codex-worker/codex-usage.mjs';

const BRIDGE = { baseUrl: 'http://127.0.0.1:43210', token: 'fake-bridge-token-abcdef0123456789' };
const VENDOR_KEY = 'sk-fake-vendor-key-0011';
// The relay's spend cap answer with no cap set (codex-usage.mjs).
const NO_CAP_API = async () => ({ kind: 'openai-api', capUsd: null, spentUsd: null, month: null, reached: false });
// Windows has no POSIX permission bits (stat reports 0o666 for files and dirs), so the mode checks run everywhere else.
const POSIX_MODES = process.platform !== 'win32'; // host-platform: the modes the host file system really sets are under test

function backend(options = {}) {
  return createBridgeClaudeBackend({
    kind: 'openai-api',
    bridge: BRIDGE,
    configDir: '/tmp/oar-test/openai-api-claude',
    catalog: { defaultModel: 'vendor-default', isModel: (id) => id.startsWith('vendor-'), contextWindow: (id) => (id === 'vendor-long' ? 1_050_000 : 400_000) },
    ...options,
  });
}

function hostEnv() {
  return {
    PATH: '/usr/bin',
    HOME: '/home/dev',
    MODEL_BRIDGE_API_KEY: VENDOR_KEY,
    OPENAI_API_KEY: VENDOR_KEY,
    GEMINI_API_KEY: VENDOR_KEY,
    GOOGLE_API_KEY: VENDOR_KEY,
    GOOGLE_APPLICATION_CREDENTIALS: '/home/dev/adc.json',
    ANTHROPIC_API_KEY: 'sk-ant-fake',
    CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth',
    ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
  };
}

test('key never in the CLI env: no vendor key, no GOOGLE_*, no host Claude credential; the bridge address and token instead', () => {
  const env = backend().spawnEnv(hostEnv(), { effort: 'high', model: 'vendor-x' });
  assert.equal(JSON.stringify(env).includes(VENDOR_KEY), false);
  for (const key of Object.keys(env)) {
    assert.ok(!/^(GOOGLE_|OPENAI_|GEMINI_|MODEL_BRIDGE_)/.test(key), key);
  }
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, BRIDGE.baseUrl);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, BRIDGE.token);
  assert.equal(env.CLAUDE_CONFIG_DIR, '/tmp/oar-test/openai-api-claude');
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(env.PATH, '/usr/bin');
});

test('isBridgeForeignCliVariable covers the vendor and bridge prefixes', () => {
  for (const key of ['GOOGLE_CLOUD_PROJECT', 'OPENAI_BASE_URL', 'GEMINI_API_KEY', 'MODEL_BRIDGE_API_KEY']) assert.equal(isBridgeForeignCliVariable(key), true, key);
  assert.equal(isBridgeForeignCliVariable('PATH'), false);
});

test('the backend refuses a non-loopback bridge, no token, or a kind that is not a bridge kind', () => {
  assert.throws(() => backend({ bridge: { ...BRIDGE, baseUrl: 'http://10.0.0.2:4000' } }), /127\.0\.0\.1/);
  assert.throws(() => backend({ bridge: { ...BRIDGE, token: '' } }), /token/);
  assert.throws(() => backend({ kind: 'openai' }), /not a bridge kind/);
});

test('liveFlagSettings pins the endpoint and the token over the chat folder', () => {
  const live = backend().liveFlagSettings();
  assert.equal(live.env.ANTHROPIC_BASE_URL, BRIDGE.baseUrl);
  assert.equal(live.env.ANTHROPIC_AUTH_TOKEN, BRIDGE.token);
  assert.equal(live.apiKeyHelper, '');
  assert.equal(JSON.stringify(live).includes(VENDOR_KEY), false);
});

test('[1m] hook: a 1M model gets the suffix on the CLI side and loses it on the relay side', () => {
  const b = backend();
  assert.equal(b.cliModel('vendor-long'), 'vendor-long[1m]');
  assert.equal(b.cliModel('vendor-short'), 'vendor-short');
  assert.equal(b.relayModel('vendor-long[1m]'), 'vendor-long');
  const env = b.spawnEnv({}, { model: 'vendor-long' });
  assert.equal(env.ANTHROPIC_MODEL, 'vendor-long[1m]');
  assert.equal(b.spawnEnv({}, { model: 'not-a-model' }).ANTHROPIC_MODEL, 'vendor-default', 'unknown ids fall back to the default');
  assert.equal(cliModelId('x', { contextWindow: 999_999 }), 'x');
  assert.equal(relayModelId(' x[1M] '), 'x');
});

test('effort hook: the CLI level within those offered, and the spawn key changes with effort and model', () => {
  const b = backend({ catalog: { defaultModel: 'vendor-default', efforts: ['low', 'medium', 'high'] } });
  assert.equal(b.spawnEnv({}, { effort: 'max' }).CLAUDE_CODE_EFFORT_LEVEL, 'high');
  assert.equal(b.effortFor('medium'), 'medium');
  assert.equal(b.effortFor(''), 'high');
  assert.notEqual(b.spawnKey({ reasoningEffort: 'low' }, { model: 'a' }), b.spawnKey({ reasoningEffort: 'medium' }, { model: 'a' }));
  assert.notEqual(b.spawnKey({ reasoningEffort: 'low' }, { model: 'a' }), b.spawnKey({ reasoningEffort: 'low' }, { model: 'b' }));
  assert.equal(cliEffortFor('xhigh', { offered: ['low', 'max'] }), 'low');
  assert.equal(requestEffort({ output_config: { effort: 'XHIGH' } }), 'xhigh');
  assert.equal(requestEffort({ output_config: { effort: 'turbo' } }), '');
});

test('CLI switches: today\'s defaults, per-backend overrides, the tool set as flag-settings deny', () => {
  const env = bridgeCliEnv({ maxContextTokens: 400000 });
  assert.deepEqual(env, {
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
    CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
    CLAUDE_CODE_DISABLE_FAST_MODE: '1',
    CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: '400000',
  });
  assert.deepEqual(bridgeCliFlagSettings(), {});
  assert.equal(resolveBridgeCliSwitches({ toolSearch: 'yes' }).toolSearch, false, 'mistyped values are ignored');
  const custom = backend({ catalog: { defaultModel: 'vendor-default', cliSwitches: { toolSearch: true, deniedTools: ['NotebookEdit', 'bad name', 'WebFetch'] } } });
  const customEnv = custom.spawnEnv({});
  assert.equal(customEnv.ENABLE_TOOL_SEARCH, 'true');
  assert.equal(customEnv.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, '1');
  assert.deepEqual(custom.flagSettings().permissions, { deny: ['NotebookEdit', 'WebFetch'] });
  assert.equal(custom.flagSettings().disableAllHooks, true);
  const relay = resolveBridgeCliSwitches({ deniedTools: ['mcp__relay__relay_tool', 'mcp__relay__preview', 'Bash'] });
  assert.deepEqual(relay.deniedTools, ['Bash'], 'OAR\'s relay tools are never trimmed');
  const betas = backend({ cliSwitches: { experimentalBetas: true } }).spawnEnv({});
  assert.equal(betas.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, undefined);
  assert.equal(backend().spawnEnv({}).ENABLE_TOOL_SEARCH, DEFAULT_BRIDGE_CLI_SWITCHES.toolSearch ? 'true' : 'false');
});

test('pricing: the row in force at the turn time, null for an unknown model, cost source on the backend', () => {
  const tables = { 'openai-api': [
    { model: 'm', from: '2026-01-01T00:00:00Z', input: 2, cachedInput: 0.5, output: 8 },
    { model: 'm', from: '2026-06-01T00:00:00Z', input: 1, cachedInput: 0.25, cacheWrite: 1.5, output: 4 },
  ] };
  assert.equal(priceRowAt(tables['openai-api'], 'm', '2026-03-01T00:00:00Z').input, 2);
  const cost = estimateModelBridgeCost({ provider: 'openai-api', model: 'm', at: '2026-07-01T00:00:00Z', inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000 }, { tables });
  assert.equal(cost, 1 + 0.25 + 1.5 + 4);
  assert.equal(estimateModelBridgeCost({ provider: 'openai-api', model: 'zz', at: '2026-07-01T00:00:00Z' }, { tables }), null);
  assert.deepEqual(backend().turnTokenCost({ model: 'vendor-x', inputTokens: 5, outputTokens: 5 }, '2026-07-01T00:00:00Z'), { costUsd: null, costSource: null });
  assert.equal(backend().reportsPlanUsage, false);
  assert.equal(backend().usageRoute, null);
});

// One bridge turn booked through the Claude publisher; `post` answers its token post.
async function bookedBridgeTurn(post) {
  const ledger = createBridgeUsageLedger({ provider: 'openai-api', estimate: () => 0.5 });
  const owner = backend({ ledger });
  let tries = 0;
  const publisher = createClaudeTurnPublisher({
    api: async (method, routePath) => {
      if (routePath !== '/api/turn-token-usage') return { ok: true };
      tries += 1;
      return post();
    },
    turnTokenProvider: 'openai-api',
    turnTokenCost: owner.turnTokenCost,
    turnTokensBooked: owner.turnTokensBooked,
  });
  ledger.record({ model: 'vendor-default', usage: { input_tokens: 100, output_tokens: 10 } });
  const state = {
    result: { sessionId: 'native-1', modelUsage: { 'vendor-default': { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 } } },
    modelUsage: null,
    planUsage: null,
  };
  await publisher.publishPlanUsage({ message: { id: 'q-1', conversationId: 'conv-1' }, state, sdkSessionId: 'sid-1', runId: 'run-1' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { ledger, tries: () => tries };
}

test('pricing: a bridge turn whose token post fails still counts toward the cap, until the month turns', async () => {
  const { ledger, tries } = await bookedBridgeTurn(() => Promise.reject(new Error('relay away')));
  assert.equal(tries(), 1);
  assert.equal(ledger.peek('vendor-default'), null, 'the booking took the calls');
  let month = '2026-12';
  const relayApi = async () => ({ kind: 'openai-api', capUsd: 10, spentUsd: 9.75, month, reached: false });
  const check = createSpendCapCheck({ workerKind: 'openai-api', api: relayApi, unbookedUsd: (at) => ledger.unbookedUsd(at) });
  assert.equal((await check()).allowed, false, 'booked 9.75 + the unbooked 0.50 is over the cap');
  month = '2027-01';
  assert.deepEqual(await check(), { allowed: true });
});

test('pricing: a bridge turn whose token post went through is not counted twice', async () => {
  const { ledger, tries } = await bookedBridgeTurn(async () => ({ ok: true }));
  assert.equal(tries(), 1);
  assert.equal(ledger.unbookedUsd(), 0);
});

test('describeFailure: key, billing, rate limit and quota get the provider\'s own advice', () => {
  const describe = createBridgeFailureDescriber({ codePrefix: 'gemini', label: 'Gemini', settingsPath: 'Settings → Providers → Gemini', billingUrl: 'https://example.com/billing' });
  assert.equal(describe('API Error: 401 {"type":"error","error":{"type":"authentication_error"}}').code, 'gemini-api-key');
  assert.equal(describe('', { status: 402 }).code, 'gemini-billing');
  assert.equal(describe('API Error: 429 rate_limit_error').code, 'gemini-rate-limit');
  assert.equal(describe('API Error: 429 RESOURCE_EXHAUSTED quota exceeded').code, 'gemini-quota');
  assert.match(describe('', { status: 401 }).guidance, /Settings → Providers → Gemini/);
  assert.equal(describe('API Error: 500 api_error'), null);
  assert.equal(backend().describeFailure('', { status: 401 }).code, 'openai-api-key');
});

test('worker env: the key, the levers and every GOOGLE_*, GEMINI_* and OPENAI_* leave the process env', () => {
  const env = {
    ...hostEnv(),
    COPILOT_WEB_RELAY_WORKER_KIND: 'gemini',
    MODEL_BRIDGE_RELAY_MODEL: 'g-1',
    MODEL_BRIDGE_CLAUDE_CONFIG_DIR: '/tmp/x',
    MODEL_BRIDGE_LEVERS: '{"preview":false}',
    OPENAI_CUSTOM_HEADERS: 'x: y',
    OPENAI_LOG: 'debug',
    GEMINI_API_KEY: 'host-gemini-key-placeholder',
    GOOGLE_APPLICATION_CREDENTIALS: '/home/dev/adc.json',
    GOOGLE_GENAI_USE_VERTEXAI: 'true',
    GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9',
  };
  const settings = takeModelBridgeWorkerEnv(env);
  assert.deepEqual(settings, { kind: 'gemini', apiKey: VENDOR_KEY, model: 'g-1', baseUrl: '', configDir: '/tmp/x', levers: '{"preview":false}' });
  assert.equal(env.MODEL_BRIDGE_API_KEY, undefined);
  assert.equal(env.MODEL_BRIDGE_LEVERS, undefined);
  assert.deepEqual(Object.keys(env).filter((key) => /^(GOOGLE_|GEMINI_|OPENAI_)/.test(key)), []);
});

test('worker start: no key or no config dir fails with the kind\'s code', async () => {
  await assert.rejects(startModelBridgeWorker({ settings: { kind: 'gemini', apiKey: '', configDir: '/tmp/x' }, sessionId: 's' }), /gemini-api-key-not-configured/);
  await assert.rejects(startModelBridgeWorker({ settings: { kind: 'gemini', apiKey: 'k', configDir: '' }, sessionId: 's' }), /gemini-config-dir-not-configured/);
  await assert.rejects(startModelBridgeWorker({ settings: { kind: 'claude', apiKey: 'k', configDir: '/tmp/x' }, sessionId: 's' }), /not a bridge kind/);
});

test('worker start: the bridge runs, the backend points at it, the sidecar is owner-only and never holds the key', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-bridge-worker-'));
  const configDir = path.join(root, 'gemini-claude');
  const logs = [];
  const adapter = createEchoBridgeAdapter({ id: 'echo', signature: 'thought-sig', toolCall: { name: 'Bash', input: { command: 'true' } } });
  adapter.catalog = { defaultModel: 'g-default', cliSwitches: { deniedTools: ['WebSearch'] } };
  const { backend: b, bridge, sidecar } = await startModelBridgeWorker({ settings: { kind: 'gemini', apiKey: VENDOR_KEY, configDir, model: '' }, sessionId: 'sess-9', adapter, log: (line) => logs.push(line) });
  try {
    if (POSIX_MODES) assert.equal(fs.statSync(configDir).mode & 0o777, 0o700);
    assert.equal(b.spawnEnv({}).ANTHROPIC_BASE_URL, bridge.baseUrl);
    assert.equal(b.defaultModel, 'g-default');
    assert.deepEqual(b.flagSettings().permissions, { deny: ['WebSearch'] });
    const res = await fetch(`${bridge.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}`, 'x-claude-code-session-id': 'sess-9', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'g-default', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(sidecar.size(), 1);
    const file = modelBridgeSidecarPath(configDir, 'sess-9');
    if (POSIX_MODES) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8').includes(VENDOR_KEY), false);
    await fetch(`${bridge.baseUrl}/v1/nope`, { headers: { authorization: `Bearer ${bridge.token}` } });
    assert.deepEqual(logs, ['bridge GET /v1/nope -> 404']);
    assert.equal(logs.join('\n').includes('thought-sig'), false, 'signatures never land in the log');
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The key rule: a vendor error that quotes the key (OpenAI's "Incorrect API
// key provided: sk-…") reaches the CLI, its transcript and the chat scrubbed.
test('worker start: a vendor error that quotes the key comes out scrubbed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-bridge-worker-'));
  const adapter = createEchoBridgeAdapter({
    id: 'echo',
    fail: () => Object.assign(new Error(`Incorrect API key provided: ${VENDOR_KEY}. You can find your API key at https://example.com/keys.`), { status: 401 }),
  });
  adapter.catalog = { defaultModel: 'vendor-default' };
  const { bridge } = await startModelBridgeWorker({ settings: { kind: 'openai-api', apiKey: VENDOR_KEY, configDir: path.join(root, 'openai-api-claude'), model: '' }, sessionId: 'sess-k', adapter, api: NO_CAP_API });
  try {
    for (const stream of [false, true]) {
      const res = await fetch(`${bridge.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}`, 'x-claude-code-session-id': 'sess-k', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'vendor-default', max_tokens: 10, stream, messages: [{ role: 'user', content: 'hi' }] }),
      });
      const text = await res.text();
      assert.equal(text.includes(VENDOR_KEY), false, `stream ${stream}: the key is cut out`);
      assert.match(text, /Incorrect API key provided: \[redacted\]/, `stream ${stream}: the rest of the message stays`);
    }
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker start: OpenAI\'s bridge checks the relay\'s monthly cap before each message, and does not start without a way to', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-bridge-worker-'));
  const configDir = path.join(root, 'openai-api-claude');
  await assert.rejects(startModelBridgeWorker({ settings: { kind: 'openai-api', apiKey: VENDOR_KEY, configDir, model: '' }, sessionId: 'sess-c' }), /openai-api-spend-cap-check-unavailable/);
  const adapter = createEchoBridgeAdapter({ id: 'echo', reply: 'hello' });
  adapter.catalog = { defaultModel: 'vendor-default' };
  let answer = { kind: 'openai-api', capUsd: 10, spentUsd: 4, month: '2026-12', reached: false };
  const asked = [];
  const api = async (method, route) => {
    asked.push(`${method} ${route}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const describe = createBridgeFailureDescriber({ codePrefix: 'openai-api', label: 'OpenAI API', settingsPath: 'Settings → Providers → OpenAI API' });
  const { bridge } = await startModelBridgeWorker({ settings: { kind: 'openai-api', apiKey: VENDOR_KEY, configDir, model: '' }, sessionId: 'sess-c', adapter, api });
  const send = async () => {
    const res = await fetch(`${bridge.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}`, 'x-claude-code-session-id': 'sess-c', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'vendor-default', max_tokens: 10, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { status: res.status, text: await res.text() };
  };
  try {
    assert.equal((await send()).status, 200);
    assert.deepEqual(asked, ['GET /api/turn-token-usage/spend-cap?kind=openai-api']);
    assert.equal(adapter.requests().length, 1);
    // At the cap: a 402 the CLI does not retry; the vendor gets nothing.
    answer = { kind: 'openai-api', capUsd: 10, spentUsd: 10, month: '2026-12', reached: true };
    const refused = await send();
    assert.equal(refused.status, 402);
    assert.match(refused.text, /OAR spend cap: The relay's monthly OpenAI spend cap is reached\. \(\$10\.00 of \$10\.00 this month\)/);
    assert.equal(adapter.requests().length, 1);
    const failure = describe(`API Error: 402 ${refused.text}`, { status: 402 });
    assert.equal(failure.code, 'openai-api-spend-cap');
    assert.match(failure.guidance, /Raise the monthly cap in Settings → Providers → OpenAI API/);
    // A check that fails: a 503, refused as well.
    answer = new Error('relay down');
    const failed = await send();
    assert.equal(failed.status, 503);
    assert.equal(adapter.requests().length, 1);
    const unchecked = describe(`API Error: 503 ${failed.text}`, { status: 503 });
    assert.equal(unchecked.code, 'openai-api-spend-cap');
    assert.match(unchecked.guidance, /again in a moment/);
  } finally {
    await bridge.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker start: Gemini\'s bridge has no relay cap and needs no relay client', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-bridge-worker-'));
  const adapter = createEchoBridgeAdapter({ id: 'echo' });
  adapter.catalog = { defaultModel: 'g-default' };
  const { bridge } = await startModelBridgeWorker({ settings: { kind: 'gemini', apiKey: VENDOR_KEY, configDir: path.join(root, 'gemini-claude'), model: '' }, sessionId: 'sess-g', adapter });
  await bridge.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('sidecar: bounded, reloaded from its file, removed on archive and delete', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-bridge-sidecar-'));
  try {
    const configDir = modelBridgeClaudeConfigDir(root, 'openai-api');
    assert.equal(configDir, path.join(root, 'openai-api-claude'));
    const file = modelBridgeSidecarPath(configDir, 'conv-1');
    const sidecar = createSignatureSidecar({ file, maxEntries: 3 });
    for (let i = 0; i < 5; i += 1) sidecar.put(`toolu_${i}`, `sig-${i}`);
    assert.equal(sidecar.size(), 3);
    assert.equal(sidecar.get('toolu_0'), null);
    const reloaded = createSignatureSidecar({ file, maxEntries: 3 });
    assert.equal(reloaded.get('toolu_4'), 'sig-4');
    assert.equal(reloaded.size(), 3);
    if (POSIX_MODES) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(modelBridgeSidecarPath(configDir, '../escape'), '');
    assert.equal(removeModelBridgeSidecar(configDir, 'conv-1'), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(removeModelBridgeSidecar(configDir, 'conv-1'), false);
    assert.throws(() => modelBridgeClaudeConfigDir(root, 'claude'), /not a bridge kind/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
