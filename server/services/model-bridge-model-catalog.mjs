/**
 * The bridge providers' layer of the merged model catalog (/api/models and
 * the New Chat and composer pickers): every switched-on bridge provider
 * (openai-api) adds its offered models, tagged with its id, with its own
 * effort levels and labels. An id is never enough to pick such a provider
 * (OpenAI's ids are the Copilot-key provider's too); only its id does. Only
 * the models Select Models has on are added; Codex's own list rides on the
 * openai-api rows as the 'openai-codex' tag.
 *
 * Provider-neutral: a new bridge provider is a row in
 * shared/model-bridge-catalogs.mjs, not a branch here.
 */

import { MODEL_BRIDGE_PROVIDER_TYPES, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import {
  modelBridgeCatalog,
  modelBridgeModelEfforts,
  modelBridgeModelLabel,
  modelBridgePickerModels,
} from '../../shared/model-bridge-catalogs.mjs';

/**
 * @param {object} modelState the catalog so far
 * @param {(kind: string) => object|null} getModelBridgeSettings a provider's stored settings
 * @param {object} [options]
 * @param {object} [options.codexPlan] codex-plan's part of the Codex provider
 *   (codex-provider.mjs): while it is on, its picker models come in tagged 'codex-plan'
 */
export function buildModelCatalogWithModelBridgeProviders(modelState = {}, getModelBridgeSettings = null, { codexPlan = null } = {}) {
  let state = withCodexPlanRows({ ...modelState }, codexPlan);
  if (typeof getModelBridgeSettings !== 'function') return state;
  for (const kind of MODEL_BRIDGE_PROVIDER_TYPES) {
    if (!modelBridgeCatalog(kind)) continue;
    let settings = null;
    try { settings = getModelBridgeSettings(kind); } catch { settings = null; }
    // The models Select Models has on (all offered while none are stored).
    if (settings?.enabled === true) {
      state = withBridgeProvider(state, kind, modelBridgePickerModels(kind, settings.models, settings.enabledModels));
    }
    // Codex runs this catalog on the same key, by its own switch and list:
    // its rows carry its id too, so its composer lists exactly those.
    if (kind === OPENAI_API_PROVIDER_TYPE && settings?.codexEnabled === true) {
      state = withCodexRows(state, kind, modelBridgePickerModels(kind, settings.models, settings.codexEnabledModels));
    }
  }
  return state;
}

export const OPENAI_CODEX_CATALOG_TAG = 'openai-codex';
export const CODEX_PLAN_CATALOG_TAG = 'codex-plan';

// codex-plan's rows: the account's models with their own efforts and names.
function withCodexPlanRows(modelState, codexPlan) {
  let on = false;
  let state = null;
  try {
    on = codexPlan?.isEnabled?.() === true;
    state = on ? codexPlan.state() : null;
  } catch { on = false; }
  const ids = on && Array.isArray(state?.models) ? state.models : [];
  if (!ids.length) return modelState;
  return withCodexRows(modelState, OPENAI_API_PROVIDER_TYPE, ids, {
    tag: CODEX_PLAN_CATALOG_TAG,
    effortsFor: (id) => codexPlan.effortsForModel?.(id) || modelBridgeModelEfforts(OPENAI_API_PROVIDER_TYPE, id),
  });
}

function withCodexRows(modelState, kind, ids, { tag = OPENAI_CODEX_CATALOG_TAG, effortsFor = (id) => modelBridgeModelEfforts(kind, id) } = {}) {
  const models = Array.from(new Set([...(Array.isArray(modelState.models) ? modelState.models : []), ...ids]));
  const providersByModel = { ...(modelState.providersByModel || {}) };
  const modelMetadataByModel = { ...(modelState.modelMetadataByModel || {}) };
  const reasoningByModel = { ...(modelState.reasoningByModel || {}) };
  const own = {};
  for (const id of ids) {
    const key = id.toLowerCase();
    own[key] = [...(effortsFor(id) || [])];
    if (!Array.isArray(reasoningByModel[key]) || reasoningByModel[key].length === 0) reasoningByModel[key] = [...own[key]];
    const existing = Array.isArray(providersByModel[id]) ? providersByModel[id] : (providersByModel[id.toLowerCase()] || []);
    providersByModel[id] = Array.from(new Set([...existing, tag]));
    modelMetadataByModel[id] = {
      ...(modelMetadataByModel[id] || {}),
      provider: modelMetadataByModel[id]?.provider || kind,
      label: modelMetadataByModel[id]?.label || modelBridgeModelLabel(kind, id),
    };
  }
  return {
    ...modelState,
    models,
    reasoningByModel,
    providersByModel,
    modelMetadataByModel,
    reasoningByProvider: { ...(modelState.reasoningByProvider || {}), [tag]: own },
  };
}

function withBridgeProvider(modelState, kind, ids) {
  const models = Array.from(new Set([...(Array.isArray(modelState.models) ? modelState.models : []), ...ids]));
  const reasoningByModel = { ...(modelState.reasoningByModel || {}) };
  const ownReasoning = {};
  const modelMetadataByModel = { ...(modelState.modelMetadataByModel || {}) };
  const providersByModel = { ...(modelState.providersByModel || {}) };
  for (const id of ids) {
    const key = id.toLowerCase();
    const efforts = modelBridgeModelEfforts(kind, id) || [];
    ownReasoning[key] = [...efforts];
    if (!Array.isArray(reasoningByModel[key]) || reasoningByModel[key].length === 0) reasoningByModel[key] = [...efforts];
    const existing = Array.isArray(providersByModel[id]) ? providersByModel[id] : (providersByModel[key] || []);
    providersByModel[id] = Array.from(new Set([...existing, kind]));
    modelMetadataByModel[id] = {
      ...(modelMetadataByModel[id] || {}),
      provider: modelMetadataByModel[id]?.provider || kind,
      label: modelMetadataByModel[id]?.label || modelBridgeModelLabel(kind, id),
    };
  }
  return {
    ...modelState,
    models,
    reasoningByModel,
    reasoningByProvider: { ...(modelState.reasoningByProvider || {}), [kind]: ownReasoning },
    modelMetadataByModel,
    providersByModel,
  };
}
