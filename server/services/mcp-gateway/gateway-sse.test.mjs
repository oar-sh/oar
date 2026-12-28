import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../../migrations/0077-relay-secret-description.mjs';
import { migrateMcpServers } from '../../migrations/0082-mcp-servers.mjs';
import { createMcpServerRegistry } from '../mcp-server-registry.mjs';
import { createRelaySecretService } from '../relay-secret-service.mjs';
import { mintAgentKey, mintGatewayTokenWithKey, verifyGatewayTokenWithKey } from '../../../shared/relay-credentials.mjs';
import { startFakeMcpSseServer } from '../../../tests/fake-mcp-sse-server.mjs';
import { createMcpGateway } from './gateway.mjs';
import { createMcpGatewayCore } from './downstream.mjs';

const KEY = mintAgentKey();
const SECRET = 'fake-sse-docs-token-0001';
const quiet = { info() {}, warn() {}, error() {} };

function database() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', archived INTEGER NOT NULL DEFAULT 0, tools_json TEXT);
    CREATE TABLE runtime_sessions (conversation_id TEXT PRIMARY KEY, provider_type TEXT NOT NULL DEFAULT 'github');`);
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  migrateMcpServers(db);
  db.prepare("INSERT INTO conversations (id, tools_json) VALUES ('c1', ?)").run(JSON.stringify({ 'mcp.docs': true }));
  db.prepare("INSERT INTO runtime_sessions (conversation_id, provider_type) VALUES ('c1', 'claude')").run();
  return db;
}

async function setup(t, fakeConfig = {}) {
  const db = database();
  const fake = await startFakeMcpSseServer(fakeConfig);
  t.after(() => fake.close());
  createRelaySecretService({ db }).set('DOCS_TOKEN', SECRET);
  const registry = createMcpServerRegistry({ db });
  registry.create({ name: 'docs', transport: 'sse', url: fake.url, allowInsecure: true, auth: { secret: 'DOCS_TOKEN' } });
  return { db, fake, registry };
}

const textOf = (result) => result.content.map((block) => block.text).join('\n');

// Waits for a condition, not for a time: a loaded host only makes it slower, never wrong.
async function until(check, ms = 15_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  return check();
}

test('an SSE server through the gateway: Test, accept, call; the secret goes upstream only; a dropped session ends the stream', async (t) => {
  const { db, fake, registry } = await setup(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-gw-sse-'));
  const gateway = createMcpGateway({ db, dataDir, verifyToken: (token) => verifyGatewayTokenWithKey(KEY, token), wired: ['claude'], logger: quiet });
  const port = await gateway.start();
  t.after(async () => {
    await gateway.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const tested = await gateway.test('docs');
  assert.equal(tested.ok, true, tested.error);
  assert.equal(tested.protocolVersion, '2024-11-05');
  assert.ok(tested.tools.some((tool) => tool.name === 'echo'));
  // The Test's stream is closed after it.
  assert.ok(await until(() => fake.open() === 0), `${fake.open()} streams open after the Test`);
  registry.acceptTools('docs', registry.get('docs').tools.digest);
  registry.update('docs', { enabled: true });

  let id = 0;
  const call = async (name, args = {}) => {
    id += 1;
    const response = await fetch(`http://127.0.0.1:${port}/s/docs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mintGatewayTokenWithKey(KEY, 'c1')}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    });
    return (await response.json()).result;
  };
  assert.ok(textOf(await call('echo', { text: 'hello' })).includes('<untrusted-mcp-result server="docs" tool="echo">\nhello\n</untrusted-mcp-result>'));
  assert.ok(fake.requests.some((request) => request.method === 'GET' && request.headers.authorization === `Bearer ${SECRET}`));
  const who = textOf(await call('whoami'));
  assert.ok(!who.includes(SECRET));
  assert.ok(who.includes('[secret DOCS_TOKEN]'));
  assert.equal(fake.open(), 1);
  assert.equal(gateway.openSessions(), 1);
  gateway.dropConversation('c1');
  assert.ok(await until(() => fake.open() === 0), `${fake.open()} streams open after the drop`);
});

test('an idle SSE session is closed by the sweep, and its stream with it', async (t) => {
  const { db, fake, registry } = await setup(t);
  // The sweep runs every 100 ms but reads this clock: nothing is idle until the test moves it.
  let clock = 1_000_000;
  const core = createMcpGatewayCore({ db, wired: ['claude'], logger: quiet, idleMs: 100, now: () => clock });
  t.after(() => core.close());
  await core.test('docs');
  // The Test closes its own stream; the fake server sees that a little later.
  assert.ok(await until(() => fake.open() === 0), `${fake.open()} streams open after the Test`);
  registry.acceptTools('docs', registry.get('docs').tools.digest);
  registry.update('docs', { enabled: true });
  const answer = await core.handle({ conversationId: 'c1', serverName: 'docs', message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } } });
  assert.ok(textOf(answer.body.result).includes('\nx\n'));
  assert.equal(fake.open(), 1);
  // Several sweeps pass with the clock still: the session in use stays open.
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(fake.open(), 1);
  assert.equal(core.openSessions(), 1);
  clock += 101;
  assert.ok(await until(() => core.openSessions() === 0 && fake.open() === 0), `sessions ${core.openSessions()}, streams ${fake.open()} after the idle time`);
});

test('an SSE server naming an endpoint on another host fails its Test, and nothing is POSTed', async (t) => {
  const { db, fake } = await setup(t, { endpoint: 'http://elsewhere.example.com/messages' });
  const core = createMcpGatewayCore({ db, wired: ['claude'], logger: quiet });
  t.after(() => core.close());
  const tested = await core.test('docs');
  assert.equal(tested.ok, false);
  assert.ok(tested.error);
  assert.ok(!tested.error.includes(SECRET));
  assert.ok(fake.requests.every((request) => request.method === 'GET'));
});
