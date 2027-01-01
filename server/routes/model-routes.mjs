'use strict';

// The model catalog routes (variants, the background check's settings, the
// model list and the catalog snapshot) and the plan usage route, registered
// by registerSessionsRoutes.
import { fetchUsageSummaryPromise } from '../services/usage-snapshot-helpers.mjs';
import { githubTokenErrorFields } from '../services/github-token-resolver.mjs';
import { SOURCE_LOCALE, matchLocale } from '../public/app/i18n-core.mjs';
import { tServer } from '../i18n.mjs';
import { claudeAttributionModelLabel } from '../../shared/claude-attribution.mjs';
import { deepseekModelLabel } from '../../shared/deepseek-models.mjs';
import { buildOpenAIImagePlanCard } from '../services/plan-usage-openai-image.mjs';
import { appendTokenSections } from '../services/plan-usage-tokens.mjs';
import { refreshProviderModels } from '../services/provider-model-refresh.mjs';
import { buildModelBridgePlanCards, modelBridgeCardPaths } from '../services/plan-usage-model-bridge.mjs';
import { buildGeminiPlanCard, geminiPlanContextFillOf } from '../services/plan-usage-gemini-plan.mjs';
import { CODEX_PLAN_LIMITS_CHECK_ROUTE, CODEX_PLAN_PROVIDER_ID, sharedCodexPlanUsage } from '../services/plan-usage-codex-plan.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES, isModelBridgeProviderType } from '../../shared/model-bridge-providers.mjs';
import { modelBridgeCatalog, modelBridgeModelLabel, modelBridgeOfferedModels, modelBridgePickerModels } from '../../shared/model-bridge-catalogs.mjs';
import { discoverModelBridgeModels } from './model-bridge-settings-routes.mjs';
import { GEMINI_PLAN_LOGIN_STATES } from '../../shared/gemini-plan.mjs';

// Select Models → Refresh with agy signed out (the notice reads "… models were kept: <this>").
export const GEMINI_PLAN_REFRESH_SIGNED_OUT = 'not signed in. Sign in under Settings → Providers → Gemini → Antigravity → Sign in with Google';
import { MODEL_REFRESH_INTERVAL_HOURS_CHOICES, MODEL_REFRESH_PROVIDERS, DEFAULT_MODEL_REFRESH_AUTO, DEFAULT_MODEL_REFRESH_INTERVAL_HOURS } from '../../shared/model-refresh-schedule.mjs';

export function buildReasoningByModelFromVariantRows(rows = []) {
  const map = {};
  for (const row of Array.isArray(rows) ? rows : []) {
    const baseModelId = String(row?.baseModelId || '').trim().toLowerCase();
    if (!baseModelId) continue;
    const effort = String(row?.reasoningEffort || '').trim().toLowerCase();
    if (!effort) continue;
    const current = map[baseModelId] || [];
    if (!current.includes(effort)) current.push(effort);
    map[baseModelId] = current;
  }
  return map;
}

export function buildModelVariantCatalogPayload({
  rows = [],
  modelState = {},
  reasoningEfforts = [],
  contextLimitsByModel = null,
  modelMetadataByModel = null,
} = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const enabledVariantIds = safeRows
    .filter((row) => !!row?.enabled)
    .map((row) => row.variantId);
  const reasoningByModel = modelState?.reasoningByModel && typeof modelState.reasoningByModel === 'object'
    ? modelState.reasoningByModel
    : buildReasoningByModelFromVariantRows(safeRows);
  const effectiveContextLimitsByModel = contextLimitsByModel && typeof contextLimitsByModel === 'object'
    ? contextLimitsByModel
    : (modelState?.contextLimitsByModel && typeof modelState.contextLimitsByModel === 'object'
      ? modelState.contextLimitsByModel
      : {});
  return {
    variants: safeRows.map((row) => ({
      variantId: row.variantId,
      baseModelId: row.baseModelId,
      provider: row.provider,
      label: row.label,
      releaseStatus: row.releaseStatus || null,
      reasoningEffort: row.reasoningEffort || null,
      contextLimitTokens: row.contextLimitTokens || null,
      longContextLimitTokens: row.longContextLimitTokens || null,
      pricing: row.pricing || null,
      enabled: !!row.enabled,
      sortOrder: row.sortOrder,
    })),
    enabledVariantIds,
    reasoningByModel,
    source: modelState?.source || null,
    refreshedAt: modelState?.refreshedAt || null,
    warning: modelState?.warning || null,
    error: modelState?.error || null,
    reasoningEfforts: Array.isArray(reasoningEfforts) ? reasoningEfforts : [],
    contextLimitsByModel: effectiveContextLimitsByModel,
    modelMetadataByModel: modelMetadataByModel && typeof modelMetadataByModel === 'object'
      ? modelMetadataByModel
      : (modelState?.modelMetadataByModel || {}),
  };
}

export function registerModelRoutes(app, deps, shared) {
  const {
    auth,
    io,
    ensureSessionId,
    updateModelCatalog,
    listModelVariantRows,
    refreshModelVariantCatalogFromCli,
    setEnabledModelVariants,
    fetchUsageSummary,
    // A bridge provider's stored settings (model-bridge-provider.mjs).
    getModelBridgeSettings = null,
    // The Codex plan's switch (else openAICodexProvider.plan's switch and the
    // sign-in on this relay). Its account host is deps.codexPlanAccount, else
    // the one openAICodexProvider.account() holds (sharedCodexPlanUsage).
    isCodexPlanEnabled = null,
    // This relay's id when it has one ('' on a relay that never needed one).
    usageRelayId = () => '',
  } = deps;
  const {
    getModelCatalogState,
    getOpenAIProviderSettings,
    getClaudeProviderSettings,
    getCursorProviderSettings,
    getGrokProviderSettings,
    getDeepSeekProviderSettings,
    getClaudeApiProviderSettings,
    buildModelCatalogWithProviders,
    modelsUpdatedPayload,
    countUnseenNewModels,
    providerRefreshTable,
    getCopilotModelState,
    setCopilotAutoEnableNew,
    markCopilotModelsSeen,
    markProviderModelsSeen,
    modelRefreshLedger,
    modelRefreshSettings,
    deepseekSettingsService,
    claudeApiSettingsService,
    claudeCloudSettingsService,
    planUsageService,
    claudeAccountUsageService,
    fetchCopilotBillingUsage,
    fetchGrokBillingUsage,
    fetchCursorDashboardUsage,
    getCursorDashboardTokenSettings,
    deepseekBalanceService,
    deepseekUsageImportService,
    getCursorPlanAllowanceSettings,
    getGrokPlanAllowanceSettings,
    claudeApiPlanUsage,
    getOpenAIImageSpendState,
    // The Qwen image spend against its own cap: a row on the same card.
    getQwenImageSpendState = null,
    qwenSettingsService = null,
    tokenUsageService,
    // The Copilot switch (copilot-settings-service.mjs); absent, Copilot is on.
    isCopilotEnabled = () => true,
  } = shared;

  // Each provider tab's switch, "New" tags and fallback warning.
  function modelStateFields(settings) {
    return {
      autoEnableNew: settings?.autoEnableNew !== false,
      unseen: Array.isArray(settings?.unseenModels) ? settings.unseenModels : [],
      fallback: settings?.fallback === true,
    };
  }

  // The Select Models tabs of the providers new in 0.9.49: each lists its
  // runtime's models and which are on (none stored: all). They keep no "New"
  // flags or auto-enable switch; null while the provider is off.
  function geminiPlanModelsBlock() {
    const service = deps.geminiPlanSettingsService || null;
    let settings = null;
    try { settings = service?.readSettings?.() || null; } catch { settings = null; }
    if (settings?.enabled !== true) return null;
    const listed = (Array.isArray(settings.models) ? settings.models : [])
      .map((model) => ({ id: String(model?.modelId || '').trim(), name: String(model?.name || '').trim() }))
      .filter((model) => model.id);
    const availableModels = [...new Set(listed.map((model) => model.id))];
    const on = new Set(Array.isArray(settings.enabledModels) ? settings.enabledModels : []);
    const picked = availableModels.filter((id) => on.has(id));
    return {
      availableModels,
      enabledModels: picked.length ? picked : availableModels,
      modelNames: Object.fromEntries(listed.filter((model) => model.name).map((model) => [model.id, model.name])),
    };
  }

  function modelBridgeModelsBlock(kind) {
    let settings = null;
    try { settings = typeof getModelBridgeSettings === 'function' ? getModelBridgeSettings(kind) : null; } catch { settings = null; }
    if (settings?.enabled !== true) return null;
    const availableModels = modelBridgeOfferedModels(kind, settings.models);
    return {
      availableModels,
      enabledModels: modelBridgePickerModels(kind, settings.models, settings.enabledModels),
      modelNames: Object.fromEntries(availableModels.map((id) => [id, modelBridgeModelLabel(kind, id)])),
    };
  }

  function openAICodexModelsBlock() {
    let selection = null;
    try { selection = deps.openAICodexProvider?.selection?.() || null; } catch { selection = null; }
    if (selection?.enabled !== true) return null;
    return {
      availableModels: selection.availableModels,
      enabledModels: selection.enabledModels,
      modelNames: Object.fromEntries(selection.availableModels.map((id) => [id, modelBridgeModelLabel('openai-api', id)])),
    };
  }

  // Select Models → Codex (the ChatGPT plan): the account's list, while signed in and on.
  function codexPlanModelsBlock() {
    let selection = null;
    try { selection = deps.openAICodexProvider?.plan?.selection?.() || null; } catch { selection = null; }
    if (selection?.enabled !== true) return null;
    return {
      availableModels: selection.availableModels,
      enabledModels: selection.enabledModels,
      modelNames: Object.fromEntries(selection.availableModels.map((id) => [id, modelBridgeModelLabel('openai-api', id)])),
    };
  }

  // Why agy's status gave no model list. A signed-out probe answers no
  // message of its own; a launch refused before agy ran carries the
  // refusal's message under `agy`.
  function geminiPlanRefreshError(status) {
    if (status?.message) return String(status.message);
    if (status?.state === GEMINI_PLAN_LOGIN_STATES.signedOut) return GEMINI_PLAN_REFRESH_SIGNED_OUT;
    if (status?.agy?.message) return String(status.agy.message);
    return null;
  }

  // Refresh: the bridge providers ask their model list again (Codex runs the
  // openai-api list), gemini-plan checks agy's status, which stores agy's list.
  async function refreshNewProviderModels() {
    const out = {};
    const service = deps.modelBridgeSettingsService || null;
    const jobs = MODEL_BRIDGE_PROVIDER_TYPES.map(async (kind) => {
      const settings = service?.getSettings?.(kind);
      if (!settings?.configured || settings.enabled !== true) return;
      try {
        const result = await (deps.discoverModelBridgeModels || discoverModelBridgeModels)(kind, { apiKey: settings.apiKey, baseUrl: settings.baseUrl });
        if (result.ok) service.setModels(kind, result.models);
        out[kind] = { ok: result.ok, models: result.models, error: result.error };
      } catch (error) {
        out[kind] = { ok: false, error: String(error?.message || error || 'model discovery failed') };
      }
    });
    const geminiPlan = deps.geminiPlanSettingsService || null;
    if (geminiPlan?.readSettings?.().enabled === true && geminiPlan.agyState?.().state === 'ok') {
      jobs.push(geminiPlan.status({ force: true }).then((status) => {
        out['gemini-plan'] = { ok: !!status?.models, error: status?.models ? null : geminiPlanRefreshError(status) };
      }, (error) => {
        out['gemini-plan'] = { ok: false, error: String(error?.message || error || 'sign-in check failed') };
      }));
    }
    // codex-plan asks its account host (model/list) while signed in and on.
    const codexPlan = deps.openAICodexProvider?.plan || null;
    if (codexPlan?.isEnabled?.() === true) {
      jobs.push(Promise.resolve(codexPlan.refreshModels()).then((result) => {
        out['codex-plan'] = { ok: result?.ok === true, models: result?.models?.map?.((model) => model.id) || [], error: result?.ok ? null : (result?.message || null) };
      }, (error) => {
        out['codex-plan'] = { ok: false, error: String(error?.message || error || 'model list failed') };
      }));
    }
    await Promise.allSettled(jobs);
    return out;
  }

  function buildModelVariantCatalogPayloadForRoute() {
    const rows = isCopilotEnabled() && typeof listModelVariantRows === 'function' ? listModelVariantRows() : []; // none of Copilot's while it is off
    const modelState = getModelCatalogState();
    const openAISettings = getOpenAIProviderSettings();
    const claudeSettings = getClaudeProviderSettings();
    const cursorSettings = getCursorProviderSettings();
    const grokSettings = getGrokProviderSettings();
    const deepseekSettings = getDeepSeekProviderSettings();
    const claudeApiSettings = getClaudeApiProviderSettings();
    return {
      ...buildModelVariantCatalogPayload({
        rows,
        modelState,
        reasoningEfforts: modelState.reasoningEfforts || [],
        contextLimitsByModel: modelState.contextLimitsByModel || {},
        modelMetadataByModel: modelState.modelMetadataByModel || {},
      }),
      copilotModelState: getCopilotModelState(),
      openaiModels: openAISettings?.enabled === true
        ? {
            availableModels: Array.isArray(openAISettings.availableModels) ? openAISettings.availableModels : [],
            enabledModels: Array.isArray(openAISettings.models) ? openAISettings.models : [],
            ...modelStateFields(openAISettings),
          }
        : null,
      claudeModels: claudeSettings?.enabled === true
        ? {
            availableModels: Array.isArray(claudeSettings.availableModels) ? claudeSettings.availableModels : [],
            enabledModels: Array.isArray(claudeSettings.models) ? claudeSettings.models : [],
            ...modelStateFields(claudeSettings),
          }
        : null,
      cursorModels: cursorSettings?.enabled === true
        ? {
            availableModels: Array.isArray(cursorSettings.availableModels) ? cursorSettings.availableModels : [],
            enabledModels: Array.isArray(cursorSettings.models) ? cursorSettings.models : [],
            ...modelStateFields(cursorSettings),
          }
        : null,
      grokModels: grokSettings?.enabled === true
        ? {
            availableModels: Array.isArray(grokSettings.availableModels) ? grokSettings.availableModels : [],
            enabledModels: Array.isArray(grokSettings.models) ? grokSettings.models : [],
            ...modelStateFields(grokSettings),
          }
        : null,
      deepseekModels: deepseekSettings?.enabled === true
        ? {
            availableModels: Array.isArray(deepseekSettings.availableModels) ? deepseekSettings.availableModels : [],
            enabledModels: Array.isArray(deepseekSettings.models) ? deepseekSettings.models : [],
            ...modelStateFields(deepseekSettings),
          }
        : null,
      // The Select Models → Claude API tab: its own list, "[1m]" ids included
      // (the tab shows them as on the Claude tab).
      claudeApiModels: claudeApiSettings?.enabled === true
        ? {
            availableModels: Array.isArray(claudeApiSettings.availableModels) ? claudeApiSettings.availableModels : [],
            enabledModels: Array.isArray(claudeApiSettings.models) ? claudeApiSettings.models : [],
            discovered: claudeApiSettings.discovered === true,
            ...modelStateFields(claudeApiSettings),
          }
        : null,
      geminiPlanModels: geminiPlanModelsBlock(),
      geminiApiModels: modelBridgeModelsBlock('gemini'),
      openaiApiModels: modelBridgeModelsBlock('openai-api'),
      openaiCodexModels: openAICodexModelsBlock(),
      codexPlanModels: codexPlanModelsBlock(),
    };
  }

  app.get('/api/model-variants', auth, (req, res) => {
    ensureSessionId(req, res);
    res.json(buildModelVariantCatalogPayloadForRoute());
  });

  app.post('/api/model-variants/refresh', auth, async (req, res) => {
    ensureSessionId(req, res);
    if (typeof refreshModelVariantCatalogFromCli !== 'function') {
      return res.status(501).json({ error: 'Model refresh is unavailable' });
    }
    try {
      // The help-text CLI refresh beside every enabled provider's discovery
      // (provider-model-refresh.mjs; Copilot discovery gates itself on an
      // installed CLI). Only a failed CLI refresh fails the request. While
      // Copilot is switched off its CLI is not asked at all.
      const [cliRefresh, providerRefresh, newProviderRefresh] = await Promise.allSettled([
        isCopilotEnabled() ? refreshModelVariantCatalogFromCli() : null,
        refreshProviderModels({ table: providerRefreshTable, reason: 'manual-refresh', ...(modelRefreshLedger?.redact ? { redact: modelRefreshLedger.redact } : {}) }),
        refreshNewProviderModels(),
      ]);
      const newResults = newProviderRefresh.status === 'fulfilled' ? newProviderRefresh.value : {};
      if (cliRefresh.status === 'rejected') throw cliRefresh.reason;
      const results = providerRefresh.status === 'fulfilled' ? providerRefresh.value.results : {};
      io.emit('models_updated', modelsUpdatedPayload(
        getModelCatalogState(),
      ));
      return res.json({
        ok: true,
        ...buildModelVariantCatalogPayloadForRoute(),
        openAIModelDiscovery: results.openai,
        claudeModelDiscovery: results.claude,
        cursorModelDiscovery: results.cursor,
        grokModelDiscovery: results.grok,
        deepseekModelDiscovery: results.deepseek,
        claudeApiModelDiscovery: results['claude-api'],
        geminiPlanModelDiscovery: newResults['gemini-plan'],
        geminiApiModelDiscovery: newResults.gemini,
        openaiApiModelDiscovery: newResults['openai-api'],
        copilotModelDiscovery: results.github,
      });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: String(error?.message || error || 'Model refresh failed'),
      });
    }
  });

  app.patch('/api/model-variants', auth, (req, res) => {
    ensureSessionId(req, res);
    if (typeof setEnabledModelVariants !== 'function') {
      return res.status(501).json({ error: 'Model variant updates are unavailable' });
    }
    const hasVariantIds = Array.isArray(req.body?.enabledVariantIds);
    const autoEnableNew = req.body?.autoEnableNew;
    if (autoEnableNew !== undefined && typeof autoEnableNew !== 'boolean') {
      return res.status(400).json({ error: 'autoEnableNew must be true or false' });
    }
    if (!hasVariantIds && autoEnableNew === undefined) {
      return res.status(400).json({ error: 'No model variant update provided' });
    }
    const enabledVariantIds = hasVariantIds
      ? req.body.enabledVariantIds.map((value) => String(value || '').trim()).filter(Boolean)
      : [];
    // Every row off would leave the pickers with the fallback model only.
    if (hasVariantIds && !enabledVariantIds.length) {
      return res.status(400).json({ error: 'Select at least one model variant' });
    }
    // The rows the browser drew: only those change (an older page sends none).
    const shownVariantIds = Array.isArray(req.body?.shownVariantIds)
      ? req.body.shownVariantIds.map((value) => String(value || '').trim()).filter(Boolean)
      : null;
    if (hasVariantIds) setEnabledModelVariants(enabledVariantIds, shownVariantIds ? { shownVariantIds } : undefined);
    if (typeof autoEnableNew === 'boolean') setCopilotAutoEnableNew?.(autoEnableNew);
    io.emit('models_updated', modelsUpdatedPayload(
      getModelCatalogState(),
    ));
    return res.json({
      ok: true,
      ...buildModelVariantCatalogPayloadForRoute(),
    });
  });

  // Select Models was opened: every provider's "New" flags clear.
  app.post('/api/model-variants/seen', auth, (req, res) => {
    ensureSessionId(req, res);
    const markers = [
      () => markCopilotModelsSeen(),
      () => markProviderModelsSeen('openai'),
      () => markProviderModelsSeen('claude'),
      () => markProviderModelsSeen('cursor'),
      () => markProviderModelsSeen('grok'),
      () => deepseekSettingsService?.markModelsSeen?.() === true,
      () => claudeApiSettingsService?.markModelsSeen?.() === true,
    ];
    let changed = false;
    for (const mark of markers) {
      try {
        if (mark() === true) changed = true;
      } catch {
        /* one provider's map does not hold up the others */
      }
    }
    if (changed) {
      io.emit('models_updated', modelsUpdatedPayload(
        getModelCatalogState(),
      ));
    }
    return res.json({ ok: true, unseenNewModelCount: countUnseenNewModels() });
  });

  // "Check for new models" (Settings → General → Models): the switch, the
  // interval, the providers left out, and each enabled provider's last check.
  function modelRefreshSettingsPayload(settings) {
    const last = modelRefreshLedger?.readLast?.() || {};
    const lastOf = (id) => (last[id] ? { at: last[id].at, ok: last[id].ok, error: last[id].error } : null);
    const ask = (id, gate) => {
      try {
        return providerRefreshTable[id]?.[gate]?.() === true;
      } catch {
        return false;
      }
    };
    // Every switched-on provider; one that is not set up is not checked and
    // says so.
    const providers = MODEL_REFRESH_PROVIDERS
      .filter(({ id }) => ask(id, 'isEnabled'))
      .map(({ id, label }) => ({ id, label, setUp: ask(id, 'isSetUp'), last: lastOf(id) }));
    return {
      auto: settings.auto,
      intervalHours: settings.intervalHours,
      intervalChoices: [...MODEL_REFRESH_INTERVAL_HOURS_CHOICES],
      default: { auto: DEFAULT_MODEL_REFRESH_AUTO, intervalHours: DEFAULT_MODEL_REFRESH_INTERVAL_HOURS },
      excluded: settings.excluded,
      providers,
      last: Object.fromEntries(Object.keys(last).map((id) => [id, { at: last[id].at, ok: last[id].ok }])),
    };
  }

  app.get('/api/model-refresh-settings', auth, (_req, res) => {
    if (!modelRefreshSettings) return res.status(501).json({ error: 'Model refresh settings are unavailable' });
    return res.json(modelRefreshSettingsPayload(modelRefreshSettings.get()));
  });

  app.post('/api/model-refresh-settings', auth, (req, res) => {
    if (!modelRefreshSettings) return res.status(501).json({ error: 'Model refresh settings are unavailable' });
    const result = modelRefreshSettings.update(req.body);
    if (!result.ok) return res.status(400).json({ error: result.error });
    return res.json(modelRefreshSettingsPayload(result.settings));
  });

  app.get('/api/models', auth, (req, res) => {
    ensureSessionId(req, res);
    const modelState = buildModelCatalogWithProviders(
      getModelCatalogState(),
    );
    res.json({
      models: modelState.models,
      currentModel: modelState.currentModel,
      defaultModel: modelState.defaultModel,
      reasoningByModel: modelState.reasoningByModel || {},
      reasoningByProvider: modelState.reasoningByProvider || {},
      reasoningOffUnsupportedByProvider: modelState.reasoningOffUnsupportedByProvider || {},
      reasoningEfforts: modelState.reasoningEfforts || [],
      contextLimitsByModel: modelState.contextLimitsByModel || {},
      modelMetadataByModel: modelState.modelMetadataByModel || {},
      // Enabled models the last authoritative snapshot no longer listed: they
      // stay in models[] (a selection must not vanish) but pickers grey them.
      unavailableModels: Array.isArray(modelState.unavailableModels) ? modelState.unavailableModels : [],
      claudeContextTiersByModel: modelState.claudeContextTiersByModel || {},
      claudeApiContextTiersByModel: modelState.claudeApiContextTiersByModel || {},
      providersByModel: modelState.providersByModel || {},
      // Models flagged new in Select Models: the menu item's dot.
      unseenNewModelCount: countUnseenNewModels(),
      stale: modelState.stale,
      metadataValid: modelState.metadataValid === true,
      reasoningMetadataValid: modelState.reasoningMetadataValid === true,
      refreshedAt: modelState.refreshedAt,
      source: modelState.source,
      warning: modelState.warning,
      error: modelState.error,
    });
  });

  app.post('/api/models/snapshot', auth, (req, res) => {
    const { models, currentModel, defaultModel, source, error, contextLimitsByModel, modelMetadataByModel } = req.body || {};
    updateModelCatalog({
      models: Array.isArray(models) ? models : [],
      currentModel,
      defaultModel,
      contextLimitsByModel,
      modelMetadataByModel,
      source: source || 'relay-extension',
      error,
    });
    io.emit('models_updated', modelsUpdatedPayload(
      getModelCatalogState(),
    ));
    res.json({
      ok: true,
      ...getModelCatalogState(),
    });
  });

  // GET /api/usage — unified plan usage across every configured provider.
  //
  // Plan-first: subscription credits, rate-limit windows and reset times, with
  // token/cost diagnostics carried as collapsible detail sections. Each
  // provider is independent — a failing source yields an "unavailable" card
  // rather than a failed response — so the modal always renders something.
  // The live reads behind the usage modal (GitHub quota and billing, Grok,
  // Cursor, the Claude account) each take a second or more. The modal asks
  // for the provider on screen only (`?providers=github,claude`); the other
  // cards are built from the last live answer kept here, and the answer says
  // which cards are live (`live`) and when each was read (`fetchedAt`). No
  // parameter = everything live, as before. `cached=1` makes the answer
  // cache-only for every provider not named: nothing is read for it, also
  // when nothing is kept yet (its read time is then null: not read yet), so
  // `?cached=1` alone reads no provider at all.
  const usageLiveCache = {
    copilot: null, // { summary, error, at }
    copilotBilling: null, // { value, at }
    grokBilling: null,
    // Why the last Grok quota read had no figure, and when it ran: kept apart
    // from `grokBilling` so a failed read never replaces a good answer there.
    grokBillingLastTry: null, // { reason, httpStatus, keys, checkedAt }
    cursorBilling: null,
    deepseekBalance: null,
  };
  // `claude-api`'s card is read from the relay's own books on every answer.
  // So are the bridge providers' with a catalog row (openai-api;
  // plan-usage-model-bridge.mjs).
  const BRIDGE_USAGE_IDS = MODEL_BRIDGE_PROVIDER_TYPES.filter((kind) => modelBridgeCatalog(kind));
  // gemini-plan's card is read from the books and the last quota check (no agy run).
  const USAGE_PROVIDER_IDS = ['github', 'claude', 'claude-cloud', 'cursor', 'grok', 'deepseek', 'claude-api', 'gemini-plan', CODEX_PLAN_PROVIDER_ID, ...BRIDGE_USAGE_IDS];

  function parseUsageProviders(raw) {
    const text = Array.isArray(raw) ? raw.join(',') : String(raw ?? '');
    if (!text.trim()) return null;
    // An openai-codex chat's usage is the openai-api card's.
    const ids = text.split(',').map((part) => part.trim().toLowerCase()).filter(Boolean)
      .map((id) => (id === 'openai-codex' ? 'openai-api' : id));
    if (ids.includes('all')) return null;
    return new Set(ids.filter((id) => USAGE_PROVIDER_IDS.includes(id)));
  }

  function buildGeminiPlanReportCard(conversationId, locale) {
    const service = deps.geminiPlanSettingsService || null;
    if (!service) return null;
    try {
      let hasTurns = false;
      try { hasTurns = (tokenUsageService?.readPeriods?.({ provider: 'gemini-plan' })?.groups || []).length > 0; } catch {}
      const runtimeSession = conversationId ? deps.stmts?.getRuntimeSessionByConversation?.get?.(conversationId) : null;
      return buildGeminiPlanCard({
        enabled: service.readSettings?.()?.enabled === true,
        hasTurns,
        quota: service.lastQuota?.() || null,
        contextFill: geminiPlanContextFillOf(runtimeSession),
        locale,
      });
    } catch {
      return null;
    }
  }

  // Codex (ChatGPT plan): the limits the workers forwarded, and a read through
  // the account host on "Check now" or when the card is opened with none.
  const codexPlanUsage = sharedCodexPlanUsage(deps, planUsageService);
  // A sign-out or another account drops the stored reading (it is that sign-in's).
  try {
    deps.openAICodexProvider?.onAccountEvent?.((event) => {
      if (event?.type === 'signed_out') codexPlanUsage?.forget();
      else codexPlanUsage?.accountChanged().catch(() => {});
    });
  } catch {}
  function codexPlanOn() {
    try {
      if (isCodexPlanEnabled) return isCodexPlanEnabled() === true;
      // codex-plan's switch (codex_plan_enabled) and the sign-in on this relay.
      const plan = deps.openAICodexProvider?.plan;
      if (typeof plan?.isEnabled === 'function' && plan.isEnabled() !== true) return false;
      return codexPlanUsage?.signedIn() === true;
    } catch { return false; }
  }

  async function buildCodexPlanReportCard(wanted, locale) {
    if (!codexPlanUsage) return null;
    try {
      const enabled = codexPlanOn();
      if (wanted) await codexPlanUsage.refreshIfDue({ enabled });
      let hasTurns = false;
      try { hasTurns = (tokenUsageService?.readPeriods?.({ provider: CODEX_PLAN_PROVIDER_ID })?.groups || []).length > 0; } catch {}
      return codexPlanUsage.buildCard({ enabled, hasTurns, locale });
    } catch {
      return null;
    }
  }

  // "Check now" on the Codex card: one limits read, the person's click only.
  app.post(CODEX_PLAN_LIMITS_CHECK_ROUTE, auth, async (_req, res) => {
    if (!codexPlanUsage) return res.status(503).json({ error: 'Plan usage storage is unavailable' });
    const result = await codexPlanUsage.check();
    return res.status(result?.ok ? 200 : 502).json({ ok: result?.ok === true, check: result });
  });

  app.get('/api/usage', auth, async (req, res) => {
    const wantsLegacyOnly = String(req.query?.legacy || '').trim() === '1';
    const cacheOnly = String(req.query?.cached || '').trim() === '1';
    // The device's UI locale for the cards' own text; anything unsupported is English.
    const locale = matchLocale(req.query?.locale) || SOURCE_LOCALE;
    const requested = parseUsageProviders(req.query?.providers) ?? (cacheOnly ? new Set() : null);
    const live = (id) => requested === null || requested.has(id);
    const nowIso = () => new Date().toISOString();
    // Copilot switched off: neither its quota nor its billing is read, and
    // it has no card.
    const copilotOn = isCopilotEnabled();

    // The Copilot quota: live, or the last live answer.
    const readCopilotSummary = async () => {
      if (!copilotOn) return { summary: null, error: null, at: nowIso() };
      if (!live('github') && usageLiveCache.copilot) return usageLiveCache.copilot;
      if (!live('github') && cacheOnly) return { summary: null, error: tServer(locale, 'planUsage.copilot.notReadYet', 'Not read yet.'), at: null };
      let summary = null;
      let error = null;
      // A missing GitHub token's code and gh's reason, for the card's own wording.
      let errorFields = {};
      try {
        summary = await fetchUsageSummaryPromise(fetchUsageSummary);
      } catch (fetchError) {
        error = String(fetchError?.message || fetchError || 'Failed to fetch usage data');
        errorFields = githubTokenErrorFields(fetchError);
      }
      const entry = { summary, error, ...errorFields, at: nowIso() };
      // A failure is not kept over a good answer.
      if (summary || !usageLiveCache.copilot) usageLiveCache.copilot = entry;
      return entry;
    };

    if (wantsLegacyOnly || !planUsageService) {
      if (!copilotOn) return res.status(409).json({ error: 'Copilot is switched off on this relay', code: 'COPILOT_NOT_ENABLED' });
      const { summary, error } = await readCopilotSummary();
      if (!summary) return res.status(500).json({ error: error || 'Usage is unavailable' });
      return res.json(summary);
    }

    // Each best-effort read: live when asked for, else the cached answer.
    const cachedOrLive = async (key, wanted, read) => {
      if (!wanted && usageLiveCache[key]) return usageLiveCache[key];
      if (!wanted && cacheOnly) return { value: null, at: null };
      let value = null;
      try {
        value = await read();
      } catch {
        value = null;
      }
      const entry = { value, at: nowIso() };
      if (value !== null || !usageLiveCache[key]) usageLiveCache[key] = entry;
      return entry;
    };

    const claudeSettings = getClaudeProviderSettings();
    const cursorSettings = getCursorProviderSettings();
    const grokSettings = getGrokProviderSettings();
    const deepseekSettings = getDeepSeekProviderSettings();
    const deepseekEnabled = deepseekSettings?.enabled === true;
    // An unreadable export is no reason to lose the card: the estimate stays.
    const readDeepSeekActuals = () => {
      try {
        return deepseekUsageImportService?.readActuals?.() ?? null;
      } catch {
        return null;
      }
    };
    let claudeCloudEnabled = false;
    try {
      claudeCloudEnabled = claudeCloudSettingsService?.getSettings?.()?.enabled === true;
    } catch {
      claudeCloudEnabled = false;
    }

    // Live Claude account usage, three seconds at most; without it the
    // Claude card shows the last turn's snapshot. The service keeps its own
    // minute of cache; when the modal did not ask for a Claude card live,
    // the last answer is used however old it is.
    const wantsClaudeLive = live('claude') || live('claude-cloud');
    const claudeAccountPromise = typeof claudeAccountUsageService?.getAccountUsage === 'function'
      ? (wantsClaudeLive
        ? Promise.resolve()
          .then(() => claudeAccountUsageService.getAccountUsage({ timeoutMs: 3000 }))
          .catch(() => null)
        : Promise.resolve(claudeAccountUsageService.peekAccountUsage?.() ?? null))
      : Promise.resolve(null);

    // All reads side by side: the modal waits for the slowest, not the sum.
    const [copilot, billingEntry, grokEntry, cursorEntry, deepseekEntry, claudeAccount] = await Promise.all([
      readCopilotSummary(),
      cachedOrLive('copilotBilling', live('github'), () => (
        copilotOn && typeof fetchCopilotBillingUsage === 'function'
          ? fetchCopilotBillingUsage().catch((error) => ({ items: [], timePeriod: null, scope: null, error: String(error?.message || error) }))
          : null
      )),
      cachedOrLive('grokBilling', live('grok'), () => (
        grokSettings?.enabled === true && typeof fetchGrokBillingUsage === 'function'
          ? fetchGrokBillingUsage({
            onResult: (result) => {
              usageLiveCache.grokBillingLastTry = result?.reason
                ? {
                  reason: result.reason,
                  httpStatus: result.httpStatus ?? null,
                  keys: Array.isArray(result.keys) ? result.keys : null,
                  checkedAt: result.checkedAt || nowIso(),
                }
                : null;
            },
          })
          : null
      )),
      cachedOrLive('cursorBilling', live('cursor'), () => (
        cursorSettings?.enabled === true && typeof fetchCursorDashboardUsage === 'function' ? fetchCursorDashboardUsage() : null
      )),
      // The service keeps its own minute of cache and answers a failure as
      // `{ ok: false, … }`, so a failed read replaces the earlier answer here
      // (which it carries as `previous`).
      cachedOrLive('deepseekBalance', live('deepseek'), () => (
        deepseekEnabled && typeof deepseekBalanceService?.getBalance === 'function' ? deepseekBalanceService.getBalance() : null
      )),
      claudeAccountPromise,
    ]);

    // Whether a token exists at all decides which of the two very different
    // "no live bars" explanations the Cursor card shows.
    let cursorDashboardAuth = null;
    if (cursorSettings?.enabled === true) {
      try {
        cursorDashboardAuth = getCursorDashboardTokenSettings() || null;
      } catch {
        cursorDashboardAuth = null;
      }
    }

    // Built from the database on every answer, so it is always live.
    let claudeApiCard = null;
    try {
      claudeApiCard = claudeApiPlanUsage?.buildCard?.({ locale }) || null;
    } catch {
      claudeApiCard = null;
    }

    const report = planUsageService.buildReport({
      copilotSummary: copilot.summary,
      copilotError: copilot.error,
      copilotErrorCode: copilot.errorCode || null,
      copilotErrorReason: copilot.errorReason || '',
      copilotCapturedAt: copilot.at,
      copilotBilling: copilotOn ? billingEntry.value : null,
      copilotConfigured: copilotOn,
      claudeConfigured: claudeSettings?.enabled === true,
      claudeAccount,
      claudeCloudConfigured: claudeCloudEnabled,
      // The conversation the modal was opened from: a cloud conversation gets
      // its own cost on the Claude Cloud card.
      conversationId: String(req.query?.conversationId || '').trim(),
      cursorConfigured: cursorSettings?.enabled === true,
      cursorAllowances: getCursorPlanAllowanceSettings(),
      cursorBilling: cursorEntry.value,
      cursorDashboardAuth,
      grokConfigured: grokSettings?.enabled === true,
      grokAllowances: getGrokPlanAllowanceSettings(),
      grokBilling: grokEntry.value,
      // Only explains a card without a live figure.
      grokBillingFailure: grokEntry.value ? null : usageLiveCache.grokBillingLastTry,
      deepseekConfigured: deepseekEnabled,
      deepseekBalance: deepseekEnabled ? deepseekEntry.value : null,
      deepseekMonthlyBudget: deepseekEnabled ? (deepseekSettings?.monthlyBudget ?? null) : null,
      deepseekMonthlyBudgetCurrency: deepseekEnabled ? (deepseekSettings?.monthlyBudgetCurrency ?? null) : null,
      deepseekStartingBalance: deepseekEnabled && deepseekSettings?.startingBalance
        ? { amount: deepseekSettings.startingBalance, setAt: deepseekSettings.startingBalanceSetAt }
        : null,
      deepseekActuals: deepseekEnabled ? readDeepSeekActuals() : null,
      claudeApiCard,
      locale,
    });
    // OpenAI images: today's spend against the daily cap, from the booking.
    if (typeof getOpenAIImageSpendState === 'function') {
      const conversationId = String(req.query?.conversationId || '').trim();
      let imageSpendState = null;
      let imageSpendError = null;
      try {
        imageSpendState = await getOpenAIImageSpendState(conversationId ? { conversationId } : {});
      } catch (error) {
        imageSpendError = String(error?.message || error);
      }
      let openAIConfigured = false;
      try {
        openAIConfigured = getOpenAIProviderSettings()?.configured === true;
      } catch {}
      const qwen = { state: null, error: null, configured: false };
      if (typeof getQwenImageSpendState === 'function') {
        try {
          qwen.state = await getQwenImageSpendState(conversationId ? { conversationId } : {});
        } catch (error) {
          qwen.error = String(error?.message || error);
        }
        try {
          qwen.configured = qwenSettingsService?.getSettings?.()?.configured === true;
        } catch {}
      }
      const imageCard = buildOpenAIImagePlanCard({ state: imageSpendState, error: imageSpendError, configured: openAIConfigured, qwen, locale });
      if (imageCard && Array.isArray(report.providers)) report.providers.push(imageCard);
    }
    // The bridge providers' cards (openai-api with Codex), from the token
    // booking: read on every call, so in the answer from any chat, as the
    // other cards are (the page keeps only the cards an answer holds).
    if (Array.isArray(report.providers)) {
      report.providers.push(...buildModelBridgePlanCards({
        getModelBridgeSettings,
        readPeriods: tokenUsageService ? (options) => tokenUsageService.readPeriods(options) : null,
        locale,
      }));
    }
    // Gemini (Google AI plan): tokens and context from ACP, and the last
    // "Check quota now" answer; building it never runs agy.
    const geminiPlanCard = buildGeminiPlanReportCard(String(req.query?.conversationId || '').trim(), locale);
    if (geminiPlanCard && Array.isArray(report.providers)) report.providers.push(geminiPlanCard);
    const codexPlanCard = await buildCodexPlanReportCard(live(CODEX_PLAN_PROVIDER_ID), locale);
    if (codexPlanCard && Array.isArray(report.providers)) report.providers.push(codexPlanCard);
    // Every tab's Tokens sections, from the token booking.
    if (tokenUsageService) {
      appendTokenSections(report.providers, (options) => tokenUsageService.readPeriods(options), {
        // A tab names its models as its other rows do: the Claude API tab as
        // its spend rows (the Console's names), DeepSeek with its own labels,
        // the Claude tab with Claude's; the raw id where there is none.
        modelLabelFor: (provider) => {
          if (provider === 'claude-api' && typeof claudeApiPlanUsage?.modelLabel === 'function') {
            return (model) => claudeApiPlanUsage.modelLabel(model);
          }
          if (provider === 'deepseek') return (model) => deepseekModelLabel(model);
          if (isModelBridgeProviderType(provider)) return (model) => modelBridgeModelLabel(provider, model);
          if (provider === 'claude') return (model) => claudeAttributionModelLabel(model);
          return null;
        },
        // The OpenAI card counts Codex too: each path's tokens under its name.
        pathsFor: (provider) => modelBridgeCardPaths(provider),
        locale,
      });
    }

    const fetchedAt = {
      github: copilot.at,
      claude: claudeAccount?.fetchedAt || null,
      'claude-cloud': claudeAccount?.fetchedAt || null,
      cursor: cursorEntry.at,
      grok: grokEntry.at,
      deepseek: deepseekEntry.value?.fetchedAt || deepseekEntry.at,
      'claude-api': nowIso(),
      'gemini-plan': nowIso(),
      // The stored reading's own time, never "now" for an old reading; a card
      // without limits (forgotten, or no check went through) was never read.
      [CODEX_PLAN_PROVIDER_ID]: codexPlanCard?.meters?.length ? (codexPlanCard.capturedAt || null) : null,
      ...Object.fromEntries(BRIDGE_USAGE_IDS.map((kind) => [kind, nowIso()])),
    };
    // A Claude, Cursor, Grok or DeepSeek card the relay has no live answer for
    // takes its stored snapshot's time (the last turn, or the stored balance):
    // the page keeps the newer reading per card, and keeps a kept live figure
    // over a card without one (plan-usage-cache.mjs). A card with no snapshot
    // keeps null: it was never read. The Claude Cloud card does not: its
    // snapshot holds no credit, which only the account read gives, so that
    // card stays due for a live read.
    for (const card of Array.isArray(report.providers) ? report.providers : []) {
      if (['claude', 'cursor', 'grok', 'deepseek'].includes(card?.provider) && !fetchedAt[card.provider] && card.capturedAt) {
        fetchedAt[card.provider] = card.capturedAt;
      }
    }
    // Legacy top-level fields stay alongside `providers` so an older cached
    // client shell keeps working through a PWA update.
    return res.json({
      ...(copilot.summary || {}),
      ...report,
      live: USAGE_PROVIDER_IDS.filter(live),
      // Which relay answered: the page keeps one capture per relay.
      relayId: (() => { try { return String(usageRelayId() || ''); } catch { return ''; } })(),
      fetchedAt,
    });
  });
}
