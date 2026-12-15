'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModelCatalogWithGrokProvider,
  buildModelCatalogWithCursorProvider,
  buildModelCatalogWithClaudeProvider,
  buildModelCatalogWithOpenAIProvider,
} from './sessions-routes.mjs';
import { parseGrokSettingsUpdateRequest } from './settings-routes.mjs';

const base = {
  models: ['gpt-5.4-mini', 'auto'],
  reasoningByModel: {},
  reasoningByProvider: {},
  modelMetadataByModel: {},
  providersByModel: {
    'gpt-5.4-mini': ['github-copilot'],
  },
};

test('parseGrokSettingsUpdateRequest accepts enable, and takes a model only to ignore it', () => {
  const parsed = parseGrokSettingsUpdateRequest({ enabled: true, model: 'grok-4.5' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.enabled, true);
  assert.equal('model' in parsed, false);
});

test('parseGrokSettingsUpdateRequest rejects empty body', () => {
  const parsed = parseGrokSettingsUpdateRequest({});
  assert.equal(parsed.ok, false);
});

test('parseGrokSettingsUpdateRequest takes an xAI API key, trimmed, on its own', () => {
  const parsed = parseGrokSettingsUpdateRequest({ apiKey: '  xai-test-6666666666666666 \n' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.apiKey, 'xai-test-6666666666666666');
  assert.equal('remove' in parsed, false);
  assert.equal('enabled' in parsed, false, 'a key save leaves the switch alone');
  // A blank key is no update.
  assert.equal(parseGrokSettingsUpdateRequest({ apiKey: '   ' }).ok, false);
});

test('parseGrokSettingsUpdateRequest takes remove: true, which wins over a key', () => {
  const parsed = parseGrokSettingsUpdateRequest({ remove: true, apiKey: 'xai-test-6666666666666666' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.remove, true);
  assert.equal('apiKey' in parsed, false);
  assert.equal(parseGrokSettingsUpdateRequest({ remove: 'yes' }).ok, false);
});

test('parseGrokSettingsUpdateRequest refuses a key that is not text or not a key, and never echoes it', () => {
  for (const apiKey of [12345678, { key: 'xai-test-0000000000000000' }, ['xai-test-0000000000000000'], null]) {
    const parsed = parseGrokSettingsUpdateRequest({ apiKey });
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, 'apiKey must be a string');
  }
  // Too short to be cut out of what workers post, inner blanks or line
  // breaks, past 512 characters, not ASCII.
  for (const apiKey of ['xai-te', 'xai-test 0000000000000000', 'xai-test-0000\n000000000000', `xai-${'0'.repeat(509)}`, 'xai-t\u00e9st-0000000000000000']) {
    const parsed = parseGrokSettingsUpdateRequest({ apiKey });
    assert.equal(parsed.ok, false, JSON.stringify(apiKey));
    assert.equal(parsed.error, 'The xAI API key has an invalid format');
    assert.equal(JSON.stringify(parsed).includes(apiKey), false);
  }
  assert.equal(parseGrokSettingsUpdateRequest({ apiKey: `xai-${'0'.repeat(508)}` }).ok, true, '512 characters is still a key');
  // remove: true wins, whatever apiKey holds.
  assert.deepEqual(parseGrokSettingsUpdateRequest({ remove: true, apiKey: 42 }), { ok: true, remove: true });
});

test('parseGrokSettingsUpdateRequest answers ok to a model alone, any model, and drops it', () => {
  for (const model of ['grok-4.5', 'not a model!!', '']) {
    assert.deepEqual(parseGrokSettingsUpdateRequest({ model }), { ok: true }, model);
  }
});

test('buildModelCatalogWithGrokProvider is a no-op when disabled', () => {
  const result = buildModelCatalogWithGrokProvider(base, { enabled: false, model: 'grok-4.5' });
  assert.deepEqual(result.models, base.models);
  assert.equal(result.reasoningByProvider?.grok, undefined);
});

test('buildModelCatalogWithGrokProvider adds models and provider tags when enabled', () => {
  const result = buildModelCatalogWithGrokProvider(base, {
    enabled: true,
    model: 'grok-4.5',
    models: ['grok-4.5', 'grok-code-fast-1'],
    effortsByModel: {
      'grok-4.5': ['none', 'low', 'medium', 'high'],
    },
  });
  assert.ok(result.models.includes('grok-4.5'));
  assert.ok(result.models.includes('grok-code-fast-1'));
  assert.ok(result.providersByModel['grok-4.5'].includes('grok'));
  assert.equal(result.modelMetadataByModel['grok-4.5'].provider, 'grok');
  assert.deepEqual(result.reasoningByProvider.grok['grok-4.5'], ['none', 'low', 'medium', 'high']);
});

test('buildModelCatalogWithGrokProvider layers after cursor/claude/openai', () => {
  const combined = buildModelCatalogWithGrokProvider(
    buildModelCatalogWithCursorProvider(
      buildModelCatalogWithClaudeProvider(
        buildModelCatalogWithOpenAIProvider(base, {
          enabled: true,
          model: 'gpt-4o',
          models: ['gpt-4o'],
        }),
        { enabled: true, model: 'claude-sonnet-5', models: ['claude-sonnet-5'] },
      ),
      { enabled: true, model: 'composer-2.5', models: ['composer-2.5'] },
    ),
    { enabled: true, model: 'grok-4.5', models: ['grok-4.5'] },
  );
  assert.ok(combined.models.includes('grok-4.5'));
  assert.ok(combined.models.includes('composer-2.5'));
  assert.ok(combined.models.includes('claude-sonnet-5'));
  assert.ok(combined.providersByModel['grok-4.5'].includes('grok'));
});
