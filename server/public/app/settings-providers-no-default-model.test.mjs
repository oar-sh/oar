import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// No provider has a default model: Settings → Providers shows no "Default
// model" select or "model ID" field on any tab, and no save of a tab names a
// model. New Chat picks the model of each chat. Rendered against the real
// index.html; JSDOM does not run the page's scripts, so the handlers
// bootstrap.js exposes are called directly.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLInputElement = dom.window.HTMLInputElement;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const nativeSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => {
  const timer = nativeSetTimeout(...args);
  timer?.unref?.();
  return timer;
};

// Invented, and shaped like no provider's key.
const TEST_KEY = 'test-provider-key-0000000000000000';

// Every POST answers a saved, enabled provider; a relay of before may still
// name a model, which the tabs no longer show.
const posts = [];
globalThis.fetch = async (url, opts = {}) => {
  const method = String(opts.method || 'GET');
  const body = opts.body ? JSON.parse(opts.body) : null;
  if (method === 'POST') posts.push({ url: String(url), body });
  const payload = { configured: true, enabled: true, model: 'old-default-model', defaultModel: 'old-default-model' };
  return { ok: true, status: 200, json: async () => payload };
};
const alerts = [];
globalThis.alert = (text) => alerts.push(String(text));
window.alert = globalThis.alert;
globalThis.confirm = () => true;
window.confirm = globalThis.confirm;

const modal = await import('./settings-modal.js');
const claudeApi = await import('./claude-api-settings-ui.js');
const claudeCloud = await import('./claude-cloud-settings-ui.js');
const deepseek = await import('./deepseek-settings-ui.js');
const api = await import('./api-client.js');

const el = (id) => document.getElementById(id);

const REMOVED_FIELDS = [
  'openai-model-input',
  'claude-model-input',
  'claude-api-model-select',
  'claude-cloud-model-select',
  'grok-model-input',
  'cursor-model-input',
  'deepseek-model-select',
];

test('no provider tab has a default model field', () => {
  for (const id of REMOVED_FIELDS) assert.equal(el(id), null, id);
  const panels = Array.from(document.querySelectorAll('[data-settings-provider-panel]'));
  assert.ok(panels.length >= 8, 'every provider panel is there');
  for (const panel of panels) {
    const name = panel.dataset.settingsProviderPanel;
    for (const label of panel.querySelectorAll('label')) {
      assert.doesNotMatch(label.textContent, /default model|model id/i, `${name}: ${label.textContent.trim()}`);
      // A label names a field that is there.
      const target = label.getAttribute('for');
      if (target) assert.ok(el(target), `${name}: label for ${target}`);
    }
    for (const field of panel.querySelectorAll('[aria-label]')) {
      assert.doesNotMatch(field.getAttribute('aria-label'), /default model|model id/i, `${name}: ${field.id}`);
    }
  }
});

// The POSTs `run` makes, each checked to name no model.
async function postsOf(run) {
  posts.length = 0;
  alerts.length = 0;
  await run();
  assert.deepEqual(alerts, []);
  assert.ok(posts.length > 0, 'something was saved');
  for (const { url, body } of posts) {
    assert.equal('model' in body, false, `${url} sends no model`);
    assert.equal('defaultModel' in body, false, `${url} sends no default model`);
  }
  return posts.slice();
}

test('the OpenAI tab saves, switches and removes without a model', async () => {
  modal.applyOpenAISettingsState({ configured: true, enabled: true, model: 'gpt-old' }, { resetInputs: true });
  assert.doesNotMatch(el('openai-settings-status').textContent, /gpt-old/);
  el('openai-api-key-input').value = TEST_KEY;
  const [save] = await postsOf(() => modal.saveOpenAISettings());
  assert.deepEqual(save.body, { apiKey: TEST_KEY, remove: false, baseUrl: 'https://api.openai.com/v1', enabled: true });
  await postsOf(() => modal.toggleOpenAIProvider(false));
  modal.applyOpenAISettingsState({ configured: true, enabled: true });
  const [remove] = await postsOf(() => modal.removeOpenAISettings());
  assert.equal(remove.body.remove, true);
});

test('the Claude tab saves and switches without a model', async () => {
  modal.applyClaudeSettingsState({ enabled: true, model: 'claude-old' }, { resetInputs: true });
  assert.doesNotMatch(el('claude-settings-status').textContent, /claude-old/);
  const [save] = await postsOf(() => modal.saveClaudeSettings());
  assert.equal(save.body.attributionMode, 'oar');
  assert.equal(save.body.backgroundCommandLimitMinutes, 120);
  await postsOf(() => modal.toggleClaudeProvider(false));
});

test('the Grok tab has no Save of its own: the switch and the key save without a model', async () => {
  assert.equal(el('grok-save-btn'), null);
  assert.equal(modal.saveGrokSettings, undefined);
  modal.applyGrokSettingsState({ enabled: true, model: 'grok-old' }, { resetInputs: true });
  assert.doesNotMatch(el('grok-settings-status').textContent, /grok-old/);
  await postsOf(() => modal.toggleGrokProvider(false));
  el('grok-api-key-input').value = TEST_KEY;
  await postsOf(() => modal.saveGrokApiKey());
});

test('the Cursor tab saves, switches and removes without a model', async () => {
  modal.applyCursorSettingsState({ configured: true, enabled: true, model: 'composer-old' }, { resetInputs: true });
  el('cursor-api-key-input').value = TEST_KEY;
  const [save] = await postsOf(() => modal.saveCursorSettings());
  assert.deepEqual(save.body, { apiKey: TEST_KEY, remove: false, enabled: true });
  modal.applyCursorSettingsState({ configured: true, enabled: true });
  const [toggle] = await postsOf(() => modal.toggleCursorProvider(false));
  assert.deepEqual(toggle.body, { apiKey: '', remove: false, enabled: false });
  modal.applyCursorSettingsState({ configured: true, enabled: true });
  const [remove] = await postsOf(() => modal.removeCursorSettings());
  assert.deepEqual(remove.body, { apiKey: '', remove: true });
});

test('the Claude API tab saves the key, the switch and the cap, no model', async () => {
  claudeApi.applyClaudeApiSettingsState({ configured: true, enabled: true, discovered: true, model: 'claude-old', availableModels: ['claude-old'] }, { resetInputs: true });
  el('claude-api-key-input').value = TEST_KEY;
  el('claude-api-monthly-cap-input').value = '12.5';
  const [save] = await postsOf(() => claudeApi.saveClaudeApiSettings());
  assert.deepEqual(save.body, { apiKey: TEST_KEY, monthlyCapUsd: 12.5, enabled: true });
  assert.equal('model' in claudeApi.claudeApiSettingsState(), false);
});

test('the Claude Cloud tab saves its environment only', async () => {
  claudeCloud.applyClaudeCloudSettingsState({
    enabled: true,
    defaultModel: 'claude-old',
    environmentId: 'env_01EXAMPLEaaaaaaaaaaaaaaaa',
    environments: [{ id: 'env_01EXAMPLEaaaaaaaaaaaaaaaa', name: 'Default' }],
    models: ['claude-old', 'claude-new'],
  }, { resetInputs: true });
  assert.doesNotMatch(el('claude-cloud-settings-status').textContent, /old/i);
  assert.equal('defaultModel' in claudeCloud.getClaudeCloudSettings(), false);
  const [save] = await postsOf(() => claudeCloud.saveClaudeCloudSettings());
  assert.deepEqual(save.body, { environmentId: 'env_01EXAMPLEaaaaaaaaaaaaaaaa' });
});

test('the DeepSeek tab saves without a model', async () => {
  deepseek.applyDeepSeekSettingsState({ configured: true, enabled: true, model: 'deepseek-old' }, { resetInputs: true });
  el('deepseek-api-key-input').value = TEST_KEY;
  const [save] = await postsOf(() => deepseek.saveDeepSeekSettings());
  assert.equal(save.body.apiKey, TEST_KEY);
  assert.equal(save.body.enabled, true);
});

test('the settings requests drop a model a caller still names', async () => {
  await postsOf(async () => {
    await api.updateOpenAISettings({ model: 'gpt-old', enabled: true });
    await api.updateClaudeSettings({ model: 'claude-old', enabled: true });
    await api.updateGrokSettings({ model: 'grok-old', enabled: true });
    await api.updateCursorSettings({ model: 'composer-old', enabled: true });
    await api.updateDeepSeekSettings({ model: 'deepseek-old', enabled: true });
    await api.updateClaudeApiSettings({ model: 'claude-old', enabled: true });
    await api.updateClaudeCloudSettings({ defaultModel: 'claude-old', enabled: true });
  });
  assert.equal(posts.length, 7);
});
