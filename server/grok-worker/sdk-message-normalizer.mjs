/**
 * Map ACP session/update payloads onto the six relay channels used by
 * Claude/Cursor workers: init, stream, thought, activity, subagent, result.
 */
import { capThought } from '../../shared/thought-cap.mjs';
import { shouldEmitStreamUpdate } from '../../shared/stream-emit-gating.mjs';
import {
  REMOTE_RELAY_TOOL_NAME,
  isRemoteRelayToolName,
  remoteRelayActivitySummary,
} from '../../shared/remote-relay-tool-core.mjs';
import {
  SPAWN_SUBAGENT_TOOL,
  createGrokSubagentTracker,
  isSubagentOutputFrame,
} from './grok-subagents.mjs';

const MAX_TOOL_DETAIL_LENGTH = 140;
const SUBAGENT_TOOL_NAMES = new Set(['task', 'agent', 'subagent']);

function truncate(text, maxLength = MAX_TOOL_DETAIL_LENGTH) {
  const value = String(text || '').trim();
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function extractTextContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (content.content && typeof content.content === 'object' && typeof content.content.text === 'string') {
      return content.content.text;
    }
  }
  return '';
}

// Re-exported (rather than defined here) so existing importers of this
// normalizer keep working; the rule itself lives in shared/.
export { shouldEmitStreamUpdate };

export function summarizeToolInput(input) {
  if (!input || typeof input !== 'object') {
    if (typeof input === 'string') return truncate(input);
    return '';
  }
  const candidates = [
    input.command,
    input.file_path,
    input.path,
    input.pattern,
    input.description,
    input.url,
    input.query,
    input.prompt,
    input.title,
  ];
  for (const candidate of candidates) {
    const value = String(candidate ?? '').trim();
    if (value) return value;
  }
  try {
    const serialized = JSON.stringify(input);
    return serialized === '{}' ? '' : serialized;
  } catch {
    return '';
  }
}

export function formatToolActivityText(toolName, input, title = '') {
  // The OAR MCP server's `relay_tool`, however the agent labels it (bare,
  // or namespaced by the server), reads as what it does on which relay.
  if (isRemoteRelayToolName(toolName) || isRemoteRelayToolName(title)) {
    const remoteSummary = remoteRelayActivitySummary(input);
    return truncate(remoteSummary
      ? `Tool (${REMOTE_RELAY_TOOL_NAME}): ${remoteSummary}`
      : `Tool (${REMOTE_RELAY_TOOL_NAME})`);
  }
  const name = String(toolName || title || 'tool').trim() || 'tool';
  const summary = summarizeToolInput(input) || String(title || '').trim();
  return truncate(summary ? `Tool (${name}): ${summary}` : `Tool (${name})`);
}

export function isSubagentToolName(name) {
  return SUBAGENT_TOOL_NAMES.has(String(name || '').trim().toLowerCase());
}

/**
 * One instance per turn. `normalizeAcpUpdate(update)` returns zero or more
 * `{ channel, payload }` actions.
 */
export function createSdkMessageNormalizer({
  // Whether an id names a sub-agent the session spawned in any turn (this
  // turn's tracker knows only its own).
  isKnownSubagentId = () => false,
} = {}) {
  let streamText = '';
  let lastEmittedStreamText = '';
  let openThought = null; // { reasoningId, text }
  let stepIndex = 0;
  let thoughtIndex = 0;
  let lastUsage = null;
  const knownSubagentRuns = new Map();
  // Grok's spawn_subagent runs (grok-subagents.mjs).
  const subagents = createGrokSubagentTracker();
  // get_command_or_subagent_output calls → their activity label.
  const outputWaitLabels = new Map();
  const seenToolFrames = new Set();
  // Separate text runs (a preamble, then tool calls, then the answer) are
  // joined with one blank line, as the Claude and Copilot workers join
  // separate assistant messages. A boundary is only marked once the turn has
  // visible text, so a turn that opens with a tool call gains no blank line.
  const seenToolIds = new Set();
  let hasVisibleText = false;
  let boundaryPending = false;
  let lastTextMessageId = '';
  let lastContentWasText = false;

  function markBoundary() {
    if (hasVisibleText) boundaryPending = true;
  }

  function textMessageId(update) {
    return String(update.messageId || update.message_id || update._meta?.messageId || '').trim();
  }

  function allocateThoughtId() {
    const id = `grok-thought-main-${stepIndex}-${thoughtIndex}`;
    thoughtIndex += 1;
    return id;
  }

  function closeOpenThought(actions) {
    if (!openThought) return;
    if (openThought.text.trim()) {
      actions.push({
        channel: 'thought',
        payload: {
          reasoningId: openThought.reasoningId,
          text: openThought.text,
          done: true,
          subagentRunId: null,
        },
      });
    }
    openThought = null;
  }

  // A started run opens in the bubble (`background` keeps the relay from
  // closing it with the turn); an ended one closes, its final output as the
  // run's text.
  function pushSubagentEvents(actions, events) {
    for (const event of events) {
      const { run } = event;
      if (event.type === 'started') {
        actions.push({
          channel: 'subagent',
          payload: {
            subagentRunId: run.runId,
            displayName: run.description,
            status: 'running',
            parentSubagentId: null,
            ...(run.background ? { background: true } : {}),
            ...(run.subagentType ? { subagentType: run.subagentType } : {}),
          },
        });
        continue;
      }
      if (event.type !== 'ended') continue;
      if (event.output.trim()) {
        actions.push({
          channel: 'stream',
          payload: { text: event.output.trim(), done: true, subagentRunId: run.runId },
        });
      }
      actions.push({
        channel: 'subagent',
        payload: {
          subagentRunId: run.runId,
          displayName: run.description,
          status: event.status,
          parentSubagentId: null,
          ...(run.subagentType ? { subagentType: run.subagentType } : {}),
        },
      });
    }
  }

  // get_command_or_subagent_output: what the agent waits for, in words.
  function subagentOutputActivityText(input) {
    const ids = Array.isArray(input?.task_ids) ? input.task_ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
    const count = ids.length || 1;
    const allSubagents = ids.length > 0
      && ids.every((id) => subagents.isSubagentId(id) || isKnownSubagentId(id) === true);
    const noun = allSubagents
      ? (count === 1 ? 'sub-agent' : 'sub-agents')
      : (count === 1 ? 'background task' : 'background tasks');
    const waits = Number(input?.timeout_ms) > 0;
    return waits ? `Waiting for ${count} ${noun}` : `Reading the output of ${count} ${noun}`;
  }

  function normalizeAcpUpdate(update) {
    const actions = [];
    if (!update || typeof update !== 'object') return actions;

    const kind = String(update.sessionUpdate || update.type || '').trim();

    if (kind === 'agent_message_chunk' || kind === 'agent_message') {
      const chunk = extractTextContent(update.content);
      if (!chunk) return actions;
      const messageId = textMessageId(update);
      if (messageId && lastTextMessageId && messageId !== lastTextMessageId) markBoundary();
      lastTextMessageId = messageId;
      lastContentWasText = true;
      const visible = chunk.trim() !== '';
      let rewritten = false;
      if (boundaryPending) {
        // Whitespace between runs is dropped while the boundary waits, so a
        // turn that ends after a tool call leaves nothing dangling.
        if (!visible) return actions;
        streamText = `${streamText.trimEnd()}\n\n${chunk.trimStart()}`;
        boundaryPending = false;
        // Trimming at the join can make the text stop extending what was
        // last published; publish then, whatever the size of the delta.
        rewritten = !streamText.startsWith(lastEmittedStreamText);
      } else {
        streamText += chunk;
      }
      if (visible) hasVisibleText = true;
      if (rewritten || shouldEmitStreamUpdate(streamText, lastEmittedStreamText)) {
        lastEmittedStreamText = streamText;
        actions.push({
          channel: 'stream',
          payload: {
            text: streamText,
            done: false,
            subagentRunId: null,
          },
        });
      }
      return actions;
    }

    if (kind === 'agent_thought_chunk' || kind === 'agent_thought') {
      const chunk = extractTextContent(update.content);
      if (!chunk) return actions;
      // The thought is one record for the whole turn, so "a new thought" is
      // any thought that follows text.
      if (lastContentWasText) markBoundary();
      lastContentWasText = false;
      if (!openThought) {
        openThought = { reasoningId: allocateThoughtId(), text: '' };
      }
      openThought.text = capThought(openThought.text + chunk);
      // Gated as stream text; the thought's close sends the whole text.
      if (!shouldEmitStreamUpdate(openThought.text, openThought.lastEmittedText)) return actions;
      openThought.lastEmittedText = openThought.text;
      actions.push({
        channel: 'thought',
        payload: {
          reasoningId: openThought.reasoningId,
          text: openThought.text,
          done: false,
          subagentRunId: null,
        },
      });
      return actions;
    }

    // Grok's own sub-agents (`_x.ai/session/update`): their run's start and end.
    if (kind === 'subagent_spawned' || kind === 'subagent_finished') {
      pushSubagentEvents(actions, subagents.read(update));
      return actions;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId || update.tool_call_id || update.id || '').trim();
      const title = String(update.title || '').trim();
      // ACP's `kind` on a tool_call is the tool CATEGORY (read/edit/execute/
      // think/…), not the tool's name — using it as the name produced labels
      // like "Tool (execute)" and made subagent detection unreachable (a
      // category is never 'task'/'agent'). Name fields win, then the title,
      // with the category as the last-resort label.
      const toolCategory = String(update.kind || '').trim();
      const explicitToolName = String(update.name || update.toolName || '').trim();
      const toolName = explicitToolName || title || toolCategory || 'tool';
      const status = String(update.status || (kind === 'tool_call' ? 'pending' : '')).trim().toLowerCase();
      // Only the first frame of a call separates text runs: a background
      // tool finishing while the model writes must not break a sentence.
      if (toolCallId) {
        if (!seenToolIds.has(toolCallId)) {
          seenToolIds.add(toolCallId);
          markBoundary();
        }
      } else if (kind === 'tool_call') {
        markBoundary();
      }
      const frameKey = `${toolCallId}\u0000${status || kind}`;
      if (toolCallId && seenToolFrames.has(frameKey)) return actions;
      if (toolCallId) seenToolFrames.add(frameKey);

      const input = update.rawInput || update.input || update.arguments || null;
      // Read before the activity line: a spawn_subagent call is labelled by
      // its run, whatever the frame's title says.
      const subagentEvents = subagents.read(update);
      const spawnRun = subagents.runOfToolCall(toolCallId);
      let activityText;
      if (spawnRun) {
        activityText = truncate(`Tool (${SPAWN_SUBAGENT_TOOL}): ${spawnRun.description}`);
      } else if (isSubagentOutputFrame(update) || outputWaitLabels.has(toolCallId)) {
        // Its later frames carry no input: the first frame's label holds.
        activityText = outputWaitLabels.get(toolCallId) || subagentOutputActivityText(input);
        if (toolCallId && !outputWaitLabels.has(toolCallId)) outputWaitLabels.set(toolCallId, activityText);
      } else {
        activityText = formatToolActivityText(toolName, input, title);
      }
      if (activityText) {
        actions.push({
          channel: 'activity',
          payload: {
            text: activityText,
            subagentRunId: null,
            // A tool call has started (shared/worker-runtime/turn-started.mjs).
            toolCall: true,
          },
        });
      }

      if (spawnRun) {
        pushSubagentEvents(actions, subagentEvents);
        return actions;
      }
      // Subagent lifecycle keys on the explicit tool name when present, and
      // otherwise on a task/agent-shaped title — the category can never match.
      pushSubagentEvents(actions, subagentEvents);
      const subagentLike = isSubagentToolName(explicitToolName)
        || (!explicitToolName && /^(task|agent|subagent)\b/i.test(title));
      if (subagentLike && toolCallId) {
        const displayName = title || toolName;
        if (status === 'pending' || status === 'in_progress' || status === 'running' || kind === 'tool_call') {
          if (!knownSubagentRuns.has(toolCallId)) {
            knownSubagentRuns.set(toolCallId, displayName);
            actions.push({
              channel: 'subagent',
              payload: {
                subagentRunId: toolCallId,
                displayName,
                status: 'running',
                parentSubagentId: null,
              },
            });
          }
        }
        if (status === 'completed' || status === 'failed' || status === 'error' || status === 'cancelled') {
          if (knownSubagentRuns.has(toolCallId) || status) {
            actions.push({
              channel: 'subagent',
              payload: {
                subagentRunId: toolCallId,
                displayName: knownSubagentRuns.get(toolCallId) || displayName,
                status: status === 'completed' ? 'completed' : 'failed',
                parentSubagentId: null,
              },
            });
            knownSubagentRuns.delete(toolCallId);
          }
        }
      }
      return actions;
    }

    if (kind === 'usage_update' || kind === 'usage') {
      lastUsage = {
        used: update.used,
        size: update.size,
        cost: update.cost,
        ...(typeof update === 'object' ? update : {}),
      };
      return actions;
    }

    if (kind === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const lines = entries
        .map((entry) => String(entry?.content || entry?.text || entry?.title || '').trim())
        .filter(Boolean);
      if (lines.length) {
        actions.push({
          channel: 'activity',
          payload: {
            text: truncate(`Plan: ${lines.join(' · ')}`, 200),
            subagentRunId: null,
          },
        });
      }
      return actions;
    }

    // Ignore user_message_chunk and unknown updates.
    return actions;
  }

  function finalizeResult({
    stopReason = '',
    text = '',
    isError = false,
    errorMessage = '',
    model = '',
    usage = null,
  } = {}) {
    const actions = [];
    closeOpenThought(actions);
    const finalText = String(text || streamText || '').trim();
    if (finalText && finalText !== lastEmittedStreamText) {
      actions.push({
        channel: 'stream',
        payload: {
          text: finalText,
          done: true,
          subagentRunId: null,
        },
      });
      lastEmittedStreamText = finalText;
      streamText = finalText;
    } else if (streamText) {
      actions.push({
        channel: 'stream',
        payload: {
          text: streamText,
          done: true,
          subagentRunId: null,
        },
      });
    }
    // Prefer the prompt-result usage (authoritative per-turn totals). Fall back
    // to any usage_update stream payload the normalizer already observed.
    const resolvedUsage = usage && typeof usage === 'object' ? usage : lastUsage;
    actions.push({
      channel: 'result',
      payload: {
        text: finalText,
        isError: isError === true,
        errorMessage: String(errorMessage || '').trim(),
        stopReason: String(stopReason || '').trim(),
        usage: resolvedUsage,
        model: String(model || '').trim(),
      },
    });
    return actions;
  }

  function finalStreamText() {
    return streamText;
  }

  return {
    normalizeAcpUpdate,
    finalizeResult,
    finalStreamText,
    get model() {
      return '';
    },
    get lastUsage() {
      return lastUsage;
    },
  };
}
