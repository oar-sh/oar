// The relay's side of the openai-codex provider ("OpenAI API", Codex over
// `codex app-server`) for the routes: the bootstrap's named-provider branch,
// the efforts of a model, Settings → Providers → OpenAI API's Codex state and the Features
// flag for new bridge (openai-api) chats.
//
// Its key and base URL are the openai-api provider's rows, its switch is
// openai_codex_enabled (absent: the bridge's switch), and its models and
// efforts are the openai-api catalog's (shared/model-bridge-catalogs.mjs).
import { CODEX_PLAN_LABEL, CODEX_PLAN_PROVIDER_ID, CODEX_PLAN_SETTINGS, CODEX_PLAN_WORKER_KIND, OPENAI_CODEX_CODES, OPENAI_CODEX_LABEL, OPENAI_CODEX_PROVIDER_ID } from '../../shared/openai-codex.mjs';
import { MODEL_BRIDGE_PROVIDERS, OPENAI_API_PROVIDER_TYPE } from '../../shared/model-bridge-providers.mjs';
import { modelBridgeDefaultEffort, modelBridgeModelEfforts, modelBridgeOfferedModels, modelBridgePickerModels } from '../../shared/model-bridge-catalogs.mjs';
import { openAIBridgeChatsEnabled, OPENAI_BRIDGE_CHATS_SETTING } from '../../shared/openai-bridge-chats.mjs';
import { describeCodexInstall, describeOpenAICodexState, OPENAI_CODEX_DISABLED_CODE } from './codex-settings-state.mjs';
import { CODEX_PLAN_CODES, createCodexAccount, inCodexPlanWords } from './codex-account.mjs';
import { CODEX_PLAN_SETTINGS_PATH, codexPlanSignedInOnDisk, codexPlanSwitchOn } from './codex-worker-launch.mjs';
import { copyCodexRollout } from './codex-rollout-copy.mjs';

export const OPENAI_CODEX_SETTINGS_PATH = 'Settings → Providers → OpenAI API';
const OPENAI_CODEX_ENABLED_SETTING = MODEL_BRIDGE_PROVIDERS[OPENAI_API_PROVIDER_TYPE].settings.codexEnabled;
// A new openai-api chat while the Features flag is off.
export const OPENAI_BRIDGE_CHATS_OFF_CODE = 'OPENAI_BRIDGE_CHATS_OFF';

/** Whether a provider type is openai-codex. */
export function isOpenAICodexProviderType(value) {
  return String(value || '').trim().toLowerCase() === OPENAI_CODEX_PROVIDER_ID;
}

/** The provider as the bootstrap's named-provider branch reads it (a model-bridge descriptor's shape). */
export const OPENAI_CODEX_BOOTSTRAP_PROVIDER = Object.freeze({
  id: OPENAI_CODEX_PROVIDER_ID,
  label: OPENAI_CODEX_LABEL,
  settingsPath: OPENAI_CODEX_SETTINGS_PATH,
});

/**
 * The settings a new Codex chat is checked against, from the openai-api
 * provider's: `enabled` when its key is set and it is switched on, else the
 * refusal and its code (the key first, as a send refuses).
 */
export function openAICodexBootstrapSettings(getModelBridgeSettings) {
  let settings = null;
  try { settings = getModelBridgeSettings?.(OPENAI_API_PROVIDER_TYPE) || null; } catch { settings = null; }
  const base = { configured: settings?.configured === true, models: Array.isArray(settings?.models) ? settings.models : [] };
  if (!base.configured) {
    return { ...base, enabled: false, code: OPENAI_CODEX_CODES.keyMissing, refusal: `Set the API key in ${OPENAI_CODEX_SETTINGS_PATH}.` };
  }
  // Its own switch, openai_codex_enabled (absent: the bridge's, settings service).
  if ((settings?.codexEnabled ?? settings?.enabled) !== true) {
    return { ...base, enabled: false, code: OPENAI_CODEX_DISABLED_CODE, refusal: `${OPENAI_CODEX_LABEL} chats are switched off for new conversations in ${OPENAI_CODEX_SETTINGS_PATH}.` };
  }
  return { ...base, enabled: true };
}

/** The model ids a new Codex chat may name: the openai-api catalog's. */
export function openAICodexOfferedModels(settings) {
  return modelBridgeOfferedModels(OPENAI_API_PROVIDER_TYPE, settings?.models);
}

/** Of those, the ones Codex's Select Models tab has on (all while none are stored). */
export function openAICodexPickerModels(settings) {
  return modelBridgePickerModels(OPENAI_API_PROVIDER_TYPE, settings?.models, settings?.codexEnabledModels);
}

/** The efforts a model takes (the openai-api table's). */
export function openAICodexEffortsForModel(model) {
  return modelBridgeModelEfforts(OPENAI_API_PROVIDER_TYPE, model);
}

/** The effort a new chat takes when it names none. */
export function openAICodexDefaultEffort(model) {
  return modelBridgeDefaultEffort(OPENAI_API_PROVIDER_TYPE, model);
}

/**
 * The refusal of a new openai-api (bridge) chat while its New Chat switch is
 * off, or null. Existing bridge chats never meet it.
 */
export function openAIBridgeChatRefusal(bridgeChatsEnabled) {
  if (bridgeChatsEnabled === true) return null;
  return {
    ok: false,
    error: 'New OpenAI API (Claude Code engine) chats are off (Settings → Providers → OpenAI API → Claude Code engine (beta)); start an OpenAI API chat instead.',
    code: OPENAI_BRIDGE_CHATS_OFF_CODE,
  };
}

// ------------------------------------------------------------ codex-plan --
// Codex on the ChatGPT plan ("Codex"): ready when signed in, switched on
// (codex_plan_enabled, on unless switched off) and Codex is installed. Its
// models are the account's model/list (cached; until the first answer, the
// openai-api catalog's), its Select Models list codex_plan_enabled_models.

export const CODEX_PLAN_DISABLED_CODE = `${CODEX_PLAN_PROVIDER_ID}-disabled`;
// How long a model/list answer is used before it is asked again.
export const CODEX_PLAN_MODELS_TTL_MS = 60 * 60_000;

/** Whether a provider type is codex-plan. */
export function isCodexPlanProviderType(value) {
  return String(value || '').trim().toLowerCase() === CODEX_PLAN_PROVIDER_ID;
}

/** codex-plan as the bootstrap's named-provider branch reads it. */
export const CODEX_PLAN_BOOTSTRAP_PROVIDER = Object.freeze({
  id: CODEX_PLAN_PROVIDER_ID,
  label: CODEX_PLAN_LABEL,
  settingsPath: CODEX_PLAN_SETTINGS_PATH,
});

function readModelList(value) {
  try {
    const list = JSON.parse(String(value || ''));
    return Array.isArray(list) ? [...new Set(list.map((id) => String(id || '').trim()).filter(Boolean))] : [];
  } catch {
    return [];
  }
}

/**
 * The codex-plan part of the provider.
 *
 * @param {object} deps
 * @param {(key: string) => string} deps.readSetting
 * @param {(key: string, value: string) => void} [deps.writeAppSetting]
 * @param {() => object|null} deps.getAccount the account host (codex-account.mjs), or null
 * @param {string} [deps.dataDir] for the sign-in check without an account host
 * @param {object} [deps.stateOptions] describeCodexInstall options (tests)
 * @param {() => number} [deps.now]
 */
export function createCodexPlanProvider({ readSetting, writeAppSetting = null, getAccount = () => null, dataDir = '', stateOptions = {}, now = () => Date.now() } = {}) {
  let cachedModels = [];
  let cachedAt = 0;
  let refreshing = null;

  const signedIn = () => {
    const account = getAccount();
    if (account && typeof account.signedInOnDisk === 'function') return account.signedInOnDisk() === true;
    return codexPlanSignedInOnDisk(dataDir);
  };

  /** Asks the account host for its models; keeps the last good answer. */
  function refreshModels() {
    const account = getAccount();
    if (!account?.listModels || !signedIn()) return Promise.resolve({ ok: false, models: cachedModels });
    if (refreshing) return refreshing;
    refreshing = Promise.resolve()
      .then(() => account.listModels())
      .then((result) => {
        if (result?.ok && Array.isArray(result.models) && result.models.length) {
          cachedModels = result.models;
          cachedAt = now();
        }
        return result?.ok ? { ok: true, models: cachedModels } : { ...result, models: cachedModels };
      })
      .catch((error) => ({ ok: false, message: String(error?.message || error), models: cachedModels }))
      .finally(() => { refreshing = null; });
    return refreshing;
  }

  /** Every model the plan offers (the cache; the openai-api catalog's before the first answer). */
  function offeredModels() {
    if (signedIn() && now() - cachedAt > CODEX_PLAN_MODELS_TTL_MS) void refreshModels();
    if (cachedModels.length) return cachedModels.map((model) => model.id);
    return modelBridgeOfferedModels(OPENAI_API_PROVIDER_TYPE, []);
  }

  function pickerModels() {
    const offered = offeredModels();
    const stored = readModelList(readSetting(CODEX_PLAN_SETTINGS.enabledModels)).filter((id) => offered.includes(id));
    return stored.length ? stored : offered;
  }

  /** The refusal a new chat or a send meets first, or null: signed out, switched off, not installed. */
  function readiness() {
    // The install's reason in the Codex tab's words: it names that tab's own install row.
    const shared = describeCodexInstall(stateOptions);
    // Its own words, so no reasonCode: that code's key holds the OpenAI API tab's sentence.
    const sharedInstall = { ...shared };
    delete sharedInstall.reasonCode;
    const install = shared.message ? { ...sharedInstall, message: inCodexPlanWords(shared.message) } : sharedInstall;
    const isSignedIn = signedIn();
    const enabled = codexPlanSwitchOn(readSetting);
    const code = !isSignedIn ? CODEX_PLAN_CODES.signedOut
      : !enabled ? CODEX_PLAN_DISABLED_CODE
        : install.code;
    return { signedIn: isSignedIn, enabled, install, ready: !code, code: code || null };
  }

  return {
    /** Settings and New Chat: signed in, switch, install, ready, code, models (on) and every offered one. */
    state: () => ({ ...readiness(), models: pickerModels(), availableModels: offeredModels() }),
    /** Select Models → Codex. */
    selection: () => ({ enabled: readiness().ready, availableModels: offeredModels(), enabledModels: pickerModels() }),
    /** The bootstrap's check of a new chat: `{ enabled, code?, refusal?, models, availableModels }`. */
    bootstrapSettings: () => {
      const { code } = readiness();
      const lists = { models: pickerModels(), availableModels: offeredModels() };
      if (code === CODEX_PLAN_CODES.signedOut) return { enabled: false, code, refusal: `Sign in to Codex in ${CODEX_PLAN_SETTINGS_PATH}.`, ...lists };
      if (code === CODEX_PLAN_DISABLED_CODE) return { enabled: false, code, refusal: `${CODEX_PLAN_LABEL} is switched off for new conversations in ${CODEX_PLAN_SETTINGS_PATH}.`, ...lists };
      return { enabled: true, ...lists };
    },
    /** Whether codex-plan chats may run: signed in and switched on (the install is the launch's). */
    isEnabled: () => signedIn() && codexPlanSwitchOn(readSetting),
    /** Switches Codex on or off. */
    setEnabled: (on) => {
      if (typeof writeAppSetting !== 'function') throw new Error('The Codex switch cannot be saved on this relay');
      writeAppSetting(CODEX_PLAN_SETTINGS.enabled, on === true ? 'true' : 'false');
      return { ok: true };
    },
    /** Saves Select Models → Codex ([] = every offered model). */
    setEnabledModels: (ids) => {
      if (typeof writeAppSetting !== 'function') throw new Error('The Codex model selection cannot be saved on this relay');
      const offered = offeredModels();
      const kept = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter((id) => offered.includes(id)))];
      writeAppSetting(CODEX_PLAN_SETTINGS.enabledModels, JSON.stringify(kept));
      return kept;
    },
    /** The efforts a model takes: the account's list, else the openai-api table's. */
    effortsForModel: (model) => {
      const entry = cachedModels.find((item) => item.id === String(model || '').trim());
      return entry?.efforts?.length ? [...entry.efforts] : modelBridgeModelEfforts(OPENAI_API_PROVIDER_TYPE, model);
    },
    defaultEffort: (model) => {
      const entry = cachedModels.find((item) => item.id === String(model || '').trim());
      return entry?.defaultEffort || modelBridgeDefaultEffort(OPENAI_API_PROVIDER_TYPE, model);
    },
    refreshModels,
  };
}

/**
 * Whether a codex-plan turn runs now: a plan worker that is processing or
 * holds queued work. An idle plan chat's worker stays registered (the idle
 * stop may be off) and does not count.
 */
export function codexPlanTurnRunning(workers = []) {
  return (Array.isArray(workers) ? workers : []).some((worker) => worker?.kind === CODEX_PLAN_WORKER_KIND
    && (worker.status === 'processing' || Number(worker.queueDepth) > 0));
}

/**
 * The relay's one openai-codex provider for the routes.
 *
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {(key: string, value: string) => void} [deps.writeAppSetting] for the Features flag
 * @param {(kind: string) => object} [deps.getModelBridgeSettings] for the models the state lists
 * @param {(ids: string[]) => string[]|null} [deps.setCodexEnabledModels] saves the Select Models list
 * @param {object} [deps.stateOptions] more describeOpenAICodexState options (tests)
 * @param {string} [deps.dataDir] the relay's data dir: with it the provider holds
 *   the ChatGPT plan's account host (codex-account.mjs) and runs its daily refresh
 * @param {object} [deps.codexAccount] an account host made elsewhere (tests)
 * @param {Function} [deps.withSwitchInstall] model-bridge-provider.mjs's: Codex's
 *   switch going on installs the Codex binary
 * @param {Function} [deps.createAccount] makes the account host from dataDir (tests)
 */
export function createOpenAICodexProvider({ readAppSettingValue, writeAppSetting = null, getModelBridgeSettings = null, setCodexEnabledModels = null, stateOptions = {}, dataDir = '', codexAccount = null, withSwitchInstall = null, listWorkers = () => [], createAccount = createCodexAccount } = {}) {
  const readSetting = (key) => readAppSettingValue?.(key);
  let account = codexAccount;
  // Who hears of a sign-out or another change of the account host (the usage card).
  const accountListeners = new Set();
  const tell = (event) => { for (const listener of accountListeners) { try { listener(event); } catch {} } };
  let plan = null;
  if (!account && dataDir) {
    account = createAccount({
      dataDir,
      onSignedOut: (info) => tell({ type: 'signed_out', reason: info?.reason || null }),
      onChange: () => tell({ type: 'changed' }),
      // A running plan turn's Codex refreshes the same auth.json: the proactive refresh waits.
      workersRunning: () => codexPlanTurnRunning(listWorkers()),
    });
    account.startDailyRefresh();
  }
  const rawPlan = createCodexPlanProvider({ readSetting, writeAppSetting, getAccount: () => account, dataDir, stateOptions });
  plan = typeof withSwitchInstall === 'function'
    ? withSwitchInstall(rawPlan, 'Codex switched on', { switchedOn: () => (rawPlan.isEnabled() ? [CODEX_PLAN_WORKER_KIND] : []) })
    : rawPlan;
  // A sign-in that completed (or another account): the plan's models are asked for again.
  accountListeners.add((event) => { if (event?.type === 'changed' && account?.signedInOnDisk?.()) void plan.refreshModels?.(); });
  /** Select Models → Codex: on with the openai-api switch; every offered id and those on. */
  const selection = () => {
    const settings = openAICodexBootstrapSettings(getModelBridgeSettings);
    let stored = null;
    try { stored = getModelBridgeSettings?.(OPENAI_API_PROVIDER_TYPE) || null; } catch { stored = null; }
    return {
      enabled: settings.enabled === true,
      availableModels: openAICodexOfferedModels(settings),
      enabledModels: openAICodexPickerModels({ models: settings.models, codexEnabledModels: stored?.codexEnabledModels }),
    };
  };
  return {
    /** Settings → Providers → OpenAI API: key configured, switch, install, ready, code, flag, models (never the key). */
    state: () => {
      const { availableModels, enabledModels } = selection();
      // `models` is what New Chat lists: the ones Select Models has on.
      return { ...describeOpenAICodexState({ readSetting, ...stateOptions }), models: enabledModels, availableModels };
    },
    selection,
    /** Saves Codex's Select Models list ([] = every offered model). */
    setEnabledModels: (ids) => {
      if (typeof setCodexEnabledModels !== 'function') throw new Error('The Codex engine model selection cannot be saved on this relay');
      return setCodexEnabledModels(ids);
    },
    /** Switches OpenAI API chats (Codex engine on the key) on or off; on needs the key. */
    setEnabled: (on) => {
      if (typeof writeAppSetting !== 'function') throw new Error('The OpenAI API switch cannot be saved on this relay');
      if (on === true && !openAICodexBootstrapSettings(getModelBridgeSettings).configured) throw new Error('Set the API key first.');
      writeAppSetting(OPENAI_CODEX_ENABLED_SETTING, on === true ? 'true' : 'false');
    },
    /** The ChatGPT plan's account host (sign-in, status, refresh), or null. */
    account: () => account,
    /** Calls `listener({ type: 'signed_out' | 'changed' })` on the account host's changes; returns the unsubscribe. */
    onAccountEvent: (listener) => {
      accountListeners.add(listener);
      return () => accountListeners.delete(listener);
    },
    /** codex-plan ("Codex", the ChatGPT plan): createCodexPlanProvider's. */
    plan,
    /**
     * A billing switch's copy of one chat's thread from the one mode's Codex
     * home to the other's (codex-rollout-copy.mjs): `{ conversationId, threadId, from, to }`.
     */
    copyThreadRollout: (args) => copyCodexRollout({ ...args, dataDir }),
    /** Relay shutdown: the account host's timers, a waiting sign-in and its Codex. */
    dispose: () => { void account?.stop?.()?.catch?.(() => {}); },
    /** Whether new openai-api chats may start. */
    bridgeChatsEnabled: () => openAIBridgeChatsEnabled(readSetting),
    /** Turns new openai-api chats on or off. */
    setBridgeChats: (on) => {
      if (typeof writeAppSetting !== 'function') throw new Error('The Features flag cannot be saved on this relay');
      writeAppSetting(OPENAI_BRIDGE_CHATS_SETTING, on === true ? 'true' : 'false');
    },
  };
}
