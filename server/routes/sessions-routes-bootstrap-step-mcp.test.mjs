import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { writeToolsDefaults } from '../services/session-tools-service.mjs';
import { OWNER_PRINCIPAL, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';

// A pipeline step's MCP servers through POST /api/conversation/bootstrap
// against the REAL schema: the route stores the step's keys over the
// defaults, writes its allow-lists, and turns every server off for a session
// held to step_result that names none. Server names are invented.

const STAMP = '2026-12-01T10:00:00.000Z';
const MODEL = 'claude-sonnet-5';
const INTERNAL = { kind: 'internal' };

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  for (const name of ['docs', 'wiki', 'always']) {
    db.prepare(`INSERT INTO mcp_servers (name, transport, created_at, updated_at) VALUES (?, 'http', ?, ?)`).run(name, STAMP, STAMP);
  }
  // The owner's defaults turn `always` on for every new session.
  writeToolsDefaults(db, { global: { 'mcp.always': true } });
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const app = createMockApp();
  const claudeSettings = { configured: true, enabled: true, model: MODEL, models: [MODEL] };
  const off = (model) => ({ configured: false, enabled: false, model, models: [] });
  const deps = {
    auth: (_req, _res, next) => next(),
    io: { emit() {} },
    db,
    stmts,
    runtimeState: {},
    config: {},
    parseAttachments: () => [],
    hydrateAttachment: (v) => v,
    relayActivityForResponse: () => [],
    relayThoughtsForResponse: () => [],
    buildContextResponseText: () => '',
    readContextFromSessionEvents: () => [],
    inFlightStateForConversation: () => null,
    createCompactedConversation: () => null,
    collectOrphanedUploadsFromConversation: () => [],
    deleteOrphanedUploads: () => ({ deletedCount: 0 }),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    getModelCatalogState: () => ({ models: ['gpt-5.4-mini'], currentModel: 'gpt-5.4-mini', defaultModel: 'gpt-5.4-mini', reasoningByModel: {}, providersByModel: {} }),
    updateModelCatalog: () => ({}),
    listModelVariantRows: () => [],
    refreshModelVariantCatalogFromCli: async () => ({}),
    setEnabledModelVariants: () => ({}),
    SUPPORTED_REASONING_EFFORTS: ['none', 'low', 'medium', 'high'],
    buildRelayReadyBannerData: () => ({}),
    workspaceRootPayload: () => ({ recentWorkspaceRoots: [] }),
    setWorkspaceRoot: () => ({ changed: false }),
    setDefaultSessionWorkspaceRootPath: () => ({ changed: false }),
    getOpenAIProviderSettings: () => off('gpt-4o'),
    setOpenAIProviderSettings: () => ({ ok: true }),
    refreshOpenAIProviderModels: async () => ({ ok: true, models: [], error: null }),
    getClaudeProviderSettings: () => claudeSettings,
    setClaudeProviderSettings: () => ({ ok: true }),
    refreshClaudeProviderModels: async () => ({ ok: true, models: [MODEL], error: null }),
    getCursorProviderSettings: () => off('composer-2.5'),
    setCursorProviderSettings: () => ({ ok: true }),
    refreshCursorProviderModels: async () => ({ ok: true, models: [], error: null }),
    resolveConversationWorkspaceState: () => ({}),
    updateConversationConfiguredWorkspaceRoot: () => ({ ok: true, state: {} }),
    learnConversationWorkspaceRoot: () => ({ learned: false }),
    consumePendingSessionCwd: () => null,
    getPendingSessionCwd: () => null,
    workspaceRootAllowList: [],
    processingTimeoutMs: 0,
    localhostOnly: false,
    listenHost: '127.0.0.1',
    ensureSessionId: () => 'client-1',
    markCliOffline: () => {},
    fetchUsageSummary: () => {},
    ensureRuntimeSessionBinding: () => ({ id: 'runtime-session-1' }),
    bootstrapRuntimeSessionBindings: () => ({ ok: true }),
    configuredConversationSessionMode: 'conversation-bound',
    SUPPORTED_RELAY_MODES: ['agent'],
    DEFAULT_RELAY_MODE: 'agent',
    SUPPORTED_CONVERSATION_SESSION_MODES: ['conversation-bound'],
    DEFAULT_CONVERSATION_SESSION_MODE: 'conversation-bound',
    DEFAULT_MODEL: 'gpt-5.4-mini',
    remotePath: () => null,
    resolveSessionStateRoot: () => null,
    sessionWorkerRegistry: createSessionWorkerRegistry(),
    sessionWorkerSupervisor: {
      getWorkerState: () => null,
      markIdle: () => {},
      getLifecycleState: () => null,
      snapshot: () => null,
      clearRestartSchedule: () => {},
      ensureWorker: async () => ({ ok: true, worker: { pid: 9999 }, lifecycle: {} }),
    },
  };
  registerSessionsRoutes(app, deps);

  const bootstrap = async (body, principal = INTERNAL) => {
    const handler = app.routes.get('POST /api/conversation/bootstrap');
    assert.ok(handler, 'bootstrap route should be registered');
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      set() { return res; },
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const req = withPrincipal({ body: { title: 'Step', relayMode: 'agent', providerType: 'claude', model: MODEL, ...body }, headers: {}, query: {}, params: {}, socket: {} }, principal);
    await handler(req, res);
    assert.equal(captured.status, 200, JSON.stringify(captured.body));
    return captured.body.conversationId;
  };
  const row = (id) => db.prepare('SELECT tools_json, tools_policy, mcp_tools_json FROM conversations WHERE id = ?').get(id);
  const mcpOf = (id) => Object.fromEntries(Object.entries(JSON.parse(row(id).tools_json || '{}')).filter(([key]) => key.startsWith('mcp.')));
  return { db, bootstrap, row, mcpOf };
}

test('a step that names its servers: exactly those on (the default-on one off), allow-lists stored', async () => {
  const fx = setup();
  try {
    const id = await fx.bootstrap({ stepMcp: ['wiki', { server: 'docs', tools: ['search', 'fetch'] }] });
    assert.deepEqual(fx.mcpOf(id), { 'mcp.always': false, 'mcp.docs': true, 'mcp.wiki': true });
    assert.deepEqual(JSON.parse(fx.row(id).mcp_tools_json), { docs: { tools: ['fetch', 'search'] } });
  } finally {
    fx.db.close();
  }
});

test('a session held to step_result that names no servers: every server off, a default-on one too', async () => {
  const fx = setup();
  try {
    for (const toolsPolicy of ['none', 'decision']) {
      const id = await fx.bootstrap({ toolsPolicy });
      assert.equal(fx.row(id).tools_policy, toolsPolicy);
      assert.deepEqual(fx.mcpOf(id), { 'mcp.always': false, 'mcp.docs': false, 'mcp.wiki': false }, toolsPolicy);
      assert.equal(fx.row(id).mcp_tools_json, null);
    }
  } finally {
    fx.db.close();
  }
});

test('stepMcp and toolsPolicy from the owner are ignored: the defaults stand', async () => {
  const fx = setup();
  try {
    const plain = await fx.bootstrap({}, OWNER_PRINCIPAL);
    assert.deepEqual(fx.mcpOf(plain), { 'mcp.always': true }, 'the owner\'s default-on server');
    const asked = await fx.bootstrap({ stepMcp: ['docs'], toolsPolicy: 'none' }, OWNER_PRINCIPAL);
    assert.deepEqual(fx.mcpOf(asked), { 'mcp.always': true });
    assert.equal(fx.row(asked).tools_policy, '');
    assert.equal(fx.row(asked).mcp_tools_json, null);
  } finally {
    fx.db.close();
  }
});
