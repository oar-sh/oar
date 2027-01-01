import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

// Settings → Providers → Copilot, rendered from the real index.html: the CLI
// status row and nothing to choose, since the SDK worker is the only engine.
const indexHtml = await readFile(
  fileURLToPath(new URL('../index.html', import.meta.url)),
  'utf8',
);
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', {
  value: dom.window.navigator,
  configurable: true,
  writable: true,
});

const { selectSettingsTab } = await import('./settings-tabs.js');
const settingsModal = await import('./settings-modal.js');

const el = (id) => document.getElementById(id);

test('the provider strip goes A to Z by label, hidden tabs in their place; Copilot\'s is selected by default', async () => {
  const { sortTabsByLabel } = await import('./tab-strip-fade.mjs');
  const strip = document.querySelector('#settings-modal .settings-subtab-strip');
  const buttons = () => Array.from(strip.querySelectorAll('[data-settings-provider-tab]'));
  const sorted = sortTabsByLabel(buttons(), (button) => button.textContent).map((button) => button.dataset.settingsProviderTab);
  selectSettingsTab('providers');
  const order = buttons().map((button) => button.dataset.settingsProviderTab);
  assert.deepEqual(order, sorted);
  assert.deepEqual(order, ['claude', 'claude-api', 'claude-cloud', 'codex', 'copilot', 'cursor', 'deepseek', 'gemini', 'grok', 'openai', 'qwen']);
  assert.equal(el('settings-provider-tab-copilot').getAttribute('aria-selected'), 'true');
  // The arrow keys pass the hidden Codex tab by.
  el('settings-provider-tab-claude-cloud').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  assert.equal(el('settings-provider-tab-copilot').getAttribute('aria-selected'), 'true');
  el('settings-provider-tab-copilot').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  assert.equal(el('settings-provider-tab-claude-cloud').getAttribute('aria-selected'), 'true');
  selectSettingsTab('providers', 'copilot');
  // Copilot is the default provider, so its panel is the one a first-time
  // visitor lands on — which means it, and only it, ships un-hidden.
  assert.equal(el('settings-provider-panel-copilot').hidden, false);
  assert.equal(el('settings-provider-panel-openai').hasAttribute('hidden'), true);
  // The Codex (ChatGPT plan) tab ships hidden until its sign-in works.
  assert.equal(el('settings-provider-tab-codex').hasAttribute('hidden'), true);
  assert.equal(el('settings-provider-panel-codex').hasAttribute('hidden'), true);
  assert.equal(el('codex-plan-enabled-toggle').disabled, true);
});

test('the Copilot panel is reachable by deep link and hides the others', () => {
  selectSettingsTab('providers', 'copilot');
  assert.equal(el('settings-provider-tab-copilot').getAttribute('aria-selected'), 'true');
  assert.equal(el('settings-provider-panel-copilot').hidden, false);
  assert.equal(el('settings-provider-panel-claude').hidden, true);

  const result = selectSettingsTab('providers', 'claude');
  assert.equal(result.providerTab, 'claude');
  assert.equal(el('settings-provider-panel-claude').hidden, false);
  assert.equal(el('settings-provider-panel-copilot').hidden, true);
});

test('the Copilot panel holds its switch and the CLI status row, and no engine choice', () => {
  const panel = el('settings-provider-panel-copilot');
  assert.ok(panel.querySelector('#copilot-enabled-toggle'));
  assert.ok(panel.querySelector('#copilot-settings-status'));
  assert.ok(panel.querySelector('#cli-copilot-section'));
  assert.equal(panel.querySelectorAll('select').length, 0);
  for (const id of ['copilot-engine-select', 'copilot-save-btn']) {
    assert.equal(el(id), null, id);
  }
  assert.doesNotMatch(panel.textContent, /engine/i);
  assert.equal('saveCopilotSettings' in settingsModal, false);
  assert.equal('applyCopilotSettingsState' in settingsModal, false);
});
