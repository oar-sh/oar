import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { MODEL_BRIDGE_PROVIDER_TYPES } from './model-bridge-providers.mjs';
import { bindingKeepsProviderModel, resolveBindingProviderType, SELF_BINDING_PROVIDER_TYPES } from './provider-routing.mjs';

const read = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('every provider OAR runs binds as itself, Codex included, with its model', () => {
  const named = ['openai', 'claude', 'cursor', 'grok', 'claude-cloud', 'deepseek', 'claude-api', ...MODEL_BRIDGE_PROVIDER_TYPES, 'gemini-plan', 'openai-codex'];
  for (const type of named) {
    for (const openAIEnabled of [true, false]) assert.equal(resolveBindingProviderType(type, { openAIEnabled }), type, `${type} ${openAIEnabled}`);
    assert.equal(bindingKeepsProviderModel(type), true, type);
  }
  assert.equal(resolveBindingProviderType(' OpenAI-Codex '), 'openai-codex');
  assert.equal(resolveBindingProviderType('github', { openAIEnabled: true }), 'github');
  assert.equal(bindingKeepsProviderModel('github'), false, 'Copilot\'s CLI picks its model');
  assert.ok(SELF_BINDING_PROVIDER_TYPES.has('openai-codex'));
});

test('an unknown or missing type gets the default: OpenAI BYOK when on, else Copilot', () => {
  for (const type of ['', null, undefined, 'nope', 'codex']) {
    assert.equal(resolveBindingProviderType(type, { openAIEnabled: true }), 'openai', String(type));
    assert.equal(resolveBindingProviderType(type, { openAIEnabled: false }), 'github', String(type));
    assert.equal(resolveBindingProviderType(type), 'github', String(type));
  }
  assert.equal(bindingKeepsProviderModel('nope'), false);
});

test('the runtime binding and its callers go through the lookup: a Codex chat is never rebound as `openai`', () => {
  const runtime = read('../server/server-runtime.mjs');
  const start = runtime.indexOf('function ensureRuntimeSessionBinding(');
  const binding = runtime.slice(start, runtime.indexOf('\nfunction bootstrapRuntimeSessionBindings(', start));
  assert.match(binding, /const resolvedProviderType = resolveBindingProviderType\(normalizedRequestedProviderType, \{ openAIEnabled: openAISettings\?\.enabled === true \}\);/);
  assert.match(binding, /bindingKeepsProviderModel\(resolvedProviderType\)/);
  // Compaction into a fresh chat binds it on the source row's own provider type.
  const compaction = read('../server/services/conversation-compaction-service.mjs');
  assert.match(compaction, /const rawProviderType = String\(sourceRuntime\?\.provider_type \|\| ''\)\.trim\(\)\.toLowerCase\(\);/);
  assert.match(compaction, /ensureRuntimeSessionBinding\(\s*targetConversationId,[\s\S]{0,200}assignConfiguredProvider: true,\s*providerType,/);
  // The SDK session import names no provider: an imported Copilot session stays Copilot's.
  const importer = read('../server/services/sdk-session-import-service.mjs');
  assert.match(importer, /ensureRuntimeSessionBinding\(sdkSessionId, null, updatedAt, sdkSessionId\);/);
});
