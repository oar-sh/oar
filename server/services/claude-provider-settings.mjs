/**
 * The Claude provider's settings: its switch, the models and effort levels
 * its discovery found, the attribution mode, the background command limit
 * and the safe folders, all kept in the app_settings table; what a Claude
 * session's commits say; and the model discovery through the Claude Agent SDK.
 *
 * createClaudeProviderSettings(deps) binds the relay's settings reader, its
 * statements, its model map (provider-model-state.mjs), the folder override
 * of the attribution and the relay's current workspace root, reading deps at
 * each call. It keeps no state of its own: the table is the only copy.
 */

import fs from 'node:fs';
import os from 'node:os';

import { AgentSdkMissingError, loadAgentSdk } from '../agent-sdk-loader.mjs';
import { restoreSqliteTempEnv } from './database-file.mjs';
import {
  buildClaudeAttributionSettings,
  DEFAULT_CLAUDE_ATTRIBUTION_MODE,
  normalizeClaudeAttributionMode,
  resolveClaudeAttributionMode,
} from '../../shared/claude-attribution.mjs';
import {
  parseClaudeBackgroundCommandLimitUpdate,
  readClaudeBackgroundCommandLimitSetting,
} from '../../shared/claude-background-command-limit.mjs';
import { mergeClaudeModelEfforts, mergeDiscoveredClaudeModels } from '../../shared/claude-model-catalog.mjs';
import { parseSafeFoldersUpdate, readSafeFoldersSetting } from '../../shared/claude-safe-folders.mjs';
import { isSafeClaudeModelId } from '../../shared/model-id.mjs';
import { normalizeSafetyCheckTimeoutMinutes, parseSafetyCheckTimeoutUpdate } from '../../shared/question-timeout.mjs';
import { DEFAULT_CLAUDE_REASONING_EFFORTS, withClaudeUltracodeTier } from './provider-reasoning-effort.mjs';

const CLAUDE_ENABLED_SETTING_KEY = 'claude_enabled';
const CLAUDE_MODELS_SETTING_KEY = 'claude_models';
// The allowlists before 0.9.24 (Claude, Cursor, Grok): read once to build
// the model map, then left as they are so an older version still finds them.
const CLAUDE_ENABLED_MODELS_SETTING_KEY = 'claude_enabled_models';
const CLAUDE_MODEL_EFFORTS_SETTING_KEY = 'claude_model_efforts';
// oar | vanilla | off — what commits and PRs made in Claude sessions say
// (shared/claude-attribution.mjs); absent means oar.
const CLAUDE_ATTRIBUTION_SETTING_KEY = 'claude_attribution_mode';
// Minutes a backgrounded Bash command of a Claude session may run without its
// own timeout (shared/claude-background-command-limit.mjs); absent means 2 h.
const CLAUDE_BACKGROUND_COMMAND_LIMIT_SETTING_KEY = 'claude_background_command_limit_minutes';
// The folders in which a person-only delete runs without the Safety check
// card (Settings → Security; shared/claude-safe-folders.mjs): a JSON list of
// {path, label}; absent means none.
const CLAUDE_SAFE_FOLDERS_SETTING_KEY = 'claude_safe_folders';
// Minutes a person-only Safety check card waits for its answer
// (shared/question-timeout.mjs); absent means 10, 0 as long as any question.
const CLAUDE_SAFETY_CHECK_TIMEOUT_SETTING_KEY = 'claude_safety_check_timeout_minutes';
// The set of levels the SDK itself can report/accept as EffortLevel values.
// Discovery results are filtered through this, so it must NOT contain the
// relay's derived 'ultracode' sentinel — supportedModels() never reports it
// and getClaudeProviderSettings derives it from 'xhigh' instead.
const CLAUDE_EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const DEFAULT_CLAUDE_MODELS = ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5'];

const CLAUDE_MODEL_DISCOVERY_TIMEOUT_MS = 20_000;

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} deps.providerModelState the relay's one model map
 * @param {(rootPath: string) => string|null} deps.workspaceRootAttributionMode the folder override
 * @param {() => string} deps.currentWorkspaceRootPath the relay's workspace root
 * @param {string} [deps.dataDir] the relay's data folder, never part of a safe folder
 * @param {string} [deps.configDir] the folder of its config.json, likewise
 * @param {(target: string) => string} [deps.realpath] resolves symlinks; with
 *   deps.platform and deps.homeDir, tests stand in for the host's
 * @param {object} [deps.env] the relay's environment (process.env), for the
 *   discovery's CLI with the system TEMP back; deps.loadAgentSdk for a test
 */
export function createClaudeProviderSettings(deps) {
  function readClaudeModelListSetting(settingKey) {
    const { readAppSettingValue } = deps;
    try {
      const parsed = JSON.parse(readAppSettingValue(settingKey) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed.map((value) => String(value || '').trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  function readClaudeModelEffortsSetting() {
    const { readAppSettingValue } = deps;
    try {
      const parsed = JSON.parse(readAppSettingValue(CLAUDE_MODEL_EFFORTS_SETTING_KEY) || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out = {};
      for (const [modelId, efforts] of Object.entries(parsed)) {
        const key = String(modelId || '').trim().toLowerCase();
        if (!key) continue;
        const levels = (Array.isArray(efforts) ? efforts : [])
          .map((value) => String(value || '').trim().toLowerCase())
          .filter((value) => CLAUDE_EFFORT_LEVELS.has(value));
        out[key] = levels;
      }
      return out;
    } catch {
      return {};
    }
  }

  function getClaudeProviderSettings() {
    const { readAppSettingValue, providerModelState } = deps;
    const enabledSetting = readAppSettingValue(CLAUDE_ENABLED_SETTING_KEY);
    const enabled = enabledSetting === 'true';
    const discovered = readClaudeModelListSetting(CLAUDE_MODELS_SETTING_KEY);
    const modelsDiscovered = discovered.length > 0;
    const availableModels = Array.from(new Set(discovered.length ? discovered : DEFAULT_CLAUDE_MODELS)).filter(Boolean);
    // The models that are on (Select Models and the model map) drive the
    // catalog and composers.
    const enabledModels = providerModelState.resolve('claude', {
      availableModels,
      legacyAllowlist: () => readClaudeModelListSetting(CLAUDE_ENABLED_MODELS_SETTING_KEY),
    });
    const models = enabledModels.models;
    const storedEfforts = readClaudeModelEffortsSetting();
    const effortsByModel = {};
    for (const availableModel of availableModels) {
      const key = String(availableModel || '').trim().toLowerCase();
      if (!key) continue;
      const discoveredEfforts = storedEfforts[key];
      // 'none' (SDK default) is always offered; discovered levels follow, with
      // the derived 'ultracode' tier on xhigh-capable models. When a model was
      // never discovered, offer the full ladder — the SDK silently downgrades
      // unsupported levels.
      effortsByModel[key] = Array.isArray(discoveredEfforts) && discoveredEfforts.length
        ? withClaudeUltracodeTier(['none', ...discoveredEfforts])
        : [...DEFAULT_CLAUDE_REASONING_EFFORTS];
    }
    return {
      // The Claude runtime authenticates through the host's logged-in Claude
      // credentials (~/.claude); enablement is the only configuration step.
      configured: enabled,
      enabled,
      models,
      availableModels,
      enabledModels: models,
      autoEnableNew: enabledModels.autoEnableNew,
      fallback: enabledModels.fallback,
      unseenModels: enabledModels.unseen,
      effortsByModel,
      modelsDiscovered,
      attributionMode: normalizeClaudeAttributionMode(readAppSettingValue(CLAUDE_ATTRIBUTION_SETTING_KEY)) || DEFAULT_CLAUDE_ATTRIBUTION_MODE,
      backgroundCommandLimitMinutes: getClaudeBackgroundCommandLimitMinutes(),
      safeFolders: readClaudeSafeFolders(),
      safetyCheckTimeoutMinutes: getClaudeSafetyCheckTimeoutMinutes(),
      providerType: 'claude',
    };
  }

  function getClaudeBackgroundCommandLimitMinutes() {
    const { readAppSettingValue } = deps;
    return readClaudeBackgroundCommandLimitSetting(readAppSettingValue(CLAUDE_BACKGROUND_COMMAND_LIMIT_SETTING_KEY));
  }

  function getClaudeSafetyCheckTimeoutMinutes() {
    return normalizeSafetyCheckTimeoutMinutes(deps.readAppSettingValue(CLAUDE_SAFETY_CHECK_TIMEOUT_SETTING_KEY));
  }

  // Stored as JSON in app_settings, read as readJsonAppSetting reads it.
  function readClaudeSafeFolders() {
    const { readAppSettingValue } = deps;
    try {
      return readSafeFoldersSetting(JSON.parse(readAppSettingValue(CLAUDE_SAFE_FOLDERS_SETTING_KEY) || '[]'));
    } catch {
      return [];
    }
  }

  // What a safe folder may not be or touch, on this host.
  function safeFolderContext() {
    return {
      platform: deps.platform || process.platform,
      homeDirs: [deps.homeDir || os.homedir()],
      dataDir: deps.dataDir || '',
      configDir: deps.configDir || '',
      realpath: deps.realpath || ((target) => fs.realpathSync.native(target)),
    };
  }

  /** The safe folders as a Claude worker gets them with each delivery. */
  function getClaudeSafeFolders() {
    const { homeDirs, dataDir, configDir } = safeFolderContext();
    return { folders: readClaudeSafeFolders(), homeDir: homeDirs[0] || '', dataDir, configDir };
  }

  function setClaudeProviderSettings(update = {}) {
    const { stmts, providerModelState } = deps;
    const payload = update && typeof update === 'object' ? update : {};
    const enabled = payload.enabled;
    const models = payload.models;
    const enabledModels = payload.enabledModels;
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, error: 'Claude settings are unavailable' };
    }
    const existing = getClaudeProviderSettings();
    const attributionMode = payload.attributionMode === undefined
      ? undefined
      : normalizeClaudeAttributionMode(payload.attributionMode);
    if (attributionMode === null) {
      return { ok: false, error: 'Invalid Claude attribution mode' };
    }
    const backgroundCommandLimit = payload.backgroundCommandLimitMinutes === undefined
      ? null
      : parseClaudeBackgroundCommandLimitUpdate(payload.backgroundCommandLimitMinutes);
    if (backgroundCommandLimit && !backgroundCommandLimit.ok) {
      return { ok: false, error: backgroundCommandLimit.error };
    }
    const safetyCheckTimeout = payload.safetyCheckTimeoutMinutes === undefined
      ? null
      : parseSafetyCheckTimeoutUpdate(payload.safetyCheckTimeoutMinutes);
    if (safetyCheckTimeout && !safetyCheckTimeout.ok) {
      return { ok: false, error: safetyCheckTimeout.error };
    }
    const safeFolders = payload.safeFolders === undefined ? null : parseSafeFoldersUpdate(payload.safeFolders, safeFolderContext());
    if (safeFolders && !safeFolders.ok) {
      return { ok: false, error: safeFolders.error };
    }
    const nowIso = new Date().toISOString();
    const nextEnabled = typeof enabled === 'boolean' ? enabled : existing.enabled;
    stmts.upsertAppSetting.run(CLAUDE_ENABLED_SETTING_KEY, nextEnabled ? 'true' : 'false', nowIso);
    if (attributionMode) {
      stmts.upsertAppSetting.run(CLAUDE_ATTRIBUTION_SETTING_KEY, attributionMode, nowIso);
    }
    if (backgroundCommandLimit) {
      stmts.upsertAppSetting.run(CLAUDE_BACKGROUND_COMMAND_LIMIT_SETTING_KEY, String(backgroundCommandLimit.minutes), nowIso);
    }
    if (safetyCheckTimeout) {
      stmts.upsertAppSetting.run(CLAUDE_SAFETY_CHECK_TIMEOUT_SETTING_KEY, String(safetyCheckTimeout.minutes), nowIso);
    }
    if (safeFolders?.folders.length) {
      stmts.upsertAppSetting.run(CLAUDE_SAFE_FOLDERS_SETTING_KEY, JSON.stringify(safeFolders.folders), nowIso);
    } else if (safeFolders) {
      stmts.deleteAppSetting.run(CLAUDE_SAFE_FOLDERS_SETTING_KEY);
    }
    if (Array.isArray(models)) {
      const normalizedModels = models
        .map((value) => String(value || '').trim())
        .filter((value) => value && isSafeClaudeModelId(value));
      if (normalizedModels.length) {
        stmts.upsertAppSetting.run(CLAUDE_MODELS_SETTING_KEY, JSON.stringify(normalizedModels), nowIso);
      } else {
        stmts.deleteAppSetting.run(CLAUDE_MODELS_SETTING_KEY);
      }
    }
    if (Array.isArray(enabledModels) || typeof payload.autoEnableNew === 'boolean') {
      // The models Select Models showed are set as ticked; an empty list
      // turns them all off, never all on.
      providerModelState.select('claude', {
        enabledModels: Array.isArray(enabledModels)
          ? enabledModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeClaudeModelId(value))
          : undefined,
        // The rows the browser drew; an older page sends none.
        shownModels: Array.isArray(payload.shownModels)
          ? payload.shownModels.map((value) => String(value || '').trim()).filter((value) => value && isSafeClaudeModelId(value))
          : getClaudeProviderSettings().availableModels,
        autoEnableNew: payload.autoEnableNew,
      });
    }
    const current = getClaudeProviderSettings();
    return {
      ok: true,
      configured: current.configured,
      enabled: current.enabled,
      models: current.models,
      availableModels: current.availableModels,
      autoEnableNew: current.autoEnableNew,
      attributionMode: current.attributionMode,
      safeFolders: current.safeFolders,
    };
  }

  /**
   * What a Claude session's commits and PRs say: the provider setting, the
   * folder override of the conversation's workspace root on top, and the
   * model's name in the trailer. null = the CLI's own attribution.
   */
  function claudeAttributionForConversation(conv, modelId, { relayFolderFallback = true } = {}) {
    const { workspaceRootAttributionMode, currentWorkspaceRootPath } = deps;
    // A Claude Cloud chat works in a sandbox, not in the relay's folder: only
    // the folder it was started from (if any) can speak for it.
    const root = String(conv?.runtime_workspace_root_path || conv?.configured_workspace_root_path || '').trim()
      || (relayFolderFallback ? currentWorkspaceRootPath() : '');
    const mode = resolveClaudeAttributionMode({
      providerMode: getClaudeProviderSettings().attributionMode,
      folderMode: workspaceRootAttributionMode(root),
    });
    return buildClaudeAttributionSettings({ mode, modelId });
  }

  // Discover the models the Claude Agent SDK can serve by asking a short-lived
  // idle query for `supportedModels()` (mirrors refreshOpenAIProviderModels).
  async function refreshClaudeProviderModels() {
    const { stmts, providerModelState } = deps;
    const settings = getClaudeProviderSettings();
    if (typeof stmts?.upsertAppSetting?.run !== 'function') {
      return { ok: false, models: settings.models, error: 'Claude settings are unavailable' };
    }
    if (settings.enabled !== true) {
      return { ok: false, models: settings.models, error: 'Claude provider is disabled' };
    }
    let claudeQuery = null;
    let releaseInputGate = () => {};
    try {
      const { query } = await (deps.loadAgentSdk || loadAgentSdk)('claude');
      const inputGate = new Promise((resolve) => { releaseInputGate = resolve; });
      // The CLI gets the system TEMP back (options.env replaces its whole
      // environment, so a full copy) and works there: on Windows os.tmpdir()
      // reads TEMP, which the relay points at the data folder's tmp/.
      const relayEnv = deps.env || process.env;
      const env = restoreSqliteTempEnv({ ...relayEnv }, { env: relayEnv });
      const cwd = ((deps.platform || process.platform) === 'win32' && (env.TEMP || env.TMP)) || os.tmpdir();
      claudeQuery = query({
        // Streaming-input mode with a gated (never-yielding) prompt keeps the
        // CLI idle so the supportedModels control request can be served.
        prompt: (async function* neverPrompt() { await inputGate; })(),
        options: { cwd, env },
      });
      const modelInfos = await Promise.race([
        claudeQuery.supportedModels(),
        new Promise((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`timed out after ${CLAUDE_MODEL_DISCOVERY_TIMEOUT_MS}ms`)),
            CLAUDE_MODEL_DISCOVERY_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      const discovered = [];
      const effortsByModel = {};
      for (const entry of (Array.isArray(modelInfos) ? modelInfos : [])) {
        const effortLevels = entry?.supportsEffort !== false && Array.isArray(entry?.supportedEffortLevels)
          ? entry.supportedEffortLevels
              .map((value) => String(value || '').trim().toLowerCase())
              .filter((value) => CLAUDE_EFFORT_LEVELS.has(value))
          : [];
        for (const candidate of [entry?.value, entry?.resolvedModel]) {
          const modelId = String(candidate || '').trim();
          // Keep explicit claude-* ids (including "[1m]" capability variants) and
          // drop bare aliases like "default"/"sonnet" that duplicate them.
          if (!modelId.toLowerCase().startsWith('claude-') || !isSafeClaudeModelId(modelId)) continue;
          discovered.push(modelId);
          const key = modelId.toLowerCase();
          if (effortLevels.length && !(effortsByModel[key]?.length)) {
            effortsByModel[key] = effortLevels;
          }
        }
      }
      if (!discovered.length) {
        return { ok: false, models: settings.models, error: 'Claude model discovery returned no models' };
      }
      const nowIso = new Date().toISOString();
      // Merge rather than replace: supportedModels() reports only the current
      // lineup, so replacing would drop a model mid-use the moment a successor
      // ships (Fable 5 -> Fable 5.1). Retained ids still run via `--model`.
      const models = mergeDiscoveredClaudeModels({
        discovered,
        previouslyKnown: readClaudeModelListSetting(CLAUDE_MODELS_SETTING_KEY),
      });
      const mergedEfforts = mergeClaudeModelEfforts(readClaudeModelEffortsSetting(), effortsByModel);
      stmts.upsertAppSetting.run(CLAUDE_MODELS_SETTING_KEY, JSON.stringify(models), nowIso);
      stmts.upsertAppSetting.run(CLAUDE_MODEL_EFFORTS_SETTING_KEY, JSON.stringify(mergedEfforts), nowIso);
      const { added } = providerModelState.reconcile('claude', { availableModels: getClaudeProviderSettings().availableModels });
      return { ok: true, models, newModels: added, error: null };
    } catch (error) {
      // No SDK installed yet: nothing is asked, the stored catalogue stays.
      if (error instanceof AgentSdkMissingError) {
        return { ok: false, models: settings.models, sdkMissing: true, error: `Claude model discovery waits for the SDK: ${error.message}` };
      }
      return {
        ok: false,
        models: settings.models,
        error: `Claude model discovery failed: ${String(error?.message || error || 'unknown error')}`,
      };
    } finally {
      releaseInputGate();
      try { claudeQuery?.close?.(); } catch { /* subprocess cleanup is best-effort */ }
    }
  }

  return {
    getClaudeProviderSettings,
    getClaudeBackgroundCommandLimitMinutes,
    getClaudeSafeFolders,
    getClaudeSafetyCheckTimeoutMinutes,
    setClaudeProviderSettings,
    claudeAttributionForConversation,
    refreshClaudeProviderModels,
  };
}
