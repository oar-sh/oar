// The step handlers of the segment types that are not scripts or images:
// owner_gate, branch and http, and the prompt and verdict rules of
// agent and check steps, whose sessions the executors pick (pipeline-
// executors.mjs).
//
// - owner_gate: the step holds with a card (the engine's step hold; for an
//   owner_gate it skips the beforeOwnerCard hooks). The card names the run,
//   carries the segment's options, and in its detail the section with its
//   placeholders filled (clipped with a note) and the gate's inputs (a
//   registered file as a link to the run's file route, any other ref as its
//   path). An answer with one of the options ends the step with outputs
//   { choice, note } and routes with `on:`; an answer with text only keeps
//   the text as the note and asks again. No timer: a gate waits for the owner.
// - maintainer_gate: the same handler. Its hold is a plain step hold, so the
//   beforeOwnerCard hooks are asked: the maintainer's cases defer the card
//   and open a `gate` case (pipeline-maintainer-cases.mjs); the maintainer
//   answers with step_result, the owner from the run view or a card.
// - branch: the `then` of the first `when` rule whose `if` holds, else
//   `else`; neither is branch_no_match (shared/pipeline-conditions.mjs).
// - http: the secrets the url, headers and body name are resolved first (an
//   unset one fails the step before any request), the placeholders filled,
//   and the request made (pipeline-http-request.mjs). The values stay in
//   memory for the call; outputs and errors are redacted. A request cut off
//   by a relay restart is sent again only for GET and HEAD.
// - branch `matches` conditions run time-boxed (regexTestWithin).
// - agent and check: the section's prompt with its placeholders filled (file
//   refs as local paths), the inputs, the feedback of a send-back or retry,
//   and the output ports; images go along as attachments. An untrusted
//   value (shared/pipeline-untrusted.mjs) goes in fenced, in the inputs
//   and where a placeholder fills it into the prompt. A check never
//   runs in the session line of `executor_must_differ_from`, and its
//   verdict { ok: false } fails the step with the findings (check_failed),
//   which the next attempt gets as its feedback; the engine hands a
//   step_result to the handler's onResult.

import path from 'node:path';
import vm from 'node:vm';

import { fillPlaceholders, isFileRef, PLACEHOLDER_SECRET_NAME, renderPlaceholderValue, secretPlaceholderNames } from '../../shared/pipeline-placeholders.mjs';
import { conditionRelayNames, pickBranchRoute } from '../../shared/pipeline-conditions.mjs';
import { segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { fenceOutsideText } from '../../shared/pipeline-fence.mjs';
import { promptRef, untrustedMarks, untrustedReads, upstreamMarkedRefs } from '../../shared/pipeline-untrusted.mjs';
import { performHttpRequest } from './pipeline-http-request.mjs';
import { relayRead } from './pipeline-relay-offline.mjs';
import { createImageHandler } from './pipeline-image-segment.mjs';
import { createAudioHandler } from './pipeline-audio-segment.mjs';
import { redactSecretValues } from './relay-secret-service.mjs';
import { CARD_LIMITS, GATE_NOTE_ROOM, clipNoted } from './pipeline-card-text.mjs';

// Kept here too: the gate's card and its tests read them from this module.
export { GATE_NOTE_ROOM, clipNoted };

export const SEGMENT_STEP_ERRORS = Object.freeze({
  branchNoMatch: 'branch_no_match',
  branchCondition: 'branch_condition',
  placeholder: 'placeholder',
  secretMissing: 'secret_missing',
  secretStore: 'secret_store_unavailable',
  checkFailed: 'check_failed',
  verdict: 'check_verdict',
  timeout: 'timeout',
  interrupted: 'interrupted_not_resent',
  runUnreadable: 'run_unreadable',
});

export const SEGMENT_LIMITS = Object.freeze({ detail: 2000, note: 2000, inputText: 2000, findings: 50 });

const FILE_TYPES = new Set(['file', 'image', 'model3d', 'audio', 'video', 'folder']);

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clip = (value, max) => {
  const all = String(value ?? '');
  return all.length > max ? `${all.slice(0, max - 1)}…` : all;
};
const isRefList = (value) => Array.isArray(value) && value.length > 0 && value.every(isFileRef);

/**
 * The http segments of `newModel` whose `allow_private` turned true against
 * `oldModel` (a new segment with it set counts): their keys. Pure; the
 * rights check of a pipeline change asks the owner for these.
 */
export function privateAllowAdded(oldModel, newModel) {
  const before = isMap(oldModel?.segments) ? oldModel.segments : {};
  const after = isMap(newModel?.segments) ? newModel.segments : {};
  const allows = (segment) => isMap(segment) && segment.type === 'http' && segment.allow_private === true;
  return Object.keys(after).filter((key) => allows(after[key]) && !(Object.hasOwn(before, key) && allows(before[key])));
}

// -- scope ------------------------------------------------------------------------

/** The run's placeholder scope: { inputs, upstream, run }; `relay` is the run's own relay name, read at step start. */
export function placeholderScope(ctx, { inputs = ctx.inputs, upstream = {}, relay = '' } = {}) {
  return {
    inputs: isMap(inputs) ? inputs : {},
    upstream,
    run: { id: ctx.run?.id || '', marker: `${ctx.pipeline?.key || ctx.run?.pipelineKey || ''}#${ctx.run?.seq ?? ''}`, relay: typeof relay === 'string' ? relay : '' },
  };
}

/**
 * The outputs of the run's segments as they stand for this step: the newest
 * succeeded step of each segment that is not superseded, of the step's own
 * fan-out item or outside every item. `steps` is readRun's list (insert order).
 */
export function upstreamOutputs(steps, step) {
  const out = {};
  for (const row of Array.isArray(steps) ? steps : []) {
    if (!row || row.superseded || row.state !== 'succeeded' || !isMap(row.outputs) || row.id === step?.id) continue;
    if (row.itemKey && row.itemKey !== (step?.itemKey || '')) continue;
    out[row.segment] = row.outputs;
  }
  return out;
}

// -- owner gate -------------------------------------------------------------------

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif)$/i;

/** An image the Inbox can show inline: by its media type, else by its name. */
function isInlineImage(ref, name) {
  const mime = text(ref.mime).toLowerCase();
  return mime ? IMAGE_MIMES.has(mime) : IMAGE_EXTENSIONS.test(name);
}

/**
 * A registered file is `<port>: <name> <run file route>`, an image
 * `<port> (image): <name> <run file route>`: the Inbox shows that line's image
 * inline on the relay's own pipeline cards (pipeline-card-images.mjs).
 */
function fileLine(port, ref, runId) {
  const name = (text(ref.name) || path.posix.basename(String(ref.path).replace(/\\/g, '/')) || ref.path).replace(/\s+/g, ' ');
  const fileId = text(ref.fileId);
  if (!fileId || !runId) return `${port}: ${ref.path}`;
  const label = isInlineImage(ref, name) ? `${port} (image)` : port;
  return `${label}: ${name} /api/pipelines/runs/${encodeURIComponent(runId)}/files/${encodeURIComponent(fileId)}`;
}

// A gate card shows texts up to this length whole: the clip marker would not be shorter.
const GATE_SHORT_TEXT = 60;

// Shares `budget` among pieces { length, weight }: each gets its length or an
// even share by weight of what the shorter ones left. The allowances, in order.
function shareOut(pieces, budget) {
  const out = new Array(pieces.length).fill(0);
  const order = pieces.map((_, idx) => idx).sort((a, b) => pieces[a].length / pieces[a].weight - pieces[b].length / pieces[b].weight);
  let left = Math.max(0, budget);
  let weights = pieces.reduce((sum, piece) => sum + piece.weight, 0);
  for (const idx of order) {
    out[idx] = Math.min(pieces[idx].length, Math.floor((left * pieces[idx].weight) / weights));
    left -= out[idx];
    weights -= pieces[idx].weight;
  }
  return out;
}

/**
 * The gate's card: { question, options, detail }; the question is the section's
 * first line filled as the section is, cut at CARD_LIMITS.question after
 * filling; the detail is plain text:
 * the gate's section with its placeholders filled (`upstream`: the outputs of
 * the run's earlier steps; one with no value stays as written), then a line
 * per input (a line per file; an image's line is shown inline) and the note
 * so far. File lines and short texts are kept whole; the longer texts share
 * the rest, the section with a double share, each clipped with a note
 * (shareOut). A maintainer_gate keeps GATE_NOTE_ROOM free.
 */
export function gateCard(ctx, { note = '', upstream = {}, relay = '' } = {}) {
  const segment = ctx.segment || {};
  const firstLine = String(segment.prompt || '').split('\n').map((line) => line.trim()).find(Boolean) || '';
  const head = `Pipeline ${ctx.pipeline?.key || ctx.run?.pipelineKey || ''}, run ${ctx.run?.seq ?? ''}: ${ctx.step?.segment || ''}`;
  // One scope fills the question's line and the section alike.
  const scope = placeholderScope(ctx, { upstream, relay });
  const fill = (value) => fillPlaceholders(value, scope).value;
  const asked = firstLine ? fill(firstLine).replace(/\s*\n\s*/g, ' ').trim() : '';
  const question = clipNoted(asked ? `${head} — ${asked}` : head, CARD_LIMITS.question);
  const section = firstLine ? fill(String(segment.prompt)).trim() : '';
  // Parts in order: { label, value, weight } for a text, { lines } for files.
  const parts = Object.entries(isMap(ctx.inputs) ? ctx.inputs : {}).map(([port, value]) => {
    if (isFileRef(value)) return { lines: [fileLine(port, value, ctx.run?.id)] };
    if (isRefList(value)) return { lines: value.map((ref) => fileLine(port, ref, ctx.run?.id)) };
    return { label: `${port}: `, value: renderPlaceholderValue(value) ?? '', weight: 1 };
  });
  if (text(note)) parts.push({ label: 'Note so far: ', value: text(note), weight: 1 });
  const lineCount = parts.reduce((sum, part) => sum + (part.lines ? part.lines.length : 1), 0);
  let fixed = Math.max(0, lineCount - 1) + (section && lineCount ? 2 : 0);
  const sectionPart = { label: '', value: section, weight: 2 };
  const long = [];
  for (const part of [sectionPart, ...parts]) {
    if (part.lines) fixed += part.lines.reduce((sum, line) => sum + line.length, 0);
    else if (part.value.length <= GATE_SHORT_TEXT) fixed += part.label.length + part.value.length;
    else {
      fixed += part.label.length;
      long.push(part);
    }
  }
  const limit = SEGMENT_LIMITS.detail - (segment.type === 'maintainer_gate' ? GATE_NOTE_ROOM : 0);
  const allowed = shareOut(long.map((part) => ({ length: part.value.length, weight: part.weight })), limit - fixed);
  const shown = new Map(long.map((part, idx) => [part, clipNoted(part.value, allowed[idx])]));
  const textOf = (part) => shown.get(part) ?? part.value;
  const lines = parts.flatMap((part) => (part.lines ? part.lines : [`${part.label}${textOf(part)}`]));
  const detail = [textOf(sectionPart), lines.join('\n')].filter(Boolean).join('\n\n');
  const options = Array.isArray(segment.options) ? segment.options.map(String) : [];
  return { question, options, detail: clipNoted(detail, SEGMENT_LIMITS.detail) };
}

/** The owner_gate and maintainer_gate handler; `upstream(ctx)`: the outputs of the run's earlier steps. */
export function createOwnerGateHandler({ upstream = () => ({}), runRelay = () => '' } = {}) {
  const card = (ctx, note = '') => gateCard(ctx, { note, upstream: upstream(ctx) || {}, relay: runRelay() });
  return Object.freeze({
    start(ctx) {
      ctx.hold(card(ctx));
    },
    onEvent(ctx, event) {
      if (event?.kind === 'timeout') {
        ctx.fail({ code: SEGMENT_STEP_ERRORS.timeout, message: 'the gate ran past its timeout' });
        return;
      }
      if (event?.kind !== 'card_answered') return;
      const data = isMap(event.data) ? event.data : {};
      if (data.dismissed) return; // the engine keeps the hold; the run waits for the owner
      const options = Array.isArray(ctx.segment?.options) ? ctx.segment.options.map(String) : [];
      const choice = text(data.choice);
      const answer = clip(text(data.answer), SEGMENT_LIMITS.note);
      const kept = text(ctx.state()?.gateNote);
      let picked = options.includes(choice) ? choice : null;
      let note = answer;
      if (!picked && options.includes(answer)) [picked, note] = [answer, ''];
      if (!picked) {
        // Text only: keep it as the note and ask again.
        const merged = clip([kept, answer].filter(Boolean).join('\n'), SEGMENT_LIMITS.note);
        ctx.setState({ gateNote: merged });
        ctx.resume();
        ctx.hold(card(ctx, merged));
        return;
      }
      const finalNote = note || kept;
      const route = isMap(ctx.segment?.on) && text(ctx.segment.on[picked]) ? text(ctx.segment.on[picked]) : null;
      // A webhook caller's settle (pipeline-hook-runs.mjs, which checked its edits against the gate's ports).
      const settled = isMap(data.settledBy) && text(data.settledBy.name);
      if (settled) ctx.setState({ settledBy: { kind: 'hook', name: text(data.settledBy.name) } });
      const edits = settled && isMap(data.edits) ? data.edits : {};
      ctx.complete({ ...edits, choice: picked, note: finalNote }, { route, note: finalNote });
    },
    restore(ctx) {
      // Held: the hold and its card are in the run. Started but not held yet: hold now.
      if (ctx.step?.state === 'running') ctx.hold(card(ctx, ctx.state()?.gateNote || ''));
    },
    cancel() {},
  });
}

export const ownerGateHandler = createOwnerGateHandler();

// -- branch -----------------------------------------------------------------------

export const REGEX_MATCH_TIMEOUT_MS = 50;
const regexContext = vm.createContext(Object.create(null));
const regexScript = new vm.Script('new RegExp(source, flags).test(input)');

/**
 * A `matches` condition run on the relay's main thread, but in a vm with a
 * time limit: a pattern that backtracks badly on the input throws instead of
 * blocking the relay.
 */
export function regexTestWithin(regex, input, { timeoutMs = REGEX_MATCH_TIMEOUT_MS } = {}) {
  regexContext.source = regex.source;
  regexContext.flags = regex.flags;
  regexContext.input = String(input);
  try {
    return regexScript.runInContext(regexContext, { timeout: timeoutMs }) === true;
  } catch (error) {
    if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Error(`the pattern did not finish within ${timeoutMs} ms on this input; simplify it`);
    throw error;
  } finally {
    regexContext.input = '';
  }
}

export const branchHandler = Object.freeze({
  // relayOnline: the states of the relays its rules name (createBranchHandler), else such a rule fails.
  start(ctx, relayOnline = null) {
    const segment = ctx.segment || {};
    const picked = pickBranchRoute(segment.when, segment.else, ctx.inputs, { match: regexTestWithin, relayOnline });
    if (picked.error) {
      ctx.fail({ code: SEGMENT_STEP_ERRORS.branchCondition, message: picked.error });
      return;
    }
    if (!text(picked.route)) {
      ctx.fail({ code: SEGMENT_STEP_ERRORS.branchNoMatch, message: 'no when rule holds and the branch has no else' });
      return;
    }
    ctx.complete({}, { route: text(picked.route) });
  },
  restore(ctx) {
    if (ctx.step?.state === 'running') this.start(ctx);
  },
  cancel() {},
});

/**
 * The branch handler with `relayStates` (pipeline-relay-offline.mjs
 * createRelayStates) for `relay <name> online|offline` conditions: the names
 * the rules use are looked up once before the rules are tried, and kept in
 * the step's state (`relays`: { name, state online|offline|unknown, probed,
 * lastSeenAt } each; read_run shows them). A name no pairing has (removed
 * after the save) reads offline.
 */
export function createBranchHandler({ relayStates = null } = {}) {
  return Object.freeze({
    async start(ctx) {
      const segment = ctx.segment || {};
      const names = conditionRelayNames((Array.isArray(segment.when) ? segment.when : []).map((rule) => rule?.if));
      let relayOnline = null;
      if (names.length && relayStates) {
        const states = await relayStates.statesOf(names);
        ctx.setState({ relays: [...states.values()].map(relayRead) });
        relayOnline = (name) => states.get(String(name).toLowerCase())?.online === true;
      }
      branchHandler.start(ctx, relayOnline);
    },
    restore(ctx) {
      if (ctx.step?.state === 'running') return this.start(ctx);
      return undefined;
    },
    cancel() {},
  });
}

// -- http -------------------------------------------------------------------------

/**
 * @param {object} deps
 * @param {Function} deps.secrets       () => the relay secret service, or null
 * @param {Function} [deps.upstream]    (ctx) => upstream outputs ({ segment: { port: value } })
 * @param {Function} [deps.relayName]   () => this relay's name for messages
 * @param {Function} [deps.runRelay]    () => the run's own relay name ({{ run.relay }})
 * @param {Function} [deps.request]     performHttpRequest (tests)
 * @param {object}   [deps.requestDeps] its deps: lookup, transports (tests)
 */
export function createHttpHandler({ secrets = () => null, upstream = () => ({}), relayName = () => '', runRelay = () => '', request = performHttpRequest, requestDeps = {} } = {}) {
  async function start(ctx) {
    const segment = ctx.segment || {};
    const parts = { url: segment.url, headers: segment.headers, body: segment.body };
    const names = secretPlaceholderNames(parts).filter((name) => PLACEHOLDER_SECRET_NAME.test(name));
    let pairs = [];
    if (names.length) {
      const store = secrets();
      if (!store) {
        ctx.fail({ code: SEGMENT_STEP_ERRORS.secretStore, message: 'the secret store is not available on this relay' });
        return;
      }
      let resolved;
      try {
        resolved = store.resolve(names);
      } catch (error) {
        ctx.fail({ code: SEGMENT_STEP_ERRORS.secretStore, message: clip(error?.message || 'the secret store is not available on this relay', 500) });
        return;
      }
      if (resolved.missing.length) {
        const where = text(relayName()) || 'this relay';
        const list = resolved.missing.join(', ');
        ctx.fail({ code: SEGMENT_STEP_ERRORS.secretMissing, message: `${resolved.missing.length === 1 ? 'secret' : 'secrets'} ${list} ${resolved.missing.length === 1 ? 'is' : 'are'} not set on ${where} (Settings → Secrets)` });
        return;
      }
      pairs = resolved.pairs;
    }
    const values = new Map(pairs.map((pair) => [pair.name, pair.value]));
    const scope = placeholderScope(ctx, { upstream: upstream(ctx) || {}, relay: runRelay() });
    const filled = fillPlaceholders(parts, scope, { secret: (name) => values.get(name) });
    if (filled.problems.length) {
      ctx.fail({ code: SEGMENT_STEP_ERRORS.placeholder, message: redactSecretValues(filled.problems.map((problem) => problem.message).join('; '), pairs) });
      return;
    }
    let out;
    try {
      out = await request({
        method: segment.method,
        url: filled.value.url,
        headers: filled.value.headers,
        body: filled.value.body,
        timeoutSeconds: segment.request_timeout_seconds,
        expectStatus: segment.expect_status,
        allowPrivate: segment.allow_private === true,
      }, { ...requestDeps, secrets: pairs });
    } catch (error) {
      // Not the engine's handler_error: that message would carry a value unredacted.
      ctx.fail({ code: 'http_failed', message: clip(redactSecretValues(String(error?.message || error), pairs), 2000) });
      return;
    }
    if (out.ok) ctx.complete(out.outputs);
    else ctx.fail({ code: out.code, message: out.message });
  }
  return Object.freeze({
    start,
    // A request in flight when the relay stopped is gone. A GET or HEAD is
    // sent again (lost_on_restart is a free attempt); any other method may
    // have taken effect, so the step fails as an ordinary attempt.
    restore(ctx) {
      const method = String(ctx.segment?.method || 'GET').toUpperCase();
      if (method === 'GET' || method === 'HEAD') {
        ctx.fail({ code: 'lost_on_restart', message: 'the relay restarted during the request' });
        return;
      }
      ctx.fail({ code: SEGMENT_STEP_ERRORS.interrupted, message: `interrupted by relay restart; not re-sent because ${method} may not be idempotent` });
    },
    cancel() {},
  });
}

// -- agent and check --------------------------------------------------------------

function portLine(port) {
  const bits = [port.type || 'text'];
  if (port.required === false || port.default !== undefined) bits.push('optional');
  if (isMap(port.constraints) && Object.keys(port.constraints).length) bits.push(JSON.stringify(port.constraints));
  if (text(port.schema)) bits.push(`schema ${port.schema}`);
  if (port.items !== undefined) bits.push(`items ${typeof port.items === 'string' ? port.items : JSON.stringify(port.items)}`);
  return `- ${port.name} (${bits.join(', ')})${text(port.description) ? `: ${text(port.description)}` : ''}`;
}

/**
 * The inputs with every file or folder ref (alone or in a list) carrying the
 * local path on this relay: `localPathFor(ref, { run, step, relay })` copies
 * a ref from another relay and answers its local path, or the whole ref as
 * it goes on (the relay's own values; nothing of the claimed one is kept).
 */
export async function localInputs(ctx, localPathFor) {
  const inputs = isMap(ctx.inputs) ? ctx.inputs : {};
  if (typeof localPathFor !== 'function') return inputs;
  // `ctx`, `port` and `idx`: a run input's file is registered for this step, named by its port.
  const where = { run: ctx.run, step: ctx.step, relay: ctx.step?.relay || null, ctx };
  const local = async (ref, port, idx = 0, list = false) => {
    const got = await localPathFor(ref, { ...where, port, idx, list });
    return isMap(got) ? got : { ...ref, path: got };
  };
  const out = {};
  for (const [port, value] of Object.entries(inputs)) {
    if (isFileRef(value)) out[port] = await local(value, port);
    else if (isRefList(value)) out[port] = await Promise.all(value.map((ref, idx) => local(ref, port, idx, true)));
    else out[port] = value;
  }
  return out;
}

/**
 * The prompt of an agent or check step without the executor's step_result
 * footer: { text, problems }. `inputs` are the local inputs (localInputs).
 */
/**
 * The ids of the run's steps that read or wrote untrusted text (marked
 * inputs or outputs): their findings and errors are fenced as feedback.
 */
export function untrustedStepIds(rows) {
  return (Array.isArray(rows) ? rows : []).filter((row) => row?.untrusted?.inputs?.length || row?.untrusted?.outputs?.length).map((row) => row.id);
}

export function buildStepPrompt(ctx, { inputs = ctx.inputs, upstream = {}, marked = [], markedSteps = [], relay = '' } = {}) {
  const segment = ctx.segment || {};
  const scope = placeholderScope(ctx, { inputs, upstream, relay });
  // Untrusted values (shared/pipeline-untrusted.mjs) go in fenced, in the
  // Inputs list and where a placeholder fills them into the prompt.
  // `marked`: the run-time marks of the steps it reads (upstreamMarkedRefs);
  // `markedSteps`: untrustedStepIds of the run's steps, whose feedback is fenced too.
  const marks = untrustedMarks(ctx.model, { inputs: ctx.run?.trigger?.untrusted, refs: marked });
  const reads = untrustedReads(segment, marks);
  const markedInputs = new Map(reads.filter((read) => read.via === 'input').map((read) => [read.name, read.source]));
  const wrap = (name, value) => {
    const source = marks.get(promptRef(segment, name));
    return source ? `\n${fenceOutsideText(value, { source, label: name })}\n` : value;
  };
  const filled = fillPlaceholders(String(segment.prompt || ''), scope, { wrap });
  const parts = [filled.value.trim()];
  const inputLines = Object.entries(isMap(inputs) ? inputs : {}).map(([port, value]) => {
    const rendered = renderPlaceholderValue(value) ?? '';
    const source = markedInputs.get(port);
    if (source) return `- ${port}:\n${fenceOutsideText(clip(rendered, SEGMENT_LIMITS.inputText), { source }).replace(/^/gm, '  ')}`;
    return rendered.includes('\n') ? `- ${port}:\n${clip(rendered, SEGMENT_LIMITS.inputText).replace(/^/gm, '  ')}` : `- ${port}: ${clip(rendered, SEGMENT_LIMITS.inputText)}`;
  });
  if (inputLines.length) parts.push(`Inputs:\n${inputLines.join('\n')}`);
  const feedback = (Array.isArray(ctx.feedback) ? ctx.feedback : []).filter(isMap);
  const feedbackLines = [];
  for (const entry of feedback) {
    let findings = Array.isArray(entry.findings) ? entry.findings : (text(entry.findings) ? [entry.findings] : []);
    // A failure without findings (a step that reported failed with a note, a
    // refused booking, a script with the end of its stderr) still says why:
    // its message is the feedback, as long as the step error keeps it, its
    // further lines indented under it.
    if (!findings.length && text(entry.error?.message)) {
      findings = [`the step failed: ${clip(text(entry.error.message), SEGMENT_LIMITS.note).replace(/\n/g, '\n  ')}`];
    } else {
      findings = findings.slice(0, SEGMENT_LIMITS.findings).map((finding) => clip(finding, 500));
    }
    if (!findings.length) continue;
    feedbackLines.push(`From ${entry.segment || 'a later step'}${entry.attempt ? ` (attempt ${entry.attempt})` : ''}:`);
    const listed = findings.map((finding) => `- ${finding}`);
    // A step that read untrusted text wrote its findings from it: they are data, as its outputs are.
    if (markedSteps.includes(entry.fromStep)) feedbackLines.push(fenceOutsideText(listed.join('\n'), { source: 'untrusted' }));
    else feedbackLines.push(...listed);
  }
  if (feedbackLines.length) parts.push(`This step runs again. Address this feedback:\n${feedbackLines.join('\n')}`);
  const ports = segmentOutputPorts(segment);
  if (ports.length) parts.push(`Output ports:\n${ports.map(portLine).join('\n')}`);
  if (segment.type === 'check') parts.push('verdict is { "ok": true or false, "findings": [text, ...] }; with ok false, list each problem as a finding.');
  return { text: parts.filter(Boolean).join('\n\n'), problems: filled.problems };
}

// A turn the person stopped (or a paired turn cancelled) is not reminded.
const TURN_ENDS_UNREMINDED = new Set(['stopped', 'cancelled']);

/**
 * Whether the end of a step's turn earns the step_result reminder: a turn
 * that ended (done) or broke off (a failed turn, a paired turn that failed),
 * never one the person stopped or cancelled, nor a usage-limit pause (the
 * turn goes on later). The once-per-attempt guard is remind's. Any other
 * status of a turn end (one added later too) reminds.
 */
export function endWantsReminder(event) {
  if (event?.kind === 'turn_end') return !TURN_ENDS_UNREMINDED.has(text(event.data?.status));
  if (event?.kind === 'turn_error') return text(event.data?.errorKind) !== 'usage_limit';
  return false;
}

/** The one reminder of an agent or check step whose turn ended without step_result. */
export function resultReminder(ctx) {
  const ports = segmentOutputPorts(ctx.segment).map((port) => text(port.name)).filter(Boolean);
  return `Your turn ended without calling step_result for step ${ctx.step.segment} (${ctx.step.id}). If you are still waiting on a sub-agent, a child session or a late reply, simply keep waiting and hand in the result when it is done. Once the work is done, call step_result with the outputs ${ports.length ? ports.join(', ') : '{} (this step has none)'}.`;
}

/**
 * The session lines a check must not run in: the newest succeeded step of
 * `executor_must_differ_from` in this run (the same fan-out item first).
 * [{ relayId, conversationId }].
 */
export function checkExclude(ctx, steps, selfRelayId = '') {
  const target = text(ctx.segment?.executor_must_differ_from);
  if (!target) return [];
  const rows = (Array.isArray(steps) ? steps : []).filter((row) => row && row.segment === target && row.state === 'succeeded' && !row.superseded && row.conversationId);
  const own = rows.filter((row) => (row.itemKey || '') === (ctx.step?.itemKey || ''));
  const pick = (own.length ? own : rows).at(-1);
  return pick ? [{ relayId: text(pick.relay) || text(selfRelayId), conversationId: pick.conversationId }] : [];
}

/** A check's verdict rule on a step_result: complete, or fail with the findings. */
export function checkResult(ctx, outputs, { note = '' } = {}) {
  const verdict = isMap(outputs) ? outputs.verdict : undefined;
  const findings = isMap(verdict) && Array.isArray(verdict.findings) ? verdict.findings : null;
  if (!isMap(verdict) || typeof verdict.ok !== 'boolean' || !findings || !findings.every((entry) => typeof entry === 'string')) {
    ctx.fail({ code: SEGMENT_STEP_ERRORS.verdict, message: 'the verdict must be { ok: true or false, findings: a list of texts }' });
    return false;
  }
  if (!verdict.ok) {
    // The findings become the feedback of the next attempt (a retry of the
    // check, or the step failure.then sends back to); a verdict that names
    // no problem still tells it the check did not pass.
    const list = findings.map(text).filter(Boolean).slice(0, SEGMENT_LIMITS.findings).map((entry) => clip(entry, 500));
    const message = list.length ? `the check found ${list.length} problem${list.length === 1 ? '' : 's'}: ${clip(list[0], 300)}` : 'the check did not pass and named no problem';
    ctx.fail({ code: SEGMENT_STEP_ERRORS.checkFailed, message, findings: list.length ? list : [message] });
    return false;
  }
  return ctx.complete(outputs, { note });
}

/**
 * The agent and check handlers over the executors.
 *
 * @param {object} deps
 * @param {Function} deps.executors          () => { start, onEvent, ownTurnEnd } (pipeline-executors.mjs)
 * @param {Function} [deps.steps]            (ctx) => the run's steps (readRun's list); not a list: the step fails (run_unreadable)
 * @param {Function} [deps.localPathFor]     async (ref, { run, step, relay }) => local path, or the ref as it goes on
 * @param {Function} [deps.attachableImages] async (inputs, ctx) => images to attach ({ path, mime, bytes } or paths)
 * @param {Function} [deps.selfRelayId]      () => this relay's id
 * @param {Function} [deps.runRelay]         () => the run's own relay name ({{ run.relay }}), read at step start
 */
export function createAgentHandlers({ executors, steps = () => [], localPathFor = null, attachableImages = null, selfRelayId = () => '', runRelay = () => '' } = {}) {
  async function start(ctx) {
    let inputs;
    try {
      inputs = await localInputs(ctx, localPathFor);
    } catch (error) {
      ctx.fail({ code: error?.code || 'input_file', message: clip(error?.message || error, 2000) });
      return false;
    }
    // Without the run's steps the untrusted marks of what it reads are unknown: it does not start.
    const rows = steps(ctx);
    if (!Array.isArray(rows)) {
      ctx.fail({ code: SEGMENT_STEP_ERRORS.runUnreadable, message: 'the run could not be read, so it is not known which of its values are untrusted; the step was not started' });
      return false;
    }
    const prompt = buildStepPrompt(ctx, { inputs, upstream: upstreamOutputs(rows, ctx.step), marked: upstreamMarkedRefs(rows, ctx.step), markedSteps: untrustedStepIds(rows), relay: runRelay() });
    if (prompt.problems.length) {
      ctx.fail({ code: SEGMENT_STEP_ERRORS.placeholder, message: clip(prompt.problems.map((problem) => problem.message).join('; '), 2000) });
      return false;
    }
    let images = [];
    try {
      if (typeof attachableImages === 'function') images = await attachableImages(inputs, ctx);
    } catch (error) {
      // A refused image fails the step with its own code; it is never dropped.
      ctx.fail({ code: error?.code || 'input_file', message: clip(error?.message || error, 2000) });
      return false;
    }
    const exclude = ctx.segment?.type === 'check' ? checkExclude(ctx, rows, selfRelayId()) : [];
    return executors().start(ctx, { text: prompt.text, images: Array.isArray(images) ? images : [], exclude });
  }
  function onEvent(ctx, event) {
    if (executors().onEvent?.(ctx, event)) return;
    if (event?.kind === 'timeout') {
      ctx.fail({ code: SEGMENT_STEP_ERRORS.timeout, message: 'the step ran past its timeout' });
      return;
    }
    // A turn without step_result: a refusal fails the step, a stopped or
    // cancelled turn's too; else one reminder per attempt, never for a
    // turn the person stopped.
    const reminds = endWantsReminder(event);
    if ((reminds || event?.kind === 'turn_end') && executors().ownTurnEnd?.(ctx, event) && ctx.turnEndedWithoutResult() === 'no_call' && reminds) {
      return executors().remind?.(ctx, resultReminder(ctx));
    }
  }
  // The step's session keeps running across a restart; its events reach the step again.
  const restore = () => {};
  // A run cancelled or stopped, or cancel_step: the engine stops the step's turn (relay_tool stop) before it goes on.
  const stopTurn = (ctx) => executors().stopTurn?.(ctx) ?? null;
  const agent = Object.freeze({ start, onEvent, restore, stopTurn, cancel() {} });
  const check = Object.freeze({ start, onEvent, restore, stopTurn, cancel() {}, onResult: checkResult });
  return { agent, check };
}

/**
 * Registers owner_gate, branch and http on the engine (agent and check when
 * `executors` is given; image with them and `image`, createImageHandler's deps), and audio with `audio`
 * (createAudioHandler's deps). `runRelay`: () => the run's own relay name
 * ({{ run.relay }}). Answers the registered types.
 */
export function registerSegmentHandlers(engine, { secrets = () => null, relayName = () => '', runRelay = () => '', executors = null, localPathFor = null, attachableImages = null, selfRelayId = () => '', requestDeps, image = null, audio = null, relayStates = null } = {}) {
  // Null when the run cannot be read: an agent or check step then fails rather than start unfenced.
  const runSteps = (ctx) => {
    try {
      const steps = engine.readRun(ctx.run.id)?.steps;
      return Array.isArray(steps) ? steps : null;
    } catch {
      return null;
    }
  };
  const http = createHttpHandler({ secrets, relayName, runRelay, upstream: (ctx) => upstreamOutputs(runSteps(ctx), ctx.step), requestDeps });
  const gate = createOwnerGateHandler({ runRelay, upstream: (ctx) => upstreamOutputs(runSteps(ctx), ctx.step) });
  engine.registerHandler('owner_gate', gate);
  engine.registerHandler('maintainer_gate', gate);
  engine.registerHandler('branch', relayStates ? createBranchHandler({ relayStates }) : branchHandler);
  engine.registerHandler('http', http);
  const types = ['owner_gate', 'maintainer_gate', 'branch', 'http'];
  if (audio) {
    engine.registerHandler('audio', createAudioHandler({ runRelay, ...audio, steps: runSteps }));
    types.push('audio');
  }
  if (typeof executors === 'function') {
    const { agent, check } = createAgentHandlers({ executors, steps: runSteps, localPathFor, attachableImages, selfRelayId, runRelay });
    engine.registerHandler('agent', agent);
    engine.registerHandler('check', check);
    if (image) engine.registerHandler('image', createImageHandler({ runRelay, ...image, executors, attachableImages, steps: runSteps }));
    types.push('agent', 'check', ...(image ? ['image'] : []));
  }
  return types;
}
