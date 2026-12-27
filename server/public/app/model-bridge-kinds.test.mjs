import test from 'node:test';
import assert from 'node:assert/strict';

import { MODEL_BRIDGE_KINDS, MODEL_BRIDGE_KIND_LABELS, isModelBridgeKind, modelBridgeCatalogKind } from './model-bridge-kinds.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES } from '../../../shared/model-bridge-providers.mjs';
import { PIPELINE_WINDOW_PROVIDERS as BROWSER_WINDOW } from './pipeline-properties-panel.mjs';
import { PIPELINE_WINDOW_PROVIDERS as SERVER_WINDOW } from '../../services/pipeline-executors.mjs';

test('the browser mirror lists the same bridge kinds as shared/model-bridge-providers.mjs, each with a label', () => {
  assert.deepEqual([...MODEL_BRIDGE_KINDS], [...MODEL_BRIDGE_PROVIDER_TYPES]);
  assert.deepEqual(Object.keys(MODEL_BRIDGE_KIND_LABELS).sort(), [...MODEL_BRIDGE_PROVIDER_TYPES].sort());
  assert.equal(MODEL_BRIDGE_KIND_LABELS.gemini, 'Gemini API');
});

test('isModelBridgeKind knows the bridge kinds and nothing else', () => {
  assert.equal(isModelBridgeKind('gemini'), true);
  assert.equal(isModelBridgeKind(' OpenAI-API '), true);
  for (const other of ['gemini-plan', 'claude', 'claude-api', 'openai', '', null, undefined]) {
    assert.equal(isModelBridgeKind(other), false, String(other));
  }
});

test('modelBridgeCatalogKind: a Codex chat takes the openai-api catalog, every other provider its own', () => {
  assert.equal(modelBridgeCatalogKind('openai-codex'), 'openai-api');
  assert.equal(modelBridgeCatalogKind(' OpenAI-Codex '), 'openai-api');
  for (const own of ['openai-api', 'gemini', 'gemini-plan', 'github', 'openai', 'claude']) assert.equal(modelBridgeCatalogKind(own), own);
  assert.equal(modelBridgeCatalogKind(null), '');
});

test('the pipeline panel window list matches the executor one, bridge kinds included', () => {
  assert.deepEqual([...BROWSER_WINDOW], [...SERVER_WINDOW]);
  assert.ok(BROWSER_WINDOW.includes('gemini'));
});
