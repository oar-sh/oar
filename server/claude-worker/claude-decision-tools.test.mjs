import test from 'node:test';
import assert from 'node:assert/strict';

// Loads the Claude Agent SDK (zod, createSdkMcpServer) from the test SDK
// folder (npm run test:sdks; see agent-sdk-loader.mjs).
import {
  CLAUDE_BUILTIN_TOOLS,
  STEP_MCP_SERVER_NAME,
  STEP_RESULT_TOOL,
  createStepMcpServer,
  createStepResultToolDefinition,
  decisionCanUseTool,
  decisionSessionOptions,
  decisionSpawnEnv,
  toolsPolicyFromEnv,
} from './claude-decision-tools.mjs';
import { RELAY_MCP_SERVER_NAME, startClaudeSession } from './claude-sdk-adapter.mjs';

const FAKE_AGENT = 'oara1_fake-agent-token';
const FAKE_STEP = 'oart1_fake.step-token';

function capture(overrides = {}) {
  let captured = null;
  const turn = startClaudeSession({
    content: null,
    cwd: '/home/dev/work',
    api: async () => ({}),
    getConversationId: () => 'conv-7',
    canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
    readOnlyImport: () => false,
    queryImpl: (params) => {
      captured = params;
      return { setPermissionMode: async () => { throw new Error('reached the CLI'); } };
    },
    ...overrides,
  });
  return { options: captured.options, turn };
}

test('toolsPolicyFromEnv: decision or none, anything else is no policy', () => {
  assert.equal(toolsPolicyFromEnv({ OAR_TOOLS_POLICY: 'decision' }), 'decision');
  assert.equal(toolsPolicyFromEnv({ OAR_TOOLS_POLICY: ' none ' }), 'none');
  assert.equal(toolsPolicyFromEnv({ OAR_TOOLS_POLICY: 'full' }), '');
  assert.equal(toolsPolicyFromEnv({}), '');
});

test('decisionSessionOptions: no built-in tool, by the tools list and by name', () => {
  const options = decisionSessionOptions({ cwd: '/home/dev/work' }, { stepMcpServer: { type: 'sdk' } });
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.disallowedTools, [...CLAUDE_BUILTIN_TOOLS]);
  for (const name of ['Bash', 'Write', 'Edit', 'Read', 'WebFetch', 'Agent', 'Task']) assert.ok(options.disallowedTools.includes(name), name);
  assert.deepEqual(options.allowedTools, [STEP_RESULT_TOOL]);
  assert.equal(STEP_RESULT_TOOL, 'mcp__oar_step__step_result');
});

test('decisionSessionOptions: the step server alone, strict, and no settings file', () => {
  const server = { type: 'sdk', name: STEP_MCP_SERVER_NAME };
  const options = decisionSessionOptions({ mcpServers: { relay: { type: 'sdk' }, other: { command: 'x' } } }, { stepMcpServer: server });
  assert.deepEqual(options.mcpServers, { [STEP_MCP_SERVER_NAME]: server });
  assert.equal(options.strictMcpConfig, true);
  assert.deepEqual(options.settingSources, []);
  const none = decisionSessionOptions({}, { stepMcpServer: null });
  assert.deepEqual(none.mcpServers, {});
  assert.deepEqual(none.allowedTools, []);
});

test('decisionSessionOptions: dontAsk whatever was asked, a bypass default included; no hooks', () => {
  const options = decisionSessionOptions({
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    settings: { autoCompactWindow: 200_000, permissions: { defaultMode: 'bypassPermissions', allow: ['Bash'] } },
    hooks: { PreToolUse: [] },
  });
  assert.equal(options.permissionMode, 'dontAsk');
  assert.equal('allowDangerouslySkipPermissions' in options, false);
  assert.deepEqual(options.settings, { autoCompactWindow: 200_000, permissions: { defaultMode: 'dontAsk' } });
  assert.equal('hooks' in options, false);
});

test('decisionCanUseTool: step_result is allowed, everything else is denied', async () => {
  assert.deepEqual(await decisionCanUseTool(STEP_RESULT_TOOL, { run: 'r' }), { behavior: 'allow', updatedInput: { run: 'r' } });
  for (const name of ['Bash', 'mcp__relay__relay_tool', 'mcp__oar_step__other', 'step_result']) {
    assert.equal((await decisionCanUseTool(name, {})).behavior, 'deny', name);
  }
  assert.equal(decisionSessionOptions({ canUseTool: async () => ({ behavior: 'allow' }) }).canUseTool, decisionCanUseTool);
});

test('decisionSpawnEnv: the CLI gets neither the agent token nor the step token nor the policy', () => {
  const env = decisionSpawnEnv({ PATH: '/usr/bin', OAR_AGENT_TOKEN: FAKE_AGENT, OAR_STEP_TOKEN: FAKE_STEP, OAR_TOOLS_POLICY: 'decision' });
  assert.deepEqual(env, { PATH: '/usr/bin' });
  assert.equal(JSON.stringify(decisionSessionOptions({ env: { HOME: '/home/dev', OAR_AGENT_TOKEN: FAKE_AGENT } }).env), JSON.stringify({ HOME: '/home/dev' }));
});

test('the step_result tool reports to this relay for this conversation, whatever relay is named', async () => {
  const calls = [];
  const tool = createStepResultToolDefinition({
    stepApi: async (method, route, body) => { calls.push({ method, route, body }); return { ok: true }; },
    getConversationId: () => 'conv-7',
  });
  const out = await tool.handler({ relay: 'peer-b', run: 'run-1', step: 'step-1', outputs: { x: 'y' } }, {});
  assert.deepEqual(calls, [{ method: 'POST', route: '/api/remote-relays/tool', body: { conversationId: 'conv-7', action: 'step_result', args: { relay: 'this', run: 'run-1', step: 'step-1', status: 'ok', outputs: { x: 'y' } } } }]);
  assert.deepEqual(JSON.parse(out.content[0].text), { ok: true });
  const failed = createStepResultToolDefinition({ stepApi: async () => { throw new Error('down'); }, getConversationId: () => 'conv-7' });
  assert.equal(JSON.parse((await failed.handler({ run: 'r', step: 's' }, {})).content[0].text).ok, false);
});

test('the step server carries step_result and nothing else', () => {
  const server = createStepMcpServer({ stepApi: async () => ({}), getConversationId: () => 'conv-7' });
  assert.equal(server.type, 'sdk');
  assert.equal(server.name, STEP_MCP_SERVER_NAME);
  assert.deepEqual(Object.keys(server.instance._registeredTools), ['step_result']);
});

test('startClaudeSession with a policy: the decision options over the session, no relay server, a bypass default ignored', async () => {
  for (const toolsPolicy of ['decision', 'none']) {
    const { options, turn } = capture({ toolsPolicy, stepApi: async () => ({}), relayMode: 'bypass' });
    assert.equal(options.permissionMode, 'dontAsk', toolsPolicy);
    assert.equal(options.settings.permissions.defaultMode, 'dontAsk');
    assert.deepEqual(Object.keys(options.mcpServers), [STEP_MCP_SERVER_NAME]);
    assert.equal(RELAY_MCP_SERVER_NAME in options.mcpServers, false);
    assert.deepEqual(options.allowedTools, [STEP_RESULT_TOOL]);
    assert.deepEqual(options.tools, []);
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(options.settingSources, []);
    assert.equal(options.canUseTool, decisionCanUseTool);
    assert.equal('hooks' in options, false, 'the import hook is gone too');
    for (const key of ['OAR_AGENT_TOKEN', 'OAR_STEP_TOKEN', 'OAR_TOOLS_POLICY']) assert.equal(key in (options.env || {}), false, key);
    // A relay mode change does not reach the CLI.
    await turn.setPermissionMode('bypassPermissions');
  }
});

test('startClaudeSession with a policy and no step client: no tool at all', () => {
  const { options } = capture({ toolsPolicy: 'decision', stepApi: null });
  assert.deepEqual(options.mcpServers, {});
  assert.deepEqual(options.allowedTools, []);
});

test('startClaudeSession without a policy is as before: the relay server, the caller\'s canUseTool, the relay mode', () => {
  const canUseTool = async () => ({ behavior: 'allow' });
  const { options } = capture({ canUseTool, relayMode: 'agent' });
  assert.ok(options.mcpServers[RELAY_MCP_SERVER_NAME]);
  assert.equal(options.canUseTool, canUseTool);
  assert.equal(options.permissionMode, 'default');
  for (const key of ['tools', 'strictMcpConfig', 'allowedTools', 'disallowedTools']) assert.equal(key in options, false, key);
});
