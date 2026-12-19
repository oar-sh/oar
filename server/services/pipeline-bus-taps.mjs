'use strict';

// What relay-event-service.mjs's hooks hand the pipeline engine's bus
// (pipeline-events.mjs, plan S2.7): a turn's end or error, a task edge, a
// session gone, a queue row absorbed into the turn that followed it. Only for
// sessions the engine watches (its steps' sessions), so a relay without
// pipelines does nothing more than one Set lookup per hook.
//
// `queueMessageIds` on turn_end and turn_error: the row the turn settled on
// first, then the rows absorbed into it (a steered prompt settles as
// `absorbed` and its reply comes with the next row's turn), so a step finds
// the turn its own prompt joined. Kept in memory: after a restart the
// engine's restore reads the session again.
//
// Never throws: a tap failing must not break the relay's own path.

const text = (value) => (typeof value === 'string' ? value.trim() : '');
// More rows than this absorbed into one turn: the oldest are dropped.
const ABSORBED_MAX = 50;

export function createPipelineBusTaps({ logger = console } = {}) {
  let bus = null;
  let watches = () => false;
  const absorbed = new Map();

  const watched = (conversationId) => {
    try {
      return !!bus && !!text(conversationId) && watches(text(conversationId));
    } catch {
      return false;
    }
  };

  function emit(event) {
    try {
      bus.emit(event);
    } catch (error) {
      logger?.warn?.(`[pipelines] bus tap failed on ${event.kind}: ${error?.message || error}`);
    }
  }

  /** The host row and the rows absorbed into it, once: the next turn starts empty. */
  function takeIds(conversationId, queueMessageId) {
    const id = text(conversationId);
    const rows = absorbed.get(id) || [];
    absorbed.delete(id);
    return [...new Set([text(queueMessageId), ...rows].filter(Boolean))];
  }

  return {
    /** Wires the engine: its bus and which sessions it watches (engine.watches). */
    use({ bus: next = null, watches: test = null } = {}) {
      bus = next && typeof next.emit === 'function' ? next : null;
      watches = typeof test === 'function' ? test : () => false;
      if (!bus) absorbed.clear();
    },
    absorbed({ conversationId, queueMessageId } = {}) {
      if (!watched(conversationId) || !text(queueMessageId)) return;
      const rows = absorbed.get(text(conversationId)) || [];
      rows.push(text(queueMessageId));
      absorbed.set(text(conversationId), rows.slice(-ABSORBED_MAX));
    },
    turnEnd({ conversationId, queueMessageId = '', replyText = '', status = 'done' } = {}) {
      if (!watched(conversationId)) return;
      emit({ kind: 'turn_end', conversationId: text(conversationId), queueMessageId: text(queueMessageId), queueMessageIds: takeIds(conversationId, queueMessageId), status, replyText: String(replyText || '') });
    },
    turnError({ conversationId, kind = 'turn_failed', message = '', queueMessageId = '' } = {}) {
      if (!watched(conversationId)) return;
      // A usage-limit pause is not an end: the turn goes on later, so its absorbed rows stay.
      const queueMessageIds = kind === 'usage_limit' ? [text(queueMessageId)].filter(Boolean) : takeIds(conversationId, queueMessageId);
      emit({ kind: 'turn_error', conversationId: text(conversationId), queueMessageId: text(queueMessageId), queueMessageIds, errorKind: text(kind), message: String(message || '').slice(0, 1000) });
    },
    taskEdge({ type, conversationId, task } = {}) {
      if (!watched(conversationId) || !task) return;
      emit({ kind: 'task_edge', conversationId: text(conversationId), type: text(type), task });
    },
    gone(conversationId, { deleted = false } = {}) {
      absorbed.delete(text(conversationId));
      if (!watched(conversationId)) return;
      emit({ kind: 'session_gone', conversationId: text(conversationId), deleted: !!deleted });
    },
    /** A compaction moved the session to a new conversation. */
    moved(conversationId, to) {
      const rows = absorbed.get(text(conversationId));
      absorbed.delete(text(conversationId));
      if (rows && text(to)) absorbed.set(text(to), rows);
      if (!watched(conversationId) || !text(to)) return;
      emit({ kind: 'session_moved', conversationId: text(conversationId), to: text(to) });
    },
  };
}
