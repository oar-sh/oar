import test from 'node:test';
import assert from 'node:assert/strict';

import { registerSessionsRoutes } from './sessions-routes.mjs';
import { GEMINI_PLAN_REFRESH_SIGNED_OUT, buildModelVariantCatalogPayload } from './model-routes.mjs';
import { modelDiscoveryFailureNotices } from '../public/app/model-refresh-ui.mjs';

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

function createMockDb() {
  const noopStmt = {
    run() {},
    get() {
      return null;
    },
    all() {
      return [];
    },
  };
  return {
    prepare() {
      return noopStmt;
    },
    transaction(fn) {
      return (...args) => fn(...args);
    },
  };
}

function createRuntimeDeps({
  rows,
  modelState,
  onRefresh,
  openAISettings = { configured: false, enabled: false, model: 'gpt-4o', models: [] },
  onOpenAIRefresh = async () => ({ ok: true, models: [], error: null }),
  onSetOpenAISettings = () => ({ ok: true, configured: false, enabled: false, model: 'gpt-4o' }),
  onReconcileOpenAIConversations = async () => ({
    updatedUnstartedConversations: 0,
    skippedStartedConversations: 0,
    skippedActiveQueueConversations: 0,
    failedConversations: [],
  }),
  extraDeps = {},
}) {
  const app = createMockApp();
  const db = createMockDb();
  const ioEvents = [];
  const io = {
    emit(event, payload) {
      ioEvents.push({ event, payload });
    },
  };
  const auth = (_req, _res, next) => next();
  const ensureSessionId = () => true;
  const deps = {
    auth,
    io,
    db,
    stmts: {},
    runtimeState: {},
    config: {},
    parseAttachments: () => [],
    hydrateAttachment: (value) => value,
    relayActivityForResponse: () => [],
    relayThoughtsForResponse: () => [],
    buildContextResponseText: () => '',
    readContextFromSessionEvents: () => [],
    inFlightStateForConversation: () => null,
    createCompactedConversation: () => null,
    collectOrphanedUploadsFromConversation: () => [],
    deleteOrphanedUploads: () => ({ deletedCount: 0 }),
    queueCounts: () => ({ pending: 0, processing: 0 }),
    getModelCatalogState: () => modelState.current,
    updateModelCatalog: (next) => {
      modelState.current = { ...modelState.current, ...next };
      return modelState.current;
    },
    listModelVariantRows: () => rows.current.slice(),
    refreshModelVariantCatalogFromCli: async () => {
      await onRefresh();
      return modelState.current;
    },
    getOpenAIProviderSettings: () => openAISettings,
    setOpenAIProviderSettings: onSetOpenAISettings,
    reconcileUnstartedConversationProviders: onReconcileOpenAIConversations,
    refreshOpenAIProviderModels: onOpenAIRefresh,
    setEnabledModelVariants: () => modelState.current,
    SUPPORTED_REASONING_EFFORTS: ['none', 'low', 'medium'],
    buildRelayReadyBannerData: () => ({}),
    workspaceRootPayload: () => null,
    setWorkspaceRoot: () => ({ changed: false }),
    setDefaultSessionWorkspaceRootPath: () => ({ changed: false }),
    resolveConversationWorkspaceState: () => ({}),
    updateConversationConfiguredWorkspaceRoot: () => ({ changed: false }),
    learnConversationWorkspaceRoot: () => ({ learned: false }),
    consumePendingSessionCwd: () => null,
    processingTimeoutMs: 0,
    localhostOnly: false,
    listenHost: '127.0.0.1',
    ensureSessionId,
    markCliOffline: () => {},
    fetchUsageSummary: (_cb) => {},
    readSessionTranscriptMessages: () => [],
    ensureRuntimeSessionBinding: () => ({ ok: true }),
    bootstrapRuntimeSessionBindings: () => ({ ok: true }),
    configuredConversationSessionMode: 'conversation-bound',
    SUPPORTED_RELAY_MODES: ['agent'],
    DEFAULT_RELAY_MODE: 'agent',
    SUPPORTED_CONVERSATION_SESSION_MODES: ['conversation-bound'],
    DEFAULT_CONVERSATION_SESSION_MODE: 'conversation-bound',
    DEFAULT_MODEL: 'gpt-5.4-mini',
    remotePath: () => null,
    sessionWorkerSupervisor: null,
    sessionWorkerRegistry: null,
    resolveSessionStateRoot: () => null,
    ...extraDeps,
  };
  registerSessionsRoutes(app, deps);
  return { app, ioEvents };
}

async function callRoute(handlers, req = {}) {
  const response = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  for (const handler of handlers) {
    let nextCalled = false;
    await handler(
      req,
      response,
      () => {
        nextCalled = true;
      },
    );
    if (!nextCalled) break;
  }
  return response;
}

test('POST /api/settings/openai returns 409 when key removal is blocked by active sessions', async () => {
  const rows = { current: [] };
  const modelState = {
    current: {
      models: ['gpt-5.4'],
      currentModel: 'gpt-5.4',
      defaultModel: 'gpt-5.4',
      source: 'rpc-snapshot',
      refreshedAt: '2026-06-24T00:00:00.000Z',
      warning: null,
      error: null,
    },
  };
  const { app } = createRuntimeDeps({
    rows,
    modelState,
    onRefresh: async () => {},
    onSetOpenAISettings: () => ({
      ok: false,
      code: 'openai-key-removal-blocked',
      error: 'Cannot remove OpenAI API key while active OpenAI conversation(s) still exist.',
      activeConversationCount: 2,
      startedConversationCount: 2,
      activeQueueConversationCount: 1,
    }),
  });

  const response = await callRoute(app.routes.get('POST /api/settings/openai'), {
    headers: {},
    body: { remove: true, model: 'gpt-4o' },
    query: {},
    params: {},
  });

  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, 'openai-key-removal-blocked');
  assert.equal(response.body.activeConversationCount, 2);
  assert.equal(response.body.startedConversationCount, 2);
  assert.equal(response.body.activeQueueConversationCount, 1);
});

test('POST /api/settings/openai does not rebind existing conversations when settings change', async () => {
  const rows = { current: [] };
  const modelState = {
    current: {
      models: ['gpt-5.4'],
      currentModel: 'gpt-5.4',
      defaultModel: 'gpt-5.4',
    },
  };
  let reconciliationCalls = 0;
  const settings = {
    configured: true,
    enabled: true,
    model: 'gpt-5.4-mini',
    models: ['gpt-5.4-mini'],
  };
  const { app } = createRuntimeDeps({
    rows,
    modelState,
    openAISettings: settings,
    onRefresh: async () => {},
    onSetOpenAISettings: () => ({ ok: true, ...settings }),
    onReconcileOpenAIConversations: async () => {
      reconciliationCalls += 1;
      return {};
    },
  });

  const response = await callRoute(app.routes.get('POST /api/settings/openai'), {
    headers: {},
    body: { enabled: true, model: 'gpt-5.4-mini' },
    query: {},
    params: {},
  });

  assert.equal(response.statusCode, 200);
  assert.equal(reconciliationCalls, 0);
  assert.equal('reconciliation' in response.body, false);
});

test('POST /api/settings/openai moves no empty OpenAI conversation when the key is removed', async () => {
  const rows = { current: [] };
  const modelState = {
    current: {
      models: ['gpt-5.4'],
      currentModel: 'gpt-5.4',
      defaultModel: 'gpt-5.4',
    },
  };
  let reconciliationCalls = 0;
  const disabledSettings = {
    configured: false,
    enabled: false,
    model: 'gpt-5.4-mini',
    models: [],
  };
  const { app } = createRuntimeDeps({
    rows,
    modelState,
    openAISettings: disabledSettings,
    onRefresh: async () => {},
    onSetOpenAISettings: () => ({ ok: true, ...disabledSettings }),
    onReconcileOpenAIConversations: async () => {
      reconciliationCalls += 1;
      return { updatedUnstartedConversations: 2 };
    },
  });

  const response = await callRoute(app.routes.get('POST /api/settings/openai'), {
    headers: {},
    body: { remove: true, model: 'gpt-5.4-mini' },
    query: {},
    params: {},
  });

  assert.equal(response.statusCode, 200);
  assert.equal(reconciliationCalls, 0);
  assert.equal('reconciliation' in response.body, false);
  assert.equal(response.body.warning, null);
});

test('POST /api/model-variants/refresh keeps enabled unavailable variants and rpc-snapshot source', async () => {
  const rows = {
    current: [
      {
        variantId: 'gpt-5.4-none',
        baseModelId: 'gpt-5.4',
        provider: 'openai',
        label: 'GPT-5.4',
        releaseStatus: null,
        reasoningEffort: 'none',
        enabled: true,
        sortOrder: 0,
      },
      {
        variantId: 'claude-sonnet-4.6-none',
        baseModelId: 'claude-sonnet-4.6',
        provider: 'anthropic',
        label: 'Claude Sonnet 4.6',
        releaseStatus: null,
        reasoningEffort: 'none',
        enabled: true,
        sortOrder: 1,
      },
    ],
  };
  const modelState = {
    current: {
      source: 'rpc-snapshot',
      refreshedAt: '2026-06-24T00:00:00.000Z',
      warning: null,
      error: null,
    },
  };

  const { app, ioEvents } = createRuntimeDeps({
    rows,
    modelState,
    onRefresh: async () => {
      rows.current = [
        {
          variantId: 'gpt-5.4-none',
          baseModelId: 'gpt-5.4',
          provider: 'openai',
          label: 'GPT-5.4',
          releaseStatus: 'unavailable',
          reasoningEffort: 'none',
          enabled: true,
          sortOrder: 0,
        },
        {
          variantId: 'claude-sonnet-4.6-none',
          baseModelId: 'claude-sonnet-4.6',
          provider: 'anthropic',
          label: 'Claude Sonnet 4.6',
          releaseStatus: 'unavailable',
          reasoningEffort: 'none',
          enabled: true,
          sortOrder: 1,
        },
        {
          variantId: 'gpt-5.5-none',
          baseModelId: 'gpt-5.5',
          provider: 'openai',
          label: 'GPT-5.5',
          releaseStatus: null,
          reasoningEffort: 'none',
          enabled: false,
          sortOrder: 2,
        },
        {
          variantId: 'claude-sonnet-4.7-none',
          baseModelId: 'claude-sonnet-4.7',
          provider: 'anthropic',
          label: 'Claude Sonnet 4.7',
          releaseStatus: null,
          reasoningEffort: 'none',
          enabled: false,
          sortOrder: 3,
        },
      ];
      modelState.current = {
        source: 'rpc-snapshot',
        refreshedAt: '2026-06-24T00:02:00.000Z',
        warning: null,
        error: null,
      };
    },
  });

  const handlers = app.routes.get('POST /api/model-variants/refresh');
  assert.ok(handlers, 'refresh route should be registered');
  const response = await callRoute(handlers, {
    headers: {},
    body: {},
    query: {},
    params: {},
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.source, 'rpc-snapshot');
  assert.equal(response.body.warning, null);
  assert.deepEqual(response.body.enabledVariantIds, ['gpt-5.4-none', 'claude-sonnet-4.6-none']);
  const unavailableEnabled = response.body.variants.filter((row) => row.enabled && row.releaseStatus === 'unavailable');
  assert.deepEqual(
    unavailableEnabled.map((row) => row.variantId),
    ['gpt-5.4-none', 'claude-sonnet-4.6-none'],
  );
  assert.equal(ioEvents.some((event) => event.event === 'models_updated'), true);
});

test('POST /api/model-variants/refresh reports help-fallback source and keeps unavailable-enabled rows', async () => {
  const rows = {
    current: [
      {
        variantId: 'gpt-5.4-none',
        baseModelId: 'gpt-5.4',
        provider: 'openai',
        label: 'GPT-5.4',
        releaseStatus: null,
        reasoningEffort: 'none',
        enabled: true,
        sortOrder: 0,
      },
    ],
  };
  const modelState = {
    current: {
      source: 'rpc-snapshot',
      refreshedAt: '2026-06-24T00:00:00.000Z',
      warning: null,
      error: null,
    },
  };
  const { app } = createRuntimeDeps({
    rows,
    modelState,
    onRefresh: async () => {
      rows.current = [
        {
          variantId: 'gpt-5.4-none',
          baseModelId: 'gpt-5.4',
          provider: 'openai',
          label: 'GPT-5.4',
          releaseStatus: 'unavailable',
          reasoningEffort: 'none',
          enabled: true,
          sortOrder: 0,
        },
        {
          variantId: 'gpt-5.5-none',
          baseModelId: 'gpt-5.5',
          provider: 'openai',
          label: 'GPT-5.5',
          releaseStatus: null,
          reasoningEffort: 'none',
          enabled: false,
          sortOrder: 1,
        },
      ];
      modelState.current = {
        source: 'copilot-help-manual-refresh',
        refreshedAt: '2026-06-24T00:03:00.000Z',
        warning: null,
        error: null,
      };
    },
  });

  const handlers = app.routes.get('POST /api/model-variants/refresh');
  assert.ok(handlers, 'refresh route should be registered');
  const response = await callRoute(handlers, {
    headers: {},
    body: {},
    query: {},
    params: {},
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.source, 'copilot-help-manual-refresh');
  assert.equal(response.body.warning, null);
  assert.deepEqual(response.body.enabledVariantIds, ['gpt-5.4-none']);
  assert.equal(response.body.variants[0].releaseStatus, 'unavailable');
});

test('POST /api/model-variants/refresh refreshes enabled OpenAI models without failing GitHub refresh', async () => {
  const rows = { current: [] };
  const modelState = {
    current: {
      models: ['claude-sonnet'],
      source: 'rpc-snapshot',
      refreshedAt: '2026-06-24T00:00:00.000Z',
      warning: null,
      error: null,
    },
  };
  const openAISettings = {
    configured: true,
    enabled: true,
    model: 'gpt-4o',
    models: ['gpt-4o'],
  };
  let openAIRefreshCalls = 0;
  const { app } = createRuntimeDeps({
    rows,
    modelState,
    openAISettings,
    onRefresh: async () => {},
    onOpenAIRefresh: async () => {
      openAIRefreshCalls += 1;
      openAISettings.models = ['gpt-4o', 'gpt-4o-mini'];
      return { ok: true, models: openAISettings.models, error: null };
    },
  });

  const response = await callRoute(app.routes.get('POST /api/model-variants/refresh'), {
    headers: {},
    body: {},
    query: {},
    params: {},
  });

  assert.equal(response.statusCode, 200);
  assert.equal(openAIRefreshCalls, 1);
  assert.deepEqual(response.body.openAIModelDiscovery, {
    ok: true,
    models: ['gpt-4o', 'gpt-4o-mini'],
    error: null,
  });
});

test('POST /api/model-variants/refresh retains cached OpenAI models when discovery fails', async () => {
  const rows = { current: [] };
  const modelState = {
    current: {
      models: ['claude-sonnet'],
      source: 'rpc-snapshot',
      refreshedAt: '2026-06-24T00:00:00.000Z',
      warning: null,
      error: null,
    },
  };
  const openAISettings = {
    configured: true,
    enabled: true,
    model: 'gpt-4o',
    models: ['gpt-4o', 'cached-model'],
  };
  const { app } = createRuntimeDeps({
    rows,
    modelState,
    openAISettings,
    onRefresh: async () => {},
    onOpenAIRefresh: async () => {
      throw new Error('OpenAI unavailable');
    },
  });

  const response = await callRoute(app.routes.get('POST /api/model-variants/refresh'), {
    headers: {},
    body: {},
    query: {},
    params: {},
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.openAIModelDiscovery, {
    ok: false,
    models: ['gpt-4o', 'cached-model'],
    error: 'OpenAI unavailable',
  });
});

test('payload helper keeps unavailable-enabled variants selectable after id changes', () => {
  const payload = buildModelVariantCatalogPayload({
    rows: [
      {
        variantId: 'gpt-5.4-none',
        baseModelId: 'gpt-5.4',
        provider: 'openai',
        label: 'GPT-5.4',
        releaseStatus: 'unavailable',
        reasoningEffort: 'none',
        enabled: true,
        sortOrder: 0,
      },
      {
        variantId: 'gpt-5.5-none',
        baseModelId: 'gpt-5.5',
        provider: 'openai',
        label: 'GPT-5.5',
        releaseStatus: null,
        reasoningEffort: 'none',
        enabled: false,
        sortOrder: 1,
      },
    ],
    modelState: {
      source: 'rpc-snapshot',
      refreshedAt: '2026-06-24T00:05:00.000Z',
      warning: null,
      error: null,
    },
    reasoningEfforts: ['none', 'low', 'medium'],
  });
  assert.deepEqual(payload.enabledVariantIds, ['gpt-5.4-none']);
  assert.equal(payload.warning, null);
  assert.equal(payload.source, 'rpc-snapshot');
});

test('GET /api/models exposes metadata validity flags and strict reasoning map', async () => {
  const rows = {
    current: [
      {
        variantId: 'gpt-5.4-none',
        baseModelId: 'gpt-5.4',
        provider: 'openai',
        label: 'GPT-5.4',
        releaseStatus: null,
        reasoningEffort: 'none',
        enabled: true,
        sortOrder: 0,
      },
      {
        variantId: 'gpt-5.4-low',
        baseModelId: 'gpt-5.4',
        provider: 'openai',
        label: 'GPT-5.4',
        releaseStatus: null,
        reasoningEffort: 'low',
        enabled: true,
        sortOrder: 1,
      },
    ],
  };
  const modelState = {
    current: {
      models: ['auto', 'gpt-5.4'],
      currentModel: 'gpt-5.4',
      defaultModel: 'gpt-5.4',
      reasoningByModel: {
        auto: ['none', 'low'],
        'gpt-5.4': ['none', 'low'],
      },
      reasoningEfforts: ['none', 'low'],
      stale: false,
      metadataValid: true,
      reasoningMetadataValid: true,
      refreshedAt: '2026-07-05T12:00:00.000Z',
      source: 'rpc-snapshot',
      warning: null,
      error: null,
    },
  };

  const { app } = createRuntimeDeps({ rows, modelState, onRefresh: async () => {} });
  const handlers = app.routes.get('GET /api/models');
  assert.ok(handlers, 'models route should be registered');
  const response = await callRoute(handlers, { headers: {}, body: {}, query: {}, params: {} });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.metadataValid, true);
  assert.equal(response.body.reasoningMetadataValid, true);
  assert.deepEqual(response.body.reasoningByModel['gpt-5.4'], ['none', 'low']);
});

test('GET /api/models reports invalid metadata when reasoning map is empty', async () => {
  const rows = { current: [] };
  const modelState = {
    current: {
      models: ['auto'],
      currentModel: 'gpt-5.4-mini',
      defaultModel: 'gpt-5.4-mini',
      reasoningByModel: {},
      reasoningEfforts: [],
      stale: true,
      metadataValid: false,
      reasoningMetadataValid: false,
      refreshedAt: null,
      source: 'bootstrap',
      warning: 'No model variants are enabled. Using fallback.',
      error: null,
    },
  };

  const { app } = createRuntimeDeps({ rows, modelState, onRefresh: async () => {} });
  const handlers = app.routes.get('GET /api/models');
  const response = await callRoute(handlers, { headers: {}, body: {}, query: {}, params: {} });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.metadataValid, false);
  assert.equal(response.body.reasoningMetadataValid, false);
  assert.equal(response.body.stale, true);
  assert.deepEqual(response.body.reasoningByModel, {});
});

test('POST /api/models/snapshot forwards context limits and returns freshness metadata', async () => {
  const rows = { current: [] };
  const modelState = {
    current: {
      models: ['auto', 'gpt-5.6-terra'],
      currentModel: 'gpt-5.6-terra',
      defaultModel: 'gpt-5.6-terra',
      reasoningByModel: { auto: ['none'], 'gpt-5.6-terra': ['none'] },
      reasoningEfforts: ['none'],
      contextLimitsByModel: { 'gpt-5.6-terra': 272000 },
      stale: false,
      metadataValid: true,
      reasoningMetadataValid: true,
      refreshedAt: '2026-07-12T09:03:53.203Z',
      source: 'web-relay-extension:poll',
      warning: null,
      error: null,
    },
  };
  const { app } = createRuntimeDeps({ rows, modelState, onRefresh: async () => {} });
  const handlers = app.routes.get('POST /api/models/snapshot');
  const response = await callRoute(handlers, {
    headers: {},
    query: {},
    params: {},
    body: {
      models: ['gpt-5.6-terra'],
      currentModel: 'gpt-5.6-terra',
      defaultModel: 'gpt-5.6-terra',
      source: 'web-relay-extension:poll',
      contextLimitsByModel: { 'gpt-5.6-terra': 272000 },
    },
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.contextLimitsByModel['gpt-5.6-terra'], 272000);
});

test('GET /api/model-variants lists the 0.9.49 providers\' models while each is on, null while off', async () => {
  const bridge = {
    'openai-api': { configured: true, enabled: true, models: ['gpt-6.2-sol', 'gpt-6-luna'], enabledModels: ['gpt-6-luna'], codexEnabledModels: [] },
    gemini: { configured: false, enabled: false, models: [], enabledModels: [] },
  };
  const geminiPlan = {
    enabled: true,
    models: [{ modelId: 'gemini-test-pro-high', name: 'Gemini Test Pro (High)' }, { modelId: 'gemini-test-flash', name: '' }],
    enabledModels: ['gemini-test-flash', 'gemini-retired'],
  };
  const codex = { enabled: true, availableModels: ['gpt-6.2-sol', 'gpt-6-luna'], enabledModels: ['gpt-6.2-sol'] };
  let statusChecks = 0;
  const { app } = createRuntimeDeps({
    rows: { current: [] },
    modelState: { current: { models: [], reasoningEfforts: [] } },
    onRefresh: async () => {},
    extraDeps: {
      getModelBridgeSettings: (kind) => bridge[kind] || null,
      geminiPlanSettingsService: {
        readSettings: () => geminiPlan,
        agyState: () => ({ state: 'ok' }),
        status: async ({ force }) => { if (force) statusChecks += 1; return { state: 'signed-in', models: { availableModels: [] } }; },
      },
      openAICodexProvider: { selection: () => codex },
      modelBridgeSettingsService: { getSettings: (kind) => bridge[kind], setModels: () => [] },
    },
  });
  const res = await callRoute(app.routes.get('GET /api/model-variants'), {});
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.openaiApiModels.availableModels, ['gpt-6.2-sol', 'gpt-6-luna']);
  assert.deepEqual(res.body.openaiApiModels.enabledModels, ['gpt-6-luna']);
  assert.equal(typeof res.body.openaiApiModels.modelNames['gpt-6-luna'], 'string');
  assert.equal(res.body.geminiApiModels, null, 'off: the tab is disabled');
  assert.deepEqual(res.body.geminiPlanModels, {
    availableModels: ['gemini-test-pro-high', 'gemini-test-flash'],
    enabledModels: ['gemini-test-flash'],
    modelNames: { 'gemini-test-pro-high': 'Gemini Test Pro (High)' },
  });
  assert.deepEqual(res.body.openaiCodexModels.enabledModels, ['gpt-6.2-sol']);
  // They keep no "New" flags or switch: the tab shows no switch row.
  for (const key of ['openaiApiModels', 'geminiPlanModels', 'openaiCodexModels']) assert.equal('autoEnableNew' in res.body[key], false, key);
  // Nothing stored on: every model on.
  geminiPlan.enabledModels = [];
  codex.enabled = false;
  const again = await callRoute(app.routes.get('GET /api/model-variants'), {});
  assert.deepEqual(again.body.geminiPlanModels.enabledModels, ['gemini-test-pro-high', 'gemini-test-flash']);
  assert.equal(again.body.openaiCodexModels, null);
  // Refresh asks agy again (its status check stores agy's list); the
  // switched-off Gemini API is not asked.
  bridge['openai-api'].enabled = false;
  const refreshed = await callRoute(app.routes.get('POST /api/model-variants/refresh'), {});
  assert.equal(refreshed.statusCode, 200);
  assert.equal(statusChecks, 1);
  assert.equal(refreshed.body.geminiPlanModelDiscovery.ok, true);
  assert.equal(refreshed.body.geminiApiModelDiscovery, undefined);
  assert.equal(refreshed.body.openaiApiModelDiscovery, undefined);
});

test('POST /api/model-variants/refresh reports a failed refresh of the 0.9.49 providers, a thrown one too', async () => {
  const bridge = {
    'openai-api': { configured: true, enabled: true, models: ['gpt-6-luna'], enabledModels: [] },
    gemini: { configured: true, enabled: true, apiKey: 'test-key', models: [], enabledModels: [] },
  };
  const { app } = createRuntimeDeps({
    rows: { current: [] },
    modelState: { current: { models: [], reasoningEfforts: [] } },
    onRefresh: async () => {},
    extraDeps: {
      getModelBridgeSettings: (kind) => bridge[kind] || null,
      geminiPlanSettingsService: {
        readSettings: () => ({ enabled: true, models: [], enabledModels: [] }),
        agyState: () => ({ state: 'ok' }),
        status: async () => { throw new Error('agy did not start'); },
      },
      modelBridgeSettingsService: { getSettings: (kind) => bridge[kind], setModels: () => { throw new Error('nothing to store'); } },
      discoverModelBridgeModels: async (kind) => {
        if (kind === 'openai-api') throw new Error('socket hang up');
        return { ok: false, status: 400, models: [], error: 'API key not valid' };
      },
    },
  });
  const refreshed = await callRoute(app.routes.get('POST /api/model-variants/refresh'), {});
  assert.equal(refreshed.statusCode, 200);
  assert.deepEqual(refreshed.body.geminiPlanModelDiscovery, { ok: false, error: 'agy did not start' });
  assert.deepEqual(refreshed.body.geminiApiModelDiscovery, { ok: false, models: [], error: 'API key not valid' });
  assert.deepEqual(refreshed.body.openaiApiModelDiscovery, { ok: false, error: 'socket hang up' });
});

test('POST /api/model-variants/refresh: a signed-out Gemini plan says not signed in (with where to sign in), not unknown error', async () => {
  // agy-acp-probe answers a signed-out agy (ACP auth required) with the state alone, no message.
  let answer = { state: 'signed_out' };
  const { app } = createRuntimeDeps({
    rows: { current: [] },
    modelState: { current: { models: [], reasoningEfforts: [] } },
    onRefresh: async () => {},
    extraDeps: {
      getModelBridgeSettings: () => null,
      geminiPlanSettingsService: {
        readSettings: () => ({ enabled: true, models: [], enabledModels: [] }),
        agyState: () => ({ state: 'ok' }),
        status: async () => answer,
      },
      modelBridgeSettingsService: { getSettings: () => null, setModels: () => [] },
    },
  });
  const refresh = async () => (await callRoute(app.routes.get('POST /api/model-variants/refresh'), {})).body.geminiPlanModelDiscovery;
  assert.deepEqual(await refresh(), { ok: false, error: GEMINI_PLAN_REFRESH_SIGNED_OUT });
  assert.match(GEMINI_PLAN_REFRESH_SIGNED_OUT, /^not signed in\. Sign in under Settings → Providers → Gemini/);
  // The Select Models notice built from it.
  assert.deepEqual(modelDiscoveryFailureNotices({ geminiPlanModelDiscovery: await refresh() }), [
    `Antigravity (Google AI plan) model discovery failed. Cached Antigravity (Google AI plan) models were kept: ${GEMINI_PLAN_REFRESH_SIGNED_OUT}`,
  ]);
  // A launch refused before agy ran: the refusal's own message.
  answer = { state: 'unknown', agy: { ok: false, code: 'gemini-plan.agy_hash', message: 'agy is not a listed build' } };
  assert.deepEqual(await refresh(), { ok: false, error: 'agy is not a listed build' });
  // A status with its own message keeps it; one with nothing at all stays null (the notice's fallback).
  answer = { state: 'unknown', message: 'the status check failed' };
  assert.deepEqual(await refresh(), { ok: false, error: 'the status check failed' });
  answer = { state: 'unknown' };
  assert.deepEqual(await refresh(), { ok: false, error: null });
});
