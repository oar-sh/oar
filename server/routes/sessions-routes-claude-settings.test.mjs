import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildModelCatalogWithClaudeProvider,
  buildModelCatalogWithOpenAIProvider,
} from './sessions-routes.mjs';
import {
  parseClaudeSettingsUpdateRequest,
  claudeAttributionSettingsFields,
} from './settings-routes.mjs';
import { buildConversationMessages } from './sessions-helpers.mjs';
import {
  parseWorkspaceRootAttributionUpdate,
  buildWorkspaceRootAttributionPayload,
} from './conversation-read-routes.mjs';
import { claudeBackgroundCommandLimitSettingsFields } from '../../shared/claude-background-command-limit.mjs';
import { safetyCheckTimeoutSettingsFields } from '../../shared/question-timeout.mjs';

test('the provider parsers pass the Select Models switch on', async () => {
  const { parseCursorSettingsUpdateRequest, parseGrokSettingsUpdateRequest } = await import('./settings-routes.mjs');
  assert.deepEqual(parseClaudeSettingsUpdateRequest({ autoEnableNew: false }), { ok: true, autoEnableNew: false });
  assert.deepEqual(parseGrokSettingsUpdateRequest({ enabledModels: [], autoEnableNew: true }), { ok: true, enabledModels: [], autoEnableNew: true });
  assert.equal(parseCursorSettingsUpdateRequest({ autoEnableNew: true }).autoEnableNew, true);
  // Anything but a boolean is not a switch.
  assert.equal(parseClaudeSettingsUpdateRequest({ autoEnableNew: 'true' }).ok, false);
});

test('parseClaudeSettingsUpdateRequest requires at least one field', () => {
  assert.equal(parseClaudeSettingsUpdateRequest({}).ok, false);
  assert.equal(parseClaudeSettingsUpdateRequest({ enabled: true }).ok, true);
  assert.equal(parseClaudeSettingsUpdateRequest({ model: 'claude-sonnet-5' }).ok, true);
  assert.equal(parseClaudeSettingsUpdateRequest({ models: ['claude-opus-5'] }).ok, true);
});

test('parseClaudeSettingsUpdateRequest takes a model and ignores it: there is no default model', () => {
  for (const model of ['claude-opus-5[1m]', 'bad model !!', '']) {
    const result = parseClaudeSettingsUpdateRequest({ model });
    assert.equal(result.ok, true, model);
    assert.equal('model' in result, false, model);
  }
  assert.deepEqual(parseClaudeSettingsUpdateRequest({ enabled: true, model: 'claude-sonnet-5' }), { ok: true, enabled: true });
});

test('parseClaudeSettingsUpdateRequest accepts an enabledModels selection', () => {
  const result = parseClaudeSettingsUpdateRequest({ enabledModels: ['claude-sonnet-5', 'claude-opus-5[1m]'] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.enabledModels, ['claude-sonnet-5', 'claude-opus-5[1m]']);
});

test('parseClaudeSettingsUpdateRequest clamps and snaps the background command limit', () => {
  assert.deepEqual(parseClaudeSettingsUpdateRequest({ backgroundCommandLimitMinutes: 240 }), { ok: true, backgroundCommandLimitMinutes: 240 });
  assert.equal(parseClaudeSettingsUpdateRequest({ backgroundCommandLimitMinutes: 5 }).backgroundCommandLimitMinutes, 30);
  assert.equal(parseClaudeSettingsUpdateRequest({ backgroundCommandLimitMinutes: 1000 }).backgroundCommandLimitMinutes, 480);
  assert.equal(parseClaudeSettingsUpdateRequest({ backgroundCommandLimitMinutes: 100 }).backgroundCommandLimitMinutes, 90);
  assert.equal(parseClaudeSettingsUpdateRequest({ backgroundCommandLimitMinutes: '150' }).backgroundCommandLimitMinutes, 150);
  assert.equal('backgroundCommandLimitMinutes' in parseClaudeSettingsUpdateRequest({ enabled: true }), false);
});

test('parseClaudeSettingsUpdateRequest rejects a background command limit that is not a number', () => {
  for (const backgroundCommandLimitMinutes of ['abc', null, '', true, {}]) {
    const result = parseClaudeSettingsUpdateRequest({ enabled: true, backgroundCommandLimitMinutes });
    assert.equal(result.ok, false, String(backgroundCommandLimitMinutes));
    assert.match(result.error, /backgroundCommandLimitMinutes must be a number/);
  }
});

test('claudeBackgroundCommandLimitSettingsFields reports the value with its bounds', () => {
  assert.deepEqual(claudeBackgroundCommandLimitSettingsFields({ backgroundCommandLimitMinutes: 300 }), {
    backgroundCommandLimitMinutes: 300,
    backgroundCommandLimitMinMinutes: 30,
    backgroundCommandLimitMaxMinutes: 480,
    backgroundCommandLimitStepMinutes: 30,
    backgroundCommandLimitDefaultMinutes: 120,
  });
  assert.equal(claudeBackgroundCommandLimitSettingsFields({}).backgroundCommandLimitMinutes, 120);
  assert.equal(claudeBackgroundCommandLimitSettingsFields(null).backgroundCommandLimitMinutes, 120);
});

test('claude catalog is unchanged when the provider is disabled', () => {
  const base = { models: ['gpt-5.4-mini'], providersByModel: {}, reasoningByModel: {} };
  const result = buildModelCatalogWithClaudeProvider(base, { enabled: false, model: 'claude-sonnet-5' });
  assert.deepEqual(result.models, ['gpt-5.4-mini']);
  assert.deepEqual(result.providersByModel, {});
});

test('claude catalog appends models with the claude provider id', () => {
  const base = {
    models: ['auto', 'gpt-5.4-mini'],
    providersByModel: { 'gpt-5.4-mini': ['github-copilot'] },
    reasoningByModel: { 'gpt-5.4-mini': ['medium'] },
    reasoningByProvider: { github: { 'gpt-5.4-mini': ['medium'] } },
    modelMetadataByModel: {},
  };
  const result = buildModelCatalogWithClaudeProvider(base, {
    enabled: true,
    model: 'claude-sonnet-5',
    models: ['claude-sonnet-5', 'claude-opus-5'],
  });
  assert.ok(result.models.includes('claude-sonnet-5'));
  assert.ok(result.models.includes('claude-opus-5'));
  assert.deepEqual(result.providersByModel['claude-sonnet-5'], ['claude']);
  assert.deepEqual(result.providersByModel['claude-opus-5'], ['claude']);
  assert.equal(result.modelMetadataByModel['claude-sonnet-5'].provider, 'claude');
  // Without discovered effort metadata every level is offered (the SDK
  // silently downgrades unsupported ones), including the derived ultracode
  // tier the full ladder's xhigh implies.
  assert.deepEqual(
    result.reasoningByProvider.claude['claude-sonnet-5'],
    ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
  );
  // Existing entries untouched.
  assert.deepEqual(result.providersByModel['gpt-5.4-mini'], ['github-copilot']);
  assert.deepEqual(result.reasoningByProvider.github, { 'gpt-5.4-mini': ['medium'] });
});

test('claude catalog uses discovered per-model effort levels and gates ultracode on xhigh', () => {
  const base = { models: [], providersByModel: {}, reasoningByModel: {}, modelMetadataByModel: {} };
  const result = buildModelCatalogWithClaudeProvider(base, {
    enabled: true,
    model: 'claude-sonnet-5',
    models: ['claude-sonnet-5', 'claude-haiku-4-5-20251001'],
    effortsByModel: {
      'claude-sonnet-5': ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      'claude-haiku-4-5-20251001': ['none', 'low', 'medium', 'high'],
    },
  });
  // xhigh-capable: the derived ultracode tier tops the ladder.
  assert.deepEqual(
    result.reasoningByProvider.claude['claude-sonnet-5'],
    ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultracode'],
  );
  // Not xhigh-capable: no ultracode.
  assert.deepEqual(
    result.reasoningByProvider.claude['claude-haiku-4-5-20251001'],
    ['none', 'low', 'medium', 'high'],
  );
  assert.deepEqual(
    result.reasoningByModel['claude-haiku-4-5-20251001'],
    ['none', 'low', 'medium', 'high'],
  );
});

test('claude catalog folds [1m] variants into the base model as a long_context tier', () => {
  const base = { models: [], providersByModel: {}, reasoningByModel: {}, modelMetadataByModel: {} };
  const result = buildModelCatalogWithClaudeProvider(base, {
    enabled: true,
    model: 'claude-sonnet-5',
    models: ['claude-sonnet-5', 'claude-opus-5', 'claude-opus-5[1m]'],
  });
  assert.ok(result.models.includes('claude-opus-5'));
  assert.ok(!result.models.includes('claude-opus-5[1m]'), '[1m] ids must not be separate composer entries');
  assert.equal(result.providersByModel['claude-opus-5[1m]'], undefined);
  assert.equal(result.modelMetadataByModel['claude-opus-5'].longContextLimitTokens, 1000000);
  assert.equal(result.modelMetadataByModel['claude-opus-5'].defaultContextLimitTokens, 200000);
  // Models without a discovered [1m] variant get no long_context tier.
  assert.equal(result.modelMetadataByModel['claude-sonnet-5'].longContextLimitTokens, undefined);
});

test('claude catalog reports the context tiers the enabled ids actually provide', () => {
  const base = { models: [], providersByModel: {}, reasoningByModel: {}, modelMetadataByModel: {} };
  const result = buildModelCatalogWithClaudeProvider(base, {
    enabled: true,
    model: 'claude-sonnet-5',
    models: ['claude-sonnet-5', 'claude-opus-5[1m]', 'claude-fable-5', 'claude-fable-5[1m]'],
  });
  const tierValues = (modelId) => (result.claudeContextTiersByModel[modelId] || []).map((tier) => tier.value);
  assert.deepEqual(tierValues('claude-sonnet-5'), ['default']);
  // No plain "claude-opus-5" in the catalog, so the SDK cannot run it at the
  // default window even though Copilot serves that id with two tiers.
  assert.deepEqual(tierValues('claude-opus-5'), ['long_context']);
  assert.deepEqual(tierValues('claude-fable-5'), ['default', 'long_context']);
});

test('claude catalog surfaces the base model when only the [1m] variant is enabled', () => {
  const base = { models: [], providersByModel: {}, reasoningByModel: {}, modelMetadataByModel: {} };
  const result = buildModelCatalogWithClaudeProvider(base, {
    enabled: true,
    model: 'claude-sonnet-5',
    models: ['claude-opus-5[1m]'],
    effortsByModel: {
      'claude-opus-5[1m]': ['none', 'low', 'medium'],
    },
  });
  assert.ok(result.models.includes('claude-opus-5'));
  assert.ok(!result.models.includes('claude-opus-5[1m]'));
  assert.deepEqual(result.providersByModel['claude-opus-5'], ['claude']);
  assert.equal(result.modelMetadataByModel['claude-opus-5'].longContextLimitTokens, 1000000);
  // Effort metadata discovered for the variant applies to the base entry.
  assert.deepEqual(result.reasoningByProvider.claude['claude-opus-5'], ['none', 'low', 'medium']);
});

test('claude catalog composes with the openai catalog', () => {
  const base = {
    models: ['gpt-5.4-mini'],
    providersByModel: {},
    reasoningByModel: {},
    modelMetadataByModel: {},
  };
  const withOpenAI = buildModelCatalogWithOpenAIProvider(base, {
    enabled: true,
    models: ['gpt-4o'],
  });
  const combined = buildModelCatalogWithClaudeProvider(withOpenAI, {
    enabled: true,
    models: ['claude-sonnet-5'],
  });
  assert.ok(combined.models.includes('gpt-4o'));
  assert.ok(combined.models.includes('claude-sonnet-5'));
  assert.deepEqual(combined.providersByModel['claude-sonnet-5'], ['claude']);
  assert.ok(combined.providersByModel['gpt-4o'].includes('openai-byok'));
  assert.ok(combined.reasoningByProvider.openai);
  assert.ok(combined.reasoningByProvider.claude);
});

test('buildConversationMessages attaches per-message subagentRuns', () => {
  const messages = buildConversationMessages({
    dbMessages: [
      { id: 'resp-1', role: 'assistant', text: 'done', timestamp: '2026-07-31T00:00:00Z' },
      { id: 'user-1', role: 'user', text: 'hi', timestamp: '2026-07-30T23:59:00Z' },
    ],
    subagentRunsByMessageId: new Map([
      ['resp-1', [{ subagentRunId: 'run-1', displayName: 'Explore', status: 'completed', parentSubagentId: null }]],
    ]),
  });
  const assistant = messages.find((message) => message.id === 'resp-1');
  assert.ok(assistant);
  assert.equal(assistant.subagentRuns.length, 1);
  assert.equal(assistant.subagentRuns[0].subagentRunId, 'run-1');
  const user = messages.find((message) => message.id === 'user-1');
  assert.deepEqual(user.subagentRuns ?? [], []);
});

test('buildConversationMessages attaches per-message workflowRuns', () => {
  const digest = {
    runId: 'wf_1',
    workflowName: 'code-review',
    status: 'completed',
    agentCount: 2,
    totalTokens: 321498,
    durationMs: 927637,
    phases: [{ index: 1, title: 'Review' }],
    logs: [],
    agents: [{ index: 1, label: 'review:logic', state: 'done' }],
    agentsOmitted: 0,
  };
  const messages = buildConversationMessages({
    dbMessages: [
      { id: 'resp-1', role: 'assistant', text: 'The workflow finished.', timestamp: '2026-08-17T00:00:00Z' },
      { id: 'user-1', role: 'user', text: 'hi', timestamp: '2026-08-16T23:59:00Z' },
    ],
    workflowRunsByMessageId: new Map([['resp-1', [digest]]]),
  });
  const assistant = messages.find((message) => message.id === 'resp-1');
  assert.ok(assistant);
  assert.deepEqual(assistant.workflowRuns, [digest], 'the digest serves untouched on its message');
  const user = messages.find((message) => message.id === 'user-1');
  assert.deepEqual(user.workflowRuns ?? [], [], 'user rows never carry workflow cards');
});

test('buildConversationMessages prefers a transcript message\'s own workflowRuns, with the map as fallback', () => {
  const transcriptDigest = { runId: 'wf_transcript', status: 'completed', agents: [], phases: [], logs: [] };
  const mapDigest = { runId: 'wf_map', status: 'completed', agents: [], phases: [], logs: [] };
  const messages = buildConversationMessages({
    transcriptMessages: [
      { id: 'resp-1', role: 'assistant', text: 'own runs', timestamp: '2026-08-17T00:00:00Z', workflowRuns: [transcriptDigest] },
      { id: 'resp-2', role: 'assistant', text: 'map runs', timestamp: '2026-08-17T00:01:00Z' },
    ],
    workflowRunsByMessageId: new Map([
      ['resp-1', [mapDigest]],
      ['resp-2', [mapDigest]],
    ]),
  });
  assert.equal(messages.find((message) => message.id === 'resp-1').workflowRuns[0].runId, 'wf_transcript');
  assert.equal(messages.find((message) => message.id === 'resp-2').workflowRuns[0].runId, 'wf_map');
});

test('parseClaudeSettingsUpdateRequest takes the attribution mode and refuses junk', () => {
  assert.deepEqual(parseClaudeSettingsUpdateRequest({ attributionMode: 'vanilla' }), { ok: true, attributionMode: 'vanilla' });
  assert.deepEqual(parseClaudeSettingsUpdateRequest({ attributionMode: ' OFF ' }), { ok: true, attributionMode: 'off' });
  const bad = parseClaudeSettingsUpdateRequest({ attributionMode: 'anthropic' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Invalid Claude attribution mode \(one of oar, vanilla, off\)/);
});

test('claudeAttributionSettingsFields says what commits of the first model that is on will carry', () => {
  const fields = claudeAttributionSettingsFields({ models: ['claude-fable-5-1[1m]', 'claude-sonnet-5'], attributionMode: 'oar' });
  assert.equal(fields.attributionMode, 'oar');
  assert.deepEqual(fields.attributionModes, ['oar', 'vanilla', 'off']);
  assert.equal(fields.attributionExample, 'Co-authored-by: Open Agent Relay (Claude Fable 5.1) <no-reply@oar.sh>');
  assert.equal(claudeAttributionSettingsFields({ model: 'claude-sonnet-5', models: [] }).attributionExample,
    'Co-authored-by: Open Agent Relay (Claude) <no-reply@oar.sh>', 'no model on: no model named');
  assert.equal(claudeAttributionSettingsFields({}).attributionMode, 'oar', 'absent means oar');
  assert.equal(claudeAttributionSettingsFields({ attributionMode: 'junk' }).attributionMode, 'oar');
});

test('a folder attribution update takes a mode or null, and refuses the rest', () => {
  assert.deepEqual(parseWorkspaceRootAttributionUpdate({ path: '/home/dev/demo', attributionMode: 'off' }), { ok: true, path: '/home/dev/demo', attributionMode: 'off' });
  assert.deepEqual(parseWorkspaceRootAttributionUpdate({ path: ' /home/dev/demo ', attributionMode: null }), { ok: true, path: '/home/dev/demo', attributionMode: null });
  assert.equal(parseWorkspaceRootAttributionUpdate({ path: '/home/dev/demo', attributionMode: '' }).attributionMode, null);
  assert.match(parseWorkspaceRootAttributionUpdate({ attributionMode: 'off' }).error, /Missing path/);
  assert.match(parseWorkspaceRootAttributionUpdate({ path: '/home/dev/demo' }).error, /Missing attributionMode/);
  assert.match(parseWorkspaceRootAttributionUpdate({ path: '/home/dev/demo', attributionMode: 'anthropic' }).error, /Invalid attribution mode/);
});

test('the folder payload resolves the effective mode and the example trailer', () => {
  const inherited = buildWorkspaceRootAttributionPayload({ path: '/home/dev/demo', folderMode: null, providerMode: 'oar', model: 'claude-opus-5-5[1m]' });
  assert.equal(inherited.attributionMode, null);
  assert.equal(inherited.effectiveMode, 'oar');
  assert.equal(inherited.attributionExample, 'Co-authored-by: Open Agent Relay (Claude Opus 5.5) <no-reply@oar.sh>');
  const overridden = buildWorkspaceRootAttributionPayload({ path: '/home/dev/demo', folderMode: 'off', providerMode: 'oar' });
  assert.equal(overridden.effectiveMode, 'off');
  assert.equal(overridden.attributionExample, '');
  const vanilla = buildWorkspaceRootAttributionPayload({ path: '/home/dev/demo', folderMode: 'vanilla', providerMode: 'off' });
  assert.equal(vanilla.effectiveMode, 'vanilla');
  assert.equal(vanilla.attributionExample, null);
});

test('parseClaudeSettingsUpdateRequest takes the Safety check timeout in whole minutes, 0 … 480, and refuses junk', () => {
  assert.deepEqual(parseClaudeSettingsUpdateRequest({ safetyCheckTimeoutMinutes: 10 }), { ok: true, safetyCheckTimeoutMinutes: 10 });
  assert.equal(parseClaudeSettingsUpdateRequest({ safetyCheckTimeoutMinutes: 0 }).safetyCheckTimeoutMinutes, 0);
  assert.equal(parseClaudeSettingsUpdateRequest({ safetyCheckTimeoutMinutes: '25' }).safetyCheckTimeoutMinutes, 25);
  assert.equal(parseClaudeSettingsUpdateRequest({ safetyCheckTimeoutMinutes: 1000 }).safetyCheckTimeoutMinutes, 480);
  assert.equal('safetyCheckTimeoutMinutes' in parseClaudeSettingsUpdateRequest({ enabled: true }), false);
  for (const safetyCheckTimeoutMinutes of ['abc', null, '', {}]) {
    const result = parseClaudeSettingsUpdateRequest({ enabled: true, safetyCheckTimeoutMinutes });
    assert.equal(result.ok, false, String(safetyCheckTimeoutMinutes));
    assert.match(result.error, /safetyCheckTimeoutMinutes must be a number/);
  }
  assert.deepEqual(safetyCheckTimeoutSettingsFields({ safetyCheckTimeoutMinutes: 0 }), {
    safetyCheckTimeoutMinutes: 0, safetyCheckTimeoutMaxMinutes: 480, safetyCheckTimeoutDefaultMinutes: 10,
  });
});
