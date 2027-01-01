// POST /api/image-operations/:id/execute for a `qwen` operation: the Qwen
// adapter (the async task API, behind an injected fetch) runs in the relay's
// process, the task id is stored on the attempt as soon as the task exists,
// the downloaded images reach /api/response as `generatedImages`, and a relay
// that restarted polls the stored task again instead of sending a second one.
// Also the provider-neutral POST /api/images/generate.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { captureRoutes, invokeRoute, makeRouteDeps } from './messages-routes-test-harness.mjs';
import { QWEN_IMAGE_CREATE_PATH } from '../services/image-provider-qwen.mjs';
import { registerMessagesImageRoutes } from './messages-image-routes.mjs';

const ONE_PIXEL_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO5Hh9kAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64');
const FAKE_KEY = 'fake-qwen-key-adapter-test-0000';
const HOST = 'https://ws-example.ap-southeast-1.maas.aliyuncs.com';
const RESULT_URL = 'https://dashscope-result-sh.oss-cn-shanghai.aliyuncs.com/result-1.png';

function json(status, payload) {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => text };
}

/** A Model Studio stand-in: one task, RUNNING once, then SUCCEEDED with one image. */
function fakeModelStudio(events) {
  let polls = 0;
  return async (url, init = {}) => {
    const href = String(url);
    if (href === `${HOST}${QWEN_IMAGE_CREATE_PATH}`) {
      events.push({ call: 'create', body: JSON.parse(init.body) });
      return json(200, { request_id: 'req-demo', output: { task_id: 'task-new-1', task_status: 'PENDING' } });
    }
    if (href.startsWith(`${HOST}/api/v1/tasks/`)) {
      polls += 1;
      events.push({ call: 'poll', taskId: decodeURIComponent(href.slice(`${HOST}/api/v1/tasks/`.length)) });
      if (polls === 1) return json(200, { output: { task_status: 'RUNNING' } });
      return json(200, {
        output: { task_status: 'SUCCEEDED', results: [{ url: RESULT_URL }] },
        usage: { output_image_count: 1, output_image_type: 'qima_output_1k', input_image_count: 0 },
      });
    }
    events.push({ call: 'download', url: href });
    return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => PNG_BYTES.buffer.slice(PNG_BYTES.byteOffset, PNG_BYTES.byteOffset + PNG_BYTES.byteLength) };
  };
}

/** The relay calling itself (/api/response): recorded, answered 200. */
function stubSelfFetch(t) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ route: new URL(String(url)).pathname, body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

/** A recording stand-in of a spend service (reserve, settle, release, recovered). */
function recordingSpend() {
  const spend = { reserved: 0, settled: [], recovered: [] };
  return {
    spend,
    service: {
      reserveTry: () => { spend.reserved += 1; return { ok: true, reservation: { id: spend.reserved } }; },
      settleTry: (_reservation, entry) => { spend.settled.push(entry); return true; },
      releaseTry: () => {},
      bookRecovered: (entry) => { spend.recovered.push(entry); return true; },
      buildState: () => ({}),
    },
  };
}

function qwenDeps({ latestAttempt = null, fetchImpl = null, qwenSpendService = null, resolveImageSettings = null, operationFields = {} } = {}) {
  const events = [];
  const operation = {
    id: 'img_op_qwen',
    queue_message_id: 'q-1',
    conversation_id: 'conv-1',
    provider: 'qwen',
    execution_mode: 'direct_images',
    selected_image_model: 'qwen-image-3.5',
    prompt: 'a lighthouse at dusk',
    parameters_json: JSON.stringify({ size: '1024x1024', count: 1 }),
    idempotency_key: 'img_op_qwen',
    parent_node_id: null,
    ...operationFields,
  };
  const finished = [];
  const inserted = [];
  let attempt = latestAttempt;
  const openai = recordingSpend();
  const qwen = recordingSpend();
  const deps = makeRouteDeps({
    ts: () => '00:00:00.000',
    isTrulyLocalRequest: () => true,
    openAIImageRetryDelayMs: 0,
    uuidv4: () => crypto.randomUUID(),
    config: { authToken: 'test-token', port: 4999 },
    remotePath: '',
    uploadsDir: '',
    uploadReadDirs: [''],
    uploadPathForSha: (sha) => sha,
    parseAttachments: (value) => { try { return JSON.parse(value || '[]'); } catch { return []; } },
    openAIImageSpend: openai.service,
    qwenImageSpend: qwenSpendService || qwen.service,
    qwenSettingsService: {
      getSettings: () => ({ configured: true }),
      resolveImageSettings: resolveImageSettings || (() => ({ ok: true, settings: { apiKey: FAKE_KEY, host: HOST, scope: 'international' } })),
    },
    qwenImageFetch: fetchImpl ? fetchImpl(events) : fakeModelStudio(events),
    qwenImageSleep: async () => {},
    db: {
      prepare: () => ({ run() {}, get: () => null, all: () => [] }),
      transaction: (fn) => (...args) => fn(...args),
    },
    stmts: {
      getOperation: { get: (id) => (id === operation.id ? operation : null) },
      listNodesForOperation: { all: () => [] },
      findQById: { get: () => ({ id: 'q-1', status: 'processing', image_operation_id: operation.id, processing_at: '2026-10-24T10:00:00.000Z' }) },
      getLatestAttempt: { get: () => attempt },
      insertAttempt: {
        run: (row) => {
          inserted.push(row);
          attempt = { id: row.id, attempt_number: row.attemptNumber, status: 'started', provider: row.provider, started_at: row.startedAt };
        },
      },
      updateAttemptProviderRequest: {
        run: (row) => {
          events.push({ call: 'store', ...row });
          if (attempt?.id === row.id) attempt = { ...attempt, provider_request_id: row.providerRequestId };
        },
      },
      finishAttempt: {
        run: (row) => {
          finished.push(row);
          attempt = { ...attempt, status: row.status, error_code: row.errorCode, error_message: row.errorMessage };
        },
      },
      listAssets: { all: () => [] },
      getNode: { get: () => null },
    },
  });
  return { deps, events, finished, inserted, openaiSpend: openai.spend, qwenSpend: qwen.spend, attemptNow: () => attempt };
}

const execute = (routes) => invokeRoute(routes, 'POST', '/api/image-operations/:operationId/execute', { params: { operationId: 'img_op_qwen' } });

test('a qwen operation runs on the Qwen adapter: task stored at once, images to /api/response, booked under qwen', async (t) => {
  const self = stubSelfFetch(t);
  const { deps, events, inserted, finished, openaiSpend, qwenSpend } = qwenDeps();
  const routes = captureRoutes(deps);

  const { status, body } = await execute(routes);

  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.outcome, 'completed');
  assert.equal(body.generatedImageCount, 1);
  assert.equal(inserted[0].provider, 'qwen');
  // The task id is stored before the first poll.
  assert.deepEqual(events.map((entry) => entry.call), ['create', 'store', 'poll', 'poll', 'download']);
  assert.equal(events[1].providerRequestId, 'task-new-1');
  assert.equal(events[1].id, inserted[0].id);
  assert.equal(events[0].body.parameters.size, '1024*1024');
  const response = self.find((entry) => entry.route === '/api/response').body;
  assert.equal(response.messageId, 'q-1');
  assert.equal(response.model, 'qwen-image-3.5');
  assert.deepEqual(response.generatedImages, [{ data: ONE_PIXEL_PNG_BASE64, mimeType: 'image/png', name: 'generated-image-1' }]);
  // The success closes the attempt in /api/response; nothing failed here.
  assert.equal(finished.length, 0);
  // Qwen's own spend service, not OpenAI's.
  assert.equal(openaiSpend.reserved, 0);
  assert.equal(qwenSpend.settled.length, 1);
  assert.equal(qwenSpend.settled[0].charge.costUsd, 0.012);
});

test('after a restart a started qwen attempt with a task id is polled again, never sent a second time', async (t) => {
  const self = stubSelfFetch(t);
  const latestAttempt = {
    id: 'img_attempt_before',
    attempt_number: 1,
    status: 'started',
    provider: 'qwen',
    provider_request_id: 'task-before-restart',
    started_at: '2026-10-24T09:00:00.000Z',
  };
  const { deps, events, inserted, qwenSpend } = qwenDeps({ latestAttempt });
  const routes = captureRoutes(deps);

  const { status, body } = await execute(routes);

  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.outcome, 'completed');
  assert.equal(inserted.length, 0);
  assert.equal(events.some((entry) => entry.call === 'create'), false);
  assert.deepEqual(events.filter((entry) => entry.call === 'poll').map((entry) => entry.taskId), ['task-before-restart', 'task-before-restart']);
  // The resumed try reserves nothing (it passed the cap when it was sent) and books once, under the same attempt.
  assert.equal(qwenSpend.reserved, 0);
  assert.equal(qwenSpend.settled.length, 1);
  // Under its own run id: a try booked before the restart keeps its row.
  assert.equal(qwenSpend.settled[0].runId, 'image:img_attempt_before:resumed');
  assert.equal(qwenSpend.recovered.length, 0);
  const response = self.find((entry) => entry.route === '/api/response').body;
  assert.equal(response.generatedImages.length, 1);
});

test('a started qwen attempt without a task id is still closed as interrupted, with the Qwen note', async (t) => {
  const self = stubSelfFetch(t);
  const latestAttempt = { id: 'img_attempt_before', attempt_number: 1, status: 'started', provider: 'qwen', started_at: '2026-10-24T09:00:00.000Z' };
  const { deps, events, qwenSpend, openaiSpend } = qwenDeps({ latestAttempt });

  const { status, body } = await execute(captureRoutes(deps));

  assert.equal(status, 409);
  assert.equal(body.code, 'IMAGE_ATTEMPT_INTERRUPTED');
  assert.match(body.error, /Qwen Image/);
  assert.equal(events.length, 0);
  assert.equal(qwenSpend.recovered.length, 1);
  assert.equal(openaiSpend.recovered.length, 0);
  assert.ok(self.some((entry) => entry.route === '/api/response'));
});

test('POST /api/images/generate runs a qwen row without an operation', async (t) => {
  stubSelfFetch(t);
  const { deps, events } = qwenDeps();
  const routes = captureRoutes(deps);

  const { status, body } = await invokeRoute(routes, 'POST', '/api/images/generate', {
    body: { messageId: 'q-9', conversationId: 'conv-1', model: 'qwen-image-3.5', prompt: 'a red kite', n: 1, size: '1024x1024' },
  });

  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.generatedImages.length, 1);
  assert.equal(events[0].call, 'create');
  assert.ok(routes.has('POST /api/openai/images/generate'));
});

test('/api/requeue lets a started qwen attempt with a task id go back to pending; without one it ends the row', () => {
  const app = { get() {}, post() {} };
  const withTask = { id: 'img_attempt_before', status: 'started', provider: 'qwen', provider_request_id: 'task-before-restart', started_at: '2026-10-24T09:00:00.000Z' };
  const { deps, finished } = qwenDeps({ latestAttempt: withTask });
  const spend = recordingSpend();
  const { imageTurnRequeueStop } = registerMessagesImageRoutes(app, deps, { imageSpend: spend.service, qwenImageSpend: spend.service });
  // null: requeueing bills nothing; the next execute polls the stored task.
  assert.equal(imageTurnRequeueStop({ id: 'q-1', image_operation_id: 'img_op_qwen' }), null);
  assert.equal(finished.length, 0);

  const bare = qwenDeps({ latestAttempt: { ...withTask, provider_request_id: null } });
  const stop = registerMessagesImageRoutes(app, bare.deps, { imageSpend: spend.service, qwenImageSpend: spend.service })
    .imageTurnRequeueStop({ id: 'q-1', image_operation_id: 'img_op_qwen' });
  assert.equal(stop.failure.code, 'IMAGE_ATTEMPT_INTERRUPTED');
  assert.match(stop.failure.message, /Qwen Image/);
  assert.equal(bare.finished[0].status, 'uncertain');
});

/**
 * A spend stand-in that keeps rows as token_usage does: one per (turn, run,
 * model), a second booking under the same key overwrites the first.
 */
function upsertingSpend() {
  const rows = new Map();
  return {
    rows,
    service: {
      reserveTry: () => ({ ok: true, reservation: { id: rows.size + 1 } }),
      settleTry: (_reservation, entry) => {
        rows.set(`${entry.turnId}|${entry.runId}|${entry.model}`, entry);
        return true;
      },
      releaseTry: () => {},
      bookRecovered: () => true,
      buildState: () => ({}),
    },
  };
}

test('a throttled create, a task, a restart, a resume: two rows, the resume overwrites nothing', async (t) => {
  stubSelfFetch(t);
  const spend = upsertingSpend();
  // Before the restart: the first create is throttled, the second makes the
  // task, and the relay goes down while the task runs (the poll never ends).
  let creates = 0;
  const beforeRestart = (events) => async (url, init = {}) => {
    const href = String(url);
    if (href === `${HOST}${QWEN_IMAGE_CREATE_PATH}`) {
      creates += 1;
      events.push({ call: 'create' });
      if (creates === 1) return json(429, { code: 'Throttling.RateQuota', message: 'Requests rate limit exceeded' });
      return json(200, { request_id: 'req-demo', output: { task_id: 'task-cut-off', task_status: 'PENDING' } });
    }
    events.push({ call: 'poll' });
    return new Promise(() => {});
  };
  const first = qwenDeps({ fetchImpl: beforeRestart, qwenSpendService: spend.service });
  execute(captureRoutes(first.deps));
  for (let index = 0; index < 50 && !first.events.some((entry) => entry.call === 'poll'); index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const cutOff = first.attemptNow();
  assert.equal(cutOff.status, 'started');
  assert.equal(cutOff.provider_request_id, 'task-cut-off');
  assert.deepEqual([...spend.rows.values()].map((row) => row.runId), [`image:${cutOff.id}:try1`]);

  // After the restart: the same attempt, its task polled to the end.
  const second = qwenDeps({ latestAttempt: cutOff, qwenSpendService: spend.service });
  const { status, body } = await execute(captureRoutes(second.deps));

  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(second.events.some((entry) => entry.call === 'create'), false);
  assert.deepEqual([...spend.rows.values()].map((row) => row.runId), [`image:${cutOff.id}:try1`, `image:${cutOff.id}:resumed`]);
  assert.equal(spend.rows.get(`q-1|image:${cutOff.id}:resumed|qwen-image-3.5`).charge.costUsd, 0.012);
});

test('a resume that never polls (the key gone, the parent gone) closes uncertain and books the estimate', async (t) => {
  const latestAttempt = {
    id: 'img_attempt_before',
    attempt_number: 1,
    status: 'started',
    provider: 'qwen',
    provider_request_id: 'task-before-restart',
    started_at: '2026-10-24T09:00:00.000Z',
  };
  for (const variant of [
    { resolveImageSettings: () => ({ ok: false, status: 503, code: 'IMAGE_PROVIDER_NOT_CONFIGURED', error: 'Qwen Image is not set up on this relay' }) },
    { operationFields: { parent_node_id: 'node-gone' } },
  ]) {
    const self = stubSelfFetch(t);
    const { deps, events, finished, qwenSpend, openaiSpend } = qwenDeps({ latestAttempt, ...variant });

    const { status, body } = await execute(captureRoutes(deps));

    assert.equal(status, 409, JSON.stringify(body));
    assert.equal(body.outcome, 'uncertain');
    assert.equal(body.code, 'IMAGE_ATTEMPT_INTERRUPTED');
    assert.match(body.error, /Qwen Image/);
    assert.equal(events.length, 0);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].status, 'uncertain');
    assert.equal(finished[0].errorCode, 'IMAGE_ATTEMPT_INTERRUPTED');
    // The task exists and may have billed: its estimate, under the resumed run id.
    assert.equal(qwenSpend.recovered.length, 1);
    assert.equal(qwenSpend.recovered[0].attemptId, 'img_attempt_before');
    assert.equal(qwenSpend.recovered[0].runId, 'image:img_attempt_before:resumed');
    assert.equal(qwenSpend.settled.length, 0);
    assert.equal(openaiSpend.recovered.length, 0);
    const published = self.find((entry) => entry.route === '/api/response');
    assert.equal(published.body.terminalError.code, 'IMAGE_ATTEMPT_INTERRUPTED');
  }
});

test('a second turn edits the first result: the parent image goes to Qwen as the base, with a consistent edit', async (t) => {
  const self = stubSelfFetch(t);
  const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-qwen-edit-'));
  t.after(() => fs.rmSync(stateRoot, { recursive: true, force: true }));
  fs.mkdirSync(path.join(stateRoot, 'conv-1', 'generated-images'), { recursive: true });
  fs.writeFileSync(path.join(stateRoot, 'conv-1', 'generated-images', 'first.png'), PNG_BYTES);
  const { deps, events } = qwenDeps({ operationFields: { parent_node_id: 'node-1', kind: 'edit', prompt: 'make the sky purple' } });
  deps.resolveSessionStateRoot = () => stateRoot;
  deps.stmts.getNode = { get: (id) => (id === 'node-1' ? { id: 'node-1', assistant_message_id: 'm-first', attachment_image_id: 'img-first' } : null) };
  deps.db = {
    prepare: () => ({
      run() {},
      all: () => [],
      get: (id) => (id === 'm-first'
        ? { attachments: JSON.stringify([{ name: 'first.png', type: 'image/png', generatedImage: { imageId: 'img-first', sessionId: 'conv-1', relativePath: 'first.png' } }]) }
        : null),
    }),
    transaction: (fn) => (...args) => fn(...args),
  };
  const routes = captureRoutes(deps);

  const { status, body } = await execute(routes);

  assert.equal(status, 200, JSON.stringify(body));
  const create = events.find((entry) => entry.call === 'create').body;
  const content = create.input.messages[0].content;
  assert.equal(content.length, 2);
  assert.equal(content[0].image, `data:image/png;base64,${ONE_PIXEL_PNG_BASE64}`);
  assert.equal(content[1].text, 'make the sky purple');
  assert.equal(create.parameters.consistent_edit, true);
  assert.ok(self.some((entry) => entry.route === '/api/response'));
});

test('the intake\'s notes (a preset field Qwen does not take) reach the reply as its image note', async (t) => {
  const self = stubSelfFetch(t);
  const note = 'Preset "Wallpaper 4K" was applied without size 3840x2160, quality high: Qwen Image does not take them.';
  const { deps } = qwenDeps({ operationFields: { parameters_json: JSON.stringify({ count: 1, notes: [note] }) } });
  const routes = captureRoutes(deps);

  const { status, body } = await execute(routes);

  assert.equal(status, 200, JSON.stringify(body));
  const response = self.find((entry) => entry.route === '/api/response').body;
  assert.equal(response.imageNote, note);
});
