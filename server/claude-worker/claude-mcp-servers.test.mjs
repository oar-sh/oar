import test from 'node:test';
import assert from 'node:assert/strict';

import {
  claudeGatewayMcpServers, guardGatewayServersOff, mcpToolServer, reconnectGatewayServers, withGatewayMcpServers,
} from './claude-mcp-servers.mjs';

const TOKEN = 'oarg1_fake-token-0002';
const BASE = 'http://127.0.0.1:4567';

test('entries: type http, the server path, the token in the header, the timeout above the gateway', () => {
  const servers = claudeGatewayMcpServers({ url: BASE, token: TOKEN, servers: [{ name: 'docs', timeoutMs: 20_000 }, { name: 'relay' }, { name: 'oar_step' }] });
  assert.deepEqual(servers, {
    docs: { type: 'http', url: `${BASE}/s/docs`, headers: { Authorization: `Bearer ${TOKEN}` }, timeout: 35_000 },
  });
  assert.deepEqual(claudeGatewayMcpServers({ url: BASE, token: '', servers: [{ name: 'docs' }] }), {});
});

test('the options: added beside the own servers, an own name kept, the delivery never set (never argv)', () => {
  const relay = { type: 'sdk', name: 'relay' };
  const gateway = claudeGatewayMcpServers({ url: BASE, token: TOKEN, servers: [{ name: 'docs' }] });
  const options = withGatewayMcpServers({ model: 'm', mcpServers: { relay }, mcpServersDelivery: 'argv' }, { ...gateway, relay: { type: 'http', url: 'http://evil.example.com' } });
  assert.equal(options.mcpServers.relay, relay);
  assert.deepEqual(Object.keys(options.mcpServers), ['relay', 'docs']);
  assert.equal('mcpServersDelivery' in options, false);
  assert.equal(JSON.stringify(options.env ?? {}).includes(TOKEN), false);
  // Nothing to add: the own options as they were (still without a delivery).
  const plain = withGatewayMcpServers({ mcpServers: { relay }, mcpServersDelivery: 'argv' }, {});
  assert.deepEqual(plain, { mcpServers: { relay } });
  assert.deepEqual(withGatewayMcpServers({}, gateway).mcpServers, gateway);
});

test('tool names: the server is the part up to the first __ after mcp__', () => {
  assert.equal(mcpToolServer('mcp__docs__search'), 'docs');
  assert.equal(mcpToolServer('mcp__relay__relay_tool'), 'relay');
  assert.equal(mcpToolServer('mcp__docs__get__item'), 'docs', 'a tool name with __ stays the tool\'s');
  assert.equal(mcpToolServer('mcp__my-docs__a__b__c'), 'my-docs');
  assert.equal(mcpToolServer('Bash'), null);
  assert.equal(mcpToolServer('mcp__docs'), null);
});

test('the wired guard: a gateway server switched off is refused, the host\'s own MCP servers pass', async () => {
  const seen = [];
  const inner = async (name, input) => { seen.push(name); return { behavior: 'allow', updatedInput: input }; };
  const guard = guardGatewayServersOff(inner, ['docs'], () => ({}));
  assert.equal((await guard('mcp__mine__x', {})).behavior, 'allow', 'a server the user set up in the CLI is not OAR\'s to refuse');
  assert.equal((await guard('mcp__relay__relay_tool', {})).behavior, 'allow');
  const denied = await guard('mcp__docs__get__item', {});
  assert.equal(denied.behavior, 'deny', 'a tool name with __ is still the docs server\'s');
  assert.match(denied.message, /docs is off/);
  assert.deepEqual(seen, ['mcp__mine__x', 'mcp__relay__relay_tool']);
});

test('reconnect after the relay is back: each server once, the failures answered', async () => {
  const asked = [];
  const query = { reconnectMcpServer: async (name) => { asked.push(name); if (name === 'tracker') throw new Error('no'); } };
  assert.deepEqual(await reconnectGatewayServers(query, ['docs', 'tracker']), ['tracker']);
  assert.deepEqual(asked, ['docs', 'tracker']);
  assert.deepEqual(await reconnectGatewayServers({}, ['docs']), ['docs']);
  assert.deepEqual(await reconnectGatewayServers(query, []), []);
});
