'use strict';

// The pipeline engine's in-process event bus (plan S2.7, E6). The relay's
// own hooks feed it, so the engine learns about its steps' sessions without
// relay-event subscriptions; the relay events stay as they are.
//
// Event kinds fed in (each { kind, at, ...fields }):
//   turn_end      { conversationId, queueMessageId, status, replyText }  relay-event-service noteTurnEnd
//   task_edge     { conversationId, type, task }                         relay-event-service noteTaskEdge
//   turn_error    { conversationId, queueMessageId, errorKind }           a failed turn (errorKind usage_limit: paused, not an end)
//   session_gone  { conversationId }                                     the session was deleted or archived
//   session_moved { conversationId, to }                                 compacted into another conversation
//   card_answered { askId, choice, answer, dismissed, system }           relay-ask-service onSystemAnswer (pipeline cards)
// turn_end and turn_error carry `queueMessageIds` too: the turn's own row
// and the rows it absorbed, so a handler finds the turn its prompt joined.
// The engine routes them to steps by step id (or, for an event that names
// only a session, to every active step of that session) and adds
// step_result, timeout and child_run_ended itself.
//
// A listener that throws is logged and never stops the others; emit never
// throws, so a feeding hook cannot break the relay's own path.

export const PIPELINE_BUS_KINDS = Object.freeze([
  'turn_end', 'turn_error', 'task_edge', 'session_gone', 'session_moved', 'card_answered', 'card_closed', 'step_result', 'timeout', 'child_run_ended',
]);
export const REPLY_TEXT_MAX = 20_000;

export function createPipelineEventBus({ now = () => Date.now(), logger = console } = {}) {
  const listeners = new Set();

  function emit(event) {
    if (!event || typeof event !== 'object' || !PIPELINE_BUS_KINDS.includes(event.kind)) return 0;
    const out = { ...event, at: event.at || new Date(now()).toISOString() };
    if (typeof out.replyText === 'string' && out.replyText.length > REPLY_TEXT_MAX) out.replyText = out.replyText.slice(0, REPLY_TEXT_MAX);
    let told = 0;
    for (const listener of [...listeners]) {
      try {
        listener(out);
        told += 1;
      } catch (error) {
        logger?.warn?.(`[pipelines] event listener failed on ${out.kind}: ${error?.message || error}`);
      }
    }
    return told;
  }

  function on(listener) {
    if (typeof listener !== 'function') throw new Error('listener must be a function');
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  return { emit, on, size: () => listeners.size };
}
