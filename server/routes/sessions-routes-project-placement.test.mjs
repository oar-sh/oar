import test from 'node:test';
import assert from 'node:assert/strict';

import { registerSessionsRoutes } from './sessions-routes.mjs';
import { parseProjectPlacementUpdate, readProjectPlacement } from '../services/project-placement.mjs';

// Where a new milestone or slice goes without `after`: GET/POST
// /api/settings/project-placement (app_settings project_new_items).

function createMockApp() {
  const routes = new Map();
  return {
    routes,
    get(routePath, ...handlers) {
      routes.set(`GET ${routePath}`, handlers);
    },
    post(routePath, ...handlers) {
      routes.set(`POST ${routePath}`, handlers);
    },
    patch(routePath, ...handlers) {
      routes.set(`PATCH ${routePath}`, handlers);
    },
    put(routePath, ...handlers) {
      routes.set(`PUT ${routePath}`, handlers);
    },
    delete(routePath, ...handlers) {
      routes.set(`DELETE ${routePath}`, handlers);
    },
  };
}

function createMockDb() {
  const statement = {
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
      return statement;
    },
    transaction(fn) {
      return (...args) => fn(...args);
    },
  };
}

/** A settings double backed by the real parsing, as the relay's own is. */
function createSettingStore() {
  let placement = readProjectPlacement('');
  const writes = [];
  return {
    writes,
    get: () => placement,
    set: (value) => {
      const parsed = parseProjectPlacementUpdate(value, placement);
      if (!parsed.ok) return parsed;
      placement = parsed.placement;
      writes.push({ ...placement });
      return { ok: true, placement };
    },
  };
}

function registerPlacementRoutes(store) {
  const app = createMockApp();
  const auth = (_req, _res, next) => next();
  registerSessionsRoutes(app, {
    auth,
    io: { emit() {} },
    db: createMockDb(),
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
    getModelCatalogState: () => ({}),
    updateModelCatalog: () => ({}),
    listModelVariantRows: () => [],
    refreshModelVariantCatalogFromCli: async () => ({}),
    setEnabledModelVariants: () => ({}),
    SUPPORTED_REASONING_EFFORTS: [],
    buildRelayReadyBannerData: () => ({}),
    workspaceRootPayload: () => ({}),
    setWorkspaceRoot: () => ({ changed: false }),
    setDefaultSessionWorkspaceRootPath: () => ({ changed: false }),
    resolveConversationWorkspaceState: () => ({}),
    updateConversationConfiguredWorkspaceRoot: () => ({ changed: false }),
    learnConversationWorkspaceRoot: () => ({ learned: false }),
    consumePendingSessionCwd: () => null,
    processingTimeoutMs: 0,
    localhostOnly: true,
    listenHost: '127.0.0.1',
    ensureSessionId: () => true,
    markCliOffline() {},
    fetchUsageSummary() {},
    readSessionTranscriptMessages: () => [],
    ensureRuntimeSessionBinding: () => ({ ok: true }),
    bootstrapRuntimeSessionBindings: () => ({ ok: true }),
    configuredConversationSessionMode: 'isolated',
    SUPPORTED_RELAY_MODES: ['agent'],
    DEFAULT_RELAY_MODE: 'agent',
    SUPPORTED_CONVERSATION_SESSION_MODES: ['isolated'],
    DEFAULT_CONVERSATION_SESSION_MODE: 'isolated',
    DEFAULT_MODEL: 'gpt-5.4-mini',
    remotePath: '',
    sessionWorkerSupervisor: null,
    sessionWorkerRegistry: null,
    resolveSessionStateRoot: () => null,
    getProjectPlacement: store.get,
    setProjectPlacement: store.set,
  });
  return { app, auth };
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
    await handler(req, response, () => {
      nextCalled = true;
    });
    if (!nextCalled) break;
  }
  return response;
}

const DEFAULT = { milestones: 'bottom', slices: 'bottom', releaseOrder: 'manual' };

test('the routes are authenticated and both kinds are bottom by default', async () => {
  const { app, auth } = registerPlacementRoutes(createSettingStore());
  const getHandlers = app.routes.get('GET /api/settings/project-placement');
  const postHandlers = app.routes.get('POST /api/settings/project-placement');
  assert.equal(getHandlers[0], auth);
  assert.equal(postHandlers[0], auth);
  assert.deepEqual((await callRoute(getHandlers)).body, { ...DEFAULT, default: DEFAULT });
});

test('one kind or both are stored and echoed; anything else is refused and changes nothing', async () => {
  const store = createSettingStore();
  const { app } = registerPlacementRoutes(store);
  const post = app.routes.get('POST /api/settings/project-placement');
  assert.deepEqual((await callRoute(post, { body: { milestones: 'top' } })).body, { milestones: 'top', slices: 'bottom', releaseOrder: 'manual', default: DEFAULT });
  assert.deepEqual((await callRoute(post, { body: { slices: 'top' } })).body, { milestones: 'top', slices: 'top', releaseOrder: 'manual', default: DEFAULT });
  assert.deepEqual((await callRoute(post, { body: { releaseOrder: 'newest' } })).body, { milestones: 'top', slices: 'top', releaseOrder: 'newest', default: DEFAULT });
  for (const body of [{ milestones: 'first' }, {}, { slices: true }, { releaseOrder: 'by-date' }, null]) {
    assert.equal((await callRoute(post, { body })).statusCode, 400, JSON.stringify(body));
  }
  assert.deepEqual((await callRoute(app.routes.get('GET /api/settings/project-placement'))).body, { milestones: 'top', slices: 'top', releaseOrder: 'newest', default: DEFAULT });
  assert.deepEqual(store.writes, [
    { milestones: 'top', slices: 'bottom', releaseOrder: 'manual' },
    { milestones: 'top', slices: 'top', releaseOrder: 'manual' },
    { milestones: 'top', slices: 'top', releaseOrder: 'newest' },
  ]);
});
