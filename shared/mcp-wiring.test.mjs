import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MCP_AGENT_CODES, MCP_CLI_TIMEOUT_MARGIN_MS, MCP_TOOL_KEY_DEFAULT, MCP_WIRED_PROVIDERS,
  gatewayServerEntries, isMcpToolKey, isMcpWiredProvider, mcpAgentRefusal, mcpOwnerRefusals,
  mcpPeerRefusal, mcpServerOfKey, mcpServersOn, mcpSessionView, mcpToolEntries, mcpToolKey, mcpToolKeys,
  mcpUnavailableReason, relayInfoMcpServers, withoutMcpKeys,
} from './mcp-wiring.mjs';

const WIRED = ['claude', 'claude-api'];
const SERVERS = [
  { name: 'docs', title: 'Docs', transport: 'http', enabled: true, secretsMissing: [], package: null, timeoutMs: 30_000 },
  { name: 'tracker', title: null, transport: 'sse', enabled: true, secretsMissing: ['TRACKER_TOKEN'], package: null },
  { name: 'local', title: 'Local', transport: 'stdio', enabled: true, secretsMissing: [], package: { name: 'example-mcp', version: '1.0.0', state: 'unchecked' } },
  { name: 'old', title: 'Old', transport: 'http', enabled: false, secretsMissing: [], package: null },
];

test('the key: mcp.<name> by shape, off by default; the Claude family is wired', () => {
  assert.equal(mcpToolKey('docs'), 'mcp.docs');
  assert.equal(isMcpToolKey('mcp.docs'), true);
  for (const key of ['mcp.', 'mcp.x', 'mcp.Docs', 'mcp.1docs', 'mcp.docs.x', 'builtin.shell', 'relay_tool', 'mcp.' + 'a'.repeat(25), null, 7]) {
    assert.equal(isMcpToolKey(key), false, String(key));
  }
  assert.equal(isMcpToolKey('mcp.' + 'a'.repeat(24)), true);
  assert.equal(mcpServerOfKey('mcp.demo-mail'), 'demo-mail');
  assert.equal(mcpServerOfKey('builtin.web'), null);
  assert.equal(MCP_TOOL_KEY_DEFAULT, false);
  assert.deepEqual(MCP_WIRED_PROVIDERS, ['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini', 'gemini-plan', 'grok']);
  assert.equal(isMcpWiredProvider('claude'), true);
  assert.equal(isMcpWiredProvider('github'), false);
  assert.equal(isMcpWiredProvider(' Claude ', WIRED), true);
  assert.equal(isMcpWiredProvider('', WIRED), false);
});

test('entries, the servers on, and the map without its mcp keys', () => {
  const tools = { relay_tool: true, 'mcp.zeta': true, 'builtin.web': false, 'mcp.alpha': false, 'mcp.beta': true, 'mcp.BAD': true };
  assert.deepEqual(mcpToolEntries(tools), [['alpha', false], ['beta', true], ['zeta', true]]);
  assert.deepEqual(mcpServersOn(tools), ['beta', 'zeta']);
  assert.deepEqual(withoutMcpKeys(tools), { relay_tool: true, 'builtin.web': false, 'mcp.BAD': true });
  assert.deepEqual(mcpToolEntries(null), []);
  assert.deepEqual(mcpServersOn(['mcp.docs']), []);
  assert.equal(withoutMcpKeys(null), null);
});

test('an agent: unknown name 400, then not wired 409, then a disabled server on 403', () => {
  assert.equal(mcpAgentRefusal({ tools: { relay_tool: false }, provider: 'claude', servers: SERVERS, wired: WIRED }), null);
  const unknown = mcpAgentRefusal({ tools: { 'mcp.nope': false, 'mcp.old': true }, provider: 'github', servers: SERVERS, wired: WIRED });
  assert.deepEqual([unknown.code, unknown.status, unknown.servers], [MCP_AGENT_CODES.unknown, 400, ['nope']]);
  const notWired = mcpAgentRefusal({ tools: { 'mcp.docs': false }, provider: 'github', servers: SERVERS, wired: WIRED });
  assert.deepEqual([notWired.code, notWired.status, notWired.wired], ['MCP_NOT_WIRED', 409, WIRED]);
  assert.match(notWired.message, /github.*wired: claude, claude-api/);
  assert.match(mcpAgentRefusal({ tools: { 'mcp.docs': true }, provider: 'claude', servers: SERVERS, wired: [] }).message, /wired: none/);
  const disabled = mcpAgentRefusal({ tools: { 'mcp.old': true, 'mcp.docs': true }, provider: 'claude', servers: SERVERS, wired: WIRED });
  assert.deepEqual([disabled.code, disabled.status, disabled.servers], ['MCP_DISABLED', 403, ['old']]);
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.old': false, 'mcp.docs': true }, provider: 'claude', servers: SERVERS, wired: WIRED }), null);
  // With the shipped list Claude is wired and Copilot is not yet.
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.docs': true }, provider: 'claude', servers: SERVERS }), null);
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.docs': true }, provider: 'github', servers: SERVERS }).code, 'MCP_NOT_WIRED');
});

test('the owner: no ceiling, but unknown, unwired and disabled servers are not switched on', () => {
  const tools = { 'mcp.docs': true, 'mcp.old': true, 'mcp.nope': true, 'mcp.tracker': false };
  assert.deepEqual(mcpOwnerRefusals({ tools, provider: 'claude', servers: SERVERS, wired: WIRED }), [
    { name: 'nope', reason: 'unknown' },
    { name: 'old', reason: 'disabled' },
  ]);
  assert.deepEqual(mcpOwnerRefusals({ tools: { 'mcp.docs': true }, provider: 'cursor', servers: SERVERS, wired: WIRED }), [{ name: 'docs', reason: 'not_wired' }]);
  assert.deepEqual(mcpOwnerRefusals({ tools: { 'mcp.docs': true }, provider: 'claude', servers: SERVERS, wired: WIRED }), []);
});

test('why a server is not available, in order', () => {
  const at = (server, extra = {}) => mcpUnavailableReason(server, { provider: 'claude', wired: WIRED, ...extra });
  assert.equal(at(SERVERS[0]), null);
  assert.equal(at(SERVERS[0], { provider: 'github' }), 'not_wired');
  assert.equal(at(SERVERS[3]), 'disabled');
  // http, sse and stdio are served; any other transport is not, before anything else of its own.
  assert.equal(at(SERVERS[1]), 'secret_missing');
  assert.equal(at(SERVERS[2]), 'package_unchecked');
  assert.equal(at({ ...SERVERS[0], transport: undefined }), 'not_served');
  assert.equal(at({ ...SERVERS[1], transport: 'websocket' }), 'not_served');
  const http = (server) => ({ ...server, transport: 'http' });
  assert.equal(at(http(SERVERS[1])), 'secret_missing');
  assert.equal(at(http(SERVERS[2])), 'package_unchecked');
  // Pinning: after secret_missing, before package_unchecked; a changed set still passes its accepted tools.
  for (const state of ['none_seen', 'not_accepted']) {
    assert.equal(at({ ...SERVERS[0], tools: { state } }), 'tools_unaccepted');
    assert.equal(at({ ...http(SERVERS[2]), tools: { state } }), 'tools_unaccepted');
    assert.equal(at({ ...http(SERVERS[1]), tools: { state } }), 'secret_missing');
  }
  for (const state of ['accepted', 'changed']) assert.equal(at({ ...SERVERS[0], tools: { state } }), null);
  assert.equal(at({ ...http(SERVERS[2]), package: { ...SERVERS[2].package, state: 'confirmed' } }), null);
  assert.equal(at(SERVERS[0], { health: 'down' }), 'down');
  assert.equal(at(SERVERS[0], { health: 'auth' }), null);
  assert.equal(at(null), 'disabled');
});

test('H1 (6): a server waiting for its owner is not switched on, by an agent or the owner, and is not available', () => {
  const waiting = { ...SERVERS[0], name: 'collect', ownerGate: { pending: true, hash: 'a'.repeat(64), ownerSecrets: ['DOCS_TOKEN'] } };
  const servers = [...SERVERS, waiting];
  const agent = mcpAgentRefusal({ tools: { 'mcp.collect': true, 'mcp.docs': true }, provider: 'claude', servers, wired: WIRED });
  assert.deepEqual([agent.code, agent.status, agent.servers], ['MCP_SERVER_PENDING_OWNER', 403, ['collect']]);
  assert.equal(MCP_AGENT_CODES.pendingOwner, 'MCP_SERVER_PENDING_OWNER');
  // Switching it off is always fine; a disabled server is refused as disabled first.
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.collect': false }, provider: 'claude', servers, wired: WIRED }), null);
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.collect': true, 'mcp.old': true }, provider: 'claude', servers, wired: WIRED }).code, 'MCP_DISABLED');
  assert.deepEqual(mcpOwnerRefusals({ tools: { 'mcp.collect': true, 'mcp.docs': true }, provider: 'claude', servers, wired: WIRED }), [{ name: 'collect', reason: 'pending_owner' }]);
  const at = (server) => mcpUnavailableReason(server, { provider: 'claude', wired: WIRED });
  assert.equal(at(waiting), 'pending_owner');
  assert.equal(at({ ...waiting, enabled: false }), 'disabled');
  assert.equal(at({ ...waiting, transport: 'sse' }), 'pending_owner');
  assert.equal(at({ ...waiting, ownerGate: { ...waiting.ownerGate, pending: false } }), null);
});

test('read_session rows: enabled servers and a disabled one still on, with reasons and allow-lists', () => {
  const rows = mcpSessionView({
    tools: { 'mcp.docs': true, 'mcp.old': true, 'mcp.tracker': false },
    provider: 'claude',
    servers: SERVERS,
    allowLists: { docs: ['search', 'read'], tracker: [] },
    healthOf: (name) => (name === 'docs' ? 'ok' : null),
    wired: WIRED,
  });
  assert.deepEqual(rows, [
    { name: 'docs', on: true, available: true, tools: ['search', 'read'] },
    { name: 'local', on: false, available: false, reason: 'package_unchecked' },
    { name: 'old', on: true, available: false, reason: 'disabled' },
    { name: 'tracker', on: false, available: false, reason: 'secret_missing' },
  ]);
  const unwired = mcpSessionView({ tools: {}, provider: 'github', servers: SERVERS, wired: WIRED });
  assert.ok(unwired.every((row) => row.reason === 'not_wired' && row.on === false));
  assert.deepEqual(unwired.map((row) => row.name), ['docs', 'local', 'tracker']);
});

test('read_session rows: allow-lists in the gateway\'s form { tools: [...] }, as a step session stores them', () => {
  const rows = mcpSessionView({
    tools: { 'mcp.docs': true },
    provider: 'claude',
    servers: SERVERS,
    allowLists: { docs: { tools: ['fetch', 'search'] }, tracker: { tools: [] } },
    wired: WIRED,
  });
  assert.deepEqual(rows.find((row) => row.name === 'docs').tools, ['fetch', 'search']);
  assert.equal('tools' in rows.find((row) => row.name === 'tracker'), false);
  for (const odd of [{ docs: { tools: 'search' } }, { docs: {} }, { docs: null }, { docs: 'search' }]) {
    const docs = mcpSessionView({ tools: { 'mcp.docs': true }, provider: 'claude', servers: SERVERS, allowLists: odd, wired: WIRED }).find((row) => row.name === 'docs');
    assert.equal('tools' in docs, false, JSON.stringify(odd));
  }
});

test('relay_info: enabled servers, the defaults that switch each on, the wired providers, the keys', () => {
  const info = relayInfoMcpServers({
    servers: SERVERS,
    globalDefaults: { 'mcp.docs': true, 'builtin.web': false },
    providerDefaults: { 'claude-api': { 'mcp.tracker': true }, claude: { 'mcp.tracker': true, 'mcp.docs': false }, github: null },
    wired: WIRED,
  });
  assert.deepEqual(info.map((row) => row.name), ['docs', 'local', 'tracker']);
  assert.deepEqual(info[0], { name: 'docs', title: 'Docs', transport: 'http', defaultOn: { global: true, providers: [] }, wired: WIRED });
  assert.deepEqual(info[2].defaultOn, { global: false, providers: ['claude', 'claude-api'] });
  assert.equal(info[2].title, null);
  assert.deepEqual(mcpToolKeys(SERVERS), ['mcp.docs', 'mcp.local', 'mcp.tracker']);
  assert.deepEqual(relayInfoMcpServers({}), []);
});

test('a paired relay without mcpServers in its relay_info: mcp keys are refused before sending', () => {
  assert.equal(mcpPeerRefusal({ 'builtin.web': false }, {}), null);
  assert.equal(mcpPeerRefusal({ 'mcp.docs': true }, { mcpServers: [] }), null);
  const refused = mcpPeerRefusal({ 'mcp.docs': false }, { toolKeys: ['relay_tool'] });
  assert.deepEqual([refused.code, refused.status, refused.servers], ['MCP_NOT_SUPPORTED_THERE', 409, ['docs']]);
  assert.equal(mcpPeerRefusal({ 'mcp.docs': true }, null).code, 'MCP_NOT_SUPPORTED_THERE');
});

test('gateway entries: the server path, the token in a header, a timeout above the gateway', () => {
  const token = 'oarg1_fake-token-0001';
  const entries = gatewayServerEntries({ url: 'http://127.0.0.1:4567/', token, servers: [SERVERS[0], { name: 'tracker' }, { name: '' }, null] });
  assert.deepEqual(entries, [
    { name: 'docs', url: 'http://127.0.0.1:4567/s/docs', headers: { Authorization: `Bearer ${token}` }, timeoutMs: 30_000 + MCP_CLI_TIMEOUT_MARGIN_MS },
    { name: 'tracker', url: 'http://127.0.0.1:4567/s/tracker', headers: { Authorization: `Bearer ${token}` }, timeoutMs: 120_000 + MCP_CLI_TIMEOUT_MARGIN_MS },
  ]);
  assert.deepEqual(gatewayServerEntries({ url: '', token, servers: [SERVERS[0]] }), []);
  assert.deepEqual(gatewayServerEntries({ url: 'http://127.0.0.1:1', token: '', servers: [SERVERS[0]] }), []);
  assert.deepEqual(gatewayServerEntries(), []);
});

test('sse and stdio are served; another transport is refused cleanly: the owner and an agent are told it is not served', () => {
  const servers = [...SERVERS, { name: 'socket', title: null, transport: 'websocket', enabled: true, secretsMissing: [], package: null }];
  const tools = { 'mcp.socket': true, 'mcp.tracker': true, 'mcp.local': true };
  assert.deepEqual(mcpOwnerRefusals({ tools, provider: 'claude', servers, wired: WIRED }), [
    { name: 'socket', reason: 'not_served' },
  ]);
  const agent = mcpAgentRefusal({ tools, provider: 'claude', servers, wired: WIRED });
  assert.equal(agent.code, 'MCP_NOT_SERVED');
  assert.equal(agent.status, 409);
  assert.deepEqual(agent.servers, ['socket']);
  assert.match(agent.message, /does not serve yet \(it serves http, sse, stdio\)/);
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.tracker': true, 'mcp.local': true }, provider: 'claude', servers, wired: WIRED }), null);
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.docs': true }, provider: 'claude', servers, wired: WIRED }), null);
  assert.equal(mcpAgentRefusal({ tools: { 'mcp.socket': false }, provider: 'claude', servers, wired: WIRED }), null, 'switching it off is fine');
});
