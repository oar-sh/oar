import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { OPENAI_IMAGE_DAILY_CAP_REACHED_CODE } from '../../shared/openai-image-spend.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import {
  IMAGE_HOLD_RETRY,
  IMAGE_HOLD_STOP,
  PIPELINE_IMAGE_HOLD_SYSTEM,
  createPipelineImageHold,
  imageHoldLabels,
  parseImageHoldLabel,
} from './pipeline-image-hold.mjs';

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');

const TEXT = lines(
  '---',
  'pipeline: pics',
  'version: 1',
  'limits: { images_per_run: 4, image_spend_per_day_usd: 2 }',
  'segments:',
  '  draw:',
  '    type: image',
  '    outputs: [{ name: pic, type: image }]',
  '---',
  '',
  '## draw',
  '',
  'Draw a cat.',
  '',
);

/**
 * The run's images against its pinned limits, as the image limits read
 * them: `used` images so far, `spent` today; an allow lifts the max.
 */
function fakeLimits({ used = 0, spent = 0, cap = null, unreadable = false } = {}) {
  const limits = { calls: [], released: [], used, spent, cap, unreadable };
  limits.reserve = (args) => {
    limits.calls.push(args);
    if (limits.unreadable) return { ok: false, unreadable: true };
    const crossed = [];
    if (limits.cap && limits.cap.spent + args.estimateUsd > limits.cap.max) crossed.push({ limit: 'relay_daily_cap', used: limits.cap.spent, asking: args.estimateUsd, max: limits.cap.max });
    const maxImages = Number(args.limits.images_per_run);
    if (Number.isFinite(maxImages) && limits.used + args.images > maxImages + args.allow.images) {
      crossed.push({ limit: 'images_per_run', used: limits.used, asking: args.images, max: maxImages + args.allow.images });
    }
    const maxUsd = Number(args.limits.image_spend_per_day_usd);
    if (Number.isFinite(maxUsd) && limits.spent + args.estimateUsd > maxUsd + args.allow.usd + 1e-9) {
      crossed.push({ limit: 'image_spend_per_day_usd', used: limits.spent, asking: args.estimateUsd, max: maxUsd + args.allow.usd });
    }
    if (crossed.length) return { ok: false, crossed };
    return { ok: true, reservation: { id: `res-${limits.calls.length}`, images: args.images } };
  };
  limits.release = (reservation) => limits.released.push(reservation);
  return limits;
}

function setup({ limits = fakeLimits(), self = 'relay-a', stopThrows = false } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  let clock = Date.parse('2026-12-18T08:00:00.000Z');
  let serial = 0;
  const pipelines = createPipelineService({ db, selfRelayId: self, now: () => (clock += 1000), randomId: (p) => `${p}${String(serial += 1).padStart(4, '0')}`, logger: QUIET });
  const created = pipelines.create(OWNER, { text: TEXT, state: 'active' });
  const { pipelineId } = created;
  const stopped = [];
  const updates = [];
  const watched = {
    read: (ref) => pipelines.read(ref),
    update: (actor, ref, opts) => {
      updates.push({ actor, ref, opts });
      return pipelines.update(actor, ref, opts);
    },
  };
  const hold = createPipelineImageHold({
    imageLimits: limits,
    pipelines: watched,
    stopRun: (runId, args) => {
      stopped.push({ runId, args });
      if (stopThrows) throw new Error('the run is gone');
    },
    db,
    selfRelayId: () => self,
    logger: QUIET,
  });
  let asks = 0;
  const insertAsk = db.prepare(`INSERT INTO relay_asks (id, conversation_id, creator_json, question, options_json, status, choice, answer, answered_at, answered_via, created_at, updated_at)
    VALUES (?, 'pipelines', ?, 'q', ?, ?, ?, NULL, ?, ?, ?, ?)`);
  const h = { db, pipelines, pipelineId, hold, limits, stopped, updates };
  /** A card of `runId` answered with `choice` on `via` ('' / self: this relay's UI). */
  h.answered = (runId, options, choice, via = '', status = 'answered') => {
    asks += 1;
    const id = `ask_${asks}`;
    const at = new Date(clock += 1000).toISOString();
    insertAsk.run(id, JSON.stringify({ system: PIPELINE_IMAGE_HOLD_SYSTEM, runId }), JSON.stringify(options), status, choice, at, via || null, at, at);
    return id;
  };
  /** A held step's ctx: the run pins the pipeline's model as it was when it started. */
  h.ctx = (runId = 'run_1') => {
    const head = pipelines.read(pipelineId);
    const state = {};
    const ctx = {
      run: { id: runId, seq: 7 },
      step: { id: `stp_${runId}`, segment: 'draw' },
      pipeline: { id: pipelineId, key: 'pics' },
      model: structuredClone(head.model),
      held: [],
      resumed: 0,
      failed: [],
      state: () => state,
      setState: (patch) => Object.assign(state, patch),
      hold: (card) => ctx.held.push(card),
      resume: () => { ctx.resumed += 1; },
      fail: (error) => ctx.failed.push(error),
    };
    return ctx;
  };
  /** The step reserves, its card is answered (`via`), and the hold reads the answer. */
  h.answer = (ctx, choice, via = '') => {
    const card = ctx.state().__imageHold.card;
    const askId = h.answered(ctx.run.id, card.options, choice, via);
    return h.hold.onAnswer(ctx, { kind: 'card_answered', data: { askId, choice, answer: null, dismissed: false } });
  };
  return h;
}

test('the card labels read back as what they offer', () => {
  const images = imageHoldLabels({ limit: 'images_per_run', used: 3, asking: 2, max: 4 });
  assert.deepEqual(images, { allow: 'Allow 1 more image for this run', raise: 'Raise the pipeline limit to 5 images' });
  assert.deepEqual(parseImageHoldLabel(images.allow), { kind: 'allow', limit: 'images_per_run', amount: 1 });
  assert.deepEqual(parseImageHoldLabel(images.raise), { kind: 'raise', limit: 'images_per_run', amount: 5 });
  const usd = imageHoldLabels({ limit: 'image_spend_per_day_usd', used: 1.9, asking: 0.25, max: 2 });
  assert.deepEqual(usd, { allow: 'Allow $0.15 more image spend today for this run', raise: 'Raise the pipeline limit to $2.15 a day' });
  assert.deepEqual(parseImageHoldLabel(usd.allow), { kind: 'allow', limit: 'image_spend_per_day_usd', amount: 0.15 });
  assert.equal(parseImageHoldLabel('Allow lots more images for this run'), null);
  assert.equal(parseImageHoldLabel(IMAGE_HOLD_STOP), null);
});

test('H1: within the pinned limits the step reserves and goes on; the reserve gets the run, the pin and what was allowed', () => {
  const h = setup();
  const ctx = h.ctx();
  const answer = h.hold.reserve(ctx, { images: 2, estimateUsd: 0.5 });
  assert.equal(answer.ok, true);
  assert.deepEqual(answer.reservation, { id: 'res-1', images: 2 });
  assert.deepEqual(h.limits.calls[0], { pipelineId: h.pipelineId, runId: 'run_1', limits: { images_per_run: 4, image_spend_per_day_usd: 2 }, images: 2, estimateUsd: 0.5, allow: { images: 0, usd: 0 } });
  assert.deepEqual(ctx.held, []);
  h.hold.release(answer.reservation);
  assert.deepEqual(h.limits.released, [answer.reservation]);
});

test('H2: past images_per_run the step holds with Allow, Raise and Stop; Allows on this relay\'s UI add up for the run only', () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  const ctx = h.ctx();
  assert.deepEqual(h.hold.reserve(ctx, { images: 2 }), { ok: false, held: true });
  assert.equal(ctx.held.length, 1);
  assert.deepEqual(ctx.held[0].options, ['Allow 2 more images for this run', 'Raise the pipeline limit to 6 images', IMAGE_HOLD_STOP]);
  assert.match(ctx.held[0].question, /images per run limit/);
  assert.match(ctx.held[0].detail, /used 4 images of 4/);
  assert.equal(ctx.state().__imageHold.kind, 'images_per_run');

  // An earlier Allow of 1 on this relay's UI and one of 2 answered now (the self id names this relay too).
  h.answered('run_1', ['Allow 1 more image for this run', 'x', IMAGE_HOLD_STOP], 'Allow 1 more image for this run', 'relay-a');
  assert.equal(h.answer(ctx, 'Allow 2 more images for this run'), 'resume');
  assert.equal(ctx.resumed, 1);
  assert.equal(ctx.state().__imageHold, null);
  assert.deepEqual(h.hold.allowOf('run_1', ctx.model.limits), { images: 3, usd: 0 });
  assert.equal(h.hold.reserve(ctx, { images: 2 }).ok, true, 'checked again with the allow');
  assert.deepEqual(h.limits.calls.at(-1).allow, { images: 3, usd: 0 });
  assert.deepEqual(h.hold.allowOf('run_2', ctx.model.limits), { images: 0, usd: 0 }, 'another run is not allowed anything');
  assert.deepEqual(h.updates, [], 'an Allow writes no pipeline');
});

test('H3: Raise writes a new revision for the runs to come; this run keeps its pin and counts the raise as its allow', () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  const ctx = h.ctx();
  const pinned = structuredClone(ctx.model);
  h.hold.reserve(ctx, { images: 2 });
  assert.equal(h.answer(ctx, 'Raise the pipeline limit to 6 images'), 'resume');
  assert.equal(h.updates.length, 1);
  assert.deepEqual(h.updates[0].actor, OWNER);
  assert.equal(h.updates[0].opts.model.limits.images_per_run, 6);
  assert.match(h.updates[0].opts.note, /images_per_run raised to 6/);
  assert.deepEqual(ctx.model, pinned, 'the run keeps its pinned model');
  assert.equal(ctx.model.limits.images_per_run, 4);
  assert.deepEqual(h.hold.allowOf('run_1', ctx.model.limits), { images: 2, usd: 0 }, 'the raise to 6 is this run\'s allow of 6 - 4');
  assert.equal(h.hold.reserve(ctx, { images: 2 }).ok, true, 'the run passes under its pin');
  assert.equal(h.limits.calls.at(-1).limits.images_per_run, 4);
  // A new run reads the raised limit.
  const next = h.ctx('run_2');
  assert.equal(next.model.limits.images_per_run, 6);
  assert.equal(h.pipelines.read(h.pipelineId).model.limits.image_spend_per_day_usd, 2, 'the other limit stays');
});

test('H3c: Raise on a pipeline whose maintainer the owner denied keeps it denied: the relay\'s save for the owner allows nothing', () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  const head = h.pipelines.read(h.pipelineId);
  const named = TEXT.replace('segments:', 'maintainer: { kind: permanent, session: conv-m }\nsegments:');
  h.pipelines.update({ kind: 'agent', relayId: 'relay-a', conversationId: 'conv-a' }, h.pipelineId, { text: named, version: head.version });
  const pending = JSON.parse(h.db.prepare('SELECT maintainer_allow_json AS a FROM pipelines WHERE id = ?').get(h.pipelineId).a).pending;
  const denied = JSON.stringify({ pending: { ...pending, denied: true, deniedAt: '2026-12-18T09:00:00.000Z' } });
  h.db.prepare('UPDATE pipelines SET maintainer_allow_json = ? WHERE id = ?').run(denied, h.pipelineId);
  assert.equal(h.pipelines.read(h.pipelineId).maintainer.state, 'denied');
  const ctx = h.ctx();
  h.hold.reserve(ctx, { images: 2 });
  assert.equal(h.answer(ctx, 'Raise the pipeline limit to 6 images'), 'resume');
  assert.equal(h.pipelines.read(h.pipelineId).model.limits.images_per_run, 6, 'the raise was saved');
  assert.equal(h.pipelines.read(h.pipelineId).maintainer.state, 'denied');
  assert.equal(h.db.prepare('SELECT maintainer_allow_json AS a FROM pipelines WHERE id = ?').get(h.pipelineId).a, denied);
});

test('H3b: an Allow before a Raise is not counted twice; the spend limit is raised in dollars', () => {
  const h = setup({ limits: fakeLimits({ spent: 1.9 }) });
  const ctx = h.ctx();
  h.answered('run_1', ['Allow 1 more image for this run', 'x', IMAGE_HOLD_STOP], 'Allow 1 more image for this run');
  h.answered('run_1', ['Allow 3 more images for this run', 'Raise the pipeline limit to 7 images', IMAGE_HOLD_STOP], 'Raise the pipeline limit to 7 images');
  assert.deepEqual(h.hold.allowOf('run_1', ctx.model.limits), { images: 3, usd: 0 });
  assert.deepEqual(h.hold.reserve(ctx, { images: 1, estimateUsd: 0.25 }), { ok: false, held: true });
  assert.deepEqual(ctx.held[0].options, ['Allow $0.15 more image spend today for this run', 'Raise the pipeline limit to $2.15 a day', IMAGE_HOLD_STOP]);
  assert.equal(h.answer(ctx, 'Raise the pipeline limit to $2.15 a day'), 'resume');
  assert.equal(h.pipelines.read(h.pipelineId).model.limits.image_spend_per_day_usd, 2.15);
  assert.deepEqual(h.hold.allowOf('run_1', ctx.model.limits), { images: 3, usd: 0.15 });
});

test('H4: Allow and Raise from another relay\'s UI do not count: the step stays held, nothing is written', () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  const ctx = h.ctx();
  h.hold.reserve(ctx, { images: 1 });
  const card = ctx.held[0];
  assert.equal(h.answer(ctx, 'Allow 1 more image for this run', 'relay-b'), 'kept');
  assert.equal(h.answer(ctx, 'Raise the pipeline limit to 5 images', 'relay-b'), 'kept');
  assert.deepEqual(h.updates, []);
  assert.deepEqual(h.hold.allowOf('run_1', ctx.model.limits), { images: 0, usd: 0 });
  assert.equal(ctx.held.length, 3, 'held again with the same card');
  assert.deepEqual(ctx.held.at(-1), card);
  assert.ok(ctx.state().__imageHold, 'still held');
  // A label the card did not offer, even on this relay's UI, counts for nothing.
  h.answered('run_1', ['Allow 1 more image for this run', IMAGE_HOLD_STOP], 'Allow 9 more images for this run');
  assert.deepEqual(h.hold.allowOf('run_1', ctx.model.limits), { images: 0, usd: 0 });
});

test('H5: Stop is taken from any relay and stops the run with a person actor', () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  const ctx = h.ctx();
  h.hold.reserve(ctx, { images: 1 });
  assert.equal(h.answer(ctx, IMAGE_HOLD_STOP, 'relay-b'), 'stopped');
  assert.deepEqual(h.stopped, [{ runId: 'run_1', args: { action: 'stop', actor: { kind: 'person' } } }]);
  assert.equal(ctx.state().__imageHold, null);
  assert.deepEqual(ctx.failed, []);

  const g = setup({ limits: fakeLimits({ used: 4 }), stopThrows: true });
  const other = g.ctx();
  g.hold.reserve(other, { images: 1 });
  assert.equal(g.answer(other, IMAGE_HOLD_STOP), 'stopped');
  assert.equal(other.failed[0].code, 'image_limit', 'a stop that cannot be made fails the step');
});

test('H6: image bookings that cannot be read hold with Check again and Stop; Check again checks again', () => {
  const limits = fakeLimits({ unreadable: true });
  const h = setup({ limits });
  const ctx = h.ctx();
  assert.deepEqual(h.hold.reserve(ctx, { images: 1 }), { ok: false, held: true });
  assert.deepEqual(ctx.held[0].options, [IMAGE_HOLD_RETRY, IMAGE_HOLD_STOP]);
  assert.match(ctx.held[0].question, /cannot check its image limits/);
  assert.equal(h.answer(ctx, IMAGE_HOLD_RETRY, 'relay-b'), 'resume');
  limits.unreadable = false;
  assert.equal(h.hold.reserve(ctx, { images: 1 }).ok, true);
});

test('H7: a dismissed card keeps the step held; an event that is not this hold\'s card is not taken', () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  const ctx = h.ctx();
  assert.equal(h.hold.onAnswer(ctx, { kind: 'card_answered', data: { askId: 'x', dismissed: true } }), null, 'no hold yet');
  h.hold.reserve(ctx, { images: 1 });
  assert.equal(h.hold.onAnswer(ctx, { kind: 'card_answered', data: { askId: 'x', dismissed: true } }), 'kept');
  assert.equal(ctx.resumed, 0);
  assert.ok(ctx.state().__imageHold);
  assert.equal(h.hold.onAnswer(ctx, { kind: 'turn_end', data: {} }), null);
  // A typed answer is no label: held again.
  assert.equal(h.hold.onAnswer(ctx, { kind: 'card_answered', data: { askId: h.answered('run_1', [], null), answer: 'yes please' } }), 'kept');
  assert.deepEqual(h.stopped, []);
});

test('H8: past the relay\'s daily cap the step fails with the cap\'s code and words: no card, no hold', () => {
  const h = setup({ limits: fakeLimits({ cap: { spent: 4.9, max: 5 } }) });
  const ctx = h.ctx();
  const answer = h.hold.reserve(ctx, { images: 1, estimateUsd: 0.25 });
  assert.equal(answer.ok, false);
  assert.equal(answer.held, undefined);
  assert.equal(answer.failed.code, OPENAI_IMAGE_DAILY_CAP_REACHED_CODE);
  assert.match(answer.failed.message, /would pass the daily cap of USD 5\.00, so nothing was sent to OpenAI/);
  assert.deepEqual(ctx.held, []);
  assert.equal(ctx.state().__imageHold, undefined);
});

test('H9 (I9): the relay cap and a pipeline limit crossed together: the cap wins, no card', () => {
  const h = setup({ limits: fakeLimits({ used: 4, spent: 1.95, cap: { spent: 4.9, max: 5 } }) });
  const ctx = h.ctx();
  const answer = h.hold.reserve(ctx, { images: 2, estimateUsd: 0.25 });
  assert.equal(answer.failed?.code, OPENAI_IMAGE_DAILY_CAP_REACHED_CODE);
  assert.deepEqual(ctx.held, [], 'no card');
  assert.equal(ctx.state().__imageHold, undefined);
});
