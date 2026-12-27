import nodeTest from 'node:test';

// Every test has its own deadline: a hang fails it instead of stalling the run.
const test = (name, fn) => nodeTest(name, { timeout: 30000 }, fn);
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  GEMINI_PLAN_ACCEPTS_IMAGES,
  buildGeminiPlanPromptBlocks,
  createGeminiPlanMcpServers,
  createGeminiPlanPromptPrefix,
  geminiPlanImagesAccepted,
  geminiPlanMcpToolOf,
  geminiPlanToolNamesNote,
  oarToolsOn,
} from './gemini-plan-tools.mjs';
import { OAR_MCP_CALLER_KIND_ENV, OAR_MCP_SERVER_SCRIPT_PATH, OAR_MCP_STEP_ONLY_ENV } from '../mcp/oar-mcp-server.mjs';
import { RELAY_CREDENTIAL_PATTERN, mintAgentTokenWithKey } from '../../shared/relay-credentials.mjs';
import { loadAgentToken } from '../../shared/worker-runtime/config-loader.mjs';

const RELAY_ENV = {
  COPILOT_WEB_RELAY_CONFIG: '/home/dev/oar/server/config.json',
  COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:3333',
  OAR_AGENT_TOKEN: 'oara1_s.ZmFrZQ.ZmFrZS1tYWM',
  OAR_STEP_TOKEN: 'oart1_ZmFrZQ.ZmFrZS1tYWM',
  OAR_TOOLS_POLICY: 'decision',
  GEMINI_API_KEY: 'fake-key',
  PATH: '/usr/bin',
};

function serversFor(tools, options = {}) {
  return createGeminiPlanMcpServers({ conversationId: 'conv-1', env: RELAY_ENV, nodePath: '/usr/bin/node', ...options })(tools);
}
const envOf = (entry) => Object.fromEntries(entry.env.map(({ name, value }) => [name, value]));

test('one stdio entry `oar` for the conversation, with --tools per selection and the gemini-plan caller kind', () => {
  const [entry, ...rest] = serversFor(null);
  assert.equal(rest.length, 0);
  assert.equal(entry.name, 'oar');
  assert.equal(entry.command, '/usr/bin/node');
  assert.deepEqual(entry.args, [OAR_MCP_SERVER_SCRIPT_PATH, '--conversation-id', 'conv-1', '--tools', 'relay_tool,preview']);
  assert.deepEqual(envOf(entry), {
    COPILOT_WEB_RELAY_CONFIG: '/home/dev/oar/server/config.json',
    COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:3333',
    [OAR_MCP_CALLER_KIND_ENV]: 'gemini-plan',
  });
  assert.deepEqual(serversFor({ preview: false })[0].args.slice(-2), ['--tools', 'relay_tool']);
  assert.deepEqual(serversFor({ relay_tool: false })[0].args.slice(-2), ['--tools', 'preview']);
  assert.deepEqual(serversFor({ relay_tool: false, preview: false }), []);
});

test('no relay credential and no policy variable crosses ACP in the entry', () => {
  for (const tools of [null, { preview: false }]) {
    for (const toolsPolicy of ['', 'decision']) {
      const servers = serversFor(tools, { toolsPolicy });
      const text = JSON.stringify(servers);
      assert.equal(text.match(RELAY_CREDENTIAL_PATTERN), null, `${toolsPolicy} ${JSON.stringify(tools)}`);
      for (const entry of servers) {
        const names = Object.keys(envOf(entry));
        for (const banned of ['OAR_AGENT_TOKEN', 'OAR_STEP_TOKEN', 'OAR_TOOLS_POLICY', 'GEMINI_API_KEY', 'PATH']) assert.ok(!names.includes(banned), banned);
      }
    }
  }
});

test('a step_result-only session gets relay_tool alone, whatever the selection says', () => {
  assert.deepEqual(oarToolsOn({ relay_tool: false }, { toolsPolicy: 'decision' }), ['relay_tool']);
  assert.deepEqual(serversFor({ relay_tool: false, preview: true }, { toolsPolicy: 'none' })[0].args.slice(-2), ['--tools', 'relay_tool']);
});

test('a step-only policy marks the server launch step-only; a normal one does not', () => {
  for (const toolsPolicy of ['decision', 'none']) {
    const [entry] = serversFor(null, { toolsPolicy });
    assert.equal(envOf(entry)[OAR_MCP_STEP_ONLY_ENV], '1', toolsPolicy);
  }
  for (const toolsPolicy of ['', 'all']) {
    const [entry] = serversFor(null, { toolsPolicy });
    assert.equal(OAR_MCP_STEP_ONLY_ENV in envOf(entry), false, toolsPolicy);
  }
});

test('the operator switch and a missing launch leave agy without the server', () => {
  assert.deepEqual(createGeminiPlanMcpServers({ conversationId: 'conv-1', env: { ...RELAY_ENV, OAR_MCP_SERVER: '0' } })(null), []);
  assert.deepEqual(createGeminiPlanMcpServers({ conversationId: 'conv-1', launch: null })(null), []);
  assert.deepEqual(createGeminiPlanMcpServers({ conversationId: '', env: RELAY_ENV })(null), [], 'no conversation: no server');
});

test('MCP identity of a tool call: both shapes, foreign and unknown ones', () => {
  assert.deepEqual(geminiPlanMcpToolOf('mcp_oar_relay_tool', { action: 'x' }), { server: 'oar', tool: 'relay_tool', key: 'relay_tool', input: { action: 'x' } });
  assert.deepEqual(geminiPlanMcpToolOf('call_mcp_tool', { server: 'oar', tool: 'preview', arguments: { action: 'list' } }), { server: 'oar', tool: 'preview', key: 'preview', input: { action: 'list' } });
  assert.equal(geminiPlanMcpToolOf('mcp_files_read', {}).key, null);
  assert.deepEqual(geminiPlanMcpToolOf('call_mcp_tool', { server: 'oar' }), { unknown: true });
  assert.deepEqual(geminiPlanMcpToolOf('mcp_', {}), { unknown: true });
  assert.equal(geminiPlanMcpToolOf('read_file', {}), null);
});

test('the prompt note names the tools as agy lists them, once per agy process', () => {
  assert.match(geminiPlanToolNamesNote(['relay_tool', 'preview']), /`mcp_oar_relay_tool` and `mcp_oar_preview`.*150 seconds/);
  assert.doesNotMatch(geminiPlanToolNamesNote(['preview']), /150/);
  assert.equal(geminiPlanToolNamesNote([]), '');
  let tools = null;
  const prefix = createGeminiPlanPromptPrefix({ getSessionTools: () => tools });
  const first = {};
  assert.match(prefix({}, { agent: first }), /mcp_oar_relay_tool/);
  prefix.promptDelivered({ agent: first });
  assert.equal(prefix({}, { agent: first }), '');
  tools = { relay_tool: false, preview: false };
  assert.equal(prefix({}, { agent: {} }), '', 'no OAR tool on: no note');
  tools = { preview: false };
  assert.match(prefix({}, { agent: {} }), /`mcp_oar_relay_tool`\./);
});

test('images: off until G6 verifies them; when on, only inline data URLs of image types become blocks', () => {
  assert.equal(GEMINI_PLAN_ACCEPTS_IMAGES, false);
  const attachments = [
    { name: 'shot.png', type: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
    { name: 'disk.png', type: 'image/png', path: '/home/dev/work/disk.png' },
    { name: 'page.html', dataUrl: 'data:text/html;base64,PGgxPg==' },
  ];
  const capable = { promptCapabilities: { image: true } };
  assert.deepEqual(buildGeminiPlanPromptBlocks('hi', attachments, capable), [{ type: 'text', text: 'hi' }]);
  assert.equal(geminiPlanImagesAccepted(capable), false);
  assert.equal(geminiPlanImagesAccepted({ acceptsImages: true, promptCapabilities: {} }), false);
  assert.deepEqual(buildGeminiPlanPromptBlocks('hi', attachments, { acceptsImages: true, promptCapabilities: {} }), [{ type: 'text', text: 'hi' }]);
  assert.deepEqual(buildGeminiPlanPromptBlocks('hi', attachments, { acceptsImages: true, ...capable }), [
    { type: 'text', text: 'hi' },
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
  ]);
});

// The environment agy runs in is built from an allow-list (the host module's
// shape, copied here: a few POSIX basics, the user's network settings, the
// private home as HOME; every OAR_*, GEMINI_*, GOOGLE_*, AGY_*, CLOUDSDK_*
// dropped). agy may hand its MCP servers only that plus the entry's env.
function agyLikeEnv(env, privateHome) {
  const pass = ['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ', 'TMPDIR', 'XDG_RUNTIME_DIR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (/^(GEMINI_|GOOGLE_|AGY_|CLOUDSDK_|OAR_)/i.test(name)) continue;
    if (pass.includes(name) || name.startsWith('LC_')) out[name] = value;
  }
  return { ...out, HOME: privateHome, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
}

test('the MCP child finds the relay secrets through the entry env when agy strips its own env', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-plan-mcp-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dataDir = path.join(dir, 'state');
  fs.mkdirSync(dataDir);
  const agentKey = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(dataDir, 'relay-secrets.json'), JSON.stringify({ version: 1, agentKey }));
  // A config with no dataDir: only the env variable names the data folder (`oar start`).
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ port: 3333 }));
  const relayEnv = {
    PATH: '/usr/bin', LANG: 'C.UTF-8', HOME: '/home/dev',
    COPILOT_WEB_RELAY_CONFIG: configPath, COPILOT_WEB_RELAY_DATA_DIR: dataDir,
    OAR_AGENT_TOKEN: 'oara1_s.ZmFrZQ.ZmFrZS1tYWM',
  };
  const [entry] = createGeminiPlanMcpServers({ conversationId: 'conv-1', env: relayEnv, nodePath: '/usr/bin/node' })(null);
  const stripped = agyLikeEnv(relayEnv, path.join(dir, 'agy-home'));
  const childEnv = { ...stripped, ...envOf(entry) };
  assert.equal(childEnv.OAR_AGENT_TOKEN, undefined, 'no token reaches the child through agy');
  assert.equal(childEnv.COPILOT_WEB_RELAY_DATA_DIR, dataDir);
  assert.equal(childEnv.COPILOT_WEB_RELAY_CONFIG, configPath);
  const token = loadAgentToken({ env: childEnv, configPath: childEnv.COPILOT_WEB_RELAY_CONFIG, conversationId: 'conv-1' });
  assert.equal(token, mintAgentTokenWithKey(agentKey, { kind: 's', subject: 'conv-1' }));
  // Without the entry's data folder the child would find no secrets file.
  const bare = { ...stripped, COPILOT_WEB_RELAY_CONFIG: configPath };
  assert.equal(loadAgentToken({ env: bare, configPath, conversationId: 'conv-1', serverDir: path.join(dir, 'nowhere') }), '');
});

test('a foreign MCP server with a tool named relay_tool or preview is not ours', () => {
  assert.equal(geminiPlanMcpToolOf('mcp_files_relay_tool', {}).key, null);
  assert.equal(geminiPlanMcpToolOf('call_mcp_tool', { server: 'files', tool: 'relay_tool' }).key, null);
  assert.equal(geminiPlanMcpToolOf('call_mcp_tool', { server: 'oar-evil', tool: 'preview' }).key, null);
});
