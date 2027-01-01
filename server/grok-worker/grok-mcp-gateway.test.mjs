// MS13: a Grok session reaches the registry's MCP servers through one stdio
// shim per server (oar-mcp-bridge.mjs), beside OAR's own server; a changed
// set restarts the CLI on the same session.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createGrokTurnRunner } from './grok-turn-runner.mjs';

const GATEWAY = { url: 'http://127.0.0.1:4567', token: 'oarg1_conv.mac', servers: [{ name: 'docs', timeoutMs: 1000 }, { name: 'tracker' }] };
const message = (id) => ({ message: { id, conversationId: 'conv-gw', text: 'hi', relayMode: 'agent' } });

function runner({ getSessionTools, getMcpGateway, dataDir = '/srv/oar/data' }) {
  const handleOptions = [];
  async function* quickTurn() {
    yield { channel: 'result', payload: { text: 'ok', isError: false, errorMessage: '', stopReason: 'end_turn', model: 'grok-4.5' } };
  }
  const api = async () => ({});
  const run = createGrokTurnRunner({
    api,
    sdkSessionId: 'conv-gw',
    cwd: process.cwd(),
    defaultModel: 'grok-4.5',
    nodePath: '/usr/local/bin/node',
    // USERNAME as a worker's env has it: on Windows the handoff folder's ACL names that user.
    env: { COPILOT_WEB_RELAY_CONFIG: '/srv/oar/server/config.json', COPILOT_WEB_RELAY_DATA_DIR: dataDir, OAR_AGENT_TOKEN: 'oara1_never', USERNAME: os.userInfo().username },
    createAgentHandleImpl: async (options) => {
      const file = path.join(dataDir, 'run', 'mcp-bridge', 'conv-gw', 'docs.code');
      handleOptions.push({ ...options, codeAtStart: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' });
      return { sessionId: 'sess-gw', close: async () => {}, loadedFresh: false };
    },
    startGrokTurnImpl: () => quickTurn(),
    getPreviewInstructions: async () => '',
    getSessionTools,
    getMcpGateway,
  });
  return { run, handleOptions };
}

test('a server on gets a shim entry after OAR\'s own; no token in the ACP entries', async () => {
  const { run, handleOptions } = runner({ getSessionTools: () => ({ 'mcp.docs': true }), getMcpGateway: () => GATEWAY });
  await run.handlePendingPayload(message('m1'));
  const names = handleOptions[0].mcpServers.map((entry) => entry.name);
  assert.deepEqual(names, ['oar', 'docs']);
  const shim = handleOptions[0].mcpServers[1];
  assert.ok(shim.args[0].endsWith('oar-mcp-bridge.mjs'));
  // The data folder as the worker resolves it (path.resolve: a drive letter on Windows).
  assert.deepEqual(shim.args.slice(1), ['--server', 'docs', '--url', 'http://127.0.0.1:4567', '--handoff', path.join(path.resolve('/srv/oar/data'), 'run', 'mcp-bridge', 'conv-gw', 'docs.code')]);
  assert.deepEqual(shim.env, [{ name: 'COPILOT_WEB_RELAY_DATA_DIR', value: '/srv/oar/data' }, { name: 'COPILOT_WEB_RELAY_CONFIG', value: '/srv/oar/server/config.json' }]);
  const text = JSON.stringify(handleOptions[0].mcpServers);
  assert.ok(!text.includes('oarg1_') && !text.includes('oara1_'));
  await run.dispose();
});

test('a changed set of servers restarts the CLI on the same session; the same set does not', async () => {
  let tools = { 'mcp.docs': true };
  let gateway = GATEWAY;
  const { run, handleOptions } = runner({ getSessionTools: () => tools, getMcpGateway: () => gateway });
  await run.handlePendingPayload(message('m1'));
  await run.handlePendingPayload(message('m2'));
  assert.equal(handleOptions.length, 1);
  tools = { 'mcp.docs': true, 'mcp.tracker': true };
  await run.handlePendingPayload(message('m3'));
  assert.equal(handleOptions.length, 2);
  assert.equal(handleOptions[1].nativeSessionId, 'sess-gw');
  assert.deepEqual(handleOptions[1].mcpServers.map((entry) => entry.name), ['oar', 'docs', 'tracker']);
  gateway = null;
  await run.handlePendingPayload(message('m4'));
  assert.deepEqual(handleOptions[2].mcpServers.map((entry) => entry.name), ['oar']);
  await run.dispose();
});

test('the one-time code is in its handoff file when the CLI starts; a new delivery\'s code does not restart it', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-handoff-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let code = 'A'.repeat(43);
  const gateway = () => ({ url: 'http://127.0.0.1:4567', servers: [{ name: 'docs', handoff: code }] });
  const { run, handleOptions } = runner({ getSessionTools: () => ({ 'mcp.docs': true }), getMcpGateway: gateway, dataDir });
  await run.handlePendingPayload(message('m1'));
  assert.equal(handleOptions[0].codeAtStart, 'A'.repeat(43));
  assert.ok(!JSON.stringify(handleOptions[0].mcpServers).includes(code), 'no code in the ACP entries');
  code = 'B'.repeat(43);
  await run.handlePendingPayload(message('m2'));
  assert.equal(handleOptions.length, 1);
  await run.dispose();
});

test('only gateway servers (OAR tools off): no OAR note in the prompt', async () => {
  const { run, handleOptions } = runner({ getSessionTools: () => ({ relay_tool: false, preview: false, 'mcp.docs': true }), getMcpGateway: () => GATEWAY });
  await run.handlePendingPayload(message('m1'));
  assert.deepEqual(handleOptions[0].mcpServers.map((entry) => entry.name), ['docs']);
  await run.dispose();
});

test('the worker keeps the delivered gateway and hands it to the runner', () => {
  const source = fs.readFileSync(new URL('./grok-session-worker.mjs', import.meta.url), 'utf8');
  assert.match(source, /\n\s+getMcpGateway: \(\) => mcpGateway,\n/);
  assert.match(source, /\n\s+mcpGateway = resolveDeliveredMcpGateway\(mcpGateway, pending\?\.settings\);\n/);
});
