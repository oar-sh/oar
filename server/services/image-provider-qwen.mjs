import { stripRemotePromptHeader } from '../../shared/remote-relay-contract.mjs';
import { QWEN_PROVIDER_LABEL, QWEN_PROVIDER_TYPE, DEFAULT_QWEN_SCOPE, isQwenImageDownloadUrl } from '../../shared/qwen-image.mjs';
import {
  QWEN_IMAGE_LIMITS,
  checkQwenImageInput,
  isQwenImageModelId,
  normalizeQwenImageOptions,
} from '../../shared/qwen-image-options.mjs';
import { estimateQwenImageCost } from '../../shared/qwen-image-prices.mjs';
import { scrubOpenAIKeyFields } from '../../shared/openai-key-scrub.mjs';
import { readImageHeader } from '../../shared/image-header.mjs';
import { qwenImageTryCharge } from './openai-image-spend-service.mjs';
import { resolveOpenAIImageEditAttachments } from './image-provider-openai.mjs';
import { classifyImageFetchError, describeImageFetchError } from './image-request-runner.mjs';

// The Qwen Image adapter of the image request runner (image-request-runner.mjs),
// on Model Studio's DashScope native async API (docs/plans/qwen-image.md §2.2):
//
// 1. POST {host}/api/v1/services/aigc/image-generation/generation with
//    `X-DashScope-Async: enable`. The body holds one user message: the input
//    images as data: URIs (the edit's parent first, so it is the base), then
//    exactly one text part. The answer comes at once with `output.task_id`.
// 2. GET {host}/api/v1/tasks/{task_id}, every 3 s for the first 30 s and
//    every 10 s after that, up to `taskTimeoutMs` (config.json
//    `qwenImageTaskTimeoutMs`). Each call is short, so none comes near the
//    300 s header limit of the global fetch.
// 3. On SUCCEEDED every result URL is downloaded at once (they last 24 h)
//    and handed back as `generatedImages` entries { data (raw base64),
//    mimeType, name }, the fields the OpenAI path sets.
//
// The task id is handed to the runner's onProviderRequest as soon as the task
// exists: the execute route stores it on the attempt, and a relay that
// restarts polls that task again (request.resume) instead of sending a
// second one. A try that has a task is never tried again.
//
// No call ever carries the key anywhere but to the workspace host: the
// downloads go out without it, to HTTPS URLs only.

export const QWEN_IMAGE_TASK_TIMEOUT_MS = 600_000;
export const QWEN_IMAGE_CREATE_PATH = '/api/v1/services/aigc/image-generation/generation';
export const QWEN_IMAGE_TASK_PATH = '/api/v1/tasks/';
// One HTTP call (the create, one poll, one download) may take this long.
export const QWEN_IMAGE_CALL_TIMEOUT_MS = 60_000;
// HUB's advice: every 3 s for the first 30 s, then back off.
export const QWEN_IMAGE_POLL_FAST_MS = 3_000;
export const QWEN_IMAGE_POLL_FAST_FOR_MS = 30_000;
export const QWEN_IMAGE_POLL_SLOW_MS = 10_000;
/** The most one result image may be: a larger download is refused. */
export const QWEN_IMAGE_DOWNLOAD_MAX_BYTES = 64 * 1024 * 1024;

export const QWEN_IMAGE_KEY_NOTE = 'the key was not accepted (InvalidApiKey); check Settings → Providers → Qwen Image';
export const QWEN_IMAGE_MODERATION_NOTE = 'Alibaba\'s content moderation flagged the prompt or an input image (DataInspectionFailed); nothing was billed; change the prompt or the image and send again';

const FINAL_FAILED_STATUSES = new Set(['FAILED', 'CANCELED', 'UNKNOWN']);
const RUNNING_STATUSES = new Set(['PENDING', 'RUNNING', 'SUSPENDED']);
const REMOTE_TEXT_MAX = 240;

function remoteText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, REMOTE_TEXT_MAX);
}

/** The code and message of a native answer (top level, or under `output`). */
function remoteError(payload) {
  const code = remoteText(payload?.code ?? payload?.output?.code);
  const message = remoteText(payload?.message ?? payload?.output?.message);
  return { code, message };
}

function isThrottling(status, code) {
  return Number(status) === 429 || /^Throttling/i.test(code);
}

/** The failed try of a native error answer before any task exists. */
function createRefusal(status, payload) {
  const { code, message } = remoteError(payload);
  if (isThrottling(status, code)) return { kind: 'throttled', status, message: code || message };
  if (code === 'InvalidApiKey' || Number(status) === 401) return { kind: 'refused', status, message: QWEN_IMAGE_KEY_NOTE, remoteCode: code || null };
  if (code === 'DataInspectionFailed') return { kind: 'refused', status, message: QWEN_IMAGE_MODERATION_NOTE, remoteCode: code };
  if (!Number.isFinite(Number(status)) || Number(status) >= 500) return { kind: 'server', status, message: [code, message].filter(Boolean).join(': ') };
  return { kind: 'refused', status, message: [code, message].filter(Boolean).join(': '), remoteCode: code || null };
}

/** A body's JSON, or null (also for an empty or broken body). */
async function readJson(response) {
  try {
    const text = String(await response.text()).trim();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/** The result URLs of a SUCCEEDED task (`output.results[].url`, or the chat-style `output.choices[].message.content[].image`). */
export function qwenTaskResultUrls(payload) {
  const output = payload?.output || {};
  const urls = [];
  for (const row of Array.isArray(output.results) ? output.results : []) {
    if (row && typeof row.url === 'string') urls.push(row.url);
  }
  for (const choice of Array.isArray(output.choices) ? output.choices : []) {
    const content = choice?.message?.content;
    for (const part of Array.isArray(content) ? content : []) {
      if (part && typeof part.image === 'string') urls.push(part.image);
    }
  }
  return urls;
}

/** The usage of a task's answer: its numbers and its type names, or null. */
export function normalizeQwenImageUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const usage = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[key] = value;
    else if (typeof value === 'string' && /_type$/.test(key)) usage[key] = remoteText(value).slice(0, 64);
  }
  return Object.keys(usage).length ? usage : null;
}

/** `W*H`, the native size form, of a "WxH" size; '' for none. */
export function qwenNativeSize(size) {
  const match = /^(\d+)x(\d+)$/.exec(String(size || '').trim());
  return match ? `${match[1]}*${match[2]}` : '';
}

/**
 * The body of one Qwen image request (the generate route's, or the one the
 * execute route builds from an operation). Throws on a missing field or an
 * option Qwen refuses. A remote prompt header is stripped, as for OpenAI.
 */
export function normalizeQwenImageGenerateRequestBody(rawBody) {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};
  const messageId = String(body.messageId || '').trim();
  const conversationId = String(body.conversationId || '').trim();
  const model = String(body.model || '').trim();
  const prompt = stripRemotePromptHeader(String(body.prompt || '')).trim();
  if (!messageId) throw new Error('Missing messageId');
  if (!conversationId) throw new Error('Missing conversationId');
  if (!model) throw new Error('Missing model');
  if (!isQwenImageModelId(model)) throw new Error(`Not a Qwen image model: ${model.slice(0, 80)}`);
  if (!prompt) throw new Error('Missing prompt');
  const attachments = body.attachments;
  if (attachments !== undefined && !Array.isArray(attachments)) throw new Error('attachments must be an array when provided');
  const list = Array.isArray(attachments) ? attachments : [];
  const checked = normalizeQwenImageOptions({
    size: body.size,
    count: body.n ?? body.count,
    background: body.background,
    prompt_extend_mode: body.prompt_extend_mode,
    seed: body.seed,
    quality: body.quality,
    output_format: body.output_format,
    inputImages: list.length,
  }, { model, field: 'image' });
  if (!checked.ok) throw new Error(checked.error);
  return {
    provider: QWEN_PROVIDER_TYPE,
    messageId,
    conversationId,
    model,
    prompt,
    n: checked.parameters.n,
    size: checked.values.size || 'auto',
    quality: 'auto',
    background: checked.values.background,
    prompt_extend_mode: checked.values.prompt_extend_mode,
    seed: checked.values.seed,
    attachments: list,
  };
}

/** Whether a generate body is for Qwen (its provider, else its model). */
export function isQwenImageRequestBody(body) {
  const provider = String(body?.provider || '').trim().toLowerCase();
  if (provider) return provider === QWEN_PROVIDER_TYPE;
  return isQwenImageModelId(body?.model);
}

/**
 * The Qwen image adapter. `resolveSettings()` is the Qwen settings service's
 * resolveImageSettings ({ ok, settings: { apiKey, host, scope, … } });
 * `uploadsDir`, `uploadReadDirs` and `resolveSessionStateRoot` where input
 * images may be read from; `taskTimeoutMs` the whole wait for one task.
 * `fetchImpl`, `sleep` and `now` are for the tests.
 */
export function createQwenImageAdapter({
  resolveSettings: resolveQwenSettings = () => ({ ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Qwen Image is not set up on this relay' }),
  uploadsDir = '',
  uploadReadDirs = [uploadsDir],
  resolveSessionStateRoot = null,
  taskTimeoutMs = QWEN_IMAGE_TASK_TIMEOUT_MS,
  callTimeoutMs = QWEN_IMAGE_CALL_TIMEOUT_MS,
  pollFastMs = QWEN_IMAGE_POLL_FAST_MS,
  pollFastForMs = QWEN_IMAGE_POLL_FAST_FOR_MS,
  pollSlowMs = QWEN_IMAGE_POLL_SLOW_MS,
  downloadMaxBytes = QWEN_IMAGE_DOWNLOAD_MAX_BYTES,
  fetchImpl = (...args) => fetch(...args),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  ts = () => new Date().toISOString(),
} = {}) {
  const hostOf = (settings) => String(settings?.host || '').trim().replace(/\/+$/, '');
  const scopeOf = (settings) => String(settings?.scope || '').trim() || DEFAULT_QWEN_SCOPE;
  // The price row of the settings last read (one relay has one Qwen scope).
  let lastScope = DEFAULT_QWEN_SCOPE;

  function resolveSettings() {
    const resolved = resolveQwenSettings();
    if (resolved?.ok && !hostOf(resolved.settings)) {
      return { ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Set the Model Studio workspace id in Settings → Providers → Qwen Image' };
    }
    return resolved;
  }

  /**
   * The input images (the parent or the references, in order), checked
   * against QWEN_IMAGE_LIMITS before anything is sent, as data: URIs.
   */
  function resolveImages(attachments) {
    const list = Array.isArray(attachments) ? attachments : [];
    if (list.length > QWEN_IMAGE_LIMITS.inputImagesMax) {
      throw new Error(`Qwen Image takes at most ${QWEN_IMAGE_LIMITS.inputImagesMax} input images, this turn has ${list.length}`);
    }
    const resolved = resolveOpenAIImageEditAttachments(list, {
      maxImages: QWEN_IMAGE_LIMITS.inputImagesMax,
      // The 10 MB check below says it in Qwen's words.
      maxImageBytes: QWEN_IMAGE_LIMITS.inputImageBytesMax * 2,
      allowedRootPath: uploadsDir,
      allowedBlobRootPaths: uploadReadDirs.slice(1),
      allowedGeneratedImagesRootPath: resolveSessionStateRoot?.() || '',
    });
    return resolved.map((image) => {
      const header = readImageHeader(image.bytes);
      const checked = checkQwenImageInput({
        bytes: image.bytes.length,
        mimeType: image.mimeType,
        ...(header ? { width: header.width, height: header.height } : {}),
      });
      if (!checked.ok) throw new Error(`${image.name}: ${checked.error}`);
      return { name: image.name, mimeType: image.mimeType, dataUri: `data:${image.mimeType};base64,${image.bytes.toString('base64')}` };
    });
  }

  /**
   * The prepared request: the native body, the endpoint, the whole task
   * timeout. `requestBody.resumeTaskId` (a restart's) polls that task and
   * sends nothing new; its inputs are not read again, only counted.
   */
  function resolveInputs(requestBody, { settings } = {}) {
    if (settings) lastScope = scopeOf(settings);
    const attachments = Array.isArray(requestBody.attachments) ? requestBody.attachments : [];
    const resumeTaskId = String(requestBody.resumeTaskId || '').trim();
    const checked = normalizeQwenImageOptions({
      size: requestBody.size,
      count: requestBody.n,
      background: requestBody.background,
      prompt_extend_mode: requestBody.prompt_extend_mode,
      seed: requestBody.seed,
      inputImages: attachments.length,
    }, { model: requestBody.model, field: 'image' });
    if (!checked.ok) return { ok: false, status: 400, code: 'IMAGE_REQUEST_INVALID', error: checked.error };
    let images = [];
    if (!resumeTaskId) {
      try {
        images = resolveImages(attachments);
      } catch (error) {
        return { ok: false, status: 400, code: 'IMAGE_REQUEST_INVALID', error: error?.message || 'Invalid image attachment' };
      }
    }
    const { size, ...rest } = checked.parameters;
    const parameters = { ...rest, ...(size ? { size: qwenNativeSize(size) } : {}) };
    const prompt = String(requestBody.prompt || '').trim();
    return {
      ok: true,
      request: {
        model: requestBody.model,
        endpoint: QWEN_IMAGE_CREATE_PATH,
        timeoutMs: taskTimeoutMs,
        inputImages: resumeTaskId ? attachments.length : images.length,
        notes: checked.notes,
        ...(resumeTaskId ? { resume: true, resumeTaskId } : {}),
        body: {
          model: requestBody.model,
          input: {
            messages: [{
              role: 'user',
              content: [...images.map((image) => ({ image: image.dataUri })), { text: prompt }],
            }],
          },
          parameters,
        },
      },
    };
  }

  /** What a try reserves: the estimate at the settings' scope. */
  function estimate(spendRequest) {
    return estimateQwenImageCost({ ...spendRequest, scope: lastScope }).costUsd;
  }

  async function call(url, init) {
    return fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(callTimeoutMs) });
  }

  /** Creates the task: `{ taskId }`, or a failed try (no task exists). */
  async function createTask(request, settings) {
    let response;
    try {
      response = await call(`${hostOf(settings)}${QWEN_IMAGE_CREATE_PATH}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${settings.apiKey}`,
          'Content-Type': 'application/json',
          'X-DashScope-Async': 'enable',
        },
        body: JSON.stringify(request.body),
      });
    } catch (error) {
      return { kind: classifyImageFetchError(error), ownTimeout: error?.name === 'TimeoutError', detail: describeImageFetchError(error) };
    }
    const payload = await readJson(response);
    const requestId = remoteText(payload?.request_id || response.headers?.get?.('x-request-id') || '');
    if (!response.ok) {
      const refusal = createRefusal(Number(response.status), payload);
      console.warn(`[${ts()}] IMAGE     qwen create refused status=${response.status}${refusal.remoteCode ? ` code=${refusal.remoteCode}` : ''}${requestId ? ` request_id=${requestId}` : ''}`);
      return refusal;
    }
    const taskId = remoteText(payload?.output?.task_id);
    if (!taskId) {
      // A 2xx with no task: nothing runs, so nothing is billed.
      return { kind: 'refused', status: 502, message: 'Model Studio answered without a task id' };
    }
    console.log(`[${ts()}] IMAGE     qwen task created task_id=${taskId}${requestId ? ` request_id=${requestId}` : ''} status=${remoteText(payload?.output?.task_status) || '?'}`);
    return { taskId };
  }

  /** The wait before the next poll: 3 s in the first 30 s, then 10 s, never past the deadline. */
  function nextPollDelay(startedAt, deadline) {
    const elapsed = now() - startedAt;
    const interval = elapsed < pollFastForMs ? pollFastMs : pollSlowMs;
    return Math.max(0, Math.min(interval, deadline - now()));
  }

  /**
   * The body of one download, refused past `limit` bytes: by its
   * Content-Length before reading, else while the stream is read.
   */
  async function readCapped(response, limit, what) {
    const size = limit >= 1024 * 1024 ? `${Math.round(limit / (1024 * 1024))} MB` : `${limit} bytes`;
    const tooLarge = () => new Error(`${what} is larger than ${size}; it was not downloaded`);
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > limit) {
      try { await response.body?.cancel?.(); } catch {}
      throw tooLarge();
    }
    if (!response.body?.getReader) {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > limit) throw tooLarge();
      return bytes;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try { await reader.cancel(); } catch {}
        throw tooLarge();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, total);
  }

  /** Every result URL at once; `{ generatedImages }` or `{ error }`. */
  async function download(urls) {
    // HTTPS on Model Studio's result hosts only (a test relay's fake: its own
    // loopback origin, shared/qwen-image.mjs), with no redirect to elsewhere.
    const accepted = urls.filter((url) => isQwenImageDownloadUrl(url));
    if (!accepted.length) return { error: urls.length ? 'the task named no result URL on a Model Studio result host' : 'the task named no result URL' };
    try {
      const generatedImages = await Promise.all(accepted.map(async (url, index) => {
        // The result links are signed: they go out without the key.
        const response = await call(url, { method: 'GET' });
        if (!response.ok) throw new Error(`the download of image ${index + 1} answered ${response.status}`);
        const bytes = await readCapped(response, downloadMaxBytes, `image ${index + 1}`);
        if (!bytes.length) throw new Error(`image ${index + 1} was empty`);
        return { data: bytes.toString('base64'), mimeType: readImageHeader(bytes)?.mime || 'image/png', name: `generated-image-${index + 1}` };
      }));
      return { generatedImages };
    } catch (error) {
      return { error: describeImageFetchError(error) };
    }
  }

  /**
   * Polls the task to its end. A poll that fails (no answer, a 429, a 5xx)
   * is tried at the next interval; the task is given up at the deadline, as
   * 'lost' when the last poll found no answer, else 'timeout'. Every result
   * carries the task id: such a try is never sent again.
   */
  async function pollTask(taskId, settings, { resumed = false } = {}) {
    const startedAt = now();
    const deadline = startedAt + taskTimeoutMs;
    const handle = { providerRequestId: taskId };
    let lastFailed = false;
    let lastDetail = '';
    for (;;) {
      const wait = nextPollDelay(startedAt, deadline);
      if (wait > 0) await sleep(wait);
      let payload = null;
      let status = 0;
      try {
        const response = await call(`${hostOf(settings)}${QWEN_IMAGE_TASK_PATH}${encodeURIComponent(taskId)}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${settings.apiKey}`, Accept: 'application/json' },
        });
        status = Number(response.status);
        payload = await readJson(response);
        lastFailed = !response.ok;
        lastDetail = response.ok ? '' : `the task poll answered ${status}`;
        if (!response.ok && status < 500 && status !== 429) {
          // The task can no longer be read with these settings: it may still run and bill.
          const { code, message } = remoteError(payload);
          console.warn(`[${ts()}] IMAGE     qwen task_id=${taskId} poll refused status=${status}${code ? ` code=${code}` : ''}`);
          return { ...handle, kind: 'lost', status, message: code === 'InvalidApiKey' ? QWEN_IMAGE_KEY_NOTE : [code, message].filter(Boolean).join(': ') };
        }
      } catch (error) {
        lastFailed = true;
        lastDetail = describeImageFetchError(error);
      }
      const taskStatus = remoteText(payload?.output?.task_status).toUpperCase();
      if (!lastFailed && taskStatus === 'SUCCEEDED') {
        const usage = normalizeQwenImageUsage(payload?.usage);
        const fetched = await download(qwenTaskResultUrls(payload));
        console.log(`[${ts()}] IMAGE     qwen task_id=${taskId} SUCCEEDED${payload?.request_id ? ` request_id=${remoteText(payload.request_id)}` : ''} images=${fetched.generatedImages?.length || 0}`);
        // The images were made and billed: a download that failed is the relay's.
        if (fetched.error) return { ...handle, kind: 'unprocessed', status: 200, detail: fetched.error, ...(usage ? { usage } : {}) };
        return { ...handle, ok: true, generatedImages: fetched.generatedImages, usage };
      }
      if (!lastFailed && FINAL_FAILED_STATUSES.has(taskStatus)) {
        const { code, message } = remoteError(payload);
        console.warn(`[${ts()}] IMAGE     qwen task_id=${taskId} ${taskStatus}${code ? ` code=${code}` : ''}`);
        // A restart that finds its task gone (kept 24 h) cannot tell what it made.
        if (resumed && taskStatus === 'UNKNOWN') return { ...handle, kind: 'lost', message: 'the task could no longer be found' };
        if (code === 'DataInspectionFailed') return { ...handle, kind: 'refused', message: QWEN_IMAGE_MODERATION_NOTE };
        const reason = [code, message].filter(Boolean).join(': ');
        return { ...handle, kind: 'refused', message: `the task ended ${taskStatus}${reason ? ` (${reason})` : ''}; nothing was billed` };
      }
      if (!lastFailed && taskStatus && !RUNNING_STATUSES.has(taskStatus)) {
        lastDetail = `unknown task status ${taskStatus}`;
      }
      if (now() >= deadline) {
        console.warn(`[${ts()}] IMAGE     qwen task_id=${taskId} given up after ${Math.round(taskTimeoutMs / 1000)} s${lastDetail ? `: ${lastDetail}` : ''}`);
        return lastFailed
          ? { ...handle, kind: 'lost', message: `no answer to the last poll: ${lastDetail}`.slice(0, REMOTE_TEXT_MAX) }
          : { ...handle, kind: 'timeout', ownTimeout: true, detail: `task ${taskId} still ${taskStatus || 'running'}` };
      }
    }
  }

  /**
   * One try: the task created (or the restart's task taken up) and polled
   * to its end. It answers the try's result itself, never `{ response }`.
   */
  async function send(request, { settings, onProviderRequest = null } = {}) {
    lastScope = scopeOf(settings);
    let taskId = request.resumeTaskId || '';
    if (!taskId) {
      const created = await createTask(request, settings);
      if (!created.taskId) return created;
      taskId = created.taskId;
      onProviderRequest?.(taskId);
    } else {
      console.log(`[${ts()}] IMAGE     qwen task_id=${taskId} resumed after a restart`);
    }
    const tried = await pollTask(taskId, settings, { resumed: Boolean(request.resumeTaskId) });
    if (tried.ok && request.notes?.length) return { ...tried, note: request.notes.map((line) => `${line.charAt(0).toUpperCase()}${line.slice(1)}.`).join(' ') };
    return tried;
  }

  // send() reads the answer itself; the runner never calls this.
  async function parse() {
    return { kind: 'unprocessed', detail: 'the Qwen adapter reads its own answers' };
  }

  function price({ tried, request }) {
    return qwenImageTryCharge({ tried, request, scope: lastScope });
  }

  function scrubError(tried, { settings } = {}) {
    return scrubOpenAIKeyFields(tried, settings?.apiKey);
  }

  /**
   * Tried once more: a rate limit or a send that never reached a task
   * (the runner waits 2 s first). A try that has a task never: it would
   * make a second one.
   */
  // Only a create POST that surely made no task is sent again: one that
  // never left (unsent) or was refused as throttled. A create that broke
  // or timed out may have made a task, and a second one would start a
  // second generation; it is booked at the estimate instead.
  function mayRetry(tried) {
    if (!tried || tried.providerRequestId) return false;
    return tried.kind === 'throttled' || tried.kind === 'unsent';
  }

  return {
    id: QWEN_PROVIDER_TYPE,
    label: QWEN_PROVIDER_LABEL,
    resolveSettings,
    resolveInputs,
    estimate,
    send,
    parse,
    price,
    scrubError,
    mayRetry,
  };
}
