import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

import { makeRouteDeps, invokePost } from './messages-routes-test-harness.mjs';
import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { MODEL_BRIDGE_PROVIDER_TYPES } from '../../shared/model-bridge-providers.mjs';

// The Gemini API provider (`gemini`, on the model bridge) on the message
// routes: background work reporting back gets its own turn, and a chat is
// only ever created through the bootstrap route.
const NOW = '2024-01-01T00:00:00.000Z';

function makeSchemaDb() {
  const db = new Database(':memory:');
  applySchema(db);
  return { ...createSessionRepository(db), ...createMessageRepository(db) };
}

function deps(stmts) {
  return makeRouteDeps({
    stmts,
    uuidv4: () => crypto.randomUUID(),
    ts: () => new Date().toISOString(),
    io: { emit() {}, volatile: { emit() {} } },
  });
}

test('a Gemini API session gets its own turn when background work reports back', async () => {
  const stmts = makeSchemaDb();
  stmts.insertConv.run('conv-gem', 'Tidy the parser', NOW, NOW);
  stmts.insertRuntimeSession.run('rs-gem', 'conv-gem', 'isolated', 'rs-gem', 'gemini-helium', NOW, NOW, 'conv-gem', 'gemini', 'gemini-helium');
  const continuation = await invokePost('/api/continuation-turn', deps(stmts), { conversationId: 'conv-gem' });
  assert.equal(continuation.status, 200, JSON.stringify(continuation.body));
  assert.equal(stmts.getLatestProcessingQueueByConversation.get('conv-gem')?.id, continuation.body.messageId);
});

test('creating a chat of any bridge kind through /api/message is refused: the bootstrap route makes it', async () => {
  for (const providerType of MODEL_BRIDGE_PROVIDER_TYPES) {
    const { status, body } = await invokePost('/api/message', deps(makeSchemaDb()), {
      clientId: 'client-1',
      newConversation: true,
      text: 'hello there',
      providerType,
      relayMode: 'agent',
    });
    assert.equal(status, 409, `${providerType}: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'PROVIDER_REQUIRES_BOOTSTRAP', providerType);
    assert.match(body.error, /requires POST \/api\/conversation\/bootstrap/);
  }
});
