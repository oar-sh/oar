// The bridge's transport to OpenAI's Responses API: the official `openai`
// SDK, installed on demand (server/agent-sdks/openai, loadAgentSdk('openai')),
// never from the root package.
//
// The client is built with everything named, so nothing of the process's
// environment picks the endpoint, the account or the logging:
// apiKey and baseURL from the relay's settings; organization, project,
// adminAPIKey and webhookSecret null; logLevel 'warn'; maxRetries 0 (Claude
// Code retries a failed request itself, so a retry here would bill twice);
// and the SDK's X-Stainless-* platform headers stripped. OPENAI_CUSTOM_HEADERS
// and OPENAI_LOG have no opt-out in the SDK: the worker deletes every OPENAI_*
// variable before the SDK loads (bridge-session-worker.mjs).
//
// Every call takes the bridge's abort signal, a total timeout and an idle
// deadline: a stream that sends nothing for `idleTimeoutMs` is cut with a
// 504 the CLI retries. The SDK's helpers/audio is never imported.
//
// transport = { stream(body, { signal }) → AsyncIterable<event> }; the tests
// hand the adapter a fake one.

import { loadAgentSdk } from '../../agent-sdk-loader.mjs';
import { BridgeUpstreamError } from '../anthropic-errors.mjs';

export const OPENAI_REQUEST_TIMEOUT_MS = 60 * 60 * 1000;
export const OPENAI_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

// The SDK's platform headers (OS, arch, runtime and versions); a null value
// in defaultHeaders removes a header the SDK would add.
export const OPENAI_STRIPPED_HEADERS = Object.freeze([
  'X-Stainless-Lang',
  'X-Stainless-Package-Version',
  'X-Stainless-OS',
  'X-Stainless-Arch',
  'X-Stainless-Runtime',
  'X-Stainless-Runtime-Version',
  'X-Stainless-Retry-Count',
  'X-Stainless-Timeout',
  'X-Stainless-Helper-Method',
  'X-Stainless-Async',
]);

/** The SDK client's options: every source of configuration named. */
export function openAIClientOptions({ apiKey, baseUrl, requestTimeoutMs = OPENAI_REQUEST_TIMEOUT_MS }) {
  if (!apiKey) throw new Error('openai-api-api-key-not-configured');
  if (!baseUrl) throw new Error('openai-api-base-url-not-configured');
  return {
    apiKey,
    baseURL: baseUrl,
    organization: null,
    project: null,
    adminAPIKey: null,
    webhookSecret: null,
    logLevel: 'warn',
    maxRetries: 0,
    timeout: requestTimeoutMs,
    defaultHeaders: Object.fromEntries(OPENAI_STRIPPED_HEADERS.map((name) => [name, null])),
  };
}

function sdkClass(mod) {
  const value = mod?.OpenAI || mod?.default;
  if (typeof value !== 'function') throw new Error('openai SDK: no OpenAI class in the installed copy');
  return value;
}

/**
 * @param {object} options
 * @param {string} options.apiKey
 * @param {string} options.baseUrl e.g. https://api.openai.com/v1
 * @param {() => Promise<object>} [options.loadSdk]
 */
export function createOpenAISdkTransport({
  apiKey,
  baseUrl,
  loadSdk = () => loadAgentSdk('openai'),
  requestTimeoutMs = OPENAI_REQUEST_TIMEOUT_MS,
  idleTimeoutMs = OPENAI_IDLE_TIMEOUT_MS,
} = {}) {
  const options = openAIClientOptions({ apiKey, baseUrl, requestTimeoutMs });
  let client = null;
  async function getClient() {
    if (!client) {
      const OpenAI = sdkClass(await loadSdk());
      client = new OpenAI(options);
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
      try {
        arm();
        const sdk = await getClient();
        const stream = await sdk.responses.create(body, { signal: controller.signal, timeout: requestTimeoutMs, maxRetries: 0 });
        for await (const event of stream) {
          arm();
          yield event;
        }
        // The SDK's stream ends quietly on an abort: a quiet vendor is a 504,
        // never a stream that looks finished.
        if (idle) throw new BridgeUpstreamError({ status: 504, type: 'timeout_error', message: `OpenAI sent nothing for ${Math.round(idleTimeoutMs / 1000)} s.` });
      } catch (error) {
        if (idle) throw new BridgeUpstreamError({ status: 504, type: 'timeout_error', message: `OpenAI sent nothing for ${Math.round(idleTimeoutMs / 1000)} s.` });
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
    },
  };
}
