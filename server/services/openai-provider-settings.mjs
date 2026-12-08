/**
 * The OpenAI provider's settings: its key, switch, model, endpoint and the
 * models it offers, all kept in the app_settings table, and the model
 * discovery against the endpoint's /models.
 *
 * createOpenAIProviderSettings(deps) binds the relay's settings reader, its
 * statements and its model map (provider-model-state.mjs), reading deps at
 * each call. It keeps no state of its own: the table is the only copy.
 */

import { isOpenAIModelId, isSafeProviderModelId } from '../../shared/model-id.mjs';

const DEFAULT_OPENAI_MODEL = 'gpt-4o';
export const OPENAI_API_KEY_SETTING_KEY = 'openai_api_key';
const OPENAI_ENABLED_SETTING_KEY = 'openai_enabled';
const OPENAI_MODEL_SETTING_KEY = 'openai_model';
const OPENAI_MODELS_SETTING_KEY = 'openai_models';
const OPENAI_BASE_URL_SETTING_KEY = 'openai_base_url';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.providerModelState the relay's one model map
 */
export function createOpenAIProviderSettings(deps) {
  async function refreshOpenAIProviderModels() {
    const { stmts, providerModelState } = deps;
    const settings = getOpenAIProviderSettings();
    if (!settings.enabled) return { ok: false, models: [], error: 'OpenAI API key is not configured' };
    let response;
    try {
      response = await fetch(`${settings.baseUrl}/models`, {
        headers: {
          Authorization: `Bearer ${settings.apiKey}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      return { ok: false, models: settings.models, error: error?.message || 'OpenAI model discovery failed' };
    }
    if (!response.ok) {
      const detail = String(await response.text().catch(() => '')).trim().slice(0, 240);
      return {
        ok: false,
        models: settings.models,
        error: `OpenAI model discovery failed (${response.status})${detail ? `: ${detail}` : ''}`,
      };
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, models: settings.models, error: 'OpenAI model discovery returned invalid JSON' };
    }
    const models = Array.from(new Set([
      settings.model,
      ...(Array.isArray(payload?.data) ? payload.data : [])
        .map((entry) => String(entry?.id || '').trim())
        .filter((modelId) => isOpenAIModelId(modelId)),
    ])).filter(Boolean);
    stmts.upsertAppSetting.run(OPENAI_MODELS_SETTING_KEY, JSON.stringify(models), new Date().toISOString());
    const { added } = providerModelState.reconcile('openai', { availableModels: getOpenAIProviderSettings().availableModels });
    return { ok: true, models, newModels: added, error: null };
  }

  function getOpenAIProviderSettings() {
    const { readAppSettingValue, providerModelState } = deps;
    const apiKey = readAppSettingValue(OPENAI_API_KEY_SETTING_KEY);
    const enabledSetting = readAppSettingValue(OPENAI_ENABLED_SETTING_KEY);
    const enabled = !!apiKey && (enabledSetting === '' || enabledSetting === 'true');
    const model = readAppSettingValue(OPENAI_MODEL_SETTING_KEY) || DEFAULT_OPENAI_MODEL;
    let models = [];
    try {
      const parsed = JSON.parse(readAppSettingValue(OPENAI_MODELS_SETTING_KEY) || '[]');
      if (Array.isArray(parsed)) {
        models = parsed.map((value) => String(value || '').trim()).filter(Boolean);
      }
    } catch {
      models = [];
    }
    const availableModels = Array.from(new Set([model, ...models]));
    // Every discovered model was offered before the model map: an upgrade
    // keeps them all on.
    const enabledModels = providerModelState.resolve('openai', { availableModels, defaultModel: model });
    return {
      configured: !!apiKey,
      enabled,
      apiKey,
      model,
      models: enabledModels.models,
      availableModels,
      enabledModels: enabledModels.models,
      autoEnableNew: enabledModels.autoEnableNew,
      fallback: enabledModels.fallback,
      unseenModels: enabledModels.unseen,
      baseUrl: readAppSettingValue(OPENAI_BASE_URL_SETTING_KEY) || DEFAULT_OPENAI_BASE_URL,
      providerType: 'openai',
    };
  }

  function setOpenAIProviderSettings(update = {}) {
    const { stmts, providerModelState } = deps;
    const payload = update && typeof update === 'object' ? update : {};
    const apiKey = payload.apiKey;
    const model = payload.model;
    const enabled = payload.enabled;
    const enabledModels = payload.enabledModels;
    const remove = payload.remove === true;
    const hasBaseUrl = Object.prototype.hasOwnProperty.call(payload, 'baseUrl');
    const baseUrl = hasBaseUrl ? payload.baseUrl : '';
    if (typeof stmts?.upsertAppSetting?.run !== 'function' || typeof stmts?.deleteAppSetting?.run !== 'function') {
      return { ok: false, error: 'OpenAI settings are unavailable' };
    }
    const existing = getOpenAIProviderSettings();
    const normalizedModel = String(model || existing.model || '').trim() || DEFAULT_OPENAI_MODEL;
    if (!isSafeProviderModelId(normalizedModel)) {
      return { ok: false, error: 'Invalid OpenAI model ID' };
    }
    const nowIso = new Date().toISOString();
    if (remove) {
      const providerCandidates = Array.isArray(stmts?.listRuntimeSessionProviderCandidates?.all?.())
        ? stmts.listRuntimeSessionProviderCandidates.all()
        : [];
      const startedConversationCount = providerCandidates.filter((row) => (
        String(row?.provider_type || 'github').trim().toLowerCase() === 'openai'
        && Number(row?.message_count || 0) > 0
      )).length;
      const activeQueueConversationCount = providerCandidates.filter((row) => (
        String(row?.provider_type || 'github').trim().toLowerCase() === 'openai'
        && Number(row?.active_queue_count || 0) > 0
      )).length;
      const activeConversationCount = providerCandidates.filter((row) => (
        String(row?.provider_type || 'github').trim().toLowerCase() === 'openai'
        && (Number(row?.message_count || 0) > 0 || Number(row?.active_queue_count || 0) > 0)
      )).length;
      if (activeConversationCount > 0) {
        return {
          ok: false,
          code: 'openai-key-removal-blocked',
          error: `Cannot remove OpenAI API key while ${activeConversationCount} active OpenAI conversation(s) still exist. Disable OpenAI for new conversations instead.`,
          activeConversationCount,
          startedConversationCount,
          activeQueueConversationCount,
        };
      }
      // The model map stays: a key added again finds its models as they were.
      stmts.deleteAppSetting.run(OPENAI_API_KEY_SETTING_KEY);
      stmts.deleteAppSetting.run(OPENAI_MODELS_SETTING_KEY);
      stmts.upsertAppSetting.run(OPENAI_ENABLED_SETTING_KEY, 'false', nowIso);
      stmts.upsertAppSetting.run(OPENAI_MODEL_SETTING_KEY, normalizedModel, nowIso);
    } else {
      const normalizedApiKey = String(apiKey || '').trim();
      if (normalizedApiKey) {
        stmts.deleteAppSetting.run(OPENAI_MODELS_SETTING_KEY);
        stmts.upsertAppSetting.run(OPENAI_API_KEY_SETTING_KEY, normalizedApiKey, nowIso);
      }
      const hasApiKey = !!(normalizedApiKey || existing.apiKey);
      const nextEnabled = typeof enabled === 'boolean' ? enabled : (normalizedApiKey ? true : existing.enabled);
      if (nextEnabled && !hasApiKey) return { ok: false, error: 'OpenAI API key is not configured' };
      stmts.upsertAppSetting.run(OPENAI_ENABLED_SETTING_KEY, nextEnabled ? 'true' : 'false', nowIso);
      stmts.upsertAppSetting.run(OPENAI_MODEL_SETTING_KEY, normalizedModel, nowIso);
      if (hasBaseUrl) {
        const normalizedBaseUrl = String(baseUrl || '').trim();
        if (normalizedBaseUrl && normalizedBaseUrl !== DEFAULT_OPENAI_BASE_URL) {
          stmts.upsertAppSetting.run(OPENAI_BASE_URL_SETTING_KEY, normalizedBaseUrl, nowIso);
        } else {
          stmts.deleteAppSetting.run(OPENAI_BASE_URL_SETTING_KEY);
        }
      }
      if (Array.isArray(enabledModels) || typeof payload.autoEnableNew === 'boolean') {
        // The models Select Models showed are set as ticked; an empty list
        // leaves the default model alone, never all.
        providerModelState.select('openai', {
          enabledModels: Array.isArray(enabledModels)
            ? enabledModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeProviderModelId(value))
            : undefined,
          // The rows the browser drew; an older page sends none.
          shownModels: Array.isArray(payload.shownModels)
            ? payload.shownModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeProviderModelId(value))
            : getOpenAIProviderSettings().availableModels,
          defaultModel: normalizedModel,
          autoEnableNew: payload.autoEnableNew,
        });
      }
    }
    const current = getOpenAIProviderSettings();
    return {
      ok: true,
      configured: current.configured,
      enabled: current.enabled,
      model: current.model,
      models: current.models,
      availableModels: current.availableModels,
      autoEnableNew: current.autoEnableNew,
      baseUrl: current.baseUrl,
    };
  }

  return { refreshOpenAIProviderModels, getOpenAIProviderSettings, setOpenAIProviderSettings };
}
