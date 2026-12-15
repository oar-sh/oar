import assert from 'node:assert/strict';
import test from 'node:test';

import { buildModelCatalogWithOpenAIProvider } from './sessions-routes.mjs';
import { parseOpenAISettingsUpdateRequest } from './settings-routes.mjs';

test('parses provider toggles without requiring an API key', () => {
  assert.deepEqual(
    parseOpenAISettingsUpdateRequest({ enabled: false, model: 'gpt-4o' }),
    {
      ok: true,
      remove: false,
      apiKey: '',
      enabled: false,
    },
  );
  assert.deepEqual(
    parseOpenAISettingsUpdateRequest({ enabled: true }),
    {
      ok: true,
      remove: false,
      apiKey: '',
      enabled: true,
    },
  );
});

test('baseUrl is only included when explicitly provided', () => {
  assert.deepEqual(
    parseOpenAISettingsUpdateRequest({ enabled: true }),
    {
      ok: true,
      remove: false,
      apiKey: '',
      enabled: true,
    },
  );
  assert.deepEqual(
    parseOpenAISettingsUpdateRequest({ baseUrl: 'https://proxy.example/v1' }),
    {
      ok: true,
      remove: false,
      apiKey: '',
      baseUrl: 'https://proxy.example/v1',
      enabled: undefined,
    },
  );
});

test('a model is taken and ignored: there is no default model', () => {
  for (const model of ['gpt-4o', 'bad model !!', '']) {
    assert.deepEqual(parseOpenAISettingsUpdateRequest({ model }), {
      ok: true,
      remove: false,
      apiKey: '',
      enabled: undefined,
    }, model);
  }
  assert.deepEqual(parseOpenAISettingsUpdateRequest({ remove: true, model: 'gpt-4o' }), {
    ok: true,
    remove: true,
    apiKey: '',
    enabled: false,
  });
});

test('saving a new API key enables OpenAI unless explicitly disabled', () => {
  assert.equal(parseOpenAISettingsUpdateRequest({ apiKey: 'sk-test' }).enabled, true);
  assert.equal(parseOpenAISettingsUpdateRequest({
    apiKey: 'sk-test',
    enabled: false,
  }).enabled, false);
});

test('OpenAI models are merged only when OpenAI API key is enabled', () => {
  const base = {
    models: ['claude-sonnet'],
    reasoningByModel: {},
    modelMetadataByModel: {},
  };

  assert.deepEqual(
    buildModelCatalogWithOpenAIProvider(base, {
      configured: false,
      enabled: false,
      model: 'gpt-4o',
      models: ['gpt-4o-mini'],
    }).models,
    ['claude-sonnet'],
  );

  const configuredButDisabled = buildModelCatalogWithOpenAIProvider(base, {
    configured: true,
    enabled: false,
    model: 'gpt-4o',
    models: ['gpt-4o-mini'],
  });
  assert.deepEqual(configuredButDisabled.models, ['claude-sonnet']);

  // An older settings object's model is no default: only the list is offered.
  const enabled = buildModelCatalogWithOpenAIProvider(base, {
    configured: true,
    enabled: true,
    model: 'gpt-4o',
    models: ['gpt-4o-mini'],
  });
  assert.deepEqual(enabled.models, ['gpt-4o-mini', 'claude-sonnet']);
  assert.equal(enabled.modelMetadataByModel['gpt-4o-mini'].provider, 'openai-byok');
  assert.deepEqual(enabled.reasoningByProvider.openai['gpt-4o-mini'], ['none']);
  assert.equal(enabled.modelMetadataByModel['gpt-4o'], undefined);
  assert.equal(enabled.defaultModel, undefined);
});

test('overlapping model IDs keep provider-specific reasoning capabilities', () => {
  const enabled = buildModelCatalogWithOpenAIProvider({
    models: ['gpt-5.4'],
    reasoningByModel: {
      'gpt-5.4': ['none', 'low', 'medium', 'high'],
    },
    modelMetadataByModel: {
      'gpt-5.4': { provider: 'github-copilot' },
    },
  }, {
    configured: true,
    enabled: true,
    model: 'gpt-5.4',
    models: ['gpt-5.4'],
  });

  assert.deepEqual(enabled.reasoningByProvider.github['gpt-5.4'], ['none', 'low', 'medium', 'high']);
  assert.deepEqual(enabled.reasoningByProvider.openai['gpt-5.4'], ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(enabled.modelMetadataByModel['gpt-5.4'].provider, 'github-copilot');
  assert.deepEqual(enabled.providersByModel['gpt-5.4'], ['github-copilot', 'openai-byok']);
});

test('overlapping models keep GitHub provider without explicit metadata', () => {
  const enabled = buildModelCatalogWithOpenAIProvider({
    models: ['gpt-5.4'],
    reasoningByModel: {
      'gpt-5.4': ['none'],
    },
    modelMetadataByModel: {},
  }, {
    configured: true,
    enabled: true,
    model: 'gpt-5.4',
    models: ['gpt-5.4'],
  });

  assert.deepEqual(enabled.providersByModel['gpt-5.4'], ['github-copilot', 'openai-byok']);
  assert.equal(enabled.modelMetadataByModel['gpt-5.4'].provider, 'github-copilot');
});

test('the Select Models save of the OpenAI tab: the models that are on and the switch', () => {
  assert.deepEqual(parseOpenAISettingsUpdateRequest({ enabledModels: ['gpt-4o'], autoEnableNew: false }), {
    ok: true,
    remove: false,
    apiKey: '',
    enabledModels: ['gpt-4o'],
    autoEnableNew: false,
    enabled: undefined,
  });
  assert.equal(parseOpenAISettingsUpdateRequest({ autoEnableNew: true }).ok, true);
  assert.equal(parseOpenAISettingsUpdateRequest({ autoEnableNew: 'yes' }).ok, false);
});

test('the catalog offers only the OpenAI models that are on', () => {
  const payload = buildModelCatalogWithOpenAIProvider(
    { models: ['auto', 'gpt-5.4-mini'], reasoningByModel: {} },
    { enabled: true, model: 'gpt-4o', models: ['gpt-4o', 'gpt-4.1'], availableModels: ['gpt-4o', 'gpt-4.1', 'o3-test'] },
  );
  assert.ok(payload.models.includes('gpt-4.1'));
  assert.equal(payload.models.includes('o3-test'), false);
});
