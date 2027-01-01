import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { escapeRe, tEn } from './i18n-test-helper.mjs';

// Settings → Providers → OpenAI API, the native section: it renders into markup
// that lives in index.html, so this runs against the real file. JSDOM does
// not run inline handlers: the functions bootstrap.js exposes are called.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const nativeSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => {
  const timer = nativeSetTimeout(...args);
  timer?.unref?.();
  return timer;
};

// Obviously fake, in the shape the relay takes.
const TEST_KEY = ['sk', 'proj-FAKEFAKEFAKEFAKE0000'].join('-');

const LEVERS = Object.freeze({ subagentModel: 'helper', explorePlanAgents: false, simpleSystemPrompt: false, autoCompactWindow: 250000, relayTool: true, preview: true });

// What GET /api/settings/openai-api answers (model-bridge-settings-routes.mjs).
const SETTINGS = Object.freeze({
  providerType: 'openai-api',
  configured: true,
  enabled: false,
  models: [],
  baseUrl: 'https://api.openai.com/v1',
  levers: LEVERS,
  label: 'OpenAI API',
  defaultBaseUrl: 'https://api.openai.com/v1',
  offeredModels: ['gpt-6.2-sol', 'gpt-6-luna'],
  modelTable: [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', contextWindow: 1050000, maxOutputTokens: 128000, images: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna', contextWindow: 1050000, maxOutputTokens: 128000, images: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' },
  ],
  modelTableReadAt: '2026-12-01',
  defaultModel: 'gpt-6.2-sol',
  helperModel: 'gpt-6-luna',
  defaultLevers: LEVERS,
});

const requests = [];
let getResponder = async () => SETTINGS;
let postResponder = async (url, body) => ({ ok: true, ...SETTINGS, ...body, levers: body?.levers === null ? LEVERS : { ...SETTINGS.levers, ...(body?.levers || {}) }, apiKey: undefined, configured: true });
globalThis.fetch = async (url, opts = {}) => {
  const method = String(opts.method || 'GET');
  const body = opts.body ? JSON.parse(opts.body) : null;
  requests.push({ url: String(url), method, body });
  const answer = method === 'POST' ? await postResponder(String(url), body) : await getResponder(String(url));
  const status = answer && typeof answer.status === 'number' ? answer.status : 200;
  const payload = answer && typeof answer.status === 'number' ? answer.body : answer;
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
};
const alerts = [];
globalThis.alert = (text) => alerts.push(String(text));
window.alert = globalThis.alert;

const ui = await import('./openai-api-settings-ui.js');
const readiness = await import('./provider-readiness.mjs');
const { updateOpenAIApiSettings } = await import('./api-client.js');

const el = (id) => document.getElementById(id);

function reset() {
  ui.__resetOpenAIApiSettingsUiForTests();
  readiness.resetProviderReadinessForTests();
  requests.length = 0;
  alerts.length = 0;
  getResponder = async () => SETTINGS;
  postResponder = async (url, body) => ({ ok: true, ...SETTINGS, ...body, levers: body?.levers === null ? LEVERS : { ...SETTINGS.levers, ...(body?.levers || {}) }, apiKey: undefined, configured: true });
}

test('the section sits in the OpenAI tab, not a tab of its own', () => {
  assert.ok(el('openai-native-section').closest('#settings-provider-panel-openai'));
  assert.equal(document.querySelector('[data-settings-provider-tab="openai-api"]'), null);
  for (const id of ['openai-native-enabled-toggle', 'openai-native-key-note', 'openai-native-key-input', 'openai-native-models-list', 'openai-native-subagent-select', 'openai-native-compact-input', 'openai-native-lever-explorePlanAgents', 'openai-native-lever-simpleSystemPrompt', 'openai-native-lever-relayTool', 'openai-native-lever-preview', 'openai-native-save-btn', 'openai-native-test-btn', 'openai-native-refresh-btn', 'openai-native-levers-reset-btn', 'openai-native-settings-status']) {
    assert.ok(el(id), id);
  }
  // The handlers the inline attributes call are the ones bootstrap.js exposes.
  assert.match(el('openai-native-enabled-toggle').getAttribute('onchange'), /^toggleOpenAIApiProvider\(this\.checked\)$/);
  assert.match(el('openai-native-save-btn').getAttribute('onclick'), /^saveOpenAIApiSettings\(\)$/);
});

test('every switch in the OpenAI API and Codex tabs says what it costs, on the line under it', () => {
  for (const panelId of ['settings-provider-panel-openai', 'settings-provider-panel-codex']) {
    const leads = [...el(panelId).querySelectorAll('.settings-row-lead')].filter((row) => row.querySelector('input[type="checkbox"]'));
    assert.ok(leads.length > 0, panelId);
    for (const row of leads) {
      const id = row.querySelector('input[type="checkbox"]').id;
      assert.ok(row.nextElementSibling?.classList.contains('settings-cost-line'), `${panelId} ${id}`);
      assert.match(row.nextElementSibling.textContent, /API key|ChatGPT plan/, id);
    }
  }
  assert.equal(el('openai-native-section').tagName, 'DETAILS', 'the Claude Code engine is a folded group');
  assert.match(el('openai-native-section').querySelector('summary').textContent, new RegExp(escapeRe(tEn('shell.settings.openai.claudeCodeEngineBeta'))));
});

test('Save cap sends only the cap, keeps the levers being edited, and needs the key', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  assert.equal(el('openai-native-cap-save-btn').disabled, false);
  el('openai-native-compact-input').value = '300000';
  el('openai-native-compact-input').dispatchEvent(new window.Event('input'));
  el('openai-native-cap-input').value = '12.5';
  el('openai-native-cap-save-btn').click();
  await new Promise((resolve) => nativeSetTimeout(resolve, 0));
  const post = requests.find((request) => request.method === 'POST');
  assert.deepEqual(post.body, { monthlyCapUsd: 12.5 });
  assert.equal(el('openai-native-cap-input').value, '12.5');
  assert.equal(el('openai-native-compact-input').value, '300000', 'an unsaved lever edit stays');
  requests.length = 0;
  el('openai-native-cap-input').value = '-3';
  assert.equal(await ui.saveOpenAIApiCap(), null);
  assert.equal(requests.filter((request) => request.method === 'POST').length, 0);
  assert.equal(alerts.length, 1);
  reset();
  getResponder = async () => ({ ...SETTINGS, configured: false });
  await ui.syncOpenAIApiSettingsInputs();
  assert.equal(el('openai-native-cap-save-btn').disabled, true);
  assert.equal(await ui.saveOpenAIApiCap(), null);
  assert.match(alerts.at(-1), /Save an OpenAI API key first/);
});

test('a saved key is the OpenAI tab\'s: its masked hint, no second key field', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  assert.equal(el('openai-native-key-note').textContent, tEn('images.api.usesKey'));
  assert.equal(el('openai-native-key-input').hidden, true);
  assert.equal(el('openai-native-key-input').value, '');
  assert.equal(el('openai-native-enabled-toggle').checked, false);
  assert.equal(el('openai-native-enabled-toggle').disabled, false);
  assert.equal(el('openai-native-settings-status').dataset.state, 'saved');
  // The models, by label, the default and the sub-agents' one named.
  assert.deepEqual([...el('openai-native-models-list').children].map((item) => item.textContent), ['GPT-6.2 Sol (default)', 'GPT-6 Luna (sub-agents)']);
  // The levers as stored.
  assert.equal(el('openai-native-subagent-select').value, 'helper');
  assert.equal(el('openai-native-compact-input').value, '250000');
  assert.equal(el('openai-native-lever-relayTool').checked, true);
  assert.equal(el('openai-native-lever-explorePlanAgents').checked, false);
  // Off is offered nowhere yet: readiness hears it.
  assert.equal(readiness.getProviderReadiness().ready.includes('openai-api'), false);
});

test('without a saved key the section asks for one, and never shows a key back', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, configured: false });
  await ui.syncOpenAIApiSettingsInputs();
  assert.equal(el('openai-native-key-input').hidden, false);
  assert.match(el('openai-native-key-note').textContent, /No OpenAI key is saved yet/);
  assert.equal(el('openai-native-enabled-toggle').disabled, true);
  // Whatever a relay sends beside `configured`, no part of a key is kept.
  assert.equal(JSON.stringify(ui.normalizeOpenAIApiSettings({ configured: true, keyHint: TEST_KEY })).includes(TEST_KEY), false);
  el('openai-native-key-input').value = TEST_KEY;
  let told = 0;
  ui.onOpenAIApiKeySaved(() => { told += 1; });
  await ui.saveOpenAIApiSettings();
  const post = requests.find((request) => request.method === 'POST');
  assert.match(post.url, /\/api\/settings\/openai-api$/);
  assert.equal(post.body.apiKey, TEST_KEY);
  assert.equal(post.body.enabled, true);
  assert.equal(told, 1, 'the OpenAI tab hears of the key');
  assert.equal(el('openai-native-key-input').value, '');
});

test('switching on feeds provider readiness and offers it in New Chat', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  await ui.toggleOpenAIApiProvider(true);
  const post = requests.find((request) => request.method === 'POST');
  assert.deepEqual(post.body, { enabled: true });
  assert.equal(el('openai-native-enabled-toggle').checked, true);
  assert.equal(el('openai-native-settings-status').dataset.state, 'active');
  assert.deepEqual(readiness.getProviderReadiness().ready, ['openai-api']);
});

test('Save sends the cost levers as the fields hold them; empty compaction is no lowering', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  el('openai-native-subagent-select').value = 'session';
  el('openai-native-lever-explorePlanAgents').checked = true;
  el('openai-native-lever-preview').checked = false;
  el('openai-native-compact-input').value = '';
  await ui.saveOpenAIApiSettings();
  const post = requests.find((request) => request.method === 'POST');
  assert.deepEqual(post.body, {
    levers: { subagentModel: 'session', explorePlanAgents: true, simpleSystemPrompt: false, relayTool: true, preview: false, autoCompactWindow: null },
    monthlyCapUsd: null,
    enabled: false,
  });
  assert.equal('apiKey' in post.body, false, 'a saved key is not sent again');
});

test('the monthly spend cap: shown from the relay, sent as typed, empty clears it, a bad amount is refused', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, monthlyCapUsd: 25.5 });
  await ui.syncOpenAIApiSettingsInputs();
  assert.equal(el('openai-native-cap-input').value, '25.5');
  assert.match(el('openai-native-cap-help').textContent, /OpenAI API chats and Claude Code engine chats together/);
  el('openai-native-cap-input').value = '40';
  await ui.saveOpenAIApiSettings();
  assert.equal(requests.find((request) => request.method === 'POST').body.monthlyCapUsd, 40);
  requests.length = 0;
  el('openai-native-cap-input').value = '-5';
  await ui.saveOpenAIApiSettings();
  assert.equal(requests.filter((request) => request.method === 'POST').length, 0);
  assert.match(alerts.at(-1), /monthly spend cap must be an amount in USD/);
  // Text a number field cannot read is empty to the page, but refused, not "no cap".
  el('openai-native-cap-input').value = '';
  Object.defineProperty(el('openai-native-cap-input'), 'validity', { value: { badInput: true }, configurable: true });
  alerts.length = 0;
  await ui.saveOpenAIApiSettings();
  delete el('openai-native-cap-input').validity;
  assert.equal(requests.filter((request) => request.method === 'POST').length, 0);
  assert.match(alerts.at(-1), /monthly spend cap must be an amount in USD/);
  assert.deepEqual(ui.parseOpenAIApiCap(''), { ok: true, monthlyCapUsd: null });
  assert.deepEqual(ui.parseOpenAIApiCap('0'), { ok: true, monthlyCapUsd: null });
  assert.deepEqual(ui.parseOpenAIApiCap('$1,250.555'), { ok: true, monthlyCapUsd: 1250.56 });
  assert.equal(ui.parseOpenAIApiCap('-1').ok, false);
  assert.equal(ui.parseOpenAIApiCap('2000000').ok, false);
  assert.equal(ui.normalizeOpenAIApiSettings({ monthlyCapUsd: 0 }).monthlyCapUsd, null);
  assert.equal(ui.normalizeOpenAIApiSettings({ monthlyCapUsd: '7' }).monthlyCapUsd, null);
  assert.equal(ui.normalizeOpenAIApiSettings({ monthlyCapUsd: 7 }).monthlyCapUsd, 7);
});

test('a stored cap that does not read: shown as broken, and Save leaves it until the field is typed in', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, monthlyCapUsd: null, monthlyCapBroken: true });
  await ui.syncOpenAIApiSettingsInputs();
  assert.equal(el('openai-native-settings-status').dataset.state, 'error');
  assert.match(el('openai-native-settings-status').textContent, /does not read as an amount, so OAR refuses/);
  assert.equal(el('openai-native-cap-input').value, '');
  assert.match(el('openai-native-cap-input').placeholder, /Unreadable/);
  await ui.saveOpenAIApiSettings();
  const kept = requests.find((request) => request.method === 'POST').body;
  assert.equal('monthlyCapUsd' in kept, false, 'an untouched field does not delete the cap');
  // Typed in, then cleared: the person's "no cap".
  requests.length = 0;
  getResponder = async () => ({ ...SETTINGS, monthlyCapUsd: null, monthlyCapBroken: true });
  await ui.syncOpenAIApiSettingsInputs();
  const input = el('openai-native-cap-input');
  input.value = '5';
  input.dispatchEvent(new window.Event('input'));
  input.value = '';
  input.dispatchEvent(new window.Event('input'));
  await ui.saveOpenAIApiSettings();
  assert.equal(requests.find((request) => request.method === 'POST').body.monthlyCapUsd, null);
  assert.equal(ui.normalizeOpenAIApiSettings({ monthlyCapBroken: true }).monthlyCapBroken, true);
  assert.equal(ui.normalizeOpenAIApiSettings({}).monthlyCapBroken, false);
});

test('a compaction window out of range is refused before anything is sent', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  el('openai-native-compact-input').value = '1000';
  await ui.saveOpenAIApiSettings();
  assert.equal(requests.filter((request) => request.method === 'POST').length, 0);
  assert.match(alerts[0], /from 50000 to 1000000/);
  assert.deepEqual(ui.parseOpenAIApiLevers({ subagentModel: 'helper', compactText: '200,000' }).levers.autoCompactWindow, 200000);
});

test('Reset to defaults sends levers: null; Refresh models asks for discovery', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  await ui.resetOpenAIApiLevers();
  await ui.refreshOpenAIApiModels();
  const posts = requests.filter((request) => request.method === 'POST').map((request) => request.body);
  assert.deepEqual(posts, [{ levers: null }, { discover: true }]);
});

test('a key of the wrong shape: the relay\'s reason, never the key', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, configured: false });
  await ui.syncOpenAIApiSettingsInputs();
  postResponder = async () => ({ status: 400, body: { error: 'That does not look like an OpenAI API key. It was not saved.', code: 'openai-api-key-shape' } });
  el('openai-native-key-input').value = 'not-a-key';
  await ui.saveOpenAIApiSettings();
  assert.match(alerts[0], /does not look like an OpenAI API key/);
});

test('Test key reports what OpenAI said, on the status line', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  // As the route answers: { ok, status, modelCount, error, tested }.
  postResponder = async () => ({ status: 200, body: { ok: true, status: 200, modelCount: 12, error: null, tested: 'saved' } });
  await ui.testOpenAIApiSettings();
  const post = requests.find((request) => request.method === 'POST');
  assert.match(post.url, /\/api\/settings\/openai-api\/test$/);
  assert.deepEqual(post.body, {});
  // On the key's own line, next to the button; the engine's status line stays as it was.
  assert.equal(el('openai-key-test-status').hidden, false);
  assert.equal(el('openai-key-test-status').textContent, 'OpenAI accepted the key (12 models).');
  postResponder = async () => ({ status: 200, body: { ok: false, status: 401, modelCount: 0, error: 'Incorrect API key provided', tested: 'saved' } });
  await ui.testOpenAIApiSettings();
  assert.equal(el('openai-key-test-status').dataset.state, 'error');
  assert.match(el('openai-key-test-status').textContent, /refused the key: Incorrect API key/);
});

test('the socket\'s save event applies only this provider\'s settings', () => {
  reset();
  assert.equal(ui.applyModelBridgeSettingsEvent({ provider: 'gemini', settings: { ...SETTINGS, enabled: true } }), null);
  const state = ui.applyModelBridgeSettingsEvent({ provider: 'openai-api', settings: { ...SETTINGS, enabled: true } });
  assert.equal(state.enabled, true);
  assert.deepEqual(readiness.getProviderReadiness().ready, ['openai-api']);
});

test('a relay without the provider reads as not offered', async () => {
  reset();
  getResponder = async () => ({ status: 404, body: { error: 'Not found' } });
  assert.equal(await ui.refreshOpenAIApiSettingsState(), null);
  assert.equal(readiness.getProviderReadiness().ready.includes('openai-api'), false);
});

test('the CTAs: the section in view, OpenAI\'s billing and limits pages', () => {
  const opened = [];
  window.open = (url) => opened.push(url);
  assert.equal(ui.runOpenAIApiCta('open-openai-api-billing'), true);
  assert.equal(ui.runOpenAIApiCta('open-openai-api-limits'), true);
  assert.deepEqual(opened, [ui.OPENAI_API_BILLING_URL, ui.OPENAI_API_LIMITS_URL]);
  assert.equal(ui.runOpenAIApiCta('open-openai-api-settings'), true);
  assert.equal(ui.runOpenAIApiCta('open-claude-api-settings'), false);
});

test('the api client sends only the fields it names', async () => {
  reset();
  await updateOpenAIApiSettings({ apiKey: ` ${TEST_KEY} `, enabled: true, model: 'gpt-6.2-sol', levers: [], baseUrl: null });
  await updateOpenAIApiSettings({ remove: true, apiKey: TEST_KEY, enabled: true });
  await updateOpenAIApiSettings({ levers: null, discover: false });
  // Select Models' save: the ids it has on.
  await updateOpenAIApiSettings({ enabledModels: ['gpt-6-luna'], shownModels: ['x'] });
  // The monthly cap: a number or null; anything else is left out.
  await updateOpenAIApiSettings({ monthlyCapUsd: 12.5 });
  await updateOpenAIApiSettings({ monthlyCapUsd: null, enabled: true });
  await updateOpenAIApiSettings({ monthlyCapUsd: '12', enabled: true });
  await updateOpenAIApiSettings({ remove: true, monthlyCapUsd: 5 });
  assert.deepEqual(requests.map((request) => request.body), [
    { apiKey: TEST_KEY, enabled: true, baseUrl: null },
    { remove: true },
    { levers: null, discover: false },
    { enabledModels: ['gpt-6-luna'] },
    { monthlyCapUsd: 12.5 },
    { monthlyCapUsd: null, enabled: true },
    { enabled: true },
    { remove: true },
  ]);
});

test('sub-agents: two choices, the cheapest model named from the relay\'s helper', async () => {
  reset();
  await ui.syncOpenAIApiSettingsInputs();
  const options = [...el('openai-native-subagent-select').options].map((option) => [option.value, option.textContent]);
  assert.deepEqual(options, [['helper', 'Cheapest model (gpt-6-luna)'], ['session', 'The session\'s model']]);
  // Anything else reads as the helper: the relay takes only these two.
  assert.equal(ui.parseOpenAIApiLevers({ subagentModel: 'gpt-6.2-sol' }).levers.subagentModel, 'helper');
});
