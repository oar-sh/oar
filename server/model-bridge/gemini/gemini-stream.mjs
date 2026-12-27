// Gemini generateContentStream chunks → the bridge's adapter events
// (bridge-adapter.mjs), which the stream assembler turns into Anthropic SSE.
//
// - A thought part streams as thinking. A part's thoughtSignature becomes a
//   signature event whose payload says which part it came on
//   (gemini-request.mjs puts it back there): before a functionCall (so the
//   tool call follows its signature, and the sidecar keeps it by the call's
//   id), after a text or thought part.
// - A functionCall part is one tool_use (its id, or a fresh one when Gemini
//   gave none; the name mapped back from its alias; args as they came).
// - Google Search grounding: a server_tool_use (web_search, the query) and
//   its web_search_tool_result (the sources) at the end, the blocks Claude
//   Code's WebSearch reads.
// - The last usageMetadata: fresh input apart from cached input, thoughts
//   counted as output and kept apart for the booking. finishReason gives the
//   stop reason; a blocked prompt is a refusal; a malformed call is a 500
//   the CLI retries; a stream with no finish reason is a 502.

import crypto from 'node:crypto';

import { BridgeUpstreamError } from '../anthropic-errors.mjs';
import { encodeGeminiSignature } from './gemini-request.mjs';

const REFUSAL_REASONS = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION']);
const RETRY_REASONS = new Set(['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'MALFORMED_RESPONSE', 'TOO_MANY_TOOL_CALLS', 'OTHER']);

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

/** Anthropic usage fields for a Gemini usageMetadata object. */
export function geminiAnthropicUsage(usage = {}) {
  const prompt = count(usage?.promptTokenCount) + count(usage?.toolUsePromptTokenCount);
  const cached = Math.min(prompt, count(usage?.cachedContentTokenCount));
  const thoughts = count(usage?.thoughtsTokenCount);
  return {
    input_tokens: prompt - cached,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: count(usage?.candidatesTokenCount) + thoughts,
    reasoning_tokens: thoughts,
  };
}

function toolUseId() {
  return `toolu_gem_${crypto.randomBytes(12).toString('hex')}`;
}

function groundingEvents(grounding) {
  const queries = Array.isArray(grounding?.webSearchQueries) ? grounding.webSearchQueries : [];
  const chunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : [];
  const content = chunks
    .map((chunk) => chunk?.web)
    .filter((web) => typeof web?.uri === 'string' && web.uri)
    .map((web) => ({ type: 'web_search_result', url: web.uri, title: String(web.title || web.uri), encrypted_content: '', page_age: null }));
  if (!queries.length && !content.length) return [];
  const id = `srvtoolu_gem_${crypto.randomBytes(8).toString('hex')}`;
  return [
    { type: 'server_tool_use', id, name: 'web_search', input: { query: String(queries[0] || '') } },
    { type: 'web_search_result', toolUseId: id, content },
  ];
}

/**
 * @param {AsyncIterable<object>} chunks the SDK's stream
 * @param {object} options
 * @param {string} options.model the request's model (for the signatures)
 * @param {Map<string, string>} [options.toolNames] alias → the CLI's name
 */
export async function* mapGeminiStream(chunks, { model = '', toolNames = new Map() } = {}) {
  let toolCalls = 0;
  let finish = '';
  let usage = null;
  let grounding = null;
  let blocked = '';
  const signature = (value, place) => ({ type: 'signature', signature: encodeGeminiSignature({ model, signature: value, place }) });
  for await (const chunk of chunks) {
    if (chunk?.usageMetadata) usage = chunk.usageMetadata;
    if (chunk?.promptFeedback?.blockReason) blocked = String(chunk.promptFeedback.blockReason);
    const candidate = Array.isArray(chunk?.candidates) ? chunk.candidates[0] : null;
    if (!candidate) continue;
    if (candidate.groundingMetadata) grounding = candidate.groundingMetadata;
    for (const part of Array.isArray(candidate.content?.parts) ? candidate.content.parts : []) {
      const signed = typeof part?.thoughtSignature === 'string' && part.thoughtSignature ? part.thoughtSignature : '';
      if (part?.functionCall) {
        if (signed) yield signature(signed, 'call');
        toolCalls += 1;
        const alias = String(part.functionCall.name || '');
        const args = part.functionCall.args && typeof part.functionCall.args === 'object' && !Array.isArray(part.functionCall.args) ? part.functionCall.args : {};
        yield { type: 'tool_use', id: String(part.functionCall.id || toolUseId()), name: toolNames.get(alias) ?? alias, input: args };
      } else if (part?.thought === true) {
        if (typeof part.text === 'string') yield { type: 'thinking', thinking: part.text };
        if (signed) yield signature(signed, 'thought');
      } else if (typeof part?.text === 'string') {
        if (part.text) yield { type: 'text', text: part.text };
        if (signed) yield signature(signed, 'text');
      } else if (signed) {
        yield signature(signed, 'text');
      }
    }
    if (candidate.finishReason) finish = String(candidate.finishReason);
  }
  if (blocked && !finish) {
    yield { type: 'text', text: `Gemini blocked the prompt (${blocked}).` };
    finish = 'SAFETY';
  }
  if (!finish) throw new BridgeUpstreamError({ status: 502, type: 'api_error', message: 'Gemini ended the stream before the response was complete.' });
  if (finish === 'MISSING_THOUGHT_SIGNATURE') {
    throw new BridgeUpstreamError({ status: 400, type: 'invalid_request_error', message: 'Gemini refused a function call without its thought signature.' });
  }
  if (RETRY_REASONS.has(finish) && !toolCalls) {
    throw new BridgeUpstreamError({ status: 500, type: 'api_error', message: `Gemini ended the response with ${finish}.` });
  }
  yield* groundingEvents(grounding);
  if (usage) yield { type: 'usage', ...geminiAnthropicUsage(usage) };
  let stop = toolCalls ? 'tool_use' : 'end_turn';
  if (finish === 'MAX_TOKENS') stop = 'max_tokens';
  else if (REFUSAL_REASONS.has(finish) && !toolCalls) stop = 'refusal';
  yield { type: 'stop', reason: stop };
}

/** The bridge error for a Gemini API error status and message. */
export function geminiFailure({ status = null, message = '', code = '' } = {}) {
  const known = Number(status);
  const text = String(message || 'Gemini failed the request.');
  const reason = String(code || '');
  if (/API key not valid|API_KEY_INVALID|api key expired/i.test(text)) return new BridgeUpstreamError({ status: 401, message: `invalid_api_key: ${text}` });
  if (/input token count.*exceeds|exceeds the maximum number of tokens|context (window|length)/i.test(text)) {
    // Claude Code compacts on this wording.
    return new BridgeUpstreamError({ status: 400, type: 'invalid_request_error', message: `prompt is too long: ${text}` });
  }
  if (known === 429 || reason === 'RESOURCE_EXHAUSTED') {
    const quota = /quota|billing|limit: 0/i.test(text);
    return new BridgeUpstreamError({ status: 429, message: quota ? `resource_exhausted: ${text}` : `rate_limit: ${text}`, reason: quota ? 'quota' : '' });
  }
  if (known === 403 || reason === 'PERMISSION_DENIED') return new BridgeUpstreamError({ status: 403, message: `permission_error: ${text}` });
  if (known === 503 || reason === 'UNAVAILABLE') return new BridgeUpstreamError({ status: 529, type: 'overloaded_error', message: text });
  if (known === 504 || reason === 'DEADLINE_EXCEEDED') return new BridgeUpstreamError({ status: 504, type: 'timeout_error', message: text });
  return new BridgeUpstreamError({ status: Number.isInteger(known) && known >= 400 ? known : 502, message: reason ? `${reason}: ${text}` : text });
}
