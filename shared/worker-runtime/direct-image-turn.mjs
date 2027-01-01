// A turn on an image model is no chat turn: no chat runtime can serve it,
// and one that is handed it fails ("No available capacity was found for the
// model", or a request rejected as invalid). The image rows of both Copilot
// engines (an OpenAI `gpt-image-*` / `dall-e-*` model) and of the image-only
// worker (every Qwen Image row, server/image-worker/) therefore go straight
// to the relay's image routes instead, and this module is the one copy of
// that path. shared/worker-runtime/direct-openai-image.mjs re-exports it
// under its old name.
//
// With image continuity on (the default) the relay created an image operation
// when the message was sent, and `POST /api/image-operations/:id/execute` does
// everything: the provider call with its one retry, the generated-image reply,
// and on a failure the failure note. The caller only reports the outcome.
// Without an operation the worker calls the generate route (the same request,
// the same retry; `POST /api/images/generate` with the provider for Qwen,
// `POST /api/openai/images/generate` for OpenAI, which older relays have too)
// and publishes the reply or the note itself. Neither path requeues a row
// whose request may have reached the provider: a second run is billed again.

import { QWEN_IMAGE_DEFAULT_MODEL } from '../qwen-image-options.mjs';

export const DIRECT_IMAGE_OUTCOMES = Object.freeze(['completed', 'executing', 'terminal', 'uncertain', 'retryable']);

// The code of the error thrown when the direct request failed: the relay
// already retried what could pass, so the turn fails with the relay's note
// instead of being requeued. `imageCode` carries the relay's own code.
export const OPENAI_IMAGE_TERMINAL_CODE = 'RELAY_OPENAI_IMAGE_TERMINAL';

const providerOf = (message) => String(message?.providerType || '').trim().toLowerCase();
const isQwenRow = (message) => providerOf(message) === 'qwen';

export function shouldUseDirectOpenAIImageApi(message = {}) {
  if (providerOf(message) !== 'openai') return false;
  const model = String(message?.providerModel || message?.model || '').trim().toLowerCase();
  return model.startsWith('gpt-image-') || model.startsWith('dall-e-');
}

/**
 * Whether a row goes to the relay's image routes: an OpenAI row on an image
 * model, and every Qwen Image row (the provider makes images only; a row
 * there with another model is refused by the route with its note).
 */
export function shouldUseDirectImageApi(message = {}) {
  return isQwenRow(message) || shouldUseDirectOpenAIImageApi(message);
}

/** The provider's name in the notes of a row: "Qwen Image" or "OpenAI". */
export function directImageProviderLabel(message = {}) {
  return isQwenRow(message) ? 'Qwen Image' : 'OpenAI';
}

/** Same code, the provider-neutral name. */
export const IMAGE_TERMINAL_CODE = OPENAI_IMAGE_TERMINAL_CODE;

export function isOpenAIImageTerminalError(error) {
  return String(error?.code || '').trim() === OPENAI_IMAGE_TERMINAL_CODE;
}

export const isImageTerminalError = isOpenAIImageTerminalError;

const isAutoModel = (value) => String(value || '').trim().toLowerCase() === 'auto';

function imageTerminalError(message, { imageCode = '', status, detail = null, relayProcessing = false } = {}) {
  const error = new Error(message);
  error.code = OPENAI_IMAGE_TERMINAL_CODE;
  error.imageCode = String(imageCode || '').trim().toLowerCase().replace(/_/g, '-');
  error.relayProcessing = relayProcessing;
  error.status = status;
  error.detail = detail;
  return error;
}

/**
 * The image options of a direct request: the message's `imageOptions`
 * ({ size, quality, count, output_format, background }) first, then the
 * composer's quality and size fields. A Qwen row sends no quality and no
 * format (Qwen has neither; the route refuses them), and its prompt
 * rewriting and seed instead.
 */
function directImageOptions(message = {}) {
  const options = message?.imageOptions && typeof message.imageOptions === 'object' ? message.imageOptions : {};
  const pick = (...values) => values.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
  if (isQwenRow(message)) {
    const fields = {
      n: pick(options.count, message?.n),
      size: pick(options.size, message?.size),
      background: pick(options.background),
      prompt_extend_mode: pick(options.prompt_extend_mode),
      seed: pick(options.seed),
    };
    return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  }
  return {
    n: pick(options.count, message?.n),
    size: pick(options.size, message?.size, message?.contextTier),
    quality: pick(options.quality, message?.quality, message?.reasoningEffort),
    output_format: pick(options.output_format),
    background: pick(options.background),
  };
}

/**
 * Run one image turn. `requestOptions` goes to every `api` call that may wait
 * on the provider (a worker passes `{ longCall: true }`: an edit with its
 * retry can take minutes); `responseFields` is merged into the reply the
 * worker publishes itself (the attempt fence).
 *
 * Resolves `{ via: 'operation', outcome, usage }` or `{ via: 'direct',
 * outcome: 'completed', imageCount, model, usage }`. On the direct path every
 * failure, once the request may have gone out, throws an error with `code`
 * `OPENAI_IMAGE_TERMINAL_CODE` and the relay's note as its message: the
 * caller publishes it and never requeues. A plain error comes only from the
 * operation path (the relay's execute route guards a second run itself).
 */
export async function runDirectImageTurn({
  api,
  message,
  requestOptions = {},
  responseFields = {},
} = {}) {
  if (message?.imageOperationId) {
    const result = await api(
      'POST',
      `/api/image-operations/${encodeURIComponent(message.imageOperationId)}/execute`,
      { messageId: message.id },
      requestOptions,
    ).catch((error) => {
      // The route answers a failure it already published with 409 (503 on
      // an older relay that requeued it) and the outcome in the body.
      if (error?.status === 409 || error?.status === 503) {
        return error?.body || error?.payload || { outcome: error?.status === 503 ? 'retryable' : 'terminal' };
      }
      throw error;
    });
    const outcome = String(result?.outcome || '').trim().toLowerCase();
    if (!DIRECT_IMAGE_OUTCOMES.includes(outcome)) {
      throw new Error('Image operation returned an invalid outcome');
    }
    return { via: 'operation', outcome, usage: result?.usage || null };
  }

  const qwen = isQwenRow(message);
  const label = directImageProviderLabel(message);
  const requestedModel = isAutoModel(message?.model) ? '' : String(message?.model || '').trim();
  const directModel = String(message?.providerModel || requestedModel || (qwen ? QWEN_IMAGE_DEFAULT_MODEL : message?.model) || '').trim();
  const prompt = String(message?.text || '').trim();
  // Nothing was sent: a note, not a requeue that fails the same way.
  if (!directModel) throw imageTerminalError(`${label} image request is missing model`, { imageCode: 'image-request-invalid' });
  if (!prompt) throw imageTerminalError(`${label} image request is missing prompt`, { imageCode: 'image-request-invalid' });
  await api('POST', '/api/activity', {
    messageId: message.id,
    conversationId: message.conversationId,
    mode: message.relayMode || 'agent',
    text: `Calling ${label} image API directly (${directModel})`,
    ...(message.attemptId ? { attemptId: message.attemptId } : {}),
  }).catch(() => {});
  let directResult;
  try {
    directResult = await api('POST', qwen ? '/api/images/generate' : '/api/openai/images/generate', {
      ...(qwen ? { provider: 'qwen' } : {}),
      messageId: message.id,
      conversationId: message.conversationId,
      model: directModel,
      prompt,
      ...directImageOptions(message),
      attachments: Array.isArray(message?.attachments) ? message.attachments : [],
    }, requestOptions);
  } catch (error) {
    // The relay answered with its note (it retried what could pass), or the
    // call to the relay itself broke off while the provider may have been working.
    // `relayProcessing`: the provider answered 2xx and the relay could not
    // process the reply; the generation is billed.
    const relayProcessing = error?.body?.relayProcessing === true;
    const note = String(error?.body?.error || '').trim();
    if (error?.status) {
      throw imageTerminalError(note || `${label} image request failed: ${error?.detail || `HTTP ${error.status}`}`, {
        imageCode: error?.body?.code || (relayProcessing ? 'image-reply-unprocessed' : 'image-provider-rejected'),
        status: error.status,
        // The relay's detail (a network error's code), not its note again.
        detail: error?.body?.detail || null,
        relayProcessing,
      });
    }
    throw imageTerminalError(
      `The relay did not finish the image request (${error?.message || 'connection error'}); the request may have been billed; retry the message.`,
      { imageCode: 'image-provider-no-answer', detail: error?.message || null },
    );
  }
  const generatedImages = Array.isArray(directResult?.generatedImages) ? directResult.generatedImages : [];
  if (!generatedImages.length) {
    throw imageTerminalError(`${label} image API returned no images. The generation may have been billed; the message was not retried.`, {
      imageCode: 'image-reply-unprocessed',
      relayProcessing: true,
    });
  }
  const model = String(directResult?.model || directModel).trim() || directModel;
  const usage = directResult?.usage || null;
  // The relay's note when the first try may have been billed as well.
  const note = String(directResult?.note || '').trim();
  try {
    await api('POST', '/api/response', {
      messageId: message.id,
      conversationId: message.conversationId,
      text: '',
      generatedImages,
      model,
      modelOrigin: isAutoModel(message?.model) ? 'auto' : 'manual',
      // What the provider counted for this request, for the cost booking.
      ...(usage ? { imageUsage: usage } : {}),
      ...(note ? { imageNote: note } : {}),
      ...responseFields,
    });
  } catch (error) {
    // The images are billed; a requeue would pay for them again.
    throw imageTerminalError(
      `The images ${label} returned could not be saved (${error?.detail || error?.message || 'unknown error'}). The generation was billed; the message was not retried.`,
      { imageCode: 'image-finalization-uncertain', status: error?.status, detail: error?.detail || null, relayProcessing: true },
    );
  }
  return { via: 'direct', outcome: 'completed', imageCount: generatedImages.length, model, usage };
}

/** The old name of runDirectImageTurn (OpenAI rows only called it). */
export const runDirectOpenAIImageTurn = runDirectImageTurn;

/**
 * The worker side of one image row, shared by the Copilot workers and the
 * image-only worker. With an image operation the relay's execute route
 * publishes the reply or the failure itself; without one runDirectImageTurn
 * publishes the reply, and any failure of the request is published here as
 * the row's failure, never requeued: the relay already retried it once, and
 * a second run is billed again. Only an execute call that did not get
 * through requeues the row (the route refuses to send an operation's request
 * twice).
 *
 * `publishResponse(message, { text, model, terminalError })` is the worker's
 * own reply path (its kept posts); `attemptFields(message)` the attempt fence
 * of every write; `requeueFields(message)` what a requeue adds (the turn
 * start reporter's). `onChange()` runs when a row starts and ends (the
 * worker's activity clock). `running` holds the rows in flight, by id.
 */
export function createDirectImageTurnRunner({
  api,
  publishResponse,
  attemptFields = (message) => (message?.attemptId ? { attemptId: message.attemptId } : {}),
  requeueFields = () => ({}),
  onChange = () => {},
  dbg = () => {},
} = {}) {
  const running = new Map();

  async function run(message) {
    const id = String(message?.id || '');
    running.set(id, message);
    onChange();
    try {
      const result = await runDirectImageTurn({
        api,
        message,
        // An edit can take minutes, longer than fetch waits for headers.
        requestOptions: { longCall: true },
        responseFields: attemptFields(message),
      });
      dbg('image turn', message.id, result.via, result.outcome);
    } catch (error) {
      if (isImageTerminalError(error)) {
        // The relay's note and code (the ones its image operation uses for
        // the same cases); an older relay names no code.
        const code = error.imageCode
          || (error.relayProcessing === true ? 'image-reply-unprocessed' : 'image-provider-rejected');
        dbg('image turn failed', message.id, code, error.message);
        await publishResponse(message, {
          text: error.message,
          model: null,
          terminalError: {
            kind: 'openai-image-failed',
            code,
            stableCode: code,
            message: error.message,
            ...(error.detail ? { detail: String(error.detail) } : {}),
            failedAt: new Date().toISOString(),
            queueMessageId: id || null,
          },
        });
      } else {
        dbg('image turn failed; requeueing', message.id, error?.message || String(error));
        await api('POST', '/api/requeue', { messageId: message.id, ...attemptFields(message), ...requeueFields(message) }).catch(() => {});
      }
    } finally {
      running.delete(id);
      onChange();
    }
    return true;
  }

  return { run, running };
}
