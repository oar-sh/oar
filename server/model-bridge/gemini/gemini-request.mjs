// Anthropic Messages request (as Claude Code sends it to the bridge) →
// Gemini generateContent request ({ model, contents, config }), as the
// @google/genai SDK takes it.
//
// - system → config.systemInstruction; metadata and sampling knobs are not
//   sent (Gemini 4 refuses temperature, top_p, top_k).
// - messages → contents, role user / model, in order:
//     user text → text part, image → inlineData, PDF document → inlineData,
//     text document → text, tool_result → functionResponse (id and name of
//     the call it answers; images it holds follow as inlineData parts);
//     assistant text → text part, tool_use → functionCall (id, name, args).
// - Thought signatures (signature-carriage.mjs): a thinking block whose
//   signature is this adapter's carries Gemini's thoughtSignature and where
//   it came on: 'call' (a functionCall part: it goes back on the next
//   functionCall of the message), 'text' (a text part: on the text next to
//   it) or 'thought' (a thought part: sent back as that thought part, with
//   its text). Byte for byte, for the same model only; a thinking block of
//   another vendor's or model's is dropped. The first functionCall of a
//   model turn that has no signature (another model's history, a compacted
//   one) gets Google's documented skip value, so the call is not refused.
// - tools → functionDeclarations with the JSON schema as the CLI gave it
//   (parametersJsonSchema, $schema/$id/$comment taken out); a name Gemini's
//   pattern refuses gets a stable alias the stream maps back. Claude's
//   web_search server tool → googleSearch, alone (Claude Code makes its
//   WebSearch a request of its own); other server tools are left out.
// - tool_choice: auto → AUTO / any → ANY / tool → ANY with that name /
//   none → NONE.
// - thinking: the model's thinkingLevel for the CLI's effort, thoughts
//   included while the CLI asks for thinking.

import crypto from 'node:crypto';

const FUNCTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
// Google's documented value for a function call whose signature is lost
// (https://aistudio.google.com/docs/thought-signatures).
export const GEMINI_SKIP_SIGNATURE = 'skip_thought_signature_validator';
const SIGNATURE_PLACES = new Set(['call', 'text', 'thought']);
const DROPPED_SCHEMA_KEYS = new Set(['$schema', '$id', '$comment']);

function text(value) {
  return typeof value === 'string' ? value : '';
}

/** The function name Gemini gets for a CLI tool name: whole, or a stable alias. */
export function geminiToolName(name) {
  const value = String(name ?? '');
  if (FUNCTION_NAME_PATTERN.test(value)) return value;
  const hash = crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
  return `oar_tool_${hash}`;
}

/**
 * The payload a thinking signature carries for this adapter: base64url of
 * JSON { m: model, s: thoughtSignature, p: 'call' | 'text' | 'thought' }.
 */
export function encodeGeminiSignature({ model = '', signature = '', place = 'call' } = {}) {
  return Buffer.from(JSON.stringify({ m: String(model), s: String(signature), p: String(place) }), 'utf8').toString('base64url');
}

export function decodeGeminiSignature(payload) {
  if (typeof payload !== 'string' || !payload) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!value || typeof value !== 'object' || typeof value.s !== 'string' || !value.s) return null;
    return { model: String(value.m || ''), signature: value.s, place: SIGNATURE_PLACES.has(value.p) ? value.p : 'call' };
  } catch {
    return null;
  }
}

function systemText(system) {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n\n');
}

function mediaPart(block, fallbackMime) {
  const source = block?.source || {};
  if (source.type === 'base64' && typeof source.data === 'string' && source.data) {
    return { inlineData: { mimeType: text(source.media_type) || fallbackMime, data: source.data } };
  }
  if (source.type === 'text' && typeof source.data === 'string') return { text: source.data };
  // Gemini fetches no arbitrary address: the model is told what it was.
  if (source.type === 'url' && typeof source.url === 'string' && source.url) return { text: `[${block.type} at ${source.url}]` };
  return null;
}

function userParts(blocks) {
  const parts = [];
  for (const block of blocks) {
    if (block?.type === 'text') {
      if (block.text) parts.push({ text: block.text });
    } else if (block?.type === 'image') {
      const part = mediaPart(block, 'image/png');
      if (part) parts.push(part);
    } else if (block?.type === 'document') {
      const part = mediaPart(block, 'application/pdf');
      if (part) parts.push(part);
    }
  }
  return parts;
}

/** The functionResponse of a tool_result, and the media parts it holds. */
function toolResultParts(block, name) {
  const content = block?.content;
  const inner = typeof content === 'string' ? [{ type: 'text', text: content }] : (Array.isArray(content) ? content : []);
  const parts = userParts(inner);
  const output = parts.filter((part) => typeof part.text === 'string').map((part) => part.text).join('\n');
  const response = block?.is_error ? { error: output || 'The tool failed.' } : { output };
  const functionResponse = { name, response };
  if (block?.tool_use_id) functionResponse.id = String(block.tool_use_id);
  return { functionResponse, media: parts.filter((part) => part.inlineData) };
}

function schemaWithout(value) {
  if (Array.isArray(value)) return value.map(schemaWithout);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) if (!DROPPED_SCHEMA_KEYS.has(key)) out[key] = schemaWithout(entry);
  return out;
}

function inputObject(input) {
  return input && typeof input === 'object' && !Array.isArray(input) ? input : {};
}

/**
 * The model turn of an assistant message: its parts, with each carried
 * signature put back on the part it came with.
 */
function modelParts(blocks, { model, unwrapSignature, toolName }) {
  const parts = [];
  let pendingCall = null; // a 'call' signature waiting for its functionCall
  for (const block of blocks) {
    if (block?.type === 'thinking') {
      const carried = decodeGeminiSignature(unwrapSignature(block.signature));
      // A signature only verifies on the model that made it.
      if (!carried || (carried.model && model && carried.model !== model)) continue;
      if (carried.place === 'thought') {
        parts.push({ text: text(block.thinking), thought: true, thoughtSignature: carried.signature });
      } else if (carried.place === 'text') {
        const last = parts.at(-1);
        if (last && typeof last.text === 'string' && !last.thought && !last.thoughtSignature) last.thoughtSignature = carried.signature;
        else pendingCall = { signature: carried.signature, place: 'text' };
      } else {
        pendingCall = { signature: carried.signature, place: 'call' };
      }
    } else if (block?.type === 'text') {
      if (!block.text) continue;
      const part = { text: block.text };
      if (pendingCall?.place === 'text') {
        part.thoughtSignature = pendingCall.signature;
        pendingCall = null;
      }
      parts.push(part);
    } else if (block?.type === 'tool_use') {
      const functionCall = { name: toolName(block.name), args: inputObject(block.input) };
      if (block.id) functionCall.id = String(block.id);
      const part = { functionCall };
      if (pendingCall?.place === 'call') {
        part.thoughtSignature = pendingCall.signature;
        pendingCall = null;
      }
      parts.push(part);
    }
  }
  const firstCall = parts.find((part) => part.functionCall);
  if (firstCall && !firstCall.thoughtSignature) firstCall.thoughtSignature = GEMINI_SKIP_SIGNATURE;
  return parts;
}

/**
 * The contents of the request's messages. `unwrapSignature(signature)`
 * gives this adapter's payload of a thinking signature (or null).
 */
export function geminiContents(messages, { model, unwrapSignature = () => null, toolName = geminiToolName } = {}) {
  const contents = [];
  const callNames = new Map();
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = contents.at(-1);
    if (last?.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    const blocks = typeof message?.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : (Array.isArray(message?.content) ? message.content : []);
    if (message?.role === 'assistant') {
      for (const block of blocks) if (block?.type === 'tool_use' && block.id) callNames.set(String(block.id), toolName(block.name));
      push('model', modelParts(blocks, { model, unwrapSignature, toolName }));
      continue;
    }
    if (message?.role !== 'user') continue;
    // Tool results first, in the calls' order: they answer the turn before.
    const responses = [];
    const media = [];
    for (const block of blocks) {
      if (block?.type !== 'tool_result') continue;
      const name = callNames.get(String(block.tool_use_id || '')) || 'tool';
      const parts = toolResultParts(block, name);
      responses.push({ functionResponse: parts.functionResponse });
      media.push(...parts.media);
    }
    push('user', [...responses, ...media, ...userParts(blocks.filter((block) => block?.type !== 'tool_result'))]);
  }
  return contents;
}

function isWebSearchTool(tool) {
  return typeof tool?.type === 'string' && tool.type.startsWith('web_search_');
}

/** The function declarations (or Google Search) of the request's tools. */
export function geminiTools(tools, { toolName = geminiToolName } = {}) {
  const declarations = [];
  const names = new Map();
  let webSearch = false;
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (isWebSearchTool(tool)) { webSearch = true; continue; }
    // A server tool of Anthropic's (a type and no input schema) has no twin.
    if (tool?.type && tool.type !== 'custom' && !tool.input_schema) continue;
    const name = String(tool?.name || '');
    if (!name) continue;
    const alias = toolName(name);
    names.set(alias, name);
    const schema = tool.input_schema && typeof tool.input_schema === 'object' ? schemaWithout(tool.input_schema) : { type: 'object', properties: {} };
    const declaration = { name: alias, parametersJsonSchema: schema };
    if (typeof tool.description === 'string' && tool.description) declaration.description = tool.description;
    declarations.push(declaration);
  }
  if (declarations.length) return { tools: [{ functionDeclarations: declarations }], names, webSearch: false };
  return { tools: webSearch ? [{ googleSearch: {} }] : [], names, webSearch };
}

function functionCallingConfig(choice, { toolName = geminiToolName } = {}) {
  switch (choice?.type) {
    case 'any': return { mode: 'ANY' };
    case 'none': return { mode: 'NONE' };
    case 'tool': return choice.name ? { mode: 'ANY', allowedFunctionNames: [toolName(choice.name)] } : { mode: 'AUTO' };
    default: return { mode: 'AUTO' };
  }
}

/**
 * The generateContent request for a Messages request.
 *
 * @param {object} request the Messages body (model without `[1m]`)
 * @param {object} ctx the bridge's context (effort, thinks, unwrapSignature)
 * @param {object} [options]
 * @param {(model: string, effort: string) => string|null} [options.thinkingLevel] null sends none
 * @param {number} [options.maxOutputTokens] the model's output limit
 * @returns {{ body: { model, contents, config }, toolNames: Map<string, string>, webSearch: boolean }}
 */
export function buildGeminiRequest(request, ctx = {}, { thinkingLevel = () => null, maxOutputTokens = null } = {}) {
  const model = String(request?.model || ctx.model || '');
  const { tools, names, webSearch } = geminiTools(request?.tools);
  const config = {};
  const instruction = systemText(request?.system);
  if (instruction) config.systemInstruction = instruction;
  if (tools.length) {
    config.tools = tools;
    if (!webSearch) config.toolConfig = { functionCallingConfig: functionCallingConfig(request?.tool_choice) };
  }
  const level = thinkingLevel(model, String(ctx.effort || ''));
  const thinks = ctx.thinks !== false;
  if (level || thinks) {
    config.thinkingConfig = {};
    if (thinks) config.thinkingConfig.includeThoughts = true;
    if (level) config.thinkingConfig.thinkingLevel = level;
  }
  const asked = Number(request?.max_tokens);
  if (Number.isInteger(asked) && asked > 0) {
    const limit = Number(maxOutputTokens);
    config.maxOutputTokens = Number.isInteger(limit) && limit > 0 ? Math.min(asked, limit) : asked;
  }
  const body = {
    model,
    contents: geminiContents(request?.messages, { model, unwrapSignature: ctx.unwrapSignature || (() => null) }),
    config,
  };
  return { body, toolNames: names, webSearch };
}
