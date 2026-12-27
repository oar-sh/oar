// The settings routes of the bridge providers (OpenAI API `openai-api`, the
// Gemini API `gemini`: every one with a catalog row), one set for all of them:
//
//   GET  /api/settings/<kind>       the settings: `configured` and a masked
//                                   hint for the key (never the key), the switch,
//                                   the models offered, the endpoint, the levers
//   POST /api/settings/<kind>       save { apiKey?, enabled?, baseUrl?, levers?,
//                                   monthlyCapUsd? (openai-api), remove?, discover? }
//   POST /api/settings/<kind>/test  try the saved key (or one in the body,
//                                   which is not saved) against the model list
//
// A key of another shape (another vendor's, OpenAI's admin keys) is refused
// before it is saved or sent. The OpenAI key is the one the Copilot-key
// OpenAI provider keeps too: saving it here stops both providers' workers,
// and removing it here only switches this provider off.

import { modelBridgeCatalog, modelBridgeKeyShape, modelBridgeOfferedModels, modelBridgePickerModels } from '../../shared/model-bridge-catalogs.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES, OPENAI_API_PROVIDER_TYPE, modelBridgeProvider } from '../../shared/model-bridge-providers.mjs';
import { DEFAULT_BRIDGE_LEVERS } from '../model-bridge/bridge-levers.mjs';
import { parseModelBridgeSettingsUpdate } from '../services/model-bridge-settings-service.mjs';

const DISCOVERY_TIMEOUT_MS = 15_000;

function redactKey(text, key) {
  const value = String(text || '');
  return key && key.length >= 6 ? value.split(key).join('[redacted]') : value;
}

const GOOGLE_MODEL_PAGES = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// The two ways a vendor lists a key's models: { url, headers, ids(body), next(body) }.
const MODEL_LIST_APIS = Object.freeze({
  openai: Object.freeze({
    url: (baseUrl) => `${baseUrl}/models`,
    headers: (apiKey) => ({ authorization: `Bearer ${apiKey}`, accept: 'application/json' }),
    ids: (body) => (Array.isArray(body?.data) ? body.data : []).map((entry) => String(entry?.id || '')),
    next: () => '',
  }),
  google: Object.freeze({
    url: (baseUrl, pageToken = '') => `${baseUrl}/v1beta/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
    headers: (apiKey) => ({ 'x-goog-api-key': apiKey, accept: 'application/json' }),
    // Only models that generate content; their names come as models/<id>.
    ids: (body) => (Array.isArray(body?.models) ? body.models : [])
      .filter((entry) => !Array.isArray(entry?.supportedGenerationMethods) || entry.supportedGenerationMethods.includes('generateContent'))
      .map((entry) => String(entry?.name || '').replace(/^models\//, '')),
    next: (body) => String(body?.nextPageToken || ''),
  }),
});

/**
 * The chat models the provider's model list gives for a key: { ok, status,
 * models, error }. Errors never carry the key.
 */
export async function discoverModelBridgeModels(kind, { apiKey, baseUrl, fetchImpl = fetch, timeoutMs = DISCOVERY_TIMEOUT_MS } = {}) {
  const catalog = modelBridgeCatalog(kind);
  if (!catalog) return { ok: false, status: null, models: [], error: 'No model catalog for this provider' };
  const api = MODEL_LIST_APIS[modelBridgeProvider(kind)?.modelListApi] || MODEL_LIST_APIS.openai;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const ids = [];
    let pageToken = '';
    let status = null;
    for (let page = 0; page < GOOGLE_MODEL_PAGES; page += 1) {
      // No redirect is followed: fetch keeps a custom key header (x-goog-api-key)
      // on a redirect to another origin, so the key goes to the saved base URL only.
      const response = await fetchImpl(api.url(baseUrl, pageToken), { headers: api.headers(apiKey), signal: controller.signal, redirect: 'manual' });
      status = response.status;
      if (REDIRECT_STATUSES.has(response.status) || response.type === 'opaqueredirect') {
        await response.body?.cancel?.().catch(() => {});
        return { ok: false, status: response.status || null, models: [], error: `The model list answered with a redirect (HTTP ${response.status || 'redirect'}); the relay does not follow it with the API key. Check the base URL.` };
      }
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const message = body?.error?.message || `HTTP ${response.status}`;
        return { ok: false, status: response.status, models: [], error: redactKey(message, apiKey).slice(0, 300) };
      }
      ids.push(...api.ids(body).filter((id) => catalog.isChatModel(id)));
      pageToken = api.next(body);
      if (!pageToken) break;
    }
    return { ok: true, status, models: [...new Set(ids)].sort(), error: null };
  } catch (error) {
    const message = controller.signal.aborted ? 'The provider did not answer in time' : String(error?.message || error);
    return { ok: false, status: null, models: [], error: redactKey(message, apiKey).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {object} app
 * @param {object} deps
 * @param {Function} deps.auth
 * @param {object} deps.io
 * @param {object} deps.settingsService model-bridge-settings-service.mjs (the routes' copy)
 * @param {(kind: string) => Promise<void>} deps.stopWorkers the key rotation's stop
 * @param {() => void} [deps.onModelsChanged]
 * @param {typeof fetch} [deps.fetchImpl]
 */
export function registerModelBridgeSettingsRoutes(app, { auth, io, settingsService, stopWorkers, onModelsChanged = () => {}, fetchImpl = fetch }) {
  const kinds = MODEL_BRIDGE_PROVIDER_TYPES.filter((kind) => modelBridgeCatalog(kind));

  function payload(kind) {
    const settings = settingsService.describe(kind);
    const catalog = modelBridgeCatalog(kind);
    return {
      ...settings,
      offeredModels: modelBridgeOfferedModels(kind, settings.models),
      // Of those, the ones Select Models has on (the pickers' list).
      pickerModels: modelBridgePickerModels(kind, settings.models, settings.enabledModels),
      modelTable: catalog.models,
      modelTableReadAt: catalog.readAt,
      defaultModel: catalog.defaultModel,
      helperModel: catalog.helperModel,
      defaultLevers: DEFAULT_BRIDGE_LEVERS,
    };
  }

  for (const kind of kinds) {
    const provider = modelBridgeProvider(kind);

    app.get(`/api/settings/${kind}`, auth, (_req, res) => {
      if (!settingsService) return res.status(501).json({ error: `${provider.label} settings are unavailable` });
      res.setHeader('Cache-Control', 'no-store');
      return res.json(payload(kind));
    });

    app.post(`/api/settings/${kind}`, auth, async (req, res) => {
      if (!settingsService) return res.status(501).json({ error: `${provider.label} settings are unavailable` });
      const parsed = parseModelBridgeSettingsUpdate(kind, req.body);
      if (!parsed.ok) return res.status(400).json({ error: parsed.error });
      if (parsed.apiKey) {
        const shape = modelBridgeKeyShape(kind, parsed.apiKey);
        if (shape !== 'ok') {
          return res.status(400).json({
            error: shape === 'foreign'
              ? `That is not an API key for ${provider.label} (it has another provider's shape, or is an admin key). It was not saved.`
              : `That does not look like an API key for ${provider.label}. It was not saved.`,
            code: `${kind}-key-shape`,
          });
        }
      }
      const shared = kind === OPENAI_API_PROVIDER_TYPE;
      const result = settingsService.update(kind, parsed, { keyShared: shared });
      if (!result?.ok) return res.status(400).json({ error: result?.error || `Failed to update ${provider.label} settings` });
      if (result.keyChanged) {
        await stopWorkers(kind);
        // The Copilot-key OpenAI provider holds the same key.
        if (shared) await stopWorkers('openai');
        // And the kinds this key also runs (openai-codex).
        for (const also of provider.alsoRuns || []) await stopWorkers(also);
      }
      let discovery = null;
      const current = settingsService.getSettings(kind);
      if (!parsed.remove && current.configured && (req.body?.discover === true || (parsed.apiKey && req.body?.discover !== false))) {
        discovery = await discoverModelBridgeModels(kind, { apiKey: current.apiKey, baseUrl: current.baseUrl, fetchImpl });
        if (discovery.ok) settingsService.setModels(kind, discovery.models);
      }
      const next = payload(kind);
      try { onModelsChanged(); } catch {}
      io?.emit?.('model_bridge_settings_updated', { provider: kind, settings: next });
      return res.json({
        ok: true,
        ...next,
        warning: discovery && !discovery.ok ? `${provider.label} model discovery failed: ${discovery.error}` : null,
      });
    });

    app.post(`/api/settings/${kind}/test`, auth, async (req, res) => {
      if (!settingsService) return res.status(501).json({ error: `${provider.label} settings are unavailable` });
      const given = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
      if (given && modelBridgeKeyShape(kind, given) !== 'ok') {
        return res.status(400).json({ ok: false, error: `That is not an API key for ${provider.label}; it was not sent.`, code: `${kind}-key-shape` });
      }
      const settings = settingsService.getSettings(kind);
      const apiKey = given || settings.apiKey;
      if (!apiKey) return res.status(400).json({ ok: false, error: `No ${provider.label.replace(/ API$/, '')} API key is saved.` });
      const result = await discoverModelBridgeModels(kind, { apiKey, baseUrl: settings.baseUrl, fetchImpl });
      return res.json({
        ok: result.ok,
        status: result.status,
        modelCount: result.models.length,
        error: result.ok ? null : result.error,
        tested: given ? 'given' : 'saved',
      });
    });
  }
  return { kinds };
}
