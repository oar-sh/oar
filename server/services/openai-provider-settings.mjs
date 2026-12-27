/**
 * The OpenAI provider's settings: its key, switch, endpoint and the models
 * it offers, all kept in the app_settings table, and the model
 * discovery against the endpoint's /models.
 *
 * createOpenAIProviderSettings(deps) binds the relay's settings reader, its
 * statements and its model map (provider-model-state.mjs), reading deps at
 * each call. It keeps no state of its own: the table is the only copy.
 */

import { isOpenAIModelId, isSafeProviderModelId } from '../../shared/model-id.mjs';
import { scrubOpenAIKey } from '../../shared/openai-key-scrub.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';

export const OPENAI_API_KEY_SETTING_KEY = 'openai_api_key';
const OPENAI_ENABLED_SETTING_KEY = 'openai_enabled';
const OPENAI_MODELS_SETTING_KEY = 'openai_models';
const OPENAI_BASE_URL_SETTING_KEY = 'openai_base_url';
const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
// The last real call to OpenAI with the stored key and base URL (JSON
// { at, ok, source, error }); dropped when either changes.
export const OPENAI_LAST_CALL_SETTING_KEY = 'openai_last_call';
const LAST_CALL_ERROR_MAX = 300;
const LAST_CALL_SOURCES = new Set(['models', 'image', 'audio']);

/**
 * What the settings show of the key: `{ state, at, source, error }`, state
 * `none` (no key), `untested` (saved, no call made with it yet), `ok` or
 * `failed` (the last real call's result, its error scrubbed).
 */
export function openAILastCallView(raw, configured) {
  if (!configured) return { state: 'none', at: null, source: null, error: null };
  let value = null;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    value = null;
  }
  if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') return { state: 'untested', at: null, source: null, error: null };
  return {
    state: value.ok ? 'ok' : 'failed',
    at: typeof value.at === 'string' ? value.at : null,
    source: LAST_CALL_SOURCES.has(value.source) ? value.source : null,
    error: value.ok ? null : (String(value.error || '').slice(0, LAST_CALL_ERROR_MAX) || 'failed'),
  };
}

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
      const failed = scrubOpenAIKey(error?.message || 'OpenAI model discovery failed', settings.apiKey);
      noteOpenAICall({ ok: false, source: 'models', error: failed });
      return { ok: false, models: settings.models, error: failed };
    }
    if (!response.ok) {
      const detail = String(await response.text().catch(() => '')).trim().slice(0, 240);
      // OpenAI's wrong-key answer quotes the key masked.
      const failed = scrubOpenAIKey(`OpenAI model discovery failed (${response.status})${detail ? `: ${detail}` : ''}`, settings.apiKey);
      noteOpenAICall({ ok: false, source: 'models', error: failed });
      return { ok: false, models: settings.models, error: failed };
    }
    // The endpoint answered with the key: it works, whatever the list holds.
    noteOpenAICall({ ok: true, source: 'models' });
    let payload;
    try {
      payload = await response.json();
    } catch {
      return { ok: false, models: settings.models, error: 'OpenAI model discovery returned invalid JSON' };
    }
    const models = Array.from(new Set(
      (Array.isArray(payload?.data) ? payload.data : [])
        .map((entry) => String(entry?.id || '').trim())
        .filter((modelId) => isOpenAIModelId(modelId)),
    ));
    // Nothing listed: the stored list stays.
    if (!models.length) {
      return { ok: false, models: settings.models, error: 'OpenAI model discovery returned no models' };
    }
    stmts.upsertAppSetting.run(OPENAI_MODELS_SETTING_KEY, JSON.stringify(models), new Date().toISOString());
    const { added } = providerModelState.reconcile('openai', { availableModels: getOpenAIProviderSettings().availableModels });
    return { ok: true, models, newModels: added, error: null };
  }

  /**
   * A real call with the stored key ended: `{ ok, source, error? }` (source
   * models, image or audio; error scrubbed of the key here as well). A
   * request OpenAI never saw (the cap, a bad step) is no call: not noted.
   */
  function noteOpenAICall({ ok, source, error = '' } = {}) {
    const { stmts, readAppSettingValue } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function') return;
    try {
      const apiKey = readAppSettingValue(OPENAI_API_KEY_SETTING_KEY);
      if (!apiKey) return;
      const at = new Date().toISOString();
      const value = { at, ok: ok === true, source: LAST_CALL_SOURCES.has(source) ? source : null };
      if (!value.ok) value.error = scrubOpenAIKey(String(error || 'failed'), apiKey).replace(/\s+/g, ' ').trim().slice(0, LAST_CALL_ERROR_MAX);
      stmts.upsertAppSetting.run(OPENAI_LAST_CALL_SETTING_KEY, JSON.stringify(value), at);
    } catch {}
  }

  function getOpenAIProviderSettings() {
    const { readAppSettingValue, providerModelState } = deps;
    const apiKey = readAppSettingValue(OPENAI_API_KEY_SETTING_KEY);
    const enabledSetting = readAppSettingValue(OPENAI_ENABLED_SETTING_KEY);
    const enabled = !!apiKey && (enabledSetting === '' || enabledSetting === 'true');
    let models = [];
    try {
      const parsed = JSON.parse(readAppSettingValue(OPENAI_MODELS_SETTING_KEY) || '[]');
      if (Array.isArray(parsed)) {
        models = parsed.map((value) => String(value || '').trim()).filter(Boolean);
      }
    } catch {
      models = [];
    }
    const availableModels = Array.from(new Set(models));
    // Every discovered model was offered before the model map: an upgrade
    // keeps them all on.
    const enabledModels = providerModelState.resolve('openai', { availableModels });
    return {
      configured: !!apiKey,
      enabled,
      apiKey,
      models: enabledModels.models,
      availableModels,
      enabledModels: enabledModels.models,
      autoEnableNew: enabledModels.autoEnableNew,
      fallback: enabledModels.fallback,
      unseenModels: enabledModels.unseen,
      baseUrl: readAppSettingValue(OPENAI_BASE_URL_SETTING_KEY) || DEFAULT_OPENAI_BASE_URL,
      providerType: 'openai',
      // The last real call with this key and base URL (openAILastCallView).
      lastCall: openAILastCallView(readAppSettingValue(OPENAI_LAST_CALL_SETTING_KEY), !!apiKey),
      // For the image and audio requests: their result, as the settings show it.
      noteCall: noteOpenAICall,
    };
  }

  function setOpenAIProviderSettings(update = {}) {
    const { stmts, providerModelState } = deps;
    const payload = update && typeof update === 'object' ? update : {};
    const apiKey = payload.apiKey;
    const enabled = payload.enabled;
    const enabledModels = payload.enabledModels;
    const remove = payload.remove === true;
    const hasBaseUrl = Object.prototype.hasOwnProperty.call(payload, 'baseUrl');
    const baseUrl = hasBaseUrl ? payload.baseUrl : '';
    if (typeof stmts?.upsertAppSetting?.run !== 'function' || typeof stmts?.deleteAppSetting?.run !== 'function') {
      return { ok: false, error: 'OpenAI settings are unavailable' };
    }
    const existing = getOpenAIProviderSettings();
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
      stmts.deleteAppSetting.run(OPENAI_LAST_CALL_SETTING_KEY);
      stmts.upsertAppSetting.run(OPENAI_ENABLED_SETTING_KEY, 'false', nowIso);
      // The key is the OpenAI API chats' too: their switch goes off with it.
      stmts.upsertAppSetting.run(MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].settings.codexEnabled, 'false', nowIso);
    } else {
      const normalizedApiKey = String(apiKey || '').trim();
      // A new key, or the same one against another endpoint, is untested again.
      const baseUrlChanges = hasBaseUrl
        && (String(baseUrl || '').trim() || DEFAULT_OPENAI_BASE_URL) !== existing.baseUrl;
      if ((normalizedApiKey && normalizedApiKey !== existing.apiKey) || baseUrlChanges) {
        stmts.deleteAppSetting.run(OPENAI_LAST_CALL_SETTING_KEY);
      }
      if (normalizedApiKey) {
        stmts.deleteAppSetting.run(OPENAI_MODELS_SETTING_KEY);
        stmts.upsertAppSetting.run(OPENAI_API_KEY_SETTING_KEY, normalizedApiKey, nowIso);
      }
      const hasApiKey = !!(normalizedApiKey || existing.apiKey);
      const nextEnabled = typeof enabled === 'boolean' ? enabled : (normalizedApiKey ? true : existing.enabled);
      if (nextEnabled && !hasApiKey) return { ok: false, error: 'OpenAI API key is not configured' };
      stmts.upsertAppSetting.run(OPENAI_ENABLED_SETTING_KEY, nextEnabled ? 'true' : 'false', nowIso);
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
        // turns them all off, never all on.
        providerModelState.select('openai', {
          enabledModels: Array.isArray(enabledModels)
            ? enabledModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeProviderModelId(value))
            : undefined,
          // The rows the browser drew; an older page sends none.
          shownModels: Array.isArray(payload.shownModels)
            ? payload.shownModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeProviderModelId(value))
            : getOpenAIProviderSettings().availableModels,
          autoEnableNew: payload.autoEnableNew,
        });
      }
    }
    const current = getOpenAIProviderSettings();
    return {
      ok: true,
      configured: current.configured,
      enabled: current.enabled,
      models: current.models,
      availableModels: current.availableModels,
      autoEnableNew: current.autoEnableNew,
      baseUrl: current.baseUrl,
      lastCall: current.lastCall,
    };
  }

  return { noteOpenAICall, refreshOpenAIProviderModels, getOpenAIProviderSettings, setOpenAIProviderSettings };
}
