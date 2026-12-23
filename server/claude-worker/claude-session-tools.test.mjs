import test from 'node:test';
import assert from 'node:assert/strict';

import { RELAY_MCP_SERVER_NAME, startClaudeSession } from './claude-sdk-adapter.mjs';
import { CLAUDE_BUILTIN_TOOLS } from './claude-decision-tools.mjs';
import {
  claudeToolSelection,
  guardCanUseTool,
  resolveDeliveredSessionTools,
  sameSessionTools,
  sessionToolsFromEnv,
} from './claude-session-tools.mjs';
import { BUILTIN_TOOL_CATEGORIES, BUILTIN_TOOL_NAMES, readSessionTools } from '../../shared/session-tools.mjs';

// The session's tool selection as the Claude worker applies it: OAR's tools
// on the relay server, the built-in categories as disallowedTools and a
// canUseTool refusal, a tools-policy session untouched.

const allOn = () => readSessionTools('');
const withOff = (...keys) => ({ ...allOn(), ...Object.fromEntries(keys.map((key) => [key, false])) });

function spawnOptions(params = {}) {
  let captured = null;
  startClaudeSession({
    content: null,
    cwd: '/workspace',
    api: async () => ({ ok: true }),
    getConversationId: () => 'conv-1',
    queryImpl: (query) => { captured = query; return {}; },
    ...params,
  });
  return captured.options;
}

const relayTools = (options) => Object.keys(options.mcpServers?.[RELAY_MCP_SERVER_NAME]?.instance._registeredTools || {});

test('the relay server carries only the OAR tools that are on', () => {
  assert.deepEqual(relayTools(spawnOptions({ sessionTools: allOn() })), ['preview', 'relay_tool']);
  assert.deepEqual(relayTools(spawnOptions({ sessionTools: withOff('preview') })), ['relay_tool']);
  assert.deepEqual(relayTools(spawnOptions({ sessionTools: withOff('relay_tool') })), ['preview']);
});

test('with relay_tool and preview both off there is no relay server', () => {
  const options = spawnOptions({ sessionTools: withOff('relay_tool', 'preview') });
  assert.equal('mcpServers' in options, false);
});

test('a missing or null selection is every tool on, as before', () => {
  for (const sessionTools of [undefined, null]) {
    const options = spawnOptions({ sessionTools });
    assert.deepEqual(relayTools(options), ['preview', 'relay_tool']);
    assert.equal('disallowedTools' in options, false);
  }
  assert.equal('disallowedTools' in spawnOptions({ sessionTools: allOn() }), false);
  assert.deepEqual(sessionToolsFromEnv({}), allOn());
  assert.deepEqual(sessionToolsFromEnv({ OAR_SESSION_TOOLS: JSON.stringify(withOff('preview')) }), withOff('preview'));
});

test('each built-in category that is off goes into disallowedTools, by its names', () => {
  for (const category of BUILTIN_TOOL_CATEGORIES) {
    const options = spawnOptions({ sessionTools: withOff(`builtin.${category}`) });
    const names = BUILTIN_TOOL_NAMES.claude[category];
    assert.deepEqual(options.disallowedTools, [...names], category);
    // Turning a built-in off leaves OAR's tools alone.
    assert.deepEqual(relayTools(options), ['preview', 'relay_tool'], category);
  }
  const options = spawnOptions({ sessionTools: withOff('builtin.shell', 'builtin.web') });
  assert.deepEqual(options.disallowedTools, ['Bash', 'BashOutput', 'KillShell', 'Monitor', 'PowerShell', 'WebFetch', 'WebSearch']);
  // The newer CLI's names: PowerShell with the shell, Workflow and SendMessage with the sub-agents.
  assert.ok(spawnOptions({ sessionTools: withOff('builtin.shell') }).disallowedTools.includes('PowerShell'));
  const noAgents = spawnOptions({ sessionTools: withOff('builtin.subagents') }).disallowedTools;
  for (const name of ['Workflow', 'SendMessage', 'RemoteTrigger']) assert.ok(noAgents.includes(name), name);
  assert.equal(noAgents.includes('TaskStop'), false, 'TaskStop only ends a task and stays on');
  // Never in the selection: the question bridge and plan mode stay.
  const everyOff = spawnOptions({ sessionTools: withOff(...BUILTIN_TOOL_CATEGORIES.map((category) => `builtin.${category}`)) });
  for (const kept of ['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', 'TodoWrite', 'TaskStop']) {
    assert.equal(everyOff.disallowedTools.includes(kept), false, kept);
  }
});

test('canUseTool refuses an off tool before the session\'s own callback, and passes the rest on', async () => {
  const seen = [];
  const canUseTool = async (toolName, input) => { seen.push(toolName); return { behavior: 'allow', updatedInput: input }; };
  const options = spawnOptions({ sessionTools: withOff('builtin.shell', 'preview'), canUseTool });
  for (const name of ['Bash', 'Monitor', `mcp__${RELAY_MCP_SERVER_NAME}__preview`]) {
    const decision = await options.canUseTool(name, { command: 'ls' }, {});
    assert.equal(decision.behavior, 'deny', name);
    assert.match(decision.message, /turned off for this session/);
  }
  assert.deepEqual(seen, [], 'an off tool never reaches the callback');
  assert.equal((await options.canUseTool('Read', { file_path: '/workspace/a' }, {})).behavior, 'allow');
  assert.equal((await options.canUseTool(`mcp__${RELAY_MCP_SERVER_NAME}__relay_tool`, {}, {})).behavior, 'allow');
  assert.deepEqual(seen, ['Read', `mcp__${RELAY_MCP_SERVER_NAME}__relay_tool`]);

  // Nothing off: the session's own callback, as it is.
  assert.equal(spawnOptions({ sessionTools: allOn(), canUseTool }).canUseTool, canUseTool);
  // No callback of its own: the guard alone, allowing the rest.
  const bare = spawnOptions({ sessionTools: withOff('builtin.edit') });
  assert.equal((await bare.canUseTool('Write', {}, {})).behavior, 'deny');
  assert.equal((await bare.canUseTool('Read', { a: 1 }, {})).behavior, 'allow');
});

test('a tools-policy session ignores the selection', () => {
  const selection = withOff('builtin.shell', 'relay_tool', 'preview');
  for (const toolsPolicy of ['decision', 'none']) {
    const options = spawnOptions({ toolsPolicy, stepApi: async () => ({}), sessionTools: selection });
    const plain = spawnOptions({ toolsPolicy, stepApi: async () => ({}) });
    assert.deepEqual(options.disallowedTools, [...CLAUDE_BUILTIN_TOOLS]);
    assert.deepEqual(Object.keys(options.mcpServers), Object.keys(plain.mcpServers));
    assert.equal(options.canUseTool, plain.canUseTool);
  }
});

test('the delivered map: absent keeps the last one, null is every tool on', () => {
  const current = withOff('preview');
  assert.equal(resolveDeliveredSessionTools(current, undefined), current);
  assert.equal(resolveDeliveredSessionTools(current, { autoCompactWindow: null }), current);
  assert.deepEqual(resolveDeliveredSessionTools(current, { sessionTools: null }), allOn());
  assert.deepEqual(resolveDeliveredSessionTools(allOn(), { sessionTools: { 'builtin.web': false } }), withOff('builtin.web'));
});

test('sameSessionTools compares the effective maps', () => {
  assert.equal(sameSessionTools(null, allOn()), true);
  assert.equal(sameSessionTools({}, null), true);
  assert.equal(sameSessionTools(withOff('preview'), { preview: false }), true);
  assert.equal(sameSessionTools(withOff('preview'), allOn()), false);
  assert.equal(sameSessionTools(withOff('builtin.skills'), null), false);
});

test('claudeToolSelection and guardCanUseTool on their own', async () => {
  const none = claudeToolSelection(null);
  assert.deepEqual(none.oarTools, ['relay_tool', 'preview']);
  assert.deepEqual(none.disallowedTools, []);
  assert.equal(none.refused.size, 0);
  const cb = async () => ({ behavior: 'allow' });
  assert.equal(guardCanUseTool(cb, none.refused), cb);
  assert.equal(guardCanUseTool(undefined, none.refused), undefined);
});
