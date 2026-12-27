// The model bridge's adapter for the Gemini API ('gemini'): Claude Code's
// Messages requests as Gemini generateContent calls (gemini-request.mjs), the
// stream back as Messages events (gemini-stream.mjs), over the official SDK
// (gemini-transport.mjs).
//
// - Thinking: the model's thinkingLevel for the effort the CLI asks for,
//   thought summaries on, thought signatures carried across turns in the
//   thinking signature and put back on the exact part they came with.
// - Errors: Gemini's status and reason in Anthropic's shapes, so the CLI
//   retries what it retries and compacts on a too-long prompt; the worker's
//   describeFailure gives the gemini-* codes.
// - count_tokens is not offered (404): Claude Code estimates instead.
//
// Text in, text out: an audio (speech) output would be another adapter
// method beside streamMessage, on the same transport and key.

import { GEMINI_PROVIDER_TYPE } from '../../../shared/model-bridge-providers.mjs';
import {
  GEMINI_API_DEFAULT_MODEL,
  GEMINI_API_HELPER_MODEL,
  geminiApiModel,
  geminiApiThinkingLevel,
  isGeminiApiChatModelId,
} from '../../../shared/gemini-api-models.mjs';
import { BridgeUpstreamError } from '../anthropic-errors.mjs';
import { registerBridgeAdapterFactory } from '../bridge-adapter.mjs';
import { buildGeminiRequest } from './gemini-request.mjs';
import { geminiFailure, mapGeminiStream } from './gemini-stream.mjs';
import { createGeminiSdkTransport } from './gemini-transport.mjs';

// The input limit of a 1,048,576-token window, less the output reserve.
export const GEMINI_API_MAX_INPUT_TOKENS = 983_000;

function errorDetails(error) {
  // The SDK's ApiError carries the status and Google's error JSON as its message.
  let message = String(error?.message || '');
  let code = '';
  try {
    const parsed = JSON.parse(message.slice(message.indexOf('{')));
    const inner = parsed?.error || parsed;
    if (inner?.message) message = String(inner.message);
    if (inner?.status) code = String(inner.status);
  } catch {}
  return { message, code };
}

/** The bridge error for what the SDK (or the stream) threw; null to leave it to the bridge. */
export function mapGeminiError(error) {
  if (error instanceof BridgeUpstreamError) return error;
  if (error?.name === 'AbortError') return new BridgeUpstreamError({ status: 499, type: 'api_error', message: 'Request aborted.' });
  const status = Number(error?.status);
  if (!Number.isInteger(status) || status < 400) {
    if (error instanceof TypeError && /fetch failed/i.test(String(error.message))) {
      return new BridgeUpstreamError({ status: 502, type: 'api_error', message: 'The relay could not reach Gemini.' });
    }
    return null;
  }
  const { message, code } = errorDetails(error);
  const mapped = geminiFailure({ status, message: message || `Gemini answered ${status}.`, code });
  if (status >= 500 && status !== 503 && status !== 504 && mapped.status === status) {
    return new BridgeUpstreamError({ status, type: 'api_error', message: mapped.message });
  }
  return mapped;
}

export const GEMINI_API_CATALOG = Object.freeze({
  defaultModel: GEMINI_API_DEFAULT_MODEL,
  helperModel: GEMINI_API_HELPER_MODEL,
  isModel: isGeminiApiChatModelId,
  contextWindow: (id) => geminiApiModel(id)?.contextWindow ?? null,
  acceptsImages: (id) => geminiApiModel(id)?.images === true,
  efforts: ['low', 'medium', 'high', 'xhigh'],
  maxContextTokens: GEMINI_API_MAX_INPUT_TOKENS,
});

/**
 * @param {object} options
 * @param {string} [options.apiKey]
 * @param {string} [options.baseUrl]
 * @param {string} [options.defaultModel]
 * @param {{stream(body, {signal}): AsyncIterable}} [options.transport] (tests)
 */
export function createGeminiAdapter({ apiKey = '', baseUrl = '', defaultModel = '', transport = null } = {}) {
  const upstream = transport || createGeminiSdkTransport({ apiKey, baseUrl: baseUrl || 'https://generativelanguage.googleapis.com' });

  async function* streamMessage(request, ctx = {}) {
    const model = String(request?.model || ctx.model || defaultModel || GEMINI_API_DEFAULT_MODEL).replace(/^models\//, '');
    const { body, toolNames } = buildGeminiRequest({ ...request, model }, ctx, {
      thinkingLevel: geminiApiThinkingLevel,
      maxOutputTokens: geminiApiModel(model)?.maxOutputTokens ?? null,
    });
    try {
      yield* mapGeminiStream(upstream.stream(body, { signal: ctx.signal }), { model, toolNames });
    } catch (error) {
      throw mapGeminiError(error) || error;
    }
  }

  return {
    id: GEMINI_PROVIDER_TYPE,
    label: 'Gemini',
    streamMessage,
    mapError: mapGeminiError,
    catalog: { ...GEMINI_API_CATALOG, defaultModel: defaultModel || GEMINI_API_DEFAULT_MODEL },
  };
}

registerBridgeAdapterFactory(GEMINI_PROVIDER_TYPE, (options) => createGeminiAdapter(options));
