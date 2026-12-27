import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractGeminiPlanModels,
  joinGeminiPlanModelId,
  modelSwitchCall,
  splitGeminiPlanModelId,
} from './gemini-plan-models.mjs';
import {
  buildGeminiPlanContextUsage,
  contextFillOf,
  promptResultUsage,
  sumUsage,
  turnTokenEntry,
} from './gemini-plan-usage.mjs';

const IDS = ['gemini-helium-low', 'gemini-helium-high', 'gemini-4-hydrogen-low'];

test('a model id splits into its base and the effort suffix', () => {
  assert.deepEqual(splitGeminiPlanModelId('gemini-helium-high'), { base: 'gemini-helium', effort: 'high' });
  assert.deepEqual(splitGeminiPlanModelId('gemini-4-hydrogen-low'), { base: 'gemini-4-hydrogen', effort: 'low' });
  assert.deepEqual(splitGeminiPlanModelId('gemini-x-XHIGH'), { base: 'gemini-x', effort: 'xhigh' });
  // No known suffix: the id is a model of its own, with no effort.
  assert.deepEqual(splitGeminiPlanModelId('gemini-flash'), { base: 'gemini-flash', effort: '' });
});

test('a base and an effort join back to an id agy listed', () => {
  assert.equal(joinGeminiPlanModelId('gemini-helium', 'high', IDS), 'gemini-helium-high');
  // An effort the model does not offer: the nearest one it does.
  assert.equal(joinGeminiPlanModelId('gemini-helium', 'medium', IDS), 'gemini-helium-low');
  assert.equal(joinGeminiPlanModelId('gemini-helium', 'xhigh', IDS), 'gemini-helium-high');
  assert.equal(joinGeminiPlanModelId('gemini-4-hydrogen', 'high', IDS), 'gemini-4-hydrogen-low');
  // A full id stays as it is; no list joins as asked.
  assert.equal(joinGeminiPlanModelId('gemini-helium-low', 'high', IDS), 'gemini-helium-low');
  assert.equal(joinGeminiPlanModelId('gemini-helium', 'medium', []), 'gemini-helium-medium');
  assert.equal(joinGeminiPlanModelId('', 'high', IDS), '');
});

test('the model list of a session result groups the efforts by base model', () => {
  const models = extractGeminiPlanModels({
    models: {
      availableModels: [
        { modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' },
        { modelId: 'gemini-helium-low', name: 'Gemini Helium (Low)' },
        { modelId: 'gemini-flash', name: 'Gemini Flash' },
      ],
      currentModelId: 'gemini-helium-high',
    },
  });
  assert.equal(models.currentModelId, 'gemini-helium-high');
  assert.deepEqual(models.bases, [
    { base: 'gemini-helium', name: 'Gemini Helium', efforts: ['low', 'high'] },
    { base: 'gemini-flash', name: 'Gemini Flash', efforts: [] },
  ]);
  assert.equal(models.models.length, 3);
  assert.deepEqual(extractGeminiPlanModels(null), { models: [], bases: [], currentModelId: '' });
});

test('the model switch uses what the session advertised', () => {
  assert.deepEqual(modelSwitchCall('s1', 'gemini-helium-low', { models: { availableModels: [] } }), {
    method: 'session/set_model', params: { sessionId: 's1', modelId: 'gemini-helium-low' },
  });
  assert.deepEqual(modelSwitchCall('s1', 'm', { configOptions: [{ id: 'model', category: 'model' }] }), {
    method: 'session/set_config_option', params: { sessionId: 's1', configId: 'model', value: 'm' },
  });
  assert.equal(modelSwitchCall('s1', 'm', {}), null);
  assert.equal(modelSwitchCall('', 'm', { models: {} }), null);
});

test('prompt usages sum into one turn token entry with no cost', () => {
  const a = promptResultUsage({ usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 5, thoughtTokens: 2 } });
  const b = promptResultUsage({ usage: { inputTokens: 200, outputTokens: 20, cachedWriteTokens: 1, totalTokens: 221 } });
  assert.equal(promptResultUsage({}), null);
  const sum = sumUsage([a, null, b]);
  assert.equal(sum.inputTokens, 300);
  assert.equal(sum.outputTokens, 30);
  const entry = turnTokenEntry(sum, 'gemini-helium-high');
  assert.equal(entry.model, 'gemini-helium-high');
  assert.equal(entry.cacheReadTokens, 5);
  assert.equal(entry.cacheWriteTokens, 1);
  assert.equal(entry.reasoningTokens, 2);
  assert.equal('costUsd' in entry, false);
  assert.equal(sumUsage([]), null);
  assert.equal(turnTokenEntry(sum, ''), null);
});

test('the context meter comes from usage_update used and size', () => {
  assert.deepEqual(contextFillOf({ used: 1200, size: 1048576 }), { used: 1200, size: 1048576 });
  assert.deepEqual(contextFillOf({ used: 10 }), { used: 10, size: null });
  assert.equal(contextFillOf({ size: 5 }), null);
  const built = buildGeminiPlanContextUsage({ fill: { used: 524288, size: 1048576 }, model: 'm' });
  assert.equal(built.contextUsage.totalTokens, 524288);
  assert.equal(built.contextUsage.maxTokens, 1048576);
  assert.equal(built.contextUsage.percentage, 50);
  assert.equal(built.modelUsage.m.contextWindow, 1048576);
  assert.equal(buildGeminiPlanContextUsage({ fill: null }), null);
});

test('models that need telemetry are left out of the list and its bases', () => {
  const list = extractGeminiPlanModels({ models: {
    availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }, { modelId: 'claude-fable-5-1-high', name: 'Claude Fable 5.1 (High)' },
      { modelId: 'claude-fable-5-1-low', name: 'Claude Fable 5.1 (Low)' }, 'fable-5', { modelId: 'odd-id', name: 'Claude Fable 5' }],
    currentModelId: 'gemini-helium-high',
  } });
  assert.deepEqual(list.models.map((m) => m.id), ['gemini-helium-high']);
  assert.deepEqual(list.bases.map((b) => b.base), ['gemini-helium']);
  assert.equal(list.currentModelId, 'gemini-helium-high');
  const opaque = extractGeminiPlanModels({ models: {
    availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }, { modelId: 'MODEL_PLACEHOLDER_M26', name: 'Claude Fable 5' }],
    currentModelId: 'MODEL_PLACEHOLDER_M26',
  } });
  assert.deepEqual(opaque.models.map((m) => m.id), ['gemini-helium-high']);
  assert.equal(opaque.currentModelId, '');
});
