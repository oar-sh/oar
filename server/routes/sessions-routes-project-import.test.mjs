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
import { asAgent, asOwner, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';
import { createProjectService, PROJECT_ERRORS } from '../services/project-service.mjs';
import { createSessionProjectRefs } from '../services/session-project-ref.mjs';
import { projectImportPrompt } from '../services/project-import-start.mjs';
import { IMPORT_START_CODES, importStartRefusal, relayToolOffered } from '../services/project-import-start.mjs';
import { INBOX_REMOTE_CHANGED_EVENT, PROJECTS_CHANGED_EVENT } from '../../shared/relay-asks.mjs';

// The start of a project import through POST /api/conversation/bootstrap
// (`projectImport`), against the REAL schema: the draft, its session in plan
// mode, the prompt as its first message, all in one transaction, announced
// after it commits. Relays, projects and folders are invented.

const BOOTSTRAP = 'POST /api/conversation/bootstrap';
const SELF_ID = 'relay-id-self';
const MODEL = 'gpt-5.4-mini';
const E = PROJECT_ERRORS;
const WIN = { id: 'r-win', relayId: 'relay-id-win', name: 'win-test', url: 'https://relay-a.example.test', epoch: 0 };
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
const loopbackHeaders = { 'x-oar-remote-origin': 'self', 'x-oar-remote-hops': '0' };
const owner = { kind: 'person' };

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

// `paired`: the relays this one is paired with; `agentSessions`: the
// app_settings switch; `settings`: more app_settings rows ([key, value]).
function setup(t, { paired = [WIN], agentSessions = null, settings = [] } = {}) {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'project-import-')));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const db = new Database(':memory:');
  applySchema(db);
  const rows = agentSessions === null ? settings : [['agent_sessions_enabled', agentSessions], ...settings];
  for (const [key, value] of rows) {
    db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, '2026-11-20T10:00:00.000Z');
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const repository = createRemoteRelayRepository(db);
  const conversationGroups = createConversationGroupRepository(db);
  const remoteRelayInbound = {
    repository,
    instanceId: () => SELF_ID,
    listRelays: () => paired,
    selfNames: () => ['linux-test'],
    inboundEnabled: () => true,
    recordUnlock: () => false,
    describeRelay: () => null,
  };
  const emitted = [];
  // Whether the database was inside a transaction when each event went out.
  const inTransaction = [];
  const app = createMockApp();
  const configured = new Map();
  const workspaceState = (conversationId) => ({
    sdkSessionId: null,
    configuredWorkspaceRootPath: configured.get(conversationId) || null,
    runtimeWorkspaceRootPath: null,
    currentWorkspaceRootPath: configured.get(conversationId) || null,
  });
  const deps = {
    auth: (_req, _res, next) => next(),
    io: { emit(event, payload) { emitted.push([event, payload]); inTransaction.push([event, db.inTransaction]); } },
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
    getModelCatalogState: () => ({ models: [MODEL], currentModel: MODEL, defaultModel: MODEL, reasoningByModel: { [MODEL]: ['low', 'medium', 'high'] }, providersByModel: {} }),
    updateModelCatalog: () => ({}),
    listModelVariantRows: () => [],
    refreshModelVariantCatalogFromCli: async () => ({}),
    setEnabledModelVariants: () => ({}),
    // Cursor and Grok are set up, so a start on them reaches the import's own check.
    getCursorProviderSettings: () => ({ configured: true, enabled: true, model: 'composer-2.5', models: ['composer-2.5'] }),
    getGrokProviderSettings: () => ({ configured: true, enabled: true, model: 'grok-4.5', models: ['grok-4.5'] }),
    getClaudeProviderSettings: () => ({ configured: true, enabled: true, model: 'claude-sonnet-5', models: ['claude-sonnet-5'] }),
    SUPPORTED_REASONING_EFFORTS: ['none', 'low', 'medium', 'high'],
    buildRelayReadyBannerData: () => ({}),
    workspaceRootPayload: () => ({ recentWorkspaceRoots: [] }),
    setWorkspaceRoot: () => ({ changed: false }),
    setDefaultSessionWorkspaceRootPath: () => ({ changed: false }),
    resolveConversationWorkspaceState: ({ conversationId }) => workspaceState(conversationId),
    updateConversationConfiguredWorkspaceRoot: ({ conversationId, rootPath }) => {
      configured.set(conversationId, rootPath);
      return { ok: true, state: workspaceState(conversationId) };
    },
    learnConversationWorkspaceRoot: ({ conversationId }) => ({ ok: true, learned: false, state: workspaceState(conversationId) }),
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
    DEFAULT_MODEL: MODEL,
    remotePath: () => null,
    resolveSessionStateRoot: () => null,
    sessionWorkerRegistry: createSessionWorkerRegistry(),
    sessionHistoryRefreshService: { evaluateRefreshIdleState: () => ({ idle: true }), replaceRetrievableHistory: () => {} },
    sdkSessionImportService: null,
    statusEventService: { recordSharedAccess: () => ({ event: null }) },
    isSha256: () => false,
    remoteRelayInbound,
    conversationGroups,
    sessionWorkerSupervisor: {
      getWorkerState: () => ({ status: 'ready', pid: 0 }),
      markKilled: () => {},
      cancelPendingStart: async () => {},
      clearRestartSchedule: () => {},
      resetHealth: () => {},
      ensureWorker: async () => ({ ok: true, worker: { pid: 9999 }, lifecycle: {} }),
    },
    sessionWorkerProcessInspector: {
      findProcessForSessionAsync: () => null,
      findProcessesForSessionAsync: () => [],
      findWindowsProcessTreeForSessionAsync: () => [],
      stopWindowsPidsAsync: () => {},
    },
    sessionWorkerStopOverrides: { platform: 'win32', isPidAliveImpl: () => false, killImpl: () => {}, killTmuxSessionImpl: () => {} },
  };
  registerSessionsRoutes(app, deps);

  // `who`: 'owner' (default), 'agent' (a direct agent token), 'loopback'
  // (this relay's own relay_tool) or 'paired' (a paired relay's key).
  const start = async (body = {}, who = 'owner') => {
    const handler = app.routes.get(BOOTSTRAP);
    assert.ok(handler, `${BOOTSTRAP} should be registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      set() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    const full = { title: 'Import chat', cwd: folder, model: MODEL, ...body };
    let headers = {};
    if (who === 'paired') {
      headers = agentHeaders;
      full.origin = PAIRED_ORIGIN;
    }
    if (who === 'loopback') {
      headers = loopbackHeaders;
      full.origin = { ...PAIRED_ORIGIN, relayId: SELF_ID, relayName: 'linux-test', conversationId: 'conv-lead', hops: 0, local: true };
    }
    const req = { body: full, headers, query: {}, params: {}, socket: {} };
    if (who === 'agent') asAgent(req, 'conv-agent');
    else if (who === 'loopback') asAgent(markRemoteRelayLoopbackRequest(req), 'conv-lead');
    else if (who === 'paired') withPrincipal(req, peerPrincipal(WIN));
    else asOwner(req);
    await handler(req, res);
    return captured;
  };
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const counts = () => ({
    conversations: count('conversations'),
    projects: count('projects'),
    messages: count('messages'),
    queue: count('queue'),
  });
  const events = (name) => emitted.filter(([event]) => event === name).map(([, payload]) => payload);
  const projectEmits = () => emitted.filter(([event]) => event === PROJECTS_CHANGED_EVENT || event === INBOX_REMOTE_CHANGED_EVENT);
  return { db, stmts, folder, emitted, inTransaction, events, projectEmits, start, counts };
}

const WALNUT = { key: 'walnut', name: 'Walnut tracker' };

// Nothing of a refused start is left: the counts are as before, and no
// project event went out.
function assertNothing(fx, before, label) {
  assert.deepEqual(fx.counts(), before, `${label}: no conversation, project, message or queue row`);
  assert.deepEqual(fx.projectEmits(), [], `${label}: no project or Inbox event`);
}

// ─── The start ───────────────────────────────────────────────────────────────

test('a person\'s import start makes the draft, its agent-mode session with the importer marker, and the prompt as its one message and pending queue row', async (t) => {
  const fx = setup(t);
  const out = await fx.start({ projectImport: { ...WALNUT, repo: 'https://example.com/walnut.git', branch: 'main' }, reasoningEffort: 'high' });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const conversationId = out.body.conversationId;

  const project = fx.db.prepare('SELECT * FROM projects').get();
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM projects').get().n, 1);
  assert.equal(project.state, 'draft');
  assert.equal(project.key, 'walnut');
  assert.equal(project.name, 'Walnut tracker');
  assert.deepEqual(out.body.projectImport, { projectId: project.id, key: 'walnut' });

  const row = fx.db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId);
  assert.equal(row.title, 'Project import: walnut', 'the title is the import\'s, not the request\'s');
  const ref = JSON.parse(row.project_ref_json);
  assert.equal(ref.importer, true);
  assert.equal(ref.projectId, project.id);
  assert.equal(ref.homeRelayId, SELF_ID);
  assert.equal(Boolean(row.plan_only), false, 'an import is not plan only: it writes its draft through relay_tool');
  assert.equal(row.preferred_relay_mode, 'agent');
  assert.equal(row.preferred_model, MODEL);
  assert.equal(row.preferred_reasoning_effort, 'high');
  assert.equal(out.body.planOnly, false);
  assert.equal(out.body.preferredRelayMode, 'agent');
  assert.equal(createSessionProjectRefs({ db: fx.db, selfRelayId: () => SELF_ID }).importerOf(conversationId), project.id);

  const prompt = projectImportPrompt({ key: 'walnut', projectId: project.id, repo: 'https://example.com/walnut.git', branch: 'main', providerType: 'github' });
  const messages = fx.db.prepare('SELECT * FROM messages').all();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].conversation_id, conversationId);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].text, prompt);
  const queue = fx.db.prepare('SELECT * FROM queue').all();
  assert.equal(queue.length, 1);
  assert.equal(queue[0].conversation_id, conversationId);
  assert.equal(queue[0].status, 'pending');
  assert.equal(queue[0].text, prompt);
  assert.equal(queue[0].model, MODEL);
  assert.equal(queue[0].reasoning_effort, 'high');
  assert.equal(queue[0].relay_mode, 'agent');
  assert.equal(queue[0].id, messages[0].id, 'the queue row is the message\'s turn');
});

test('an import ignores the composer\'s mode and planOnly: plan, autopilot, ask or planOnly named still start it in agent mode', async (t) => {
  for (const extra of [{ relayMode: 'plan' }, { relayMode: 'autopilot' }, { preferredRelayMode: 'ask' }, { planOnly: true, relayMode: 'plan' }]) {
    const label = JSON.stringify(extra);
    const fx = setup(t);
    const out = await fx.start({ projectImport: WALNUT, ...extra });
    assert.equal(out.status, 200, `${label}: ${JSON.stringify(out.body)}`);
    assert.equal(out.body.planOnly, false);
    assert.equal(out.body.preferredRelayMode, 'agent');
    const row = fx.db.prepare('SELECT plan_only, preferred_relay_mode FROM conversations').get();
    assert.deepEqual({ planOnly: Boolean(row.plan_only), mode: row.preferred_relay_mode }, { planOnly: false, mode: 'agent' }, label);
    assert.equal(fx.db.prepare('SELECT relay_mode FROM queue').get().relay_mode, 'agent', `${label}: the turn`);
  }
  // A plan-only start that is no import still refuses another mode.
  const fx = setup(t);
  const before = fx.counts();
  const out = await fx.start({ planOnly: true, relayMode: 'agent' });
  assert.equal(out.status, 400);
  assert.equal(out.body.code, 'PLAN_ONLY_MODE');
  assert.deepEqual(fx.counts(), before);
});

test('a repo URL with userinfo: the prompt, its message and queue row carry the URL without it', async (t) => {
  const fx = setup(t);
  const out = await fx.start({ projectImport: { ...WALNUT, repo: 'https://someone:fake-token-0000@example.com/walnut.git', branch: 'main' } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const project = fx.db.prepare('SELECT * FROM projects').get();
  const prompt = projectImportPrompt({ key: 'walnut', projectId: project.id, repo: 'https://example.com/walnut.git', branch: 'main', providerType: 'github' });
  const texts = [...fx.db.prepare('SELECT text FROM messages').all(), ...fx.db.prepare('SELECT text FROM queue').all()].map((row) => row.text);
  assert.deepEqual(texts, [prompt, prompt]);
  const stored = JSON.stringify([project, fx.db.prepare('SELECT * FROM conversations').all(), out.body]);
  assert.ok(!/someone|fake-token/.test(stored + texts.join('')), 'no userinfo anywhere');
});

test('the prompt is the one for the session\'s provider: git on Claude, the files only on Copilot', async (t) => {
  for (const [providerType, extra, git] of [['claude', { providerType: 'claude', model: 'claude-sonnet-5' }, true], ['github', {}, false]]) {
    const fx = setup(t);
    const out = await fx.start({ projectImport: { ...WALNUT, repo: 'https://example.com/walnut.git', branch: 'main' }, ...extra });
    assert.equal(out.status, 200, `${providerType}: ${JSON.stringify(out.body)}`);
    const project = fx.db.prepare('SELECT * FROM projects').get();
    const prompt = projectImportPrompt({ key: 'walnut', projectId: project.id, repo: 'https://example.com/walnut.git', branch: 'main', providerType });
    assert.equal(fx.db.prepare('SELECT text FROM messages').get().text, prompt, providerType);
    assert.equal(/git log/.test(prompt), git, providerType);
  }
});

// ─── Announced after the outer commit only ──────────────────────────────────

test('a started import is announced (projects_changed with its id, the Inbox) only after the bootstrap committed', async (t) => {
  const fx = setup(t);
  const out = await fx.start({ projectImport: WALNUT });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const { projectId } = out.body.projectImport;
  assert.deepEqual(fx.events(PROJECTS_CHANGED_EVENT), [{ projectId }]);
  assert.equal(fx.events(INBOX_REMOTE_CHANGED_EVENT).length, 1);
  for (const [event, inside] of fx.inTransaction) {
    if (event === PROJECTS_CHANGED_EVENT || event === INBOX_REMOTE_CHANGED_EVENT) assert.equal(inside, false, `${event} went out inside the transaction`);
  }
});

test('a start whose key is taken is refused: no conversation, no new project, no message or queue row, no event', async (t) => {
  const fx = setup(t);
  createProjectService({ db: fx.db, selfRelayId: SELF_ID }).createProject(owner, { key: 'walnut', name: 'Existing walnut' });
  const before = fx.counts();
  const out = await fx.start({ projectImport: WALNUT });
  assert.equal(out.status, 409, JSON.stringify(out.body));
  assert.equal(out.body.code, E.keyTaken);
  assert.match(out.body.error, /No conversation was created\.$/);
  assertNothing(fx, before, 'key taken');
});

test('a failure after the draft was made inside the transaction leaves no draft, conversation, message or queue row, and no event', async (t) => {
  const fx = setup(t);
  const before = fx.counts();
  // The queue row fails: the draft and the session are written by then.
  const insertQ = fx.stmts.insertQ;
  fx.stmts.insertQ = { run: () => { throw new Error('disk full'); } };
  const failed = await fx.start({ projectImport: WALNUT });
  fx.stmts.insertQ = insertQ;
  assert.equal(failed.status, 500, JSON.stringify(failed.body));
  assertNothing(fx, before, 'queue row failed');

  // The marker cannot be written (the conversation row is not there to
  // update): the draft made just before it goes too.
  const insertConv = fx.stmts.insertConv;
  fx.stmts.insertConv = { run: () => ({ changes: 0 }) };
  const unmarked = await fx.start({ projectImport: WALNUT });
  fx.stmts.insertConv = insertConv;
  assert.notEqual(unmarked.status, 200, JSON.stringify(unmarked.body));
  assertNothing(fx, before, 'marker not written');

  // The same key starts cleanly afterwards.
  const out = await fx.start({ projectImport: WALNUT });
  assert.equal(out.status, 200, JSON.stringify(out.body));
});

// ─── Who may start one, and on what ─────────────────────────────────────────

test('only the person starts an import: an agent token, this relay\'s relay_tool and a paired relay get 403, nothing created', async (t) => {
  const fx = setup(t);
  const before = fx.counts();
  const direct = await fx.start({ projectImport: WALNUT }, 'agent');
  assert.equal(direct.status, 403, JSON.stringify(direct.body));
  assertNothing(fx, before, 'agent token');

  const loopback = await fx.start({ projectImport: WALNUT }, 'loopback');
  assert.equal(loopback.status, 403, JSON.stringify(loopback.body));
  assert.equal(loopback.body.code, E.ownerOnly);
  assertNothing(fx, before, 'relay_tool');

  const paired = await fx.start({ projectImport: WALNUT }, 'paired');
  assert.equal(paired.status, 403, JSON.stringify(paired.body));
  assert.equal(paired.body.code, E.ownerOnly);
  assert.match(paired.body.error, /No project or conversation was created\.$/);
  assertNothing(fx, before, 'paired relay');
});

test('a provider whose read-only hold the relay does not enforce is refused: IMPORT_PROVIDER_NOT_OFFERED, nothing created', async (t) => {
  for (const [providerType, model] of [['cursor', 'composer-2.5'], ['grok', 'grok-4.5']]) {
    const fx = setup(t);
    const before = fx.counts();
    const out = await fx.start({ projectImport: WALNUT, providerType, model });
    assert.equal(out.status, 400, `${providerType}: ${JSON.stringify(out.body)}`);
    assert.equal(out.body.code, IMPORT_START_CODES.providerNotOffered, providerType);
    assertNothing(fx, before, providerType);
  }
});

test('the key backends (Claude API, DeepSeek) are not offered for an import: refused, nothing created', async (t) => {
  for (const providerType of ['claude-api', 'deepseek']) {
    const refused = importStartRefusal({ person: true, providerType, folder: '/home/dev/demo', offered: true });
    assert.equal(refused?.body.code, IMPORT_START_CODES.providerNotOffered, providerType);
    assert.doesNotMatch(refused.body.error, /claude-api|deepseek/, providerType);
    // Through the bootstrap, unset up here: refused before anything is written.
    const fx = setup(t);
    const before = fx.counts();
    const out = await fx.start({ projectImport: WALNUT, providerType });
    assert.ok(out.status >= 400, `${providerType}: ${JSON.stringify(out.body)}`);
    assertNothing(fx, before, providerType);
  }
  assert.equal(importStartRefusal({ person: true, providerType: 'claude', folder: '/home/dev/demo', offered: true }), null);
});

test('with no paired relay and Agent sessions off or on the import goes: its project actions need relay_tool, not the setting', async (t) => {
  for (const agentSessions of [null, 'false', 'true']) {
    const fx = setup(t, { paired: [], agentSessions });
    const out = await fx.start({ projectImport: WALNUT });
    assert.equal(out.status, 200, `agent sessions ${agentSessions}: ${JSON.stringify(out.body)}`);
    assert.equal(out.body.projectImport.key, 'walnut');
  }
});

test('with relay_tool off in the tool defaults for the import\'s provider the start is refused with Settings → Tools named, nothing created', async (t) => {
  const off = JSON.stringify({ relay_tool: false });
  for (const settings of [[['tools_default', off]], [['tools_default:github', off]]]) {
    const fx = setup(t, { settings });
    const before = fx.counts();
    const out = await fx.start({ projectImport: WALNUT });
    assert.equal(out.status, 409, JSON.stringify(out.body));
    assert.equal(out.body.code, IMPORT_START_CODES.needsRelayTool);
    assert.match(out.body.error, /off for new Copilot sessions: switch relay_tool on in Settings → Tools \(the Copilot column\)/);
    assert.doesNotMatch(out.body.error, /Agent sessions/);
    assert.match(out.body.error, /No project or conversation was created\.$/);
    assertNothing(fx, before, settings[0][0]);
  }
  // The provider's own default on goes over a global off; another provider's off is not this one's.
  for (const settings of [[['tools_default', off], ['tools_default:github', JSON.stringify({ relay_tool: true })]], [['tools_default:claude', off]]]) {
    const out = await setup(t, { settings }).start({ projectImport: WALNUT });
    assert.equal(out.status, 200, `${JSON.stringify(settings)}: ${JSON.stringify(out.body)}`);
  }
  // Each import provider is named with its place on the Tools page.
  for (const [providerType, place] of [['github', /Copilot sessions: .*\(the Copilot column\)/], ['claude', /Claude sessions: .*\(the Claude column\)/], ['openai', /OpenAI sessions: .*\(the Global column\)/]]) {
    const refused = importStartRefusal({ person: true, providerType, folder: '/home/dev/demo', offered: false });
    assert.equal(refused?.body.code, IMPORT_START_CODES.needsRelayTool, providerType);
    assert.match(refused.body.error, place, providerType);
  }
  assert.equal(relayToolOffered(null), true, 'nothing stored: every tool on');
  assert.equal(relayToolOffered({ relay_tool: true, preview: false }), true);
  assert.equal(relayToolOffered({ relay_tool: false }), false);
});

test('an import without a folder is refused: IMPORT_FOLDER_REQUIRED, nothing created', async (t) => {
  const fx = setup(t);
  const before = fx.counts();
  const out = await fx.start({ projectImport: WALNUT, cwd: '' });
  assert.equal(out.status, 400, JSON.stringify(out.body));
  assert.equal(out.body.code, IMPORT_START_CODES.folderRequired);
  assertNothing(fx, before, 'no folder');
});

test('an import that also names a project (or a slice) is refused: IMPORT_INVALID, nothing created', async (t) => {
  const fx = setup(t);
  createProjectService({ db: fx.db, selfRelayId: SELF_ID }).createProject(owner, { key: 'hazel', name: 'Hazel' });
  const before = fx.counts();
  for (const extra of [{ project: 'hazel' }, { slice: 's1' }]) {
    const out = await fx.start({ projectImport: WALNUT, ...extra });
    assert.equal(out.status, 400, JSON.stringify(out.body));
    assert.equal(out.body.code, IMPORT_START_CODES.invalid);
    assertNothing(fx, before, JSON.stringify(extra));
  }
});

test('a hostile key is refused by the key rule (PROJECT_INVALID) and creates nothing', async (t) => {
  const fx = setup(t);
  const before = fx.counts();
  const out = await fx.start({ projectImport: { key: '<img src=x onerror=1>', name: 'Hostile' } });
  assert.equal(out.status, 400, JSON.stringify(out.body));
  assert.equal(out.body.code, E.invalid);
  assertNothing(fx, before, 'hostile key');
});
