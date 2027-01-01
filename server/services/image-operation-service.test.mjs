import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  createImageConversationRepository,
  migrateImageConversationSchema,
} from '../repositories/image-conversation-repository.mjs';
import { createImageOperationService } from './image-operation-service.mjs';

function createRig() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE conversations (id TEXT PRIMARY KEY);
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      attachments TEXT,
      text TEXT NOT NULL DEFAULT '',
      model TEXT,
      mode TEXT,
      timestamp TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE TABLE queue (id TEXT PRIMARY KEY);
    CREATE TABLE uploaded_files (
      sha256 TEXT PRIMARY KEY,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL
    );
  `);
  migrateImageConversationSchema(db);
  const repository = createImageConversationRepository(db);
  db.prepare(`INSERT INTO conversations (id) VALUES ('conversation-a')`).run();
  let sequence = 0;
  const service = createImageOperationService({ db, repository, uuidv4: () => `uuid-${++sequence}` });
  const enqueue = (messageId, extra = {}) => {
    db.prepare(`INSERT INTO messages (id, conversation_id, text, timestamp) VALUES (?, 'conversation-a', 'draw a lighthouse', '2026-01-01T00:00:00.000Z')`).run(messageId);
    db.prepare(`INSERT INTO queue (id) VALUES (?)`).run(messageId);
    return service.createEnqueuedOperation({
      conversationId: 'conversation-a',
      sourceMessageId: messageId,
      queueMessageId: messageId,
      prompt: 'draw a lighthouse',
      selectedImageModel: 'example-image-model',
      createdAt: '2026-01-01T00:00:00.000Z',
      ...extra,
    });
  };
  return { db, repository, enqueue };
}

test('createEnqueuedOperation stores the provider it is given', (t) => {
  const { db, repository, enqueue } = createRig();
  t.after(() => db.close());
  const operation = enqueue('source-a', { provider: 'example' });
  assert.equal(repository.getOperation.get(operation.id).provider, 'example');
});

test('createEnqueuedOperation stores openai when no provider is given', (t) => {
  const { db, repository, enqueue } = createRig();
  t.after(() => db.close());
  const plain = enqueue('source-a');
  const blank = enqueue('source-b', { provider: '' });
  assert.equal(repository.getOperation.get(plain.id).provider, 'openai');
  assert.equal(repository.getOperation.get(blank.id).provider, 'openai');
});
