import test from 'node:test';
import assert from 'node:assert/strict';

import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createQuestionRepository } from '../repositories/question-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createTurnRecoveryWiring } from './turn-recovery-wiring.mjs';

const AT = '2026-11-16T12:00:00.000Z';

// The wiring over a real database. io and the relay event service throw if
// they are read while it is made; afterwards they are read at each call.
function harness() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createMessageRepository(db), ...createQuestionRepository(db), ...createSessionRepository(db) };
  const emitted = [];
  const errors = [];
  let made = false;
  const deps = {
    db,
    stmts,
    MAX_REQUEUE_RETRIES: 3,
    runtimeLogPrefix: () => '',
    formatQuestionRow: (row) => ({ id: row.id, status: row.status }),
    noteRestartTurnOutcome: () => {},
  };
  Object.defineProperty(deps, 'io', {
    get() {
      if (!made) throw new Error('io read while the wiring was made');
      return { emit: (event, payload) => emitted.push({ event, payload }) };
    },
  });
  Object.defineProperty(deps, 'relayEventService', {
    get() {
      if (!made) throw new Error('the relay event service read while the wiring was made');
      return { noteError: (payload) => errors.push(payload) };
    },
  });
  const wiring = createTurnRecoveryWiring(deps);
  made = true;
  db.prepare(`INSERT INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'Chat', ?, ?)`).run(AT, AT);
  db.prepare(`
    INSERT INTO queue (id, conversation_id, status, text, timestamp, processing_at, owner_sdk_session_id, retry_count)
    VALUES ('q-1', 'conv-1', 'processing', 'prompt', ?, ?, 'session-1', 0)
  `).run(AT, AT);
  return { db, wiring, emitted, errors };
}

test('hands back the failure, the announcement, the consumed failure and one stale-turn sweep', () => {
  const { wiring } = harness();
  assert.deepEqual(Object.keys(wiring).sort(), [
    'announceCancelledQuestions',
    'failConsumedRowTerminally',
    'failRecoveredRowTerminally',
    'recoverProcessingOlderThan',
    'staleTurnRecovery',
  ]);
  assert.equal(typeof wiring.staleTurnRecovery.recoverProcessingOlderThan, 'function');
});

test('a terminal failure emits through the io and notes the error with the event service of the moment', () => {
  const { db, wiring, emitted, errors } = harness();
  const row = db.prepare(`SELECT * FROM queue WHERE id = 'q-1'`).get();
  const warn = console.warn;
  console.warn = () => {};
  try {
    wiring.failRecoveredRowTerminally(row, 'stale-recovery');
  } finally {
    console.warn = warn;
  }
  assert.equal(db.prepare(`SELECT status FROM queue WHERE id = 'q-1'`).get().status, 'failed');
  assert.deepEqual(emitted.map((entry) => entry.event), ['assistant_message', 'message_status']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].kind, 'turn_failed');
});

test('the sweep it made finds nothing older than a cutoff before the row', () => {
  const { wiring } = harness();
  assert.deepEqual(wiring.recoverProcessingOlderThan('2026-11-16T11:00:00.000Z', AT, { ceilingBeforeIso: null }), []);
});
