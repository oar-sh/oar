import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeRe, tEn } from './i18n-test-helper.mjs';
import { JSDOM } from 'jsdom';

import * as shared from '../../../shared/session-tools.mjs';
import * as view from './session-tools-view.mjs';
import {
  applyConfirmMessage,
  providerToolsLineText,
  renderSessionToolsTabHtml,
  renderToolsCardsHtml,
  renderToolsMatrixHtml,
  sessionToolsOffCount,
  toolKeysDifferingFromDefault,
  toolsCellWriteValue,
  toolsDefaultFromPayload,
  toolsMatrixProviders,
} from './session-tools-view.mjs';

const { SESSION_TOOL_KEYS, SESSION_TOOL_PROVIDERS, switchableToolKeys } = shared;

// The payload GET /api/settings/tools answers.
function payloadOf({ global = {}, providers = {} } = {}) {
  const all = {};
  const switchable = {};
  for (const provider of SESSION_TOOL_PROVIDERS) {
    all[provider] = providers[provider] || {};
    switchable[provider] = switchableToolKeys(provider);
  }
  return { global, providers: all, keys: [...SESSION_TOOL_KEYS], switchable };
}

const ALL_ON = Object.fromEntries(SESSION_TOOL_KEYS.map((key) => [key, true]));
const fragment = (html) => JSDOM.fragment(html);
const selectValue = (root, scope, key) => root.querySelector(`select[data-tools-scope="${scope}"][data-tools-key="${key}"]`)?.value;

test('the matrix: a row per key, Global On/Off, each provider Global/On/Off, built-ins not switchable where a provider has none', () => {
  const payload = payloadOf({ global: { preview: false }, providers: { claude: { relay_tool: false, 'builtin.web': true } } });
  const root = fragment(renderToolsMatrixHtml(payload));
  assert.deepEqual([...root.querySelectorAll('tbody tr[data-tools-row]')].map((row) => row.dataset.toolsRow), SESSION_TOOL_KEYS);
  assert.deepEqual([...root.querySelectorAll('thead th')].map((cell) => cell.textContent), [tEn('tasks.tools.matrixTool'), tEn('tasks.tools.global'), 'Claude', 'Claude API', 'DeepSeek', 'OpenAI API (Claude Code engine)', 'Gemini API', 'Antigravity', 'OpenAI API · Codex engine', 'Codex', 'Copilot', 'Cursor', 'Grok']);
  assert.equal(selectValue(root, 'global', 'preview'), 'off');
  assert.equal(selectValue(root, 'global', 'relay_tool'), 'on', 'not set: the built-in default, on');
  assert.deepEqual([...root.querySelector('select[data-tools-scope="global"]').options].map((option) => option.value), ['on', 'off']);
  assert.equal(selectValue(root, 'claude', 'relay_tool'), 'off');
  assert.equal(selectValue(root, 'claude', 'builtin.web'), 'on');
  assert.equal(selectValue(root, 'claude', 'preview'), 'global', 'not set by the provider: follows Global');
  assert.deepEqual([...root.querySelector('select[data-tools-scope="claude"]').options].map((option) => option.value), ['global', 'on', 'off']);
  assert.equal(selectValue(root, 'cursor', 'builtin.shell'), 'global', 'Cursor switches its own tools');
  assert.equal(selectValue(root, 'cursor', 'builtin.skills'), undefined, 'Cursor has no skills tool');
  assert.equal(root.querySelector('tr[data-tools-row="builtin.shell"]').querySelectorAll('.tools-not-switchable').length, 1, 'Grok');
  assert.equal(selectValue(root, 'github', 'builtin.skills'), 'global', 'Copilot switches its skill tool');
  assert.deepEqual([...root.querySelectorAll('[data-tools-apply]')].map((button) => button.dataset.toolsApply), SESSION_TOOL_PROVIDERS);
});

test('Codex: the Tools page and the session\'s Tools tab switch web search; its reads stay greyed out', () => {
  assert.equal(view.switchableToolKeys('openai-codex').includes('builtin.web'), true);
  const root = fragment(renderToolsMatrixHtml(payloadOf({ providers: { 'openai-codex': { 'builtin.web': false } } })));
  assert.equal(selectValue(root, 'openai-codex', 'builtin.web'), 'off');
  assert.equal(selectValue(root, 'openai-codex', 'builtin.read'), undefined);
  const tab = fragment(renderSessionToolsTabHtml({ conversationId: 'c', provider: 'openai-codex', tools: { ...ALL_ON, 'builtin.web': false } }));
  assert.equal(tab.querySelector('input[data-session-tool="builtin.web"]').disabled, false);
  assert.equal(tab.querySelector('input[data-session-tool="builtin.web"]').checked, false);
  assert.equal(tab.querySelector('input[data-session-tool="builtin.read"]').disabled, true);
});

test('Codex: the Tools page and the session\'s Tools tab switch sub-agents, for codex-plan too; its skills stay greyed out', () => {
  assert.deepEqual(view.switchableToolKeys('openai-codex'), ['relay_tool', 'preview', 'builtin.shell', 'builtin.edit', 'builtin.web', 'builtin.subagents']);
  assert.deepEqual(view.switchableToolKeys('codex-plan'), view.switchableToolKeys('openai-codex'));
  const root = fragment(renderToolsMatrixHtml(payloadOf({ providers: { 'openai-codex': { 'builtin.subagents': false } } })));
  assert.equal(selectValue(root, 'openai-codex', 'builtin.subagents'), 'off');
  assert.equal(selectValue(root, 'codex-plan', 'builtin.subagents'), 'global');
  assert.equal(selectValue(root, 'openai-codex', 'builtin.skills'), undefined);
  for (const provider of ['openai-codex', 'codex-plan']) {
    const tab = fragment(renderSessionToolsTabHtml({ conversationId: 'c', provider, tools: { ...ALL_ON, 'builtin.subagents': false } }));
    assert.equal(tab.querySelector('input[data-session-tool="builtin.subagents"]').disabled, false);
    assert.equal(tab.querySelector('input[data-session-tool="builtin.subagents"]').checked, false);
    assert.equal(tab.querySelector('input[data-session-tool="builtin.skills"]').disabled, true);
  }
});

test('only the providers set up are columns; the phone cards hold the same controls, one card per column', () => {
  assert.deepEqual(toolsMatrixProviders(null), SESSION_TOOL_PROVIDERS, 'not known yet: all');
  assert.deepEqual(toolsMatrixProviders(['openai', 'claude', 'github', 'claude-cloud']), ['claude', 'github']);
  const payload = payloadOf({ providers: { github: { preview: false } } });
  const cards = fragment(renderToolsCardsHtml(payload, ['claude', 'github']));
  assert.deepEqual([...cards.querySelectorAll('[data-tools-card]')].map((card) => card.dataset.toolsCard), ['global', 'claude', 'github']);
  assert.equal(selectValue(cards, 'github', 'preview'), 'off');
  assert.deepEqual([...cards.querySelectorAll('.tools-cards-apply [data-tools-apply]')].map((button) => button.textContent), [tEn('tasks.tools.applyProvider', { provider: 'Claude' }), tEn('tasks.tools.applyProvider', { provider: 'Copilot' })]);
});

test('a cell writes true, false, or null to follow the next layer', () => {
  assert.equal(toolsCellWriteValue('on'), true);
  assert.equal(toolsCellWriteValue('off'), false);
  assert.equal(toolsCellWriteValue('global'), null);
});

test('the provider tab line: OAR tools by name, built-ins counted; none for a provider without tools', () => {
  const payload = payloadOf({ global: { preview: false, 'builtin.web': false } });
  assert.equal(providerToolsLineText(payload, 'claude'), `${tEn('tasks.tools.linePrefix')} ${[tEn('tasks.tools.lineOn', { name: 'relay_tool' }), tEn('tasks.tools.lineOff', { name: 'preview' }), tEn('tasks.tools.builtinSomeOff', { off: 1, total: 6 })].join(' · ')}`);
  assert.equal(providerToolsLineText(payloadOf(), 'github'), `${tEn('tasks.tools.linePrefix')} ${[tEn('tasks.tools.lineOn', { name: 'relay_tool' }), tEn('tasks.tools.lineOn', { name: 'preview' }), tEn('tasks.tools.builtinAllOn')].join(' · ')}`);
  assert.equal(providerToolsLineText(payload, 'cursor'), `${tEn('tasks.tools.linePrefix')} ${[tEn('tasks.tools.lineOn', { name: 'relay_tool' }), tEn('tasks.tools.lineOff', { name: 'preview' }), tEn('tasks.tools.builtinSomeOff', { off: 1, total: 5 })].join(' · ')}`, 'Cursor has no skills');
  assert.equal(providerToolsLineText(payload, 'grok'), `${tEn('tasks.tools.linePrefix')} ${[tEn('tasks.tools.lineOn', { name: 'relay_tool' }), tEn('tasks.tools.lineOff', { name: 'preview' })].join(' · ')}`, 'Grok switches no built-ins');
  assert.equal(providerToolsLineText(payload, 'claude-cloud'), '');
  assert.equal(providerToolsLineText(payload, 'openai'), '');
});

test('the confirm dialog counts every open session the run covers; with nothing to change it does not ask', () => {
  assert.deepEqual(applyConfirmMessage({ changed: 40, unchanged: 2 }), {
    ask: true,
    text: 'Apply these defaults to 42 open sessions? Running turns keep their tools until they end.',
  });
  assert.equal(applyConfirmMessage({ changed: 1, unchanged: 0 }).text, 'Apply these defaults to 1 open session? Running turns keep their tools until they end.');
  assert.deepEqual(applyConfirmMessage({ changed: 0, unchanged: 5 }), { ask: false, text: 'All 5 open sessions already have these defaults.' });
  assert.equal(applyConfirmMessage({ changed: 0, unchanged: 0 }).ask, false);
});

test('a session\'s defaults: provider over global over on', () => {
  const payload = payloadOf({ global: { preview: false, relay_tool: false }, providers: { claude: { relay_tool: true } } });
  assert.deepEqual(toolsDefaultFromPayload(payload, 'claude'), { ...ALL_ON, preview: false });
  assert.deepEqual(toolsDefaultFromPayload(payload, 'grok'), { ...ALL_ON, preview: false, relay_tool: false });
});

test('the 🧠 Tools tab: a switch per tool as the session has it, a dot where it differs from the default, reset', () => {
  const tools = { ...ALL_ON, preview: false, 'builtin.shell': false };
  const toolsDefault = { ...ALL_ON, 'builtin.shell': false };
  const root = fragment(renderSessionToolsTabHtml({ conversationId: 'conv-a', provider: 'claude', tools, toolsDefault }));
  const box = (key) => root.querySelector(`input[data-session-tool="${key}"]`);
  assert.deepEqual([...root.querySelectorAll('input[data-session-tool]')].map((input) => input.dataset.sessionTool), SESSION_TOOL_KEYS);
  assert.equal(box('relay_tool').checked, true);
  assert.equal(box('preview').checked, false);
  assert.equal(box('builtin.shell').checked, false);
  assert.equal(box('preview').dataset.conversationId, 'conv-a');
  assert.deepEqual([...root.querySelectorAll('.tools-differs-dot')].map((dot) => dot.closest('[data-tools-row]').dataset.toolsRow), ['preview']);
  assert.ok(root.querySelector('[data-tools-row="preview"] .tools-name .tools-differs-dot'), 'the dot sits in the name, on its line');
  assert.equal(root.querySelector('[data-session-tools-reset]').dataset.conversationId, 'conv-a');
  assert.match(root.textContent, /Applies from the next turn/);
  const unknown = fragment(renderSessionToolsTabHtml({ conversationId: 'conv-a', provider: 'claude', tools }));
  assert.equal(unknown.querySelectorAll('.tools-differs-dot').length, 0, 'defaults not read yet: no dots');
});

test('the Tools tab: built-ins greyed out where the provider cannot switch them; Cloud and image sessions have none', () => {
  const grok = fragment(renderSessionToolsTabHtml({ conversationId: 'c', provider: 'grok', tools: ALL_ON }));
  assert.equal(grok.querySelector('input[data-session-tool="builtin.shell"]').disabled, true);
  assert.equal(grok.querySelector('input[data-session-tool="preview"]').disabled, false);
  assert.match(grok.textContent, /cannot be switched/);
  const cursor = fragment(renderSessionToolsTabHtml({ conversationId: 'c', provider: 'cursor', tools: ALL_ON }));
  assert.equal(cursor.querySelector('input[data-session-tool="builtin.shell"]').disabled, false);
  assert.equal(cursor.querySelector('input[data-session-tool="builtin.skills"]').disabled, true);
  assert.doesNotMatch(cursor.textContent, /cannot be switched/);
  assert.match(cursor.querySelector('[data-tools-row="builtin.subagents"]').textContent, new RegExp(escapeRe(tEn('tasks.tools.cursorSubagents'))));
  assert.doesNotMatch(grok.textContent, /Cursor sub-agents/);
  for (const provider of ['claude-cloud', 'openai']) {
    const none = fragment(renderSessionToolsTabHtml({ conversationId: 'c', provider, tools: ALL_ON }));
    assert.equal(none.querySelectorAll('input').length, 0, provider);
    assert.match(none.textContent, /No OAR tools in this session/);
  }
});

test('the composer count: the keys off that the provider can switch', () => {
  const tools = { ...ALL_ON, preview: false, 'builtin.shell': false, 'builtin.skills': false };
  assert.equal(sessionToolsOffCount(tools, 'claude'), 3);
  assert.equal(sessionToolsOffCount(tools, 'github'), 3, 'Copilot switches skills too');
  assert.equal(sessionToolsOffCount(tools, 'cursor'), 2, 'Cursor has no skills');
  assert.equal(sessionToolsOffCount(tools, 'grok'), 1, 'only preview counts there');
  assert.equal(sessionToolsOffCount(tools, 'claude-cloud'), 0);
  assert.equal(sessionToolsOffCount(null, 'claude'), 0);
  assert.deepEqual(toolKeysDifferingFromDefault(tools, ALL_ON, ['preview', 'relay_tool']), ['preview']);
});

test('the page\'s copy of the keys, the providers, what each can switch and the defaults matches shared/session-tools.mjs', () => {
  assert.deepEqual(view.SESSION_TOOL_KEYS, shared.SESSION_TOOL_KEYS);
  assert.deepEqual(view.OAR_TOOL_KEYS, shared.OAR_TOOL_KEYS);
  assert.deepEqual(view.SESSION_TOOL_PROVIDERS, shared.SESSION_TOOL_PROVIDERS);
  for (const provider of [...shared.SESSION_TOOL_PROVIDERS, 'claude-cloud', 'openai', '', 'GitHub']) {
    assert.deepEqual(view.switchableToolKeys(provider), shared.switchableToolKeys(provider), provider);
    assert.equal(view.providerHasSessionTools(provider), shared.providerHasSessionTools(provider), provider);
  }
  const layers = [
    {},
    { globalDefault: { preview: false } },
    { providerDefault: { preview: true, 'builtin.web': false }, globalDefault: { preview: false, relay_tool: false } },
  ];
  for (const layer of layers) assert.deepEqual(view.defaultTools(layer), shared.defaultTools(layer), JSON.stringify(layer));
});

test('no module the page loads imports shared/: the relay does not serve it', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  const dir = new URL('./', import.meta.url);
  const offenders = [];
  for (const name of await readdir(dir)) {
    if (!/\.(m?js)$/.test(name) || /\.test\.mjs$/.test(name)) continue;
    if (/from '\.\.\/\.\.\/\.\.\/shared\//.test(await readFile(new URL(name, dir), 'utf8'))) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});
