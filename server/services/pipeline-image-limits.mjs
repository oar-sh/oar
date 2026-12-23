/**
 * A pipeline's image limits: `limits.images_per_run` and
 * `limits.image_spend_per_day_usd`, read against the image bookings that
 * carry the run (turn_token_usage.pipeline_run_id, migration 0067).
 *
 * - Images per run: the images booked for the run, plus those reserved by
 *   its tries in flight, plus the ones asked for.
 * - Spend per pipeline and day: the image cost booked today (relay-local day,
 *   as the bookings) for all the pipeline's runs, plus what is reserved,
 *   plus the estimate.
 * - The relay's own daily cap stays above both: when today is not allowed
 *   past it, the cap left today counts too (the image spend service still
 *   refuses a try past it, as before).
 *
 * reserve() checks and holds the asked images and estimate in one
 * synchronous step, so two steps of a run cannot both pass on the same
 * headroom; release() drops the hold once the try is booked or refused. A
 * restart drops the holds with the tries in flight.
 *
 * What is crossed comes back by name, with the figures, for the step's hold
 * card: "Allow N more for this run" passes `allow` ({ images, usd })
 * on the next check.
 */

import { BOOKING_TABLE, hasBookingPipelineColumns } from '../migrations/0067-pipeline-files.mjs';
import { PIPELINE_RUNS_TABLE } from '../migrations/0062-pipeline-runs.mjs';
import { OPENAI_IMAGE_BOOKING_BILLING, OPENAI_IMAGE_BOOKING_PROVIDER } from '../../shared/openai-image-spend.mjs';

export const PIPELINE_IMAGE_LIMITS = Object.freeze({
  imagesPerRun: 'images_per_run',
  spendPerDay: 'image_spend_per_day_usd',
  relayCap: 'relay_daily_cap',
});
// The audio segment's: clips per run (the booking's `images` column counts
// them), no spend per pipeline and day of its own; the relay's audio cap.
export const PIPELINE_AUDIO_LIMITS = Object.freeze({
  imagesPerRun: 'audio_per_run',
  spendPerDay: null,
  relayCap: 'relay_daily_cap',
});

const EPSILON = 1e-9;
const round6 = (value) => Math.round(Number(value || 0) * 1e6) / 1e6;
const wholeOrNull = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
const amountOrNull = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

/** A pipeline's `limits` map as numbers; a limit not set (or not valid) is null. */
export function pipelineImageLimits(limits, names = PIPELINE_IMAGE_LIMITS) {
  return {
    imagesPerRun: wholeOrNull(limits?.[names.imagesPerRun]),
    spendPerDayUsd: names.spendPerDay ? amountOrNull(limits?.[names.spendPerDay]) : null,
  };
}

export function createPipelineImageLimits({
  db,
  // The bookings counted (billing 'image', or 'audio') and the limits' names.
  billing = OPENAI_IMAGE_BOOKING_BILLING,
  names = PIPELINE_IMAGE_LIMITS,
  // The image spend service (openai-image-spend-service.mjs): its localDay and
  // its state for the relay cap; optional.
  imageSpend = null,
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineImageLimits requires db');
  const holds = new Map();
  let holdSeq = 0;
  let stmts = null;
  const warned = new Set();
  const warnOnce = (text) => {
    if (warned.has(text)) return;
    warned.add(text);
    logger?.warn?.(text);
  };

  const localDay = (ms) => (typeof imageSpend?.localDay === 'function'
    ? imageSpend.localDay(ms)
    : new Date(ms).toISOString().slice(0, 10));

  function ready() {
    if (stmts) return stmts;
    if (!hasBookingPipelineColumns(db)) return null;
    stmts = {
      run: db.prepare(`
        SELECT COALESCE(SUM(images), 0) AS images, COALESCE(SUM(cost_usd), 0) AS usd FROM ${BOOKING_TABLE}
        WHERE pipeline_run_id = ? AND provider = ? AND billing = ?
      `),
      pipelineDay: db.prepare(`
        SELECT COALESCE(SUM(t.cost_usd), 0) AS usd FROM ${BOOKING_TABLE} t
        JOIN ${PIPELINE_RUNS_TABLE} r ON r.id = t.pipeline_run_id
        WHERE r.pipeline_id = ? AND t.day = ? AND t.provider = ? AND t.billing = ?
      `),
    };
    return stmts;
  }

  function held(filter) {
    let images = 0;
    let usd = 0;
    for (const hold of holds.values()) {
      if (!filter(hold)) continue;
      images += hold.images;
      usd += hold.usd;
    }
    return { images, usd };
  }

  /**
   * What the run and the pipeline have used: `{ day, runImages, runUsd,
   * pipelineDayUsd }` (bookings and holds), or null when the bookings
   * cannot be read.
   */
  function usage({ pipelineId, runId, nowMs = now() } = {}) {
    const day = localDay(nowMs);
    let s;
    try {
      s = ready();
    } catch (error) {
      warnOnce(`[pipeline-${billing}] the ${billing} bookings could not be read: ${error?.message || error}`);
      return null;
    }
    if (!s) return null;
    try {
      const image = [OPENAI_IMAGE_BOOKING_PROVIDER, billing];
      const run = s.run.get(String(runId || ''), ...image) || {};
      const today = s.pipelineDay.get(String(pipelineId || ''), day, ...image) || {};
      const runHeld = held((hold) => hold.runId === runId);
      const dayHeld = held((hold) => hold.pipelineId === pipelineId && hold.day === day);
      return {
        day,
        runImages: Number(run.images || 0) + runHeld.images,
        runUsd: round6(Number(run.usd || 0) + runHeld.usd),
        pipelineDayUsd: round6(Number(today.usd || 0) + dayHeld.usd),
      };
    } catch (error) {
      warnOnce(`[pipeline-${billing}] the ${billing} bookings could not be read: ${error?.message || error}`);
      return null;
    }
  }

  // The relay cap left today, or null when there is none (no cap, or today
  // allowed past it).
  function relayCap(nowMs) {
    let state = null;
    try {
      state = imageSpend?.buildState?.({ nowMs }) || null;
    } catch {
      state = null;
    }
    if (!state || state.capUsd === null || state.capUsd === undefined || state.allowedToday) return null;
    return { capUsd: state.capUsd, usedUsd: round6(Number(state.spentUsd || 0) + Number(state.reservedUsd || 0)) };
  }

  /**
   * Whether a try of `images` images at `estimateUsd` stays inside the
   * pipeline's `limits` (its header map) and the relay cap. Answers
   * `{ ok: true, usage }`, or `{ ok: false, crossed, usage }` with one entry
   * per limit crossed: `{ limit, max, used, asking }` (images, or USD), or
   * `{ ok: false, unreadable: true }` when a limit is set and the bookings
   * cannot be read. `allow` ({ images, usd }) is what the owner allowed this
   * run past the pipeline's limits.
   */
  function check({ pipelineId, runId, limits = {}, images = 1, estimateUsd = 0, allow = {}, nowMs = now() } = {}) {
    const own = pipelineImageLimits(limits, names);
    const asking = { images: wholeOrNull(images) ?? 0, usd: amountOrNull(estimateUsd) ?? 0 };
    const cap = relayCap(nowMs);
    const used = usage({ pipelineId, runId, nowMs });
    if (!used && (own.imagesPerRun !== null || own.spendPerDayUsd !== null)) {
      return { ok: false, unreadable: true, crossed: [], usage: null };
    }
    const crossed = [];
    if (own.imagesPerRun !== null) {
      const max = own.imagesPerRun + (wholeOrNull(allow.images) ?? 0);
      if (used.runImages + asking.images > max) {
        crossed.push({ limit: names.imagesPerRun, max, used: used.runImages, asking: asking.images });
      }
    }
    if (own.spendPerDayUsd !== null) {
      const max = round6(own.spendPerDayUsd + (amountOrNull(allow.usd) ?? 0));
      if (used.pipelineDayUsd + asking.usd > max + EPSILON) {
        crossed.push({ limit: names.spendPerDay, max, used: used.pipelineDayUsd, asking: round6(asking.usd) });
      }
    }
    if (cap && cap.usedUsd + asking.usd > cap.capUsd + EPSILON) {
      crossed.push({ limit: names.relayCap, max: cap.capUsd, used: cap.usedUsd, asking: round6(asking.usd) });
    }
    return crossed.length ? { ok: false, crossed, usage: used } : { ok: true, usage: used };
  }

  /**
   * check(), and when it passes the asked images and estimate are held for
   * the run until release(): `{ ok: true, reservation, usage }`.
   */
  function reserve(args = {}) {
    const nowMs = args.nowMs ?? now();
    const answer = check({ ...args, nowMs });
    if (!answer.ok) return answer;
    holdSeq += 1;
    const reservation = {
      id: holdSeq,
      pipelineId: args.pipelineId,
      runId: args.runId,
      day: localDay(nowMs),
      images: wholeOrNull(args.images ?? 1) ?? 0,
      usd: amountOrNull(args.estimateUsd ?? 0) ?? 0,
    };
    holds.set(reservation.id, reservation);
    return { ok: true, reservation: { id: reservation.id }, usage: answer.usage };
  }

  /** Drops a hold: its try was booked (the booking counts now) or never sent. */
  function release(reservation) {
    if (reservation?.id) holds.delete(reservation.id);
  }

  return { usage, check, reserve, release };
}
