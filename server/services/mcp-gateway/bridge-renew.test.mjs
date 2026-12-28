import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../../migrations/0077-relay-secret-description.mjs';
import { migrateMcpServers } from '../../migrations/0082-mcp-servers.mjs';
import { createMcpServerRegistry } from '../mcp-server-registry.mjs';
import { createRelaySecretService } from '../relay-secret-service.mjs';
import { BRIDGE_TOKEN_TTL_MS, mintAgentKey, mintBridgeTokenWithKey, mintGatewayTokenWithKey, verifyBridgeTokenWithKey, verifyGatewayTokenWithKey } from '../../../shared/relay-credentials.mjs';
import { startFakeMcpServer } from '../../../tests/fake-mcp-server.mjs';
import { createMcpGateway } from './gateway.mjs';
import { createMcpGatewayCore } from './downstream.mjs';

// The agy/Grok bridge's token: a one-time code swapped at /bridge/claim for
// an oarg2_ token of one session and one server, renewed at /bridge/renew
// while the session and the server still allow it.
const quiet = { info() {}, warn() {}, error() {} };

async function fixture(t) {
  const key = mintAgentKey();
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', archived INTEGER NOT NULL DEFAULT 0, tools_json TEXT);
    CREATE TABLE runtime_sessions (conversation_id TEXT PRIMARY KEY, provider_type TEXT NOT NULL DEFAULT 'github');`);
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  migrateMcpServers(db);
  const fake = await startFakeMcpServer({});
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-renew-'));
  const open = [];
  // Closed even when a step below throws, or the open server keeps the run alive.
  t.after(async () => {
    for (const gateway of open) await gateway.close();
    await fake.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  createRelaySecretService({ db }).set('DOCS_TOKEN', 'fake-docs-token-0003');
  const registry = createMcpServerRegistry({ db });
  // As the owner does it: add, Test, accept the tools, switch on.
  const core = createMcpGatewayCore({ db, logger: quiet });
  for (const name of ['docs', 'wiki']) {
    registry.create({ name, transport: 'http', url: fake.url, allowInsecure: true, auth: { secret: 'DOCS_TOKEN' } });
    await core.test(name);
    registry.acceptTools(name, registry.get(name).tools.digest);
    registry.update(name, { enabled: true });
  }
  await core.close();
  db.prepare('INSERT INTO conversations (id, tools_json) VALUES (?, ?)').run('conv-sample', JSON.stringify({ 'mcp.docs': true, 'mcp.wiki': true }));
  db.prepare('INSERT INTO runtime_sessions (conversation_id, provider_type) VALUES (?, ?)').run('conv-sample', 'gemini-plan');
  const clock = { now: Date.now() };
  const startGateway = async () => {
    const gateway = createMcpGateway({
      db, dataDir, logger: quiet, now: () => clock.now,
      verifyToken: (token) => verifyGatewayTokenWithKey(key, token, { now: clock.now }),
      mintBridgeToken: (id, server) => mintBridgeTokenWithKey(key, id, server, { now: clock.now }),
      verifyBridgeToken: (token) => verifyBridgeTokenWithKey(key, token, { now: clock.now }),
    });
    const port = await gateway.start();
    open.push(gateway);
    // A connection per request: a restarted gateway keeps the port, and a
    // pooled socket of the closed one would fail the first request.
    const post = (where, { body = {}, token = '' } = {}) => new Promise((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1', port, path: where, method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text || 'null') }));
      });
      request.on('error', reject);
      request.end(JSON.stringify(body));
    });
    const claim = (server = 'docs', code = gateway.issueBridgeCode('conv-sample', server)) => post('/bridge/claim', { body: { code, server } });
    const renew = (token) => post('/bridge/renew', { token });
    const call = (server, token) => post(`/s/${server}`, { token, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } } });
    return { gateway, port, post, claim, renew, call };
  };
  return { key, db, registry, clock, dataDir, startGateway };
}

const textOf = (answer) => (answer?.body?.result?.content || []).map((block) => block.text).join('\n');

test('a claimed token calls its own server; a renew keeps the session and the server', async (t) => {
  const { key, clock, startGateway } = await fixture(t);
  const { claim, renew, call } = await startGateway();
  const first = await claim();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(Object.keys(first.body), ['ok', 'token', 'expiresAt']);
  assert.match(first.body.token, /^oarg2_/);
  assert.match(textOf(await call('docs', first.body.token)), /hi/);
  clock.now += Math.floor(BRIDGE_TOKEN_TTL_MS * 0.8) + 2000;
  const renewed = await renew(first.body.token);
  assert.equal(renewed.status, 200, JSON.stringify(renewed.body));
  assert.notEqual(renewed.body.token, first.body.token);
  const seen = verifyBridgeTokenWithKey(key, renewed.body.token, { now: clock.now });
  assert.equal(seen.conversationId, 'conv-sample');
  assert.equal(seen.server, 'docs');
  assert.equal(renewed.body.expiresAt, seen.expiresAt);
  assert.match(textOf(await call('docs', renewed.body.token)), /hi/);
});

test('a code claims once, within 60 s, for its own server only', async (t) => {
  const { clock, startGateway } = await fixture(t);
  const { gateway, claim } = await startGateway();
  const code = gateway.issueBridgeCode('conv-sample', 'docs');
  assert.equal((await claim('docs', code)).status, 200);
  const again = await claim('docs', code);
  assert.equal(again.status, 401);
  assert.equal(again.body.code, 'BRIDGE_CODE_REFUSED');
  assert.equal((await claim('wiki', gateway.issueBridgeCode('conv-sample', 'docs'))).status, 401, 'a code for another server');
  const late = gateway.issueBridgeCode('conv-sample', 'docs');
  clock.now += 60_000;
  assert.equal((await claim('docs', late)).status, 401, 'after 60 s');
  assert.equal((await claim('docs', 'A'.repeat(43))).status, 401, 'never handed out');
});

test('an oarg2_ token opens its own server only, and oarg1_ and oarg2_ do not pass for each other', async (t) => {
  const { key, startGateway } = await fixture(t);
  const { claim, renew, call } = await startGateway();
  const { body } = await claim('docs');
  const other = await call('wiki', body.token);
  assert.equal(other.status, 401, 'docs\'s token on /s/wiki');
  const worker = mintGatewayTokenWithKey(key, 'conv-sample');
  assert.equal(verifyBridgeTokenWithKey(key, worker), null);
  assert.equal(verifyGatewayTokenWithKey(key, body.token), null);
  assert.equal((await renew(worker)).status, 401, 'a worker token does not renew');
  // A worker token relabelled oarg2_ fails the MAC (its own domain).
  const [, rest] = worker.split('oarg1_');
  const [id, exp, mac] = rest.split('.');
  assert.equal(verifyBridgeTokenWithKey(key, `oarg2_${id}.docs.${exp}.${mac}`), null);
});

test('renew is refused: an expired token, an archived session, a server off, the session toggle off', async (t) => {
  const { db, registry, clock, startGateway } = await fixture(t);
  const { claim, renew } = await startGateway();
  const expired = (await claim()).body.token;
  clock.now += BRIDGE_TOKEN_TTL_MS + 1000;
  const stale = await renew(expired);
  assert.equal(stale.status, 401);
  assert.equal(stale.body.code, 'BRIDGE_TOKEN_REFUSED');

  const forOff = (await claim()).body.token;
  registry.update('docs', { enabled: false });
  const off = await renew(forOff);
  assert.equal(off.status, 403);
  assert.deepEqual(off.body, { ok: false, code: 'BRIDGE_NOT_ALLOWED', message: 'MCP server docs is switched off in Settings → MCP servers.' });
  registry.update('docs', { enabled: true });

  const forToggle = (await claim()).body.token;
  db.prepare("UPDATE conversations SET tools_json = ? WHERE id = 'conv-sample'").run(JSON.stringify({ 'mcp.docs': false, 'mcp.wiki': true }));
  assert.equal((await renew(forToggle)).body.message, 'MCP server docs is switched off for this session.');
  db.prepare("UPDATE conversations SET tools_json = ? WHERE id = 'conv-sample'").run(JSON.stringify({ 'mcp.docs': true, 'mcp.wiki': true }));

  const forArchive = (await claim()).body.token;
  db.prepare("UPDATE conversations SET archived = 1 WHERE id = 'conv-sample'").run();
  const archived = await renew(forArchive);
  assert.equal(archived.status, 403);
  assert.equal(archived.body.message, 'This session cannot use the OAR MCP gateway.');
  assert.equal((await claim()).status, 403, 'nor does a claim go through');
});

test('a raised epoch refuses a renew even once the session or server allows it again; so does a relay restart', async (t) => {
  const { db, registry, clock, startGateway } = await fixture(t);
  const { gateway, claim, renew } = await startGateway();
  const beforeArchive = (await claim()).body.token;
  db.prepare("UPDATE conversations SET archived = 1 WHERE id = 'conv-sample'").run();
  gateway.dropConversation('conv-sample');
  db.prepare("UPDATE conversations SET archived = 0 WHERE id = 'conv-sample'").run();
  assert.equal((await renew(beforeArchive)).status, 401);

  clock.now += 5000;
  const beforeOff = (await claim()).body.token;
  registry.update('docs', { enabled: false });
  gateway.dropServer('docs');
  registry.update('docs', { enabled: true });
  assert.equal((await renew(beforeOff)).status, 401);
  clock.now += 5000;
  const fresh = (await claim()).body.token;
  assert.equal((await renew(fresh)).status, 200, 'a token after the revocation renews');

  // A server dropped while it stays on (an edit) revokes nothing.
  clock.now += 5000;
  const beforeEdit = (await claim()).body.token;
  gateway.dropServer('docs');
  assert.equal((await renew(beforeEdit)).status, 200);

  // The relay starts again: a new gateway, a new start epoch.
  clock.now += 5000;
  const beforeRestart = (await claim()).body.token;
  await gateway.close();
  clock.now += 5000;
  const restarted = await startGateway();
  const refused = await restarted.renew(beforeRestart);
  assert.equal(refused.status, 401);
  assert.equal(refused.body.code, 'BRIDGE_TOKEN_REFUSED');
});

test('the listener answers on /s/<name>, /bridge/claim and /bridge/renew only; without a bridge the bridge paths are 404', async (t) => {
  const { db, dataDir, startGateway } = await fixture(t);
  const { post } = await startGateway();
  for (const where of ['/', '/bridge', '/bridge/claim/x', '/bridge/renew?x=1', '/bridge/mint', '/s/', '/s/docs/x']) {
    assert.equal((await post(where)).status, 404, where);
  }
  const closedDir = path.join(dataDir, 'closed');
  fs.mkdirSync(closedDir);
  const closed = createMcpGateway({ db, dataDir: closedDir, verifyToken: () => null, logger: quiet });
  const port = await closed.start();
  t.after(() => closed.close());
  for (const where of ['/bridge/claim', '/bridge/renew']) {
    const response = await fetch(`http://127.0.0.1:${port}${where}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 404, where);
  }
  assert.equal(closed.issueBridgeCode('conv-sample', 'docs'), '');
});
