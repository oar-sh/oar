import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';

import { sortTabsByLabel } from './tab-strip-fade.mjs';
import {
  NEW_CHAT_PROVIDER_STORAGE_KEY,
  newChatProviderOptions,
  preselectedNewChatProvider,
  readLastNewChatProvider,
  rememberNewChatProvider,
} from './new-chat-providers.mjs';

const on = { enabled: true };
const off = { enabled: false };
const values = (options) => options.map((option) => option.value);

function memoryStorage() {
  const map = new Map();
  return { getItem: (key) => (map.has(key) ? map.get(key) : null), setItem: (key, value) => map.set(key, String(value)) };
}

test('Copilot is listed by its switch; a payload without `enabled`, or none, reads as on', () => {
  assert.deepEqual(values(newChatProviderOptions({ copilot: { enabled: true } })), ['github']);
  assert.deepEqual(values(newChatProviderOptions({ copilot: { engine: 'sdk' } })), ['github']);
  assert.deepEqual(values(newChatProviderOptions({ copilot: null })), ['github']);
  assert.deepEqual(values(newChatProviderOptions({ copilot: off })), []);
});

test('every provider that is on, A to Z by label; Copilot is not forced in', () => {
  const codexReady = { ready: true, enabled: true, bridgeChats: true };
  const all = newChatProviderOptions({
    copilot: on, openai: on, openaiApi: on, openaiCodex: codexReady, claude: on, claudeApi: on, claudeCloud: on, cursor: on, grok: on, deepseek: on,
  });
  assert.deepEqual(values(all), ['claude-api', 'claude-cloud', 'claude', 'github', 'cursor', 'deepseek', 'grok', 'openai', 'openai-codex', 'openai-api', 'openai-image']);
  assert.deepEqual(all, sortTabsByLabel(all), 'A to Z by label, as Settings and Select Models');
  const withPlans = newChatProviderOptions({ copilot: on, openaiCodex: codexReady, codexPlan: { signedIn: true, enabled: true, ready: true }, geminiPlan: { enabled: true, agy: { state: 'ok' } }, geminiApi: on });
  assert.deepEqual(withPlans.map((option) => option.label), sortTabsByLabel(withPlans).map((option) => option.label));
  assert.ok(withPlans.some((option) => option.value === 'codex-plan'));
  // Codex is "OpenAI API"; the bridge is "OpenAI API (Claude Code engine)"; the Copilot-key provider keeps its BYOK name.
  assert.deepEqual(all.find((option) => option.value === 'openai-codex'), { value: 'openai-codex', label: 'OpenAI API' });
  assert.deepEqual(all.find((option) => option.value === 'openai-api'), { value: 'openai-api', label: tEn('newChat.bridge.engineLabel', { provider: 'OpenAI API', engine: 'Claude Code' }) });
  assert.deepEqual(all.find((option) => option.value === 'openai'), { value: 'openai', label: 'OpenAI (BYOK)' });
  // The bridge only with the Features flag openai_bridge_chats on.
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, openaiApi: on, openaiCodex: { ready: true, enabled: true } })), ['openai-codex']);
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, openaiApi: on, openaiCodex: { ready: true, enabled: true, bridgeChats: 'true' } })), ['openai-codex']);
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, openaiApi: on })), [], 'no Codex payload: an older relay, no flag');
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, openaiApi: on, openaiCodex: { ready: true, enabled: true, bridgeChats: true } })), ['openai-codex', 'openai-api']);
  // Codex keyless or off is not listed, as the other providers; enabled but not installed is, saying why.
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, openaiCodex: { ready: false, enabled: false, keyConfigured: false, code: 'openai-codex.key_missing' } })), []);
  assert.deepEqual(newChatProviderOptions({ copilot: off, openaiCodex: { ready: false, enabled: true, keyConfigured: true, code: 'openai-codex.sdk_missing' } }),
    [{ value: 'openai-codex', label: 'OpenAI API (Install the Codex engine in Settings → Providers → OpenAI API)' }]);
  assert.deepEqual(all.find((option) => option.value === 'claude'), { value: 'claude', label: 'Claude SDK' });
  // Copilot off and only Claude on.
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, claude: on, grok: off })), ['claude']);
  // Only a strict true counts for the others.
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, claude: { enabled: 'true' } })), []);
});

test('the preselection is the last used while it is listed, else Codex while ready, else OpenAI API (Codex engine), else the first; none with no provider', () => {
  const options = newChatProviderOptions({ copilot: on, claude: on, grok: on });
  assert.equal(preselectedNewChatProvider(options, 'grok'), 'grok');
  assert.equal(preselectedNewChatProvider(options, 'cursor'), 'claude', 'a provider switched off since: the first A to Z');
  assert.equal(preselectedNewChatProvider(options, ''), 'claude');
  assert.equal(preselectedNewChatProvider(newChatProviderOptions({ copilot: off, claude: on }), 'github'), 'claude');
  assert.equal(preselectedNewChatProvider([], 'claude'), '');
  // Codex (the ChatGPT plan) while ready, else OpenAI API (Codex engine), else
  // the first listed; the browser's last pick still wins.
  const withPlan = [{ value: 'github' }, { value: 'openai-codex' }, { value: 'codex-plan', ready: true }];
  assert.equal(preselectedNewChatProvider(withPlan, ''), 'codex-plan');
  assert.equal(preselectedNewChatProvider(withPlan, 'cursor'), 'codex-plan', 'a provider switched off since');
  assert.equal(preselectedNewChatProvider(withPlan, 'openai-codex'), 'openai-codex', 'the last used still wins');
  assert.equal(preselectedNewChatProvider(withPlan, 'github'), 'github', 'the last used still wins');
  const planNotReady = [{ value: 'github' }, { value: 'openai-codex' }, { value: 'codex-plan', ready: false }];
  assert.equal(preselectedNewChatProvider(planNotReady, ''), 'openai-codex', 'Codex not installed yet: OpenAI API');
  assert.equal(preselectedNewChatProvider([{ value: 'github' }, { value: 'codex-plan', ready: false }], ''), 'github', 'neither ready: the first listed');
  // From the payloads: listed while signed in and on, ready only once installed.
  const signedIn = { signedIn: true, enabled: true, ready: false, code: 'openai-codex.not_installed' };
  const listed = newChatProviderOptions({ codexPlan: signedIn });
  assert.deepEqual(listed.find((option) => option.value === 'codex-plan'), { value: 'codex-plan', label: 'Codex (Install Codex in Settings → Providers → Codex)', ready: false });
  assert.equal(preselectedNewChatProvider(newChatProviderOptions({ codexPlan: { ...signedIn, ready: true, code: null } }), ''), 'codex-plan');
  assert.equal(newChatProviderOptions({ codexPlan: { ...signedIn, signedIn: false } }).some((option) => option.value === 'codex-plan'), false, 'signed out: not listed');
});

test('the last used provider is kept per browser', () => {
  const storage = memoryStorage();
  assert.equal(readLastNewChatProvider(storage), '');
  rememberNewChatProvider('claude', storage);
  assert.equal(storage.getItem(NEW_CHAT_PROVIDER_STORAGE_KEY), 'claude');
  assert.equal(readLastNewChatProvider(storage), 'claude');
  rememberNewChatProvider('', storage);
  assert.equal(readLastNewChatProvider(storage), 'claude', 'nothing to keep: unchanged');
  const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
  assert.equal(readLastNewChatProvider(broken), '');
  assert.doesNotThrow(() => rememberNewChatProvider('grok', broken));
});

test('Qwen Image is listed while its switch is on (GET /api/settings/qwen `enabled`), by its label', () => {
  assert.deepEqual(newChatProviderOptions({ copilot: off, qwen: { enabled: true, configured: true } }), [{ value: 'qwen-image', label: 'Qwen Image' }]);
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, qwen: { enabled: false, configured: true } })), []);
  assert.deepEqual(values(newChatProviderOptions({ copilot: off, qwen: null })), []);
  const listed = newChatProviderOptions({ copilot: on, openai: on, qwen: on });
  assert.deepEqual(values(listed), ['github', 'openai', 'openai-image', 'qwen-image']);
  assert.deepEqual(listed, sortTabsByLabel(listed));
});
