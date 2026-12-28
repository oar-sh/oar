import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { BOOKING_TABLE } from '../migrations/0067-pipeline-files.mjs';
import { PIPELINE_RUNS_TABLE } from '../migrations/0062-pipeline-runs.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { createOpenAIImageSpendService } from './openai-image-spend-service.mjs';
import { createPipelineImageLimits, PIPELINE_AUDIO_LIMITS } from './pipeline-image-limits.mjs';
import { AUDIO_HOLD_KIND, createPipelineImageHold, imageHoldLabels, parseImageHoldLabel } from './pipeline-image-hold.mjs';
import { AUDIO_DEFAULT_MODEL, AUDIO_STEP_ERRORS, audioOutputPort, audioRequestOf, clipSeconds, createAudioHandler, isKeyRefusal, realtimeUrl, scrubKey } from './pipeline-audio-segment.mjs';
import {
  OPENAI_AUDIO_BOOKING_BILLING,
  OPENAI_AUDIO_COST_SOURCES,
  OPENAI_AUDIO_DAILY_CAP_REACHED_CODE,
  OPENAI_AUDIO_SPEND_SETTING_KEYS,
} from '../../shared/openai-audio-spend.mjs';
import { estimateOpenAISpeechCost, priceOpenAIRealtimeUsage } from '../../shared/openai-audio-prices.mjs';
import { SEGMENT_TYPES, SEGMENT_TYPE_PROPERTIES } from '../../shared/pipeline-properties.mjs';

const silent = { warn() {}, log() {} };
const AT = '2026-12-18T10:00:00.000Z';

// A fake Realtime socket: it records what the step sends and answers by `script`.
function fakeSocketClass(script, sockets) {
  return class FakeSocket {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.sent = [];
      this.listeners = {};
      this.closed = false;
      sockets.push(this);
      queueMicrotask(() => script.connect(this));
    }
    addEventListener(name, listener) { (this.listeners[name] ||= []).push(listener); }
    emit(name, event = {}) { for (const listener of this.listeners[name] || []) listener(event); }
    server(event) { this.emit('message', { data: JSON.stringify(event) }); }
    send(data) {
      const event = JSON.parse(data);
      this.sent.push(event);
      if (event.type === 'response.create') queueMicrotask(() => script.respond(this));
    }
    close() { if (!this.closed) { this.closed = true; this.emit('close', { code: 1000 }); } }
  };
}

const USAGE = { input_tokens: 120, output_tokens: 1050, input_token_details: { text_tokens: 120, audio_tokens: 0, cached_tokens: 0 }, output_token_details: { text_tokens: 50, audio_tokens: 1000 } };
// Two seconds of PCM at 24 kHz, 16 bit, in two chunks.
const speaks = {
  connect: (socket) => socket.emit('open'),
  respond: (socket) => {
    const half = Buffer.alloc(48000).toString('base64');
    socket.server({ type: 'response.output_audio.delta', delta: half });
    socket.server({ type: 'response.output_audio.delta', delta: half });
    socket.server({ type: 'response.output_audio_transcript.done', transcript: 'Hello, Ada.' });
    socket.server({ type: 'response.done', response: { status: 'completed', usage: USAGE } });
  },
};

// The step's timeout timer is unref'd (it must not keep the relay alive) and a
// fake socket holds nothing, so while a test waits only for that timeout the
// event loop is empty: node 22's runner then cancels the test and every later
// one ("Promise resolution is still pending but the event loop has already
// resolved"). A test that waits for the timeout holds the loop until it ends,
// and has its own timeout, so a step that never times out fails, not hangs.
function holdEventLoop(t) {
  const hold = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(hold));
}

function setup(t, { settings = {}, openAI = { configured: true, apiKey: 'sk-test-not-real', baseUrl: 'https://api.example.com/v1' }, script = speaks, timeoutMs, Socket = null, runRelay = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-segment-'));
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const clock = { ms: Date.parse(AT) };
  const store = { [OPENAI_AUDIO_SPEND_SETTING_KEYS.dailyCapUsd]: '100', ...settings };
  const tokens = createTokenUsageService({ db, now: () => clock.ms, timeZone: 'UTC', logger: silent });
  const spend = createOpenAIImageSpendService({
    billing: OPENAI_AUDIO_BOOKING_BILLING,
    settingKeys: OPENAI_AUDIO_SPEND_SETTING_KEYS,
    reachedCode: OPENAI_AUDIO_DAILY_CAP_REACHED_CODE,
    estimateSource: OPENAI_AUDIO_COST_SOURCES.estimate,
    label: 'audio',
    bookingModel: (model) => model,
    tokenUsageService: tokens, readSetting: (key) => store[key] ?? '', db, now: () => clock.ms, timeZone: 'UTC', logger: silent,
  });
  const limits = createPipelineImageLimits({ db, imageSpend: spend, billing: OPENAI_AUDIO_BOOKING_BILLING, names: PIPELINE_AUDIO_LIMITS, now: () => clock.ms, logger: silent });
  const hold = createPipelineImageHold({ imageLimits: limits, stopRun: () => {}, db, what: AUDIO_HOLD_KIND, cap: { code: OPENAI_AUDIO_DAILY_CAP_REACHED_CODE, label: 'audio' }, logger: silent });
  const sockets = [];
  const handler = createAudioHandler({
    audioHold: hold, audioSpend: spend, openAISettings: () => openAI, runDir: (runId) => path.join(dir, runId),
    WebSocket: Socket || fakeSocketClass(script, sockets), ...(timeoutMs ? { timeoutMs } : {}), ...(runRelay ? { runRelay } : {}), now: () => clock.ms, logger: silent,
  });
  let runs = 0;
  const addRun = (id) => {
    runs += 1;
    db.prepare(`INSERT INTO ${PIPELINE_RUNS_TABLE} (id, pipeline_id, seq, rev, created_at, updated_at) VALUES (?, 'pl-1', ?, 1, ?, ?)`).run(id, runs, AT, AT);
  };
  const bookings = () => h_bookings(db);
  return { db, dir, store, spend, handler, sockets, addRun, bookings };
}

function h_bookings(db) {
  return db.prepare(`SELECT billing, model, cost_usd AS usd, cost_source AS source, pipeline_run_id AS run, images FROM ${BOOKING_TABLE}`).all().map((row) => ({ ...row }));
}

let steps = 0;
function ctxOf({ runId = 'run-1', segment = {}, limits = {} } = {}) {
  steps += 1;
  let state = {};
  let settle;
  const ended = new Promise((resolve) => { settle = resolve; });
  const ctx = {
    pipeline: { id: 'pl-1', key: 'story' },
    run: { id: runId, seq: 1, inputs: { name: 'Ada' } },
    model: { limits },
    step: { id: `step-${steps}`, segment: 'narrate', attempt: 1 },
    segment: { type: 'audio', prompt: 'Hello, {{inputs.name}}.', outputs: [{ name: 'clip', type: 'audio' }], ...segment },
    inputs: { name: 'Ada' },
    feedback: [],
    held: null,
    state: () => state,
    setState: (patch) => { state = { ...state, ...patch }; },
    fail: (error) => settle({ failed: error }),
    complete: (outputs, options) => settle({ outputs, options }),
    hold: (card) => { ctx.held = card; settle({ held: card }); },
    resume: () => {},
    counts: [],
    count: (key, amounts) => { ctx.counts.push([key, amounts]); return true; },
  };
  ctx.ended = ended;
  return ctx;
}

test('the audio segment is a segment type with its properties, and audio_per_run a limit', () => {
  assert.ok(SEGMENT_TYPES.includes('audio'));
  assert.deepEqual(Object.keys(SEGMENT_TYPE_PROPERTIES.audio.properties).sort(), ['format', 'instructions', 'model', 'speed', 'timeout_minutes', 'voice']);
  assert.equal(SEGMENT_TYPE_PROPERTIES.audio.properties.model.default, AUDIO_DEFAULT_MODEL);
  assert.equal(AUDIO_DEFAULT_MODEL, 'gpt-realtime-2.1-mini');
  assert.deepEqual(audioRequestOf({}), { model: 'gpt-realtime-2.1-mini', voice: 'marin', format: 'wav' });
  assert.deepEqual(audioRequestOf({ voice: 'cedar', format: 'pcm', speed: 3 }), { model: 'gpt-realtime-2.1-mini', voice: 'cedar', format: 'pcm', speed: 1.5 });
  assert.equal(realtimeUrl('https://api.example.com/v1/', 'gpt-realtime-2.1-mini'), 'wss://api.example.com/v1/realtime?model=gpt-realtime-2.1-mini');
  assert.equal(realtimeUrl('http://127.0.0.1:8080/v1', 'm'), 'ws://127.0.0.1:8080/v1/realtime?model=m');
  assert.equal(audioOutputPort([{ name: 'note', type: 'text' }, { name: 'f', type: 'file' }, { name: 'a', type: 'audio' }]).name, 'a');
  assert.equal(audioOutputPort([{ name: 'note', type: 'text' }]), null);
});

test('a step speaks its filled prompt over the Realtime socket, writes a WAV into the run and books the reported usage', async (t) => {
  const h = setup(t);
  h.addRun('run-1');
  const ctx = ctxOf({ segment: { voice: 'coral', speed: 1.2, instructions: 'Warm and slow, for {{inputs.name}}.', outputs: [{ name: 'clip', type: 'audio' }, { name: 'transcript', type: 'text' }] } });
  assert.equal(await h.handler.start(ctx), true);
  const end = await ctx.ended;
  assert.equal(end.failed, undefined, JSON.stringify(end.failed));
  const [socket] = h.sockets;
  assert.equal(socket.url, 'wss://api.example.com/v1/realtime?model=gpt-realtime-2.1-mini');
  assert.deepEqual(socket.options, { headers: { Authorization: 'Bearer sk-test-not-real' } });
  assert.deepEqual(socket.sent.map((event) => event.type), ['session.update', 'conversation.item.create', 'response.create']);
  const session = socket.sent[0].session;
  assert.deepEqual(session.audio.output, { format: { type: 'audio/pcm', rate: 24000 }, voice: 'coral', speed: 1.2 });
  assert.deepEqual(session.output_modalities, ['audio']);
  assert.match(session.instructions, /word for word/);
  assert.match(session.instructions, /How to speak: Warm and slow, for Ada\./);
  assert.deepEqual(socket.sent[1].item, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hello, Ada.' }] });
  assert.equal(socket.closed, true, 'the socket is closed once the response is done');
  const clip = end.outputs.clip;
  assert.equal(path.extname(clip.path), '.wav');
  assert.ok(clip.path.startsWith(path.join(h.dir, 'run-1', 'audio')));
  const bytes = fs.readFileSync(clip.path);
  assert.equal(bytes.length, 44 + 96000);
  assert.equal(end.outputs.transcript, 'Hello, Ada.');
  assert.match(end.options.note, /2 s/);
  const priced = priceOpenAIRealtimeUsage({ model: 'gpt-realtime-2.1-mini', usage: USAGE });
  assert.equal(priced.costUsd, Math.round(((120 * 0.6 + 50 * 2.4 + 1000 * 20) / 1e6) * 1e6) / 1e6);
  assert.deepEqual(h.bookings(), [{ billing: 'audio', model: 'gpt-realtime-2.1-mini', usd: priced.costUsd, source: OPENAI_AUDIO_COST_SOURCES.table, run: 'run-1', images: 1 }]);
  assert.equal(h.spend.buildState().spentUsd, priced.costUsd);
});

test('format pcm writes the raw samples', async (t) => {
  const h = setup(t);
  h.addRun('run-1');
  const ctx = ctxOf({ segment: { format: 'pcm' } });
  await h.handler.start(ctx);
  const end = await ctx.ended;
  assert.equal(path.extname(end.outputs.clip.path), '.pcm');
  assert.equal(fs.readFileSync(end.outputs.clip.path).length, 96000);
  assert.equal(end.outputs.clip.seconds, 2, 'raw PCM has no header, so the ref carries its length');
});

test('past audio_per_run the step holds with a card and opens no socket; its labels read back', async (t) => {
  const h = setup(t);
  h.addRun('run-1');
  const first = ctxOf({ limits: { audio_per_run: 1 } });
  await h.handler.start(first);
  assert.ok((await first.ended).outputs);
  const second = ctxOf({ limits: { audio_per_run: 1 } });
  assert.equal(await h.handler.start(second), true);
  const end = await second.ended;
  assert.ok(end.held, JSON.stringify(end));
  assert.match(end.held.question, /audio clips per run/);
  assert.deepEqual(end.held.options, ['Allow 1 more audio clip for this run', 'Raise the pipeline limit to 2 audio clips', 'Stop run']);
  assert.equal(h.sockets.length, 1, 'the held step opened nothing');
  assert.deepEqual(parseImageHoldLabel('Allow 1 more audio clip for this run', AUDIO_HOLD_KIND), { kind: 'allow', limit: 'audio_per_run', amount: 1 });
  assert.deepEqual(parseImageHoldLabel('Raise the pipeline limit to 2 audio clips', AUDIO_HOLD_KIND), { kind: 'raise', limit: 'audio_per_run', amount: 2 });
  // An image card's label is not an audio one, and the other way round.
  assert.equal(parseImageHoldLabel('Allow 1 more image for this run', AUDIO_HOLD_KIND), null);
  assert.equal(parseImageHoldLabel('Allow 1 more audio clip for this run'), null);
  assert.deepEqual(imageHoldLabels({ limit: 'audio_per_run', used: 3, asking: 1, max: 3 }, AUDIO_HOLD_KIND).allow, 'Allow 1 more audio clip for this run');
});

test('at the daily audio cap a step fails with the cap\'s words and opens nothing; allowed for today it goes on', async (t) => {
  const h = setup(t, { settings: { [OPENAI_AUDIO_SPEND_SETTING_KEYS.dailyCapUsd]: '0.01' } });
  h.addRun('run-1');
  const first = ctxOf();
  await h.handler.start(first);
  assert.ok((await first.ended).outputs, 'the first clip fits under the cap');
  const second = ctxOf();
  assert.equal(await h.handler.start(second), false);
  const end = await second.ended;
  assert.equal(end.failed.code, OPENAI_AUDIO_DAILY_CAP_REACHED_CODE);
  assert.match(end.failed.message, /OpenAI audio spend/);
  assert.equal(h.sockets.length, 1);
  h.store[OPENAI_AUDIO_SPEND_SETTING_KEYS.overrideDay] = '2026-12-18';
  const third = ctxOf();
  await h.handler.start(third);
  assert.ok((await third.ended).outputs);
});

test('an error event fails the step; a refused handshake or request books nothing, a cut answer books the estimate', async (t) => {
  const refused = setup(t, { script: { connect: (socket) => { socket.emit('error', { message: 'Unexpected server response: 401' }); socket.close(); }, respond() {} } });
  refused.addRun('run-1');
  const a = ctxOf();
  await refused.handler.start(a);
  assert.equal((await a.ended).failed.code, AUDIO_STEP_ERRORS.request);
  assert.deepEqual(refused.bookings(), []);
  assert.equal(refused.spend.buildState().reservedUsd, 0, 'the reservation is dropped');

  const erred = setup(t, { script: { connect: (socket) => socket.emit('open'), respond: (socket) => socket.server({ type: 'error', error: { type: 'invalid_request_error', message: 'voice not found' } }) } });
  erred.addRun('run-1');
  const b = ctxOf();
  await erred.handler.start(b);
  assert.deepEqual((await b.ended).failed, { code: AUDIO_STEP_ERRORS.refused, message: 'OpenAI answered: voice not found' });
  assert.deepEqual(erred.bookings(), [], 'refused before any response began: released, not booked');
  assert.equal(erred.spend.buildState().reservedUsd, 0);

  const late = setup(t, { script: { connect: (socket) => socket.emit('open'), respond: (socket) => { socket.server({ type: 'response.created', response: {} }); socket.server({ type: 'error', error: { message: 'server error' } }); } } });
  late.addRun('run-1');
  const l = ctxOf();
  await late.handler.start(l);
  assert.equal((await l.ended).failed.code, AUDIO_STEP_ERRORS.refused);
  assert.equal(late.bookings()[0].source, OPENAI_AUDIO_COST_SOURCES.estimate, 'a response had begun: it may have been billed');

  const cut = setup(t, { script: { connect: (socket) => socket.emit('open'), respond: (socket) => socket.close() } });
  cut.addRun('run-1');
  const c = ctxOf();
  await cut.handler.start(c);
  assert.equal((await c.ended).failed.code, AUDIO_STEP_ERRORS.request);
  assert.equal(cut.bookings().length, 1);

  const silent = setup(t, { script: { connect: (socket) => socket.emit('open'), respond: (socket) => socket.server({ type: 'response.done', response: { status: 'completed', usage: USAGE } }) } });
  silent.addRun('run-1');
  const d = ctxOf();
  await silent.handler.start(d);
  assert.equal((await d.ended).failed.code, AUDIO_STEP_ERRORS.none);
  assert.equal(silent.bookings()[0].source, OPENAI_AUDIO_COST_SOURCES.table, 'the usage is booked even without audio');
});

test('the API key never reaches a step error: the constructor\'s text is not echoed, other texts are scrubbed', async (t) => {
  const key = 'sk-test-not\nreal-key-123';
  const openAI = { configured: true, apiKey: key, baseUrl: 'https://api.example.com/v1' };
  class Throws { constructor(url, options) { throw new SyntaxError(`invalid header value: ${options.headers.Authorization}`); } }
  const thrown = setup(t, { openAI, Socket: Throws });
  thrown.addRun('run-1');
  const a = ctxOf();
  await thrown.handler.start(a);
  const failedA = (await a.ended).failed;
  assert.equal(failedA.code, AUDIO_STEP_ERRORS.request);
  assert.doesNotMatch(failedA.message, /sk-test|real-key|Bearer/);
  assert.deepEqual(thrown.bookings(), []);

  const echoed = setup(t, { openAI, script: { connect: (socket) => socket.emit('open'), respond: (socket) => socket.server({ type: 'error', error: { message: `Incorrect API key provided: ${key}` } }) } });
  echoed.addRun('run-1');
  const b = ctxOf();
  await echoed.handler.start(b);
  const failedB = (await b.ended).failed;
  assert.match(failedB.message, /Incorrect API key provided: \[key\]/);
  assert.doesNotMatch(failedB.message, /sk-test|real-key/);

  assert.equal(scrubKey('a sk-test-not and real-key-123 b', key), 'a [key] and [key] b');
  assert.equal(scrubKey('nothing here', ''), 'nothing here');
});

test('a response that never ends times out and closes its socket', { timeout: 5_000 }, async (t) => {
  const h = setup(t, { timeoutMs: 30, script: { connect: (socket) => socket.emit('open'), respond() {} } });
  h.addRun('run-1');
  const ctx = ctxOf();
  holdEventLoop(t);
  await h.handler.start(ctx);
  assert.equal((await ctx.ended).failed.code, AUDIO_STEP_ERRORS.timeout);
  assert.equal(h.sockets[0].closed, true);
});

test('{{ run.relay }} in the prompt and the instructions is the run\'s own relay name', async (t) => {
  const h = setup(t, { runRelay: () => 'relay-a' });
  h.addRun('run-1');
  const ctx = ctxOf({ segment: { prompt: 'Hello from {{ run.relay }}.', instructions: 'Say it as {{ run.relay }} would.' } });
  assert.equal(await h.handler.start(ctx), true);
  const end = await ctx.ended;
  assert.equal(end.failed, undefined, JSON.stringify(end.failed));
  const [socket] = h.sockets;
  assert.deepEqual(socket.sent[1].item.content, [{ type: 'input_text', text: 'Hello from relay-a.' }]);
  assert.match(socket.sent[0].session.instructions, /How to speak: Say it as relay-a would\./);
});

test('no OpenAI key, no prompt, no audio port, or words past the limit: the step fails before any socket', async (t) => {
  const h = setup(t, { openAI: { configured: false } });
  h.addRun('run-1');
  const cases = [
    [ctxOf(), AUDIO_STEP_ERRORS.provider],
    [ctxOf({ segment: { prompt: '  ' } }), AUDIO_STEP_ERRORS.prompt],
    [ctxOf({ segment: { outputs: [{ name: 'note', type: 'text' }] } }), AUDIO_STEP_ERRORS.ports],
    [ctxOf({ segment: { prompt: 'x'.repeat(4097) } }), AUDIO_STEP_ERRORS.prompt],
  ];
  for (const [ctx, code] of cases) {
    assert.equal(await h.handler.start(ctx), false);
    assert.equal((await ctx.ended).failed.code, code);
  }
  assert.equal(h.sockets.length, 0);
});

test('Realtime prices: usage split into text and audio; an estimate before; a dearer stand-in for an unknown model', () => {
  const usage = { input_tokens: 1000, output_tokens: 2000, input_token_details: { text_tokens: 1000 }, output_token_details: { text_tokens: 0, audio_tokens: 2000 } };
  assert.deepEqual(priceOpenAIRealtimeUsage({ model: 'gpt-realtime-2.1-mini', usage }), { costUsd: 0.0406, costUnknown: false, inputTokens: 1000, outputTokens: 2000 });
  assert.equal(priceOpenAIRealtimeUsage({ model: 'gpt-realtime-2.1-mini-2026-07-01', usage }).costUnknown, false);
  const unknown = priceOpenAIRealtimeUsage({ model: 'gpt-realtime-next', usage });
  assert.equal(unknown.costUnknown, true);
  assert.ok(unknown.costUsd > 0.0406);
  assert.equal(priceOpenAIRealtimeUsage({ model: 'gpt-realtime-2.1-mini', usage: {} }), null);
  const estimate = estimateOpenAISpeechCost({ model: 'gpt-realtime-2.1-mini', characters: 150 });
  assert.equal(estimate.costUnknown, false);
  // 150 characters: about 10 s, 200 audio tokens at $20 per 1M, plus the text.
  assert.ok(estimate.costUsd > 0.004 && estimate.costUsd < 0.005, String(estimate.costUsd));
});

test('a try books one clip with its seconds, and the run\'s counters add clips, seconds and USD', async (t) => {
  const h = setup(t);
  h.addRun('run-1');
  const booked = [];
  const settle = h.spend.settleTry;
  h.spend.settleTry = (reservation, entry) => { booked.push(entry.pipeline); return settle(reservation, entry); };
  const ctx = ctxOf();
  await h.handler.start(ctx);
  assert.ok((await ctx.ended).outputs);
  assert.deepEqual(booked, [{ runId: 'run-1', stepId: ctx.step.id, clips: 1, seconds: 2 }]);
  // The row's count column holds the clip, so audio_per_run reads it as before.
  assert.equal(h.bookings()[0].images, 1);
  const priced = priceOpenAIRealtimeUsage({ model: 'gpt-realtime-2.1-mini', usage: USAGE });
  assert.deepEqual(ctx.counts, [['audio', { clips: 1, seconds: 2, usd: priced.costUsd }]]);
  assert.equal(clipSeconds([Buffer.alloc(48000), Buffer.alloc(24000)]), 1.5);

  // A refused handshake spent nothing: nothing counted.
  const refused = setup(t, { script: { connect: (socket) => { socket.emit('error', {}); socket.close(); }, respond() {} } });
  refused.addRun('run-1');
  const r = ctxOf();
  await refused.handler.start(r);
  assert.ok((await r.ended).failed);
  assert.deepEqual(r.counts, []);
});

test('a masked key in OpenAI\'s wrong-key answer never reaches the step error', async (t) => {
  const key = 'sk-proj-FAKE0123456789WXYZ';
  const openAI = { configured: true, apiKey: key, baseUrl: 'https://api.example.com/v1' };
  const said = 'Incorrect API key provided: sk-proj-****************************WXYZ. You can find your API key at https://platform.openai.com/account/api-keys.';
  const h = setup(t, { openAI, script: { connect: (socket) => socket.emit('open'), respond: (socket) => socket.server({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_api_key', message: said } }) } });
  h.addRun('run-1');
  const ctx = ctxOf();
  await h.handler.start(ctx);
  const failed = (await ctx.ended).failed;
  assert.equal(failed.message, 'OpenAI answered: Incorrect API key provided: [key]. You can find your API key at https://platform.openai.com/account/api-keys.');
  assert.doesNotMatch(failed.message, /sk-proj|WXYZ/);
});

test('each try tells the settings whether the key worked: ok, refused, or never connected', { timeout: 5_000 }, async (t) => {
  const noted = [];
  const noteCall = (entry) => noted.push(entry);
  const key = 'sk-proj-FAKE0123456789WXYZ';
  const openAI = { configured: true, apiKey: key, baseUrl: 'https://api.example.com/v1', noteCall };

  const fine = setup(t, { openAI });
  fine.addRun('run-1');
  const a = ctxOf();
  await fine.handler.start(a);
  assert.ok((await a.ended).outputs);
  assert.deepEqual(noted.splice(0), [{ ok: true, source: 'audio' }]);

  const wrongKey = setup(t, { openAI, script: { connect: (socket) => socket.emit('open'), respond: (socket) => socket.server({ type: 'error', error: { code: 'invalid_api_key', message: 'Incorrect API key provided: sk-proj-****WXYZ.' } }) } });
  wrongKey.addRun('run-1');
  const b = ctxOf();
  await wrongKey.handler.start(b);
  await b.ended;
  assert.deepEqual(noted.splice(0), [{ ok: false, source: 'audio', error: 'OpenAI answered: Incorrect API key provided: [key].' }]);

  // Another error with a working key: the key worked.
  const voice = setup(t, { openAI, script: { connect: (socket) => socket.emit('open'), respond: (socket) => socket.server({ type: 'error', error: { type: 'invalid_request_error', message: 'voice not found' } }) } });
  voice.addRun('run-1');
  const c = ctxOf();
  await voice.handler.start(c);
  await c.ended;
  assert.deepEqual(noted.splice(0), [{ ok: true, source: 'audio' }]);

  // A base URL that never answers: the socket never opens, the step times out.
  const silentUrl = setup(t, { openAI, timeoutMs: 30, script: { connect() {}, respond() {} } });
  silentUrl.addRun('run-1');
  const d = ctxOf();
  holdEventLoop(t);
  await silentUrl.handler.start(d);
  assert.equal((await d.ended).failed.code, AUDIO_STEP_ERRORS.timeout);
  assert.deepEqual(noted.splice(0), [{ ok: false, source: 'audio', error: 'OpenAI did not finish the speech within 0 s' }]);

  assert.equal(isKeyRefusal({ code: 'invalid_api_key' }), true);
  assert.equal(isKeyRefusal({ message: 'Incorrect API key provided: [key]' }), true);
  assert.equal(isKeyRefusal({ type: 'invalid_request_error', message: 'voice not found' }), false);
});
