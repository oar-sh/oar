import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { BROWSER_ERROR_CODES } from '../../shared/browser-link-protocol.mjs';
import { RELAY_EVENT_MESSAGE_KIND } from '../../shared/relay-events.mjs';
import { REMOTE_INBOUND_DISABLED_RESPONSE, markRemoteRelayLoopbackRequest } from '../services/remote-relay-inbound.mjs';
import { asAgent, asOwner, asPeer } from '../services/relay-principal-test-harness.mjs';
import { createRelayEventService, servedWatcherKey } from '../services/relay-event-service.mjs';
import { registerRelayEventRoutes } from './relay-event-routes.mjs';

// The routes a paired relay uses to watch this relay's sessions: who may
// call them, the inbound switch, and what they store.

const A_ID = 'relay-fixture-a';
// The paired relay as this relay lists it; its requests come with its own key.
const A_ENTRY = { id: 'rr-a', relayId: A_ID, name: 'relay-a', url: 'https://relay-a.example.test' };
const BUILDER = 'conv-fixture-builder';
const LOCAL_WATCHER = 'conv-fixture-local-watcher';

function createMockApp() {
  const routes = new Map();
  const register = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers);
  return { routes, get: register('GET'), post: register('POST'), delete: register('DELETE') };
}

async function callRoute(handlers, req = {}) {
  const response = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  // The same object, not a copy: the loopback's mark is kept by identity.
  const request = Object.assign(req, { body: req.body || {}, query: req.query || {}, params: req.params || {}, headers: req.headers || {} });
  for (const handler of handlers) {
    let next = false;
    await handler(request, response, () => { next = true; });
    if (!next) break;
  }
  return response;
}

function setup({ inbound = true, storageHold = null, projects = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const at = '2026-03-02T10:00:00.000Z';
  for (const [id, title] of [[BUILDER, 'Orbit camera'], [LOCAL_WATCHER, 'local watcher']]) {
    db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?)`).run(id, title, at, at);
  }
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const service = createRelayEventService({ db, stmts, logger: { log() {}, warn() {} } });
  const settings = { inbound };
  const app = createMockApp();
  registerRelayEventRoutes(app, {
    auth: (_req, _res, next) => next(),
    relayEventService: service,
    remoteRelayInbound: { listRelays: () => [A_ENTRY], inboundEnabled: () => settings.inbound },
    storageHold,
    projects,
  });
  const route = (key) => app.routes.get(key);
  const fromRelay = (body, headers = {}) => asPeer({ body, headers: { 'x-oar-remote-origin': A_ID, 'x-oar-remote-hops': '1', ...headers } }, A_ENTRY);
  // The same relay on the owner token (an older OAR): its claim is unverified.
  const fromOlderRelay = (body) => asOwner({ body, headers: { 'x-oar-remote-origin': A_ID, 'x-oar-remote-hops': '1' } });
  return { db, service, settings, route, fromRelay, fromOlderRelay };
}

test('a paired relay subscribes, dry run first; what it names as watcher stays its own', async () => {
  const { db, service, route, fromRelay } = setup();
  const body = { watcher: { conversationId: LOCAL_WATCHER, title: 'relay assistant' }, subscriber: { name: 'win-test' }, sessions: [BUILDER], events: ['turn_end', 'error'] };
  const dry = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay({ ...body, dry_run: true }));
  assert.equal(dry.statusCode, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.dryRun, true);
  assert.deepEqual(dry.body.subscription.sessions, [{ id: BUILDER, title: 'Orbit camera' }]);
  assert.equal(service.listActive().length, 0, 'a dry run stores nothing');
  const made = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay(body));
  assert.equal(made.statusCode, 200);
  assert.equal(made.body.subscription.watcher, servedWatcherKey(A_ID));
  assert.equal(made.body.subscription.subscriber.watcherId, LOCAL_WATCHER);
  // Its events never become a message in the conversation it named.
  service.noteError({ conversationId: BUILDER, message: 'boom' });
  service.flush(LOCAL_WATCHER);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE kind = ?`).get(RELAY_EVENT_MESSAGE_KIND).n, 0);
  const pulled = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({ after: 0, subscriptions: [{ id: made.body.subscription.id }] }));
  assert.equal(pulled.statusCode, 200);
  assert.equal(pulled.body.events.length, 1);
  assert.equal(pulled.body.events[0].type, 'error');
  assert.deepEqual(pulled.body.subscriptions.map((sub) => sub.active), [true]);
  // The browser list shows who watches.
  const listed = await callRoute(route('GET /api/relay-events/subscriptions'));
  assert.equal(listed.body.subscriptions[0].subscriber.name, 'win-test');
});

test('only another relay\'s request is taken, and only while the inbound switch is on', async () => {
  const { service, settings, route, fromRelay, fromOlderRelay } = setup();
  const body = { watcher: { conversationId: 'conv-x' }, sessions: [BUILDER] };
  const browser = await callRoute(route('POST /api/relay-events/remote/subscribe'), { body });
  assert.equal(browser.statusCode, 403);
  assert.equal(browser.body.code, CODES.forbidden);
  const own = await callRoute(route('POST /api/relay-events/remote/pull'), markRemoteRelayLoopbackRequest(asAgent({ body: {}, headers: { 'x-oar-remote-origin': A_ID } }, LOCAL_WATCHER)));
  assert.equal(own.statusCode, 403, 'this relay\'s own agents use the tool');
  // A claim on the owner token (an older OAR, or no key yet) is refused with the reason.
  const nameless = await callRoute(route('POST /api/relay-events/remote/subscribe'), asOwner({ body: { ...body, origin: { relayName: 'win-test' } } }));
  assert.equal(nameless.statusCode, 403);
  assert.equal(nameless.body.code, CODES.peerKeyRequired);
  const older = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromOlderRelay(body));
  assert.equal(older.statusCode, 403);
  assert.equal(older.body.code, CODES.peerKeyRequired);
  assert.equal(older.body.originVerified, false);
  assert.match(older.body.error, /older than 0\.9\.27|no confirmed key/);
  settings.inbound = false;
  const closed = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay(body));
  assert.equal(closed.statusCode, 403);
  assert.equal(closed.body.code, CODES.inboundDisabled);
  const closedPull = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({}));
  assert.equal(closedPull.body.code, CODES.inboundDisabled);
  // A project subscription is refused the same way, with the project tracker's answer.
  const closedProject = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay({ watcher: { conversationId: 'conv-x' }, events: ['project_changed'], project: 'walnut' }));
  assert.equal(closedProject.statusCode, 403);
  assert.deepEqual(closedProject.body, { ...REMOTE_INBOUND_DISABLED_RESPONSE });
  assert.equal(service.listActive().length, 0);
});

test('a paired relay\'s "all" subscription takes exclude; digest and quiet hours are not this relay\'s', async () => {
  const { service, route, fromRelay } = setup();
  const body = { watcher: { conversationId: LOCAL_WATCHER }, scope: 'all', exclude: [LOCAL_WATCHER], digest_minutes: 10, quiet_hours: { from: '22:00', to: '06:00', tz: 'UTC' } };
  const made = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay(body));
  assert.equal(made.statusCode, 200, JSON.stringify(made.body));
  assert.deepEqual(made.body.subscription.exclude, [LOCAL_WATCHER]);
  assert.equal(made.body.subscription.digestMinutes, undefined);
  assert.equal(made.body.subscription.quietHours, undefined);
  service.noteTurnEnd({ conversationId: LOCAL_WATCHER, replyText: 'left out' });
  service.noteTurnEnd({ conversationId: BUILDER, replyText: 'watched' });
  const pulled = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({ after: 0, subscriptions: [{ id: made.body.subscription.id }] }));
  assert.deepEqual(pulled.body.events.map((event) => event.payload.session.id), [BUILDER]);
  const listed = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay({ sessions: [BUILDER], exclude: [LOCAL_WATCHER] }));
  assert.equal(listed.statusCode, 400);
  assert.match(listed.body.error, /exclude goes with sessions \["all"\] only/);
});

test('refusals carry a code: an unknown session is not a missing route', async () => {
  const { route, fromRelay } = setup();
  const missing = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay({ sessions: ['conv-fixture-missing'] }));
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.code, CODES.notFound);
  const empty = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay({ sessions: [] }));
  assert.equal(empty.statusCode, 400);
  assert.equal(empty.body.code, CODES.invalidInput);
});

test('the browser tab events: 403 with the browser code while the owner\'s setting is off, forbidden without browser access', async () => {
  const { service, route, fromRelay } = setup();
  const owner = { on: false };
  const access = new Set([A_ID]);
  service.useBrowserTabs({ enabled: () => owner.on, mayWatch: (relayId) => access.has(relayId) });
  const body = { watcher: { conversationId: LOCAL_WATCHER }, events: ['browser_tab_shared', 'browser_tab_unshared'] };
  for (const dry of [true, false]) {
    const off = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay({ ...body, dry_run: dry }));
    assert.equal(off.statusCode, 403, JSON.stringify(off.body));
    assert.equal(off.body.code, BROWSER_ERROR_CODES.disabled);
    assert.match(off.body.error, /has not allowed agents to use linked browsers/);
  }
  owner.on = true;
  access.clear();
  const none = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay(body));
  assert.equal(none.statusCode, 403);
  assert.equal(none.body.code, CODES.forbidden);
  assert.equal(service.listActive().length, 0);
  access.add(A_ID);
  const made = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay(body));
  assert.equal(made.statusCode, 200, JSON.stringify(made.body));
});

test('the event fetch answers the storage hold; while held only that, with no write and nothing acked', async () => {
  const hold = { current: null };
  const { db, service, route, fromRelay } = setup({ storageHold: { state: () => hold.current } });
  const made = await callRoute(route('POST /api/relay-events/remote/subscribe'), fromRelay({ watcher: { conversationId: LOCAL_WATCHER }, sessions: [BUILDER], events: ['error', 'storage_hold'] }));
  assert.equal(made.statusCode, 200, JSON.stringify(made.body));
  service.noteError({ conversationId: BUILDER, message: 'boom' });
  const body = { after: 0, subscriptions: [{ id: made.body.subscription.id }] };
  const free = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay(body));
  assert.equal(free.body.storageHold, null);
  assert.equal(free.body.events.length, 1);

  hold.current = { held: true, since: '2026-03-02T10:00:00.000Z', cause: 'sqlite-full', where: 'run INSERT INTO queue', freeBytes: 0, volume: '/home/dev/.oar/data' };
  const touched = db.prepare(`SELECT last_pull_at FROM relay_event_subscriptions`).all();
  const held = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({ ...body, after: free.body.cursor }));
  assert.equal(held.statusCode, 200);
  assert.deepEqual(held.body, {
    ok: true, events: [], cursor: free.body.cursor, more: false, subscriptions: [], ended: [], dropped: {},
    storageHold: { held: true, since: '2026-03-02T10:00:00.000Z', cause: 'sqlite-full', freeBytes: 0 },
  });
  assert.deepEqual(db.prepare(`SELECT last_pull_at FROM relay_event_subscriptions`).all(), touched, 'no write while held');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM relay_events`).get().n, 1, 'the fetched event is not acked (an ack deletes it)');
});

// The live activity of a paired relay's project sessions rides on the fetch.
function liveTaker() {
  const taken = [];
  return {
    taken,
    projects: { live: () => ({ takeFrom: (req, list) => { taken.push({ relay: req.relayPrincipal?.relayId || null, list }); return { accepted: list.length, refused: [] }; } }) },
  };
}

test('the event fetch takes a paired relay\'s project activity and answers what became of it; without the field the answer has none', async () => {
  const { taken, projects } = liveTaker();
  const { route, fromRelay } = setup({ projects });
  const entries = [{ sessionId: 'conv-fixture-far', state: 'working' }];
  const withIt = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({ after: 0, subscriptions: [], projectActivity: entries }));
  assert.equal(withIt.statusCode, 200, JSON.stringify(withIt.body));
  assert.deepEqual(withIt.body.projectActivity, { accepted: 1, refused: [] });
  assert.deepEqual(withIt.body.events, []);
  assert.equal(taken.length, 1);
  assert.deepEqual(taken[0].list, entries);
  const plain = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({ after: 0, subscriptions: [] }));
  assert.equal('projectActivity' in plain.body, false);
  const notAList = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({ after: 0, subscriptions: [], projectActivity: { sessionId: 'conv-fixture-far' } }));
  assert.equal('projectActivity' in notAList.body, false);
  assert.equal(taken.length, 1);
});

test('project activity is taken only from another relay\'s request, and only while the inbound switch is on', async () => {
  const { taken, projects } = liveTaker();
  const { settings, route, fromRelay, fromOlderRelay } = setup({ projects });
  const body = { after: 0, subscriptions: [], projectActivity: [{ sessionId: 'conv-fixture-far', state: 'working' }] };
  const browser = await callRoute(route('POST /api/relay-events/remote/pull'), { body });
  assert.equal(browser.statusCode, 403);
  const own = await callRoute(route('POST /api/relay-events/remote/pull'), markRemoteRelayLoopbackRequest(asAgent({ body, headers: { 'x-oar-remote-origin': A_ID } }, LOCAL_WATCHER)));
  assert.equal(own.statusCode, 403);
  const older = await callRoute(route('POST /api/relay-events/remote/pull'), fromOlderRelay(body));
  assert.equal(older.statusCode, 403);
  settings.inbound = false;
  const closed = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay(body));
  assert.equal(closed.statusCode, 403);
  assert.equal(taken.length, 0);
});

test('on storage hold the activity is still taken: it is kept in memory', async () => {
  const { taken, projects } = liveTaker();
  const { route, fromRelay } = setup({ projects, storageHold: { state: () => ({ held: true, since: '2026-03-02T10:00:00.000Z', cause: 'sqlite-full', freeBytes: 0 }) } });
  const held = await callRoute(route('POST /api/relay-events/remote/pull'), fromRelay({ after: 0, subscriptions: [], projectActivity: [{ sessionId: 'conv-fixture-far', state: 'idle' }] }));
  assert.equal(held.statusCode, 200);
  assert.equal(held.body.storageHold.held, true);
  assert.deepEqual(held.body.projectActivity, { accepted: 1, refused: [] });
  assert.equal(taken.length, 1);
});
