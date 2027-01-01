// The image segment: a step that makes images with the
// relay's OpenAI image turn, the one a session gets from relay_tool send with
// `images` and `image` (no second image path). The step:
//
//   1. fills its prompt (placeholders, and a rerun's feedback);
//   2. takes its input images (attachableImages: the run's inputs
//      that are images on this relay, its in/ copies included);
//   3. stops at the relay's daily cap before anything else (the image
//      spend's own words and code, no card);
//   4. checks and holds its images and estimate against the run's pinned
//      limits (pipeline-image-hold.mjs: a card past a limit);
//   5. sends the turn through the executors (session, cap place, window card);
//   6. on its turn's end reads the images the reply made, where the image
//      route wrote them, and registers them in place as the step's outputs
//      (files.beforeResult): an `image` port takes the one image,
//      a `list<image>` port all of them.
//
// The images stay in the session's generated-images folder, which a later
// image step may attach like any generated image of a live session.

import path from 'node:path';

import { fillPlaceholders } from '../../shared/pipeline-placeholders.mjs';
import { listItemPort, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { estimateOpenAIImageCost } from '../../shared/openai-image-prices.mjs';
import { findOpenAIImagePreset } from '../../shared/openai-image-presets.mjs';
import { resolveExecutor } from './pipeline-executors.mjs';
import { placeholderScope, untrustedStepIds, upstreamOutputs } from './pipeline-segments.mjs';
import { fenceOutsideText } from '../../shared/pipeline-fence.mjs';
import { replyImagesOf } from './remote-relay-replies.mjs';
import { withGeneratedImageFiles } from './generated-image-files.mjs';

export const IMAGE_STEP_ERRORS = Object.freeze({
  prompt: 'image_prompt',
  placeholder: 'placeholder',
  input: 'image_input',
  turn: 'image_turn',
  none: 'image_none',
  ports: 'port_check',
  timeout: 'timeout',
});

const IMAGE_OPTION_KEYS = Object.freeze(['preset', 'size', 'quality', 'count']);
const FINDINGS_MAX = 50;

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clip = (value, max = 2000) => String(value ?? '').trim().slice(0, max);

/** The segment's image options as the send takes them (`image`), or null. */
export function imageOptionsOf(segment) {
  const out = {};
  for (const key of IMAGE_OPTION_KEYS) {
    const value = segment?.[key];
    if (value !== undefined && value !== null && value !== '') out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

/** The images a turn with `image` makes and what they are estimated to cost. */
export function imageEstimate({ model = '', image = null, inputImages = 0, ownPresets = [] } = {}) {
  const { preset, ...own } = isMap(image) ? image : {};
  const found = findOpenAIImagePreset(preset, ownPresets);
  const merged = { ...(found.ok ? found.values : {}), ...own };
  const count = Number.isInteger(merged.count) && merged.count > 0 ? merged.count : 1;
  const { costUsd } = estimateOpenAIImageCost({ model, size: merged.size, quality: merged.quality, count, inputImages });
  return { count, estimateUsd: Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0 };
}

/** The attachableImages answer, either shape: { paths, refused }. */
function attachedOf(answer) {
  const list = Array.isArray(answer) ? answer : (Array.isArray(answer?.images) ? answer.images : []);
  const refused = Array.isArray(answer?.refused) ? answer.refused : [];
  const paths = list.map((entry) => (typeof entry === 'string' ? entry : text(entry?.path))).filter(Boolean);
  return { paths, refused };
}

/** Where a port takes images: 'one' (image), 'all' (list<image>), or null. */
function imagePortKind(port) {
  if (port?.type === 'image') return 'one';
  if (port?.type === 'list' && listItemPort(port)?.type === 'image') return 'all';
  return null;
}

/**
 * The step's outputs from the reply's images: `{ outputs }` or `{ problem }`.
 * Every image port gets them (an `image` port only one image).
 */
export function imageOutputs(ports, refs) {
  const targets = ports.map((port) => ({ port, kind: imagePortKind(port) })).filter((entry) => entry.kind);
  if (!targets.length) return { problem: 'the image segment has no image or list<image> output port' };
  const outputs = {};
  for (const { port, kind } of targets) {
    if (kind === 'all') outputs[port.name] = refs;
    else if (refs.length === 1) outputs[port.name] = refs[0];
    else return { problem: `the turn made ${refs.length} images, and port ${port.name} takes one image (a list<image> port takes them all)` };
  }
  return { outputs };
}

/**
 * The image handler.
 *
 * @param {object} deps
 * @param {Function} deps.executors           () => { start, onEvent, ownTurnEnd } (pipeline-executors.mjs)
 * @param {object}   deps.imageHold           createPipelineImageHold(): { reserve, release, onAnswer }
 * @param {object}   deps.imageSpend          the relay's image spend: sendRefusal({ nowMs })
 * @param {object}   deps.db                  the relay's database (the reply's row)
 * @param {Function} [deps.attachableImages]  async (inputs, ctx) => images to attach
 * @param {object}   [deps.files]             the pipeline files: beforeResult({ runId, stepId, cwd, ports, outputs })
 * @param {Function} [deps.steps]             (ctx) => the run's steps (readRun's list)
 * @param {Function} [deps.ownPresets]        () => this relay's own image presets
 * @param {Function} [deps.resolveSessionStateRoot] () => the session-state root, as the conversation read route
 *                                            gets it: the reply's stored images carry only their relative path
 * @param {Function} [deps.runRelay]          () => the run's own relay name ({{ run.relay }})
 * @param {Function} [deps.now]               () => ms
 */
export function createImageHandler({
  executors,
  imageHold,
  imageSpend,
  db,
  resolveSessionStateRoot = null,
  attachableImages = null,
  files = null,
  steps = () => [],
  ownPresets = () => [],
  runRelay = () => '',
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (typeof executors !== 'function') throw new Error('createImageHandler requires executors');
  if (!imageHold) throw new Error('createImageHandler requires imageHold');
  if (!db) throw new Error('createImageHandler requires db');
  const warn = (message) => logger?.warn?.(`[pipelines] image step: ${message}`);
  // Each step's hold under the limits, until its turn ends (in memory, as the holds are).
  const reservations = new Map();
  let replySql = null;

  function release(ctx) {
    const reservation = reservations.get(ctx.step.id);
    reservations.delete(ctx.step.id);
    if (reservation) {
      try { imageHold.release(reservation); } catch (error) { warn(`a hold was not released: ${error?.message || error}`); }
    }
  }

  function promptOf(ctx) {
    const rows = steps(ctx) || [];
    const scope = placeholderScope(ctx, { upstream: upstreamOutputs(rows, ctx.step), relay: runRelay() });
    const filled = fillPlaceholders(String(ctx.segment?.prompt || ''), scope);
    const parts = [filled.value.trim()];
    const lines = [];
    const marked = untrustedStepIds(rows);
    for (const entry of (Array.isArray(ctx.feedback) ? ctx.feedback : []).filter(isMap)) {
      const findings = Array.isArray(entry.findings) ? entry.findings : (text(entry.findings) ? [entry.findings] : []);
      const listed = findings.slice(0, FINDINGS_MAX).map((finding) => `- ${clip(finding, 500)}`);
      // Findings written from untrusted text are data, as in an agent step's prompt.
      if (marked.includes(entry.fromStep) && listed.length) lines.push(fenceOutsideText(listed.join('\n'), { source: 'untrusted' }));
      else lines.push(...listed);
    }
    if (lines.length) parts.push(`Change this from the last image:\n${lines.join('\n')}`);
    return { text: parts.filter(Boolean).join('\n\n'), problems: filled.problems };
  }

  async function start(ctx) {
    const prompt = promptOf(ctx);
    if (prompt.problems.length) {
      ctx.fail({ code: IMAGE_STEP_ERRORS.placeholder, message: clip(prompt.problems.map((problem) => problem.message).join('; ')) });
      return false;
    }
    if (!prompt.text) {
      ctx.fail({ code: IMAGE_STEP_ERRORS.prompt, message: 'the image segment has no prompt' });
      return false;
    }
    let attached = { paths: [], refused: [] };
    try {
      if (typeof attachableImages === 'function') attached = attachedOf(await attachableImages(ctx.inputs, ctx));
    } catch (error) {
      ctx.fail({ code: error?.code || IMAGE_STEP_ERRORS.input, message: clip(error?.message || error) });
      return false;
    }
    if (attached.refused.length) {
      const findings = attached.refused.map((entry) => `${text(entry?.port) || 'input'}${Number.isInteger(entry?.idx) ? `[${entry.idx}]` : ''}: ${clip(entry?.message || entry?.code, 300)}`);
      ctx.fail({ code: IMAGE_STEP_ERRORS.input, message: clip(findings.join('; ')), findings });
      return false;
    }
    // The relay's cap first, as the send would read it: past it, nothing is held and no card is raised.
    const capped = imageSpend?.sendRefusal?.({ nowMs: now() });
    if (capped) {
      ctx.fail({ code: capped.code, message: clip(capped.error) });
      return false;
    }
    let image = imageOptionsOf(ctx.segment);
    // Priced at the model, size and quality the step runs with (placeholders filled), and
    // one the send would refuse is refused here, before any limit card.
    let exec;
    try {
      exec = executors().filledExecutor?.(ctx) || resolveExecutor(ctx.model, ctx.step.segment);
      if (typeof executors().filledImage === 'function') image = executors().filledImage(ctx, image);
    } catch (error) {
      ctx.fail({ code: error?.code || 'executor_placeholder', message: clip(error?.message || error) });
      return false;
    }
    const { count, estimateUsd } = imageEstimate({ model: text(exec.model), image, inputImages: attached.paths.length, ownPresets: ownPresets() || [] });
    const held = imageHold.reserve(ctx, { images: count, estimateUsd });
    if (held?.failed) {
      ctx.fail(held.failed);
      return false;
    }
    if (!held?.ok) return true; // held with its card
    reservations.set(ctx.step.id, held.reservation);
    let started = false;
    try {
      started = await executors().start(ctx, { text: prompt.text, images: attached.paths, image });
    } finally {
      if (!started) release(ctx);
    }
    return started;
  }

  function replyRow(conversationId, messageId) {
    replySql ??= db.prepare(`SELECT attachments, text FROM messages WHERE conversation_id = ? AND source_message_id = ? AND role = 'assistant'
      ORDER BY timestamp DESC LIMIT 1`);
    const row = replySql.get(conversationId, messageId);
    if (!row) return null;
    let attachments = [];
    try {
      const parsed = JSON.parse(row.attachments || '[]');
      attachments = Array.isArray(parsed) ? parsed : [];
    } catch {}
    return { attachments, text: row.text };
  }

  function stateRoot() {
    if (typeof resolveSessionStateRoot !== 'function') return '';
    try {
      return String(resolveSessionStateRoot() || '').trim();
    } catch (error) {
      warn(`the session-state folder could not be read: ${error?.message || error}`);
      return '';
    }
  }

  // The images' folder: one, <…>/generated-images/<the step's conversation>/<message>.
  function generatedDir(images, conversationId) {
    const dirs = new Set(images.map((image) => path.dirname(image.path)));
    if (dirs.size !== 1) return null;
    const [dir] = dirs;
    const conversationDir = path.dirname(dir);
    if (path.basename(conversationDir) !== conversationId || path.basename(path.dirname(conversationDir)) !== 'generated-images') return null;
    return dir;
  }

  async function finish(ctx, event) {
    const status = text(event.data?.status);
    if (status !== 'done') {
      ctx.fail({ code: IMAGE_STEP_ERRORS.turn, message: `the image turn ended ${status || 'without a status'}${text(event.data?.replyText) ? `: ${clip(event.data.replyText, 500)}` : ''}` });
      return;
    }
    const conversationId = text(ctx.step.conversationId) || text(event.data?.conversationId);
    const messageId = (ctx.state().__executor?.queueMessageIds || [])[0];
    let row = null;
    try {
      row = messageId ? replyRow(conversationId, messageId) : null;
    } catch (error) {
      warn(`the reply of step ${ctx.step.id} could not be read: ${error?.message || error}`);
    }
    // A stored attachment has only its relative path: its file is worked out as the read route does.
    const generatedCount = (row?.attachments || []).filter((entry) => isMap(entry?.generatedImage)).length;
    if (generatedCount && !stateRoot()) {
      ctx.fail({ code: IMAGE_STEP_ERRORS.none, message: 'the image turn made images, but this relay\'s image folder (the session-state folder) is not known, so they cannot be found' });
      return;
    }
    const images = row ? replyImagesOf(withGeneratedImageFiles([row], { resolveSessionStateRoot })[0]) : [];
    if (!images.length) {
      if (generatedCount) {
        ctx.fail({ code: IMAGE_STEP_ERRORS.none, message: `the image turn made ${generatedCount} image${generatedCount === 1 ? '' : 's'}, but no file of ${generatedCount === 1 ? 'it' : 'them'} was found in this relay's image folder` });
        return;
      }
      const said = clip(row?.text || event.data?.replyText, 500);
      ctx.fail({ code: IMAGE_STEP_ERRORS.none, message: `the image turn made no image${said ? `: ${said}` : ''}` });
      return;
    }
    const dir = generatedDir(images, conversationId);
    if (!dir) {
      ctx.fail({ code: IMAGE_STEP_ERRORS.none, message: 'the turn\'s images are not where this relay writes the images a session generates' });
      return;
    }
    const ports = segmentOutputPorts(ctx.segment);
    const mapped = imageOutputs(ports, images.map((image) => ({ path: image.path, relay: 'this' })));
    if (mapped.problem) {
      ctx.fail({ code: IMAGE_STEP_ERRORS.ports, message: mapped.problem });
      return;
    }
    let outputs = mapped.outputs;
    if (files?.beforeResult) {
      const checked = await files.beforeResult({ runId: ctx.run.id, stepId: ctx.step.id, cwd: dir, ports, outputs });
      const problems = Array.isArray(checked?.problems) ? checked.problems : [];
      if (problems.length) {
        const findings = problems.map((problem) => clip(problem?.message || problem, 500));
        ctx.fail({ code: IMAGE_STEP_ERRORS.ports, message: clip(findings.join('; ')), findings });
        return;
      }
      outputs = isMap(checked?.outputs) ? checked.outputs : outputs;
    }
    ctx.complete(outputs, { note: `${images.length} image${images.length === 1 ? '' : 's'}` });
  }

  const ownTurn = (ctx, event) => executors().ownTurnEnd?.(ctx, event) === true;

  function onEvent(ctx, event) {
    const answered = imageHold.onAnswer(ctx, event);
    if (answered === 'resume') {
      start(ctx).catch((error) => ctx.fail({ code: 'handler_error', message: clip(error?.message || error) }));
      return;
    }
    if (answered) return;
    if (executors().onEvent?.(ctx, event)) return;
    if (event?.kind === 'timeout') {
      release(ctx);
      ctx.fail({ code: IMAGE_STEP_ERRORS.timeout, message: 'the step ran past its timeout' });
      return;
    }
    if (event?.kind === 'turn_end' && ownTurn(ctx, event)) {
      release(ctx);
      finish(ctx, event).catch((error) => ctx.fail({ code: 'handler_error', message: clip(error?.message || error) }));
      return;
    }
    // A usage limit pauses a turn; it does not end it.
    if (event?.kind === 'turn_error' && text(event.data?.errorKind) !== 'usage_limit' && ownTurn(ctx, event)) {
      release(ctx);
      ctx.fail({ code: IMAGE_STEP_ERRORS.turn, message: clip(event.data?.message || `the image turn failed (${text(event.data?.errorKind) || 'error'})`) });
    }
  }

  // The step's session keeps running across a restart; the holds under the limits do not (in memory).
  const restore = () => {};
  const cancel = (ctx) => { if (ctx?.step?.id) release(ctx); };
  return Object.freeze({ start, onEvent, restore, cancel });
}
