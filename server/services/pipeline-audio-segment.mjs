// The audio segment: a step that speaks its text through OpenAI's Realtime
// API (a WebSocket to <base>/realtime, the relay's OpenAI key, the one the
// image turns use). One voice per step: a dialogue is a fanout of audio
// steps and a script that joins the clips.
//
// OpenAI's speech endpoint (/v1/audio/speech) and all its models shut down
// on 2027-01-06; their named successor, gpt-realtime-2.1-mini, runs on the
// Realtime API only. Realtime is a conversation model: the session tells it
// to read the text aloud word for word, and OpenAI warns that the speech may
// still not match the text exactly. Its `response.done` reports the usage,
// so a clip is booked at its real cost.
//
// The step, as the image segment's:
//   1. fills its prompt, the words to speak, and its instructions (the tone);
//   2. stops at the relay's daily audio cap before anything else (the audio
//      spend's own words, no limit card: the step fails, its failure policy
//      applies);
//   3. checks and holds its clip and estimate against the run's pinned
//      `audio_per_run` (pipeline-image-hold.mjs with AUDIO_HOLD_KIND: a card
//      past it);
//   4. reserves its estimate under the cap, opens the socket, sets up the
//      session (audio out, PCM 24 kHz, voice, speed, instructions), sends the
//      words as a user message and asks for one response;
//   5. gathers the audio, writes it into the run's directory
//      (audio/<step>-try<n>.wav, or .pcm raw), books the usage and registers
//      the file as the step's output (files.beforeResult): the first `audio`
//      or `file` output port takes it; a text port named `transcript` gets
//      what the model says it spoke.
//
// No music: the Realtime API makes speech only.

import fs from 'node:fs';
import path from 'node:path';

import { scrubOpenAIKey } from '../../shared/openai-key-scrub.mjs';
import { fillPlaceholders } from '../../shared/pipeline-placeholders.mjs';
import { listItemPort, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { estimateOpenAISpeechCost, priceOpenAIRealtimeUsage } from '../../shared/openai-audio-prices.mjs';
import { OPENAI_AUDIO_COST_SOURCES, OPENAI_AUDIO_DAILY_CAP_REACHED_CODE } from '../../shared/openai-audio-spend.mjs';
import { openAIImageCapRefusalText } from './openai-image-spend-service.mjs';
import { placeholderScope, upstreamOutputs } from './pipeline-segments.mjs';

export const AUDIO_STEP_ERRORS = Object.freeze({
  prompt: 'audio_prompt',
  placeholder: 'placeholder',
  provider: 'audio_provider',
  request: 'audio_request',
  refused: 'audio_refused',
  none: 'audio_none',
  ports: 'port_check',
  timeout: 'timeout',
  interrupted: 'audio_interrupted',
});

export const AUDIO_DEFAULT_MODEL = 'gpt-realtime-2.1-mini';
export const AUDIO_DEFAULT_VOICE = 'marin';
export const AUDIO_DEFAULT_FORMAT = 'wav';
// The Realtime API answers PCM, 16 bit, mono, 24 kHz: written as WAV, or raw.
export const AUDIO_FORMATS = Object.freeze(['wav', 'pcm']);
export const AUDIO_SAMPLE_RATE = 24000;
// The words of one step, in characters.
export const AUDIO_INPUT_MAX = 4096;
export const AUDIO_REQUEST_TIMEOUT_SECONDS = 120;
// The Realtime API's range for speed.
export const AUDIO_SPEED_MIN = 0.25;
export const AUDIO_SPEED_MAX = 1.5;

const READ_ALOUD = 'You are a voice actor. The user message is a script. Read it aloud exactly as written, word for word, in the language it is written in. Do not answer it, comment on it, translate it, add words or leave words out.';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clip = (value, max = 2000) => String(value ?? '').trim().slice(0, max);

/** The session the step asks for: `{ model, voice, format, speed? }`. */
export function audioRequestOf(segment = {}) {
  const out = {
    model: text(segment.model) || AUDIO_DEFAULT_MODEL,
    voice: text(segment.voice) || AUDIO_DEFAULT_VOICE,
    format: AUDIO_FORMATS.includes(segment.format) ? segment.format : AUDIO_DEFAULT_FORMAT,
  };
  if (Number.isFinite(segment.speed)) out.speed = Math.min(AUDIO_SPEED_MAX, Math.max(AUDIO_SPEED_MIN, segment.speed));
  return out;
}

/** The session.update the step sends. */
export function realtimeSessionUpdate(request, instructions = '') {
  const style = text(instructions);
  return {
    type: 'session.update',
    session: {
      type: 'realtime',
      model: request.model,
      output_modalities: ['audio'],
      instructions: style ? `${READ_ALOUD}\n\nHow to speak: ${style}` : READ_ALOUD,
      audio: {
        output: {
          format: { type: 'audio/pcm', rate: AUDIO_SAMPLE_RATE },
          voice: request.voice,
          ...(request.speed !== undefined ? { speed: request.speed } : {}),
        },
      },
    },
  };
}

/** The WebSocket address of the Realtime API under an OpenAI base URL. */
export function realtimeUrl(baseUrl, model) {
  const base = text(baseUrl).replace(/\/+$/, '').replace(/^http(s?):\/\//i, (_m, s) => `ws${s}://`);
  return `${base}/realtime?model=${encodeURIComponent(model)}`;
}

/** PCM, 16 bit, mono, at `rate`, with a WAV header. */
export function wavOf(pcm, rate = AUDIO_SAMPLE_RATE) {
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

/** The length of 16-bit mono PCM chunks at AUDIO_SAMPLE_RATE, in seconds (to the ms). */
export function clipSeconds(chunks = []) {
  const bytes = chunks.reduce((sum, chunk) => sum + (chunk?.length || 0), 0);
  return Math.round((bytes / 2 / AUDIO_SAMPLE_RATE) * 1000) / 1000;
}

/** Where a port takes the clip: the first `audio` port, else the first `file` port (single, or a list of them). */
export function audioOutputPort(ports) {
  const of = (type) => ports.find((port) => port?.type === type || (port?.type === 'list' && listItemPort(port)?.type === type));
  return of('audio') || of('file') || null;
}

/**
 * The audio handler.
 *
 * @param {object} deps
 * @param {object}   deps.audioHold        createPipelineImageHold({ what: AUDIO_HOLD_KIND, … }): { reserve, release, onAnswer }
 * @param {object}   deps.audioSpend       the relay's audio spend: sendRefusal, reserveTry, releaseTry, settleTry
 * @param {Function} deps.openAISettings   () => { configured, apiKey, baseUrl }
 * @param {Function} deps.runDir           (runId) => the run's directory
 * @param {object}   [deps.files]          the pipeline files: beforeResult({ runId, stepId, cwd, ports, outputs })
 * @param {Function} [deps.steps]          (ctx) => the run's steps
 * @param {Function} [deps.WebSocket]      the WebSocket class (Node's own; tests give a fake): new (url, { headers })
 * @param {number}   [deps.timeoutMs]      how long one response may take
 * @param {Function} [deps.now]            () => ms
 */
/**
 * `message` with the API key cut out: the whole key, masked forms OpenAI
 * quotes (sk-proj-****abcd) and any longer piece of it (shared/openai-key-scrub.mjs).
 */
export const scrubKey = scrubOpenAIKey;

/** A Realtime `error` that refuses the key itself (wrong, revoked, no access). */
export function isKeyRefusal(error) {
  const code = String(error?.code || '');
  const type = String(error?.type || '');
  return /invalid_api_key|unauthorized|authentication|permission/i.test(`${code} ${type}`)
    || /incorrect api key|invalid api key/i.test(String(error?.message || ''));
}

export function createAudioHandler({
  audioHold,
  audioSpend = null,
  openAISettings,
  runDir,
  files = null,
  steps = () => [],
  runRelay = () => '',
  WebSocket: Socket = globalThis.WebSocket,
  timeoutMs = AUDIO_REQUEST_TIMEOUT_SECONDS * 1000,
  now = () => Date.now(),
  logger = console,
} = {}) {
  if (!audioHold) throw new Error('createAudioHandler requires audioHold');
  if (typeof openAISettings !== 'function') throw new Error('createAudioHandler requires openAISettings');
  if (typeof runDir !== 'function') throw new Error('createAudioHandler requires runDir');
  const warn = (message) => logger?.warn?.(`[pipelines] audio step: ${message}`);
  // Per step in flight: its hold, its spend reservation, its socket and what it was sent.
  const flights = new Map();

  function land(ctx) {
    const flight = flights.get(ctx.step.id);
    flights.delete(ctx.step.id);
    if (!flight) return null;
    clearTimeout(flight.timer);
    try { flight.socket?.close?.(); } catch {}
    try { audioHold.release(flight.hold); } catch (error) { warn(`a hold was not released: ${error?.message || error}`); }
    try { ctx.setState({ __audioRequest: null }); } catch {}
    return flight;
  }

  function promptOf(ctx) {
    const scope = placeholderScope(ctx, { upstream: upstreamOutputs(steps(ctx) || [], ctx.step), relay: runRelay() });
    const filled = fillPlaceholders({ prompt: String(ctx.segment?.prompt || ''), instructions: String(ctx.segment?.instructions || '') }, scope);
    return { prompt: text(filled.value.prompt), instructions: text(filled.value.instructions), problems: filled.problems };
  }

  const charge = (priced, source) => ({
    basis: source === OPENAI_AUDIO_COST_SOURCES.table ? 'usage' : 'estimate',
    inputTokens: priced.inputTokens ?? null,
    outputTokens: priced.outputTokens ?? null,
    costUsd: priced.costUsd,
    costSource: source,
    costUnknown: priced.costUnknown === true,
  });

  // The run's counters: `audio: { clips, seconds, usd }` over its tries.
  function countRun(flight, amounts) {
    try {
      flight.count?.('audio', amounts);
    } catch (error) {
      warn(`the run's audio counters were not updated: ${error?.message || error}`);
    }
  }

  // A try ends: its usage priced when the response reported one; else its
  // estimate when anything went out (it may have been billed); else nothing.
  // `unbilled`: OpenAI refused before any response began, so nothing was spent.
  function book(flight, usage = null, { unbilled = false } = {}) {
    const priced = usage ? priceOpenAIRealtimeUsage({ model: flight.model, usage }) : null;
    if (!priced && (!flight.sent || unbilled)) {
      audioSpend?.releaseTry?.(flight.reservation);
      return;
    }
    const seconds = clipSeconds(flight.chunks);
    const chargeUsd = Number((priced || flight.estimate)?.costUsd) || 0;
    if (!audioSpend?.settleTry) {
      countRun(flight, { clips: 1, seconds, usd: chargeUsd });
      return;
    }
    try {
      audioSpend.settleTry(flight.reservation, {
        conversationId: '',
        turnId: `pipeline:${flight.runId}:${flight.stepId}`,
        runId: `audio:${flight.stepId}:try${flight.tryNumber}`,
        model: flight.model,
        charge: priced ? charge(priced, OPENAI_AUDIO_COST_SOURCES.table) : charge(flight.estimate, OPENAI_AUDIO_COST_SOURCES.estimate),
        // One clip; its row's count column holds it (old rows: images 1, read the same).
        pipeline: { runId: flight.runId, stepId: flight.stepId, clips: 1, seconds },
      });
    } catch (error) {
      warn(`the audio try was not booked: ${error?.message || error}`);
    }
    countRun(flight, { clips: 1, seconds, usd: chargeUsd });
  }

  async function start(ctx) {
    const filled = promptOf(ctx);
    if (filled.problems.length) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.placeholder, message: clip(filled.problems.map((problem) => problem.message).join('; ')) });
      return false;
    }
    if (!filled.prompt) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.prompt, message: 'the audio segment has no prompt (the words to speak)' });
      return false;
    }
    if (filled.prompt.length > AUDIO_INPUT_MAX) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.prompt, message: `the words to speak are ${filled.prompt.length} characters, above the ${AUDIO_INPUT_MAX} one step takes; split them with a fanout` });
      return false;
    }
    const ports = segmentOutputPorts(ctx.segment);
    const port = audioOutputPort(ports);
    if (!port) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.ports, message: 'the audio segment has no audio or file output port' });
      return false;
    }
    const settings = openAISettings() || {};
    const baseUrl = text(settings.baseUrl);
    if (settings.configured !== true || !text(settings.apiKey) || !baseUrl) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.provider, message: 'OpenAI is not set up on this relay (Settings → Providers → OpenAI API): the audio segment uses its API key' });
      return false;
    }
    if (typeof Socket !== 'function') {
      ctx.fail({ code: AUDIO_STEP_ERRORS.provider, message: 'this relay\'s Node has no WebSocket client (Node 22 or later has one)' });
      return false;
    }
    // The relay's cap first: past it, nothing is held and no card is raised.
    const capped = audioSpend?.sendRefusal?.({ nowMs: now() });
    if (capped) {
      ctx.fail({ code: capped.code, message: clip(capped.error) });
      return false;
    }
    const request = audioRequestOf(ctx.segment);
    const estimate = estimateOpenAISpeechCost({ model: request.model, characters: filled.prompt.length + filled.instructions.length, speed: request.speed ?? 1 });
    const held = audioHold.reserve(ctx, { images: 1, estimateUsd: estimate.costUsd });
    if (held?.failed) {
      ctx.fail(held.failed);
      return false;
    }
    if (!held?.ok) return true; // held with its card
    let reservation = null;
    if (audioSpend?.reserveTry) {
      const tried = audioSpend.reserveTry({ estimateUsd: estimate.costUsd, startedAtMs: now() });
      if (!tried?.ok) {
        try { audioHold.release(held.reservation); } catch {}
        ctx.fail({ code: OPENAI_AUDIO_DAILY_CAP_REACHED_CODE, message: openAIImageCapRefusalText({ tryNumber: 1, refusal: tried || {}, label: 'audio', unit: 'step' }) });
        return false;
      }
      reservation = tried.reservation;
    }
    const tryNumber = Number.isInteger(ctx.step?.attempt) && ctx.step.attempt > 0 ? ctx.step.attempt : 1;
    const flight = {
      hold: held.reservation, reservation, runId: ctx.run.id, stepId: ctx.step.id, model: request.model, estimate, tryNumber,
      sent: false, responded: false, chunks: [], transcript: '', socket: null, timer: null, apiKey: text(settings.apiKey),
      count: typeof ctx.count === 'function' ? ctx.count : null,
      opened: false, noted: false, noteCall: typeof settings.noteCall === 'function' ? settings.noteCall : null,
    };
    flights.set(ctx.step.id, flight);
    ctx.setState({ __audioRequest: { model: request.model, at: new Date(now()).toISOString() } });
    converse(ctx, { flight, request, filled, port, ports, url: realtimeUrl(baseUrl, request.model), apiKey: text(settings.apiKey) });
    return true;
  }

  // What the settings show of the key, once per try: the key was taken
  // (the socket opened, and OpenAI did not refuse it), or the call failed.
  function noteCall(flight, ok, error = '') {
    if (flight.noted || !flight.noteCall) return;
    flight.noted = true;
    try {
      flight.noteCall(ok ? { ok: true, source: 'audio' } : { ok: false, source: 'audio', error: scrubKey(error, flight.apiKey) });
    } catch {}
  }

  // The step fails: the try booked as far as it went.
  function failFlight(ctx, flight, error, usage = null, { unbilled = false } = {}) {
    if (flights.get(ctx.step.id) !== flight) return;
    // Never opened: the endpoint or the key did not take the call.
    if (!flight.opened) noteCall(flight, false, error.message);
    else noteCall(flight, true);
    land(ctx);
    book(flight, usage, { unbilled });
    ctx.fail({ ...error, message: scrubKey(error.message, flight.apiKey) });
  }

  function converse(ctx, { flight, request, filled, port, ports, url, apiKey }) {
    let socket;
    try {
      socket = new Socket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    } catch {
      // Fixed text: the constructor's own message can quote the header, key and all.
      failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.request, message: 'the Realtime connection could not be opened (check the OpenAI base URL and API key in Settings → Providers → OpenAI API)' });
      return;
    }
    flight.socket = socket;
    flight.timer = setTimeout(() => {
      failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.timeout, message: `OpenAI did not finish the speech within ${Math.round(timeoutMs / 1000)} s` });
    }, timeoutMs);
    flight.timer.unref?.();
    const send = (event) => socket.send(JSON.stringify(event));
    socket.addEventListener('open', () => {
      if (flights.get(ctx.step.id) !== flight) return;
      flight.opened = true;
      try {
        send(realtimeSessionUpdate(request, filled.instructions));
        send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: filled.prompt }] } });
        flight.sent = true;
        send({ type: 'response.create', response: { output_modalities: ['audio'] } });
      } catch (error) {
        failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.request, message: `the speech request could not be sent: ${clip(error?.message || error, 500)}` });
      }
    });
    socket.addEventListener('message', (message) => {
      if (flights.get(ctx.step.id) !== flight) return;
      let event;
      try {
        event = JSON.parse(typeof message.data === 'string' ? message.data : Buffer.from(message.data).toString('utf8'));
      } catch {
        return;
      }
      if (event?.type === 'response.created') {
        flight.responded = true;
      } else if (event?.type === 'response.output_audio.delta' && typeof event.delta === 'string') {
        flight.responded = true;
        flight.chunks.push(Buffer.from(event.delta, 'base64'));
      } else if (event?.type === 'response.output_audio_transcript.done' && typeof event.transcript === 'string') {
        flight.responded = true;
        flight.transcript = event.transcript;
      } else if (event?.type === 'error') {
        const said = clip(scrubKey(event.error?.message || event.error?.code || 'an error', flight.apiKey), 500);
        if (isKeyRefusal(event.error)) noteCall(flight, false, `OpenAI answered: ${said}`);
        // Before any response began, the error refused the request: the try is released, not booked.
        failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.refused, message: `OpenAI answered: ${said}` }, null, { unbilled: !flight.responded });
      } else if (event?.type === 'response.done') {
        const response = isMap(event.response) ? event.response : {};
        if (response.status !== 'completed') {
          const why = clip(scrubKey(response.status_details?.error?.message || response.status_details?.reason || response.status || 'no status', flight.apiKey), 500);
          failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.request, message: `the speech response ended ${why}` }, response.usage);
          return;
        }
        noteCall(flight, true);
        land(ctx);
        finish(ctx, { flight, request, port, ports, usage: response.usage || null })
          .catch((error) => ctx.fail({ code: 'handler_error', message: scrubKey(clip(error?.message || error), flight.apiKey) }));
      }
    });
    socket.addEventListener('error', (event) => {
      failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.request, message: `the Realtime connection failed${event?.message ? `: ${clip(scrubKey(event.message, flight.apiKey), 500)}` : ''}` });
    });
    socket.addEventListener('close', (event) => {
      failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.request, message: `the Realtime connection closed before the speech was done${event?.code ? ` (${event.code}${event.reason ? `: ${clip(scrubKey(event.reason, flight.apiKey), 200)}` : ''})` : ''}` });
    });
  }

  async function finish(ctx, { flight, request, port, ports, usage }) {
    book(flight, usage);
    const pcm = Buffer.concat(flight.chunks);
    if (!pcm.length) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.none, message: `the speech response held no audio${flight.transcript ? `: ${clip(flight.transcript, 300)}` : ''}` });
      return;
    }
    const dir = path.join(runDir(ctx.run.id), 'audio');
    const file = path.join(dir, `${String(ctx.step.id).replace(/[^A-Za-z0-9_-]/g, '_')}-try${flight.tryNumber}.${request.format}`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, request.format === 'wav' ? wavOf(pcm) : pcm);
    } catch (error) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.request, message: scrubKey(`the audio could not be written: ${clip(error?.message || error, 500)}`, flight.apiKey) });
      return;
    }
    const seconds = clipSeconds(flight.chunks);
    // Raw PCM has no header to measure, so the ref carries the length; a WAV's is measured again.
    const ref = { relay: 'this', path: file, seconds };
    let outputs = { [port.name]: port.type === 'list' ? [ref] : ref };
    const transcriptPort = ports.find((entry) => entry?.name === 'transcript' && entry?.type === 'text');
    if (transcriptPort) outputs.transcript = flight.transcript;
    if (files?.beforeResult) {
      const checked = await files.beforeResult({ runId: ctx.run.id, stepId: ctx.step.id, cwd: dir, ports, outputs });
      const problems = Array.isArray(checked?.problems) ? checked.problems : [];
      if (problems.length) {
        const findings = problems.map((problem) => scrubKey(clip(problem?.message || problem, 500), flight.apiKey));
        ctx.fail({ code: AUDIO_STEP_ERRORS.ports, message: clip(findings.join('; ')), findings });
        return;
      }
      outputs = isMap(checked?.outputs) ? checked.outputs : outputs;
    }
    ctx.complete(outputs, { note: `audio, ${request.model}, ${request.voice}, ${seconds} s` });
  }

  function onEvent(ctx, event) {
    const answered = audioHold.onAnswer(ctx, event);
    if (answered === 'resume') {
      start(ctx).catch((error) => ctx.fail({ code: 'handler_error', message: clip(error?.message || error) }));
      return;
    }
    if (answered) return;
    if (event?.kind === 'timeout') {
      const flight = flights.get(ctx.step.id);
      if (flight) failFlight(ctx, flight, { code: AUDIO_STEP_ERRORS.timeout, message: 'the step ran past its timeout' });
      else ctx.fail({ code: AUDIO_STEP_ERRORS.timeout, message: 'the step ran past its timeout' });
    }
  }

  // A response in flight when the relay stopped is gone, and may have been
  // billed: the step fails as an ordinary attempt (a retry speaks again).
  function restore(ctx) {
    if (ctx.state?.()?.__audioRequest) {
      ctx.fail({ code: AUDIO_STEP_ERRORS.interrupted, message: 'interrupted by a relay restart during the speech response' });
    }
  }

  function cancel(ctx) {
    const flight = ctx?.step?.id ? flights.get(ctx.step.id) : null;
    if (!flight) return;
    land(ctx);
    book(flight);
  }

  return Object.freeze({ start, onEvent, restore, cancel });
}
