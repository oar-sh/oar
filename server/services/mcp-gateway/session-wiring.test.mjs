// The way from Settings to a Claude session's call, with the shipped wired
// list: an HTTP server with a bearer secret is registered off and switched
// on (no accept step: all its tools pass); the session switches mcp.docs on; the
// delivery hands the worker the gateway entry; the CLI's call through that
// entry reaches the fake upstream with the bearer the gateway adds.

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
import { mcpAgentToolsRefusal, mcpOwnerToolsRefusal } from '../session-tools-service.mjs';
import { mintAgentKey, mintGatewayTokenWithKey, verifyGatewayTokenWithKey } from '../../../shared/relay-credentials.mjs';
import { startFakeMcpServer } from '../../../tests/fake-mcp-server.mjs';
import { claudeGatewayMcpServers } from '../../claude-worker/claude-mcp-servers.mjs';
import { createMcpGateway } from './gateway.mjs';
import { createMcpSessionDelivery } from './session-delivery.mjs';

const KEY = mintAgentKey();
const SECRET = 'fake-bearer-value-0002';
const quiet = { info() {}, warn() {}, error() {} };

test('registry → enable → session toggle → delivery → a call reaches the upstream with the bearer', async (t) => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', archived INTEGER NOT NULL DEFAULT 0, tools_json TEXT);
    CREATE TABLE runtime_sessions (conversation_id TEXT PRIMARY KEY, provider_type TEXT NOT NULL DEFAULT 'github');
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);`);
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  migrateMcpServers(db);
  const fake = await startFakeMcpServer();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-wire-'));
  const gateway = createMcpGateway({ db, dataDir, verifyToken: (token) => verifyGatewayTokenWithKey(KEY, token), logger: quiet });
  t.after(async () => {
    await gateway.close();
    await fake.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const port = await gateway.start();
  createRelaySecretService({ db }).set('DOCS_TOKEN', SECRET);
  const registry = createMcpServerRegistry({ db });
  const created = registry.create({ name: 'docs', transport: 'http', url: fake.url, allowInsecure: true, auth: { secret: 'DOCS_TOKEN' } });
  assert.equal(created.enabled, false, 'a server starts off');
  // As the owner does it: Test, accept the tools, then switch on.
  await gateway.test('docs');
  registry.acceptTools('docs', registry.get('docs').tools.digest);
  assert.equal(registry.update('docs', { enabled: true }).enabled, true);

  db.prepare('INSERT INTO conversations (id, tools_json) VALUES (?, ?)').run('c1', JSON.stringify({ 'mcp.docs': true }));
  db.prepare('INSERT INTO runtime_sessions (conversation_id, provider_type) VALUES (?, ?)').run('c1', 'claude');
  // The owner may switch it on for Claude; an agent of Copilot is told it is not wired.
  assert.equal(mcpOwnerToolsRefusal(db, { 'mcp.docs': true }, { providerType: 'claude' }), null);
  assert.equal(mcpAgentToolsRefusal(db, { 'mcp.docs': true }, { providerType: 'github' }).body.code, 'MCP_NOT_WIRED');
  assert.equal(mcpAgentToolsRefusal(db, { 'mcp.nope': true }, { providerType: 'claude' }).body.code, 'MCP_UNKNOWN');

  const delivered = createMcpSessionDelivery({ gateway: () => gateway, registry: () => registry, mintToken: (id) => mintGatewayTokenWithKey(KEY, id) })({
    conversationId: 'c1', providerType: 'claude', toolsJson: JSON.stringify({ 'mcp.docs': true }),
  });
  assert.equal(delivered.url, `http://127.0.0.1:${port}`);
  const entry = claudeGatewayMcpServers(delivered).docs;
  assert.equal(entry.type, 'http');
  assert.ok(!JSON.stringify(entry).includes(SECRET), 'the CLI never holds the upstream secret');

  const call = async (method, params) => {
    const response = await fetch(entry.url, { method: 'POST', headers: { 'content-type': 'application/json', ...entry.headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return (await response.json()).result;
  };
  const tools = await call('tools/list', {});
  const listed = fake.config.tools.map((tool) => tool.name).sort();
  assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), listed, 'a server switched on passes all its tools, none accepted first');
  const result = await call('tools/call', { name: 'echo', arguments: { text: 'hello' } });
  assert.match(result.content.map((block) => block.text).join('\n'), /<untrusted-mcp-result server="docs" tool="echo">\nhello\n<\/untrusted-mcp-result>/);
  assert.ok(fake.requests.some((request) => request.headers.authorization === `Bearer ${SECRET}`), 'the gateway added the bearer upstream');

  // Switched off in the session: refused at once, as a tool result.
  db.prepare('UPDATE conversations SET tools_json = ? WHERE id = ?').run('{}', 'c1');
  const refused = await call('tools/call', { name: 'echo', arguments: { text: 'again' } });
  assert.equal(refused.isError, true);
});
