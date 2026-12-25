import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { createGrokTurnRunner, grokOarToolNamesNote } from './grok-turn-runner.mjs';
import { PLAN_BOARD_ACTIONS } from '../../shared/plan-board-actions.mjs';
import { classifyGrokError } from './grok-sdk-adapter.mjs';
import { createPreviewInstructionsProvider } from '../../shared/preview-instructions.mjs';
import { PREVIEW_TOOL_DESCRIPTION, PREVIEW_TOOL_NAME } from '../../shared/preview-tool-core.mjs';
import { REMOTE_RELAY_TOOL_NAME } from '../../shared/remote-relay-tool-core.mjs';

function createMockApi() {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    return { ok: true };
  };
  api.calls = calls;
  return api;
}

test('createGrokTurnRunner streams text and publishes a response', async () => {
  const api = createMockApi();
  const handle = {
    sessionId: 'sess-1',
    model: 'grok-4.5',
    client: { off() {}, on() {}, sessionCancel() {} },
    async close() {},
  };

  async function* fakeTurn() {
    yield { channel: 'init', payload: { sessionId: 'sess-1', model: 'grok-4.5' } };
    yield { channel: 'stream', payload: { text: 'Hi there', done: false, subagentRunId: null } };
    yield { channel: 'stream', payload: { text: 'Hi there from Grok', done: true, subagentRunId: null } };
    yield {
      channel: 'result',
      payload: {
        text: 'Hi there from Grok',
        isError: false,
        errorMessage: '',
        stopReason: 'end_turn',
        model: 'grok-4.5',
      },
    };
  }
  fakeTurn.cancel = async () => {};

  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => handle,
    startGrokTurnImpl: () => fakeTurn(),
  });

  const ok = await runner.handlePendingPayload({
    message: {
      id: 'msg-1',
      conversationId: 'conv-1',
      text: 'Hello',
      relayMode: 'agent',
      model: 'auto',
    },
  });
  assert.equal(ok, true);

  const paths = api.calls.map((c) => `${c.method} ${c.path}`);
  assert.ok(paths.some((p) => p === 'POST /api/grok-native-session'));
  assert.ok(paths.some((p) => p === 'POST /api/stream'));
  assert.ok(paths.some((p) => p === 'POST /api/response'));
  const response = api.calls.find((c) => c.path === '/api/response');
  assert.equal(response.body.text, 'Hi there from Grok');
  assert.equal(response.body.model, 'grok-4.5');
  await runner.dispose();
});

test('createGrokTurnRunner stop/abort publishes partial stream without terminal error', async () => {
  const api = createMockApi();
  const handle = {
    sessionId: 'sess-2',
    model: 'grok-4.5',
    client: { off() {}, on() {}, sessionCancel() {} },
    async close() {},
  };

  let cancelCalled = false;
  async function* fakeTurn() {
    yield { channel: 'stream', payload: { text: 'partial…', done: false, subagentRunId: null } };
    // The stub control poller below drives the real abort (runner aborts its
    // own controller); this error simulates the prompt failing after cancel.
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  }
  // Adapter shape used by the runner: startGrokTurnImpl receives options.
  const startImpl = () => {
    const iter = fakeTurn();
    iter.cancel = async () => { cancelCalled = true; };
    // When control poller aborts, runner calls turn.cancel then abortController.abort.
    // Force abort path by having onAbortTurn fire via a stub poller.
    return iter;
  };

  let abortHandler = null;
  const controlPoller = {
    start({ onAbortTurn }) {
      abortHandler = onAbortTurn;
      // Fire abort after a tick so the first stream action can land.
      queueMicrotask(async () => {
        await onAbortTurn();
      });
      return { stopped: false };
    },
    stop() {},
  };

  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-2',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    controlPoller,
    createAgentHandleImpl: async () => handle,
    startGrokTurnImpl: startImpl,
  });

  const ok = await runner.handlePendingPayload({
    message: {
      id: 'msg-2',
      conversationId: 'conv-2',
      text: 'long task',
      relayMode: 'agent',
    },
  });
  assert.equal(ok, true);
  assert.equal(cancelCalled, true);
  assert.ok(abortHandler);
  // Aborted turns should finalize stream, not post terminalError response in happy abort path.
  const streamCalls = api.calls.filter((c) => c.path === '/api/stream');
  assert.ok(streamCalls.length >= 1);
  await runner.dispose();
});

function makeHandle(sessionId = 'sess-x') {
  return {
    sessionId,
    model: 'grok-4.5',
    client: { off() {}, on() {}, sessionCancel() {} },
    async close() {},
  };
}

test('a thrown turn error publishes the full terminal-error shape in the response text', async () => {
  const api = createMockApi();
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-err',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => {
      throw new Error('Grok authentication failed for this account');
    },
  });
  const ok = await runner.handlePendingPayload({
    message: { id: 'msg-e', conversationId: 'conv-err', text: 'x', relayMode: 'agent' },
  });
  assert.equal(ok, true);
  // No phantom /api/system-note endpoint: the guidance rides on the response.
  assert.ok(!api.calls.some((c) => c.path === '/api/system-note'));
  const response = api.calls.find((c) => c.path === '/api/response');
  assert.ok(response.body.text.startsWith('System note: the Grok agent could not authenticate'));
  const terminalError = response.body.terminalError;
  assert.equal(terminalError.kind, 'grok-turn-failed');
  assert.equal(terminalError.code, 'grok.authentication_failed');
  assert.equal(terminalError.stableCode, 'grok.authentication_failed');
  assert.equal(terminalError.queueMessageId, 'msg-e');
  assert.ok(terminalError.failedAt);
  await runner.dispose();
});

test('classifyGrokError maps watchdog messages to grok.turn-stalled', () => {
  const stalled = classifyGrokError(new Error('grok turn stalled: no ACP activity for 120s'));
  assert.equal(stalled.code, 'grok.turn-stalled');
  assert.equal(stalled.isStalled, true);
  assert.equal(stalled.isBusy, false);
  const ceiling = classifyGrokError(new Error('grok turn exceeded the 30-minute turn ceiling'));
  assert.equal(ceiling.code, 'grok.turn-stalled');
  assert.equal(ceiling.isStalled, true);
});

test('a stalled turn publishes the partial stream and a grok.turn-stalled terminal error', async () => {
  const api = createMockApi();
  async function* stalledTurn() {
    yield { channel: 'stream', payload: { text: 'partial before hang', done: false, subagentRunId: null } };
    throw new Error('grok turn stalled: no ACP activity for 120s');
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-stall',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => stalledTurn(),
  });
  const ok = await runner.handlePendingPayload({
    message: { id: 'msg-s', conversationId: 'conv-stall', text: 'x', relayMode: 'agent' },
  });
  assert.equal(ok, true);
  // Whatever streamed before the hang must survive next to the system note.
  const finalStream = api.calls.find((c) => c.path === '/api/stream' && c.body.done === true);
  assert.ok(finalStream, 'partial stream should be finalized');
  assert.equal(finalStream.body.text, 'partial before hang');
  const response = api.calls.find((c) => c.path === '/api/response');
  assert.ok(response.body.text.includes('stalled'));
  assert.equal(response.body.terminalError.stableCode, 'grok.turn-stalled');
  assert.ok(!api.calls.some((c) => c.path === '/api/requeue'), 'stalls fail terminally, no auto-requeue');
  await runner.dispose();
});

test('a turn without result or streamed text requeues instead of failing terminally', async () => {
  const api = createMockApi();
  async function* emptyTurn() {
    yield { channel: 'init', payload: { sessionId: 'sess-x', model: 'grok-4.5' } };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-empty',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => emptyTurn(),
  });
  const ok = await runner.handlePendingPayload({
    message: { id: 'msg-q', conversationId: 'conv-empty', text: 'x', relayMode: 'agent', attemptId: 'attempt-rq' },
  });
  assert.equal(ok, true);
  const requeue = api.calls.find((c) => c.path === '/api/requeue');
  assert.deepEqual(requeue.body, { messageId: 'msg-q', attemptId: 'attempt-rq' }, 'the requeue is fenced');
  assert.ok(!api.calls.some((c) => c.path === '/api/response'));
  await runner.dispose();
});

test('a busy agent gets one close-and-recreate retry', async () => {
  const api = createMockApi();
  let handleCreations = 0;
  let attempts = 0;
  async function* goodTurn() {
    yield {
      channel: 'result',
      payload: { text: 'done after retry', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-busy',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => {
      handleCreations += 1;
      return makeHandle(`sess-busy-${handleCreations}`);
    },
    startGrokTurnImpl: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('session already has an active prompt');
      return goodTurn();
    },
  });
  const ok = await runner.handlePendingPayload({
    message: { id: 'msg-b', conversationId: 'conv-busy', text: 'x', relayMode: 'agent' },
  });
  assert.equal(ok, true);
  assert.equal(handleCreations, 2);
  const response = api.calls.find((c) => c.path === '/api/response');
  assert.equal(response.body.text, 'done after retry');
  assert.equal(response.body.terminalError, undefined);
  await runner.dispose();
});

test('plan mode posts a plan_ready board for plan-shaped replies', async () => {
  const api = createMockApi();
  const planText = '1. Add the setting\n2. Wire the toggle\n3. Test both paths';
  async function* planTurn() {
    yield {
      channel: 'result',
      payload: { text: planText, isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-plan',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => planTurn(),
  });
  await runner.handlePendingPayload({
    message: { id: 'msg-p', conversationId: 'conv-plan', text: 'plan it', relayMode: 'plan' },
  });
  const board = api.calls.find((c) => c.path === '/api/relay-board');
  assert.ok(board);
  assert.equal(board.body.boardType, 'plan_ready');
  assert.equal(board.body.body, planText);
  // The one shared list, "Approve plan" first.
  assert.deepEqual(JSON.parse(JSON.stringify(board.body.actions)), JSON.parse(JSON.stringify(PLAN_BOARD_ACTIONS)));
  assert.equal(board.body.actions[0].id, 'approve_only');
  await runner.dispose();
});

test('turn usage publishes context usage and plan usage', async () => {
  const api = createMockApi();
  async function* usageTurn() {
    yield {
      channel: 'result',
      payload: {
        text: 'answer',
        isError: false,
        errorMessage: '',
        stopReason: 'end_turn',
        model: 'grok-4.5',
        usage: {
          inputTokens: 1000,
          outputTokens: 50,
          totalTokens: 1050,
          cachedReadTokens: 200,
          costUsdTicks: 4_000_000,
          modelId: 'grok-4.5',
        },
      },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-usage',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => usageTurn(),
  });
  await runner.handlePendingPayload({
    message: { id: 'msg-u', conversationId: 'conv-usage', text: 'x', relayMode: 'agent' },
  });
  const contextCall = api.calls.find((c) => c.path === '/api/grok-context-usage');
  assert.ok(contextCall, 'context usage should be published');
  assert.equal(contextCall.body.model, 'grok-4.5');
  // Occupancy = input + cache reads + cache writes + output.
  assert.equal(contextCall.body.contextUsage.totalTokens, 1250);
  // grok-4.5 has a known fallback window, so the fill metric is present.
  assert.equal(contextCall.body.contextUsage.maxTokens, 256000);
  const planCall = api.calls.find((c) => c.path === '/api/grok-plan-usage');
  assert.ok(planCall, 'plan usage should be published');
  assert.equal(planCall.body.usage.costUsd, 0.004);
  // The token booking gets the four kinds apart and the agent's own cost; a
  // field the agent did not report (cache writes) is left out, not 0.
  await waitForCall(api, '/api/turn-token-usage');
  const tokenCall = api.calls.find((c) => c.path === '/api/turn-token-usage');
  assert.equal(tokenCall.body.turnId, 'msg-u');
  assert.equal(tokenCall.body.provider, 'grok');
  assert.match(tokenCall.body.runId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(tokenCall.body.models, [{
    model: 'grok-4.5', inputTokens: 1000, outputTokens: 50, cacheWriteTokens: null, cacheReadTokens: 200, reasoningTokens: null, costUsd: 0.004, costSource: 'provider',
  }]);
  await runner.dispose();
});

async function waitForCall(api, path) {
  for (let i = 0; i < 100 && !api.calls.some((c) => c.path === path); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

test('a row with an attempt id books its tokens under that attempt', async () => {
  const api = createMockApi();
  async function* usageTurn() {
    yield {
      channel: 'result',
      payload: { text: 'answer', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5', usage: { inputTokens: 10, outputTokens: 2, modelId: 'grok-4.5' } },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-attempt',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => usageTurn(),
  });
  await runner.handlePendingPayload({
    message: { id: 'msg-a', attemptId: 'attempt-3', conversationId: 'conv-attempt', text: 'x', relayMode: 'agent' },
  });
  await waitForCall(api, '/api/turn-token-usage');
  const tokenCall = api.calls.find((c) => c.path === '/api/turn-token-usage');
  assert.equal(tokenCall.body.runId, 'attempt-3');
  assert.equal(tokenCall.body.turnId, 'msg-a');
  await runner.dispose();
});

test('the composer reasoning effort is forwarded to the turn starter', async () => {
  const api = createMockApi();
  let seenEffort = null;
  async function* quickTurn() {
    yield {
      channel: 'result',
      payload: { text: 'ok', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-effort',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: (opts) => {
      seenEffort = opts.reasoningEffort;
      return quickTurn();
    },
  });
  await runner.handlePendingPayload({
    message: { id: 'msg-f', conversationId: 'conv-effort', text: 'x', relayMode: 'agent', reasoningEffort: 'high' },
  });
  assert.equal(seenEffort, 'high');
  await runner.dispose();
});

function createPreviewApi(lane) {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/api/previews') return lane;
    return { ok: true };
  };
  api.calls = calls;
  return api;
}

// The preview block is the fallback for a Grok session WITHOUT the OAR MCP
// server (its real `preview` tool replaces the block), so these runners
// switch the MCP wiring off.
function createPromptCapturingRunner({ api, sdkSessionId, oarMcpServer = null }) {
  const prompts = [];
  async function* quickTurn() {
    yield {
      channel: 'result',
      payload: { text: 'ok', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId,
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: (opts) => {
      prompts.push(opts.text);
      return quickTurn();
    },
    getPreviewInstructions: createPreviewInstructionsProvider({ api }),
    oarMcpServer,
  });
  return { runner, prompts };
}

test('an enabled preview lane prefixes the first Grok prompt with the instruction block', async () => {
  const api = createPreviewApi({ enabled: true, publicBaseUrl: 'https://previews.example.test', previews: [] });
  const { runner, prompts } = createPromptCapturingRunner({ api, sdkSessionId: 'conv-preview-on' });

  await runner.handlePendingPayload({
    message: { id: 'msg-p1', conversationId: 'conv-preview-on', text: 'show me the app', relayMode: 'agent' },
  });
  assert.ok(prompts[0].includes(PREVIEW_TOOL_DESCRIPTION));
  assert.ok(prompts[0].includes('https://previews.example.test'));
  assert.ok(prompts[0].includes('GET /api/previews?conversationId=conv-preview-on'));
  assert.ok(prompts[0].endsWith('show me the app'));
  await runner.dispose();
});

test('a disabled preview lane omits the preview block; the media guidance still rides once', async () => {
  const api = createPreviewApi({ enabled: false, publicBaseUrl: '', previews: [] });
  const { runner, prompts } = createPromptCapturingRunner({ api, sdkSessionId: 'conv-preview-off' });

  await runner.handlePendingPayload({
    message: { id: 'msg-p2', conversationId: 'conv-preview-off', text: 'show me the app', relayMode: 'agent' },
  });
  assert.doesNotMatch(prompts[0], /Preview servers/);
  assert.match(prompts[0], /^## Embedding media in replies[\s\S]*## Formulas in replies[\s\S]*show me the app$/);
  await runner.handlePendingPayload({
    message: { id: 'msg-p2b', conversationId: 'conv-preview-off', text: 'again', relayMode: 'agent' },
  });
  assert.equal(prompts[1], 'again');
  await runner.dispose();
});

test('the Grok preview block is sent once per worker and looked up once', async () => {
  const api = createPreviewApi({ enabled: true, publicBaseUrl: 'https://previews.example.test', previews: [] });
  const { runner, prompts } = createPromptCapturingRunner({ api, sdkSessionId: 'conv-preview-once' });

  await runner.handlePendingPayload({
    message: { id: 'msg-p3', conversationId: 'conv-preview-once', text: 'first', relayMode: 'agent' },
  });
  await runner.handlePendingPayload({
    message: { id: 'msg-p4', conversationId: 'conv-preview-once', text: 'second', relayMode: 'agent' },
  });

  assert.ok(prompts[0].includes(PREVIEW_TOOL_DESCRIPTION));
  assert.equal(prompts[1], 'second');
  const previewLookups = api.calls.filter((c) => c.method === 'GET' && c.path === '/api/previews');
  assert.equal(previewLookups.length, 1);
  await runner.dispose();
});

test('a delivered attemptId is echoed on stream and response writes and absent for legacy rows', async () => {
  const api = createMockApi();
  async function* fencedTurn() {
    yield { channel: 'stream', payload: { text: 'fenced', done: false, subagentRunId: null } };
    yield {
      channel: 'result',
      payload: { text: 'fenced answer', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  let midTurnAttempt = 'unset';
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-fence',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => {
      midTurnAttempt = runner.getActiveQueueAttempt();
      return fencedTurn();
    },
  });

  await runner.handlePendingPayload({
    message: { id: 'msg-a1', conversationId: 'conv-fence', text: 'x', relayMode: 'agent', attemptId: 'attempt-7' },
  });
  assert.deepEqual(
    midTurnAttempt,
    { id: 'msg-a1', attemptId: 'attempt-7' },
    'the crash guard must see the fenced { id, attemptId } shape mid-turn',
  );
  assert.equal(runner.getActiveQueueAttempt(), null, 'no fenced attempt outside a turn');
  const response = api.calls.find((c) => c.path === '/api/response');
  assert.equal(response.body.attemptId, 'attempt-7');
  const streams = api.calls.filter((c) => c.path === '/api/stream');
  assert.ok(streams.length >= 1);
  for (const stream of streams) assert.equal(stream.body.attemptId, 'attempt-7');

  api.calls.length = 0;
  await runner.handlePendingPayload({
    message: { id: 'msg-a2', conversationId: 'conv-fence', text: 'y', relayMode: 'agent' },
  });
  const legacyResponse = api.calls.find((c) => c.path === '/api/response');
  assert.ok(!('attemptId' in legacyResponse.body), 'a row without attemptId keeps the legacy body');
  const legacyStream = api.calls.find((c) => c.path === '/api/stream');
  assert.ok(!('attemptId' in legacyStream.body));
  await runner.dispose();
});

test('a result the relay cannot store is kept and posted again, never requeued', async () => {
  const calls = [];
  let relayDown = true;
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === '/api/response' && relayDown) {
      throw Object.assign(new Error('HTTP 500 /api/response: SQLITE_FULL'), { status: 500, detail: 'SQLITE_FULL' });
    }
    return { ok: true };
  };
  let starts = 0;
  async function* answeredTurn() {
    starts += 1;
    yield {
      channel: 'result',
      payload: { text: 'the answer', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-kept',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => answeredTurn(),
  });
  assert.equal(await runner.handlePendingPayload({
    message: { id: 'msg-kept', conversationId: 'conv-kept', text: 'x', relayMode: 'agent', attemptId: 'attempt-1' },
  }), true);
  assert.ok(!calls.some((c) => c.path === '/api/requeue'), 'a turn that ran is never requeued');
  assert.deepEqual(runner.finishedTurns.heldIds(), ['msg-kept']);
  relayDown = false;
  assert.equal(runner.finishedTurns.redeliver({ id: 'msg-kept', attemptId: 'attempt-2' }), true);
  await new Promise((resolve) => setImmediate(resolve));
  const last = calls.filter((c) => c.path === '/api/response').at(-1);
  assert.equal(last.body.attemptId, 'attempt-2');
  assert.equal(last.body.text, 'the answer');
  assert.deepEqual(runner.finishedTurns.heldIds(), []);
  assert.equal(starts, 1, 'the prompt ran once');
  await runner.dispose();
});

test('a stale_attempt 409 on the response is dropped instead of requeued', async () => {
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === '/api/response') {
      const error = new Error('HTTP 409 /api/response: stale_attempt');
      error.status = 409;
      error.detail = { error: 'stale_attempt' };
      throw error;
    }
    return { ok: true };
  };
  async function* supersededTurn() {
    yield {
      channel: 'result',
      payload: { text: 'superseded', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-stale-attempt',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: () => supersededTurn(),
  });
  const ok = await runner.handlePendingPayload({
    message: { id: 'msg-st', conversationId: 'conv-stale-attempt', text: 'x', relayMode: 'agent', attemptId: 'attempt-old' },
  });
  assert.equal(ok, true);
  assert.ok(
    !calls.some((c) => c.path === '/api/requeue'),
    'a superseded attempt must not requeue the row it lost',
  );
  await runner.dispose();
});

test('a preview lookup failure does not fail the Grok turn', async () => {
  const api = createMockApi();
  const prompts = [];
  async function* quickTurn() {
    yield {
      channel: 'result',
      payload: { text: 'ok', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-preview-fail',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => makeHandle(),
    startGrokTurnImpl: (opts) => {
      prompts.push(opts.text);
      return quickTurn();
    },
    getPreviewInstructions: async () => { throw new Error('HTTP 500 /api/previews'); },
    oarMcpServer: null,
  });

  const ok = await runner.handlePendingPayload({
    message: { id: 'msg-p5', conversationId: 'conv-preview-fail', text: 'still works', relayMode: 'agent' },
  });
  assert.equal(ok, true);
  // The failed lookup costs only the preview block; the media guidance and the
  // user text still go through.
  assert.doesNotMatch(prompts[0], /Preview servers/);
  assert.match(prompts[0], /^## Embedding media in replies[\s\S]*still works$/);
  await runner.dispose();
});

// ─── the OAR MCP server ──────────────────────────────────────────────────────

function createMcpRunner({ api = createPreviewApi({ enabled: true, publicBaseUrl: 'https://previews.example.test', previews: [] }), env, ...overrides } = {}) {
  const handleOptions = [];
  const turnOptions = [];
  async function* quickTurn() {
    yield {
      channel: 'result',
      payload: { text: 'ok', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' },
    };
  }
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-mcp',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    nodePath: '/usr/local/bin/node',
    env: env || { COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json', COPILOT_PROVIDER_API_KEY: 'sk-never-forwarded' },
    createAgentHandleImpl: async (options) => {
      handleOptions.push(options);
      return makeHandle('sess-mcp');
    },
    startGrokTurnImpl: (options) => {
      turnOptions.push(options);
      return quickTurn();
    },
    getPreviewInstructions: createPreviewInstructionsProvider({ api }),
    ...overrides,
  });
  return { runner, handleOptions, turnOptions, api };
}

test('Grok sessions get the OAR MCP server in the ACP stdio shape', async () => {
  const { runner, handleOptions } = createMcpRunner();
  await runner.handlePendingPayload({
    message: { id: 'msg-m1', conversationId: 'conv-mcp', text: 'hi', relayMode: 'agent' },
  });
  const [server] = handleOptions[0].mcpServers;
  assert.equal(handleOptions[0].mcpServers.length, 1);
  assert.equal(server.name, 'oar');
  assert.equal(server.command, '/usr/local/bin/node');
  assert.match(server.args[0], /oar-mcp-server\.mjs$/);
  assert.deepEqual(server.args.slice(1), ['--conversation-id', 'conv-mcp']);
  assert.deepEqual(server.env, [{ name: 'COPILOT_WEB_RELAY_CONFIG', value: '/srv/oar/server/config.json' }]);
  assert.equal('type' in server, false, 'stdio servers carry no transport type');

  // The adapter builds the client itself: the class it gets must already
  // carry the servers into session/new and session/load.
  const Client = handleOptions[0].AcpClientImpl;
  assert.equal(typeof Client, 'function');
  const client = new Client({ command: 'grok', spawnImpl: () => { throw new Error('not spawned in this test'); } });
  assert.deepEqual(client.mcpServers, handleOptions[0].mcpServers);
  await runner.dispose();
});

test('the OAR MCP server gets the notify switch exactly when the worker has it on', async () => {
  const envOf = async (extra) => {
    const { runner, handleOptions } = createMcpRunner({
      env: { COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json', OAR_AGENT_TOKEN: 'fake-agent-token', ...extra },
    });
    await runner.handlePendingPayload({
      message: { id: 'msg-n1', conversationId: 'conv-mcp', text: 'hi', relayMode: 'agent' },
    });
    await runner.dispose();
    return handleOptions[0].mcpServers[0].env;
  };
  assert.deepEqual(await envOf({ OAR_TELEGRAM_NOTIFY: '1' }), [
    { name: 'COPILOT_WEB_RELAY_CONFIG', value: '/srv/oar/server/config.json' },
    { name: 'OAR_TELEGRAM_NOTIFY', value: '1' },
  ]);
  for (const extra of [{}, { OAR_TELEGRAM_NOTIFY: '0' }]) {
    assert.deepEqual(await envOf(extra), [{ name: 'COPILOT_WEB_RELAY_CONFIG', value: '/srv/oar/server/config.json' }]);
  }
});

test('with the MCP server wired in, the preview instruction block is neither looked up nor sent', async () => {
  const { runner, turnOptions, api } = createMcpRunner();
  await runner.handlePendingPayload({
    message: { id: 'msg-m2', conversationId: 'conv-mcp', text: 'show me the app', relayMode: 'agent' },
  });
  assert.doesNotMatch(turnOptions[0].text, /Preview servers/);
  assert.equal(turnOptions[0].text.includes(PREVIEW_TOOL_DESCRIPTION), false);
  assert.match(turnOptions[0].text, /^## Embedding media in replies[\s\S]*show me the app$/);
  assert.equal(api.calls.some((call) => call.path === '/api/previews'), false);
  await runner.dispose();
});

test('with the MCP server wired in, the first prompt names the qualified tool names once', async () => {
  const note = grokOarToolNamesNote();
  assert.ok(note.includes(`\`oar__${PREVIEW_TOOL_NAME}\``));
  assert.ok(note.includes(`\`oar__${REMOTE_RELAY_TOOL_NAME}\``));

  const { runner, turnOptions, api } = createMcpRunner();
  await runner.handlePendingPayload({
    message: { id: 'msg-q1', conversationId: 'conv-mcp', text: 'first', relayMode: 'agent' },
  });
  await runner.handlePendingPayload({
    message: { id: 'msg-q2', conversationId: 'conv-mcp', text: 'second', relayMode: 'agent' },
  });
  assert.ok(turnOptions[0].text.includes(note));
  assert.ok(turnOptions[0].text.endsWith('first'));
  assert.equal(turnOptions[1].text, 'second', 'not repeated on the second prompt');
  assert.equal(api.calls.some((call) => call.path === '/api/remote-relays/summary'), false, 'the relay is not asked');
  await runner.dispose();

  const off = createMcpRunner({ env: { OAR_MCP_SERVER: '0' } });
  await off.runner.handlePendingPayload({
    message: { id: 'msg-q3', conversationId: 'conv-mcp', text: 'first', relayMode: 'agent' },
  });
  assert.equal(off.turnOptions[0].text.includes(`oar__${PREVIEW_TOOL_NAME}`), false, 'absent without the server');
  await off.runner.dispose();
});

test('the tool-names note names relay_tool on the first prompt even when the relay does not answer', async () => {
  const api = async (method, path) => {
    api.calls.push({ method, path });
    if (path === '/api/remote-relays/summary') return new Promise(() => {});
    return { ok: true };
  };
  api.calls = [];
  const { runner, turnOptions } = createMcpRunner({ api });
  for (const [index, text] of ['first', 'second'].entries()) {
    await runner.handlePendingPayload({
      message: { id: `msg-u${index}`, conversationId: 'conv-mcp', text, relayMode: 'agent' },
    });
  }
  assert.ok(turnOptions[0].text.includes(grokOarToolNamesNote()));
  assert.ok(turnOptions[0].text.includes(`\`oar__${REMOTE_RELAY_TOOL_NAME}\``));
  assert.equal(turnOptions[1].text, 'second', 'sent once');
  assert.equal(api.calls.some((call) => call.path === '/api/remote-relays/summary'), false);
  await runner.dispose();
});

test('OAR_MCP_SERVER=0 turns the wiring off and brings the preview block back', async () => {
  const { runner, handleOptions, turnOptions } = createMcpRunner({ env: { OAR_MCP_SERVER: '0' } });
  await runner.handlePendingPayload({
    message: { id: 'msg-m3', conversationId: 'conv-mcp', text: 'show me the app', relayMode: 'agent' },
  });
  assert.equal('mcpServers' in handleOptions[0], false);
  assert.equal('AcpClientImpl' in handleOptions[0], false);
  assert.ok(turnOptions[0].text.includes(PREVIEW_TOOL_DESCRIPTION));
  assert.equal(turnOptions[0].watchdog, null, 'no hold without the MCP server');
  await runner.dispose();
});

test('the inactivity watchdog asks the relay for an in-flight relay_tool call before it fires', async () => {
  let inflight = 1;
  const calls = [];
  const api = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith('/api/remote-relays/inflight')) return { inflight };
    return { ok: true };
  };
  const { runner, turnOptions } = createMcpRunner({ api });
  runner.setTurnCeilingMs(0);
  await runner.handlePendingPayload({
    message: { id: 'msg-m4', conversationId: 'conv-mcp', text: 'wait for linux-test', relayMode: 'agent' },
  });
  const { watchdog } = turnOptions[0];
  assert.equal(watchdog.maxTurnMs, 0, 'the user ceiling still rides along');
  assert.equal(typeof watchdog.holdStall, 'function');

  assert.equal(await watchdog.holdStall(), true, 'a call in flight holds');
  assert.equal(calls.at(-1).method, 'GET');
  assert.equal(calls.at(-1).path, '/api/remote-relays/inflight?conversationId=conv-mcp');
  inflight = 0;
  assert.equal(await watchdog.holdStall(), false, 'nothing in flight: the stall is real');
  await runner.dispose();
});

test('the runner hands its terminal publisher to the agent handle and answers for its tasks', async () => {
  const api = createMockApi();
  const handleOptions = [];
  const stopped = [];
  const publisher = {
    backgroundTaskIds: () => ['term-fixture-1'],
    resync: async () => 'resynced',
    stop: (taskId) => { stopped.push(taskId); return true; },
    flushKeptSettles: async () => 0,
  };
  async function* fakeTurn() {
    yield { channel: 'result', payload: { text: 'done', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' } };
  }
  fakeTurn.cancel = async () => {};
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    oarMcpServer: null,
    taskPublisher: publisher,
    createAgentHandleImpl: async (options) => {
      handleOptions.push(options);
      return { sessionId: 'sess-1', model: 'grok-4.5', client: { off() {}, on() {}, sessionCancel() {} }, async close() {} };
    },
    startGrokTurnImpl: () => fakeTurn(),
  });
  await runner.handlePendingPayload({ message: { id: 'msg-t', conversationId: 'conv-1', text: 'run the tests', relayMode: 'agent', model: 'auto' } });
  assert.equal(handleOptions[0].taskObserver, publisher);
  assert.deepEqual(runner.backgroundTaskIds(), ['term-fixture-1']);
  assert.equal(await runner.resyncBackgroundTasks(), 'resynced');
  assert.equal(runner.stopBackgroundTask('term-fixture-1'), true);
  assert.deepEqual(stopped, ['term-fixture-1']);
  await runner.dispose();

  // Without a publisher nothing is published and nothing breaks.
  const bare = createGrokTurnRunner({ api, sdkSessionId: 'conv-1', cwd: process.cwd(), oarMcpServer: null });
  assert.deepEqual(bare.backgroundTaskIds(), []);
  assert.equal(bare.stopBackgroundTask('term-fixture-1'), false);
});

function grokFolderRunner({ api, cwd, createAgentHandleImpl }) {
  return createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd,
    defaultModel: 'grok-4.5',
    createAgentHandleImpl,
    startGrokTurnImpl: () => { throw new Error('no turn runs without an agent'); },
  });
}

function assertGrokFolderFailure(api, folder) {
  const response = api.calls.find((c) => c.path === '/api/response');
  assert.equal(response?.body.terminalError?.code, 'grok.working-directory-missing');
  assert.equal(response.body.terminalError.message, `The working directory of this conversation no longer exists: ${folder}.`);
  assert.match(response.body.terminalError.guidance || '', /Change CWD/);
  assert.equal(response.body.text, response.body.terminalError.message);
  assert.doesNotMatch(response.body.text, /not found on PATH|Install/);
}

test('a missing working directory fails the Grok turn with the folder, before the CLI is started', async (t) => {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'oar-grok-cwd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gone = nodePath.join(root, 'deleted');
  const api = createMockApi();
  let creates = 0;
  const runner = grokFolderRunner({
    api,
    cwd: gone,
    createAgentHandleImpl: async () => {
      creates += 1;
      throw Object.assign(new Error('spawn grok ENOENT'), { code: 'ENOENT' });
    },
  });

  await runner.handlePendingPayload({ message: { id: 'msg-cwd', conversationId: 'conv-1', text: 'Hello', relayMode: 'agent' } });

  assert.equal(creates, 0, 'nothing is spawned in a folder that is not there');
  assertGrokFolderFailure(api, gone);
});

test('a Grok spawn that fails because the folder went away meanwhile is not a missing CLI', async (t) => {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'oar-grok-cwd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = nodePath.join(root, 'project');
  fs.mkdirSync(folder);
  const api = createMockApi();
  const runner = grokFolderRunner({
    api,
    cwd: folder,
    createAgentHandleImpl: async () => {
      fs.rmSync(folder, { recursive: true, force: true });
      throw Object.assign(new Error('spawn grok ENOENT'), { code: 'ENOENT' });
    },
  });

  await runner.handlePendingPayload({ message: { id: 'msg-cwd', conversationId: 'conv-1', text: 'Hello', relayMode: 'agent' } });

  assertGrokFolderFailure(api, folder);
});

test('a missing Grok CLI in a folder that is there is still a missing CLI', () => {
  assert.equal(classifyGrokError(Object.assign(new Error('spawn grok ENOENT'), { code: 'ENOENT' })).code, 'grok.cli_missing');
});

test('a delivered Grok turn reports its start and its first tool call once each, under its attempt', async () => {
  const api = createMockApi();
  const handle = {
    sessionId: 'sess-1',
    model: 'grok-4.5',
    client: { off() {}, on() {}, sessionCancel() {} },
    async close() {},
  };
  async function* fakeTurn() {
    yield { channel: 'init', payload: { sessionId: 'sess-1', model: 'grok-4.5' } };
    yield { channel: 'activity', payload: { text: 'Tool (execute): ls', subagentRunId: null, toolCall: true } };
    yield { channel: 'activity', payload: { text: 'Tool (execute): ls', subagentRunId: null, toolCall: true } };
    yield { channel: 'stream', payload: { text: 'Done.', done: true, subagentRunId: null } };
    yield { channel: 'result', payload: { text: 'Done.', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' } };
  }
  fakeTurn.cancel = async () => {};
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => handle,
    startGrokTurnImpl: () => fakeTurn(),
  });
  await runner.handlePendingPayload({
    message: { id: 'msg-1', attemptId: 'att-3', conversationId: 'conv-1', text: 'Hello', relayMode: 'agent', model: 'auto' },
  });
  const reports = api.calls.filter((c) => c.path === '/api/turn-started');
  assert.deepEqual(reports.map((c) => c.body), [
    { messageId: 'msg-1', attemptId: 'att-3', conversationId: 'conv-1' },
    { messageId: 'msg-1', attemptId: 'att-3', conversationId: 'conv-1', toolStarted: true },
  ]);
  await runner.dispose();
});

test('an injected turn start reporter receives the delivered turn\'s actions', async () => {
  const api = createMockApi();
  const noted = [];
  const handle = { sessionId: 'sess-1', model: 'grok-4.5', client: { off() {}, on() {}, sessionCancel() {} }, async close() {} };
  async function* fakeTurn() {
    yield { channel: 'activity', payload: { text: 'Tool (read): a', subagentRunId: null, toolCall: true } };
    yield { channel: 'result', payload: { text: 'ok', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' } };
  }
  fakeTurn.cancel = async () => {};
  const runner = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    createAgentHandleImpl: async () => handle,
    startGrokTurnImpl: () => fakeTurn(),
    turnStartReporter: { noteAction: (message, action) => noted.push([message.id, action.channel]) },
  });
  await runner.handlePendingPayload({ message: { id: 'msg-2', conversationId: 'conv-1', text: 'Hi', relayMode: 'agent', model: 'auto' } });
  assert.deepEqual(noted, [['msg-2', 'activity'], ['msg-2', 'result']]);
  assert.equal(api.calls.some((c) => c.path === '/api/turn-started'), false);
  await runner.dispose();
});

// ─── the session's tool selection ────────────────────────────────────────────

const grokTools = (overrides = {}) => ({
  relay_tool: true, preview: true, 'builtin.shell': true, 'builtin.edit': true, 'builtin.read': true,
  'builtin.web': true, 'builtin.subagents': true, 'builtin.skills': true, ...overrides,
});
const grokMessage = (id, text = 'hi') => ({ message: { id, conversationId: 'conv-mcp', text, relayMode: 'agent' } });

test('the tool selection reaches the OAR MCP server as --tools, and the note names only the tools on', async () => {
  const { runner, handleOptions, turnOptions } = createMcpRunner({ getSessionTools: () => grokTools({ preview: false }) });
  await runner.handlePendingPayload(grokMessage('msg-t1'));
  const [server] = handleOptions[0].mcpServers;
  assert.deepEqual(server.args.slice(1), ['--conversation-id', 'conv-mcp', '--tools', 'relay_tool']);
  const note = grokOarToolNamesNote('oar', [REMOTE_RELAY_TOOL_NAME]);
  assert.ok(turnOptions[0].text.includes(note));
  assert.equal(turnOptions[0].text.includes(`oar__${PREVIEW_TOOL_NAME}`), false, 'preview is not named');
  assert.equal(turnOptions[0].text.includes(PREVIEW_TOOL_DESCRIPTION), false, 'nor its HTTP block');
  await runner.dispose();
});

test('with both OAR tools off there is no OAR MCP server, no note and no preview block', async () => {
  const { runner, handleOptions, turnOptions } = createMcpRunner({ getSessionTools: () => grokTools({ preview: false, relay_tool: false }) });
  await runner.handlePendingPayload(grokMessage('msg-t2', 'show me the app'));
  assert.equal('mcpServers' in handleOptions[0], false);
  assert.equal(turnOptions[0].text.includes('oar__'), false);
  assert.equal(turnOptions[0].text.includes(PREVIEW_TOOL_DESCRIPTION), false);
  await runner.dispose();
});

test('a changed selection restarts the CLI on the same session with the new server list; a built-in key alone does not', async () => {
  let tools = grokTools();
  const { runner, handleOptions, turnOptions } = createMcpRunner({ getSessionTools: () => tools });
  await runner.handlePendingPayload(grokMessage('msg-t3', 'first'));
  assert.deepEqual(handleOptions[0].mcpServers[0].args.slice(3), ['--tools', 'relay_tool,preview']);

  tools = grokTools({ 'builtin.edit': false });
  await runner.handlePendingPayload(grokMessage('msg-t4', 'second'));
  assert.equal(handleOptions.length, 1, 'Grok built-ins are not switchable: nothing to restart');

  tools = grokTools({ 'builtin.edit': false, relay_tool: false });
  await runner.handlePendingPayload(grokMessage('msg-t5', 'third'));
  assert.equal(handleOptions.length, 2);
  assert.equal(handleOptions[1].nativeSessionId, 'sess-mcp', 'the same Grok session is loaded');
  assert.deepEqual(handleOptions[1].mcpServers[0].args.slice(3), ['--tools', 'preview']);
  assert.ok(turnOptions[2].text.includes(grokOarToolNamesNote('oar', [PREVIEW_TOOL_NAME])), 'the note again, for the new list');
  await runner.dispose();
});

test('a changed selection closes the old CLI exactly once, before the new one opens', async () => {
  let tools = grokTools();
  const events = [];
  let opened = 0;
  const { runner } = createMcpRunner({
    getSessionTools: () => tools,
    createAgentHandleImpl: async () => {
      opened += 1;
      const n = opened;
      events.push(`open ${n}`);
      return { ...makeHandle('sess-mcp'), close: async () => { events.push(`close ${n}`); } };
    },
  });
  await runner.handlePendingPayload(grokMessage('msg-c1', 'first'));
  tools = grokTools({ preview: false });
  await runner.handlePendingPayload(grokMessage('msg-c2', 'second'));
  await runner.handlePendingPayload(grokMessage('msg-c3', 'third'));
  assert.deepEqual(events, ['open 1', 'close 1', 'open 2'], 'one close, then one open; the same selection keeps the CLI');
  await runner.dispose();
});

// The worker runs only as a process linked to a relay (main() at import), so
// its wiring is pinned by its text: the launch map from OAR_SESSION_TOOLS,
// the runner reading the live variable, and each delivery's map taken before
// the turn is handed on.
test('the worker hands the runner its tool selection: OAR_SESSION_TOOLS at launch, then each delivery before its turn', () => {
  const source = fs.readFileSync(new URL('./grok-session-worker.mjs', import.meta.url), 'utf8');
  assert.match(source, /\n\s+let sessionTools = sessionToolsFromEnv\(process\.env\);\n/);
  assert.match(source, /\n\s+getSessionTools: \(\) => sessionTools,\n/);
  assert.match(source, /onDeliver: async \(pending, reason\) => \{[\s\S]*?\n\s+sessionTools = resolveDeliveredSessionTools\(sessionTools, pending\?\.settings\);\n\s+try \{\n\s+return await turnRunner\.handlePendingPayload\(pending\);/);
  assert.equal(source.match(/sessionTools = /g).length, 2, 'set at launch and on delivery, nowhere else');
});