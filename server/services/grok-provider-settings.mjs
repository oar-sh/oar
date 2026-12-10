/**
 * The Grok provider's settings: its switch, model, the models it offers and
 * their effort tiers, the manual monthly plan allowance and an optional xAI
 * API key, all kept in the app_settings table; and the model discovery
 * through a short Grok ACP handshake (or `grok models`).
 *
 * Grok's credential is, in this order: the xAI API key saved here, then
 * XAI_API_KEY in the relay's environment, then the host's `grok login`. A
 * saved key reaches the Grok worker as XAI_API_KEY
 * (applyGrokProviderEnvironment) and is never sent to a browser: the settings
 * carry `apiKeyConfigured` and `credentialSource`, and only readGrokApiKey
 * returns the key, for the relay's own use.
 *
 * createGrokProviderSettings(deps) binds the relay's settings reader, its
 * statements and database, its model map (provider-model-state.mjs) and its
 * plan usage service, reading deps at each call. It keeps no state of its
 * own: the table is the only copy.
 */

import { execFile } from 'child_process';
import os from 'os';

import { isSafeGrokModelId } from '../../shared/model-id.mjs';
import { readGrokCliAuthKey } from './grok-billing-usage.mjs';
import { normalizeGrokAllowanceSettings } from './plan-usage-grok.mjs';
import { redactModelRefreshError } from './provider-model-refresh.mjs';

/** The xAI API key saved in Settings → Providers → Grok. */
export const GROK_API_KEY_SETTING_KEY = 'grok_api_key';
export const GROK_PROVIDER_TYPE = 'grok';

const GROK_ALLOWANCE_MONTHLY_USD_SETTING_KEY = 'grok_allowance_monthly_usd';
const GROK_ALLOWANCE_RESET_DAY_SETTING_KEY = 'grok_allowance_reset_day';
const GROK_ENABLED_SETTING_KEY = 'grok_enabled';
const GROK_MODEL_SETTING_KEY = 'grok_model';
const GROK_MODELS_SETTING_KEY = 'grok_models';
const GROK_ENABLED_MODELS_SETTING_KEY = 'grok_enabled_models';
const GROK_MODEL_EFFORTS_SETTING_KEY = 'grok_model_efforts';
const GROK_EFFORT_LEVELS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
const GROK_REASONING_EFFORTS = ['none', 'low', 'medium', 'high'];
const DEFAULT_GROK_MODEL = 'grok-4.5';
const DEFAULT_GROK_MODELS = ['grok-4.5'];

const GROK_MODEL_DISCOVERY_TIMEOUT_MS = 20_000;

// Same override chain the grok session worker uses to locate the CLI.
export function resolveGrokCliCommand() {
  return String(process.env.GROK_CLI_COMMAND || process.env.GROK_COMMAND || '').trim() || 'grok';
}

/**
 * What the browser gets of the Grok settings: GET /api/settings/grok and every
 * `grok_settings_updated` emit. The saved xAI key itself is never in it, only
 * whether one is saved and which credential is in use.
 */
export function grokSettingsPayload(settings) {
  const source = String(settings?.credentialSource || '');
  return {
    configured: settings?.configured === true,
    apiKeyConfigured: settings?.apiKeyConfigured === true,
    credentialSource: ['saved', 'env', 'login'].includes(source) ? source : null,
    enabled: settings?.enabled === true,
    model: String(settings?.model || DEFAULT_GROK_MODEL).trim() || DEFAULT_GROK_MODEL,
    models: Array.isArray(settings?.models) ? settings.models : [],
    availableModels: Array.isArray(settings?.availableModels) ? settings.availableModels : [],
  };
}

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.db the relay's database (the allowance writes run in one transaction)
 * @param {object} deps.providerModelState the relay's one model map
 * @param {object} deps.planUsageService the relay's plan usage (resetGrokAccounting)
 * @param {(key: string, value: string) => void} [deps.noteSavedSetting] told of a key
 *   saved here, so what workers post loses it from then on (worker-secret-redaction.mjs)
 * @param {object} [deps.env] the relay's environment (default process.env)
 * @param {() => ({ key: string } | null)} [deps.readCliAuthKey] the host's `grok login`
 *   (default readGrokCliAuthKey)
 * @param {(name: string) => string | null} [deps.resolveCliBinary] the installed CLI's path
 */
export function createGrokProviderSettings(deps) {
  /** The saved xAI API key, or ''. For the relay only, never a browser. */
  function readGrokApiKey() {
    return String(deps.readAppSettingValue(GROK_API_KEY_SETTING_KEY) || '').trim();
  }

  /**
   * Which credential a Grok worker uses: 'saved' (the key above), 'env'
   * (XAI_API_KEY in the relay's environment), 'login' (the host's
   * `grok login`), or null when there is none. Under tmux a worker with
   * neither key keeps an XAI_API_KEY its shell has (the tmux server's
   * environment or ~/.profile), which the CLI takes before the login; the
   * relay cannot see that one, so the Settings text says so instead.
   */
  function resolveGrokCredentialSource() {
    if (readGrokApiKey()) return 'saved';
    const env = deps.env || process.env;
    if (String(env?.XAI_API_KEY || '').trim()) return 'env';
    try {
      if ((deps.readCliAuthKey || readGrokCliAuthKey)()?.key) return 'login';
    } catch {
      /* no login */
    }
    return null;
  }

  /**
   * Whether the Grok model discovery can run: a CLI named or installed, a
   * saved key or the host's login. A setting and file lookups, never a CLI
   * started to ask.
   */
  function isGrokModelRefreshSetUp() {
    const env = deps.env || process.env;
    if (String(env?.GROK_CLI_COMMAND || env?.GROK_COMMAND || '').trim()) return true;
    if (deps.resolveCliBinary?.('grok') || readGrokApiKey()) return true;
    try {
      return !!(deps.readCliAuthKey || readGrokCliAuthKey)();
    } catch {
      return false;
    }
  }

  /** The environment the relay's own Grok CLI runs in: the saved key over the relay's. */
  function grokCliEnvironment() {
    const env = { ...(deps.env || process.env) };
    const apiKey = readGrokApiKey();
    if (apiKey) env.XAI_API_KEY = apiKey;
    return env;
  }

  /** Every xAI credential the relay's own Grok CLI may sign in with, for a scrub. */
  function grokCredentialSecrets() {
    const env = deps.env || process.env;
    let loginKey = '';
    try {
      loginKey = (deps.readCliAuthKey || readGrokCliAuthKey)()?.key || '';
    } catch {
      /* no login */
    }
    return [readGrokApiKey(), env?.XAI_API_KEY, loginKey];
  }

  /**
   * Manual Grok plan allowance. ACP exposes per-turn cost/tokens but no remaining
   * plan credits, so this optional monthly USD budget is the only source for an
   * estimated "how much is left" meter on the Grok usage card.
   */
  function getGrokPlanAllowanceSettings() {
    const { readAppSettingValue } = deps;
    const readNumeric = (key) => {
      const raw = readAppSettingValue(key);
      if (raw === '' || raw === null || raw === undefined) return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    };
    return normalizeGrokAllowanceSettings({
      monthlyUsd: readNumeric(GROK_ALLOWANCE_MONTHLY_USD_SETTING_KEY),
      resetDay: readNumeric(GROK_ALLOWANCE_RESET_DAY_SETTING_KEY),
    });
  }

  function setGrokPlanAllowanceSettings(update = {}) {
    const { stmts, db, planUsageService } = deps;
    if (typeof stmts?.upsertAppSetting?.run !== 'function' || typeof stmts?.deleteAppSetting?.run !== 'function') {
      return { ok: false, error: 'Grok allowance settings are unavailable' };
    }
    const payload = update && typeof update === 'object' ? update : {};
    const current = getGrokPlanAllowanceSettings();
    const nowIso = new Date().toISOString();
    const writes = [];

    if (payload.monthlyUsd !== undefined) {
      if (payload.monthlyUsd === null || payload.monthlyUsd === '') {
        writes.push(() => stmts.deleteAppSetting.run(GROK_ALLOWANCE_MONTHLY_USD_SETTING_KEY));
      } else {
        const parsed = Number(payload.monthlyUsd);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return { ok: false, error: 'Invalid monthly allowance' };
        }
        const normalized = Math.round(parsed * 100) / 100;
        writes.push(() => stmts.upsertAppSetting.run(GROK_ALLOWANCE_MONTHLY_USD_SETTING_KEY, String(normalized), nowIso));
      }
    }

    let resetDay = current.resetDay;
    if (payload.resetDay !== undefined) {
      const parsedDay = Number(payload.resetDay);
      if (!Number.isFinite(parsedDay) || parsedDay < 1 || parsedDay > 31) {
        return { ok: false, error: 'Reset day must be between 1 and 31' };
      }
      resetDay = Math.round(parsedDay);
      writes.push(() => stmts.upsertAppSetting.run(GROK_ALLOWANCE_RESET_DAY_SETTING_KEY, String(resetDay), nowIso));
    }

    if (writes.length) {
      const applyWrites = db.transaction(() => {
        for (const write of writes) write();
      });
      applyWrites();
    }

    if (payload.resetAccounting === true) {
      planUsageService.resetGrokAccounting({ resetDay });
    }

    return { ok: true, ...getGrokPlanAllowanceSettings() };
  }

  function readGrokModelListSetting(settingKey) {
    const { readAppSettingValue } = deps;
    try {
      const parsed = JSON.parse(readAppSettingValue(settingKey) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((value) => String(value || '').trim())
        .filter((modelId) => modelId && isSafeGrokModelId(modelId));
    } catch {
      return [];
    }
  }

  function readGrokModelEffortsSetting() {
    const { readAppSettingValue } = deps;
    try {
      const parsed = JSON.parse(readAppSettingValue(GROK_MODEL_EFFORTS_SETTING_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [modelId, efforts] of Object.entries(parsed)) {
        const key = String(modelId || '').trim().toLowerCase();
        if (!key) continue;
        const levels = (Array.isArray(efforts) ? efforts : [])
          .map((value) => String(value || '').trim().toLowerCase())
          .filter((value) => GROK_EFFORT_LEVELS.has(value));
        out[key] = levels;
      }
      return out;
    } catch {
      return {};
    }
  }

  function getGrokProviderSettings() {
    const { readAppSettingValue, providerModelState } = deps;
    const enabledSetting = readAppSettingValue(GROK_ENABLED_SETTING_KEY);
    const enabled = enabledSetting === 'true';
    const model = readAppSettingValue(GROK_MODEL_SETTING_KEY) || DEFAULT_GROK_MODEL;
    const discovered = readGrokModelListSetting(GROK_MODELS_SETTING_KEY);
    const modelsDiscovered = discovered.length > 0;
    const availableModels = Array.from(new Set([
      model,
      ...(discovered.length ? discovered : DEFAULT_GROK_MODELS),
    ])).filter(Boolean);
    const enabledModels = providerModelState.resolve('grok', {
      availableModels,
      defaultModel: model,
      legacyAllowlist: () => readGrokModelListSetting(GROK_ENABLED_MODELS_SETTING_KEY),
    });
    const models = enabledModels.models;
    const storedEfforts = readGrokModelEffortsSetting();
    const effortsByModel = {};
    for (const availableModel of availableModels) {
      const key = String(availableModel || '').trim().toLowerCase();
      if (!key) continue;
      const discoveredEfforts = storedEfforts[key];
      effortsByModel[key] = Array.isArray(discoveredEfforts) && discoveredEfforts.length
        ? ['none', ...discoveredEfforts.filter((value) => value !== 'none')]
        : [...GROK_REASONING_EFFORTS];
    }
    return {
      // Grok needs no key of its own (a saved key, XAI_API_KEY or the host's
      // `grok login` will do): enablement is the only configuration step.
      configured: enabled,
      // Whether an xAI API key is saved, never the key; and which credential
      // a worker uses.
      apiKeyConfigured: !!readGrokApiKey(),
      credentialSource: resolveGrokCredentialSource(),
      enabled,
      model,
      models,
      availableModels,
      enabledModels: models,
      autoEnableNew: enabledModels.autoEnableNew,
      fallback: enabledModels.fallback,
      unseenModels: enabledModels.unseen,
      effortsByModel,
      modelsDiscovered,
      providerType: 'grok',
    };
  }

  function setGrokProviderSettings(update = {}) {
    const { stmts, providerModelState } = deps;
    const payload = update && typeof update === 'object' ? update : {};
    const enabled = payload.enabled;
    const model = payload.model;
    const models = payload.models;
    const enabledModels = payload.enabledModels;
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, error: 'Grok settings are unavailable' };
    }
    const existing = getGrokProviderSettings();
    const normalizedModel = String(model || existing.model || '').trim() || DEFAULT_GROK_MODEL;
    if (!isSafeGrokModelId(normalizedModel)) {
      return { ok: false, error: 'Invalid Grok model ID' };
    }
    const nowIso = new Date().toISOString();
    // The xAI API key: saved, replaced or removed. `keyChanged` tells the
    // caller to stop the live Grok workers, which hold the old credential.
    const previousApiKey = readGrokApiKey();
    let keyChanged = false;
    if (payload.remove === true) {
      if (previousApiKey) {
        if (typeof stmts?.deleteAppSetting?.run !== 'function') {
          return { ok: false, error: 'Grok settings are unavailable' };
        }
        stmts.deleteAppSetting.run(GROK_API_KEY_SETTING_KEY);
        keyChanged = true;
      }
    } else {
      const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
      if (apiKey && apiKey !== previousApiKey) {
        stmts.upsertAppSetting.run(GROK_API_KEY_SETTING_KEY, apiKey, nowIso);
        deps.noteSavedSetting?.(GROK_API_KEY_SETTING_KEY, apiKey);
        keyChanged = true;
      }
    }
    const nextEnabled = typeof enabled === 'boolean' ? enabled : existing.enabled;
    stmts.upsertAppSetting.run(GROK_ENABLED_SETTING_KEY, nextEnabled ? 'true' : 'false', nowIso);
    stmts.upsertAppSetting.run(GROK_MODEL_SETTING_KEY, normalizedModel, nowIso);
    if (Array.isArray(models)) {
      const normalizedModels = models
        .map((value) => String(value || '').trim())
        .filter((value) => value && isSafeGrokModelId(value));
      if (normalizedModels.length) {
        stmts.upsertAppSetting.run(GROK_MODELS_SETTING_KEY, JSON.stringify(normalizedModels), nowIso);
      } else {
        stmts.deleteAppSetting?.run?.(GROK_MODELS_SETTING_KEY);
      }
    }
    if (Array.isArray(enabledModels) || typeof payload.autoEnableNew === 'boolean') {
      // The models Select Models showed are set as ticked; an empty list
      // leaves the default model alone, never all.
      providerModelState.select('grok', {
        enabledModels: Array.isArray(enabledModels)
          ? enabledModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeGrokModelId(value))
          : undefined,
        // The rows the browser drew; an older page sends none.
        shownModels: Array.isArray(payload.shownModels)
          ? payload.shownModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeGrokModelId(value))
          : getGrokProviderSettings().availableModels,
        defaultModel: normalizedModel,
        autoEnableNew: payload.autoEnableNew,
      });
    }
    const current = getGrokProviderSettings();
    return {
      ok: true,
      keyChanged,
      configured: current.configured,
      apiKeyConfigured: current.apiKeyConfigured,
      credentialSource: current.credentialSource,
      enabled: current.enabled,
      model: current.model,
      models: current.models,
      availableModels: current.availableModels,
      autoEnableNew: current.autoEnableNew,
    };
  }

  // Discover models via a short-lived Grok ACP initialize (no full prompt).
  async function refreshGrokProviderModels() {
    const { stmts, providerModelState } = deps;
    const settings = getGrokProviderSettings();
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, models: settings.models, error: 'Grok settings are unavailable' };
    }
    if (settings.enabled !== true) {
      return { ok: false, models: settings.models, error: 'Grok provider is disabled' };
    }
    const grokCommand = resolveGrokCliCommand();
    let handle = null;
    let handlePromise = null;
    try {
      const { createGrokAgentHandle, extractGrokModelsFromInitialize } = await import('../grok-worker/grok-sdk-adapter.mjs');
      handlePromise = createGrokAgentHandle({
        command: grokCommand,
        cwd: os.tmpdir(),
        alwaysApprove: true,
        model: settings.model,
        // The saved xAI API key, as the worker gets it.
        env: grokCliEnvironment(),
        dbg: () => {},
      });
      handle = await Promise.race([
        handlePromise,
        new Promise((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`timed out after ${GROK_MODEL_DISCOVERY_TIMEOUT_MS}ms`)),
            GROK_MODEL_DISCOVERY_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      const discoveredInfo = handle?.discovered
        || extractGrokModelsFromInitialize(handle?.client?.initializeResult);
      let discovered = Array.isArray(discoveredInfo?.models) ? discoveredInfo.models : [];
      discovered = discovered.filter((modelId) => isSafeGrokModelId(modelId));
      // Fallback: parse `grok models` CLI if initialize meta is empty. Async so
      // a slow CLI cannot freeze the relay event loop.
      if (!discovered.length) {
        try {
          const output = await new Promise((resolve, reject) => {
            execFile(grokCommand, ['models'], {
              encoding: 'utf8',
              timeout: 15_000,
              windowsHide: true,
              env: grokCliEnvironment(),
            }, (error, stdout) => {
              if (error) reject(error);
              else resolve(stdout);
            });
          });
          for (const line of String(output || '').split(/\r?\n/)) {
            const match = line.match(/\*\s+([a-z0-9][a-z0-9._/-]*)/i);
            if (match?.[1] && isSafeGrokModelId(match[1])) discovered.push(match[1]);
          }
        } catch {
          /* fall through */
        }
      }
      if (!discovered.length) {
        discovered = [...DEFAULT_GROK_MODELS];
      }
      const effortsByModel = {};
      for (const [key, efforts] of Object.entries(discoveredInfo?.effortsByModel || {})) {
        const levels = (Array.isArray(efforts) ? efforts : [])
          .map((value) => String(value || '').trim().toLowerCase())
          .filter((value) => GROK_EFFORT_LEVELS.has(value) && value !== 'none');
        if (levels.length) effortsByModel[String(key).toLowerCase()] = levels;
      }
      const nowIso = new Date().toISOString();
      const models = Array.from(new Set([settings.model, ...discovered])).filter(Boolean);
      stmts.upsertAppSetting.run(GROK_MODELS_SETTING_KEY, JSON.stringify(models), nowIso);
      stmts.upsertAppSetting.run(GROK_MODEL_EFFORTS_SETTING_KEY, JSON.stringify(effortsByModel), nowIso);
      const { added } = providerModelState.reconcile('grok', { availableModels: getGrokProviderSettings().availableModels });
      return { ok: true, models, newModels: added, error: null };
    } catch (error) {
      // The answer goes to the browser as it is (the settings route's
      // `warning`, the Refresh button's result), so a key the CLI or the API
      // quoted is cut out here, not only in the stored refresh record.
      return {
        ok: false,
        models: settings.models,
        error: redactModelRefreshError(
          `Grok model discovery failed: ${String(error?.message || error || 'unknown error')}`,
          grokCredentialSecrets(),
        ),
      };
    } finally {
      if (handle) {
        try { await handle.close?.(); } catch { /* best-effort */ }
      } else if (handlePromise) {
        // The timeout won the race: the spawn may still resolve later with a
        // live `grok agent` child that nobody else owns — dispose it then.
        handlePromise.then((late) => late?.close?.()).catch(() => {});
      }
    }
  }

  return {
    getGrokPlanAllowanceSettings,
    setGrokPlanAllowanceSettings,
    getGrokProviderSettings,
    setGrokProviderSettings,
    refreshGrokProviderModels,
    readGrokApiKey,
    isGrokModelRefreshSetUp,
  };
}
