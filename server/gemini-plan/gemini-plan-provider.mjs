// The relay's side of the gemini-plan provider (Gemini on the owner's Google
// AI plan, through the unmodified `agy` CLI): the one settings service the
// routes, the launch, the bootstrap and the picker read, and the small rules
// they share (which models a new chat may name, the efforts of a model, what
// the provider is called in refusals).
//
// No agy process runs here except through the settings service (status
// probe, sign-in, sign-out), and nothing here reads agy's home.
import {
  GEMINI_PLAN_LABEL,
  GEMINI_PLAN_PROVIDER_ID,
  GEMINI_PLAN_SETTING_KEYS,
  AGY_STATES,
  GEMINI_PLAN_LOGIN_STATES,
  geminiPlanModelNeedsTelemetry,
} from '../../shared/gemini-plan.mjs';
import { createGeminiPlanSettingsService } from './gemini-plan-settings-service.mjs';
import { isCliSpawnDisabled } from '../services/session-worker-launch-service.mjs';
import { GEMINI_PLAN_EFFORTS, splitGeminiPlanModelId } from '../gemini-plan-worker/gemini-plan-models.mjs';

export const GEMINI_PLAN_SETTINGS_PATH = 'Settings → Gemini → Google AI plan';
// The stem of its refusal codes (GEMINI_PLAN_NOT_CONFIGURED, ..._MODEL_UNAVAILABLE).
export const GEMINI_PLAN_CODE_STEM = 'GEMINI_PLAN';
// The effort a new chat takes when it names none (agy's ids carry it).
export const GEMINI_PLAN_DEFAULT_EFFORT = 'high';

/** Whether a provider type is gemini-plan. */
export function isGeminiPlanProviderType(value) {
  return String(value || '').trim().toLowerCase() === GEMINI_PLAN_PROVIDER_ID;
}

/**
 * The provider as the bootstrap's named-provider branch reads it (the shape
 * of a model-bridge descriptor): id, label, settings path.
 */
export const GEMINI_PLAN_BOOTSTRAP_PROVIDER = Object.freeze({
  id: GEMINI_PLAN_PROVIDER_ID,
  label: GEMINI_PLAN_LABEL,
  settingsPath: GEMINI_PLAN_SETTINGS_PATH,
});

// A saved list from before a model was found to need telemetry still never
// offers it.
function modelIdsOf(settings) {
  const listed = Array.isArray(settings?.models) ? settings.models : [];
  return listed
    .filter((entry) => !geminiPlanModelNeedsTelemetry(entry))
    .map((entry) => String(typeof entry === 'string' ? entry : (entry?.modelId || entry?.id || '')).trim())
    .filter(Boolean);
}

/**
 * The model ids a new chat may name: every base model and every full id of
 * agy's last list (`gemini_plan_models`, narrowed by the enabled ones). An
 * empty list means agy has not listed its models yet (no status probe since
 * sign-in): then any id is taken as asked, and agy answers for it.
 */
export function geminiPlanOfferedModels(settings) {
  const ids = modelIdsOf(settings);
  const enabled = new Set((Array.isArray(settings?.enabledModels) ? settings.enabledModels : []).map(String));
  // None of the saved ids listed any more: every listed model, never none.
  const picked = ids.filter((id) => enabled.has(id));
  const shown = picked.length ? picked : ids;
  const bases = shown.map((id) => splitGeminiPlanModelId(id).base);
  return [...new Set([...bases, ...shown])];
}

/**
 * The efforts agy offers for a model (a base id, or a full id's base), in
 * order; null when agy has not listed that model (any effort then passes on
 * to the worker, which picks the nearest agy offers).
 */
export function geminiPlanEffortsForModel(model, settings) {
  const base = splitGeminiPlanModelId(model).base;
  if (!base) return null;
  const efforts = modelIdsOf(settings)
    .map(splitGeminiPlanModelId)
    .filter((entry) => entry.base === base && entry.effort)
    .map((entry) => entry.effort);
  if (!efforts.length) return null;
  return GEMINI_PLAN_EFFORTS.filter((level) => efforts.includes(level));
}

/**
 * Whether the picker may offer the provider: switched on and agy found and
 * verified. Sign-in is not required to list it (a signed-out chat fails with
 * the Sign in note), but readiness asks for it.
 */
export function geminiPlanPickable(payload) {
  return payload?.enabled === true && payload?.agy?.state === AGY_STATES.ok;
}

/** Ready: pickable and signed in. */
export function geminiPlanReady(payload) {
  return geminiPlanPickable(payload) && payload?.login?.state === GEMINI_PLAN_LOGIN_STATES.signedIn;
}

/**
 * The settings a new chat is checked against: `enabled` when switched on, as
 * for every provider, with the refusal text otherwise, and agy's last model
 * list. agy itself is checked where it runs: a chat whose agy is missing or
 * refused fails its first turn with the gemini-plan.agy_* code (a Settings
 * button), and the picker does not offer the provider meanwhile. Sign-in is
 * not checked here either: a signed-out chat gets the Sign in note.
 */
export function geminiPlanBootstrapSettings(service) {
  if (!service) return { enabled: false, configured: false, models: [], enabledModels: [], refusal: `${GEMINI_PLAN_LABEL} is not available on this relay.` };
  const settings = service.readSettings();
  const base = { configured: settings.enabled === true, models: settings.models, enabledModels: settings.enabledModels };
  if (settings.enabled !== true) {
    return { ...base, enabled: false, refusal: `${GEMINI_PLAN_LABEL} is switched off for new conversations in ${GEMINI_PLAN_SETTINGS_PATH}.` };
  }
  return { ...base, enabled: true };
}

/**
 * Builds the relay's one gemini-plan settings service.
 *
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's statements (upsertAppSetting)
 * @param {string} deps.dataDir the relay's resolved data dir (absolute)
 * @param {(event: string, payload: object) => void} [deps.emit] socket emit (a closure: the socket server comes later)
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {object} [deps.serviceOptions] more createGeminiPlanSettingsService options (tests)
 */
export function createGeminiPlanProvider({ readAppSettingValue, stmts, dataDir, emit = () => {}, env = process.env, serviceOptions = {} } = {}) {
  const settingsService = createGeminiPlanSettingsService({
    readSetting: (key) => readAppSettingValue(key),
    writeSetting: (key, value) => stmts.upsertAppSetting.run(key, String(value), new Date().toISOString()),
    dataDir,
    env,
    // The page refreshes its Gemini section; no detail rides along.
    onChange: (event) => { try { emit('gemini_plan_settings_changed', { kind: String(event?.kind || '') }); } catch {} },
    // A test relay that launches no CLI starts no sign-in either.
    login: { cliSpawnDisabled: isCliSpawnDisabled(env) },
    // Nor a quota check.
    quota: { cliSpawnDisabled: isCliSpawnDisabled(env) },
    ...serviceOptions,
  });
  return {
    settingsService,
    // The usage card is services/plan-usage-gemini-plan.mjs (model-routes'
    // /api/usage); its "Check quota now" is settingsService.checkQuota.
    /** Enabled in Settings (for About, the SDK list, the bootstrap). */
    isEnabled: () => settingsService.readSettings().enabled === true,
    dispose: () => { try { settingsService.dispose(); } catch {} },
  };
}

/** The launch's view of the saved settings, from app_settings alone (no agy run). */
export function geminiPlanLaunchSettings(readSetting) {
  const read = (key) => String((typeof readSetting === 'function' ? readSetting(key) : '') ?? '');
  return {
    enabled: read(GEMINI_PLAN_SETTING_KEYS.enabled) === '1',
    agyPath: read(GEMINI_PLAN_SETTING_KEYS.agyPath).trim(),
    pinCopy: read(GEMINI_PLAN_SETTING_KEYS.pinCopy) === '1',
  };
}
