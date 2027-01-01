import test from 'node:test';
import assert from 'node:assert/strict';

import { newChatProviderOptions } from './new-chat-providers.mjs';
import { newChatProviderHelpText } from './new-chat-provider-help.mjs';
import { tEn } from './i18n-test-helper.mjs';

test('every provider New Chat lists has its help line', () => {
  const on = { enabled: true };
  const options = newChatProviderOptions({ copilot: on, openai: on, openaiApi: on, claude: on, claudeApi: on, claudeCloud: on, cursor: on, grok: on, deepseek: on,
    openaiCodex: { enabled: true, ready: true, bridgeChats: true } });
  assert.ok(options.some(({ value }) => value === 'openai-codex'));
  for (const { value } of options) assert.ok(newChatProviderHelpText(value), value);
  assert.equal(newChatProviderHelpText('something-new'), '');
});

test('native OpenAI says it runs Claude Code on OpenAI\'s API, apart from the BYOK provider', () => {
  assert.match(newChatProviderHelpText('openai-api'), /Claude Code .* OpenAI's own API/);
  assert.equal(newChatProviderHelpText('openai'), tEn('newChat.help.openai'));
});

test('a Codex chat says it runs Codex on the OpenAI key, not Claude Code', () => {
  assert.match(newChatProviderHelpText('openai-codex'), /Codex engine .* billed per call to your API key/);
  assert.doesNotMatch(newChatProviderHelpText('openai-codex'), /Claude Code/);
  assert.equal(newChatProviderHelpText(' OpenAI-Codex '), newChatProviderHelpText('openai-codex'));
});
