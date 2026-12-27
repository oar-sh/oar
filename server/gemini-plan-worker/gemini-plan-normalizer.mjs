/**
 * Map agy's standard ACP `session/update` frames onto the relay channels
 * (plan §4.3). Started from the Grok normalizer, with only standard ACP kept:
 * no `_x.ai/*` frames and no sub-agents.
 *
 * One instance per OAR turn: a steered turn's prompts all stream into it.
 * `normalizeAcpUpdate(update)` returns `{ channel, payload }` actions:
 *   stream, thought, activity (text deltas, tool lines, plan lines),
 *   context ({used, size}), title ({title}), commands ({names}).
 * `user_message_chunk` is the user's own text echoed back (a load replays it):
 * dropped. An unknown kind is dropped with one `dbg` line per kind per
 * `seenUnknownKinds` set (the worker passes one for its whole life).
 */
import { capThought } from '../../shared/thought-cap.mjs';
import { shouldEmitStreamUpdate } from '../../shared/stream-emit-gating.mjs';
import { extractTextContent, formatToolActivityText } from '../grok-worker/sdk-message-normalizer.mjs';
import { contextFillOf } from './gemini-plan-usage.mjs';

const MAX_PLAN_LINE = 200;

// agy 1.5.24 names an MCP tool `mcp_<server>_<tool>`; from 1.5.26 client MCP
// tools go through `call_mcp_tool` with the server and tool in its input.
const MCP_PREFIXED = /^mcp_([A-Za-z0-9-]+)_(.+)$/;
const LAZY_MCP_TOOL = 'call_mcp_tool';

/**
 * `{ server, tool }` of an agy MCP tool call, or null. `name` is the call's
 * name or title, `input` its rawInput.
 */
export function agyMcpToolOf(name, input = null) {
  const value = String(name || '').trim();
  if (value === LAZY_MCP_TOOL) {
    const server = String(input?.server || input?.server_name || input?.serverName || '').trim();
    const tool = String(input?.tool || input?.tool_name || input?.toolName || input?.name || '').trim();
    return server && tool ? { server, tool } : null;
  }
  const match = MCP_PREFIXED.exec(value);
  return match ? { server: match[1], tool: match[2] } : null;
}

function mcpToolInput(name, input) {
  if (String(name || '').trim() !== LAZY_MCP_TOOL) return input;
  const args = input?.arguments ?? input?.args ?? input?.input;
  return args && typeof args === 'object' ? args : input;
}

function truncate(text, max) {
  const value = String(text || '').trim();
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export const KNOWN_AGY_UPDATE_KINDS = Object.freeze([
  'agent_message_chunk', 'agent_thought_chunk', 'user_message_chunk', 'tool_call', 'tool_call_update',
  'usage_update', 'session_info_update', 'available_commands_update', 'plan', 'current_mode_update',
]);

export function createGeminiPlanNormalizer({ seenUnknownKinds = new Set(), dbg = () => {} } = {}) {
  let streamText = '';
  let lastEmitted = '';
  let openThought = null;
  let thoughtIndex = 0;
  let hasVisibleText = false;
  let boundaryPending = false;
  let lastWasText = false;
  const seenToolIds = new Set();
  const seenToolFrames = new Set();

  function markBoundary() {
    if (hasVisibleText) boundaryPending = true;
  }

  function closeThought(actions) {
    if (!openThought) return;
    if (openThought.text.trim()) {
      actions.push({ channel: 'thought', payload: { reasoningId: openThought.id, text: openThought.text, done: true } });
    }
    openThought = null;
  }

  function onText(chunk, actions) {
    lastWasText = true;
    const visible = chunk.trim() !== '';
    let rewritten = false;
    if (boundaryPending) {
      if (!visible) return;
      streamText = `${streamText.trimEnd()}\n\n${chunk.trimStart()}`;
      boundaryPending = false;
      rewritten = !streamText.startsWith(lastEmitted);
    } else {
      streamText += chunk;
    }
    if (visible) hasVisibleText = true;
    if (rewritten || shouldEmitStreamUpdate(streamText, lastEmitted)) {
      lastEmitted = streamText;
      actions.push({ channel: 'stream', payload: { text: streamText, done: false } });
    }
  }

  function onThought(chunk, actions) {
    if (lastWasText) markBoundary();
    lastWasText = false;
    if (!openThought) {
      openThought = { id: `gemini-plan-thought-${thoughtIndex}`, text: '', lastEmitted: '' };
      thoughtIndex += 1;
    }
    openThought.text = capThought(openThought.text + chunk);
    if (!shouldEmitStreamUpdate(openThought.text, openThought.lastEmitted)) return;
    openThought.lastEmitted = openThought.text;
    actions.push({ channel: 'thought', payload: { reasoningId: openThought.id, text: openThought.text, done: false } });
  }

  function onTool(kind, update, actions) {
    const id = String(update.toolCallId || '').trim();
    const status = String(update.status || (kind === 'tool_call' ? 'pending' : '')).trim().toLowerCase();
    if (id && !seenToolIds.has(id)) {
      seenToolIds.add(id);
      markBoundary();
    } else if (!id && kind === 'tool_call') {
      markBoundary();
    }
    const frameKey = `${id}\u0000${status || kind}`;
    if (id && seenToolFrames.has(frameKey)) return;
    if (id) seenToolFrames.add(frameKey);
    // The first frame names the call; a later one without a title adds no line.
    if (kind === 'tool_call_update' && !update.title && !update.name && status !== 'failed') return;
    const title = String(update.title || '').trim();
    const name = String(update.name || update.toolName || '').trim() || title || String(update.kind || '').trim() || 'tool';
    const input = update.rawInput || update.input || null;
    const mcp = agyMcpToolOf(name, input) || agyMcpToolOf(title, input);
    const text = mcp
      ? formatToolActivityText(`${mcp.server}__${mcp.tool}`, mcpToolInput(name, input), '')
      : formatToolActivityText(name, input, title);
    const failed = status === 'failed' ? ' (failed)' : '';
    actions.push({ channel: 'activity', payload: { text: `${text}${failed}`, toolCall: kind === 'tool_call' } });
  }

  function normalizeAcpUpdate(update) {
    const actions = [];
    if (!update || typeof update !== 'object') return actions;
    const kind = String(update.sessionUpdate || '').trim();
    switch (kind) {
      case 'agent_message_chunk': {
        const chunk = extractTextContent(update.content);
        if (chunk) onText(chunk, actions);
        return actions;
      }
      case 'agent_thought_chunk': {
        const chunk = extractTextContent(update.content);
        if (chunk) onThought(chunk, actions);
        return actions;
      }
      case 'user_message_chunk':
      case 'current_mode_update':
        return actions;
      case 'tool_call':
      case 'tool_call_update':
        onTool(kind, update, actions);
        return actions;
      case 'usage_update': {
        const fill = contextFillOf(update);
        if (fill) actions.push({ channel: 'context', payload: fill });
        return actions;
      }
      case 'session_info_update': {
        const title = String(update.title || '').trim();
        if (title) actions.push({ channel: 'title', payload: { title } });
        return actions;
      }
      case 'available_commands_update': {
        const list = Array.isArray(update.availableCommands) ? update.availableCommands : [];
        const names = list.map((entry) => String(entry?.name || '').trim().replace(/^\//, '')).filter(Boolean);
        actions.push({ channel: 'commands', payload: { names } });
        return actions;
      }
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        const lines = entries.map((entry) => String(entry?.content || '').trim()).filter(Boolean);
        if (lines.length) actions.push({ channel: 'activity', payload: { text: truncate(`Plan: ${lines.join(' · ')}`, MAX_PLAN_LINE) } });
        return actions;
      }
      default:
        if (!seenUnknownKinds.has(kind)) {
          seenUnknownKinds.add(kind);
          dbg('gemini-plan: unknown session/update kind dropped', kind || '(none)');
        }
        return actions;
    }
  }

  /** The closing actions of the turn: the open thought and the final stream text. */
  function finish() {
    const actions = [];
    closeThought(actions);
    const text = streamText.trim();
    if (text) actions.push({ channel: 'stream', payload: { text, done: true } });
    return actions;
  }

  return {
    normalizeAcpUpdate,
    finish,
    text: () => streamText.trim(),
  };
}
