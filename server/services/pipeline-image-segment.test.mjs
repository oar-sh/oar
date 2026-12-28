import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { OPENAI_IMAGE_DAILY_CAP_REACHED_CODE } from '../../shared/openai-image-spend.mjs';
import { createPipelineImageHold, IMAGE_HOLD_STOP, PIPELINE_IMAGE_HOLD_SYSTEM } from './pipeline-image-hold.mjs';
import { IMAGE_STEP_ERRORS, createImageHandler, imageEstimate, imageOptionsOf, imageOutputs } from './pipeline-image-segment.mjs';
import { registerSegmentHandlers } from './pipeline-segments.mjs';

const QUIET = { warn() {}, log() {} };
// A session-state root on disk: the image route stores an image's relative path
// only, and the step works out its file under this root.
const STATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-image-step-'));
after(() => fs.rmSync(STATE_ROOT, { recursive: true, force: true }));
const SESSION = 'sess-1';
const CONV = 'conv-1';
const MSG = 'msg-1';
// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const relative = (n, conv = CONV, msg = MSG) => `${conv}/${msg}/img-${String(n).padStart(2, '0')}.png`;
const generated = (n, conv = CONV, msg = MSG) => path.join(STATE_ROOT, SESSION, 'generated-images', conv, msg, `img-${String(n).padStart(2, '0')}.png`);
/** Writes generated image n where the image route puts it; answers its absolute path. */
function writeGenerated(n, conv = CONV, msg = MSG) {
  const file = generated(n, conv, msg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG);
  return file;
}
/** The attachment as the image route stores it (messages-worker-output-routes.mjs): no `path`. */
const storedAttachment = (relativePath, extra = {}) => ({
  type: 'image/png',
  width: 1024,
  height: 1024,
  generatedImage: { imageId: 'img', messageId: MSG, conversationId: CONV, sessionId: SESSION, relativePath, ...extra },
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The run's images against its pinned limits (the image limits, faked): `used` images, a relay cap. */
function fakeLimits({ used = 0, cap = null } = {}) {
  const limits = { calls: [], released: [], used, cap };
  limits.reserve = (args) => {
    limits.calls.push(args);
    const crossed = [];
    if (limits.cap && limits.cap.spent + args.estimateUsd > limits.cap.max) crossed.push({ limit: 'relay_daily_cap', used: limits.cap.spent, asking: args.estimateUsd, max: limits.cap.max });
    const max = Number(args.limits.images_per_run);
    if (Number.isFinite(max) && limits.used + args.images > max + args.allow.images) crossed.push({ limit: 'images_per_run', used: limits.used, asking: args.images, max: max + args.allow.images });
    if (crossed.length) return { ok: false, crossed };
    return { ok: true, reservation: { id: `res-${limits.calls.length}` } };
  };
  limits.release = (reservation) => limits.released.push(reservation);
  return limits;
}

function setup({
  segment = {},
  limits = fakeLimits(),
  inputs = { animal: 'a cat' },
  feedback = [],
  attachable = () => ({ images: [], refused: [] }),
  capRefusal = null,
  started = true,
  checked = null,
  stateRoot = () => STATE_ROOT,
  filled = null,
  runRelay = null,
} = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, 't', 'x', 'x')`).run(CONV);
  const sent = [];
  const executors = {
    async start(ctx, args) {
      sent.push(args);
      if (!started) return false;
      ctx.setState({ __executor: { queueMessageIds: [MSG] } });
      return true;
    },
    // The executor as start() fills it (pipeline-executors.mjs filledExecutor); null: none filled.
    filledExecutor: (ctx) => (filled ? filled(ctx) : null),
    onEvent: () => false,
    ownTurnEnd: (ctx, event) => (event.data?.queueMessageIds || []).some((id) => (ctx.state().__executor?.queueMessageIds || []).includes(id)),
  };
  const stopped = [];
  const imageHold = createPipelineImageHold({ imageLimits: limits, pipelines: null, stopRun: (runId, args) => stopped.push({ runId, args }), db, selfRelayId: () => 'relay-a', logger: QUIET });
  const beforeResult = [];
  const files = {
    async beforeResult(args) {
      beforeResult.push(args);
      return checked ? checked(args) : { outputs: args.outputs, problems: [] };
    },
  };
  const attachCalls = [];
  const handler = createImageHandler({
    executors: () => executors,
    imageHold,
    imageSpend: { sendRefusal: () => capRefusal },
    db,
    attachableImages: async (stepInputs, ctx) => {
      attachCalls.push({ inputs: stepInputs, ctx });
      return attachable(stepInputs);
    },
    files,
    steps: () => [],
    ...(stateRoot ? { resolveSessionStateRoot: stateRoot } : {}),
    ...(runRelay ? { runRelay } : {}),
    logger: QUIET,
  });
  const state = {};
  const ctx = {
    run: { id: 'run_1', seq: 3 },
    step: { id: 'stp_1', segment: 'draw', conversationId: CONV },
    pipeline: { id: 'pl_1', key: 'pics' },
    model: { executor: { provider: 'openai', model: 'gpt-image-2' }, limits: { images_per_run: 4 }, segments: {} },
    segment: { type: 'image', prompt: 'Draw {{inputs.animal}}.', outputs: [{ name: 'pic', type: 'image' }], ...segment },
    inputs,
    feedback,
    held: [],
    resumed: 0,
    failed: [],
    completed: [],
    state: () => state,
    setState: (patch) => Object.assign(state, patch),
    hold: (card) => ctx.held.push(card),
    resume: () => { ctx.resumed += 1; },
    fail: (error) => ctx.failed.push(error),
    complete: (outputs, extra) => ctx.completed.push({ outputs, extra }),
  };
  ctx.model.segments.draw = ctx.segment;
  let asks = 0;
  const h = { db, ctx, handler, sent, limits, stopped, beforeResult, attachCalls };
  // The reply's row as stored: each image a number (written to disk, its relative path stored) or a stored attachment.
  h.reply = (images, { conv = CONV, source = MSG, text = '' } = {}) => {
    const attachments = images.map((image) => {
      if (typeof image !== 'number') return image;
      writeGenerated(image);
      return storedAttachment(relative(image));
    });
    db.prepare(`INSERT INTO messages (id, conversation_id, role, text, attachments, source_message_id, timestamp) VALUES (?, ?, 'assistant', ?, ?, ?, ?)`)
      .run(`a-${source}`, conv, text, JSON.stringify(attachments), source, '2026-12-18T08:00:01.000Z');
  };
  h.event = async (kind, data = {}) => {
    h.handler.onEvent(ctx, { kind, data });
    await settle();
    await settle();
  };
  h.turnEnd = (data = {}) => h.event('turn_end', { conversationId: CONV, queueMessageIds: [MSG], status: 'done', ...data });
  h.answer = (choice, via = '') => {
    asks += 1;
    const id = `ask_${asks}`;
    const card = ctx.state().__imageHold.card;
    db.prepare(`INSERT INTO relay_asks (id, conversation_id, creator_json, question, options_json, status, choice, answered_at, answered_via, created_at, updated_at)
      VALUES (?, 'pipelines', ?, 'q', ?, 'answered', ?, ?, ?, 'x', 'x')`).run(id, JSON.stringify({ system: PIPELINE_IMAGE_HOLD_SYSTEM, runId: 'run_1' }), JSON.stringify(card.options), choice, `2026-12-18T08:00:0${asks}.000Z`, via || null);
    return h.event('card_answered', { askId: id, choice, dismissed: false });
  };
  return h;
}

test('the segment\'s image options are what the send takes; the estimate counts the images', () => {
  assert.deepEqual(imageOptionsOf({ type: 'image', preset: 'poster', size: '1024x1536', quality: 'high', count: 2, timeout_minutes: 5 }), { preset: 'poster', size: '1024x1536', quality: 'high', count: 2 });
  assert.equal(imageOptionsOf({ type: 'image' }), null);
  const two = imageEstimate({ model: 'gpt-image-2', image: { size: '1024x1024', quality: 'low', count: 2 } });
  const one = imageEstimate({ model: 'gpt-image-2', image: { size: '1024x1024', quality: 'low' } });
  assert.equal(two.count, 2);
  assert.equal(one.count, 1);
  assert.ok(two.estimateUsd > one.estimateUsd);
});

test('imageOutputs: a list<image> port takes every image, an image port one; no image port is a problem', () => {
  const refs = [{ path: 'a', relay: 'this' }, { path: 'b', relay: 'this' }];
  assert.deepEqual(imageOutputs([{ name: 'pics', type: 'list', items: 'image' }], refs), { outputs: { pics: refs } });
  assert.deepEqual(imageOutputs([{ name: 'pic', type: 'image' }], refs.slice(0, 1)), { outputs: { pic: refs[0] } });
  assert.match(imageOutputs([{ name: 'pic', type: 'image' }], refs).problem, /made 2 images, and port pic takes one image/);
  assert.match(imageOutputs([{ name: 'n', type: 'text' }], refs).problem, /no image or list<image> output port/);
});

test('I1: the step sends its filled prompt, the rerun\'s feedback, its input images and its options; the limits are held first', async () => {
  const h = setup({
    segment: { size: '1024x1024', quality: 'low', count: 2, outputs: [{ name: 'pics', type: 'list', items: 'image' }] },
    feedback: [{ findings: ['bigger ears'] }],
    attachable: () => ({ images: [{ path: '/data/pipelines/runs/run_1/in/0123456789abcdef-ref.png' }], refused: [] }),
  });
  assert.equal(await h.handler.start(h.ctx), true);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0], {
    text: 'Draw a cat.\n\nChange this from the last image:\n- bigger ears',
    images: ['/data/pipelines/runs/run_1/in/0123456789abcdef-ref.png'],
    image: { size: '1024x1024', quality: 'low', count: 2 },
  });
  assert.deepEqual(h.attachCalls[0].inputs, { animal: 'a cat' });
  assert.equal(h.limits.calls.length, 1);
  assert.equal(h.limits.calls[0].images, 2, 'the count is held');
  assert.ok(h.limits.calls[0].estimateUsd > 0);
  assert.deepEqual(h.limits.calls[0].limits, { images_per_run: 4 });
});

test('{{ run.relay }} in the prompt is the run\'s own relay name', async () => {
  const h = setup({ segment: { prompt: 'Draw {{ inputs.animal }} for {{ run.relay }}.' }, runRelay: () => 'relay-a' });
  assert.equal(await h.handler.start(h.ctx), true);
  assert.equal(h.sent[0].text, 'Draw a cat for relay-a.');
});

test('a templated executor model is priced as filled; one the send refuses fails before any limit is held', async () => {
  {
    const model = (ctx) => ({ ...ctx.model.executor, model: ctx.inputs.model });
    // Under a $0.10 cap: the filled gpt-image-1-mini (about $0.05) passes; the
    // unfilled text would be priced at the stand-in (about $0.25) and raise the card.
    const h = setup({ inputs: { animal: 'a cat', model: 'gpt-image-1-mini' }, limits: fakeLimits({ cap: { spent: 0, max: 0.1 } }), filled: model });
    h.ctx.model.executor.model = '{{ inputs.model }}';
    assert.equal(await h.handler.start(h.ctx), true);
    assert.equal(h.limits.calls.length, 1);
    assert.equal(h.limits.calls[0].estimateUsd, imageEstimate({ model: 'gpt-image-1-mini', image: null }).estimateUsd);
    assert.deepEqual(h.ctx.held, []);
    assert.equal(h.sent.length, 1);
  }
  const refused = setup({ filled: () => { throw Object.assign(new Error('the model {{ inputs.model }} reads untrusted text (inputs.model)'), { code: 'executor_untrusted' }); } });
  assert.equal(await refused.handler.start(refused.ctx), false);
  assert.deepEqual(refused.ctx.failed.map((error) => error.code), ['executor_untrusted']);
  assert.match(refused.ctx.failed[0].message, /reads untrusted text/);
  assert.equal(refused.limits.calls.length, 0, 'no limit held, so no spend card');
  assert.deepEqual(refused.ctx.held, []);
  assert.equal(refused.sent.length, 0);
});

test('I2: a list<image> port gets every image the turn made, registered in place; the hold is released', async () => {
  const h = setup({ segment: { count: 2, outputs: [{ name: 'pics', type: 'list', items: 'image' }] } });
  await h.handler.start(h.ctx);
  h.reply([1, 2]);
  await h.turnEnd();
  assert.deepEqual(h.ctx.failed, []);
  assert.equal(h.ctx.completed.length, 1);
  assert.deepEqual(h.ctx.completed[0].outputs, { pics: [{ path: generated(1), relay: 'this' }, { path: generated(2), relay: 'this' }] });
  assert.equal(h.ctx.completed[0].extra.note, '2 images');
  assert.equal(h.beforeResult.length, 1);
  assert.equal(h.beforeResult[0].cwd, path.dirname(generated(1)));
  assert.equal(h.beforeResult[0].runId, 'run_1');
  assert.equal(h.beforeResult[0].stepId, 'stp_1');
  assert.deepEqual(h.limits.released, [{ id: 'res-1' }]);
});

test('I3: an image port takes the one image; two images into one image port fail port_check', async () => {
  const h = setup();
  await h.handler.start(h.ctx);
  h.reply([1]);
  await h.turnEnd();
  assert.deepEqual(h.ctx.completed[0].outputs, { pic: { path: generated(1), relay: 'this' } });

  const g = setup({ segment: { count: 2 } });
  await g.handler.start(g.ctx);
  g.reply([1, 2]);
  await g.turnEnd();
  assert.equal(g.ctx.completed.length, 0);
  assert.equal(g.ctx.failed[0].code, IMAGE_STEP_ERRORS.ports);
  assert.match(g.ctx.failed[0].message, /made 2 images/);
});

test('I4: the hold is released when the turn fails, times out or never starts; a usage limit pauses and releases nothing', async () => {
  const h = setup();
  await h.handler.start(h.ctx);
  await h.event('turn_error', { queueMessageIds: [MSG], errorKind: 'usage_limit', message: 'paused' });
  assert.deepEqual(h.limits.released, [], 'a paused turn keeps its hold');
  assert.deepEqual(h.ctx.failed, []);
  await h.event('turn_error', { queueMessageIds: ['other'], errorKind: 'provider', message: 'not ours' });
  assert.deepEqual(h.ctx.failed, [], 'another turn\'s error');
  await h.event('turn_error', { queueMessageIds: [MSG], errorKind: 'provider', message: 'OpenAI said no' });
  assert.deepEqual(h.limits.released, [{ id: 'res-1' }]);
  assert.equal(h.ctx.failed[0].code, IMAGE_STEP_ERRORS.turn);
  assert.match(h.ctx.failed[0].message, /OpenAI said no/);

  const t = setup();
  await t.handler.start(t.ctx);
  await t.event('timeout');
  assert.deepEqual(t.limits.released, [{ id: 'res-1' }]);
  assert.equal(t.ctx.failed[0].code, IMAGE_STEP_ERRORS.timeout);

  const n = setup({ started: false });
  assert.equal(await n.handler.start(n.ctx), false);
  assert.deepEqual(n.limits.released, [{ id: 'res-1' }], 'not started: released');

  const c = setup();
  await c.handler.start(c.ctx);
  c.handler.cancel(c.ctx);
  assert.deepEqual(c.limits.released, [{ id: 'res-1' }], 'cancelled: released');

  const e = setup();
  await e.handler.start(e.ctx);
  await e.turnEnd({ status: 'error', replyText: 'it broke' });
  assert.deepEqual(e.limits.released, [{ id: 'res-1' }]);
  assert.equal(e.ctx.failed[0].code, IMAGE_STEP_ERRORS.turn);
});

test('I5: past a limit nothing is sent: the step holds with its card; an Allow on this relay\'s UI sends it', async () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  assert.equal(await h.handler.start(h.ctx), true, 'held, not failed');
  assert.deepEqual(h.sent, [], 'nothing sent before the limits pass');
  assert.equal(h.ctx.held.length, 1);
  assert.deepEqual(h.ctx.held[0].options, ['Allow 1 more image for this run', 'Raise the pipeline limit to 5 images', IMAGE_HOLD_STOP]);
  await h.answer('Allow 1 more image for this run', 'relay-b');
  assert.deepEqual(h.sent, [], 'another relay\'s Allow sends nothing');
  await h.answer('Allow 1 more image for this run');
  assert.equal(h.sent.length, 1, 'sent once allowed');
  assert.deepEqual(h.limits.calls.at(-1).allow, { images: 1, usd: 0 });
});

test('I5b: Stop on the card stops the run; nothing is sent', async () => {
  const h = setup({ limits: fakeLimits({ used: 4 }) });
  await h.handler.start(h.ctx);
  await h.answer(IMAGE_HOLD_STOP, 'relay-b');
  assert.deepEqual(h.stopped, [{ runId: 'run_1', args: { action: 'stop', actor: { kind: 'person' } } }]);
  assert.deepEqual(h.sent, []);
});

test('I6: an input image this relay does not attach fails the step: nothing is held or sent', async () => {
  const h = setup({ attachable: () => ({ images: [], refused: [{ port: 'ref', idx: 1, code: 'image_input', message: 'not on this relay' }] }) });
  assert.equal(await h.handler.start(h.ctx), false);
  assert.equal(h.ctx.failed[0].code, IMAGE_STEP_ERRORS.input);
  assert.deepEqual(h.ctx.failed[0].findings, ['ref[1]: not on this relay']);
  assert.deepEqual(h.limits.calls, []);
  assert.deepEqual(h.sent, []);
});

test('I7: a prompt with a placeholder that has no value, or none at all, fails before anything is held', async () => {
  const h = setup({ inputs: {} });
  assert.equal(await h.handler.start(h.ctx), false);
  assert.equal(h.ctx.failed[0].code, IMAGE_STEP_ERRORS.placeholder);
  const e = setup({ segment: { prompt: '  ' } });
  assert.equal(await e.handler.start(e.ctx), false);
  assert.equal(e.ctx.failed[0].code, IMAGE_STEP_ERRORS.prompt);
  assert.deepEqual([...h.limits.calls, ...e.limits.calls], []);
});

test('I8: a turn without images, images outside the session\'s generated-images, or a file check problem fail the step', async () => {
  const none = setup();
  await none.handler.start(none.ctx);
  none.reply([], { text: 'I cannot draw that.' });
  await none.turnEnd();
  assert.equal(none.ctx.failed[0].code, IMAGE_STEP_ERRORS.none);
  assert.match(none.ctx.failed[0].message, /made no image: I cannot draw that/);

  const away = setup();
  await away.handler.start(away.ctx);
  writeGenerated(1, 'conv-9');
  away.reply([storedAttachment(relative(1, 'conv-9'))]);
  await away.turnEnd();
  assert.equal(away.ctx.failed[0].code, IMAGE_STEP_ERRORS.none);
  assert.match(away.ctx.failed[0].message, /not where this relay writes/);
  assert.deepEqual(away.ctx.completed, []);

  const bad = setup({ checked: () => ({ problems: [{ message: 'pic: not a file' }] }) });
  await bad.handler.start(bad.ctx);
  bad.reply([1]);
  await bad.turnEnd();
  assert.equal(bad.ctx.failed[0].code, IMAGE_STEP_ERRORS.ports);
  assert.deepEqual(bad.ctx.failed[0].findings, ['pic: not a file']);
});

test('I10: a stored reply (relative path only) gives the step the image\'s absolute file, in its generated-images folder', async () => {
  const h = setup();
  await h.handler.start(h.ctx);
  h.reply([1]);
  const stored = JSON.parse(h.db.prepare('SELECT attachments FROM messages WHERE id = ?').get(`a-${MSG}`).attachments);
  assert.equal(stored[0].generatedImage.path, undefined, 'the row has no path, as the image route stores it');
  await h.turnEnd();
  assert.deepEqual(h.ctx.failed, []);
  assert.deepEqual(h.ctx.completed[0].outputs, { pic: { path: generated(1), relay: 'this' } });
  assert.ok(path.isAbsolute(h.ctx.completed[0].outputs.pic.path));
  assert.ok(fs.statSync(h.ctx.completed[0].outputs.pic.path).isFile());
  assert.equal(h.beforeResult[0].cwd, path.join(STATE_ROOT, SESSION, 'generated-images', CONV, MSG));
});

test('I11: a relative path that leaves the image folder finds no file: image_none, nothing read outside the root', async () => {
  // A file outside the session's generated-images folder, and one outside the root, both real.
  const outside = path.join(STATE_ROOT, SESSION, 'escape.png');
  fs.writeFileSync(outside, PNG);
  const absolute = writeGenerated(3);
  for (const relativePath of ['../escape.png', `${CONV}/../../escape.png`, '../../../outside.png', absolute, absolute.replace(/\\/g, '/')]) {
    const h = setup();
    await h.handler.start(h.ctx);
    h.reply([storedAttachment(relativePath)]);
    await h.turnEnd();
    assert.deepEqual(h.ctx.completed, [], relativePath);
    assert.equal(h.ctx.failed[0].code, IMAGE_STEP_ERRORS.none, relativePath);
    assert.match(h.ctx.failed[0].message, /made 1 image, but no file of it was found in this relay's image folder/, relativePath);
    assert.deepEqual(h.beforeResult, [], `${relativePath}: nothing registered`);
  }
});

test('I12: a stored image whose file is gone fails image_none with a clear message, without a throw', async () => {
  const h = setup({ segment: { outputs: [{ name: 'pics', type: 'list', items: 'image' }] } });
  await h.handler.start(h.ctx);
  h.reply([storedAttachment(relative(7)), storedAttachment(relative(8))]);
  await h.turnEnd();
  assert.deepEqual(h.ctx.completed, []);
  assert.deepEqual(h.ctx.failed, [{ code: IMAGE_STEP_ERRORS.none, message: 'the image turn made 2 images, but no file of them was found in this relay\'s image folder' }]);
});

test('I13: without a known session-state folder the step fails image_none and says so; it does not throw', async () => {
  for (const stateRoot of [null, () => '', () => { throw new Error('no home'); }]) {
    const h = setup({ stateRoot });
    await h.handler.start(h.ctx);
    h.reply([1]);
    await h.turnEnd();
    assert.deepEqual(h.ctx.completed, []);
    assert.equal(h.ctx.failed.length, 1);
    assert.equal(h.ctx.failed[0].code, IMAGE_STEP_ERRORS.none);
    assert.match(h.ctx.failed[0].message, /image folder \(the session-state folder\) is not known/);
  }
});

test('I14: a stale `path` stored beside the relative path is not trusted: the file is worked out again', async () => {
  const h = setup();
  await h.handler.start(h.ctx);
  writeGenerated(1);
  h.reply([storedAttachment(relative(1), { path: path.join(STATE_ROOT, 'elsewhere', 'generated-images', CONV, MSG, 'img-01.png') })]);
  await h.turnEnd();
  assert.deepEqual(h.ctx.failed, []);
  assert.deepEqual(h.ctx.completed[0].outputs, { pic: { path: generated(1), relay: 'this' } });
});

test('I9: the relay cap and a pipeline limit crossed together: the cap\'s failure, no card, nothing held or sent', async () => {
  // The cap as the send reads it, before the limits.
  const refusal = { code: OPENAI_IMAGE_DAILY_CAP_REACHED_CODE, error: 'Today\'s estimated OpenAI image spend on this relay has reached the daily cap. Nothing was sent.' };
  const h = setup({ limits: fakeLimits({ used: 4 }), capRefusal: refusal });
  assert.equal(await h.handler.start(h.ctx), false);
  assert.deepEqual(h.ctx.failed, [{ code: OPENAI_IMAGE_DAILY_CAP_REACHED_CODE, message: refusal.error }]);
  assert.deepEqual(h.ctx.held, [], 'no card');
  assert.deepEqual(h.limits.calls, [], 'nothing held');
  assert.deepEqual(h.sent, []);

  // The cap the limits read with the step's estimate.
  const g = setup({ limits: fakeLimits({ used: 4, cap: { spent: 4.99, max: 5 } }) });
  assert.equal(await g.handler.start(g.ctx), false);
  assert.equal(g.ctx.failed[0].code, OPENAI_IMAGE_DAILY_CAP_REACHED_CODE);
  assert.match(g.ctx.failed[0].message, /daily cap/);
  assert.deepEqual(g.ctx.held, [], 'no card');
  assert.deepEqual(g.sent, []);
});

test('registerSegmentHandlers registers image with the executors and the image deps, and not without either', () => {
  const registered = new Map();
  const engine = { registerHandler: (type, handler) => registered.set(type, handler), readRun: () => ({ steps: [] }) };
  const image = { imageHold: { reserve() {}, release() {}, onAnswer: () => null }, imageSpend: { sendRefusal: () => null }, db: new Database(':memory:'), logger: QUIET };
  assert.deepEqual(registerSegmentHandlers(engine, { executors: () => ({}), image }), ['owner_gate', 'maintainer_gate', 'branch', 'http', 'agent', 'check', 'image']);
  assert.equal(typeof registered.get('image').start, 'function');
  registered.clear();
  assert.deepEqual(registerSegmentHandlers(engine, { executors: () => ({}) }), ['owner_gate', 'maintainer_gate', 'branch', 'http', 'agent', 'check']);
  assert.equal(registered.has('image'), false);
  assert.deepEqual(registerSegmentHandlers(engine, { image }), ['owner_gate', 'maintainer_gate', 'branch', 'http']);
  assert.equal(registered.has('image'), false);
});
