import { agentMayAct, refuseOtherSession } from '../services/relay-principal.mjs';
import fs from 'fs';
import path from 'path';
import { serveFileWithRangeSupport } from '../services/file-serving.mjs';
import { stripRemotePromptHeader } from '../../shared/remote-relay-contract.mjs';
import { validateOpenAIImageOptions } from '../../shared/openai-image-options.mjs';
import { OPENAI_IMAGE_PARTIALS_DIR } from '../../shared/openai-image-previews.mjs';
import { OPENAI_IMAGE_DAILY_CAP_REACHED_CODE, OPENAI_IMAGE_USAGE_PATH } from '../../shared/openai-image-spend.mjs';
import { openAIImageCapRefusalText, openAIImageTryRunId, qwenImageCapRefusalText } from '../services/openai-image-spend-service.mjs';
import { QWEN_IMAGE_DAILY_CAP_REACHED_CODE, QWEN_IMAGE_USAGE_FIELD } from '../../shared/qwen-image-spend.mjs';
import { QWEN_PROVIDER_TYPE } from '../../shared/qwen-image.mjs';
import { createLocalRequestCheck } from '../services/request-boundary.mjs';
import { createOpenAIImagePreviewTurns } from '../services/openai-image-preview-turns.mjs';
import { createImageRequestRunner, imageRequestRefusal, imageResumedRunId } from '../services/image-request-runner.mjs';
import {
  OPENAI_IMAGE_EDIT_TIMEOUT_MS,
  OPENAI_IMAGE_GENERATE_TIMEOUT_MS,
  createOpenAIImageAdapter,
} from '../services/image-provider-openai.mjs';
import {
  QWEN_IMAGE_TASK_TIMEOUT_MS,
  createQwenImageAdapter,
  isQwenImageRequestBody,
  normalizeQwenImageGenerateRequestBody,
} from '../services/image-provider-qwen.mjs';
import { delay, resolveGeneratedImageReadPath } from './messages-helpers.mjs';

// The image routes of the message API: a generated image's content, the
// partial previews of a running image turn, today's image spend, and the
// provider image request of an image turn (the execute route of an image
// operation, and the generate route for a row without one). The request
// itself runs in services/image-request-runner.mjs with the provider's
// adapter: OpenAI's (services/image-provider-openai.mjs) or Qwen's
// (services/image-provider-qwen.mjs), each with its own cap.

// The adapter's helpers, still reached through this module.
export {
  OPENAI_IMAGE_EDIT_TIMEOUT_MS,
  OPENAI_IMAGE_GENERATE_TIMEOUT_MS,
  addOpenAIImageUsage,
  buildOpenAIImageRequestFields,
  classifyOpenAIImageFetchError,
  normalizeOpenAIImageApiGeneratedImages,
  normalizeOpenAIImageUsage,
  resolveOpenAIImageEditAttachment,
  resolveOpenAIImageEditAttachments,
} from '../services/image-provider-openai.mjs';

// The pause before the one retry of a request that may pass the second time.
const OPENAI_IMAGE_RETRY_DELAY_MS = 2_000;

/**
 * The body of one image request (the generate route's, or the one the
 * execute route builds from an operation), checked against the model's
 * family. `n` is the count; size and quality "auto" pass and are left out
 * for a dall-e model when the request is built. A prompt that came from an
 * agent on another relay loses its "[Remote prompt from …]" header: OpenAI
 * would draw it.
 */
export function normalizeOpenAIImageGenerateRequestBody(rawBody) {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};
  const messageId = String(body.messageId || '').trim();
  const conversationId = String(body.conversationId || '').trim();
  const model = String(body.model || '').trim();
  const prompt = stripRemotePromptHeader(String(body.prompt || '')).trim();
  if (!messageId) throw new Error('Missing messageId');
  if (!conversationId) throw new Error('Missing conversationId');
  if (!model) throw new Error('Missing model');
  if (!prompt) throw new Error('Missing prompt');

  const legacySize = String(body.size ?? '').trim().toLowerCase();
  const checked = validateOpenAIImageOptions({
    size: legacySize === 'default' || legacySize === 'long_context' ? 'auto' : body.size,
    quality: body.quality,
    count: body.n,
    output_format: body.output_format,
    background: body.background,
  }, { model, field: 'image' });
  if (!checked.ok) throw new Error(checked.error);

  const attachments = body.attachments;
  if (attachments !== undefined && !Array.isArray(attachments)) {
    throw new Error('attachments must be an array when provided');
  }

  return {
    messageId,
    conversationId,
    model,
    prompt,
    n: checked.values.count,
    size: checked.values.size,
    quality: checked.values.quality,
    output_format: checked.values.output_format,
    background: checked.values.background,
    attachments: Array.isArray(attachments) ? attachments : [],
  };
}

export const OPENAI_IMAGE_INTERRUPTED_NOTE = 'The relay was interrupted while OpenAI was working on the image; the request may have been billed; retry the message.';
export const OPENAI_IMAGE_REPEATED_NOTE = 'This image request was already sent to OpenAI once and was not sent again; the first request may have been billed; retry the message.';
// The reply's note of an image turn: the intake's lines (a preset field the
// model does not take) and the runner's (a first try that may be billed).
function imageReplyNote(intakeNotes, runnerNote) {
  const lines = Array.isArray(intakeNotes) ? intakeNotes.map((line) => String(line || '').trim()).filter(Boolean) : [];
  return [...lines, String(runnerNote || '').trim()].filter(Boolean).join(' ');
}
export const QWEN_IMAGE_INTERRUPTED_NOTE = 'The relay was interrupted while it sent the image request to Qwen Image; the request may have been billed; retry the message.';
export const QWEN_IMAGE_REPEATED_NOTE = 'This image request was already sent to Qwen Image once and was not sent again; the first request may have been billed; retry the message.';
const isQwenProvider = (provider) => String(provider || '').trim().toLowerCase() === QWEN_PROVIDER_TYPE;
const interruptedNoteFor = (provider) => (isQwenProvider(provider) ? QWEN_IMAGE_INTERRUPTED_NOTE : OPENAI_IMAGE_INTERRUPTED_NOTE);
const repeatedNoteFor = (provider) => (isQwenProvider(provider) ? QWEN_IMAGE_REPEATED_NOTE : OPENAI_IMAGE_REPEATED_NOTE);
// The guidance under every image failure note: the note itself says what to do.
const OPENAI_IMAGE_FAILURE_GUIDANCE = 'If this keeps failing, include the error code when you report it.';

// The file system the partial preview route serves through: its open
// follows no link.
const PARTIAL_PREVIEW_FS = Object.freeze({
  ...fs,
  openSync: (file) => fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)),
});

/** The `terminalError` /api/response gets for a failed image request. */
function openAIImageTerminalError(result) {
  return {
    code: result.code,
    message: String(result.error || 'Image operation failed').slice(0, 500),
    ...(result.detail ? { detail: String(result.detail).slice(0, 500) } : {}),
    guidance: OPENAI_IMAGE_FAILURE_GUIDANCE,
    retryable: false,
  };
}

export function registerGeneratedImageContentRoute(app, deps) {
  const {
    auth,
    db,
    parseAttachments,
    hydrateAttachment,
    resolveSessionStateRoot,
  } = deps;

  const getMessageAttachmentsByConversation = db.prepare(`
    SELECT attachments
    FROM messages
    WHERE id = ? AND conversation_id = ?
    LIMIT 1
  `);

  app.get('/api/generated-image/:conversationId/:messageId/:imageId/content', auth, (req, res) => {
    const conversationId = String(req.params.conversationId || '').trim();
    const messageId = String(req.params.messageId || '').trim();
    const imageId = String(req.params.imageId || '').trim();
    if (!conversationId || !messageId || !imageId) {
      return res.status(400).json({ error: 'Invalid generated image reference' });
    }
    const messageRow = getMessageAttachmentsByConversation.get(messageId, conversationId);
    if (!messageRow) return res.status(404).json({ error: 'Generated image not found' });
    const attachments = parseAttachments(messageRow.attachments).map(hydrateAttachment).filter(Boolean);
    const attachment = attachments.find((entry) => {
      const generatedImage = entry?.generatedImage && typeof entry.generatedImage === 'object'
        ? entry.generatedImage
        : null;
      return String(generatedImage?.imageId || '').trim() === imageId;
    });
    if (!attachment) return res.status(404).json({ error: 'Generated image not found' });
    const generatedImage = attachment.generatedImage;
    const filePath = resolveGeneratedImageReadPath({
      resolveSessionStateRoot,
      sessionId: generatedImage?.sessionId,
      relativePath: generatedImage?.relativePath,
    });
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Generated image file missing' });
    }
    let stat = null;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return res.status(404).json({ error: 'Generated image file missing' });
    }
    if (!stat.isFile()) return res.status(404).json({ error: 'Generated image file missing' });
    return serveFileWithRangeSupport(req, res, filePath, {
      size: stat.size,
      contentType: String(attachment.type || 'application/octet-stream').trim() || 'application/octet-stream',
    }, {
      safeName: path.basename(filePath).replace(/"/g, ''),
    });
  });

}

// Registers the image routes; returns imageTurnRequeueStop for /api/requeue
// and imagePreviews, the one instance the output routes and /api/requeue
// share. `imageSpend` is the message routes' own instance, `qwenImageSpend`
// the Qwen one (its own cap).
export function registerMessagesImageRoutes(app, deps, { imageSpend, qwenImageSpend = null, bind }) {
  const {
    auth,
    io,
    db,
    stmts,
    config,
    // `(conversationId) => token`: an agent token for one conversation, for
    // the relay's own call back into /api/response (an image operation).
    mintAgentToken = () => '',
    uuidv4,
    ts,
    MAX_UPLOAD_BYTES,
    MAX_UPLOAD_ATTACHMENTS,
    uploadsDir,
    uploadReadDirs = [uploadsDir],
    remotePath,
    uploadPathForSha,
    touchCli,
    parseAttachments,
    getOpenAIProviderSettings = () => ({ enabled: false, model: '' }),
    // Qwen's settings (qwen-provider-settings.mjs): whether its key is saved.
    qwenSettingsService = null,
    isTrulyLocalRequest = createLocalRequestCheck().isTrulyLocal,
    // The pause before the one retry of an OpenAI image request.
    openAIImageRetryDelayMs = OPENAI_IMAGE_RETRY_DELAY_MS,
    resolveSessionStateRoot,
    // How long the partial previews of an image request that ended wait for
    // the turn's end (services/openai-image-preview-turns.mjs).
    openAIImagePreviewLeftoverMs,
    // The Qwen adapter's fetch, pause and clock (tests; the defaults are
    // the global fetch, a timer and Date.now).
    qwenImageFetch = null,
    qwenImageSleep = null,
    qwenImageNow = null,
    sameConversation,
  } = deps;

  // The partial previews of the running image turns: files beside the
  // turn's final images, events to the owner's clients (every socket is the
  // owner's: share views read over HTTP and have none).
  const imagePreviews = createOpenAIImagePreviewTurns({
    resolveSessionStateRoot,
    sessionIdFor: (conversationId) => String(stmts.getConvAnyStatus?.get?.(conversationId)?.sdk_session_id || '').trim() || conversationId,
    emit: (event, payload) => io?.emit?.(event, payload),
    ...(openAIImagePreviewLeftoverMs !== undefined ? { leftoverMs: openAIImagePreviewLeftoverMs } : {}),
  });

  // Image operations whose OpenAI request runs in this process, and the
  // direct image requests (no operation) this process sent, by queue
  // message: a second run of either would be billed again.
  const executingImageOperations = new Set();
  const dispatchedImageMessages = new Map();
  const DISPATCHED_IMAGE_MESSAGES_MAX = 500;
  const openAIImageTimeoutFromConfig = (key, fallback) => (Number(config?.[key]) > 0 ? Number(config[key]) : fallback);
  const openAIImageGenerateTimeoutMs = openAIImageTimeoutFromConfig('openaiImageGenerateTimeoutMs', OPENAI_IMAGE_GENERATE_TIMEOUT_MS);
  const openAIImageEditTimeoutMs = openAIImageTimeoutFromConfig('openaiImageEditTimeoutMs', OPENAI_IMAGE_EDIT_TIMEOUT_MS);
  const qwenImageTaskTimeoutMs = openAIImageTimeoutFromConfig('qwenImageTaskTimeoutMs', QWEN_IMAGE_TASK_TIMEOUT_MS);

  // A partial preview of a running image turn, for the owner's clients
  // only: only a file the turn wrote and still has is served (no path is
  // built from the request), never through a share link, and gone with the
  // turn.
  app.get(`/api/generated-image/:conversationId/:messageId/${OPENAI_IMAGE_PARTIALS_DIR}/:fileName`, auth, (req, res) => {
    const file = imagePreviews.partialFile({
      conversationId: String(req.params.conversationId || '').trim(),
      messageId: String(req.params.messageId || '').trim(),
      fileName: String(req.params.fileName || '').trim(),
    });
    // lstat: a link put in the turn's partials folder is not followed.
    let stat = null;
    try {
      stat = file ? fs.lstatSync(file.path) : null;
    } catch {}
    if (!stat?.isFile()) return res.status(404).json({ error: 'Preview not found' });
    return serveFileWithRangeSupport(req, res, file.path, { size: stat.size, contentType: file.mime }, {
      safeName: path.basename(file.path).replace(/"/g, ''),
      // And the open itself refuses a link swapped in after the lstat (POSIX;
      // Windows has no O_NOFOLLOW, the lstat is the guard there).
      fsImpl: PARTIAL_PREVIEW_FS,
    });
  });

  // The pipeline step whose prompt this is (a running image step names its
  // queue message in handler_json): `{ runId, stepId }`, or null.
  let pipelineStepSql = null;
  function pipelineStepOf(conversationId, messageId) {
    if (!db || !conversationId || !messageId) return null;
    try {
      pipelineStepSql ??= db.prepare(`SELECT id, run_id FROM pipeline_steps WHERE conversation_id = ? AND state = 'running' AND superseded_at IS NULL
        AND EXISTS (SELECT 1 FROM json_each(handler_json, '$.__executor.queueMessageIds') WHERE value = ?) LIMIT 1`);
      const row = pipelineStepSql.get(String(conversationId), String(messageId));
      return row ? { runId: row.run_id, stepId: row.id } : null;
    } catch {
      return null;
    }
  }

  function noteDispatchedImageMessage(messageId) {
    dispatchedImageMessages.delete(messageId);
    dispatchedImageMessages.set(messageId, { at: Date.now(), running: true });
    while (dispatchedImageMessages.size > DISPATCHED_IMAGE_MESSAGES_MAX) {
      dispatchedImageMessages.delete(dispatchedImageMessages.keys().next().value);
    }
    return dispatchedImageMessages.get(messageId);
  }

  // The OpenAI image request of one turn (services/image-request-runner.mjs
  // with the OpenAI adapter): every option and every input image, a
  // timeout per try (generate / edit), one retry with the same
  // Idempotency-Key, the daily cap before each try and its booking after.
  const openAIImageAdapter = createOpenAIImageAdapter({
    getSettings: getOpenAIProviderSettings,
    maxImages: MAX_UPLOAD_ATTACHMENTS,
    maxImageBytes: MAX_UPLOAD_BYTES,
    uploadsDir,
    uploadReadDirs,
    resolveSessionStateRoot,
    generateTimeoutMs: openAIImageGenerateTimeoutMs,
    editTimeoutMs: openAIImageEditTimeoutMs,
    ts,
  });
  const imageRequestRunner = createImageRequestRunner({
    imageSpend,
    tryRunId: openAIImageTryRunId,
    capCode: OPENAI_IMAGE_DAILY_CAP_REACHED_CODE,
    capRefusalText: openAIImageCapRefusalText,
    imagePreviews,
    pipelineStepOf,
    retryDelayMs: openAIImageRetryDelayMs,
    delay,
    ts,
  });
  function runOpenAIImageRequest(requestBody, options = {}) {
    return imageRequestRunner.runImageRequest(openAIImageAdapter, requestBody, options);
  }

  // The Qwen image request of one turn: the async task API (create, poll,
  // download), Qwen's own cap and spend service. The runner's one retry
  // covers a rate limit or a send that made no task.
  const qwenImageAdapter = createQwenImageAdapter({
    resolveSettings: () => qwenSettingsService?.resolveImageSettings?.()
      || { ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Qwen Image is not set up on this relay' },
    uploadsDir,
    uploadReadDirs,
    resolveSessionStateRoot,
    taskTimeoutMs: qwenImageTaskTimeoutMs,
    ...(qwenImageFetch ? { fetchImpl: qwenImageFetch } : {}),
    ...(qwenImageSleep ? { sleep: qwenImageSleep } : {}),
    ...(qwenImageNow ? { now: qwenImageNow } : {}),
    ts,
  });
  const qwenImageRequestRunner = qwenImageSpend ? createImageRequestRunner({
    imageSpend: qwenImageSpend,
    tryRunId: openAIImageTryRunId,
    capCode: QWEN_IMAGE_DAILY_CAP_REACHED_CODE,
    capRefusalText: qwenImageCapRefusalText,
    imagePreviews,
    pipelineStepOf,
    retryDelayMs: openAIImageRetryDelayMs,
    delay,
    ts,
  }) : null;
  function runQwenImageRequest(requestBody, options = {}) {
    if (!qwenImageRequestRunner) {
      return Promise.resolve(imageRequestRefusal(503, 'IMAGE_PROVIDER_NOT_CONFIGURED', 'Qwen Image spend is not set up on this relay'));
    }
    return qwenImageRequestRunner.runImageRequest(qwenImageAdapter, requestBody, options);
  }
  const spendFor = (provider) => (isQwenProvider(provider) ? qwenImageSpend : imageSpend);

  // Today's OpenAI image spend against the daily cap (the Check Usage card,
  // the banner, a paired relay's check before create_session); with
  // `?conversationId=` also that chat's. The Qwen spend against its own cap
  // rides along as `qwen` (shared/qwen-image-spend.mjs); the top level stays
  // OpenAI's, which older readers take as the whole answer.
  app.get(OPENAI_IMAGE_USAGE_PATH, auth, (req, res) => {
    const conversationId = String(req.query?.conversationId || '').trim().slice(0, 200) || null;
    try {
      const state = imageSpend.buildState({ conversationId });
      if (!qwenImageSpend) return res.json(state);
      let qwenConfigured = false;
      try { qwenConfigured = qwenSettingsService?.getSettings?.()?.configured === true; } catch {}
      // `configured`: whether a Qwen key is saved (the `usage` entry shows only then, or with spend).
      return res.json({ ...state, [QWEN_IMAGE_USAGE_FIELD]: { ...qwenImageSpend.buildState({ conversationId }), configured: qwenConfigured } });
    } catch (error) {
      return res.status(500).json({ error: `Image spend could not be read: ${error?.message || error}` });
    }
  });

  /**
   * An image attempt the recovery found cut off while its request ran
   * ('started', now 'uncertain'): it may have been billed, so its estimate
   * is booked as image:<attemptId>:recovered, unless a try of that attempt
   * was booked already.
   */
  function bookRecoveredImageAttempt(operation, attempt, { runId = '' } = {}) {
    if (!operation || !attempt?.id) return;
    let parameters = {};
    try {
      parameters = JSON.parse(operation.parameters_json || '{}') || {};
    } catch {}
    let inputImages = operation.parent_node_id ? 1 : 0;
    if (!operation.parent_node_id) {
      try {
        inputImages = (stmts.listAssets?.all?.(operation.id) || []).length;
      } catch {}
    }
    try {
      spendFor(operation.provider)?.bookRecovered?.({
        conversationId: operation.conversation_id,
        turnId: operation.queue_message_id,
        attemptId: attempt.id,
        model: operation.selected_image_model,
        startedAt: attempt.started_at,
        request: { size: parameters.size, quality: parameters.quality, count: parameters.count ?? 1, inputImages },
        ...(runId ? { runId } : {}),
      });
    } catch (error) {
      console.warn(`[${ts()}] IMAGE_OP  the estimate of attempt=${attempt.id} was not booked: ${error?.message || error}`);
    }
  }

  /**
   * Why a queue row may not go back to pending (/api/requeue): `{ running:
   * true }` while its image request runs in this process, `{ failure }`
   * (a terminalError) once its request went to OpenAI, or null for a row
   * whose request was never sent (requeueing it bills nothing).
   */
  function imageTurnRequeueStop(queueRow) {
    const operationId = String(queueRow?.image_operation_id || '').trim();
    if (operationId) {
      if (executingImageOperations.has(operationId)) return { running: true };
      const attempt = stmts.getLatestAttempt?.get?.(operationId) || null;
      if (!attempt) return null;
      // A Qwen task that was created before the cut: the row goes back to
      // pending, and its next execute polls that task (no second one).
      if (attempt.status === 'started' && isQwenProvider(attempt.provider) && String(attempt.provider_request_id || '').trim()) return null;
      if (attempt.status === 'started') {
        const operation = stmts.getOperation?.get?.(operationId);
        const interruptedNote = interruptedNoteFor(operation?.provider || attempt.provider);
        stmts.finishAttempt.run({
          id: attempt.id,
          status: 'uncertain',
          providerRequestId: null,
          providerConversationId: null,
          providerResponseId: null,
          httpStatus: null,
          errorCode: 'IMAGE_ATTEMPT_INTERRUPTED',
          errorMessage: interruptedNote,
          completedAt: new Date().toISOString(),
        });
        bookRecoveredImageAttempt(operation, attempt);
        return { failure: { code: 'IMAGE_ATTEMPT_INTERRUPTED', message: interruptedNote, guidance: OPENAI_IMAGE_FAILURE_GUIDANCE } };
      }
      return {
        failure: {
          code: String(attempt.error_code || '').trim() || 'IMAGE_ATTEMPT_REPEATED',
          message: String(attempt.error_message || '').trim() || repeatedNoteFor(attempt.provider),
          guidance: OPENAI_IMAGE_FAILURE_GUIDANCE,
        },
      };
    }
    const dispatched = dispatchedImageMessages.get(String(queueRow?.id || ''));
    if (!dispatched) return null;
    if (dispatched.running) return { running: true };
    return { failure: { code: 'IMAGE_ATTEMPT_REPEATED', message: OPENAI_IMAGE_REPEATED_NOTE, guidance: OPENAI_IMAGE_FAILURE_GUIDANCE } };
  }

  // Called by the relay's own worker on this machine; nothing that came in
  // through a proxy or the tunnel may start a provider image request.
  // The request runs in this process (runOpenAIImageRequest): its timeout
  // and its one retry are the only ones. A failure ends the row with a note,
  // never with a requeue: a requeued image turn was billed again.
  app.post('/api/image-operations/:operationId/execute', auth, async (req, res) => {
    if (!isTrulyLocalRequest(req)) {
      return res.status(403).json({ error: 'Image operation execution is reachable from this machine only' });
    }
    const operationId = String(req.params.operationId || '').trim();
    const operation = operationId ? stmts.getOperation?.get(operationId) : null;
    if (!operation) return res.status(404).json({ error: 'Image operation not found' });
    if (!agentMayAct(req, operation.conversation_id, sameConversation)) return refuseOtherSession(res);

    const committedNodes = stmts.listNodesForOperation?.all(operationId) || [];
    if (committedNodes.length) {
      return res.json({ ok: true, outcome: 'completed', operationId, nodeCount: committedNodes.length });
    }
    const queueRow = stmts.findQById.get(operation.queue_message_id);
    if (!queueRow || queueRow.image_operation_id !== operationId) {
      return res.status(409).json({ error: 'Image operation queue linkage is unavailable' });
    }
    // Delivered again while its request still runs here (a worker that
    // died and came back): that run finishes the row.
    if (executingImageOperations.has(operationId)) {
      return res.status(202).json({ ok: true, outcome: 'executing', operationId });
    }

    const now = new Date().toISOString();
    const qwen = isQwenProvider(operation.provider);
    const interruptedNote = interruptedNoteFor(operation.provider);
    const repeatedNote = repeatedNoteFor(operation.provider);
    // The relay calls itself as that conversation's agent: an agent token
    // minted for it, never the owner token.
    const selfHeaders = {
      Authorization: `Bearer ${mintAgentToken(operation.conversation_id)}`,
      'Content-Type': 'application/json',
    };
    const selfBaseUrl = `http://127.0.0.1:${config.port}`;
    const publishFailure = async (terminalError) => {
      // `terminalError` is the field /api/response reads; under any other
      // name the failure was refused as an empty reply and the row stayed
      // processing until the relay recovered and re-ran it.
      const response = await fetch(`${selfBaseUrl}${remotePath}/api/response`, {
        method: 'POST',
        headers: selfHeaders,
        body: JSON.stringify({
          messageId: operation.queue_message_id,
          conversationId: operation.conversation_id,
          terminalError,
        }),
      }).catch(() => null);
      if (!response?.ok) {
        console.warn(`[${ts()}] IMAGE_OP  failed to publish the failure of operation=${operationId}`);
      }
    };
    const acquireAttempt = db.transaction(() => {
      const current = stmts.getLatestAttempt.get(operationId);
      // A Qwen task created before a restart (nothing runs it here): polled
      // again under the same attempt, never sent a second time.
      if (qwen && current?.status === 'started' && String(current.provider_request_id || '').trim()) {
        return { acquired: true, attempt: current, resumeTaskId: String(current.provider_request_id).trim() };
      }
      if (current?.status === 'started') {
        const attemptStartedAt = Date.parse(current.started_at);
        const queueProcessingAt = Date.parse(queueRow.processing_at);
        const recoveredAfterAttempt = Number.isFinite(attemptStartedAt)
          && Number.isFinite(queueProcessingAt)
          && queueProcessingAt > attemptStartedAt + 1_000;
        if (!recoveredAfterAttempt) return { acquired: false, attempt: current };
        stmts.finishAttempt.run({
          id: current.id,
          status: 'uncertain',
          providerRequestId: null,
          providerConversationId: null,
          providerResponseId: null,
          httpStatus: null,
          errorCode: 'IMAGE_ATTEMPT_INTERRUPTED',
          errorMessage: interruptedNote,
          completedAt: now,
        });
        return { acquired: false, attempt: current, stale: true };
      }
      // An attempt that ended: its note was published, or publishing it
      // failed and the row came back. Either way the request is not sent
      // again.
      if (current) return { acquired: false, attempt: current, finished: true };
      const attempt = {
        id: `img_attempt_${uuidv4()}`,
        operationId,
        attemptNumber: 1,
        provider: operation.provider,
        capabilitySnapshotJson: JSON.stringify({
          executionMode: operation.execution_mode,
          endpoint: 'images',
        }),
        startedAt: now,
      };
      stmts.insertAttempt.run(attempt);
      return { acquired: true, attempt: stmts.getLatestAttempt.get(operationId) };
    });
    const acquired = acquireAttempt();
    if (acquired.stale) {
      bookRecoveredImageAttempt(operation, acquired.attempt);
      await publishFailure({
        code: 'IMAGE_ATTEMPT_INTERRUPTED',
        message: interruptedNote,
        guidance: OPENAI_IMAGE_FAILURE_GUIDANCE,
        retryable: false,
      });
      return res.status(409).json({
        ok: false,
        outcome: 'uncertain',
        operationId,
        code: 'IMAGE_ATTEMPT_INTERRUPTED',
        error: interruptedNote,
      });
    }
    if (acquired.finished) {
      const earlier = acquired.attempt;
      const message = String(earlier.error_message || '').trim() || repeatedNote;
      const code = String(earlier.error_code || '').trim() || 'IMAGE_ATTEMPT_REPEATED';
      await publishFailure({ code, message, guidance: OPENAI_IMAGE_FAILURE_GUIDANCE, retryable: false });
      return res.status(409).json({
        ok: false,
        outcome: ['failed_terminal', 'failed_retryable'].includes(earlier.status) ? 'terminal' : 'uncertain',
        operationId,
        code,
        error: message,
      });
    }
    if (!acquired.acquired) {
      return res.status(202).json({ ok: true, outcome: 'executing', operationId });
    }

    executingImageOperations.add(operationId);
    try {
      const finishAttempt = (result) => {
        stmts.finishAttempt.run({
          id: acquired.attempt.id,
          // A request that never reached OpenAI (unreachable, or stopped by
          // the daily cap before it was sent) closes as retryable: nothing
          // was billed, and the recovery books nothing for it.
          status: result.outcome === 'uncertain'
            ? 'uncertain'
            : ((result.code === 'IMAGE_PROVIDER_UNREACHABLE' || ((result.code === OPENAI_IMAGE_DAILY_CAP_REACHED_CODE || result.code === QWEN_IMAGE_DAILY_CAP_REACHED_CODE) && !result.sent))
              ? 'failed_retryable'
              : 'failed_terminal'),
          // A Qwen task id (null keeps what the attempt has).
          providerRequestId: result.providerRequestId || null,
          providerConversationId: null,
          providerResponseId: null,
          httpStatus: result.upstreamStatus || null,
          errorCode: result.code,
          errorMessage: String(result.error || '').slice(0, 500),
          completedAt: new Date().toISOString(),
        });
      };
      // Whether the run reached the provider's task (a resume polled it).
      let polled = false;
      const fail = async (result) => {
        // A resumed Qwen task the run never polled (the key or workspace
        // went away in the restart, the inputs no longer resolve): the task
        // exists and may have billed, so the attempt closes as uncertain and
        // books its estimate under the resumed run id.
        if (acquired.resumeTaskId && !polled && !(Number(result.tries) > 0)) {
          console.warn(`[${ts()}] IMAGE_OP  the resumed task of attempt=${acquired.attempt.id} was not polled: ${result.code}`);
          finishAttempt({
            outcome: 'uncertain',
            code: 'IMAGE_ATTEMPT_INTERRUPTED',
            error: `${interruptedNote} (${String(result.error || result.code || '').slice(0, 200)})`,
            providerRequestId: null,
            upstreamStatus: null,
          });
          bookRecoveredImageAttempt(operation, acquired.attempt, { runId: imageResumedRunId(acquired.attempt.id) });
          await publishFailure({
            code: 'IMAGE_ATTEMPT_INTERRUPTED',
            message: interruptedNote,
            guidance: OPENAI_IMAGE_FAILURE_GUIDANCE,
            retryable: false,
          });
          return res.status(409).json({
            ok: false,
            outcome: 'uncertain',
            operationId,
            code: 'IMAGE_ATTEMPT_INTERRUPTED',
            error: interruptedNote,
          });
        }
        finishAttempt(result);
        await publishFailure(openAIImageTerminalError(result));
        return res.status(409).json({
          ok: false,
          outcome: result.outcome,
          operationId,
          code: result.code,
          error: result.error,
          ...(result.usage ? { usage: result.usage } : {}),
        });
      };

      const requestAttachments = [];
      if (operation.parent_node_id) {
        const parentNode = stmts.getNode.get(operation.parent_node_id);
        const parentMessage = parentNode
          ? db.prepare(`SELECT attachments FROM messages WHERE id = ?`).get(parentNode.assistant_message_id)
          : null;
        const parentAttachment = parseAttachments(parentMessage?.attachments).find((attachment) => (
          String(attachment?.generatedImage?.imageId || '').trim() === parentNode?.attachment_image_id
        ));
        const generatedImage = parentAttachment?.generatedImage;
        const parentPath = resolveGeneratedImageReadPath({
          resolveSessionStateRoot,
          sessionId: generatedImage?.sessionId,
          relativePath: generatedImage?.relativePath,
        });
        if (!parentPath) {
          return await fail({
            ...imageRequestRefusal(400, 'IMAGE_PARENT_UNAVAILABLE', 'The parent generated image is unavailable'),
            upstreamStatus: 400,
          });
        }
        requestAttachments.push({
          name: parentAttachment.name,
          type: parentAttachment.type,
          path: parentPath,
        });
      } else {
        // In the order they were attached: the first is the base image.
        for (const asset of stmts.listAssets.all(operationId)) {
          requestAttachments.push({
            name: asset.original_name || 'reference-image',
            type: asset.media_type,
            path: uploadPathForSha(asset.content_sha256),
          });
        }
      }

      // {size, quality, count, output_format, background}; any may be
      // missing, count is 1 then.
      let parameters = {};
      try {
        parameters = JSON.parse(operation.parameters_json || '{}') || {};
      } catch {}
      let requestBody;
      try {
        const fields = {
          messageId: operation.queue_message_id,
          conversationId: operation.conversation_id,
          model: operation.selected_image_model,
          prompt: operation.prompt,
          n: parameters.count ?? 1,
          size: parameters.size,
          quality: parameters.quality,
          output_format: parameters.output_format,
          background: parameters.background,
          attachments: requestAttachments,
        };
        requestBody = qwen
          ? {
            ...normalizeQwenImageGenerateRequestBody({ ...fields, prompt_extend_mode: parameters.prompt_extend_mode, seed: parameters.seed }),
            ...(acquired.resumeTaskId ? { resumeTaskId: acquired.resumeTaskId } : {}),
          }
          : normalizeOpenAIImageGenerateRequestBody(fields);
      } catch (error) {
        return await fail(imageRequestRefusal(400, 'IMAGE_REQUEST_INVALID', String(error?.message || 'Invalid image request')));
      }

      const runOptions = {
        idempotencyKey: String(operation.idempotency_key || operation.id),
        preview: { conversationId: operation.conversation_id, messageId: operation.queue_message_id },
        scopeId: acquired.attempt.id,
      };
      const result = qwen
        ? await runQwenImageRequest(requestBody, {
          ...runOptions,
          // Stored at once: a restart polls this task instead of sending another.
          onProviderRequest: (providerRequestId) => stmts.updateAttemptProviderRequest?.run?.({ id: acquired.attempt.id, providerRequestId }),
        })
        : await runOpenAIImageRequest(requestBody, runOptions);
      polled = Boolean(result.ok) || Number(result.tries) > 0;
      if (!result.ok) return await fail(result);

      let finalizeError = null;
      try {
        const finalizeResponse = await fetch(`${selfBaseUrl}${remotePath}/api/response`, {
          method: 'POST',
          headers: selfHeaders,
          body: JSON.stringify({
            messageId: operation.queue_message_id,
            conversationId: operation.conversation_id,
            text: '',
            generatedImages: result.generatedImages,
            model: result.model || operation.selected_image_model,
            // A first try that may have been billed too, and what the send
            // left out of its preset (the intake's notes): the reply says so.
            ...(imageReplyNote(parameters.notes, result.note) ? { imageNote: imageReplyNote(parameters.notes, result.note) } : {}),
          }),
        });
        const finalized = await finalizeResponse.json().catch(() => ({}));
        if (!finalizeResponse.ok) finalizeError = finalized?.error || `Image finalization failed (${finalizeResponse.status})`;
      } catch (error) {
        finalizeError = error?.message || 'Image finalization failed';
      }
      if (finalizeError) {
        return await fail({
          ok: false,
          outcome: 'uncertain',
          code: 'IMAGE_FINALIZATION_UNCERTAIN',
          error: `The images ${qwen ? 'Qwen Image' : 'OpenAI'} returned could not be saved (${finalizeError}). The generation was billed; the message was not retried.`,
          upstreamStatus: 200,
          usage: result.usage,
        });
      }
      return res.json({
        ok: true,
        outcome: 'completed',
        operationId,
        generatedImageCount: result.generatedImages.length,
        usage: result.usage,
        ...(result.note ? { note: result.note } : {}),
      });
    } finally {
      executingImageOperations.delete(operationId);
    }
  });

  // The relay's own workers call this on this machine for an image turn
  // without an image operation (a row queued elsewhere than POST
  // /api/message: schedules, subscriptions, restart resume, the usage-limit
  // pause, relay-board rows). Like the execute route it is local only:
  // through the tunnel, or with a paired relay's token, it would spend the
  // owner's money outside the queue. One request per queue message: a
  // second call for the same message is refused.
  // The adapter comes from the body's provider (else its model): a `qwen`
  // row goes to Qwen. POST /api/images/generate is the provider-neutral
  // name; the OpenAI path stays for older workers.
  const generateImages = async (req, res, { neutral = false } = {}) => {
    touchCli();
    const qwen = isQwenImageRequestBody(req.body);
    if (!isTrulyLocalRequest(req)) {
      return res.status(403).json({ error: neutral || qwen ? 'Image requests are reachable from this machine only' : 'OpenAI image requests are reachable from this machine only' });
    }

    let requestBody;
    try {
      requestBody = qwen ? normalizeQwenImageGenerateRequestBody(req.body) : normalizeOpenAIImageGenerateRequestBody(req.body);
    } catch (error) {
      return res.status(400).json({
        error: error?.message || (qwen ? 'Invalid Qwen image request' : 'Invalid OpenAI image request'),
        code: 'IMAGE_REQUEST_INVALID',
        outcome: 'terminal',
      });
    }
    if (dispatchedImageMessages.has(requestBody.messageId)) {
      return res.status(409).json({
        error: qwen ? QWEN_IMAGE_REPEATED_NOTE : OPENAI_IMAGE_REPEATED_NOTE,
        code: 'IMAGE_ATTEMPT_REPEATED',
        outcome: 'uncertain',
      });
    }

    const dispatched = noteDispatchedImageMessage(requestBody.messageId);
    // One run of the message: the claim's attempt id (a restart claims the
    // row anew), so its tries never merge into an earlier run's rows.
    // Known gap: this path (a row without an image operation) keeps no
    // attempt row, so a try a relay restart cuts off is booked nowhere; the
    // operation path's recovery books such a try as an estimate.
    // docs/providers.md says so.
    let claimId = '';
    try {
      claimId = String(stmts.findQById?.get?.(requestBody.messageId)?.attempt_id || '').trim();
    } catch {}
    const result = await (qwen ? runQwenImageRequest : runOpenAIImageRequest)(requestBody, {
      idempotencyKey: `oar-image-${requestBody.messageId}`,
      preview: { conversationId: requestBody.conversationId, messageId: requestBody.messageId },
      scopeId: claimId ? `claim_${claimId}` : '',
    });
    // A request that never reached OpenAI may be sent again.
    if (result.ok || result.sent) dispatched.running = false;
    else dispatchedImageMessages.delete(requestBody.messageId);

    if (!result.ok) {
      return res.status(result.status).json({
        error: result.error,
        code: result.code,
        outcome: result.outcome,
        upstreamStatus: result.upstreamStatus,
        ...(result.detail ? { detail: result.detail } : {}),
        ...(result.relayProcessing ? { relayProcessing: true } : {}),
      });
    }
    return res.json({
      ok: true,
      generatedImages: result.generatedImages,
      model: result.model,
      endpoint: result.endpoint,
      usage: result.usage,
      // The worker hands it to /api/response as `imageNote`.
      ...(result.note ? { note: result.note } : {}),
    });
  };
  app.post('/api/openai/images/generate', auth, bind, (req, res) => generateImages(req, res));
  app.post('/api/images/generate', auth, bind, (req, res) => generateImages(req, res, { neutral: true }));

  return { imageTurnRequeueStop, imagePreviews };
}
