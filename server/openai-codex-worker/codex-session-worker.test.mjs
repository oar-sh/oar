import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CODEX_MCP_TOOL_TIMEOUT_SEC, CODEX_TERMINATE_METHOD, CODEX_WORKER_ENV, buildCodexThreadConfig, createCodexWorkerControl, codexOarToolsOn, codexSubagentsOn, takeCodexWorkerEnv } from './codex-session-worker.mjs';
import { CODEX_TAP_TOKEN_CONFIG_KEY, buildCodexConfig } from '../openai-codex/codex-config.mjs';
import { isMainModule } from '../../shared/worker-runtime/is-main-module.mjs';
import { SESSION_TOOLS_ENV, applyAgentTools, defaultTools, readSessionTools, toolKeysIgnored } from '../../shared/session-tools.mjs';
import { resolveDeliveredSessionTools, sessionToolsFromEnv } from '../claude-worker/claude-session-tools.mjs';
import { isMainModule as bridgeIsMainModule } from '../model-bridge/bridge-session-worker.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(__dirname, 'codex-session-worker.mjs');
const TOKEN = ['tap', 'token', 'for', 'tests', 'only', '0123456789'].join('-');

test('the worker takes the key, the step token and the policy out of its environment, and every OPENAI_/CODEX_ variable', () => {
  const env = {
    [CODEX_WORKER_ENV.apiKey]: ['sk', 'proj', 'FAKEFAKEFAKE'].join('-'),
    OPENAI_CODEX_RELAY_MODEL: 'gpt-6.2-sol',
    OPENAI_CODEX_BASE_URL: 'https://openai.example.com/v1',
    OPENAI_LOG: 'debug',
    CODEX_HOME: '/home/dev/.codex',
    OAR_TOOLS_POLICY: 'decision',
    OAR_STEP_TOKEN: 'oart1_fake',
    COPILOT_WEB_RELAY_DATA_DIR: '/data',
    PATH: '/usr/bin',
  };
  const settings = takeCodexWorkerEnv(env);
  assert.equal(settings.apiKey.startsWith('sk-proj-'), true);
  assert.deepEqual({ ...settings, apiKey: undefined }, { apiKey: undefined, model: 'gpt-6.2-sol', baseUrl: 'https://openai.example.com/v1', dataDir: '/data', toolsPolicy: 'decision', plan: false, billingResume: '' });
  assert.deepEqual(env, { COPILOT_WEB_RELAY_DATA_DIR: '/data', PATH: '/usr/bin' });
  assert.equal(takeCodexWorkerEnv({ OAR_TOOLS_POLICY: 'anything' }).toolsPolicy, '');
  // A billing switch's launch: the thread to resume is taken, and leaves the environment.
  const switching = { OPENAI_CODEX_BILLING_RESUME: ' thread-1 ', PATH: '/usr/bin' };
  assert.equal(takeCodexWorkerEnv(switching).billingResume, 'thread-1');
  assert.deepEqual(switching, { PATH: '/usr/bin' });
});

test('builtin.web off for a Codex session reaches the worker: web search disabled; a map without the key keeps it live', () => {
  const asked = { 'builtin.web': false };
  assert.deepEqual(toolKeysIgnored('openai-codex', asked), [], 'Codex switches web search: an agent\'s write is not ignored');
  const stored = JSON.stringify(applyAgentTools('{}', asked, defaultTools()));
  // The relay hands the worker the session's full map in its environment.
  const atStart = sessionToolsFromEnv({ [SESSION_TOOLS_ENV]: JSON.stringify(readSessionTools(stored)) });
  assert.equal(buildCodexThreadConfig({ tapToken: TOKEN, tools: atStart }).web_search, 'disabled');
  // A change on a later turn comes with the delivery.
  const later = resolveDeliveredSessionTools(readSessionTools(''), { sessionTools: stored });
  assert.equal(buildCodexThreadConfig({ tapToken: TOKEN, tools: later }).web_search, 'disabled');
  // A session from before (no builtin.web in its map) keeps web search on.
  const before = sessionToolsFromEnv({ [SESSION_TOOLS_ENV]: JSON.stringify(readSessionTools('{"builtin.shell":false}')) });
  assert.equal(buildCodexThreadConfig({ tapToken: TOKEN, tools: before }).web_search, 'live');
});

test('builtin.subagents off for a Codex session reaches the worker: sub-agents off on the key and the plan; on by default', () => {
  const asked = { 'builtin.subagents': false };
  for (const provider of ['openai-codex', 'codex-plan']) assert.deepEqual(toolKeysIgnored(provider, asked), [], provider + ' switches sub-agents: an agent\'s write is not ignored');
  assert.equal(defaultTools()['builtin.subagents'], true, 'the default stays on');
  const stored = JSON.stringify(applyAgentTools('{}', asked, defaultTools()));
  // The relay hands the worker the session's full map in its environment.
  const atStart = sessionToolsFromEnv({ [SESSION_TOOLS_ENV]: JSON.stringify(readSessionTools(stored)) });
  assert.equal(codexSubagentsOn(atStart), false);
  assert.deepEqual(buildCodexConfig({ tapPort: 1, subagents: codexSubagentsOn(atStart) }).agents, { enabled: false });
  assert.equal(buildCodexThreadConfig({ tapToken: '', tools: atStart, mode: 'plan' })['agents.enabled'], false);
  // A change on a later turn comes with the delivery.
  const later = resolveDeliveredSessionTools(readSessionTools(''), { sessionTools: stored });
  assert.equal(codexSubagentsOn(later), false);
  assert.equal(buildCodexThreadConfig({ tapToken: '', tools: later, mode: 'plan' })['agents.enabled'], false);
  // A session from before (no builtin.subagents in its map) and one without a map keep sub-agents on.
  const before = sessionToolsFromEnv({ [SESSION_TOOLS_ENV]: JSON.stringify(readSessionTools('{"builtin.shell":false}')) });
  assert.equal(codexSubagentsOn(before), true);
  assert.equal(codexSubagentsOn(null), true);
  assert.deepEqual(buildCodexConfig({ tapPort: 1, subagents: codexSubagentsOn(before) }).agents, { enabled: true });
  assert.equal(buildCodexThreadConfig({ tapToken: '', tools: before, mode: 'plan' })['agents.enabled'], true);
  // Key mode carries it in the thread config as well, so a change gives a new config (the runner restarts Codex).
  assert.equal(buildCodexThreadConfig({ tapToken: TOKEN, tools: atStart })['agents.enabled'], false);
  assert.equal(buildCodexThreadConfig({ tapToken: TOKEN, tools: before })['agents.enabled'], true);
  assert.notDeepEqual(buildCodexThreadConfig({ tapToken: TOKEN, tools: atStart }), buildCodexThreadConfig({ tapToken: TOKEN, tools: before }));
});

test('the thread config: the tap token, OAR\'s MCP server with the tools that are on and the data dir, web search per builtin.web', () => {
  const mcpLaunch = { command: '/usr/bin/node', args: ['/oar/server/mcp/oar-mcp-server.mjs', '--conversation-id', 'conv-1'], env: { COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:1' } };
  const all = buildCodexThreadConfig({ tapToken: TOKEN, mcpLaunch, dataDir: '/data dir' });
  assert.equal(all[CODEX_TAP_TOKEN_CONFIG_KEY], TOKEN);
  assert.equal(all.web_search, 'live');
  assert.deepEqual(all['mcp_servers.oar'], {
    command: '/usr/bin/node',
    args: ['/oar/server/mcp/oar-mcp-server.mjs', '--conversation-id', 'conv-1', '--tools', 'relay_tool,preview'],
    env: { COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:1', COPILOT_WEB_RELAY_DATA_DIR: '/data dir' },
    startup_timeout_sec: 30,
    tool_timeout_sec: CODEX_MCP_TOOL_TIMEOUT_SEC,
  });
  assert.ok(CODEX_MCP_TOOL_TIMEOUT_SEC > 600, 'longer than relay_tool\'s own wait');
  const some = buildCodexThreadConfig({ tapToken: TOKEN, mcpLaunch, tools: { preview: false, 'builtin.web': false } });
  assert.deepEqual(some['mcp_servers.oar'].args.slice(-2), ['--tools', 'relay_tool']);
  assert.equal(some.web_search, 'disabled');
  assert.equal(buildCodexThreadConfig({ tapToken: TOKEN, mcpLaunch, tools: { preview: false, relay_tool: false } })['mcp_servers.oar'], undefined);
  assert.equal(buildCodexThreadConfig({ tapToken: TOKEN, mcpLaunch: null })['mcp_servers.oar'], undefined);
  const step = buildCodexThreadConfig({ tapToken: TOKEN, mcpLaunch, tools: { relay_tool: false }, toolsPolicy: 'decision' });
  assert.deepEqual(step['mcp_servers.oar'].args.slice(-2), ['--tools', 'relay_tool'], 'the step policy keeps relay_tool for step_result');
  assert.equal(step.web_search, 'disabled');
  assert.deepEqual(codexOarToolsOn(null), ['relay_tool', 'preview']);
});

test('the main guard is path-based: importing the worker runs nothing; started by a path with a space, it runs', { skip: process.platform === 'win32' && 'a symlink needs privileges on Windows' }, () => {
  assert.equal(isMainModule, bridgeIsMainModule, 'one guard, the bridge worker re-exports it');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex worker '));
  try {
    const link = path.join(dir, 'with space.mjs');
    fs.symlinkSync(WORKER, link);
    // No --session-id: main() runs and stops at once with its own message.
    const result = spawnSync(process.execPath, [link], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 20_000 });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /openai-codex-session-worker: missing --session-id/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the worker control: stop_background_task goes to the row\'s Stop; any other control is ignored', async () => {
  const stops = [];
  const control = createCodexWorkerControl({ taskPublisher: { stop: (taskId) => { stops.push(taskId); return true; } } });
  assert.equal(await control({ type: 'stop_background_task', taskId: ' call_bg ' }), true);
  assert.equal(await control({ type: 'something_else', taskId: 'x' }), false);
  assert.equal(await control(null), false);
  assert.deepEqual(stops, ['call_bg']);
  // The app-server method Stop uses (0.174 schema).
  assert.equal(CODEX_TERMINATE_METHOD, 'thread/backgroundTerminals/terminate');
});

test('plan mode: Codex stderr and turn errors pass the account scrub before the worker log; mutant: a key worker without a tap scrubs nothing', async () => {
  const { codexWorkerScrubFor } = await import('./codex-session-worker.mjs');
  const jwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJzdWIiOiJmYWtlLXdvcmtlciJ9', 'ZmFrZS1zaWduYXR1cmUtd29ya2Vy'].join('.');
  const refresh = 'rt_FAKEworker0refresh.forTests0only0C.QWxsRmFrZQ';
  const line = `codex stderr: refresh failed with ${refresh}; Authorization: Bearer ${jwt}; turn error id_token=${jwt}`;
  const out = codexWorkerScrubFor({ plan: true })(line);
  assert.ok(!out.includes(jwt), out);
  assert.ok(!out.includes(refresh.slice(3)), out);
  assert.match(out, /rt_\[redacted\]/);
  const unscrubbed = codexWorkerScrubFor({ plan: false, tap: null })(line);
  assert.ok(unscrubbed.includes(jwt) && unscrubbed.includes(refresh), 'the check finds a worker that scrubs nothing');
});
