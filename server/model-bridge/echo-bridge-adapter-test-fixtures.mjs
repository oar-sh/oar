// A bridge adapter for tests and the CLI proof only: no vendor, no network.
// On a request whose last user message has no tool result it thinks, emits
// its signature and calls `toolCall` (when given); on one with a tool result
// it answers `reply`. It keeps what it saw for the checks: the requests and
// contexts as they reached it, the payloads of its own signatures that came
// back, and how many tool results it got.

let calls = 0;

function lastUserMessage(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return messages[index];
  }
  return null;
}

export function createEchoBridgeAdapter({
  id = 'echo',
  toolCall = null,
  signature = 'echo-signature',
  reply = 'ECHO',
  usage = { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 },
  fail = null,
  countTokens = null,
} = {}) {
  const requests = [];
  const contexts = [];
  const signatures = [];
  let toolResults = 0;

  const adapter = {
    id,
    label: 'Echo',
    async *streamMessage(request, ctx) {
      requests.push(request);
      contexts.push(ctx);
      for (const message of request.messages) {
        if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block?.type !== 'thinking') continue;
          const payload = ctx.unwrapSignature(block.signature);
          if (payload !== null) signatures.push(payload);
        }
      }
      if (typeof fail === 'function') {
        const error = fail(request, ctx);
        if (error) throw error;
      }
      const last = lastUserMessage(request.messages);
      const results = Array.isArray(last?.content) ? last.content.filter((block) => block?.type === 'tool_result').length : 0;
      toolResults += results;
      if (toolCall && results === 0) {
        calls += 1;
        yield { type: 'thinking', thinking: 'I run the tool.' };
        yield { type: 'signature', signature };
        yield { type: 'tool_use', id: `toolu_echo_${calls}`, name: toolCall.name, input: toolCall.input ?? {} };
        yield { type: 'usage', ...usage };
        yield { type: 'stop', reason: 'tool_use' };
        return;
      }
      yield { type: 'text', text: reply };
      yield { type: 'usage', ...usage };
      yield { type: 'stop', reason: 'end_turn' };
    },
    requests: () => [...requests],
    contexts: () => [...contexts],
    seenSignatures: () => [...signatures],
    seenToolResults: () => toolResults,
  };
  if (typeof countTokens === 'function') adapter.countTokens = countTokens;
  return adapter;
}
