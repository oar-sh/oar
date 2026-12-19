import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';

// The pipeline pill's facts (`pipelineActive`, pipeline-active-sessions.mjs)
// in the answers the browser reads: GET /api/conversations and a
// conversation's detail, through the real routes over a real schema.

const at = (n) => new Date(Date.UTC(2026, 2, 1) + n * 1000).toISOString();
const WORKING = 'conv-working';
const IDLE = 'conv-idle';

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => {
    routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  };
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createQuestionRepository(db) };
  for (const [id, title, n] of [[WORKING, 'Sheet drawer', 1], [IDLE, 'Notes', 0]]) {
    db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run(id, title, id, at(n), at(n));
  }
  db.prepare(`INSERT INTO pipelines (id, key, title, text_md, created_at, updated_at) VALUES ('ppl-render', 'render', 'Render sheets', '', ?, ?)`).run(at(0), at(0));
  db.prepare(`INSERT INTO pipeline_runs (id, pipeline_id, seq, rev, state, created_at, updated_at) VALUES ('run-live', 'ppl-render', 4, 1, 'running', ?, ?)`).run(at(2), at(2));
  db.prepare(`INSERT INTO pipeline_steps (id, run_id, segment, attempt, rev, state, conversation_id, created_at, updated_at) VALUES ('step-1', 'run-live', 'draw', 1, 1, 'running', ?, ?, ?)`).run(WORKING, at(3), at(3));
  const app = createMockApp();
  registerSessionsRoutes(app, {
    auth: (_req, _res, next) => next(),
    io: { emit() {} },
    db,
    stmts,
    runtimeState: {},
    config: {},
    parseAttachments: (raw) => {
      try { return raw ? JSON.parse(raw) : []; } catch { return []; }
    },
    hydrateAttachment: (v) => v,
    relayActivityForResponse: () => [],
    relayThoughtsForResponse: () => [],
    subagentRunsForResponse: () => [],
    workflowRunsForResponse: () => [],
    previewCardsForResponse: () => [],
    buildContextResponseText: () => '',
    readContextFromSessionEvents: () => [],
    inFlightStateForConversation: () => null,
    createCompactedConversation: () => null,
    collectOrphanedUploadsFromConversation: () => [],
    deleteOrphanedUploads: () => ({ deletedCount: 0 }),
    queueCounts: () => ({ pending: 0, processing: 0 }),
    getModelCatalogState: () => ({}),
    updateModelCatalog: () => ({}),
    listModelVariantRows: () => [],
    refreshModelVariantCatalogFromCli: async () => ({}),
    setEnabledModelVariants: () => ({}),
    SUPPORTED_REASONING_EFFORTS: ['none', 'low', 'medium', 'high'],
    buildRelayReadyBannerData: () => ({}),
    workspaceRootPayload: () => ({ recentWorkspaceRoots: [] }),
    setWorkspaceRoot: () => ({ changed: false }),
    setDefaultSessionWorkspaceRootPath: () => ({ changed: false }),
    resolveConversationWorkspaceState: () => null,
    updateConversationConfiguredWorkspaceRoot: () => ({ ok: true }),
    learnConversationWorkspaceRoot: () => ({ ok: true }),
    consumePendingSessionCwd: () => null,
    getPendingSessionCwd: () => null,
    workspaceRootAllowList: [],
    processingTimeoutMs: 0,
    localhostOnly: false,
    listenHost: '127.0.0.1',
    ensureSessionId: () => true,
    markCliOffline: () => {},
    fetchUsageSummary: () => {},
    readSessionTranscriptMessages: () => [],
    ensureRuntimeSessionBinding: () => ({ ok: true }),
    bootstrapRuntimeSessionBindings: () => ({ ok: true }),
    configuredConversationSessionMode: 'conversation-bound',
    SUPPORTED_RELAY_MODES: ['agent', 'plan'],
    DEFAULT_RELAY_MODE: 'agent',
    SUPPORTED_CONVERSATION_SESSION_MODES: ['conversation-bound'],
    DEFAULT_CONVERSATION_SESSION_MODE: 'conversation-bound',
    DEFAULT_MODEL: 'gpt-5.4-mini',
    remotePath: '',
    resolveSessionStateRoot: () => null,
    sessionWorkerRegistry: createSessionWorkerRegistry(),
    sessionHistoryRefreshService: {
      evaluateRefreshIdleState: () => ({ idle: true }),
      replaceRetrievableHistory: () => {},
    },
    statusEventService: { recordSharedAccess: () => ({ event: null }) },
  });
  const call = async (route, { params = {}, query = {} } = {}) => {
    const handler = app.routes.get(route);
    assert.ok(handler, route);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      set() { return res; },
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    await handler({ body: {}, headers: {}, query, params, socket: {}, protocol: 'http', get: () => 'relay.example.test' }, res);
    return captured;
  };
  return { db, call };
}

const LIVE = [{ pipelineId: 'ppl-render', pipelineKey: 'render', title: 'Render sheets', runId: 'run-live', run: 4 }];

test('GET /api/conversations: a session working for a run carries pipelineActive, another null', async () => {
  const { call } = setup();
  const answer = await call('GET /api/conversations');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const byId = Object.fromEntries(answer.body.conversations.map((row) => [row.id, row]));
  assert.deepEqual(byId[WORKING].pipelineActive, LIVE);
  assert.equal(byId[IDLE].pipelineActive, null);
});

test('a conversation\'s detail carries pipelineActive; an ended run leaves it null', async () => {
  const { db, call } = setup();
  const working = await call('GET /api/conversation/:id', { params: { id: WORKING } });
  assert.equal(working.status, 200, JSON.stringify(working.body));
  assert.deepEqual(working.body.pipelineActive, LIVE);
  db.prepare(`UPDATE pipeline_runs SET state = 'succeeded' WHERE id = 'run-live'`).run();
  const after = await call('GET /api/conversation/:id', { params: { id: WORKING } });
  assert.equal(after.body.pipelineActive, null);
});
