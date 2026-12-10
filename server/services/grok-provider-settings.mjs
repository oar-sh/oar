/**
 * The Grok provider's settings: its switch, model, the models it offers and
 * their effort tiers, and the manual monthly plan allowance, all kept in the
 * app_settings table; and the model discovery through a short Grok ACP
 * handshake (or `grok models`).
 *
 * createGrokProviderSettings(deps) binds the relay's settings reader, its
 * statements and database, its model map (provider-model-state.mjs) and its
 * plan usage service, reading deps at each call. It keeps no state of its
 * own: the table is the only copy.
 */

import { execFile } from 'child_process';
import os from 'os';

import { isSafeGrokModelId } from '../../shared/model-id.mjs';
import { normalizeGrokAllowanceSettings } from './plan-usage-grok.mjs';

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
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.db the relay's database (the allowance writes run in one transaction)
 * @param {object} deps.providerModelState the relay's one model map
 * @param {object} deps.planUsageService the relay's plan usage (resetGrokAccounting)
 */
export function createGrokProviderSettings(deps) {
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
      // Host's Grok CLI login / XAI_API_KEY; enablement is the only configuration step.
      configured: enabled,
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
      configured: current.configured,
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
      return {
        ok: false,
        models: settings.models,
        error: `Grok model discovery failed: ${String(error?.message || error || 'unknown error')}`,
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
  };
}
