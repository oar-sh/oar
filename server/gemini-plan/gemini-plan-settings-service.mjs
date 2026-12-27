// The relay side of the gemini-plan provider's Settings: the saved values,
// the agy gate's state, the sign-in status (cached), sign-in and sign-out.
// No routes here: the wiring slice registers them and hands this service the
// relay's setting accessors.
//
// The browser payload names no account: OAR does not read who is signed in.
import {
  AGY_INSTALL,
  AGY_STATES,
  AGY_STATE_BY_CODE,
  GEMINI_PLAN_LOGIN_STATES,
  GEMINI_PLAN_SETTING_KEYS,
  supportedAgyVersions,
} from '../../shared/gemini-plan.mjs';
import { resolveAgyLaunch } from './agy-launch.mjs';
import { ensureAgyProbeDir } from './agy-paths.mjs';
import { logoutAgy, probeAgyStatus } from './agy-acp-probe.mjs';
import { createAgyLoginService } from './agy-login-service.mjs';
import { createAgyQuotaCheck } from './agy-usage-check.mjs';

export const GEMINI_PLAN_STATUS_TTL_MS = 5 * 60 * 1000;
const MAX_PATH_LENGTH = 4_096;

function parseJsonList(text) {
  try {
    const value = JSON.parse(String(text || ''));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function isAbsolutePath(value) {
  return /^(?:\/|[A-Za-z]:[\\/])/.test(value);
}

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readSetting
 * @param {(key: string, value: string) => void} deps.writeSetting
 * @param {string} deps.dataDir the relay's data dir (absolute)
 * @param {NodeJS.ProcessEnv} [deps.env]
 * @param {(opts: object) => object} [deps.resolveLaunch] default resolveAgyLaunch
 * @param {(launch: object, opts: object) => Promise<object>} [deps.probe] default probeAgyStatus
 * @param {(launch: object, opts: object) => Promise<object>} [deps.logout] default logoutAgy
 * @param {(dataDir: string) => string} [deps.ensureProbeDir]
 * @param {object} [deps.login] options for createAgyLoginService (spawnImpl, timers)
 * @param {() => number} [deps.now]
 * @param {(event: object) => void} [deps.onChange] told when the status or the sign-in changed
 */
export function createGeminiPlanSettingsService(deps) {
  const now = deps.now || Date.now;
  const resolveLaunch = deps.resolveLaunch || resolveAgyLaunch;
  const probe = deps.probe || probeAgyStatus;
  const logout = deps.logout || logoutAgy;
  const ensureProbeDir = deps.ensureProbeDir || ((dataDir) => ensureAgyProbeDir(dataDir));
  let statusCache = null;
  let statusInFlight = null;
  let statusGeneration = 0;

  function readSettings() {
    const read = (key) => String(deps.readSetting(key) ?? '');
    return {
      enabled: read(GEMINI_PLAN_SETTING_KEYS.enabled) === '1',
      agyPath: read(GEMINI_PLAN_SETTING_KEYS.agyPath).trim(),
      pinCopy: read(GEMINI_PLAN_SETTING_KEYS.pinCopy) === '1',
      models: parseJsonList(read(GEMINI_PLAN_SETTING_KEYS.models)),
      enabledModels: parseJsonList(read(GEMINI_PLAN_SETTING_KEYS.enabledModels)).map(String),
    };
  }

  /** Everything one agy spawn needs, from the saved settings. */
  function launch(mode = 'acp') {
    const settings = readSettings();
    return resolveLaunch({
      mode,
      settings: { agyPath: settings.agyPath, pinCopy: settings.pinCopy },
      dataDir: deps.dataDir,
      env: deps.env || process.env,
      // A usage launch is built only for the owner's "Check quota now".
      ...(mode === 'usage' ? { quotaCheck: true } : {}),
    });
  }

  // "Check quota now" (agy-usage-check.mjs): one agy usage per click.
  const quotaDeps = deps.quota || {};
  const quota = createAgyQuotaCheck({
    launch: () => (quotaDeps.cliSpawnDisabled
      ? { ok: false, code: 'gemini-plan.quota_check_failed', message: 'the relay runs with CLI spawns off' }
      : (readSettings().enabled ? launch('usage') : { ok: false, code: 'gemini-plan.quota_check_failed', message: 'Gemini (Google AI plan) is switched off' })),
    cwd: () => ensureProbeDir(deps.dataDir),
    now,
    ...(quotaDeps.run ? { run: quotaDeps.run } : {}),
  });

  /** The agy gate as Settings shows it. Runs the file checks, never agy. */
  function agyState() {
    const result = launch('acp');
    const supported = supportedAgyVersions();
    if (result.ok) {
      return { state: AGY_STATES.ok, version: result.entry.version, path: result.installPath, pinned: result.pinned, supported };
    }
    return {
      state: AGY_STATE_BY_CODE[result.code] || AGY_STATES.missing,
      code: result.code,
      message: result.message,
      version: null,
      path: result.path || null,
      supported,
    };
  }

  function invalidateStatus() {
    statusGeneration += 1;
    statusCache = null;
  }

  function saveModels(models) {
    if (!models?.availableModels?.length) return;
    deps.writeSetting(GEMINI_PLAN_SETTING_KEYS.models, JSON.stringify(models.availableModels));
  }

  /**
   * The sign-in status, cached 5 minutes and run once at a time. `force`
   * skips the cache (after a sign-in, or the first turn of a worker).
   */
  async function status({ force = false } = {}) {
    if (!force && statusCache && now() - statusCache.at < GEMINI_PLAN_STATUS_TTL_MS) return statusCache.value;
    if (statusInFlight) return statusInFlight;
    const generation = statusGeneration;
    statusInFlight = (async () => {
      const ready = launch('acp');
      if (!ready.ok) return { state: GEMINI_PLAN_LOGIN_STATES.unknown, agy: ready };
      let value;
      try {
        value = await probe(ready, { cwd: ensureProbeDir(deps.dataDir) });
      } catch (error) {
        value = { state: GEMINI_PLAN_LOGIN_STATES.unknown, message: String(error?.message || 'the status check failed') };
      }
      if (value?.models) saveModels(value.models);
      return value;
    })();
    try {
      const value = await statusInFlight;
      if (generation === statusGeneration) statusCache = { at: now(), value };
      return value;
    } finally {
      statusInFlight = null;
    }
  }

  /** A worker got auth-required (-32000): the relay shows Sign in at once. */
  function markSignedOut() {
    statusGeneration += 1;
    statusCache = { at: now(), value: { state: GEMINI_PLAN_LOGIN_STATES.signedOut } };
    deps.onChange?.({ kind: 'status' });
  }

  const login = createAgyLoginService({
    ...(deps.login || {}),
    resolveLaunch: () => launch('login'),
    probeStatus: () => {
      invalidateStatus();
      return status({ force: true });
    },
    onStatusChange: () => {
      invalidateStatus();
      deps.onChange?.({ kind: 'login' });
    },
  });

  async function signOut() {
    if (login.isActive()) return { ok: false, status: 409, error: 'login_running', message: 'a sign-in is running; cancel it first' };
    const ready = launch('acp');
    if (!ready.ok) return { ok: false, status: 409, error: ready.code, message: ready.message };
    const result = await logout(ready, { cwd: ensureProbeDir(deps.dataDir) });
    invalidateStatus();
    const after = await status({ force: true });
    deps.onChange?.({ kind: 'status' });
    return { ...result, login: { state: after.state } };
  }

  function modelLists(settings) {
    const availableModels = settings.models
      .map((model) => ({ modelId: String(model?.modelId || '').trim(), name: String(model?.name || model?.modelId || '').trim() }))
      .filter((model) => model.modelId);
    // None of the saved ids listed any more (agy renamed its models): all on.
    const enabled = new Set(settings.enabledModels);
    const picked = availableModels.filter((model) => enabled.has(model.modelId));
    return { models: picked.length ? picked : availableModels, availableModels };
  }

  /**
   * What the browser gets. `probe` runs the (cached) status check, as on
   * Settings open; without it the last known status is shown.
   */
  async function payload({ probe: runProbe = false } = {}) {
    const settings = readSettings();
    const agy = agyState();
    let loginState = statusCache?.value?.state || GEMINI_PLAN_LOGIN_STATES.unknown;
    if (runProbe && agy.state === AGY_STATES.ok) loginState = (await status()).state;
    return {
      enabled: settings.enabled,
      agyPath: settings.agyPath,
      pinCopy: settings.pinCopy,
      agy,
      install: AGY_INSTALL,
      login: { state: loginState, account: null, flow: login.snapshot() },
      ...modelLists(readSettings()),
    };
  }

  /**
   * Saves the fields given: enabled, agyPath ('' = find it), pinCopy,
   * enabledModels. Anything else is refused.
   */
  function update(patch = {}) {
    const known = new Set(['enabled', 'agyPath', 'pinCopy', 'enabledModels']);
    for (const key of Object.keys(patch || {})) {
      if (!known.has(key)) return { ok: false, status: 400, error: 'unknown_field', message: `unknown field ${key}` };
    }
    if ('enabled' in patch && typeof patch.enabled !== 'boolean') return { ok: false, status: 400, error: 'bad_enabled', message: 'enabled must be true or false' };
    if ('pinCopy' in patch && typeof patch.pinCopy !== 'boolean') return { ok: false, status: 400, error: 'bad_pin_copy', message: 'pinCopy must be true or false' };
    if ('agyPath' in patch) {
      const value = String(patch.agyPath ?? '').trim();
      if (value && (!isAbsolutePath(value) || value.length > MAX_PATH_LENGTH || /[\0\r\n]/.test(value))) {
        return { ok: false, status: 400, error: 'bad_agy_path', message: 'the agy path must be an absolute path to the file' };
      }
    }
    if ('enabledModels' in patch && (!Array.isArray(patch.enabledModels) || patch.enabledModels.some((id) => typeof id !== 'string'))) {
      return { ok: false, status: 400, error: 'bad_models', message: 'enabledModels must be a list of model ids' };
    }
    if ('enabled' in patch) deps.writeSetting(GEMINI_PLAN_SETTING_KEYS.enabled, patch.enabled ? '1' : '0');
    if ('pinCopy' in patch) deps.writeSetting(GEMINI_PLAN_SETTING_KEYS.pinCopy, patch.pinCopy ? '1' : '0');
    if ('agyPath' in patch) deps.writeSetting(GEMINI_PLAN_SETTING_KEYS.agyPath, String(patch.agyPath ?? '').trim());
    if ('enabledModels' in patch) {
      deps.writeSetting(GEMINI_PLAN_SETTING_KEYS.enabledModels, JSON.stringify([...new Set(patch.enabledModels.map((id) => id.trim()).filter(Boolean))]));
    }
    if ('agyPath' in patch || 'pinCopy' in patch) invalidateStatus();
    deps.onChange?.({ kind: 'settings' });
    return { ok: true };
  }

  /** Ready for the picker: enabled, agy verified and signed in (cached status). */
  function isReady() {
    const settings = readSettings();
    if (!settings.enabled) return false;
    if (statusCache?.value?.state !== GEMINI_PLAN_LOGIN_STATES.signedIn) return false;
    return agyState().state === AGY_STATES.ok;
  }

  return {
    readSettings,
    launch,
    agyState,
    status,
    invalidateStatus,
    markSignedOut,
    // The list a worker got at session/new (the relay's gemini-plan-models route).
    saveWorkerModels: (availableModels) => saveModels({ availableModels }),
    payload,
    update,
    isReady,
    startLogin: () => login.start(),
    submitLoginCode: (input) => login.submitCode(input),
    cancelLogin: () => login.cancel(),
    loginState: () => login.snapshot(),
    logout: signOut,
    checkQuota: () => quota.check(),
    lastQuota: () => quota.last(),
    dispose: () => login.dispose(),
  };
}
