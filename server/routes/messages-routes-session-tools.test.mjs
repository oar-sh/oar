import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, captureRoutes, invokeRoute } from './messages-routes-test-harness.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { applySchema } from '../db-schema.mjs';
import { newSessionTools, writeToolsDefaults } from '../services/session-tools-service.mjs';

// A chat a first message creates (POST /api/message without a conversation)
// gets its tool map from the defaults, as a bootstrap does; against the REAL
// schema. Titles are fictional.

const NOW = '2026-12-01T09:00:00.000Z';
const TOOLS_ALL_ON = Object.freeze({
  relay_tool: true, preview: true,
  'builtin.shell': true, 'builtin.edit': true, 'builtin.read': true, 'builtin.web': true, 'builtin.subagents': true, 'builtin.skills': true,
});

function boot() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const deps = makeRouteDeps({
    db,
    stmts,
    io: { emit() {}, volatile: { emit() {} } },
    uuidv4: () => crypto.randomUUID(),
    ts: () => NOW,
    ensureSessionId: () => 'client-1',
    DEFAULT_RELAY_MODE: 'agent',
    configuredConversationSessionMode: 'isolated',
    collectReferenceAttachmentsFromText: () => ({ attachments: [], skipped: 0 }),
    attachmentSummary: () => '',
    parseAttachments: () => [],
    hydrateAttachment: (value) => value,
    linkUploadReferences: () => {},
    maybeApplyWorkspaceRootFromMessage: () => ({ attempted: false, changed: false }),
    ensureRuntimeSessionBinding: (conversationId) => stmts.getRuntimeSessionByConversation.get(conversationId) || null,
    getOrCreateConversation: (id, firstLine) => {
      stmts.insertConv.run(id, String(firstLine || 'Untitled').slice(0, 80), NOW, NOW);
      return stmts.getConv.get(id);
    },
    getOpenAIProviderSettings: () => ({ configured: true, enabled: true, model: 'gpt-image-2', models: ['gpt-image-2', 'gpt-5'] }),
    resolveRequestedModel: (model) => ({ ok: true, model: String(model || 'gpt-5.4-mini'), available: ['gpt-5.4-mini'] }),
    resolveRequestedReasoningEffort: (_model, effort) => ({ ok: true, effort: effort || null, supported: ['none'] }),
    workspaceRootPayload: () => ({}),
    queueCounts: () => ({ pendingCount: 0, processingCount: 0 }),
    emitToClientsExceptSessionId: () => {},
    sanitizeActivityText: (value) => String(value || '').trim(),
    relayActivityForResponse: () => [],
    addMsIso: (ms) => new Date(Date.now() + Math.max(0, Number(ms) || 0)).toISOString(),
    computeRetryDelayMs: () => 0,
    runtimeState: {},
  });
  const routes = captureRoutes(deps);
  const firstSend = (extra = {}) => invokeRoute(routes, 'POST', '/api/message', {
    body: { clientId: 'client-1', newConversation: true, text: 'plan the garden shed', relayMode: 'agent', model: 'gpt-5.4-mini', ...extra },
  });
  const storedTools = (id) => db.prepare('SELECT tools_json FROM conversations WHERE id = ?').get(id)?.tools_json;
  const conversationCount = () => db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n;
  return { db, firstSend, storedTools, conversationCount };
}

test('a chat a first message creates is stored with the full map the defaults give', async () => {
  const fx = boot();
  writeToolsDefaults(fx.db, { global: { preview: false, 'builtin.web': false }, providers: { github: { 'builtin.web': true } } });
  const sent = await fx.firstSend();
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(JSON.parse(fx.storedTools(sent.body.conversationId)), { ...TOOLS_ALL_ON, preview: false }, 'provider over global over on, every key');
});

test('an OpenAI chat (a provider without session tools) a first message creates gets the map too', async () => {
  const fx = boot();
  writeToolsDefaults(fx.db, { global: { relay_tool: false } });
  const sent = await fx.firstSend({ providerType: 'openai', model: 'gpt-5', text: 'name three kites' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(JSON.parse(fx.storedTools(sent.body.conversationId)), { ...TOOLS_ALL_ON, relay_tool: false });
});

test('without the column a first message whose defaults turn a tool off creates nothing; an OpenAI chat is never refused', async () => {
  const fx = boot();
  writeToolsDefaults(fx.db, { global: { relay_tool: false } });
  fx.db.exec('ALTER TABLE conversations DROP COLUMN tools_json');
  const refused = await fx.firstSend();
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.code, 'TOOLS_UNAVAILABLE');
  assert.equal(fx.conversationCount(), 0, 'nothing created');
  const openai = await fx.firstSend({ providerType: 'openai', model: 'gpt-5', text: 'name three kites' });
  assert.equal(openai.status, 200, JSON.stringify(openai.body));
  assert.equal(fx.conversationCount(), 1);
});

test('without the column a new session of a provider without session tools is never refused', () => {
  const db = new Database(':memory:');
  applySchema(db);
  writeToolsDefaults(db, { global: { relay_tool: false } });
  db.exec('ALTER TABLE conversations DROP COLUMN tools_json');
  for (const providerType of ['claude-cloud', 'openai']) {
    assert.deepEqual(newSessionTools(db, { providerType }), { tools: null }, providerType);
  }
  for (const providerType of ['github', 'claude', 'cursor']) {
    assert.equal(newSessionTools(db, { providerType }).refusal?.status, 503, providerType);
  }
});
