import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { markRemoteRelayLoopbackRequest } from '../services/remote-relay-inbound.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, asAgent, asOwner, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';
import { registerConversationGroupRoutes } from './conversation-group-routes.mjs';
import { createAgentRightsService } from '../services/agent-rights-service.mjs';
import { createProjectService, PROJECT_ERRORS } from '../services/project-service.mjs';
import { PROJECT_REF_UNAVAILABLE } from '../services/session-project-ref.mjs';
import { createTokenUsageService } from '../services/token-usage-service.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';

// A session's project slice through the routes: bootstrap, PATCH …/settings
// (update_session), the list and the detail, against the REAL schema. Relay
// names, projects and sessions are invented.

const ROUTE = 'PATCH /api/conversation/:id/settings';
const SELF_ID = 'relay-id-self';
const E = PROJECT_ERRORS;
const LOCAL_ORIGIN = (conversationId) => ({
  relayId: SELF_ID,
  relayName: 'linux-test',
  conversationId,
  conversationTitle: 'Release lead',
  provider: 'claude',
  model: 'claude-opus-5',
  hops: 0,
  local: true,
});
const PAIRED_ORIGIN = {
  relayId: 'relay-id-win',
  relayName: 'win-test',
  conversationId: 'conv-on-other-relay',
  conversationTitle: 'report builder',
  provider: 'claude',
  model: 'claude-sonnet-5',
  hops: 1,
};
const agentHeaders = { 'x-oar-remote-origin': 'relay-id-win', 'x-oar-remote-hops': '1' };
const WIN = { id: 'r-win', relayId: 'relay-id-win', name: 'win-test', url: 'https://relay-a.example.test', epoch: 0 };
const loopbackHeaders = { 'x-oar-remote-origin': 'self', 'x-oar-remote-hops': '0' };
const owner = { kind: 'person' };

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

function setup({ sdkSessionId = '', workerStatus = 'ready', onLaunch = null, processListThrows = false, onWorkspaceState = null, onCwd = null, rightLevels = {}, instanceId = SELF_ID } = {}) {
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
    instanceId: () => instanceId,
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
      onCwd?.(db, conversationId);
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

// This relay's projects: alpha (slices s1, s2), beta (b1), a draft and an archived one.
function withProjects(db) {
  const service = createProjectService({ db, selfRelayId: SELF_ID });
  service.createProject(owner, { key: 'alpha', name: 'Alpha' });
  service.addMilestone(owner, 'alpha', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's1', title: 'One' });
  service.addSlice(owner, 'alpha', { milestone: 'm1', key: 's2', title: 'Two' });
  service.createProject(owner, { key: 'beta', name: 'Beta' });
  service.addMilestone(owner, 'beta', { key: 'm1', title: 'First' });
  service.addSlice(owner, 'beta', { milestone: 'm1', key: 'b1', title: 'Other' });
  service.createProject(owner, { key: 'gamma', name: 'Gamma', state: 'draft' });
  service.createProject(owner, { key: 'delta', name: 'Delta' });
  service.updateProject(owner, 'delta', { archived: true });
  const alpha = service.readProject('alpha');
  const slice = (key) => alpha.milestones[0].slices.find((entry) => entry.key === key).id;
  return { alpha: alpha.project.id, s1: slice('s1'), s2: slice('s2') };
}

const storedRef = (fx, id) => JSON.parse(fx.row(id).project_ref_json || 'null');
const storedOrigin = (fx, id) => JSON.parse(fx.row(id).origin_json || 'null');
const conversationCount = (fx) => fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;

// ─── Bootstrap ───────────────────────────────────────────────────────────────

test('a bootstrap stores the project and slice it names and answers them; the list and the detail show them', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  const created = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Slice work', relayMode: 'agent', model: 'gpt-5.4-mini', project: 'alpha', slice: 's1' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.conversationId;
  const ref = { homeRelayId: SELF_ID, projectId: ids.alpha, sliceId: ids.s1 };
  assert.deepEqual(created.body.projectRef, ref);
  const stored = storedRef(fx, id);
  assert.match(stored.setAt, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual({ ...stored, setAt: undefined }, { ...ref, setAt: undefined });

  const plain = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Plain', relayMode: 'agent', model: 'gpt-5.4-mini' } });
  assert.equal(plain.body.projectRef, null, 'always answered, null for none');
  assert.equal(fx.row(plain.body.conversationId).project_ref_json, null);

  const list = await fx.call('GET /api/conversations', { query: {} });
  assert.deepEqual(list.body.conversations.find((entry) => entry.id === id).projectRef, ref);
  assert.equal(list.body.conversations.find((entry) => entry.id === plain.body.conversationId).projectRef, null);
  const detail = await fx.call('GET /api/conversation/:id', { params: { id }, query: {} });
  assert.deepEqual(detail.body.projectRef, ref);
});

test('a project that cannot take the session refuses the bootstrap, and nothing is created', async () => {
  const fx = setup();
  withProjects(fx.db);
  const cases = [
    [{ project: 'nope' }, E.notFound],
    [{ project: 'gamma' }, E.draft],
    [{ project: 'delta' }, E.archived],
    [{ project: 'alpha', slice: 'b1' }, E.sliceNotFound],
    [{ slice: 's1' }, E.invalid],
  ];
  for (const [fields, code] of cases) {
    const before = conversationCount(fx);
    const refused = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Refused', relayMode: 'agent', model: 'gpt-5.4-mini', ...fields } });
    assert.notEqual(refused.status, 200, JSON.stringify(fields));
    assert.equal(refused.body.code, code, JSON.stringify(refused.body));
    assert.match(refused.body.error, /No conversation was created\.$/);
    assert.equal(conversationCount(fx), before, `nothing created for ${JSON.stringify(fields)}`);
  }
});

test('before the relay knows its instance id, a named project is unavailable and nothing is created', async () => {
  const fx = setup({ instanceId: '' });
  withProjects(fx.db);
  const before = conversationCount(fx);
  const refused = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Early', relayMode: 'agent', model: 'gpt-5.4-mini', project: 'alpha' } });
  assert.equal(refused.status, 503);
  assert.equal(refused.body.code, PROJECT_REF_UNAVAILABLE);
  assert.equal(conversationCount(fx), before);
  // A bootstrap without a project is not affected.
  await fx.bootstrap({ title: 'Plain' });
});

test('a bootstrap keeps who started it; a lineage only from this relay\'s own agent or a paired relay\'s key', async () => {
  const fx = setup();
  const lead = await fx.owned();
  const lineage = [{ relayId: SELF_ID, conversationId: lead }];
  const child = await fx.bootstrap({ title: 'Agent chat', origin: { ...LOCAL_ORIGIN(lead), lineage } }, loopbackHeaders, true);
  const local = storedOrigin(fx, child);
  assert.equal(local.conversationId, lead);
  assert.equal(local.local, true);
  assert.deepEqual(local.lineage, lineage);

  const farLineage = [{ relayId: 'relay-id-win', conversationId: 'conv-on-other-relay' }];
  const paired = await fx.bootstrap({ title: 'Paired chat', origin: { ...PAIRED_ORIGIN, lineage: farLineage } }, agentHeaders, false, peerPrincipal(WIN));
  const bound = storedOrigin(fx, paired);
  assert.equal(bound.verified, true);
  assert.deepEqual(bound.lineage, farLineage);

  // A claim no key bound (an older relay on the owner token): no lineage.
  const claimed = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Claimed chat', relayMode: 'agent', model: 'gpt-5.4-mini', origin: { ...PAIRED_ORIGIN, lineage: [{ relayId: 'relay-id-win', conversationId: 'conv-innocent' }] } },
    headers: agentHeaders,
  });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const unbound = storedOrigin(fx, claimed.body.conversationId);
  assert.equal(unbound.verified, false);
  assert.equal(unbound.lineage, undefined);
});

// ─── A session linked to a milestone ─────────────────────────────────────────

test('a bootstrap and update_session take a milestone with its project: stored, answered, shown; never beside a slice', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  const m1 = createProjectService({ db: fx.db, selfRelayId: SELF_ID }).readProject('alpha').milestones[0].id;
  const body = { title: 'Milestone lead', relayMode: 'agent', model: 'gpt-5.4-mini' };
  const created = await fx.call('POST /api/conversation/bootstrap', { body: { ...body, project: 'alpha', milestone: 'm1' } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const ref = { homeRelayId: SELF_ID, projectId: ids.alpha, sliceId: null, milestoneId: m1 };
  assert.deepEqual(created.body.projectRef, ref);
  assert.equal(storedRef(fx, created.body.conversationId).milestoneId, m1);
  const detail = await fx.call('GET /api/conversation/:id', { params: { id: created.body.conversationId }, query: {} });
  assert.deepEqual(detail.body.projectRef, ref);

  const before = fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  for (const [extra, pattern] of [
    [{ project: 'alpha', slice: 's1', milestone: 'm1' }, /a slice or to a milestone, not both/],
    [{ milestone: 'm1' }, /a milestone needs its project/],
    [{ project: 'alpha', milestone: 'm9' }, /no such milestone in this project/],
    [{ project: 'beta', milestone: m1 }, /no such milestone in this project/],
  ]) {
    const refused = await fx.call('POST /api/conversation/bootstrap', { body: { ...body, ...extra } });
    assert.equal(refused.body.ok, false, JSON.stringify(extra));
    assert.match(refused.body.error, pattern);
  }
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n, before, 'a refusal creates nothing');

  const { child } = await fx.agentMade();
  const set = await fx.asLocalAgent(child, { settings: { project: 'alpha', milestone: 'm1' } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.changed, ['project', 'milestone']);
  assert.deepEqual(set.body.settings.project, ref);
  const toSlice = await fx.asLocalAgent(child, { settings: { slice: 's1' } });
  assert.deepEqual(toSlice.body.changed, ['slice', 'milestone']);
  assert.deepEqual(storedRef(fx, child).milestoneId, undefined);
  const back = await fx.asLocalAgent(child, { settings: { milestone: m1 } });
  assert.deepEqual(back.body.changed, ['slice', 'milestone']);
  assert.deepEqual([storedRef(fx, child).sliceId, storedRef(fx, child).milestoneId], [null, m1]);
  const both = await fx.asLocalAgent(child, { settings: { slice: 's1', milestone: 'm1' } });
  assert.equal(both.status, 400);
  assert.match(both.body.error, /milestone and slice cannot both be set/);
  assert.equal(storedRef(fx, child).milestoneId, m1, 'nothing changed');
});

// ─── PATCH …/settings (update_session) ───────────────────────────────────────

test('update_session sets a project and slice, a slice alone, and project null clears them', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  const { child } = await fx.agentMade();

  const set = await fx.asLocalAgent(child, { settings: { project: 'alpha', slice: 's1' } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.changed, ['project', 'slice']);
  assert.deepEqual(set.body.settings.project, { homeRelayId: SELF_ID, projectId: ids.alpha, sliceId: ids.s1 });
  assert.equal(storedRef(fx, child).sliceId, ids.s1);

  const again = await fx.asLocalAgent(child, { settings: { project: 'alpha' } });
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.changed, [], 'the same project keeps its slice');
  assert.equal(storedRef(fx, child).sliceId, ids.s1);

  const slice = await fx.asLocalAgent(child, { settings: { slice: 's2' } });
  assert.deepEqual(slice.body.changed, ['slice']);
  assert.equal(storedRef(fx, child).sliceId, ids.s2);

  const detail = await fx.call('GET /api/conversation/:id', { params: { id: child }, query: {} });
  assert.deepEqual(detail.body.projectRef, { homeRelayId: SELF_ID, projectId: ids.alpha, sliceId: ids.s2 });

  const cleared = await fx.asLocalAgent(child, { settings: { project: null } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual(cleared.body.changed, ['project', 'slice']);
  assert.equal(cleared.body.settings.project, null);
  assert.equal(fx.row(child).project_ref_json, null);

  const none = await fx.asLocalAgent(child, { settings: { project: null } });
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.changed, []);
});

test('update_session that sets a project or slice files the session\'s earlier turns under it once and answers how many', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  const { child } = await fx.agentMade();
  const tokens = createTokenUsageService({ db: fx.db, now: () => fx.clock.now, timeZone: 'UTC', logger: { log() {}, warn() {} } });
  const turn = (turnId, inputTokens) => {
    const parsed = normalizeTurnTokenUsageReport({ conversationId: child, turnId, runId: 'run-1', models: [{ model: 'composer-2', inputTokens }] });
    assert.equal(parsed.ok, true, parsed.error);
    tokens.recordTurn({ conversationId: child, provider: 'cursor', billing: '', report: parsed.report });
  };
  const filed = () => fx.db.prepare('SELECT turn_id, project_id, slice_id, input_tokens FROM project_usage_turns ORDER BY turn_id').all().map((row) => Object.values(row));
  turn('turn-1', 100);
  turn('turn-2', 40);
  assert.deepEqual(filed(), []);

  const set = await fx.asLocalAgent(child, { settings: { project: 'alpha', slice: 's1' } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.filedTurns, 2);
  assert.deepEqual(filed(), [['turn-1', ids.alpha, ids.s1, 100], ['turn-2', ids.alpha, ids.s1, 40]]);

  // A turn of the session under s1, then the slice moves: only what is not filed yet goes under s2.
  turn('turn-3', 7);
  fx.db.prepare('DELETE FROM project_usage_turns WHERE turn_id = ?').run('turn-2');
  const moved = await fx.asLocalAgent(child, { settings: { slice: 's2' } });
  assert.deepEqual(moved.body.changed, ['slice']);
  assert.equal(moved.body.filedTurns, 1);
  assert.deepEqual(filed(), [['turn-1', ids.alpha, ids.s1, 100], ['turn-2', ids.alpha, ids.s2, 40], ['turn-3', ids.alpha, ids.s1, 7]]);

  // Nothing set, a link cleared, another setting: no count, nothing filed.
  const same = await fx.asLocalAgent(child, { settings: { project: 'alpha' } });
  assert.equal('filedTurns' in same.body, false);
  const cleared = await fx.asLocalAgent(child, { settings: { project: null } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal('filedTurns' in cleared.body, false);
  turn('turn-4', 3);
  const again = await fx.asLocalAgent(child, { settings: { project: 'alpha' } });
  assert.equal(again.body.filedTurns, 1);
  assert.equal(filed().length, 4);
});

test('a step that fails after the project write still answers the turns it filed', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  const { child } = await fx.agentMade();
  const tokens = createTokenUsageService({ db: fx.db, now: () => fx.clock.now, timeZone: 'UTC', logger: { log() {}, warn() {} } });
  for (const turnId of ['turn-1', 'turn-2']) {
    const parsed = normalizeTurnTokenUsageReport({ conversationId: child, turnId, runId: 'run-1', models: [{ model: 'composer-2', inputTokens: 10 }] });
    assert.equal(parsed.ok, true, parsed.error);
    tokens.recordTurn({ conversationId: child, provider: 'cursor', billing: '', report: parsed.report });
  }
  const lead = await fx.owned();
  const group = fx.conversationGroups.createGroup({ name: 'Crew', conversationIds: [lead] }, new Date().toISOString());
  // The group join after the project write fails.
  const place = fx.conversationGroups.setMembership;
  fx.conversationGroups.setMembership = () => ({ ok: false });
  const failed = await fx.asLocalAgent(child, { settings: { project: 'alpha', slice: 's1', group: group.id } });
  fx.conversationGroups.setMembership = place;
  assert.equal(failed.status, 400, JSON.stringify(failed.body));
  assert.equal(failed.body.code, 'SESSION_GROUP_NOT_FOUND');
  assert.deepEqual(failed.body.changed, ['project', 'slice']);
  assert.equal(failed.body.filedTurns, 2);
  assert.equal(storedRef(fx, child).projectId, ids.alpha);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM project_usage_turns').get().n, 2);

  // A cleared link files nothing: the failure names no count.
  fx.conversationGroups.setMembership = () => ({ ok: false });
  const cleared = await fx.asLocalAgent(child, { settings: { project: null, group: group.id } });
  fx.conversationGroups.setMembership = place;
  assert.equal(cleared.status, 400, JSON.stringify(cleared.body));
  assert.equal('filedTurns' in cleared.body, false);
});

test('update_session with a project that cannot take the session changes nothing, not even the other settings', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  const { child } = await fx.agentMade();
  await fx.asLocalAgent(child, { settings: { project: 'alpha', slice: 's1' } });
  const title = fx.row(child).title;
  const cases = [
    [{ title: 'Renamed', project: 'nope' }, E.notFound],
    [{ title: 'Renamed', project: 'gamma' }, E.draft],
    [{ title: 'Renamed', project: 'delta' }, E.archived],
    [{ title: 'Renamed', slice: 'b1' }, E.sliceNotFound],
  ];
  for (const [settings, code] of cases) {
    const refused = await fx.asLocalAgent(child, { settings });
    assert.notEqual(refused.status, 200, JSON.stringify(settings));
    assert.equal(refused.body.code, code, JSON.stringify(refused.body));
    assert.match(refused.body.error, /Nothing was changed\.$/);
    assert.equal(fx.row(child).title, title);
    assert.equal(storedRef(fx, child).sliceId, ids.s1);
  }

  const fresh = await fx.agentMade();
  const alone = await fx.asLocalAgent(fresh.child, { settings: { slice: 's1' } });
  assert.equal(alone.body.code, E.invalid);
  assert.match(alone.body.error, /name project with the slice/);
  assert.equal(fx.row(fresh.child).project_ref_json, null);
});

// ─── Checked again when written; a settled ref only from this relay's own tool ─

const archive = (db, key) => createProjectService({ db, selfRelayId: SELF_ID }).updateProject(owner, key, { archived: true });

test('a project archived while the bootstrap runs rolls it all back: no conversation, no ref', async () => {
  const fx = setup();
  withProjects(fx.db);
  const insert = fx.stmts.insertConv;
  fx.stmts.insertConv = { run: (...args) => { archive(fx.db, 'alpha'); return insert.run(...args); } };
  const before = conversationCount(fx);
  const refused = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Raced', relayMode: 'agent', model: 'gpt-5.4-mini', project: 'alpha', slice: 's1' } });
  assert.equal(refused.body.code, E.archived, JSON.stringify(refused.body));
  assert.match(refused.body.error, /No conversation was created\.$/);
  assert.equal(conversationCount(fx), before);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE project_ref_json IS NOT NULL').get().n, 0);
  fx.stmts.insertConv = insert;

  // A group gone after the lookup takes the project ref down with it.
  const lead = await fx.owned();
  fx.conversationGroups.createGroup({ name: 'Crew', conversationIds: [lead] }, new Date().toISOString());
  const place = fx.conversationGroups.setMembership;
  fx.conversationGroups.setMembership = () => ({ ok: false });
  const counted = conversationCount(fx);
  const gone = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Grouped', relayMode: 'agent', model: 'gpt-5.4-mini', project: 'beta', group: 'Crew' } });
  fx.conversationGroups.setMembership = place;
  assert.equal(gone.status, 400, JSON.stringify(gone.body));
  assert.equal(conversationCount(fx), counted);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE project_ref_json IS NOT NULL').get().n, 0);
});

test('a project archived after the folder moved: the ref is refused at write time and the answer names the folder', async (t) => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-ref-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const fx = setup({ onCwd: (db) => archive(db, 'alpha') });
  const ids = withProjects(fx.db);
  const id = await fx.bootstrap({ title: 'Owner chat', project: 'beta' });
  const ref = storedRef(fx, id);
  const raced = await fx.call(ROUTE, { params: { id }, body: { settings: { cwd: folder, project: 'alpha' } } });
  assert.equal(raced.body.code, E.archived, JSON.stringify(raced.body));
  assert.deepEqual(raced.body.changed, ['cwd']);
  assert.match(raced.body.error, /These settings were changed before: cwd\.$/);
  assert.deepEqual(storedRef(fx, id), ref, 'the ref is unchanged');
  assert.notEqual(storedRef(fx, id).projectId, ids.alpha);
});

test('a settled ref from a paired relay is stored only from this relay\'s own relay_tool', async () => {
  const fx = setup();
  withProjects(fx.db);
  const far = { homeRelayId: 'relay-id-win', projectId: 'proj-far-0001', sliceId: 'slice-far-0001' };

  // The owner token (or anyone else) cannot hand one in.
  const plain = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Owner', relayMode: 'agent', model: 'gpt-5.4-mini', settledProjectRef: far } });
  assert.equal(plain.status, 200);
  assert.equal(plain.body.projectRef, null);
  assert.equal(fx.row(plain.body.conversationId).project_ref_json, null);
  const before = conversationCount(fx);
  const named = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Owner', relayMode: 'agent', model: 'gpt-5.4-mini', project: 'proj-far-0001', settledProjectRef: far } });
  assert.equal(named.body.code, E.notFound, 'looked up here instead');
  assert.equal(conversationCount(fx), before);
  const patched = await fx.call(ROUTE, { params: { id: plain.body.conversationId }, body: { settings: { project: 'proj-far-0001' }, settledProjectRef: far } });
  assert.equal(patched.body.code, E.notFound);
  assert.equal(fx.row(plain.body.conversationId).project_ref_json, null);
  const peer = await fx.asPairedAgent(plain.body.conversationId, { settings: { project: 'proj-far-0001' }, settledProjectRef: far }, { origin: PAIRED_ORIGIN });
  assert.notEqual(peer.status, 200);
  assert.equal(fx.row(plain.body.conversationId).project_ref_json, null);

  // This relay's own relay_tool (the loopback) settled it with that relay.
  const lead = await fx.owned();
  const child = await fx.bootstrap({ title: 'Agent chat', origin: LOCAL_ORIGIN(lead), project: 'proj-far-0001', settledProjectRef: far }, loopbackHeaders, true);
  assert.deepEqual({ ...storedRef(fx, child), setAt: undefined }, { ...far, setAt: undefined });
  const other = await fx.agentMade();
  const set = await fx.asLocalAgent(other.child, { settings: { project: 'proj-far-0001' }, settledProjectRef: far });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.changed, ['project', 'slice']);
  assert.equal(storedRef(fx, other.child).homeRelayId, 'relay-id-win');
});

test('a paired relay hands in the ref of a project it keeps itself; one naming another home, or unchecked, is looked up here', async () => {
  const fx = setup();
  withProjects(fx.db);
  const own = { homeRelayId: 'relay-id-win', projectId: 'proj-far-0001', sliceId: 'slice-far-0001' };
  const third = { homeRelayId: 'relay-id-third', projectId: 'proj-far-0002', sliceId: null };
  const peer = { headers: agentHeaders, principal: peerPrincipal(WIN) };

  // create_session from that relay: the session starts linked to its project.
  const before = conversationCount(fx);
  for (const ref of [third, { ...own, unverified: true }]) {
    const refused = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Paired chat', relayMode: 'agent', model: 'gpt-5.4-mini', origin: PAIRED_ORIGIN, project: ref.projectId, settledProjectRef: ref }, ...peer });
    assert.equal(refused.body.code, E.notFound, JSON.stringify(ref));
  }
  assert.equal(conversationCount(fx), before);
  const id = await fx.bootstrap({ title: 'Paired chat', origin: PAIRED_ORIGIN, project: own.projectId, slice: own.sliceId, settledProjectRef: own }, agentHeaders, false, peerPrincipal(WIN));
  assert.deepEqual({ ...storedRef(fx, id), setAt: undefined }, { ...own, setAt: undefined });

  // update_session of the session that relay's conversation started.
  const cleared = await fx.asPairedAgent(id, { settings: { project: null } }, { origin: PAIRED_ORIGIN });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  const wrong = await fx.asPairedAgent(id, { settings: { project: third.projectId }, settledProjectRef: third }, { origin: PAIRED_ORIGIN });
  assert.equal(wrong.body.code, E.notFound);
  const set = await fx.asPairedAgent(id, { settings: { project: own.projectId }, settledProjectRef: own }, { origin: PAIRED_ORIGIN });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.deepEqual(set.body.changed, ['project', 'slice']);
  assert.equal(storedRef(fx, id).homeRelayId, 'relay-id-win');
});

// ─── A paused project holds an agent's new session ──────────────────────────

const pause = (db, key) => createProjectService({ db, selfRelayId: SELF_ID })
  .updateProject(owner, key, { state: 'paused', pausedUntil: '2026-12-20', pauseNote: 'Waiting on the vendor quote' });
const queueCount = (fx) => fx.db.prepare('SELECT COUNT(*) AS n FROM queue').get().n;
const launches = (fx) => fx.calls.filter(([name]) => name === 'ensureWorker').length;
const counts = (fx) => ({ conversations: conversationCount(fx), queue: queueCount(fx), workers: launches(fx) });
const BROWSER = Object.freeze({ kind: 'browser', sessionId: 'browser-session-1' });

// Refused with PROJECT_PAUSED and nothing created.
async function assertHeld(fx, request, label) {
  const before = counts(fx);
  const refused = await fx.call('POST /api/conversation/bootstrap', request);
  assert.equal(refused.status, 409, `${label}: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.code, E.paused, label);
  assert.deepEqual(counts(fx), before, `${label}: nothing created`);
  return refused.body;
}

async function assertStarted(fx, request, label) {
  const created = await fx.call('POST /api/conversation/bootstrap', request);
  assert.equal(created.status, 200, `${label}: ${JSON.stringify(created.body)}`);
  return created.body.conversationId;
}

test('a paused project refuses an agent\'s new session and creates nothing; with the Allow it starts and the flag is not stored', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  pause(fx.db, 'alpha');
  const lead = await fx.owned();
  const body = { title: 'Agent chat', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), project: 'alpha', slice: 's1' };
  const refused = await assertHeld(fx, { body, headers: loopbackHeaders, loopback: true }, 'this relay\'s agent');
  assert.match(refused.error, /^The project "alpha" is paused until 2026-12-20: a new agent session on it needs the owner's Allow\. No conversation was created\.$/);
  assert.deepEqual(refused.details, { projectId: ids.alpha, key: 'alpha', pausedUntil: '2026-12-20T00:00:00.000Z' });
  assert.ok(!/Alpha|vendor/.test(JSON.stringify(refused)), 'never the name or the pause note');
  // Anything but `true` is no Allow.
  await assertHeld(fx, { body: { ...body, pausedProjectAllowed: 'true' }, headers: loopbackHeaders, loopback: true }, 'a string flag');

  const id = await assertStarted(fx, { body: { ...body, pausedProjectAllowed: true }, headers: loopbackHeaders, loopback: true }, 'allowed');
  assert.deepEqual(Object.keys(storedRef(fx, id)).sort(), ['homeRelayId', 'projectId', 'setAt', 'sliceId']);
  assert.equal(storedRef(fx, id).sliceId, ids.s1);
  assert.ok(!JSON.stringify(fx.row(id)).includes('pausedProjectAllowed'), 'the flag is never stored');
});

test('the person\'s own New Chat on a paused project is never held', async () => {
  const fx = setup();
  withProjects(fx.db);
  pause(fx.db, 'alpha');
  const body = { title: 'My chat', relayMode: 'agent', model: 'gpt-5.4-mini', project: 'alpha' };
  const owned = await assertStarted(fx, { body }, 'the owner token');
  assert.equal(storedRef(fx, owned).homeRelayId, SELF_ID);
  await assertStarted(fx, { body, principal: BROWSER }, 'a browser');
});

test('the pausedProjectAllowed flag counts only on the loopback or a paired relay\'s key', async () => {
  const fx = setup();
  withProjects(fx.db);
  pause(fx.db, 'alpha');
  const body = { title: 'Far chat', relayMode: 'agent', model: 'gpt-5.4-mini', project: 'alpha', origin: PAIRED_ORIGIN, pausedProjectAllowed: true };
  // An older relay on the owner token, or a browser, speaking for another relay's agent.
  await assertHeld(fx, { body, headers: agentHeaders }, 'the owner token with remote facts');
  await assertHeld(fx, { body, headers: agentHeaders, principal: BROWSER }, 'a browser with remote facts');
  // An agent's or the cli token's own request never gets that far.
  for (const [label, principal] of [['a session token', agentPrincipal('conv-direct')], ['the cli token', CLI_AGENT_PRINCIPAL]]) {
    const before = counts(fx);
    const direct = await fx.call('POST /api/conversation/bootstrap', { body, principal });
    assert.equal(direct.status, 403, `${label}: ${JSON.stringify(direct.body)}`);
    assert.deepEqual(counts(fx), before, label);
  }
  // A paired relay's current key: held without the flag, started with it.
  const { pausedProjectAllowed: _flag, ...unflagged } = body;
  await assertHeld(fx, { body: unflagged, headers: agentHeaders, principal: peerPrincipal(WIN) }, 'a peer without the flag');
  const id = await assertStarted(fx, { body, headers: agentHeaders, principal: peerPrincipal(WIN) }, 'a peer with the flag');
  assert.equal(storedOrigin(fx, id).verified, true);
  assert.equal(storedRef(fx, id).paused, undefined);
});

test('a paired relay\'s paused project settled by this relay\'s own tool is held from the loopback; its pause is never stored', async () => {
  const fx = setup();
  withProjects(fx.db);
  const lead = await fx.owned();
  const far = { homeRelayId: 'relay-id-win', projectId: 'proj-far-0001', sliceId: null, paused: { key: 'far-plan', pausedUntil: null } };
  const body = { title: 'Agent chat', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), project: 'far-plan', settledProjectRef: far };
  const refused = await assertHeld(fx, { body, headers: loopbackHeaders, loopback: true }, 'settled and paused');
  assert.match(refused.error, /^The project "far-plan" is paused: /);
  const id = await assertStarted(fx, { body: { ...body, pausedProjectAllowed: true }, headers: loopbackHeaders, loopback: true }, 'allowed');
  assert.deepEqual(Object.keys(storedRef(fx, id)).sort(), ['homeRelayId', 'projectId', 'setAt', 'sliceId']);
  // A settled ref from anyone else is not believed, and neither is its pause.
  const plain = await assertStarted(fx, { body: { title: 'Owner', relayMode: 'agent', model: 'gpt-5.4-mini', settledProjectRef: far } }, 'the owner token');
  assert.equal(fx.row(plain).project_ref_json, null);
});

test('update_session on a paused project is not held', async () => {
  const fx = setup();
  const ids = withProjects(fx.db);
  pause(fx.db, 'alpha');
  const { child } = await fx.agentMade();
  const set = await fx.asLocalAgent(child, { settings: { project: 'alpha', slice: 's2' } });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(storedRef(fx, child).sliceId, ids.s2);
  assert.equal(storedRef(fx, child).paused, undefined);
});
