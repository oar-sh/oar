import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { createRelayScheduleService } from '../services/relay-schedule-service.mjs';
import { tagPrincipal } from '../services/relay-principal.mjs';
import { registerRelayScheduleRoutes } from './relay-schedule-routes.mjs';

// The browser's routes for schedules: the active list and Cancel, and
// nothing for another relay's agent.

const CONV = 'conv-fixture-agent';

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
  const request = Object.assign(req, { body: req.body || {}, query: req.query || {}, params: req.params || {}, headers: req.headers || {} });
  for (const handler of handlers) {
    let next = false;
    await handler(request, response, () => { next = true; });
    if (!next) break;
  }
  return response;
}

function setup({ withService = true, settings = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const at = new Date(Date.now() - 60_000).toISOString();
  const addConversation = db.prepare(`INSERT INTO conversations (id, title, preferred_relay_mode, created_at, updated_at) VALUES (?, 'Coordinator', 'agent', ?, ?)`);
  for (const id of [CONV, 'conv-x', 'conv-z']) addConversation.run(id, at, at);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const service = createRelayScheduleService({ db, stmts, logger: { log() {}, warn() {} } });
  const app = createMockApp();
  registerRelayScheduleRoutes(app, {
    auth: (_req, _res, next) => next(),
    ...(settings ? { getAgentSessionsSettings: () => settings } : {}),
    ...(withService ? { relayScheduleService: service } : {}),
    remoteRelayInbound: { listRelays: () => [], inboundEnabled: () => true },
  });
  return { service, route: (key) => app.routes.get(key) };
}

test('the browser lists the active schedules and cancels one', async () => {
  const { service, route } = setup();
  const kept = service.create({ conversationId: CONV, createdBy: CONV, text: 'keep', everyMinutes: 60, title: 'Kept' });
  const gone = service.create({ conversationId: CONV, createdBy: CONV, text: 'go', everyMinutes: 30 });
  const listed = await callRoute(route('GET /api/relay-schedules'));
  assert.equal(listed.body.available, true);
  assert.deepEqual(listed.body.schedules.map((schedule) => schedule.id), [kept.id, gone.id]);
  const cancelled = await callRoute(route('DELETE /api/relay-schedules/:id'), { params: { id: gone.id } });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.body.schedule.endReason, 'unscheduled');
  assert.deepEqual(service.listActive().map((schedule) => schedule.id), [kept.id]);
  const missing = await callRoute(route('DELETE /api/relay-schedules/:id'), { params: { id: 'sch_missing' } });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body.code, CODES.notFound);
});

test('another relay\'s request is refused, and a relay without the service lists nothing', async () => {
  const { service, route } = setup();
  const schedule = service.create({ conversationId: CONV, createdBy: CONV, text: 'x', everyMinutes: 5 });
  const fromRelay = { headers: { 'x-oar-remote-origin': 'relay-fixture-b', 'x-oar-remote-hops': '1' } };
  assert.equal((await callRoute(route('GET /api/relay-schedules'), { ...fromRelay })).statusCode, 403);
  assert.equal((await callRoute(route('DELETE /api/relay-schedules/:id'), { ...fromRelay, params: { id: schedule.id } })).statusCode, 403);
  assert.equal(service.listActive().length, 1);

  const bare = setup({ withService: false });
  assert.deepEqual((await callRoute(bare.route('GET /api/relay-schedules'))).body, { available: false, schedules: [] });
  const off = await callRoute(bare.route('DELETE /api/relay-schedules/:id'), { params: { id: 'sch_x' } });
  assert.equal(off.statusCode, 503);
});

test('a session or step token lists only the schedules of its own conversation, unless list-all is on', async () => {
  const X = { kind: 'agent', agentKind: 's', conversationId: 'conv-x', via: 'bearer' };
  // A step token and a pipeline step's own call, bound like a session token.
  const BOUND = [X, { kind: 'step', conversationId: 'conv-x', via: 'bearer' }, { kind: 'internal', origin: 'pipelines', conversationId: 'conv-x' }];
  const UNBOUND = [
    { kind: 'agent', agentKind: 's', conversationId: '', via: 'bearer' },
    { kind: 'agent', agentKind: 'x', via: 'bearer' },
    { kind: 'step', conversationId: '', via: 'bearer' },
    { kind: 'internal', origin: 'pipelines' },
  ];
  const rows = (service) => ({
    xOwn: service.create({ conversationId: 'conv-x', createdBy: 'conv-x', text: 'x own', everyMinutes: 60 }),
    zOwn: service.create({ conversationId: 'conv-z', createdBy: 'conv-z', text: 'zeta private preview', everyMinutes: 60 }),
    xIntoZ: service.create({ conversationId: 'conv-z', createdBy: 'conv-x', text: 'x into z', everyMinutes: 60 }),
    zIntoX: service.create({ conversationId: 'conv-x', createdBy: 'conv-z', text: 'z into x', everyMinutes: 60 }),
  });
  const list = (route, principal) => callRoute(route('GET /api/relay-schedules'), tagPrincipal({}, principal));

  const { service, route } = setup();
  const made = rows(service);
  for (const principal of BOUND) {
    const own = await list(route, principal);
    assert.equal(own.statusCode, 200, principal.kind);
    assert.deepEqual(own.body.schedules.map((row) => row.id), [made.xOwn.id, made.xIntoZ.id, made.zIntoX.id], principal.kind);
    assert.ok(!JSON.stringify(own.body).includes('zeta private preview'), `${principal.kind}: no text of Z's own schedule`);
  }
  for (const principal of [{ kind: 'owner' }, { kind: 'agent', agentKind: 'c', via: 'bearer' }, { kind: 'internal' }]) {
    assert.equal((await list(route, principal)).body.schedules.length, 4, principal.kind);
  }
  for (const unbound of UNBOUND) assert.equal((await list(route, unbound)).statusCode, 403, unbound.kind);

  // List-all opens every row to a bound token, never to one bound to no conversation.
  const open = setup({ settings: { schedulesListAll: true } });
  rows(open.service);
  for (const principal of BOUND) assert.equal((await list(open.route, principal)).body.schedules.length, 4, principal.kind);
  for (const unbound of UNBOUND) assert.equal((await list(open.route, unbound)).statusCode, 403, unbound.kind);
});
