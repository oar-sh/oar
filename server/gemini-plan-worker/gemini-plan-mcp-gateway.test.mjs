// MS11: agy reaches the registry's MCP servers through one stdio shim per
// server (oar-mcp-bridge.mjs); the permission policy allows their tools for
// servers the selection has on, and nothing of a server that is off.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { decideGeminiPlanPermission } from './gemini-plan-permissions.mjs';
import { createGeminiPlanMcpServers, gatewayBridgeServers, geminiPlanGatewayToolOf } from './gemini-plan-tools.mjs';

const GATEWAY = { url: 'http://127.0.0.1:4567', token: 'oarg1_c1.mac', servers: [{ name: 'docs', timeoutMs: 1000 }, { name: 'my_srv' }] };
const ENV = { COPILOT_WEB_RELAY_DATA_DIR: '/home/dev/.oar/data', OAR_AGENT_TOKEN: 'oara1_x' };

test('one shim entry per server on; no token in the entry; a step-only session gets its step\'s servers', () => {
  const entries = gatewayBridgeServers({ tools: { 'mcp.docs': true }, gateway: GATEWAY, conversationId: 'c1', env: ENV, nodePath: '/usr/bin/node' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'docs');
  assert.ok(entries[0].args.includes('--server') && entries[0].args.includes('docs'));
  assert.deepEqual(entries[0].env, [{ name: 'COPILOT_WEB_RELAY_DATA_DIR', value: '/home/dev/.oar/data' }]);
  assert.ok(!JSON.stringify(entries).includes('oarg1_') && !JSON.stringify(entries).includes('oara1_'));
  // A step session's selection has exactly its step's servers on (the bootstrap), my_srv off.
  assert.deepEqual(gatewayBridgeServers({ tools: { 'mcp.docs': true, 'mcp.my_srv': false }, gateway: GATEWAY, conversationId: 'c1', env: ENV, toolsPolicy: 'decision' }).map((entry) => entry.name), ['docs']);
  assert.deepEqual(gatewayBridgeServers({ tools: {}, gateway: GATEWAY, conversationId: 'c1' }), []);
  assert.deepEqual(gatewayBridgeServers({ tools: { 'mcp.docs': true }, gateway: null, conversationId: 'c1' }), []);
});

test('mcpServersFor puts the shims after OAR\'s own server; a changed set changes the list (agy restarts)', () => {
  let gateway = GATEWAY;
  const mcpServersFor = createGeminiPlanMcpServers({ conversationId: 'c1', env: ENV, launch: { command: 'node', args: ['oar.mjs'], env: {} }, getMcpGateway: () => gateway });
  const names = (tools) => mcpServersFor(tools).map((entry) => entry.name);
  assert.deepEqual(names({ 'mcp.docs': true, 'mcp.my_srv': true }), ['oar', 'docs', 'my_srv']);
  assert.deepEqual(names({ relay_tool: false, preview: false, 'mcp.docs': true }), ['docs']);
  gateway = null;
  assert.deepEqual(names({ 'mcp.docs': true }), ['oar']);
});

test('tool names: both agy shapes, the longest server that fits, only servers on', () => {
  const tools = { 'mcp.my': true, 'mcp.my_srv': true };
  assert.deepEqual(geminiPlanGatewayToolOf('mcp_my_srv_search', {}, tools), { server: 'my_srv', tool: 'search', key: 'mcp.my_srv' });
  assert.deepEqual(geminiPlanGatewayToolOf('mcp_my_list', {}, tools), { server: 'my', tool: 'list', key: 'mcp.my' });
  assert.deepEqual(geminiPlanGatewayToolOf('call_mcp_tool', { server: 'my_srv', tool: 'x' }, tools), { server: 'my_srv', tool: 'x', key: 'mcp.my_srv' });
  assert.equal(geminiPlanGatewayToolOf('mcp_other_x', {}, tools), null);
  assert.equal(geminiPlanGatewayToolOf('mcp_oar_relay_tool', {}, { 'mcp.oar': true }), null);
  assert.equal(geminiPlanGatewayToolOf('mcp_my_', {}, tools), null);
});

test('the policy allows a gateway tool of a server on, denies it once off, and never in a step-only session', () => {
  const call = (name, kind = 'other', rawInput = {}) => ({ toolCall: { name, kind, rawInput } });
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search'), { tools: { 'mcp.docs': true } }).allow, true);
  assert.equal(decideGeminiPlanPermission(call('call_mcp_tool', 'other', { server: 'docs', tool: 'search' }), { tools: { 'mcp.docs': true } }).allow, true);
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search'), { tools: {} }).allow, false);
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search'), { tools: { 'mcp.docs': false } }).allow, false);
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search', 'read'), { tools: { 'mcp.docs': true } }).allow, false, 'a built-in kind with an MCP name stays denied');
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search'), { tools: { 'mcp.docs': true }, toolsPolicy: 'decision' }).allow, false);
  assert.equal(decideGeminiPlanPermission(call('mcp_oar_relay_tool'), { tools: { 'mcp.docs': true } }).allow, true, 'OAR\'s own tools as before');
});

test('a step-only session: the tools of its step\'s servers within their allow-lists, step_result, nothing else', () => {
  const call = (name, kind = 'other', rawInput = {}) => ({ toolCall: { name, kind, rawInput } });
  const gateway = { url: 'http://127.0.0.1:4567', servers: [{ name: 'docs', tools: ['search'] }, { name: 'my_srv' }] };
  const context = { tools: { 'mcp.docs': true, 'mcp.my_srv': true, 'mcp.other': false }, toolsPolicy: 'decision', gateway };
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search'), context).allow, true);
  assert.equal(decideGeminiPlanPermission(call('call_mcp_tool', 'other', { server: 'docs', tool: 'search' }), context).allow, true);
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_delete'), context).allow, false, 'not in the allow-list');
  assert.equal(decideGeminiPlanPermission(call('mcp_my_srv_anything'), context).allow, true, 'no list: every tool the gateway shows');
  assert.equal(decideGeminiPlanPermission(call('mcp_other_x'), context).allow, false, 'a server off');
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search'), { ...context, tools: { 'mcp.docs': false } }).allow, false);
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search'), { ...context, gateway: { servers: [{ name: 'my_srv' }] } }).allow, false, 'not delivered');
  assert.equal(decideGeminiPlanPermission(call('mcp_docs_search', 'read'), context).allow, false, 'a built-in kind stays denied');
  assert.equal(decideGeminiPlanPermission(call('shell', 'execute'), context).allow, false);
  assert.equal(decideGeminiPlanPermission(call('mcp_oar_relay_tool', 'other', { action: 'step_result', relay: 'this' }), context).allow, true);
  assert.equal(decideGeminiPlanPermission(call('mcp_oar_relay_tool', 'other', { action: 'send', relay: 'this' }), context).allow, false);
});

test('prepare writes each shim\'s one-time code to its handoff file, in a step-only session too (its step\'s servers)', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-handoff-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  // USERNAME as a worker's env has it: on Windows the handoff folder's ACL names that user.
  const env = { COPILOT_WEB_RELAY_DATA_DIR: dataDir, USERNAME: os.userInfo().username };
  const gateway = { url: 'http://127.0.0.1:4567', servers: [{ name: 'docs', handoff: 'C'.repeat(43) }] };
  const file = path.join(dataDir, 'run', 'mcp-bridge', 'c1', 'docs.code');
  const stepOnly = createGeminiPlanMcpServers({ conversationId: 'c1', env, launch: null, toolsPolicy: 'decision', getMcpGateway: () => gateway });
  assert.equal(stepOnly.prepare({ 'mcp.docs': true }), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'C'.repeat(43));
  fs.rmSync(file);
  const mcpServersFor = createGeminiPlanMcpServers({ conversationId: 'c1', env, launch: null, getMcpGateway: () => gateway });
  const [entry] = mcpServersFor({ 'mcp.docs': true });
  assert.equal(entry.args.at(-1), file);
  assert.ok(!JSON.stringify(entry).includes('C'.repeat(43)));
  assert.equal(mcpServersFor.prepare({ 'mcp.docs': true }), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), 'C'.repeat(43));
});
