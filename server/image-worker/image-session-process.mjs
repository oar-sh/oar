// The runner of the image-only worker (kind `image`, image-session-worker.mjs):
// a Qwen Image chat's rows. The worker does no provider work. Each row goes
// to the relay's image routes (shared/worker-runtime/direct-image-turn.mjs):
// with an image operation the execute route runs the request, books it and
// publishes the reply or the failure; without one the generate route runs it
// and this runner publishes the reply. What the worker adds is the queue
// contract: the delivery, the attempt fence, the heartbeat's active rows and
// the crash guard's requeue.
//
// It admits image rows only. A row for another model is answered at once with
// a terminal note and never run. There is no steering: each delivered row is
// its own image turn.
import { createFinishedTurnStore, isStaleAttemptError } from '../../shared/worker-runtime/finished-turns.mjs';
import { createDirectImageTurnRunner, shouldUseDirectImageApi } from '../../shared/worker-runtime/direct-image-turn.mjs';
import { isImageModelForProvider } from '../../shared/openai-image-options.mjs';

export const IMAGE_CHAT_ONLY_NOTE = 'This is a Qwen Image chat; it only makes images. Send what the image should show.';
export const IMAGE_CHAT_ONLY_CODE = 'image-chat-only';

function attemptFields(message) {
  return message?.attemptId ? { attemptId: message.attemptId } : {};
}

const isAutoOrEmpty = (value) => {
  const text = String(value || '').trim().toLowerCase();
  return !text || text === 'auto';
};

/**
 * Whether this worker runs `message`: a row of its image provider on an image
 * model of it (an empty or auto model takes the provider's default).
 */
export function isImageWorkerRow(message = {}) {
  if (!shouldUseDirectImageApi(message)) return false;
  const provider = String(message?.providerType || '').trim().toLowerCase();
  const model = String(message?.providerModel || '').trim() || String(message?.model || '').trim();
  return isAutoOrEmpty(model) || isImageModelForProvider(provider, model);
}

export function createImageSessionRunner({
  api,
  dbg = () => {},
  finishedTurns: finishedTurnsOption = null,
  onActivity = () => {},
} = {}) {
  const finishedTurns = finishedTurnsOption || createFinishedTurnStore({ api, dbg });

  // A row's reply, kept and posted again while the relay cannot take it (it
  // exists once; a requeue would run the request a second time).
  async function publishResponse(message, { text, model = null, terminalError = null }) {
    const body = {
      messageId: message.id,
      conversationId: message.conversationId,
      text: String(text || ''),
      model,
      modelOrigin: isAutoOrEmpty(message?.model) ? 'auto' : 'manual',
      ...(terminalError ? { terminalError } : {}),
      ...attemptFields(message),
    };
    try {
      const outcome = await finishedTurns.post(body, { keep: true });
      return outcome === 'gone' ? 'failed' : outcome;
    } catch (error) {
      if (isStaleAttemptError(error)) {
        dbg('response refused as stale_attempt; dropping', message.id);
        return 'stale';
      }
      dbg('response could not be saved', message.id, error?.message || String(error));
      return 'failed';
    }
  }

  const images = createDirectImageTurnRunner({
    api,
    publishResponse,
    attemptFields,
    onChange: () => onActivity(),
    dbg,
  });

  async function refuseChatRow(message) {
    dbg('not an image row; answered with the note', message.id, message.providerType || '', message.model || '');
    await publishResponse(message, {
      text: IMAGE_CHAT_ONLY_NOTE,
      terminalError: {
        kind: 'image-chat-only',
        code: IMAGE_CHAT_ONLY_CODE,
        stableCode: IMAGE_CHAT_ONLY_CODE,
        message: IMAGE_CHAT_ONLY_NOTE,
        failedAt: new Date().toISOString(),
        queueMessageId: String(message.id || '') || null,
      },
    });
    return true;
  }

  /** One delivered row: an image turn, or the note for any other row. */
  async function handlePendingPayload(pending) {
    const message = pending?.message || null;
    if (!message?.id) return false;
    const id = String(message.id);
    // The same row again while it runs: it is owned here already.
    if (images.running.has(id)) {
      dbg('image row already running; delivery ignored', id);
      return true;
    }
    if (!isImageWorkerRow(message)) return refuseChatRow(message);
    return images.run(message);
  }

  /** The first running row's id, for the heartbeat ('' when idle). */
  function getActiveQueueMessageId() {
    for (const id of images.running.keys()) return id;
    return '';
  }

  /** Every running row as `{ id, attemptId }`, for the crash guard's requeue. */
  function getActiveQueueAttempts() {
    return [...images.running.values()].map((message) => ({ id: String(message.id), attemptId: message.attemptId || null }));
  }

  function isTurnActive() {
    return images.running.size > 0;
  }

  async function dispose() {
    finishedTurns.stop?.();
  }

  return {
    finishedTurns,
    handlePendingPayload,
    getActiveQueueMessageId,
    getActiveQueueAttempts,
    isTurnActive,
    dispose,
  };
}
