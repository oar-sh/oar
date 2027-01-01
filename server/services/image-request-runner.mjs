// The provider-neutral loop of one image request: the settings and input
// check, the daily cap's reservation before each try, the send, the booking
// of each try, one retry of a try that may pass the second time, the partial
// previews, and the notes a failed or retried request ends with.
//
// What is the provider's own goes through an adapter (for example
// image-provider-openai.mjs):
//
//   id                 the provider ('openai', …)
//   label              its name in the notes ("<label> did not answer …")
//   resolveSettings()  → { ok: true, settings } | { ok: false, status, code, error }
//   resolveInputs(requestBody, { settings })
//                      → { ok: true, request } | { ok: false, status?, code?, error }
//                      `request` is the adapter's prepared request; the runner
//                      reads `endpoint`, `timeoutMs` and `inputImages` of it.
//   estimate(spendRequest)        → the estimate in USD a try reserves
//   send(request, { settings, idempotencyKey, resent, onPartial })
//                      → { response } once the provider answered, or a failed
//                      try { kind, … } (see IMAGE_RETRY_KINDS)
//   parse(response, { request, settings, onPartial })
//                      → { ok: true, generatedImages, usage } or a failed try;
//                      a 2xx the relay could not read is kind 'unprocessed'
//                      (booked, never retried, told as the relay's failure);
//                      a throw ends the request and books nothing
//   price({ tried, request: spendRequest }) → the try's charge for the booking
//   scrubError(tried, { settings }) → the try without any secret in its texts
//   noteCall(tried, { settings })   (optional) what the settings show of the call
//   resendSameTry(tried, request)   (optional) true when the call is sent once
//                      more as the same try (it keeps its reservation and
//                      books once); the adapter changes `request` for it
//   mayRetry(tried)    (optional) whether a failed try is tried once more;
//                      without it, the kinds in IMAGE_RETRY_KINDS are tried
//                      once more
//
// A prepared request with `resume: true` picks up a try a relay restart cut
// off (its task still runs at the provider): it was checked against the cap
// when it was first sent, so it reserves nothing now, and books once when it
// ends. A try may carry `providerRequestId` (the provider's handle of the
// job; the result carries the last one) and `note` (a line for the reply).

import { randomUUID } from 'crypto';

// What one try of an image request came to, as `kind`:
// - 'unsent': it never reached the provider (no connection, no name, no
//   TLS); nothing was billed.
// - 'timeout', 'broken', 'server': no answer in time, the connection broke
//   off after the request may have gone out, or a 5xx; it may have been
//   billed.
// - 'stream': a streamed reply that broke off, or ended without its image,
//   after the provider had started on it; it may have been billed.
// - 'refused': a 4xx (429 included); nothing came of it, a retry is refused
//   the same way.
// - 'unprocessed': a 2xx the relay could not read; billed.
// - 'throttled': the provider's rate limit refused it before any work;
//   nothing was billed. Tried once more only when the adapter says so
//   (mayRetry).
// - 'lost': the provider took the job, but the relay lost sight of it (a
//   task it could no longer read); it may have been billed, and is never
//   sent again.
// The first five are tried once more; the others never, unless the
// adapter's mayRetry says so.
export const IMAGE_RETRY_KINDS = new Set(['unsent', 'timeout', 'broken', 'server', 'stream']);
export const IMAGE_AMBIGUOUS_KINDS = new Set(['timeout', 'broken', 'server', 'stream']);
const IMAGE_UNSENT_ERROR_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const IMAGE_TIMEOUT_ERROR_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

// HTTP requests of one turn, a resend of the same try included: never more.
const IMAGE_REQUEST_MAX_CALLS = 2;

/** The `code` of a thrown fetch error and of every cause under it. */
function fetchErrorCodes(error) {
  const codes = [];
  const seen = new Set();
  const visit = (entry, depth) => {
    if (!entry || typeof entry !== 'object' || seen.has(entry) || depth > 4) return;
    seen.add(entry);
    if (entry.code) codes.push(String(entry.code));
    visit(entry.cause, depth + 1);
    if (Array.isArray(entry.errors)) for (const inner of entry.errors) visit(inner, depth + 1);
  };
  visit(error, 0);
  return codes;
}

function isTlsFailureCode(code) {
  return code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_') || code.includes('CERT') || code === 'EPROTO';
}

/** 'unsent', 'timeout' or 'broken' for an error fetch threw (see IMAGE_RETRY_KINDS). */
export function classifyImageFetchError(error) {
  if (error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError') return 'timeout';
  const codes = fetchErrorCodes(error);
  if (codes.some((code) => IMAGE_TIMEOUT_ERROR_CODES.has(code))) return 'timeout';
  if (codes.length && codes.every((code) => IMAGE_UNSENT_ERROR_CODES.has(code) || isTlsFailureCode(code))) return 'unsent';
  return 'broken';
}

/** A thrown fetch error's message with its codes, for a try's `detail`. */
export function describeImageFetchError(error) {
  const codes = [...new Set(fetchErrorCodes(error))];
  const message = String(error?.message || error || 'request error').trim();
  return codes.length ? `${message} (${codes.join(', ')})` : message;
}

function formatNoteDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  return value >= 1000 ? `${Math.round(value / 1000)} s` : `${Math.round(value)} ms`;
}

/** A note ending in a full stop (as routes/messages-helpers.mjs asSentence). */
function asSentence(text) {
  const value = String(text || '').trim();
  return !value || /[.!?]$/.test(value) ? value : `${value}.`;
}

/**
 * The run_id a resumed try (a task polled again after a restart) books
 * under: never a try number, so it cannot overwrite a try booked before.
 */
export function imageResumedRunId(scopeId) {
  return `image:${scopeId}:resumed`;
}

/** A request refused before anything was sent to the provider. */
export function imageRequestRefusal(status, code, error) {
  return { ok: false, tries: 0, sent: false, status, outcome: 'terminal', code, error, upstreamStatus: null };
}

/**
 * The failure of an image request after its tries: the note the chat shows
 * (`error`), the attempt's code, `outcome` 'uncertain' when it may have been
 * billed (else 'terminal'), and the HTTP status the generate route answers.
 * A request that never reached the provider on its last try but may have
 * been billed on the first is told as the first. `label` names the provider.
 */
export function imageFailureResult(tries, { label, timeoutMs = 0, resent = false } = {}) {
  const list = Array.isArray(tries) && tries.length ? tries : [{ kind: 'broken' }];
  const last = list[list.length - 1];
  const ambiguous = list.find((entry) => IMAGE_AMBIGUOUS_KINDS.has(entry.kind)) || null;
  const deciding = last.kind === 'unsent' && ambiguous ? ambiguous : last;
  // A resend without stream fields is the second request of a turn whose
  // first was refused for them before any work.
  const triedText = resent ? 'sent twice, once without previews' : (list.length > 1 ? 'tried twice' : 'tried once');
  const maybeBilled = 'the request may have been billed; retry the message.';
  // A refusal or an unreadable reply after a first try that may have been
  // billed: the note says so too.
  const earlierBilled = ambiguous && !IMAGE_AMBIGUOUS_KINDS.has(deciding.kind) && deciding.kind !== 'unsent'
    ? ' The first try may have been billed as well.'
    : '';
  const base = {
    ok: false,
    tries: list.length,
    sent: list.some((entry) => entry.kind !== 'unsent'),
    ...(deciding.detail ? { detail: String(deciding.detail).slice(0, 500) } : {}),
    upstreamStatus: Number.isFinite(Number(deciding.status)) && Number(deciding.status) > 0 ? Number(deciding.status) : null,
  };
  switch (deciding.kind) {
    case 'unsent':
      return { ...base, status: 502, outcome: 'terminal', code: 'IMAGE_PROVIDER_UNREACHABLE', error: `${label} could not be reached; nothing was billed; retry the message.` };
    case 'timeout': {
      const waited = deciding.ownTimeout === false ? 'in time' : `within ${formatNoteDuration(timeoutMs)}`;
      return { ...base, status: 504, outcome: 'uncertain', code: 'IMAGE_PROVIDER_NO_ANSWER', error: `${label} did not answer ${waited} (${triedText}); ${maybeBilled}` };
    }
    case 'server':
      return { ...base, status: 502, outcome: 'uncertain', code: 'IMAGE_PROVIDER_UNAVAILABLE', error: `${label} answered ${deciding.status || 'with a server error'} (${triedText}); ${maybeBilled}` };
    case 'stream':
      return { ...base, status: 502, outcome: 'uncertain', code: 'IMAGE_STREAM_BROKEN', error: `${label}'s image stream broke off before the image was complete (${triedText}); ${maybeBilled}` };
    case 'refused': {
      const message = String(deciding.message || '').trim().slice(0, 240);
      const shownStatus = deciding.status ? ` (${deciding.status})` : '';
      return {
        ...base,
        status: deciding.status >= 400 && deciding.status < 500 ? deciding.status : 502,
        outcome: 'terminal',
        code: 'IMAGE_PROVIDER_REJECTED',
        error: `${asSentence(`${label} refused the image request${shownStatus}${message ? `: ${message}` : ''}`)}${earlierBilled}`,
      };
    }
    case 'throttled':
      return {
        ...base,
        status: 429,
        outcome: ambiguous ? 'uncertain' : 'terminal',
        code: 'IMAGE_PROVIDER_RATE_LIMITED',
        error: `${label} is rate limited (${triedText}); nothing was billed for it; retry in a minute.${earlierBilled}`,
      };
    case 'lost':
      return {
        ...base,
        status: 502,
        outcome: 'uncertain',
        code: 'IMAGE_PROVIDER_NO_ANSWER',
        error: `The relay lost sight of the image job ${label} had taken${deciding.message ? ` (${String(deciding.message).trim().slice(0, 200)})` : ''}; ${maybeBilled}`,
      };
    case 'unprocessed':
      return {
        ...base,
        status: 502,
        outcome: 'terminal',
        code: 'IMAGE_REPLY_UNPROCESSED',
        relayProcessing: true,
        error: `The relay could not process the image ${label} returned (${deciding.detail || 'unknown error'}). The generation was billed; the message was not retried.${earlierBilled}`,
      };
    default:
      return { ...base, status: 502, outcome: 'uncertain', code: 'IMAGE_PROVIDER_NO_ANSWER', error: `The connection to ${label} broke off (${triedText}); ${maybeBilled}` };
  }
}

/**
 * The note on an image request that came through on its second try after a
 * first that may have reached the provider (IMAGE_AMBIGUOUS_KINDS): both may
 * have been billed. Empty when the earlier tries never went out.
 */
export function imageRetriedNote(tries, { label, timeoutMs = 0 } = {}) {
  const first = (Array.isArray(tries) ? tries : []).find((entry) => IMAGE_AMBIGUOUS_KINDS.has(entry?.kind));
  if (!first) return '';
  const tail = 'it was sent once more and the first try may have been billed as well.';
  switch (first.kind) {
    case 'timeout': {
      const waited = first.ownTimeout === false ? 'in time' : `within ${formatNoteDuration(timeoutMs)}`;
      return `${label} did not answer the first try ${waited}; ${tail}`;
    }
    case 'server':
      return `${label} answered the first try with ${first.status || 'a server error'}; ${tail}`;
    case 'stream':
      return `${label}'s image stream broke off on the first try; ${tail}`;
    default:
      return `The connection to ${label} broke off on the first try; ${tail}`;
  }
}

/**
 * The failure of an image request whose next try the daily cap stopped
 * before it was sent (`refusal`: the spend service's reserveTry). Nothing of
 * that try reached the provider; an earlier try may have been billed, and the
 * note says so then. `code` and `text` are the cap's own.
 */
export function imageCapRefusalResult(tries, refusal = {}, { code, text } = {}) {
  const list = Array.isArray(tries) ? tries : [];
  const earlierBilled = list.some((entry) => IMAGE_AMBIGUOUS_KINDS.has(entry?.kind));
  return {
    ok: false,
    tries: list.length,
    sent: list.some((entry) => entry?.kind !== 'unsent'),
    status: 409,
    outcome: earlierBilled ? 'uncertain' : 'terminal',
    code,
    error: text({ tryNumber: earlierBilled ? 2 : 1, refusal }),
    upstreamStatus: null,
  };
}

/**
 * The runner of image requests. `imageSpend` is the spend service (reserveTry,
 * settleTry, releaseTry); `tryRunId(scopeId, tryNumber)` the booking's run id,
 * `resumedRunId(scopeId)` a resumed try's (imageResumedRunId);
 * `capCode` and `capRefusalText({ tryNumber, refusal })` the cap's refusal;
 * `imagePreviews` the partial previews (begin); `pipelineStepOf(conversationId,
 * messageId)` the pipeline step a booking counts for, or null.
 */
export function createImageRequestRunner({
  imageSpend,
  tryRunId,
  resumedRunId = imageResumedRunId,
  capCode,
  capRefusalText,
  imagePreviews = null,
  pipelineStepOf = () => null,
  retryDelayMs = 2_000,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  newScopeId = () => `claim_${randomUUID()}`,
  ts = () => new Date().toISOString(),
} = {}) {
  /** One send and the reading of its reply. */
  async function sendOnce(adapter, request, context) {
    const sent = await adapter.send(request, context);
    if (!sent?.response) return sent;
    return adapter.parse(sent.response, { request, settings: context.settings, onPartial: context.onPartial });
  }

  /**
   * The image request of one turn, for the execute route and the generate
   * route alike: one or two tries, never more than two requests (nothing
   * else may send this turn again), the second only after a try that may
   * pass the second time (IMAGE_RETRY_KINDS) and `retryDelayMs`.
   *
   * `requestBody` carries { messageId, conversationId, model, prompt, n, size,
   * quality, attachments, … }. Resolves `{ ok: true, generatedImages, model,
   * endpoint, usage, tries, note? }` (`note`: imageRetriedNote's) or a failure
   * (imageFailureResult's, imageCapRefusalResult's or imageRequestRefusal's).
   *
   * With `preview` ({ conversationId, messageId }: the queue message the turn
   * answers) the owner's clients see each try start and each partial; a retry
   * drops the first try's, and the turn's end (/api/response) the rest.
   *
   * Each try is checked against the daily cap and reserves its estimate
   * right before it is sent (a resend of the same try keeps the
   * reservation); the cap refuses a try and sends nothing. When the try
   * ends, its cost is booked under the queue row (`scopeId`: the image
   * attempt, or the claim, that runs it; run id tryRunId(scopeId, n)) and its
   * reservation dropped, in one step.
   */
  async function runImageRequest(adapter, requestBody, { idempotencyKey = '', preview = null, scopeId = '', onProviderRequest = null } = {}) {
    const label = adapter.label || adapter.id;
    const resolved = adapter.resolveSettings();
    if (!resolved?.ok) return imageRequestRefusal(resolved?.status || 503, resolved?.code || 'IMAGE_PROVIDER_NOT_CONFIGURED', resolved?.error || `${label} is not configured`);
    const { settings } = resolved;
    const inputs = adapter.resolveInputs(requestBody, { settings });
    if (!inputs?.ok) return imageRequestRefusal(inputs?.status || 400, inputs?.code || 'IMAGE_REQUEST_INVALID', inputs?.error || 'Invalid image request');
    const { request } = inputs;
    const { endpoint, timeoutMs } = request;

    const previewTurn = preview && imagePreviews
      ? imagePreviews.begin({
        conversationId: preview.conversationId,
        messageId: preview.messageId,
        size: requestBody.size,
        quality: requestBody.quality,
        count: requestBody.n,
        model: requestBody.model,
      })
      : null;
    const tries = [];
    let calls = 0;
    let resent = false;
    let result = null;
    // What a try of this request costs, and where it books.
    const spendRequest = {
      model: requestBody.model,
      size: requestBody.size,
      quality: requestBody.quality,
      count: requestBody.n,
      inputImages: Number(request.inputImages) || 0,
    };
    const bookingScope = String(scopeId || '').trim() || newScopeId();
    // The try in flight's reservation: held across a resend, released (with
    // its booking, or without one) when the try ends.
    let reservation = null;
    // The provider's handle of the job (a task id), once a try has one.
    let providerRequestId = '';
    const withHandle = (out) => (providerRequestId ? { ...out, providerRequestId } : out);
    previewTurn?.started(1);
    try {
      for (;;) {
        if (!reservation && request.resume !== true) {
          const tryNumber = tries.length + 1;
          const reserved = imageSpend.reserveTry({ estimateUsd: adapter.estimate(spendRequest) });
          if (!reserved.ok) {
            console.warn(`[${ts()}] IMAGE     ${requestBody.model} ${endpoint} try=${tryNumber} stopped by the daily cap`);
            result = imageCapRefusalResult(tries, reserved, { code: capCode, text: capRefusalText });
            break;
          }
          reservation = reserved.reservation;
        }
        calls += 1;
        const tried = adapter.scrubError(await sendOnce(adapter, request, {
          settings,
          idempotencyKey,
          resent,
          onPartial: previewTurn ? (partial) => previewTurn.partial(partial) : null,
          onProviderRequest: (id) => {
            providerRequestId = String(id || '').trim() || providerRequestId;
            try { onProviderRequest?.(providerRequestId); } catch (error) {
              console.warn(`[${ts()}] IMAGE     ${requestBody.model} the provider's request id was not stored: ${error?.message || error}`);
            }
          },
        }), { settings });
        if (tried?.providerRequestId) providerRequestId = String(tried.providerRequestId);
        adapter.noteCall?.(tried, { settings });
        // A resend is the same try: it keeps the reservation and books once.
        const resend = calls < IMAGE_REQUEST_MAX_CALLS && !tried.ok && adapter.resendSameTry?.(tried, request) === true;
        if (!resend) {
          const step = pipelineStepOf(requestBody.conversationId, requestBody.messageId);
          imageSpend.settleTry(reservation, {
            conversationId: requestBody.conversationId,
            turnId: requestBody.messageId,
            // A resumed try never takes a try number: an earlier try of
            // the same attempt may have booked try1 before the restart.
            runId: request.resume === true ? resumedRunId(bookingScope) : tryRunId(bookingScope, tries.length + 1),
            model: requestBody.model,
            charge: adapter.price({ tried, request: spendRequest }),
            ...(step ? { pipeline: { ...step, images: tried.ok ? tried.generatedImages.length : 0 } } : {}),
          });
          reservation = null;
        }
        if (tried.ok) {
          const note = [imageRetriedNote(tries, { label, timeoutMs }), tried.note].filter(Boolean).join(' ');
          result = withHandle({
            ok: true,
            generatedImages: tried.generatedImages,
            model: requestBody.model,
            endpoint,
            usage: tried.usage,
            tries: tries.length + 1,
            ...(note ? { note } : {}),
          });
          break;
        }
        // The resend counts as one of the two requests, so a resend that
        // fails is final.
        if (resend) {
          resent = true;
          continue;
        }
        tries.push(tried);
        console.warn(
          `[${ts()}] IMAGE     ${requestBody.model} ${endpoint} try=${tries.length} ${tried.kind}`
          + `${tried.status ? ` status=${tried.status}` : ''}${tried.detail ? ` ${String(tried.detail).slice(0, 200)}` : ''}`,
        );
        const retry = typeof adapter.mayRetry === 'function' ? adapter.mayRetry(tried) === true : IMAGE_RETRY_KINDS.has(tried.kind);
        if (calls >= IMAGE_REQUEST_MAX_CALLS || !retry) break;
        await delay(retryDelayMs);
        previewTurn?.retry();
        previewTurn?.started(tries.length + 1);
      }
    } finally {
      // A throw or an abort: the try books nothing it did not book above.
      imageSpend.releaseTry(reservation);
      previewTurn?.ended({ ok: Boolean(result?.ok) });
    }
    return result || withHandle(imageFailureResult(tries, { label, timeoutMs, resent }));
  }

  return { runImageRequest };
}
