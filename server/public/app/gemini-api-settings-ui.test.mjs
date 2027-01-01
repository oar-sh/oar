import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// Settings → Providers → Gemini → API key (provider `gemini`): the section
// lives in index.html's Gemini tab, below the Google AI plan one, so this
// runs against the real file.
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
const TEST_KEY = ['AIza', 'FAKEFAKEFAKEFAKEFAKEFAKE0000abcd123'].join('');
const DEFAULT_BASE = 'https://generativelanguage.googleapis.com';

const LEVERS = Object.freeze({ subagentModel: 'helper', explorePlanAgents: false, simpleSystemPrompt: false, autoCompactWindow: 250000, relayTool: true, preview: true });

// What GET /api/settings/gemini answers (model-bridge-settings-routes.mjs).
const SETTINGS = Object.freeze({
  providerType: 'gemini',
  configured: true,
  enabled: false,
  models: [],
  baseUrl: DEFAULT_BASE,
  levers: LEVERS,
  label: 'Gemini',
  defaultBaseUrl: DEFAULT_BASE,
  offeredModels: ['gemini-test-pro', 'gemini-test-lite'],
  modelTable: [
    { id: 'gemini-test-pro', label: 'Gemini Test Pro', contextWindow: 1048576, maxOutputTokens: 65536, images: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    { id: 'gemini-test-lite', label: 'Gemini Test Lite', contextWindow: 1048576, maxOutputTokens: 65536, images: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  ],
  modelTableReadAt: '2026-12-01',
  defaultModel: 'gemini-test-pro',
  helperModel: 'gemini-test-lite',
  defaultLevers: LEVERS,
});

const requests = [];
const okPost = async (url, body) => ({ ok: true, ...SETTINGS, ...body, levers: body?.levers === null ? LEVERS : { ...SETTINGS.levers, ...(body?.levers || {}) }, apiKey: undefined, configured: true });
let getResponder = async () => SETTINGS;
let postResponder = okPost;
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
let confirmAnswer = true;
globalThis.confirm = () => confirmAnswer;
const opened = [];
window.open = (...args) => { opened.push(args); return null; };

const ui = await import('./gemini-api-settings-ui.js');
const readiness = await import('./provider-readiness.mjs');
const { newChatProviderOptions } = await import('./new-chat-providers.mjs');

const el = (id) => document.getElementById(id);

function reset() {
  ui.__resetGeminiApiSettingsUiForTests();
  readiness.resetProviderReadinessForTests();
  requests.length = 0;
  alerts.length = 0;
  opened.length = 0;
  confirmAnswer = true;
  getResponder = async () => SETTINGS;
  postResponder = okPost;
}

test('the section is the Gemini tab\'s API key part, below the plan section', () => {
  const section = el('gemini-api-section');
  assert.ok(section, 'the section is in index.html');
  assert.ok(section.closest('#settings-provider-panel-gemini'));
  assert.equal(document.querySelector('[data-settings-provider-tab="gemini-api"]'), null);
  const plan = el('gemini-plan-section') || document.querySelector('[id^="gemini-plan"]');
  assert.ok(plan.compareDocumentPosition(section) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  for (const id of ['gemini-api-key-input', 'gemini-api-base-url-input', 'gemini-api-enabled-toggle', 'gemini-api-save-btn', 'gemini-api-test-btn', 'gemini-api-models-list']) {
    assert.ok(el(id), id);
  }
});

test('a saved key is only reported, never shown back; the models come from the relay', async () => {
  reset();
  await ui.syncGeminiApiSettingsInputs();
  assert.equal(el('gemini-api-key-input').value, '');
  assert.ok(el('gemini-api-key-note').textContent.includes(tEn('providers.geminiApi.keyNoteSaved')));
  assert.deepEqual([...el('gemini-api-models-list').children].map((item) => item.title), ['gemini-test-pro', 'gemini-test-lite']);
  assert.deepEqual([...el('gemini-api-models-list').children].map((item) => item.textContent), [
    tEn('images.api.model.rowDefault', { label: 'Gemini Test Pro' }),
    tEn('images.api.model.rowHelper', { label: 'Gemini Test Lite' }),
  ]);
  assert.equal(el('gemini-api-base-url-input').value, '', 'the default base URL reads as empty');
  assert.equal(el('gemini-api-enabled-toggle').disabled, false);
  assert.equal(requests[0].url, '/api/settings/gemini');
});

test('without a key: the note asks for one, Save refuses, the switch stays off', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, configured: false });
  await ui.syncGeminiApiSettingsInputs();
  assert.ok(el('gemini-api-key-note').textContent.includes(tEn('providers.geminiApi.keyNoteMissing')));
  assert.equal(el('gemini-api-enabled-toggle').disabled, true);
  assert.equal(await ui.saveGeminiApiSettings(), null);
  assert.deepEqual(alerts, [tEn('providers.geminiApi.keyRequired')]);
  assert.equal(requests.filter((r) => r.method === 'POST').length, 0);
});

test('Save sends the new key, the base URL and the levers to the gemini route, then clears the field', async () => {
  reset();
  getResponder = async () => ({ ...SETTINGS, configured: false });
  await ui.syncGeminiApiSettingsInputs();
  el('gemini-api-key-input').value = TEST_KEY;
  el('gemini-api-base-url-input').value = 'https://gemini-proxy.example.com';
  el('gemini-api-compact-input').value = '';
  const result = await ui.saveGeminiApiSettings();
  assert.ok(result);
  const post = requests.find((r) => r.method === 'POST');
  assert.equal(post.url, '/api/settings/gemini');
  assert.equal(post.body.apiKey, TEST_KEY);
  assert.equal(post.body.baseUrl, 'https://gemini-proxy.example.com');
  assert.equal(post.body.enabled, true);
  assert.equal(post.body.levers.autoCompactWindow, null);
  assert.equal(el('gemini-api-key-input').value, '');
  assert.ok(!document.body.innerHTML.includes(TEST_KEY), 'the key is nowhere in the page');
});

test('switching on feeds provider readiness and New Chat offers "Gemini API"', async () => {
  reset();
  await ui.syncGeminiApiSettingsInputs();
  await ui.toggleGeminiApiProvider(true);
  assert.equal(ui.geminiApiSettingsState().enabled, true);
  assert.equal(readiness.getProviderReadiness().ready.includes('gemini'), true);
  const options = newChatProviderOptions({ geminiApi: ui.geminiApiSettingsState() });
  assert.deepEqual(options.find((o) => o.value === 'gemini'), { value: 'gemini', label: 'Gemini API' });
  assert.equal(newChatProviderOptions({ geminiApi: { ...ui.geminiApiSettingsState(), enabled: false } }).some((o) => o.value === 'gemini'), false);
});

test('a key the relay refuses: its reason, never the key', async () => {
  reset();
  await ui.syncGeminiApiSettingsInputs();
  postResponder = async () => ({ status: 400, body: { error: 'That is not an API key for Gemini.' } });
  el('gemini-api-key-input').value = TEST_KEY;
  assert.equal(await ui.saveGeminiApiSettings(), null);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /not an API key for Gemini/);
  assert.ok(!alerts[0].includes(TEST_KEY));
});

test('Test key, Refresh, Reset and Remove each send their own request', async () => {
  reset();
  await ui.syncGeminiApiSettingsInputs();
  postResponder = async (url, body) => (url.endsWith('/test') ? { ok: true, modelCount: 7 } : okPost(url, body));
  await ui.testGeminiApiSettings();
  assert.ok(el('gemini-api-settings-status').textContent.includes(tEn('providers.geminiApi.testAccepted', { count: 7 })));
  await ui.refreshGeminiApiModels();
  await ui.resetGeminiApiLevers();
  await ui.removeGeminiApiKey();
  const posts = requests.filter((r) => r.method === 'POST');
  assert.deepEqual(posts.map((r) => [r.url, r.body]), [
    ['/api/settings/gemini/test', {}],
    ['/api/settings/gemini', { discover: true }],
    ['/api/settings/gemini', { levers: null }],
    ['/api/settings/gemini', { remove: true }],
  ]);
});

test('the socket event applies only the gemini provider\'s settings', () => {
  reset();
  assert.equal(ui.applyGeminiApiSettingsEvent({ provider: 'openai-api', settings: { ...SETTINGS, enabled: true } }), null);
  assert.equal(ui.applyGeminiApiSettingsEvent({ provider: 'gemini', settings: { ...SETTINGS, enabled: true } }).enabled, true);
});

test('a relay without the provider reads as not offered', async () => {
  reset();
  getResponder = async () => ({ status: 404, body: { error: 'not found' } });
  assert.equal(await ui.refreshGeminiApiSettingsState(), null);
  assert.equal(readiness.getProviderReadiness().ready.includes('gemini'), false);
});

test('the CTAs: the section in view, Google\'s usage page', () => {
  reset();
  assert.equal(ui.runGeminiApiCta('open-gemini-api-settings'), true);
  assert.equal(document.activeElement?.id, 'gemini-api-key-input');
  assert.equal(ui.runGeminiApiCta('open-gemini-api-billing'), true);
  assert.deepEqual(opened[0].slice(0, 2), ['https://aistudio.google.com/usage', '_blank']);
  assert.equal(ui.runGeminiApiCta('open-openai-api-billing'), false);
});
