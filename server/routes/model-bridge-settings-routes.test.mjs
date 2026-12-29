import test from 'node:test';
import assert from 'node:assert/strict';

import { registerModelBridgeSettingsRoutes, discoverModelBridgeModels } from './model-bridge-settings-routes.mjs';
import { createModelBridgeSettingsService } from '../services/model-bridge-settings-service.mjs';
import { buildModelCatalogWithModelBridgeProviders } from '../services/model-bridge-model-catalog.mjs';
import { buildModelBridgePlanCards, formatBridgeUsd } from '../services/plan-usage-model-bridge.mjs';
import { createSessionWorkerLaunchEnv } from '../services/session-worker-launch-env.mjs';
import { supportedReasoningEffortsForProviderModel } from '../services/provider-reasoning-effort.mjs';
import { modelBridgeKeyShape } from '../../shared/model-bridge-catalogs.mjs';
import { createModelBridgeProviders } from '../services/model-bridge-provider.mjs';
import { createOpenAICodexProvider } from '../openai-codex/codex-provider.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

// Every key here is an obvious fake of the right shape.
const KEY = ['sk', 'proj-FAKEFAKEFAKEFAKE0000wxyz'].join('-');
const OTHER_KEY = ['sk', 'proj-FAKEFAKEFAKEFAKE1111abcd'].join('-');

function store(initial = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    service: createModelBridgeSettingsService({
      readSetting: (key) => rows.get(key) ?? '',
      writeSetting: (key, value) => rows.set(key, String(value)),
      deleteSetting: (key) => rows.delete(key),
    }),
  };
}

function fakeApp() {
  const routes = new Map();
  const app = {
    get: (path, _auth, handler) => routes.set(`GET ${path}`, handler),
    post: (path, _auth, handler) => routes.set(`POST ${path}`, handler),
  };
  async function call(method, path, body = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    let status = 200;
    let json = null;
    const res = {
      status(code) { status = code; return res; },
      json(value) { json = value; return res; },
      setHeader() {},
    };
    await handler({ body }, res);
    return { status, json };
  }
  return { app, call };
}

function modelsFetch(ids, { status = 200, seen = [] } = {}) {
  return async (url, init) => {
    seen.push({ url, authorization: init.headers.authorization });
    return { ok: status === 200, status, json: async () => (status === 200 ? { data: ids.map((id) => ({ id })) } : { error: { message: `bad key ${KEY}` } }) };
  };
}

function setup(initial = {}, fetchImpl = modelsFetch(['gpt-6.2-sol', 'gpt-6-luna', 'text-embedding-3-large', 'gpt-image-2'])) {
  const { rows, service } = store(initial);
  const stopped = [];
  const emitted = [];
  const { app, call } = fakeApp();
  registerModelBridgeSettingsRoutes(app, {
    auth: () => {},
    io: { emit: (name, payload) => emitted.push({ name, payload }) },
    settingsService: service,
    stopWorkers: async (kind) => { stopped.push(kind); },
    fetchImpl,
  });
  return { rows, service, call, stopped, emitted };
}

test('key shapes: OpenAI project and service keys only; other vendors\' and admin keys are foreign', () => {
  assert.equal(modelBridgeKeyShape('openai-api', KEY), 'ok');
  assert.equal(modelBridgeKeyShape('openai-api', ['sk', 'svcacct-FAKEFAKEFAKEFAKE0000'].join('-')), 'ok');
  for (const foreign of [['sk', 'ant-api03-FAKEFAKEFAKEFAKE00'].join('-'), ['sk', 'admin-FAKEFAKEFAKEFAKE0000'].join('-'), 'AIzaFAKEFAKEFAKEFAKE0000', 'xai-FAKEFAKEFAKEFAKE0000', ['ghp', 'FAKEFAKEFAKEFAKE0000'].join('_'), 'key_FAKEFAKEFAKEFAKE']) {
    assert.equal(modelBridgeKeyShape('openai-api', foreign), 'foreign', foreign);
  }
  assert.equal(modelBridgeKeyShape('openai-api', 'hello'), 'invalid');
});

test('settings: GET shows the key only as configured, no part of it, and the dated model table', async () => {
  const { call } = setup({ openai_api_key: KEY, openai_api_enabled: 'true' });
  const { status, json } = await call('GET', '/api/settings/openai-api');
  assert.equal(status, 200);
  assert.equal(json.configured, true);
  assert.equal(json.enabled, true);
  assert.equal('keyHint' in json, false);
  assert.equal(JSON.stringify(json).includes(KEY), false);
  assert.equal(JSON.stringify(json).includes(KEY.slice(-4)), false, 'not even its last four');
  assert.ok(json.modelTable.length >= 8 && json.modelTableReadAt);
  assert.equal(json.defaultModel, 'gpt-6.2-sol');
  assert.deepEqual(json.offeredModels, json.modelTable.map((row) => row.id));
});

test('settings: a key of another vendor is refused and nothing is saved', async () => {
  const { call, rows } = setup();
  const { status, json } = await call('POST', '/api/settings/openai-api', { apiKey: ['sk', 'ant-api03-FAKEFAKEFAKEFAKE00'].join('-'), enabled: true });
  assert.equal(status, 400);
  assert.equal(json.code, 'openai-api-key-shape');
  assert.equal(rows.size, 0);
});

test('settings: saving a new key stops the workers of every OpenAI provider on it (BYOK, the bridge, Codex) and discovers chat models only', async () => {
  const seen = [];
  const { call, stopped, emitted, rows } = setup({ openai_api_key: KEY }, modelsFetch(['gpt-6.2-sol', 'text-embedding-3-large', 'gpt-image-2'], { seen }));
  const { status, json } = await call('POST', '/api/settings/openai-api', { apiKey: OTHER_KEY, enabled: true });
  assert.equal(status, 200);
  assert.deepEqual(stopped.sort(), ['openai', 'openai-api', 'openai-codex']);
  assert.equal(rows.get('openai_api_key'), OTHER_KEY, 'the one OpenAI key of the relay');
  assert.deepEqual(json.models, ['gpt-6.2-sol']);
  assert.equal(seen[0].url, 'https://api.openai.com/v1/models');
  assert.equal(emitted[0].name, 'model_bridge_settings_updated');
  assert.equal(JSON.stringify(emitted).includes(OTHER_KEY), false);
  assert.equal(JSON.stringify(emitted).includes(OTHER_KEY.slice(-4)), false, 'not even its last four');
  assert.equal(emitted[0].payload.settings.configured, true);
  assert.equal('keyHint' in emitted[0].payload.settings, false);
});

test('settings: removing switches the provider off and keeps the shared key', async () => {
  const { call, rows, stopped } = setup({ openai_api_key: KEY, openai_api_enabled: 'true' });
  const { json } = await call('POST', '/api/settings/openai-api', { remove: true });
  assert.equal(json.enabled, false);
  assert.equal(rows.get('openai_api_key'), KEY);
  assert.deepEqual(stopped, []);
});

test('settings: OpenAI API chats\' switch reads its own row, else the bridge\'s; no key reads off; remove writes it off', async () => {
  const codexEnabled = async (initial) => (await setup(initial).call('GET', '/api/settings/openai-api')).json.codexEnabled;
  // Absent: it follows the bridge's switch, so a relay that ran Codex before keeps it on.
  assert.equal(await codexEnabled({ openai_api_key: KEY, openai_api_enabled: 'true' }), true);
  assert.equal(await codexEnabled({ openai_api_key: KEY, openai_api_enabled: 'false' }), false);
  // Its own row wins both ways.
  assert.equal(await codexEnabled({ openai_api_key: KEY, openai_api_enabled: 'false', openai_codex_enabled: 'true' }), true);
  assert.equal(await codexEnabled({ openai_api_key: KEY, openai_api_enabled: 'true', openai_codex_enabled: 'false' }), false);
  // Without the key it is off whatever is stored.
  assert.equal(await codexEnabled({ openai_api_enabled: 'true', openai_codex_enabled: 'true' }), false);
  // Gemini has no such switch.
  assert.equal('codexEnabled' in (await setup({}).call('GET', '/api/settings/gemini')).json, false);
  const { call, rows } = setup({ openai_api_key: KEY, openai_api_enabled: 'true', openai_codex_enabled: 'true' });
  const { json } = await call('POST', '/api/settings/openai-api', { remove: true });
  assert.equal(json.codexEnabled, false);
  assert.equal(rows.get('openai_codex_enabled'), 'false');
});

test('settings: levers are validated and merged; null resets them', async () => {
  const { call, rows } = setup({ openai_api_key: KEY });
  assert.equal((await call('POST', '/api/settings/openai-api', { levers: { preview: 'no' } })).status, 400);
  const saved = await call('POST', '/api/settings/openai-api', { levers: { preview: false }, discover: false });
  assert.equal(saved.json.levers.preview, false);
  assert.equal(saved.json.levers.autoCompactWindow, 250000);
  await call('POST', '/api/settings/openai-api', { levers: null, discover: false });
  assert.equal(rows.has('openai_api_levers'), false);
});

test('settings: the monthly spend cap is saved in cents, cleared by empty, 0 or null, kept on remove; Gemini has none', async () => {
  const { call, rows, stopped, service } = setup({ openai_api_key: KEY, openai_api_enabled: 'true' });
  for (const bad of [-1, 1_000_001, 'lots', true, [5], { usd: 5 }]) {
    assert.equal((await call('POST', '/api/settings/openai-api', { monthlyCapUsd: bad, discover: false })).status, 400, JSON.stringify(bad));
  }
  assert.equal(rows.has('openai_api_monthly_cap_usd'), false);
  const saved = await call('POST', '/api/settings/openai-api', { monthlyCapUsd: '12.345', discover: false });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.monthlyCapUsd, 12.35);
  assert.equal(rows.get('openai_api_monthly_cap_usd'), '12.35');
  assert.deepEqual(stopped, [], 'a cap change stops no worker: each call checks it');
  assert.equal((await call('GET', '/api/settings/openai-api')).json.monthlyCapUsd, 12.35);
  await call('POST', '/api/settings/openai-api', { remove: true });
  assert.equal(rows.get('openai_api_monthly_cap_usd'), '12.35', 'the cap is the person\'s, not the key\'s');
  for (const clear of ['', 0, null]) {
    await call('POST', '/api/settings/openai-api', { monthlyCapUsd: 3, discover: false });
    const cleared = await call('POST', '/api/settings/openai-api', { monthlyCapUsd: clear, discover: false });
    assert.equal(cleared.json.monthlyCapUsd, null, JSON.stringify(clear));
    assert.equal(rows.has('openai_api_monthly_cap_usd'), false);
  }
  // A stored value that does not read: NaN to the cap check (it refuses), null in JSON.
  rows.set('openai_api_monthly_cap_usd', 'ten');
  assert.ok(Number.isNaN(service.getSettings('openai-api').monthlyCapUsd));
  const broken = (await call('GET', '/api/settings/openai-api')).json;
  assert.equal(JSON.parse(JSON.stringify(broken)).monthlyCapUsd, null, 'NaN goes out as null');
  assert.equal(broken.monthlyCapBroken, true, 'the page can tell a broken cap from no cap');
  assert.equal('monthlyCapUsd' in service.getSettings('gemini'), false);
  assert.equal((await call('POST', '/api/settings/gemini', { monthlyCapUsd: 5 })).status, 400);
});

test('settings test: the saved key or a given one; a refusal never carries the key', async () => {
  const { call } = setup({ openai_api_key: KEY }, modelsFetch([], { status: 401 }));
  const saved = await call('POST', '/api/settings/openai-api/test', {});
  assert.equal(saved.json.ok, false);
  assert.equal(saved.json.tested, 'saved');
  assert.equal(String(saved.json.error).includes(KEY), false);
  assert.match(saved.json.error, /\[redacted\]/);
  const foreign = await call('POST', '/api/settings/openai-api/test', { apiKey: 'AIzaFAKEFAKEFAKEFAKE0000' });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.json.code, 'openai-api-key-shape');
});

test('discovery: a timeout is answered without the key', async () => {
  // The discovery's own timer is unref'd: this one keeps the test alive.
  const keepAlive = setTimeout(() => {}, 1000);
  const hang = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(new Error(`aborted ${KEY}`)); }));
  const result = await discoverModelBridgeModels('openai-api', { apiKey: KEY, baseUrl: 'https://api.example.com/v1', fetchImpl: hang, timeoutMs: 10 });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'The provider did not answer in time');
});

test('catalog: an enabled bridge provider adds its models tagged with its id and its efforts', () => {
  const base = { models: ['gpt-6.2-sol'], providersByModel: { 'gpt-6.2-sol': ['openai-byok'] }, reasoningByModel: {} };
  const off = buildModelCatalogWithModelBridgeProviders(base, () => ({ enabled: false, models: [] }));
  assert.deepEqual(off.models, ['gpt-6.2-sol']);
  const on = buildModelCatalogWithModelBridgeProviders(base, (kind) => (kind === 'openai-api' ? { enabled: true, codexEnabled: true, models: ['gpt-6.2-sol', 'gpt-6-luna', 'text-embedding-3-large'] } : { enabled: false, models: [] }));
  assert.deepEqual(on.models, ['gpt-6.2-sol', 'gpt-6-luna']);
  // Codex runs the openai-api catalog: its rows carry its tag too.
  assert.deepEqual(on.providersByModel['gpt-6.2-sol'], ['openai-byok', 'openai-api', 'openai-codex']);
  assert.deepEqual(on.reasoningByProvider['openai-api']['gpt-6-luna'], ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(supportedReasoningEffortsForProviderModel({ providerType: 'openai-api', model: 'gpt-6-sol' }), ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('catalog: only the models Select Models has on, per tab; Codex keeps its own list', () => {
  const base = { models: [], providersByModel: {}, reasoningByModel: {} };
  const settings = {
    enabled: true,
    codexEnabled: true,
    models: ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6-sol'],
    enabledModels: ['gpt-6-luna'],
    codexEnabledModels: ['gpt-6-sol', 'gpt-6-luna'],
  };
  const on = buildModelCatalogWithModelBridgeProviders(base, (kind) => (kind === 'openai-api' ? settings : { enabled: false, models: [] }));
  assert.deepEqual(on.models.sort(), ['gpt-6-luna', 'gpt-6-sol']);
  assert.deepEqual(on.providersByModel['gpt-6-luna'], ['openai-api', 'openai-codex']);
  assert.deepEqual(on.providersByModel['gpt-6-sol'], ['openai-codex']);
  assert.equal('gpt-6.2-sol' in on.providersByModel, false);
  // A Codex-only row still has its efforts, for the composer and New Chat.
  assert.deepEqual(on.reasoningByProvider['openai-codex']['gpt-6-sol'], on.reasoningByModel['gpt-6-sol']);
  assert.ok(on.reasoningByModel['gpt-6-sol'].length > 0);
  // None of the stored ids offered any more: every offered model again.
  const stale = buildModelCatalogWithModelBridgeProviders(base, (kind) => (kind === 'openai-api' ? { ...settings, enabledModels: ['gpt-retired'], codexEnabledModels: [] } : { enabled: false, models: [] }));
  assert.deepEqual(stale.models.sort(), ['gpt-6-luna', 'gpt-6-sol', 'gpt-6.2-sol']);
});

test('catalog: Codex\'s rows follow its own switch, not the engine\'s', () => {
  const base = { models: [], providersByModel: {}, reasoningByModel: {} };
  const settings = { models: ['gpt-6.2-sol', 'gpt-6-luna'], enabledModels: [], codexEnabledModels: [] };
  const read = (over) => buildModelCatalogWithModelBridgeProviders(base, (kind) => (kind === 'openai-api' ? { ...settings, ...over } : { enabled: false, models: [] }));
  const tagged = (catalog, tag) => Object.keys(catalog.providersByModel).filter((id) => catalog.providersByModel[id].includes(tag)).sort();
  // Codex on, the engine off: a Codex chat still lists its models.
  const codexOnly = read({ enabled: false, codexEnabled: true });
  assert.deepEqual(tagged(codexOnly, 'openai-codex'), ['gpt-6-luna', 'gpt-6.2-sol']);
  assert.deepEqual(tagged(codexOnly, 'openai-api'), []);
  // The engine on, Codex off: no Codex rows.
  const engineOnly = read({ enabled: true, codexEnabled: false });
  assert.deepEqual(tagged(engineOnly, 'openai-codex'), []);
  assert.deepEqual(tagged(engineOnly, 'openai-api'), ['gpt-6-luna', 'gpt-6.2-sol']);
});

test('settings: Select Models saves enabledModels; the payload lists them as pickerModels; [] is all', async () => {
  const { call, rows, service } = setup({ openai_api_key: KEY, openai_api_enabled: 'true', openai_api_models: JSON.stringify(['gpt-6.2-sol', 'gpt-6-luna']) });
  assert.equal((await call('POST', '/api/settings/gemini', { enabledModels: 'x' })).status, 400);
  const saved = await call('POST', '/api/settings/openai-api', { enabledModels: ['gpt-6-luna'] });
  assert.equal(saved.status, 200);
  assert.equal(rows.get('openai_api_enabled_models'), JSON.stringify(['gpt-6-luna']));
  assert.deepEqual(saved.json.enabledModels, ['gpt-6-luna']);
  assert.deepEqual(saved.json.pickerModels, ['gpt-6-luna']);
  assert.deepEqual(saved.json.offeredModels, ['gpt-6.2-sol', 'gpt-6-luna']);
  await call('POST', '/api/settings/openai-api', { enabledModels: [] });
  assert.equal(rows.has('openai_api_enabled_models'), false);
  assert.deepEqual((await call('GET', '/api/settings/openai-api')).json.pickerModels, ['gpt-6.2-sol', 'gpt-6-luna']);
  // Codex's list sits beside it, read with the openai-api settings.
  service.setCodexEnabledModels(['gpt-6.2-sol']);
  assert.deepEqual(service.getSettings('openai-api').codexEnabledModels, ['gpt-6.2-sol']);
  assert.equal('codexEnabledModels' in service.getSettings('gemini'), false);
});

test('usage card: today and this month from the booking, the billing link, none while off with no turns', () => {
  const periods = {
    groups: [{ provider: 'openai-api', billing: '', periods: { today: { costUsd: 0.004 }, month: { costUsd: 1.5 }, allTime: { costUsd: 1.5 } } }],
  };
  const [card] = buildModelBridgePlanCards({ getModelBridgeSettings: () => ({ enabled: true }), readPeriods: ({ provider }) => (provider === 'openai-api' ? periods : null) });
  assert.equal(card.provider, 'openai-api');
  assert.equal(card.label, 'OpenAI API');
  const notes = Object.fromEntries(card.notes.map((note) => [note.id, note.value]));
  assert.equal(notes['openai-api-spend-today'], '$0.0040');
  assert.equal(notes['openai-api-spend-month'], '$1.50');
  assert.match(card.links[0].url, /^https:\/\/platform\.openai\.com\//);
  assert.deepEqual(buildModelBridgePlanCards({ getModelBridgeSettings: () => ({ enabled: false }), readPeriods: () => ({ groups: [] }) }), []);
  assert.equal(formatBridgeUsd(null), '—');
});

test('the key is named once in the label\'s messages: "OpenAI API key", never "OpenAI API API key"', async () => {
  const { call, service } = setup();
  assert.equal(service.update('openai-api', { enabled: true }).error, 'OpenAI API key is not configured');
  assert.equal((await call('POST', '/api/settings/openai-api', { apiKey: 'short' })).json.error, 'The OpenAI API key has an invalid format');
  assert.equal((await call('POST', '/api/settings/gemini', { apiKey: 'short' })).json.error, 'The Gemini API key has an invalid format');
  assert.equal((await call('POST', '/api/settings/openai-api/test', {})).json.error, 'No OpenAI API key is saved.');
  assert.equal((await call('POST', '/api/settings/gemini/test', {})).json.error, 'No Gemini API key is saved.');
});

function launchFor(rows) {
  const row = { conversation_id: 'conv-1', provider_type: 'openai-api', provider_model: 'gpt-6.2-sol' };
  return createSessionWorkerLaunchEnv({
    stmts: {
      getRuntimeSessionBySdkSessionId: { get: (id) => (id === 'sdk-1' ? row : undefined) },
      getRuntimeSessionByConversation: { get: () => undefined },
      getConvAnyStatus: { get: () => undefined },
    },
    config: {},
    sessionWorkerLaunchEnv: { PATH: '/usr/bin', OPENAI_API_KEY: ['sk', 'proj-HOSTHOSTHOSTHOST0000'].join('-') },
    dataDir: '/home/dev/.oar-test-data',
    readAppSettingValue: (key) => rows[key] ?? '',
    getCursorProviderSettings: () => ({}),
    getDeepSeekProviderSettings: () => ({}),
    getClaudeApiProviderSettings: () => ({}),
    readGrokApiKey: () => '',
    getOpenAIProviderSettings: () => ({}),
    readToolsPolicy: () => '',
    mintStepToken: () => '',
  });
}

test('launch: a provider switched off in Settings starts no worker (its stored switch is read)', () => {
  const launch = launchFor({ openai_api_key: KEY, openai_api_enabled: 'false' });
  assert.throws(() => launch.buildSessionWorkerLaunchEnvForSession('sdk-1'), /openai-api-disabled/);
});

test('launch: switched on, the worker gets the key, the model and the levers', () => {
  const env = launchFor({ openai_api_key: KEY, openai_api_enabled: 'true', openai_api_levers: '{"preview":false}' }).buildSessionWorkerLaunchEnvForSession('sdk-1');
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'openai-api');
  assert.equal(env.MODEL_BRIDGE_API_KEY, KEY);
  assert.equal(env.MODEL_BRIDGE_RELAY_MODEL, 'gpt-6.2-sol');
  assert.equal(JSON.parse(env.MODEL_BRIDGE_LEVERS).preview, false);
  assert.equal('OPENAI_API_KEY' in env, false, 'the host\'s OpenAI variables do not pass');
});

// The Gemini API provider on the same routes: its own key (not shared with
// another provider), Google's model list.
const GEMINI_KEY = ['AIza', 'FAKEFAKEFAKEFAKEFAKEFAKE0000wxyz123'].join('');

function googleModelsFetch(pages, { seen = [] } = {}) {
  return async (url, init) => {
    seen.push({ url, apiKey: init.headers['x-goog-api-key'], authorization: init.headers.authorization });
    const page = pages[Math.min(seen.length - 1, pages.length - 1)];
    return { ok: true, status: 200, json: async () => page };
  };
}

test('gemini: every bridge provider with a catalog row has its routes', async () => {
  const { call } = setup({ gemini_api_key: GEMINI_KEY, gemini_enabled: 'true' });
  const { status, json } = await call('GET', '/api/settings/gemini');
  assert.equal(status, 200);
  assert.equal(json.configured, true);
  assert.equal(json.enabled, true);
  assert.equal(JSON.stringify(json).includes(GEMINI_KEY), false);
  assert.equal(json.defaultModel, 'gemini-helium');
  assert.equal(json.defaultBaseUrl, 'https://generativelanguage.googleapis.com');
  assert.ok(json.modelTable.some((row) => row.id === 'gemini-3.8-flash'));
});

test('gemini: key shapes: AI Studio keys only; OpenAI, Anthropic, OAuth tokens are foreign', () => {
  assert.equal(modelBridgeKeyShape('gemini', GEMINI_KEY), 'ok');
  for (const foreign of [KEY, ['sk', 'ant-api03-FAKEFAKEFAKEFAKE00'].join('-'), 'ya29.FAKEFAKEFAKEFAKE', 'xai-FAKEFAKEFAKEFAKE0000']) {
    assert.equal(modelBridgeKeyShape('gemini', foreign), 'foreign', foreign);
  }
  assert.equal(modelBridgeKeyShape('gemini', 'AIzaShort'), 'invalid');
});

test('gemini: saving a key lists Google\'s models (paged, generateContent only), and stops only gemini workers', async () => {
  const seen = [];
  const fetchImpl = googleModelsFetch([
    { models: [{ name: 'models/gemini-helium', supportedGenerationMethods: ['generateContent', 'countTokens'] }, { name: 'models/gemini-3.1-flash-image', supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'p2' },
    { models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/text-embedding-005', supportedGenerationMethods: ['embedContent'] }] },
  ], { seen });
  const { call, rows, stopped } = setup({ gemini_api_key: ['AIza', 'OLDOLDOLDOLDOLDOLDOLDOLD0000wxyz123'].join('') }, fetchImpl);
  const { status, json } = await call('POST', '/api/settings/gemini', { apiKey: GEMINI_KEY });
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(rows.get('gemini_api_key'), GEMINI_KEY);
  assert.equal(rows.get('gemini_enabled'), 'true');
  assert.deepEqual(json.offeredModels, ['gemini-3.8-flash', 'gemini-helium']);
  assert.deepEqual(stopped, ['gemini']);
  assert.equal(seen[0].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
  assert.equal(seen[1].url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=p2');
  assert.equal(seen[0].apiKey, GEMINI_KEY);
  assert.equal(seen[0].authorization, undefined);
});

test('gemini: an OpenAI key is refused before it is saved or sent; removing the key deletes it', async () => {
  const seen = [];
  const { call, rows } = setup({}, googleModelsFetch([{ models: [] }], { seen }));
  const refused = await call('POST', '/api/settings/gemini', { apiKey: KEY });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.code, 'gemini-key-shape');
  assert.equal(refused.json.error.includes(KEY), false);
  assert.equal(rows.size, 0);
  const tested = await call('POST', '/api/settings/gemini/test', { apiKey: KEY });
  assert.equal(tested.status, 400);
  assert.equal(seen.length, 0);
  await call('POST', '/api/settings/gemini', { apiKey: GEMINI_KEY, discover: false });
  await call('POST', '/api/settings/gemini', { remove: true });
  assert.equal(rows.has('gemini_api_key'), false, 'the Gemini key is its own: removing it deletes it');
  assert.equal(rows.get('gemini_enabled'), 'false');
});

test('gemini: discovery errors never carry the key', async () => {
  const result = await discoverModelBridgeModels('gemini', {
    apiKey: GEMINI_KEY,
    baseUrl: 'https://generativelanguage.googleapis.com',
    fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: { message: `API key not valid: ${GEMINI_KEY}` } }) }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.includes(GEMINI_KEY), false);
});

// Two loopback origins: the saved base URL answers 302 to the second one,
// which records what reached it.
async function redirectPair() {
  const http = await import('node:http');
  const listen = async (handler) => {
    const server = http.createServer(handler);
    await listenOnFetchablePort(server, '127.0.0.1');
    return server;
  };
  const reached = [];
  const other = await listen((req, res) => {
    reached.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'models/gemini-helium' }] }));
  });
  const otherUrl = `http://127.0.0.1:${other.address().port}`;
  const saved = await listen((req, res) => {
    res.writeHead(302, { location: `${otherUrl}${req.url}` });
    res.end();
  });
  const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  return { reached, baseUrl: `http://127.0.0.1:${saved.address().port}`, close: () => Promise.all([close(saved), close(other)]) };
}

test('gemini: discovery follows no redirect; the other origin never sees the key', async (t) => {
  const pair = await redirectPair();
  t.after(() => pair.close());
  const result = await discoverModelBridgeModels('gemini', { apiKey: GEMINI_KEY, baseUrl: pair.baseUrl });
  assert.equal(result.ok, false);
  assert.equal(result.status, 302);
  assert.match(result.error, /answered with a redirect \(HTTP 302\); the relay does not follow it with the API key/);
  assert.equal(result.error.includes(GEMINI_KEY), false);
  assert.equal(/x-goog-api-key|accept|127\.0\.0\.1/i.test(result.error), false, 'no request header or address is echoed');
  assert.deepEqual(pair.reached, []);
});

test('gemini: the key test and the save against a redirecting base URL send the key nowhere else and say why', async (t) => {
  const pair = await redirectPair();
  t.after(() => pair.close());
  const { call } = setup({ gemini_api_key: GEMINI_KEY, gemini_enabled: 'true', gemini_base_url: pair.baseUrl }, fetch);
  const tested = await call('POST', '/api/settings/gemini/test', {});
  assert.equal(tested.json.ok, false);
  assert.match(tested.json.error, /redirect \(HTTP 302\)/);
  const saved = await call('POST', '/api/settings/gemini', { apiKey: GEMINI_KEY });
  assert.match(saved.json.warning || '', /redirect \(HTTP 302\)/);
  for (const text of [JSON.stringify(tested.json), JSON.stringify(saved.json)]) {
    assert.equal(text.includes(GEMINI_KEY), false);
    assert.equal(/x-goog-api-key/i.test(text), false);
  }
  assert.deepEqual(pair.reached, [], 'nothing reached the second origin');
});

test('bridge providers: an SDK installs when a switch that needs it goes on, never on a key save alone', () => {
  const rows = new Map();
  const installs = [];
  const providers = createModelBridgeProviders({
    readAppSettingValue: (key) => rows.get(key) ?? '',
    stmts: { upsertAppSetting: { run: (key, value) => rows.set(key, String(value)) }, deleteAppSetting: { run: (key) => rows.delete(key) } },
    workerPostRedaction: null,
    installAgentSdk: (sdk) => installs.push(sdk),
  });
  const service = providers.settingsServiceForRoutes;
  const codex = providers.withSwitchInstall(createOpenAICodexProvider({
    readAppSettingValue: (key) => rows.get(key) ?? '',
    writeAppSetting: (key, value) => rows.set(key, String(value)),
    getModelBridgeSettings: providers.getModelBridgeSettings,
  }), 'OpenAI API switched on');

  assert.equal(service.update('openai-api', { apiKey: KEY }).ok, true);
  assert.deepEqual(installs, [], 'a key save alone downloads nothing');
  assert.deepEqual(providers.switchedOnWorkerKinds(), []);

  // The Codex engine's switch: Codex only, and it is in use; the bridge is not.
  codex.setEnabled(true);
  assert.deepEqual(installs, ['codex']);
  assert.deepEqual(providers.switchedOnWorkerKinds(), ['openai-codex']);
  // A key save while it is on installs nothing again.
  assert.equal(service.update('openai-api', { apiKey: OTHER_KEY }).ok, true);
  assert.deepEqual(installs, ['codex']);

  // The Claude Code engine's switch adds its SDKs, not Codex's again.
  assert.equal(service.update('openai-api', { enabled: true }).ok, true);
  assert.deepEqual(installs, ['codex', 'claude', 'openai']);
  assert.deepEqual(providers.switchedOnWorkerKinds(), ['openai-api', 'openai-codex']);

  codex.setEnabled(false);
  assert.deepEqual(providers.switchedOnWorkerKinds(), ['openai-api']);
  assert.deepEqual(installs, ['codex', 'claude', 'openai'], 'switching off installs nothing');
  // A refused switch installs nothing.
  assert.equal(service.update('openai-api', { remove: true }).ok, true);
  assert.throws(() => codex.setEnabled(true), /API key/);
  assert.deepEqual(providers.switchedOnWorkerKinds(), []);
  assert.deepEqual(installs, ['codex', 'claude', 'openai']);
});
