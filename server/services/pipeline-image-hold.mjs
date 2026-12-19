// The image limits of a pipeline step (plan S6 item 4, decision 14): before an
// image step sends its turn, its images and estimate are checked and held
// against the run's pinned `limits` (pipeline-image-limits.mjs). A step that
// would cross `images_per_run` or `image_spend_per_day_usd` holds with a card:
//
//   - "Allow N more images for this run" / "Allow $X more image spend today
//     for this run": this run only; the step checks again and goes on.
//   - "Raise the pipeline limit to M images" / "... to $Y a day": a new
//     revision of the pipeline for the runs to come; this run keeps its pin
//     and counts the raise as its allow (M less the pinned limit).
//   - "Stop run".
//
// Allow and Raise are taken only from an answer on this relay's own UI; Stop
// from any. A card dismissed keeps the step held (the engine keeps the hold).
// The relay's daily cap is not a card: a step that would pass it fails with
// the image spend's own words, as a turn sent by hand would (the cap wins
// when it and a pipeline limit are crossed together).
//
// What this run was allowed is read back from the answered cards of its
// steps (relay_asks), so a restart keeps it.

import { OPENAI_IMAGE_DAILY_CAP_REACHED_CODE } from '../../shared/openai-image-spend.mjs';
import { openAIImageCapRefusalText } from './openai-image-spend-service.mjs';

export const PIPELINE_IMAGE_HOLD_SYSTEM = 'pipeline_hold';
export const PIPELINE_IMAGE_LIMIT_NAMES = Object.freeze({
  imagesPerRun: 'images_per_run',
  spendPerDay: 'image_spend_per_day_usd',
  relayCap: 'relay_daily_cap',
});
export const IMAGE_HOLD_STOP = 'Stop run';
export const IMAGE_HOLD_RETRY = 'Check again';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const cents = (value) => Math.ceil(Math.round(Number(value || 0) * 1e6) / 1e4) / 100;
const money = (value) => `$${cents(value).toFixed(2)}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** The card labels of a crossed limit; `parseLabel` reads them back. */
export function imageHoldLabels(crossed) {
  if (crossed.limit === PIPELINE_IMAGE_LIMIT_NAMES.imagesPerRun) {
    const need = Math.max(1, crossed.used + crossed.asking - crossed.max);
    const to = crossed.used + crossed.asking;
    return { allow: `Allow ${plural(need, 'more image', 'more images')} for this run`, raise: `Raise the pipeline limit to ${plural(to, 'image', 'images')}` };
  }
  const need = Math.max(0.01, cents(crossed.used + crossed.asking - crossed.max));
  const to = cents(crossed.used + crossed.asking);
  return { allow: `Allow ${money(need)} more image spend today for this run`, raise: `Raise the pipeline limit to ${money(to)} a day` };
}

const ALLOW_IMAGES = /^Allow (\d{1,6}) more images? for this run$/;
const ALLOW_USD = /^Allow \$(\d{1,6}(?:\.\d{1,2})?) more image spend today for this run$/;
const RAISE_IMAGES = /^Raise the pipeline limit to (\d{1,6}) images?$/;
const RAISE_USD = /^Raise the pipeline limit to \$(\d{1,6}(?:\.\d{1,2})?) a day$/;

/** A card label as `{ kind: 'allow'|'raise', limit, amount }`, or null. */
export function parseImageHoldLabel(label) {
  const value = text(label);
  let m;
  if ((m = ALLOW_IMAGES.exec(value))) return { kind: 'allow', limit: PIPELINE_IMAGE_LIMIT_NAMES.imagesPerRun, amount: Number(m[1]) };
  if ((m = ALLOW_USD.exec(value))) return { kind: 'allow', limit: PIPELINE_IMAGE_LIMIT_NAMES.spendPerDay, amount: Number(m[1]) };
  if ((m = RAISE_IMAGES.exec(value))) return { kind: 'raise', limit: PIPELINE_IMAGE_LIMIT_NAMES.imagesPerRun, amount: Number(m[1]) };
  if ((m = RAISE_USD.exec(value))) return { kind: 'raise', limit: PIPELINE_IMAGE_LIMIT_NAMES.spendPerDay, amount: Number(m[1]) };
  return null;
}

/**
 * @param {object} deps
 * @param {object}   deps.imageLimits  createPipelineImageLimits(): { check, reserve, release }
 * @param {object}   deps.pipelines    the pipeline service: read(ref), update(actor, ref, { model, version, note })
 * @param {Function} deps.stopRun      (runId, { action: 'stop', actor }) => the engine's controlRun
 * @param {object}   deps.db           for the answered cards (relay_asks)
 * @param {Function} [deps.selfRelayId] () => this relay's id
 * @param {object}   [deps.logger]
 */
export function createPipelineImageHold({ imageLimits, pipelines = null, stopRun, db, selfRelayId = () => '', logger = console } = {}) {
  if (!imageLimits) throw new Error('createPipelineImageHold requires imageLimits');
  if (!db) throw new Error('createPipelineImageHold requires db');
  const warn = (message) => logger?.warn?.(`[pipelines] image hold: ${message}`);
  let answersSql = null;
  let askSql = null;

  const pinned = (ctx) => (isMap(ctx.model?.limits) ? ctx.model.limits : {});
  const own = (via) => !text(via) || text(via) === text(selfRelayId());

  function answeredCards(runId) {
    try {
      answersSql ??= db.prepare(`SELECT choice, answer, options_json AS options, answered_via AS via FROM relay_asks
        WHERE status = 'answered' AND json_extract(creator_json, '$.system') = ? AND json_extract(creator_json, '$.runId') = ?
        ORDER BY answered_at ASC, rowid ASC`);
      return answersSql.all(PIPELINE_IMAGE_HOLD_SYSTEM, String(runId || ''));
    } catch (error) {
      warn(`the answered cards of run ${runId} could not be read: ${error?.message || error}`);
      return [];
    }
  }

  function optionsOf(row) {
    try {
      const list = JSON.parse(row?.options || '[]');
      return Array.isArray(list) ? list.map(String) : [];
    } catch {
      return [];
    }
  }

  /**
   * What the owner allowed this run past its pinned limits: `{ images, usd }`.
   * An Allow adds its amount; a Raise to M makes the run's allow at least
   * M less the pinned limit (so an Allow before it is not counted twice).
   * Only answers on this relay's own UI, and only labels the card offered.
   */
  function allowOf(runId, limits = {}) {
    const allow = { images: 0, usd: 0 };
    for (const row of answeredCards(runId)) {
      if (!own(row.via)) continue;
      const label = text(row.choice) || text(row.answer);
      if (!optionsOf(row).includes(label)) continue;
      const parsed = parseImageHoldLabel(label);
      if (!parsed) continue;
      const key = parsed.limit === PIPELINE_IMAGE_LIMIT_NAMES.imagesPerRun ? 'images' : 'usd';
      if (parsed.kind === 'allow') allow[key] += parsed.amount;
      else {
        const base = Number(limits[parsed.limit]);
        if (Number.isFinite(base)) allow[key] = Math.max(allow[key], parsed.amount - base);
      }
    }
    allow.usd = Math.round(allow.usd * 100) / 100;
    return allow;
  }

  function capFailure(entry) {
    return {
      code: OPENAI_IMAGE_DAILY_CAP_REACHED_CODE,
      message: openAIImageCapRefusalText({ tryNumber: 1, refusal: { spentUsd: entry.used, estimateUsd: entry.asking, capUsd: entry.max } }),
    };
  }

  function cardFor(ctx, answer) {
    const head = `Pipeline ${ctx.pipeline?.key || ''}, run ${ctx.run?.seq ?? ''}: step ${ctx.step?.segment || ''}`;
    if (answer.unreadable) {
      return {
        kind: 'unreadable',
        card: {
          question: `${head} cannot check its image limits: the image bookings cannot be read.`,
          options: [IMAGE_HOLD_RETRY, IMAGE_HOLD_STOP],
          detail: 'Nothing was sent. Check again once the relay can read its image bookings, or stop the run.',
        },
      };
    }
    const entry = answer.crossed[0];
    const labels = imageHoldLabels(entry);
    const images = entry.limit === PIPELINE_IMAGE_LIMIT_NAMES.imagesPerRun;
    const figures = images
      ? `This run has used ${plural(entry.used, 'image', 'images')} of ${entry.max}, and the step asks for ${entry.asking} more.`
      : `The pipeline's estimated image spend today is ${money(entry.used)} of ${money(entry.max)}, and the step's estimate is ${money(entry.asking)}.`;
    return {
      kind: entry.limit,
      card: {
        question: `${head} would pass the pipeline's ${images ? 'images per run' : 'image spend per day'} limit.`,
        options: [labels.allow, labels.raise, IMAGE_HOLD_STOP],
        detail: `${figures} Nothing was sent. Allow more for this run, raise the pipeline's limit for the runs to come (this run counts it as its allow), or stop the run.`,
      },
    };
  }

  /**
   * Checks and holds `images` at `estimateUsd` for the step: `{ ok: true,
   * reservation }`; `{ ok: false, failed: { code, message } }` past the relay
   * cap (no card); `{ ok: false, held: true }` when the step now holds with
   * its card.
   */
  function reserve(ctx, { images = 1, estimateUsd = 0 } = {}) {
    const limits = pinned(ctx);
    const answer = imageLimits.reserve({
      pipelineId: ctx.pipeline?.id,
      runId: ctx.run?.id,
      limits,
      images,
      estimateUsd,
      allow: allowOf(ctx.run?.id, limits),
    });
    if (answer?.ok) return { ok: true, reservation: answer.reservation };
    const crossed = Array.isArray(answer?.crossed) ? answer.crossed : [];
    const cap = crossed.find((entry) => entry.limit === PIPELINE_IMAGE_LIMIT_NAMES.relayCap);
    if (cap) return { ok: false, failed: capFailure(cap) };
    if (!answer?.unreadable && !crossed.length) return { ok: false, failed: { code: 'image_limits', message: 'the image limits could not be checked' } };
    const { kind, card } = cardFor(ctx, answer);
    ctx.setState({ __imageHold: { kind, card } });
    ctx.hold(card);
    return { ok: false, held: true };
  }

  function release(reservation) {
    if (reservation) imageLimits.release(reservation);
  }

  function answerRow(askId) {
    try {
      askSql ??= db.prepare('SELECT answered_via AS via FROM relay_asks WHERE id = ?');
      return askSql.get(String(askId || '')) || null;
    } catch {
      return null;
    }
  }

  function raiseLimit(ctx, parsed) {
    if (!pipelines?.read || !pipelines?.update) throw new Error('the pipelines cannot be changed here');
    const head = pipelines.read(ctx.pipeline.id);
    const model = isMap(head?.model) ? head.model : null;
    if (!model) throw new Error('the pipeline cannot be read');
    const limits = { ...(isMap(model.limits) ? model.limits : {}), [parsed.limit]: parsed.amount };
    pipelines.update({ kind: 'person' }, ctx.pipeline.id, {
      model: { ...model, limits },
      version: head.version,
      note: `image limit ${parsed.limit} raised to ${parsed.amount} from the hold card of run ${ctx.run?.seq ?? ''}`,
    });
  }

  // The same card again: an answer that does not count (another relay's Allow, a text) keeps the step held.
  function holdAgain(ctx) {
    const { card } = ctx.state().__imageHold;
    ctx.resume();
    ctx.hold(card);
  }

  /**
   * A card answer of a step this hold holds: 'resume' (check again), 'stopped',
   * 'kept' (held again), or null when it is not this hold's card.
   */
  function onAnswer(ctx, event) {
    const state = ctx.state().__imageHold;
    if (event?.kind !== 'card_answered' || !isMap(state?.card)) return null;
    const data = isMap(event.data) ? event.data : {};
    if (data.dismissed) return 'kept';
    const label = text(data.choice) || text(data.answer);
    if (label === IMAGE_HOLD_STOP) {
      ctx.setState({ __imageHold: null });
      try {
        stopRun(ctx.run.id, { action: 'stop', actor: { kind: 'person' } });
      } catch (error) {
        ctx.fail({ code: 'image_limit', message: `stopped at the image limit card (${error?.message || error})` });
      }
      return 'stopped';
    }
    if (!state.card.options?.includes(label)) {
      holdAgain(ctx);
      return 'kept';
    }
    if (label === IMAGE_HOLD_RETRY) {
      ctx.setState({ __imageHold: null });
      ctx.resume();
      return 'resume';
    }
    const parsed = parseImageHoldLabel(label);
    if (!parsed || !own(answerRow(data.askId)?.via)) {
      holdAgain(ctx);
      return 'kept';
    }
    if (parsed.kind === 'raise') {
      try {
        raiseLimit(ctx, parsed);
      } catch (error) {
        // The run's allow is the answer itself (relay_asks); only the runs to come miss the raise.
        warn(`the pipeline limit was not raised: ${error?.message || error}`);
      }
    }
    ctx.setState({ __imageHold: null });
    ctx.resume();
    return 'resume';
  }

  return { reserve, release, onAnswer, allowOf };
}
