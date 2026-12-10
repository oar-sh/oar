import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { createBrowserTabEventDrops } from './browser-tab-events.mjs';
import { RELAY_EVENT_BROWSER_TAB_SHARED_TYPE as SHARED, RELAY_EVENT_BROWSER_TAB_UNSHARED_TYPE as UNSHARED } from '../../shared/relay-events.mjs';

const SELF = 'self';

function setup({ available = true } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE relay_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id TEXT NOT NULL, watcher_conversation_id TEXT NOT NULL,
      relay_id TEXT NOT NULL DEFAULT 'self', session_id TEXT NOT NULL, type TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT, message_id TEXT
    )
  `);
  const insert = db.prepare(`INSERT INTO relay_events (subscription_id, watcher_conversation_id, relay_id, session_id, type, payload_json, created_at, delivered_at)
    VALUES ('sub', ?, ?, '', ?, '{}', '2026-01-01T00:00:00Z', ?)`);
  const add = (watcher, type, { relay = SELF, delivered = null } = {}) => Number(insert.run(watcher, relay, type, delivered).lastInsertRowid);
  const state = { on: false, served: new Set() };
  const browserTabHooks = {
    deliverable: (type, subscriber = '') => ![SHARED, UNSHARED].includes(type) || (state.on && (!subscriber || state.served.has(subscriber))),
  };
  const lines = [];
  const toText = (value) => String(value ?? '').trim();
  const sql = available ? { deleteEvent: db.prepare(`DELETE FROM relay_events WHERE id = ? AND delivered_at IS NULL`) } : null;
  const drops = createBrowserTabEventDrops({
    db, available, sql, browserTabHooks, log: (line) => lines.push(line), toText, shortId: (value) => toText(value).slice(0, 8), RELAY_EVENT_SELF_RELAY_ID: SELF,
  });
  const ids = () => db.prepare(`SELECT id FROM relay_events ORDER BY id`).all().map((row) => row.id);
  return { db, add, state, drops, lines, ids };
}

test('the flush drop removes only this relay\'s own tab events that may not go out now', () => {
  const { add, state, drops, lines, ids } = setup();
  const own = add('w1', SHARED);
  const other = add('w1', 'turn_end');
  const mirror = add('w1', UNSHARED, { relay: 'relay-b' });
  const rows = [own, other, mirror].map((id, i) => ({ id, relay_id: i === 2 ? 'relay-b' : SELF, type: [SHARED, 'turn_end', UNSHARED][i] }));
  state.on = true;
  assert.equal(drops.dropWithheldTabEvents('w1', rows), rows, 'nothing withheld while allowed');
  state.on = false;
  const kept = drops.dropWithheldTabEvents('w1', rows);
  assert.deepEqual(kept.map((row) => row.id), [other, mirror]);
  assert.deepEqual(ids(), [other, mirror]);
  assert.equal(lines.length, 1);
});

test('the switch-off drop deletes every held own tab event, and nothing while the setting reads on', () => {
  const { add, state, drops, ids } = setup();
  state.on = true;
  add('w1', SHARED);
  add('w2', UNSHARED);
  add('remote:relay-b', SHARED);
  const delivered = add('w1', SHARED, { delivered: '2026-01-01T00:00:01Z' });
  const mirror = add('w1', SHARED, { relay: 'relay-b' });
  const other = add('w1', 'turn_end');
  assert.equal(drops.dropHeldBrowserTabs(), 0);
  assert.equal(ids().length, 6);
  state.on = false;
  assert.equal(drops.dropHeldBrowserTabs(), 3);
  assert.deepEqual(ids(), [delivered, mirror, other]);
});

test('the served drop deletes one paired relay\'s held tab events once it may not have them', () => {
  const { add, state, drops, ids } = setup();
  state.on = true;
  state.served.add('relay-b');
  const served = add('remote:relay-b', SHARED);
  const otherKey = add('remote:relay-c', SHARED);
  const other = add('remote:relay-b', 'turn_end');
  drops.dropWithheldServedTabEvents('remote:relay-b', 'relay-b');
  assert.deepEqual(ids(), [served, otherKey, other]);
  state.served.delete('relay-b');
  drops.dropWithheldServedTabEvents('remote:relay-b', 'relay-b');
  assert.deepEqual(ids(), [otherKey, other]);
});

test('without the event tables nothing is prepared and the switch-off drop is a no-op', () => {
  const { drops } = setup({ available: false });
  assert.equal(drops.dropHeldBrowserTabs(), 0);
});
