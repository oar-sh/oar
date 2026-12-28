import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUILTIN_TOOL_CATEGORIES,
  BUILTIN_TOOL_NAMES,
  SESSION_TOOL_KEYS,
  SESSION_TOOL_PROVIDERS,
  builtinToolNamesOff,
  defaultTools,
  mergeDefaultTools,
  mergeSessionTools,
  parseStoredTools,
  providerHasSessionTools,
  readSessionTools,
  resolveCreationToolSources,
  resolveCreationTools,
  switchableToolKeys,
  toolKeysOff,
  validateToolsInput,
  applyAgentTools,
  readAgentToolsArgument,
  readToolsSetBy,
  storedToolsJson,
  toolKeysAboveDefault,
  toolKeysIgnored,
  toolsSetByEntry,
} from './session-tools.mjs';
import { loadAgentSdk } from '../server/agent-sdk-loader.mjs';

// The pinned Claude SDK's own list of the CLI's built-in tools (npm run test:sdks).
const { BUILTIN_TOOL_NAMES: CLAUDE_SDK_TOOL_NAMES } = await loadAgentSdk('claude');

const allOn = () => Object.fromEntries(SESSION_TOOL_KEYS.map((key) => [key, true]));

test('the keys: the two OAR tools, then one per built-in category', () => {
  assert.deepEqual(SESSION_TOOL_KEYS, [
    'relay_tool', 'preview',
    'builtin.shell', 'builtin.edit', 'builtin.read', 'builtin.web', 'builtin.subagents', 'builtin.skills',
  ]);
});

test('resolve order: asked, then the provider default, then the global default, then on', () => {
  const layers = {
    asked: { relay_tool: true },
    providerDefault: { relay_tool: false, preview: false },
    globalDefault: { relay_tool: false, preview: true, 'builtin.web': false },
  };
  assert.deepEqual(resolveCreationTools(layers), { ...allOn(), 'builtin.web': false, preview: false });
  assert.deepEqual(resolveCreationToolSources(layers), {
    ...Object.fromEntries(SESSION_TOOL_KEYS.map((key) => [key, 'builtin'])),
    relay_tool: 'asked',
    preview: 'provider',
    'builtin.web': 'global',
  });
  assert.deepEqual(resolveCreationTools({}), allOn());
  assert.deepEqual(defaultTools({ providerDefault: { preview: false }, globalDefault: { preview: true } }), { ...allOn(), preview: false });
});

test('a layer\'s null or non-boolean value is not set: the next layer decides', () => {
  assert.deepEqual(resolveCreationTools({ asked: { preview: null }, providerDefault: { preview: 'no' }, globalDefault: { preview: false } }), { ...allOn(), preview: false });
});

test('reading a session: empty is every tool on; a missing key is on; unknown keys are ignored', () => {
  assert.deepEqual(readSessionTools(''), allOn());
  assert.deepEqual(readSessionTools(null), allOn());
  assert.deepEqual(readSessionTools('{not json'), allOn());
  assert.deepEqual(readSessionTools('{"preview":false,"relay_tool.browser":false}'), { ...allOn(), preview: false });
  assert.equal(Object.hasOwn(readSessionTools('{"relay_tool.browser":false}'), 'relay_tool.browser'), false);
});

test('a stored map keeps the keys of later versions; a session write merges', () => {
  assert.deepEqual(parseStoredTools('{"relay_tool.browser":false,"preview":"x"}'), { 'relay_tool.browser': false });
  assert.deepEqual(mergeSessionTools('{"relay_tool.browser":false,"preview":false}', { relay_tool: false }), {
    'relay_tool.browser': false, preview: false, relay_tool: false,
  });
  assert.deepEqual(mergeSessionTools('', { preview: true }), { preview: true });
});

test('a default write: null deletes the key, booleans set it', () => {
  assert.deepEqual(mergeDefaultTools('{"preview":false,"relay_tool":false}', { preview: null, 'builtin.web': false }), {
    relay_tool: false, 'builtin.web': false,
  });
});

test('validation: known keys only, booleans only, null only where allowed', () => {
  assert.deepEqual(validateToolsInput({ preview: false }), { ok: true, tools: { preview: false } });
  assert.match(validateToolsInput({ shell: false }).error, /unknown tool key "shell"/);
  assert.match(validateToolsInput({ preview: 'off' }).error, /tools\.preview must be true or false/);
  assert.match(validateToolsInput({ preview: null }).error, /must be true or false/);
  assert.deepEqual(validateToolsInput({ preview: null }, { allowNull: true }), { ok: true, tools: { preview: null } });
  for (const bad of [null, [], 'default', 1]) assert.equal(validateToolsInput(bad).ok, false, JSON.stringify(bad));
  assert.equal(validateToolsInput(JSON.parse('{"__proto__":true}')).ok, false);
});

test('which providers can switch what', () => {
  assert.deepEqual(SESSION_TOOL_PROVIDERS, ['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini', 'gemini-plan', 'openai-codex', 'codex-plan', 'github', 'cursor', 'grok']);
  // Codex: its shell, its file edits, its web search and its sub-agents switch; its reads and skills do not.
  assert.deepEqual(switchableToolKeys('openai-codex'), ['relay_tool', 'preview', 'builtin.shell', 'builtin.edit', 'builtin.web', 'builtin.subagents']);
  assert.equal(providerHasSessionTools('openai-codex'), true);
  assert.deepEqual(switchableToolKeys('codex-plan'), switchableToolKeys('openai-codex'));
  // agy: its own tools by ACP kind; no sub-agents, no skills.
  assert.deepEqual(switchableToolKeys('gemini-plan'), SESSION_TOOL_KEYS.filter((key) => key !== 'builtin.subagents' && key !== 'builtin.skills'));
  for (const provider of ['claude', 'claude-api', 'deepseek', 'openai-api', 'gemini']) assert.deepEqual(switchableToolKeys(provider), SESSION_TOOL_KEYS);
  assert.deepEqual(switchableToolKeys('github'), SESSION_TOOL_KEYS);
  assert.deepEqual(switchableToolKeys('cursor'), SESSION_TOOL_KEYS.filter((key) => key !== 'builtin.skills'));
  assert.deepEqual(switchableToolKeys('Grok'), ['relay_tool', 'preview']);
  for (const provider of ['claude-cloud', 'openai', '', 'nope']) {
    assert.deepEqual(switchableToolKeys(provider), []);
    assert.equal(providerHasSessionTools(provider), false);
  }
});

// The SDK's built-in tools no category turns off: they start no shell, edit,
// read, fetch, agent or skill of their own (TaskStop only ends a task).
const CLAUDE_STAYS_ON = Object.freeze([
  'Artifact', 'AskUserQuestion', 'ClaudeDesign', 'CronCreate', 'CronDelete', 'CronList', 'EndConversation',
  'EnterPlanMode', 'ExitPlanMode', 'ListMcpResourcesTool', 'OfferChromeSetup',
  'Projects', 'PushNotification', 'ReadMcpResourceDirTool', 'ReadMcpResourceTool', 'ReadNotifications',
  'ReportFindings', 'ScheduleWakeup', 'SendFeedback', 'SendUserFile', 'SendUserMessage', 'SetGoal',
  'ShareOnboardingGuide', 'ShowOnboardingRolePicker', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskStop',
  'TaskUpdate', 'TodoWrite', 'ToolSearch', 'WaitForMcpServers',
]);

test('every built-in tool of the pinned Claude SDK is in exactly one category or stays on', () => {
  assert.ok(Array.isArray(CLAUDE_SDK_TOOL_NAMES) && CLAUDE_SDK_TOOL_NAMES.length > 0, 'the SDK exports BUILTIN_TOOL_NAMES');
  for (const name of CLAUDE_SDK_TOOL_NAMES) {
    const homes = BUILTIN_TOOL_CATEGORIES.filter((category) => BUILTIN_TOOL_NAMES.claude[category].includes(name));
    const where = [...homes, ...(CLAUDE_STAYS_ON.includes(name) ? ['stays on'] : [])];
    assert.equal(where.length, 1, `${name}: ${where.length ? where.join(', ') : 'in no category and not in the stays-on list'}`);
  }
  for (const name of CLAUDE_STAYS_ON) assert.ok(CLAUDE_SDK_TOOL_NAMES.includes(name), `${name} stays on but the SDK has no such tool`);
  assert.equal(BUILTIN_TOOL_NAMES['claude-api'], BUILTIN_TOOL_NAMES.claude);
  assert.equal(BUILTIN_TOOL_NAMES.deepseek, BUILTIN_TOOL_NAMES.claude);
});

test('the built-in names a map turns off, per provider', () => {
  const tools = { ...allOn(), 'builtin.web': false, 'builtin.skills': false, preview: false };
  assert.deepEqual(builtinToolNamesOff('claude', tools), ['WebFetch', 'WebSearch', 'Skill', 'SlashCommand', 'propose_skills']);
  assert.deepEqual(builtinToolNamesOff('github', tools), ['web_fetch', 'fetch_copilot_cli_documentation', 'skill']);
  assert.deepEqual(builtinToolNamesOff('cursor', tools), ['webSearch', 'webFetch', 'fetch']);
  assert.deepEqual(builtinToolNamesOff('cursor', { ...allOn(), 'builtin.shell': false, 'builtin.subagents': false }), ['shell', 'task']);
  assert.deepEqual(builtinToolNamesOff('cursor', { ...allOn(), 'builtin.edit': false }), ['edit', 'delete', 'applyAgentDiff', 'generateImage']);
  assert.deepEqual(toolKeysOff(tools), ['preview', 'builtin.web', 'builtin.skills']);
});

test('an agent\'s tools argument: "default", or known keys set to true, false or null', () => {
  assert.deepEqual(readAgentToolsArgument(' DEFAULT '), { ok: true, tools: 'default' });
  assert.deepEqual(readAgentToolsArgument({ preview: null, relay_tool: false }), { ok: true, tools: { preview: null, relay_tool: false } });
  for (const value of ['none', null, [], { preview: 'no' }, { other: true }]) assert.equal(readAgentToolsArgument(value).ok, false, JSON.stringify(value));
});

test('the ceiling: only true where the defaults give off goes above them', () => {
  const defaults = { ...readSessionTools(''), preview: false, 'builtin.web': false };
  assert.deepEqual(toolKeysAboveDefault({ preview: true, relay_tool: true, 'builtin.web': false }, defaults), ['preview']);
  assert.deepEqual(toolKeysAboveDefault({ preview: null, 'builtin.web': true }, defaults), ['builtin.web']);
  assert.deepEqual(toolKeysAboveDefault({ preview: false, relay_tool: false }, defaults), []);
  assert.deepEqual(toolKeysAboveDefault('default', defaults), []);
});

test('an agent\'s write: named keys as given, null the default\'s value, "default" the defaults; other keys stay', () => {
  const defaults = { ...readSessionTools(''), preview: false };
  const stored = JSON.stringify({ relay_tool: false, 'builtin.edit': false, 'later.key': true });
  assert.deepEqual(applyAgentTools(stored, { relay_tool: true, preview: null }, defaults), { relay_tool: true, 'builtin.edit': false, 'later.key': true, preview: false });
  assert.deepEqual(applyAgentTools(stored, 'default', defaults), { ...defaults, 'later.key': true });
});

test('the keys a provider cannot switch: Cursor has no skills, Grok no built-in kinds; Claude Cloud none at all', () => {
  assert.deepEqual(toolKeysIgnored('cursor', { 'builtin.shell': false, 'builtin.skills': false, preview: false }), ['builtin.skills']);
  assert.deepEqual(toolKeysIgnored('grok', { 'builtin.shell': false, preview: false }), ['builtin.shell']);
  assert.deepEqual(toolKeysIgnored('claude', { 'builtin.shell': false, preview: false }), []);
  assert.deepEqual(toolKeysIgnored('claude-cloud', { relay_tool: false }), ['relay_tool']);
});

test('who set a map: kept in the stored text beside the keys, passed over by every reader, dropped by a write without it', () => {
  const setBy = toolsSetByEntry({ title: ' Release\nlead ', session: 'conv-a', relay: 'relay A', at: '2026-12-20T10:00:00.000Z' });
  assert.deepEqual(setBy, { title: 'Release lead', session: 'conv-a', relay: 'relay A', at: '2026-12-20T10:00:00.000Z' });
  assert.equal(toolsSetByEntry({ title: '', session: '' }), null);
  const text = storedToolsJson({ preview: false }, setBy);
  assert.deepEqual(readToolsSetBy(text), setBy);
  assert.deepEqual(parseStoredTools(text), { preview: false });
  assert.equal(readSessionTools(text).preview, false);
  assert.equal(readToolsSetBy(storedToolsJson(parseStoredTools(text))), null);
  for (const raw of ['', 'not json', '{"@setBy":"x"}', null]) assert.equal(readToolsSetBy(raw), null, String(raw));
});
