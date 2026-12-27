import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, invokePost } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';

const NOW = '2024-01-01T00:00:00.000Z';

function makeSchemaDb() {
  const db = new Database(':memory:');
  applySchema(db);
  return { ...createSessionRepository(db), ...createMessageRepository(db) };
}

function seedConversation(stmts, conversationId, providerType, providerModel) {
  stmts.insertConv.run(conversationId, 'Fix the slug helper', NOW, NOW);
  stmts.insertRuntimeSession.run(`rs-${conversationId}`, conversationId, 'isolated', `rs-${conversationId}`, providerModel, NOW, NOW, conversationId, providerType, providerModel);
}

function reportDeps(stmts) {
  return makeRouteDeps({
    stmts,
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    io: { emit() {}, volatile: { emit() {} } },
  });
}

test('an OpenAI (model bridge) session gets its own turn when background work reports back; an unknown provider does not', async () => {
  const stmts = makeSchemaDb();
  seedConversation(stmts, 'conv-bridge', 'openai-api', 'gpt-6.2-sol');
  seedConversation(stmts, 'conv-other', 'not-a-provider', 'some-model');
  const deps = reportDeps(stmts);

  const continuation = await invokePost('/api/continuation-turn', deps, { conversationId: 'conv-bridge' });
  assert.equal(continuation.status, 200, JSON.stringify(continuation.body));
  assert.equal(typeof continuation.body.messageId, 'string');
  const row = stmts.getLatestProcessingQueueByConversation.get('conv-bridge');
  assert.equal(row?.id, continuation.body.messageId, 'the continuation row, born processing');

  const refused = await invokePost('/api/continuation-turn', deps, { conversationId: 'conv-other' });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /not supported for not-a-provider/);
});
