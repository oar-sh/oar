// The adapter interface of the model bridge: what a vendor backend (OpenAI
// Responses, Gemini) implements so the bridge can serve Claude Code with it.
//
// adapter = {
//   id:     'openai-api' | 'gemini' | …  (lowercase; names its signatures)
//   label:  shown in errors
//   streamMessage(request, ctx) → AsyncIterable<event>
//     request: the Messages body as the CLI sent it, with the model's `[1m]`
//              taken off and thinking blocks the sidecar kept put back. No
//              header of the CLI's (anthropic-*, betas, auth) is ever in it.
//     ctx: { signal, sessionId, model, effort, thinks, maxTokens,
//            unwrapSignature(signature) → this adapter's payload or null }
//     events, in order:
//       { type: 'thinking', thinking }            reasoning summary text
//       { type: 'signature', signature }          opaque reasoning state (the
//                                                 payload; the bridge wraps it)
//       { type: 'text', text }
//       { type: 'tool_use_start', id, name }      then tool_input_delta(s)
//       { type: 'tool_input_delta', partialJson }
//       { type: 'tool_use', id, name, input }     a whole call at once
//       { type: 'usage', input_tokens, output_tokens,
//         cache_read_input_tokens?, cache_creation_input_tokens? }
//       { type: 'stop', reason }                  end_turn | tool_use |
//                                                 max_tokens | stop_sequence | refusal
//   countTokens?(request, ctx) → { input_tokens }  (else the route is a 404)
//   mapError?(error) → BridgeUpstreamError fields  (status, type, message,
//                                                   retryAfter, reason)
//   close?()
//   catalog?: what the vendor knows of its models, for the CLI's side
//     (bridge-claude-backend.mjs): { defaultModel, helperModel?, isModel?(id),
//     contextWindow?(id), acceptsImages?(id), efforts?, maxContextTokens? }
// }
//
// The vendor adapters register their factory from adapters.mjs, which the
// worker imports.

const ADAPTER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The adapter, checked against the interface; throws on what is missing. */
export function validateBridgeAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('model-bridge: adapter must be an object');
  if (!ADAPTER_ID_PATTERN.test(String(adapter.id || ''))) throw new TypeError(`model-bridge: bad adapter id: ${adapter.id}`);
  if (typeof adapter.streamMessage !== 'function') throw new TypeError(`model-bridge: adapter ${adapter.id} has no streamMessage`);
  for (const name of ['countTokens', 'mapError', 'close']) {
    if (adapter[name] != null && typeof adapter[name] !== 'function') throw new TypeError(`model-bridge: adapter ${adapter.id}: ${name} must be a function`);
  }
  return adapter;
}

// kind → factory({ apiKey, baseUrl, fetch, … }) → adapter. The vendor
// adapters register here; the worker builds its kind's adapter from it.
const FACTORIES = new Map();

export function registerBridgeAdapterFactory(kind, factory) {
  if (typeof factory !== 'function') throw new TypeError('model-bridge: adapter factory must be a function');
  FACTORIES.set(String(kind), factory);
}

export function hasBridgeAdapterFactory(kind) {
  return FACTORIES.has(String(kind));
}

export function createBridgeAdapter(kind, options = {}) {
  const factory = FACTORIES.get(String(kind));
  if (!factory) throw new Error(`model-bridge: no adapter for ${kind}`);
  return validateBridgeAdapter(factory(options));
}
