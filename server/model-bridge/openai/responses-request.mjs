// Anthropic Messages request (as Claude Code sends it to the bridge) →
// OpenAI Responses request body.
//
// - system → instructions (text blocks joined); metadata, temperature,
//   top_p, top_k and stop_sequences are not sent (reasoning models refuse
//   sampling knobs; metadata carries the CLI's user id).
// - messages → input items, in order:
//     user text → input_text, image → input_image (data URL or URL),
//     PDF document → input_file, tool_result → function_call_output
//     (a string, or input_text/input_image parts when it holds images);
//     assistant text → an assistant message with output_text,
//     tool_use → function_call (call_id = the tool_use id, arguments JSON),
//     thinking with this adapter's signature → the reasoning item it was
//     (id, summary, encrypted_content), for the same model only.
//   A thinking block of another vendor's or of Anthropic's is dropped: it is
//   not ours to replay.
// - tools → function tools with the name as the CLI gave it (MCP names such
//   as mcp__relay__relay_tool stay whole); a name OpenAI's pattern refuses
//   gets a stable alias that the stream maps back (toolNames). Claude's
//   web_search server tool → the hosted web_search tool; other server tools
//   are left out.
// - tool_choice: auto / any → required / tool → that function / none;
//   disable_parallel_tool_use → parallel_tool_calls false.
// - reasoning: the effort the CLI asks for, within what the model takes;
//   summaries on; encrypted reasoning included; store false.

import crypto from 'node:crypto';

const FUNCTION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function text(value) {
  return typeof value === 'string' ? value : '';
}

/** The tool name OpenAI gets for a CLI tool name: whole, or a stable alias. */
export function openAIToolName(name) {
  const value = String(name ?? '');
  if (FUNCTION_NAME_PATTERN.test(value)) return value;
  const hash = crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
  return `oar_tool_${hash}`;
}

/**
 * The reasoning payload a thinking signature carries for this adapter:
 * base64url of JSON { m: model, i: item id, e: encrypted_content }.
 */
export function encodeReasoningPayload({ model = '', id = '', encrypted = '' } = {}) {
  return Buffer.from(JSON.stringify({ m: String(model), i: String(id), e: String(encrypted) }), 'utf8').toString('base64url');
}

export function decodeReasoningPayload(payload) {
  if (typeof payload !== 'string' || !payload) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object' || typeof value.e !== 'string' || !value.e) return null;
    return { model: String(value.m || ''), id: String(value.i || ''), encrypted: value.e };
  } catch {
    return null;
  }
}

function systemText(system) {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n\n');
}

function imagePart(block) {
  const source = block?.source || {};
  if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
    const mime = text(source.media_type) || 'image/png';
    return { type: 'input_image', image_url: `data:${mime};base64,${source.data}`, detail: 'auto' };
  }
  if (source.type === 'url' && typeof source.url === 'string' && source.url) {
    return { type: 'input_image', image_url: source.url, detail: 'auto' };
  }
  return null;
}

function documentPart(block) {
  const source = block?.source || {};
  if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
    const mime = text(source.media_type) || 'application/pdf';
    return { type: 'input_file', filename: text(block.title) || 'document.pdf', file_data: `data:${mime};base64,${source.data}` };
  }
  if (source.type === 'text' && typeof source.data === 'string') return { type: 'input_text', text: source.data };
  if (source.type === 'url' && typeof source.url === 'string' && source.url) return { type: 'input_file', file_url: source.url };
  return null;
}

function userParts(blocks) {
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text') {
      if (block.text) parts.push({ type: 'input_text', text: block.text });
    } else if (block?.type === 'image') {
      const part = imagePart(block);
      if (part) parts.push(part);
    } else if (block?.type === 'document') {
      const part = documentPart(block);
      if (part) parts.push(part);
    }
  }
  return parts;
}

function toolResultOutput(block) {
  const prefix = block?.is_error ? '[tool error] ' : '';
  const content = block?.content;
  if (typeof content === 'string') return `${prefix}${content}`;
  if (!Array.isArray(content)) return prefix || '';
  const parts = userParts(content);
  if (!parts.some((part) => part.type !== 'input_text')) {
    return `${prefix}${parts.map((part) => part.text).join('\n')}`;
  }
  if (prefix) parts.unshift({ type: 'input_text', text: prefix.trim() });
  return parts;
}

function stringifyInput(input) {
  try { return JSON.stringify(input ?? {}); } catch { return '{}'; }
}

/**
 * The input items of the request's messages. `unwrapSignature(signature)`
 * gives this adapter's payload of a thinking signature (or null).
 */
export function responsesInput(messages, { model, unwrapSignature = () => null, toolName = openAIToolName } = {}) {
  const items = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role;
    const blocks = typeof message?.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : (Array.isArray(message?.content) ? message.content : []);
    if (role === 'user') {
      // Tool results first: they answer the calls of the message before.
      for (const block of blocks) {
        if (block?.type !== 'tool_result') continue;
        items.push({ type: 'function_call_output', call_id: String(block.tool_use_id || ''), output: toolResultOutput(block) });
      }
      const parts = userParts(blocks.filter((block) => block?.type !== 'tool_result'));
      if (parts.length) items.push({ type: 'message', role: 'user', content: parts });
      continue;
    }
    if (role !== 'assistant') continue;
    let textParts = [];
    const flushText = () => {
      if (!textParts.length) return;
      items.push({ type: 'message', role: 'assistant', content: textParts.map((value) => ({ type: 'output_text', text: value, annotations: [] })) });
      textParts = [];
    };
    for (const block of blocks) {
      if (block?.type === 'text') {
        if (block.text) textParts.push(block.text);
      } else if (block?.type === 'thinking') {
        const reasoning = decodeReasoningPayload(unwrapSignature(block.signature));
        // Encrypted reasoning only verifies on the model that made it.
        if (!reasoning || (reasoning.model && model && reasoning.model !== model)) continue;
        flushText();
        const item = { type: 'reasoning', summary: block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [], encrypted_content: reasoning.encrypted };
        if (reasoning.id) item.id = reasoning.id;
        items.push(item);
      } else if (block?.type === 'tool_use') {
        flushText();
        items.push({ type: 'function_call', call_id: String(block.id || ''), name: toolName(block.name), arguments: stringifyInput(block.input) });
      }
    }
    flushText();
  }
  return items;
}

function isWebSearchTool(tool) {
  return typeof tool?.type === 'string' && tool.type.startsWith('web_search_');
}

/** The function tools (and the hosted web search) of the request's tools. */
export function responsesTools(tools, { toolName = openAIToolName } = {}) {
  const out = [];
  const names = new Map();
  let webSearch = false;
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (isWebSearchTool(tool)) {
      if (!webSearch) out.push({ type: 'web_search' });
      webSearch = true;
      continue;
    }
    // A server tool of Anthropic's (it has a type and no input schema) has
    // no OpenAI twin.
    if (tool?.type && tool.type !== 'custom' && !tool.input_schema) continue;
    const name = String(tool?.name || '');
    if (!name) continue;
    const alias = toolName(name);
    names.set(alias, name);
    const parameters = tool.input_schema && typeof tool.input_schema === 'object' ? tool.input_schema : { type: 'object', properties: {} };
    const fn = { type: 'function', name: alias, parameters, strict: false };
    if (typeof tool.description === 'string' && tool.description) fn.description = tool.description;
    out.push(fn);
  }
  return { tools: out, names, webSearch };
}

function toolChoice(choice, { toolName = openAIToolName } = {}) {
  switch (choice?.type) {
    case 'any': return 'required';
    case 'none': return 'none';
    case 'tool': return choice.name ? { type: 'function', name: toolName(choice.name) } : 'auto';
    default: return 'auto';
  }
}

/**
 * The Responses body for a Messages request.
 *
 * @param {object} request the Messages body (model without `[1m]`)
 * @param {object} ctx the bridge's context (effort, sessionId, unwrapSignature)
 * @param {object} [options]
 * @param {(model: string, effort: string) => string|null} [options.reasoningEffort] the vendor effort, null for none
 * @param {boolean} [options.summaries] ask for reasoning summaries (default true)
 * @returns {{ body: object, toolNames: Map<string, string> }}
 */
export function buildResponsesRequest(request, ctx = {}, { reasoningEffort = (_model, effort) => effort || 'medium', summaries = true } = {}) {
  const model = String(request?.model || ctx.model || '');
  const { tools, names } = responsesTools(request?.tools);
  const body = {
    model,
    input: responsesInput(request?.messages, { model, unwrapSignature: ctx.unwrapSignature || (() => null) }),
    store: false,
    stream: true,
    include: ['reasoning.encrypted_content'],
  };
  const instructions = systemText(request?.system);
  if (instructions) body.instructions = instructions;
  if (tools.length) {
    body.tools = tools;
    body.tool_choice = toolChoice(request?.tool_choice);
    if (request?.tool_choice?.disable_parallel_tool_use === true) body.parallel_tool_calls = false;
    if (tools.some((tool) => tool.type === 'web_search')) body.include.push('web_search_call.action.sources');
  }
  const effort = reasoningEffort(model, String(ctx.effort || ''));
  if (effort) {
    body.reasoning = { effort };
    if (summaries) body.reasoning.summary = 'auto';
  }
  const maxTokens = Number(request?.max_tokens);
  if (Number.isInteger(maxTokens) && maxTokens > 0) body.max_output_tokens = maxTokens;
  if (ctx.sessionId) body.prompt_cache_key = String(ctx.sessionId).slice(0, 64);
  return { body, toolNames: names };
}
