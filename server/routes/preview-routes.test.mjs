import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import Database from 'better-sqlite3';
import { once } from 'node:events';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import {
  createPreviewRegistry,
  normalizePreviewsConfig,
} from '../services/preview-registry-service.mjs';
import { createMemoryPreviewStore } from '../services/preview-store.mjs';
import { applySchema } from '../db-schema.mjs';
import { createPreviewScopeResolver, registerPreviewRoutes } from './preview-routes.mjs';
import { routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { CLI_AGENT_PRINCIPAL, asAgent, asOwner, asPeer, withPrincipal } from '../services/relay-principal-test-harness.mjs';

const AUTH_TOKEN = 'test-relay-token';

function previewConfig(overrides = {}) {
  return normalizePreviewsConfig({
    enabled: true,
    publicBaseUrl: 'https://preview.example.com',
    ...overrides,
  }, { env: {}, relayPort: 3333, relayHostnames: ['relay.example.com'], reservedPorts: [4445] });
}

async function startApi({
  config = previewConfig(),
  probeCalls = [],
  workspaceRoot = '',
  cardCalls = [],
  registry = createPreviewRegistry({ config }),
  resolveConversationScope,
  db = null,
} = {}) {
  const app = express();
  app.use(express.json());
  // Stand-in for the runtime's auth middleware: same contract (bearer token or
  // 401, the request tagged with who it is), without pulling the whole server
  // runtime into a route test. `agent:<conversation>` stands for that
  // session's agent token, `agent:` for the cli one, `peer:<relay>` for a
  // paired relay signed in with its own key.
  const auth = (req, res, next) => {
    const presented = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (presented === AUTH_TOKEN) {
      asOwner(req);
      return next();
    }
    if (presented.startsWith('agent:')) {
      const conversationId = presented.slice('agent:'.length);
      if (conversationId) asAgent(req, conversationId);
      else withPrincipal(req, CLI_AGENT_PRINCIPAL);
      return next();
    }
    if (presented.startsWith('peer:')) {
      const relayId = presented.slice('peer:'.length);
      asPeer(req, { id: `entry-${relayId}`, relayId, name: 'Paired relay', url: 'https://paired.example.net' });
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized' });
  };
  registerPreviewRoutes(app, {
    auth,
    previewRegistry: registry,
    previewHealthProbe: { probeNow: (token) => { probeCalls.push(token); } },
    resolvePreviewWorkspaceRoot: () => workspaceRoot,
    recordPreviewCard: (conversationId, preview) => { cardCalls.push({ conversationId, preview }); },
    ...(resolveConversationScope ? { resolveConversationScope } : {}),
    ...(db ? { db } : {}),
  });

  const server = http.createServer(app);
  const origin = `http://127.0.0.1:${await listenOnFetchablePort(server, '127.0.0.1')}`;

  async function call(path, { method = 'GET', body, token = AUTH_TOKEN, headers = {} } = {}) {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  return {
    registry,
    call,
    probeCalls,
    async close() {
      server.closeAllConnections?.();
      server.close();
      await once(server, 'close');
    },
  };
}

test('every preview route requires the relay token', async (t) => {
  const api = await startApi();
  t.after(() => api.close());

  for (const [method, path] of [['GET', '/api/previews'], ['POST', '/api/previews'], ['DELETE', `/api/previews/${'a'.repeat(32)}`]]) {
    const response = await api.call(path, { method, token: '' });
    assert.equal(response.status, 401, `${method} ${path} must require auth`);
  }
});

test('POST publishes a port and returns the public URL', async (t) => {
  const api = await startApi();
  t.after(() => api.close());

  const created = await api.call('/api/previews', {
    method: 'POST',
    body: { conversationId: 'conv-1', port: 5173, label: 'web app' },
  });

  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
  assert.match(created.body.url, /^https:\/\/preview\.example\.com\/test_[0-9a-f]{32}\/$/);
  assert.equal(created.body.basePath, `/test_${created.body.preview.token}/`);
  assert.equal(created.body.preview.label, 'web app');
  // The card should never sit badge-less waiting for the next sweep.
  assert.deepEqual(api.probeCalls, [created.body.preview.token]);
});

test('POST rejects a missing, malformed or relay-owned port', async (t) => {
  const api = await startApi();
  t.after(() => api.close());

  for (const body of [{}, { port: 'abc' }, { port: null }]) {
    const response = await api.call('/api/previews', { method: 'POST', body });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /port/i);
  }

  const relayPort = await api.call('/api/previews', { method: 'POST', body: { port: 3333 } });
  assert.equal(relayPort.status, 400);
  assert.match(relayPort.body.error, /belongs to the relay/);
});

test('POST refuses a non-loopback target', async (t) => {
  const api = await startApi();
  t.after(() => api.close());

  const response = await api.call('/api/previews', {
    method: 'POST',
    body: { port: 8080, host: '169.254.169.254' },
  });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /not loopback/);
});

test('GET lists everything, or one conversation when filtered', async (t) => {
  const api = await startApi();
  t.after(() => api.close());

  await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5001 } });
  await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-2', port: 5002 } });

  const all = await api.call('/api/previews');
  assert.equal(all.status, 200);
  assert.equal(all.body.enabled, true);
  assert.equal(all.body.publicBaseUrl, 'https://preview.example.com');
  assert.deepEqual(all.body.previews.map((entry) => entry.targetPort), [5001, 5002]);

  const scoped = await api.call('/api/previews?conversationId=conv-2');
  assert.deepEqual(scoped.body.previews.map((entry) => entry.targetPort), [5002]);
});

test('DELETE closes a preview and is 404 the second time', async (t) => {
  const api = await startApi();
  t.after(() => api.close());

  const created = await api.call('/api/previews', { method: 'POST', body: { port: 5173 } });
  const { token } = created.body.preview;

  const closed = await api.call(`/api/previews/${token}`, { method: 'DELETE' });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.preview.token, token);
  assert.equal(api.registry.size, 0);

  const again = await api.call(`/api/previews/${token}`, { method: 'DELETE' });
  assert.equal(again.status, 404);
});

test('POST with dir publishes a static preview jailed to the workspace root', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const pathMod = await import('node:path');
  const workspace = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'route-static-'));
  t.after(() => { try { fs.rmSync(workspace, { recursive: true, force: true }); } catch {} });
  fs.mkdirSync(pathMod.join(workspace, 'dist'));
  fs.writeFileSync(pathMod.join(workspace, 'dist', 'index.html'), '<h1>hi</h1>');

  const api = await startApi({ workspaceRoot: workspace });
  t.after(() => api.close());

  const created = await api.call('/api/previews', {
    method: 'POST',
    body: { conversationId: 'conv-1', dir: './dist', label: 'built site' },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.preview.mode, 'static');
  assert.equal(created.body.preview.rootDir, fs.realpathSync(pathMod.join(workspace, 'dist')));
  // Static previews are online by definition — no badge-less wait, no probe.
  assert.equal(created.body.preview.online, true);

  const escape = await api.call('/api/previews', {
    method: 'POST',
    body: { conversationId: 'conv-1', dir: '../..' },
  });
  assert.equal(escape.status, 400);
  assert.match(escape.body.error, /workspace root/);

  const both = await api.call('/api/previews', {
    method: 'POST',
    body: { port: 5173, dir: './dist' },
  });
  assert.equal(both.status, 400);
  assert.match(both.body.error, /not both/);
});

test('every successful create offers a transcript card, with the full snapshot', async (t) => {
  const cardCalls = [];
  const api = await startApi({ cardCalls });
  t.after(() => api.close());

  const created = await api.call('/api/previews', {
    method: 'POST',
    body: { conversationId: 'conv-1', port: 5173, label: 'app' },
  });
  assert.equal(cardCalls.length, 1);
  assert.equal(cardCalls[0].conversationId, 'conv-1');
  assert.equal(cardCalls[0].preview.token, created.body.preview.token);

  // A refused create must not offer a card.
  await api.call('/api/previews', { method: 'POST', body: { port: 3333 } });
  assert.equal(cardCalls.length, 1);
});

test('a throwing card recorder does not break the create', async (t) => {
  const registryHolder = await startApi({ cardCalls: { push() { throw new Error('db down'); } } });
  t.after(() => registryHolder.close());
  const created = await registryHolder.call('/api/previews', {
    method: 'POST',
    body: { conversationId: 'conv-1', port: 5173 },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.ok, true);
});

test('POST with dir and no known workspace root is refused', async (t) => {
  const api = await startApi({ workspaceRoot: '' });
  t.after(() => api.close());
  const created = await api.call('/api/previews', { method: 'POST', body: { dir: './dist' } });
  assert.equal(created.status, 400);
  assert.match(created.body.error, /workspace root/);
});

test('a disabled lane explains itself instead of failing opaquely', async (t) => {
  const api = await startApi({ config: normalizePreviewsConfig({}, { relayPort: 3333 }) });
  t.after(() => api.close());

  const created = await api.call('/api/previews', { method: 'POST', body: { port: 5173 } });
  assert.equal(created.status, 503);
  assert.match(created.body.error, /disabled/);

  // GET still answers, so the UI can render "previews are off" rather than an error.
  const listed = await api.call('/api/previews');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.enabled, false);
  assert.deepEqual(listed.body.previews, []);
});

test('a misconfigured lane hands back its interlock errors', async (t) => {
  // publicBaseUrl on the relay's own hostname: the exact mistake that would
  // silently remove the origin boundary, so the message has to be actionable.
  const api = await startApi({
    config: previewConfig({ publicBaseUrl: 'https://relay.example.com' }),
  });
  t.after(() => api.close());

  const created = await api.call('/api/previews', { method: 'POST', body: { port: 5173 } });
  assert.equal(created.status, 503);
  assert.match(created.body.error, /failed its startup checks/);
  assert.match(created.body.details.join(' '), /different hostname than the relay/);
});

test('POST for a target this conversation already publishes returns that preview', async (t) => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const pathMod = await import('node:path');
  const workspace = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'route-static-'));
  t.after(() => { try { fs.rmSync(workspace, { recursive: true, force: true }); } catch {} });
  fs.mkdirSync(pathMod.join(workspace, 'dist'));

  const api = await startApi({ workspaceRoot: workspace });
  t.after(() => api.close());

  const first = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', dir: './dist' } });
  // Same folder spelled differently: it is the realpath that counts.
  const again = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', dir: `${workspace}/dist/` } });
  assert.equal(first.body.existing, false);
  assert.equal(again.status, 200);
  assert.equal(again.body.existing, true);
  assert.equal(again.body.url, first.body.url);
  assert.equal(api.registry.size, 1);

  const port = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5173 } });
  const portAgain = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: '5173', host: 'localhost' } });
  assert.equal(portAgain.body.existing, true);
  assert.equal(portAgain.body.preview.token, port.body.preview.token);
});

// ─── conversation scope ───────────────────────────────────────────────────────
// A request that names a conversation (the `conversationId` query, else the
// worker identity header every agent-side caller sends) only reaches that
// conversation's previews. The owner's view (neither) still covers the relay.

async function seedTwoConversations(api) {
  const own = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5001 } });
  const other = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-2', port: 5002 } });
  return { own: own.body.preview.token, other: other.body.preview.token };
}

test('GET from a conversation-bound caller lists only its own conversation', async (t) => {
  const api = await startApi();
  t.after(() => api.close());
  await seedTwoConversations(api);

  const scoped = await api.call('/api/previews', { headers: { 'x-relay-conversation-id': 'conv-1' } });
  assert.equal(scoped.status, 200);
  assert.deepEqual(scoped.body.previews.map((entry) => entry.targetPort), [5001]);
  // The lane facts a worker reads for its instruction block stay.
  assert.equal(scoped.body.enabled, true);
  assert.equal(scoped.body.publicBaseUrl, 'https://preview.example.com');

  const owner = await api.call('/api/previews');
  assert.deepEqual(owner.body.previews.map((entry) => entry.targetPort), [5001, 5002]);
});

test('DELETE in a conversation scope refuses another conversation\'s preview', async (t) => {
  const api = await startApi();
  t.after(() => api.close());
  const { other } = await seedTwoConversations(api);

  const byQuery = await api.call(`/api/previews/${other}?conversationId=conv-1`, { method: 'DELETE' });
  assert.equal(byQuery.status, 403);
  assert.match(byQuery.body.error, /belongs to another conversation/);

  const byHeader = await api.call(`/api/previews/${other}`, { method: 'DELETE', headers: { 'x-relay-conversation-id': 'conv-1' } });
  assert.equal(byHeader.status, 403);
  assert.deepEqual(api.registry.list().map((entry) => entry.targetPort), [5001, 5002]);

  // Unknown stays 404, not a refusal.
  const unknown = await api.call(`/api/previews/${'c'.repeat(32)}?conversationId=conv-1`, { method: 'DELETE' });
  assert.equal(unknown.status, 404);
});

test('DELETE in a conversation scope closes its own preview; the owner closes any', async (t) => {
  const api = await startApi();
  t.after(() => api.close());
  const { own, other } = await seedTwoConversations(api);

  const closedOwn = await api.call(`/api/previews/${own}?conversationId=conv-1`, {
    method: 'DELETE',
    headers: { 'x-relay-conversation-id': 'conv-1' },
  });
  assert.equal(closedOwn.status, 200);
  assert.equal(closedOwn.body.preview.token, own);

  const closedByOwner = await api.call(`/api/previews/${other}`, { method: 'DELETE' });
  assert.equal(closedByOwner.status, 200);
  assert.equal(api.registry.size, 0);
});

test('the conversationId query names the scope over the identity header', async (t) => {
  // The header is the worker's own session; a worker handed a row of another
  // conversation names that conversation in the query.
  const api = await startApi();
  t.after(() => api.close());
  const { other } = await seedTwoConversations(api);

  const listed = await api.call('/api/previews?conversationId=conv-2', { headers: { 'x-relay-conversation-id': 'session-1' } });
  assert.deepEqual(listed.body.previews.map((entry) => entry.targetPort), [5002]);

  const closed = await api.call(`/api/previews/${other}?conversationId=conv-2`, {
    method: 'DELETE',
    headers: { 'x-relay-conversation-id': 'session-1' },
  });
  assert.equal(closed.status, 200);
});

test('DELETE in a conversation scope refuses a stored, not yet verified preview of another conversation', async (t) => {
  // A stored folder preview whose check could not answer at the restart:
  // listed as unverified, not served, and still another conversation's.
  const store = createMemoryPreviewStore();
  const registryOptions = {
    config: previewConfig(),
    store,
    hostBootId: 'linux:boot-1',
    checkConversation: () => true,
    logger: { log() {}, warn() {}, error() {} },
  };
  const first = createPreviewRegistry({ ...registryOptions, checkStaticRoot: (rootDir) => ({ ok: true, rootDir }) });
  const { token } = first.createStatic({ conversationId: 'conv-2', rootDir: '/srv/site', label: 'site' }).preview;
  const registry = createPreviewRegistry({
    ...registryOptions,
    checkStaticRoot: () => ({ ok: false, error: 'Directory not readable (EIO)', transient: true }),
  });
  assert.equal(registry.keptCount, 1);

  const api = await startApi({ registry });
  t.after(() => api.close());

  const refused = await api.call(`/api/previews/${token}?conversationId=conv-1`, { method: 'DELETE' });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /belongs to another conversation/);
  assert.equal(registry.keptCount, 1);

  const own = await api.call(`/api/previews/${token}?conversationId=conv-2`, { method: 'DELETE' });
  assert.equal(own.status, 200);
  assert.equal(registry.keptCount, 0);
});

test('a scope named by the session id reaches the conversation it belongs to', async (t) => {
  // After a placeholder rekey the conversation is conv-1 but its session id
  // is sess-1: a tool server bound to the session, or a worker's between-turn
  // fallback, names sess-1 and must still reach conv-1's previews.
  const conversations = [{ id: 'conv-1', sdk_session_id: 'sess-1' }, { id: 'conv-2', sdk_session_id: 'sess-2' }];
  const api = await startApi({
    resolveConversationScope: createPreviewScopeResolver({
      getConversation: (id) => conversations.find((conv) => conv.id === id) || null,
      getConversationBySdkSessionId: (id) => conversations.find((conv) => conv.sdk_session_id === id) || null,
    }),
  });
  t.after(() => api.close());
  const { own, other } = await seedTwoConversations(api);
  // A preview stored under the session id is the same conversation's.
  const bySession = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'sess-1', port: 5003 } });

  for (const scope of ['sess-1', 'conv-1']) {
    const listed = await api.call(`/api/previews?conversationId=${scope}`);
    assert.deepEqual(listed.body.previews.map((entry) => entry.targetPort), [5001, 5003], scope);
  }
  const header = await api.call('/api/previews', { headers: { 'x-relay-conversation-id': 'sess-1' } });
  assert.deepEqual(header.body.previews.map((entry) => entry.targetPort), [5001, 5003]);

  const refused = await api.call(`/api/previews/${other}?conversationId=sess-1`, { method: 'DELETE' });
  assert.equal(refused.status, 403);
  const closed = await api.call(`/api/previews/${own}?conversationId=sess-1`, { method: 'DELETE' });
  assert.equal(closed.status, 200);
  const closedBySession = await api.call(`/api/previews/${bySession.body.preview.token}?conversationId=conv-1`, { method: 'DELETE' });
  assert.equal(closedBySession.status, 200);
});

test('the scope resolver keeps the named id and survives a failing lookup', () => {
  const resolve = createPreviewScopeResolver({
    getConversation: () => { throw new Error('database is locked'); },
  });
  assert.deepEqual(resolve('conv-9'), ['conv-9']);
  assert.deepEqual(resolve(''), []);
  assert.deepEqual(createPreviewScopeResolver()('conv-9'), ['conv-9']);
});

// ─── Agent tokens (agent auth §2.2: previews of the token's own conversation)

test('an agent token lists, publishes and closes its own conversation\'s previews only, whatever it names', async (t) => {
  const api = await startApi();
  t.after(() => api.close());
  const { own, other } = await seedTwoConversations(api);
  const agent = 'agent:conv-1';

  // No scope named, or the header of another session: still its own only.
  const listed = await api.call('/api/previews', { token: agent });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.previews.map((entry) => entry.targetPort), [5001]);
  const viaHeader = await api.call('/api/previews', { token: agent, headers: { 'x-relay-conversation-id': 'conv-2' } });
  assert.deepEqual(viaHeader.body.previews.map((entry) => entry.targetPort), [5001]);
  const named = await api.call('/api/previews?conversationId=conv-2', { token: agent });
  assert.equal(named.status, 403);
  assert.equal(named.body.code, 'AUTH_PERSON_REQUIRED');

  // Publishing: its own conversation by default, another one refused.
  const published = await api.call('/api/previews', { method: 'POST', token: agent, body: { port: 5003 } });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.equal(published.body.preview.conversationId, 'conv-1');
  const foreign = await api.call('/api/previews', { method: 'POST', token: agent, body: { conversationId: 'conv-2', port: 5004 } });
  assert.equal(foreign.status, 403);

  // Closing: another conversation's preview is refused even without a scope named.
  const closeOther = await api.call(`/api/previews/${other}`, { method: 'DELETE', token: agent });
  assert.equal(closeOther.status, 403);
  const closeOwn = await api.call(`/api/previews/${own}`, { method: 'DELETE', token: agent });
  assert.equal(closeOwn.status, 200);
  assert.deepEqual(api.registry.list().map((entry) => entry.targetPort).sort(), [5002, 5003]);
});

test('the cli agent token (no conversation) gets no previews; the owner keeps the relay-wide view', async (t) => {
  const api = await startApi();
  t.after(() => api.close());
  await seedTwoConversations(api);
  const cli = await api.call('/api/previews', { token: 'agent:' });
  assert.equal(cli.status, 403);
  assert.equal((await api.call('/api/previews', { method: 'POST', token: 'agent:', body: { conversationId: 'conv-1', port: 5009 } })).status, 403);
  const owner = await api.call('/api/previews');
  assert.deepEqual(owner.body.previews.map((entry) => entry.targetPort), [5001, 5002]);
});

// ─── A session's preview switch ─────────────────────────────────────────────

function toolsDb(conversations) {
  const db = new Database(':memory:');
  applySchema(db);
  const now = new Date().toISOString();
  for (const [id, toolsJson] of Object.entries(conversations)) {
    db.prepare('INSERT INTO conversations (id, title, tools_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, id, toolsJson, now, now);
  }
  return db;
}

test('a session that has the preview tool off is refused GET, POST and DELETE (TOOL_DISABLED); the owner is not', async (t) => {
  const db = toolsDb({ 'conv-1': JSON.stringify({ relay_tool: true, preview: false }), 'conv-2': JSON.stringify({ preview: true }) });
  const api = await startApi({ db });
  t.after(() => api.close());
  const { own } = await seedTwoConversations(api);
  const agent = 'agent:conv-1';

  for (const [method, path, body] of [
    ['GET', '/api/previews'],
    ['POST', '/api/previews', { port: 5003 }],
    ['DELETE', `/api/previews/${own}`],
  ]) {
    const refused = await api.call(path, { method, token: agent, ...(body ? { body } : {}) });
    assert.equal(refused.status, 403, `${method}`);
    assert.equal(refused.body.code, 'TOOL_DISABLED', `${method}`);
    assert.equal(refused.body.tool, 'preview');
    assert.match(refused.body.error, /preview tool is switched off for this session\. The owner can turn it on in the session settings\./);
  }
  assert.deepEqual(api.registry.list().map((entry) => entry.targetPort).sort(), [5001, 5002], 'nothing published or closed');

  // The other session has it on; the owner and the cli token are not held to a session's switch.
  assert.equal((await api.call('/api/previews', { token: 'agent:conv-2' })).status, 200);
  assert.equal((await api.call('/api/previews', { method: 'POST', token: 'agent:conv-2', body: { port: 5004 } })).status, 200);
  assert.equal((await api.call('/api/previews?conversationId=conv-1')).status, 200);
  assert.equal((await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5005 } })).status, 200);
  assert.equal((await api.call(`/api/previews/${own}`, { method: 'DELETE' })).status, 200);
  const cli = await api.call('/api/previews', { token: 'agent:' });
  assert.equal(cli.body.code, 'AUTH_PERSON_REQUIRED');
  // A paired relay's key gets the refusal it had, not the session's switch.
  const paired = await api.call('/api/previews', { token: 'peer:relay-b' });
  assert.equal(paired.status, 403);
  assert.equal(paired.body.code, 'AUTH_PERSON_REQUIRED');
});

test('a session from before the selection, or with the preview key unset, keeps the preview tool', async (t) => {
  const db = toolsDb({ 'conv-1': '', 'conv-2': JSON.stringify({ relay_tool: false }) });
  const api = await startApi({ db });
  t.after(() => api.close());
  for (const id of ['conv-1', 'conv-2']) {
    const published = await api.call('/api/previews', { method: 'POST', token: `agent:${id}`, body: { port: id === 'conv-1' ? 5001 : 5002 } });
    assert.equal(published.status, 200, `${id}: ${JSON.stringify(published.body)}`);
  }
});

test('the preview switch takes effect with the next request, both ways', async (t) => {
  const db = toolsDb({ 'conv-1': JSON.stringify({ preview: true }) });
  const api = await startApi({ db });
  t.after(() => api.close());
  const setPreview = (on) => db.prepare('UPDATE conversations SET tools_json = ? WHERE id = ?').run(JSON.stringify({ preview: on }), 'conv-1');
  assert.equal((await api.call('/api/previews', { token: 'agent:conv-1' })).status, 200);
  setPreview(false);
  assert.equal((await api.call('/api/previews', { token: 'agent:conv-1' })).body.code, 'TOOL_DISABLED');
  setPreview(true);
  assert.equal((await api.call('/api/previews', { token: 'agent:conv-1' })).status, 200);
});

// ─── "Maximum live previews" ────────────────────────────────────────────────

// The relay's wiring in small: the saved value in a variable (app_settings in
// the relay), read back by the registry on every create.
async function startLimitApi({ configMaxLive, saved = null, config } = {}) {
  const state = { saved, writes: [] };
  const registry = createPreviewRegistry({
    config: config || previewConfig(configMaxLive === undefined ? {} : { maxLive: configMaxLive }),
    maxLiveSetting: {
      read: () => state.saved,
      save: (maxLive) => {
        state.saved = maxLive;
        state.writes.push(maxLive);
        return { ok: true, maxLive };
      },
    },
  });
  const api = await startApi({ registry });
  return { api, state };
}

const MAX_LIVE_PATH = '/api/settings/preview-max-live';

test('GET reports the limit in force with the slider range', async (t) => {
  const { api } = await startLimitApi({ configMaxLive: 5 });
  t.after(() => api.close());
  assert.deepEqual((await api.call(MAX_LIVE_PATH)).body, { maxLive: 5, min: 0, max: 128, default: 8 });
  assert.equal((await api.call(MAX_LIVE_PATH, { token: '' })).status, 401);
});

test('GET shows a config value above the range clamped to 128 while the registry keeps it', async (t) => {
  const { api } = await startLimitApi({ configMaxLive: 300 });
  t.after(() => api.close());
  assert.equal((await api.call(MAX_LIVE_PATH)).body.maxLive, 128);
  assert.equal(api.registry.maxLive, 300);
});

test('POST stores the value, clamps it into 0..128, and applies it to the next create', async (t) => {
  const { api, state } = await startLimitApi({ configMaxLive: 1 });
  t.after(() => api.close());
  assert.equal((await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5001 } })).status, 200);
  assert.equal((await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5002 } })).status, 429);

  const saved = await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive: 2 } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body, { maxLive: 2, min: 0, max: 128, default: 8 });
  assert.equal((await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5002 } })).status, 200,
    'the raised limit applies without a restart');

  assert.equal((await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive: 500 } })).body.maxLive, 128);
  assert.equal((await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive: 0 } })).body.maxLive, 0);
  assert.equal((await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive: '6.4' } })).body.maxLive, 6);
  assert.deepEqual(state.writes, [2, 128, 0, 6]);
  assert.equal((await api.call(MAX_LIVE_PATH)).body.maxLive, 6);
});

test('POST refuses anything but a number and stores nothing', async (t) => {
  const { api, state } = await startLimitApi();
  t.after(() => api.close());
  // JSON carries no undefined, NaN or Infinity: the first is a missing field,
  // the other two arrive as null.
  const junk = [[], [7], '0x20', '1e2', '', '  ', 'plenty', null, undefined, true, false, {}, 'Infinity'];
  for (const maxLive of junk) {
    const response = await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive } });
    assert.equal(response.status, 400, JSON.stringify(maxLive));
    assert.equal(response.body.error, 'maxLive must be a number', JSON.stringify(maxLive));
  }
  assert.deepEqual(state.writes, []);
});

test('POST refuses a negative rather than saving 0, which would switch previews off', async (t) => {
  const { api, state } = await startLimitApi();
  t.after(() => api.close());
  for (const maxLive of [-5, '-5', -0.4]) {
    const response = await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive } });
    assert.equal(response.status, 400, JSON.stringify(maxLive));
    assert.equal(response.body.error, 'maxLive must be 0 or more');
  }
  assert.deepEqual(state.writes, []);
});

test('a saved 0 refuses every new preview with the no-new-previews message', async (t) => {
  const { api } = await startLimitApi();
  t.after(() => api.close());
  await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive: 0 } });
  const refused = await api.call('/api/previews', { method: 'POST', body: { conversationId: 'conv-1', port: 5001 } });
  assert.equal(refused.status, 429);
  assert.match(refused.body.error, /^No new previews: .*Settings → Previews/);
  assert.equal(api.registry.size, 0);
});

test('the limit saves while the preview lane is off and applies once it is on', async (t) => {
  const { api, state } = await startLimitApi({ config: normalizePreviewsConfig({}, { env: {}, relayPort: 3333 }) });
  t.after(() => api.close());
  const saved = await api.call(MAX_LIVE_PATH, { method: 'POST', body: { maxLive: 3 } });
  assert.equal(saved.status, 200);
  assert.deepEqual(state.writes, [3]);
  assert.equal(api.registry.maxLive, 3);
});

test('an agent token reads the limit but cannot change it', async (t) => {
  const { api, state } = await startLimitApi();
  t.after(() => api.close());
  assert.equal((await api.call(MAX_LIVE_PATH, { token: 'agent:conv-1' })).status, 200);
  for (const token of ['agent:conv-1', 'agent:']) {
    const refused = await api.call(MAX_LIVE_PATH, { method: 'POST', token, body: { maxLive: 64 } });
    assert.equal(refused.status, 403, token);
    assert.equal(refused.body.code, 'AUTH_PERSON_REQUIRED');
  }
  assert.deepEqual(state.writes, []);
  // And the relay's own auth refuses it before the route: person-only.
  assert.equal(routePolicyFor('POST', MAX_LIVE_PATH).agent, 'deny');
  assert.equal(routePolicyFor('POST', MAX_LIVE_PATH).peer, 'deny');
  assert.equal(routePolicyFor('GET', MAX_LIVE_PATH).agent, 'allow');
});

test('a paired relay\'s key cannot change the limit', async (t) => {
  const { api, state } = await startLimitApi();
  t.after(() => api.close());
  const refused = await api.call(MAX_LIVE_PATH, { method: 'POST', token: 'peer:relay-b', body: { maxLive: 64 } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'AUTH_PERSON_REQUIRED');
  assert.deepEqual(state.writes, []);
  assert.equal(api.registry.maxLive, 8, 'the limit in force is unchanged');
});
