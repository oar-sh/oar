// Which image provider a chat is on, for the composer (bootstrap.js), New
// Chat (journal-view.js, provider-model-picker.mjs) and the cost UI
// (openai-image-cost-ui.js). An OpenAI image chat is the `openai` provider on
// a gpt-image / dall-e model; a Qwen Image chat is the `qwen` provider, New
// Chat's `qwen-image` entry, and makes nothing but images. The files that
// call these sit at their size ceilings, so the branches live here. No DOM.
// (The Quality field of a Qwen model is hidden by image-composer-ui.js.)

import {
  QWEN_IMAGE_MODELS,
  QWEN_IMAGE_SIZE_PRESETS,
  isImageModelForProvider,
  isQwenImageModelId,
} from './openai-image-composer.mjs';

export const QWEN_PROVIDER_TYPE = 'qwen';
// New Chat's entry for a Qwen Image chat (bootstrap sends `qwen`).
export const QWEN_IMAGE_NEW_CHAT_PROVIDER = 'qwen-image';
export const QWEN_IMAGE_PROVIDER_LABEL = 'Qwen Image';

const lower = (value) => String(value || '').trim().toLowerCase();

/** Whether a provider word (`qwen`, New Chat's `qwen-image`) is Qwen Image. */
export function isQwenProviderType(providerType = '') {
  const value = lower(providerType);
  return value === QWEN_PROVIDER_TYPE || value === QWEN_IMAGE_NEW_CHAT_PROVIDER;
}

/**
 * The image provider whose rules a chat follows: 'qwen' for a Qwen chat,
 * else 'openai' (an OpenAI image model is an image model before its chat's
 * provider is known, as it always was).
 */
export function imageProviderFor(providerType = '') {
  return isQwenProviderType(providerType) ? QWEN_PROVIDER_TYPE : 'openai';
}

/** Whether `model` is an image model of the chat's provider (isImageModelForProvider). */
export function isComposerImageChat(providerType = '', model = '') {
  return isImageModelForProvider(imageProviderFor(providerType), model);
}

/** The model ids a Qwen chat offers (the catalog lists none of them). */
export function qwenImageModelIds() {
  return [...QWEN_IMAGE_MODELS];
}

/** "Qwen Image 3.5" for qwen-image-3.5; the id for anything else. */
export function qwenImageModelLabel(model = '') {
  const id = String(model || '').trim();
  const match = /^qwen-image-(.+)$/i.exec(id);
  return match ? `${QWEN_IMAGE_PROVIDER_LABEL} ${match[1]}` : id;
}

/** The composer's #model-select entries of a Qwen chat: [{ value, label }]. */
export function qwenModelSelectorOptions() {
  return qwenImageModelIds().map((value) => ({ value, label: qwenImageModelLabel(value) }));
}

/**
 * The model a Qwen chat stays locked to: its runtime model when that is a
 * Qwen model, else the default one. '' for any other chat.
 */
export function qwenSessionLockModel(providerType = '', runtimeModel = '') {
  if (!isQwenProviderType(providerType)) return '';
  return isQwenImageModelId(runtimeModel) ? String(runtimeModel).trim() : QWEN_IMAGE_MODELS[0];
}

/** The spend state of one image provider in GET /api/image-usage's answer: its `qwen` field for Qwen, else the top level. */
export function imageSpendForProvider(state = null, provider = 'openai') {
  if (!state) return null;
  return lower(provider) === QWEN_PROVIDER_TYPE ? (state.qwen || null) : state;
}

// ---- New Chat ---------------------------------------------------------------

/** Whether New Chat's provider makes images (it shows the Size row). */
export function isNewChatImageProvider(provider = '') {
  const value = lower(provider);
  return value === 'openai-image' || value === QWEN_IMAGE_NEW_CHAT_PROVIDER;
}

/** The provider type New Chat's choice is created as: `openai` for OpenAI Image, `qwen` for Qwen Image. */
export function newChatBootstrapProviderType(provider = '') {
  const value = lower(provider);
  if (value === 'openai-image') return 'openai';
  if (value === QWEN_IMAGE_NEW_CHAT_PROVIDER) return QWEN_PROVIDER_TYPE;
  return value;
}

/** The sizes New Chat's Size select lists for `model`. */
export function newChatImageSizes(model = '') {
  if (isQwenImageModelId(model)) return [...QWEN_IMAGE_SIZE_PRESETS];
  const value = lower(model).replace(/^openai\//, '');
  if (value.startsWith('dall-e-2')) return ['256x256', '512x512', '1024x1024'];
  if (value.startsWith('dall-e-3')) return ['1024x1024', '1792x1024', '1024x1792'];
  return ['auto', '1024x1024', '1536x1024', '1024x1536'];
}
