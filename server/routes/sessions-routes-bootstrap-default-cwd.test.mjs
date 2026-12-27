import test from 'node:test';
import assert from 'node:assert/strict';

import { buildModelCatalogWithOpenAIProvider } from './sessions-routes.mjs';
import {
  parseOpenAISettingsUpdateRequest,
  parseDefaultSessionWorkspaceRootUpdateRequest,
} from './settings-routes.mjs';
import { BOOTSTRAP_WINDOW_PROVIDERS, bootstrapWindowPreference, resolveBootstrapModelSelection } from './conversation-bootstrap-routes.mjs';
import { PIPELINE_WINDOW_PROVIDERS } from '../services/pipeline-executors.mjs';
import { normalizePreferredReasoningEffort } from './sessions-helpers.mjs';

test('parseOpenAISettingsUpdateRequest accepts save and remove requests, without a model', () => {
  assert.deepEqual(parseOpenAISettingsUpdateRequest({
    apiKey: 'sk-test',
    model: 'gpt-4o',
  }), {
    ok: true,
    remove: false,
    apiKey: 'sk-test',
    enabled: true,
  });
  assert.deepEqual(parseOpenAISettingsUpdateRequest({
    remove: true,
    model: 'gpt-4o',
  }), {
    ok: true,
    remove: true,
    apiKey: '',
    enabled: false,
  });
});

test('buildModelCatalogWithOpenAIProvider prepends configured model without exposing a key', () => {
  const payload = buildModelCatalogWithOpenAIProvider({
    models: ['gpt-5.4-mini'],
    defaultModel: 'gpt-5.4-mini',
    reasoningByModel: {
      'gpt-5.4-mini': ['none'],
      'gpt-5.4': ['none', 'low', 'medium', 'high'],
    },
  }, {
    configured: true,
    enabled: true,
    model: 'gpt-4o',
    models: ['gpt-4o', 'gpt-5.4', 'o3-pro'],
    apiKey: 'sk-secret',
  });
  assert.deepEqual(payload.models, ['gpt-4o', 'gpt-5.4', 'o3-pro', 'gpt-5.4-mini']);
  assert.equal(payload.defaultModel, 'gpt-5.4-mini');
  assert.deepEqual(payload.reasoningByModel['gpt-4o'], ['none']);
  assert.deepEqual(payload.reasoningByModel['gpt-5.4'], ['none', 'low', 'medium', 'high']);
  assert.deepEqual(payload.reasoningByProvider.openai['gpt-5.4'], ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(payload.reasoningByProvider.github['gpt-5.4'], ['none', 'low', 'medium', 'high']);
  assert.deepEqual(payload.reasoningByModel['o3-pro'], ['none']);
  assert.equal(JSON.stringify(payload).includes('sk-secret'), false);
});

test('resolveBootstrapModelSelection prefers requested model when supported', () => {
  const selected = resolveBootstrapModelSelection({
    requestedModel: 'gpt-5.4-mini',
    modelState: { models: ['gpt-5.4-mini', 'claude-4-sonnet'], currentModel: 'claude-4-sonnet' },
  });
  assert.equal(selected, 'gpt-5.4-mini');
});

test('resolveBootstrapModelSelection picks no current or default model for one the catalogue does not list', () => {
  const unlisted = resolveBootstrapModelSelection({
    requestedModel: 'unknown-model',
    modelState: { models: ['gpt-5.4-mini'], currentModel: 'gpt-5.4-mini', defaultModel: 'gpt-5.4-mini' },
  });
  assert.equal(unlisted, '');
  assert.equal(resolveBootstrapModelSelection({ requestedModel: '', modelState: { models: [], currentModel: 'gpt-5.4-mini' } }), '');
});

// platform-agnostic: request parsing only reads the body alias and hands the
// path on untouched; validation against the filesystem happens elsewhere.
test('parseDefaultSessionWorkspaceRootUpdateRequest reads supported body aliases', () => {
  const parsed = parseDefaultSessionWorkspaceRootUpdateRequest({
    default_session_workspace_root_path: 'C:\\dev\\project',
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.clearRequested, false);
  assert.equal(parsed.rootPath, 'C:\\dev\\project');
});

test('parseDefaultSessionWorkspaceRootUpdateRequest supports explicit clear', () => {
  const parsed = parseDefaultSessionWorkspaceRootUpdateRequest({ clear: true });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.clearRequested, true);
  assert.equal(parsed.rootPath, '');
});

test('parseDefaultSessionWorkspaceRootUpdateRequest rejects missing payload value', () => {
  const parsed = parseDefaultSessionWorkspaceRootUpdateRequest({});
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'Missing rootPath');
});

test('normalizePreferredReasoningEffort trims and lowercases the value', () => {
  assert.equal(normalizePreferredReasoningEffort(' HIGH '), 'high');
  assert.equal(normalizePreferredReasoningEffort(''), '');
  assert.equal(normalizePreferredReasoningEffort(null), '');
});

test('the bootstrap keeps a pipeline executor\'s auto-compact window only for a provider that applies it', () => {
  assert.deepEqual([...BOOTSTRAP_WINDOW_PROVIDERS], [...PIPELINE_WINDOW_PROVIDERS], 'the providers the executors ask for');
  for (const provider of PIPELINE_WINDOW_PROVIDERS) {
    assert.deepEqual(bootstrapWindowPreference({ autoCompactWindow: 500000 }, provider), { autoCompactWindow: 500000 }, provider);
  }
  // An executor that names no provider asks anyway; Copilot and the others keep none.
  // A Codex chat compacts at its own cap (codex-config.mjs): no window kept.
  for (const provider of ['github', 'openai', 'cursor', 'grok', 'claude-cloud', 'openai-codex', '']) {
    assert.deepEqual(bootstrapWindowPreference({ autoCompactWindow: 500000 }, provider), {}, provider);
  }
  for (const body of [{}, null, { autoCompactWindow: 0 }, { autoCompactWindow: -1 }, { autoCompactWindow: 'many' }]) {
    assert.deepEqual(bootstrapWindowPreference(body, 'claude'), {}, JSON.stringify(body));
  }
});
