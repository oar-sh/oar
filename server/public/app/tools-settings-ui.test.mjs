import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// Settings → Tools renders into markup that lives in index.html, so this runs
// against the real file; the API is injected.
const indexHtml = await readFile(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
const dom = new JSDOM(indexHtml, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Element = dom.window.Element;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Event = dom.window.Event;
globalThis.CustomEvent = dom.window.CustomEvent;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true, writable: true });

const { SESSION_TOOL_KEYS, SESSION_TOOL_PROVIDERS, mergeDefaultTools, switchableToolKeys } = await import('../../../shared/session-tools.mjs');
const ui = await import('./tools-settings-ui.js');
const { SETTINGS_TABS } = await import('./settings-tabs.js');

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const el = (id) => document.getElementById(id);

/** A fake relay: the defaults routes over an in-memory store, every call recorded. */
function fakeRelay({ dry = { ok: true, changed: 3, unchanged: 1 } } = {}) {
  const state = { global: {}, providers: Object.fromEntries(SESSION_TOOL_PROVIDERS.map((provider) => [provider, {}])) };
  const calls = [];
  const payload = () => ({
    global: { ...state.global },
    providers: Object.fromEntries(Object.entries(state.providers).map(([provider, map]) => [provider, { ...map }])),
    keys: [...SESSION_TOOL_KEYS],
    switchable: Object.fromEntries(SESSION_TOOL_PROVIDERS.map((provider) => [provider, switchableToolKeys(provider)])),
  });
  const fetchJson = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push([opts.method || 'GET', url, body]);
    if (url === '/api/settings/tools' && !opts.method) return payload();
    if (url === '/api/settings/tools') {
      if (body.global) state.global = mergeDefaultTools(state.global, body.global);
      for (const [provider, patch] of Object.entries(body.providers || {})) state.providers[provider] = mergeDefaultTools(state.providers[provider], patch);
      return payload();
    }
    if (url === '/api/settings/tools/apply-to-sessions') return body.dryRun ? dry : { ok: true, changed: dry.changed, unchanged: dry.unchanged };
    throw new Error(`unexpected ${url}`);
  };
  return { state, calls, fetchJson };
}

const select = (scope, key) => el('tools-settings-body').querySelector(`.tools-matrix select[data-tools-scope="${scope}"][data-tools-key="${key}"]`);
function choose(node, value) {
  node.value = value;
  node.dispatchEvent(new window.Event('change', { bubbles: true }));
}

test('Settings has a Tools tab with its panel, next to Providers', () => {
  assert.equal(SETTINGS_TABS[SETTINGS_TABS.indexOf('providers') + 1], 'tools');
  assert.ok(document.querySelector('#settings-modal [data-settings-tab="tools"]'));
  assert.ok(document.querySelector('#settings-modal [data-settings-panel="tools"] #tools-settings-body'));
});

test('the matrix shows the stored defaults; a cell writes them, Global writes null', async () => {
  const relay = fakeRelay();
  relay.state.global = { preview: false };
  ui.__resetToolsSettingsForTests({ fetchJson: relay.fetchJson });
  await ui.refreshToolsSettingsSection();
  assert.deepEqual([...el('tools-settings-body').querySelectorAll('.tools-matrix tbody tr[data-tools-row]')].map((row) => row.dataset.toolsRow), SESSION_TOOL_KEYS);
  assert.equal(select('global', 'preview').value, 'off');
  assert.equal(select('claude', 'relay_tool').value, 'global');

  choose(select('claude', 'relay_tool'), 'off');
  await settle();
  assert.deepEqual(relay.calls.at(-1), ['POST', '/api/settings/tools', { providers: { claude: { relay_tool: false } } }]);
  assert.deepEqual(relay.state.providers.claude, { relay_tool: false });
  assert.equal(select('claude', 'relay_tool').value, 'off', 'drawn again from the answer');

  choose(select('claude', 'relay_tool'), 'global');
  await settle();
  assert.deepEqual(relay.calls.at(-1)[2], { providers: { claude: { relay_tool: null } } });
  assert.deepEqual(relay.state.providers.claude, {});

  choose(select('global', 'builtin.web'), 'off');
  await settle();
  assert.deepEqual(relay.calls.at(-1)[2], { global: { 'builtin.web': false } });
  assert.deepEqual(relay.state.global, { preview: false, 'builtin.web': false });
});

test('each provider tab says what a new session gets, with a link to Settings → Tools', async () => {
  const relay = fakeRelay();
  relay.state.global = { preview: false };
  relay.state.providers.github = { relay_tool: false };
  ui.__resetToolsSettingsForTests({ fetchJson: relay.fetchJson });
  await ui.refreshToolsSettingsSection();
  const line = (provider) => document.querySelector(`[data-tools-provider-line="${provider}"]`);
  assert.equal(line('claude').hidden, false);
  assert.equal(line('claude').querySelector('[data-tools-provider-line-text]').textContent, `${tEn('tasks.tools.linePrefix')} ${[tEn('tasks.tools.lineOn', { name: 'relay_tool' }), tEn('tasks.tools.lineOff', { name: 'preview' }), tEn('tasks.tools.builtinAllOn')].join(' · ')}`);
  assert.match(line('github').textContent, /relay_tool off · preview off/);
  assert.ok(line('claude').querySelector('[data-tools-settings-link]'));
  assert.equal(document.querySelector('[data-settings-provider-panel="claude-cloud"] [data-tools-provider-line]'), null, 'Claude Cloud has none');
  assert.equal(document.querySelector('[data-settings-provider-panel="openai"] [data-tools-provider-line]'), null, 'OpenAI has none');

  // Another page changes the defaults: the line follows the event.
  ui.applyToolsDefaultsUpdate({ ...ui.getToolsDefaults(), global: {} });
  assert.match(line('claude').textContent, /relay_tool on · preview on/);
});

test('"Set all sessions to default": a dry run counts first, the dialog names the count, Apply runs it', async () => {
  const relay = fakeRelay({ dry: { ok: true, changed: 40, unchanged: 2 } });
  ui.__resetToolsSettingsForTests({ fetchJson: relay.fetchJson });
  await ui.refreshToolsSettingsSection();
  const before = relay.calls.length;
  el('tools-settings-body').querySelector('.security-actions [data-tools-apply=""]').click();
  await settle();
  assert.deepEqual(relay.calls.slice(before), [['POST', '/api/settings/tools/apply-to-sessions', { dryRun: true }]], 'nothing applied before the confirm');
  assert.match(el('summary-modal-body').textContent, /Apply these defaults to 42 open sessions\? Running turns keep their tools until they end\./);
  el('tools-apply-confirm-btn').click();
  await settle();
  assert.deepEqual(relay.calls.at(-1), ['POST', '/api/settings/tools/apply-to-sessions', {}]);
  assert.equal(el('tools-settings-status').textContent, 'Applied to 40 sessions.');
});

test('a provider\'s apply button names the provider; with nothing to change it says so and does not ask', async () => {
  const relay = fakeRelay({ dry: { ok: true, changed: 0, unchanged: 5 } });
  ui.__resetToolsSettingsForTests({ fetchJson: relay.fetchJson });
  await ui.refreshToolsSettingsSection();
  el('summary-modal-body').innerHTML = '';
  el('tools-settings-body').querySelector('.tools-matrix [data-tools-apply="cursor"]').click();
  await settle();
  assert.deepEqual(relay.calls.at(-1), ['POST', '/api/settings/tools/apply-to-sessions', { provider: 'cursor', dryRun: true }]);
  assert.equal(relay.calls.filter(([, url, body]) => url.endsWith('apply-to-sessions') && !body.dryRun).length, 0);
  assert.equal(el('tools-settings-status').textContent, 'All 5 open sessions already have these defaults.');
  assert.equal(el('tools-apply-confirm-btn'), null);
});

test('the defaults are read once at a time and handed to who listens; a provider\'s default map follows them', async () => {
  const relay = fakeRelay();
  relay.state.providers.grok = { preview: false };
  ui.__resetToolsSettingsForTests({ fetchJson: relay.fetchJson });
  assert.equal(ui.toolsDefaultForProvider('grok'), null, 'not read yet');
  const heard = [];
  ui.subscribeToolsDefaults((payload) => heard.push(payload));
  await Promise.all([ui.loadToolsDefaults(), ui.loadToolsDefaults()]);
  assert.equal(relay.calls.filter(([method]) => method === 'GET').length, 1);
  assert.equal(heard.length, 1);
  assert.equal(ui.toolsDefaultForProvider('grok').preview, false);
  assert.equal(ui.toolsDefaultForProvider('claude').preview, true);
});
