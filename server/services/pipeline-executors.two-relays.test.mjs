import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';

import { applySchema } from '../db-schema.mjs';
import { REMOTE_RELAY_PIPELINE_PEER_PATH } from '../../shared/remote-relay-contract.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { createConversationGroupRepository } from '../repositories/conversation-group-repository.mjs';
import { registerSessionsRoutes } from '../routes/sessions-routes.mjs';
import { createSessionWorkerRegistry } from './session-worker-registry-service.mjs';
import { fakeSessionWorkerSupervisor } from '../feature-flags-test-harness.mjs';
import { asAgent, asOwner, asPeer } from './relay-principal-test-harness.mjs';
import { createRemoteRelayClient } from './remote-relay-client.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { failure } from './remote-relay-replies.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createPipelineTool } from './pipeline-tool.mjs';
import { createPipelineExecutors } from './pipeline-executors.mjs';
import { createAgentHandlers } from './pipeline-segments.mjs';
import { PROJECTS_WITH_STEP_LINKS, STEP_LINK_REFUSED, applySentStepLink, stepLinkAtSend } from './pipeline-step-link.mjs';
import { settledRefTrust } from './project-pause-hold.mjs';
import { principalOf } from './relay-principal.mjs';
import { createTokenUsageService } from './token-usage-service.mjs';
import { normalizeTurnTokenUsageReport } from '../../shared/turn-token-usage.mjs';
import { SETTLED_PROJECT_REF_FIELD, readProjectRef } from './session-project-ref.mjs';
import { buildRelayStopFailure } from '../../shared/relay-stop-failure.mjs';
import { buildTerminalFailureTextForChat } from '../routes/messages-helpers.mjs';
import { readPipelineSessionRef } from '../public/app/pipeline-session-ref.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

// EXE-PAIRED end to end over real HTTP: relay A ("home-a") runs a pipeline
// whose step executes on its paired relay B ("peer-b"). A's real dispatcher
// and executors reach B's real bootstrap and conversation routes through the
// real relay client; B's session sends its step_result back through B's
// pipeline tool to A's peer route. Only B's prompt intake and catalogue
// routes are stand-ins (no CLI worker runs here). Names and keys are fake.

const QUIET = { warn() {}, log() {} };
const OWNER = { kind: 'person' };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const KEY_A_TO_B = 'test-key-a-to-b';
const KEY_B_TO_A = 'test-key-b-to-a';
const OWNER_B = 'test-owner-b';
const PIPELINE = [
  '---',
  'pipeline: one',
  'version: 1',
  'executor: { relay: peer-b, provider: github, model: gpt-5.4-mini, group: Builds }',
  'segments:',
  '  a:',
  '    type: agent',
  '---',
  '',
].join('\n');

// The step's cwd from a run input, three runs at once.
const PLACED = PIPELINE
  .replace('executor: {', 'run: { parallel: 3 }\ninputs:\n  - { name: dir, type: text }\nexecutor: { cwd: "{{inputs.dir}}",')
  .replace('    type: agent', '    type: agent\n    inputs: { dir: inputs.dir }');

async function listen(app) {
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });

async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

/** Relay B: its conversation routes (real), a stand-in prompt intake and catalogue, its pipeline tool. */
async function startPeer(home, { allowList = [] } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const repository = createRemoteRelayRepository(db);
  const conversationGroups = createConversationGroupRepository(db);
  const stamp = new Date().toISOString();
  for (const id of ['conv-lead', 'conv-other']) {
    db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, id, stamp, stamp);
  }
  const group = conversationGroups.createGroup({ name: 'Builds', conversationIds: ['conv-lead'] }, stamp);
  const requests = [];
  const bootstraps = []; // the bodies the home's bootstraps carried
  const sent = [];
  const roots = [];
  let clock = Date.now();
  const tick = () => new Date((clock += 1000)).toISOString();

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const auth = String(req.headers.authorization || '');
    if (auth === `Bearer ${KEY_A_TO_B}`) {
      requests.push(`${req.method} ${req.path}`);
      if (req.method === 'POST' && req.path === '/api/conversation/bootstrap') bootstraps.push(structuredClone(req.body));
      asPeer(req, home.entryOnPeer);
      return next();
    }
    if (auth === `Bearer ${OWNER_B}`) {
      asOwner(req);
      return next();
    }
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  });
  // Stand-ins: the catalogue a create reads, and the intake a send posts to (it queues the turn as a worker would claim it).
  const catalog = {
    '/api/status': { version: '0.9.45', defaultRelayMode: 'agent', supportedRelayModes: ['plan', 'ask', 'agent', 'autopilot'], pendingCount: 0, processingCount: 0, parkedCount: 0 },
    '/api/models': { models: ['gpt-5.4-mini'], providersByModel: { 'gpt-5.4-mini': ['github-copilot'] } },
  };
  for (const [path, body] of Object.entries(catalog)) app.get(path, (_req, res) => res.json(body));
  app.get('/api/relay-questions', (_req, res) => res.json({ questions: [] }));
  // `hold.send` (a promise): the intake has queued the prompt and answers once it settles.
  const hold = { send: null };
  // A step's link the prompt carries is checked and set as the real intake does (messages-intake-routes.mjs).
  app.post('/api/message', async (req, res) => {
    const { conversationId, text, messageId } = req.body || {};
    const conversation = db.prepare('SELECT * FROM conversations WHERE id = ?').get(conversationId) || null;
    const stepLink = stepLinkAtSend({ body: req.body, peer: principalOf(req)?.kind === 'peer', callerRelayId: settledRefTrust(req), entry: home.entryOnPeer, conversation });
    if (stepLink.refusal) return res.status(stepLink.refusal.status).json(stepLink.refusal.body);
    const at = tick();
    db.transaction(() => {
      db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp) VALUES (?, ?, 'user', ?, ?)`).run(messageId, conversationId, text, at);
      db.prepare(`INSERT INTO queue (id, conversation_id, text, status, timestamp) VALUES (?, ?, ?, 'processing', ?)`).run(messageId, conversationId, text, at);
      if (stepLink.link) applySentStepLink({ db }, conversationId, messageId, stepLink.link);
    })();
    sent.push({ conversationId, text, messageId, origin: req.body?.origin, stepLink: req.body?.stepLink });
    if (hold.send) await hold.send;
    res.json({ ok: true, messageId });
  });
  // relay_tool stop through the pairing: the running turn ends with the relay's stop note, as a worker's stop records it.
  const stops = [];
  app.post('/api/conversation/:conversationId/cancel-turn', (req, res) => {
    const { conversationId } = req.params;
    const active = db.prepare(`SELECT id FROM queue WHERE conversation_id = ? AND status = 'processing'`).get(conversationId);
    const messageId = String(req.body?.messageId || '').trim();
    stops.push([conversationId, messageId]);
    if (!active) return res.json({ ok: true, queued: false, acknowledgement: 'no-active-turn' });
    // As the real route: a messageId that is not the live turn's stops nothing.
    if (messageId && messageId !== active.id) return res.json({ ok: true, queued: false, acknowledgement: 'already-finished', activeMessageId: active.id });
    failTurn(conversationId, active.id, buildRelayStopFailure());
    return res.json({ ok: true, queued: true, acknowledgement: 'stop-queued', activeMessageId: active.id });
  });
  const remoteRelayInbound = {
    repository,
    listRelays: () => [home.entryOnPeer],
    getRelay: (id) => (id === home.entryOnPeer.id ? home.entryOnPeer : null),
    selfNames: () => ['peer-b'],
    instanceId: () => 'relay-b',
    inboundEnabled: () => true,
    recordUnlock: () => {},
    describeRelay: () => null,
  };
  registerSessionsRoutes(app, {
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
    getModelCatalogState: () => ({
      models: ['gpt-5.4-mini'],
      currentModel: 'gpt-5.4-mini',
      defaultModel: 'gpt-5.4-mini',
      reasoningByModel: { 'gpt-5.4-mini': ['none'] },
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
    updateConversationConfiguredWorkspaceRoot: ({ conversationId, rootPath }) => {
      roots.push({ conversationId, rootPath });
      return { ok: true };
    },
    learnConversationWorkspaceRoot: () => ({ ok: true }),
    consumePendingSessionCwd: () => null,
    getPendingSessionCwd: () => null,
    workspaceRootAllowList: allowList,
    processingTimeoutMs: 0,
    localhostOnly: false,
    listenHost: '127.0.0.1',
    ensureSessionId: () => 'client-peer-1',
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
    // The archive stops no worker here: none runs, and none is looked for on this host.
    sessionWorkerProcessInspector: { findProcessesForSessionAsync: () => [] },
    sessionWorkerStopOverrides: {
      platform: 'linux',
      killImpl: () => {},
      isPidAliveImpl: () => false,
      killTmuxSessionImpl: () => {},
      sleepImpl: async () => {},
      gracefulTimeoutMs: 5,
      escalationTimeoutMs: 5,
      pollIntervalMs: 1,
    },
    sessionHistoryRefreshService: { evaluateRefreshIdleState: () => ({ idle: true }), replaceRetrievableHistory: () => {} },
    sdkSessionImportService: null,
    statusEventService: { recordSharedAccess: () => ({ event: null }) },
    isSha256: () => false,
    remoteRelayInbound,
    conversationGroups,
  });
  const { server, baseUrl } = await listen(app);

  // B's pipeline tool: a step_result of B's sessions goes to A through the real client.
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-b', emit: () => {}, logger: QUIET });
  const registry = {
    get: (id) => (id === home.entryOnPeer.id ? home.entryOnPeer : null),
    resolve: async (query) => (['home-a', 'relay-a'].includes(String(query).toLowerCase()) ? { relay: home.entryOnPeer } : null),
    list: async () => [home.entryOnPeer],
  };
  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true, scope: 'once' }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    consumeRateLimit: () => null,
    auditWrite: () => {},
    localTarget: async () => ({ name: 'peer-b' }),
    registry,
    client: createRemoteRelayClient({ getOwnRelayId: () => 'relay-b' }),
    relayAccess: () => ({ open: true }),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId, relayName: 'peer-b' }),
    mapRemoteError: (error, relay) => failure(Number(error.status) || 502, error.code, error.message, { relay: relay.name, remoteCode: error.remoteBody?.code }),
    logger: QUIET,
  });
  // A step_result as B's agent in `conversationId` sends it (relay_tool on B).
  const stepResult = (conversationId, input) => tool.run({
    conversationId,
    action: 'step_result',
    args: { ...input },
    req: asAgent({ body: {}, headers: {} }, conversationId),
  });
  // The turn of `messageId` ends on B: the reply under its prompt, the queue row done.
  const finishTurn = (conversationId, messageId, text) => {
    db.prepare(`INSERT INTO messages (id, conversation_id, role, text, timestamp, source_message_id) VALUES (?, ?, 'assistant', ?, ?, ?)`).run(`reply-${messageId}`, conversationId, text, tick(), messageId);
    db.prepare(`UPDATE queue SET status = 'completed', response_message_id = ? WHERE id = ?`).run(`reply-${messageId}`, messageId);
  };
  // The turn of `messageId` fails on B as its relay records a failure: the note under its prompt, the queue row failed.
  const failTurn = (conversationId, messageId, failureRecord) => {
    db.prepare("INSERT INTO messages (id, conversation_id, role, text, timestamp, source_message_id) VALUES (?, ?, 'assistant', ?, ?, ?)").run('reply-' + messageId, conversationId, buildTerminalFailureTextForChat(failureRecord), tick(), messageId);
    db.prepare("UPDATE queue SET status = 'failed', response_message_id = ? WHERE id = ?").run('reply-' + messageId, messageId);
  };
  const listOwn = async () => {
    const response = await fetch(`${baseUrl}/api/conversations`, { headers: { Authorization: `Bearer ${OWNER_B}` } });
    assert.equal(response.status, 200);
    return (await response.json()).conversations.map((row) => row.id).sort();
  };
  const done = async () => {
    await close(server);
    parts.close();
    db.close();
  };
  // A bootstrap as the home's key signs it, with a body of the test's own.
  const bootstrapAsHome = async (body) => {
    const response = await fetch(`${baseUrl}/api/conversation/bootstrap`, { method: 'POST', headers: { Authorization: `Bearer ${KEY_A_TO_B}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  // A prompt as the home's key signs it, with a body of the test's own.
  const sendAsHome = async (body) => {
    const response = await fetch(`${baseUrl}/api/message`, { method: 'POST', headers: { Authorization: `Bearer ${KEY_A_TO_B}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const linkOf = (conversationId) => readProjectRef(db.prepare('SELECT project_ref_json FROM conversations WHERE id = ?').get(conversationId)?.project_ref_json);
  return { db, repository, conversationGroups, group, requests, bootstraps, sent, stops, roots, hold, baseUrl, stepResult, finishTurn, failTurn, listOwn, bootstrapAsHome, sendAsHome, linkOf, done };
}

/** Relay A: the pipelines, its executors on the real dispatcher, its peer route for step results. */
async function startHome({ permission = 'full', pipeline = PIPELINE, allowList = [], realAgent = false, stepLink = null, inboundEnabled = () => true, peerLevel = 0, homeOnPeer = {} } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const home = { entryOnPeer: { id: 'rr_a', relayId: 'relay-a', name: 'home-a', url: '', permission: 'full', epoch: 0, tokenMode: 'custom', token: KEY_B_TO_A, ...homeOnPeer } };
  const peerEntry = { id: 'rr_b', relayId: 'relay-b', name: 'peer-b', url: '', permission, epoch: 0, tokenMode: 'custom', token: KEY_A_TO_B, projectsLevel: peerLevel };
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, logger: QUIET });
  const engine = parts.engine();
  const registry = {
    list: () => [peerEntry],
    get: (id) => (id === peerEntry.id ? peerEntry : null),
    resolve: (query) => (['peer-b', 'relay-b'].includes(String(query).replace(/^@/, '').toLowerCase()) ? { relay: peerEntry } : { error: 'unknown', names: [] }),
    selfIdentity: () => ({ relayId: 'relay-a', name: 'home-a', publicUrl: home.entryOnPeer.url, version: '0.9.45', remoteRelays: { protocol: 2, inbound: true } }),
    selfName: () => 'home-a',
    instanceId: () => 'relay-a',
  };
  const client = createRemoteRelayClient({ getOwnRelayId: () => 'relay-a' });
  const dispatcher = createRemoteRelayDispatcher({
    registry,
    client,
    localClient: { request: async () => { throw new Error('no local calls in this test'); } },
    getAgentSessionsSettings: () => ({ enabled: true }),
    repository: createRemoteRelayRepository(db),
    db,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'x', provider: 'github', mode: 'agent', hops: 0, origins: [] }),
    requestApproval: async () => true,
    logger: QUIET,
    emitStatusEvent() {},
  });
  const executors = createPipelineExecutors({
    db,
    engine,
    selfRelayId: () => 'relay-a',
    selfName: () => 'home-a',
    calls: () => dispatcher.pipelineCalls,
    logger: QUIET,
    pollMs: 20,
    stopGraceMs: 2000,
    stopCheckMs: 20,
    ...(stepLink ? { stepLink } : {}),
    ...(inboundEnabled ? { inboundEnabled } : {}),
  });
  executors.register();
  const events = [];
  // realAgent: the agent handler the relay registers (its prompt, the step_result reminder), else a bare one.
  const real = realAgent ? createAgentHandlers({ executors: () => executors, steps: (ctx) => engine.readRun(ctx.run.id).steps }).agent : null;
  engine.registerHandler('agent', {
    start: (ctx) => (real ? real.start(ctx) : executors.start(ctx, { text: `work on ${ctx.step.segment}` })),
    onEvent: (ctx, event) => {
      events.push({ kind: event.kind, stepId: ctx.step.id, own: executors.ownTurnEnd(ctx, event), data: event.data });
      return real ? real.onEvent(ctx, event) : executors.onEvent(ctx, event);
    },
    stopTurn: (ctx) => executors.stopTurn(ctx),
  });
  parts.service().create(OWNER, { text: pipeline, state: 'active' });

  const tool = createPipelineTool({
    parts,
    agentRights: () => ({ ensureRight: async () => ({ allowed: true, scope: 'once' }) }),
    getCallerContext: async (conversationId) => ({ conversationId, hops: 0 }),
    consumeRateLimit: () => null,
    auditWrite: () => {},
    localTarget: async () => ({ name: 'home-a' }),
    registry,
    client,
    relayAccess: () => ({ open: true }),
    buildOrigin: async (ctx) => ({ conversationId: ctx.conversationId, relayName: 'home-a' }),
    mapRemoteError: (error, relay) => failure(502, error.code, error.message, { relay: relay.name }),
    logger: QUIET,
  });
  const app = express();
  app.use(express.json());
  app.post(REMOTE_RELAY_PIPELINE_PEER_PATH, async (req, res) => {
    if (String(req.headers.authorization || '') !== `Bearer ${KEY_B_TO_A}`) return res.status(401).json({ ok: false, error: 'unauthorized' });
    const result = await tool.peer({ req: asPeer(req, peerEntry), inbound: { inboundEnabled: () => true } });
    return res.status(result.status).json(result.body);
  });
  const { server, baseUrl } = await listen(app);
  home.entryOnPeer.url = baseUrl;

  const peer = await startPeer(home, { allowList });
  peerEntry.url = peer.baseUrl;

  const step = (runId) => engine.readRun(runId).steps.find((row) => row.segment === 'a');
  const trigger = async (inputs = {}) => {
    const { runId } = engine.trigger({ pipeline: 'one', source: MANUAL, inputs });
    await engine.idle();
    return runId;
  };
  const done = async () => {
    executors.close?.();
    await close(server);
    parts.close();
    db.close();
    await peer.done();
  };
  return { db, engine, events, peer, step, trigger, run: (runId) => engine.readRun(runId).run, done };
}

test('paired over HTTP: created on the peer with its pipeline_ref and group, the prompt sent, the poll sees the turn end, a wrong session\'s step_result refused, the own one accepted, archived there', async () => {
  const a = await startHome();
  const b = a.peer;
  try {
    const runId = await a.trigger();
    const started = await until(() => {
      const row = a.step(runId);
      return row?.state === 'running' && row.conversationId && b.sent.length === 1 ? row : null;
    }, 'the step to run on the peer');
    const far = started.conversationId;
    assert.equal(started.relay, 'relay-b', 'the step keeps the peer\'s relay id');
    assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE id = ?').get(far).n, 0, 'no row of it on the home');

    // Created on B by the real bootstrap: the step's ref, the group, A's verified origin.
    const row = b.db.prepare('SELECT pipeline_ref_json FROM conversations WHERE id = ?').get(far);
    assert.deepEqual(readPipelineSessionRef(row?.pipeline_ref_json), { pipelineId: a.run(runId).pipelineId, pipelineKey: 'one', runId, run: a.run(runId).seq, stepId: started.id, segment: 'a' });
    assert.equal(b.conversationGroups.groupOfConversation(far)?.id, b.group.id);
    const origin = b.repository.getConversationOrigin(far);
    assert.deepEqual({ relayId: origin.relayId, verified: origin.verified, entryId: origin.entryId }, { relayId: 'relay-a', verified: true, entryId: 'rr_a' });

    // The prompt reached B's intake for that session, with the home's name as the step_result hint.
    const [prompt] = b.sent;
    assert.equal(prompt.conversationId, far);
    assert.match(prompt.text, /work on a/);
    assert.match(prompt.text, new RegExp(`step_result", relay: "home-a", run: "${runId}", step: "${started.id}"`));
    assert.doesNotMatch(prompt.text, /relay: "this"/);

    // While B's turn runs the poll only touches the step.
    await until(() => b.requests.filter((r) => r.startsWith('GET /api/conversation/')).length >= 4, 'the poll to read the peer');
    assert.equal(a.events.filter((e) => e.kind === 'turn_end').length, 0, 'a running turn is no turn_end');

    // Another session on B names the home: A's engine refuses it, the step runs on.
    const wrong = await b.stepResult('conv-other', { relay: 'home-a', run: runId, step: started.id, status: 'ok', outputs: {} });
    assert.equal(wrong.status, 403, JSON.stringify(wrong.body));
    assert.equal(wrong.body.code, 'PIPELINE_STEP_NOT_YOURS');
    assert.equal(a.step(runId).state, 'running');

    // B's turn ends: the poll notes it as the step's own turn_end.
    b.finishTurn(far, prompt.messageId, 'the work is done');
    const end = await until(() => a.events.find((e) => e.kind === 'turn_end'), 'the turn_end');
    assert.equal(end.own, true);
    assert.deepEqual({ status: end.data.status, reply: end.data.replyText, relayId: end.data.relayId, queue: end.data.queueMessageId }, { status: 'done', reply: 'the work is done', relayId: 'relay-b', queue: prompt.messageId });

    // B's session reports with no relay named: it goes home, the step succeeds.
    const own = await b.stepResult(far, { run: runId, step: started.id, status: 'ok', outputs: {} });
    assert.equal(own.status, 200, JSON.stringify(own.body));
    assert.equal(own.body.state, 'succeeded');
    await until(() => a.run(runId).state === 'succeeded', 'the run to succeed');

    // Archived on B through the pairing.
    await until(() => b.db.prepare('SELECT archived FROM conversations WHERE id = ?').get(far)?.archived === 1, 'the archive on the peer');
    assert.ok(b.requests.includes(`POST /api/conversation/${far}/archive`));
  } finally {
    await a.done();
  }
});

test('paired over HTTP: a turn the person stops on the peer gets no step_result reminder; a turn that fails there gets one', async () => {
  const cases = [
    { name: 'stopped on the peer', record: buildRelayStopFailure(), status: 'stopped', reminded: false },
    { name: 'failed on the peer', record: { code: 'worker-crashed', message: 'The worker exited before the turn ended.' }, status: 'failed', reminded: true },
  ];
  for (const { name, record, status, reminded } of cases) {
    const a = await startHome({ realAgent: true });
    const b = a.peer;
    try {
      const runId = await a.trigger();
      const started = await until(() => {
        const row = a.step(runId);
        return row?.state === 'running' && row.conversationId && b.sent.length === 1 ? row : null;
      }, `${name}: the step to run on the peer`);
      const [prompt] = b.sent;
      assert.match(prompt.text, /step_result/, `${name}: the relay's own step prompt`);
      // B's turn ends with its relay's failure note, before any step_result.
      b.failTurn(started.conversationId, prompt.messageId, record);
      const end = await until(() => a.events.find((e) => e.kind === 'turn_end'), `${name}: the turn_end`);
      assert.equal(end.own, true, name);
      assert.equal(end.data.status, status, name);
      if (reminded) {
        await until(() => b.sent.length === 2, `${name}: the reminder on the peer`);
        assert.equal(b.sent[1].conversationId, started.conversationId, name);
        assert.match(b.sent[1].text, /step_result/, name);
      } else {
        // Well past a poll and a reminder's send: nothing more reached the peer.
        await new Promise((resolve) => { setTimeout(resolve, 300); });
        await a.engine.idle();
        assert.equal(b.sent.length, 1, `${name}: no reminder`);
      }
      assert.equal(a.step(runId).state, 'running', `${name}: the step waits for its result`);
    } finally {
      await a.done();
    }
  }
});

test('paired over HTTP: cancel, stop and cancel_step stop the step\'s turn on the peer; no turn of it runs there after', async () => {
  for (const action of ['cancel', 'stop', 'cancel_step']) {
    const a = await startHome({ realAgent: true });
    const b = a.peer;
    try {
      const runId = await a.trigger();
      const started = await until(() => {
        const row = a.step(runId);
        return row?.state === 'running' && row.conversationId && b.sent.length === 1 ? row : null;
      }, `${action}: the step to run on the peer`);
      const far = started.conversationId;
      const [prompt] = b.sent;
      assert.equal(b.db.prepare('SELECT status FROM queue WHERE id = ?').get(prompt.messageId).status, 'processing');
      a.engine.controlRun(runId, { action, actor: OWNER, ...(action === 'cancel_step' ? { step: started.id } : {}) });
      const stopped = await until(() => a.step(runId)?.turnStop, `${action}: the stop's outcome on the step`);
      await a.engine.idle();
      assert.equal(stopped.outcome, 'stopped', `${action}: ${JSON.stringify(stopped)}`);
      assert.equal(stopped.acknowledgement, 'stop-queued', action);
      assert.deepEqual(b.stops, [[far, prompt.messageId]], `${action}: the stop reached the peer for the step's own turn alone`);
      assert.ok(b.requests.includes(`POST /api/conversation/${far}/cancel-turn`), `${action}: through the pairing's key`);
      assert.equal(b.db.prepare(`SELECT COUNT(*) AS n FROM queue WHERE conversation_id = ? AND status IN ('pending', 'processing')`).get(far).n, 0, `${action}: no running turn left there`);
      assert.notEqual(a.step(runId).state, 'running', action);
    } finally {
      await a.done();
    }
  }
});

test('paired over HTTP: a cancel while the prompt\'s send has not answered yet stops the step\'s turn on the peer by the id it was sent under', async () => {
  const a = await startHome({ realAgent: true });
  const b = a.peer;
  let open;
  b.hold.send = new Promise((resolve) => { open = resolve; });
  try {
    const { runId } = a.engine.trigger({ pipeline: 'one', source: MANUAL, inputs: {} });
    const started = await until(() => {
      const row = a.step(runId);
      return row?.state === 'running' && row.conversationId && b.sent.length === 1 ? row : null;
    }, 'the prompt to reach the peer');
    const far = started.conversationId;
    const [prompt] = b.sent;
    assert.equal(b.db.prepare('SELECT status FROM queue WHERE id = ?').get(prompt.messageId).status, 'processing');
    a.engine.controlRun(runId, { action: 'cancel', actor: OWNER });
    open();
    const stopped = await until(() => a.step(runId)?.turnStop, 'the stop\'s outcome on the step');
    await a.engine.idle();
    assert.equal(stopped.outcome, 'stopped', JSON.stringify(stopped));
    assert.deepEqual(b.stops, [[far, prompt.messageId]], 'the stop reached the peer for the step\'s own turn');
    assert.equal(b.db.prepare(`SELECT COUNT(*) AS n FROM queue WHERE conversation_id = ? AND status IN ('pending', 'processing')`).get(far).n, 0, 'no running turn left there');
    assert.equal(a.run(runId).state, 'cancelled');
  } finally {
    open?.();
    await a.done();
  }
});

test('paired over HTTP: a pairing with permission "prompt" fails the step and nothing reaches the peer or is created there', async () => {
  const a = await startHome({ permission: 'prompt' });
  const b = a.peer;
  try {
    const before = await b.listOwn();
    const runId = await a.trigger();
    const failed = await until(() => (a.step(runId)?.state === 'failed' ? a.step(runId) : null), 'the step to fail');
    assert.equal(failed.error.code, 'executor_relay_permission');
    assert.match(failed.error.message, /permission "prompt".*needs "full"/);
    assert.deepEqual(b.requests, [], 'nothing was sent to the peer');
    assert.deepEqual(await b.listOwn(), before, 'the peer\'s session list is unchanged');
    assert.equal(b.sent.length, 0);
  } finally {
    await a.done();
  }
});

test('paired over HTTP: a cwd with placeholders is filled on the home; the peer takes one inside its allow list and refuses one outside it before anything is made; one that climbs never leaves the home', async (t) => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-exe-cwd-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const allowed = path.join(base, 'allowed');
  for (const dir of [path.join(allowed, 'one'), path.join(base, 'outside', 'one')]) fs.mkdirSync(dir, { recursive: true });
  const a = await startHome({ pipeline: PLACED, allowList: [allowed] });
  const b = a.peer;
  const bootstraps = () => b.requests.filter((r) => r === 'POST /api/conversation/bootstrap').length;
  try {
    const inside = await a.trigger({ dir: path.join(allowed, 'one') });
    const started = await until(() => (a.step(inside)?.state === 'running' && a.step(inside).conversationId ? a.step(inside) : null), 'the step to run on the peer');
    assert.deepEqual(b.roots, [{ conversationId: started.conversationId, rootPath: path.join(allowed, 'one') }], 'the peer set the filled cwd');
    const before = await b.listOwn();

    const outside = await a.trigger({ dir: path.join(base, 'outside', 'one') });
    const refused = await until(() => (a.step(outside)?.state === 'failed' ? a.step(outside) : null), 'the peer to refuse the cwd');
    assert.match(refused.error.message, /outside the configured workspace allow list/);
    assert.equal(bootstraps(), 2, 'the peer was asked once more');
    assert.deepEqual(await b.listOwn(), before, 'and made nothing');

    const climbing = await a.trigger({ dir: `${path.join(allowed, 'one')}${path.sep}..${path.sep}..${path.sep}outside${path.sep}one` });
    const kept = await until(() => (a.step(climbing)?.state === 'failed' ? a.step(climbing) : null), 'the home to refuse the cwd');
    assert.equal(kept.error.code, 'executor_cwd_refused');
    assert.equal(bootstraps(), 2, 'the peer was not asked');
    assert.equal(b.roots.length, 1);
  } finally {
    await a.done();
  }
});

// ─── A step session's project link across the pairing ───────────────────────

// The run's link as relay A's project mirror gives it (ids invented).
const LINK = { homeRelayId: 'relay-a', projectId: 'prj_alpha', sliceId: 'slc_build' };
const runningOnPeer = (a, runId) => until(() => {
  const row = a.step(runId);
  return row?.state === 'running' && row.conversationId && a.peer.sent.length >= 1 ? row : null;
}, 'the step to run on the peer');

test('paired over HTTP: the step\'s link is sent along, checked by the home alone, and the session there carries it', async () => {
  const a = await startHome({ stepLink: () => LINK, peerLevel: PROJECTS_WITH_STEP_LINKS });
  const b = a.peer;
  try {
    const runId = await a.trigger();
    const started = await runningOnPeer(a, runId);
    const [body] = b.bootstraps;
    assert.deepEqual(body[SETTLED_PROJECT_REF_FIELD], LINK);
    assert.deepEqual([body.pipeline_ref.projectId, body.pipeline_ref.sliceId, body.pipeline_ref.stepId], ['prj_alpha', 'slc_build', started.id]);
    // B stored it as sent: a project of relay A, which B never asked.
    const kept = b.linkOf(started.conversationId);
    assert.deepEqual([kept.homeRelayId, kept.projectId, kept.sliceId, kept.unverified], ['relay-a', 'prj_alpha', 'slc_build', undefined]);
    assert.equal(b.requests.some((request) => request.includes('/api/remote-projects/')), false);
    assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM conversations WHERE id = ?').get(started.conversationId).n, 0, 'no row of it on the home');
  } finally {
    await a.done();
  }
});

test('paired over HTTP: a step bootstrap whose link names another project, another slice or another relay\'s project is refused, and nothing is created', async () => {
  const a = await startHome({ stepLink: () => LINK, peerLevel: PROJECTS_WITH_STEP_LINKS });
  const b = a.peer;
  try {
    await runningOnPeer(a, await a.trigger());
    const [body] = b.bootstraps;
    const before = await b.listOwn();
    const forged = [
      ['another project', { [SETTLED_PROJECT_REF_FIELD]: { ...LINK, projectId: 'prj_other' } }, /another project than its run/],
      ['another slice', { [SETTLED_PROJECT_REF_FIELD]: { ...LINK, sliceId: 'slc_other' } }, /another slice than its run/],
      ['the project alone', { [SETTLED_PROJECT_REF_FIELD]: { ...LINK, sliceId: null } }, /another slice than its run/],
      ['a home that is not the caller', { [SETTLED_PROJECT_REF_FIELD]: { ...LINK, homeRelayId: 'relay-c' } }, /names another relay/],
      ['a step ref that names another project', { pipeline_ref: { ...body.pipeline_ref, projectId: 'prj_other' } }, /another project than its run/],
      ['a step ref that names no project', { pipeline_ref: { ...body.pipeline_ref, projectId: undefined, sliceId: undefined } }, /another project than its run/],
    ];
    for (const [what, changed, message] of forged) {
      const answer = await b.bootstrapAsHome({ ...body, ...changed });
      assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, STEP_LINK_REFUSED, what);
      assert.match(answer.body.error, message, what);
      assert.match(answer.body.error, /No conversation was created\./, what);
    }
    assert.deepEqual(await b.listOwn(), before, 'the peer made nothing');
    // The same body unchanged is taken: the refusals were the link's.
    const again = await b.bootstrapAsHome(body);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(b.linkOf(again.body.conversationId).sliceId, 'slc_build');
  } finally {
    await a.done();
  }
});

test('paired over HTTP: a home that shares no projects, or a peer too old, sends no link; the step runs there without one', async () => {
  const cases = [
    ['the home takes no calls from other relays', { peerLevel: PROJECTS_WITH_STEP_LINKS, inboundEnabled: () => false }],
    ['a peer too old for a step link', { peerLevel: PROJECTS_WITH_STEP_LINKS - 1 }],
  ];
  for (const [what, options] of cases) {
    const a = await startHome({ stepLink: () => LINK, ...options });
    const b = a.peer;
    try {
      const runId = await a.trigger();
      const started = await runningOnPeer(a, runId);
      const [body] = b.bootstraps;
      assert.equal(SETTLED_PROJECT_REF_FIELD in body, false, what);
      assert.deepEqual([body.pipeline_ref.projectId, body.pipeline_ref.sliceId], [undefined, undefined], what);
      assert.equal(b.linkOf(started.conversationId), null, what);
      const own = await b.stepResult(started.conversationId, { run: runId, step: started.id, status: 'ok', outputs: {} });
      assert.equal(own.status, 200, `${what}: ${JSON.stringify(own.body)}`);
      await until(() => a.run(runId).state === 'succeeded', `${what}: the run to succeed`);
    } finally {
      await a.done();
    }
  }
});

test('paired over HTTP: a peer whose pairing does not let it write to the home\'s projects makes the session without the link', async () => {
  for (const homeOnPeer of [{ permission: 'read' }, { identityHold: true }]) {
    const what = JSON.stringify(homeOnPeer);
    const a = await startHome({ stepLink: () => LINK, peerLevel: PROJECTS_WITH_STEP_LINKS, homeOnPeer });
    const b = a.peer;
    try {
      const runId = await a.trigger();
      const started = await runningOnPeer(a, runId);
      assert.deepEqual(b.bootstraps[0][SETTLED_PROJECT_REF_FIELD], LINK, `${what}: the home sent it`);
      assert.equal(b.linkOf(started.conversationId), null, `${what}: the peer did not take it`);
      assert.equal(a.step(runId).state, 'running', what);
    } finally {
      await a.done();
    }
  }
});

// A spawned executor on the peer: one session the home's pipeline made there, kept across runs.
const SPAWNED = PIPELINE.replace('executor: { relay: peer-b', 'executor: { kind: spawned, relay: peer-b');
// A permanent executor on the peer: a session of the peer's own, which no pipeline of the home made.
const PERMANENT = PIPELINE.replace('executor: { relay: peer-b, provider: github, model: gpt-5.4-mini, group: Builds }', 'executor: { kind: permanent, relay: peer-b, session: conv-lead }');

// Each run's step names the next slice: the first run slc_build, the second slc_test.
function sliceByRun() {
  const sliceOfRun = new Map();
  return (step, run) => {
    if (!sliceOfRun.has(run.id)) sliceOfRun.set(run.id, sliceOfRun.size ? 'slc_test' : 'slc_build');
    return { ...LINK, sliceId: sliceOfRun.get(run.id) };
  };
}

function usageOn(b, conversationId) {
  const tokens = createTokenUsageService({ db: b.db, now: () => Date.now(), timeZone: 'UTC', logger: QUIET });
  const report = (turnId, inputTokens) => {
    const parsed = normalizeTurnTokenUsageReport({ conversationId, turnId, runId: 'worker-run', models: [{ model: 'gpt-5.4-mini', inputTokens }] });
    assert.equal(parsed.ok, true, parsed.error);
    tokens.recordTurn({ conversationId, provider: 'github', billing: '', report: parsed.report });
  };
  const filed = () => b.db.prepare('SELECT turn_id, home_relay_id, project_id, slice_id, input_tokens FROM project_usage_turns ORDER BY input_tokens').all()
    .map((row) => [row.turn_id, row.home_relay_id, row.project_id, row.slice_id, row.input_tokens]);
  return { report, filed };
}

test('paired over HTTP: a spawned executor serves two slices one after the other; each slice gets exactly its own turns there, a late report of the first too', async () => {
  const a = await startHome({ pipeline: SPAWNED, stepLink: sliceByRun(), peerLevel: PROJECTS_WITH_STEP_LINKS });
  const b = a.peer;
  try {
    const first = await a.trigger();
    const one = await runningOnPeer(a, first);
    const far = one.conversationId;
    assert.equal(b.bootstraps.length, 1);
    const { report, filed } = usageOn(b, far);
    const prompt1 = b.sent[0].messageId;
    assert.deepEqual(b.sent[0].stepLink, { ref: LINK, step: { pipelineId: a.run(first).pipelineId, runId: first, stepId: one.id, projectId: 'prj_alpha', sliceId: 'slc_build' } });
    assert.equal(b.linkOf(far).sliceId, 'slc_build', 'the first step\'s slice');
    report(prompt1, 10);
    // step_result before the turn ended: its last report comes after the next step's prompt.
    const result = await b.stepResult(far, { run: first, step: one.id, status: 'ok', outputs: {} });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    await until(() => a.run(first).state === 'succeeded', 'the first run to succeed');
    const second = await a.trigger();
    await until(() => b.sent.length === 2, 'the second step\'s prompt');
    assert.equal(a.step(second).conversationId, far, 'the same session');
    assert.equal(b.bootstraps.length, 1, 'nothing new is created');
    const prompt2 = b.sent[1].messageId;
    assert.equal(b.linkOf(far).sliceId, 'slc_test', 'the link followed to the second step');
    report(prompt1, 20);
    report(prompt2, 30);
    assert.deepEqual(filed(), [[prompt1, 'relay-a', 'prj_alpha', 'slc_build', 20], [prompt2, 'relay-a', 'prj_alpha', 'slc_test', 30]]);
  } finally {
    await a.done();
  }
});

test('paired over HTTP: a permanent executor\'s session of the peer\'s own keeps its link; the home\'s steps never set one there', async () => {
  const a = await startHome({ pipeline: PERMANENT, stepLink: sliceByRun(), peerLevel: PROJECTS_WITH_STEP_LINKS });
  const b = a.peer;
  const own = { homeRelayId: 'relay-b', projectId: 'prj_peer', sliceId: 'slc_peer' };
  b.db.prepare('UPDATE conversations SET project_ref_json = ? WHERE id = ?').run(JSON.stringify(own), 'conv-lead');
  const queued = () => b.db.prepare('SELECT COUNT(*) AS n FROM queue WHERE conversation_id = ?').get('conv-lead').n;
  const before = queued();
  try {
    const first = await a.trigger();
    const one = await runningOnPeer(a, first);
    assert.equal(one.conversationId, 'conv-lead');
    assert.equal(b.bootstraps.length, 0, 'the peer\'s own session: nothing is created');
    assert.equal(b.sent[0].stepLink?.ref?.sliceId, 'slc_build', 'the home sent it');
    assert.equal(b.linkOf('conv-lead')?.sliceId, 'slc_peer', 'the peer did not take it: the session keeps its own link');
    assert.equal(b.linkOf('conv-lead')?.projectId, 'prj_peer');
    assert.equal(queued(), before + 1, 'the prompt went in');
  } finally {
    await a.done();
  }
});

test('paired over HTTP: a prompt whose step link names another project, slice or relay is refused, nothing is queued, and the session keeps its link', async () => {
  const a = await startHome({ stepLink: () => LINK, peerLevel: PROJECTS_WITH_STEP_LINKS });
  const b = a.peer;
  try {
    const started = await runningOnPeer(a, await a.trigger());
    const far = started.conversationId;
    const sent = b.sent[0].stepLink;
    const queued = () => b.db.prepare('SELECT COUNT(*) AS n FROM queue WHERE conversation_id = ?').get(far).n;
    const before = queued();
    const forged = [
      ['another project', { ref: { ...sent.ref, projectId: 'prj_other' }, step: sent.step }, /another project than its run/],
      ['another slice', { ref: { ...sent.ref, sliceId: 'slc_other' }, step: sent.step }, /another slice than its run/],
      ['a home that is not the caller', { ref: { ...sent.ref, homeRelayId: 'relay-c' }, step: sent.step }, /names another relay/],
      ['a project of the peer itself', { ref: { ...sent.ref, homeRelayId: 'relay-b' }, step: sent.step }, /names another relay/],
      ['no link', { step: sent.step }, /is not a link/],
    ];
    for (const [what, stepLink, message] of forged) {
      const answer = await b.sendAsHome({ conversationId: far, text: 'go', messageId: `msg-${what.replace(/\W+/g, '-')}`, stepLink });
      assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.code, STEP_LINK_REFUSED, what);
      assert.match(answer.body.error, message, what);
      assert.match(answer.body.error, /Nothing was sent\./, what);
    }
    assert.equal(queued(), before, 'nothing was queued');
    assert.equal(b.linkOf(far).sliceId, 'slc_build', 'the session keeps its link');
    // From the peer's owner (no paired relay), a step link is no link: the prompt goes in, the link stays.
    const own = await fetch(`${b.baseUrl}/api/message`, { method: 'POST', headers: { Authorization: `Bearer ${OWNER_B}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ conversationId: far, text: 'mine', messageId: 'msg-owner', stepLink: { ref: { ...sent.ref, sliceId: 'slc_other' }, step: { ...sent.step, sliceId: 'slc_other' } } }) });
    assert.equal(own.status, 200);
    assert.equal(b.linkOf(far).sliceId, 'slc_build');
  } finally {
    await a.done();
  }
});
