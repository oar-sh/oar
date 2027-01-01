import assert from 'node:assert/strict';
import { tEn } from './i18n-test-helper.mjs';
import test from 'node:test';

import {
  conversationProviderIndicatorKey,
  conversationProviderIndicatorLabel,
  isConversationUsingClaudeCloudProvider,
  isConversationUsingClaudeProvider,
  isConversationUsingCursorProvider,
  isConversationUsingGrokProvider,
  isConversationUsingOpenAIProvider,
  isOpenAIImageModelId,
  providerSessionLabel,
  questionCardHeadLabel,
  resolveConversationProviderType,
  sessionLockNoteText,
  sessionLockProviderKey,
  sessionLockProviderLabel,
} from './conversation-provider-indicator.mjs';

test('resolves provider type from camelCase and snake_case fields', () => {
  assert.equal(resolveConversationProviderType({ runtimeProviderType: ' OpenAI ' }), 'openai');
  assert.equal(resolveConversationProviderType({ runtime_provider_type: 'GITHUB' }), 'github');
});

test('identifies OpenAI conversations only', () => {
  assert.equal(isConversationUsingOpenAIProvider({ runtimeProviderType: 'openai' }), true);
  assert.equal(isConversationUsingOpenAIProvider({ runtime_provider_type: 'OPENAI' }), true);
  assert.equal(isConversationUsingOpenAIProvider({ runtimeProviderType: 'github' }), false);
  assert.equal(isConversationUsingOpenAIProvider({}), false);
  assert.equal(isConversationUsingOpenAIProvider(null), false);
});

test('identifies Cursor conversations only', () => {
  assert.equal(isConversationUsingCursorProvider({ runtimeProviderType: 'cursor' }), true);
  assert.equal(isConversationUsingCursorProvider({ runtime_provider_type: ' Cursor ' }), true);
  assert.equal(isConversationUsingCursorProvider({ runtimeProviderType: 'github' }), false);
  assert.equal(isConversationUsingCursorProvider({ runtimeProviderType: 'claude' }), false);
  assert.equal(isConversationUsingCursorProvider({}), false);
  assert.equal(isConversationUsingCursorProvider(null), false);
});

test('identifies Grok conversations only', () => {
  assert.equal(isConversationUsingGrokProvider({ runtimeProviderType: 'grok' }), true);
  assert.equal(isConversationUsingGrokProvider({ runtime_provider_type: ' Grok ' }), true);
  assert.equal(isConversationUsingGrokProvider({ runtimeProviderType: 'github' }), false);
  assert.equal(isConversationUsingGrokProvider({ runtimeProviderType: 'claude' }), false);
  assert.equal(isConversationUsingGrokProvider({}), false);
  assert.equal(isConversationUsingGrokProvider(null), false);
});

test('a cloud conversation is its own provider, never a Claude one', () => {
  assert.equal(isConversationUsingClaudeCloudProvider({ runtimeProviderType: 'claude-cloud' }), true);
  assert.equal(isConversationUsingClaudeCloudProvider({ runtime_provider_type: ' Claude-Cloud ' }), true);
  assert.equal(isConversationUsingClaudeCloudProvider({ runtimeProviderType: 'claude' }), false);
  assert.equal(isConversationUsingClaudeCloudProvider(null), false);
  assert.equal(isConversationUsingClaudeProvider({ runtimeProviderType: 'claude-cloud' }), false);
  assert.equal(isConversationUsingClaudeProvider({ runtimeProviderType: 'claude' }), true);
});

test('labels provider indicator per provider type', () => {
  assert.equal(conversationProviderIndicatorLabel({ runtimeProviderType: 'cursor' }), 'Cursor');
  assert.equal(conversationProviderIndicatorLabel({ runtime_provider_type: 'CURSOR' }), 'Cursor');
  assert.equal(conversationProviderIndicatorLabel({ runtimeProviderType: 'claude' }), 'Claude');
  assert.equal(conversationProviderIndicatorLabel({ runtimeProviderType: 'claude-cloud' }), '☁ Claude Cloud');
  assert.equal(conversationProviderIndicatorLabel({ runtimeProviderType: 'grok' }), 'Grok');
  assert.equal(conversationProviderIndicatorLabel({ runtimeProviderType: 'openai' }), 'OpenAI');
  assert.equal(conversationProviderIndicatorLabel({ runtimeProviderType: 'github' }), 'Copilot');
  assert.equal(conversationProviderIndicatorLabel({ runtime_provider_type: 'GitHub-Copilot' }), 'Copilot');
  assert.equal(conversationProviderIndicatorLabel({ runtimeProviderType: '' }), '');
  assert.equal(conversationProviderIndicatorLabel({}), '');
  assert.equal(conversationProviderIndicatorLabel(null), '');
});

test('keys the provider pill to the composer palette', () => {
  assert.equal(conversationProviderIndicatorKey({ runtimeProviderType: 'cursor' }), 'cursor');
  assert.equal(conversationProviderIndicatorKey({ runtime_provider_type: 'CLAUDE' }), 'claude');
  assert.equal(conversationProviderIndicatorKey({ runtimeProviderType: 'claude-cloud' }), 'claude-cloud');
  assert.equal(conversationProviderIndicatorKey({ runtimeProviderType: 'grok' }), 'grok');
  assert.equal(conversationProviderIndicatorKey({ runtimeProviderType: 'github-copilot' }), 'github');
  assert.equal(
    conversationProviderIndicatorKey({ runtimeProviderType: 'openai', runtimeModel: 'gpt-4o' }),
    'openai',
  );
  assert.equal(
    conversationProviderIndicatorKey({ runtimeProviderType: 'openai', runtimeProviderModel: 'gpt-image-1' }),
    'openai-image',
  );
  assert.equal(
    conversationProviderIndicatorKey({ runtimeProviderType: 'openai', preferredModel: 'dall-e-3' }),
    'openai-image',
  );
  assert.equal(conversationProviderIndicatorKey({}), '');
  assert.equal(conversationProviderIndicatorKey(null), '');
});

test('detects OpenAI image model ids', () => {
  assert.equal(isOpenAIImageModelId('gpt-image-1'), true);
  assert.equal(isOpenAIImageModelId('openai/gpt-image-1-mini'), true);
  assert.equal(isOpenAIImageModelId(' DALL-E-3 '), true);
  assert.equal(isOpenAIImageModelId('gpt-4o'), false);
  assert.equal(isOpenAIImageModelId(''), false);
});

test('maps session lock provider keys, including the derived image variant', () => {
  assert.equal(sessionLockProviderKey({ providerType: 'github' }), 'github');
  assert.equal(sessionLockProviderKey({ providerType: 'GitHub-Copilot' }), 'github');
  assert.equal(sessionLockProviderKey({ providerType: 'openai', model: 'gpt-4o' }), 'openai');
  assert.equal(sessionLockProviderKey({ providerType: 'openai-byok', model: '' }), 'openai');
  assert.equal(sessionLockProviderKey({ providerType: 'openai', model: 'gpt-image-1' }), 'openai-image');
  assert.equal(sessionLockProviderKey({ providerType: 'openai-image' }), 'openai-image');
  assert.equal(sessionLockProviderKey({ providerType: ' Claude ' }), 'claude');
  assert.equal(sessionLockProviderKey({ providerType: 'anthropic' }), 'claude');
  assert.equal(sessionLockProviderKey({ providerType: ' Claude-Cloud ' }), 'claude-cloud');
  assert.equal(sessionLockProviderKey({ providerType: 'cursor' }), 'cursor');
  assert.equal(sessionLockProviderKey({ providerType: 'grok' }), 'grok');
  assert.equal(sessionLockProviderKey({ providerType: 'xai' }), 'grok');
  assert.equal(sessionLockProviderKey({ providerType: 'unknown' }), '');
  assert.equal(sessionLockProviderKey(), '');
});

test('labels every supported session lock provider', () => {
  assert.equal(sessionLockProviderLabel({ providerType: 'github' }), 'GitHub Copilot');
  assert.equal(sessionLockProviderLabel({ providerType: 'openai', model: 'gpt-5' }), 'OpenAI');
  assert.equal(sessionLockProviderLabel({ providerType: 'openai', model: 'dall-e-3' }), 'OpenAI Image');
  assert.equal(sessionLockProviderLabel({ providerType: 'claude' }), 'Claude SDK');
  assert.equal(sessionLockProviderLabel({ providerType: 'claude-cloud' }), '☁ Claude Cloud');
  assert.equal(sessionLockProviderLabel({ providerType: 'cursor' }), 'Cursor SDK');
  assert.equal(sessionLockProviderLabel({ providerType: 'grok' }), 'Grok');
  assert.equal(sessionLockProviderLabel({ providerType: '' }), '');
});

test('builds the composer session lock note', () => {
  assert.equal(
    sessionLockNoteText({ providerType: 'github' }),
    `🔒 ${tEn('sidebar.provider.locked', { provider: 'GitHub Copilot' })}`,
  );
  assert.equal(
    sessionLockNoteText({ providerType: 'cursor', model: 'composer-1' }),
    `🔒 ${tEn('sidebar.provider.locked', { provider: 'Cursor SDK' })}`,
  );
  assert.equal(
    sessionLockNoteText({ providerType: 'openai', model: 'gpt-4o', pinnedModel: 'gpt-4o' }),
    `🔒 ${tEn('sidebar.provider.lockedPinned', { provider: 'OpenAI', model: 'gpt-4o' })}`,
  );
  assert.equal(
    sessionLockNoteText({ providerType: 'openai', model: 'gpt-image-1', pinnedModel: ' gpt-image-1 ' }),
    `🔒 ${tEn('sidebar.provider.lockedPinned', { provider: 'OpenAI Image', model: 'gpt-image-1' })}`,
  );
  assert.equal(
    sessionLockNoteText({ providerType: 'claude-cloud', model: 'claude-sonnet-5-5' }),
    `🔒 ${tEn('sidebar.provider.locked', { provider: '☁ Claude Cloud' })}`,
  );
  assert.equal(sessionLockNoteText({ providerType: 'unknown', pinnedModel: 'gpt-4o' }), '');
  assert.equal(sessionLockNoteText(), '');
});

test('question cards name the runtime that asks, not always Copilot', () => {
  assert.equal(questionCardHeadLabel({ runtimeProviderType: 'claude' }), tEn('sidebar.provider.question', { name: 'Claude' }));
  assert.equal(questionCardHeadLabel({ runtimeProviderType: 'github' }), tEn('sidebar.provider.question', { name: 'Copilot' }));
  assert.equal(questionCardHeadLabel({ runtime_provider_type: 'cursor' }), tEn('sidebar.provider.question', { name: 'Cursor' }));
  assert.equal(questionCardHeadLabel({ runtimeProviderType: 'openai' }), tEn('sidebar.provider.question', { name: 'OpenAI' }));
  // The cloud marker belongs to the pill; a sentence reads better without it.
  assert.equal(questionCardHeadLabel({ runtimeProviderType: 'claude-cloud' }), tEn('sidebar.provider.question', { name: 'Claude Cloud' }));
  // A conversation the client has not resolved yet claims no provider.
  assert.equal(questionCardHeadLabel(null), tEn('sidebar.provider.questionPlain'));
  assert.equal(questionCardHeadLabel({}), tEn('sidebar.provider.questionPlain'));
});

test('a DeepSeek conversation has its own name, pill key and lock note', async () => {
  const indicator = await import('./conversation-provider-indicator.mjs');
  const conversation = { runtimeProviderType: 'deepseek', runtimeProviderModel: 'deepseek-flash' };
  assert.equal(indicator.isConversationUsingDeepSeekProvider(conversation), true);
  assert.equal(indicator.conversationProviderIndicatorLabel(conversation), 'DeepSeek');
  assert.equal(indicator.conversationProviderIndicatorKey(conversation), 'deepseek');
  assert.equal(indicator.questionCardHeadLabel(conversation), tEn('sidebar.provider.question', { name: 'DeepSeek' }));
  // Models switch between turns, so the note names no pinned model.
  assert.equal(indicator.sessionLockNoteText({ providerType: 'deepseek' }), `🔒 ${tEn('sidebar.provider.locked', { provider: 'DeepSeek' })}`);
});

test('a Claude API conversation has its own name, pill and lock note', async () => {
  const indicator = await import('./conversation-provider-indicator.mjs');
  const conversation = { runtimeProviderType: 'claude-api', runtimeProviderModel: 'claude-sonnet-5-5' };
  assert.equal(indicator.isConversationUsingClaudeApiProvider(conversation), true);
  // Never a subscription chat, and a subscription chat is never one.
  assert.equal(indicator.isConversationUsingClaudeProvider(conversation), false);
  assert.equal(indicator.isConversationUsingClaudeApiProvider({ runtimeProviderType: 'claude' }), false);
  assert.equal(indicator.conversationProviderIndicatorLabel(conversation), 'Claude API');
  assert.equal(indicator.conversationProviderIndicatorKey(conversation), 'claude-api');
  assert.equal(indicator.questionCardHeadLabel(conversation), tEn('sidebar.provider.question', { name: 'Claude API' }));
  assert.equal(indicator.providerDisplayName('claude-api'), 'Claude API');
  assert.equal(indicator.sessionLockProviderKey({ providerType: 'Claude-API' }), 'claude-api');
  assert.equal(indicator.sessionLockProviderLabel({ providerType: 'claude-api' }), 'Claude API');
  // Named as the pill and New Chat name it.
  assert.equal(indicator.sessionLockNoteText({ providerType: 'claude-api' }), `🔒 ${tEn('sidebar.provider.locked', { provider: 'Claude API' })}`);
  // The subscription's note is unchanged.
  assert.equal(indicator.sessionLockNoteText({ providerType: 'claude' }), `🔒 ${tEn('sidebar.provider.locked', { provider: 'Claude SDK' })}`);
});

test('every pill and lock-note key has its colour in light and dark', async () => {
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const declared = html.match(/--provider-claude-api:\s*#[0-9a-f]{6};/gi) || [];
  // The dark palette and the light one.
  assert.equal(declared.length, 2);
  assert.match(html, /\.conv-provider-indicator\[data-provider="claude-api"\] \{ color: var\(--provider-claude-api\); \}/);
  assert.match(html, /#model-lock-note\[data-provider="claude-api"\] \{ color: var\(--provider-claude-api\); \}/);
});

test('the session label names the provider, and an unknown one none', () => {
  assert.equal(providerSessionLabel('claude'), tEn('sidebar.provider.session', { name: 'Claude' }));
  assert.equal(providerSessionLabel(' GitHub '), tEn('sidebar.provider.session', { name: 'Copilot' }));
  assert.equal(providerSessionLabel('claude-cloud'), tEn('sidebar.provider.session', { name: 'Claude Cloud' }));
  assert.equal(providerSessionLabel(''), tEn('common.label.session'));
  assert.equal(providerSessionLabel('something-new'), tEn('common.label.session'));
});
test('a native OpenAI conversation has its own pill key, colour and lock note, never the Copilot-key one\'s', async () => {
  const indicator = await import('./conversation-provider-indicator.mjs');
  const conversation = { runtimeProviderType: 'openai-api', runtimeProviderModel: 'gpt-6.2-sol' };
  assert.equal(indicator.isConversationUsingOpenAIApiProvider(conversation), true);
  assert.equal(indicator.isConversationUsingOpenAIProvider(conversation), false);
  assert.equal(indicator.isConversationUsingOpenAIApiProvider({ runtimeProviderType: 'openai' }), false);
  assert.equal(indicator.conversationProviderIndicatorLabel(conversation), 'OpenAI API (Claude Code engine)');
  assert.equal(indicator.conversationProviderIndicatorKey(conversation), 'openai-api');
  assert.equal(indicator.sessionLockProviderKey({ providerType: 'OpenAI-API' }), 'openai-api');
  assert.equal(indicator.sessionLockNoteText({ providerType: 'openai-api' }), `🔒 ${tEn('sidebar.provider.locked', { provider: 'OpenAI API (Claude Code engine)' })}`);
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal((html.match(/--provider-openai-api:\s*#[0-9a-f]{6};/gi) || []).length, 2, 'dark and light');
  assert.match(html, /\.conv-provider-indicator\[data-provider="openai-api"\] \{ color: var\(--provider-openai-api\); \}/);
  assert.match(html, /#model-lock-note\[data-provider="openai-api"\] \{ color: var\(--provider-openai-api\); \}/);
});

test('a Qwen Image chat: its own pill key, name and lock note, whatever its model', () => {
  const conversation = { runtimeProviderType: 'qwen', runtimeProviderModel: 'qwen-image-3.5' };
  assert.equal(conversationProviderIndicatorKey(conversation), 'qwen');
  assert.equal(conversationProviderIndicatorLabel(conversation), 'Qwen Image');
  assert.equal(questionCardHeadLabel(conversation), tEn('sidebar.provider.question', { name: 'Qwen Image' }));
  assert.equal(providerSessionLabel('qwen'), tEn('sidebar.provider.session', { name: 'Qwen Image' }));
  assert.equal(sessionLockProviderKey({ providerType: 'qwen', model: '' }), 'qwen');
  assert.equal(sessionLockProviderKey({ providerType: 'qwen-image', model: 'qwen-image-3.5' }), 'qwen');
  assert.equal(sessionLockProviderLabel({ providerType: 'qwen', model: 'qwen-image-3.5' }), 'Qwen Image');
  assert.equal(sessionLockNoteText({ providerType: 'qwen', model: 'qwen-image-3.5' }), `🔒 ${tEn('sidebar.provider.locked', { provider: 'Qwen Image' })}`);
  // An OpenAI image chat is unchanged.
  assert.equal(sessionLockProviderKey({ providerType: 'openai', model: 'gpt-image-2' }), 'openai-image');
});
