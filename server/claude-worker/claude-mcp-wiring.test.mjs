// The Claude worker's MCP gateway wiring (MS5): the delivered gateway, the
// CLI's mcpServers beside the relay server, the respawn on a change, the
// guard for a server switched off before the respawn.

import test from 'node:test';
import assert from 'node:assert/strict';

import { startClaudeSession } from './claude-sdk-adapter.mjs';
import { createDeliveryRespawn, sameMcpGateway, takeSettingsRespawn } from './claude-delivery-respawn.mjs';
import { guardGatewayServersOff, reconnectProcessGateway } from './claude-mcp-servers.mjs';
import { resolveDeliveredMcpGateway } from './claude-session-tools.mjs';

// A fake token whose expiry part (base-36 unix seconds) lies far ahead.
const GATEWAY = { url: 'http://127.0.0.1:4567', token: 'oarg1_YzE.zzzzzzz.fake-mac', servers: [{ name: 'docs', timeoutMs: 30_000 }, { name: 'tracker' }] };

function spawnOptions(over = {}) {
  let captured = null;
  startClaudeSession({ content: null, cwd: '/home/dev/demo', api: async () => ({}), queryImpl: (params) => { captured = params; return {}; }, ...over });
  return captured.options;
}

test('the delivered gateway: absent keeps the last one, a bad shape is none', () => {
  assert.equal(resolveDeliveredMcpGateway(GATEWAY, {}), GATEWAY);
  assert.equal(resolveDeliveredMcpGateway(GATEWAY, { mcpGateway: null }), null);
  assert.equal(resolveDeliveredMcpGateway(null, { mcpGateway: { url: 1 } }), null);
  assert.deepEqual(resolveDeliveredMcpGateway(null, { mcpGateway: { ...GATEWAY, servers: [...GATEWAY.servers, null] } }), GATEWAY);
});

test('a server on gets an http entry beside the relay server; the token only in its header', () => {
  const options = spawnOptions({ sessionTools: { 'mcp.docs': true }, mcpGateway: GATEWAY });
  assert.ok(options.mcpServers.relay, 'OAR\'s own server stays');
  assert.deepEqual(options.mcpServers.docs, {
    type: 'http', url: 'http://127.0.0.1:4567/s/docs', headers: { Authorization: 'Bearer oarg1_YzE.zzzzzzz.fake-mac' }, timeout: 45_000,
  });
  assert.equal(options.mcpServers.tracker, undefined, 'a server the selection has off gets no entry');
  assert.equal(options.mcpServersDelivery, undefined, 'never argv: the header stays off the command line');
  assert.ok(!JSON.stringify(options.env || {}).includes('oarg1_'), 'never in the environment');
});

test('no entries without a gateway, without a server on, or in a policy session', () => {
  assert.deepEqual(Object.keys(spawnOptions({ sessionTools: { 'mcp.docs': true } }).mcpServers), ['relay']);
  assert.deepEqual(Object.keys(spawnOptions({ sessionTools: {}, mcpGateway: GATEWAY }).mcpServers), ['relay']);
  const policy = spawnOptions({ sessionTools: { 'mcp.docs': true }, mcpGateway: GATEWAY, toolsPolicy: 'decision' });
  assert.equal(policy.mcpServers?.docs, undefined);
});

test('a server switched off before the respawn is refused at once; other tools pass', async () => {
  let live = { 'mcp.docs': true };
  const guarded = guardGatewayServersOff(null, ['docs'], () => live);
  assert.equal((await guarded('mcp__docs__search', {})).behavior, 'allow');
  live = {};
  assert.equal((await guarded('mcp__docs__search', {})).behavior, 'deny');
  assert.equal((await guarded('mcp__playwright__click', {})).behavior, 'allow', 'a host server of its own is not ours to refuse');
  assert.equal((await guarded('Read', {})).behavior, 'allow');
  const inner = async () => ({ behavior: 'deny', message: 'inner' });
  assert.equal(guardGatewayServersOff(inner, [], () => live), inner);
  const options = spawnOptions({ sessionTools: { 'mcp.docs': true }, mcpGateway: GATEWAY, getLiveSessionTools: () => ({}) });
  assert.equal((await options.canUseTool('mcp__docs__search', {}, {})).behavior, 'deny');
});

test('a changed gateway set respawns an idle CLI; the same set does not', () => {
  assert.equal(sameMcpGateway(null, { ...GATEWAY, servers: [] }), true);
  assert.equal(sameMcpGateway(GATEWAY, { ...GATEWAY, servers: [...GATEWAY.servers].reverse() }), true);
  assert.equal(sameMcpGateway(GATEWAY, { ...GATEWAY, url: 'http://127.0.0.1:4568' }), false, 'a new gateway port');
  assert.equal(sameMcpGateway({ ...GATEWAY, token: 'oarg1_YzE.zzzzzzy.fake-mac' }, GATEWAY), true, 'a new token alone is no respawn');
  const soon = { ...GATEWAY, token: `oarg1_YzE.${Math.ceil((Date.now() + 3_600_000) / 1000).toString(36)}.fake-mac` };
  assert.equal(sameMcpGateway(GATEWAY, soon), false, 'a token that could expire within a turn is a respawn');
  assert.equal(sameMcpGateway(GATEWAY, { ...GATEWAY, token: 'oarg1_YzE.fake-mac' }), false, 'an old token without expiry is a respawn');
  const proc = { autoCompactWindow: null, sessionTools: { 'mcp.docs': true }, mcpGateway: GATEWAY, nativeSessionId: 'n1' };
  const delivery = () => createDeliveryRespawn({ message: {}, publisher: { postActivity() {} } });
  const same = { autoCompactWindow: null, getSessionTools: () => ({ 'mcp.docs': true }), getMcpGateway: () => GATEWAY, canRelease: () => true };
  assert.equal(takeSettingsRespawn(delivery(), proc, same), '');
  assert.equal(takeSettingsRespawn(delivery(), proc, { ...same, getMcpGateway: () => null }), 'session-tools');
  assert.equal(takeSettingsRespawn(delivery(), proc, { ...same, getSessionTools: () => ({}) }), 'session-tools');
});

test('after the relay is back the running CLI reconnects its gateway servers once', async () => {
  const asked = [];
  const turn = { reconnectMcpServer: async (name) => { asked.push(name); if (name === 'tracker') throw new Error('nope'); } };
  assert.deepEqual(await reconnectProcessGateway({ turn, mcpGateway: GATEWAY }), ['tracker']);
  assert.deepEqual(asked, ['docs', 'tracker']);
  assert.deepEqual(await reconnectProcessGateway(null), []);
  assert.deepEqual(await reconnectProcessGateway({ turn, mcpGateway: null }), []);
});
