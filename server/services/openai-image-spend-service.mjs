/**
 * What OpenAI image turns cost this relay today, and its daily cap
 * (shared/openai-image-spend.mjs).
 *
 * One instance per relay process: the send function of image requests
 * (messages-routes runOpenAIImageRequest) asks it before each try leaves the
 * relay, and books with it when the try ends.
 *
 * - Before a try: today's booked spend (token_usage_days, provider 'openai',
 *   billing 'image', estimates included), the tries in flight today and this
 *   try's estimate against the cap, and the try's estimate reserved, in one
 *   synchronous step, so two turns cannot both pass on the same headroom.
 *   A reservation belongs to the relay-local day its try started on: a check
 *   after midnight does not see yesterday's.
 * - When a try ends: its cost booked (tokenUsageService.recordTurn, one row
 *   per try, report.at = the try's start) and its reservation dropped, in the
 *   same synchronous step. A booking that fails stays counted for its day in
 *   memory (fail closed) until a later booking writes it, or its day ends.
 * - A restart drops the reservations along with every try in flight; the
 *   recovery books an estimate for an attempt that was cut off.
 *
 * Every booking emits the spend state (OPENAI_IMAGE_USAGE_EVENT).
 *
 * Qwen image turns run on the same service with provider 'qwen' and their
 * own cap, keys, code and event (createQwenImageSpendService,
 * shared/qwen-image-spend.mjs); neither cap counts the other's spend.
 */

import {
  OPENAI_IMAGE_BOOKING_BILLING,
  OPENAI_IMAGE_BOOKING_PROVIDER,
  OPENAI_IMAGE_CAP_WARN_RATIO,
  OPENAI_IMAGE_COST_SOURCES,
  OPENAI_IMAGE_DAILY_CAP_DEFAULT_USD,
  OPENAI_IMAGE_DAILY_CAP_REACHED_CODE,
  OPENAI_IMAGE_SPEND_SETTING_KEYS,
  OPENAI_IMAGE_USAGE_EVENT,
  formatOpenAIImageUsd,
} from '../../shared/openai-image-spend.mjs';
import {
  OPENAI_AUDIO_BOOKING_BILLING,
  OPENAI_AUDIO_COST_SOURCES,
  OPENAI_AUDIO_DAILY_CAP_DEFAULT_USD,
  OPENAI_AUDIO_DAILY_CAP_REACHED_CODE,
  OPENAI_AUDIO_SPEND_SETTING_KEYS,
  OPENAI_AUDIO_USAGE_EVENT,
} from '../../shared/openai-audio-spend.mjs';
import {
  estimateOpenAIImageCost,
  openAIImageBookingModel,
  openAIImageCostFloor,
  priceOpenAIImageUsage,
} from '../../shared/openai-image-prices.mjs';
import {
  QWEN_IMAGE_BOOKING_BILLING,
  QWEN_IMAGE_BOOKING_PROVIDER,
  QWEN_IMAGE_CAP_PLACE,
  QWEN_IMAGE_COST_SOURCES,
  QWEN_IMAGE_DAILY_CAP_DEFAULT_USD,
  QWEN_IMAGE_DAILY_CAP_REACHED_CODE,
  QWEN_IMAGE_SPEND_SETTING_KEYS,
  QWEN_IMAGE_USAGE_EVENT,
} from '../../shared/qwen-image-spend.mjs';
import { estimateQwenImageCost, priceQwenImageUsage } from '../../shared/qwen-image-prices.mjs';
import { DEFAULT_QWEN_SCOPE } from '../../shared/qwen-image.mjs';
import { QWEN_SETTING_KEYS } from './qwen-provider-settings.mjs';

// A try that ended this way may have been billed without a usage to show:
// it books the estimate (a refusal only when it came after the stream had
// started). The 5xx are among them, both the HTTP status and the stream's
// server error event: OpenAI does not say they are free.
const ESTIMATED_KINDS = new Set(['timeout', 'broken', 'stream', 'unprocessed', 'server']);
// How far a try's start may lie back for its booking to keep that time
// (token-usage-service.mjs takes the relay's clock past it).
const AT_SKEW_MS = 24 * 60 * 60 * 1000;
const CAP_PLACE = 'Settings → Providers → OpenAI API';
const capRemedy = (place) => `Allow more for today in ${place}, or wait until tomorrow (relay time).`;
// A Qwen try whose answer was lost may have made its images: it books the
// estimate. Any other failure is free ("Failed requests do not incur any fees").
const QWEN_ESTIMATED_KINDS = new Set(['timeout', 'broken', 'unprocessed', 'lost']);

/** The run_id of one try: `image:<attempt or claim>:try<n>`. */
export function openAIImageTryRunId(scopeId, tryNumber) {
  return `image:${scopeId}:try${tryNumber}`;
}

/** The run_id of the estimate the recovery books for an attempt cut off. */
export function openAIImageRecoveredRunId(attemptId) {
  return `image:${attemptId}:recovered`;
}

/**
 * What one ended try books, or null for nothing:
 * - the usage OpenAI reported, whenever any was read (a completed reply, or
 *   the completed events before a stream broke off, or a 2xx the relay could
 *   not process), priced as it is;
 * - a reply with its images but no usage: the per-image floor × count;
 * - a try that may have been billed without a usage: the estimate, with the
 *   partials it received;
 * - nothing for a try that never reached OpenAI, or a refusal before any work.
 * `request` is `{ model, size, quality, count, inputImages }`.
 */
export function openAIImageTryCharge({ tried, request }) {
  if (!tried) return null;
  const priced = tried.usage ? priceOpenAIImageUsage({ model: request.model, usage: tried.usage }) : null;
  if (priced) {
    return {
      basis: 'usage',
      inputTokens: priced.inputTokens,
      outputTokens: priced.outputTokens,
      costUsd: priced.costUsd,
      costSource: priced.source,
      costUnknown: priced.costUnknown,
    };
  }
  let estimate = null;
  let basis = 'estimate';
  if (tried.ok) {
    estimate = openAIImageCostFloor(request);
    basis = 'floor';
  } else if (ESTIMATED_KINDS.has(tried.kind) || (tried.kind === 'refused' && tried.streamed === true)) {
    estimate = estimateOpenAIImageCost({ ...request, partials: tried.partials || 0 });
  }
  if (!estimate) return null;
  return {
    basis,
    inputTokens: null,
    outputTokens: null,
    costUsd: estimate.costUsd,
    costSource: OPENAI_IMAGE_COST_SOURCES.estimate,
    costUnknown: estimate.costUnknown,
  };
}

/**
 * The failure note of a try the cap stopped before it was sent
 * (`refusal`: reserveTry's). On the first try nothing went to OpenAI; on the
 * second the first may have been billed.
 */
export function openAIImageCapRefusalText(options = {}) {
  return imageCapRefusalText(options, { providerLabel: 'OpenAI', place: CAP_PLACE });
}

/** The same for a Qwen try (its own cap, its own settings). */
export function qwenImageCapRefusalText(options = {}) {
  return imageCapRefusalText(options, { providerLabel: 'Qwen', place: QWEN_IMAGE_CAP_PLACE });
}

function imageCapRefusalText({ tryNumber = 1, refusal = {}, label = 'image', unit = 'turn' } = {}, { providerLabel, place }) {
  const first = tryNumber <= 1;
  // A chat turn is retried as a message; a pipeline step as a step.
  const retry = unit === 'step' ? 'Retry the step.' : 'Retry the message.';
  if (refusal.unreadable) {
    return first
      ? `The relay could not read today's ${providerLabel} ${label} spend, so nothing was sent to ${providerLabel}. ${retry}`
      : `The first try may have been billed, and the relay could not read today's ${providerLabel} ${label} spend, so the second was not sent. ${retry}`;
  }
  const figures = `today's estimated ${providerLabel} ${label} spend on this relay, ${formatOpenAIImageUsd(refusal.spentUsd)}, and this ${first ? unit : 'try'}'s estimate, ${formatOpenAIImageUsd(refusal.estimateUsd)}, would pass the daily cap of ${formatOpenAIImageUsd(refusal.capUsd)}`;
  return first
    ? `${figures.charAt(0).toUpperCase()}${figures.slice(1)}, so nothing was sent to ${providerLabel}. ${capRemedy(place)}`
    : `The first try may have been billed, and the daily cap stopped the second: ${figures}. ${capRemedy(place)}`;
}

function dayFormatter(timeZone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
  }
}

function usd(value) {
  return Math.round((Number(value) || 0) * 1e6) / 1e6;
}

// An app_settings value as text: stored plain or as JSON.
function settingText(raw) {
  const text = String(raw ?? '').trim();
  if (text.startsWith('"')) {
    try { return String(JSON.parse(text)).trim(); } catch {}
  }
  return text;
}

function countGeneratedImages(attachmentsJson) {
  try {
    const list = JSON.parse(String(attachmentsJson || '[]'));
    return Array.isArray(list) ? list.filter((entry) => entry?.generatedImage).length : 0;
  } catch {
    return 0;
  }
}

/**
 * The spend service of one OpenAI billing kind. Images are the default; the
 * audio cap (shared/openai-audio-spend.mjs) is the same service with its own
 * billing, setting keys, default cap, refusal code, event and words.
 */
export function createOpenAIImageSpendService({
  // The booking's provider: 'openai', or 'qwen' (createQwenImageSpendService).
  provider = OPENAI_IMAGE_BOOKING_PROVIDER,
  billing = OPENAI_IMAGE_BOOKING_BILLING,
  settingKeys = OPENAI_IMAGE_SPEND_SETTING_KEYS,
  defaultCapUsd = OPENAI_IMAGE_DAILY_CAP_DEFAULT_USD,
  reachedCode = OPENAI_IMAGE_DAILY_CAP_REACHED_CODE,
  usageEvent = OPENAI_IMAGE_USAGE_EVENT,
  estimateSource = OPENAI_IMAGE_COST_SOURCES.estimate,
  // The word in the cap's texts and logs: 'image' or 'audio'.
  label = 'image',
  // The model name a booking row carries.
  bookingModel = openAIImageBookingModel,
  // The provider's name in the refusals, and where the owner lifts its cap.
  providerLabel = 'OpenAI',
  capPlace = CAP_PLACE,
  // ({ ...request, model }) → { costUsd, costUnknown }: the recovery's estimate.
  estimateRecovered = estimateOpenAIImageCost,
  tokenUsageService = null,
  // (key) → the app_settings value as text, '' when unset.
  readSetting = () => '',
  // For a chat's image count (messages); optional.
  db = null,
  // (event, payload) → the owner's clients.
  emit = null,
  now = () => Date.now(),
  timeZone = undefined,
  logger = console,
} = {}) {
  const ownFormat = dayFormatter(timeZone);
  const localDay = (ms) => (typeof tokenUsageService?.localDay === 'function'
    ? tokenUsageService.localDay(ms)
    : ownFormat.format(new Date(ms)));
  const reservations = new Map();
  let reservationSeq = 0;
  // Bookings the token tables did not take: { day, usd, estimate, unknown,
  // conversationId, turnId, runId, args }.
  let unbooked = [];
  const warned = new Set();
  const warnOnce = (key, text) => {
    if (warned.has(key)) return;
    warned.add(key);
    logger?.warn?.(text);
  };

  function readCap(nowMs) {
    const day = localDay(nowMs);
    let capUsd = defaultCapUsd;
    let overrideDay = '';
    let overrideAt = '';
    try {
      const raw = settingText(readSetting(settingKeys.dailyCapUsd));
      if (raw !== '') {
        const value = Number(raw);
        // A value that cannot be read keeps the default: never no cap.
        if (Number.isFinite(value) && value >= 0) capUsd = value;
      }
      overrideDay = settingText(readSetting(settingKeys.overrideDay));
      overrideAt = settingText(readSetting(settingKeys.overrideAt));
    } catch (error) {
      warnOnce('settings', `[${label}-spend] the cap settings could not be read; the default cap applies: ${error?.message || error}`);
    }
    const allowedToday = Boolean(overrideDay) && overrideDay === day;
    return { day, capUsd: capUsd > 0 ? capUsd : null, allowedToday, allowedAt: allowedToday ? (overrideAt || null) : null };
  }

  // Booked today and this month (day rows), or null when they cannot be read.
  function readBooked(nowMs) {
    if (!tokenUsageService?.readPeriods) return { today: 0, month: 0 };
    try {
      const periods = tokenUsageService.readPeriods({ provider, now: nowMs });
      const group = periods?.groups?.find((entry) => entry.billing === billing);
      return { today: Number(group?.periods?.today?.costUsd || 0), month: Number(group?.periods?.month?.costUsd || 0) };
    } catch (error) {
      warnOnce('read', `[${label}-spend] today's ${label} spend could not be read: ${error?.message || error}`);
      return null;
    }
  }

  function reservedFor(day) {
    let sum = 0;
    for (const entry of reservations.values()) if (entry.day === day) sum += entry.usd;
    return sum;
  }

  function unbookedFor(filter) {
    let sum = 0;
    for (const entry of unbooked) if (filter(entry)) sum += entry.usd;
    return sum;
  }

  // The cap's figures without the turn rows: for the checks.
  function snapshot(nowMs) {
    const cap = readCap(nowMs);
    const booked = readBooked(nowMs);
    const month = cap.day.slice(0, 7);
    const spentUsd = (booked?.today || 0) + unbookedFor((entry) => entry.day === cap.day);
    const monthUsd = (booked?.month || 0) + unbookedFor((entry) => entry.day.startsWith(`${month}-`));
    return { ...cap, unreadable: !booked, spentUsd, monthUsd, reservedUsd: reservedFor(cap.day) };
  }

  /**
   * Before a try leaves the relay: refused (`{ ok:false, … }`, nothing to
   * send) when today's spend, the tries in flight and this estimate would
   * pass the cap and today is not allowed; else the estimate is reserved
   * (`{ ok:true, reservation }`) until settleTry or releaseTry.
   */
  function reserveTry({ estimateUsd = 0, startedAtMs = now() } = {}) {
    const state = snapshot(startedAtMs);
    const estimate = usd(estimateUsd);
    if (state.capUsd !== null && !state.allowedToday) {
      if (state.unreadable) return { ok: false, unreadable: true, day: state.day, capUsd: state.capUsd, estimateUsd: estimate };
      const spentUsd = usd(state.spentUsd + state.reservedUsd);
      if (spentUsd + estimate > state.capUsd + 1e-9) {
        return { ok: false, day: state.day, spentUsd, estimateUsd: estimate, capUsd: state.capUsd };
      }
    }
    reservationSeq += 1;
    const reservation = { id: reservationSeq, day: state.day, usd: estimate, startedAtMs };
    reservations.set(reservation.id, { day: reservation.day, usd: estimate });
    return { ok: true, reservation };
  }

  /** Drops a reservation whose try books nothing (a refusal, a throw, an abort). */
  function releaseTry(reservation) {
    if (reservation) reservations.delete(reservation.id);
  }

  function tryRecord(entry) {
    if (!tokenUsageService?.recordTurn) return false;
    try {
      return Boolean(tokenUsageService.recordTurn(entry.args));
    } catch (error) {
      warnOnce(`book:${error?.message || error}`, `[${label}-spend] booking an ${label} try failed; it stays counted in memory: ${error?.message || error}`);
      return false;
    }
  }

  // Books one row, after the ones that failed before; whatever the tables
  // do not take stays counted for its day.
  function book(entry) {
    const today = localDay(now());
    if (unbooked.length) {
      const kept = [];
      for (const earlier of unbooked) {
        if (tryRecord(earlier)) continue;
        if (earlier.day < today) {
          logger?.warn?.(`[${label}-spend] an ${label} try of ${earlier.day} (${formatOpenAIImageUsd(earlier.usd)}) could not be booked and is dropped with its day`);
          continue;
        }
        kept.push(earlier);
      }
      unbooked = kept;
    }
    if (tryRecord(entry)) return true;
    if (!tokenUsageService?.recordTurn) warnOnce('no-service', `[${label}-spend] no token usage storage: ${label} costs are counted in memory only`);
    else warnOnce('null', `[${label}-spend] the token usage tables are not there: ${label} costs are counted in memory until they are`);
    unbooked.push(entry);
    return false;
  }

  // `pipeline`: { runId, stepId, images } of a pipeline step's image try, or
  // { runId, stepId, clips, seconds } of an audio try; or null. The row's
  // count column (`images`) holds the images or the clips.
  function bookingEntry({ conversationId, turnId, runId, model, atMs, charge, pipeline = null }) {
    const nowMs = now();
    const dayMs = Number.isFinite(atMs) && Math.abs(atMs - nowMs) <= AT_SKEW_MS ? atMs : nowMs;
    const count = (value) => (Number.isInteger(value) ? value : null);
    const tag = pipeline?.runId
      ? {
        pipeline: {
          runId: String(pipeline.runId),
          stepId: String(pipeline.stepId || ''),
          ...(pipeline.clips !== undefined
            ? { clips: count(pipeline.clips), ...(Number.isFinite(pipeline.seconds) ? { seconds: pipeline.seconds } : {}) }
            : { images: count(pipeline.images) }),
        },
      }
      : {};
    return {
      day: localDay(dayMs),
      usd: usd(charge.costUsd),
      estimate: charge.costSource === estimateSource,
      unknown: charge.costUnknown === true,
      conversationId: String(conversationId || ''),
      turnId: String(turnId || ''),
      runId,
      args: {
        conversationId: String(conversationId || ''),
        provider,
        billing,
        report: {
          turnId: String(turnId || ''),
          runId,
          nativeSessionId: null,
          responseMessageId: null,
          at: new Date(dayMs).toISOString(),
          models: [{
            model: bookingModel(model),
            inputTokens: charge.inputTokens ?? null,
            outputTokens: charge.outputTokens ?? null,
            costUsd: usd(charge.costUsd),
            costSource: charge.costSource,
            costUnknown: charge.costUnknown === true,
          }],
          ...tag,
        },
      },
    };
  }

  /**
   * A try ended: its reservation dropped and its cost (openAIImageTryCharge;
   * null books nothing) booked, synchronously. Returns whether a row was
   * written (false: none, or kept in memory). A pipeline step's try names
   * `pipeline` ({ runId, stepId, images }); its row carries them.
   */
  function settleTry(reservation, { conversationId, turnId, runId, model, charge = null, pipeline = null } = {}) {
    releaseTry(reservation);
    if (!charge) return false;
    const written = book(bookingEntry({ conversationId, turnId, runId, model, atMs: reservation?.startedAtMs, charge, pipeline }));
    notifyImageSpendChanged();
    return written;
  }

  /**
   * The recovery found an attempt cut off while it ran (`started`): its
   * estimate, as `image:<attemptId>:recovered`, unless a try of that attempt
   * was booked already. Returns whether it booked.
   *
   * With `runId` (a resumed Qwen task that could not be polled again) it
   * books under that run id, unless that very row exists: the tries booked
   * before the restart are other tasks.
   */
  function bookRecovered({ conversationId, turnId, attemptId, model, startedAt, request, runId = '' }) {
    if (!attemptId || !turnId) return false;
    const exact = String(runId || '').trim();
    const prefix = `image:${attemptId}:`;
    const taken = exact ? (id) => String(id || '') === exact : (id) => String(id || '').startsWith(prefix);
    let rows = [];
    try {
      rows = tokenUsageService?.readTurn?.(turnId)?.rows || [];
    } catch {}
    if (rows.some((row) => taken(row.runId))) return false;
    if (unbooked.some((entry) => taken(entry.runId))) return false;
    const estimate = estimateRecovered({ ...request, model });
    book(bookingEntry({
      conversationId,
      turnId,
      runId: exact || openAIImageRecoveredRunId(attemptId),
      model,
      atMs: Date.parse(String(startedAt || '')),
      charge: {
        inputTokens: null,
        outputTokens: null,
        costUsd: estimate.costUsd,
        costSource: estimateSource,
        costUnknown: estimate.costUnknown,
      },
    }));
    notifyImageSpendChanged();
    return true;
  }

  function imageRows(rows) {
    return (rows || []).filter((row) => row.provider === provider && row.billing === billing);
  }

  /**
   * What one turn's tries were booked at (the reply line):
   * `{ costUsd, estimated, unknownPrice, tries }`, or null when none.
   */
  function turnCost(turnId) {
    const id = String(turnId || '');
    let rows = [];
    try {
      rows = imageRows(tokenUsageService?.readTurn?.(id)?.rows);
    } catch {}
    const parts = [
      ...rows.map((row) => ({ usd: Number(row.costUsd || 0), estimate: row.costSource === estimateSource, unknown: row.costUnknown === true })),
      ...unbooked.filter((entry) => entry.turnId === id).map((entry) => ({ usd: entry.usd, estimate: entry.estimate, unknown: entry.unknown })),
    ];
    if (!parts.length) return null;
    return {
      costUsd: usd(parts.reduce((sum, part) => sum + part.usd, 0)),
      estimated: parts.some((part) => part.estimate),
      unknownPrice: parts.some((part) => part.unknown),
      tries: parts.length,
    };
  }

  function readImageTurnRows(filter) {
    try {
      return imageRows(tokenUsageService?.readTurnRows?.({
        provider,
        billing,
        ...filter,
      }));
    } catch {
      return [];
    }
  }

  function conversationImages(conversationId) {
    if (!db?.prepare) return 0;
    try {
      const rows = db.prepare(`SELECT attachments FROM messages WHERE conversation_id = ? AND role = 'assistant' AND attachments IS NOT NULL`).all(conversationId) || [];
      return rows.reduce((sum, row) => sum + countGeneratedImages(row.attachments), 0);
    } catch {
      return 0;
    }
  }

  /**
   * The spend state (shared/openai-image-spend.mjs); with `conversationId`
   * also that chat's `{ costUsd, estimatedUsd, images, tries }`. The estimate
   * and unknown-price shares come from the turn rows (the day rows keep no
   * cost_source): a deleted chat's rows are gone from them.
   */
  function buildState({ conversationId = null, nowMs = now() } = {}) {
    const state = snapshot(nowMs);
    const todayRows = readImageTurnRows({ day: state.day });
    const todayUnbooked = unbooked.filter((entry) => entry.day === state.day);
    const estimatedUsd = todayRows.filter((row) => row.costSource === estimateSource).reduce((sum, row) => sum + Number(row.costUsd || 0), 0)
      + todayUnbooked.filter((entry) => entry.estimate).reduce((sum, entry) => sum + entry.usd, 0);
    const unknownPriceUsd = todayRows.filter((row) => row.costUnknown).reduce((sum, row) => sum + Number(row.costUsd || 0), 0)
      + todayUnbooked.filter((entry) => entry.unknown).reduce((sum, entry) => sum + entry.usd, 0);
    const used = state.spentUsd + state.reservedUsd;
    const ratio = state.capUsd !== null ? used / state.capUsd : null;
    const out = {
      day: state.day,
      capUsd: state.capUsd,
      spentUsd: usd(state.spentUsd),
      reservedUsd: usd(state.reservedUsd),
      estimatedUsd: usd(estimatedUsd),
      unknownPriceUsd: usd(unknownPriceUsd),
      monthUsd: usd(state.monthUsd),
      ratio: ratio === null ? null : Math.round(ratio * 10000) / 10000,
      warning: ratio !== null && ratio >= OPENAI_IMAGE_CAP_WARN_RATIO,
      reached: state.capUsd !== null && used >= state.capUsd - 1e-9,
      allowedToday: state.allowedToday,
      allowedAt: state.allowedAt,
    };
    if (conversationId) {
      const id = String(conversationId);
      const rows = readImageTurnRows({ conversationId: id });
      const pending = unbooked.filter((entry) => entry.conversationId === id);
      out.conversation = {
        costUsd: usd(rows.reduce((sum, row) => sum + Number(row.costUsd || 0), 0) + pending.reduce((sum, entry) => sum + entry.usd, 0)),
        estimatedUsd: usd(rows.filter((row) => row.costSource === estimateSource).reduce((sum, row) => sum + Number(row.costUsd || 0), 0)
          + pending.filter((entry) => entry.estimate).reduce((sum, entry) => sum + entry.usd, 0)),
        images: conversationImages(id),
        tries: rows.length + pending.length,
      };
    }
    return out;
  }

  /**
   * A send to an image model (POST /api/message), any sender: null, or
   * `{ code, error }` while today's booked and reserved spend has reached
   * the cap and today is not allowed.
   */
  function sendRefusal({ nowMs = now() } = {}) {
    const state = snapshot(nowMs);
    if (state.capUsd === null || state.allowedToday) return null;
    if (state.unreadable) {
      return {
        code: reachedCode,
        error: `The relay could not read today's ${providerLabel} ${label} spend, so it cannot check the daily cap. Nothing was sent.`,
      };
    }
    const used = state.spentUsd + state.reservedUsd;
    if (used < state.capUsd - 1e-9) return null;
    return {
      code: reachedCode,
      error: `Today's estimated ${providerLabel} ${label} spend on this relay, ${formatOpenAIImageUsd(used)}, has reached the daily cap of ${formatOpenAIImageUsd(state.capUsd)} (${capPlace}). Nothing was sent. Allow more for today there, or wait until tomorrow (relay time).`,
    };
  }

  /** Emits the spend state to the owner's clients: after a booking, a cap or an override change. */
  function notifyImageSpendChanged() {
    if (typeof emit !== 'function') return;
    try {
      emit(usageEvent, buildState());
    } catch (error) {
      warnOnce(`emit:${error?.message || error}`, `[${label}-spend] the spend state could not be sent: ${error?.message || error}`);
    }
  }

  return {
    localDay: (ms = now()) => localDay(ms),
    reserveTry,
    releaseTry,
    settleTry,
    bookRecovered,
    turnCost,
    buildState,
    sendRefusal,
    notifyImageSpendChanged,
  };
}

/**
 * OpenAI speech (the pipelines' audio segment) against its own daily cap:
 * the same service, billing 'audio' (shared/openai-audio-spend.mjs).
 */
export function createOpenAIAudioSpendService(deps = {}) {
  return createOpenAIImageSpendService({
    billing: OPENAI_AUDIO_BOOKING_BILLING,
    settingKeys: OPENAI_AUDIO_SPEND_SETTING_KEYS,
    defaultCapUsd: OPENAI_AUDIO_DAILY_CAP_DEFAULT_USD,
    reachedCode: OPENAI_AUDIO_DAILY_CAP_REACHED_CODE,
    usageEvent: OPENAI_AUDIO_USAGE_EVENT,
    estimateSource: OPENAI_AUDIO_COST_SOURCES.estimate,
    label: 'audio',
    bookingModel: (model) => String(model || '').trim() || 'unknown',
    ...deps,
  });
}

/**
 * What one ended Qwen try books (adapter.price), or null for nothing:
 * - the usage Qwen reported on a try that made images, priced at the scope's
 *   row (shared/qwen-image-prices.mjs);
 * - a try with its images but no usage: the estimate (`floor`);
 * - a try whose answer was lost (a timeout, a broken or unreadable answer, a
 *   task the relay could not read again): the estimate, or the usage when
 *   some was read;
 * - nothing for any other failure: Qwen does not bill a failed request.
 * `request` is `{ model, size, count, inputImages }`; `scope` the price row's.
 */
export function qwenImageTryCharge({ tried, request = {}, scope = DEFAULT_QWEN_SCOPE } = {}) {
  if (!tried) return null;
  const lost = !tried.ok && QWEN_ESTIMATED_KINDS.has(tried.kind);
  if (!tried.ok && !lost) return null;
  const priced = tried.usage ? priceQwenImageUsage(tried.usage, scope) : null;
  if (priced) {
    return {
      basis: 'usage',
      inputTokens: null,
      outputTokens: null,
      costUsd: priced.costUsd,
      costSource: priced.source,
      costUnknown: priced.costUnknown,
    };
  }
  const estimate = estimateQwenImageCost({ ...request, scope });
  return {
    basis: tried.ok ? 'floor' : 'estimate',
    inputTokens: null,
    outputTokens: null,
    costUsd: estimate.costUsd,
    costSource: QWEN_IMAGE_COST_SOURCES.estimate,
    costUnknown: estimate.costUnknown,
  };
}

/**
 * Qwen Image turns against their own daily cap: the same service, provider
 * 'qwen', billing 'image' (shared/qwen-image-spend.mjs). The recovery's
 * estimate prices at the scope the settings name.
 */
export function createQwenImageSpendService({ readScope = null, ...deps } = {}) {
  const readSetting = typeof deps.readSetting === 'function' ? deps.readSetting : () => '';
  // The scope the price row comes from: `readScope()` (the settings service's
  // resolved scope) when given, else the stored setting.
  const scopeOf = typeof readScope === 'function' ? readScope : () => {
    try {
      return settingText(readSetting(QWEN_SETTING_KEYS.scope)) || DEFAULT_QWEN_SCOPE;
    } catch {
      return DEFAULT_QWEN_SCOPE;
    }
  };
  return createOpenAIImageSpendService({
    provider: QWEN_IMAGE_BOOKING_PROVIDER,
    billing: QWEN_IMAGE_BOOKING_BILLING,
    settingKeys: QWEN_IMAGE_SPEND_SETTING_KEYS,
    defaultCapUsd: QWEN_IMAGE_DAILY_CAP_DEFAULT_USD,
    reachedCode: QWEN_IMAGE_DAILY_CAP_REACHED_CODE,
    usageEvent: QWEN_IMAGE_USAGE_EVENT,
    estimateSource: QWEN_IMAGE_COST_SOURCES.estimate,
    providerLabel: 'Qwen',
    capPlace: QWEN_IMAGE_CAP_PLACE,
    bookingModel: (model) => String(model || '').trim() || 'unknown',
    estimateRecovered: (request) => estimateQwenImageCost({ ...request, scope: scopeOf() }),
    ...deps,
  });
}

/**
 * The image spend services of one relay, one per provider, each with its own
 * cap: `{ openai, qwen }`.
 */
export function createImageSpendServices(deps = {}) {
  return { openai: createOpenAIImageSpendService(deps), qwen: createQwenImageSpendService(deps) };
}
