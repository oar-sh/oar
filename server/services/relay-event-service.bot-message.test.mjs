import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { RELAY_EVENT_DEFAULT_TYPES, RELAY_EVENT_LIMITS, RELAY_EVENT_MESSAGE_KIND, RELAY_EVENT_SUBSCRIBABLE_TYPES } from '../../shared/relay-events.mjs';
import { botMessageDetail } from './bot-message-events.mjs';
import { createRelayEventService } from './relay-event-service.mjs';

// bot_message_received: a linked bot chat's message, for the watchers that
// name it (never the default) and the pipelines' triggers.

const T0 = Date.parse('2026-03-02T10:00:00.000Z');
const WATCHER = 'conv-fixture-watcher';
const DEFAULTS = 'conv-fixture-defaults';
const LINKED = 'conv-fixture-linked';

function boot() {
  let clock = T0;
  const timers = [];
  const db = new Database(':memory:');
  applySchema(db);
  const at = new Date(T0 - 60_000).toISOString();
  for (const [id, title] of [[WATCHER, 'relay assistant'], [DEFAULTS, 'all watcher'], [LINKED, 'Night build']]) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, title, at, at);
  }
  const lines = [];
  const service = createRelayEventService({
    db,
    stmts: { ...createSessionRepository(db), ...createMessageRepository(db) },
    emit: () => {},
    wakeWatcher: () => {},
    relayName: () => 'bench-relay',
    now: () => clock,
    setTimer: (fn, ms) => { const timer = { fn, at: clock + ms, done: false }; timers.push(timer); return timer; },
    clearTimer: (timer) => { if (timer) timer.done = true; },
    logger: { log: (line) => lines.push(line), warn: (line) => lines.push(line) },
  });
  service.start();
  const advance = (ms) => {
    const until = clock + ms;
    for (;;) {
      const next = timers.filter((timer) => !timer.done && timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      clock = Math.max(clock, next.at);
      next.done = true;
      next.fn();
    }
    clock = until;
  };
  const messages = (conversationId) => db.prepare(`SELECT text FROM messages WHERE conversation_id = ? AND kind = ? ORDER BY timestamp`)
    .all(conversationId, RELAY_EVENT_MESSAGE_KIND).map((row) => row.text);
  return { db, service, advance, messages, lines };
}

const detail = (extra = {}) => botMessageDetail({
  bot: { id: 'bot_a', name: 'Night bot', token: '123456:TEST-not-a-real-token', chatId: '4242' },
  sessionId: LINKED,
  messageId: 77,
  at: 1797379200,
  input: 'text',
  text: 'Ship it',
  ...extra,
});

test('bot_message_received is subscribable by name, not in the default, needs no sessions, and a paired relay cannot ask for it', () => {
  assert.ok(RELAY_EVENT_SUBSCRIBABLE_TYPES.includes('bot_message_received'));
  assert.equal(RELAY_EVENT_DEFAULT_TYPES.includes('bot_message_received'), false);
  const { service } = boot();
  const sub = service.subscribe({ watcherConversationId: WATCHER, events: ['bot_message_received'] });
  assert.deepEqual(sub.sessions, []);
  assert.deepEqual(sub.events, ['bot_message_received']);
  const plain = service.subscribe({ watcherConversationId: DEFAULTS, scope: 'all' });
  assert.equal(plain.events.includes('bot_message_received'), false);
  assert.throws(
    () => service.subscribeServed({ subscriberRelayId: 'rr_fixture', watcherId: 'conv-far', events: ['bot_message_received'], dryRun: true }),
    (error) => error.code === 'invalid' && /cannot be watched on another relay/.test(error.message),
  );
});

test('a bot message reaches the watcher that named it, not a default subscription nor the linked session itself, and the observers', () => {
  const h = boot();
  const heard = [];
  h.service.observeEvents((event) => heard.push(event));
  h.service.subscribe({ watcherConversationId: WATCHER, events: ['bot_message_received'] });
  h.service.subscribe({ watcherConversationId: DEFAULTS, scope: 'all' });
  h.service.subscribe({ watcherConversationId: LINKED, events: ['bot_message_received'] });
  assert.equal(h.service.recordBotMessage(detail()), 1);
  h.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const [text] = h.messages(WATCHER);
  assert.match(text, /\[relay event\] bot_message_received: a message from telegram bot "Night bot" \(bot_a\), to session "Night build" \(conv-fixture-linked\): "Ship it"/);
  assert.deepEqual(h.messages(DEFAULTS), []);
  assert.deepEqual(h.messages(LINKED), []);
  assert.equal(heard.length, 1);
  assert.equal(heard[0].type, 'bot_message_received');
  assert.equal(heard[0].sessionId, LINKED);
  assert.equal(heard[0].detail.text, 'Ship it');
  // Neither the token nor the chat id is in what was kept or told.
  const stored = h.db.prepare('SELECT payload_json FROM relay_events').all().map((row) => row.payload_json).join('\n');
  for (const secret of ['TEST-not-a-real-token', '4242']) {
    assert.equal(stored.includes(secret), false);
    assert.equal(text.includes(secret), false);
    assert.equal(JSON.stringify(heard).includes(secret), false);
  }
});

test('a button press reads as one; match tries the text; a message to no session says so', () => {
  const h = boot();
  h.service.subscribe({ watcherConversationId: WATCHER, events: ['bot_message_received'], match: 'postgres' });
  h.service.recordBotMessage(detail({ input: 'button', text: 'SQLite' }));
  h.service.recordBotMessage(detail({ input: 'button', text: 'Postgres', sessionId: '' }));
  h.advance(RELAY_EVENT_LIMITS.coalesceMs);
  const all = h.messages(WATCHER).join('\n');
  assert.match(all, /bot_message_received: a button press from telegram bot "Night bot" \(bot_a\), to no session: "Postgres"/);
  assert.equal(all.includes('SQLite'), false);
});

test('the detail clips the text to the event limits and keeps only the named fields', () => {
  const long = detail({ text: `${'a'.repeat(2500)}\n\nend` });
  assert.equal(Array.from(long.text).length, RELAY_EVENT_LIMITS.answerChars);
  assert.equal(Array.from(long.preview).length, RELAY_EVENT_LIMITS.previewChars);
  assert.equal(long.truncated, true);
  assert.deepEqual(Object.keys(detail()).sort(), ['at', 'botId', 'botKind', 'botName', 'chatKind', 'input', 'messageId', 'preview', 'sessionId', 'text']);
  assert.equal(detail().at, new Date(1797379200 * 1000).toISOString());
  assert.equal(detail({ input: 'other' }).input, 'text');
});

test('the errors of a subscription without sessions name every relay-level event, not relay_restarted alone', () => {
  const { service } = boot();
  assert.throws(
    () => service.subscribe({ watcherConversationId: WATCHER, events: ['turn_end'] }),
    (error) => error.code === 'invalid' && /unless events names only relay-level events \(relay_restarted, bot_message_received\)/.test(error.message),
  );
  assert.throws(
    () => service.subscribe({ watcherConversationId: WATCHER, events: ['bot_message_received'], heartbeatMinutes: 5 }),
    (error) => error.code === 'invalid' && /the relay-level events \(relay_restarted, bot_message_received\) have none/.test(error.message),
  );
});
