import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { applySchema } from '../db-schema.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import { createRelayAuth, createAuthFailureLockout } from './relay-auth.mjs';
import { createOwnerSecretStore } from './owner-secret-store.mjs';
import { createBrowserSessionService, createSignInCodes } from './browser-session-service.mjs';
import { migrateBrowserSessions } from '../migrations/0041-browser-sessions.mjs';
import { createLocalRequestCheck } from './request-boundary.mjs';
import { createRemoteRelayLoopbackClient } from './remote-relay-loopback.mjs';
import { createRemoteRelayDispatcher } from './remote-relay-dispatcher.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createImageConversationRepository } from '../repositories/image-conversation-repository.mjs';
import { createImageOperationService } from './image-operation-service.mjs';
import { makeRouteDeps, captureRoutes } from '../routes/messages-routes-test-harness.mjs';

// An image step's turn through the real path, for a run an agent starts and
// for one the person starts: the real parts and executors, the real
// dispatcher's send, the real loopback, the real relay auth and the real
// POST /api/message, which queues the image operation. The image provider is
// a stub there (the operation service's enqueue, recorded): nothing runs the
// operation, no network. The agent's run_pipeline goes over HTTP with its own
// agent token. The catalogue, bootstrap and session read are thin stand-ins
// behind the same auth, so the route policy is the real one on every call.

const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const AGENT_CONV = 'conv-agent';
const IMAGE_PIPE = (key, { limits = '' } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'executor: { provider: openai, model: gpt-image-2 }',
  ...(limits ? [`limits: ${limits}`] : []),
  'segments:',
  '  draw:',
  '    type: image',
  '    outputs: [{ name: pic, type: image }]',
  '---',
  '',
  '## draw',
  '',
  'Draw a lighthouse.',
  '',
);

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

async function relayWorld(t, { grant = true, imageSpend = { sendRefusal: () => null } } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-image-run-')));
  const dirs = { cwd: path.join(root, 'work'), data: path.join(root, 'data'), uploads: path.join(root, 'data', 'uploads'), state: path.join(root, 'state') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ authToken: crypto.randomUUID(), port: 3333 }));
  const store = createOwnerSecretStore({ dataDir: path.join(root, 'secrets'), logger: QUIET });
  store.bootstrap({ config: JSON.parse(fs.readFileSync(configPath, 'utf8')), configPath });
  const now = () => new Date().toISOString();

  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createImageConversationRepository(db) };
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(AGENT_CONV, 'The agent', now(), now());

  const sessionsDb = new Database(':memory:');
  migrateBrowserSessions(sessionsDb);
  const app = express();
  app.use(express.json());
  const relayAuth = createRelayAuth({
    app,
    verifyOwnerToken: (value) => store.verifyOwnerToken(value),
    verifyAgentToken: (value) => store.verifyAgentToken(value),
    browserSessions: createBrowserSessionService({ db: sessionsDb, logger: QUIET }),
    signInCodes: createSignInCodes(),
    cookieName: 'copilot_auth',
    parseCookies,
    appendSetCookie() {},
    localRequestCheck: createLocalRequestCheck(),
    lockout: createAuthFailureLockout(),
    logger: QUIET,
  });
  const { auth } = relayAuth;
  const world = { db, dirs, provider: [], refused: [] };

  // The image provider stub: the operation the message route queues, recorded; nothing runs it.
  const operations = createImageOperationService({ db, repository: stmts, uuidv4: () => crypto.randomUUID() });
  const imageOperationService = {
    ...operations,
    createEnqueuedOperation: (operation) => {
      world.provider.push(operation);
      return operations.createEnqueuedOperation(operation);
    },
  };

  // Thin stand-ins behind the real auth: what create_session reads, the bootstrap, the session read.
  const catalog = {
    '/api/status': { version: '0.9.45', defaultRelayMode: 'agent', supportedRelayModes: ['plan', 'ask', 'agent', 'autopilot'], sessionWorker: { workers: [] } },
    '/api/models': { models: ['gpt-image-2'], providersByModel: { 'gpt-image-2': ['openai-byok'] } },
    '/api/settings/openai': { configured: true, enabled: true, model: 'gpt-image-2', models: ['gpt-image-2'] },
    '/api/image-usage': { spentUsd: 0, reservedUsd: 0, capUsd: 5, reached: false, allowedToday: true },
  };
  for (const [route, body] of Object.entries(catalog)) app.get(route, auth, (_req, res) => res.json(body));
  app.post('/api/conversation/bootstrap', auth, (req, res) => {
    const id = `conv-img-${crypto.randomUUID().slice(0, 8)}`;
    const at = now();
    // As the bootstrap stores it: the session's mode is what a send without one runs in.
    db.prepare('INSERT INTO conversations (id, title, sdk_session_id, origin_json, runtime_workspace_root_path, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, req.body.title || id, id, JSON.stringify(req.body.origin || null), dirs.cwd, req.body.relayMode || 'agent', at, at);
    db.prepare(`INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
      VALUES (?, ?, ?, 'isolated', ?, 'gpt-image-2', 'openai', 'gpt-image-2', 'active', ?, ?)`).run(`rs-${id}`, id, id, `key-${id}`, at, at);
    res.json({ conversationId: id, selectedProviderType: 'openai', selectedModel: 'gpt-image-2', preferredRelayMode: 'agent' });
  });
  app.get('/api/conversation/:id', auth, (req, res) => {
    const row = db.prepare('SELECT id, status FROM conversations WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Conversation not found' });
    res.json({ id: row.id, status: row.status, preferredModel: 'gpt-image-2', runtimeSession: { providerType: 'openai', providerModel: 'gpt-image-2' }, messages: [] });
  });
  // The real POST /api/message handler, behind the real auth.
  const messageRoutes = captureRoutes(makeRouteDeps({
    db,
    stmts,
    io: { emit() {}, volatile: { emit() {} } },
    uuidv4: () => crypto.randomUUID(),
    ts: now,
    MAX_UPLOAD_ATTACHMENTS: 6,
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    imageOperationService,
    imageSpend: imageSpend || { sendRefusal: () => null },
    getOpenAIProviderSettings: () => ({ configured: true, enabled: true, model: 'gpt-image-2', models: ['gpt-image-2'] }),
    resolveRequestedModel: (value) => ({ ok: true, model: String(value || 'gpt-image-2'), available: ['gpt-image-2'] }),
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    normalizeAttachments: (raw) => (Array.isArray(raw) ? raw.map((entry) => ({ ...entry })) : []),
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: [] }),
    attachmentSummary: () => '',
    parseAttachments: (raw) => JSON.parse(raw || '[]'),
    hydrateAttachment: (value) => value,
    linkUploadReferences: () => {},
    persistUploadBuffer: () => { throw new Error('no upload in this test'); },
    uploadsDir: dirs.uploads,
    uploadReadDirs: [dirs.uploads],
    imageInputDenyPaths: { dirs: [dirs.data], files: [] },
    resolveSessionStateRoot: () => dirs.state,
    resolveConversationWorkspaceState: () => ({ currentWorkspaceRootPath: dirs.cwd }),
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    updateConversationConfiguredWorkspaceRoot: () => ({ ok: true, state: null }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getOrCreateConversation: (id, title) => stmts.insertConv.run(id, title, now(), now()),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0 }),
    emitToClientsExceptSessionId: () => {},
    remoteRelayInbound: { repository: createRemoteRelayRepository(db), listRelays: () => [], selfNames: () => [], inboundEnabled: () => true, recordUnlock: () => {}, describeRelay: () => null },
  }));
  const sendMessage = messageRoutes.get('POST /api/message');
  app.post('/api/message', auth, (req, res, next) => {
    // What the route answered when it refused: kept for the assertions.
    const json = res.json.bind(res);
    res.json = (body) => { if (res.statusCode >= 400) world.refused.push({ status: res.statusCode, body }); return json(body); };
    Promise.resolve(sendMessage(req, res)).catch(next);
  });

  const loopback = createRemoteRelayLoopbackClient({ handle: app, getOwnRelayId: () => 'relay-a', getCallerToken: () => '' });
  let parts = null;
  const dispatcher = createRemoteRelayDispatcher({
    registry: {
      list: () => [],
      get: () => null,
      resolve: () => ({ error: 'unknown', names: [] }),
      selfIdentity: () => ({ relayId: 'relay-a', name: 'relay-a', version: '0.9.45', remoteRelays: { protocol: 1, inbound: true, imageInputs: true } }),
      selfName: () => 'relay-a',
      instanceId: () => 'relay-a',
    },
    client: { request: async () => { throw new Error('no paired relay in this test'); } },
    localClient: loopback,
    getAgentSessionsSettings: () => ({ enabled: true }),
    repository: createRemoteRelayRepository(db),
    db,
    getCallerContext: async (conversationId) => ({ conversationId, title: 'The agent', provider: 'claude', mode: 'agent', hops: 0, origins: [] }),
    requestApproval: async () => true,
    // The parts are made below (they need the dispatcher's pipelineCalls); the tool reads them at each call.
    pipelines: new Proxy({}, { get: (_target, prop) => parts?.[prop] }),
    logger: QUIET,
    emitStatusEvent() {},
  });
  // relay_tool, as the worker calls it: the session's own agent token over HTTP (the real auth decides who it is).
  app.post('/api/remote-relays/tool', auth, async (req, res) => {
    const answer = await dispatcher.dispatch({ conversationId: req.body.conversationId, action: req.body.action, args: req.body.args || {}, req });
    res.status(answer.status).json(answer.body);
  });

  const asks = createRelayAskService({ db, onSystemAnswer: (ask) => parts.cardAnswered(ask), onSystemClosed: (ask) => parts.cardClosed(ask), logger: QUIET });
  parts = createPipelineParts({
    db,
    selfRelayId: () => 'relay-a',
    relayAsks: () => asks,
    emit: () => {},
    mirrorRoot: () => null,
    dataDir: dirs.data,
    workspaceRoot: () => dirs.cwd,
    stmts,
    pipelineCalls: () => dispatcher.pipelineCalls,
    imageSpend,
    // The run grant's card: the person's answer.
    requestApproval: async () => (grant ? { approved: true, scope: 'once' } : { approved: false, error: 'The user did not allow it.' }),
    logger: QUIET,
  });

  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  const agentToken = store.mintAgentToken({ kind: 's', subject: AGENT_CONV });
  world.parts = parts;
  world.engine = parts.engine();
  world.asks = asks;
  world.add = (text) => parts.service().create({ kind: 'person' }, { text, state: 'active' });
  world.relayTool = async (action, args, token = agentToken) => {
    const answer = await fetch(`http://127.0.0.1:${port}/api/remote-relays/tool`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ conversationId: AGENT_CONV, action, args: { relay: 'this', ...args } }),
    });
    return { status: answer.status, body: await answer.json() };
  };
  world.step = (runId) => [...world.engine.readRun(runId).steps].reverse().find((row) => row.segment === 'draw');
  world.settle = async (until = () => true) => {
    for (let round = 0; round < 400; round += 1) {
      await world.engine.idle();
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (round >= 4 && until()) break;
    }
    await world.engine.idle();
  };
  world.card = (runId) => db.prepare(`SELECT id, status, options_json AS options FROM relay_asks
    WHERE json_extract(creator_json, '$.runId') = ? ORDER BY rowid DESC LIMIT 1`).get(runId);
  t.after(async () => {
    parts.close();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    sessionsDb.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return world;
}

/** The image step reached the provider stub: one queued operation for its session, with its prompt. */
function assertReachedProvider(world, runId) {
  const draw = world.step(runId);
  assert.deepEqual(world.refused, [], 'POST /api/message refused nothing');
  assert.equal(draw.state, 'running', JSON.stringify(draw.error));
  assert.equal(world.provider.length, 1, 'the image provider stub got one operation');
  const [operation] = world.provider;
  assert.equal(operation.conversationId, draw.conversationId, 'for the step\'s own session');
  assert.equal(operation.selectedImageModel, 'gpt-image-2');
  assert.match(operation.prompt, /Draw a lighthouse\./);
  const queued = world.db.prepare('SELECT conversation_id, image_operation_id FROM queue WHERE id = ?').get(operation.queueMessageId);
  assert.equal(queued?.conversation_id, draw.conversationId, 'the turn is queued in the step\'s session');
}

test('an agent starts an image pipeline with its own token: the image step reaches the image provider through send, the loopback, the auth and POST /api/message, no 403', async (t) => {
  const world = await relayWorld(t);
  world.add(IMAGE_PIPE('lighthouse'));
  const started = await world.relayTool('run_pipeline', { pipeline: 'lighthouse' });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.skipped, undefined, JSON.stringify(started.body));
  const runId = started.body.run.id;
  await world.settle(() => world.provider.length >= 1 || world.step(runId)?.state === 'failed');
  assertReachedProvider(world, runId);
  const trigger = JSON.parse(world.db.prepare('SELECT trigger_json FROM pipeline_runs WHERE id = ?').get(runId).trigger_json);
  assert.deepEqual([trigger.kind, trigger.actor?.kind, trigger.actor?.conversationId], ['agent', 'agent', AGENT_CONV], 'the agent\'s run');
});

test('a run the person starts reaches the image provider the same way (E1)', async (t) => {
  const world = await relayWorld(t);
  world.add(IMAGE_PIPE('lighthouse'));
  const { runId, state } = world.engine.trigger({ pipeline: 'lighthouse', source: { kind: 'manual', actor: { kind: 'person' } } });
  assert.notEqual(state, 'skipped');
  await world.settle(() => world.provider.length >= 1 || world.step(runId)?.state === 'failed');
  assertReachedProvider(world, runId);
});

test('an agent without the run grant cannot start the pipeline: no run, nothing reaches the provider (E2)', async (t) => {
  const world = await relayWorld(t, { grant: false });
  world.add(IMAGE_PIPE('lighthouse'));
  const refused = await world.relayTool('run_pipeline', { pipeline: 'lighthouse' });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(world.db.prepare('SELECT COUNT(*) AS n FROM pipeline_runs').get().n, 0, 'no run row');
  assert.equal(world.provider.length, 0);
});

test('an agent-started run still stops at the image limit with its card, and at the relay\'s daily cap, before anything reaches the provider (E3)', async (t) => {
  const world = await relayWorld(t);
  world.add(IMAGE_PIPE('capped', { limits: '{ images_per_run: 0 }' }));
  const held = await world.relayTool('run_pipeline', { pipeline: 'capped' });
  assert.equal(held.status, 200, JSON.stringify(held.body));
  const runId = held.body.run.id;
  await world.settle(() => world.step(runId)?.state === 'held' || world.step(runId)?.state === 'failed');
  assert.equal(world.step(runId).state, 'held', JSON.stringify(world.step(runId).error));
  assert.equal(world.card(runId)?.status, 'pending', 'the limit card is up');
  assert.equal(world.provider.length, 0, 'nothing is sent past the limit');
  // The person's Allow on the card lets it through to the provider.
  world.asks.answer(world.card(runId).id, { choice: JSON.parse(world.card(runId).options)[0], via: 'relay-a' });
  await world.settle(() => world.provider.length >= 1 || world.step(runId)?.state === 'failed');
  assertReachedProvider(world, runId);

  const refusal = { code: 'OPENAI_IMAGE_DAILY_CAP_REACHED', error: 'The daily image cap of this relay is reached.' };
  const capped = await relayWorld(t, { imageSpend: { sendRefusal: () => refusal } });
  capped.add(IMAGE_PIPE('overcap'));
  const over = await capped.relayTool('run_pipeline', { pipeline: 'overcap' });
  const overRun = over.body.run.id;
  await capped.settle(() => capped.step(overRun)?.state === 'failed');
  assert.deepEqual([capped.step(overRun).error.code, capped.step(overRun).error.message], [refusal.code, refusal.error]);
  assert.equal(capped.provider.length, 0);
});
