import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  QUEUE_TURN_STARTED_COLUMNS,
  RELAY_EVENT_MESSAGE_INDEX,
  RELAY_EVENT_RELEASE_COUNT_COLUMN,
  hasQueueTurnStarted,
  hasRelayEventReleaseCount,
  migrateQueueTurnStarted,
} from './0074-queue-turn-started.mjs';
import { applySchema } from '../db-schema.mjs';

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all();
}

function messageIndex(db) {
  return db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`).get(RELAY_EVENT_MESSAGE_INDEX)?.sql || null;
}

test('0074: a fresh schema has the three columns, nullable with no backfill, and the message index', () => {
  const db = new Database(':memory:');
  applySchema(db);
  assert.equal(hasQueueTurnStarted(db), true);
  assert.equal(hasRelayEventReleaseCount(db), true);
  const queue = new Map(columns(db, 'queue').map((column) => [column.name, column]));
  for (const name of QUEUE_TURN_STARTED_COLUMNS) {
    assert.equal(queue.get(name)?.type, 'TEXT', name);
    assert.equal(queue.get(name)?.notnull, 0, name);
    assert.equal(queue.get(name)?.dflt_value, null, name);
  }
  const release = columns(db, 'relay_events').find((column) => column.name === RELAY_EVENT_RELEASE_COUNT_COLUMN);
  assert.equal(release?.type, 'INTEGER');
  assert.equal(release?.dflt_value, '0');
  assert.match(messageIndex(db), /ON relay_events\(message_id\)/);
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM relay_events WHERE message_id = ?`).all('m-1');
  assert.ok(plan.some((step) => String(step.detail).includes(RELAY_EVENT_MESSAGE_INDEX)), JSON.stringify(plan));
  assert.deepEqual(migrateQueueTurnStarted(db), { applied: false, columnsAdded: 0, indexesAdded: 0 });
  db.close();
});

test('0074: adds the columns to a database without them, once; rows keep their data', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE queue (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE relay_events (id INTEGER PRIMARY KEY AUTOINCREMENT, delivered_at TEXT, message_id TEXT);
    INSERT INTO queue (id, status) VALUES ('q1', 'processing');
    INSERT INTO relay_events (delivered_at, message_id) VALUES ('2026-01-01T00:00:00.000Z', 'm-1');
  `);
  assert.equal(hasQueueTurnStarted(db), false);
  assert.equal(hasRelayEventReleaseCount(db), false);
  assert.equal(messageIndex(db), null);
  assert.deepEqual(migrateQueueTurnStarted(db), { applied: true, columnsAdded: 3, indexesAdded: 1 });
  assert.deepEqual(migrateQueueTurnStarted(db), { applied: false, columnsAdded: 0, indexesAdded: 0 });
  assert.ok(messageIndex(db));
  assert.deepEqual(db.prepare(`SELECT id, status, started_at, tool_started_at FROM queue`).get(), {
    id: 'q1', status: 'processing', started_at: null, tool_started_at: null,
  });
  assert.deepEqual(db.prepare(`SELECT delivered_at, message_id, release_count FROM relay_events`).get(), {
    delivered_at: '2026-01-01T00:00:00.000Z', message_id: 'm-1', release_count: 0,
  });
  db.close();
});

test('0074: a database without the tables is left alone', () => {
  const db = new Database(':memory:');
  assert.deepEqual(migrateQueueTurnStarted(db), { applied: false, columnsAdded: 0, indexesAdded: 0 });
  assert.equal(hasQueueTurnStarted(db), false);
  db.close();
});
