// Turn recovery, as the runtime wires it: the terminal failure every
// recovery path ends in (a row past its retry budget, a consumed row, a row a
// claim fence refused), the announcement of the cards a failed row took
// along, and the stale-turn sweep made over them
// (services/stale-turn-recovery.mjs). The runtime makes one, where this code
// stood. The database, the statements, the retry budget, the log prefix, the
// question formatter and the restart note are set when it is made and never
// change, so they are read then; io (made later) and the relay event service
// (assigned later) are read from deps at each call. The sweep has one
// instance, owned by the object this returns.

import { randomUUID as uuidv4 } from 'crypto';
import { buildSteerSettleFailure, steerAgentLabelForProvider } from '../../shared/steer-settle-failure.mjs';
import { settleFailedRowControlsAndCards } from '../repositories/message-repository.mjs';
import { createStaleTurnRecovery } from './stale-turn-recovery.mjs';
import { turnStartLedgerFor } from './turn-start-ledger.mjs';
import { recordRelayEventInTx, releaseRelayEventsInTx, runAfterCommit } from './relay-event-delivery.mjs';

export function createTurnRecoveryWiring(deps) {
  const { db, stmts, MAX_REQUEUE_RETRIES, runtimeLogPrefix, formatQuestionRow, noteRestartTurnOutcome } = deps;

  // A recovered row that has exhausted the retry budget is failed terminally
  // instead of looping recover → deliver → die forever (recovery increments
  // retry_count like /api/requeue does, but bypasses that route's budget check,
  // so the sweep enforces it here). Minimal mirror of the route-side
  // failQueueMessage: mark failed, insert the assistant failure message, emit.
  function failRecoveredRowTerminally(row, reason, { failureRecord = null, failureText: presetText = null } = {}) {
    const now = new Date().toISOString();
    const responseId = uuidv4();
    const retryCount = Number(row?.retry_count || 0) + 1;
    const failureText = presetText || `Relay recovery limit reached after ${retryCount} attempts (${reason}). The worker kept dying before completing this turn, so the message was failed to keep the queue moving. Send it again to retry.`;
    const requestedModel = String(row?.model || '').trim() || null;
    let cancelledQuestionIds = [];
    // The turn's event and a failed event row's release, written with the failure.
    let afterCommit = [];
    const tx = db.transaction(() => {
      // setFailed is compare-and-set on status (processing/pending/parked): a
      // row that settled between the sweep's listing and this write must not
      // grow an orphan failure bubble on top of its real outcome.
      const result = stmts.setFailed.run(JSON.stringify(failureRecord || {
        kind: 'recovery-limit',
        error: 'recovery-limit',
        code: 'recovery-limit',
        stableCode: 'relay.recovery-limit',
        reason: String(reason || 'worker-died'),
        retryCount,
        failedAt: now,
      }), row.id);
      if (result.changes === 0) return false;
      cancelledQuestionIds = settleFailedRowControlsAndCards(stmts, row.id, now);
      stmts.setQueueResponseMessageId?.run(responseId, row.id);
      stmts.insertMsg.run(
        responseId,
        row.conversation_id,
        'assistant',
        failureText,
        requestedModel || 'unknown',
        String(row?.relay_mode || '').trim() || null,
        null,
        now,
        requestedModel,
        null,
        requestedModel ? 'user' : 'auto',
      );
      stmts.setMessageSourceId?.run(row.id, responseId);
      stmts.linkActivityToResponse?.run(responseId, row.id);
      stmts.linkStreamEventsToResponse?.run(responseId, row.id);
      stmts.linkThoughtsToResponse?.run(responseId, row.id);
      stmts.updateConvTime.run(now, row.conversation_id);
      afterCommit = [
        recordRelayEventInTx(deps.relayEventService, 'error', { conversationId: row.conversation_id, kind: 'turn_failed', message: failureText, queueMessageId: row.id }),
        releaseRelayEventsInTx(deps.relayEventService, row.id, failureRecord),
      ];
      return true;
    });
    if (!tx()) return;
    deps.io.emit('assistant_message', {
      conversationId: row.conversation_id,
      sourceMessageId: row.id,
      messageId: responseId,
      message: { role: 'assistant', text: failureText, model: requestedModel || 'unknown', mode: String(row?.relay_mode || '').trim() || null, timestamp: now },
    });
    deps.io.emit('message_status', { messageId: row.id, conversationId: row.conversation_id, status: 'failed' });
    announceCancelledQuestions(cancelledQuestionIds);
    runAfterCommit(afterCommit);
    console.warn(`${runtimeLogPrefix()}${failureRecord ? `FAILED ${failureRecord.code || failureRecord.error || 'terminal'}` : 'RECOVERY LIMIT'} ${String(row.id).slice(0, 8)} conv=${String(row.conversation_id).slice(0, 8)} retries=${retryCount} reason=${reason}`);
  }

  // The cards a failed row took along (settleFailedRowControlsAndCards), after the commit.
  function announceCancelledQuestions(questionIds) {
    for (const id of questionIds) {
      const question = stmts.getQuestion.get(id);
      if (question) deps.io.emit('relay_question_updated', { question: formatQuestionRow(question) });
    }
  }

  // A row whose prompt the worker's runtime already consumed (queue.consumed_at)
  // is at-most-once: recovery must never requeue it — a re-delivery would run the
  // prompt twice — so it fails terminally with the steer-settle wording, naming
  // the provider's runtime the way the workers' own settle wording does.
  function failConsumedRowTerminally(row, reason) {
    const providerType = stmts.getRuntimeSessionByConversation?.get?.(row?.conversation_id)?.provider_type;
    const failureRecord = buildSteerSettleFailure(row, { agentLabel: steerAgentLabelForProvider(providerType) });
    failRecoveredRowTerminally(row, reason, {
      failureRecord: { ...failureRecord, error: 'terminal-error', reason: String(reason || 'recovery') },
      failureText: `${failureRecord.message} Error code: ${failureRecord.stableCode}. ${failureRecord.guidance}`,
    });
  }

  // The stale-turn sweep itself lives in services/stale-turn-recovery.mjs so it
  // can be tested against a real database; io is created further down, hence
  // the late-bound emit.
  const staleTurnRecovery = createStaleTurnRecovery({
    db,
    stmts,
    emit: (event, payload) => deps.io.emit(event, payload),
    maxRequeueRetries: MAX_REQUEUE_RETRIES,
    failRecoveredRowTerminally,
    failConsumedRowTerminally,
    noteRestartTurnOutcome,
    toolStarted: (row) => turnStartLedgerFor(db).toolStarted(row),
    warn: (line) => console.warn(`${runtimeLogPrefix()}${line}`),
  });
  function recoverProcessingOlderThan(cutoffIso, requeueAtIso, options) {
    return staleTurnRecovery.recoverProcessingOlderThan(cutoffIso, requeueAtIso, options);
  }

  return { failRecoveredRowTerminally, announceCancelledQuestions, failConsumedRowTerminally, staleTurnRecovery, recoverProcessingOlderThan };
}
