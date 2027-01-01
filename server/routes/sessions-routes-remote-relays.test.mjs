import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { createSessionWorkerRegistry } from '../services/session-worker-registry-service.mjs';
import { createRelayScheduleService } from '../services/relay-schedule-service.mjs';
import { withRemotePromptHeader } from '../../shared/remote-relay-contract.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';
import { fakeSessionWorkerSupervisor } from '../feature-flags-test-harness.mjs';
import { asPeer } from '../services/relay-principal-test-harness.mjs';
import { readPipelineSessionRef } from '../public/app/pipeline-session-ref.mjs';

// The inbound side of remote relays on the conversation routes, against the
// REAL schema: a conversation another relay's agent bootstraps keeps its
// origin, the list and conversation payloads expose it (camelCase) for the
// "via <relay>" marker and the bubble badge, a public share hides the other
// relay's address, and the inbound switch refuses bootstrap and archive from
// agents only. Relay names, hosts and titles are fictional.

const NOW = '2026-09-24T10:00:00.000Z';

const ORIGIN = {
  relayId: 'relay-id-win',
  relayName: 'win-test',
  relayUrl: 'https://relay-a.example.test',
  conversationId: 'conv-source-1',
  conversationTitle: 'report builder',
  provider: 'claude',
  model: 'claude-sonnet-5',
  hops: 1,
};
// On the owner token (no paired relay's key here) a claim is stored unverified.
const STORED_ORIGIN = { kind: 'agent', ...ORIGIN, verified: false };
const agentHeaders = { 'x-oar-remote-origin': ORIGIN.relayId, 'x-oar-remote-hops': '1' };

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => {
    routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  };
  return {
    routes,
    get: record('GET'),
    post: record('POST'),
    patch: record('PATCH'),
    put: record('PUT'),
    delete: record('DELETE'),
    use() {},
  };
}

function setup({ withRemoteRelays = true, modelCatalog = null, extraDeps = () => ({}) } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const repository = createRemoteRelayRepository(db);
  const inboundState = { enabled: true };
  const remoteRelayInbound = withRemoteRelays
    ? {
        repository,
        listRelays: () => [],
        selfNames: () => ['linux-test'],
        inboundEnabled: () => inboundState.enabled,
        recordUnlock: (conversationId, relayId, messageId) => repository.recordUnlock(conversationId, relayId, messageId),
        describeRelay: () => null,
      }
    : null;
  const emitted = [];
  const app = createMockApp();
  registerSessionsRoutes(app, {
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
    getModelCatalogState: () => modelCatalog || ({
      models: ['gpt-5.4-mini'],
      currentModel: 'gpt-5.4-mini',
      defaultModel: 'gpt-5.4-mini',
      reasoningByModel: { 'gpt-5.4-mini': ['none', 'high'] },
      providersByModel: { 'gpt-5.4-mini': ['github-copilot'] },
    }),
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
    ensureSessionId: () => 'client-remote-1',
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
    sessionWorkerSupervisor: fakeSessionWorkerSupervisor(),
    sessionHistoryRefreshService: {
      evaluateRefreshIdleState: () => ({ idle: true }),
      replaceRetrievableHistory: () => {},
    },
    sdkSessionImportService: null,
    statusEventService: { recordSharedAccess: () => ({ event: null }) },
    isSha256: () => false,
    ...(remoteRelayInbound ? { remoteRelayInbound } : {}),
    ...extraDeps({ db, stmts }),
  });

  // `peer`: a paired relay's entry whose key signs the request.
  const call = async (key, { body = {}, headers = {}, params = {}, query = {}, peer = null } = {}) => {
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
    await handler(peer ? asPeer(req, peer) : req, res);
    return captured;
  };

  const bootstrap = (body = {}, headers = {}, peer = null) => call('POST /api/conversation/bootstrap', {
    body: { title: 'report builder follow-up', relayMode: 'agent', model: 'gpt-5.4-mini', ...body },
    headers,
    peer,
  });
  const insertMessage = (id, conversationId, role, text, origin = null) => {
    stmts.insertMsg.run(id, conversationId, role, text, 'gpt-5.4-mini', 'agent', null, NOW, null, null, null);
    if (origin) repository.setMessageOrigin(id, origin);
  };
  return { db, stmts, repository, inboundState, emitted, call, bootstrap, insertMessage };
}

test('a conversation another relay\'s agent bootstraps keeps its origin and exposes it everywhere', async () => {
  const fx = setup();
  const created = await fx.bootstrap({ origin: ORIGIN }, agentHeaders);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const conversationId = created.body.conversationId;
  assert.deepEqual(created.body.origin, STORED_ORIGIN);
  assert.deepEqual(fx.repository.getConversationOrigin(conversationId), STORED_ORIGIN);

  const list = await fx.call('GET /api/conversations');
  const listed = list.body.conversations.find((entry) => entry.id === conversationId);
  assert.deepEqual(listed.origin, STORED_ORIGIN);

  const header = withRemotePromptHeader('draft the summary', ORIGIN);
  fx.insertMessage('msg-user-1', conversationId, 'user', header, ORIGIN);
  fx.insertMessage('msg-assistant-1', conversationId, 'assistant', 'Here is the summary.');
  const single = await fx.call('GET /api/conversation/:id', { params: { id: conversationId } });
  assert.equal(single.status, 200);
  assert.deepEqual(single.body.origin, STORED_ORIGIN);
  const byId = new Map(single.body.messages.map((message) => [message.id, message]));
  const userMessage = byId.get('msg-user-1');
  const assistantMessage = byId.get('msg-assistant-1');
  // A row written before origin binding (no `verified`): read as it is, unverified.
  assert.deepEqual(userMessage.origin, { kind: 'agent', ...ORIGIN });
  // The header stays in the text: the browser hides it when origin is set.
  assert.equal(userMessage.text, header);
  assert.equal('origin' in assistantMessage, false);
});

test('conversations and messages the user made carry no origin', async () => {
  const fx = setup();
  const created = await fx.bootstrap();
  assert.equal(created.status, 200);
  assert.equal(created.body.origin, null);
  fx.insertMessage('msg-user-1', created.body.conversationId, 'user', 'hello');

  const list = await fx.call('GET /api/conversations');
  assert.equal(list.body.conversations[0].origin, null);
  const single = await fx.call('GET /api/conversation/:id', { params: { id: created.body.conversationId } });
  assert.equal(single.body.origin, null);
  assert.equal('origin' in single.body.messages[0], false);
});

test('a bootstrap with only the header records a minimal origin', async () => {
  const fx = setup();
  const created = await fx.bootstrap({}, { 'x-oar-remote-origin': 'relay-id-win', 'x-oar-remote-hops': '2' });
  assert.equal(created.status, 200);
  assert.equal(created.body.origin.relayId, 'relay-id-win');
  assert.equal(created.body.origin.hops, 2);
});

test('with the inbound switch off, an agent cannot bootstrap and nothing is created; the user can', async () => {
  const fx = setup();
  fx.inboundState.enabled = false;
  const refused = await fx.bootstrap({ origin: ORIGIN }, agentHeaders);
  assert.equal(refused.status, 403);
  assert.deepEqual(refused.body, {
    error: 'This relay does not accept prompts from other relays\' agents',
    code: 'REMOTE_INBOUND_DISABLED',
  });
  const headerOnly = await fx.bootstrap({}, agentHeaders);
  assert.equal(headerOnly.status, 403);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM conversations`).get().n, 0);

  const human = await fx.bootstrap();
  assert.equal(human.status, 200);
});

test('with the inbound switch off, an agent cannot archive; the user still can', async () => {
  const fx = setup();
  const created = await fx.bootstrap();
  const conversationId = created.body.conversationId;
  fx.inboundState.enabled = false;

  const refused = await fx.call('POST /api/conversation/:id/archive', { params: { id: conversationId }, headers: agentHeaders });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'REMOTE_INBOUND_DISABLED');
  assert.equal(fx.db.prepare(`SELECT archived FROM conversations WHERE id = ?`).get(conversationId).archived, 0);

  const archived = await fx.call('POST /api/conversation/:id/archive', { params: { id: conversationId } });
  assert.equal(archived.status, 200);
  assert.equal(fx.db.prepare(`SELECT archived FROM conversations WHERE id = ?`).get(conversationId).archived, 1);
});

test('archiving a conversation ends the schedules that fire into it and the ones it set', async () => {
  let schedules = null;
  const fx = setup({
    extraDeps: ({ db, stmts }) => {
      schedules = createRelayScheduleService({ db, stmts, logger: { log() {}, warn() {} } });
      return { relayScheduleService: schedules };
    },
  });
  const archivedId = (await fx.bootstrap()).body.conversationId;
  const otherId = (await fx.bootstrap({ title: 'another session' })).body.conversationId;
  const own = schedules.create({ conversationId: archivedId, createdBy: archivedId, text: 'sweep', everyMinutes: 30 });
  const set = schedules.create({ conversationId: otherId, createdBy: archivedId, text: 'check', everyMinutes: 60 });
  const kept = schedules.create({ conversationId: otherId, createdBy: otherId, text: 'mine', everyMinutes: 60 });

  const archived = await fx.call('POST /api/conversation/:id/archive', { params: { id: archivedId } });
  assert.equal(archived.status, 200);
  assert.equal(schedules.get(own.id).endReason, 'archived');
  assert.equal(schedules.get(set.id).endReason, 'archived');
  assert.equal(schedules.get(kept.id).endedAt, undefined);
  assert.deepEqual(schedules.listActive().map((schedule) => schedule.id), [kept.id]);
});

test('with the inbound switch on, an agent may archive', async () => {
  const fx = setup();
  const created = await fx.bootstrap({ origin: ORIGIN }, agentHeaders);
  const archived = await fx.call('POST /api/conversation/:id/archive', {
    params: { id: created.body.conversationId },
    headers: agentHeaders,
  });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.ok, true);
});

test('without the remote relay deps an origin is ignored and nothing is refused', async () => {
  const fx = setup({ withRemoteRelays: false });
  const created = await fx.bootstrap({ origin: ORIGIN }, agentHeaders);
  assert.equal(created.status, 200);
  assert.equal(created.body.origin, null);
  assert.equal(fx.repository.getConversationOrigin(created.body.conversationId), null);
});

test('a public share shows the badge facts but not the other relay\'s address or ids', async () => {
  const fx = setup();
  const created = await fx.bootstrap({ origin: ORIGIN }, agentHeaders);
  const conversationId = created.body.conversationId;
  fx.insertMessage('msg-user-1', conversationId, 'user', withRemotePromptHeader('draft the summary', ORIGIN), ORIGIN);
  const token = 'a'.repeat(64);
  fx.db.prepare(`
    INSERT INTO conversation_shares (token, conversation_id, created_at, last_accessed_at, revoked_at)
    VALUES (?, ?, ?, ?, NULL)
  `).run(token, conversationId, NOW, NOW);

  const shared = await fx.call('GET /api/shared/:token', { params: { token } });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  const [message] = shared.body.messages;
  assert.deepEqual(message.origin, {
    ...STORED_ORIGIN,
    relayId: '',
    relayUrl: '',
    conversationId: '',
  });
  assert.equal(JSON.stringify(shared.body).includes('relay-a.example.test'), false);
});

test('deleting a conversation forgets its remote relay unlocks', async () => {
  const fx = setup();
  const created = await fx.bootstrap();
  const conversationId = created.body.conversationId;
  fx.repository.recordUnlock(conversationId, 'r-linux', 'msg-1');
  fx.repository.recordUnlock('conv-other', 'r-linux', 'msg-2');

  const deleted = await fx.call('DELETE /api/conversation/:id', { params: { id: conversationId } });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(fx.repository.listUnlocks(conversationId), []);
  assert.equal(fx.repository.listUnlocks('conv-other').length, 1);
});

test('archiving a conversation ends its agent rights\' grants at once, also past an unarchive; its other approvals stay', async () => {
  const fx = setup();
  const conversationId = (await fx.bootstrap()).body.conversationId;
  fx.repository.recordUnlock(conversationId, 'right:groups', 'msg-1');
  fx.repository.recordUnlock(conversationId, 'right:projects', 'msg-1');
  fx.repository.recordUnlock(conversationId, 'r-linux', 'msg-2');
  fx.repository.recordUnlock('conv-other', 'right:groups', 'msg-3');

  assert.equal((await fx.call('POST /api/conversation/:id/archive', { params: { id: conversationId } })).status, 200);
  assert.equal((await fx.call('POST /api/conversation/:id/unarchive', { params: { id: conversationId } })).status, 200);
  assert.deepEqual(fx.repository.listUnlocks(conversationId).map((row) => row.remoteRelayId), ['r-linux'], 'no grant left, with no read in between');
  assert.equal(fx.repository.hasUnlock('conv-other', 'right:groups'), true, 'another conversation keeps its grant');
});

test('deleting a conversation ends its agent rights\' grants', async () => {
  const fx = setup();
  const conversationId = (await fx.bootstrap()).body.conversationId;
  fx.repository.recordUnlock(conversationId, 'right:groups', 'msg-1');
  const deleted = await fx.call('DELETE /api/conversation/:id', { params: { id: conversationId } });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual(fx.repository.listUnlocksByPrefix('right:'), []);
});

test('a bootstrap with a Copilot model the catalogue lacks is refused, an agent\'s or the user\'s: no current model stands in', async () => {
  const fx = setup();
  const refused = await fx.bootstrap({ origin: ORIGIN, model: 'gpt-5-4-mini' }, agentHeaders);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'COPILOT_MODEL_UNAVAILABLE');
  assert.equal(refused.body.error, 'Unknown model \'gpt-5-4-mini\' for Copilot; did you mean \'gpt-5.4-mini\'? Valid ids: gpt-5.4-mini.');
  assert.deepEqual(refused.body.supportedModels, ['gpt-5.4-mini']);
  assert.deepEqual(refused.body.suggestedModels, ['gpt-5.4-mini']);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM conversations`).get().n, 0, 'nothing is created');

  const listed = await fx.bootstrap({ origin: ORIGIN, model: 'GPT-5.4-mini' }, agentHeaders);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.selectedModel, 'gpt-5.4-mini', 'bound in the list\'s casing');
  // A listed id with its effort: the listed id, and the effort apart.
  const variant = await fx.bootstrap({ origin: ORIGIN, model: 'gpt-5.4-mini-high' }, agentHeaders);
  assert.equal(variant.status, 200, JSON.stringify(variant.body));
  assert.equal(variant.body.selectedModel, 'gpt-5.4-mini');
  assert.equal(variant.body.preferredReasoningEffort, 'high');
  // An effort the catalogue does not list for it: refused, the base suggested.
  const maxed = await fx.bootstrap({ origin: ORIGIN, model: 'gpt-5.4-mini-max' }, agentHeaders);
  assert.equal(maxed.body.code, 'COPILOT_MODEL_UNAVAILABLE');
  assert.equal(maxed.body.suggestedModels[0], 'gpt-5.4-mini');
  const auto = await fx.bootstrap({ origin: ORIGIN, model: 'auto' }, agentHeaders);
  assert.equal(auto.status, 200);

  const human = await fx.bootstrap({ model: 'gpt-5-4-mini' });
  assert.equal(human.status, 400);
  assert.equal(human.body.code, 'COPILOT_MODEL_UNAVAILABLE');
  assert.deepEqual(human.body.suggestedModels, ['gpt-5.4-mini']);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM conversations`).get().n, 3, 'only the listed, variant and auto chats');
});

// Claude and Cursor both list the Claude-form id; Copilot lists its dotted id.
// Neither "requires the X provider" answer fits an id two providers list, and
// it is not Copilot's: refused before a Copilot session with it exists.
test('an agent\'s Copilot bootstrap with a Claude-form id that Claude and Cursor list is refused with Copilot\'s id', async () => {
  const fx = setup({
    modelCatalog: {
      models: ['gpt-5.4-mini', 'claude-opus-5.5'],
      currentModel: 'gpt-5.4-mini',
      defaultModel: 'gpt-5.4-mini',
      reasoningByModel: {},
      providersByModel: { 'gpt-5.4-mini': ['github-copilot'], 'claude-opus-5.5': ['github-copilot'] },
    },
    extraDeps: () => ({
      getClaudeProviderSettings: () => ({ enabled: true, model: 'claude-opus-5-5', models: ['claude-opus-5-5'] }),
      getCursorProviderSettings: () => ({ enabled: true, configured: true, model: 'composer-1', models: ['composer-1', 'claude-opus-5-5'] }),
    }),
  });
  // The catalogue does not count the id as Copilot's because a later layer
  // (Cursor) found it in the list an earlier one (Claude) had extended.
  const catalog = await fx.call('GET /api/models');
  assert.deepEqual(catalog.body.providersByModel['claude-opus-5-5'], ['claude', 'cursor']);
  assert.ok(catalog.body.providersByModel['claude-opus-5.5'].includes('github-copilot'));

  const refused = await fx.bootstrap({ origin: ORIGIN, model: 'claude-opus-5-5', providerType: 'github' }, agentHeaders);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'COPILOT_MODEL_UNAVAILABLE');
  assert.match(refused.body.error, /^Unknown model 'claude-opus-5-5' for Copilot; did you mean 'claude-opus-5\.5'\?/);
  assert.deepEqual(refused.body.suggestedModels, ['claude-opus-5.5']);
  assert.equal(fx.db.prepare(`SELECT COUNT(*) AS n FROM conversations`).get().n, 0, 'nothing is created');

  const listed = await fx.bootstrap({ origin: ORIGIN, model: 'claude-opus-5.5', providerType: 'github' }, agentHeaders);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.selectedModel, 'claude-opus-5.5');
});

test('before Copilot discovery ("auto" only) an agent\'s model is not refused; another provider\'s model is answered as such', async () => {
  const early = setup({ modelCatalog: { models: ['auto'], currentModel: 'auto', defaultModel: 'auto', providersByModel: {} } });
  const unchecked = await early.bootstrap({ origin: ORIGIN, model: 'gpt-5.4' }, agentHeaders);
  assert.notEqual(unchecked.body.code, 'COPILOT_MODEL_UNAVAILABLE');
  assert.equal(unchecked.body.selectedModel, 'gpt-5.4', 'taken as asked, not the catalogue\'s "auto"');

  const merged = setup({
    modelCatalog: {
      models: ['gpt-5.4-mini', 'claude-sonnet-5'],
      currentModel: 'gpt-5.4-mini',
      defaultModel: 'gpt-5.4-mini',
      providersByModel: { 'gpt-5.4-mini': ['github-copilot'], 'claude-sonnet-5': ['claude'] },
    },
  });
  const claudeOnly = await merged.bootstrap({ origin: ORIGIN, model: 'claude-sonnet-5', providerType: 'github' }, agentHeaders);
  assert.equal(claudeOnly.body.code, 'CLAUDE_PROVIDER_REQUIRED');
  const typo = await merged.bootstrap({ origin: ORIGIN, model: 'gpt-5-4-mini' }, agentHeaders);
  assert.equal(typo.body.code, 'COPILOT_MODEL_UNAVAILABLE');
  assert.deepEqual(typo.body.supportedModels, ['gpt-5.4-mini'], 'Copilot\'s own models only');
});

test('a pipeline_ref is stored only from a paired relay this relay lets do "full"; anyone else\'s is ignored and the session is still made', async () => {
  const entries = new Map([
    ['entry-full', { id: 'entry-full', relayId: 'relay-id-full', name: 'peer-full', permission: 'full', epoch: 0 }],
    ['entry-read', { id: 'entry-read', relayId: 'relay-id-read', name: 'peer-read', permission: 'read', epoch: 0 }],
  ]);
  const fx = setup({
    extraDeps: ({ db }) => ({
      remoteRelayInbound: {
        repository: createRemoteRelayRepository(db),
        listRelays: () => [...entries.values()],
        getRelay: (id) => entries.get(id) || null,
        selfNames: () => ['linux-test'],
        inboundEnabled: () => true,
        recordUnlock: () => {},
        describeRelay: () => null,
      },
    }),
  });
  const ref = { pipelineId: 'pl-1', pipelineKey: 'chain', runId: 'run-1', seq: 2, stepId: 'st-1', segment: 'a' };
  const stored = (id) => readPipelineSessionRef(fx.db.prepare('SELECT pipeline_ref_json FROM conversations WHERE id = ?').get(id)?.pipeline_ref_json);
  const made = async (body, headers, peer) => {
    const created = await fx.bootstrap(body, headers, peer);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    return created.body.conversationId;
  };

  const full = await made({ pipeline_ref: ref }, {}, entries.get('entry-full'));
  assert.deepEqual(stored(full), { pipelineId: 'pl-1', pipelineKey: 'chain', runId: 'run-1', run: 2, stepId: 'st-1', segment: 'a' });
  assert.equal(fx.repository.getConversationOrigin(full).entryId, 'entry-full');

  assert.equal(stored(await made({ pipeline_ref: ref }, {}, entries.get('entry-read'))), null, 'a pairing below "full"');
  assert.equal(stored(await made({ pipeline_ref: { runId: 'run-1' } }, {}, entries.get('entry-full'))), null, 'not a ref');
  assert.equal(stored(await made({ pipeline_ref: ref, origin: ORIGIN }, agentHeaders)), null, 'an unverified claim');
  assert.equal(stored(await made({ pipeline_ref: ref })), null, 'the user');
});

test('a pipeline_ref from an agent whose origin names a "full" pairing but that is not signed with its key is ignored, even where the registry answers "full" for any id', async () => {
  const fullEntry = { id: 'entry-full', relayId: 'relay-id-full', name: 'peer-full', permission: 'full', epoch: 0 };
  const fx = setup({
    extraDeps: ({ db }) => ({
      remoteRelayInbound: {
        repository: createRemoteRelayRepository(db),
        listRelays: () => [fullEntry],
        // Whatever id is asked, the "full" entry: only the missing signature keeps the ref out.
        getRelay: () => fullEntry,
        selfNames: () => ['linux-test'],
        inboundEnabled: () => true,
        recordUnlock: () => {},
        describeRelay: () => null,
      },
    }),
  });
  const ref = { pipelineId: 'pl-1', pipelineKey: 'chain', runId: 'run-1', seq: 2, stepId: 'st-1', segment: 'a' };
  const claim = { ...ORIGIN, relayId: 'relay-id-full', relayName: 'peer-full', entryId: 'entry-full', verified: true, epoch: 0 };
  const created = await fx.bootstrap({ pipeline_ref: ref, origin: claim }, { 'x-oar-remote-origin': 'relay-id-full', 'x-oar-remote-hops': '1' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.conversationId;
  assert.equal(fx.db.prepare('SELECT pipeline_ref_json FROM conversations WHERE id = ?').get(id)?.pipeline_ref_json ?? null, null, 'no ref stored');
  const origin = fx.repository.getConversationOrigin(id);
  assert.equal(origin.verified, false, 'the claim is stored unverified');
  assert.equal(origin.entryId, undefined, 'its entryId is dropped');
  // Signed with the entry's key, the same body keeps its ref: the registry above is not what refuses.
  const signed = await fx.bootstrap({ pipeline_ref: ref }, {}, fullEntry);
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  assert.equal(readPipelineSessionRef(fx.db.prepare('SELECT pipeline_ref_json FROM conversations WHERE id = ?').get(signed.body.conversationId)?.pipeline_ref_json)?.runId, 'run-1');
});

test('the conversation routes serve an origin without its lineage; the stored origin keeps it for the verifier', async () => {
  const fullEntry = { id: 'entry-full', relayId: 'relay-id-full', name: 'peer-full', permission: 'full', epoch: 0 };
  const fx = setup({
    extraDeps: ({ db }) => ({
      remoteRelayInbound: {
        repository: createRemoteRelayRepository(db),
        listRelays: () => [fullEntry],
        getRelay: (id) => (id === fullEntry.relayId || id === fullEntry.id ? fullEntry : null),
        selfNames: () => ['linux-test'],
        inboundEnabled: () => true,
        recordUnlock: () => {},
        describeRelay: () => null,
      },
    }),
  });
  // The creator's line reaches a third relay's session (invented ids).
  const lineage = [{ relayId: 'relay-id-full', conversationId: 'conv-source-1' }, { relayId: 'relay-id-third', conversationId: 'conv-third-root' }];
  const origin = { ...ORIGIN, relayId: 'relay-id-full', relayName: 'peer-full', lineage };
  const created = await fx.bootstrap({ origin }, {}, fullEntry);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.conversationId;
  assert.deepEqual(fx.repository.getConversationOrigin(id).lineage, lineage, 'stored for the verifier');
  fx.insertMessage('msg-line-1', id, 'user', 'go on', fx.repository.getConversationOrigin(id));
  assert.deepEqual(fx.repository.getMessageOrigin('msg-line-1').lineage, lineage);

  const list = await fx.call('GET /api/conversations');
  const single = await fx.call('GET /api/conversation/:id', { params: { id } });
  assert.equal(single.status, 200);
  for (const [where, body] of [['bootstrap', created.body], ['list', list.body], ['conversation', single.body]]) {
    const served = JSON.stringify(body);
    assert.equal(served.includes('conv-third-root'), false, where);
    assert.equal(served.includes('"lineage"'), false, where);
  }
  assert.equal(single.body.origin.conversationId, 'conv-source-1');
  assert.equal(single.body.messages.find((message) => message.id === 'msg-line-1').origin.relayId, 'relay-id-full');
});
