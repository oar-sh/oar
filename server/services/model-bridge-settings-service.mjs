// Settings of the bridge providers ('openai-api', 'gemini'): the key, the
// switch, the stored model list and the vendor endpoint, in the settings
// table under each provider's keys (shared/model-bridge-providers.mjs). The
// OpenAI key is the one Settings → OpenAI already keeps. The key is never
// sent to the browser: describe() has it only as `configured`.
//
// The groundwork the settings tabs, model discovery and the pickers of each
// provider build on.

import {
  MODEL_BRIDGE_PROVIDER_TYPES,
  modelBridgeProvider,
  normalizeModelBridgeBaseUrl,
} from '../../shared/model-bridge-providers.mjs';
import { DEFAULT_BRIDGE_LEVERS, resolveBridgeLevers } from '../model-bridge/bridge-levers.mjs';

const API_KEY_PATTERN = /^[\x21-\x7e]{8,512}$/;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MAX_MONTHLY_CAP_USD = 1_000_000;

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function toText(value) {
  return String(value ?? '').trim();
}

function uniqueModels(values) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const model = toText(value);
    if (!MODEL_ID_PATTERN.test(model) || seen.has(model.toLowerCase())) continue;
    seen.add(model.toLowerCase());
    out.push(model);
  }
  return out;
}

/**
 * Reads `{ apiKey?, enabled?, baseUrl?, levers?, enabledModels?, monthlyCapUsd?, remove? }` from a request
 * body. The key is never echoed in an error. `levers` is a partial map of
 * the cost levers (bridge-levers.mjs); `null` puts them back to the defaults.
 */
export function parseModelBridgeSettingsUpdate(kind, body = {}) {
  const provider = modelBridgeProvider(kind);
  if (!provider) return { ok: false, error: 'Unknown provider' };
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (payload.remove === true) return { ok: true, remove: true, enabled: false };
  const update = { remove: false };
  if (hasOwn(payload, 'apiKey')) {
    if (typeof payload.apiKey !== 'string') return { ok: false, error: 'apiKey must be a string' };
    const apiKey = payload.apiKey.trim();
    if (apiKey && !API_KEY_PATTERN.test(apiKey)) return { ok: false, error: `The ${provider.label.replace(/ API$/, '')} API key has an invalid format` };
    if (apiKey) update.apiKey = apiKey;
  }
  if (hasOwn(payload, 'enabled')) {
    if (typeof payload.enabled !== 'boolean') return { ok: false, error: 'enabled must be true or false' };
    update.enabled = payload.enabled;
  }
  if (hasOwn(payload, 'baseUrl')) {
    const normalized = normalizeModelBridgeBaseUrl(payload.baseUrl === null ? '' : payload.baseUrl);
    if (!normalized.ok) return { ok: false, error: normalized.error };
    update.baseUrl = normalized.baseUrl;
  }
  if (hasOwn(payload, 'levers')) {
    if (payload.levers === null) update.levers = null;
    else {
      if (!payload.levers || typeof payload.levers !== 'object' || Array.isArray(payload.levers)) return { ok: false, error: 'levers must be an object' };
      const { errors } = resolveBridgeLevers(payload.levers);
      if (errors.length) return { ok: false, error: `Unknown or invalid levers: ${errors.join(', ')}` };
      update.levers = payload.levers;
    }
  }
  // Select Models: the ids it has on ([] = every offered model).
  if (hasOwn(payload, 'enabledModels')) {
    if (!Array.isArray(payload.enabledModels) || payload.enabledModels.some((id) => typeof id !== 'string')) return { ok: false, error: 'enabledModels must be a list of model ids' };
    update.enabledModels = uniqueModels(payload.enabledModels);
  }
  // The monthly spend cap in USD: null, '' or 0 clears it.
  if (hasOwn(payload, 'monthlyCapUsd') && provider.settings.monthlyCapUsd) {
    const raw = payload.monthlyCapUsd;
    const value = raw === null || raw === '' ? 0 : typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : Number.NaN;
    if (!Number.isFinite(value) || value < 0 || value > MAX_MONTHLY_CAP_USD) return { ok: false, error: `monthlyCapUsd must be a number from 0 to ${MAX_MONTHLY_CAP_USD}` };
    update.monthlyCapUsd = Math.round(value * 100) / 100;
  }
  if (Object.keys(update).length === 1) return { ok: false, error: `No ${provider.label} settings update provided` };
  if (update.apiKey && !hasOwn(update, 'enabled')) update.enabled = true;
  return { ok: true, ...update };
}

export function createModelBridgeSettingsService({
  readSetting = () => '',
  writeSetting = null,
  deleteSetting = null,
  now = () => new Date(),
} = {}) {
  function keysOf(kind) {
    const provider = modelBridgeProvider(kind);
    if (!provider) throw new Error(`model-bridge: not a bridge provider: ${kind}`);
    return provider;
  }

  function readModels(settingKey) {
    try {
      return uniqueModels(JSON.parse(readSetting(settingKey) || '[]'));
    } catch {
      return [];
    }
  }

  /** Everything stored, the key included: for the relay, never the browser. */
  function getSettings(kind) {
    const provider = keysOf(kind);
    const apiKey = toText(readSetting(provider.settings.apiKey));
    const enabledSetting = toText(readSetting(provider.settings.enabled));
    const baseUrl = normalizeModelBridgeBaseUrl(readSetting(provider.settings.baseUrl), provider.defaultBaseUrl);
    return {
      providerType: provider.id,
      configured: !!apiKey,
      // Off until switched on: a key saved for another provider (the OpenAI
      // key of the Copilot-key provider) does not turn this one on.
      enabled: !!apiKey && enabledSetting === 'true',
      apiKey,
      models: readModels(provider.settings.models),
      enabledModels: provider.settings.enabledModels ? readModels(provider.settings.enabledModels) : [],
      ...(provider.settings.codexEnabledModels ? { codexEnabledModels: readModels(provider.settings.codexEnabledModels) } : {}),
      ...(provider.settings.codexEnabled ? { codexEnabled: !!apiKey && readCodexSwitch(provider, enabledSetting) } : {}),
      baseUrl: baseUrl.ok ? baseUrl.baseUrl : provider.defaultBaseUrl,
      levers: readLevers(provider),
      ...(provider.settings.monthlyCapUsd ? capFields(readCap(provider)) : {}),
    };
  }

  // OpenAI API chats' switch: its own row once written, else the bridge's (read, never migrated).
  function readCodexSwitch(provider, enabledSetting) {
    const own = toText(readSetting(provider.settings.codexEnabled));
    return (own === 'true' || own === 'false' ? own : enabledSetting) === 'true';
  }

  // NaN is null in JSON: the page hears of a broken cap from monthlyCapBroken.
  function capFields(cap) {
    return Number.isNaN(cap) ? { monthlyCapUsd: cap, monthlyCapBroken: true } : { monthlyCapUsd: cap };
  }

  // null: no cap; NaN: a stored value that does not read as one (the cap check fails closed on it).
  function readCap(provider) {
    const text = toText(readSetting(provider.settings.monthlyCapUsd));
    if (!text) return null;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) return Number.NaN;
    return value > 0 ? value : null;
  }

  // The stored levers over the defaults; a broken row reads as the defaults.
  function readLevers(provider) {
    if (!provider.settings.levers) return { ...DEFAULT_BRIDGE_LEVERS };
    return { ...resolveBridgeLevers(String(readSetting(provider.settings.levers) || '')).levers };
  }

  /**
   * What the settings tab gets: the key only as `configured`, as Claude API
   * does; no part of it is read back.
   */
  function describe(kind) {
    const { apiKey: _apiKey, ...rest } = getSettings(kind);
    return { ...rest, label: keysOf(kind).label, defaultBaseUrl: keysOf(kind).defaultBaseUrl };
  }

  /** Stores the model ids a discovery found (an empty list clears them). */
  function setModels(kind, ids = []) {
    const provider = keysOf(kind);
    if (typeof writeSetting !== 'function' || typeof deleteSetting !== 'function') return [];
    const models = uniqueModels(ids);
    if (models.length) writeSetting(provider.settings.models, JSON.stringify(models), now().toISOString());
    else deleteSetting(provider.settings.models);
    return models;
  }

  function describeAll() {
    return Object.fromEntries(MODEL_BRIDGE_PROVIDER_TYPES.map((kind) => [kind, describe(kind)]));
  }

  /**
   * Applies a parsed update. `keyChanged`: the caller stops the provider's
   * live workers (they hold the old key). Removing the key switches the
   * provider off; the OpenAI key stays when it is shared, and only the
   * switch goes.
   */
  function update(kind, parsed = {}, { keyShared = false } = {}) {
    const provider = keysOf(kind);
    if (typeof writeSetting !== 'function' || typeof deleteSetting !== 'function') {
      return { ok: false, error: `${provider.label} settings are unavailable` };
    }
    const previous = getSettings(kind);
    const stamp = now().toISOString();
    if (parsed.remove === true) {
      if (!keyShared) deleteSetting(provider.settings.apiKey);
      deleteSetting(provider.settings.models);
      writeSetting(provider.settings.enabled, 'false', stamp);
      if (provider.settings.codexEnabled) writeSetting(provider.settings.codexEnabled, 'false', stamp);
      return { ok: true, removed: true, keyChanged: previous.configured && !keyShared, settings: describe(kind) };
    }
    const apiKey = toText(parsed.apiKey);
    const keyChanged = !!apiKey && apiKey !== previous.apiKey;
    const nextEnabled = typeof parsed.enabled === 'boolean' ? parsed.enabled : previous.enabled;
    if (nextEnabled && !(apiKey || previous.apiKey)) return { ok: false, error: `${provider.label.replace(/ API$/, '')} API key is not configured` };
    const baseUrlChanged = hasOwn(parsed, 'baseUrl') && parsed.baseUrl !== previous.baseUrl;
    if (keyChanged) writeSetting(provider.settings.apiKey, apiKey, stamp);
    // Another key or endpoint may serve other models: the old list goes.
    if (keyChanged || baseUrlChanged) deleteSetting(provider.settings.models);
    if (hasOwn(parsed, 'baseUrl')) {
      if (parsed.baseUrl && parsed.baseUrl !== provider.defaultBaseUrl) writeSetting(provider.settings.baseUrl, parsed.baseUrl, stamp);
      else deleteSetting(provider.settings.baseUrl);
    }
    if (hasOwn(parsed, 'enabled') || keyChanged) writeSetting(provider.settings.enabled, nextEnabled ? 'true' : 'false', stamp);
    if (hasOwn(parsed, 'enabledModels') && provider.settings.enabledModels) {
      if (parsed.enabledModels.length) writeSetting(provider.settings.enabledModels, JSON.stringify(parsed.enabledModels), stamp);
      else deleteSetting(provider.settings.enabledModels);
    }
    if (hasOwn(parsed, 'levers') && provider.settings.levers) {
      if (parsed.levers === null) deleteSetting(provider.settings.levers);
      else writeSetting(provider.settings.levers, JSON.stringify(resolveBridgeLevers({ ...previous.levers, ...parsed.levers }).levers), stamp);
    }
    // Removing the key leaves the cap (above): it is the person's limit, not the key's.
    if (hasOwn(parsed, 'monthlyCapUsd') && provider.settings.monthlyCapUsd) {
      if (parsed.monthlyCapUsd > 0) writeSetting(provider.settings.monthlyCapUsd, String(parsed.monthlyCapUsd), stamp);
      else deleteSetting(provider.settings.monthlyCapUsd);
    }
    return { ok: true, removed: false, keyChanged: keyChanged && previous.configured, settings: describe(kind) };
  }

  /** Codex's Select Models list, kept beside the openai-api catalog it runs ([] = all). */
  function setCodexEnabledModels(ids = []) {
    const provider = keysOf('openai-api');
    if (typeof writeSetting !== 'function' || typeof deleteSetting !== 'function') return null;
    const models = uniqueModels(ids);
    if (models.length) writeSetting(provider.settings.codexEnabledModels, JSON.stringify(models), now().toISOString());
    else deleteSetting(provider.settings.codexEnabledModels);
    return models;
  }

  return { getSettings, describe, describeAll, update, setModels, setCodexEnabledModels };
}
