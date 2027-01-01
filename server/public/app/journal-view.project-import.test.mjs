import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
import { tEn } from './i18n-test-helper.mjs';

// "Import a project" on the real index.html in JSDOM (harness as in
// journal-view.new-chat-providers.test.mjs): the New Chat modal in import
// mode, its fields, its providers, the bootstrap's `projectImport`, a refusal
// kept in the modal, and the plain New Chat after it.
const nativeSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => {
  const timer = nativeSetInterval(...args);
  timer?.unref?.();
  return timer;
};
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/' });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.Element = window.Element;
globalThis.Node = window.Node;
globalThis.HTMLElement = window.HTMLElement;
globalThis.HTMLDetailsElement = window.HTMLDetailsElement;
globalThis.NodeFilter = window.NodeFilter;
globalThis.localStorage = window.localStorage;
globalThis.sessionStorage = window.sessionStorage;
globalThis.CSS = { escape: (value) => String(value).replace(/["\\]/g, '\\$&') };
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.scrollTo = () => {};
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};

const HOSTILE = '<img src=x onerror=alert(1)>';
const CLAUDE_ON = { configured: true, enabled: true, models: ['claude-sonnet-5'], availableModels: ['claude-sonnet-5'] };
const CURSOR_ON = { configured: true, enabled: true, models: ['composer-2'], availableModels: ['composer-2'] };
const OFF = { configured: false, enabled: false, models: [] };
const settings = { claude: CLAUDE_ON, cursor: CURSOR_ON };
const catalog = () => ({
  models: ['claude-sonnet-5'],
  currentModel: '',
  defaultModel: '',
  source: 'server-discovery:boot',
  providersByModel: { 'claude-sonnet-5': ['claude'] },
  reasoningByModel: { 'claude-sonnet-5': ['none', 'low', 'high'] },
  reasoningByProvider: { claude: { 'claude-sonnet-5': ['none', 'low', 'high'] } },
  modelMetadataByModel: { 'claude-sonnet-5': { provider: 'claude' } },
  metadataValid: true,
  reasoningMetadataValid: true,
});

const requests = [];
let bootstrapAnswer = null;
const routes = {
  '/api/models': () => catalog(),
  '/api/settings/copilot': () => ({ engine: 'sdk', engines: ['sdk'], enabled: false, cliFound: false }),
  '/api/settings/claude': () => settings.claude,
  '/api/settings/openai': () => OFF,
  '/api/settings/cursor': () => settings.cursor,
  '/api/settings/grok': () => OFF,
  '/api/conversation/bootstrap': () => bootstrapAnswer,
  '/api/conversation/conv-import': () => ({ id: 'conv-import', title: 'Import walnut', messages: [], runtimeSession: { providerType: 'claude', providerModel: 'claude-sonnet-5' } }),
  '/api/conversation/conv-plain': () => ({ id: 'conv-plain', title: 'New Conversation', messages: [], runtimeSession: { providerType: 'claude', providerModel: 'claude-sonnet-5' } }), // i18n-ignore: the relay's placeholder title, data
};
globalThis.fetch = async (url, opts = {}) => {
  const parsed = new URL(String(url), 'http://localhost');
  requests.push({ path: parsed.pathname, method: String(opts.method || 'GET'), body: opts.body ? JSON.parse(opts.body) : null });
  const answer = routes[parsed.pathname] ? await routes[parsed.pathname]() : {};
  const status = answer?.status || 200;
  const body = answer?.status ? answer.body : answer;
  return { ok: status < 400, status, json: async () => body };
};

await import('./store.js');
const journal = await import('./journal-view.js');
const importUi = await import('./project-import-ui.js');

const el = (id) => document.getElementById(id);
const optionValues = (id) => Array.from(el(id).options).map((option) => option.value);
const modalVisible = () => el('new-conversation-model-modal').classList.contains('visible');
const fill = (values) => {
  for (const [name, value] of Object.entries(values)) el(`new-conversation-import-${name}`).value = value;
};
const bootstrapBodies = () => requests.filter((request) => request.path === '/api/conversation/bootstrap').map((request) => request.body);

test('the Projects view\'s button says "Import a project"', () => {
  const button = importUi.buildProjectImportButton(document);
  assert.equal(button.textContent, tEn('projects.import.title'));
  assert.equal(button.dataset.projectImport, '1');
  assert.equal(button.type, 'button');
});

test('import mode: its title, its line, the four fields, the import providers only, "Start import"', async () => {
  const plainTitle = el('new-conversation-model-title').textContent;
  await importUi.openProjectImport();
  assert.equal(modalVisible(), true);
  assert.equal(importUi.isProjectImportMode(), true);
  assert.equal(el('new-conversation-model-title').textContent, tEn('projects.import.title'));
  assert.equal(el('new-conversation-model-modal').querySelector('.summary-subtitle').textContent,
    tEn('projects.import.explanation'));
  for (const name of ['key', 'name', 'repo', 'branch']) assert.ok(el(`new-conversation-import-${name}`), name);
  assert.equal(el('new-conversation-import-row').hidden, false);
  assert.deepEqual(optionValues('new-conversation-provider-select'), ['claude'], 'Cursor is on but takes no import');
  assert.equal(el('new-conversation-model-confirm').textContent, tEn('projects.import.submit'));
  assert.notEqual(plainTitle, tEn('projects.import.title'));
});

test('a field to fix: said in the modal, nothing sent', async () => {
  requests.length = 0;
  fill({ key: 'wal nut', name: 'Walnut' });
  await journal.confirmNewConversationModel();
  assert.equal(bootstrapBodies().length, 0);
  assert.equal(modalVisible(), true);
  assert.match(el('new-conversation-import-error').textContent, /letters, digits/);
  assert.equal(el('new-conversation-import-key').getAttribute('aria-invalid'), 'true');
});

test('a refused start: the relay\'s words in the modal, as text, the modal open', async () => {
  requests.length = 0;
  bootstrapAnswer = { status: 403, body: { error: `relay_tool is off for new Copilot sessions ${HOSTILE}`, code: 'IMPORT_NEEDS_RELAY_TOOL' } };
  fill({ key: 'Walnut', name: ' Walnut ', repo: 'https://example.com/team/walnut.git', branch: '' });
  el('mode-select').value = 'agent';
  await journal.confirmNewConversationModel();
  const [body] = bootstrapBodies();
  assert.deepEqual(body.projectImport, { key: 'walnut', name: 'Walnut', repo: 'https://example.com/team/walnut.git' });
  assert.equal(body.providerType, 'claude');
  assert.equal(body.relayMode, 'agent', 'an import starts in agent mode, whatever the composer\'s mode');
  assert.equal(modalVisible(), true);
  const error = el('new-conversation-import-error');
  assert.equal(error.hidden, false);
  assert.equal(error.textContent, `relay_tool is off for new Copilot sessions ${HOSTILE}`);
  assert.equal(error.querySelector('img'), null);
});

test('a started import lands in its session, and the next New Chat is a plain one', async () => {
  requests.length = 0;
  bootstrapAnswer = { conversationId: 'conv-import', preferredModel: 'claude-sonnet-5', preferredReasoningEffort: 'none', projectImport: { projectId: 'prj_walnut', key: 'walnut' } };
  await journal.confirmNewConversationModel();
  assert.equal(bootstrapBodies()[0].projectImport.key, 'walnut');
  assert.equal(modalVisible(), false);
  assert.ok(requests.some((request) => request.path === '/api/conversation/conv-import'), 'the session is opened');

  requests.length = 0;
  bootstrapAnswer = { conversationId: 'conv-plain', preferredModel: 'claude-sonnet-5', preferredReasoningEffort: 'none' };
  await journal.newConversation();
  assert.equal(importUi.isProjectImportMode(), false);
  assert.notEqual(el('new-conversation-model-title').textContent, tEn('projects.import.title'));
  assert.equal(el('new-conversation-import-row').hidden, true);
  assert.deepEqual(optionValues('new-conversation-provider-select'), ['claude', 'cursor']);
  assert.notEqual(el('new-conversation-model-confirm').textContent, tEn('projects.import.submit'));
  await journal.confirmNewConversationModel();
  assert.equal(Object.hasOwn(bootstrapBodies()[0], 'projectImport'), false, 'a plain chat sends no projectImport');
  assert.equal(bootstrapBodies()[0].relayMode, 'agent', 'a plain chat keeps the composer\'s mode');
});

test('with no import provider on, the modal says which ones an import runs on', async () => {
  settings.claude = OFF;
  await importUi.openProjectImport();
  assert.deepEqual(optionValues('new-conversation-provider-select'), []);
  assert.equal(el('new-conversation-model-confirm').hidden, true);
  assert.match(el('new-conversation-import-error').textContent, /^An import runs on Copilot, OpenAI or Claude SDK\. Switch/);
  journal.closeNewConversationModelModal();
  settings.claude = CLAUDE_ON;
});
