import test from 'node:test';
import assert from 'node:assert/strict';

import { registerMessagesRoutes } from './messages-routes.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { createSessionWorkerSupervisor } from '../services/session-worker-supervisor-service.mjs';

// The session list's health of a session whose turns keep failing, driven
// through /api/response: two terminal failures in a row hold the error state,
// and the next answered turn ends it.

const SESSION_ID = 'session-turn-health';

function recordingStmts(explicit = {}) {
  return new Proxy({ ...explicit }, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      obj[prop] = { run: () => ({ changes: 1 }), get: () => null, all: () => [] };
      return obj[prop];
    },
  });
}

function makeRoute({ supervisor, registry }) {
  const queueRow = {
    id: 'q-1',
    conversation_id: 'conv-1',
    status: 'processing',
    relay_mode: 'agent',
    model: 'claude-beta-4',
    retry_count: 0,
    owner_sdk_session_id: SESSION_ID,
  };
  const stmts = recordingStmts({
    findQById: { get: () => ({ ...queueRow }) },
    getRuntimeSessionByConversation: { get: () => ({ provider_type: 'github' }) },
    getRuntimeSessionBySdkSessionId: { get: () => null },
    getConvAnyStatus: { get: () => ({ id: 'conv-1', status: 'active', sdk_session_id: 'conv-1' }) },
    findPendingQuestionByMessage: { get: () => null },
    findRecentlyAnsweredQuestionByMessage: { get: () => null },
  });
  let uuidCounter = 0;
  const deps = {
    auth: (_req, _res, next) => next(),
    uuidv4: () => `test-uuid-${++uuidCounter}`,
    ts: () => '12:00:00',
    db: {
      transaction: (fn) => (...args) => fn(...args),
      prepare: () => ({ run: () => ({ changes: 1 }), get: () => null, all: () => [] }),
    },
    stmts,
    io: { emit: () => {} },
    touchCli: () => {},
    normalizeRelayMode: (value) => String(value || '').trim().toLowerCase() || null,
    DEFAULT_RELAY_MODE: 'default',
    DEFAULT_MODEL: 'gpt-5',
    MAX_UPLOAD_BYTES: 1024 * 1024,
    normalizeAttachments: () => [],
    collectReferenceAttachmentsFromText: () => ({ attachments: [] }),
    mergeMessageAttachments: (left, right) => [...(left || []), ...(right || [])],
    resolveRequestedModel: () => ({ ok: false, error: 'unsupported', available: [] }),
    getOpenAIProviderSettings: () => ({ configured: false, enabled: false, model: '', models: [] }),
    getCursorProviderSettings: () => ({ enabled: false, model: '', models: [] }),
    readSessionTranscriptMessages: () => [],
    resolveSessionStateRoot: () => '/home/dev/state',
    ensureSessionId: () => 'session-1',
    relayActivityForResponse: () => [],
    relayActivityForQueueMessage: () => [],
    relayThoughtsForResponse: () => [],
    relayThoughtsForQueueMessage: () => [],
    sanitizeActivityText: (value) => String(value || ''),
    hydrateAttachment: (attachment) => attachment,
    parseAttachments: () => [],
    inFlightStateForConversation: () => null,
    emitToClientsExceptSessionId: () => {},
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    backgroundTaskStore: null,
    sessionWorkerRegistry: registry,
    sessionWorkerSupervisor: supervisor,
    pushDispatchService: null,
    runtimeState: {},
    config: {},
  };
  let handler = null;
  const app = {
    post(registeredPath, ...handlers) {
      if (registeredPath === '/api/response') handler = handlers[handlers.length - 1];
    },
    get() {}, patch() {}, delete() {}, put() {}, use() {},
  };
  registerMessagesRoutes(app, deps);
  assert.ok(handler, '/api/response should be registered');
  return async (body) => {
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    await handler({ body, headers: {}, query: {} }, res);
    return captured;
  };
}

test('a session with failed turns in a row turns healthy again once a turn is answered through /api/response', async () => {
  const registry = createSessionWorkerRegistry();
  registry.upsertWorker({ sdkSessionId: SESSION_ID, workerId: 'worker-1', pid: 4545, status: 'ready' });
  let nowMs = 80_000;
  const supervisor = createSessionWorkerSupervisor({
    registry,
    now: () => nowMs,
    isPidAlive: () => true,
    degradedRecoveryGraceMs: 1_000,
    setTimeoutImpl: () => null,
  });
  const postResponse = makeRoute({ supervisor, registry });
  const stateAfterGrace = () => {
    supervisor.getLifecycleState(SESSION_ID);
    nowMs += 1_500;
    return supervisor.getLifecycleState(SESSION_ID);
  };
  const failTurn = async () => {
    const { status, body } = await postResponse({
      messageId: 'q-1',
      conversationId: 'conv-1',
      terminalError: {
        code: 'error_during_execution',
        stableCode: 'claude.error_during_execution',
        message: 'The turn ended with an error.',
      },
    });
    assert.equal(status, 200);
    assert.equal(body.terminal, true);
    supervisor.markIdle(SESSION_ID, 0);
  };

  await failTurn();
  await failTurn();
  assert.equal(stateAfterGrace().uiState, 'yellow', 'two failed turns in a row hold the error state');

  const { status } = await postResponse({
    messageId: 'q-1', conversationId: 'conv-1', text: 'answered on the new model', model: 'claude-beta-4', mode: 'agent',
  });
  assert.equal(status, 200);
  assert.equal(stateAfterGrace().uiState, 'green', 'the answered turn ends the failure streak');
});
