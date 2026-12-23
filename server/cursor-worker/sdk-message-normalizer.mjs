import { sanitizeSubagentRunId } from '../../shared/subagent-run-id.mjs';
import { capThought } from '../../shared/thought-cap.mjs';
import { shouldEmitStreamUpdate } from '../../shared/stream-emit-gating.mjs';
import {
  REMOTE_RELAY_TOOL_NAME,
  isRemoteRelayToolName,
  remoteRelayActivitySummary,
} from '../../shared/remote-relay-tool-core.mjs';

const MAX_TOOL_DETAIL_LENGTH = 140;
const SUBAGENT_TOOL_NAMES = new Set(['task', 'agent']);

function truncate(text, maxLength = MAX_TOOL_DETAIL_LENGTH) {
  const value = String(text || '').trim();
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function isSubagentToolName(name) {
  return SUBAGENT_TOOL_NAMES.has(String(name || '').trim().toLowerCase());
}

export function summarizeToolInput(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  const candidates = [
    input.command,
    input.file_path,
    input.path,
    input.pattern,
    input.description,
    input.url,
    input.query,
    input.prompt,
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

/**
 * The relay's custom tools reach the stream as the SDK's generic MCP call
 * (`name: 'mcp'`, args `{ providerIdentifier: 'custom-user-tools', toolName,
 * args }`). `relay_tool` is shown as itself with the contract's one-line
 * summary, so the transcript reads `Tool (relay_tool): send → …` like every
 * other provider's; null for any other tool.
 */
function remoteRelayCallArgs(toolName, input) {
  if (isRemoteRelayToolName(toolName)) return input || {};
  if (String(toolName || '').trim().toLowerCase() !== 'mcp' || !input || typeof input !== 'object') return null;
  return isRemoteRelayToolName(input.toolName) ? (input.args || {}) : null;
}

export function formatToolActivityText(toolName, input) {
  const remoteArgs = remoteRelayCallArgs(toolName, input);
  if (remoteArgs) {
    const remoteSummary = remoteRelayActivitySummary(remoteArgs);
    return truncate(remoteSummary
      ? `Tool (${REMOTE_RELAY_TOOL_NAME}): ${remoteSummary}`
      : `Tool (${REMOTE_RELAY_TOOL_NAME})`);
  }
  const summary = summarizeToolInput(toolName, input);
  return truncate(summary ? `Tool (${toolName}): ${summary}` : `Tool (${toolName})`);
}

// Re-exported (rather than defined here) so existing importers of this
// normalizer keep working; the rule itself lives in shared/.
export { shouldEmitStreamUpdate };

/**
 * Stateful normalizer mapping the Cursor adapter's merged event stream onto
 * relay channel actions. One instance per turn.
 *
 * `normalize(event)` consumes `{ source: 'delta', update }` (InteractionUpdate
 * from send's onDelta) and `{ source: 'stream', message }` (SDKMessage from
 * run.stream()) and returns `{ channel, payload }` actions on the same six
 * channels as the Claude worker.
 *
 * Both surfaces can describe the same text/thinking. Ownership latches decide
 * once per turn: the first `text-delta` (resp. `thinking-delta`) makes the
 * delta surface authoritative, and stream-surface `assistant` text blocks
 * (resp. `thinking` messages) are then only kept as a final-text fallback.
 * Without deltas (degraded mode) the stream messages are the emission path.
 * Tool lifecycle is owned by stream `tool_call` messages; the delta surface's
 * tool-call updates are ignored.
 *
 * Subagent attribution rides `tool-call-delta` updates: each carries the task
 * tool_call's `callId` (live-verified identical to the stream `call_id`,
 * 2026-08-16 probe) plus one nested frame (`taskUpdate`) from inside the
 * subagent — text, thinking, and nested tool starts publish under that
 * `subagentRunId`. One nesting level only; deeper levels are dropped by the
 * SDK at convert time.
 */
export function createSdkMessageNormalizer() {
  let initModel = '';
  let streamText = ''; // text-delta accumulator
  let fallbackText = ''; // assistant-message text accumulator
  let lastEmittedStreamText = '';
  let deltaOwnsText = false;
  let deltaOwnsThinking = false;
  let openThought = null; // { reasoningId, text }
  let stepIndex = 0;
  let thoughtIndex = 0; // monotonic across the turn, so ids never collide
  let lastUsage = null;
  let assistantMessageCount = 0; // degraded-mode stand-in for the step count
  const knownSubagentRuns = new Map(); // call_id -> displayName
  const openSubagentRuns = new Set(); // call_ids currently 'running'
  const seenToolFrames = new Set(); // `${call_id}\u0000${status}` de-dupe
  // Per-subagent nested-delta accumulators (tool-call-delta frames).
  const subagentDeltas = new Map(); // runId -> { streamText, lastEmittedStreamText, openThought, thoughtIndex }

  function subagentDeltaState(runId) {
    if (!subagentDeltas.has(runId)) {
      subagentDeltas.set(runId, {
        streamText: '',
        lastEmittedStreamText: '',
        openThought: null,
        thoughtIndex: 0,
        startedToolIds: new Set(),
        unkeyedToolStarts: 0,
      });
    }
    return subagentDeltas.get(runId);
  }

  function allocateThoughtId() {
    const id = `cursor-thought-main-${stepIndex}-${thoughtIndex}`;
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

  function normalizeDelta(update) {
    const actions = [];
    const type = String(update?.type || '');

    if (type === 'text-delta') {
      deltaOwnsText = true;
      streamText += String(update?.text || '');
      if (shouldEmitStreamUpdate(streamText, lastEmittedStreamText)) {
        lastEmittedStreamText = streamText;
        actions.push({
          channel: 'stream',
          payload: { text: streamText, done: false, subagentRunId: null },
        });
      }
      return actions;
    }

    if (type === 'thinking-delta') {
      deltaOwnsThinking = true;
      if (!openThought) openThought = { reasoningId: allocateThoughtId(), text: '' };
      openThought.text = capThought(openThought.text + String(update?.text || ''));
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

    if (type === 'thinking-completed') {
      closeOpenThought(actions);
      return actions;
    }

    if (type === 'step-started') {
      stepIndex += 1;
      return actions;
    }

    if (type === 'step-completed') {
      // Steps can end without an explicit thinking-completed; never leave a
      // thought dangling in "streaming" state across a step boundary.
      closeOpenThought(actions);
      return actions;
    }

    if (type === 'turn-ended') {
      if (update?.usage && typeof update.usage === 'object') lastUsage = update.usage;
      // A thought the turn left open: what the delta gating held back.
      if (openThought?.text.trim() && openThought.text !== openThought.lastEmittedText) {
        openThought.lastEmittedText = openThought.text;
        actions.push({
          channel: 'thought',
          payload: { reasoningId: openThought.reasoningId, text: openThought.text, done: false, subagentRunId: null },
        });
      }
      return actions;
    }

    if (type === 'tool-call-delta') {
      // Nested interaction updates streamed from a task/subagent tool call.
      // `callId` is the task tool_call's own id — live-verified byte-equal on
      // 2026-08-16 (probe: tool_f68aee7f… on both surfaces) — which is
      // exactly the subagentRunId the lifecycle chips already use, so these
      // frames fill the bubbles that used to render header-and-nothing.
      const runId = sanitizeSubagentRunId(update?.callId);
      const nested = update?.taskUpdate && typeof update.taskUpdate === 'object' ? update.taskUpdate : null;
      if (!runId || !nested) return actions;
      const nestedType = String(nested.type || '');
      const state = subagentDeltaState(runId);
      if (nestedType === 'text-delta') {
        state.streamText += String(nested.text || '');
        if (shouldEmitStreamUpdate(state.streamText, state.lastEmittedStreamText)) {
          state.lastEmittedStreamText = state.streamText;
          actions.push({
            channel: 'stream',
            payload: { text: state.streamText, done: false, subagentRunId: runId },
          });
        }
        return actions;
      }
      if (nestedType === 'thinking-delta') {
        if (!state.openThought) {
          state.openThought = { reasoningId: `cursor-thought-${runId}-${state.thoughtIndex++}`, text: '' };
        }
        state.openThought.text = capThought(state.openThought.text + String(nested.text || ''));
        if (!shouldEmitStreamUpdate(state.openThought.text, state.openThought.lastEmittedText)) return actions;
        state.openThought.lastEmittedText = state.openThought.text;
        actions.push({
          channel: 'thought',
          payload: {
            reasoningId: state.openThought.reasoningId,
            text: state.openThought.text,
            done: false,
            subagentRunId: runId,
          },
        });
        return actions;
      }
      if (nestedType === 'thinking-completed' || nestedType === 'step-completed') {
        if (state.openThought && state.openThought.text.trim()) {
          actions.push({
            channel: 'thought',
            payload: {
              reasoningId: state.openThought.reasoningId,
              text: state.openThought.text,
              done: true,
              subagentRunId: runId,
            },
          });
        }
        if (state.openThought) state.openThought = null;
        // A finished subagent step flushes its streamed text as final so the
        // bubble keeps the prose even though the run's own turn never emits a
        // top-level stream terminator for it.
        if (nestedType === 'step-completed' && state.streamText.trim() && state.streamText !== state.lastEmittedStreamText) {
          state.lastEmittedStreamText = state.streamText;
          actions.push({
            channel: 'stream',
            payload: { text: state.streamText, done: false, subagentRunId: runId },
          });
        }
        return actions;
      }
      if (nestedType === 'tool-call-started' || nestedType === 'tool-call-completed') {
        const nestedName = String(nested.name || nested.toolName || nested.title || 'tool').trim() || 'tool';
        const nestedId = String(nested.callId || nested.toolCallId || '').trim();
        let countsAsStart = nestedType === 'tool-call-started';
        if (countsAsStart) {
          if (nestedId) state.startedToolIds.add(nestedId);
          else state.unkeyedToolStarts += 1;
        } else if (nestedId) {
          // A call seen first as completed still ran a tool.
          countsAsStart = !state.startedToolIds.has(nestedId);
          state.startedToolIds.add(nestedId);
        } else if (state.unkeyedToolStarts > 0) {
          state.unkeyedToolStarts -= 1;
        } else {
          countsAsStart = true;
        }
        if (countsAsStart) {
          actions.push({
            channel: 'activity',
            // toolCall: a tool call starts here (shared/worker-runtime/turn-started.mjs).
            payload: { text: formatToolActivityText(nestedName, nested.args || nested.input || null), subagentRunId: runId, toolCall: true },
          });
        }
        return actions;
      }
      return actions;
    }

    // tool-call-started/-completed, partial-tool-call, token-delta,
    // summary*, user-message-appended, shell-output-delta: intentionally ignored.
    return actions;
  }

  function actionsForToolCall(message) {
    const actions = [];
    // call_id becomes a relay row id; malformed ones (embedded newline, two
    // concatenated ids) have been seen live from this SDK.
    const callId = sanitizeSubagentRunId(message?.call_id) || '';
    const status = String(message?.status || '').trim();
    if (!callId || !status) return actions;
    const frameKey = `${callId}\u0000${status}`;
    if (seenToolFrames.has(frameKey)) return actions;
    seenToolFrames.add(frameKey);

    const toolName = String(message?.name || '').trim() || 'unknown';
    const args = message?.args && typeof message.args === 'object' ? message.args : {};
    // A call seen first as completed or failed still ran a tool: say so once.
    const startUnseen = status !== 'running' && !seenToolFrames.has(`${callId}\u0000running`);
    if (startUnseen && (status === 'completed' || status === 'error')) {
      seenToolFrames.add(`${callId}\u0000running`);
      actions.push({
        channel: 'activity',
        payload: { text: formatToolActivityText(toolName, args), subagentRunId: null, toolCall: true },
      });
    }

    if (status === 'running') {
      if (isSubagentToolName(toolName)) {
        const displayName = String(
          args.description
          || args.name
          || args.subagent_type
          || 'Subagent',
        ).trim() || 'Subagent';
        knownSubagentRuns.set(callId, displayName);
        openSubagentRuns.add(callId);
        actions.push({
          channel: 'subagent',
          payload: {
            subagentRunId: callId,
            parentSubagentId: null,
            displayName,
            status: 'running',
          },
        });
      }
      actions.push({
        channel: 'activity',
        payload: { text: formatToolActivityText(toolName, args), subagentRunId: null, toolCall: true },
      });
      return actions;
    }

    if (status === 'completed') {
      if (knownSubagentRuns.has(callId)) {
        openSubagentRuns.delete(callId);
        actions.push({
          channel: 'subagent',
          payload: {
            subagentRunId: callId,
            parentSubagentId: null,
            displayName: knownSubagentRuns.get(callId),
            status: 'completed',
          },
        });
      }
      return actions;
    }

    if (status === 'error') {
      if (knownSubagentRuns.has(callId)) {
        openSubagentRuns.delete(callId);
        actions.push({
          channel: 'subagent',
          payload: {
            subagentRunId: callId,
            parentSubagentId: null,
            displayName: knownSubagentRuns.get(callId),
            status: 'failed',
          },
        });
      }
      const resultText = typeof message?.result === 'string'
        ? message.result
        : String(message?.result?.text ?? '');
      actions.push({
        channel: 'activity',
        payload: {
          text: truncate(`Tool failed: ${resultText.trim() || 'unknown error'}`),
          subagentRunId: null,
        },
      });
      return actions;
    }

    return actions;
  }

  function normalizeMessage(message) {
    const actions = [];
    const type = String(message?.type || '');

    if (type === 'system' && message?.subtype === 'init') {
      // `model` is a ModelSelection object ({id, params?}) in current SDK
      // builds; older shapes and test fixtures carry a plain string.
      initModel = String(message.model?.id ?? message.model ?? '').trim();
      actions.push({
        channel: 'init',
        payload: {
          sessionId: String(message.session_id ?? message.sessionId ?? '').trim(),
          model: initModel,
        },
      });
      return actions;
    }

    if (type === 'assistant') {
      assistantMessageCount += 1;
      const content = Array.isArray(message?.message?.content) ? message.message.content : [];
      for (const block of content) {
        if (block?.type !== 'text') continue; // tool_use lifecycle is owned by tool_call messages
        const text = String(block?.text || '');
        if (!text) continue;
        fallbackText += text;
        if (!deltaOwnsText && shouldEmitStreamUpdate(fallbackText, lastEmittedStreamText)) {
          lastEmittedStreamText = fallbackText;
          actions.push({
            channel: 'stream',
            payload: { text: fallbackText, done: false, subagentRunId: null },
          });
        }
      }
      return actions;
    }

    if (type === 'thinking') {
      if (deltaOwnsThinking) return actions;
      const text = capThought(String(message?.text || ''));
      if (!text.trim()) return actions;
      actions.push({
        channel: 'thought',
        payload: {
          reasoningId: allocateThoughtId(),
          text,
          done: true,
          subagentRunId: null,
        },
      });
      return actions;
    }

    if (type === 'tool_call') {
      return actionsForToolCall(message);
    }

    if (type === 'task') {
      const status = String(message?.status || '').trim() || 'unknown';
      return [{
        channel: 'activity',
        payload: {
          text: truncate(`Background task ${status}: ${String(message?.text || '').trim()}`),
          subagentRunId: null,
        },
      }];
    }

    if (type === 'usage') {
      if (message?.usage && typeof message.usage === 'object') lastUsage = message.usage;
      return actions;
    }

    if (type === 'status') {
      const status = String(message?.status || '').trim().toUpperCase();
      const terminal = {
        FINISHED: { isError: false, subtype: 'finished' },
        ERROR: { isError: true, subtype: 'error' },
        EXPIRED: { isError: true, subtype: 'expired' },
        CANCELLED: { isError: false, subtype: 'cancelled' },
      }[status];
      if (!terminal) return actions; // CREATING / RUNNING
      // Errored turns may end before any text streamed; the status message is
      // then the only human-readable explanation, so surface it as the result.
      const errorMessage = terminal.isError ? String(message?.message || '').trim() : '';
      const text = finalStreamText() || errorMessage;
      actions.push({
        channel: 'result',
        payload: {
          text,
          isError: terminal.isError,
          subtype: terminal.subtype,
          // Kept separate from text (which streamed prose can shadow) so the
          // runner can classify the failure from the status message itself.
          errorMessage: errorMessage || null,
          usage: lastUsage,
          totalCostUsd: null,
        },
      });
      return actions;
    }

    // user, request: intentionally ignored.
    return actions;
  }

  function normalize(event) {
    if (!event || typeof event !== 'object') return [];
    if (event.source === 'delta') return normalizeDelta(event.update);
    if (event.source === 'stream') return normalizeMessage(event.message);
    return [];
  }

  function finalStreamText() {
    return streamText || fallbackText;
  }

  return {
    normalize,
    finalStreamText,
    // Subagent runs opened but not yet terminated — the auth-retry path
    // closes them out before discarding this normalizer, otherwise their
    // relay rows stay 'running' forever.
    activeSubagentRuns: () => [...openSubagentRuns].map((callId) => ({
      subagentRunId: callId,
      displayName: knownSubagentRuns.get(callId) || 'Subagent',
    })),
    get model() { return initModel; },
    // The turn's usage as last seen on either surface, so the runner can still
    // publish context data when the run ends without a terminal status message.
    get lastUsage() { return lastUsage; },
    // Model calls made this turn: step boundaries when the delta surface is
    // live, assistant messages in degraded mode. Divides the turn's aggregate
    // usage into a per-call context estimate (see cursor-context-usage.mjs).
    get modelCallCount() { return Math.max(stepIndex, assistantMessageCount, 1); },
  };
}
