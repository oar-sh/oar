// POST /api/message to a Qwen Image chat (QWEN-6): every turn is an image
// turn with an operation of provider `qwen`; its options are checked with
// Qwen's rules (a preset's OpenAI-only fields are left out and the reply
// says so); Qwen's own daily cap refuses a send, never OpenAI's; a model
// Qwen does not serve is refused. Also an OpenAI send whose preset holds a
// size only Qwen takes. REAL schema, image repository, operation service
// and spend services; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createImageConversationRepository } from '../repositories/image-conversation-repository.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { createImageOperationService } from '../services/image-operation-service.mjs';
import { createTokenUsageService } from '../services/token-usage-service.mjs';
import { QWEN_IMAGE_COST_SOURCES } from '../../shared/qwen-image-spend.mjs';
import { OPENAI_IMAGE_COST_SOURCES } from '../../shared/openai-image-spend.mjs';

const CONV = 'conv-qwen';
const NOW = '2026-01-01T00:00:00.000Z';
const ORIGIN = {
  relayId: 'relay-id-b',
  relayName: 'relay-b',
  relayUrl: 'https://relay-b.example.test',
  conversationId: 'conv-source-1',
  conversationTitle: 'poster run',
  provider: 'claude',
  model: 'claude-sonnet-5',
  hops: 1,
};

function boot(t, { provider = 'qwen', model = 'qwen-image-3.5', settings = {} } = {}) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  applySchema(db);
  db.prepare(`
    INSERT INTO conversations (id, title, sdk_session_id, status, archived, created_at, updated_at)
    VALUES (?, 'Poster', ?, 'active', 0, ?, ?)
  `).run(CONV, CONV, NOW, NOW);
  db.prepare(`
    INSERT INTO runtime_sessions (id, conversation_id, sdk_session_id, strategy, runtime_key, model, provider_type, provider_model, status, created_at, last_used_at)
    VALUES (?, ?, ?, 'isolated', ?, ?, ?, ?, 'active', ?, ?)
  `).run(`rs-${CONV}`, CONV, CONV, `key-${CONV}`, model, provider, model, NOW, NOW);
  for (const [key, value] of Object.entries(settings)) {
    db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(key, value, NOW);
  }
  const tokenUsageService = createTokenUsageService({ db, logger: { warn() {}, log() {} } });
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db), ...createImageConversationRepository(db) };
  const deps = makeRouteDeps({
    db,
    stmts,
    io: { emit() {}, volatile: { emit() {} } },
    uuidv4: () => crypto.randomUUID(),
    ts: () => NOW,
    MAX_UPLOAD_ATTACHMENTS: 6,
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    tokenUsageService,
    imageOperationService: createImageOperationService({ db, repository: stmts, uuidv4: () => crypto.randomUUID() }),
    getOpenAIProviderSettings: () => ({ configured: true, enabled: true, model: 'gpt-image-2', models: ['gpt-image-2', 'gpt-5'] }),
    resolveRequestedModel: (value) => ({ ok: true, model: String(value || 'gpt-5.4-mini'), available: ['gpt-5.4-mini'] }),
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    normalizeAttachments: (raw) => (Array.isArray(raw) ? raw.map((entry) => ({ ...entry })) : []),
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: [] }),
    attachmentSummary: () => '',
    parseAttachments: (raw) => JSON.parse(raw || '[]'),
    hydrateAttachment: (value) => value,
    linkUploadReferences: () => {},
    resolveConversationWorkspaceState: () => ({ currentWorkspaceRootPath: '/' }),
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getOrCreateConversation: (id, title) => stmts.insertConv.run(id, title, NOW, NOW),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0 }),
    emitToClientsExceptSessionId: () => {},
    remoteRelayInbound: {
      repository: createRemoteRelayRepository(db),
      listRelays: () => [],
      selfNames: () => [],
      inboundEnabled: () => true,
      recordUnlock: () => {},
      describeRelay: () => null,
    },
  });
  const routes = captureRoutes(deps);
  const send = (extra = {}) => invokeRoute(routes, 'POST', '/api/message', {
    body: { clientId: 'client-1', conversationId: CONV, text: 'a lighthouse at dusk', relayMode: 'agent', ...extra },
  });
  const agentSend = (extra = {}) => send({ messageId: crypto.randomUUID(), origin: ORIGIN, ...extra });
  const operation = (messageId) => db.prepare('SELECT * FROM image_operations WHERE source_message_id = ?').get(messageId);
  const parameters = (sent) => JSON.parse(operation(sent.body.messageId).parameters_json);
  const counts = () => ({
    messages: db.prepare('SELECT COUNT(*) AS n FROM messages').get().n,
    queue: db.prepare('SELECT COUNT(*) AS n FROM queue').get().n,
    operations: db.prepare('SELECT COUNT(*) AS n FROM image_operations').get().n,
  });
  const book = (usd, { provider: booked = 'qwen', runId = 'image:seed:try1' } = {}) => tokenUsageService.recordTurn({
    conversationId: 'conv-other',
    provider: booked,
    billing: 'image',
    report: {
      turnId: `q-${runId}`,
      runId,
      nativeSessionId: null,
      responseMessageId: null,
      at: new Date().toISOString(),
      models: [{
        model: booked === 'qwen' ? 'qwen-image-3.5' : 'gpt-image-2',
        costUsd: usd,
        costSource: booked === 'qwen' ? QWEN_IMAGE_COST_SOURCES.estimate : OPENAI_IMAGE_COST_SOURCES.estimate,
      }],
    },
  });
  return { db, stmts, send, agentSend, operation, parameters, counts, book, tokenUsageService };
}

test('a send to a Qwen chat makes an operation of provider qwen with the Qwen options, no effort', async (t) => {
  const relay = boot(t);
  const sent = await relay.send({ contextTier: '1536x1024', reasoningEffort: 'none', image: { size: '1536x1024', count: 2, background: 'auto', prompt_extend_mode: 'direct' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.runtimeProviderType, 'qwen');
  const operation = relay.operation(sent.body.messageId);
  assert.equal(operation.provider, 'qwen');
  assert.equal(operation.selected_image_model, 'qwen-image-3.5');
  assert.equal(operation.kind, 'generate');
  assert.deepEqual(relay.parameters(sent), { background: 'auto', count: 2, prompt_extend_mode: 'direct', size: '1536x1024' });
  // A send with no options at all is an image turn too.
  const bare = await relay.send({ text: 'a kite' });
  assert.equal(bare.status, 200, JSON.stringify(bare.body));
  assert.equal(relay.operation(bare.body.messageId).provider, 'qwen');
  assert.deepEqual(relay.parameters(bare), { count: 1 });
});

test('a stale or invalid size in the context tier falls back to auto, as for OpenAI: the send goes out', async (t) => {
  const relay = boot(t);
  // Sizes Qwen cannot make (below its least area, above its largest), and no size at all.
  for (const contextTier of ['256x256', '4096x4096', 'not-a-size']) {
    const sent = await relay.send({ contextTier, text: `a kite, size ${contextTier}` });
    assert.equal(sent.status, 200, `${contextTier}: ${JSON.stringify(sent.body)}`);
    assert.equal(relay.operation(sent.body.messageId).provider, 'qwen');
    assert.equal(relay.parameters(sent).size ?? 'auto', 'auto', contextTier);
  }
});

test('a model Qwen does not serve, and OpenAI-only options from an agent, are refused; nothing stored', async (t) => {
  const relay = boot(t);
  const before = relay.counts();
  const wrongModel = await relay.send({ model: 'gpt-image-2' });
  assert.equal(wrongModel.status, 400);
  assert.equal(wrongModel.body.code, 'QWEN_IMAGE_MODEL_REQUIRED');
  assert.deepEqual(wrongModel.body.supportedModels, ['qwen-image-3.5']);
  const quality = await relay.agentSend({ image: { quality: 'high' } });
  assert.equal(quality.status, 400);
  assert.equal(quality.body.code, 'IMAGE_INPUT_REFUSED');
  assert.match(quality.body.error, /Qwen Image has no quality setting/);
  const format = await relay.agentSend({ image: { output_format: 'webp' } });
  assert.equal(format.status, 400);
  assert.match(format.body.error, /PNG only/);
  assert.deepEqual(relay.counts(), before);
});

test('a preset\'s fields Qwen does not take are left out, and the answer and the operation say which', async (t) => {
  const relay = boot(t);
  const sent = await relay.agentSend({ image: { preset: 'Wallpaper 4K' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const parameters = relay.parameters(sent);
  assert.deepEqual(parameters.notes, ['Preset "Wallpaper 4K" was applied without size 3840x2160, quality high: Qwen Image does not take them.']);
  assert.equal(parameters.size, undefined);
  assert.equal(parameters.quality, undefined);
  assert.equal(sent.body.imageNote, parameters.notes[0]);
  // A preset Qwen takes in full: no note.
  const square = await relay.agentSend({ image: { preset: 'Draft square' } });
  assert.equal(square.status, 200, JSON.stringify(square.body));
  assert.deepEqual(relay.parameters(square).size, '1024x1024');
  assert.match(relay.parameters(square).notes?.[0] || '', /without quality low/);
});

test('an own {edit: true} on a turn with no image to edit asks for no consistent edit', async (t) => {
  const relay = boot(t);
  const sent = await relay.agentSend({ image: { edit: true, inputImages: 3, background: 'transparent' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const parameters = relay.parameters(sent);
  // The turn is no edit: the D5 note (transparency over a consistent edit) does not apply.
  assert.equal(parameters.notes, undefined);
  assert.equal(parameters.edit, undefined);
  assert.equal(parameters.inputImages, undefined);
  assert.equal(relay.operation(sent.body.messageId).kind, 'generate');
});

test('Qwen\'s own cap refuses a Qwen send; OpenAI\'s cap does not, and Qwen\'s does not refuse OpenAI', async (t) => {
  const relay = boot(t, { settings: { qwen_image_daily_cap_usd: '0.5', openai_image_daily_cap_usd: '0.5' } });
  relay.book(0.75, { provider: 'openai', runId: 'image:openai_seed:try1' });
  assert.equal((await relay.send({ text: 'a kite' })).status, 200);
  relay.book(0.5);
  const before = relay.counts();
  for (const sent of [await relay.send({ text: 'a kite' }), await relay.agentSend({ text: 'a kite' })]) {
    assert.equal(sent.status, 409, JSON.stringify(sent.body));
    assert.equal(sent.body.code, 'QWEN_IMAGE_DAILY_CAP_REACHED');
    assert.match(sent.body.error, /Qwen/);
    assert.match(sent.body.error, /Settings → Providers → Qwen Image/);
  }
  assert.deepEqual(relay.counts(), before);
  // The owner's "allow for today" lifts it.
  relay.db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
    .run('qwen_image_cap_override_day', JSON.stringify(relay.tokenUsageService.localDay()), NOW);
  assert.equal((await relay.send({ text: 'a kite' })).status, 200);
  // An OpenAI image chat at Qwen's cap still sends (below its own cap).
  const openai = boot(t, { provider: 'openai', model: 'gpt-image-2', settings: { qwen_image_daily_cap_usd: '0.5' } });
  openai.book(5);
  assert.equal((await openai.send({ text: 'a kite' })).status, 200);
});

test('asking for Qwen from another chat, or a new chat here, points to a new Qwen chat', async (t) => {
  const relay = boot(t, { provider: 'openai', model: 'gpt-image-2' });
  const moved = await relay.send({ providerType: 'qwen', model: 'qwen-image-3.5' });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.code, 'QWEN_REQUIRES_NEW_CONVERSATION');
  const fresh = await relay.send({ conversationId: undefined, newConversation: true, providerType: 'qwen-image', model: 'qwen-image-3.5' });
  assert.equal(fresh.status, 409);
  assert.equal(fresh.body.code, 'PROVIDER_REQUIRES_BOOTSTRAP');
});

test('an OpenAI send whose preset holds a size only Qwen takes leaves the size out and says so', async (t) => {
  const relay = boot(t, {
    provider: 'openai',
    model: 'gpt-image-2',
    settings: { openai_image_presets: JSON.stringify([{ name: 'Q square', size: '1000x1000', count: 2 }]) },
  });
  const sent = await relay.agentSend({ image: { preset: 'Q square' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const parameters = relay.parameters(sent);
  assert.equal(parameters.size, undefined);
  assert.equal(parameters.count, 2);
  assert.match(parameters.notes[0], /^Preset "Q square" was applied without size 1000x1000: gpt-image-2 does not take it \(size 1000x1000: both edges must be multiples of 16\)\.$/);
  assert.equal(sent.body.imageNote, parameters.notes[0]);
  // A size of the turn's own wins: no note.
  const own = await relay.agentSend({ image: { preset: 'Q square', size: '1024x1024' } });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  assert.equal(relay.parameters(own).size, '1024x1024');
  assert.equal(relay.parameters(own).notes, undefined);
});
