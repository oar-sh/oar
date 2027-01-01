/**
 * The Qwen Image provider's settings (`qwen`): one Model Studio API key per
 * relay, the workspace id, the region, the price scope and the switch. They
 * are kept in the relay's app settings, like every other provider key, not
 * in Settings → Secrets. GET answers `configured` / `not set`, never the key.
 *
 * Qwen runs no turns yet (an image-only worker comes later). The settings
 * already have the shape an image runner's adapter reads: resolveImageSettings
 * answers `{ ok: true, settings }` with the key, host, region and scope, or
 * the refusal the runner passes on.
 *
 * "Test key" costs nothing: a GET of a task id that cannot exist, with the
 * key. Model Studio answers `InvalidApiKey` for a bad key; any other JSON
 * answer below 500 means the key, workspace and region work together. A 5xx
 * or a body that is not JSON settles nothing ('unclear'). That reading is
 * unconfirmed until a first live check, and the answer says so.
 */

import {
  DEFAULT_QWEN_REGION,
  DEFAULT_QWEN_SCOPE,
  QWEN_FRANKFURT_NOTE,
  QWEN_PROVIDER_LABEL,
  QWEN_PROVIDER_TYPE,
  QWEN_REGIONS,
  QWEN_SCOPES,
  parseQwenRegion,
  parseQwenScope,
  parseQwenWorkspaceId,
  qwenImageHost,
  testQwenImageBaseUrl,
  qwenRegion,
} from '../../shared/qwen-image.mjs';
import { tServer } from '../i18n.mjs';

export const QWEN_SETTING_KEYS = Object.freeze({
  enabled: 'qwen_enabled',
  apiKey: 'qwen_api_key',
  region: 'qwen_region',
  scope: 'qwen_scope',
  workspaceId: 'qwen_workspace_id',
});
export const QWEN_API_KEY_SETTING_KEY = QWEN_SETTING_KEYS.apiKey;

// A task id no task can have: the probe reads it and creates nothing.
export const QWEN_KEY_TEST_TASK_ID = 'oar-key-test-00000000-0000-0000-0000-000000000000';
export const QWEN_KEY_TEST_TIMEOUT_MS = 15_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// Printable ASCII, 8 to 512 characters, as the other provider keys: a shorter
// one would slip past the worker-post redaction.
const API_KEY_PATTERN = /^[\x21-\x7e]{8,512}$/;
// A remote error code is passed on only when it looks like one.
const REMOTE_CODE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function redactKey(text, key) {
  const value = String(text || '');
  return key && key.length >= 8 ? value.split(key).join('[redacted]') : value;
}

/** The code from a Model Studio body, or null: capped, a safe charset, never the key. */
function remoteCode(body, key) {
  const raw = body?.code ?? body?.output?.code;
  if (typeof raw !== 'string') return null;
  const code = raw.trim();
  if (!REMOTE_CODE_PATTERN.test(code)) return null;
  if (key && key.length >= 8 && code.includes(key)) return null;
  return code;
}

/** A verdict with every string field cut free of `keys`. */
export function redactQwenVerdict(verdict, keys = []) {
  const out = { ...verdict };
  for (const [field, value] of Object.entries(out)) {
    if (typeof value !== 'string') continue;
    out[field] = keys.reduce((text, key) => redactKey(text, key), value);
  }
  return out;
}

/**
 * The update a POST asks for, checked before anything is written:
 * `{ ok: true, apiKey?, remove?, enabled?, workspaceId?, region?, scope? }`
 * or `{ ok: false, error }`. `workspaceId: null` or '' clears it. No error
 * quotes the key.
 */
export function parseQwenSettingsUpdate(body) {
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const out = { ok: true };
  if (payload.remove === true) out.remove = true;
  if (!out.remove && Object.hasOwn(payload, 'apiKey')) {
    if (typeof payload.apiKey !== 'string') return { ok: false, error: 'apiKey must be a string' };
    const apiKey = payload.apiKey.trim();
    if (apiKey) {
      if (!API_KEY_PATTERN.test(apiKey)) return { ok: false, error: 'The Qwen API key has an invalid format' };
      out.apiKey = apiKey;
    }
  }
  if (Object.hasOwn(payload, 'enabled')) {
    if (typeof payload.enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false' };
    out.enabled = payload.enabled;
  }
  if (Object.hasOwn(payload, 'workspaceId')) {
    if (payload.workspaceId === null || payload.workspaceId === '') {
      out.workspaceId = '';
    } else {
      if (typeof payload.workspaceId !== 'string') return { ok: false, error: 'workspaceId must be a string' };
      const parsed = parseQwenWorkspaceId(payload.workspaceId);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      out.workspaceId = parsed.workspaceId;
    }
  }
  if (Object.hasOwn(payload, 'region')) {
    if (typeof payload.region !== 'string') return { ok: false, error: 'region must be a string' };
    const parsed = parseQwenRegion(payload.region);
    if (!parsed.ok) return { ok: false, error: parsed.error };
    out.region = parsed.region;
  }
  if (Object.hasOwn(payload, 'scope')) {
    if (typeof payload.scope !== 'string') return { ok: false, error: 'scope must be a string' };
    out.scope = payload.scope.trim().toLowerCase();
  }
  if (Object.keys(out).length === 1) return { ok: false, error: 'No Qwen Image settings update provided' };
  return out;
}

/**
 * @param {object} deps
 * @param {(key: string) => string} deps.readSetting
 * @param {(key: string, value: string) => void} deps.writeSetting
 * @param {(key: string) => void} deps.deleteSetting
 * @param {typeof fetch} [deps.fetchImpl]
 */
export function createQwenSettingsService({ readSetting, writeSetting, deleteSetting, fetchImpl = (...args) => fetch(...args) } = {}) {
  const read = (key) => String(readSetting?.(key) ?? '').trim();

  /** The stored settings, the key included: the relay's own use only, never an answer. */
  function getSettings() {
    const apiKey = read(QWEN_SETTING_KEYS.apiKey);
    const region = qwenRegion(read(QWEN_SETTING_KEYS.region))?.id || DEFAULT_QWEN_REGION;
    const storedScope = read(QWEN_SETTING_KEYS.scope) || DEFAULT_QWEN_SCOPE;
    const regionScopes = qwenRegion(region).scopes;
    const scope = regionScopes.includes(storedScope) ? storedScope : regionScopes[0];
    const parsedWorkspace = parseQwenWorkspaceId(read(QWEN_SETTING_KEYS.workspaceId));
    const workspaceId = parsedWorkspace.ok ? parsedWorkspace.workspaceId : '';
    const configured = !!apiKey;
    const ready = configured && !!workspaceId;
    return {
      provider: QWEN_PROVIDER_TYPE,
      apiKey,
      configured,
      ready,
      enabled: ready && read(QWEN_SETTING_KEYS.enabled) === 'true',
      workspaceId,
      region,
      scope,
      // The workspace's host; a test relay's fake on loopback (testQwenImageBaseUrl).
      host: workspaceId ? (testQwenImageBaseUrl() || qwenImageHost({ workspaceId, region })) : null,
    };
  }

  /** What GET and every answer carry: no key, only whether one is saved. */
  function describe() {
    const { apiKey: _key, ...settings } = getSettings();
    return {
      ...settings,
      label: QWEN_PROVIDER_LABEL,
      keyStatus: settings.configured ? 'configured' : 'not set',
      regions: QWEN_REGIONS,
      scopes: Object.values(QWEN_SCOPES),
      defaultRegion: DEFAULT_QWEN_REGION,
      defaultScope: DEFAULT_QWEN_SCOPE,
      frankfurtNote: QWEN_FRANKFURT_NOTE,
    };
  }

  /**
   * What a parsed update would write, or its refusal; nothing is written.
   * The scope is checked against the region it will have, the switch
   * against a saved key and workspace id. A region change without a scope
   * keeps the scope when the new region offers it, else takes the region's
   * first.
   */
  function planUpdate(parsed = {}) {
    if (!parsed?.ok) return { ok: false, error: parsed?.error || 'Invalid Qwen Image settings' };
    const before = getSettings();
    const region = parsed.region || before.region;
    const offered = qwenRegion(region).scopes;
    let scope = before.scope;
    if (parsed.scope !== undefined) {
      const checked = parseQwenScope(parsed.scope, region);
      if (!checked.ok) return { ok: false, error: checked.error };
      scope = checked.scope;
    } else if (!offered.includes(scope)) {
      scope = offered[0];
    }
    const apiKey = parsed.remove ? '' : (parsed.apiKey || before.apiKey);
    const workspaceId = parsed.workspaceId !== undefined ? parsed.workspaceId : before.workspaceId;
    let enabled = parsed.enabled !== undefined ? parsed.enabled : read(QWEN_SETTING_KEYS.enabled) === 'true';
    if (parsed.enabled === true && (!apiKey || !workspaceId)) {
      return { ok: false, code: 'qwen-not-ready', error: tServer('en', 'errors.qwenNotReady', 'Save a Qwen API key and the workspace id before switching Qwen Image on.') };
    }
    // Without a key or a workspace the switch goes off.
    if (!apiKey || !workspaceId) enabled = false;
    return { ok: true, before, region, scope, workspaceId, enabled };
  }

  /** Whether `parsed` would be taken, without writing anything: `{ ok }` or `{ ok: false, code?, error }`. */
  function check(parsed = {}) {
    const plan = planUpdate(parsed);
    return plan.ok ? { ok: true } : plan;
  }

  /** Applies a parsed update: everything is checked (planUpdate) before the first write. */
  function update(parsed = {}) {
    const plan = planUpdate(parsed);
    if (!plan.ok) return plan;
    const { before, region, scope, workspaceId, enabled } = plan;
    if (parsed.remove) deleteSetting(QWEN_SETTING_KEYS.apiKey);
    else if (parsed.apiKey && parsed.apiKey !== before.apiKey) writeSetting(QWEN_SETTING_KEYS.apiKey, parsed.apiKey);
    if (parsed.workspaceId !== undefined) {
      if (workspaceId) writeSetting(QWEN_SETTING_KEYS.workspaceId, workspaceId);
      else deleteSetting(QWEN_SETTING_KEYS.workspaceId);
    }
    if (region !== read(QWEN_SETTING_KEYS.region)) writeSetting(QWEN_SETTING_KEYS.region, region);
    if (scope !== read(QWEN_SETTING_KEYS.scope)) writeSetting(QWEN_SETTING_KEYS.scope, scope);
    writeSetting(QWEN_SETTING_KEYS.enabled, enabled ? 'true' : 'false');
    const after = getSettings();
    return {
      ok: true,
      keyChanged: after.apiKey !== before.apiKey,
      // A new key, workspace or region reaches a different account or host.
      endpointChanged: after.host !== before.host,
      settings: describe(),
    };
  }

  /**
   * What an image runner's adapter needs: `{ ok: true, settings }` (key,
   * host, region, scope, workspace id) or the refusal it passes on.
   */
  function resolveImageSettings() {
    const settings = getSettings();
    if (!settings.configured) {
      return { ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Set the Qwen API key in Settings → Providers → Qwen Image' };
    }
    if (!settings.workspaceId) {
      return { ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Set the Model Studio workspace id in Settings → Providers → Qwen Image' };
    }
    if (!settings.enabled) {
      return { ok: false, status: 503, code: 'IMAGE_PROVIDER_DISABLED', error: tServer('en', 'errors.imageProviderDisabled', 'Qwen Image is switched off in Settings → Providers → Qwen Image') };
    }
    return { ok: true, settings };
  }

  /**
   * "Test key": the saved key, workspace and region against a task id that
   * cannot exist. `{ ok, verdict, status, code, error, probe }`: verdict
   * 'accepted' (a JSON answer below 500 other than InvalidApiKey),
   * 'invalid-key', 'unclear' (a 5xx or a body that is not JSON), 'redirect'
   * (not followed with the key), 'unreachable' (no answer: often a wrong
   * workspace id or region) or 'not-ready'. No field carries the key.
   */
  async function testKey(options = {}) {
    const settings = getSettings();
    return redactQwenVerdict(await probeKey(settings, options), [settings.apiKey]);
  }

  async function probeKey(settings, { timeoutMs = QWEN_KEY_TEST_TIMEOUT_MS } = {}) {
    const probe = 'unconfirmed';
    if (!settings.configured || !settings.host) {
      return { ok: false, verdict: 'not-ready', status: null, code: null, error: 'Save a Qwen API key and the workspace id first.', probe };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await fetchImpl(`${settings.host}/api/v1/tasks/${QWEN_KEY_TEST_TASK_ID}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${settings.apiKey}`, accept: 'application/json' },
        signal: controller.signal,
        redirect: 'manual',
      });
      if (REDIRECT_STATUSES.has(response.status) || response.type === 'opaqueredirect') {
        await response.body?.cancel?.().catch(() => {});
        return { ok: false, verdict: 'redirect', status: response.status || null, code: null, error: 'Model Studio answered with a redirect; the relay does not follow it with the key. Check the workspace id and region.', probe };
      }
      const body = await response.json().catch(() => null);
      const code = remoteCode(body, settings.apiKey);
      if (code === 'InvalidApiKey') {
        return { ok: false, verdict: 'invalid-key', status: response.status, code, error: 'Model Studio refused the key (InvalidApiKey).', probe };
      }
      if (response.status >= 500) {
        return { ok: false, verdict: 'unclear', status: response.status, code, error: `Model Studio answered HTTP ${response.status}; the key could not be checked. Try again later.`, probe };
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return { ok: false, verdict: 'unclear', status: response.status, code: null, error: `Model Studio answered HTTP ${response.status} without a JSON body; the key could not be checked. Check the workspace id and region.`, probe };
      }
      return { ok: true, verdict: 'accepted', status: response.status, code, error: null, probe };
    } catch (error) {
      const message = controller.signal.aborted
        ? 'Model Studio did not answer in time.'
        : `Model Studio could not be reached: ${redactKey(error?.message || error, settings.apiKey).slice(0, 200)}. Check the workspace id and region.`;
      return { ok: false, verdict: 'unreachable', status: null, code: null, error: message, probe };
    } finally {
      clearTimeout(timer);
    }
  }

  return { getSettings, describe, check, update, resolveImageSettings, testKey };
}

/**
 * The relay's one Qwen settings service on its app settings table. A saved
 * key is noted with the worker-post redaction at once.
 *
 * @param {object} deps
 * @param {(key: string) => string} deps.readAppSettingValue
 * @param {object} deps.stmts the relay's prepared statements
 * @param {object} [deps.workerPostRedaction]
 * @param {typeof fetch} [deps.fetchImpl]
 */
export function createQwenProviderSettings({ readAppSettingValue, stmts, workerPostRedaction = null, fetchImpl } = {}) {
  return createQwenSettingsService({
    readSetting: readAppSettingValue,
    writeSetting: (key, value) => {
      stmts.upsertAppSetting.run(key, String(value), new Date().toISOString());
      workerPostRedaction?.noteSavedSetting?.(key, value);
    },
    deleteSetting: (key) => stmts.deleteAppSetting.run(key),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}
