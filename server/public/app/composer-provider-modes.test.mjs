import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MODEL_BRIDGE_KINDS, isModelBridgeKind, modelBridgeCatalogKind } from './model-bridge-kinds.mjs';

// bootstrap.js touches window/document at module scope, so the mode-selector
// wiring is exercised through its source rather than imported.
const sourcePath = fileURLToPath(new URL('./bootstrap.js', import.meta.url));
const source = fs.readFileSync(sourcePath, 'utf8');

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `expected bootstrap.js to contain ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `expected bootstrap.js to contain ${endMarker}`);
  return source.slice(start, end);
}

test('every provider scope has a relay-mode list covering the shared vocabulary', () => {
  const tableSource = sliceBetween('const RELAY_MODES_BY_PROVIDER = {', '\nfunction relayModesForProvider(');
  const modes = new Function('MODEL_BRIDGE_KINDS', `${tableSource}\nreturn RELAY_MODES_BY_PROVIDER;`)(MODEL_BRIDGE_KINDS);
  assert.deepEqual(Object.keys(modes).sort(), ['claude', 'claude-api', 'claude-cloud', 'codex-plan', 'cursor', 'deepseek', 'gemini', 'github', 'grok', 'openai', 'openai-api', 'openai-codex']);
  // A DeepSeek, Claude API, native OpenAI or Gemini API chat runs Claude
  // Code: all four modes, as for Claude.
  assert.deepEqual(modes.deepseek, modes.claude);
  assert.deepEqual(modes['claude-api'], modes.claude);
  assert.deepEqual(modes['openai-api'], modes.claude);
  assert.deepEqual(modes.gemini, modes.claude);
  // A Codex chat maps all four onto its sandbox and approval policy.
  assert.deepEqual(modes['openai-codex'], modes.claude);
  assert.deepEqual(modes['codex-plan'], modes.claude);
  // A cloud session ignores relay modes: one entry, and the selector is hidden.
  assert.deepEqual(modes['claude-cloud'], ['agent']);
  for (const [provider, list] of Object.entries(modes)) {
    assert.ok(list.includes('agent'), `${provider} must offer agent`);
    for (const mode of list) {
      assert.ok(['agent', 'ask', 'plan', 'autopilot'].includes(mode), `${provider} mode ${mode} must be relay vocabulary`);
    }
  }
});

test('a cloud conversation resolves to its own provider scope, not to Copilot', () => {
  const normalizeSource = sliceBetween('function normalizeModelSelectorProviderType(', '\nfunction modelProvidersForId(');
  const normalize = new Function(
    'CLAUDE_CLOUD_PROVIDER',
    'isModelBridgeKind',
    `${normalizeSource}\nreturn normalizeModelSelectorProviderType;`,
  )('claude-cloud', isModelBridgeKind);
  assert.equal(normalize('claude-cloud'), 'claude-cloud');
  assert.equal(normalize(' Claude-Cloud '), 'claude-cloud');
  // Every existing scope is untouched: `claude` stays Claude-only.
  assert.equal(normalize('claude'), 'claude');
  assert.equal(normalize('grok'), 'grok');
  assert.equal(normalize('deepseek'), 'deepseek');
  // A Claude API chat is its own scope: its models are the key's list.
  assert.equal(normalize('claude-api'), 'claude-api');
  // Native OpenAI too: never the Copilot-key `openai` scope.
  assert.equal(normalize('openai-api'), 'openai-api');
  // The Gemini API chat is its own scope, apart from the Google AI plan's.
  assert.equal(normalize('gemini'), 'gemini');
  assert.equal(normalize('gemini-plan'), 'gemini-plan');
  // A Codex chat too: never Copilot's scope (whose models it would offer).
  assert.equal(normalize('openai-codex'), 'openai-codex');
  assert.equal(normalize(' OpenAI-Codex '), 'openai-codex');
  assert.equal(normalize('something-new'), 'github');
});

test('a cloud conversation gets the one effort "none", a switchable model and no catalog prices', () => {
  const reasoningSource = sliceBetween('function reasoningOptionsForModel(', '\nfunction reasoningProviderKey(');
  // Not an empty list: the send path refuses a message without an effort, so
  // an empty (hidden) select made every cloud message unsendable.
  assert.match(reasoningSource, /if \(provider === CLAUDE_CLOUD_PROVIDER\) return \['none'\];/);
  // The model of a cloud chat is switched between turns (set_model): no lock.
  const lockSource = sliceBetween('function currentRuntimeModelLock() {', '\n// The runtime model decides');
  assert.doesNotMatch(lockSource, /ClaudeCloud/);
  const optionsSource = sliceBetween('function buildModelSelectorOptions(', '\nfunction reasoningOptionsForModel(');
  assert.match(optionsSource, /=== CLAUDE_CLOUD_PROVIDER\) \{\s+return buildClaudeCloudModelSelectorOptions\(/);
  const pricingSource = sliceBetween('function updateModelPricingDetails(', '\n// Relay modes each provider');
  // Native OpenAI, Codex and the Gemini API are billed in dollars by their
  // vendor: no Copilot credits either.
  assert.match(pricingSource, /\[CLAUDE_CLOUD_PROVIDER, 'claude-api', \.\.\.MODEL_BRIDGE_KINDS\]\.includes\(modelBridgeCatalogKind\(activeComposerProviderType\(\)\)\)\s+\? null/);
  assert.equal(MODEL_BRIDGE_KINDS.includes(modelBridgeCatalogKind('openai-codex')), true);
});

test('a Codex chat\'s composer takes the openai-api catalog\'s efforts, not another provider\'s for the same id', () => {
  const reasoningSource = sliceBetween('function reasoningOptionsForModel(', '\nfunction reasoningProviderKey(');
  const keySource = sliceBetween('function reasoningProviderKey(', '\nfunction reasoningOptionsForProviderModel(');
  const modelCatalogState = {
    reasoningByModel: { 'gpt-6.2-sol': ['low'] },
    reasoningByProvider: { 'openai-api': { 'gpt-6.2-sol': ['none', 'low', 'medium', 'high', 'xhigh'] } },
  };
  const build = (provider) => new Function(
    'isModelMetadataHealthy', 'activeComposerProviderType', 'CLAUDE_CLOUD_PROVIDER', 'modelCatalogState',
    'normalizeReasoningEffortList', 'modelBridgeCatalogKind',
    `${reasoningSource}\n${keySource}\nreturn { reasoningOptionsForModel, reasoningProviderKey };`,
  )(() => true, () => provider, 'claude-cloud', modelCatalogState, (list) => [...list], modelBridgeCatalogKind);
  assert.deepEqual(build('openai-codex').reasoningOptionsForModel('gpt-6.2-sol'), ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(build('github').reasoningOptionsForModel('gpt-6.2-sol'), ['low']);
  assert.equal(build('').reasoningProviderKey('openai-codex'), 'openai-api');
  assert.equal(build('').reasoningProviderKey('github-copilot'), 'github');
  assert.equal(build('').reasoningProviderKey('openai-byok'), 'openai');
});

test('the fixed mode of a cloud chat never becomes the remembered mode', () => {
  const persistSource = sliceBetween('async function persistCurrentConversationPreferences() {', '\nfunction applyConversationPreferences({');
  assert.match(
    persistSource,
    /if \(activeComposerProviderType\(\) !== CLAUDE_CLOUD_PROVIDER\) localStorage\.setItem\(MODE_STORAGE_KEY, mode\);/,
  );
});

test('mode options are rebuilt for the provider before preferences are clamped', () => {
  const applySource = sliceBetween('function applyConversationPreferences({', '\nfunction applyConversationPreferencesForConversation(');
  const rebuildAt = applySource.indexOf('updateModeSelectorForProvider()');
  const clampAt = applySource.indexOf('const supportedModes = modeOptions()');
  assert.ok(rebuildAt !== -1 && clampAt !== -1 && rebuildAt < clampAt,
    'applyConversationPreferences must rebuild mode options before reading them');
  // The send path re-scopes on every provider change via syncAutoModelAvailability.
  const syncSource = sliceBetween('function syncAutoModelAvailability() {', '\nfunction syncSessionLockNote(');
  assert.match(syncSource, /updateModeSelectorForProvider\(\);/);
});

test('mode selector rebuild uses the providerScope cache idiom and keeps a valid selection', () => {
  const rebuildSource = sliceBetween('function updateModeSelectorForProvider() {', '\nfunction modeOptions(');
  assert.match(rebuildSource, /select\.dataset\.providerScope === scope\) return;/);
  assert.match(rebuildSource, /select\.dataset\.providerScope = scope;/);
  assert.match(rebuildSource, /isSharedReaderMode\(\)\) return;/);
  assert.match(rebuildSource, /modes\.includes\(selectedBefore\)/);
});

test('saving Select Models preserves enabled variants that are not rendered on the active tab', () => {
  const saveSource = sliceBetween('async function saveSelectedModelsFromModal() {', '\nasync function loadUsageSummaryAndRender(');
  // The PATCH replaces the whole enabled set, so the payload must start from
  // the stored enablement and only apply changes for rows present in the DOM.
  assert.match(saveSource, /modelVariantCatalogState\.enabledVariantIds \|\| \[\]/);
  assert.match(saveSource, /!renderedVariantIds\.has\(variantId\) \|\| checkedVariantSet\.has\(variantId\)/);
});

test('the composer labels only the open chat\'s provider\'s models, so another provider\'s id never turns its labels into raw ids', async () => {
  const optionsSource = sliceBetween('function buildModelSelectorOptions(', '\nfunction reasoningOptionsForModel(');
  const filterAt = optionsSource.indexOf('.filter((modelId) => modelVisibleForActiveProvider(modelId, activeProviderType, providersByModel));');
  const labelAt = optionsSource.indexOf('buildCatalogModelOptions(visibleModels,');
  assert.ok(filterAt !== -1 && labelAt !== -1 && filterAt < labelAt, 'filtered before labelled');
  // Why: labels that collide fall back to the raw ids, across the list given.
  const { buildCatalogModelOptions } = await import('./model-selector-options.mjs');
  const labels = (models) => buildCatalogModelOptions(models, { annotateContextWindow: false }).map((option) => option.label);
  assert.deepEqual(labels(['claude-haiku-4-5', 'claude-haiku-4-5-20251001']).slice(1), ['claude-haiku-4-5', 'claude-haiku-4-5-20251001']);
  assert.deepEqual(labels(['claude-haiku-4-5-20251001', 'claude-sonnet-5-5']).slice(1), ['Haiku 4.5', 'Sonnet 5.5']);
});

test('a Codex chat\'s composer lists the openai-api catalog\'s models, never Copilot\'s, and keeps the chat\'s model', async () => {
  const { buildCatalogModelOptions } = await import('./model-selector-options.mjs');
  const { resolveConversationComposerSelection } = await import('./conversation-preferences.mjs');
  const { buildModelCatalogWithModelBridgeProviders } = await import('../../services/model-bridge-model-catalog.mjs');
  const { modelBridgeOfferedModels } = await import('../../../shared/model-bridge-catalogs.mjs');
  // What /api/models serves: Copilot's rows, then Codex's (key set, Codex on, the engine off).
  const copilot = ['auto', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'claude-sonnet-4.6', 'claude-haiku-4.5'];
  const catalog = buildModelCatalogWithModelBridgeProviders({
    models: copilot,
    providersByModel: Object.fromEntries(copilot.slice(1).map((id) => [id, ['github-copilot']])),
  }, (kind) => (kind === 'openai-api' ? { configured: true, enabled: false, codexEnabled: true, models: [] } : null));
  const normalizeSource = sliceBetween('function normalizeModelSelectorProviderType(', '\nfunction modelProvidersForId(');
  const visibleSource = sliceBetween('function modelProvidersForId(', '\n// A Claude Cloud conversation does not pick');
  const optionsSource = sliceBetween('function buildModelSelectorOptions(', '\nfunction reasoningOptionsForModel(');
  const build = new Function(
    'CLAUDE_CLOUD_PROVIDER', 'AUTO_MODEL_OPTION', 'MODEL_BRIDGE_KINDS', 'isModelBridgeKind', 'modelBridgeCatalogKind',
    'buildCatalogModelOptions', 'modelCatalogState', 'FALLBACK_MODEL',
    `${normalizeSource}\n${visibleSource}\n${optionsSource}\nreturn buildModelSelectorOptions;`,
  )('claude-cloud', 'auto', MODEL_BRIDGE_KINDS, isModelBridgeKind, modelBridgeCatalogKind,
    buildCatalogModelOptions, { modelMetadataByModel: catalog.modelMetadataByModel }, 'gpt-5.4-mini');
  const listed = build(catalog.models, catalog.providersByModel, 'openai-codex').map((option) => option.value);
  assert.deepEqual([...listed].sort(), ['auto', ...modelBridgeOfferedModels('openai-api', [])].sort());
  assert.ok(listed.includes('gpt-6-astra'));
  for (const copilotOnly of copilot.slice(1)) assert.equal(listed.includes(copilotOnly), false, copilotOnly);
  // Opening the chat made with gpt-6-astra keeps it (FALLBACK_MODEL is gpt-5.4-mini).
  const selection = resolveConversationComposerSelection({
    preferredRelayMode: 'agent', preferredModel: 'gpt-6-astra', selectedMode: 'agent', selectedModel: 'gpt-5.4-mini',
    supportedModes: ['agent'], supportedModels: listed, fallbackMode: 'agent', fallbackModel: 'gpt-5.4-mini',
  });
  assert.equal(selection.model, 'gpt-6-astra');
});

test('Select Models names Claude API rows by their model, not their variant id', () => {
  const rowSource = sliceBetween('const variantRowsHtml = variantRows.map((row) => {', '\n      }).join(\'\');');
  // Claude API's rows, and those of the 0.9.49 providers' tabs.
  assert.match(rowSource, /const namedModelId = row\.claudeApiModelId \|\| NEW_PROVIDER_MODEL_TABS\.map\(\(entry\) => row\[entry\.field\]\)\.find\(Boolean\) \|\| '';/);
  assert.match(rowSource, /<span class="model-variant-row-title"\$\{namedModelId \? ` title="\$\{escHtml\(namedModelId\)\}"` : ''\}>\$\{escHtml\(namedModelId \? row\.label : row\.variantId\)\}/);
  const claudeApiRows = sliceBetween('const claudeApiCatalog = modelVariantCatalogState.claudeApiModels;', "(id) => claudeApiLabels.get(id) || id));");
  assert.match(claudeApiRows, /const claudeApiLabels = distinctModelLabels\(claudeApiCatalog\.availableModels\);/);
  assert.match(claudeApiRows, /buildSelectionModelRows\('claude-api', 'claudeApiModelId', claudeApiCatalog, $/);
});

test('two snapshots of one model keep their ids in the Claude API tab; the rest read by model', async () => {
  const { distinctModelLabels } = await import('./model-selector-options.mjs');
  const labels = distinctModelLabels([
    'claude-haiku-4-5-20251001',
    'claude-haiku-4-5-20260301',
    'claude-sonnet-5-5',
    'claude-sonnet-5-5[1m]',
  ]);
  assert.equal(labels.get('claude-haiku-4-5-20251001'), 'claude-haiku-4-5-20251001');
  assert.equal(labels.get('claude-haiku-4-5-20260301'), 'claude-haiku-4-5-20260301');
  assert.equal(labels.get('claude-sonnet-5-5'), 'Sonnet 5.5');
  assert.equal(labels.get('claude-sonnet-5-5[1m]'), 'Sonnet 5.5 [1m]');
  assert.equal(distinctModelLabels([]).size, 0);
});

test('the composer keeps each runtime\'s rows to itself, native OpenAI\'s included', () => {
  const normalizeSource = sliceBetween('function normalizeModelSelectorProviderType(', '\nfunction modelVisibleForActiveProvider(');
  const visibleSource = sliceBetween('function modelVisibleForActiveProvider(', '\n// A Claude Cloud conversation does not pick');
  const visible = new Function(
    'CLAUDE_CLOUD_PROVIDER',
    'AUTO_MODEL_OPTION',
    'MODEL_BRIDGE_KINDS',
    'isModelBridgeKind',
    'modelBridgeCatalogKind',
    `${normalizeSource}\n${visibleSource}\nreturn modelVisibleForActiveProvider;`,
  )('claude-cloud', 'auto', MODEL_BRIDGE_KINDS, isModelBridgeKind, modelBridgeCatalogKind);
  const providersByModel = {
    'gpt-6.2-sol': ['openai-api', 'openai-codex'],
    'gpt-5.4-mini': ['github-copilot', 'openai-byok', 'openai-api', 'openai-codex'],
    'gpt-5.5': ['openai-byok', 'openai-api', 'openai-codex'],
    // On for Codex, off on the OpenAI API tab.
    'gpt-6-luna': ['openai-codex'],
    'claude-sonnet-5-5': ['claude', 'claude-api'],
    'deepseek-flash': ['deepseek'],
    'gemini-3-pro': ['gemini'],
  };
  const shown = (provider) => Object.keys(providersByModel).filter((id) => visible(id, provider, providersByModel));
  assert.deepEqual(shown('openai-api'), ['gpt-6.2-sol', 'gpt-5.4-mini', 'gpt-5.5']);
  // A Codex chat runs the openai-api catalog, the rows its own Select Models
  // tab has on (tagged openai-codex), never Copilot's alone.
  assert.deepEqual(shown('openai-codex'), ['gpt-6.2-sol', 'gpt-5.4-mini', 'gpt-5.5', 'gpt-6-luna']);
  assert.equal(shown('openai-codex').includes('claude-sonnet-5-5'), false);
  // The Copilot-key provider: its own rows, never native OpenAI's alone.
  assert.deepEqual(shown('openai'), ['gpt-5.4-mini', 'gpt-5.5']);
  // Copilot: only what the Copilot CLI serves.
  assert.deepEqual(shown('github'), ['gpt-5.4-mini']);
  assert.deepEqual(shown('claude-api'), ['claude-sonnet-5-5']);
  assert.deepEqual(shown('deepseek'), ['deepseek-flash']);
  assert.deepEqual(shown('gemini'), ['gemini-3-pro']);
  assert.equal(visible('auto', 'openai-api', providersByModel), true);
  // A row a relay tags for Codex alone is not Copilot's.
  assert.equal(visible('gpt-codex-only', 'github', { 'gpt-codex-only': ['openai-codex'] }), false);
});
