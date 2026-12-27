// The bridge's transport to the Gemini API: the official @google/genai SDK,
// installed on demand (server/agent-sdks/gemini, loadAgentSdk('gemini')),
// never from the root package.
//
// The client is built with everything named, so nothing of the process's
// environment picks the endpoint, the account or the API: the key and the
// base URL from the relay's settings, vertexai false, apiVersion v1beta, no
// retry options (Claude Code retries a failed request itself, so a retry
// here would bill twice). An empty key is refused before the SDK is loaded
// or built: the SDK would fall back to GOOGLE_API_KEY / GEMINI_API_KEY and
// then to application default credentials. The worker deletes every
// GOOGLE_* and GEMINI_* variable before the SDK loads as well
// (bridge-session-worker.mjs). Only models.generateContentStream is called.
//
// Every call takes the bridge's abort signal, a total timeout and an idle
// deadline: a stream that sends nothing for `idleTimeoutMs` is cut with a
// 504 the CLI retries.
//
// transport = { stream({ model, contents, config }, { signal }) →
// AsyncIterable<chunk> }; the tests hand the adapter a fake one.

import { loadAgentSdk } from '../../agent-sdk-loader.mjs';
import { BridgeUpstreamError } from '../anthropic-errors.mjs';

export const GEMINI_API_VERSION = 'v1beta';
export const GEMINI_REQUEST_TIMEOUT_MS = 60 * 60 * 1000;
export const GEMINI_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const UNDICI_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');

// The SDK's own no-timeout dispatcher, which it leaves out once a fetch is
// passed: the transport's idle and total deadlines bound the call instead.
function noTimeoutDispatcher() {
  return {
    dispatch(opts, handler) {
      let global = globalThis[UNDICI_GLOBAL_DISPATCHER];
      if (!global && typeof Headers !== 'undefined') {
        new Headers();
        global = globalThis[UNDICI_GLOBAL_DISPATCHER];
      }
      if (typeof global?.dispatch !== 'function') throw new Error('Undici globalDispatcher is not available.');
      return global.dispatch({ ...opts, headersTimeout: 0, bodyTimeout: 0 }, handler);
    },
  };
}

/**
 * The SDK's fetch: never follows a redirect. fetch keeps x-goog-api-key on a
 * redirect to another origin (it drops only Authorization), so a redirect is
 * refused with a clear error and the key goes to the saved endpoint only.
 */
export function geminiNoRedirectFetch(fetchImpl = (...args) => globalThis.fetch(...args)) {
  return async (url, init = {}) => {
    const dispatcher = init.dispatcher ?? (typeof Headers !== 'undefined' ? noTimeoutDispatcher() : undefined);
    const response = await fetchImpl(url, { ...init, ...(dispatcher ? { dispatcher } : {}), redirect: 'manual' });
    if (REDIRECT_STATUSES.has(response.status) || response.type === 'opaqueredirect') {
      await response.body?.cancel?.().catch(() => {});
      throw new BridgeUpstreamError({
        status: 400,
        type: 'invalid_request_error',
        reason: 'redirect',
        message: `The Gemini endpoint answered with a redirect (HTTP ${response.status || 'redirect'}); the relay does not follow it with the API key. Check the base URL in Settings → Gemini.`,
      });
    }
    return response;
  };
}

/** The SDK client's options: every source of configuration named. */
export function geminiClientOptions({ apiKey, baseUrl, requestTimeoutMs = GEMINI_REQUEST_TIMEOUT_MS, fetchImpl }) {
  const key = String(apiKey ?? '').trim();
  const base = String(baseUrl ?? '').trim();
  if (!key) throw new Error('gemini-api-key-not-configured');
  if (!base) throw new Error('gemini-base-url-not-configured');
  return {
    apiKey: key,
    vertexai: false,
    apiVersion: GEMINI_API_VERSION,
    httpOptions: { baseUrl: base, apiVersion: GEMINI_API_VERSION, timeout: requestTimeoutMs, fetch: geminiNoRedirectFetch(fetchImpl) },
  };
}

function sdkClass(mod) {
  const value = mod?.GoogleGenAI || mod?.default?.GoogleGenAI;
  if (typeof value !== 'function') throw new Error('@google/genai SDK: no GoogleGenAI class in the installed copy');
  return value;
}

/**
 * @param {object} options
 * @param {string} options.apiKey
 * @param {string} options.baseUrl e.g. https://generativelanguage.googleapis.com
 * @param {() => Promise<object>} [options.loadSdk]
 */
export function createGeminiSdkTransport({
  apiKey,
  baseUrl,
  loadSdk = () => loadAgentSdk('gemini'),
  requestTimeoutMs = GEMINI_REQUEST_TIMEOUT_MS,
  idleTimeoutMs = GEMINI_IDLE_TIMEOUT_MS,
} = {}) {
  const options = geminiClientOptions({ apiKey, baseUrl, requestTimeoutMs });
  let client = null;
  async function getClient() {
    if (!client) {
      const GoogleGenAI = sdkClass(await loadSdk());
      client = new GoogleGenAI(options);
    }
    return client;
  }

  return {
    async *stream(body, { signal } = {}) {
      const controller = new AbortController();
      let idle = false;
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      let timer = null;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { idle = true; controller.abort(); }, idleTimeoutMs);
        timer.unref?.();
      };
      const quiet = () => new BridgeUpstreamError({ status: 504, type: 'timeout_error', message: `Gemini sent nothing for ${Math.round(idleTimeoutMs / 1000)} s.` });
      try {
        arm();
        const sdk = await getClient();
        const stream = await sdk.models.generateContentStream({
          model: body.model,
          contents: body.contents,
          config: { ...(body.config || {}), abortSignal: controller.signal },
        });
        for await (const chunk of stream) {
          arm();
          yield chunk;
        }
        if (idle) throw quiet();
      } catch (error) {
        if (idle) throw quiet();
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
    },
  };
}
