// The model bridge's adapter for native OpenAI ('openai-api'): Claude Code's
// Messages requests as OpenAI Responses calls (responses-request.mjs), the
// Responses stream back as Messages events (responses-stream.mjs), over the
// official SDK (openai-transport.mjs).
//
// - Reasoning: the effort the CLI asks for within what the model takes,
//   summaries on, encrypted reasoning carried across turns in the thinking
//   signature (store false: OpenAI keeps nothing).
// - A key whose organisation may not have reasoning summaries (a 400 that
//   says so) gets the request again without them, and none from then on.
// - Errors: OpenAI's status and code in Anthropic's shapes, so the CLI
//   retries what it retries and compacts on a too-long prompt; the worker's
//   describeFailure gives the openai-* codes.
// - count_tokens is not offered (404): Claude Code estimates instead.

import { OPENAI_API_PROVIDER_TYPE } from '../../../shared/model-bridge-providers.mjs';
import {
  OPENAI_API_DEFAULT_MODEL,
  OPENAI_API_HELPER_MODEL,
  isOpenAIApiChatModelId,
  openAIApiModel,
  openAIApiReasoningEffort,
} from '../../../shared/openai-api-models.mjs';
import { BridgeUpstreamError } from '../anthropic-errors.mjs';
import { registerBridgeAdapterFactory } from '../bridge-adapter.mjs';
import { buildResponsesRequest } from './responses-request.mjs';
import { mapResponsesStream, responsesFailure } from './responses-stream.mjs';
import { createOpenAISdkTransport } from './openai-transport.mjs';

// GPT-6's input limit (its window less the output reserve).
export const OPENAI_API_MAX_INPUT_TOKENS = 922_000;
const SUMMARY_REFUSAL = /reasoning summar|summary.*(verif|not (allowed|supported|available))|organization (must be|is not) verified/i;

function retryAfterSeconds(headers) {
  const value = typeof headers?.get === 'function' ? headers.get('retry-after') : headers?.['retry-after'];
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/** The bridge error for what the SDK (or the stream) threw; null to leave it to the bridge. */
export function mapOpenAIError(error) {
  if (error instanceof BridgeUpstreamError) return error;
  const name = String(error?.name || error?.constructor?.name || '');
  if (name === 'APIUserAbortError') return new BridgeUpstreamError({ status: 499, type: 'api_error', message: 'Request aborted.' });
  if (name === 'APIConnectionTimeoutError') return new BridgeUpstreamError({ status: 504, type: 'timeout_error', message: 'OpenAI did not answer in time.' });
  if (name === 'APIConnectionError') return new BridgeUpstreamError({ status: 502, type: 'api_error', message: 'The relay could not reach OpenAI.' });
  const status = Number(error?.status);
  if (!Number.isInteger(status) || status < 400) return null;
  const body = error?.error && typeof error.error === 'object' ? error.error : {};
  const code = String(body.code || error?.code || '');
  const message = String(body.message || error?.message || `OpenAI answered ${status}.`);
  const mapped = responsesFailure({ code, message, type: body.type }, { status });
  if (status === 429) {
    mapped.retryAfter = retryAfterSeconds(error?.headers);
    if (mapped.reason !== 'quota' && !/rate_limit/.test(mapped.message)) mapped.message = `rate_limit: ${mapped.message}`;
  }
  if (status >= 500 && mapped.status === status) return new BridgeUpstreamError({ status: status === 503 ? 529 : status, type: status === 503 ? 'overloaded_error' : 'api_error', message });
  return mapped;
}

export const OPENAI_API_CATALOG = Object.freeze({
  defaultModel: OPENAI_API_DEFAULT_MODEL,
  helperModel: OPENAI_API_HELPER_MODEL,
  isModel: isOpenAIApiChatModelId,
  contextWindow: (id) => openAIApiModel(id)?.contextWindow ?? null,
  acceptsImages: (id) => openAIApiModel(id)?.images === true,
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  maxContextTokens: OPENAI_API_MAX_INPUT_TOKENS,
});

/**
 * @param {object} options
 * @param {string} [options.apiKey]
 * @param {string} [options.baseUrl]
 * @param {string} [options.defaultModel]
 * @param {{stream(body, {signal}): AsyncIterable}} [options.transport] (tests)
 */
export function createOpenAIResponsesAdapter({ apiKey = '', baseUrl = '', defaultModel = '', transport = null } = {}) {
  const upstream = transport || createOpenAISdkTransport({ apiKey, baseUrl: baseUrl || 'https://api.openai.com/v1' });
  let summaries = true;

  async function* streamMessage(request, ctx = {}) {
    const model = String(request?.model || ctx.model || defaultModel || OPENAI_API_DEFAULT_MODEL);
    for (let attempt = 0; ; attempt += 1) {
      const { body, toolNames } = buildResponsesRequest({ ...request, model }, ctx, {
        reasoningEffort: openAIApiReasoningEffort,
        summaries,
      });
      let started = false;
      try {
        for await (const event of mapResponsesStream(upstream.stream(body, { signal: ctx.signal }), { model, toolNames })) {
          started = true;
          yield event;
        }
        return;
      } catch (error) {
        const mapped = mapOpenAIError(error) || error;
        if (!started && attempt === 0 && summaries && Number(mapped?.status) === 400 && SUMMARY_REFUSAL.test(String(mapped?.message || ''))) {
          summaries = false;
          continue;
        }
        throw mapped;
      }
    }
  }

  return {
    id: OPENAI_API_PROVIDER_TYPE,
    label: 'OpenAI',
    streamMessage,
    mapError: mapOpenAIError,
    catalog: { ...OPENAI_API_CATALOG, defaultModel: defaultModel || OPENAI_API_DEFAULT_MODEL },
    summariesOn: () => summaries,
  };
}

registerBridgeAdapterFactory(OPENAI_API_PROVIDER_TYPE, (options) => createOpenAIResponsesAdapter(options));
