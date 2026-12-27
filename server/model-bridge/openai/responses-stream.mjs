// OpenAI Responses stream events → the bridge's adapter events
// (bridge-adapter.mjs), which the stream assembler turns into Anthropic SSE.
//
// - reasoning item: its summary text streams as thinking; when the item is
//   done, its id and encrypted_content become the thinking block's signature
//   payload (responses-request.mjs reads it back on the next request).
// - message item: output_text deltas stream as text; a refusal streams as
//   text too and ends the message with stop reason `refusal`.
// - function_call item: one tool_use when the item is done (call_id as the
//   tool_use id, the name mapped back from its alias, the arguments parsed).
//   Done items arrive in output order, so parallel calls never interleave.
// - web_search_call item: a server_tool_use (web_search, the query) and its
//   web_search_tool_result (the sources), the blocks Claude Code's WebSearch
//   reads.
// - response.completed / response.incomplete: usage (fresh input apart from
//   cached input; reasoning tokens kept for the booking) and the stop
//   reason. response.failed and error events throw.

import { BridgeUpstreamError } from '../anthropic-errors.mjs';
import { encodeReasoningPayload } from './responses-request.mjs';

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
}

function parseArguments(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    // The model wrote broken JSON: the tool sees it whole and says so.
    return { _raw_arguments: value };
  }
}

/** Anthropic usage fields for a Responses usage object. */
export function anthropicUsage(usage = {}) {
  const input = count(usage?.input_tokens);
  const cached = Math.min(input, count(usage?.input_tokens_details?.cached_tokens));
  return {
    input_tokens: input - cached,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
    output_tokens: count(usage?.output_tokens),
    reasoning_tokens: count(usage?.output_tokens_details?.reasoning_tokens),
  };
}

/** The bridge error for a Responses error object ({ code, message, type }). */
export function responsesFailure(error = {}, { status = null } = {}) {
  const code = String(error?.code || error?.type || '');
  const message = String(error?.message || 'OpenAI failed the response.');
  if (code === 'context_length_exceeded' || /context (window|length)|maximum context/i.test(message)) {
    // Claude Code compacts on this wording.
    return new BridgeUpstreamError({ status: 400, type: 'invalid_request_error', message: `prompt is too long: ${message}` });
  }
  if (code === 'insufficient_quota') return new BridgeUpstreamError({ status: 429, message: `insufficient_quota: ${message}`, reason: 'quota' });
  if (code === 'rate_limit_exceeded') return new BridgeUpstreamError({ status: 429, message: `rate_limit: ${message}` });
  if (code === 'server_error' || code === 'server_is_overloaded' || code === 'slow_down') {
    return new BridgeUpstreamError({ status: 529, type: 'overloaded_error', message });
  }
  if (code === 'invalid_api_key') return new BridgeUpstreamError({ status: 401, message: `invalid_api_key: ${message}` });
  const known = Number(status);
  return new BridgeUpstreamError({ status: Number.isInteger(known) && known >= 400 ? known : 502, message: code ? `${code}: ${message}` : message });
}

function webSearchEvents(item) {
  const id = `srvtoolu_${String(item?.id || 'ws').replace(/[^A-Za-z0-9_-]/g, '')}`;
  const action = item?.action || {};
  const query = String(action.query || (Array.isArray(action.queries) ? action.queries[0] : '') || '');
  const sources = Array.isArray(action.sources) ? action.sources : [];
  const content = sources
    .filter((source) => typeof source?.url === 'string' && source.url)
    .map((source) => ({ type: 'web_search_result', url: source.url, title: String(source.title || source.url), encrypted_content: '', page_age: null }));
  return [
    { type: 'server_tool_use', id, name: 'web_search', input: { query } },
    { type: 'web_search_result', toolUseId: id, content },
  ];
}

/**
 * @param {AsyncIterable<object>} events the Responses stream
 * @param {object} options
 * @param {string} options.model the request's model (for the signature)
 * @param {Map<string, string>} [options.toolNames] alias → the CLI's name
 */
export async function* mapResponsesStream(events, { model = '', toolNames = new Map() } = {}) {
  let toolCalls = 0;
  let refused = false;
  let ended = false;
  const summaryIndexSeen = new Map();
  for await (const event of events) {
    switch (event?.type) {
      case 'response.reasoning_summary_part.added': {
        const key = String(event.item_id || '');
        const seen = summaryIndexSeen.get(key) || 0;
        if (seen > 0) yield { type: 'thinking', thinking: '\n\n' };
        summaryIndexSeen.set(key, seen + 1);
        break;
      }
      case 'response.reasoning_summary_text.delta':
        if (event.delta) yield { type: 'thinking', thinking: String(event.delta) };
        break;
      case 'response.output_text.delta':
        if (event.delta) yield { type: 'text', text: String(event.delta) };
        break;
      case 'response.refusal.delta':
        refused = true;
        if (event.delta) yield { type: 'text', text: String(event.delta) };
        break;
      case 'response.output_item.done': {
        const item = event.item || {};
        if (item.type === 'reasoning') {
          if (typeof item.encrypted_content === 'string' && item.encrypted_content) {
            yield { type: 'signature', signature: encodeReasoningPayload({ model, id: item.id, encrypted: item.encrypted_content }) };
          }
        } else if (item.type === 'function_call') {
          toolCalls += 1;
          const alias = String(item.name || '');
          yield { type: 'tool_use', id: String(item.call_id || item.id || ''), name: toolNames.get(alias) ?? alias, input: parseArguments(item.arguments) };
        } else if (item.type === 'web_search_call') {
          yield* webSearchEvents(item);
        }
        break;
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = event.response || {};
        yield { type: 'usage', ...anthropicUsage(response.usage) };
        const reason = response.incomplete_details?.reason;
        let stop = toolCalls ? 'tool_use' : 'end_turn';
        if (event.type === 'response.incomplete') stop = reason === 'content_filter' ? 'refusal' : 'max_tokens';
        else if (refused && !toolCalls) stop = 'refusal';
        yield { type: 'stop', reason: stop };
        ended = true;
        break;
      }
      case 'response.failed':
        throw responsesFailure(event.response?.error || {});
      case 'error':
        throw responsesFailure(event.error || event);
      default:
    }
    if (ended) return;
  }
  if (!ended) throw new BridgeUpstreamError({ status: 502, type: 'api_error', message: 'OpenAI ended the stream before the response was complete.' });
}
