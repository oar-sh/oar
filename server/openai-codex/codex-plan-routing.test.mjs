// Codex on the ChatGPT plan (codex-plan, plan §2.7): it binds as itself, its
// launch carries no key, no tap token and plan mode, its worker never starts
// the tap, its config has no `oar` provider, its tokens are booked from the
// threads' running totals, and its provider part (readiness, models, switch,
// sign-out) as the routes read it. No binary, no network, no real account:
// every key and id here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CODEX_PLAN_SETTINGS, CODEX_PLAN_WORKER_KIND, OPENAI_CODEX_WORKER_ENV, isCodexWorkerKind } from '../../shared/openai-codex.mjs';
import { resolveBindingProviderType } from '../../shared/provider-routing.mjs';
import { TURN_TOKEN_PROVIDERS, normalizeTurnTokenEntries } from '../../shared/turn-token-usage.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import { AGENT_TOKEN_ENV, mintAgentTokenWithKey } from '../../shared/relay-credentials.mjs';
import { CODEX_AUTH_FILE, CODEX_PLAN_CODES } from './codex-account.mjs';
import { buildCodexConfig, codexConfigToml, codexThreadConfig } from './codex-config.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';
import { codexPlanHome, ensureCodexPlanHome } from './codex-paths.mjs';
import {
  CODEX_PLAN_DISABLED_MESSAGE, OPENAI_CODEX_WORKER_AGENT_SDKS, OPENAI_CODEX_WORKER_DESCRIPTORS,
  applyCodexPlanLaunch, applyCodexPlanProviderEnvironment, codexPlanSignedInOnDisk,
} from './codex-worker-launch.mjs';
import { CODEX_PLAN_DISABLED_CODE, createCodexPlanProvider, createOpenAICodexProvider } from './codex-provider.mjs';
import { describeOpenAICodexState } from './codex-settings-state.mjs';
import { createSessionWorkerLaunchEnv } from '../services/session-worker-launch-env.mjs';
import { agentSdksForWorkerKind, resolveWorkerKind, workerSecretEnvVarsFor } from '../services/session-worker-launch-service.mjs';
import { createModelBridgeProviders } from '../services/model-bridge-provider.mjs';
import { buildModelCatalogWithModelBridgeProviders } from '../services/model-bridge-model-catalog.mjs';
import { CODEX_PLAN_COST_SOURCE, createCodexPlanUsageLedger } from '../openai-codex-worker/codex-usage.mjs';
import { buildCodexThreadConfig, createCodexWorkerSummaryGate, startCodexWorkerTap, takeCodexWorkerEnv } from '../openai-codex-worker/codex-session-worker.mjs';
import { CODEX_PLAN_SETTINGS_ROUTE, registerOpenAICodexSettingsRoutes } from '../routes/openai-codex-settings-routes.mjs';
import { PERSON_ONLY_ROUTES, routePolicyFor } from '../../shared/relay-route-policy.mjs';

const FAKE_KEY = 'made-up-placeholder-not-a-key';
const KEY = crypto.randomBytes(32);
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-plan-'));

function signIn(dataDir) {
  const home = ensureCodexPlanHome(dataDir);
  fs.writeFileSync(path.join(home, CODEX_AUTH_FILE), '{"fake":true}\n', { mode: 0o600 });
  return home;
}

// -------------------------------------------------------------- binding --

test('codex-plan binds as itself, never as openai-codex or openai', () => {
  assert.equal(resolveBindingProviderType('codex-plan'), 'codex-plan');
  assert.equal(resolveBindingProviderType('codex-plan', { openAIEnabled: true }), 'codex-plan');
  assert.equal(resolveBindingProviderType('openai-codex'), 'openai-codex');
  assert.ok(isCodexWorkerKind('codex-plan') && isCodexWorkerKind('openai-codex') && !isCodexWorkerKind('openai'));
  assert.ok(TURN_TOKEN_PROVIDERS.includes('codex-plan'));
  assert.ok(!MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].alsoRuns.includes('codex-plan'), 'the OpenAI key never runs codex-plan');
});

// --------------------------------------------------------------- launch --

/** The plan launch's env is keyless: the check a mutant must fail. */
function assertPlanLaunchKeyless(env, dataDir) {
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, CODEX_PLAN_WORKER_KIND);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.mode], 'plan');
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.apiKey], undefined, 'no MODEL_BRIDGE_API_KEY');
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.baseUrl], undefined, 'no base URL');
  assert.equal(Object.values(env).includes(FAKE_KEY), false, 'no key under any name');
  assert.equal(Object.keys(env).some((key) => /TAP_TOKEN/i.test(key)), false, 'no tap token');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.CODEX_HOME, undefined, 'the worker makes CODEX_HOME itself: the plan home');
  assert.equal(env.COPILOT_WEB_RELAY_DATA_DIR, path.resolve(dataDir));
  assert.equal(workerSecretEnvVarsFor(env).includes(OPENAI_CODEX_WORKER_ENV.apiKey), false, 'the secret file holds no key for this kind');
}

function makeLaunch({ provider = 'codex-plan', dataDir, appSettings = {}, base = {} } = {}) {
  const row = { conversation_id: 'conv-1', provider_type: provider, provider_model: 'fake-plan-model' };
  const stmts = {
    getRuntimeSessionBySdkSessionId: { get: (id) => (id === 'sdk-1' ? row : undefined) },
    getRuntimeSessionByConversation: { get: (id) => (id === 'conv-1' ? row : undefined) },
    getConvAnyStatus: { get: () => undefined },
  };
  return createSessionWorkerLaunchEnv({
    stmts,
    config: {},
    sessionWorkerLaunchEnv: { PATH: '/usr/bin', ...base },
    dataDir,
    getCursorProviderSettings: () => ({}),
    getDeepSeekProviderSettings: () => ({}),
    getClaudeApiProviderSettings: () => ({}),
    readGrokApiKey: () => '',
    getOpenAIProviderSettings: () => ({}),
    agentTokenForConversation: (id) => mintAgentTokenWithKey(KEY, { kind: 's', subject: id }),
    readToolsPolicy: () => '',
    mintStepToken: () => '',
    readAppSettingValue: (key) => appSettings[key] ?? null,
  });
}

test('the plan launch: its own kind, plan mode, the data dir, no key, no tap token, no secret; signed out or off: refused', () => {
  const dataDir = tempDir();
  const keys = MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].settings;
  // The OpenAI key is saved and the host has one: neither reaches the plan launch.
  const appSettings = { [keys.apiKey]: FAKE_KEY, [keys.enabled]: 'true' };
  const base = { OPENAI_API_KEY: FAKE_KEY, [OPENAI_CODEX_WORKER_ENV.apiKey]: FAKE_KEY, CODEX_HOME: '/home/dev/.codex', OPENAI_BASE_URL: 'https://example.com' };
  assert.throws(() => makeLaunch({ dataDir, appSettings, base }).buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'),
    (error) => error.message.startsWith(`${CODEX_PLAN_CODES.signedOut}:`) && !error.message.includes(FAKE_KEY));
  signIn(dataDir);
  const env = makeLaunch({ dataDir, appSettings, base }).buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assertPlanLaunchKeyless(env, dataDir);
  assert.equal(env[OPENAI_CODEX_WORKER_ENV.model], 'fake-plan-model');
  assert.ok(env[AGENT_TOKEN_ENV].startsWith('oara1_s.'));
  assert.equal(resolveWorkerKind(env), CODEX_PLAN_WORKER_KIND, 'a node worker kind of its own');
  // Mutant: a plan launch that passes the key fails the check.
  assert.throws(() => assertPlanLaunchKeyless({ ...env, [OPENAI_CODEX_WORKER_ENV.apiKey]: FAKE_KEY }, dataDir), /MODEL_BRIDGE_API_KEY/);
  // Switched off: its own refusal.
  const off = makeLaunch({ dataDir, appSettings: { ...appSettings, [CODEX_PLAN_SETTINGS.enabled]: 'false' } });
  assert.throws(() => off.buildSessionWorkerLaunchEnvWithAgentToken('sdk-1'), (error) => error.message === CODEX_PLAN_DISABLED_MESSAGE);
  // The same worker script, the Codex SDK, and a stale plan kind cleared from another launch.
  assert.equal(OPENAI_CODEX_WORKER_DESCRIPTORS['codex-plan'].resolveScriptPath, OPENAI_CODEX_WORKER_DESCRIPTORS['openai-codex'].resolveScriptPath);
  assert.equal(OPENAI_CODEX_WORKER_AGENT_SDKS['codex-plan'], 'codex');
  assert.deepEqual(agentSdksForWorkerKind('codex-plan'), ['codex']);
  const cleared = applyCodexPlanProviderEnvironment({ COPILOT_WEB_RELAY_WORKER_KIND: 'codex-plan', [OPENAI_CODEX_WORKER_ENV.mode]: 'plan' });
  assert.equal(cleared.COPILOT_WEB_RELAY_WORKER_KIND, undefined);
  assert.equal(cleared[OPENAI_CODEX_WORKER_ENV.mode], undefined);
  const claudeEnv = makeLaunch({ provider: 'claude', dataDir, base: { COPILOT_WEB_RELAY_WORKER_KIND: 'codex-plan', [OPENAI_CODEX_WORKER_ENV.mode]: 'plan' } }).buildSessionWorkerLaunchEnvWithAgentToken('sdk-1');
  assert.equal(claudeEnv.COPILOT_WEB_RELAY_WORKER_KIND, 'claude');
  assert.equal(claudeEnv[OPENAI_CODEX_WORKER_ENV.mode], undefined);
  // The sign-in check never reads the file, it only sees it is there.
  assert.equal(codexPlanSignedInOnDisk(dataDir), true);
  assert.equal(codexPlanSignedInOnDisk(''), false);
  assert.throws(() => applyCodexPlanLaunch({}, { dataDir, signedIn: () => false }), /codex-plan\.signed_out/);
});

// --------------------------------------------------------------- worker --

test('the worker in plan mode: no key taken, the tap never started, a memory-only summary gate, no token in the thread config', async () => {
  const env = { [OPENAI_CODEX_WORKER_ENV.mode]: 'plan', [OPENAI_CODEX_WORKER_ENV.apiKey]: FAKE_KEY, [OPENAI_CODEX_WORKER_ENV.baseUrl]: 'https://example.com', COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/data', OPENAI_LOG: 'x' };
  const settings = takeCodexWorkerEnv(env);
  assert.equal(settings.plan, true);
  assert.equal(settings.apiKey, '', 'plan mode takes no key');
  assert.equal(settings.baseUrl, '');
  assert.equal(Object.keys(env).some((key) => key.startsWith('OPENAI_')), false, 'the environment is cleared all the same');

  let started = 0;
  const startTap = async () => { started += 1; return { token: 't'.repeat(32), port: 4100 }; };
  assert.equal(await startCodexWorkerTap({ ...settings, apiKey: FAKE_KEY }, {}, { startTap }), null, 'plan mode never starts the tap, even holding a key');
  assert.equal(started, 0);
  assert.ok(await startCodexWorkerTap({ plan: false, apiKey: FAKE_KEY }, {}, { startTap }), 'key mode starts it');
  assert.equal(started, 1);
  // Mutant: a start that ignores plan mode would have called it.
  const mutantStart = async (s, hooks, deps) => (s.apiKey ? deps.startTap({ apiKey: s.apiKey }) : null);
  await mutantStart({ ...settings, apiKey: FAKE_KEY }, {}, { startTap });
  assert.equal(started, 2, 'the mutant starts the tap: the guard above is what keeps plan mode off it');

  const gates = [];
  createCodexWorkerSummaryGate(settings, { createGate: (options) => { gates.push(options); return {}; } });
  assert.deepEqual(Object.keys(gates[0]).sort(), ['dbg'], 'plan mode: no fingerprint, no file (memory only)');
  createCodexWorkerSummaryGate({ plan: false, apiKey: FAKE_KEY, dataDir: '/home/dev/data' }, { createGate: (options) => { gates.push(options); return {}; } });
  assert.ok(gates[1].fingerprint && gates[1].file, 'key mode keeps the per-key file');

  const config = buildCodexThreadConfig({ tapToken: '', tools: { 'builtin.subagents': false }, mode: 'plan' });
  assert.equal(config.web_search, 'live');
  assert.equal(config['agents.enabled'], false);
  assert.equal(Object.keys(config).some((key) => /token/i.test(key)), false);
  assert.equal(codexThreadConfig({ mode: 'plan', extra: { model_providers: undefined } }).model_providers, undefined);
  assert.throws(() => buildCodexThreadConfig({ tapToken: '' }), /tap token/, 'key mode still needs its token');
});

test('the plan config: no model_providers.oar, no tap port, the file store', () => {
  const plan = buildCodexConfig({ mode: 'plan' });
  assert.equal(plan.model_providers, undefined);
  assert.equal(plan.model_provider, undefined);
  assert.equal(plan.cli_auth_credentials_store, 'file');
  assert.doesNotMatch(codexConfigToml({ mode: 'plan' }), /model_providers\.oar|127\.0\.0\.1/);
});

// --------------------------------------------------------------- tokens --

test('plan tokens: per thread, the total minus the total at the last booking; sub-agents count; cost null, source subscription', () => {
  const ledger = createCodexPlanUsageLedger({ getFallbackModel: () => 'fake-plan-model' });
  const total = (input, cached, output, reasoning = 0) => ({ total: { inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning, totalTokens: input + output }, last: {} });
  ledger.observe({ threadId: 'main', turnId: 't1', tokenUsage: total(100, 40, 10, 4) });
  ledger.observe({ threadId: 'main', turnId: 't1', tokenUsage: total(300, 100, 30, 8) });
  ledger.observe({ threadId: 'sub-1', turnId: 't1', tokenUsage: total(50, 0, 5) });
  const first = ledger.take({ model: 'Fake-Plan-Model' });
  assert.deepEqual(first, [{ model: 'fake-plan-model', inputTokens: 250, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 35, reasoningTokens: 8, costUsd: null, costSource: CODEX_PLAN_COST_SOURCE }]);
  assert.equal(CODEX_PLAN_COST_SOURCE, 'subscription');
  // Nothing new: nothing booked twice.
  assert.deepEqual(ledger.take({ model: 'fake-plan-model' }), []);
  ledger.observe({ threadId: 'main', turnId: 't2', tokenUsage: total(400, 150, 40, 8) });
  const second = ledger.take({});
  assert.equal(second[0].model, 'fake-plan-model', 'the fallback model');
  assert.equal(second[0].inputTokens, 50);
  assert.equal(second[0].cacheReadTokens, 50);
  assert.equal(second[0].outputTokens, 10);
  // A thread whose totals went down (a restarted thread) books nothing.
  ledger.observe({ threadId: 'sub-1', turnId: 't3', tokenUsage: total(10, 0, 1) });
  assert.deepEqual(ledger.take({}), []);
  // The booking accepts the source and keeps the null cost as "no price", not unknown.
  const [entry] = normalizeTurnTokenEntries(first);
  assert.equal(entry.costSource, 'subscription');
  assert.equal(entry.costUsd, null);
  assert.equal(entry.costUnknown, false);
});

// ------------------------------------------------------------- provider --

function fakeAccount({ signedIn = true, models = null } = {}) {
  const state = { signedIn, listCalls: 0 };
  return {
    state,
    signedInOnDisk: () => state.signedIn,
    async listModels() {
      state.listCalls += 1;
      return models ? { ok: true, models } : { ok: false, code: 'codex-plan.host_failed', message: 'no host' };
    },
    async stop() { state.stopped = true; },
  };
}

const PLAN_MODELS = [
  { id: 'fake-plan-model', label: 'Fake Plan', efforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: true },
  { id: 'fake-plan-mini', label: 'Fake Mini', efforts: ['low'], defaultEffort: 'low', isDefault: false },
];
const installed = { findSdkDir: () => '/home/dev/store', resolveBinary: () => ({ ok: true }) };

test('the plan provider: readiness in send order, models from the account, Select Models, the switch', async () => {
  const settings = {};
  const writeAppSetting = (key, value) => { settings[key] = value; };
  const account = fakeAccount({ signedIn: false, models: PLAN_MODELS });
  const plan = createCodexPlanProvider({ readSetting: (key) => settings[key] ?? '', writeAppSetting, getAccount: () => account, stateOptions: installed });
  assert.equal(plan.state().code, CODEX_PLAN_CODES.signedOut);
  assert.equal(plan.bootstrapSettings().enabled, false);
  assert.match(plan.bootstrapSettings().refusal, /Sign in to Codex/);
  assert.equal(plan.isEnabled(), false);
  account.state.signedIn = true;
  // On by default once signed in.
  assert.equal(plan.state().ready, true);
  assert.equal(plan.isEnabled(), true);
  await plan.refreshModels();
  assert.equal(account.state.listCalls >= 1, true);
  assert.deepEqual(plan.state().availableModels, ['fake-plan-model', 'fake-plan-mini']);
  assert.deepEqual(plan.effortsForModel('fake-plan-mini'), ['low']);
  assert.equal(plan.defaultEffort('fake-plan-model'), 'medium');
  // Select Models: only offered ids are kept; [] = every model.
  assert.deepEqual(plan.setEnabledModels(['fake-plan-mini', 'not-offered']), ['fake-plan-mini']);
  assert.equal(settings[CODEX_PLAN_SETTINGS.enabledModels], '["fake-plan-mini"]');
  assert.deepEqual(plan.state().models, ['fake-plan-mini']);
  plan.setEnabledModels([]);
  assert.deepEqual(plan.state().models, ['fake-plan-model', 'fake-plan-mini']);
  // Off: its own code; the install is checked last.
  plan.setEnabled(false);
  assert.equal(settings[CODEX_PLAN_SETTINGS.enabled], 'false');
  assert.equal(plan.state().code, CODEX_PLAN_DISABLED_CODE);
  assert.match(plan.bootstrapSettings().refusal, /switched off/);
  plan.setEnabled(true);
  const missing = createCodexPlanProvider({ readSetting: (key) => settings[key] ?? '', getAccount: () => account, stateOptions: { findSdkDir: () => null, resolveBinary: () => ({ ok: false, code: 'openai-codex.sdk_missing' }) } });
  assert.equal(missing.state().code, 'openai-codex.sdk_missing');
  assert.equal(missing.bootstrapSettings().enabled, true, 'not installed: the launch says so, as for openai-codex');
});

test('not installed: the Codex tab\'s reason points to its own install row, OpenAI API keeps its own', () => {
  const account = fakeAccount({ models: PLAN_MODELS });
  const none = { findSdkDir: () => null };
  const plan = createCodexPlanProvider({ readSetting: () => '', getAccount: () => account, stateOptions: none });
  const { install } = plan.state();
  assert.deepEqual([install.installed, install.verified, install.code], [false, false, 'openai-codex.sdk_missing']);
  assert.equal(install.message, 'Codex is not installed; install it in Settings → Providers → Codex');
  // A reason that names no tab passes as it is.
  const gone = createCodexPlanProvider({ readSetting: () => '', getAccount: () => account, stateOptions: { findSdkDir: () => null, resolveBinary: () => ({ ok: false, code: 'openai-codex.sdk_missing', message: 'Codex is gone (the install was moved or removed)' }) } });
  assert.equal(gone.state().install.message, 'Codex is gone (the install was moved or removed)');
  assert.equal(describeOpenAICodexState({ readSetting: () => '', ...none }).install.message, tEn('errors.openaiCodexNotInstalled'));
  // The status code names the OpenAI API tab's sentence, so the Codex tab's own words go without it.
  assert.equal(describeOpenAICodexState({ readSetting: () => '', ...none }).install.reasonCode, 'OPENAI_CODEX_NOT_INSTALLED');
  assert.equal(Object.hasOwn(install, 'reasonCode'), false);
});

test('the catalog: codex-plan rows with the account\'s efforts, only while it is on', async () => {
  const account = fakeAccount({ models: PLAN_MODELS });
  const plan = createCodexPlanProvider({ readSetting: () => '', getAccount: () => account, stateOptions: installed });
  await plan.refreshModels();
  const state = buildModelCatalogWithModelBridgeProviders({ models: [] }, () => null, { codexPlan: plan });
  assert.deepEqual(state.providersByModel['fake-plan-model'], ['codex-plan']);
  assert.deepEqual(state.reasoningByProvider['codex-plan']['fake-plan-mini'], ['low']);
  account.state.signedIn = false;
  const off = buildModelCatalogWithModelBridgeProviders({ models: [] }, () => null, { codexPlan: plan });
  assert.deepEqual(off.models, []);
});

test('the switch going on installs Codex (withSwitchInstall); a key save installs nothing for codex-plan', () => {
  const settings = { [CODEX_PLAN_SETTINGS.enabled]: 'false' };
  const installs = [];
  const bridges = createModelBridgeProviders({
    readAppSettingValue: (key) => settings[key] ?? '',
    stmts: { upsertAppSetting: { run: (key, value) => { settings[key] = value; } }, deleteAppSetting: { run: (key) => { delete settings[key]; } } },
    workerPostRedaction: null,
    installAgentSdk: (sdk, reason) => installs.push([sdk, reason]),
  });
  const account = fakeAccount({ models: PLAN_MODELS });
  const provider = createOpenAICodexProvider({
    readAppSettingValue: (key) => settings[key] ?? '',
    writeAppSetting: (key, value) => { settings[key] = value; },
    codexAccount: account,
    withSwitchInstall: bridges.withSwitchInstall,
    stateOptions: installed,
  });
  provider.plan.setEnabled(false);
  assert.deepEqual(installs, []);
  provider.plan.setEnabled(true);
  assert.deepEqual(installs, [['codex', 'Codex switched on']]);
  provider.plan.setEnabled(true);
  assert.equal(installs.length, 1, 'already on: nothing again');
});

// --------------------------------------------------------------- routes --

function fakeApp() {
  const routes = new Map();
  const add = (method) => (route, _auth, handler) => routes.set(`${method} ${route}`, handler);
  return { routes, get: add('GET'), post: add('POST') };
}

async function call(handler, body) {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.json = (value) => { res.body = value; return res; };
  await handler({ body }, res);
  return res;
}

test('the routes: state, switch and models; the sign-in ending stops the plan chats; the write is the person\'s only', async () => {
  const settings = {};
  const stopped = [];
  const emitted = [];
  const account = fakeAccount({ models: PLAN_MODELS });
  let notify = null;
  const plan = createCodexPlanProvider({ readSetting: (key) => settings[key] ?? '', writeAppSetting: (key, value) => { settings[key] = value; }, getAccount: () => account, stateOptions: installed });
  const app = fakeApp();
  registerOpenAICodexSettingsRoutes(app, {
    auth: () => {},
    io: { emit: (event, payload) => emitted.push([event, payload]) },
    openAICodexProvider: { state: () => ({}), setBridgeChats: () => {}, account: () => account, plan, onAccountEvent: (listener) => { notify = listener; return () => {}; } },
    stopWorkers: async (kind) => { stopped.push(kind); },
  });
  const get = app.routes.get(`GET ${CODEX_PLAN_SETTINGS_ROUTE}`);
  const post = app.routes.get(`POST ${CODEX_PLAN_SETTINGS_ROUTE}`);
  assert.equal((await call(get)).body.ready, true);
  assert.equal((await call(post, { enabled: 'yes' })).statusCode, 400);
  assert.equal((await call(post, {})).statusCode, 400);
  const off = await call(post, { enabled: false });
  assert.equal(off.body.ok, true);
  assert.equal(off.body.code, CODEX_PLAN_DISABLED_CODE);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stopped, ['codex-plan'], 'switched off: its running chats stop');
  assert.deepEqual(emitted.at(-1), ['codex_plan_settings_updated', { enabled: false, ready: false }]);
  // The account's sign-in ended: the hook stops the plan chats again.
  assert.equal(typeof notify, 'function');
  notify({ type: 'changed' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stopped, ['codex-plan'], 'another account change stops nothing');
  notify({ type: 'signed_out', reason: 'sign_out' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stopped, ['codex-plan', 'codex-plan']);
  // The route policy: a read for agents as openai-codex's; the write the person's.
  assert.ok(PERSON_ONLY_ROUTES.includes(`POST ${CODEX_PLAN_SETTINGS_ROUTE}`));
  assert.deepEqual(routePolicyFor('GET', CODEX_PLAN_SETTINGS_ROUTE), routePolicyFor('GET', '/api/settings/openai-codex'));
  assert.deepEqual(routePolicyFor('POST', CODEX_PLAN_SETTINGS_ROUTE), routePolicyFor('POST', '/api/settings/openai-codex'));
});

test('the provider: a sign-out reaches onAccountEvent listeners; dispose stops the account host', async () => {
  const dataDir = tempDir();
  const provider = createOpenAICodexProvider({ readAppSettingValue: () => '', dataDir });
  try {
    const heard = [];
    const off = provider.onAccountEvent((event) => heard.push(event));
    assert.equal(typeof off, 'function');
    // Signed out on disk: nothing to tell yet, and the plan is not ready.
    assert.equal(provider.plan.state().signedIn, false);
    assert.equal(fs.existsSync(path.join(codexPlanHome(dataDir), CODEX_AUTH_FILE)), false);
    const result = await provider.account().signOut();
    assert.equal(result.ok, true);
    assert.deepEqual(heard.filter((event) => event.type === 'signed_out').map((event) => event.reason), ['sign_out']);
    off();
  } finally {
    provider.dispose();
  }
});
