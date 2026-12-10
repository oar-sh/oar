/**
 * The Cursor provider's settings: its key, switch, model and the models it
 * offers with their effort tiers, the dashboard session token for the live
 * plan-quota bars, and the manual plan allowances, all kept in the
 * app_settings table; and the model discovery through the Cursor Agent SDK.
 *
 * createCursorProviderSettings(deps) binds the relay's settings reader, its
 * statements and database, its model map (provider-model-state.mjs) and its
 * plan usage service, reading deps at each call. It keeps no state of its
 * own: the table is the only copy.
 */

import { isSafeCursorModelId } from '../../shared/model-id.mjs';
import { AgentSdkMissingError, loadAgentSdk } from '../agent-sdk-loader.mjs';
import { readCursorIdeSessionToken } from './cursor-dashboard-usage.mjs';
import { normalizeCursorAllowanceSettings } from './plan-usage-cursor.mjs';

export const CURSOR_API_KEY_SETTING_KEY = 'cursor_api_key';
const CURSOR_SESSION_TOKEN_SETTING_KEY = 'cursor_session_token';
const CURSOR_ENABLED_SETTING_KEY = 'cursor_enabled';
const CURSOR_MODEL_SETTING_KEY = 'cursor_model';
const CURSOR_MODELS_SETTING_KEY = 'cursor_models';
const CURSOR_ENABLED_MODELS_SETTING_KEY = 'cursor_enabled_models';
const CURSOR_MODEL_EFFORTS_SETTING_KEY = 'cursor_model_efforts';
// Whether a Cursor model can actually be told to stop reasoning ('thinking'
// param, or an 'effort' value of 'none'). Without it, 'none' means "model
// default" and the composer must not promise reasoning-off.
const CURSOR_MODEL_REASONING_OFF_SETTING_KEY = 'cursor_model_reasoning_off';
// Cursor exposes no account API for the monthly included pools, so the
// allowances the plan-usage card measures spend against are user-supplied.
const CURSOR_ALLOWANCE_CURSOR_MODELS_SETTING_KEY = 'cursor_allowance_cursor_models_usd';
const CURSOR_ALLOWANCE_OTHER_MODELS_SETTING_KEY = 'cursor_allowance_other_models_usd';
const CURSOR_ALLOWANCE_RESET_DAY_SETTING_KEY = 'cursor_allowance_reset_day';
const CURSOR_EFFORT_LEVELS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_CURSOR_MODEL = 'composer-2.5';
const DEFAULT_CURSOR_MODELS = ['composer-2.5'];

// Session cookie for cursor.com's dashboard API (live plan-quota bars). The
// API key has no plan/usage surface; the token comes from the host's Cursor
// IDE login automatically, with a user-pasted cookie or CURSOR_SESSION_TOKEN
// as the override for headless hosts (the Linux relay has no IDE install).
export function readCursorSessionTokenFromEnv() {
  return String(process.env.CURSOR_SESSION_TOKEN || '').trim();
}

const CURSOR_MODEL_DISCOVERY_TIMEOUT_MS = 20_000;

// Reasoning tiers for one discovered Cursor model, in composer vocabulary.
// Cursor exposes effort as a per-model parameter named 'effort', 'reasoning'
// or 'reasoning_effort' whose value list varies by model; 'extra-high' is
// Cursor's spelling of the composer's 'xhigh'. Values with no composer
// equivalent (e.g. 'minimal') are dropped rather than remapped onto a tier the
// model does not actually have.
// Mirrors resolveCursorReasoningParams exactly, including its parameter
// precedence: it consults 'effort' first, then 'reasoning', then
// 'reasoning_effort', so scanning several would advertise an off switch the
// worker never sends.
export function cursorEntrySupportsReasoningOff(entry) {
  const parameters = Array.isArray(entry?.parameters) ? entry.parameters : [];
  const byId = new Map(parameters.map((param) => [String(param?.id || '').trim().toLowerCase(), param]));
  if (byId.has('thinking')) return true;
  const effortParam = byId.get('effort') || byId.get('reasoning') || byId.get('reasoning_effort');
  const values = Array.isArray(effortParam?.values) ? effortParam.values : [];
  return values.some((value) => (
    String((value && typeof value === 'object' ? value.value : value) || '').trim().toLowerCase() === 'none'
  ));
}

export function cursorEntryEffortLevels(entry) {
  const parameters = Array.isArray(entry?.parameters) ? entry.parameters : [];
  // Same precedence as cursorEntrySupportsReasoningOff and the adapter: a model
  // listing both parameters must not have its tiers read from one and its off
  // switch from the other.
  const byId = new Map(parameters.map((param) => [String(param?.id || '').trim().toLowerCase(), param]));
  const effortParam = byId.get('effort') || byId.get('reasoning') || byId.get('reasoning_effort');
  if (!effortParam) return [];
  const levels = [];
  for (const value of (Array.isArray(effortParam.values) ? effortParam.values : [])) {
    const raw = String((value && typeof value === 'object' ? value.value : value) || '').trim().toLowerCase();
    const level = raw === 'extra-high' ? 'xhigh' : raw;
    if (CURSOR_EFFORT_LEVELS.has(level) && !levels.includes(level)) levels.push(level);
  }
  return levels;
}

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.db the relay's database (the allowance writes run in one transaction)
 * @param {object} deps.providerModelState the relay's one model map
 * @param {object} deps.planUsageService the relay's plan usage (resetCursorAccounting)
 */
export function createCursorProviderSettings(deps) {
  function readCursorModelReasoningOffSetting() {
    const { readAppSettingValue } = deps;
    try {
      const parsed = JSON.parse(readAppSettingValue(CURSOR_MODEL_REASONING_OFF_SETTING_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [modelId, supported] of Object.entries(parsed)) {
        const key = String(modelId || '').trim().toLowerCase();
        if (!key) continue;
        out[key] = supported === true;
      }
      return out;
    } catch {
      return {};
    }
  }

  function readCursorModelEffortsSetting() {
    const { readAppSettingValue } = deps;
    try {
      const parsed = JSON.parse(readAppSettingValue(CURSOR_MODEL_EFFORTS_SETTING_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [modelId, efforts] of Object.entries(parsed)) {
        const key = String(modelId || '').trim().toLowerCase();
        if (!key) continue;
        const levels = (Array.isArray(efforts) ? efforts : [])
          .map((value) => String(value || '').trim().toLowerCase())
          .filter((value) => CURSOR_EFFORT_LEVELS.has(value));
        out[key] = levels;
      }
      return out;
    } catch {
      return {};
    }
  }

  function getCursorProviderSettings() {
    const { readAppSettingValue, providerModelState } = deps;
    const apiKey = readAppSettingValue(CURSOR_API_KEY_SETTING_KEY);
    const enabledSetting = readAppSettingValue(CURSOR_ENABLED_SETTING_KEY);
    const enabled = !!apiKey && (enabledSetting === '' || enabledSetting === 'true');
    const model = readAppSettingValue(CURSOR_MODEL_SETTING_KEY) || DEFAULT_CURSOR_MODEL;
    let models = [];
    try {
      const parsed = JSON.parse(readAppSettingValue(CURSOR_MODELS_SETTING_KEY) || '[]');
      if (Array.isArray(parsed)) {
        models = parsed
          .map((value) => String(value || '').trim())
          .filter((modelId) => isSafeCursorModelId(modelId));
      }
    } catch {
      models = [];
    }
    const availableModels = Array.from(new Set([model, ...(models.length ? models : DEFAULT_CURSOR_MODELS)]));
    // The models that are on (Select Models and the model map) drive the
    // catalog and composers; the default model always is.
    const enabledModels = providerModelState.resolve('cursor', {
      availableModels,
      defaultModel: model,
      legacyAllowlist: () => {
        const parsed = JSON.parse(readAppSettingValue(CURSOR_ENABLED_MODELS_SETTING_KEY) || '[]');
        return Array.isArray(parsed)
          ? parsed.map((value) => String(value || '').trim()).filter((modelId) => isSafeCursorModelId(modelId))
          : [];
      },
    });
    const resolvedModels = enabledModels.models;
    const storedEfforts = readCursorModelEffortsSetting();
    const storedReasoningOff = readCursorModelReasoningOffSetting();
    const effortsByModel = {};
    const reasoningOffByModel = {};
    for (const availableModel of availableModels) {
      const key = String(availableModel || '').trim().toLowerCase();
      if (!key) continue;
      reasoningOffByModel[key] = storedReasoningOff[key] === true;
      const discoveredEfforts = storedEfforts[key] || [];
      // 'none' is always offered; discovered tiers follow. The worker maps
      // 'none' to an explicit off-switch where the model can express it
      // (thinking=false / reasoning='none') and to the model default otherwise.
      // A model with no discovered effort parameter stays at 'none' only.
      effortsByModel[key] = ['none', ...discoveredEfforts.filter((value) => value !== 'none')];
    }
    return {
      configured: !!apiKey,
      enabled,
      apiKey,
      model,
      models: resolvedModels,
      availableModels,
      enabledModels: resolvedModels,
      autoEnableNew: enabledModels.autoEnableNew,
      fallback: enabledModels.fallback,
      unseenModels: enabledModels.unseen,
      effortsByModel,
      reasoningOffByModel,
      // Pre-effort installs have models but no efforts setting; the settings
      // route uses this to re-run discovery once and backfill the tiers. The
      // reasoning-off capability shipped later and needs the same one-shot
      // backfill, otherwise an install that already discovered efforts would
      // treat every Cursor model as unable to turn reasoning off.
      effortsDiscovered: readAppSettingValue(CURSOR_MODEL_EFFORTS_SETTING_KEY) !== '',
      reasoningOffDiscovered: readAppSettingValue(CURSOR_MODEL_REASONING_OFF_SETTING_KEY) !== '',
      providerType: 'cursor',
    };
  }

  function readCursorDashboardSessionToken() {
    const { readAppSettingValue } = deps;
    return readAppSettingValue(CURSOR_SESSION_TOKEN_SETTING_KEY) || readCursorSessionTokenFromEnv();
  }

  function getCursorDashboardTokenSettings() {
    const { readAppSettingValue } = deps;
    if (readAppSettingValue(CURSOR_SESSION_TOKEN_SETTING_KEY) !== '') {
      return { configured: true, source: 'manual' };
    }
    if (readCursorSessionTokenFromEnv() !== '') {
      return { configured: true, source: 'env' };
    }
    if (readCursorIdeSessionToken()) {
      return { configured: true, source: 'ide' };
    }
    return { configured: false, source: null };
  }

  function setCursorDashboardTokenSettings({ sessionToken, remove = false } = {}) {
    const { stmts } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function' || typeof stmts?.deleteAppSetting?.run !== 'function') {
      return { ok: false, error: 'Cursor dashboard token settings are unavailable' };
    }
    if (remove) {
      stmts.deleteAppSetting.run(CURSOR_SESSION_TOKEN_SETTING_KEY);
      return { ok: true, configured: false };
    }
    const normalized = String(sessionToken || '').trim();
    if (!normalized) return { ok: false, error: 'Missing sessionToken' };
    if (/\s/.test(normalized) || normalized.length > 8192) {
      return { ok: false, error: 'That does not look like a WorkosCursorSessionToken cookie value' };
    }
    stmts.upsertAppSetting.run(CURSOR_SESSION_TOKEN_SETTING_KEY, normalized, new Date().toISOString());
    return { ok: true, configured: true };
  }

  /**
   * Manual Cursor plan allowances. Cursor's SDK reports authoritative spend but
   * no included-pool balance or billing reset date, so these are the only source
   * for the "how much is left" side of the Cursor usage card.
   */
  function getCursorPlanAllowanceSettings() {
    const { readAppSettingValue } = deps;
    const readNumeric = (key) => {
      const raw = readAppSettingValue(key);
      if (raw === '' || raw === null || raw === undefined) return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    };
    return normalizeCursorAllowanceSettings({
      cursorModelsUsd: readNumeric(CURSOR_ALLOWANCE_CURSOR_MODELS_SETTING_KEY),
      otherModelsUsd: readNumeric(CURSOR_ALLOWANCE_OTHER_MODELS_SETTING_KEY),
      resetDay: readNumeric(CURSOR_ALLOWANCE_RESET_DAY_SETTING_KEY),
    });
  }

  function setCursorPlanAllowanceSettings(update = {}) {
    const { stmts, db, planUsageService } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function' || typeof stmts?.deleteAppSetting?.run !== 'function') {
      return { ok: false, error: 'Cursor allowance settings are unavailable' };
    }
    const payload = update && typeof update === 'object' ? update : {};
    const current = getCursorPlanAllowanceSettings();
    const nowIso = new Date().toISOString();

    // Plan every write before performing any of them: the form posts all three
    // fields together, so a rejected second field must not leave the first one
    // already persisted.
    const writes = [];
    const planAllowance = (key, value, label) => {
      if (value === undefined) return null;
      // null / '' clears the allowance so the card falls back to "spend only".
      if (value === null || value === '') {
        writes.push(() => stmts.deleteAppSetting.run(key));
        return null;
      }
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0) return { error: `Invalid ${label} allowance` };
      const normalized = Math.round(parsed * 100) / 100;
      writes.push(() => stmts.upsertAppSetting.run(key, String(normalized), nowIso));
      return null;
    };

    const cursorModelsError = planAllowance(
      CURSOR_ALLOWANCE_CURSOR_MODELS_SETTING_KEY,
      payload.cursorModelsUsd,
      'Cursor Models',
    );
    if (cursorModelsError) return { ok: false, ...cursorModelsError };
    const otherModelsError = planAllowance(
      CURSOR_ALLOWANCE_OTHER_MODELS_SETTING_KEY,
      payload.otherModelsUsd,
      'Other Models',
    );
    if (otherModelsError) return { ok: false, ...otherModelsError };

    let resetDay = current.resetDay;
    if (payload.resetDay !== undefined) {
      const parsedDay = Number(payload.resetDay);
      if (!Number.isFinite(parsedDay) || parsedDay < 1 || parsedDay > 31) {
        return { ok: false, error: 'Reset day must be between 1 and 31' };
      }
      resetDay = Math.round(parsedDay);
      writes.push(() => stmts.upsertAppSetting.run(CURSOR_ALLOWANCE_RESET_DAY_SETTING_KEY, String(resetDay), nowIso));
    }

    const applyWrites = db.transaction(() => {
      for (const write of writes) write();
    });
    applyWrites();

    if (payload.resetAccounting === true) {
      planUsageService.resetCursorAccounting({ resetDay });
    }

    return { ok: true, ...getCursorPlanAllowanceSettings() };
  }

  function setCursorProviderSettings(update = {}) {
    const { stmts, providerModelState } = deps;
    const payload = update && typeof update === 'object' ? update : {};
    const apiKey = payload.apiKey;
    const model = payload.model;
    const enabled = payload.enabled;
    const enabledModels = payload.enabledModels;
    const remove = payload.remove === true;
    if (typeof stmts?.upsertAppSetting?.run !== 'function' || typeof stmts?.deleteAppSetting?.run !== 'function') {
      return { ok: false, error: 'Cursor settings are unavailable' };
    }
    const existing = getCursorProviderSettings();
    const normalizedModel = String(model || existing.model || '').trim() || DEFAULT_CURSOR_MODEL;
    if (!isSafeCursorModelId(normalizedModel)) {
      return { ok: false, error: 'Invalid Cursor model ID' };
    }
    const nowIso = new Date().toISOString();
    if (remove) {
      const providerCandidates = Array.isArray(stmts?.listRuntimeSessionProviderCandidates?.all?.())
        ? stmts.listRuntimeSessionProviderCandidates.all()
        : [];
      const startedConversationCount = providerCandidates.filter((row) => (
        String(row?.provider_type || 'github').trim().toLowerCase() === 'cursor'
        && Number(row?.message_count || 0) > 0
      )).length;
      const activeQueueConversationCount = providerCandidates.filter((row) => (
        String(row?.provider_type || 'github').trim().toLowerCase() === 'cursor'
        && Number(row?.active_queue_count || 0) > 0
      )).length;
      const activeConversationCount = providerCandidates.filter((row) => (
        String(row?.provider_type || 'github').trim().toLowerCase() === 'cursor'
        && (Number(row?.message_count || 0) > 0 || Number(row?.active_queue_count || 0) > 0)
      )).length;
      if (activeConversationCount > 0) {
        return {
          ok: false,
          code: 'cursor-key-removal-blocked',
          error: `Cannot remove Cursor API key while ${activeConversationCount} active Cursor conversation(s) still exist. Disable Cursor for new conversations instead.`,
          activeConversationCount,
          startedConversationCount,
          activeQueueConversationCount,
        };
      }
      // The model map stays: a key added again finds its models as they were.
      stmts.deleteAppSetting.run(CURSOR_API_KEY_SETTING_KEY);
      stmts.deleteAppSetting.run(CURSOR_MODELS_SETTING_KEY);
      stmts.deleteAppSetting.run(CURSOR_MODEL_EFFORTS_SETTING_KEY);
      stmts.deleteAppSetting.run(CURSOR_MODEL_REASONING_OFF_SETTING_KEY);
      stmts.upsertAppSetting.run(CURSOR_ENABLED_SETTING_KEY, 'false', nowIso);
      stmts.upsertAppSetting.run(CURSOR_MODEL_SETTING_KEY, normalizedModel, nowIso);
    } else {
      const normalizedApiKey = String(apiKey || '').trim();
      if (normalizedApiKey) {
        stmts.deleteAppSetting.run(CURSOR_MODELS_SETTING_KEY);
        stmts.deleteAppSetting.run(CURSOR_MODEL_EFFORTS_SETTING_KEY);
        stmts.deleteAppSetting.run(CURSOR_MODEL_REASONING_OFF_SETTING_KEY);
        stmts.upsertAppSetting.run(CURSOR_API_KEY_SETTING_KEY, normalizedApiKey, nowIso);
      }
      const hasApiKey = !!(normalizedApiKey || existing.apiKey);
      const nextEnabled = typeof enabled === 'boolean' ? enabled : (normalizedApiKey ? true : existing.enabled);
      if (nextEnabled && !hasApiKey) return { ok: false, error: 'Cursor API key is not configured' };
      stmts.upsertAppSetting.run(CURSOR_ENABLED_SETTING_KEY, nextEnabled ? 'true' : 'false', nowIso);
      stmts.upsertAppSetting.run(CURSOR_MODEL_SETTING_KEY, normalizedModel, nowIso);
      if (Array.isArray(enabledModels) || typeof payload.autoEnableNew === 'boolean') {
        // The models Select Models showed are set as ticked; an empty list
        // leaves the default model alone, never all.
        providerModelState.select('cursor', {
          enabledModels: Array.isArray(enabledModels)
            ? enabledModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeCursorModelId(value))
            : undefined,
          // The rows the browser drew; an older page sends none.
          shownModels: Array.isArray(payload.shownModels)
            ? payload.shownModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeCursorModelId(value))
            : getCursorProviderSettings().availableModels,
          defaultModel: normalizedModel,
          autoEnableNew: payload.autoEnableNew,
        });
      }
    }
    const current = getCursorProviderSettings();
    return {
      ok: true,
      configured: current.configured,
      enabled: current.enabled,
      model: current.model,
      models: current.models,
      availableModels: current.availableModels,
      autoEnableNew: current.autoEnableNew,
    };
  }

  // Discover the models the Cursor Agent SDK can serve (mirrors
  // refreshClaudeProviderModels). The SDK's model-listing entry point is
  // normalized defensively (static list vs. client instance) pending spike
  // confirmation of the exact call form.
  async function refreshCursorProviderModels() {
    const { stmts, providerModelState } = deps;
    const settings = getCursorProviderSettings();
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, models: settings.models, error: 'Cursor settings are unavailable' };
    }
    if (settings.enabled !== true) {
      return { ok: false, models: settings.models, error: 'Cursor API key is not configured' };
    }
    try {
      const mod = await loadAgentSdk('cursor');
      // The namespace form is the only working call shape: `Cursor` has a
      // private constructor and `models` is static, so the old client-instance
      // fallback could only throw a TypeError that replaced the real error.
      const listModels = async () => mod.Cursor.models.list({ apiKey: settings.apiKey });
      const payload = await Promise.race([
        listModels(),
        new Promise((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`timed out after ${CURSOR_MODEL_DISCOVERY_TIMEOUT_MS}ms`)),
            CURSOR_MODEL_DISCOVERY_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      const entries = Array.isArray(payload)
        ? payload
        : (Array.isArray(payload?.models)
          ? payload.models
          : (Array.isArray(payload?.data) ? payload.data : []));
      const discovered = [];
      const effortsByModel = {};
      const reasoningOffByModel = {};
      for (const entry of entries) {
        const modelId = String(typeof entry === 'string' ? entry : (entry?.id || entry?.name || '')).trim();
        if (!modelId || !isSafeCursorModelId(modelId)) continue;
        discovered.push(modelId);
        const effortLevels = cursorEntryEffortLevels(entry);
        if (effortLevels.length) effortsByModel[modelId.toLowerCase()] = effortLevels;
        reasoningOffByModel[modelId.toLowerCase()] = cursorEntrySupportsReasoningOff(entry);
      }
      if (!discovered.length) {
        return { ok: false, models: settings.models, error: 'Cursor model discovery returned no models' };
      }
      const nowIso = new Date().toISOString();
      const models = Array.from(new Set([settings.model, ...discovered])).filter(Boolean);
      stmts.upsertAppSetting.run(CURSOR_MODELS_SETTING_KEY, JSON.stringify(models), nowIso);
      stmts.upsertAppSetting.run(CURSOR_MODEL_EFFORTS_SETTING_KEY, JSON.stringify(effortsByModel), nowIso);
      stmts.upsertAppSetting.run(CURSOR_MODEL_REASONING_OFF_SETTING_KEY, JSON.stringify(reasoningOffByModel), nowIso);
      const { added } = providerModelState.reconcile('cursor', { availableModels: getCursorProviderSettings().availableModels });
      return { ok: true, models, newModels: added, error: null };
    } catch (error) {
      if (error instanceof AgentSdkMissingError) {
        return { ok: false, models: settings.models, sdkMissing: true, error: `Cursor model discovery waits for the SDK: ${error.message}` };
      }
      return {
        ok: false,
        models: settings.models,
        error: `Cursor model discovery failed: ${String(error?.message || error || 'unknown error')}`,
      };
    }
  }

  return {
    getCursorProviderSettings,
    readCursorDashboardSessionToken,
    getCursorDashboardTokenSettings,
    setCursorDashboardTokenSettings,
    getCursorPlanAllowanceSettings,
    setCursorPlanAllowanceSettings,
    setCursorProviderSettings,
    refreshCursorProviderModels,
  };
}
