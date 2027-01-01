import fs from 'fs';
import path from 'path';
import { openAIImageModelFamily, OPENAI_IMAGE_MIME_BY_FORMAT } from '../../shared/openai-image-options.mjs';
import { OPENAI_IMAGE_PARTIAL_IMAGES } from '../../shared/openai-image-previews.mjs';
import {
  SSE_EVENT_TOO_LARGE_CODE,
  interpretOpenAIImageStreamEvent,
  isEventStreamResponse,
  readSseEvents,
} from './openai-image-stream.mjs';
import { estimateOpenAIImageCost } from '../../shared/openai-image-prices.mjs';
import { scrubOpenAIKeyFields } from '../../shared/openai-key-scrub.mjs';
import { openAIImageTryCharge } from './openai-image-spend-service.mjs';
import { IMAGE_HEADER_BYTES, readImageHeader } from '../../shared/image-header.mjs';
import { isBase64Text, splitBase64DataUrl } from '../routes/messages-helpers.mjs';
import { classifyImageFetchError, describeImageFetchError } from './image-request-runner.mjs';

// The OpenAI adapter of the image request runner (image-request-runner.mjs):
// the settings and the key, the edit's input images, the request (JSON for a
// generation, multipart for an edit, streamed for gpt-image), its reply, the
// price of a try and the key scrub of a failure.

// How long one OpenAI image request may take, from sending it to the last
// byte of the reply; config.json `openaiImageGenerateTimeoutMs` and
// `openaiImageEditTimeoutMs` override them. Above 300 s undici's own header
// timeout ends a request first.
export const OPENAI_IMAGE_GENERATE_TIMEOUT_MS = 180_000;
export const OPENAI_IMAGE_EDIT_TIMEOUT_MS = 300_000;
// OpenAI takes up to 16 input images on an edit.
const OPENAI_IMAGE_EDIT_INPUTS_MAX = 16;

/** 'unsent', 'timeout' or 'broken' for an error fetch threw. */
export const classifyOpenAIImageFetchError = classifyImageFetchError;

function parseOpenAIImageBase64Value(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!isBase64Text(raw)) {
    throw new Error('OpenAI image payload contains invalid base64 data');
  }
  return Buffer.from(raw, 'base64').toString('base64');
}

/**
 * The fields OpenAI gets for one image request. dall-e models take no
 * output_format or background, and their "auto" size or quality is not sent
 * (the API's own default); they answer in b64_json only when asked to.
 */
export function buildOpenAIImageRequestFields(requestBody = {}) {
  const family = openAIImageModelFamily(requestBody.model);
  const isGptImage = family === 'gpt-image';
  const fields = { model: requestBody.model, prompt: requestBody.prompt };
  if (!isGptImage) fields.response_format = 'b64_json';
  if (requestBody.n !== undefined) fields.n = requestBody.n;
  for (const key of ['size', 'quality']) {
    const value = requestBody[key];
    if (value && (isGptImage || value !== 'auto')) fields[key] = value;
  }
  if (isGptImage) {
    if (requestBody.output_format) fields.output_format = requestBody.output_format;
    if (requestBody.background) fields.background = requestBody.background;
  }
  return fields;
}

const OPENAI_IMAGE_USAGE_DETAIL_KEYS = Object.freeze(['input_tokens_details', 'output_tokens_details']);

/**
 * The `usage` block of an OpenAI image reply, numbers only (top level and
 * the two token-detail blocks), or null when there is none.
 */
export function normalizeOpenAIImageUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const numbersOf = (source) => {
    const out = {};
    for (const [key, value] of Object.entries(source || {})) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
    }
    return out;
  };
  const usage = numbersOf(raw);
  for (const key of OPENAI_IMAGE_USAGE_DETAIL_KEYS) {
    const detail = raw[key];
    if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
      const numbers = numbersOf(detail);
      if (Object.keys(numbers).length) usage[key] = numbers;
    }
  }
  return Object.keys(usage).length ? usage : null;
}

/**
 * Two image usages added up, field by field and detail by detail (a stream
 * of a count > 1 request reports one per completed image); null + null is
 * null.
 */
export function addOpenAIImageUsage(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const sum = { ...a };
  for (const [key, value] of Object.entries(b)) {
    if (typeof value === 'number') sum[key] = (typeof sum[key] === 'number' ? sum[key] : 0) + value;
    else if (value && typeof value === 'object') sum[key] = addOpenAIImageUsage(sum[key] && typeof sum[key] === 'object' ? sum[key] : null, value);
  }
  return sum;
}

// The base64 characters that decode to the first IMAGE_HEADER_BYTES bytes.
const IMAGE_HEADER_BASE64_CHARS = Math.ceil(IMAGE_HEADER_BYTES / 3) * 4;

/** readImageHeader of a canonical base64 payload, decoding only its start. */
function readBase64ImageHeader(base64) {
  const text = String(base64 || '');
  if (!text) return null;
  return readImageHeader(Buffer.from(text.slice(0, IMAGE_HEADER_BASE64_CHARS), 'base64'));
}

function isOpenAIImageAttachment(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const type = String(raw.type || '').trim().toLowerCase();
  if (type.startsWith('image/')) return true;
  const dataUrl = String(raw.dataUrl || '').trim().toLowerCase();
  return dataUrl.startsWith('data:image/');
}

export function resolveOpenAIImageEditAttachment(rawAttachments, options = {}) {
  return resolveOpenAIImageEditAttachments(rawAttachments, { ...options, maxImages: 1 })[0] || null;
}

/**
 * Every image attachment of an edit, in the order given (the first is the
 * base image), at most `maxImages`; the others are ignored.
 */
export function resolveOpenAIImageEditAttachments(rawAttachments, {
  maxImages = OPENAI_IMAGE_EDIT_INPUTS_MAX,
  ...options
} = {}) {
  const attachments = Array.isArray(rawAttachments) ? rawAttachments : [];
  return attachments
    .filter((entry) => isOpenAIImageAttachment(entry))
    .slice(0, Math.max(1, Math.trunc(Number(maxImages) || 1)))
    .map((entry) => resolveOneOpenAIImageEditAttachment(entry, options));
}

function resolveOneOpenAIImageEditAttachment(image, {
  maxImageBytes = 20 * 1024 * 1024,
  allowedRootPath = '',
  // Folders of earlier versions that uploads are still read from: only a
  // sha256-named blob directly inside one counts.
  allowedBlobRootPaths = [],
  allowedGeneratedImagesRootPath = '',
} = {}) {
  const dataUrl = String(image.dataUrl || '').trim();
  let mimeType = String(image.type || '').trim().toLowerCase();
  let bytes = null;

  if (dataUrl.startsWith('data:')) {
    const parts = splitBase64DataUrl(dataUrl);
    if (!parts) throw new Error('Invalid image attachment data URL');
    mimeType = mimeType || String(parts.mimeType || '').trim().toLowerCase();
    const payload = parseOpenAIImageBase64Value(parts.payload);
    bytes = Buffer.from(payload, 'base64');
  } else {
    const filePath = String(image.path || '').trim();
    if (!filePath) throw new Error('Image attachment is missing file path or data URL');
    const allowedRoot = String(allowedRootPath || '').trim();
    const blobRoots = (Array.isArray(allowedBlobRootPaths) ? allowedBlobRootPaths : [])
      .map((root) => String(root || '').trim())
      .filter(Boolean);
    const generatedImagesRoot = String(allowedGeneratedImagesRootPath || '').trim();
    if (allowedRoot || blobRoots.length || generatedImagesRoot) {
      const resolvedPath = path.resolve(filePath);
      const isWithinRoot = (rootPath) => {
        if (!rootPath) return false;
        const resolvedRoot = path.resolve(rootPath);
        const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
        return resolvedPath === resolvedRoot || resolvedPath.startsWith(rootPrefix);
      };
      const isGeneratedImagePath = (() => {
        if (!generatedImagesRoot || !isWithinRoot(generatedImagesRoot)) return false;
        const relativeParts = path.relative(path.resolve(generatedImagesRoot), resolvedPath).split(path.sep);
        return relativeParts.length >= 3
          && relativeParts[0] !== '..'
          && relativeParts[1] === 'generated-images';
      })();
      const isOldUploadBlob = blobRoots.some((root) => (
        path.dirname(resolvedPath) === path.resolve(root)
        && /^[a-f0-9]{64}$/.test(path.basename(resolvedPath))
      ));
      if (!isWithinRoot(allowedRoot) && !isOldUploadBlob && !isGeneratedImagePath) {
        throw new Error('Image attachment path is outside the upload directory');
      }
    }
    if (!fs.existsSync(filePath)) throw new Error(`Image attachment file not found: ${filePath}`);
    bytes = fs.readFileSync(filePath);
  }

  // What the bytes are wins over what the attachment says they are.
  mimeType = (Buffer.isBuffer(bytes) && readImageHeader(bytes)?.mime) || mimeType;
  if (!mimeType.startsWith('image/')) {
    throw new Error('Image attachment must use image/* MIME type');
  }
  if (!Buffer.isBuffer(bytes) || !bytes.length) {
    throw new Error('Image attachment payload is empty');
  }
  if (bytes.length > maxImageBytes) {
    throw new Error('Image attachment is too large');
  }

  return {
    bytes,
    mimeType,
    name: String(image.name || 'image').trim().slice(0, 120) || 'image',
  };
}

/**
 * The images of an OpenAI image reply. Their type comes from the format
 * asked for (`outputFormat`), else the one the reply names, else PNG; the
 * image's own header has the last word.
 */
export function normalizeOpenAIImageApiGeneratedImages(payload, { maxImages = 8, outputFormat = '' } = {}) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const maxCount = Math.max(1, Math.trunc(Number(maxImages) || 8));
  const format = String(outputFormat || payload?.output_format || '').trim().toLowerCase();
  const declaredMime = OPENAI_IMAGE_MIME_BY_FORMAT[format] || OPENAI_IMAGE_MIME_BY_FORMAT.png;
  const generatedImages = [];
  for (const [index, row] of rows.entries()) {
    if (index >= maxCount) break;
    if (!row || typeof row !== 'object') continue;
    const data = parseOpenAIImageBase64Value(row.b64_json || row.data || row.base64);
    if (!data) throw new Error('OpenAI image response is missing b64_json');
    const revisedPrompt = String(row.revised_prompt || row.revisedPrompt || '').trim();
    generatedImages.push({
      data,
      mimeType: readBase64ImageHeader(data)?.mime || declaredMime,
      name: `generated-image-${index + 1}`,
      ...(revisedPrompt ? { revisedPrompt } : {}),
    });
  }
  if (!generatedImages.length) {
    throw new Error('OpenAI image response did not contain generated images');
  }
  return generatedImages;
}

/**
 * The OpenAI image adapter. `getSettings()` is the OpenAI provider's settings
 * ({ configured, apiKey, baseUrl, noteCall }); `maxImages` the images a reply
 * may carry; `maxImageBytes`, `uploadsDir`, `uploadReadDirs` and
 * `resolveSessionStateRoot` where an edit's input images may be read from;
 * `generateTimeoutMs` and `editTimeoutMs` the timeout of one request.
 */
export function createOpenAIImageAdapter({
  getSettings = () => ({ enabled: false, model: '' }),
  maxImages = 8,
  maxImageBytes = 20 * 1024 * 1024,
  uploadsDir = '',
  uploadReadDirs = [uploadsDir],
  resolveSessionStateRoot = null,
  generateTimeoutMs = OPENAI_IMAGE_GENERATE_TIMEOUT_MS,
  editTimeoutMs = OPENAI_IMAGE_EDIT_TIMEOUT_MS,
  ts = () => new Date().toISOString(),
} = {}) {
  const baseUrlOf = (settings) => String(settings?.baseUrl || '').trim().replace(/\/+$/, '');

  function resolveSettings() {
    const settings = getSettings();
    if (settings?.configured !== true || !String(settings?.apiKey || '').trim()) {
      return { ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Set the API key in Settings → Providers → OpenAI API' };
    }
    if (!baseUrlOf(settings)) return { ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'OpenAI base URL is not configured' };
    return { ok: true, settings };
  }

  /**
   * The prepared request: the edit's input images (the first is the base),
   * the endpoint, the timeout, and whether it is streamed (a gpt-image model
   * with OPENAI_IMAGE_PARTIAL_IMAGES partials per image; dall-e models do not
   * stream).
   */
  function resolveInputs(requestBody) {
    let editImages = [];
    try {
      editImages = resolveOpenAIImageEditAttachments(requestBody.attachments, {
        maxImageBytes,
        allowedRootPath: uploadsDir,
        allowedBlobRootPaths: uploadReadDirs.slice(1),
        allowedGeneratedImagesRootPath: resolveSessionStateRoot?.() || '',
      });
    } catch (error) {
      return { ok: false, status: 400, code: 'IMAGE_REQUEST_INVALID', error: error?.message || 'Invalid image attachment' };
    }
    const family = openAIImageModelFamily(requestBody.model);
    return {
      ok: true,
      request: {
        model: requestBody.model,
        outputFormat: requestBody.output_format,
        family,
        fields: buildOpenAIImageRequestFields(requestBody),
        editImages,
        inputImages: editImages.length,
        endpoint: editImages.length ? '/images/edits' : '/images/generations',
        timeoutMs: editImages.length ? editTimeoutMs : generateTimeoutMs,
        streaming: family === 'gpt-image' && OPENAI_IMAGE_PARTIAL_IMAGES > 0,
      },
    };
  }

  function estimate(spendRequest) {
    return estimateOpenAIImageCost(spendRequest).costUsd;
  }

  /** The fields of the request as sent now: with the stream fields while it streams. */
  function sentFields(request) {
    return request.streaming ? { ...request.fields, stream: true, partial_images: OPENAI_IMAGE_PARTIAL_IMAGES } : request.fields;
  }

  /**
   * One HTTP request: `{ response }` once OpenAI answered, or a try that
   * failed before it (see the runner's IMAGE_RETRY_KINDS). The timeout
   * covers the reply's body as well, a streamed one whole.
   */
  async function send(request, { settings, idempotencyKey = '', resent = false } = {}) {
    const { editImages, family } = request;
    const fields = sentFields(request);
    // The resend's body differs from the first request's: its own key.
    const key = idempotencyKey ? (resent ? `${idempotencyKey}-nostream` : idempotencyKey) : '';
    const headers = {
      Authorization: `Bearer ${settings.apiKey}`,
      ...(key ? { 'Idempotency-Key': key } : {}),
    };
    try {
      let body;
      if (editImages.length) {
        body = new FormData();
        for (const [name, value] of Object.entries(fields)) body.set(name, String(value));
        // gpt-image takes every image, the first being the base; dall-e-2
        // takes one.
        const images = family === 'gpt-image' ? editImages : editImages.slice(0, 1);
        for (const image of images) {
          body.append(
            family === 'gpt-image' ? 'image[]' : 'image',
            new Blob([image.bytes], { type: image.mimeType }),
            image.name,
          );
        }
      } else {
        body = JSON.stringify(fields);
      }
      const response = await fetch(`${baseUrlOf(settings)}${request.endpoint}`, {
        method: 'POST',
        headers: editImages.length ? headers : { ...headers, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(request.timeoutMs),
      });
      return { response };
    } catch (error) {
      const kind = classifyImageFetchError(error);
      return { kind, ownTimeout: error?.name === 'TimeoutError', detail: describeImageFetchError(error) };
    }
  }

  /**
   * The reply of one request: `{ ok: true, generatedImages, usage }` or a
   * failed try `{ kind, status?, message?, detail? }`. A request that asked
   * for a stream gets one read event by event (a reply that is no event
   * stream is read as JSON); `onPartial` sees each partial image.
   */
  async function parse(response, { request, onPartial = null } = {}) {
    const { model, outputFormat } = request;
    const fields = sentFields(request);
    // The images asked for: a stream's events past them are dropped.
    const expectedImages = Math.max(1, Math.trunc(Number(fields.n) || 1));
    const status = Number(response.status);
    if (response.ok && fields.stream === true && isEventStreamResponse(response)) {
      return readOpenAIImageStream(response, { status, outputFormat, model, onPartial, expectedImages });
    }
    let rawText = '';
    try {
      rawText = String(await response.text()).trim();
    } catch (error) {
      // A 2xx whose body broke off is billed; an error status keeps its class.
      if (response.ok) return { kind: 'unprocessed', status, detail: `the reply broke off: ${describeImageFetchError(error)}` };
      return status >= 500 ? { kind: 'server', status } : { kind: 'refused', status };
    }
    let payload = {};
    if (rawText) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        // After a 2xx the generation is billed; a retry pays again. An error
        // status with a body that is not JSON stays a provider failure.
        if (response.ok) return { kind: 'unprocessed', status, detail: 'OpenAI image API returned invalid JSON' };
        payload = null;
      }
    }
    if (!response.ok) {
      const message = String(payload?.error?.message || payload?.message || (payload ? '' : rawText)).trim().slice(0, 240);
      if (!Number.isFinite(status) || status >= 500) return { kind: 'server', status, message };
      return { kind: 'refused', status, message };
    }
    try {
      const generatedImages = normalizeOpenAIImageApiGeneratedImages(payload, { maxImages, outputFormat });
      return { ok: true, generatedImages, usage: normalizeOpenAIImageUsage(payload?.usage) };
    } catch (error) {
      // The usage the reply carried is what was billed.
      const usage = normalizeOpenAIImageUsage(payload?.usage);
      // The provider answered 2xx, so the generation is billed; what failed
      // is the relay's handling of the reply. Logged with the stack: a retry
      // pays again and fails the same way.
      console.error(
        `[${ts()}] IMAGE     reply of ${model} not processed: ${error?.message || error} (body ${rawText.length} chars)\n${error?.stack || ''}`,
      );
      return { kind: 'unprocessed', status, detail: error?.message || 'OpenAI image API returned no images', ...(usage ? { usage } : {}) };
    }
  }

  /**
   * The rest of a streamed reply (after a 2xx with an event stream): each
   * partial goes to `onPartial`, each completed event's image is kept in
   * order (a count > 1 turn may get several), and the completed events'
   * usages add up to the request's. A stream that breaks off, ends without an image
   * or reports a server error after OpenAI started may have been billed:
   * 'stream', 'timeout' or 'server', tried once more. An error event that
   * names a refusal is 'refused'; an image the relay cannot read, or an event
   * past the reader's cap, 'unprocessed'.
   *
   * Once every image asked for (`expectedImages`) is complete, a stream that
   * breaks off or times out before its end still answers them: they are
   * billed, and a retry would buy them again. Partials past
   * OPENAI_IMAGE_PARTIAL_IMAGES per image or past the images asked for, and
   * completed events past those images, are dropped unread.
   *
   * Every result carries `partials` (received) and, once a completed event
   * was read, `usage`: a try that fails after it books that usage
   * (openAIImageTryCharge).
   */
  async function readOpenAIImageStream(response, { status, outputFormat, model, onPartial, expectedImages = 1 }) {
    const completed = [];
    let usage = null;
    let partials = 0;
    // What every result carries for the booking.
    const counted = (result) => ({ ...result, partials, ...(usage ? { usage } : {}) });
    const answer = () => {
      try {
        const generatedImages = normalizeOpenAIImageApiGeneratedImages({
          data: completed.map((payload) => ({ b64_json: payload.b64_json })),
          output_format: completed[0].output_format,
        }, { maxImages, outputFormat });
        return counted({ ok: true, generatedImages });
      } catch (error) {
        console.error(`[${ts()}] IMAGE     streamed reply of ${model} not processed: ${error?.message || error}\n${error?.stack || ''}`);
        return counted({ kind: 'unprocessed', status, detail: error?.message || 'OpenAI image stream returned no images' });
      }
    };
    try {
      for await (const sse of readSseEvents(response.body)) {
        const event = interpretOpenAIImageStreamEvent(sse);
        if (event.type === 'partial') {
          partials += 1;
          const partialIndex = Number.isInteger(event.payload.partial_image_index) ? event.payload.partial_image_index : partials - 1;
          const shown = completed.length < expectedImages && partialIndex >= 0 && partialIndex < OPENAI_IMAGE_PARTIAL_IMAGES;
          if (onPartial && shown) {
            try {
              await onPartial({
                imageIndex: completed.length,
                partialIndex,
                b64: event.payload.b64_json,
                outputFormat: event.payload.output_format || outputFormat,
              });
            } catch (error) {
              console.warn(`[${ts()}] IMAGE     partial of ${model} not shown: ${error?.message || error}`);
            }
          }
        } else if (event.type === 'completed') {
          if (completed.length >= expectedImages) continue;
          completed.push(event.payload);
          usage = addOpenAIImageUsage(usage, normalizeOpenAIImageUsage(event.payload.usage));
        } else if (event.type === 'invalid' && sse.event.endsWith('.completed')) {
          return counted({ kind: 'unprocessed', status, detail: 'OpenAI image stream sent an unreadable image' });
        } else if (event.type === 'error') {
          const { message, type, code } = event.error;
          const named = `${type} ${code}`.toLowerCase();
          const detail = `error event in the stream${code ? ` (${code})` : ''} after ${partials} partial image(s)`;
          if (['server', 'internal', 'overloaded', 'timeout', 'unavailable'].some((word) => named.includes(word)) || !named.trim()) {
            return counted({ kind: 'server', message, detail });
          }
          return counted({ kind: 'refused', status: 400, message, detail, streamed: true });
        }
      }
    } catch (error) {
      if (error?.code === SSE_EVENT_TOO_LARGE_CODE) return counted({ kind: 'unprocessed', status, detail: error.message });
      if (completed.length >= expectedImages) {
        console.warn(`[${ts()}] IMAGE     ${model} stream broke off after its ${completed.length} image(s): kept (${describeImageFetchError(error)})`);
        return answer();
      }
      const kind = classifyImageFetchError(error);
      return counted({
        kind: kind === 'timeout' ? 'timeout' : 'stream',
        ownTimeout: error?.name === 'TimeoutError',
        detail: `the stream broke off after ${partials} partial image(s): ${describeImageFetchError(error)}`,
      });
    }
    if (!completed.length) return counted({ kind: 'stream', detail: `the stream ended without an image after ${partials} partial image(s)` });
    return answer();
  }

  function price({ tried, request }) {
    return openAIImageTryCharge({ tried, request });
  }

  // OpenAI's wrong-key answer quotes the key masked: never passed on.
  function scrubError(tried, { settings } = {}) {
    return scrubOpenAIKeyFields(tried, settings?.apiKey);
  }

  // What the settings show of the key: the call reached OpenAI and the key
  // was taken (any answer but 401/403), or it did not.
  function noteCall(tried, { settings } = {}) {
    const status = Number(tried?.status);
    const failed = ['unsent', 'timeout', 'server'].includes(tried?.kind)
      || (tried?.kind === 'refused' && (status === 401 || status === 403));
    try {
      settings?.noteCall?.(failed
        ? { ok: false, source: 'image', error: tried?.message || tried?.detail || tried?.kind || 'failed' }
        : { ok: true, source: 'image' });
    } catch {}
  }

  /**
   * An endpoint that takes no stream (an OpenAI-compatible one, or a model
   * OpenAI does not stream) refuses the fields with a 400 before any work:
   * the same try again without them, nothing billed. Any other refusal (a
   * 429 that names streaming, say) is no reason.
   */
  function resendSameTry(tried, request) {
    const resend = request.streaming && tried.kind === 'refused' && Number(tried.status) === 400 && !tried.streamed
      && /\bstream|partial_image/i.test(String(tried.message || '').slice(0, 240));
    if (!resend) return false;
    console.warn(`[${ts()}] IMAGE     ${request.model} ${request.endpoint} refused streaming; sent again without it`);
    request.streaming = false;
    return true;
  }

  return {
    id: 'openai',
    label: 'OpenAI',
    resolveSettings,
    resolveInputs,
    estimate,
    send,
    parse,
    price,
    scrubError,
    noteCall,
    resendSameTry,
  };
}
