// The provider / model / effort picker shared by New Chat (journal-view.js)
// and the pipeline editor's Executor box (pipeline-properties-panel.mjs), so
// both offer the same choices by construction.
//
// `source` is what New Chat loads when it opens: { catalog, settings }, with
// `catalog` the answer of GET /api/models and `settings` the provider
// payloads keyed as in provider readiness (copilot, openai, openaiApi,
// claude, claudeApi, claudeCloud, cursor, grok, deepseek, geminiPlan, geminiApi). Missing pieces
// read as "nothing known", never as an error.
//
// The pure builders come first; the DOM part (fillPickerSelect) only puts a
// list of entries into a <select>.

import { newChatProviderOptions } from './new-chat-providers.mjs';
import { buildNewConversationModelChoices, reasoningChoicesForProviderModel } from './new-conversation-model-choice.mjs';
import { buildCatalogModelOptions } from './model-selector-options.mjs';
import { CLAUDE_CLOUD_PROVIDER, claudeCloudModelIds, newChatRowVisibility } from './claude-cloud-ui.mjs';
import { isReasoningOffUnsupported, reasoningEffortOptionLabel, reasoningEffortOptionTitle } from './reasoning-effort-labels.mjs';
import { GEMINI_PLAN_PROVIDER, geminiPlanPickerEfforts, geminiPlanPickerModels } from './gemini-plan-picker.mjs';
import { MODEL_BRIDGE_KINDS, isModelBridgeKind } from './model-bridge-kinds.mjs';
import { CODEX_PLAN_PROVIDER, OPENAI_CODEX_PROVIDER } from './openai-codex-picker.mjs';
import { QWEN_IMAGE_NEW_CHAT_PROVIDER, isQwenProviderType, qwenImageModelIds, qwenModelSelectorOptions } from './image-provider-ui.mjs';
import { t } from './i18n-core.mjs';

// The settings payload key of each bridge kind (provider readiness's).
const BRIDGE_SETTINGS_KEY = Object.freeze({ 'openai-api': 'openaiApi', gemini: 'geminiApi' });

const text = (value) => (typeof value === 'string' ? value.trim() : '');

// ─── Providers ───────────────────────────────────────────────────────────────

/** New Chat's provider value for any spelling a payload uses; unknown ones read as Copilot ('github'). */
export function normalizePickerProvider(value = '') {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'openai' || normalized === 'openai-byok') return 'openai';
  if (normalized === 'openai-image' || normalized === 'openai-image-byok') return 'openai-image';
  if (normalized === 'claude') return 'claude';
  if (normalized === 'claude-api') return 'claude-api';
  if (normalized === CLAUDE_CLOUD_PROVIDER) return CLAUDE_CLOUD_PROVIDER;
  if (normalized === 'cursor') return 'cursor';
  if (normalized === 'grok') return 'grok';
  if (normalized === 'deepseek') return 'deepseek';
  if (isModelBridgeKind(normalized)) return normalized;
  if (normalized === GEMINI_PLAN_PROVIDER) return GEMINI_PLAN_PROVIDER;
  if (normalized === OPENAI_CODEX_PROVIDER) return OPENAI_CODEX_PROVIDER;
  if (normalized === CODEX_PLAN_PROVIDER) return CODEX_PLAN_PROVIDER;
  // A Qwen Image chat (the `qwen` provider), New Chat's `qwen-image`.
  if (isQwenProviderType(normalized)) return QWEN_IMAGE_NEW_CHAT_PROVIDER;
  return 'github';
}

/** The providers that are on, in New Chat's order: [{ value, label }]. */
export function pickerProviderOptions(settings = {}) {
  return newChatProviderOptions(settings || {});
}

// ─── Models ──────────────────────────────────────────────────────────────────

export function isOpenAIImageModelId(modelId = '') {
  const value = String(modelId || '').trim().toLowerCase().replace(/^openai\//, '');
  return value.startsWith('gpt-image-') || value.startsWith('dall-e-');
}

export function isLikelyOpenAIModelId(modelId = '') {
  const value = String(modelId || '').trim().toLowerCase().replace(/^openai\//, '');
  if (!value) return false;
  return /^gpt-/.test(value) || /^o[134](?:[.-]|$)/.test(value) || /^codex(?:[.-]|$)/.test(value);
}

function modelProvidersForCatalogModel(catalog = {}, modelId = '') {
  const key = String(modelId || '').trim().toLowerCase();
  if (!key) return [];
  const providers = catalog?.providersByModel?.[key];
  if (!Array.isArray(providers)) return [];
  return providers.map((provider) => String(provider || '').trim().toLowerCase()).filter(Boolean);
}

// The models a provider's settings list (their `models`).
function settingsModelIds(settings) {
  return Array.isArray(settings?.models) ? settings.models.map((entry) => String(entry || '').trim()).filter(Boolean) : [];
}

// Native OpenAI's settings name the offered models (`offeredModels`, the
// stored list or the relay's table) and of those the ones Select Models has
// on (`pickerModels`); `models` is only what the key listed.
function bridgeSettingsModelIds(settings) {
  const picked = Array.isArray(settings?.pickerModels) ? settings.pickerModels.map((entry) => String(entry || '').trim()).filter(Boolean) : [];
  if (picked.length) return picked;
  const offered = Array.isArray(settings?.offeredModels) ? settings.offeredModels.map((entry) => String(entry || '').trim()).filter(Boolean) : [];
  return offered.length ? offered : settingsModelIds(settings);
}

/** Whether a catalog model belongs to `provider`'s list (New Chat's rule). */
export function modelMatchesPickerProvider(catalog = {}, modelId = '', providerType = 'github', settings = {}) {
  const normalizedModelId = String(modelId || '').trim();
  if (!normalizedModelId) return false;
  const providers = modelProvidersForCatalogModel(catalog, modelId);
  const normalizedProvider = normalizePickerProvider(providerType);
  const wantsOpenAI = normalizedProvider === 'openai' || normalizedProvider === 'openai-image';
  const hasOpenAIByok = providers.includes('openai-byok');
  const hasClaude = providers.includes('claude');
  const hasCursor = providers.includes('cursor');
  const hasGrok = providers.includes('grok');
  const hasDeepSeek = providers.includes('deepseek');
  const hasClaudeApi = providers.includes('claude-api');
  // A bridge kind's rows (native OpenAI's are OpenAI ids the Copilot-key
  // provider may list too): the row decides, never the id's shape.
  if (wantsOpenAI) {
    if (hasOpenAIByok || settingsModelIds(settings?.openai).includes(normalizedModelId)) return true;
    // Fallback when provider metadata is temporarily stale/missing.
    return providers.length === 0 && isLikelyOpenAIModelId(normalizedModelId);
  }
  // Each runtime's own rows, else the models its settings list.
  if (normalizedProvider === 'claude') return hasClaude || settingsModelIds(settings?.claude).includes(normalizedModelId);
  if (normalizedProvider === 'cursor') return hasCursor || settingsModelIds(settings?.cursor).includes(normalizedModelId);
  if (normalizedProvider === 'grok') return hasGrok || settingsModelIds(settings?.grok).includes(normalizedModelId);
  if (normalizedProvider === 'deepseek') return hasDeepSeek || settingsModelIds(settings?.deepseek).includes(normalizedModelId);
  if (normalizedProvider === 'claude-api') return hasClaudeApi || settingsModelIds(settings?.claudeApi).includes(normalizedModelId);
  if (isModelBridgeKind(normalizedProvider)) {
    return providers.includes(normalizedProvider) || bridgeSettingsModelIds(settings?.[BRIDGE_SETTINGS_KEY[normalizedProvider]]).includes(normalizedModelId);
  }
  // Claude API serves the Claude provider's ids: still none of Copilot's.
  const claudeOnly = hasClaude && providers.every((provider) => provider === 'claude' || provider === 'claude-api');
  if (claudeOnly) return false;
  const cursorOnly = hasCursor && providers.every((provider) => provider === 'cursor');
  if (cursorOnly) return false;
  const grokOnly = hasGrok && providers.every((provider) => provider === 'grok');
  if (grokOnly) return false;
  const deepseekOnly = hasDeepSeek && providers.every((provider) => provider === 'deepseek');
  if (deepseekOnly) return false;
  // Should a relay ever tag catalog rows for Claude Cloud, they are no more
  // Copilot's than the other runtimes' rows are.
  const exclusiveOnly = providers.length > 0 && providers.every((provider) => (
    provider === 'claude' || provider === 'cursor' || provider === 'grok' || provider === 'deepseek'
    || provider === 'claude-api' || isModelBridgeKind(provider) || provider === OPENAI_CODEX_PROVIDER || provider === CODEX_PLAN_PROVIDER || provider === CLAUDE_CLOUD_PROVIDER
  ));
  if (exclusiveOnly) return false;
  return providers.some((provider) => (
    provider !== 'openai-byok'
    && provider !== 'claude'
    && provider !== 'cursor'
    && provider !== 'grok'
    && provider !== 'deepseek'
    && provider !== 'claude-api'
    && !isModelBridgeKind(provider)
    && provider !== OPENAI_CODEX_PROVIDER
    && provider !== CODEX_PLAN_PROVIDER
    && provider !== CLAUDE_CLOUD_PROVIDER
  )) || !hasOpenAIByok;
}

/** The model ids `provider` offers, in catalog order; Claude Cloud brings its own list (the tab's models). */
export function pickerModelIds(source = {}, providerType = 'github') {
  const provider = normalizePickerProvider(providerType);
  if (provider === CLAUDE_CLOUD_PROVIDER) return claudeCloudModelIds(source?.settings?.claudeCloud || null);
  // The base models agy listed; the catalog has no rows of agy's.
  if (provider === GEMINI_PLAN_PROVIDER) return geminiPlanPickerModels(source?.settings?.geminiPlan).map((entry) => entry.value);
  // Codex runs the openai-api catalog's models, as its state lists them.
  if (provider === OPENAI_CODEX_PROVIDER) return (Array.isArray(source?.settings?.openaiCodex?.models) ? source.settings.openaiCodex.models : []).map((id) => String(id || '').trim()).filter(Boolean);
  // Codex on the plan: its account's models, as its state lists them (Select Models' on).
  if (provider === CODEX_PLAN_PROVIDER) return (Array.isArray(source?.settings?.codexPlan?.models) ? source.settings.codexPlan.models : []).map((id) => String(id || '').trim()).filter(Boolean);
  // Qwen Image's own models; the catalog lists none of them.
  if (provider === QWEN_IMAGE_NEW_CHAT_PROVIDER) return qwenImageModelIds();
  const catalog = source?.catalog || {};
  if (!Array.isArray(catalog.models)) return [];
  return catalog.models
    .map((modelId) => String(modelId || '').trim())
    .filter((modelId) => modelMatchesPickerProvider(catalog, modelId, provider, source?.settings || {}))
    .filter((modelId) => provider !== 'openai-image' || isOpenAIImageModelId(modelId));
}

/**
 * The model choices of `provider`: [{ value, label }]. The same builder the
 * composer's #model-select uses, on the same catalog, so the pickers agree on
 * order and wording.
 */
export function pickerModelChoices(source = {}, providerType = 'github') {
  const provider = normalizePickerProvider(providerType);
  if (provider === GEMINI_PLAN_PROVIDER) return geminiPlanPickerModels(source?.settings?.geminiPlan);
  if (provider === QWEN_IMAGE_NEW_CHAT_PROVIDER) return qwenModelSelectorOptions();
  const isCloud = provider === CLAUDE_CLOUD_PROVIDER;
  const eligibleModels = pickerModelIds(source, provider);
  const hasAuto = eligibleModels.some((modelId) => modelId.toLowerCase() === 'auto');
  return buildNewConversationModelChoices(
    buildCatalogModelOptions(eligibleModels, {
      metadataByModel: source?.catalog?.modelMetadataByModel || {},
      // The merged metadata knows Copilot's windows, not Claude's or the cloud's.
      annotateContextWindow: provider !== 'claude' && provider !== 'claude-api' && !isCloud,
    }).filter((option) => hasAuto || option.value.toLowerCase() !== 'auto'),
  );
}

// ─── Efforts ─────────────────────────────────────────────────────────────────

/** The efforts `modelId` of `provider` takes, lower case; none for a provider without the choice (Claude Cloud). */
export function pickerEffortChoices(source = {}, providerType = 'github', modelId = '') {
  const provider = normalizePickerProvider(providerType);
  if (!newChatRowVisibility(provider).reasoning) return [];
  const model = String(modelId || '').trim().toLowerCase();
  if (!model) return [];
  // The efforts are the suffixes agy lists for the base model.
  if (provider === GEMINI_PLAN_PROVIDER) return geminiPlanPickerEfforts(source?.settings?.geminiPlan, model);
  return reasoningChoicesForProviderModel(source?.catalog || {}, {
    // Codex takes the openai-api table's efforts.
    provider: provider === 'openai-image' ? 'openai' : (provider === OPENAI_CODEX_PROVIDER ? 'openai-api' : provider),
    modelId: model,
  });
}

/** An effort's option text and title, as New Chat shows it. */
export function pickerEffortLabel(source = {}, providerType = 'github', modelId = '', effort = '') {
  const provider = normalizePickerProvider(providerType);
  const offUnsupported = isReasoningOffUnsupported(source?.catalog || null, provider, String(modelId || '').trim().toLowerCase());
  return {
    label: reasoningEffortOptionLabel(effort, { reasoningOffUnsupported: offUnsupported }),
    title: reasoningEffortOptionTitle(effort) || '',
  };
}

// ─── Pipelines: executor.provider and its lists ──────────────────────────────

// New Chat's provider values → the values a pipeline's executor.provider
// takes (create_session's providers, shared/remote-relay-contract.mjs
// REMOTE_RELAY_PROVIDERS; the test compares). They are the same words today;
// the table keeps it explicit. Not offered for a pipeline step:
// 'openai-image' and 'qwen-image' (a step is a text turn; an image session needs images) and
// 'claude-cloud' (it clones a repo and takes no cwd; the executor has no repo).
export const PIPELINE_PROVIDER_FOR_PICKER = Object.freeze({
  github: 'github',
  openai: 'openai',
  claude: 'claude',
  'claude-api': 'claude-api',
  cursor: 'cursor',
  grok: 'grok',
  deepseek: 'deepseek',
  ...Object.fromEntries(MODEL_BRIDGE_KINDS.map((kind) => [kind, kind])),
  [GEMINI_PLAN_PROVIDER]: GEMINI_PLAN_PROVIDER,
  [OPENAI_CODEX_PROVIDER]: OPENAI_CODEX_PROVIDER,
  [CODEX_PLAN_PROVIDER]: CODEX_PLAN_PROVIDER,
});

// The provider create_session gives a session when none is named (the
// dispatcher's createProvider: the caller's, and a pipeline has none).
export const PIPELINE_DEFAULT_PROVIDER = 'github';

/** The executor.provider for a picker value; '' for one a pipeline step cannot use. */
export function pipelineProviderFor(pickerValue = '') {
  const key = String(pickerValue || '').trim().toLowerCase();
  return Object.hasOwn(PIPELINE_PROVIDER_FOR_PICKER, key) ? PIPELINE_PROVIDER_FOR_PICKER[key] : '';
}

/** The picker value of an executor.provider written in a file; '' for one the picker does not know. */
export function pickerProviderForPipeline(value = '') {
  // Exactly as written: a pipeline step's create_session takes the provider
  // as it is (only trimmed), so "Claude" is no provider there.
  const word = text(value);
  const found = Object.entries(PIPELINE_PROVIDER_FOR_PICKER).find(([, pipelineValue]) => pipelineValue === word);
  return found ? found[0] : '';
}

// The lists' own words; values (provider, model and effort ids) stay as they are.
const notSet = () => t('settingsPickers.pipeline.notSet', '(not set)');
const notSetInherited = (inherited) => t('settingsPickers.pipeline.notSetInherited', '(not set): {inherited}', { inherited });

/** A value of the file the list lacks: kept, selected, marked. */
function keepUnknown(entries, current, { sameAs = (a, b) => a === b } = {}) {
  // '' is no value: the (not set) entry shows it.
  if (current === undefined || current === '') return entries;
  if (entries.some((entry) => entry.value !== undefined && sameAs(entry.value, current))) return entries;
  const shown = typeof current === 'string' ? current : JSON.stringify(current);
  return [...entries, { value: current, label: t('settingsPickers.pipeline.unavailable', '{value} (not available)', { value: shown }), unavailable: true }];
}

/** An entry's value as the file has it, when the list writes it in another case. */
function asWritten(entries, current, sameAs) {
  if (typeof current !== 'string') return entries;
  return entries.map((entry) => (entry.value !== undefined && entry.value !== current && sameAs(entry.value, current) ? { ...entry, value: current } : entry));
}

const sameModel = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/**
 * The lists of an executor's provider, model and effort fields.
 *
 * `value`: the fields as the executor map holds them (undefined: not set).
 * `inherited`: what applies when a field is not set, from the pipeline's own
 * executor (a segment's executor inherits it): { provider, model }.
 *
 * Answers { provider, model, effort }, each { entries, note }: entries
 * [{ value, label, unavailable? }], the first `(not set)` with value
 * undefined. A value the list lacks (a provider switched off, a model
 * retired, a word of another relay) stays in the list, marked, so a select
 * shows it selected and nothing rewrites it. `note`: a line to show under
 * the field, or ''.
 */
export function pipelineExecutorChoices(source = {}, { value = {}, inherited = {} } = {}) {
  const ownProvider = value?.provider;
  const ownModel = value?.model;
  const ownEffort = value?.effort;
  const inheritedProvider = text(inherited?.provider);
  const inheritedModel = text(inherited?.model);

  // Providers: those on, that a step can use.
  const providerList = pickerProviderOptions(source?.settings || {})
    .filter((option) => pipelineProviderFor(option.value))
    .map((option) => ({ value: pipelineProviderFor(option.value), label: option.label }));
  const labelOf = (word) => providerList.find((entry) => entry.value === word)?.label || word;
  // Compared as written (see pickerProviderForPipeline); models and efforts
  // below match in any case, as the runtime lowercases those.
  const providerEntries = keepUnknown([
    { value: undefined, label: inheritedProvider ? notSetInherited(labelOf(inheritedProvider)) : notSet() },
    ...providerList,
  ], ownProvider);

  // Models: of the provider that applies.
  const named = text(ownProvider) || inheritedProvider;
  const effective = named || PIPELINE_DEFAULT_PROVIDER;
  const listed = providerList.some((entry) => entry.value === effective);
  const pickerProvider = pickerProviderForPipeline(effective);
  let modelNote = '';
  let modelList = [];
  if (listed && pickerProvider) {
    modelList = pickerModelChoices(source, pickerProvider);
    if (!named) modelNote = t('settingsPickers.pipeline.defaultProviderModels', 'No provider set: the models of {provider}, the default.', { provider: labelOf(effective) });
    else if (!modelList.length) modelNote = t('settingsPickers.pipeline.noModels', '{provider} lists no models on this relay.', { provider: labelOf(effective) });
  } else {
    modelNote = named
      ? t('settingsPickers.pipeline.unknownProvider', "{provider} is not a provider on this relay's list: no models to pick.", { provider: effective })
      : t('settingsPickers.pipeline.defaultProviderOff', 'No provider set and {provider} (the default) is off on this relay: no models to pick.', { provider: effective });
  }
  const modelEntries = keepUnknown(asWritten([
    { value: undefined, label: inheritedModel ? notSetInherited(inheritedModel) : notSet() },
    ...modelList.map((choice) => ({ value: choice.value, label: choice.label })),
  ], ownModel, sameModel), ownModel, { sameAs: sameModel });

  // Efforts: of the model that applies.
  const effectiveModel = text(ownModel) || inheritedModel;
  const efforts = listed && pickerProvider && effectiveModel ? pickerEffortChoices(source, pickerProvider, effectiveModel) : [];
  let effortNote = '';
  if (!effectiveModel) effortNote = t('settingsPickers.pipeline.pickModel', 'Pick a model to see its efforts.');
  else if (listed && pickerProvider && !efforts.length) effortNote = t('settingsPickers.pipeline.noEfforts', 'This model lists no efforts.');
  const effortEntries = keepUnknown(asWritten([
    { value: undefined, label: notSet() },
    ...efforts.map((effort) => {
      const { label, title } = pickerEffortLabel(source, pickerProvider, effectiveModel, effort);
      return { value: effort, label: label || effort, ...(title ? { title } : {}) };
    }),
  ], ownEffort, sameModel), ownEffort, { sameAs: sameModel });

  return {
    provider: { entries: providerEntries, note: '' },
    model: { entries: modelEntries, note: modelNote },
    effort: { entries: effortEntries, note: effortNote },
  };
}

/**
 * The executor map after the person picks `provider` (undefined: not set)
 * in the Executor box: the model follows the provider. A model the provider
 * that now applies does not list is cleared, then an effort the model that
 * now applies does not list. Only where the lists are known: with no list
 * for the provider (it is off) or no model to read efforts from, a value
 * stays. Answers a new map; `value` is not changed.
 */
export function pipelineExecutorWithProvider(source = {}, { value = {}, inherited = {} } = {}, provider = undefined) {
  const next = { ...(value || {}) };
  if (provider === undefined) delete next.provider;
  else next.provider = provider;
  // An empty list is not knowing: the value stays (no models loaded yet, a
  // model that lists no efforts). A model the provider's list leaves out has
  // no efforts there: its effort goes.
  const known = (entries) => entries.filter((entry) => entry.value !== undefined && !entry.unavailable);
  const listed = (entries, current) => {
    const values = known(entries);
    return !values.length || values.some((entry) => sameModel(entry.value, current));
  };
  const knowsModels = () => {
    const effective = text(next.provider) || text(inherited?.provider) || PIPELINE_DEFAULT_PROVIDER;
    const pickerProvider = pickerProviderForPipeline(effective);
    return !!pickerProvider && pickerProviderOptions(source?.settings || {}).some((option) => option.value === pickerProvider);
  };
  let modelCleared = false;
  if (typeof next.model === 'string' && knowsModels()) {
    const { model } = pipelineExecutorChoices(source, { value: next, inherited });
    if (!listed(model.entries, next.model)) {
      delete next.model;
      modelCleared = true;
    }
  }
  if (typeof next.effort === 'string' && knowsModels()) {
    const effectiveModel = text(next.model) || text(inherited?.model);
    if (effectiveModel) {
      const { model, effort } = pipelineExecutorChoices(source, { value: next, inherited });
      const efforts = known(effort.entries);
      const keep = efforts.length
        ? efforts.some((entry) => sameModel(entry.value, next.effort))
        : listed(model.entries, effectiveModel);
      if (!keep) delete next.effort;
    } else if (modelCleared) {
      // The model it belonged to went with this pick.
      delete next.effort;
    }
  }
  // Nothing left: no executor map at all, not an empty one in the file.
  return Object.keys(next).length ? next : undefined;
}

/**
 * The entries of a plain word list (executor.mode from the schema's
 * executorModes), `(not set)` first, an unknown current value kept and marked.
 */
export function wordChoices(words = [], current = undefined) {
  return keepUnknown([
    { value: undefined, label: notSet() },
    ...(Array.isArray(words) ? words : []).map((word) => ({ value: word, label: String(word) })),
  ], current);
}

// ─── DOM ─────────────────────────────────────────────────────────────────────

/**
 * Puts `entries` into `select` (replacing its options) and selects
 * `current`. An entry's value undefined is the option ''. Answers a function
 * that maps the select's value back to the entry's value.
 */
export function fillPickerSelect(select, entries = [], current = undefined) {
  const doc = select.ownerDocument;
  const keyOf = (value) => (value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value));
  select.replaceChildren(...entries.map((entry) => {
    const option = doc.createElement('option');
    option.value = keyOf(entry.value);
    option.textContent = entry.label;
    if (entry.title) option.title = entry.title;
    if (entry.unavailable) option.dataset.unavailable = 'true';
    if (entry.disabled) option.disabled = true;
    return option;
  }));
  select.value = keyOf(current);
  return (key) => {
    const entry = entries.find((item) => keyOf(item.value) === key);
    return entry ? entry.value : undefined;
  };
}

/**
 * Picker lists held back while they cannot be shown (someone types in the
 * panel, a drag is held): `hold(source, load)` keeps the newest, `take`
 * answers them once nothing is `busy` and no newer load (`latest`) started,
 * else null; lists of an older load are dropped.
 */
export function createPickerSourceHold() {
  let held = null;
  return {
    hold(source, load) {
      held = { source, load };
    },
    holds(load) {
      return !!held && held.load === load;
    },
    take({ latest, busy = false } = {}) {
      if (!held) return null;
      if (held.load !== latest) {
        held = null;
        return null;
      }
      if (busy) return null;
      const { source } = held;
      held = null;
      return source;
    },
  };
}
