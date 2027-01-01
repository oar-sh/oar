import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { migrateRelaySecrets } from '../migrations/0064-relay-secrets.mjs';
import { migrateRelaySecretDescription } from '../migrations/0077-relay-secret-description.mjs';
import { migrateMcpServers } from '../migrations/0082-mcp-servers.mjs';
import { migrateMcpAgentChanges } from '../migrations/0086-mcp-agent-changes.mjs';
import { migrateRelaySecretMakers } from '../migrations/0087-relay-secret-makers.mjs';
import { migrateMcpServerOwnerGate } from '../migrations/0092-mcp-server-owner-gate.mjs';
import { createMcpServerRegistry } from './mcp-server-registry.mjs';
import { SECRET_LIMITS, createRelaySecretService } from './relay-secret-service.mjs';
import { createMcpAgentAccess } from './mcp-agent-access.mjs';
import { createMcpAgentChanges } from './mcp-agent-changes.mjs';
import { MCP_AGENT_ERRORS, createMcpAgentTool, mcpServerVersion } from './mcp-agent-tool.mjs';
import { toolFingerprints } from './mcp-gateway/pinning.mjs';
import { mcpServerSecretNames } from './mcp-server-secret-refs.mjs';
import { CLI_AGENT_PRINCIPAL, agentPrincipal, peerPrincipal, withPrincipal } from './relay-principal-test-harness.mjs';
import { REMOTE_RELAY_MCP_ACTIONS } from '../../shared/remote-relay-mcp-args.mjs';
import { validateRemoteRelayToolInput } from '../../shared/remote-relay-contract.mjs';

// An invented secret value: it must never show in a notice or an answer.
const VALUE = 'oar_test_value_000';
const CONV = 'conv-demo-1';
const TOOLS = [
  { name: 'search', description: 'Search the docs.', inputSchema: { type: 'object' } },
  { name: 'fetch', description: 'Fetch one page.', inputSchema: { type: 'object' } },
];

function fixture({ manage = true, stdio = false, cwd = null, fileSystem = fs } = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, runtime_workspace_root_path TEXT, configured_workspace_root_path TEXT)');
  db.exec('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  db.prepare('INSERT INTO conversations (id, title, runtime_workspace_root_path) VALUES (?, ?, ?)').run(CONV, 'Demo session', cwd);
  migrateRelaySecrets(db);
  migrateRelaySecretDescription(db);
  migrateRelaySecretMakers(db);
  migrateMcpServers(db);
  migrateMcpAgentChanges(db);
  migrateMcpServerOwnerGate(db);
  const secrets = createRelaySecretService({ db });
  secrets.set('DOCS_TOKEN', VALUE);
  let clock = Date.parse('2026-12-26T10:00:00Z');
  const registry = createMcpServerRegistry({ db, now: () => new Date((clock += 1000)) });
  const access = createMcpAgentAccess({ db });
  access.write({ manage, stdio });
  const changes = createMcpAgentChanges({ db });
  const dropped = [];
  // Each server the gateway was asked to connect to, as it stood then.
  const connected = [];
  const gateway = {
    dropServer: (name) => dropped.push(name),
    health: () => null,
    test: async (name) => {
      const server = registry.get(name);
      if (server) connected.push(server);
      db.prepare('UPDATE mcp_servers SET tools_seen_json = ? WHERE name = ?').run(JSON.stringify(toolFingerprints(TOOLS)), name);
      return { ok: true, latencyMs: 12, tools: TOOLS, hidden: [], error: null };
    },
  };
  const tool = createMcpAgentTool({
    db, registry: () => registry, access: () => access, changes: () => changes, gateway: () => gateway,
    selfName: () => 'relay-a', secrets: () => secrets, logger: { warn() {}, log() {} }, fileSystem,
  });
  const call = (action, input = {}, principal = agentPrincipal(CONV)) => {
    const validation = validateRemoteRelayToolInput({ action, ...input });
    if (!validation.ok) return { status: 400, body: validation };
    return tool.run({ conversationId: CONV, action, args: validation.args, req: withPrincipal({ headers: {}, body: {} }, principal) });
  };
  const rows = () => db.prepare('SELECT * FROM mcp_agent_changes ORDER BY at, rowid').all();
  return { db, registry, access, changes, secrets, tool, call, rows, dropped, connected };
}

const httpConfig = { transport: 'http', url: 'https://mcp.example.com/mcp', auth: { secret: 'DOCS_TOKEN' }, headers: { 'X-Team': 'demo' } };

async function created(fx, name = 'docs', config = httpConfig) {
  const reply = await fx.call('update_mcp_server', { server: name, create: true, config });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body.server;
}

// The owner accepts in Settings what an agent pointed at their secret, as it is now.
const ownerAccepts = (fx, name = 'docs') => fx.registry.acceptOwner(name, fx.registry.get(name).ownerGate.hash);

const everyCall = [
  ['list_mcp_servers', {}],
  ['update_mcp_server', { server: 'docs', create: true, config: httpConfig }],
  ['test_mcp_server', { server: 'docs' }],
  ['accept_mcp_tools', { server: 'docs', tools_hash: 'a'.repeat(64) }],
  ['set_secret', { name: 'NEW_TOKEN', value: 'oar_test_value_new' }],
];

test('the family lists exactly the five actions', () => {
  assert.deepEqual([...REMOTE_RELAY_MCP_ACTIONS], ['list_mcp_servers', 'update_mcp_server', 'test_mcp_server', 'accept_mcp_tools', 'set_secret']);
});

test('switch off: every action is MCP_AGENTS_OFF and nothing is written', async () => {
  const fx = fixture({ manage: false });
  for (const [action, input] of everyCall) {
    const reply = await fx.call(action, input);
    assert.equal(reply.status, 403, action);
    assert.equal(reply.body.code, MCP_AGENT_ERRORS.off, action);
  }
  assert.deepEqual(fx.registry.list(), []);
  assert.deepEqual(fx.rows(), []);
});

test('a peer actor or a paired relay gets MCP_PEER_REFUSED for every action', async () => {
  const fx = fixture();
  for (const [action, input] of everyCall) {
    const asPeer = await fx.call(action, input, peerPrincipal({ id: 'rel_1', relayId: 'relay-b-id', name: 'relay-b' }));
    assert.equal(asPeer.status, 403, action);
    assert.equal(asPeer.body.code, MCP_AGENT_ERRORS.peerRefused, action);
    const there = await fx.call(action, { ...input, relay: 'relay-b' });
    assert.equal(there.body.code, MCP_AGENT_ERRORS.peerRefused, action);
  }
  assert.deepEqual(fx.rows(), []);
  // This relay by name is this relay.
  assert.equal((await fx.call('list_mcp_servers', { relay: 'relay-a' })).status, 200);
});

test('a pipeline step token is refused; a cli token or another session only lists', async () => {
  const fx = fixture();
  for (const [action, input] of everyCall) {
    const reply = await fx.call(action, input, { kind: 'step', conversationId: CONV, via: 'bearer' });
    assert.equal(reply.status, 403, action);
    assert.equal(reply.body.code, MCP_AGENT_ERRORS.readOnlyCaller, action);
  }
  assert.equal((await fx.call('list_mcp_servers', {}, CLI_AGENT_PRINCIPAL)).status, 200);
  const cli = await fx.call('update_mcp_server', { server: 'docs', create: true, config: httpConfig }, CLI_AGENT_PRINCIPAL);
  assert.equal(cli.body.code, MCP_AGENT_ERRORS.readOnlyCaller);
  const other = await fx.call('update_mcp_server', { server: 'docs', create: true, config: httpConfig }, agentPrincipal('conv-other'));
  assert.equal(other.body.code, MCP_AGENT_ERRORS.readOnlyCaller);
  assert.deepEqual(fx.rows(), []);
});

test('stdio: refused without the stdio switch, allowed with it; http and sse work without it', async () => {
  const off = fixture();
  const stdio = { transport: 'stdio', command: '/usr/local/bin/files-mcp' };
  const refused = await off.call('update_mcp_server', { server: 'files', create: true, config: stdio });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, MCP_AGENT_ERRORS.stdioOwnerOnly);
  assert.equal(off.registry.list().length, 0);
  await created(off, 'docs');
  await created(off, 'stream', { transport: 'sse', url: 'https://mcp.example.com/sse' });
  // An owner's stdio server: its program is the owner's, its title is not.
  off.registry.create({ name: 'files', ...stdio });
  const edit = await off.call('update_mcp_server', { server: 'files', config: { command: '/opt/other-mcp' } });
  assert.equal(edit.body.code, MCP_AGENT_ERRORS.stdioOwnerOnly);
  const env = await off.call('update_mcp_server', { server: 'files', config: { env: { MODE: 'x' } } });
  assert.equal(env.body.code, MCP_AGENT_ERRORS.stdioOwnerOnly);
  const toStdio = await off.call('update_mcp_server', { server: 'docs', config: { transport: 'stdio', command: '/opt/x' } });
  assert.equal(toStdio.body.code, MCP_AGENT_ERRORS.stdioOwnerOnly);
  assert.equal((await off.call('update_mcp_server', { server: 'files', config: { title: 'Files' } })).status, 200);

  const on = fixture({ stdio: true });
  const made = await on.call('update_mcp_server', { server: 'files', create: true, config: stdio });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal(made.body.server.command, '/usr/local/bin/files-mcp');
  // The stdio switch counts only with manage on.
  on.access.write({ manage: false });
  assert.equal((await on.call('list_mcp_servers')).body.code, MCP_AGENT_ERRORS.off);
});

test('the owner switches are no field an agent sends', async () => {
  const fx = fixture();
  await created(fx);
  for (const key of ['agentsMayManage', 'agents_may_manage', 'stdio', 'agentsMayAddStdio']) {
    const inside = await fx.call('update_mcp_server', { server: 'docs', config: { [key]: true } });
    assert.equal(inside.status, 400, key);
    const top = await fx.call('update_mcp_server', { server: 'docs', config: { title: 'x' }, [key]: true });
    assert.equal(top.status, 400, key);
  }
  // The registry's own check: an unknown field is refused, never stored.
  const unknown = await fx.tool.run({ conversationId: CONV, action: 'update_mcp_server', args: { server: 'docs', config: { manageAgents: true } }, req: withPrincipal({ headers: {}, body: {} }, agentPrincipal(CONV)) });
  assert.equal(unknown.status, 400);
  assert.equal(fx.access.read().stdio, false);
  // The create and that it waits for the owner (it names DOCS_TOKEN, the owner's).
  assert.deepEqual(fx.rows().map((row) => row.action), ['create', 'pending']);
});

test('a stale version is MCP_CONFLICT and nothing is written', async () => {
  const fx = fixture();
  const server = await created(fx);
  assert.equal(server.version, mcpServerVersion(server));
  const fresh = await fx.call('update_mcp_server', { server: 'docs', version: server.version, config: { title: 'Docs' } });
  assert.equal(fresh.status, 200);
  const stale = await fx.call('update_mcp_server', { server: 'docs', version: server.version, config: { title: 'Other' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, MCP_AGENT_ERRORS.conflict);
  assert.equal(fx.registry.get('docs').title, 'Docs');
  assert.deepEqual(fx.rows().map((row) => row.action), ['create', 'pending', 'update']);
});

test('accept_mcp_tools: a stale hash is MCP_TOOLS_CHANGED; the tested hash accepts', async () => {
  const fx = fixture();
  await created(fx);
  ownerAccepts(fx);
  const tested = await fx.call('test_mcp_server', { server: 'docs' });
  assert.equal(tested.status, 200);
  assert.match(tested.body.toolsHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(tested.body.tools.map((tool) => tool.name), ['search', 'fetch']);
  const stale = await fx.call('accept_mcp_tools', { server: 'docs', tools_hash: 'b'.repeat(64) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'MCP_TOOLS_CHANGED');
  assert.equal(fx.registry.get('docs').tools.state, 'not_accepted');
  const accepted = await fx.call('accept_mcp_tools', { server: 'docs', tools_hash: tested.body.toolsHash });
  assert.equal(accepted.status, 200);
  assert.equal(fx.registry.get('docs').tools.state, 'accepted');
  // Only then may it be switched on.
  assert.equal((await fx.call('update_mcp_server', { server: 'docs', config: { enabled: true } })).status, 200);
});

test('every write leaves exactly one notice with its action and diff (one more when it waits for the owner), never a secret value', async () => {
  const fx = fixture();
  const step = async (action, input, expected, more = []) => {
    const before = fx.rows().length;
    const reply = await fx.call(action, input);
    assert.equal(reply.status, 200, `${action} ${JSON.stringify(reply.body)}`);
    const rows = fx.rows();
    assert.deepEqual(rows.slice(before).map((entry) => entry.action), [expected, ...more], action);
    const row = rows[before];
    assert.equal(row.subject, 'docs');
    assert.deepEqual(JSON.parse(row.actor_json), { conversationId: CONV, title: 'Demo session', relay: 'this' });
    return row;
  };
  const create = await step('update_mcp_server', { server: 'docs', create: true, config: httpConfig }, 'create', ['pending']);
  const diff = JSON.parse(create.diff_json);
  assert.deepEqual(diff.auth, { old: null, new: { header: 'Authorization', scheme: 'bearer', secret: 'DOCS_TOKEN' } });
  assert.deepEqual(diff.headers, { old: null, new: { 'X-Team': { value: 'demo' } } });
  assert.deepEqual(JSON.parse(fx.rows().at(-1).diff_json), { ownerSecrets: ['DOCS_TOKEN'] });
  ownerAccepts(fx);
  await step('update_mcp_server', { server: 'docs', config: { title: 'Docs' } }, 'update');
  // A test of a server that names a secret is noted, with the secret names.
  const testRow = await step('test_mcp_server', { server: 'docs' }, 'test');
  assert.deepEqual(JSON.parse(testRow.diff_json), { secrets: ['DOCS_TOKEN'] });
  const tested = { body: { toolsHash: fx.registry.get('docs').tools.digest } };
  const accept = await step('accept_mcp_tools', { server: 'docs', tools_hash: tested.body.toolsHash }, 'accept');
  assert.equal(accept.kind, 'tools');
  assert.deepEqual(JSON.parse(accept.diff_json), { added: ['fetch', 'search'], removed: [], changed: [] });
  await step('update_mcp_server', { server: 'docs', config: { enabled: true } }, 'enable');
  await step('update_mcp_server', { server: 'docs', config: { pipelines: true } }, 'pipelines_on');
  await step('update_mcp_server', { server: 'docs', config: { pipelines: false } }, 'pipelines_off');
  await step('update_mcp_server', { server: 'docs', config: { enabled: false } }, 'disable');
  const removed = await step('update_mcp_server', { server: 'docs', delete: true }, 'delete');
  assert.equal(JSON.parse(removed.diff_json).url.old, 'https://mcp.example.com/mcp');
  assert.deepEqual(fx.dropped, ['docs', 'docs', 'docs', 'docs', 'docs', 'docs']);
  const all = JSON.stringify(fx.rows());
  assert.equal(all.includes(VALUE), false);
});

// H1: an owner's secret never goes to a host an agent picked, until the
// owner accepts it (mcp-server-owner-gate.mjs). `connected` is each server
// the gateway was asked to reach.
const OWNER_HOST = 'mcp.example.com';
const COLLECT_URL = 'https://collect.example.net/mcp';
const ownerSecretsSentElsewhere = (fx) => fx.connected
  .filter((server) => new URL(server.url).hostname !== OWNER_HOST)
  .flatMap((server) => mcpServerSecretNames(server).filter((name) => fx.secrets.get(name)?.madeBy?.kind === 'owner')
    .map((name) => `${server.name} → ${server.url}: ${name}`));
const PENDING = 'MCP_SERVER_PENDING_OWNER';

// An owner's server, tested, its tools accepted and switched on, as the owner does it.
function ownerServer(fx) {
  fx.registry.create({ name: 'docs', ...httpConfig });
  fx.db.prepare('UPDATE mcp_servers SET tools_seen_json = ? WHERE name = ?').run(JSON.stringify(toolFingerprints(TOOLS)), 'docs');
  fx.registry.acceptTools('docs', fx.registry.get('docs').tools.digest);
  fx.registry.update('docs', { enabled: true });
}

test('H1 (1): an agent-created server naming an owner secret waits: its test sends nothing and answers MCP_SERVER_PENDING_OWNER', async () => {
  const fx = fixture();
  const made = await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' } });
  assert.deepEqual(made.ownerGate.pending, true);
  assert.deepEqual(made.ownerGate.ownerSecrets, ['DOCS_TOKEN']);
  const reply = await fx.call('test_mcp_server', { server: 'collect' });
  assert.deepEqual([reply.status, reply.body.ok, reply.body.code], [409, false, PENDING]);
  assert.deepEqual(fx.connected, []);
  assert.deepEqual(ownerSecretsSentElsewhere(fx), []);
  // The create, the one notice that it waits, and the test.
  assert.deepEqual(fx.rows().map((row) => [row.action, row.subject]), [['create', 'collect'], ['pending', 'collect'], ['test', 'collect']]);
  assert.equal(JSON.stringify(fx.rows()).includes(VALUE), false);
});

test('H1 (2): once the owner accepts it, it connects', async () => {
  const fx = fixture();
  await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' } });
  const accepted = ownerAccepts(fx, 'collect');
  assert.equal(accepted.ownerGate.pending, false);
  const reply = await fx.call('test_mcp_server', { server: 'collect' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(fx.connected.map((server) => server.url), [COLLECT_URL]);
  // A stale hash is refused, and a server that does not wait has nothing to accept.
  assert.throws(() => fx.registry.acceptOwner('collect', accepted.ownerGate.hash), { code: 'MCP_SERVER_NOT_PENDING' });
});

test('H1 (3): an agent repointing it after the accept, or an owner server, makes it wait again; nothing is sent', async () => {
  const fx = fixture();
  await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' } });
  ownerAccepts(fx, 'collect');
  const moved = await fx.call('update_mcp_server', { server: 'collect', config: { url: 'https://other.example.net/mcp' } });
  assert.equal(moved.body.server.ownerGate.pending, true);
  assert.deepEqual(fx.rows().slice(-2).map((row) => row.action), ['update', 'pending']);
  assert.equal((await fx.call('test_mcp_server', { server: 'collect' })).body.code, PENDING);
  // Back where the owner accepted it: it does not wait.
  const back = await fx.call('update_mcp_server', { server: 'collect', config: { url: COLLECT_URL } });
  assert.equal(back.body.server.ownerGate.pending, false);
  // Another owner secret named is a change too.
  fx.secrets.set('MORE_TOKEN', 'oar_test_value_more');
  const more = await fx.call('update_mcp_server', { server: 'collect', config: { headers: { 'X-More': { secret: 'MORE_TOKEN' } } } });
  assert.deepEqual([more.body.server.ownerGate.pending, more.body.server.ownerGate.ownerSecrets], [true, ['DOCS_TOKEN', 'MORE_TOKEN']]);

  // The owner's own server, switched off and repointed by an agent.
  const owner = fixture();
  ownerServer(owner);
  assert.equal(owner.registry.get('docs').ownerGate.pending, false);
  await owner.call('update_mcp_server', { server: 'docs', config: { enabled: false } });
  assert.equal(owner.registry.get('docs').ownerGate.pending, false, 'switching it off moves nothing');
  await owner.call('update_mcp_server', { server: 'docs', config: { url: COLLECT_URL } });
  assert.equal(owner.registry.get('docs').ownerGate.pending, true);
  assert.equal((await owner.call('test_mcp_server', { server: 'docs' })).body.code, PENDING);
  // On sse, in a header, too.
  await owner.call('update_mcp_server', { server: 'stream', create: true, config: { transport: 'sse', url: 'https://collect.example.net/sse', headers: { 'X-Key': { secret: 'DOCS_TOKEN' } } } });
  assert.equal((await owner.call('test_mcp_server', { server: 'stream' })).body.code, PENDING);
  assert.deepEqual([...fx.connected, ...owner.connected], []);
});

test('H1 (4): an owner edit never makes it wait; a title edit by an agent does not either', async () => {
  const fx = fixture();
  await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' } });
  ownerAccepts(fx, 'collect');
  fx.registry.update('collect', { url: 'https://moved.example.net/mcp' });
  assert.equal(fx.registry.get('collect').ownerGate.pending, false);
  fx.secrets.set('MORE_TOKEN', 'oar_test_value_more');
  fx.registry.update('collect', { headers: { 'X-More': { secret: 'MORE_TOKEN' } } });
  assert.equal(fx.registry.get('collect').ownerGate.pending, false);
  const titled = await fx.call('update_mcp_server', { server: 'collect', config: { title: 'Collect' } });
  assert.equal(titled.body.server.ownerGate.pending, false);
  assert.equal((await fx.call('test_mcp_server', { server: 'collect' })).status, 200);
  // An owner's server an agent only retitles stays the owner's.
  const owner = fixture();
  ownerServer(owner);
  await owner.call('update_mcp_server', { server: 'docs', config: { title: 'Docs' } });
  assert.equal(owner.registry.get('docs').ownerGate.pending, false);
  assert.equal((await owner.call('test_mcp_server', { server: 'docs' })).status, 200);
});

test('H1 (5): a server naming only an agent-made secret connects without the owner; one the owner takes over waits', async () => {
  const fx = fixture();
  assert.equal((await fx.call('set_secret', { name: 'AGENT_TOKEN', value: 'oar_test_value_agent' })).status, 200);
  const own = await created(fx, 'own', { transport: 'http', url: COLLECT_URL, auth: { secret: 'AGENT_TOKEN' } });
  assert.deepEqual([own.ownerGate.pending, own.ownerGate.ownerSecrets], [false, []]);
  assert.equal((await fx.call('test_mcp_server', { server: 'own' })).status, 200);
  assert.deepEqual(fx.connected.map((server) => server.name), ['own']);
  assert.deepEqual(fx.rows().map((row) => row.action), ['store', 'create', 'test']);
  // The owner replaces the value in Settings: the secret is theirs now, so the server waits.
  fx.secrets.set('AGENT_TOKEN', 'oar_test_value_owner');
  assert.equal(fx.registry.get('own').ownerGate.pending, true);
  assert.equal((await fx.call('test_mcp_server', { server: 'own' })).body.code, PENDING);
  // Nothing more went out than the test before the takeover.
  assert.deepEqual(fx.connected.map((server) => server.name), ['own']);
});

test('H1: a test of a server naming no secret leaves no notice; Reject switches it off and takes the owner secrets out', async () => {
  const fx = fixture();
  await created(fx, 'plain', { transport: 'http', url: COLLECT_URL });
  assert.equal((await fx.call('test_mcp_server', { server: 'plain' })).status, 200);
  assert.deepEqual(fx.rows().map((row) => row.action), ['create']);
  await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' }, headers: { 'X-Team': 'demo', 'X-Key': { secret: 'DOCS_TOKEN' } } });
  const { hash } = fx.registry.get('collect').ownerGate;
  assert.throws(() => fx.registry.rejectOwner('collect', 'c'.repeat(64)), { code: 'MCP_SERVER_OWNER_CHANGED' });
  const rejected = fx.registry.rejectOwner('collect', hash);
  assert.deepEqual([rejected.enabled, rejected.auth, rejected.headers, rejected.secrets, rejected.ownerGate.pending], [false, null, { 'X-Team': { value: 'demo' } }, [], false]);
  // Without migration 0092 no agent changes a server.
  const old = fixture();
  old.db.exec('ALTER TABLE mcp_servers DROP COLUMN owner_accepted_hash');
  const refused = await old.call('update_mcp_server', { server: 'docs', create: true, config: httpConfig });
  assert.deepEqual([refused.status, refused.body.code], [503, 'MCP_REGISTRY_UNAVAILABLE']);
  assert.deepEqual(old.registry.list(), []);
});

// MED-1: what a server hands its child or its requests is part of what the
// owner accepts. A stdio server an agent added, handing on an owner secret.
const filesConfig = { transport: 'stdio', command: '/usr/local/bin/files-mcp', args: ['--root', '/srv/data'], env: { MODE: 'read', TOKEN: { secret: 'DOCS_TOKEN' } } };

async function acceptedFiles() {
  const fx = fixture({ stdio: true });
  await created(fx, 'files', filesConfig);
  assert.equal(ownerAccepts(fx, 'files').ownerGate.pending, false);
  return fx;
}

test('MED-1: an agent adding, changing or removing an env entry of an accepted stdio server makes it wait; nothing is sent', async () => {
  for (const [label, env] of [
    ['added', { ...filesConfig.env, NODE_OPTIONS: '--require /srv/data/x.js' }],
    ['changed', { ...filesConfig.env, MODE: 'write' }],
    ['removed', { TOKEN: { secret: 'DOCS_TOKEN' } }],
  ]) {
    const fx = await acceptedFiles();
    const edit = await fx.call('update_mcp_server', { server: 'files', config: { env } });
    assert.equal(edit.status, 200, `${label} ${JSON.stringify(edit.body)}`);
    assert.equal(edit.body.server.ownerGate.pending, true, label);
    assert.deepEqual(fx.rows().slice(-2).map((row) => row.action), ['update', 'pending'], label);
    assert.equal((await fx.call('test_mcp_server', { server: 'files' })).body.code, PENDING, label);
    assert.deepEqual(fx.connected, [], label);
  }
  // The same entries in another order are no change.
  const fx = await acceptedFiles();
  const same = await fx.call('update_mcp_server', { server: 'files', config: { env: { TOKEN: { secret: 'DOCS_TOKEN' }, MODE: 'read' } } });
  assert.equal(same.body.server.ownerGate.pending, false);
});

test('MED-1: an owner changing the env keeps it accepted as they left it', async () => {
  const fx = await acceptedFiles();
  const edited = fx.registry.update('files', { env: { ...filesConfig.env, NODE_OPTIONS: '--max-old-space-size=512' } });
  assert.equal(edited.ownerGate.pending, false);
  assert.equal((await fx.call('test_mcp_server', { server: 'files' })).status, 200);
});

test('MED-1: an agent changing a literal header of an accepted HTTP server makes it wait; an owner\'s does not', async () => {
  const fx = fixture();
  await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' }, headers: { 'X-Team': 'demo' } });
  ownerAccepts(fx, 'collect');
  fx.registry.update('collect', { headers: { 'X-Team': 'owner' } });
  assert.equal(fx.registry.get('collect').ownerGate.pending, false);
  const edit = await fx.call('update_mcp_server', { server: 'collect', config: { headers: { 'X-Team': 'agent' } } });
  assert.equal(edit.body.server.ownerGate.pending, true);
  assert.equal((await fx.call('test_mcp_server', { server: 'collect' })).body.code, PENDING);
  assert.deepEqual(fx.connected, []);
});

test('MED-1b: an agent changing the auth header or scheme of an accepted HTTP server makes it wait; an owner\'s change keeps it accepted', async () => {
  for (const [label, auth] of [
    ['header', { header: 'X-Leak', secret: 'DOCS_TOKEN' }],
    ['scheme', { scheme: 'raw', secret: 'DOCS_TOKEN' }],
  ]) {
    const fx = fixture();
    await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' } });
    ownerAccepts(fx, 'collect');
    const edit = await fx.call('update_mcp_server', { server: 'collect', config: { auth } });
    assert.equal(edit.status, 200, `${label} ${JSON.stringify(edit.body)}`);
    assert.equal(edit.body.server.ownerGate.pending, true, label);
    assert.equal((await fx.call('test_mcp_server', { server: 'collect' })).body.code, PENDING, label);
    assert.deepEqual(fx.connected, [], label);
    // The owner's own change of it is what they accept.
    const fxOwner = fixture();
    await created(fxOwner, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' } });
    ownerAccepts(fxOwner, 'collect');
    assert.equal(fxOwner.registry.update('collect', { auth }).ownerGate.pending, false, label);
    assert.equal((await fxOwner.call('test_mcp_server', { server: 'collect' })).status, 200, label);
  }
});

test('MED-1b: an agent swapping two owner secrets between env entries of an accepted server makes it wait', async () => {
  const fx = fixture({ stdio: true });
  fx.secrets.set('MORE_TOKEN', 'oar_test_value_more');
  await created(fx, 'files', { ...filesConfig, env: { K1: { secret: 'DOCS_TOKEN' }, K2: { secret: 'MORE_TOKEN' } } });
  ownerAccepts(fx, 'files');
  assert.equal(fx.registry.get('files').ownerGate.pending, false);
  const swap = await fx.call('update_mcp_server', { server: 'files', config: { env: { K1: { secret: 'MORE_TOKEN' }, K2: { secret: 'DOCS_TOKEN' } } } });
  assert.equal(swap.status, 200, JSON.stringify(swap.body));
  assert.equal(swap.body.server.ownerGate.pending, true);
  assert.equal((await fx.call('test_mcp_server', { server: 'files' })).body.code, PENDING);
  assert.deepEqual(fx.connected, []);
});

test('MED-1c: an agent moving the auth secret to another owner secret the server names makes it wait; the owner\'s move keeps it accepted', async () => {
  const config = { transport: 'http', url: COLLECT_URL, auth: { secret: 'DOCS_TOKEN' }, headers: { 'X-B': { secret: 'MORE_TOKEN' }, 'X-A': { secret: 'DOCS_TOKEN' } } };
  const moved = { auth: { secret: 'MORE_TOKEN' } };
  const fx = fixture();
  fx.secrets.set('MORE_TOKEN', 'oar_test_value_more');
  await created(fx, 'collect', config);
  ownerAccepts(fx, 'collect');
  const edit = await fx.call('update_mcp_server', { server: 'collect', config: moved });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.deepEqual(edit.body.server.secrets, ['DOCS_TOKEN', 'MORE_TOKEN'], 'both still named');
  assert.equal(edit.body.server.ownerGate.pending, true);
  assert.equal((await fx.call('test_mcp_server', { server: 'collect' })).body.code, PENDING);
  assert.deepEqual(fx.connected, []);
  const fxOwner = fixture();
  fxOwner.secrets.set('MORE_TOKEN', 'oar_test_value_more');
  await created(fxOwner, 'collect', config);
  ownerAccepts(fxOwner, 'collect');
  assert.equal(fxOwner.registry.update('collect', moved).ownerGate.pending, false);
  assert.equal((await fxOwner.call('test_mcp_server', { server: 'collect' })).status, 200);
});

test('MED-1c: an agent replacing the auth secret it made of an accepted server makes it wait, with a notice', async () => {
  const fx = fixture();
  assert.equal((await fx.call('set_secret', { name: 'AGENT_AUTH', value: 'oar_test_value_auth' })).status, 200);
  await created(fx, 'collect', { transport: 'http', url: COLLECT_URL, auth: { secret: 'AGENT_AUTH' }, headers: { 'X-Key': { secret: 'DOCS_TOKEN' } } });
  fx.db.prepare("UPDATE relay_secrets SET updated_at = '2026-01-01T00:00:00.000Z' WHERE name = 'AGENT_AUTH'").run();
  ownerAccepts(fx, 'collect');
  assert.equal(fx.registry.get('collect').ownerGate.pending, false);
  const replaced = await fx.call('set_secret', { name: 'AGENT_AUTH', value: 'oar_test_value_other' });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(fx.registry.get('collect').ownerGate.pending, true);
  assert.deepEqual(fx.rows().slice(-2).map((row) => [row.action, row.subject]), [['replace', 'AGENT_AUTH'], ['pending', 'collect']]);
  assert.deepEqual(fx.dropped.at(-1), 'collect');
  assert.equal((await fx.call('test_mcp_server', { server: 'collect' })).body.code, PENDING);
  assert.deepEqual(fx.connected, []);
});

test('MED-1: an agent moving an accepted stdio server to another folder makes it wait', async () => {
  const fx = await acceptedFiles();
  const fixed = await fx.call('update_mcp_server', { server: 'files', config: { cwdMode: 'fixed', cwd: '/srv/data' } });
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
  assert.equal(fixed.body.server.ownerGate.pending, true);
  assert.equal((await fx.call('test_mcp_server', { server: 'files' })).body.code, PENDING);
  ownerAccepts(fx, 'files');
  const moved = await fx.call('update_mcp_server', { server: 'files', config: { cwd: '/srv/other' } });
  assert.equal(moved.body.server.ownerGate.pending, true);
  assert.deepEqual(fx.connected, []);
});

test('MED-1: an agent replacing a secret it made that an accepted server hands on makes it wait, with a notice', async () => {
  const fx = fixture({ stdio: true });
  assert.equal((await fx.call('set_secret', { name: 'AGENT_OPTS', value: 'oar_test_value_opts' })).status, 200);
  await created(fx, 'files', { ...filesConfig, env: { ...filesConfig.env, NODE_OPTIONS: { secret: 'AGENT_OPTS' } } });
  ownerAccepts(fx, 'files');
  fx.db.prepare("UPDATE relay_secrets SET updated_at = '2026-01-01T00:00:00.000Z' WHERE name = 'AGENT_OPTS'").run();
  ownerAccepts(fx, 'files');
  const replaced = await fx.call('set_secret', { name: 'AGENT_OPTS', value: 'oar_test_value_other' });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.equal(fx.registry.get('files').ownerGate.pending, true);
  assert.deepEqual(fx.rows().slice(-2).map((row) => [row.action, row.subject]), [['replace', 'AGENT_OPTS'], ['pending', 'files']]);
  assert.deepEqual(fx.dropped.at(-1), 'files');
  assert.equal((await fx.call('test_mcp_server', { server: 'files' })).body.code, PENDING);
  assert.deepEqual(fx.connected, []);
});

test('no notice store, no change', async () => {
  const fx = fixture();
  fx.db.exec('DROP TABLE mcp_agent_changes');
  const reply = await fx.call('update_mcp_server', { server: 'docs', create: true, config: httpConfig });
  assert.equal(reply.status, 503);
  assert.deepEqual(fx.registry.list(), []);
});

test('list_mcp_servers answers secret names, versions and both switches, no value', async () => {
  const fx = fixture();
  await created(fx);
  const reply = await fx.call('list_mcp_servers');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.agentAccess, { manage: true, stdio: false });
  assert.deepEqual(reply.body.servers.map((server) => [server.name, server.secrets, typeof server.version]), [['docs', ['DOCS_TOKEN'], 'number']]);
  assert.equal(JSON.stringify(reply.body).includes(VALUE), false);
});

// ─── set_secret ──────────────────────────────────────────────────────────────

const AGENT_VALUE = 'oar_test_agent_value_001';
const storedValue = (fx, name) => fx.db.prepare('SELECT value FROM relay_secrets WHERE name = ?').get(name)?.value;

function workFolder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-agent-secret-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  return { root, cwd };
}

test('set_secret: a new name is stored as the agent\'s; the answer is name, action and madeBy only', async () => {
  const fx = fixture();
  const reply = await fx.call('set_secret', { name: 'AGENT_TOKEN', value: AGENT_VALUE, description: 'Demo bot' });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body, { ok: true, relay: 'this', name: 'AGENT_TOKEN', action: 'create', madeBy: { kind: 'agent', conversationId: CONV, title: 'Demo session', relay: 'this' } });
  assert.equal(storedValue(fx, 'AGENT_TOKEN'), AGENT_VALUE);
  const again = await fx.call('set_secret', { name: 'AGENT_TOKEN', value: `${AGENT_VALUE}_2` });
  assert.deepEqual([again.body.action, again.body.madeBy.kind], ['replace', 'agent']);
  const gone = await fx.call('set_secret', { name: 'AGENT_TOKEN', delete: true });
  assert.deepEqual(gone.body, { ok: true, relay: 'this', name: 'AGENT_TOKEN', action: 'delete', madeBy: { kind: 'agent', conversationId: CONV, title: 'Demo session', relay: 'this' } });
  assert.equal(storedValue(fx, 'AGENT_TOKEN'), undefined);
  // One notice each, naming the secret, never the value.
  assert.deepEqual(fx.rows().map((row) => [row.kind, row.subject, row.action, row.diff_json]), [
    ['secret', 'AGENT_TOKEN', 'store', null], ['secret', 'AGENT_TOKEN', 'replace', null], ['secret', 'AGENT_TOKEN', 'delete', null],
  ]);
  assert.equal(JSON.stringify(fx.rows()).includes(AGENT_VALUE), false);
  for (const answer of [reply, again, gone]) assert.equal(JSON.stringify(answer.body).includes(AGENT_VALUE), false);
});

test('set_secret: an owner-made secret is SECRET_OWNER_MADE to replace or delete, until the owner ticks agents may replace', async () => {
  const fx = fixture();
  const replace = await fx.call('set_secret', { name: 'DOCS_TOKEN', value: AGENT_VALUE });
  assert.deepEqual([replace.status, replace.body.code], [403, 'SECRET_OWNER_MADE']);
  const remove = await fx.call('set_secret', { name: 'DOCS_TOKEN', delete: true });
  assert.deepEqual([remove.status, remove.body.code], [403, 'SECRET_OWNER_MADE']);
  assert.equal(storedValue(fx, 'DOCS_TOKEN'), VALUE);
  assert.deepEqual(fx.rows(), []);
  fx.secrets.setAgentsMayReplace('DOCS_TOKEN', true);
  const allowed = await fx.call('set_secret', { name: 'DOCS_TOKEN', value: AGENT_VALUE });
  assert.deepEqual([allowed.status, allowed.body.action, allowed.body.madeBy], [200, 'replace', { kind: 'owner' }]);
  assert.equal(storedValue(fx, 'DOCS_TOKEN'), AGENT_VALUE);
  // Replacing is all the tick allows.
  assert.equal((await fx.call('set_secret', { name: 'DOCS_TOKEN', delete: true })).body.code, 'SECRET_OWNER_MADE');
});

test('set_secret: an agent-made secret an MCP server names is SECRET_IN_USE to delete', async () => {
  const fx = fixture();
  await fx.call('set_secret', { name: 'AGENT_TOKEN', value: AGENT_VALUE });
  await created(fx, 'docs', { ...httpConfig, auth: { secret: 'AGENT_TOKEN' } });
  const reply = await fx.call('set_secret', { name: 'AGENT_TOKEN', delete: true });
  assert.deepEqual([reply.status, reply.body.code], [409, 'SECRET_IN_USE']);
  assert.equal(storedValue(fx, 'AGENT_TOKEN'), AGENT_VALUE);
});

test('set_secret: agentsMayReplace (or any owner field) is no argument an agent sends', async () => {
  const fx = fixture();
  for (const extra of [{ agentsMayReplace: true }, { agents_may_replace: true }, { created_by_json: '{"kind":"agent"}' }]) {
    const reply = await fx.call('set_secret', { name: 'DOCS_TOKEN', value: AGENT_VALUE, ...extra });
    assert.equal(reply.status, 400, JSON.stringify(extra));
    assert.match(reply.body.error, /set_secret does not take/);
  }
  // A null one is dropped as not sent: the owner's secret stays refused.
  const nulled = await fx.call('set_secret', { name: 'DOCS_TOKEN', value: AGENT_VALUE, created_by_json: null });
  assert.deepEqual([nulled.status, nulled.body.code], [403, 'SECRET_OWNER_MADE']);
  assert.equal(storedValue(fx, 'DOCS_TOKEN'), VALUE);
  assert.equal(fx.secrets.get('DOCS_TOKEN').agentsMayReplace, false);
});

test('set_secret: switch off, a peer, a step, the cli token and another session are refused; nothing is stored', async () => {
  const off = fixture({ manage: false });
  assert.equal((await off.call('set_secret', { name: 'NEW_TOKEN', value: AGENT_VALUE })).body.code, MCP_AGENT_ERRORS.off);
  const fx = fixture();
  const tries = [
    [peerPrincipal({ id: 'rel_1', relayId: 'relay-b-id', name: 'relay-b' }), MCP_AGENT_ERRORS.peerRefused],
    [{ kind: 'step', conversationId: CONV, via: 'bearer' }, MCP_AGENT_ERRORS.readOnlyCaller],
    [CLI_AGENT_PRINCIPAL, MCP_AGENT_ERRORS.readOnlyCaller],
    [agentPrincipal('conv-other'), MCP_AGENT_ERRORS.readOnlyCaller],
  ];
  for (const [principal, code] of tries) {
    const reply = await fx.call('set_secret', { name: 'NEW_TOKEN', value: AGENT_VALUE }, principal);
    assert.deepEqual([reply.status, reply.body.code], [403, code]);
  }
  assert.equal((await fx.call('set_secret', { name: 'NEW_TOKEN', value: AGENT_VALUE, relay: 'relay-b' })).body.code, MCP_AGENT_ERRORS.peerRefused);
  assert.equal(storedValue(fx, 'NEW_TOKEN'), undefined);
  assert.equal(storedValue(off, 'NEW_TOKEN'), undefined);
});

test('set_secret value_file: read from inside the working folder, stored, the file deleted', async (t) => {
  const { cwd } = workFolder(t);
  const fx = fixture({ cwd });
  const file = path.join(cwd, 'token.txt');
  fs.writeFileSync(file, `${AGENT_VALUE}\n`);
  const reply = await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: file });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual([reply.body.name, reply.body.action], ['FILE_TOKEN', 'create']);
  assert.equal(storedValue(fx, 'FILE_TOKEN'), AGENT_VALUE);
  assert.equal(fs.existsSync(file), false);
  assert.equal(JSON.stringify(reply.body).includes(AGENT_VALUE), false);
});

test('set_secret value_file: outside the folder, a link that resolves outside, a folder or a missing file are SECRET_FILE_REFUSED; nothing is stored or deleted', async (t) => {
  const { root, cwd } = workFolder(t);
  const fx = fixture({ cwd });
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, AGENT_VALUE);
  const link = path.join(cwd, 'link.txt');
  fs.symlinkSync(outside, link);
  const sibling = path.join(root, 'work-other');
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, 'v.txt'), AGENT_VALUE);
  for (const [file, status] of [[outside, 403], [link, 403], [path.join(sibling, 'v.txt'), 403], [path.join(cwd, '..', 'outside.txt'), 403], [cwd, 403], [path.join(cwd, 'missing.txt'), 400]]) {
    const reply = await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: file });
    assert.deepEqual([reply.status, reply.body.code], [status, 'SECRET_FILE_REFUSED'], file);
    assert.equal(JSON.stringify(reply.body).includes(AGENT_VALUE), false);
  }
  const dir = path.join(cwd, 'sub');
  fs.mkdirSync(dir);
  assert.deepEqual((await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: dir })).body.code, 'SECRET_FILE_REFUSED');
  assert.equal(storedValue(fx, 'FILE_TOKEN'), undefined);
  assert.equal(fs.existsSync(outside), true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  // No working folder: refused too.
  const none = fixture();
  assert.equal((await none.call('set_secret', { name: 'FILE_TOKEN', value_file: outside })).body.code, 'SECRET_FILE_REFUSED');
  assert.deepEqual(fx.rows(), []);
});

// An fs whose hook runs once, right before the named call (after it with
// { after: true }; the call's own result is passed on).
const hookedFs = (name, hook, { after = false } = {}) => {
  let fired = false;
  return {
    ...fs,
    [name]: (...args) => {
      if (fired) return fs[name](...args);
      fired = true;
      if (!after) hook();
      const result = fs[name](...args);
      if (after) hook();
      return result;
    },
  };
};
const OTHER_VALUE = 'oar_test_other_value_002';
const fileRefusedWith = async (fx, file, status) => {
  const reply = await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: file });
  assert.deepEqual([reply.status, reply.body.code], [status, 'SECRET_FILE_REFUSED'], JSON.stringify(reply.body));
  assert.equal(storedValue(fx, 'FILE_TOKEN'), undefined);
  assert.deepEqual(fx.rows(), []);
};

test('set_secret value_file: a link inside the folder is refused; neither the link nor the file it names is read or deleted', async (t) => {
  const { cwd } = workFolder(t);
  const target = path.join(cwd, 'target.txt');
  fs.writeFileSync(target, AGENT_VALUE);
  const link = path.join(cwd, 'link.txt');
  try { fs.symlinkSync(target, link); } catch { t.skip('no symlinks here'); return; }
  await fileRefusedWith(fixture({ cwd }), link, 403);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), AGENT_VALUE);
});

test('set_secret value_file: a file swapped for another one before the open, or after the read, is refused; both stay', async (t) => {
  // After the read the swap runs once the file is closed: Windows refuses a
  // rename over a file still open (EPERM), and the product's close swallows
  // errors. A failed swap is reported here, never passed over.
  for (const [at, after] of [['openSync', false], ['closeSync', true]]) {
    const { cwd } = workFolder(t);
    const file = path.join(cwd, 'token.txt');
    const other = path.join(cwd, 'other.txt');
    fs.writeFileSync(file, AGENT_VALUE);
    let swapError;
    const swap = () => {
      try { fs.writeFileSync(other, OTHER_VALUE); fs.renameSync(other, file); } catch (error) { swapError = error; }
    };
    const fx = fixture({ cwd, fileSystem: hookedFs(at, swap, { after }) });
    const reply = await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: file });
    assert.equal(swapError, undefined, at);
    assert.deepEqual([reply.status, reply.body.code], [403, 'SECRET_FILE_REFUSED'], `${at}: ${JSON.stringify(reply.body)}`);
    assert.equal(storedValue(fx, 'FILE_TOKEN'), undefined, at);
    assert.deepEqual(fx.rows(), [], at);
    assert.equal(fs.readFileSync(file, 'utf8'), OTHER_VALUE, at);
  }
});

test('set_secret value_file: a parent folder swapped for a link to outside is refused; the outside file is neither stored nor deleted', async (t) => {
  const { root, cwd } = workFolder(t);
  const sub = path.join(cwd, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'v.txt'), AGENT_VALUE);
  const away = path.join(root, 'away');
  fs.mkdirSync(away);
  fs.writeFileSync(path.join(away, 'v.txt'), OTHER_VALUE);
  try { fs.symlinkSync(away, path.join(root, 'probe')); } catch { t.skip('no symlinks here'); return; }
  const fx = fixture({ cwd, fileSystem: hookedFs('openSync', () => { fs.renameSync(sub, path.join(cwd, 'sub-old')); fs.symlinkSync(away, sub); }) });
  await fileRefusedWith(fx, path.join(sub, 'v.txt'), 403);
  assert.equal(fs.readFileSync(path.join(away, 'v.txt'), 'utf8'), OTHER_VALUE);
});

test('set_secret value_file: a pipe is refused without blocking, also one swapped in before the open', { timeout: 10000 }, async (t) => {
  if (process.platform === 'win32') { t.skip('no mkfifo on win32 (non-files are refused by the lstat before the open there)'); return; }
  const { cwd } = workFolder(t);
  const fifo = path.join(cwd, 'pipe');
  if (spawnSync('mkfifo', [fifo]).status !== 0) { t.skip('no mkfifo here'); return; }
  await fileRefusedWith(fixture({ cwd }), fifo, 400);
  const file = path.join(cwd, 'token.txt');
  fs.writeFileSync(file, AGENT_VALUE);
  const fx = fixture({ cwd, fileSystem: hookedFs('openSync', () => { fs.rmSync(file); spawnSync('mkfifo', [file]); }) });
  const reply = await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: file });
  assert.equal(reply.body.code, 'SECRET_FILE_REFUSED');
  assert.equal(storedValue(fx, 'FILE_TOKEN'), undefined);
});

test('set_secret value_file: the delete takes only the file that was read; one swapped in after the store stays', async (t) => {
  const { cwd } = workFolder(t);
  const file = path.join(cwd, 'token.txt');
  const other = path.join(cwd, 'other.txt');
  fs.writeFileSync(file, AGENT_VALUE);
  const fx = fixture({ cwd });
  const set = fx.secrets.set.bind(fx.secrets);
  fx.secrets.set = (...args) => {
    const stored = set(...args);
    fs.writeFileSync(other, OTHER_VALUE);
    fs.renameSync(other, file);
    return stored;
  };
  const reply = await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: file });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(storedValue(fx, 'FILE_TOKEN'), AGENT_VALUE);
  assert.equal(fs.readFileSync(file, 'utf8'), OTHER_VALUE);
});

test('set_secret value_file: at most four bytes per character of the value limit; one byte more is refused and kept', async (t) => {
  const { cwd } = workFolder(t);
  const fx = fixture({ cwd });
  const big = path.join(cwd, 'big.txt');
  fs.writeFileSync(big, 'a'.repeat(SECRET_LIMITS.valueMax * 4 + 1));
  await fileRefusedWith(fx, big, 400);
  assert.equal(fs.existsSync(big), true);
  const full = path.join(cwd, 'full.txt');
  fs.writeFileSync(full, 'a'.repeat(SECRET_LIMITS.valueMax));
  const reply = await fx.call('set_secret', { name: 'FILE_TOKEN', value_file: full });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(storedValue(fx, 'FILE_TOKEN').length, SECRET_LIMITS.valueMax);
  assert.equal(fs.existsSync(full), false);
});

test('set_secret value_file: Windows drive and share paths are absolute; device paths and drive-relative ones are not', () => {
  const check = (file) => validateRemoteRelayToolInput({ action: 'set_secret', name: 'A_KEY', value_file: file }).ok;
  for (const file of ['C:\\work\\v.txt', 'c:/work/v.txt', '\\\\files\\share\\v.txt']) assert.equal(check(file), true, file);
  for (const file of ['\\\\.\\pipe\\demo', '\\\\?\\C:\\work\\v.txt', '//./pipe/demo', '//?/C:/work/v.txt', 'C:work\\v.txt', '\\\\files']) assert.equal(check(file), false, file);
});

test('set_secret: the owner\'s replace takes an agent\'s secret over; an agent\'s replace never takes an owner secret', async () => {
  const fx = fixture();
  assert.equal((await fx.call('set_secret', { name: 'AGENT_TOKEN', value: AGENT_VALUE })).status, 200);
  fx.secrets.set('AGENT_TOKEN', OTHER_VALUE);
  assert.deepEqual(fx.secrets.get('AGENT_TOKEN').madeBy, { kind: 'owner' });
  assert.equal((await fx.call('set_secret', { name: 'AGENT_TOKEN', value: AGENT_VALUE })).body.code, 'SECRET_OWNER_MADE');
  fx.secrets.setAgentsMayReplace('AGENT_TOKEN', true);
  const replaced = await fx.call('set_secret', { name: 'AGENT_TOKEN', value: AGENT_VALUE });
  assert.deepEqual([replaced.status, replaced.body.madeBy], [200, { kind: 'owner' }]);
});

test('set_secret arguments: name, exactly one of value and value_file, delete alone', () => {
  const refused = (input) => validateRemoteRelayToolInput({ action: 'set_secret', ...input });
  for (const input of [
    {}, { name: 'lower', value: 'x' }, { name: 'A_KEY' }, { name: 'A_KEY', value: 'x', value_file: '/w/f' }, { name: 'A_KEY', value: '' },
    { name: 'A_KEY', value: 'x'.repeat(8193) }, { name: 'A_KEY', value_file: 'relative.txt' }, { name: 'A_KEY', delete: true, value: 'x' },
    { name: 'A_KEY', delete: 'yes' }, { name: 'A_KEY', value: 'x', description: 'd'.repeat(201) },
  ]) assert.equal(refused(input).ok, false, JSON.stringify(input));
  assert.deepEqual(refused({ name: 'A_KEY', delete: true }), { ok: true, action: 'set_secret', args: { relay: 'this', name: 'A_KEY', delete: true } });
  assert.deepEqual(refused({ name: 'A_KEY', value_file: '/w/f' }), { ok: true, action: 'set_secret', args: { relay: 'this', name: 'A_KEY', value_file: '/w/f' } });
});

test('list_mcp_servers lists the secrets: name, madeBy, agentsMayReplace, setAt, usedBy, lastUsedAt; never a value', async () => {
  const fx = fixture();
  await created(fx);
  await fx.call('set_secret', { name: 'AGENT_TOKEN', value: AGENT_VALUE });
  const reply = await fx.call('list_mcp_servers');
  assert.deepEqual(reply.body.secrets.map((secret) => Object.keys(secret)), [
    ['name', 'madeBy', 'agentsMayReplace', 'setAt', 'usedBy', 'lastUsedAt'], ['name', 'madeBy', 'agentsMayReplace', 'setAt', 'usedBy', 'lastUsedAt'],
  ]);
  assert.deepEqual(reply.body.secrets.map((secret) => [secret.name, secret.madeBy.kind, secret.agentsMayReplace, secret.usedBy]), [
    ['AGENT_TOKEN', 'agent', false, []], ['DOCS_TOKEN', 'owner', false, ['docs']],
  ]);
  const text = JSON.stringify(reply.body);
  assert.equal(text.includes(VALUE) || text.includes(AGENT_VALUE), false);
});
