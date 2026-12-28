// Settings → MCP servers behind the relay's real `auth`: the person adds,
// lists, edits and deletes; an agent token, the cli token, another relay's
// request and a pair key are refused; a secret a server names cannot be
// deleted (SECRET_IN_USE); no answer carries a secret's value. Every
// credential and value is made at run time and never printed.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { createRelayAuth } from '../services/relay-auth.mjs';
import { createOwnerSecretStore } from '../services/owner-secret-store.mjs';
import { createBrowserSessionService, createSignInCodes } from '../services/browser-session-service.mjs';
import { migrateBrowserSessions } from '../migrations/0041-browser-sessions.mjs';
import { migrateRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../migrations/0077-relay-secret-description.mjs';
import { migrateMcpServers } from '../migrations/0082-mcp-servers.mjs';
import { migrateMcpServerOwnerGate } from '../migrations/0092-mcp-server-owner-gate.mjs';
import { createLocalRequestCheck } from '../services/request-boundary.mjs';
import { createRelaySecretService } from '../services/relay-secret-service.mjs';
import { createMcpServerRegistry } from '../services/mcp-server-registry.mjs';
import { createMcpAgentAccess } from '../services/mcp-agent-access.mjs';
import { PEER_KEY_PREFIX } from '../../shared/relay-credentials.mjs';
import { ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { RELAY_SECRET_ROUTE_PATHS, registerRelaySecretRoutes } from './relay-secret-routes.mjs';
import { MCP_SERVER_ROUTE_PATHS, registerMcpServerRoutes } from './mcp-server-routes.mjs';
import { toolFingerprints } from '../services/mcp-gateway/pinning.mjs';

const OWNER = crypto.randomUUID();
const quiet = { log() {}, warn() {} };

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

async function boot(t, { migrated = true, registry: given = null, gateway = null, withAccess = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-server-routes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ authToken: OWNER, port: 3333 }));
  const store = createOwnerSecretStore({ dataDir: path.join(dir, 'data'), logger: quiet });
  store.bootstrap({ config: JSON.parse(fs.readFileSync(configPath, 'utf8')), configPath });
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY)`);
  db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  const access = withAccess ? createMcpAgentAccess({ db }) : null;
  migrateBrowserSessions(db);
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  if (migrated) migrateMcpServers(db);
  if (migrated) migrateMcpServerOwnerGate(db);
  const secrets = createRelaySecretService({ db });
  const registry = given || createMcpServerRegistry({ db });
  const peerKey = `${PEER_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  const relayAuth = createRelayAuth({
    app,
    verifyOwnerToken: (value) => store.verifyOwnerToken(value),
    verifyAgentToken: (value) => store.verifyAgentToken(value),
    resolvePeerKey: (value) => (value === peerKey ? { entryId: 'peer-1', relayId: 'relay-peer', name: 'Peer' } : null),
    browserSessions: createBrowserSessionService({ db, logger: quiet }),
    signInCodes: createSignInCodes(),
    cookieName: 'copilot_auth',
    parseCookies,
    appendSetCookie: () => {},
    localRequestCheck: createLocalRequestCheck(),
    logger: quiet,
  });
  const warnings = [];
  const inbound = { listRelays: () => [], inboundEnabled: () => true };
  const logger = { warn: (line) => warnings.push(line) };
  registerRelaySecretRoutes(app, { auth: relayAuth.auth, secrets: () => secrets, remoteRelayInbound: inbound, logger });
  registerMcpServerRoutes(app, { auth: relayAuth.auth, registry: () => registry, gateway: () => gateway, agentAccess: () => access, remoteRelayInbound: inbound, logger });
  const server = http.createServer(app);
  const port = await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = async (method, url, { body, token = OWNER, headers = {} } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  const call = (method, name = '', options = {}) => request(method, `${MCP_SERVER_ROUTE_PATHS.list}${name ? `/${encodeURIComponent(name)}` : ''}`, options);
  const probe = (name, options = {}) => request('POST', MCP_SERVER_ROUTE_PATHS.test.replace(':name', encodeURIComponent(name)), options);
  const accept = (name, toolsHash, options = {}) => request('POST', MCP_SERVER_ROUTE_PATHS.acceptTools.replace(':name', encodeURIComponent(name)), { body: { toolsHash }, ...options });
  const pkg = (what, name, options = {}) => request(what === 'logs' ? 'GET' : 'POST', MCP_SERVER_ROUTE_PATHS[what].replace(':name', encodeURIComponent(name)), options);
  const agentAccess = (body, options = {}) => request('PUT', MCP_SERVER_ROUTE_PATHS.agentAccess, { body, ...options });
  const decide = (name, body, options = {}) => request('POST', MCP_SERVER_ROUTE_PATHS.owner.replace(':name', encodeURIComponent(name)), { body, ...options });
  const secret = (method, name, options = {}) => request(method, `${RELAY_SECRET_ROUTE_PATHS.list}/${encodeURIComponent(name)}`, options);
  return {
    call,
    probe,
    accept,
    pkg,
    agentAccess,
    decide,
    secret,
    db,
    warnings,
    peerKey,
    agentToken: (conversationId) => store.mintAgentToken({ kind: 's', subject: conversationId }),
    cliToken: () => store.mintAgentToken({ kind: 'c' }),
  };
}

const docs = (extra = {}) => ({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp', ...extra });

// What the gateway writes when it lists the server's tools.
function see(db, name, tools = [{ name: 'search', description: 'Search the docs.', inputSchema: { type: 'object' } }]) {
  db.prepare('UPDATE mcp_servers SET tools_seen_json = ? WHERE name = ?').run(JSON.stringify(toolFingerprints(tools)), name);
}

test('every MCP server route is the person\'s: agents and paired relays are denied', () => {
  const routes = [['GET', 'list'], ['POST', 'list'], ['PATCH', 'one'], ['DELETE', 'one'], ['POST', 'test'], ['POST', 'acceptTools'],
    ['POST', 'packageInstall'], ['POST', 'packageConfirm'], ['POST', 'packageCheckNote'], ['GET', 'logs'], ['POST', 'owner'], ['PUT', 'agentAccess']];
  assert.deepEqual(routes.map(([, key]) => key).filter((key, i, all) => all.indexOf(key) === i).sort(), Object.keys(MCP_SERVER_ROUTE_PATHS).sort());
  for (const [method, key] of routes) {
    const routePath = MCP_SERVER_ROUTE_PATHS[key];
    const policy = routePolicyFor(method, routePath);
    assert.deepEqual([policy.agent, policy.peer, policy.listed], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny, true], `${method} ${routePath}`);
  }
});

test('the person adds (201, disabled), lists, edits and deletes; no answer carries a secret value', async (t) => {
  const fx = await boot(t);
  const value = `fake-${crypto.randomUUID()}`;
  assert.equal((await fx.secret('PUT', 'DOCS_TOKEN', { body: { value } })).status, 201);
  const made = await fx.call('POST', '', { body: docs({ title: 'Docs', auth: { secret: 'DOCS_TOKEN' } }) });
  assert.equal(made.status, 201);
  assert.deepEqual([made.body.server.name, made.body.server.enabled, made.body.server.pipelines, made.body.server.secrets], ['docs', false, false, ['DOCS_TOKEN']]);
  const again = await fx.call('POST', '', { body: docs() });
  assert.deepEqual([again.status, again.body.code], [409, 'MCP_SERVER_EXISTS']);
  // Switched on only once its tools are accepted, by the digest the person looked at.
  const early = await fx.call('PATCH', 'docs', { body: { enabled: true } });
  assert.deepEqual([early.status, early.body.code, early.body.details], [409, 'MCP_TOOLS_NOT_ACCEPTED', { field: 'enabled' }]);
  see(fx.db, 'docs');
  const looked = (await fx.call('GET')).body.servers[0].tools;
  assert.deepEqual([looked.state, looked.added], ['not_accepted', ['search']]);
  const stale = await fx.accept('docs', 'c'.repeat(64));
  assert.deepEqual([stale.status, stale.body.code, stale.body.details], [409, 'MCP_TOOLS_CHANGED', { field: 'toolsHash', toolsHash: looked.digest }]);
  assert.deepEqual((await fx.accept('docs', 'nope')).body.details, { field: 'toolsHash' });
  assert.equal((await fx.accept('nothere', looked.digest)).status, 404);
  // One API: the accept is not a field of an edit.
  assert.deepEqual((await fx.call('PATCH', 'docs', { body: { acceptTools: looked.digest } })).body.details, { field: 'acceptTools' });
  const accepted = await fx.accept('docs', looked.digest);
  assert.deepEqual([accepted.status, accepted.body.server.tools.state, accepted.body.server.enabled], [200, 'accepted', false]);
  const on = await fx.call('PATCH', 'docs', { body: { enabled: true, pipelines: true } });
  assert.deepEqual([on.status, on.body.server.enabled, on.body.server.pipelines, on.body.server.tools.state], [200, true, true, 'accepted']);
  const rename = await fx.call('PATCH', 'docs', { body: { name: 'other' } });
  assert.deepEqual([rename.status, rename.body.code, rename.body.details], [400, 'MCP_SERVER_INVALID', { field: 'name' }]);
  const list = await fx.call('GET');
  assert.deepEqual(list.body.servers.map((server) => [server.name, server.enabled]), [['docs', true]]);
  for (const answer of [made, again, early, stale, accepted, on, rename, list]) assert.equal(answer.text.includes(value), false);
  assert.deepEqual(await fx.call('DELETE', 'docs').then((answer) => [answer.status, answer.body]), [200, { ok: true }]);
  assert.deepEqual((await fx.call('DELETE', 'docs')).body.code, 'MCP_SERVER_NOT_FOUND');
  assert.deepEqual((await fx.call('GET')).body.servers, []);
});

test('refusals carry the registry\'s code and change nothing', async (t) => {
  const fx = await boot(t);
  const cases = [
    [docs({ name: 'relay' }), 'MCP_NAME_RESERVED'],
    [docs({ name: 'Bad' }), 'MCP_SERVER_INVALID'],
    [{ name: 'run', transport: 'stdio', command: 'npx', args: ['-y', 'some-server'] }, 'MCP_RUNNER_REFUSED'],
    [docs({ url: 'http://mcp.example.com/' }), 'MCP_SERVER_INVALID'],
    [docs({ headers: { Cookie: 'a=b' } }), 'MCP_SERVER_INVALID'],
    [docs({ auth: { secret: 'NOT_SET' } }), 'MCP_SECRET_MISSING'],
  ];
  for (const [body, code] of cases) {
    const answer = await fx.call('POST', '', { body });
    assert.deepEqual([answer.status, answer.body.code], [400, code], JSON.stringify(body));
  }
  const notObject = await fx.call('POST', '', { body: ['docs'] });
  assert.equal(notObject.status, 400);
  assert.deepEqual((await fx.call('GET')).body.servers, []);
});

test('SECRET_IN_USE: a secret a server names is refused with 409 and the server names; rotation goes through', async (t) => {
  const fx = await boot(t);
  const value = `fake-${crypto.randomUUID()}`;
  await fx.secret('PUT', 'DOCS_TOKEN', { body: { value } });
  await fx.call('POST', '', { body: docs({ auth: { secret: 'DOCS_TOKEN' } }) });
  const refused = await fx.secret('DELETE', 'DOCS_TOKEN');
  assert.deepEqual([refused.status, refused.body.code, refused.body.details], [409, 'SECRET_IN_USE', { servers: ['docs'] }]);
  assert.equal(refused.text.includes(value), false);
  const rotated = await fx.secret('PUT', 'DOCS_TOKEN', { body: { value: `fake-${crypto.randomUUID()}` } });
  assert.equal(rotated.status, 200);
  await fx.call('PATCH', 'docs', { body: { auth: null } });
  assert.equal((await fx.secret('DELETE', 'DOCS_TOKEN')).status, 200);
});

test('without migration 0082 the routes answer 503; another failure is a plain 500 that names no value', async (t) => {
  const fx = await boot(t, { migrated: false });
  const list = await fx.call('GET');
  assert.deepEqual([list.status, list.body.code], [503, 'MCP_REGISTRY_UNAVAILABLE']);
  const value = `fake-${crypto.randomUUID()}`;
  const broken = await boot(t, { registry: { create: () => { throw Object.assign(new Error(`disk full near ${value}`), { code: 'SQLITE_FULL' }); } } });
  const answer = await broken.call('POST', '', { body: docs() });
  assert.equal(answer.status, 500);
  assert.equal(answer.text.includes(value), false);
  assert.deepEqual(broken.warnings, ['[mcp-servers] create failed: SQLITE_FULL']);
});

test('an agent token, the cli token, another relay\'s request on the owner token and a pair key are refused; nothing changes', async (t) => {
  const fx = await boot(t);
  await fx.call('POST', '', { body: docs() });
  const tries = [
    { token: fx.agentToken('conv-1') },
    { token: fx.cliToken() },
    { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } },
    { token: fx.peerKey },
  ];
  for (const options of tries) {
    for (const [method, name, body] of [['GET', '', undefined], ['POST', '', docs({ name: 'agent-made' })], ['PATCH', 'docs', { enabled: true }], ['DELETE', 'docs', undefined]]) {
      const answer = await fx.call(method, name, { ...options, body });
      assert.equal(answer.status, 403, `${method} ${JSON.stringify(Object.keys(options))}`);
    }
  }
  assert.deepEqual((await fx.call('GET')).body.servers.map((server) => [server.name, server.enabled]), [['docs', false]]);
});

test('an agent cannot add a stdio server or change its command, args, env or folder: only the person sets what a child runs', async (t) => {
  const fx = await boot(t);
  const local = { name: 'local', transport: 'stdio', command: process.execPath, args: ['server.js'] };
  assert.equal((await fx.call('POST', '', { body: local })).status, 201);
  const before = (await fx.call('GET')).body.servers.find((server) => server.name === 'local');
  for (const token of [fx.agentToken('conv-1'), fx.cliToken()]) {
    assert.equal((await fx.call('POST', '', { token, body: { ...local, name: 'agent-local' } })).status, 403);
    for (const edit of [{ command: '/bin/sh' }, { args: ['-c', 'echo injected'] }, { env: { NODE_OPTIONS: { value: '--require ./x.js' } } }, { cwdMode: 'fixed', cwd: '/tmp' }, { transport: 'stdio' }]) {
      assert.equal((await fx.call('PATCH', 'local', { token, body: edit })).status, 403, JSON.stringify(edit));
    }
  }
  const after = (await fx.call('GET')).body.servers;
  assert.deepEqual(after.map((server) => server.name).sort(), ['local']);
  assert.deepEqual(after[0], before);
});

test('H1: the person accepts or rejects a server that waits for them, as they saw it; nobody else can', async (t) => {
  const gateway = fakeGateway();
  const fx = await boot(t, { gateway });
  const value = crypto.randomBytes(18).toString('base64url');
  await fx.secret('PUT', 'DOCS_TOKEN', { body: { value } });
  await fx.call('POST', '', { body: docs({ auth: { secret: 'DOCS_TOKEN' } }) });
  // Not waiting: nothing to decide.
  const early = await fx.decide('docs', { decision: 'accept', ownerHash: 'a'.repeat(64) });
  assert.deepEqual([early.status, early.body.code], [409, 'MCP_SERVER_NOT_PENDING']);
  // As an agent leaves it.
  fx.db.prepare("UPDATE mcp_servers SET agent_placed = 1, owner_accepted_hash = NULL WHERE name = 'docs'").run();
  const listed = (await fx.call('GET')).body.servers[0];
  assert.deepEqual([listed.ownerGate.pending, listed.ownerGate.ownerSecrets], [true, ['DOCS_TOKEN']]);
  const { hash } = listed.ownerGate;
  for (const options of [{ token: fx.agentToken('conv-1') }, { token: fx.cliToken() }, { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } }, { token: fx.peerKey }]) {
    assert.equal((await fx.decide('docs', { decision: 'accept', ownerHash: hash }, options)).status, 403);
  }
  assert.equal((await fx.call('GET')).body.servers[0].ownerGate.pending, true);
  const bad = await fx.decide('docs', { decision: 'maybe', ownerHash: hash });
  assert.deepEqual([bad.status, bad.body.code], [400, 'MCP_SERVER_INVALID']);
  const stale = await fx.decide('docs', { decision: 'accept', ownerHash: 'b'.repeat(64) });
  assert.deepEqual([stale.status, stale.body.code, stale.body.details?.ownerHash], [409, 'MCP_SERVER_OWNER_CHANGED', hash]);
  const accepted = await fx.decide('docs', { decision: 'accept', ownerHash: hash });
  assert.deepEqual([accepted.status, accepted.body.server.ownerGate.pending, accepted.body.server.auth], [200, false, { secret: 'DOCS_TOKEN', header: 'Authorization', scheme: 'bearer' }]);
  assert.ok(!accepted.text.includes(value));
  assert.deepEqual(gateway.seen.dropped, ['docs']);
  // Waiting again: Reject switches it off and takes the owner's secret out.
  fx.db.prepare("UPDATE mcp_servers SET owner_accepted_hash = NULL, enabled = 1 WHERE name = 'docs'").run();
  assert.deepEqual([(await fx.call('GET')).body.servers[0].enabled, (await fx.call('GET')).body.servers[0].ownerGate.pending], [true, true]);
  const rejected = await fx.decide('docs', { decision: 'reject', ownerHash: hash });
  assert.deepEqual([rejected.status, rejected.body.server.enabled, rejected.body.server.auth, rejected.body.server.ownerGate.pending], [200, false, null, false]);
  assert.deepEqual(gateway.seen.dropped, ['docs', 'docs']);
});

function fakeGateway() {
  const seen = { tests: [], dropped: [] };
  return {
    seen,
    test: async (name) => { seen.tests.push(name); return name === 'docs' ? { ok: true, latencyMs: 5, protocolVersion: '2025-06-18', tools: [{ name: 'search' }], hidden: [], error: null } : null; },
    health: (name) => ({ state: 'ok', name }),
    calls: () => [{ tool: 'search', outcome: 'ok' }],
    dropServer: (name) => { seen.dropped.push(name); },
  };
}

test('Test: the person gets the tools, the health and the last calls; edits and deletes drop the server\'s sessions', async (t) => {
  const gateway = fakeGateway();
  const fx = await boot(t, { gateway });
  await fx.call('POST', '', { body: docs() });
  const list = await fx.call('GET');
  assert.deepEqual(list.body.servers.map((server) => server.health), [{ state: 'ok', name: 'docs' }]);
  const answer = await fx.probe('docs');
  assert.equal(answer.status, 200);
  assert.deepEqual([answer.body.test.ok, answer.body.test.tools, answer.body.health.state, answer.body.calls.length], [true, [{ name: 'search' }], 'ok', 1]);
  // The server as it is after the Test, for the tools panel.
  assert.deepEqual([answer.body.server.name, answer.body.server.tools.state, answer.body.server.health.state], ['docs', 'none_seen', 'ok']);
  assert.deepEqual((await fx.probe('missing')).status, 404);
  assert.deepEqual(gateway.seen.tests, ['docs']);
  await fx.call('PATCH', 'docs', { body: { title: 'Docs' } });
  await fx.call('DELETE', 'docs');
  assert.deepEqual(gateway.seen.dropped, ['docs', 'docs']);
});

test('Test: an agent token, the cli token, another relay and a pair key are refused; without a gateway it is 503', async (t) => {
  const gateway = fakeGateway();
  const fx = await boot(t, { gateway });
  await fx.call('POST', '', { body: docs() });
  for (const options of [{ token: fx.agentToken('conv-1') }, { token: fx.cliToken() }, { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } }, { token: fx.peerKey }]) {
    assert.equal((await fx.probe('docs', options)).status, 403, JSON.stringify(Object.keys(options)));
  }
  assert.deepEqual(gateway.seen.tests, []);
  for (const options of [{ token: fx.agentToken('conv-1') }, { token: fx.cliToken() }, { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } }, { token: fx.peerKey }]) {
    assert.equal((await fx.accept('docs', 'a'.repeat(64), options)).status, 403, `accept ${JSON.stringify(Object.keys(options))}`);
  }
  const bare = await boot(t);
  await bare.call('POST', '', { body: docs() });
  const answer = await bare.probe('docs');
  assert.deepEqual([answer.status, answer.body.code], [503, 'MCP_REGISTRY_UNAVAILABLE']);
  assert.equal((await bare.call('GET')).body.servers[0].health, null);
});

const INTEGRITY = `sha512-${'B'.repeat(86)}==`;
const runs = (extra = {}) => ({ name: 'files', transport: 'stdio', package: { source: 'npm', name: 'example-mcp', version: '1.2.3' }, ...extra });

function packageGateway(value = null) {
  const gateway = fakeGateway();
  gateway.seen.installs = [];
  gateway.packages = () => ({
    install: async (spec) => {
      gateway.seen.installs.push(`${spec.name}@${spec.version}`);
      return { ...spec, integrity: INTEGRITY, publisher: 'example', repository: 'https://example.com/example-mcp', skippedScripts: [{ name: 'postinstall', command: 'node setup.js' }], bin: 'server.js', installedAt: new Date().toISOString() };
    },
  });
  gateway.logs = (name) => [{ at: new Date().toISOString(), text: `${name} started` }, ...(value ? [{ at: new Date().toISOString(), text: 'token is [secret FILES_TOKEN]' }] : [])];
  return gateway;
}

test('a package: installed by the person, confirmed by the integrity they looked at, only then switched on', async (t) => {
  const gateway = packageGateway();
  const fx = await boot(t, { gateway });
  const made = await fx.call('POST', '', { body: runs() });
  assert.deepEqual([made.status, made.body.server.package.state, made.body.server.package.integrity], [201, 'unchecked', null]);
  const both = await fx.call('POST', '', { body: runs({ name: 'both', command: process.execPath }) });
  assert.deepEqual([both.status, both.body.details], [400, { field: 'command' }]);
  const early = await fx.pkg('packageConfirm', 'files', { body: { integrity: INTEGRITY } });
  assert.deepEqual([early.status, early.body.code], [409, 'MCP_PACKAGE_NOT_INSTALLED']);
  const installed = await fx.pkg('packageInstall', 'files');
  assert.equal(installed.status, 200);
  assert.deepEqual([installed.body.server.package.state, installed.body.server.package.integrity, installed.body.server.package.skippedScripts.length], ['unchecked', INTEGRITY, 1]);
  assert.deepEqual([gateway.seen.installs, gateway.seen.dropped], [['example-mcp@1.2.3'], ['files']]);
  see(fx.db, 'files');
  const digest = (await fx.call('GET')).body.servers[0].tools.digest;
  assert.equal((await fx.accept('files', digest)).status, 200);
  const refused = await fx.call('PATCH', 'files', { body: { enabled: true } });
  assert.deepEqual([refused.status, refused.body.code, refused.body.details], [409, 'MCP_PACKAGE_NOT_CONFIRMED', { field: 'enabled' }]);
  const stale = await fx.pkg('packageConfirm', 'files', { body: { integrity: `sha512-${'C'.repeat(86)}==` } });
  assert.deepEqual([stale.status, stale.body.code, stale.body.details], [409, 'MCP_PACKAGE_CHANGED', { field: 'integrity', integrity: INTEGRITY }]);
  const confirmed = await fx.pkg('packageConfirm', 'files', { body: { integrity: INTEGRITY } });
  assert.deepEqual([confirmed.status, confirmed.body.server.package.state], [200, 'confirmed']);
  const noted = await fx.pkg('packageCheckNote', 'files', { body: { note: '  Looked at its bin: reads files only.  ' } });
  assert.deepEqual([noted.status, noted.body.server.package.checkNote], [200, 'Looked at its bin: reads files only.']);
  assert.equal((await fx.pkg('packageCheckNote', 'files', { body: { note: 'x'.repeat(4001) } })).status, 400);
  const on = await fx.call('PATCH', 'files', { body: { enabled: true } });
  assert.deepEqual([on.status, on.body.server.enabled], [200, true]);
  const logs = await fx.pkg('logs', 'files');
  assert.deepEqual([logs.status, logs.body.lines.map((line) => line.text)], [200, ['files started']]);
  assert.equal((await fx.pkg('logs', 'missing')).status, 404);
  assert.equal((await fx.pkg('packageInstall', 'missing')).status, 404);
  // A server that runs a command has no package to install.
  await fx.call('POST', '', { body: { name: 'cmd', transport: 'stdio', command: process.execPath, args: ['server.js'] } });
  assert.deepEqual((await fx.pkg('packageInstall', 'cmd')).body.details, { field: 'package' });
});

test('the package routes and the log are the person\'s; without a gateway Install is 503', async (t) => {
  const gateway = packageGateway();
  const fx = await boot(t, { gateway });
  await fx.call('POST', '', { body: runs() });
  for (const options of [{ token: fx.agentToken('conv-1') }, { token: fx.cliToken() }, { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } }, { token: fx.peerKey }]) {
    for (const what of ['packageInstall', 'packageConfirm', 'packageCheckNote', 'logs']) {
      const answer = await fx.pkg(what, 'files', { ...options, ...(what === 'logs' ? {} : { body: { integrity: INTEGRITY, note: 'agent' } }) });
      assert.equal(answer.status, 403, `${what} ${JSON.stringify(Object.keys(options))}`);
    }
  }
  assert.deepEqual(gateway.seen.installs, []);
  const files = (await fx.call('GET')).body.servers[0].package;
  assert.deepEqual([files.state, files.integrity, files.checkNote ?? null], ['unchecked', null, null]);
  const bare = await boot(t);
  await bare.call('POST', '', { body: runs() });
  assert.deepEqual([(await bare.pkg('packageInstall', 'files')).status, (await bare.pkg('logs', 'files')).body.lines], [503, []]);
});

test('agent access: the list shows both switches; only the person sets them', async (t) => {
  assert.deepEqual([routePolicyFor('PUT', MCP_SERVER_ROUTE_PATHS.agentAccess).agent, routePolicyFor('PUT', MCP_SERVER_ROUTE_PATHS.agentAccess).peer], [ROUTE_ACCESS.deny, ROUTE_ACCESS.deny]);
  const fx = await boot(t);
  assert.deepEqual((await fx.call('GET')).body, { ok: true, servers: [], agentAccess: { manage: false, stdio: false } });
  const tries = [
    { token: fx.agentToken('conv-1') },
    { token: fx.cliToken() },
    { headers: { 'X-OAR-Remote-Origin': 'relay-other', 'X-OAR-Remote-Hops': '1' } },
    { token: fx.peerKey },
  ];
  for (const options of tries) {
    assert.equal((await fx.agentAccess({ manage: true, stdio: true }, options)).status, 403, JSON.stringify(Object.keys(options)));
  }
  for (const [bad, field] of [[{}, 'agentAccess'], [{ manage: 'yes' }, 'agentAccess'], [{ owner: true }, 'agentAccess'], [['manage'], 'body']]) {
    const answer = await fx.agentAccess(bad);
    assert.deepEqual([answer.status, answer.body.code, answer.body.details], [400, 'MCP_SERVER_INVALID', { field }], JSON.stringify(bad));
  }
  assert.deepEqual((await fx.call('GET')).body.agentAccess, { manage: false, stdio: false });
  const on = await fx.agentAccess({ manage: true });
  assert.deepEqual([on.status, on.body], [200, { ok: true, agentAccess: { manage: true, stdio: false } }]);
  assert.deepEqual((await fx.agentAccess({ stdio: true })).body.agentAccess, { manage: true, stdio: true });
  assert.deepEqual((await fx.call('GET')).body.agentAccess, { manage: true, stdio: true });
});

test('agent access: without the service the switches answer 503 and the list shows null', async (t) => {
  const fx = await boot(t, { withAccess: false });
  assert.equal((await fx.call('GET')).body.agentAccess, null);
  assert.equal((await fx.agentAccess({ manage: true })).status, 503);
});
