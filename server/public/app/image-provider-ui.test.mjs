import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QWEN_IMAGE_NEW_CHAT_PROVIDER,
  imageProviderFor,
  imageSpendForProvider,
  isComposerImageChat,
  isNewChatImageProvider,
  isQwenProviderType,
  newChatBootstrapProviderType,
  newChatImageSizes,
  qwenImageModelIds,
  qwenImageModelLabel,
  qwenModelSelectorOptions,
  qwenSessionLockModel,
} from './image-provider-ui.mjs';
import { QWEN_IMAGE_SIZE_PRESETS } from './openai-image-composer.mjs';

test('a chat\'s image provider: qwen for a Qwen chat, else openai', () => {
  assert.equal(isQwenProviderType('qwen'), true);
  assert.equal(isQwenProviderType(' Qwen-Image '), true);
  assert.equal(isQwenProviderType('openai'), false);
  assert.equal(imageProviderFor('qwen'), 'qwen');
  assert.equal(imageProviderFor('openai'), 'openai');
  // Before a chat's provider is known an OpenAI image model is still one.
  assert.equal(imageProviderFor(''), 'openai');
  assert.equal(isComposerImageChat('qwen', 'qwen-image-3.5'), true);
  assert.equal(isComposerImageChat('openai', 'gpt-image-2'), true);
  assert.equal(isComposerImageChat('github', 'gpt-image-2'), true);
  assert.equal(isComposerImageChat('openai', 'qwen-image-3.5'), false);
  assert.equal(isComposerImageChat('qwen', 'gpt-image-2'), false);
  assert.equal(isComposerImageChat('openai', 'gpt-5.4'), false);
});

test('a Qwen chat\'s models and its lock', () => {
  assert.deepEqual(qwenImageModelIds(), ['qwen-image-3.5']);
  assert.equal(qwenImageModelLabel('qwen-image-3.5'), 'Qwen Image 3.5');
  assert.equal(qwenImageModelLabel('other'), 'other');
  assert.deepEqual(qwenModelSelectorOptions(), [{ value: 'qwen-image-3.5', label: 'Qwen Image 3.5' }]);
  assert.equal(qwenSessionLockModel('qwen', 'qwen-image-3.5'), 'qwen-image-3.5');
  assert.equal(qwenSessionLockModel('qwen', ''), 'qwen-image-3.5');
  assert.equal(qwenSessionLockModel('qwen', 'gpt-image-2'), 'qwen-image-3.5');
  assert.equal(qwenSessionLockModel('openai', 'gpt-image-2'), '');
});

test('the spend state of each provider: Qwen\'s `qwen`, OpenAI\'s the top level', () => {
  const state = { capUsd: 5, spentUsd: 1, qwen: { capUsd: 2, spentUsd: 0.5 } };
  assert.equal(imageSpendForProvider(state, 'openai'), state);
  assert.equal(imageSpendForProvider(state, 'qwen'), state.qwen);
  assert.equal(imageSpendForProvider({ capUsd: 5 }, 'qwen'), null);
  assert.equal(imageSpendForProvider(null, 'openai'), null);
});

test('New Chat: the image providers, what they start as, and their sizes', () => {
  assert.equal(QWEN_IMAGE_NEW_CHAT_PROVIDER, 'qwen-image');
  assert.equal(isNewChatImageProvider('openai-image'), true);
  assert.equal(isNewChatImageProvider('qwen-image'), true);
  assert.equal(isNewChatImageProvider('openai'), false);
  assert.equal(newChatBootstrapProviderType('openai-image'), 'openai');
  assert.equal(newChatBootstrapProviderType('qwen-image'), 'qwen');
  assert.equal(newChatBootstrapProviderType('claude'), 'claude');
  assert.deepEqual(newChatImageSizes('qwen-image-3.5'), [...QWEN_IMAGE_SIZE_PRESETS]);
  assert.deepEqual(newChatImageSizes('dall-e-2'), ['256x256', '512x512', '1024x1024']);
  assert.deepEqual(newChatImageSizes('openai/dall-e-3'), ['1024x1024', '1792x1024', '1024x1792']);
  assert.deepEqual(newChatImageSizes('gpt-image-2'), ['auto', '1024x1024', '1536x1024', '1024x1536']);
});
