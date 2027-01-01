// POST /api/conversation/bootstrap for a Qwen Image chat (QWEN-6): asked for
// by name (`qwen` or `qwen-image`), placed before the Claude, Cursor, Grok,
// DeepSeek and Copilot chain, bound as provider `qwen` on a Qwen image
// model; refused while Qwen is off or not set up (QWEN_NOT_CONFIGURED), and
// for any other model (QWEN_IMAGE_MODEL_REQUIRED). No network.
import test from 'node:test';
import assert from 'node:assert/strict';

import { fakeSessionWorkerSupervisor } from '../feature-flags-test-harness.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';

function createMockApp() {
  const routes = new Map();
  return {
    routes,
    get(path, ...handlers) {
      routes.set(`GET ${path}`, handlers);
    },
    post(path, ...handlers) {
      routes.set(`POST ${path}`, handlers);
    },
    patch(path, ...handlers) {
      routes.set(`PATCH ${path}`, handlers);
    },
    put(path, ...handlers) {
      routes.set(`PUT ${path}`, handlers);
    },
    delete(path, ...handlers) {
      routes.set(`DELETE ${path}`, handlers);
    },
  };
}

function createMockDb(preparedRuns = []) {
  return {
    prepare(sql) {
      return {
        run(...args) {
          preparedRuns.push({ sql: String(sql || '').replace(/\s+/g, ' ').trim(), args });
        },
        get() {
          return null;
        },
        all() {
          return [];
        },
      };
    },
    transaction(fn) {
      return (...args) => {
        const result = fn(...args);
        // better-sqlite3 refuses a promise-returning transaction body; without
        // this the tests would keep passing after an await slipped in.
        if (result && typeof result.then === 'function') {
          throw new TypeError('Transaction function cannot return a promise');
        }
        return result;
      };
    },
  };
}

function createBootstrapHarness({ qwenSettings = { configured: true, ready: true, enabled: true }, copilotEnabled = true } = {}) {
  const app = createMockApp();
  const preparedRuns = [];
  const db = createMockDb(preparedRuns);
  const bindingCalls = [];
  const modelState = {
    models: ['auto', 'gpt-5.4-mini'],
    currentModel: 'gpt-5.4-mini',
    defaultModel: 'gpt-5.4-mini',
    reasoningByModel: { 'gpt-5.4-mini': ['none'] },
    providersByModel: { 'gpt-5.4-mini': ['github-copilot'] },
    modelMetadataByModel: {},
  };
  const off = { configured: false, enabled: false, model: '', models: [] };
  const deps = {
    auth: (_req, _res, next) => next(),
    io: { emit() {} },
    db,
    stmts: { getConvAnyStatus: { get: () => null }, insertConv: { run: () => {} } },
    runtimeState: {},
    config: {},
    parseAttachments: () => [],
    hydrateAttachment: (value) => value,
    relayActivityForResponse: () => [],
    relayThoughtsForResponse: () => [],
    buildContextResponseText: () => '',
    readContextFromSessionEvents: () => ({}),
    inFlightStateForConversation: () => null,
    createCompactedConversation: () => null,
    collectOrphanedUploadsFromConversation: () => [],
    deleteOrphanedUploads: () => ({ deletedCount: 0 }),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0, parkedCount: 0 }),
    getModelCatalogState: () => modelState,
    updateModelCatalog: () => modelState,
    listModelVariantRows: () => [],
    refreshModelVariantCatalogFromCli: async () => modelState,
    setEnabledModelVariants: () => modelState,
    SUPPORTED_REASONING_EFFORTS: ['none', 'low', 'medium'],
    buildRelayReadyBannerData: () => ({}),
    workspaceRootPayload: () => ({}),
    setWorkspaceRoot: () => ({ changed: false }),
    setDefaultSessionWorkspaceRootPath: () => ({ changed: false }),
    getOpenAIProviderSettings: () => off,
    setOpenAIProviderSettings: () => ({ ok: true, ...off }),
    refreshOpenAIProviderModels: async () => ({ ok: true, models: [], error: null }),
    getClaudeProviderSettings: () => off,
    setClaudeProviderSettings: () => ({ ok: true, ...off }),
    refreshClaudeProviderModels: async () => ({ ok: true, models: [], error: null }),
    getCursorProviderSettings: () => off,
    setCursorProviderSettings: () => ({ ok: true, ...off }),
    refreshCursorProviderModels: async () => ({ ok: true, models: [], error: null }),
    getGrokProviderSettings: () => off,
    setGrokProviderSettings: () => ({ ok: true, ...off }),
    refreshGrokProviderModels: async () => ({ ok: true, models: [], error: null }),
    // A stand-in of qwen-provider-settings.mjs; the key never leaves it.
    qwenSettingsService: { getSettings: () => ({ provider: 'qwen', apiKey: 'fake-qwen-key-0000', ...qwenSettings }) },
    isCopilotEnabled: () => copilotEnabled,
    resolveConversationWorkspaceState: () => ({}),
    updateConversationConfiguredWorkspaceRoot: () => ({ changed: false }),
    learnConversationWorkspaceRoot: () => ({ learned: false }),
    consumePendingSessionCwd: () => null,
    processingTimeoutMs: 0,
    localhostOnly: false,
    listenHost: '127.0.0.1',
    ensureSessionId: () => true,
    markCliOffline: () => {},
    fetchUsageSummary: (_cb) => {},
    ensureRuntimeSessionBinding: (conversationId, model, now, sdkSessionId, options) => {
      bindingCalls.push({ conversationId, model, options });
      return { id: 'runtime-session-1', provider_type: options?.providerType, provider_model: options?.providerModel };
    },
    bootstrapRuntimeSessionBindings: () => ({ ok: true }),
    configuredConversationSessionMode: 'conversation-bound',
    SUPPORTED_RELAY_MODES: ['agent'],
    DEFAULT_RELAY_MODE: 'agent',
    SUPPORTED_CONVERSATION_SESSION_MODES: ['conversation-bound'],
    DEFAULT_CONVERSATION_SESSION_MODE: 'conversation-bound',
    DEFAULT_MODEL: 'gpt-5.4-mini',
    remotePath: () => null,
    sessionWorkerSupervisor: fakeSessionWorkerSupervisor(),
    sessionWorkerRegistry: null,
    resolveSessionStateRoot: () => null,
  };
  registerSessionsRoutes(app, deps);
  return { app, bindingCalls, preparedRuns };
}

async function callBootstrap(app, body) {
  const handlers = app.routes.get('POST /api/conversation/bootstrap');
  assert.ok(handlers, 'bootstrap route should be registered');
  const response = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    setHeader() {},
    set() {},
  };
  for (const handler of handlers) {
    let nextCalled = false;
    await handler({ headers: {}, body, query: {}, params: {} }, response, () => { nextCalled = true; });
    if (!nextCalled) break;
  }
  return response;
}

test('a Qwen Image chat is bound as provider qwen on its image model, by either name, with no effort', async () => {
  for (const providerType of ['qwen', 'qwen-image']) {
    const { app, bindingCalls } = createBootstrapHarness();
    const response = await callBootstrap(app, { providerType, model: 'qwen-image-3.5', title: 'Posters' });
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    assert.equal(bindingCalls.length, 1);
    assert.equal(bindingCalls[0].model, 'qwen-image-3.5');
    assert.equal(bindingCalls[0].options.providerType, 'qwen');
    assert.equal(bindingCalls[0].options.providerModel, 'qwen-image-3.5');
  }
});

test('a Qwen chat is never read as a Copilot chat: Copilot switched off does not refuse it', async () => {
  const { app, bindingCalls } = createBootstrapHarness({ copilotEnabled: false });
  const response = await callBootstrap(app, { providerType: 'qwen', model: 'qwen-image-3.5' });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(bindingCalls[0].options.providerType, 'qwen');
});

test('Qwen off, without a key or without a workspace: QWEN_NOT_CONFIGURED, nothing bound', async () => {
  const cases = [
    [{ configured: true, ready: true, enabled: false }, /switched off for new conversations \(Settings → Providers → Qwen Image\)/],
    [{ configured: true, ready: false, enabled: false }, /no workspace id saved/],
    [{ configured: false, ready: false, enabled: false }, /API key is not configured/],
  ];
  for (const [qwenSettings, words] of cases) {
    const { app, bindingCalls } = createBootstrapHarness({ qwenSettings });
    const response = await callBootstrap(app, { providerType: 'qwen', model: 'qwen-image-3.5' });
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.code, 'QWEN_NOT_CONFIGURED');
    assert.match(response.body.error, words);
    assert.equal(JSON.stringify(response.body).includes('fake-qwen-key'), false);
    assert.equal(bindingCalls.length, 0);
  }
});

test('a Qwen chat on another model, on none or on auto is refused with the Qwen models', async () => {
  const { app, bindingCalls } = createBootstrapHarness();
  const wrong = await callBootstrap(app, { providerType: 'qwen', model: 'gpt-image-2' });
  assert.equal(wrong.statusCode, 400);
  assert.equal(wrong.body.code, 'QWEN_IMAGE_MODEL_REQUIRED');
  assert.match(wrong.body.error, /requires a Qwen image model \(received "gpt-image-2"\)/);
  assert.deepEqual(wrong.body.supportedModels, ['qwen-image-3.5']);
  for (const model of [undefined, 'auto']) {
    const none = await callBootstrap(app, { providerType: 'qwen', ...(model ? { model } : {}) });
    assert.equal(none.statusCode, 400);
    assert.equal(none.body.code, 'MODEL_REQUIRED');
    assert.deepEqual(none.body.supportedModels, ['qwen-image-3.5']);
  }
  assert.equal(bindingCalls.length, 0);
});
