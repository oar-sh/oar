// The providers OAR runs on Claude Code through its local Messages bridge
// (server/model-bridge/): native OpenAI ('openai-api', over its Responses API)
// and Gemini. Each is a provider id, a worker kind of the same name, and its
// settings keys. The Copilot-key provider 'openai' is another one and stays
// as it is.
//
// Their adapters, model lists and prices come with each provider; what is
// here is what the relay, the launch and the UI share about them.

export const OPENAI_API_PROVIDER_TYPE = 'openai-api';
export const GEMINI_PROVIDER_TYPE = 'gemini';

export const MODEL_BRIDGE_PROVIDER_TYPES = Object.freeze([OPENAI_API_PROVIDER_TYPE, GEMINI_PROVIDER_TYPE]);

export const MODEL_BRIDGE_PROVIDERS = Object.freeze({
  [OPENAI_API_PROVIDER_TYPE]: Object.freeze({
    id: OPENAI_API_PROVIDER_TYPE,
    label: 'OpenAI API',
    // describeFailure's codes: openai-api-key, openai-quota, …
    codePrefix: 'openai',
    settingsPath: 'Settings → Providers → OpenAI API',
    billingUrl: 'https://platform.openai.com/settings/organization/billing',
    settings: Object.freeze({
      // The key the Copilot-key provider uses too: one OpenAI key per relay.
      apiKey: 'openai_api_key',
      enabled: 'openai_api_enabled',
      models: 'openai_api_models',
      // The models Select Models has on (JSON list; none stored: all offered).
      enabledModels: 'openai_api_enabled_models',
      // Codex runs this catalog on the same key: its own Select Models list.
      codexEnabledModels: 'openai_codex_enabled_models',
      // OpenAI API chats' own switch (Codex engine on the key). Absent: it reads
      // as the bridge's switch, so nothing that ran before it existed stops.
      codexEnabled: 'openai_codex_enabled',
      baseUrl: 'openai_base_url',
      // The cost levers, JSON (server/model-bridge/bridge-levers.mjs).
      levers: 'openai_api_levers',
      // USD a month over every path the key runs (alsoRuns included); none or 0: no cap.
      monthlyCapUsd: 'openai_api_monthly_cap_usd',
    }),
    defaultBaseUrl: 'https://api.openai.com/v1',
    // How the key's models are listed: GET <base>/models, bearer key.
    modelListApi: 'openai',
    // The other worker kinds the provider's key and switch run: the Codex
    // worker ("OpenAI API" in the picker) bills the same key.
    alsoRuns: Object.freeze(['openai-codex']),
    // How Check Usage's one card names each path's share of the spend: by engine.
    pathLabels: Object.freeze({ 'openai-api': 'OpenAI API · Claude Code engine (beta)', 'openai-codex': 'OpenAI API · Codex engine' }),
  }),
  [GEMINI_PROVIDER_TYPE]: Object.freeze({
    id: GEMINI_PROVIDER_TYPE,
    label: 'Gemini',
    codePrefix: 'gemini',
    settingsPath: 'Settings → Providers → Gemini → API key',
    billingUrl: 'https://aistudio.google.com/usage',
    settings: Object.freeze({
      apiKey: 'gemini_api_key',
      enabled: 'gemini_enabled',
      models: 'gemini_models',
      enabledModels: 'gemini_enabled_models',
      baseUrl: 'gemini_base_url',
      levers: 'gemini_levers',
    }),
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    // GET <base>/v1beta/models, the key in x-goog-api-key, paged.
    modelListApi: 'google',
  }),
});

/** Whether a provider id (or worker kind) is one of the bridge's. */
export function isModelBridgeProviderType(value) {
  return MODEL_BRIDGE_PROVIDER_TYPES.includes(String(value ?? '').trim().toLowerCase());
}

/** The worker kinds a bridge provider's key and switch run: its own, and its alsoRuns. */
export function modelBridgeKeyWorkerKinds(value) {
  const provider = modelBridgeProvider(value);
  return provider ? [provider.id, ...(provider.alsoRuns || [])] : [];
}

/** The bridge provider whose key runs a worker kind (its own or an alsoRuns one), or null. */
export function modelBridgeKeyOwner(workerKind) {
  const id = String(workerKind ?? '').trim().toLowerCase();
  return MODEL_BRIDGE_PROVIDER_TYPES.find((kind) => modelBridgeKeyWorkerKinds(kind).includes(id)) || null;
}

// GET, a worker's agent token: the monthly spend cap of the key a worker kind
// runs on (`?kind=<worker kind>`), as { kind, capUsd, spentUsd, month,
// reached }; capUsd null when no cap is set. The worker adds what it has
// not booked yet and refuses the call at or over the cap.
export const MODEL_BRIDGE_SPEND_CAP_PATH = '/api/turn-token-usage/spend-cap';

/** The provider's descriptor, or null. */
export function modelBridgeProvider(value) {
  const id = String(value ?? '').trim().toLowerCase();
  return MODEL_BRIDGE_PROVIDERS[id] || null;
}

/**
 * The vendor endpoint a setting names: https, or http on a loopback host
 * (tests, a local proxy of the user's); anything else is refused.
 */
export function normalizeModelBridgeBaseUrl(value, fallback = '') {
  const text = String(value ?? '').trim();
  if (!text) return { ok: true, baseUrl: fallback };
  let url;
  try { url = new URL(text); } catch { return { ok: false, error: 'Base URL is not a URL' }; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    return { ok: false, error: 'Base URL must be https (http only on this machine)' };
  }
  if (url.username || url.password) return { ok: false, error: 'Base URL must not carry credentials' };
  url.hash = '';
  url.search = '';
  return { ok: true, baseUrl: url.toString().replace(/\/+$/, '') };
}
