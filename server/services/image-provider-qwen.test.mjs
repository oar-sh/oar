// The Qwen Image adapter on the DashScope native async API, run through the
// image request runner with an injected fetch and a fake clock: the body, the
// async header, the poll cadence, the download, the error mapping and what
// each try books. No call leaves the process.
import { createServer } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createImageRequestRunner } from './image-request-runner.mjs';
import {
  QWEN_IMAGE_CREATE_PATH,
  QWEN_IMAGE_KEY_NOTE,
  QWEN_IMAGE_MODERATION_NOTE,
  createQwenImageAdapter,
  normalizeQwenImageGenerateRequestBody,
  qwenNativeSize,
} from './image-provider-qwen.mjs';

const ONE_PIXEL_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5Hh9kAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64');
const FAKE_KEY = 'fake-qwen-key-adapter-test-0000';
const HOST = 'https://ws-example.ap-southeast-1.maas.aliyuncs.com';
const SETTINGS = { apiKey: FAKE_KEY, host: HOST, scope: 'international', region: 'ap-southeast-1', workspaceId: 'ws-example' };

function reply(status, json, { headers = {} } = {}) {
  const text = json === undefined ? '' : JSON.stringify(json);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    text: async () => text,
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function imageReply(bytes = PNG_BYTES) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'image/png' },
    text: async () => '',
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

const created = (taskId = 'task-demo-1') => reply(200, { request_id: 'req-demo-1', output: { task_id: taskId, task_status: 'PENDING' } });
const taskStatus = (status, extra = {}) => reply(200, { request_id: 'req-poll', output: { task_id: 'task-demo-1', task_status: status, ...extra } });

/**
 * A Model Studio stand-in: `creates` answers the POSTs in turn (the last one
 * repeats), `polls` the task GETs, and every other URL is a download.
 */
function fakeModelStudio({ creates = [created()], polls = [taskStatus('SUCCEEDED')], downloads = {} } = {}) {
  const calls = { creates: [], polls: [], downloads: [] };
  const next = (list, index) => list[Math.min(index, list.length - 1)];
  const fetchImpl = async (url, init = {}) => {
    const href = String(url);
    if (href === `${HOST}${QWEN_IMAGE_CREATE_PATH}`) {
      calls.creates.push({ init, body: JSON.parse(init.body) });
      const answer = next(creates, calls.creates.length - 1);
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (href.startsWith(`${HOST}/api/v1/tasks/`)) {
      calls.polls.push({ url: href, init });
      const answer = next(polls, calls.polls.length - 1);
      if (answer instanceof Error) throw answer;
      return answer;
    }
    calls.downloads.push({ url: href, init });
    const answer = downloads[href];
    if (answer instanceof Error) throw answer;
    return answer || imageReply();
  };
  return { calls, fetchImpl };
}

function fetchFailure(code) {
  const cause = Object.assign(new Error(`connect ${code}`), { code });
  return Object.assign(new TypeError('fetch failed'), { cause });
}

/** The adapter and a runner around a recording spend stand-in, on a fake clock. */
function harness(studio, { taskTimeoutMs = 600_000, downloadMaxBytes, settings = SETTINGS } = {}) {
  let clock = 0;
  const waits = [];
  const spend = { reserved: 0, settled: [] };
  const adapter = createQwenImageAdapter({
    resolveSettings: () => ({ ok: true, settings }),
    taskTimeoutMs,
    ...(downloadMaxBytes ? { downloadMaxBytes } : {}),
    fetchImpl: studio.fetchImpl,
    sleep: async (ms) => { waits.push(ms); clock += ms; },
    now: () => clock,
    ts: () => '00:00:00.000',
  });
  const runnerDelays = [];
  const runner = createImageRequestRunner({
    imageSpend: {
      reserveTry: () => { spend.reserved += 1; return { ok: true, reservation: { id: spend.reserved } }; },
      settleTry: (_reservation, entry) => { spend.settled.push(entry); },
      releaseTry: () => {},
    },
    tryRunId: (scope, n) => `image:${scope}:try-${n}`,
    capCode: 'QWEN_IMAGE_DAILY_CAP_REACHED',
    capRefusalText: () => 'cap',
    retryDelayMs: 2_000,
    delay: async (ms) => { runnerDelays.push(ms); },
    ts: () => '00:00:00.000',
  });
  const taskIds = [];
  const run = (body = {}) => runner.runImageRequest(adapter, {
    messageId: 'q-1',
    conversationId: 'conv-1',
    model: 'qwen-image-3.5',
    prompt: 'a lighthouse at dusk',
    n: 1,
    size: '1024x1024',
    quality: 'auto',
    attachments: [],
    ...body,
  }, { scopeId: 'img_attempt_1', onProviderRequest: (id) => taskIds.push(id) });
  return { run, spend, waits, runnerDelays, taskIds, adapter };
}

const pngAttachment = (name) => ({ name, type: 'image/png', dataUrl: `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}` });

test('the native body: the parent image first, one text part, W*H, direct rewriting, no negative prompt', async () => {
  const studio = fakeModelStudio({ polls: [taskStatus('SUCCEEDED', { results: [{ url: 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/a.png' }] })] });
  const { run } = harness(studio);

  const result = await run({
    size: '1536x1024',
    attachments: [pngAttachment('parent.png'), pngAttachment('reference.png')],
  });

  assert.equal(result.ok, true);
  assert.equal(studio.calls.creates.length, 1);
  const { init, body } = studio.calls.creates[0];
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['X-DashScope-Async'], 'enable');
  assert.equal(init.headers.Authorization, `Bearer ${FAKE_KEY}`);
  assert.equal(body.model, 'qwen-image-3.5');
  assert.equal(body.input.messages.length, 1);
  const [message] = body.input.messages;
  assert.equal(message.role, 'user');
  assert.equal(message.content.length, 3);
  assert.deepEqual(message.content.slice(0, 2).map((part) => Object.keys(part)), [['image'], ['image']]);
  assert.ok(message.content[0].image.startsWith('data:image/png;base64,'));
  assert.equal(message.content.filter((part) => 'text' in part).length, 1);
  assert.deepEqual(message.content[2], { text: 'a lighthouse at dusk' });
  assert.deepEqual(body.parameters, {
    n: 1,
    size: '1536*1024',
    prompt_extend: true,
    prompt_extend_mode: 'direct',
    consistent_edit: true,
  });
  assert.equal('negative_prompt' in body.parameters, false);
  // The downloads never carry the key.
  assert.equal(studio.calls.downloads[0].init.headers, undefined);
});

test('PENDING, RUNNING, SUCCEEDED: polled every 3 s, every image downloaded at once, the usage priced', async () => {
  const urls = ['https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/one.png', 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/two.png'];
  const studio = fakeModelStudio({
    polls: [
      taskStatus('PENDING'),
      taskStatus('RUNNING'),
      reply(200, {
        request_id: 'req-done',
        output: { task_id: 'task-demo-1', task_status: 'SUCCEEDED', results: urls.map((url) => ({ url })) },
        usage: { output_image_count: 2, output_image_type: 'qima_output_1k', input_image_count: 0, output_width: 1024, output_height: 1024 },
      }),
    ],
  });
  const { run, spend, waits, taskIds } = harness(studio);

  const result = await run({ n: 2 });

  assert.equal(result.ok, true);
  assert.equal(result.providerRequestId, 'task-demo-1');
  assert.deepEqual(taskIds, ['task-demo-1']);
  assert.equal(studio.calls.polls.length, 3);
  assert.match(studio.calls.polls[0].url, /\/api\/v1\/tasks\/task-demo-1$/);
  assert.deepEqual(waits, [3_000, 3_000, 3_000]);
  assert.deepEqual(studio.calls.downloads.map((entry) => entry.url), urls);
  assert.deepEqual(result.generatedImages, [
    { data: ONE_PIXEL_PNG_BASE64, mimeType: 'image/png', name: 'generated-image-1' },
    { data: ONE_PIXEL_PNG_BASE64, mimeType: 'image/png', name: 'generated-image-2' },
  ]);
  assert.equal(result.usage.output_image_count, 2);
  assert.equal(spend.settled.length, 1);
  // 2 outputs at 1K, International: 2 × $0.012.
  assert.equal(spend.settled[0].charge.costUsd, 0.024);
  assert.equal(spend.settled[0].charge.costSource, 'oar-qwen-image-table');
  assert.equal(spend.settled[0].runId, 'image:img_attempt_1:try-1');
});

test('a FAILED task is terminal, books nothing and is not sent again', async () => {
  const studio = fakeModelStudio({ polls: [taskStatus('RUNNING'), taskStatus('FAILED', { code: 'InternalError.Algo', message: 'the model failed' })] });
  const { run, spend } = harness(studio);

  const result = await run();

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'terminal');
  assert.equal(result.code, 'IMAGE_PROVIDER_REJECTED');
  assert.match(result.error, /the task ended FAILED \(InternalError\.Algo: the model failed\); nothing was billed/);
  assert.equal(result.providerRequestId, 'task-demo-1');
  assert.equal(studio.calls.creates.length, 1);
  assert.equal(spend.settled.length, 1);
  assert.equal(spend.settled[0].charge, null);
});

test('a 429 before the task exists is tried once more after 2 s, and the second try passes', async () => {
  const studio = fakeModelStudio({
    creates: [reply(429, { code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded' }), created('task-demo-2')],
    polls: [taskStatus('SUCCEEDED', { results: [{ url: 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/a.png' }] })],
  });
  const { run, spend, runnerDelays } = harness(studio);

  const result = await run();

  assert.equal(result.ok, true);
  assert.equal(studio.calls.creates.length, 2);
  assert.deepEqual(runnerDelays, [2_000]);
  assert.equal(spend.settled.length, 2);
  assert.equal(spend.settled[0].charge, null);
  assert.equal(result.providerRequestId, 'task-demo-2');
});

test('a 429 twice is final, with the rate-limit note, and books nothing', async () => {
  const studio = fakeModelStudio({ creates: [reply(429, { code: 'Throttling.ResourceExhausted', message: 'busy' })] });
  const { run, spend } = harness(studio);

  const result = await run();

  assert.equal(result.ok, false);
  assert.equal(result.code, 'IMAGE_PROVIDER_RATE_LIMITED');
  assert.equal(result.outcome, 'terminal');
  assert.equal(result.status, 429);
  assert.match(result.error, /rate limited \(tried twice\); nothing was billed for it; retry in a minute\./);
  assert.equal(studio.calls.creates.length, 2);
  assert.equal(studio.calls.polls.length, 0);
  assert.deepEqual(spend.settled.map((entry) => entry.charge), [null, null]);
});

test('InvalidApiKey is terminal and points to the settings', async () => {
  const studio = fakeModelStudio({ creates: [reply(401, { code: 'InvalidApiKey', message: 'Invalid API-key provided.', request_id: 'req-key' })] });
  const { run, spend } = harness(studio);

  const result = await run();

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'terminal');
  assert.equal(result.status, 401);
  assert.ok(result.error.includes(QWEN_IMAGE_KEY_NOTE), result.error);
  assert.match(result.error, /Settings → Providers → Qwen Image/);
  assert.equal(studio.calls.creates.length, 1);
  assert.equal(spend.settled[0].charge, null);
});

test('DataInspectionFailed is terminal with a moderation note, at the create and in a task', async () => {
  for (const studio of [
    fakeModelStudio({ creates: [reply(400, { code: 'DataInspectionFailed', message: 'Input data may contain inappropriate content.' })] }),
    fakeModelStudio({ polls: [taskStatus('FAILED', { code: 'DataInspectionFailed', message: 'Output data may contain inappropriate content.' })] }),
  ]) {
    const { run, spend } = harness(studio);
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'terminal');
    assert.ok(result.error.includes(QWEN_IMAGE_MODERATION_NOTE), result.error);
    assert.equal(studio.calls.creates.length, 1);
    assert.equal(spend.settled[0].charge, null);
  }
});

test('a task that outlasts the timeout is uncertain, booked at the estimate, and never sent twice', async () => {
  const studio = fakeModelStudio({ polls: [taskStatus('RUNNING')] });
  const { run, spend, waits } = harness(studio, { taskTimeoutMs: 60_000 });

  const result = await run({ size: 'auto' });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'uncertain');
  assert.equal(result.code, 'IMAGE_PROVIDER_NO_ANSWER');
  assert.match(result.error, /did not answer within 60 s \(tried once\); the request may have been billed/);
  assert.equal(studio.calls.creates.length, 1);
  // 3 s for the first 30 s, then 10 s: no wait is longer than one interval.
  assert.deepEqual(waits, [...Array(10).fill(3_000), 10_000, 10_000, 10_000]);
  assert.equal(waits.reduce((sum, ms) => sum + ms, 0), 60_000);
  assert.equal(spend.settled.length, 1);
  // An auto size estimates at 2K: $0.024.
  assert.equal(spend.settled[0].charge.costUsd, 0.024);
  assert.equal(spend.settled[0].charge.costSource, 'oar-qwen-image-estimate');
});

test('a connection lost after the task was created is booked at the estimate and not sent again', async () => {
  const studio = fakeModelStudio({ polls: [fetchFailure('ECONNRESET')] });
  const { run, spend } = harness(studio, { taskTimeoutMs: 30_000 });

  const result = await run();

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'uncertain');
  assert.match(result.error, /lost sight of the image job Qwen Image had taken/);
  assert.equal(studio.calls.creates.length, 1);
  assert.equal(spend.settled[0].charge.costSource, 'oar-qwen-image-estimate');
  assert.equal(spend.settled[0].charge.costUsd, 0.012);
});

test('a create POST that broke or timed out is booked at the estimate and never sent again', async () => {
  const timedOut = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  for (const failure of [fetchFailure('ECONNRESET'), timedOut]) {
    const studio = fakeModelStudio({ creates: [failure, created('task-demo-2')] });
    const { run, spend, runnerDelays } = harness(studio);

    const result = await run();

    assert.equal(result.ok, false);
    assert.equal(result.outcome, 'uncertain');
    // It may have made a task already: a second create would start a second generation.
    assert.equal(studio.calls.creates.length, 1);
    assert.deepEqual(runnerDelays, []);
    assert.equal(spend.settled.length, 1);
    assert.equal(spend.settled[0].charge.costSource, 'oar-qwen-image-estimate');
    assert.equal(spend.settled[0].charge.costUsd, 0.012);
  }
});

test('a create POST that never left is sent once more', async () => {
  const studio = fakeModelStudio({
    creates: [fetchFailure('ECONNREFUSED'), created('task-demo-2')],
    polls: [taskStatus('SUCCEEDED', { results: [{ url: 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/a.png' }] })],
  });
  const { run, spend, runnerDelays } = harness(studio);

  const result = await run();

  assert.equal(result.ok, true);
  assert.equal(studio.calls.creates.length, 2);
  assert.deepEqual(runnerDelays, [2_000]);
  assert.equal(spend.settled[0].charge, null);
  assert.equal(result.providerRequestId, 'task-demo-2');
});

test('a result image past the download limit is refused, by its Content-Length or while it streams', async () => {
  const declared = 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/declared.png';
  const streamed = 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/streamed.png';
  const big = new Uint8Array(4096);
  const cases = [
    // A Content-Length past the limit: refused before the body is read.
    [declared, new Response(big, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(big.byteLength) } })],
    // No Content-Length: refused once the stream passes the limit.
    [streamed, new Response(new ReadableStream({
      start(controller) {
        for (let index = 0; index < 4; index += 1) controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'image/png' } })],
  ];
  for (const [url, answer] of cases) {
    const studio = fakeModelStudio({
      polls: [reply(200, { output: { task_id: 'task-demo-1', task_status: 'SUCCEEDED', results: [{ url }] }, usage: { output_image_count: 1, output_image_type: 'qima_output_1k', input_image_count: 0 } })],
      downloads: { [url]: answer },
    });
    const { run, spend } = harness(studio, { downloadMaxBytes: 2048 });

    const result = await run();

    assert.equal(result.ok, false);
    assert.equal(result.code, 'IMAGE_REPLY_UNPROCESSED');
    assert.match(result.error, /image 1 is larger than 2048 bytes; it was not downloaded/);
    assert.equal(studio.calls.creates.length, 1);
    // The task finished: it is booked from its usage.
    assert.equal(spend.settled[0].charge.costUsd, 0.012);
  }
});

test('a result image within the limit streams through whole', async () => {
  const url = 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/whole.png';
  const studio = fakeModelStudio({
    polls: [taskStatus('SUCCEEDED', { results: [{ url }] })],
    downloads: { [url]: new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } }) },
  });
  const { run } = harness(studio, { downloadMaxBytes: 2048 });

  const result = await run();

  assert.equal(result.ok, true);
  assert.equal(result.generatedImages[0].data, ONE_PIXEL_PNG_BASE64);
});

test('the key never shows in an error text, whole or as a piece', async () => {
  const studio = fakeModelStudio({
    creates: [reply(400, { code: 'InvalidParameter', message: `the header Authorization: Bearer ${FAKE_KEY} is malformed` })],
  });
  const { run } = harness(studio);

  const result = await run();

  assert.equal(result.ok, false);
  assert.equal(result.outcome, 'terminal');
  assert.equal(result.error.includes(FAKE_KEY), false);
  assert.equal(result.error.includes('adapter-test-0000'), false);
  assert.match(result.error, /InvalidParameter/);
});

test('a resumed task is polled with no second submission and reserves nothing', async () => {
  const studio = fakeModelStudio({ polls: [taskStatus('RUNNING'), taskStatus('SUCCEEDED', { results: [{ url: 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/a.png' }] })] });
  const { run, spend } = harness(studio);

  const result = await run({ resumeTaskId: 'task-before-restart', attachments: [{ name: 'gone.png', type: 'image/png', path: '/nowhere/gone.png' }] });

  assert.equal(result.ok, true);
  assert.equal(studio.calls.creates.length, 0);
  assert.match(studio.calls.polls[0].url, /task-before-restart$/);
  assert.equal(spend.reserved, 0);
  assert.equal(spend.settled.length, 1);
  // No usage in the answer: the estimate, with the one input image counted
  // from the attachment (not read again): 1K output $0.012 + input $0.008.
  assert.equal(spend.settled[0].charge.costUsd, 0.02);
});

/** A local HTTP server that records each request and answers with `handle`. */
async function listen(handle) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null });
    handle(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { requests, origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('a redirect from Model Studio is refused at the create and at the poll: nothing reaches the other origin, the key least of all', async () => {
  const other = await listen((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  let createAnswer = 'redirect';
  const studio = await listen((req, res) => {
    if (req.method === 'POST' && createAnswer === 'created') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ request_id: 'req-demo-1', output: { task_id: 'task-demo-1', task_status: 'PENDING' } }));
      return;
    }
    res.writeHead(302, { Location: `${other.origin}/elsewhere` });
    res.end();
  });
  try {
    const settings = { ...SETTINGS, host: studio.origin };
    const created = await harness({ fetchImpl: (url, init) => fetch(url, init) }, { settings }).run();
    assert.equal(created.ok, false);
    assert.ok(studio.requests.length >= 1 && studio.requests.every((request) => request.method === 'POST'));

    createAnswer = 'created';
    studio.requests.length = 0;
    const polled = await harness({ fetchImpl: (url, init) => fetch(url, init) }, { settings, taskTimeoutMs: 10_000 }).run();
    assert.equal(polled.ok, false);
    assert.ok(studio.requests.some((request) => request.method === 'GET' && request.url.includes('task-demo-1')));
    assert.ok(studio.requests.every((request) => request.authorization === `Bearer ${FAKE_KEY}`));

    assert.deepEqual(other.requests, [], 'no request followed the redirect');
    assert.equal(JSON.stringify([created, polled]).includes(FAKE_KEY), false);
  } finally {
    await studio.close();
    await other.close();
  }
});

test('inputs past the limits are refused before any request', async () => {
  const studio = fakeModelStudio();
  const { run, spend } = harness(studio);

  const tooMany = await run({ attachments: Array.from({ length: 11 }, (_, index) => pngAttachment(`ref-${index}.png`)) });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'IMAGE_REQUEST_INVALID');
  assert.match(tooMany.error, /at most 10/);

  const wrongType = await run({ attachments: [{ name: 'x.svg', type: 'image/svg+xml', dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }] });
  assert.equal(wrongType.ok, false);
  assert.match(wrongType.error, /must be JPG/);

  assert.equal(studio.calls.creates.length, 0);
  assert.equal(spend.reserved, 0);
});

test('a download that fails after SUCCEEDED is the relay\'s: booked, never sent again', async () => {
  const url = 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/broken.png';
  const studio = fakeModelStudio({
    polls: [reply(200, { output: { task_id: 'task-demo-1', task_status: 'SUCCEEDED', results: [{ url }] }, usage: { output_image_count: 1, output_image_type: 'qima_output_1k', input_image_count: 0 } })],
    downloads: { [url]: fetchFailure('ECONNRESET') },
  });
  const { run, spend } = harness(studio);

  const result = await run();

  assert.equal(result.ok, false);
  assert.equal(result.code, 'IMAGE_REPLY_UNPROCESSED');
  assert.equal(studio.calls.creates.length, 1);
  assert.equal(spend.settled[0].charge.costUsd, 0.012);
});

test('a result on another host (a LAN address, an unknown host) is never downloaded', async () => {
  const urls = ['https://192.168.1.20/a.png', 'https://results.example.com/b.png'];
  const studio = fakeModelStudio({
    polls: [reply(200, { output: { task_id: 'task-demo-1', task_status: 'SUCCEEDED', results: urls.map((url) => ({ url })) }, usage: { output_image_count: 2, output_image_type: 'qima_output_1k', input_image_count: 0 } })],
  });
  const { run } = harness(studio);

  const result = await run();

  assert.equal(result.ok, false);
  assert.match(String(result.error), /no result URL on a Model Studio result host/);
  assert.deepEqual(studio.calls.downloads, []);
});

test('the generate body takes Qwen options and refuses OpenAI ones', () => {
  const body = normalizeQwenImageGenerateRequestBody({ messageId: 'q-1', conversationId: 'conv-1', model: 'qwen-image-3.5', prompt: 'x', n: 2, size: '2048x2048' });
  assert.equal(body.n, 2);
  assert.equal(body.size, '2048x2048');
  assert.throws(() => normalizeQwenImageGenerateRequestBody({ messageId: 'q-1', conversationId: 'conv-1', model: 'qwen-image-3.5', prompt: 'x', quality: 'high' }), /no quality/);
  assert.throws(() => normalizeQwenImageGenerateRequestBody({ messageId: 'q-1', conversationId: 'conv-1', model: 'gpt-image-2', prompt: 'x' }), /Not a Qwen image model/);
  assert.equal(qwenNativeSize('1536x1024'), '1536*1024');
  assert.equal(qwenNativeSize(''), '');
});
