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

// PATCH /api/conversation/:id/settings (the relay_tool tool's
// update_session) and the owner's "agents in this conversation may start
// sessions" on PATCH …/preferences, against the REAL schema. Relay names,
// titles and folders are fictional.

const ROUTE = 'PATCH /api/conversation/:id/settings';
const PREFERENCES = 'PATCH /api/conversation/:id/preferences';
const LOCAL_ORIGIN = (conversationId) => ({
  relayId: 'relay-id-self',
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
// The paired relay as this relay lists it; its requests come with its own key.
const WIN = { id: 'r-win', relayId: 'relay-id-win', name: 'win-test', url: 'https://relay-a.example.test', epoch: 0 };
const loopbackHeaders = { 'x-oar-remote-origin': 'self', 'x-oar-remote-hops': '0' };

let tempRoot = '';
let FOLDER_A = '';
let FOLDER_B = '';

test.before(() => {
  tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-settings-')));
  FOLDER_A = path.join(tempRoot, 'alpha');
  FOLDER_B = path.join(tempRoot, 'beta');
  fs.mkdirSync(FOLDER_A);
  fs.mkdirSync(FOLDER_B);
});

test.after(() => {
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
});

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

function setup({ sdkSessionId = '', workerStatus = 'ready', onLaunch = null, processListThrows = false, onWorkspaceState = null, rightLevels = {} } = {}) {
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

// ─── The owner's "may start sessions" switch ─────────────────────────────────

test('the owner turns "may start sessions" on and off; the list and the detail payload show it, the pages hear it', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  assert.equal(fx.row(child).may_create_sessions, null, 'off unless set');
  const on = await fx.call(PREFERENCES, { params: { id: child }, body: { clientId: 'client-a', mayCreateSessions: true } });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.mayCreateSessions, true);
  assert.equal(fx.row(child).may_create_sessions, 1);
  assert.equal(fx.events('conversation_preferences_updated').at(-1).mayCreateSessions, true);
  const list = await fx.call('GET /api/conversations', { query: {} });
  assert.equal(list.body.conversations.find((entry) => entry.id === child).mayCreateSessions, true);
  const detail = await fx.call('GET /api/conversation/:id', { params: { id: child }, query: {} });
  assert.equal(detail.body.mayCreateSessions, true);
  // Another preference write leaves it alone.
  await fx.call(PREFERENCES, { params: { id: child }, body: { clientId: 'client-a', thinkingEnabled: false } });
  assert.equal(fx.row(child).may_create_sessions, 1);
  const off = await fx.call(PREFERENCES, { params: { id: child }, body: { mayCreateSessions: false } });
  assert.equal(off.body.mayCreateSessions, false);
  assert.equal(fx.row(child).may_create_sessions, 0);
});

test('no agent sets "may start sessions": the preferences route refuses a paired relay\'s and this relay\'s own agents', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const paired = await fx.call(PREFERENCES, { params: { id: child }, body: { mayCreateSessions: true }, headers: agentHeaders });
  assert.equal(paired.status, 403);
  assert.match(paired.body.error, /owner's setting alone/);
  const local = await fx.call(PREFERENCES, { params: { id: child }, body: { mayCreateSessions: true }, headers: loopbackHeaders, loopback: true });
  assert.equal(local.status, 403);
  assert.equal(fx.row(child).may_create_sessions, null);
  const typed = await fx.call(PREFERENCES, { params: { id: child }, body: { mayCreateSessions: 'yes' } });
  assert.equal(typed.status, 400);
  // Nor through the settings route.
  const viaTool = await fx.asLocalAgent(child, { settings: { may_create_sessions: true } });
  assert.equal(viaTool.status, 400);
  assert.match(viaTool.body.error, /Not a setting an agent may change: may_create_sessions/);
  assert.equal(fx.row(child).may_create_sessions, null);
});

// ─── PATCH …/settings ────────────────────────────────────────────────────────

test('an agent changes an agent-made session\'s settings through the owner\'s code paths, with their broadcasts', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  fx.emitted.length = 0;
  const result = await fx.asLocalAgent(child, {
    settings: { model: 'claude-opus-5', effort: 'high', mode: 'plan', auto_compact_window: 200000, title: 'Docs pass', thinking_enabled: false, thinking_display: 'omitted' },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(result.body.ownerStarted, false);
  assert.deepEqual(result.body.changed, ['model', 'effort', 'mode', 'auto_compact_window', 'title', 'thinking_enabled', 'thinking_display']);
  assert.equal(result.body.settings.model, 'claude-opus-5');
  assert.equal(result.body.settings.effort, 'high');
  assert.equal(result.body.settings.mode, 'plan');
  assert.equal(result.body.settings.auto_compact_window, 200000);
  assert.equal(result.body.settings.title, 'Docs pass');
  assert.equal(result.body.settings.thinking_enabled, false);
  assert.equal(result.body.settings.thinking_display, 'omitted');
  const stored = fx.row(child);
  assert.equal(stored.preferred_model, 'claude-opus-5');
  assert.equal(stored.preferred_reasoning_effort, 'high');
  assert.equal(stored.preferred_relay_mode, 'plan');
  assert.equal(stored.auto_compact_window, 200000);
  assert.equal(stored.title, 'Docs pass');
  assert.equal(stored.title_source, 'manual');
  assert.equal(stored.thinking_enabled, 0);
  // The open page learns of it at once, from the events its own controls cause.
  const preferences = fx.events('conversation_preferences_updated');
  assert.equal(preferences.length, 1);
  assert.equal(preferences[0].preferredModel, 'claude-opus-5');
  assert.equal(preferences[0].senderClientId, null);
  assert.equal(fx.events('conversation_title_updated')[0].title, 'Docs pass');
});

test('a setting that is already so changes nothing and says so; a window snaps and the answer says to what', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  await fx.asLocalAgent(child, { settings: { effort: 'high' } });
  const same = await fx.asLocalAgent(child, { settings: { effort: 'high' } });
  assert.equal(same.status, 200);
  assert.deepEqual(same.body.changed, []);
  const snapped = await fx.asLocalAgent(child, { settings: { auto_compact_window: 180000 } });
  assert.equal(snapped.body.settings.auto_compact_window, 200000);
  assert.match(snapped.body.notes.join(' '), /180000 was taken as 200000/);
  const auto = await fx.asLocalAgent(child, { settings: { auto_compact_window: 'auto' } });
  assert.deepEqual(auto.body.changed, ['auto_compact_window']);
  assert.equal(auto.body.settings.auto_compact_window, 'auto');
  assert.equal(fx.row(child).auto_compact_window, null);
});

test('a session the owner started: a paired agent needs owner_approved, a dry run says so and writes nothing', async () => {
  const fx = setup();
  const lead = await fx.owned();
  const dry = await fx.asPairedAgent(lead, { settings: { model: 'claude-opus-5' }, dry_run: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.dryRun, true);
  assert.equal(dry.body.ownerStarted, true);
  assert.deepEqual(dry.body.changed, ['model']);
  assert.notEqual(fx.row(lead).preferred_model, 'claude-opus-5');
  const refused = await fx.asPairedAgent(lead, { settings: { model: 'claude-opus-5' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'REMOTE_RELAY_PERMISSION');
  assert.notEqual(fx.row(lead).preferred_model, 'claude-opus-5');
  const local = await fx.asLocalAgent(lead, { settings: { model: 'claude-opus-5' } });
  assert.equal(local.status, 403, 'this relay\'s own agents too');
  // A paired relay signed in with its key: `owner_approved` is ignored
  // (origin binding §6.4); a session it did not start stays the owner's.
  const keyed = await fx.asPairedAgent(lead, { settings: { model: 'claude-opus-5' }, owner_approved: true });
  assert.equal(keyed.status, 403);
  assert.equal(keyed.body.code, 'REMOTE_RELAY_PERMISSION');
  // An older relay on the owner token states it, as before keys: the owner
  // token is the owner's.
  const allowed = await fx.asPairedAgent(lead, { settings: { model: 'claude-opus-5' }, owner_approved: true }, { ownerToken: true });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.equal(fx.row(lead).preferred_model, 'claude-opus-5');
  // The owner needs nobody's leave.
  const owner = await fx.call(ROUTE, { params: { id: lead }, body: { settings: { effort: 'low' } } });
  assert.equal(owner.status, 200);
});

test('free only for the conversation that started the session; a sibling, the creator, another worker and a paired agent need the Allow', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  const sibling = await fx.bootstrap({ title: 'Sibling', origin: LOCAL_ORIGIN(lead) }, loopbackHeaders, true);
  const worker = await fx.owned();
  const tryAs = (target, caller) => fx.asLocalAgent(target, { settings: { effort: 'low' } }, { caller });

  // The conversation that started it: free, and the dry run says so.
  const dry = await fx.asLocalAgent(child, { settings: { effort: 'high' }, dry_run: true }, { caller: lead });
  assert.equal(dry.body.startedByCaller, true);
  assert.equal(dry.body.approvalNeeded, false);
  assert.equal((await tryAs(child, lead)).status, 200);

  // A sibling started by the same lead, the child acting on its creator, and
  // a worker of another conversation: all need the Allow.
  for (const [target, caller, what] of [[sibling, child, 'a sibling'], [lead, child, 'the creator'], [child, worker, 'another conversation\'s worker'], [child, null, 'no origin at all']]) {
    const checked = await fx.asLocalAgent(target, { settings: { effort: 'medium' }, dry_run: true }, { caller });
    assert.equal(checked.body.approvalNeeded, true, what);
    const refused = await tryAs(target, caller);
    assert.equal(refused.status, 403, what);
    assert.equal(refused.body.code, 'REMOTE_RELAY_PERMISSION', what);
    const allowed = await fx.asLocalAgent(target, { settings: { effort: 'medium' }, owner_approved: true }, { caller });
    assert.equal(allowed.status, 200, what);
  }

  // A paired relay's agent: free on a session it started (same relay, same
  // conversation), not on one another of its conversations started, nor on
  // one this relay's agent started.
  const remoteMade = await fx.bootstrap({ title: 'From afar', origin: PAIRED_ORIGIN }, agentHeaders, false, peerPrincipal(WIN));
  assert.equal((await fx.asPairedAgent(remoteMade, { settings: { effort: 'low' } }, { origin: PAIRED_ORIGIN })).status, 200);
  const otherConversation = await fx.asPairedAgent(remoteMade, { settings: { effort: 'high' } }, { origin: { ...PAIRED_ORIGIN, conversationId: 'conv-other-on-that-relay' } });
  assert.equal(otherConversation.status, 403);
  // The same relay on the owner token (unverified): no match with its key's session.
  const onToken = await fx.asPairedAgent(remoteMade, { settings: { effort: 'high' } }, { origin: PAIRED_ORIGIN, ownerToken: true });
  assert.equal(onToken.status, 403);
  const onLocal = await fx.asPairedAgent(child, { settings: { effort: 'high' } }, { origin: { ...PAIRED_ORIGIN, conversationId: lead } });
  assert.equal(onLocal.status, 403, 'a paired agent naming a local conversation is no local creator');
  // A peer key's `owner_approved` is ignored, on a session it did not start.
  const approvedClaim = await fx.asPairedAgent(child, { settings: { effort: 'high' }, owner_approved: true }, { origin: PAIRED_ORIGIN });
  assert.equal(approvedClaim.status, 403);
  assert.equal(approvedClaim.body.code, 'REMOTE_RELAY_PERMISSION');
  // A session started on the owner token (an unverified creator) is nobody's.
  const claimedMade = await fx.bootstrap({ title: 'Claimed', origin: PAIRED_ORIGIN }, agentHeaders);
  assert.equal(JSON.parse(fx.db.prepare('SELECT origin_json FROM conversations WHERE id = ?').get(claimedMade).origin_json).verified, false);
  assert.equal((await fx.asPairedAgent(claimedMade, { settings: { effort: 'low' } }, { origin: PAIRED_ORIGIN })).status, 403);
});

test('a paired relay\'s key never moves a session to another folder', async () => {
  const fx = setup();
  const remoteMade = await fx.bootstrap({ title: 'From afar', origin: PAIRED_ORIGIN }, agentHeaders, false, peerPrincipal(WIN));
  const moved = await fx.asPairedAgent(remoteMade, { settings: { cwd: FOLDER_B } }, { origin: PAIRED_ORIGIN });
  assert.equal(moved.status, 403, JSON.stringify(moved.body));
  assert.equal(moved.body.code, 'REMOTE_RELAY_PERMISSION');
  assert.match(moved.body.error, /cannot change a session's folder/);
});

test('group: by id, by name (case-insensitive), none and null take it out; a new name needs the groups right', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const other = await fx.owned();
  const hand = await fx.call('POST /api/conversation-groups', { body: { name: 'Docs batch', conversationIds: [other] } });
  const groupId = hand.body.group.id;

  const byId = await fx.asLocalAgent(child, { settings: { group: groupId } });
  assert.equal(byId.status, 200, JSON.stringify(byId.body));
  assert.deepEqual(byId.body.changed, ['group']);
  assert.equal(byId.body.settings.group.id, groupId);
  assert.ok(fx.events('conversation_group_changed').some((event) => event.groupId === groupId && event.conversationIds.includes(child)));

  const out = await fx.asLocalAgent(child, { settings: { group: null } });
  assert.deepEqual(out.body.changed, ['group']);
  assert.equal(out.body.settings.group, null);

  const byName = await fx.asLocalAgent(child, { settings: { group: 'docs BATCH' } });
  assert.equal(byName.body.settings.group.id, groupId);
  assert.equal((await fx.asLocalAgent(child, { settings: { group: 'Docs batch' } })).body.changed.length, 0);

  // A new name without the owner's `groups` right: refused, nothing changed.
  const groupsBefore = fx.conversationGroups.listGroups().length;
  const refused = await fx.asLocalAgent(child, { settings: { group: '  Release   prep ', effort: 'low' } });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'AGENT_RIGHT_REQUIRED');
  assert.equal(refused.body.error, 'The owner has not allowed this agent to make session groups: there is no group "Release prep" here. Name an existing group, or ask for it through relay_tool, which asks the owner. Nothing was changed.');
  assert.equal(fx.conversationGroups.listGroups().length, groupsBefore);
  assert.notEqual(fx.row(child).preferred_reasoning_effort, 'low', 'nothing else is written either');
  // The dry run plans it and decides nothing.
  const dry = await fx.asLocalAgent(child, { settings: { group: 'Release prep' }, dry_run: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.deepEqual(dry.body.group, { action: 'create', name: 'Release prep' });
  // The person may: a new name makes the group.
  const made = await fx.call(ROUTE, { params: { id: child }, body: { settings: { group: '  Release   prep ' } } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.groupCreated.name, 'Release prep');
  assert.equal(made.body.settings.group.id, made.body.groupCreated.id);

  const none = await fx.asLocalAgent(child, { settings: { group: 'none' } });
  assert.equal(none.body.settings.group, null);
  // The person's group stays, empty, when an agent takes its last member out.
  assert.equal(fx.conversationGroups.getGroup(made.body.groupCreated.id).name, 'Release prep');
});

test('a group the settings route made is one create_session can name; a new one needs the groups right', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  const made = await fx.call(ROUTE, { params: { id: child }, body: { settings: { group: 'Release prep' } } });
  const groupId = made.body.groupCreated.id;
  // Both resolve against the same list with the same rule.
  const byName = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Next part', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), group: 'release PREP' }, headers: loopbackHeaders, loopback: true,
  });
  assert.equal(byName.status, 200, JSON.stringify(byName.body));
  assert.equal(byName.body.group.id, groupId);
  const list = await fx.call('GET /api/conversations', { query: {} });
  const rows = list.body.conversations.filter((entry) => entry.groupId === groupId).map((entry) => entry.id).sort();
  assert.deepEqual(rows, [child, byName.body.conversationId].sort());
  // A new name from this relay's agent without the right: refused, nothing
  // created (no group, no conversation).
  const groupsBefore = fx.conversationGroups.listGroups().length;
  const count = () => fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  const conversationsBefore = count();
  const unknown = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Elsewhere', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), group: 'Not there', groupCreateAllowed: true }, headers: loopbackHeaders, loopback: true,
  });
  assert.equal(unknown.status, 403, JSON.stringify(unknown.body));
  assert.equal(unknown.body.code, 'AGENT_RIGHT_REQUIRED');
  assert.match(unknown.body.error, /no group "Not there" here\..*No conversation was created\.$/);
  assert.equal(count(), conversationsBefore);
  assert.equal(fx.conversationGroups.listGroups().length, groupsBefore, 'no group made');
  // The person's own bootstrap naming an unknown group is refused as before.
  const person = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Mine', relayMode: 'agent', model: 'gpt-5.4-mini', group: 'Not there' } });
  assert.equal(person.status, 400);
  assert.equal(person.body.code, 'SESSION_GROUP_NOT_FOUND');
});

test('group: an unknown id and an ambiguous name are refused with the groups listed, nothing changed', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const a = await fx.owned();
  const b = await fx.owned();
  await fx.call('POST /api/conversation-groups', { body: { name: 'Release', conversationIds: [a] } });
  await fx.call('POST /api/conversation-groups', { body: { name: 'release', conversationIds: [b] } });
  const unknown = await fx.asLocalAgent(child, { settings: { group: 'grp_missing', model: 'claude-opus-5' } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, 'SESSION_GROUP_NOT_FOUND');
  assert.match(unknown.body.error, /Nothing was changed\./);
  assert.notEqual(fx.row(child).preferred_model, 'claude-opus-5', 'the other settings are not written either');
  const ambiguous = await fx.asLocalAgent(child, { settings: { group: 'RELEASE' } });
  assert.equal(ambiguous.status, 400);
  assert.equal(ambiguous.body.code, 'SESSION_GROUP_AMBIGUOUS');
  assert.equal(ambiguous.body.groups.length, 2);
  const long = await fx.call(ROUTE, { params: { id: child }, body: { settings: { group: 'x'.repeat(61) } } });
  assert.equal(long.status, 400);
  assert.match(long.body.error, /at most 60 characters/);
});

test('the settings route refuses an unknown session, a bad value and a mode the relay lacks', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const missing = await fx.asLocalAgent('conv-missing', { settings: { effort: 'high' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'SESSION_NOT_FOUND');
  assert.equal((await fx.asLocalAgent(child, { settings: {} })).status, 400);
  assert.equal((await fx.asLocalAgent(child, { settings: 'model' })).status, 400);
  assert.match((await fx.asLocalAgent(child, { settings: { thinking_display: 'raw' } })).body.error, /thinking_display/);
});

test('cwd: a session that never ran saves the folder; a busy one is refused with the reason', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const saved = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_A } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.changed, ['cwd']);
  assert.equal(saved.body.relaunched, false);
  assert.equal(saved.body.settings.cwd, FOLDER_A);
  assert.ok(fx.events('conversation_workspace_root_updated').some((event) => event.conversationId === child));
  // The same folder again: nothing to do.
  assert.deepEqual((await fx.asLocalAgent(child, { settings: { cwd: FOLDER_A } })).body.changed, []);

  fx.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-busy', ?, 'work', 'processing', '2026-10-13T10:00:00.000Z')`).run(child);
  const busy = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_B, effort: 'low' } });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'SESSION_BUSY');
  assert.match(busy.body.reason, /turn is queued or running/);
  assert.notEqual(fx.row(child).preferred_reasoning_effort, 'low', 'nothing else is written');

  const relative = await fx.asLocalAgent(child, { settings: { cwd: 'relative/folder' } });
  assert.equal(relative.status, 400);
});

test('cwd: a session with a CLI is relaunched in the new folder through the owner\'s relaunch path', async () => {
  const fx = setup({ sdkSessionId: 'sess-fixture' });
  const { child } = await fx.agentMade();
  const launchesBefore = fx.calls.length;
  const moved = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_B } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.relaunched, true);
  assert.equal(moved.body.settings.cwd, FOLDER_B);
  assert.ok(fx.calls.slice(launchesBefore).some(([kind]) => kind === 'ensureWorker'));
});

test('cwd: a failed relaunch is reported and nothing else is written', async () => {
  const fx = setup({ sdkSessionId: 'sess-fixture' });
  const { child } = await fx.agentMade();
  fx.launch.ok = false;
  const failed = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_A, effort: 'low' } });
  assert.notEqual(failed.status, 200);
  assert.equal(failed.body.ok, false);
  assert.notEqual(fx.row(child).preferred_reasoning_effort, 'low');
});

// ─── Groups the owner made (fix round 1) ─────────────────────────────────────

test('an agent never removes a group the owner made: "none" on its last member leaves it, empty, kept through the repair, and nameable', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const hand = await fx.call('POST /api/conversation-groups', { body: { name: 'Owner batch', conversationIds: [child] } });
  const groupId = hand.body.group.id;
  const out = await fx.asLocalAgent(child, { settings: { group: 'none' } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(out.body.settings.group, null);
  const kept = fx.conversationGroups.getGroup(groupId);
  assert.ok(kept, 'the owner\'s group stays');
  assert.ok(kept.keptEmptyAt);
  assert.equal(kept.agentMade, false);
  // The boot repair and the sweep pass it by; agents still see and name it.
  assert.equal(fx.conversationGroups.repair().groupsRemoved, 0);
  assert.equal(fx.conversationGroups.sweepEmpty(), 0);
  assert.deepEqual(fx.conversationGroups.listGroups().find((group) => group.id === groupId), { id: groupId, name: 'Owner batch', memberCount: 0 });
  const back = await fx.asLocalAgent(child, { settings: { group: 'owner batch' } });
  assert.equal(back.body.settings.group.id, groupId);
  assert.equal(fx.conversationGroups.getGroup(groupId).keptEmptyAt, null, 'a member back: an ordinary group again');
});

test('moving the last member of an owner\'s group into another group or a new one keeps the owner\'s group too', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const other = await fx.owned();
  const owner = (await fx.call('POST /api/conversation-groups', { body: { name: 'Owner batch', conversationIds: [child] } })).body.group.id;
  const target = (await fx.call('POST /api/conversation-groups', { body: { name: 'Target batch', conversationIds: [other] } })).body.group.id;
  assert.equal((await fx.asLocalAgent(child, { settings: { group: target } })).status, 200);
  assert.ok(fx.conversationGroups.getGroup(owner), 'kept after a join elsewhere');
  await fx.asLocalAgent(child, { settings: { group: owner } });
  assert.equal((await fx.asLocalAgent(child, { settings: { group: 'none' } })).status, 200);
  assert.ok(fx.conversationGroups.getGroup(owner), 'kept after a move out');
});

test('the agent path makes no group without the right; the owner\'s own moves still remove an empty group', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const made = await fx.asLocalAgent(child, { settings: { group: 'Agent batch' } });
  assert.equal(made.status, 403);
  assert.equal(fx.conversationGroups.listGroups().some((group) => group.name === 'Agent batch'), false);
  // By hand, as before: the owner's own move out deletes the empty group.
  const hand = (await fx.call('POST /api/conversation-groups', { body: { name: 'Hand batch', conversationIds: [child] } })).body.group.id;
  await fx.call('DELETE /api/conversation/:id/group', { params: { id: child } });
  assert.equal(fx.conversationGroups.getGroup(hand), null);
});

test('two calls that make the same group name side by side end in one group', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  const second = await fx.bootstrap({ title: 'Second', origin: LOCAL_ORIGIN(lead) }, loopbackHeaders, true);
  // A folder change makes each call wait once, so the two interleave.
  // The person's calls (only the person makes groups).
  const [a, b] = await Promise.all([
    fx.call(ROUTE, { params: { id: child }, body: { settings: { group: 'Shared batch', cwd: FOLDER_A } } }),
    fx.call(ROUTE, { params: { id: second }, body: { settings: { group: 'Shared batch', cwd: FOLDER_B } } }),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  assert.equal(a.body.settings.group.id, b.body.settings.group.id);
  assert.equal(fx.conversationGroups.listGroups().filter((group) => group.name === 'Shared batch').length, 1);
});

// ─── Partial writes and the folder's last checks (fix round 1) ───────────────

test('a step that fails after another wrote answers changed with what was written', async () => {
  let groupToDrop = null;
  const fx = setup({
    sdkSessionId: 'sess-fixture',
    // The group goes while the CLI relaunches: the join after it fails.
    onLaunch: (db) => {
      db.prepare('UPDATE conversations SET group_id = NULL WHERE group_id = ?').run(groupToDrop);
      db.prepare('DELETE FROM conversation_groups WHERE id = ?').run(groupToDrop);
    },
  });
  const { child } = await fx.agentMade();
  const other = await fx.owned();
  groupToDrop = (await fx.call('POST /api/conversation-groups', { body: { name: 'Doomed batch', conversationIds: [other] } })).body.group.id;
  const result = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_A, effort: 'low', group: groupToDrop } });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'SESSION_GROUP_NOT_FOUND');
  assert.deepEqual(result.body.changed, ['cwd', 'effort']);
  assert.match(result.body.error, /These settings were changed before: cwd, effort\./);
});

test('an unreadable process list is its own error, and nothing is written', async () => {
  const fx = setup({ sdkSessionId: 'sess-fixture', processListThrows: true });
  const { child } = await fx.agentMade();
  const result = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_A, effort: 'low' } });
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'PROCESS_LIST_UNREADABLE');
  assert.match(result.body.error, /could not read its process list/);
  assert.notEqual(fx.row(child).preferred_reasoning_effort, 'low');
});

test('the folder change asks again whether the session is busy right before the relaunch', async () => {
  // Armed once the sessions exist: the plan reads the folder once, the
  // relaunch path once more; a turn starts in between.
  let reads = null;
  const fx = setup({
    sdkSessionId: 'sess-fixture',
    onWorkspaceState: (_count, conversationId, db) => {
      if (reads === null) return;
      reads += 1;
      if (reads === 2) db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-late', ?, 'work', 'pending', '2026-10-13T10:00:00.000Z')`).run(conversationId);
    },
  });
  const { child } = await fx.agentMade();
  reads = 0;
  const launchesBefore = fx.calls.length;
  const result = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_B } });
  assert.equal(result.status, 409, JSON.stringify(result.body));
  assert.equal(result.body.code, 'SESSION_BUSY');
  assert.equal(fx.calls.slice(launchesBefore).some(([kind]) => kind === 'ensureWorker'), false, 'nothing relaunched');
});

// ─── Round 2: kept groups shown to the owner, the auto group, a late ambiguity ─

test('the owner sees a kept empty group in the list\'s first page, and dissolves or renames it as usual', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const groupId = (await fx.call('POST /api/conversation-groups', { body: { name: 'Owner batch', conversationIds: [child] } })).body.group.id;
  await fx.asLocalAgent(child, { settings: { group: 'none' } });
  const first = await fx.call('GET /api/conversations', { query: {} });
  const listed = first.body.groups[groupId];
  assert.ok(listed, 'the first page names the kept group');
  assert.ok(listed.keptEmptyAt);
  assert.equal(listed.memberCount, 0);
  assert.equal(listed.displayName, 'Owner batch');
  assert.equal(first.body.conversations.some((row) => row.groupId === groupId), false);
  // Not on a later page, not in the Archived view.
  const later = await fx.call('GET /api/conversations', { query: { beforeConversationId: first.body.conversations.at(-1).id, beforeUpdatedAt: first.body.conversations.at(-1).activityAt } });
  assert.equal(groupId in (later.body.groups || {}), false);
  const archived = await fx.call('GET /api/conversations', { query: { archived: 'only' } });
  assert.equal(groupId in (archived.body.groups || {}), false);
  // The event that emptied it told the open pages already.
  assert.ok(fx.events('conversation_group_changed').some((event) => event.groupId === groupId && event.group?.keptEmptyAt));
  // Renamed and dissolved by hand like any group; nothing removes it by itself.
  assert.equal((await fx.call('PATCH /api/conversation-groups/:id', { params: { id: groupId }, body: { name: 'Renamed batch' } })).status, 200);
  assert.equal((await fx.call('GET /api/conversations', { query: {} })).body.groups[groupId].displayName, 'Renamed batch');
  assert.equal((await fx.call('DELETE /api/conversation-groups/:id', { params: { id: groupId } })).status, 200);
  assert.equal(groupId in ((await fx.call('GET /api/conversations', { query: {} })).body.groups || {}), false);
  assert.equal(fx.conversationGroups.getGroup(groupId), null);
});

test('a kept group without a name keeps the default label', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  const groupId = (await fx.call('POST /api/conversation-groups', { body: { conversationIds: [child] } })).body.group.id;
  await fx.asLocalAgent(child, { settings: { group: 'none' } });
  assert.equal((await fx.call('GET /api/conversations', { query: {} })).body.groups[groupId].displayName, 'Group');
});

test('the group an agent\'s create_session forms counts as agent-made and goes once the agent path empties it', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  const groupId = fx.row(child).group_id;
  assert.ok(groupId);
  assert.equal(fx.conversationGroups.getGroup(groupId).agentMade, true);
  await fx.asLocalAgent(child, { settings: { group: 'none' } });
  // The creator (head) is the owner's session: changing it needs the Allow.
  const out = await fx.asLocalAgent(lead, { settings: { group: 'none' }, owner_approved: true }, { caller: child });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.equal(fx.conversationGroups.getGroup(groupId), null, 'removed, not kept');
});

test('a group name that became ambiguous before the write is refused, not created', async () => {
  let twins = null;
  const fx = setup({
    sdkSessionId: 'sess-fixture',
    // Two groups of that name appear while the CLI relaunches.
    onLaunch: () => twins?.(),
  });
  const { child } = await fx.agentMade();
  const a = await fx.owned();
  const b = await fx.owned();
  twins = () => {
    twins = null;
    fx.conversationGroups.createGroup({ name: 'Twin batch', conversationIds: [a] });
    fx.conversationGroups.createGroup({ name: 'twin batch', conversationIds: [b] });
  };
  // The person's call (only the person makes groups).
  const result = await fx.call(ROUTE, { params: { id: child }, body: { settings: { cwd: FOLDER_A, group: 'Twin batch' } } });
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(result.body.code, 'SESSION_GROUP_AMBIGUOUS');
  assert.equal(result.body.groups.length, 2);
  assert.deepEqual(result.body.changed, ['cwd']);
  assert.match(result.body.error, /names several session groups.*These settings were changed before: cwd\./);
  assert.equal(fx.conversationGroups.listGroups().filter((group) => /twin batch/i.test(group.name)).length, 2, 'no third group');
});

// ─── Plan-only ─────────────────────────────────────────────────────

test('a session starts plan-only through create_session\'s bootstrap: in plan, refused with another mode', async () => {
  const fx = setup();
  const lead = await fx.owned();
  const id = await fx.bootstrap({ title: 'Plan lane', relayMode: undefined, planOnly: true, origin: LOCAL_ORIGIN(lead) }, loopbackHeaders, true);
  assert.equal(fx.row(id).plan_only, 1);
  assert.equal(fx.row(id).preferred_relay_mode, 'plan', 'no mode named: plan');
  const named = await fx.bootstrap({ title: 'Plan lane 2', relayMode: 'plan', planOnly: true });
  assert.equal(fx.row(named).plan_only, 1);
  const refused = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Bad', relayMode: 'agent', model: 'gpt-5.4-mini', planOnly: true } });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'PLAN_ONLY_MODE');
  const typed = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Bad', model: 'gpt-5.4-mini', planOnly: 'yes' } });
  assert.equal(typed.status, 400);
  // Plan mode alone never sets it.
  const plain = await fx.bootstrap({ title: 'Plain plan', relayMode: 'plan' });
  assert.equal(fx.row(plain).plan_only, null);
  // The list and the detail show it.
  const list = await fx.call('GET /api/conversations', { query: {} });
  assert.equal(list.body.conversations.find((entry) => entry.id === id).planOnly, true);
  assert.equal(list.body.conversations.find((entry) => entry.id === plain).planOnly, false);
  const detail = await fx.call('GET /api/conversation/:id', { params: { id }, query: {} });
  assert.equal(detail.body.planOnly, true);
});

test('update_session cannot switch a plan-only session out of plan; the dry run refuses first', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  fx.db.prepare(`UPDATE conversations SET plan_only = 1, preferred_relay_mode = 'plan' WHERE id = ?`).run(child);
  for (const mode of ['agent', 'ask', 'autopilot']) {
    const refused = await fx.asLocalAgent(child, { settings: { mode, title: 'Renamed' } });
    assert.equal(refused.status, 409, mode);
    assert.equal(refused.body.code, 'plan_only');
    assert.match(refused.body.error, /plan-only; agents can't change its mode/);
  }
  const dry = await fx.asLocalAgent(child, { settings: { mode: 'agent' }, dry_run: true });
  assert.equal(dry.status, 409);
  const paired = await fx.asPairedAgent(child, { settings: { mode: 'agent' }, owner_approved: true });
  assert.equal(paired.status, 409);
  assert.equal(fx.row(child).preferred_relay_mode, 'plan');
  assert.equal(fx.row(child).title, 'Agent chat', 'nothing in the call was applied');
  // plan itself is fine, and so is a call that names no mode.
  assert.equal((await fx.asLocalAgent(child, { settings: { mode: 'plan', title: 'Plan lane' } })).status, 200);
  assert.equal(fx.row(child).title, 'Plan lane');
  // planOnly:true with another mode in the same call: still plan-only after it.
  const both = await fx.asLocalAgent(child, { settings: { planOnly: true, mode: 'agent' } });
  assert.equal(both.status, 409);
});

test('an import session stays in agent mode: no agent moves it to another mode or plan only; the owner may', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  fx.db.prepare(`UPDATE conversations SET project_ref_json = ?, preferred_relay_mode = 'agent' WHERE id = ?`)
    .run(JSON.stringify({ homeRelayId: 'relay-self', projectId: 'proj-walnut', importer: true }), child);
  for (const settings of [{ mode: 'plan' }, { mode: 'ask', title: 'Renamed' }, { planOnly: true, mode: 'plan' }]) {
    const refused = await fx.asLocalAgent(child, { settings });
    assert.equal(refused.status, 409, JSON.stringify(settings));
    assert.match(refused.body.error, /import session: it runs in agent mode/);
    assert.equal((await fx.asLocalAgent(child, { settings, dry_run: true })).status, 409);
    assert.equal((await fx.asPairedAgent(child, { settings, owner_approved: true })).status, 409);
  }
  assert.equal(fx.row(child).preferred_relay_mode, 'agent');
  assert.equal(fx.row(child).title, 'Agent chat', 'nothing in the call was applied');
  // Naming agent, or leaving the mode out, is no change of mode.
  assert.equal((await fx.asLocalAgent(child, { settings: { mode: 'agent', title: 'Import lane' } })).status, 200);
  assert.equal(fx.row(child).title, 'Import lane');
  // The owner's own call is not held (the delivery still runs it as agent).
  const owner = await fx.call(ROUTE, { params: { id: child }, body: { settings: { mode: 'ask' } } });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
});

test('planOnly:false and a mode in one call frees the session; agents may set it again with plan', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  fx.db.prepare(`UPDATE conversations SET plan_only = 1, preferred_relay_mode = 'plan' WHERE id = ?`).run(child);
  const freed = await fx.asLocalAgent(child, { settings: { planOnly: false, mode: 'agent' } });
  assert.equal(freed.status, 200, JSON.stringify(freed.body));
  assert.deepEqual(freed.body.changed, ['mode', 'planOnly']);
  assert.equal(freed.body.settings.planOnly, false);
  assert.equal(fx.row(child).plan_only, 0);
  assert.equal(fx.row(child).preferred_relay_mode, 'agent');
  assert.equal(fx.events('conversation_preferences_updated').at(-1).planOnly, false);
  // Set again: an agent-mode session needs mode plan in the same call.
  const alone = await fx.asLocalAgent(child, { settings: { planOnly: true } });
  assert.equal(alone.status, 400);
  assert.match(alone.body.error, /add mode: "plan" in the same call/);
  const dry = await fx.asLocalAgent(child, { settings: { planOnly: true }, dry_run: true });
  assert.equal(dry.status, 400);
  assert.equal(fx.row(child).plan_only, 0);
  const locked = await fx.asLocalAgent(child, { settings: { planOnly: true, mode: 'plan' } });
  assert.equal(locked.status, 200, JSON.stringify(locked.body));
  assert.equal(fx.row(child).plan_only, 1);
  assert.equal(fx.row(child).preferred_relay_mode, 'plan');
  assert.equal(fx.events('conversation_preferences_updated').at(-1).planOnly, true);
  // A session in plan already takes planOnly alone.
  await fx.asLocalAgent(child, { settings: { planOnly: false, mode: 'agent' } });
  await fx.asLocalAgent(child, { settings: { mode: 'plan' } });
  assert.equal((await fx.asLocalAgent(child, { settings: { planOnly: true } })).status, 200);
  assert.equal(fx.row(child).plan_only, 1);
  const typed = await fx.asLocalAgent(child, { settings: { planOnly: 'maybe' } });
  assert.equal(typed.status, 400);
});

test('the owner changes a plan-only session\'s mode and the flag; agents get neither through the preferences route', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  fx.db.prepare(`UPDATE conversations SET plan_only = 1, preferred_relay_mode = 'plan' WHERE id = ?`).run(child);
  // The owner's composer: the mode changes, the flag stays.
  const owner = await fx.call(PREFERENCES, { params: { id: child }, body: { clientId: 'client-a', preferredRelayMode: 'agent', preferredModel: 'gpt-5.4-mini' } });
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.equal(fx.row(child).preferred_relay_mode, 'agent');
  assert.equal(fx.row(child).plan_only, 1);
  assert.equal(owner.body.planOnly, true);
  // An agent through the same route: no mode other than plan, no flag at all.
  fx.db.prepare(`UPDATE conversations SET preferred_relay_mode = 'plan' WHERE id = ?`).run(child);
  for (const headers of [agentHeaders, loopbackHeaders]) {
    const loopback = headers === loopbackHeaders;
    const mode = await fx.call(PREFERENCES, { params: { id: child }, body: { preferredRelayMode: 'agent' }, headers, loopback });
    assert.equal(mode.status, 409);
    assert.equal(mode.body.code, 'plan_only');
    const flag = await fx.call(PREFERENCES, { params: { id: child }, body: { planOnly: false }, headers, loopback });
    assert.equal(flag.status, 403);
  }
  assert.equal(fx.row(child).preferred_relay_mode, 'plan');
  assert.equal(fx.row(child).plan_only, 1);
  // The owner's toggle, off and on; another write leaves it alone.
  const off = await fx.call(PREFERENCES, { params: { id: child }, body: { clientId: 'client-a', planOnly: false } });
  assert.equal(off.body.planOnly, false);
  assert.equal(fx.events('conversation_preferences_updated').at(-1).planOnly, false);
  const on = await fx.call(PREFERENCES, { params: { id: child }, body: { planOnly: true } });
  assert.equal(on.body.planOnly, true);
  await fx.call(PREFERENCES, { params: { id: child }, body: { thinkingEnabled: false } });
  assert.equal(fx.row(child).plan_only, 1);
  assert.equal((await fx.call(PREFERENCES, { params: { id: child }, body: { planOnly: 'yes' } })).status, 400);
});
test('planOnly:false counts only with a new mode: alone or with plan it is passed over, and the answer says so', async () => {
  const fx = setup();
  const { child } = await fx.agentMade();
  fx.db.prepare(`UPDATE conversations SET plan_only = 1, preferred_relay_mode = 'plan' WHERE id = ?`).run(child);
  for (const settings of [{ planOnly: false }, { planOnly: false, mode: 'plan' }]) {
    const passed = await fx.asLocalAgent(child, { settings });
    assert.equal(passed.status, 200, JSON.stringify(passed.body));
    assert.deepEqual(passed.body.changed, []);
    assert.ok(passed.body.notes.includes('planOnly unchanged: clear it in the same call as the new mode.'), JSON.stringify(settings));
    assert.equal(fx.row(child).plan_only, 1);
  }
  // A caller that sends every property, false for the empty ones: its title still changes, the lock stays.
  const filled = await fx.asLocalAgent(child, { settings: { title: 'Plan lane', planOnly: false, thinking_enabled: false } });
  assert.equal(filled.status, 200, JSON.stringify(filled.body));
  assert.ok(filled.body.changed.includes('title'));
  assert.ok(!filled.body.changed.includes('planOnly'));
  assert.equal(fx.row(child).plan_only, 1);
  assert.equal(fx.row(child).title, 'Plan lane');
  // The dry run says the same.
  const dry = await fx.asLocalAgent(child, { settings: { planOnly: false }, dry_run: true });
  assert.deepEqual(dry.body.changed, []);
  assert.ok(dry.body.notes.includes('planOnly unchanged: clear it in the same call as the new mode.'));
  // A session that is not plan-only: nothing to say.
  fx.db.prepare(`UPDATE conversations SET plan_only = NULL WHERE id = ?`).run(child);
  const free = await fx.asLocalAgent(child, { settings: { planOnly: false, title: 'Free' } });
  assert.equal(free.body.notes, undefined);
});
// ─── Agent tokens (agent auth §2.2, §10 test 9) ──────────────────────────────

test('an agent token\'s owner_approved is ignored: only the relay_tool loopback (after the owner\'s Allow) states it', async () => {
  const fx = setup();
  const lead = await fx.owned();
  // A script holding a session's agent token, without the remote header.
  const script = { principal: agentPrincipal('conv-script') };
  const refused = await fx.call(ROUTE, { params: { id: lead }, body: { settings: { model: 'claude-opus-5' }, owner_approved: true }, ...script });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'REMOTE_RELAY_PERMISSION');
  assert.equal(refused.body.approvalNeeded, true);
  assert.notEqual(fx.row(lead).preferred_model, 'claude-opus-5');
  // A mode change is held as for a remote caller.
  const dry = await fx.call(ROUTE, { params: { id: lead }, body: { settings: { mode: 'autopilot' }, dry_run: true }, ...script });
  assert.equal(dry.body.approvalNeeded, true);
  // This relay's own relay_tool, which asked the owner first, may state it.
  const local = await fx.asLocalAgent(lead, { settings: { model: 'claude-opus-5' }, owner_approved: true });
  assert.equal(local.status, 200, JSON.stringify(local.body));
  assert.equal(fx.row(lead).preferred_model, 'claude-opus-5');
});

test('an agent token cannot grant mayCreateSessions or set plan-only through the preferences route', async () => {
  const fx = setup();
  const lead = await fx.owned();
  const script = { principal: agentPrincipal('conv-script') };
  const grant = await fx.call('PATCH /api/conversation/:id/preferences', { params: { id: lead }, body: { mayCreateSessions: true }, ...script });
  assert.equal(grant.status, 403);
  const planOnly = await fx.call('PATCH /api/conversation/:id/preferences', { params: { id: lead }, body: { planOnly: true }, ...script });
  assert.equal(planOnly.status, 403);
});

// ─── An agent token's claimed origin, and session starts past relay_tool ─────

test('an agent token\'s X-OAR-Remote-Origin and body origin are ignored: it cannot pose as a session\'s creator', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  // A worker of another conversation names the creator, the loopback way.
  const forgedLocal = await fx.call(ROUTE, {
    params: { id: child },
    body: { settings: { effort: 'low' }, origin: LOCAL_ORIGIN(lead) },
    headers: loopbackHeaders,
    principal: agentPrincipal('conv-elsewhere'),
  });
  assert.equal(forgedLocal.status, 403, JSON.stringify(forgedLocal.body));
  assert.equal(forgedLocal.body.code, 'REMOTE_RELAY_PERMISSION');
  assert.equal(forgedLocal.body.startedByCaller, false);
  assert.equal(forgedLocal.body.approvalNeeded, true);

  // Or a paired relay's agent that started a session here.
  const remoteMade = await fx.bootstrap({ title: 'From afar', origin: PAIRED_ORIGIN }, agentHeaders);
  const forgedPaired = await fx.call(ROUTE, {
    params: { id: remoteMade },
    body: { settings: { effort: 'low' }, origin: PAIRED_ORIGIN },
    headers: agentHeaders,
    principal: agentPrincipal('conv-elsewhere'),
  });
  assert.equal(forgedPaired.status, 403);
  assert.equal(forgedPaired.body.startedByCaller, false);
  assert.notEqual(fx.row(remoteMade).preferred_reasoning_effort, 'low');
});

test('an agent token starts no session past relay_tool: bootstrap refuses it, the loopback is let through', async () => {
  const fx = setup();
  const lead = await fx.owned();
  const count = () => fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  const before = count();
  for (const principal of [agentPrincipal(lead), CLI_AGENT_PRINCIPAL]) {
    const refused = await fx.call('POST /api/conversation/bootstrap', {
      body: { title: 'Side job', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead) },
      headers: loopbackHeaders,
      principal,
    });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'AUTH_RELAY_TOOL_REQUIRED');
    assert.match(refused.body.error, /relay_tool create_session/);
  }
  assert.equal(count(), before, 'nothing was created');
  // relay_tool's own request (the loopback, after the dispatcher's rules).
  const child = await fx.bootstrap({ title: 'Side job', origin: LOCAL_ORIGIN(lead) }, loopbackHeaders, true);
  assert.ok(child);
  assert.equal(fx.creatorOf(child), lead);
});

// ─── Groups an agent makes, behind the `groups` right ────────────────────────

const groupNamed = (fx, name) => fx.conversationGroups.listGroups().find((group) => group.name === name) || null;

test('this relay\'s agent makes a group with the level or a session grant; it is agent-made and goes once empty', async () => {
  const fx = setup({ rightLevels: { groups: 'always' } });
  const { lead, child } = await fx.agentMade();
  const made = await fx.asLocalAgent(child, { settings: { group: '  Release   prep ' } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.groupCreated.name, 'Release prep');
  assert.equal(fx.conversationGroups.getGroup(made.body.groupCreated.id).agentMade, true);
  assert.equal((await fx.asLocalAgent(child, { settings: { group: 'none' } })).status, 200);
  assert.equal(fx.conversationGroups.getGroup(made.body.groupCreated.id), null, 'gone with its last member');

  const granted = setup();
  const pair = await granted.agentMade();
  assert.deepEqual(await granted.allow(pair.lead, 'session'), { allowed: true, asked: true, scope: 'session' });
  const viaGrant = await granted.asLocalAgent(pair.child, { settings: { group: 'Granted batch' } });
  assert.equal(viaGrant.status, 200, JSON.stringify(viaGrant.body));
  assert.equal(granted.conversationGroups.getGroup(viaGrant.body.groupCreated.id).agentMade, true);
  // The bootstrap too: the new session goes into the group it makes.
  const started = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Next part', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), group: 'Fresh batch' }, headers: loopbackHeaders, loopback: true,
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.group.name, 'Fresh batch');
  assert.equal(fx.conversationGroups.getGroup(started.body.group.id).agentMade, true);
  assert.equal(fx.row(started.body.conversationId).group_id, started.body.group.id);
});

test('an "Allow once" ticket makes that one group once, for that conversation only, and expires', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  // No grant, no ticket: refused.
  assert.equal((await fx.asLocalAgent(child, { settings: { group: 'Batch X' } })).body.code, 'AGENT_RIGHT_REQUIRED');
  await fx.allow(lead, 'once', 'batch   x');
  // A ticket for X makes no Y, and stays for X.
  assert.equal((await fx.asLocalAgent(child, { settings: { group: 'Batch Y' } })).body.code, 'AGENT_RIGHT_REQUIRED');
  assert.equal(groupNamed(fx, 'Batch Y'), null);
  const made = await fx.asLocalAgent(child, { settings: { group: 'Batch X' } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  // Out again: the agent-made group goes; the used ticket makes it no more.
  await fx.asLocalAgent(child, { settings: { group: 'none' } });
  assert.equal(groupNamed(fx, 'Batch X'), null);
  const again = await fx.asLocalAgent(child, { settings: { group: 'Batch X' } });
  assert.equal(again.status, 403);
  assert.equal(again.body.code, 'AGENT_RIGHT_REQUIRED');

  // Conversation A's ticket does not work for B's agent.
  const other = await fx.owned();
  await fx.allow(lead, 'once', 'Batch Z');
  const fromB = await fx.asLocalAgent(child, { settings: { group: 'Batch Z' }, owner_approved: true }, { caller: other });
  assert.equal(fromB.status, 403, JSON.stringify(fromB.body));
  assert.equal(fromB.body.code, 'AGENT_RIGHT_REQUIRED');
  assert.ok((await fx.asLocalAgent(child, { settings: { group: 'Batch Z' } })).body.groupCreated, 'still there for A');

  // Expired after two minutes.
  await fx.allow(lead, 'once', 'Batch late');
  fx.clock.now += 2 * 60_000;
  assert.equal((await fx.asLocalAgent(child, { settings: { group: 'Batch late' } })).body.code, 'AGENT_RIGHT_REQUIRED');
  assert.equal(groupNamed(fx, 'Batch late'), null);
});

test('two calls on one ticket: one group at most, and the ticket is gone', async () => {
  const fx = setup();
  const { lead } = await fx.agentMade();
  await fx.allow(lead, 'once', 'Shared');
  const results = await Promise.all(['A', 'B'].map((title) => fx.call('POST /api/conversation/bootstrap', {
    body: { title, relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), group: 'Shared' }, headers: loopbackHeaders, loopback: true,
  })));
  // The second either found the group the first made (and joined it) or
  // came before it and found no ticket left.
  assert.ok(results.some((result) => result.status === 200));
  for (const result of results) assert.ok(result.status === 200 || result.body.code === 'AGENT_RIGHT_REQUIRED', JSON.stringify(result.body));
  assert.equal(fx.conversationGroups.listGroups().filter((group) => group.name === 'Shared').length, 1);
  assert.equal(fx.agentRights.consumeOnceTicket({ conversationId: lead, right: 'groups', subject: 'Shared' }), false);
});

test('an "Allow once" ticket outlives a refusal after the decision, and goes only with the group it makes', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  const ticket = (subject) => fx.agentRights.hasOnceTicket({ conversationId: lead, right: 'groups', subject });
  const start = (extra = {}) => fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Next part', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), group: 'Retry batch', ...extra }, headers: loopbackHeaders, loopback: true,
  });
  await fx.allow(lead, 'once', 'Retry batch');
  // The bootstrap refuses a field it checks after the group's decision: nothing made, the ticket stays.
  const refused = await start({ planOnly: 'yes' });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'PLAN_ONLY_INVALID');
  assert.equal(groupNamed(fx, 'Retry batch'), null);
  assert.equal(ticket('Retry batch'), true);
  // Asked again without it: made, the ticket used up; the next call joins it, free.
  const made = await start();
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.group.name, 'Retry batch');
  assert.equal(ticket('Retry batch'), false);
  assert.equal((await start()).body.group.id, made.body.group.id);

  // The settings route: a busy session refuses the folder after the decision.
  await fx.allow(lead, 'once', 'Busy batch');
  fx.db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES ('q-busy', ?, 'work', 'processing', '2026-10-13T10:00:00.000Z')`).run(child);
  const busy = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_A, group: 'Busy batch' } });
  assert.equal(busy.status, 409, JSON.stringify(busy.body));
  assert.equal(groupNamed(fx, 'Busy batch'), null);
  assert.equal(ticket('Busy batch'), true);
  fx.db.prepare(`DELETE FROM queue WHERE id = 'q-busy'`).run();
  const moved = await fx.asLocalAgent(child, { settings: { group: 'Busy batch' } });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.groupCreated.name, 'Busy batch');
  assert.equal(ticket('Busy batch'), false);
});

test('a ticket gone by the time the group is made: refused, nothing made; two parallel calls make one group', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  const seen = fx.agentRights.hasOnceTicket;
  const conversations = () => fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  // Seen at the decision, gone at the commit (a call beside this one took it).
  fx.agentRights.hasOnceTicket = () => true;
  const before = conversations();
  const gone = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Gone part', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), group: 'Gone batch' }, headers: loopbackHeaders, loopback: true,
  });
  assert.equal(gone.status, 403, JSON.stringify(gone.body));
  assert.equal(gone.body.code, 'AGENT_RIGHT_REQUIRED');
  assert.match(gone.body.error, /No conversation was created\.$/);
  assert.equal(conversations(), before);
  assert.equal(groupNamed(fx, 'Gone batch'), null);
  // The settings route says what it wrote before (the folder), and makes no group.
  const taken = await fx.asLocalAgent(child, { settings: { cwd: FOLDER_A, group: 'Gone batch' } });
  assert.equal(taken.status, 403, JSON.stringify(taken.body));
  assert.equal(taken.body.code, 'AGENT_RIGHT_REQUIRED');
  assert.match(taken.body.error, /These settings were changed before: cwd\.$/);
  assert.equal(groupNamed(fx, 'Gone batch'), null);
  fx.agentRights.hasOnceTicket = seen;

  // Two settings calls on one ticket, each moving a folder first: one makes the group, the other joins it.
  const second = await fx.bootstrap({ title: 'Second', origin: LOCAL_ORIGIN(lead) }, loopbackHeaders, true);
  await fx.allow(lead, 'once', 'Twin batch');
  const results = await Promise.all([child, second].map((id) => fx.asLocalAgent(id, { settings: { cwd: FOLDER_B, group: 'Twin batch' } })));
  for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(results.filter((result) => result.body.groupCreated).length, 1);
  assert.equal(fx.conversationGroups.listGroups().filter((group) => group.name === 'Twin batch').length, 1);
  assert.equal(fx.row(child).group_id, fx.row(second).group_id);
  assert.equal(fx.agentRights.hasOnceTicket({ conversationId: lead, right: 'groups', subject: 'Twin batch' }), false);
});

test('a new name that names several groups by the commit is refused as ambiguous, nothing created', async () => {
  const fx = setup({ rightLevels: { groups: 'always' } });
  const { lead, child } = await fx.agentMade();
  // Two groups of that name (each with a session) appear between the lookup and the commit.
  const allowed = fx.agentRights.isAllowed;
  fx.agentRights.isAllowed = (input) => {
    fx.conversationGroups.createGroup({ name: 'Twice batch', conversationIds: [lead] });
    fx.conversationGroups.createGroup({ name: 'Twice batch', conversationIds: [child] });
    fx.agentRights.isAllowed = allowed;
    return allowed(input);
  };
  const conversations = fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  const refused = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Twice part', relayMode: 'agent', model: 'gpt-5.4-mini', origin: LOCAL_ORIGIN(lead), group: 'Twice batch' }, headers: loopbackHeaders, loopback: true,
  });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'SESSION_GROUP_AMBIGUOUS');
  assert.match(refused.body.error, /names several session groups here.*No conversation was created\.$/);
  assert.equal(refused.body.groups.length, 2);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n, conversations);
  assert.equal(fx.conversationGroups.listGroups().filter((group) => group.name === 'Twice batch').length, 2, 'no third');
});

test('the flag counts from a paired relay\'s key only: never from an agent token or the owner token', async () => {
  const fx = setup();
  const { lead, child } = await fx.agentMade();
  // This relay's agent: the loopback and a token straight to the route.
  const viaLoopback = await fx.asLocalAgent(child, { settings: { group: 'Flag batch' }, groupCreateAllowed: true });
  assert.equal(viaLoopback.status, 403);
  assert.equal(viaLoopback.body.code, 'AGENT_RIGHT_REQUIRED');
  const direct = await fx.call(ROUTE, { params: { id: child }, body: { settings: { group: 'Flag batch' }, groupCreateAllowed: true, origin: LOCAL_ORIGIN(lead) }, principal: agentPrincipal(lead) });
  assert.equal(direct.status, 403, JSON.stringify(direct.body));
  assert.equal(groupNamed(fx, 'Flag batch'), null);
  // Not even with the level: a token past relay_tool changes no session it did not start.
  fx.agentRights.setLevel('groups', 'always');
  assert.equal((await fx.call(ROUTE, { params: { id: child }, body: { settings: { group: 'Flag batch' }, origin: LOCAL_ORIGIN(lead) }, principal: agentPrincipal(lead) })).status, 403);
  fx.agentRights.setLevel('groups', 'ask');
  assert.equal(groupNamed(fx, 'Flag batch'), null);

  // A paired relay's agent, on a session it started.
  const remoteMade = await fx.bootstrap({ title: 'From afar', origin: PAIRED_ORIGIN }, agentHeaders, false, peerPrincipal(WIN));
  const without = await fx.asPairedAgent(remoteMade, { settings: { group: 'Paired batch' } }, { origin: PAIRED_ORIGIN });
  assert.equal(without.status, 403);
  assert.equal(without.body.code, 'AUTH_PERSON_REQUIRED', 'an older caller hears what it always heard');
  const onOwnerToken = await fx.asPairedAgent(remoteMade, { settings: { group: 'Paired batch' }, groupCreateAllowed: true }, { origin: PAIRED_ORIGIN, ownerToken: true });
  assert.equal(onOwnerToken.status, 403);
  assert.equal(groupNamed(fx, 'Paired batch'), null);
  // A dry run never decides: it plans the group.
  const dry = await fx.asPairedAgent(remoteMade, { settings: { group: 'Paired batch' }, dry_run: true }, { origin: PAIRED_ORIGIN });
  assert.deepEqual(dry.body.group, { action: 'create', name: 'Paired batch' });
  const made = await fx.asPairedAgent(remoteMade, { settings: { group: 'Paired batch' }, groupCreateAllowed: true }, { origin: PAIRED_ORIGIN });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(fx.conversationGroups.getGroup(made.body.groupCreated.id).agentMade, true);

  // The bootstrap: with the flag the paired relay's session goes into the
  // new group; without it, today's answer (no group, the note).
  const started = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Afar 2', relayMode: 'agent', model: 'gpt-5.4-mini', origin: PAIRED_ORIGIN, group: 'Paired fresh', groupCreateAllowed: true }, headers: agentHeaders, principal: peerPrincipal(WIN),
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.group.name, 'Paired fresh');
  assert.equal(fx.conversationGroups.getGroup(started.body.group.id).agentMade, true);
  const noted = await fx.call('POST /api/conversation/bootstrap', {
    body: { title: 'Afar 3', relayMode: 'agent', model: 'gpt-5.4-mini', origin: PAIRED_ORIGIN, group: 'Paired other' }, headers: agentHeaders, principal: peerPrincipal(WIN),
  });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  assert.equal(noted.body.group, null);
  assert.match(noted.body.groupNote, /No session group "Paired other" here/);
  assert.equal(groupNamed(fx, 'Paired other'), null);
  // The owner's own bootstrap with the flag: an unknown group is refused as before.
  const person = await fx.call('POST /api/conversation/bootstrap', { body: { title: 'Mine', relayMode: 'agent', model: 'gpt-5.4-mini', group: 'Owner new', groupCreateAllowed: true } });
  assert.equal(person.status, 400);
  assert.equal(groupNamed(fx, 'Owner new'), null);
});
