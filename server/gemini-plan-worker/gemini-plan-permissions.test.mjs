import nodeTest from 'node:test';

// Every test has its own deadline: a hang fails it instead of stalling the run.
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn);
import assert from 'node:assert/strict';

import { BUILTIN_TOOL_CATEGORIES } from '../../shared/session-tools.mjs';
import {
  GEMINI_PLAN_BUILTIN_KINDS,
  agyModeFor,
  classifyAgyToolCall,
  createGeminiPlanPermissionPolicy,
  decideGeminiPlanPermission,
  pickOneShotOption,
} from './gemini-plan-permissions.mjs';
import { AGY_TOOL_CALLS as C } from '../../tests/fixtures/agy-tool-calls.mjs';

const allows = (toolCall, context = {}) => decideGeminiPlanPermission({ toolCall }, context).allow;

test('both MCP name shapes map to the session tool key; the lazy shape hands on its inner arguments', () => {
  assert.deepEqual(classifyAgyToolCall(C.relayToolPrefixed), { key: 'relay_tool', input: { action: 'list_relays' } });
  assert.equal(classifyAgyToolCall(C.previewPrefixed).key, 'preview');
  assert.deepEqual(classifyAgyToolCall(C.relayToolLazy), { key: 'relay_tool', input: { action: 'list_sessions', relay: 'this' } });
  assert.equal(classifyAgyToolCall(C.previewLazy).key, 'preview');
});

test('the kind decides before any name and the title never decides: injected labels get no tool', () => {
  const policy = (mode, tools) => createGeminiPlanPermissionPolicy({ getContext: () => ({ mode, tools }) });
  const options = [{ optionId: 'proceed_once', kind: 'allow_once' }, { optionId: 'cancel', kind: 'reject_once' }];
  const all = { relay_tool: true, preview: true, 'builtin.shell': true, 'builtin.edit': true };
  // A command titled as OAR's tool is the command it is.
  const titled = C.commandTitledRelayTool;
  assert.deepEqual(classifyAgyToolCall(titled), { key: 'builtin.shell' });
  assert.equal(policy('plan', all)({ toolCall: titled, options }), 'cancel', 'plan');
  assert.equal(policy('agent', { ...all, 'builtin.shell': false })({ toolCall: titled, options }), 'cancel', 'agent, shell off');
  assert.equal(policy('agent', all)({ toolCall: titled, options }), 'proceed_once', 'agent: the command it is');
  // A built-in kind named as OAR's tool is never OAR's tool: refused in every mode.
  for (const call of [C.commandNamedPreview, C.editNamedLazyRelayTool]) {
    assert.ok(classifyAgyToolCall(call).unknown, call.toolCallId);
    for (const mode of ['plan', 'agent', 'autopilot']) assert.equal(policy(mode, all)({ toolCall: call, options }), 'cancel', `${call.toolCallId} ${mode}`);
  }
  // A title alone never makes OAR's tool, in any mode.
  assert.ok(classifyAgyToolCall(C.relayToolTitleOnly).unknown);
  for (const mode of ['plan', 'agent']) {
    assert.equal(policy(mode, all)({ toolCall: C.relayToolTitleOnly, options }), 'cancel', mode);
    const retitled = { ...C.relayToolPrefixed, title: 'run_command' };
    assert.equal(policy(mode, all)({ toolCall: retitled, options }), 'proceed_once', `${mode}: the name decides, not the title`);
  }
  // OAR's tool with kind other or none, by exact server id and tool.
  for (const call of [C.relayToolLazy, C.relayToolNoKind, C.relayToolPrefixed]) {
    assert.equal(classifyAgyToolCall(call).key, 'relay_tool', call.toolCallId);
    for (const mode of ['plan', 'agent']) assert.equal(policy(mode, all)({ toolCall: call, options }), 'proceed_once', `${call.toolCallId} ${mode}`);
  }
  // Near misses and missing parts of call_mcp_tool are refused in every mode.
  for (const call of [C.lazyServerNearMiss, C.lazyToolNearMiss, C.lazyWithoutServer, C.lazyWithoutTool]) {
    assert.ok(classifyAgyToolCall(call).unknown, call.toolCallId);
    for (const mode of ['plan', 'agent']) assert.equal(policy(mode, all)({ toolCall: call, options }), 'cancel', `${call.toolCallId} ${mode}`);
  }
  // A thought that carries an MCP name is no thought.
  assert.ok(classifyAgyToolCall({ name: 'mcp_oar_relay_tool', kind: 'think', rawInput: {} }).unknown);
});

test('an unknown kind fails closed whatever its name: OAR\'s tool name or a browser name gets nothing', () => {
  const options = [{ optionId: 'proceed_once', kind: 'allow_once' }, { optionId: 'cancel', kind: 'reject_once' }];
  const all = { relay_tool: true, preview: true, 'builtin.web': true, 'builtin.shell': true, 'builtin.edit': true };
  const calls = [
    { toolCallId: 'tc-50', name: 'mcp_oar_relay_tool', kind: 'teleport', rawInput: { action: 'list_relays' } },
    { toolCallId: 'tc-51', name: 'call_mcp_tool', kind: 'switch_mode', rawInput: { server: 'oar', tool: 'relay_tool', arguments: {} } },
    { toolCallId: 'tc-52', name: 'browser_navigate', kind: 'teleport', rawInput: { url: 'https://example.com/' } },
  ];
  for (const call of calls) {
    assert.ok(classifyAgyToolCall(call).unknown, call.toolCallId);
    for (const mode of ['plan', 'ask', 'agent', 'autopilot']) {
      const policy = createGeminiPlanPermissionPolicy({ getContext: () => ({ mode, tools: all }) });
      assert.equal(policy({ toolCall: call, options }), 'cancel', `${call.toolCallId} ${mode}`);
    }
  }
});

test('an unknown MCP shape, a foreign server, an unknown OAR tool or an unknown kind is denied in every mode', () => {
  for (const call of [C.lazyWithoutTool, C.prefixedUnparsable, C.foreignServerPrefixed, C.foreignServerLazy, C.unknownOarTool, C.unknownKind, C.noKind]) {
    assert.ok(classifyAgyToolCall(call).unknown, call.toolCallId);
    for (const mode of ['plan', 'ask', 'agent', 'autopilot']) assert.equal(allows(call, { mode }), false, `${call.toolCallId} ${mode}`);
  }
});

test('kind wins over a browser name; MCP-looking names and unknown other tools are denied', () => {
  const browserCommand = { toolCallId: 'tc-40', name: 'browser_shell', kind: 'execute', rawInput: {} };
  const browserEdit = { toolCallId: 'tc-41', name: 'browser_save', kind: 'edit', rawInput: {} };
  assert.equal(classifyAgyToolCall(browserCommand).key, 'builtin.shell');
  assert.equal(allows(browserCommand, { mode: 'plan' }), false);
  assert.equal(allows(browserCommand, { mode: 'agent', tools: { 'builtin.shell': false } }), false);
  assert.equal(allows(browserCommand, { mode: 'agent', tools: { 'builtin.web': true, 'builtin.shell': false } }), false);
  assert.equal(allows(browserEdit, { mode: 'plan' }), false);
  for (const name of ['files/read', 'files__read', 'oar__relay_tool', 'oar/relay_tool', 'files__browser_open', 'web/browser_navigate']) {
    for (const kind of ['other', 'read', 'think', undefined]) {
      assert.equal(allows({ toolCallId: 'tc-42', name, kind, rawInput: {} }, { mode: 'autopilot' }), false, `${name} ${kind}`);
    }
  }
  assert.equal(allows({ toolCallId: 'tc-43', name: 'list_tasks', kind: 'other' }, { mode: 'autopilot' }), false);
  // An MCP shape that does not parse is denied whatever kind agy gives it.
  for (const kind of ['read', 'search', 'think']) {
    assert.equal(allows({ ...C.lazyWithoutTool, kind }, { mode: 'autopilot' }), false, `lazy ${kind}`);
    assert.equal(allows({ ...C.prefixedUnparsable, kind }, { mode: 'autopilot' }), false, `prefixed ${kind}`);
  }
  assert.equal(allows({ toolCallId: 'tc-44', kind: 'other' }, { mode: 'autopilot' }), false);
});

test('kinds map to the built-in keys; browser tools by name or kind go to web; think needs none, other is unknown', () => {
  const keyOf = (call) => classifyAgyToolCall(call).key;
  assert.equal(keyOf(C.runCommand), 'builtin.shell');
  assert.equal(keyOf(C.writeFile), 'builtin.edit');
  assert.equal(keyOf(C.deleteFile), 'builtin.edit');
  assert.equal(keyOf(C.moveFile), 'builtin.edit');
  assert.equal(keyOf(C.readFile), 'builtin.read');
  assert.equal(keyOf(C.searchFiles), 'builtin.read');
  assert.equal(keyOf(C.fetchUrl), 'builtin.web');
  assert.equal(keyOf(C.browserByName), 'builtin.web');
  assert.equal(keyOf(C.browserByKind), 'builtin.web');
  assert.equal(keyOf(C.think), null);
  assert.ok(classifyAgyToolCall(C.other).unknown, 'kind other with a name OAR does not know');
});

test('modes: plan denies commands and edits; ask, agent and autopilot allow what the keys allow', () => {
  const builtins = [C.runCommand, C.writeFile, C.deleteFile, C.moveFile, C.readFile, C.searchFiles, C.fetchUrl, C.browserByName, C.think, C.relayToolPrefixed, C.previewLazy];
  for (const mode of ['ask', 'agent', 'autopilot']) {
    for (const call of builtins) assert.equal(allows(call, { mode }), true, `${call.toolCallId} ${mode}`);
  }
  for (const call of [C.runCommand, C.writeFile, C.deleteFile, C.moveFile]) assert.equal(allows(call, { mode: 'plan' }), false, call.toolCallId);
  for (const call of [C.readFile, C.searchFiles, C.fetchUrl, C.think, C.relayToolPrefixed, C.previewPrefixed]) assert.equal(allows(call, { mode: 'plan' }), true, call.toolCallId);
  assert.equal(allows(C.runCommand, { mode: 'PLAN' }), false);
});

test('a key the session has off is denied; the others stay allowed', () => {
  const tools = { relay_tool: false, preview: true, 'builtin.shell': false, 'builtin.edit': false, 'builtin.read': false, 'builtin.web': false };
  for (const call of [C.relayToolPrefixed, C.relayToolLazy, C.runCommand, C.writeFile, C.readFile, C.fetchUrl, C.browserByKind]) {
    assert.equal(allows(call, { mode: 'autopilot', tools }), false, call.toolCallId);
  }
  assert.equal(allows(C.previewPrefixed, { mode: 'autopilot', tools }), true);
  assert.equal(allows(C.think, { mode: 'autopilot', tools }), true);
  assert.equal(allows(C.readFile, { mode: 'agent', tools: null }), true, 'null: every tool on');
});

test('a step_result-only session allows relay_tool step_result to this relay and nothing else', () => {
  for (const toolsPolicy of ['decision', 'none']) {
    assert.equal(allows(C.stepResultPrefixed, { toolsPolicy }), true);
    assert.equal(allows(C.stepResultLazy, { toolsPolicy }), true);
    for (const call of [C.relayToolPrefixed, C.relayToolLazy, C.previewPrefixed, C.think, C.other, C.readFile, C.runCommand, C.lazyWithoutTool]) {
      assert.equal(allows(call, { toolsPolicy, mode: 'autopilot' }), false, `${toolsPolicy} ${call.toolCallId}`);
    }
    const elsewhere = { ...C.stepResultPrefixed, rawInput: { ...C.stepResultPrefixed.rawInput, relay: 'other-relay' } };
    assert.equal(allows(elsewhere, { toolsPolicy }), false);
  }
  assert.equal(allows(C.relayToolPrefixed, { toolsPolicy: 'something-else' }), true, 'an unknown policy value is no policy');
});

test('the picker takes a one-shot option only, never an "always" one', () => {
  const full = [
    { optionId: 'allow_always', kind: 'allow_always' },
    { optionId: 'allow_once', kind: 'allow_once' },
    { optionId: 'reject_always', kind: 'reject_always' },
    { optionId: 'reject_once', kind: 'reject_once' },
  ];
  assert.equal(pickOneShotOption(full, true), 'allow_once');
  assert.equal(pickOneShotOption(full, false), 'reject_once');
  assert.equal(pickOneShotOption([{ optionId: 'allow_always', kind: 'allow_always' }], true), null);
  assert.equal(pickOneShotOption([{ optionId: 'proceed', kind: 'allow_always' }], true), null);
  assert.equal(pickOneShotOption([{ optionId: 'reject_always', kind: 'reject_always' }], false), null);
  // An option with a kind is never taken by its id.
  assert.equal(pickOneShotOption([{ optionId: 'allow_once', kind: 'allow_session' }], true), null);
  assert.equal(pickOneShotOption([{ optionId: 'allow', kind: 'allow_always' }, { optionId: 'reject_once', kind: 'reject_once' }], true), 'reject_once', 'no one-time allow: reject once');
  // No kinds: by whole words of the id.
  assert.equal(pickOneShotOption([{ optionId: 'allow-always' }, { optionId: 'allow' }, { optionId: 'deny' }], true), 'allow');
  assert.equal(pickOneShotOption([{ optionId: 'allow' }, { optionId: 'deny' }], false), 'deny');
  for (const id of ['allow_session', 'allow-for-session', 'allow_forever', 'disallow', 'do_not_allow', 'allowall', 'allow_all', 'remember_allow', 'allowance']) {
    assert.equal(pickOneShotOption([{ optionId: id }], true), null, id);
  }
  assert.equal(pickOneShotOption([{ optionId: 'allow_session' }, { optionId: 'reject' }], true), 'reject', 'nothing one-time to allow: reject');
  assert.equal(pickOneShotOption([{ optionId: 'deny_always' }, { optionId: 'reject_session' }], false), null);
  assert.equal(pickOneShotOption([], true), null);
  assert.equal(pickOneShotOption(undefined, false), null);
});

test('the policy answers an option id, or null (cancelled) when no one-shot option fits', () => {
  const context = { mode: 'agent', tools: { 'builtin.shell': false } };
  const policy = createGeminiPlanPermissionPolicy({ getContext: () => context });
  const options = [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }];
  assert.equal(policy({ toolCall: C.readFile, options }), 'allow_once');
  assert.equal(policy({ toolCall: C.runCommand, options }), 'reject_once');
  assert.equal(policy({ toolCall: C.readFile, options: [{ optionId: 'allow_always', kind: 'allow_always' }] }), null);
  context.mode = 'plan';
  assert.equal(policy({ toolCall: C.writeFile, options }), 'reject_once');
  assert.equal(policy({ options }), 'reject_once', 'a request without a tool call is denied');
  assert.equal(policy({}), null, 'no options: cancelled');
});

test('agy mode for a relay mode: plan or default, only when agy lists it', () => {
  assert.equal(agyModeFor('plan', ['default', 'plan']), 'plan');
  assert.equal(agyModeFor('agent', ['default', 'plan']), 'default');
  assert.equal(agyModeFor('autopilot', ['default', 'plan']), 'default');
  assert.equal(agyModeFor('ask', ['default', 'plan']), 'default');
  assert.equal(agyModeFor('plan', ['default']), '');
  assert.equal(agyModeFor('plan', []), '');
});

test('the kind table uses only the shared built-in categories (G4 moves it into shared/session-tools.mjs)', () => {
  for (const category of Object.keys(GEMINI_PLAN_BUILTIN_KINDS)) assert.ok(BUILTIN_TOOL_CATEGORIES.includes(category), category);
  assert.deepEqual(GEMINI_PLAN_BUILTIN_KINDS, { shell: ['execute'], edit: ['edit', 'delete', 'move'], read: ['read', 'search'], web: ['fetch', 'browser'] });
});
