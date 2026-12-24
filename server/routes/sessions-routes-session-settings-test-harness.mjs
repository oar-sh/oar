// The route fixture of sessions-routes-session-settings.test.mjs, shared
// with the agent-session route tests: sessions and group routes against
// the REAL schema, a call() that says who `auth` would have said is calling.
// Relay names, titles and folders are fictional.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { markRemoteRelayLoopbackRequest } from '../services/remote-relay-inbound.mjs';
import { asAgent, asOwner, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';
import { registerConversationGroupRoutes } from './conversation-group-routes.mjs';
import { createAgentRightsService } from '../services/agent-rights-service.mjs';

export const ROUTE = 'PATCH /api/conversation/:id/settings';
export const PREFERENCES = 'PATCH /api/conversation/:id/preferences';
export const LOCAL_ORIGIN = (conversationId) => ({
  relayId: 'relay-id-self',
  relayName: 'linux-test',
  conversationId,
  conversationTitle: 'Release lead',
  provider: 'claude',
  model: 'claude-opus-5',
  hops: 0,
  local: true,
});
export const PAIRED_ORIGIN = {
  relayId: 'relay-id-win',
  relayName: 'win-test',
  conversationId: 'conv-on-other-relay',
  conversationTitle: 'report builder',
  provider: 'claude',
  model: 'claude-sonnet-5',
  hops: 1,
};
export const agentHeaders = { 'x-oar-remote-origin': 'relay-id-win', 'x-oar-remote-hops': '1' };
// The paired relay as this relay lists it; its requests come with its own key.
export const WIN = { id: 'r-win', relayId: 'relay-id-win', name: 'win-test', url: 'https://relay-a.example.test', epoch: 0 };
export const loopbackHeaders = { 'x-oar-remote-origin': 'self', 'x-oar-remote-hops': '0' };

export function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

// `deps`: route dependencies to replace (a test's spies).
export function setup({ sdkSessionId = '', workerStatus = 'ready', onLaunch = null, processListThrows = false, onWorkspaceState = null, rightLevels = {}, deps: extraDeps = {} } = {}) {
  // Whether the next worker launch succeeds. A bootstrap launches the new
  // session's worker too, so a test fails launches only once its sessions exist.
  const launch = { ok: true };
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const repository = createRemoteRelayRepository(db);
  const conversationGroups = createConversationGroupRepository(db);
  // This relay's agent rights, as the registry builds them: the owner's
  // answer on a card is `answer.next` (the dispatcher's gate asks it).
  const clock = { now: Date.parse('2026-11-20T10:00:00.000Z') };
  const answer = { next: { approved: true, scope: 'once' } };
  let levels = { ...rightLevels };
  const agentRights = createAgentRightsService({
    readLevels: () => levels,
    writeLevels: (next) => { levels = next; },
    repository,
    requestApproval: async () => answer.next,
    now: () => new Date(clock.now),
  });
  // The owner's answer `scope` on the `groups` card of `conversationId`'s
  // agent, for the group `name` (an "Allow once" leaves its ticket).
  const allow = (conversationId, scope = 'once', name = '') => {
    answer.next = { approved: true, scope };
    return agentRights.ensureRight({ right: 'groups', conversationId, onceTicketFor: name });
  };
  const remoteRelayInbound = {
    repository,
    agentRights,
    listRelays: () => [WIN],
    selfNames: () => ['linux-test'],
    inboundEnabled: () => true,
    recordUnlock: () => false,
    describeRelay: () => null,
  };
  const emitted = [];
  const calls = [];
  const app = createMockApp();
  const configured = new Map();
  const runtimeRoots = new Map();
  let workspaceReads = 0;
  const workspaceState = (conversationId) => ({
    sdkSessionId: sdkSessionId || null,
    configuredWorkspaceRootPath: configured.get(conversationId) || null,
    runtimeWorkspaceRootPath: runtimeRoots.get(conversationId) || null,
    currentWorkspaceRootPath: runtimeRoots.get(conversationId) || configured.get(conversationId) || null,
  });
  const deps = {
    auth: (_req, _res, next) => next(),
    io: { emit(event, payload) { emitted.push([event, payload]); } },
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
    resolveConversationWorkspaceState: ({ conversationId }) => {
      workspaceReads += 1;
      onWorkspaceState?.(workspaceReads, conversationId, db);
      return workspaceState(conversationId);
    },
    updateConversationConfiguredWorkspaceRoot: ({ conversationId, rootPath }) => {
      calls.push(['persist', conversationId, rootPath]);
      configured.set(conversationId, rootPath);
      return { ok: true, state: workspaceState(conversationId) };
    },
    learnConversationWorkspaceRoot: ({ conversationId, rootPath }) => {
      runtimeRoots.set(conversationId, rootPath);
      return { ok: true, learned: true, state: workspaceState(conversationId) };
    },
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
    SUPPORTED_RELAY_MODES: ['agent', 'ask', 'plan', 'autopilot'],
    DEFAULT_RELAY_MODE: 'agent',
    SUPPORTED_CONVERSATION_SESSION_MODES: ['conversation-bound'],
    DEFAULT_CONVERSATION_SESSION_MODE: 'conversation-bound',
    DEFAULT_MODEL: 'gpt-5.4-mini',
    remotePath: () => null,
    resolveSessionStateRoot: () => null,
    sessionWorkerRegistry: createSessionWorkerRegistry(),
    sessionHistoryRefreshService: { evaluateRefreshIdleState: () => ({ idle: true }), replaceRetrievableHistory: () => {} },
    sdkSessionImportService: null,
    statusEventService: { recordSharedAccess: () => ({ event: null }) },
    isSha256: () => false,
    remoteRelayInbound,
    conversationGroups,
    // The relaunch path, as the CWD route tests stub it: no real process.
    sessionWorkerSupervisor: {
      getWorkerState: () => (workerStatus ? { status: workerStatus, pid: 0 } : null),
      markKilled: () => {},
      cancelPendingStart: async () => {},
      clearRestartSchedule: () => {},
      resetHealth: () => {},
      ensureWorker: async () => {
        calls.push(['ensureWorker']);
        onLaunch?.(db);
        return launch.ok ? { ok: true, worker: { pid: 9999 }, lifecycle: {} } : { ok: false, statusCode: 500, error: 'spawn failed' };
      },
    },
    sessionWorkerProcessInspector: {
      findProcessForSessionAsync: () => {
        if (processListThrows) throw new Error('access denied');
        return null;
      },
      findProcessesForSessionAsync: () => [],
      findWindowsProcessTreeForSessionAsync: () => [],
      stopWindowsPidsAsync: () => {},
    },
    sessionWorkerStopOverrides: { platform: 'win32', isPidAliveImpl: () => false, killImpl: () => {}, killTmuxSessionImpl: () => {} },
    ...extraDeps,
  };
  registerSessionsRoutes(app, deps);
  registerConversationGroupRoutes(app, deps);

  const call = async (key, { body = {}, headers = {}, params = {}, query = {}, loopback = false, principal = undefined } = {}) => {
    const handler = app.routes.get(key);
    assert.ok(handler, `${key} should be registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      set() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const req = { body, headers, query, params, socket: {} };
    // Who `auth` would have said is calling: this relay's own relay_tool (the
    // loopback) carries the calling agent's token, everyone else here the
    // owner token (another relay too, until peer keys).
    if (principal) withPrincipal(req, principal);
    else if (loopback) asAgent(markRemoteRelayLoopbackRequest(req), body?.origin?.conversationId || 'loopback-caller');
    else asOwner(req);
    await handler(req, res);
    return captured;
  };
  const bootstrap = async (body = {}, headers = {}, loopback = false, principal = undefined) => {
    const created = await call('POST /api/conversation/bootstrap', { body: { title: 'Sample chat', relayMode: 'agent', model: 'gpt-5.4-mini', ...body }, headers, loopback, principal });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    return created.body.conversationId;
  };
  const owned = () => bootstrap({ title: 'Owner chat' });
  const agentMade = async () => {
    const lead = await owned();
    const child = await bootstrap({ title: 'Agent chat', origin: LOCAL_ORIGIN(lead) }, loopbackHeaders, true);
    return { lead, child };
  };
  // The conversation that started a session here (its origin), if any.
  const creatorOf = (id) => {
    try {
      return JSON.parse(db.prepare('SELECT origin_json FROM conversations WHERE id = ?').get(id)?.origin_json || 'null')?.conversationId || null;
    } catch {
      return null;
    }
  };
  // An agent of this relay (loopback), calling from `caller` (default: the
  // conversation that started the target, the free path), or of a paired one.
  const asLocalAgent = (id, body, { caller = creatorOf(id) } = {}) => call(ROUTE, {
    params: { id },
    body: { ...body, ...(caller ? { origin: LOCAL_ORIGIN(caller) } : {}) },
    headers: loopbackHeaders,
    loopback: true,
  });
  // `ownerToken`: an older relay calling on the owner token (unverified).
  const asPairedAgent = (id, body, { origin = null, ownerToken = false } = {}) => call(ROUTE, {
    params: { id },
    body: { ...body, ...(origin ? { origin } : {}) },
    headers: agentHeaders,
    ...(ownerToken ? {} : { principal: peerPrincipal(WIN) }),
  });
  const events = (name) => emitted.filter(([event]) => event === name).map(([, payload]) => payload);
  const row = (id) => db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  return { db, stmts, conversationGroups, emitted, events, calls, launch, call, bootstrap, owned, agentMade, asLocalAgent, asPairedAgent, row, creatorOf, agentRights, allow, clock };
}
