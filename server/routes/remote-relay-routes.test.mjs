import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createRemoteRelayRepository } from '../repositories/remote-relay-repository.mjs';
import { registerRemoteRelayRoutes, relayToolConversationOf, stepTokenRefusal } from './remote-relay-routes.mjs';
import { createRemoteRelayRegistry } from '../services/remote-relay-registry-service.mjs';
import { createRemoteRelayPairing } from '../services/remote-relay-pairing.mjs';
import { RemoteRelayError } from '../services/remote-relay-client.mjs';
import { tagPrincipal } from '../services/relay-principal.mjs';
import { createSessionProjectRefs } from '../services/session-project-ref.mjs';
import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_SETTING_KEYS } from '../../shared/remote-relay-contract.mjs';

const OWN_TOKEN = 'o'.repeat(36);
const CUSTOM_TOKEN = 'c'.repeat(64);
const OWN_ID = 'relay-self-0001';

function createMockApp() {
  const routes = new Map();
  const register = (method) => (routePath, ...handlers) => {
    routes.set(`${method} ${routePath}`, handlers);
  };
  return {
    routes,
    get: register('GET'),
    post: register('POST'),
    patch: register('PATCH'),
    delete: register('DELETE'),
  };
}

async function callRoute(handlers, req = {}, { onResponse = null } = {}) {
  const listeners = {};
  const response = {
    statusCode: 200,
    body: null,
    writableFinished: false,
    headers: {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      this.writableFinished = true;
      return this;
    },
    on(event, listener) {
      (listeners[event] ||= []).push(listener);
      return this;
    },
    // What Express emits when the client hangs up (or after the answer).
    close() {
      for (const listener of listeners.close || []) listener();
    },
  };
  onResponse?.(response);
  // A tagged request (relay-principal.mjs) stays the prototype, so the
  // principal is found the way an Object.create re-dispatch finds it.
  const request = Object.assign(Object.create(req), { body: {}, query: {}, params: {}, headers: {}, ...req });
  for (const handler of handlers) {
    let nextCalled = false;
    await handler(request, response, () => {
      nextCalled = true;
    });
    if (!nextCalled) break;
  }
  return response;
}

function identity(overrides = {}) {
  return {
    relayId: 'relay-b-0002',
    name: 'linux-test',
    version: '0.9.4',
    platform: 'linux',
    publicUrl: 'https://relay-b.example.test',
    protocol: 1,
    inbound: true,
    ...overrides,
  };
}

function setup({ dispatcher = null, probeAnswers = {}, repository = null, getConversation = null, db = null, botNotify = null, isTrulyLocalRequest = null } = {}) {
  const values = new Map([
    [REMOTE_RELAY_SETTING_KEYS.instanceId, JSON.stringify(OWN_ID)],
  ]);
  const client = {
    tokenFor: (relay) => (relay?.tokenMode === 'custom' ? relay.token : OWN_TOKEN),
    async probe(url) {
      const answer = probeAnswers[url];
      if (answer instanceof Error) throw answer;
      if (!answer) throw new RemoteRelayError(REMOTE_RELAY_ERROR_CODES.offline, `Relay "${new URL(url).hostname}" is not reachable (ECONNREFUSED)`);
      return answer;
    },
    async request() {
      return { ok: true };
    },
  };
  let ids = 0;
  const registry = createRemoteRelayRegistry({
    readSetting: (key) => values.get(key) ?? null,
    writeSetting: (key, value) => values.set(key, value),
    client,
    repository,
    getConversation,
    getSelfName: () => 'win-test',
    hostname: 'devbox',
    platform: 'win32',
    version: '0.9.4',
    logger: { warn() {} },
    randomUUID: () => `uuid-${++ids}`,
  });
  const pairing = createRemoteRelayPairing({ registry, client });
  const app = createMockApp();
  const auth = (_req, _res, next) => next();
  const remoteRelayInbound = { listRelays: () => [], inboundEnabled: () => true };
  registerRemoteRelayRoutes(app, { auth, registry, pairing, dispatcher, remoteRelayInbound, ...(db ? { db } : {}), ...(botNotify ? { botNotify } : {}), ...(isTrulyLocalRequest ? { isTrulyLocalRequest } : {}) });
  const route = (key) => {
    const handlers = app.routes.get(key);
    assert.ok(handlers, `${key} is registered`);
    return handlers;
  };
  return { app, auth, registry, route, values };
}

function assertNoToken(response) {
  const text = JSON.stringify(response.body);
  assert.equal(text.includes(CUSTOM_TOKEN), false, 'no custom token in the response');
  assert.equal(text.includes(OWN_TOKEN), false, 'no own token in the response');
}

test('every route is behind auth and static paths come before /:id', () => {
  const { app, auth } = setup();
  const keys = [...app.routes.keys()];
  assert.deepEqual(keys.sort(), [
    'DELETE /api/remote-relays/:id',
    'GET /api/relay/identity',
    'GET /api/remote-pipelines/file-content',
    'GET /api/remote-relays',
    'GET /api/remote-relays/inflight',
    'GET /api/remote-relays/local-list',
    'GET /api/remote-relays/peer-key/check',
    'GET /api/remote-relays/summary',
    'GET /api/settings/agent-sessions',
    'GET /api/settings/remote-relays',
    'PATCH /api/remote-relays/:id',
    'POST /api/remote-browser/call',
    'POST /api/remote-pipelines/call',
    'POST /api/remote-pipelines/file-stat',
    'POST /api/remote-projects/activity',
    'POST /api/remote-projects/check-commit',
    'POST /api/remote-projects/commit-check-result',
    'POST /api/remote-projects/group-link',
    'POST /api/remote-projects/import',
    'POST /api/remote-projects/list',
    'POST /api/remote-projects/move-check',
    'POST /api/remote-projects/move-status',
    'POST /api/remote-projects/next-slice',
    'POST /api/remote-projects/owner-page',
    'POST /api/remote-projects/owner-write',
    'POST /api/remote-projects/propose-rule',
    'POST /api/remote-projects/read',
    'POST /api/remote-projects/release-claims',
    'POST /api/remote-projects/reopened',
    'POST /api/remote-projects/session-lineage',
    'POST /api/remote-projects/update-project',
    'POST /api/remote-projects/update-slice',
    'POST /api/remote-relays',
    'POST /api/remote-relays/:id/check',
    'POST /api/remote-relays/:id/confirm-identity',
    'POST /api/remote-relays/:id/refusal-notice/dismiss',
    'POST /api/remote-relays/:id/renew-key',
    'POST /api/remote-relays/:id/repair',
    'POST /api/remote-relays/:id/revoke-key',
    'POST /api/remote-relays/pair',
    'POST /api/remote-relays/pair-codes/terminal',
    'POST /api/remote-relays/peer-key',
    'POST /api/remote-relays/peer-key/inbound',
    'POST /api/remote-relays/peer-key/request',
    'POST /api/remote-relays/tool',
    'POST /api/settings/agent-sessions',
    'POST /api/settings/remote-relays',
  ]);
  for (const [key, handlers] of app.routes) assert.equal(handlers[0], auth, `${key} starts with auth`);
  const order = [...app.routes.keys()];
  const idRoute = order.indexOf('POST /api/remote-relays/:id/check');
  for (const staticRoute of ['POST /api/remote-relays/pair', 'POST /api/remote-relays/tool', 'POST /api/remote-relays/peer-key', 'POST /api/remote-relays/peer-key/request', 'POST /api/remote-relays/peer-key/inbound']) {
    assert.ok(order.indexOf(staticRoute) < idRoute, `${staticRoute} is registered before the /:id route`);
  }
});

test('the project routes: 503 without the tracker, else the call and its answer pass through', async () => {
  const bare = setup();
  const refused = await callRoute(bare.route('POST /api/remote-projects/read'), { body: { project: 'quince' } });
  assert.equal(refused.statusCode, 503);
  assert.equal(refused.body.code, REMOTE_RELAY_ERROR_CODES.unsupported);
  assert.equal(refused.headers['cache-control'], 'no-store');

  const calls = [];
  const dispatcher = {
    async projectPeer(call) {
      calls.push(call);
      if (call.action === 'update_slice') throw new Error('disk on fire');
      return { status: 201, body: { ok: true, action: call.action } };
    },
  };
  const { route } = setup({ dispatcher });
  const paths = {
    list_projects: 'POST /api/remote-projects/list',
    read_project: 'POST /api/remote-projects/read',
    next_slice: 'POST /api/remote-projects/next-slice',
    update_project: 'POST /api/remote-projects/update-project',
    commit_check_result: 'POST /api/remote-projects/commit-check-result',
    check_commit: 'POST /api/remote-projects/check-commit',
    import_project: 'POST /api/remote-projects/import',
    move_status: 'POST /api/remote-projects/move-status',
    move_check: 'POST /api/remote-projects/move-check',
    project_activity: 'POST /api/remote-projects/activity',
    project_reopened: 'POST /api/remote-projects/reopened',
    release_claims: 'POST /api/remote-projects/release-claims',
    group_link: 'POST /api/remote-projects/group-link',
  };
  for (const [action, key] of Object.entries(paths)) {
    const req = { body: { args: { project: 'quince' } } };
    const response = await callRoute(route(key), req);
    assert.equal(response.statusCode, 201, key);
    assert.deepEqual(response.body, { ok: true, action });
    assert.equal(response.headers['cache-control'], 'no-store');
    const call = calls.at(-1);
    assert.equal(call.action, action);
    assert.deepEqual(call.req.body, req.body, 'the request reaches the tracker as it came');
    assert.equal(typeof call.inbound.inboundEnabled, 'function', 'with the inbound switch');
  }
  const failed = await callRoute(route('POST /api/remote-projects/update-slice'), { body: {} });
  assert.equal(failed.statusCode, 500);
  assert.equal(failed.body.error, 'The project call failed: disk on fire');
  assert.equal(calls.at(-1).action, 'update_slice');
});

test('GET /api/relay/identity describes this relay', async () => {
  const { route } = setup();
  const response = await callRoute(route('GET /api/relay/identity'));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    relayId: OWN_ID,
    name: 'win-test',
    version: '0.9.4',
    platform: 'win32',
    publicUrl: null,
    remoteRelays: { protocol: 2, inbound: true, imageInputs: true, qwenImages: 1, peerKeys: true, inboundKeys: true, projects: 9, browser: 1, pipelineScripts: 1 },
    capabilities: { answerLink: true },
    storageHold: null,
  });
});

test('GET /api/remote-relays lists public entries and the self block, never a token', async () => {
  const { route, registry } = setup();
  registry.add({ name: 'linux-test', url: 'https://relay-b.example.test', token: CUSTOM_TOKEN, lastStatus: 'online' });
  registry.add({ name: 'lan-test', url: 'http://192.168.10.20:3333' });
  const response = await callRoute(route('GET /api/remote-relays'));
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.relays.map((relay) => [relay.name, relay.host, relay.tokenMode]), [
    ['linux-test', 'relay-b.example.test', 'custom'],
    ['lan-test', '192.168.10.20', 'none'],
  ]);
  assert.match(response.body.relays[1].httpWarning, /Plain http/);
  assert.equal(response.body.self.relayId, OWN_ID);
  assert.equal(response.body.self.name, 'win-test');
  assert.equal(response.body.self.inboundEnabled, true);
  assert.equal(response.body.self.publicUrl, '');
  // The name an empty relay name falls back to, for this relay's Settings
  // (GET /api/relay/identity above, what other relays read, has no such field).
  assert.equal(response.body.self.defaultName, 'devbox');
  assertNoToken(response);
});

// `oar relays`: the oar command over loopback only; the web UI (and the
// owner token) have GET /api/remote-relays. Name, address and online state,
// nothing a token could hide in.
test('GET /api/remote-relays/local-list answers the oar command over loopback only, with no token', async () => {
  const loopback = (req) => req.socket?.remoteAddress === '127.0.0.1' && !req.headers['cf-ray'];
  const { route, registry } = setup({ isTrulyLocalRequest: loopback });
  registry.add({ name: 'linux-test', url: 'https://relay-b.example.test', token: CUSTOM_TOKEN, lastStatus: 'online' });
  registry.add({ name: 'lan-test', url: 'http://192.168.10.20:3333', lastStatus: 'offline' });
  registry.upsertInboundHolder({ relayId: 'relay-c-0003', name: 'mac-test', protocol: 2 });
  const local = { remoteAddress: '127.0.0.1' };
  const call = (principal, { socket = local, headers = {} } = {}) => callRoute(route('GET /api/remote-relays/local-list'), tagPrincipal({ headers, socket }, principal));

  const cli = await call({ kind: 'agent', agentKind: 'c' });
  assert.equal(cli.statusCode, 200);
  assert.deepEqual(cli.body.relays.map(({ name, url, online }) => ({ name, url, online })), [
    { name: 'linux-test', url: 'https://relay-b.example.test', online: true },
    { name: 'lan-test', url: 'http://192.168.10.20:3333', online: false },
  ]);
  for (const relay of cli.body.relays) assert.deepEqual(Object.keys(relay).sort(), ['lastSeenAt', 'name', 'online', 'url']);
  assertNoToken(cli);

  const refusals = [
    ['a browser', { kind: 'browser' }],
    ['the owner token', { kind: 'owner' }],
    ['a session agent', { kind: 'agent', agentKind: 's', conversationId: 'c-1' }],
  ];
  for (const [who, principal] of refusals) {
    const refused = await call(principal);
    assert.equal(refused.statusCode, 403, who);
    assert.equal(refused.body.relays, undefined, who);
  }
  const fromAfar = await call({ kind: 'agent', agentKind: 'c' }, { socket: { remoteAddress: '192.168.7.31' } });
  assert.equal(fromAfar.statusCode, 403, 'the cli kind from another machine');
  for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-proto', 'cf-ray']) {
    const proxied = await call({ kind: 'agent', agentKind: 'c' }, { headers: { [header]: 'x' } });
    assert.equal(proxied.statusCode, 403, `through a proxy (${header})`);
  }
});

test('GET /api/remote-relays/local-list never shows a user name, password, query or fragment an older entry kept', async () => {
  const loopback = (req) => req.socket?.remoteAddress === '127.0.0.1';
  const { route, registry, values } = setup({ isTrulyLocalRequest: loopback });
  registry.add({ name: 'linux-test', url: 'https://relay-b.example.test/base', lastStatus: 'online' });
  // Stored before the address policy refused user info.
  const stored = JSON.parse(values.get(REMOTE_RELAY_SETTING_KEYS.relays));
  stored[0].url = 'https://user:made-up-secret@relay-b.example.test/base/?token=made-up#frag';
  values.set(REMOTE_RELAY_SETTING_KEYS.relays, JSON.stringify(stored));
  const listed = await callRoute(route('GET /api/remote-relays/local-list'), tagPrincipal({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }, { kind: 'agent', agentKind: 'c' }));
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(listed.body.relays.map((relay) => relay.url), ['https://relay-b.example.test/base']);
  assert.doesNotMatch(JSON.stringify(listed.body), /made-up|user|frag/);
  // And a new entry with user info is refused.
  assert.throws(() => registry.add({ name: 'lan-test', url: 'https://user:pass@relay-c.example.test' }), /No user name or password/);
});

test('GET /api/remote-relays/summary counts remotes and online ones', async () => {
  const { route, registry } = setup();
  assert.deepEqual((await callRoute(route('GET /api/remote-relays/summary'))).body, { count: 0, online: 0, localEnabled: false, browser: false });
  registry.add({ name: 'linux-test', url: 'https://relay-b.example.test', lastStatus: 'online' });
  registry.add({ name: 'win-test-2', url: 'https://relay-a.example.test', lastStatus: 'offline' });
  assert.deepEqual((await callRoute(route('GET /api/remote-relays/summary'))).body, { count: 2, online: 1, localEnabled: false, browser: false });
});

test('the summary says when this relay itself is open to its agents, with no relay paired', async () => {
  const { route } = setup();
  await callRoute(route('POST /api/settings/agent-sessions'), { body: { enabled: true } });
  assert.deepEqual((await callRoute(route('GET /api/remote-relays/summary'))).body, { count: 0, online: 0, localEnabled: true, browser: false });
});

test('the summary says when the owner lets agents use a browser linked to this relay, with no relay paired', async () => {
  let offered = true;
  const { route } = setup({ dispatcher: { browserOffered: () => offered } });
  assert.deepEqual((await callRoute(route('GET /api/remote-relays/summary'))).body, { count: 0, online: 0, localEnabled: false, browser: true });
  offered = false;
  assert.equal((await callRoute(route('GET /api/remote-relays/summary'))).body.browser, false);
  const broken = setup({ dispatcher: { browserOffered: () => { throw new Error('service down'); } } });
  assert.equal((await callRoute(broken.route('GET /api/remote-relays/summary'))).body.browser, false);
});

test('POST /api/remote-browser/call: 503 without the dispatcher; the request and its abort go to browserPeer', async () => {
  const none = setup();
  const missing = await callRoute(none.route('POST /api/remote-browser/call'), { body: { args: { op: 'status' } } });
  assert.equal(missing.statusCode, 503);
  assert.equal(missing.body.code, REMOTE_RELAY_ERROR_CODES.unsupported);
  const seen = [];
  const { route } = setup({
    dispatcher: {
      browserPeer: ({ req, inbound, signal }) => new Promise((resolve) => {
        seen.push({ body: req.body, inbound, signal });
        if (req.body.args.op === 'status') resolve({ status: 200, body: { ok: true, relay: 'relay-b', result: {} } });
        else signal.addEventListener('abort', () => resolve({ status: 200, body: { ok: false, code: 'CANCELLED' } }));
      }),
    },
  });
  const done = await callRoute(route('POST /api/remote-browser/call'), { body: { args: { op: 'status' } } });
  assert.equal(done.statusCode, 200);
  assert.equal(done.headers['cache-control'], 'no-store');
  assert.deepEqual(done.body, { ok: true, relay: 'relay-b', result: {} });
  assert.ok(seen[0].inbound, 'the inbound facts go along');
  let hangUp = null;
  const pending = callRoute(route('POST /api/remote-browser/call'), { body: { args: { op: 'dom', tab: 1 } } }, { onResponse: (res) => { hangUp = () => res.close(); } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen[1].signal.aborted, false);
  hangUp();
  const gone = await pending;
  assert.equal(seen[1].signal.aborted, true, 'the caller went away: the call is cancelled');
  assert.equal(gone.body, null, 'nothing is written to a closed request');
});

test('POST /api/remote-pipelines/call: 503 without the dispatcher; the request goes to pipelinePeer, its answer as it is', async () => {
  const none = setup();
  const missing = await callRoute(none.route('POST /api/remote-pipelines/call'), { body: { action: 'list_pipelines', args: {} } });
  assert.equal(missing.statusCode, 503);
  assert.equal(missing.body.code, REMOTE_RELAY_ERROR_CODES.unsupported);
  const seen = [];
  const { route } = setup({
    dispatcher: {
      pipelinePeer: async ({ req, inbound }) => {
        seen.push({ body: req.body, inbound });
        if (req.body.action === 'list_pipelines') return { status: 200, body: { ok: true, relay: 'relay-b', pipelines: [] } };
        if (req.body.action === 'read_run') throw new Error('engine down');
        return { status: 403, body: { ok: false, code: REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired, error: 'no grant' } };
      },
    },
  });
  const listed = await callRoute(route('POST /api/remote-pipelines/call'), { body: { action: 'list_pipelines', args: {} } });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.headers['cache-control'], 'no-store');
  assert.deepEqual(listed.body, { ok: true, relay: 'relay-b', pipelines: [] });
  assert.ok(seen[0].inbound, 'the inbound facts go along');
  const refused = await callRoute(route('POST /api/remote-pipelines/call'), { body: { action: 'run_pipeline', args: { pipeline: 'p' } } });
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.body.code, REMOTE_RELAY_ERROR_CODES.pipelineGrantRequired);
  const broken = await callRoute(route('POST /api/remote-pipelines/call'), { body: { action: 'read_run', args: { run: 'r' } } });
  assert.equal(broken.statusCode, 500);
  assert.match(broken.body.error, /^The pipeline call failed/);
});

test('POST /api/remote-pipelines/call: a calling relay that hangs up aborts the call\'s signal; nothing is written', async () => {
  let release;
  let seenSignal = null;
  const { route } = setup({
    dispatcher: {
      pipelinePeer: ({ signal }) => {
        seenSignal = signal;
        return new Promise((resolve) => { release = () => resolve({ status: 200, body: { ok: true, status: 'running' } }); });
      },
    },
  });
  let response;
  const pending = callRoute(route('POST /api/remote-pipelines/call'), { body: { action: 'run_pipeline', args: { pipeline: 'p', wait_seconds: 10 } } }, { onResponse: (res) => { response = res; } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seenSignal?.aborted, false);
  response.close();
  assert.equal(seenSignal.aborted, true);
  release();
  const gone = await pending;
  assert.equal(gone.body, null, 'nothing is written to a closed request');
});

test('pipeline file routes: 503 without the service; a current pairing\'s key, inbound on and full permission; the caller is the pairing\'s relay', async () => {
  const none = setup();
  const missing = await callRoute(none.route('POST /api/remote-pipelines/file-stat'), { body: { run: 'run_one', fileId: 'pf_1' } });
  assert.equal(missing.statusCode, 503);
  assert.equal(missing.body.code, REMOTE_RELAY_ERROR_CODES.unsupported);

  const seen = [];
  const content = Buffer.from('the bytes');
  const pipelineFileCopy = {
    async peerStat(args) {
      seen.push(['stat', args]);
      return args.fileId === 'pf_1' ? { status: 200, body: { ok: true, bytes: 9, sha256: 'a'.repeat(64), mime: 'text/plain', mtimeMs: 1 } } : { status: 404, body: { ok: false, code: 'not_found', error: 'No such file for this run' } };
    },
    async peerOpen(args) {
      seen.push(['open', args]);
      if (args.fileId !== 'pf_1') return { status: 409, body: { ok: false, code: 'changed', error: 'changed' } };
      return { status: 200, stream: opened, bytes: content.length, mime: 'text/plain' };
    },
  };
  // The opened file: what it is piped into, and whether it was closed.
  const opened = {
    piped: null,
    destroyed: false,
    listeners: {},
    pipe(dest) { this.piped = dest; return dest; },
    on(event, listener) { this.listeners[event] = listener; return this; },
    destroy() { this.destroyed = true; },
  };
  const entries = {
    'entry-full': { id: 'entry-full', relayId: 'relay-b', permission: 'full', epoch: 1 },
    'entry-prompt': { id: 'entry-prompt', relayId: 'relay-c', permission: 'prompt', epoch: 1 },
  };
  let inboundOn = true;
  const app = createMockApp();
  registerRemoteRelayRoutes(app, {
    auth: (_req, _res, next) => next(),
    registry: { get: (id) => entries[id] || null },
    pairing: {},
    remoteRelayInbound: { listRelays: () => [], inboundEnabled: () => inboundOn },
    pipelineFileCopy,
  });
  const stat = app.routes.get('POST /api/remote-pipelines/file-stat');
  const content_ = app.routes.get('GET /api/remote-pipelines/file-content');
  const peer = (entryId, extra) => tagPrincipal({ headers: {}, ...extra }, { kind: 'peer', entryId, relayId: entries[entryId]?.relayId, epoch: 1 });

  const owner = await callRoute(stat, tagPrincipal({ body: { run: 'run_one', fileId: 'pf_1' }, headers: {} }, { kind: 'owner' }));
  assert.deepEqual([owner.statusCode, owner.body.code], [403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired]);
  const stale = await callRoute(stat, tagPrincipal({ body: { run: 'run_one', fileId: 'pf_1' }, headers: {} }, { kind: 'peer', entryId: 'entry-full', relayId: 'relay-b', epoch: 0 }));
  assert.deepEqual([stale.statusCode, stale.body.code], [403, REMOTE_RELAY_ERROR_CODES.peerKeyRequired]);
  const low = await callRoute(stat, peer('entry-prompt', { body: { run: 'run_one', fileId: 'pf_1' } }));
  assert.deepEqual([low.statusCode, low.body.code, low.body.permission, low.body.needed], [403, REMOTE_RELAY_ERROR_CODES.forbidden, 'prompt', 'full']);
  inboundOn = false;
  const off = await callRoute(stat, peer('entry-full', { body: { run: 'run_one', fileId: 'pf_1' } }));
  assert.deepEqual([off.statusCode, off.body.code], [403, REMOTE_RELAY_ERROR_CODES.inboundDisabled]);
  inboundOn = true;
  assert.deepEqual(seen, [], 'no refused call reached the service');

  const ok = await callRoute(stat, peer('entry-full', { body: { run: 'run_one', fileId: 'pf_1', caller: 'relay-x' } }));
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal(ok.body.sha256, 'a'.repeat(64));
  assert.deepEqual(seen.pop(), ['stat', { caller: 'relay-b', run: 'run_one', fileId: 'pf_1', path: undefined }], 'the caller comes from the pairing, never the body');
  const gone = await callRoute(stat, peer('entry-full', { body: { run: 'run_one', fileId: 'pf_2' } }));
  assert.deepEqual([gone.statusCode, gone.body.code], [404, 'not_found']);

  const refused = await callRoute(content_, peer('entry-full', { query: { run: 'run_one', fileId: 'pf_2', sha256: 'a'.repeat(64) } }));
  assert.deepEqual([refused.statusCode, refused.body.code], [409, 'changed']);
  // The bytes: piped into the response with their length and type; the file
  // is closed when the caller goes away, the response when the read fails.
  let destroyed = false;
  const streamed = await callRoute(content_, peer('entry-full', { query: { run: 'run_one', fileId: 'pf_1', sha256: 'a'.repeat(64), path: ['x', 'y'] } }), {
    onResponse: (response) => { response.destroy = () => { destroyed = true; }; },
  });
  assert.equal(streamed.statusCode, 200);
  assert.equal(streamed.headers['content-type'], 'text/plain');
  assert.equal(streamed.headers['content-length'], String(content.length));
  assert.equal(streamed.headers['x-content-type-options'], 'nosniff');
  assert.equal(streamed.headers['cache-control'], 'no-store');
  assert.equal(opened.piped, streamed);
  assert.deepEqual(seen.pop(), ['open', { caller: 'relay-b', run: 'run_one', fileId: 'pf_1', path: '', sha256: 'a'.repeat(64) }], 'a repeated query value is no value');
  opened.listeners.error(new Error('EIO'));
  assert.equal(destroyed, true);
  streamed.close();
  assert.equal(opened.destroyed, true);
});

test('agent sessions settings: off and 600 s by default, with the slider\'s range', async () => {
  const { route } = setup();
  const read = await callRoute(route('GET /api/settings/agent-sessions'));
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.body, {
    enabled: false,
    maxWaitSeconds: 600,
    agentPromptsBeforeAsking: 30,
    schedulesListAll: false,
    loopGuard: { off: [] },
    rights: { levels: { groups: 'ask', projects: 'ask', slices: 'ask', milestones: 'ask', pipelines: 'ask' }, grants: [] },
    limits: { minWaitSeconds: 120, maxWaitSeconds: 3600, stepSeconds: 60, minAgentPrompts: 10, maxAgentPrompts: 500, agentPromptsStep: 10 },
    maxActiveSessions: 4,
  });
});

test('agent sessions settings carry the loop guard limit and revoke its off-list on the same route', async () => {
  const { route, values } = setup();
  const post = route('POST /api/settings/agent-sessions');
  values.set(REMOTE_RELAY_SETTING_KEYS.loopGuardOff, JSON.stringify({ 'c-lead': { since: '2026-11-14T10:00:00.000Z', title: 'Lead' } }));
  assert.deepEqual((await callRoute(route('GET /api/settings/agent-sessions'))).body.loopGuard, { off: [{ conversationId: 'c-lead', since: '2026-11-14T10:00:00.000Z', title: 'Lead' }] });
  const saved = await callRoute(post, { body: { agentPromptsBeforeAsking: 0, loopGuardOff: { revoke: ['c-lead'] } } });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.agentPromptsBeforeAsking, 0);
  assert.deepEqual(saved.body.loopGuard, { off: [] });
  for (const body of [{ agentPromptsBeforeAsking: 15 }, { agentPromptsBeforeAsking: '30' }, { loopGuardOff: { revoke: 'c-lead' } }]) {
    const refused = await callRoute(post, { body });
    assert.equal(refused.statusCode, 400, JSON.stringify(body));
  }
  assert.equal(values.get(REMOTE_RELAY_SETTING_KEYS.agentPromptsBeforeAsking), '0');
});

test('agent sessions settings carry the agent rights: levels, grants with titles, a level set and a grant revoked', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const repository = createRemoteRelayRepository(db);
  repository.recordUnlock('c-lead', 'right:groups', 'q-1', '2026-11-20T10:00:00.000Z');
  repository.recordUnlock('c-worker', 'right:groups', 'q-2', '2026-11-20T10:01:00.000Z');
  repository.recordUnlock('c-lead', 'right:projects', 'q-1', '2026-11-20T10:02:00.000Z');
  const titles = { 'c-lead': 'Lead', 'c-worker': 'Worker' };
  const { route, values } = setup({ repository, getConversation: (id) => (titles[id] ? { id, title: titles[id], archived: 0 } : null) });
  const post = route('POST /api/settings/agent-sessions');
  assert.deepEqual((await callRoute(route('GET /api/settings/agent-sessions'))).body.rights, {
    levels: { groups: 'ask', projects: 'ask', slices: 'ask', milestones: 'ask', pipelines: 'ask' },
    grants: [
      { conversationId: 'c-lead', title: 'Lead', right: 'projects', since: '2026-11-20T10:02:00.000Z' },
      { conversationId: 'c-worker', title: 'Worker', right: 'groups', since: '2026-11-20T10:01:00.000Z' },
      { conversationId: 'c-lead', title: 'Lead', right: 'groups', since: '2026-11-20T10:00:00.000Z' },
    ],
  }, 'only the rights Settings lists, newest first');
  const saved = await callRoute(post, { body: { rights: { levels: { groups: 'always' }, revoke: [{ conversationId: 'c-lead', right: 'groups' }] } } });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.ok, true);
  assert.deepEqual(saved.body.rights.levels, { groups: 'always', projects: 'ask', slices: 'ask', milestones: 'ask', pipelines: 'ask' });
  assert.deepEqual(saved.body.rights.grants.map((grant) => `${grant.conversationId} ${grant.right}`), ['c-lead projects', 'c-worker groups']);
  assert.equal(values.get(REMOTE_RELAY_SETTING_KEYS.agentRightLevels), JSON.stringify({ groups: 'always' }));
  for (const rights of [
    { levels: { groups: 'never' } },
    { levels: { later_right: 'always' } },
    { revoke: [{ conversationId: 'c-worker', right: 'later_right' }] },
    { revoke: [{ right: 'groups' }] },
    { levels: { groups: 'ask' }, extra: true },
    [],
  ]) {
    const refused = await callRoute(post, { body: { rights } });
    assert.equal(refused.statusCode, 400, JSON.stringify(rights));
    assert.match(refused.body.error, /rights/);
  }
  assert.equal(values.get(REMOTE_RELAY_SETTING_KEYS.agentRightLevels), JSON.stringify({ groups: 'always' }), 'a refused body stores nothing');
  assert.equal(repository.hasUnlock('c-worker', 'right:groups'), true);
  assert.equal(repository.hasUnlock('c-lead', 'right:projects'), true);
});

test('agent sessions settings are saved one field at a time and answer the whole state', async () => {
  const { route, values } = setup();
  const post = route('POST /api/settings/agent-sessions');
  const shape = (enabled, maxWaitSeconds) => ({
    ok: true,
    enabled,
    maxWaitSeconds,
    agentPromptsBeforeAsking: 30,
    schedulesListAll: false,
    loopGuard: { off: [] },
    rights: { levels: { groups: 'ask', projects: 'ask', slices: 'ask', milestones: 'ask', pipelines: 'ask' }, grants: [] },
    limits: { minWaitSeconds: 120, maxWaitSeconds: 3600, stepSeconds: 60, minAgentPrompts: 10, maxAgentPrompts: 500, agentPromptsStep: 10 },
    maxActiveSessions: 4,
  });

  const enabled = await callRoute(post, { body: { enabled: true } });
  assert.equal(enabled.statusCode, 200);
  assert.deepEqual(enabled.body, shape(true, 600));
  const longer = await callRoute(post, { body: { maxWaitSeconds: 3600 } });
  assert.deepEqual(longer.body, shape(true, 3600));
  assert.deepEqual((await callRoute(post, { body: { enabled: false, maxWaitSeconds: 120 } })).body, shape(false, 120));
  assert.deepEqual((await callRoute(post, { body: {} })).body, shape(false, 120), 'an empty body changes nothing');
  assert.equal(values.get(REMOTE_RELAY_SETTING_KEYS.agentSessionsEnabled), 'false');
  assert.equal(values.get(REMOTE_RELAY_SETTING_KEYS.maxWaitSeconds), '120');
  const { ok: _ok, ...state } = shape(false, 120);
  assert.deepEqual((await callRoute(route('GET /api/settings/agent-sessions'))).body, state);
});

test('agent sessions settings refuse what the slider and the toggle cannot produce', async () => {
  const { route, values } = setup();
  const post = route('POST /api/settings/agent-sessions');
  for (const body of [
    { enabled: 'yes' },
    { enabled: 1 },
    { maxWaitSeconds: 60 },
    { maxWaitSeconds: 3660 },
    { maxWaitSeconds: 610 },
    { maxWaitSeconds: 600.5 },
    { maxWaitSeconds: '600' },
    { maxWaitSeconds: null },
    // One bad field refuses the whole request: nothing is half-saved.
    { enabled: true, maxWaitSeconds: 5 },
  ]) {
    const refused = await callRoute(post, { body });
    assert.equal(refused.statusCode, 400, JSON.stringify(body));
    assert.equal(typeof refused.body.error, 'string');
    assert.ok(refused.body.error.length > 0);
  }
  assert.equal(values.has(REMOTE_RELAY_SETTING_KEYS.agentSessionsEnabled), false);
  assert.equal(values.has(REMOTE_RELAY_SETTING_KEYS.maxWaitSeconds), false);
});

test('POST /api/remote-relays maps the pairing outcomes to status codes', async () => {
  const { route } = setup({
    probeAnswers: {
      'https://relay-b.example.test': identity(),
      'https://relay-a.example.test': identity({ relayId: OWN_ID, name: 'win-test' }),
      'https://relay-c.example.test': new RemoteRelayError(REMOTE_RELAY_ERROR_CODES.unauthorized, 'rejected the token (401)', { status: 401 }),
    },
  });
  const add = route('POST /api/remote-relays');

  const added = await callRoute(add, { body: { url: 'https://relay-b.example.test', token: CUSTOM_TOKEN, pairBack: false } });
  assert.equal(added.statusCode, 200);
  assert.equal(added.body.ok, true);
  assert.equal(added.body.relay.name, 'linux-test');
  assert.equal('status' in added.body, false, 'the HTTP status is not echoed in the body');
  assertNoToken(added);

  const invalid = await callRoute(add, { body: { url: 'http://relay-b.example.test' } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(invalid.body.ok, false);

  const self = await callRoute(add, { body: { url: 'https://relay-a.example.test' } });
  assert.equal(self.statusCode, 400);
  assert.equal(self.body.code, 'SELF');

  const needsToken = await callRoute(add, { body: { url: 'https://relay-c.example.test' } });
  assert.equal(needsToken.statusCode, 200);
  assert.equal(needsToken.body.ok, false);
  assert.equal(needsToken.body.needsToken, true);

  const offline = await callRoute(add, { body: { url: 'https://relay-d.example.test' } });
  assert.equal(offline.statusCode, 502);
  assert.equal(offline.body.code, REMOTE_RELAY_ERROR_CODES.offline);
});

test('POST /api/remote-relays/pair answers with our identity and never echoes the token', async () => {
  const { route, registry } = setup({ probeAnswers: { 'https://relay-b.example.test': identity() } });
  const pair = route('POST /api/remote-relays/pair');
  const accepted = await callRoute(pair, {
    body: { relayId: 'relay-b-0002', name: 'linux-test', url: 'https://relay-b.example.test', protocol: 1, token: CUSTOM_TOKEN },
  });
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.body, { ok: true, relayId: OWN_ID, name: 'win-test' });
  assert.equal(registry.list()[0].token, CUSTOM_TOKEN);
  assertNoToken(accepted);

  const missing = await callRoute(pair, { body: { url: 'https://relay-b.example.test' } });
  assert.equal(missing.statusCode, 400);
  const self = await callRoute(pair, { body: { relayId: OWN_ID, url: 'https://relay-b.example.test' } });
  assert.equal(self.statusCode, 400);
});

test('self settings read and validate', async () => {
  const { route } = setup();
  assert.deepEqual((await callRoute(route('GET /api/settings/remote-relays'))).body, { publicUrl: '', inboundEnabled: true });
  const saved = await callRoute(route('POST /api/settings/remote-relays'), { body: { publicUrl: 'https://relay-a.example.test/', inboundEnabled: false } });
  assert.equal(saved.statusCode, 200);
  assert.deepEqual(saved.body, { ok: true, publicUrl: 'https://relay-a.example.test', inboundEnabled: false });
  const refused = await callRoute(route('POST /api/settings/remote-relays'), { body: { publicUrl: 'http://relay-a.example.test' } });
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.body.ok, false);
  const identityAfter = await callRoute(route('GET /api/relay/identity'));
  assert.equal(identityAfter.body.publicUrl, 'https://relay-a.example.test');
  assert.equal(identityAfter.body.remoteRelays.inbound, false);
});

test('PATCH, DELETE and check address one relay by id', async () => {
  const { route, registry } = setup({ probeAnswers: { 'https://relay-b.example.test': identity() } });
  const entry = registry.add({ name: 'relay-b.example.test', url: 'https://relay-b.example.test' });

  const patched = await callRoute(route('PATCH /api/remote-relays/:id'), { params: { id: entry.id }, body: { permission: 'read', token: CUSTOM_TOKEN } });
  assert.equal(patched.statusCode, 200);
  assert.equal(patched.body.relay.permission, 'read');
  assert.equal(patched.body.relay.tokenMode, 'custom');
  assertNoToken(patched);
  assert.equal((await callRoute(route('PATCH /api/remote-relays/:id'), { params: { id: entry.id }, body: { permission: 'root' } })).statusCode, 400);
  assert.equal((await callRoute(route('PATCH /api/remote-relays/:id'), { params: { id: 'missing' }, body: { permission: 'read' } })).statusCode, 404);

  const checked = await callRoute(route('POST /api/remote-relays/:id/check'), { params: { id: entry.id } });
  assert.equal(checked.statusCode, 200);
  assert.equal(checked.body.relay.lastStatus, 'online');
  assert.equal(checked.body.relay.name, 'linux-test');
  assertNoToken(checked);
  assert.equal((await callRoute(route('POST /api/remote-relays/:id/check'), { params: { id: 'missing' } })).statusCode, 404);

  const removed = await callRoute(route('DELETE /api/remote-relays/:id'), { params: { id: entry.id } });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(removed.body, { ok: true });
  assert.equal((await callRoute(route('DELETE /api/remote-relays/:id'), { params: { id: entry.id } })).statusCode, 404);
});

test('the tool endpoint is 503 until a dispatcher is wired', async () => {
  const { route } = setup();
  const response = await callRoute(route('POST /api/remote-relays/tool'), { body: { conversationId: 'c-1', action: 'list_relays' } });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.body, { error: 'Remote relay dispatcher unavailable' });
  assert.deepEqual((await callRoute(route('GET /api/remote-relays/inflight'), { query: { conversationId: 'c-1' } })).body, { inflight: 0 });
});

test('the tool endpoint forwards to the dispatcher and relays its answer', async () => {
  const calls = [];
  const dispatcher = {
    async dispatch(input) {
      calls.push(input);
      if (input.action === 'explode') throw new Error('dispatcher broke');
      return { status: 409, body: { ok: false, code: 'REMOTE_RELAY_LOCKED', error: 'Ask the user to mention @linux-test' } };
    },
    inflight: (conversationId) => (conversationId === 'c-1' ? 2 : 0),
  };
  const { route } = setup({ dispatcher });
  const req = { body: { conversationId: 'c-1', action: 'list_sessions' }, headers: { 'x-relay-session-id': 's-1' } };
  const response = await callRoute(route('POST /api/remote-relays/tool'), req);
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, 'REMOTE_RELAY_LOCKED');
  assert.equal(calls[0].conversationId, 'c-1');
  assert.equal(calls[0].action, 'list_sessions');
  assert.deepEqual(calls[0].args, {}, 'args default to an empty object');
  assert.equal(calls[0].req.headers['x-relay-session-id'], 's-1', 'the request is passed for the worker identity headers');

  const failed = await callRoute(route('POST /api/remote-relays/tool'), { body: { conversationId: 'c-1', action: 'explode' } });
  assert.equal(failed.statusCode, 500);

  assert.deepEqual((await callRoute(route('GET /api/remote-relays/inflight'), { query: { conversationId: 'c-1' } })).body, { inflight: 2 });
  assert.deepEqual((await callRoute(route('GET /api/remote-relays/inflight'), { query: {} })).body, { inflight: 0 });
});

test('a session\'s agent token acts for its own conversation only', async () => {
  const calls = [];
  const dispatcher = { async dispatch(input) { calls.push(input); return { status: 200, body: { ok: true } }; }, inflight: () => 0 };
  const { route } = setup({ dispatcher });
  const agentReq = (body) => tagPrincipal({ body, headers: {} }, { kind: 'agent', agentKind: 's', conversationId: 'c-own' });

  const other = await callRoute(route('POST /api/remote-relays/tool'), agentReq({ conversationId: 'c-other', action: 'list_sessions' }));
  assert.equal(other.statusCode, 403);
  assert.equal(other.body.code, 'AUTH_CONVERSATION_MISMATCH');
  assert.equal(calls.length, 0, 'nothing reaches the dispatcher');

  const own = await callRoute(route('POST /api/remote-relays/tool'), agentReq({ conversationId: 'c-own', action: 'list_sessions' }));
  assert.equal(own.statusCode, 200);
  const unnamed = await callRoute(route('POST /api/remote-relays/tool'), agentReq({ action: 'list_sessions' }));
  assert.equal(unnamed.statusCode, 200);
  assert.deepEqual(calls.map((call) => call.conversationId), ['c-own', 'c-own'], 'the token\'s conversation is the one used');
  // The same for a call that goes on to a paired relay: its origin is built
  // from the conversation the dispatcher gets.
  const toPaired = (conversationId) => agentReq({ ...(conversationId ? { conversationId } : {}), action: 'send', args: { relay: 'linux-test', session: 'conv-there', text: 'hi' } });
  assert.equal((await callRoute(route('POST /api/remote-relays/tool'), toPaired('c-other'))).body.code, 'AUTH_CONVERSATION_MISMATCH');
  assert.equal((await callRoute(route('POST /api/remote-relays/tool'), toPaired(''))).statusCode, 200);
  assert.deepEqual([calls.length, calls.at(-1).conversationId, calls.at(-1).args.relay], [3, 'c-own', 'linux-test']);
  calls.splice(2);

  // The cli token and the person name the conversation in the body.
  const cli = tagPrincipal({ body: { conversationId: 'c-any', action: 'list_sessions' }, headers: {} }, { kind: 'agent', agentKind: 'c' });
  assert.equal((await callRoute(route('POST /api/remote-relays/tool'), cli)).statusCode, 200);
  const owner = tagPrincipal({ body: { conversationId: 'c-any', action: 'list_sessions' }, headers: {} }, { kind: 'owner' });
  assert.equal((await callRoute(route('POST /api/remote-relays/tool'), owner)).statusCode, 200);
  assert.deepEqual(calls.slice(2).map((call) => call.conversationId), ['c-any', 'c-any']);
});

function toolsDb(conversations) {
  const db = new Database(':memory:');
  applySchema(db);
  const now = new Date().toISOString();
  for (const [id, toolsJson] of Object.entries(conversations)) {
    db.prepare('INSERT INTO conversations (id, title, tools_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, toolsJson, now, now);
  }
  return db;
}

test('a session that has the relay_tool off is refused it (TOOL_DISABLED); on, unset and other callers go through', async () => {
  const calls = [];
  const dispatcher = { async dispatch(input) { calls.push(input); return { status: 200, body: { ok: true } }; }, inflight: () => 0 };
  const db = toolsDb({
    'c-off': JSON.stringify({ relay_tool: false }),
    'c-on': JSON.stringify({ relay_tool: true, preview: false }),
    'c-legacy': '',
  });
  const { route } = setup({ dispatcher, db });
  const tool = route('POST /api/remote-relays/tool');
  const asSession = (conversationId, body = { action: 'list_sessions' }) => tagPrincipal({ body, headers: {} }, { kind: 'agent', agentKind: 's', conversationId });

  const off = await callRoute(tool, asSession('c-off'));
  assert.equal(off.statusCode, 403);
  assert.equal(off.body.code, 'TOOL_DISABLED');
  assert.equal(off.body.tool, 'relay_tool');
  assert.match(off.body.error, /relay_tool is switched off for this session\. The owner can turn it on in the session settings\./);
  // Every action is the relay_tool, step_result and calls to a paired relay included.
  assert.equal((await callRoute(tool, asSession('c-off', { action: 'send', args: { relay: 'linux-test', session: 's', text: 'hi' } }))).body.code, 'TOOL_DISABLED');
  assert.equal(calls.length, 0, 'nothing reaches the dispatcher');

  assert.equal((await callRoute(tool, asSession('c-on'))).statusCode, 200);
  assert.equal((await callRoute(tool, asSession('c-legacy'))).statusCode, 200);
  // The person, the cli token and a step token are not this session's tool calls.
  const owner = tagPrincipal({ body: { conversationId: 'c-off', action: 'list_sessions' }, headers: {} }, { kind: 'owner' });
  assert.equal((await callRoute(tool, owner)).statusCode, 200);
  const cli = tagPrincipal({ body: { conversationId: 'c-off', action: 'list_sessions' }, headers: {} }, { kind: 'agent', agentKind: 'c' });
  assert.equal((await callRoute(tool, cli)).statusCode, 200);
  const step = tagPrincipal({ body: { action: 'step_result', args: { relay: 'this' } }, headers: {} }, { kind: 'step', conversationId: 'c-off' });
  assert.equal((await callRoute(tool, step)).statusCode, 200);
  assert.deepEqual(calls.map((call) => call.conversationId), ['c-on', 'c-legacy', 'c-off', 'c-off', 'c-off']);

  // A paired relay never calls this route: its refusal is its own, not the switch's.
  const peer = tagPrincipal({ body: { conversationId: 'c-off', action: 'list_sessions' }, headers: { 'x-oar-remote-origin': 'relay-b-0002' } }, { kind: 'peer', entryId: 'e-b', relayId: 'relay-b-0002', epoch: 1 });
  const paired = await callRoute(tool, peer);
  assert.equal(paired.statusCode, 403);
  assert.equal(paired.body.code, REMOTE_RELAY_ERROR_CODES.forbidden);
});

test('the relay_tool switch takes effect with the next call, both ways', async () => {
  const dispatcher = { async dispatch() { return { status: 200, body: { ok: true } }; }, inflight: () => 0 };
  const db = toolsDb({ 'c-1': JSON.stringify({ relay_tool: true }) });
  const { route } = setup({ dispatcher, db });
  const call = () => callRoute(route('POST /api/remote-relays/tool'), tagPrincipal({ body: { action: 'list_relays' }, headers: {} }, { kind: 'agent', agentKind: 's', conversationId: 'c-1' }));
  const setRelayTool = (on) => db.prepare('UPDATE conversations SET tools_json = ? WHERE id = ?').run(JSON.stringify({ relay_tool: on }), 'c-1');
  assert.equal((await call()).statusCode, 200);
  setRelayTool(false);
  assert.equal((await call()).body.code, 'TOOL_DISABLED');
  setRelayTool(true);
  assert.equal((await call()).statusCode, 200);
});

test('another relay cannot call the tool: it would act for a conversation it does not host', async () => {
  const calls = [];
  const dispatcher = { async dispatch(input) { calls.push(input); return { status: 200, body: { ok: true } }; }, inflight: () => 0 };
  const { route } = setup({ dispatcher });
  const body = { conversationId: 'c-1', action: 'subscribe', args: { relay: 'this', sessions: ['all'] } };
  const byHeader = await callRoute(route('POST /api/remote-relays/tool'), { body, headers: { 'x-oar-remote-origin': 'relay-b-0002' } });
  assert.equal(byHeader.statusCode, 403);
  assert.equal(byHeader.body.code, REMOTE_RELAY_ERROR_CODES.forbidden);
  const byOrigin = await callRoute(route('POST /api/remote-relays/tool'), { body: { ...body, origin: { relayId: 'relay-b-0002', relayName: 'linux-test' } } });
  assert.equal(byOrigin.statusCode, 403);
  assert.equal(calls.length, 0);
});

test('a worker that hangs up aborts the dispatch, and nothing is written to the closed response', async () => {
  let seenSignal = null;
  let hangUp = null;
  const dispatcher = {
    async dispatch(input) {
      seenSignal = input.signal;
      hangUp();
      return { status: 200, body: { ok: true } };
    },
    inflight: () => 0,
  };
  const { route } = setup({ dispatcher });
  const response = await callRoute(
    route('POST /api/remote-relays/tool'),
    { body: { conversationId: 'c-1', action: 'wait' } },
    { onResponse: (res) => { hangUp = () => res.close(); } },
  );
  assert.equal(seenSignal.aborted, true);
  assert.equal(response.body, null, 'no answer after the hang-up');

  // A normal answer closes the response afterwards; that is not an abort.
  let normalSignal = null;
  const normal = {
    async dispatch(input) {
      normalSignal = input.signal;
      return { status: 200, body: { ok: true } };
    },
    inflight: () => 0,
  };
  const answered = await callRoute(setup({ dispatcher: normal }).route('POST /api/remote-relays/tool'), { body: { conversationId: 'c-1', action: 'wait' } });
  answered.close();
  assert.equal(normalSignal.aborted, false);
  assert.deepEqual(answered.body, { ok: true });
});

test('an inbound-only entry shows apart in GET /api/remote-relays, counts as no remote, and DELETE removes it', async () => {
  const { route, registry } = setup();
  registry.add({ name: 'linux-test', url: 'https://relay-b.example.test', token: CUSTOM_TOKEN, lastStatus: 'online' });
  const { entry: holder } = registry.upsertInboundHolder({ relayId: 'relay-c-0003', name: 'mac-test', protocol: 2 });
  const listed = await callRoute(route('GET /api/remote-relays'));
  assert.deepEqual(listed.body.relays.map((relay) => relay.name), ['linux-test']);
  assert.deepEqual(listed.body.inbound.map((relay) => [relay.id, relay.name, relay.inboundOnly, relay.url]), [[holder.id, 'mac-test', true, '']]);
  assertNoToken(listed);
  assert.deepEqual((await callRoute(route('GET /api/remote-relays/summary'))).body, { count: 1, online: 1, localEnabled: false, browser: false });
  const patched = await callRoute(route('PATCH /api/remote-relays/:id'), { params: { id: holder.id }, body: { url: 'https://relay-c.example.test' } });
  assert.equal(patched.statusCode, 409);
  const removed = await callRoute(route('DELETE /api/remote-relays/:id'), { params: { id: holder.id } });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual((await callRoute(route('GET /api/remote-relays'))).body.inbound, []);
});

// ─── Step tokens ───────────────────────────────────────────────────────

const stepReq = (body, conversationId = 'c-step') => tagPrincipal({ body, headers: {} }, { kind: 'step', conversationId, via: 'bearer' });

test('stepTokenRefusal: a step token may send step_result for this relay, and nothing else', () => {
  const result = { run: 'r-1', step: 's-1', status: 'failed' };
  // Allowed: step_result with no relay, or one naming this relay.
  for (const relay of [undefined, '', '  ', 'this', 'self', 'THIS', '@this', '@Self', ' this ']) {
    const args = relay === undefined ? result : { ...result, relay };
    assert.equal(stepTokenRefusal(stepReq({ action: 'step_result', args })), false, `relay ${JSON.stringify(relay)}`);
  }
  assert.equal(stepTokenRefusal(stepReq({ action: 'step_result' })), false, 'no args at all');
  // Refused: another relay named, or any other action.
  for (const relay of ['linux-test', '@linux-test', 'relay-b-0002', 'thisrelay', 'all']) {
    assert.equal(stepTokenRefusal(stepReq({ action: 'step_result', args: { ...result, relay } })), true, `relay ${relay}`);
  }
  assert.equal(stepTokenRefusal(stepReq({ action: 'step_result', args: { ...result, relay: { name: 'this' } } })), true, 'a relay that is no text');
  for (const action of ['list_sessions', 'send', 'run_pipeline', 'update_pipeline', 'list_pipelines', 'subscribe', 'wait', 'STEP_RESULT', '', undefined]) {
    assert.equal(stepTokenRefusal(stepReq({ action, args: { relay: 'this' } })), true, `action ${action}`);
  }
  assert.equal(stepTokenRefusal(tagPrincipal({ headers: {} }, { kind: 'step', conversationId: 'c-step' })), true, 'no body: no step_result');
  // Every other caller: not this check's business.
  assert.equal(stepTokenRefusal(tagPrincipal({ body: { action: 'send', args: { relay: 'linux-test' } }, headers: {} }, { kind: 'agent', agentKind: 's', conversationId: 'c-1' })), false);
  assert.equal(stepTokenRefusal(tagPrincipal({ body: { action: 'send' }, headers: {} }, { kind: 'owner' })), false);
  assert.equal(stepTokenRefusal({ body: { action: 'send' }, headers: {} }), false, 'an untagged request');
  assert.equal(stepTokenRefusal(null), false);
});

test('relayToolConversationOf binds a step token to its conversation like a session agent token', () => {
  assert.deepEqual(relayToolConversationOf(stepReq({ action: 'step_result' })), { conversationId: 'c-step' }, 'none named: the token\'s');
  assert.deepEqual(relayToolConversationOf(stepReq({ conversationId: 'c-step', action: 'step_result' })), { conversationId: 'c-step' });
  assert.deepEqual(relayToolConversationOf(stepReq({ conversationId: ' c-step ', action: 'step_result' })), { conversationId: 'c-step' }, 'trimmed');
  assert.equal(relayToolConversationOf(stepReq({ conversationId: 'c-other', action: 'step_result' })), null, 'another one named: refused');
  assert.equal(relayToolConversationOf(stepReq({ action: 'step_result' }, '')), null, 'a step principal without a conversation acts for none');
  // Through Object.create (a re-dispatch keeps the principal).
  assert.deepEqual(relayToolConversationOf(Object.create(stepReq({ action: 'step_result' }))), { conversationId: 'c-step' });
  // The cli token and the person still name it in the body.
  assert.deepEqual(relayToolConversationOf(tagPrincipal({ body: { conversationId: 'c-any' }, headers: {} }, { kind: 'agent', agentKind: 'c' })), { conversationId: 'c-any' });
  assert.deepEqual(relayToolConversationOf(tagPrincipal({ body: { conversationId: 'c-any' }, headers: {} }, { kind: 'owner' })), { conversationId: 'c-any' });
});

test('the tool endpoint: a step token reaches the dispatcher with step_result for its own conversation only', async () => {
  const calls = [];
  const dispatcher = { async dispatch(input) { calls.push(input); return { status: 200, body: { ok: true } }; }, inflight: () => 0 };
  const { route } = setup({ dispatcher });
  const tool = route('POST /api/remote-relays/tool');
  const result = { run: 'r-1', step: 's-1', outputs: { x: 'v' } };

  const own = await callRoute(tool, stepReq({ action: 'step_result', args: result }));
  assert.equal(own.statusCode, 200);
  const named = await callRoute(tool, stepReq({ conversationId: 'c-step', action: 'step_result', args: { ...result, relay: 'this' } }));
  assert.equal(named.statusCode, 200);
  assert.deepEqual(calls.map((call) => [call.conversationId, call.action]), [['c-step', 'step_result'], ['c-step', 'step_result']]);

  // Another action, another relay: 403 forbidden, nothing dispatched.
  for (const body of [
    { action: 'list_sessions' },
    { action: 'send', args: { relay: 'this', session: 'c-x', text: 'hi' } },
    { action: 'run_pipeline', args: { pipeline: 'chain' } },
    { action: 'step_result', args: { ...result, relay: 'linux-test' } },
  ]) {
    const refused = await callRoute(tool, stepReq(body));
    assert.equal(refused.statusCode, 403, JSON.stringify(body));
    assert.equal(refused.body.code, REMOTE_RELAY_ERROR_CODES.forbidden);
  }
  // Another conversation named: the binding refuses it.
  const other = await callRoute(tool, stepReq({ conversationId: 'c-other', action: 'step_result', args: result }));
  assert.equal(other.statusCode, 403);
  assert.equal(other.body.code, 'AUTH_CONVERSATION_MISMATCH');
  assert.equal(calls.length, 2, 'none of the refused calls reached the dispatcher');
});

test('notify goes to the bots for the session the agent token is bound to, never a session the body names', async () => {
  const calls = [];
  const dispatched = [];
  const botNotify = { async call(input) { calls.push(input); return { status: 200, body: { ok: true, sent: ['bot'] } }; } };
  const dispatcher = { async dispatch(input) { dispatched.push(input); return { status: 200, body: { ok: true } }; }, inflight: () => 0 };
  const { route } = setup({ dispatcher, botNotify });
  const agentReq = (body) => tagPrincipal({ body, headers: {} }, { kind: 'agent', agentKind: 's', conversationId: 'c-own' });

  const unnamed = await callRoute(route('POST /api/remote-relays/tool'), agentReq({ action: 'notify', args: { text: 'hi' } }));
  assert.equal(unnamed.statusCode, 200);
  const named = await callRoute(route('POST /api/remote-relays/tool'), agentReq({ conversationId: 'c-own', action: 'notify', args: { text: 'hi' } }));
  assert.equal(named.statusCode, 200);
  const other = await callRoute(route('POST /api/remote-relays/tool'), agentReq({ conversationId: 'c-other', action: 'notify', args: { text: 'hi' } }));
  assert.equal(other.body.code, 'AUTH_CONVERSATION_MISMATCH');
  assert.deepEqual(calls.map((call) => call.conversationId), ['c-own', 'c-own']);
  assert.deepEqual(calls[0].args, { text: 'hi' });
  assert.equal(dispatched.length, 0, 'notify never reaches the dispatcher');
});

test('notify is refused for an import session, as its other session actions are', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const NOW = '2026-12-12T00:00:00.000Z';
  db.prepare(`INSERT INTO conversations (id, title, sdk_session_id, status, created_at, updated_at) VALUES ('c-imp', 'Import', 'c-imp', 'active', ?, ?)`).run(NOW, NOW);
  createSessionProjectRefs({ db, selfRelayId: () => OWN_ID }).writeImport('c-imp', 'prj-draft');
  const calls = [];
  const botNotify = { async call(input) { calls.push(input); return { status: 200, body: { ok: true } }; } };
  const dispatcher = { async dispatch() { return { status: 200, body: { ok: true } }; }, inflight: () => 0 };
  const { route } = setup({ dispatcher, botNotify, db });
  const req = tagPrincipal({ body: { action: 'notify', args: { text: 'hi' } }, headers: {} }, { kind: 'agent', agentKind: 's', conversationId: 'c-imp' });
  const answer = await callRoute(route('POST /api/remote-relays/tool'), req);
  assert.equal(answer.statusCode, 403);
  assert.equal(answer.body.code, 'PROJECT_IMPORT_ONLY');
  assert.equal(calls.length, 0);
  db.close();
});
