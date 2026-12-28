import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_TOOLS_DEFAULT,
  applyAgentTools,
  defaultTools,
  readAgentToolsArgument,
  readSessionTools,
  resolveCreationToolSources,
  resolveCreationTools,
  sameToolsMap,
  toolKeysAboveDefault,
  toolKeysIgnored,
  toolKeysOff,
  validateToolsInput,
} from './session-tools.mjs';

test('mcp.<name> keys pass the shape check; other unknown keys and bad names do not', () => {
  assert.deepEqual(validateToolsInput({ 'mcp.docs': true, relay_tool: false }), { ok: true, tools: { 'mcp.docs': true, relay_tool: false } });
  assert.equal(validateToolsInput({ 'mcp.Docs': true }).ok, false);
  assert.equal(validateToolsInput({ 'mcp.x': true }).ok, false);
  assert.equal(validateToolsInput({ 'mcp.docs': 'yes' }).ok, false);
  assert.equal(validateToolsInput({ 'mcp.docs': null }, { allowNull: true }).ok, true);
  assert.match(validateToolsInput({ nope: true }).error, /mcp\.<name>/);
  assert.deepEqual(readAgentToolsArgument({ 'mcp.docs': null }), { ok: true, tools: { 'mcp.docs': null } });
});

test('a server is off unless a layer turns it on; the maps hold it only where it is on', () => {
  assert.equal(resolveCreationTools({})['mcp.docs'], undefined);
  const tools = resolveCreationTools({ asked: { 'mcp.a1': false }, providerDefault: { 'mcp.a1': true, 'mcp.b2': true }, globalDefault: { 'mcp.c3': true, 'mcp.b2': false } });
  assert.equal(tools['mcp.a1'], undefined, 'the creator asked for it off');
  assert.equal(tools['mcp.b2'], true, 'the provider default wins over the global one');
  assert.equal(tools['mcp.c3'], true);
  assert.equal(resolveCreationToolSources({ globalDefault: { 'mcp.c3': true } })['mcp.c3'], 'global');
  assert.equal(defaultTools({ globalDefault: { 'mcp.c3': true } })['mcp.c3'], true);
  const read = readSessionTools(JSON.stringify({ 'mcp.on1': true, 'mcp.off1': false, relay_tool: false }));
  assert.equal(read['mcp.on1'], true);
  assert.equal(Object.hasOwn(read, 'mcp.off1'), false);
  assert.equal(read.relay_tool, false);
  assert.equal(read.preview, true);
  assert.deepEqual(toolKeysOff(read), ['relay_tool'], 'an MCP key never counts as a tool that is off');
});

test('the ceiling: an agent turns a server on only where the defaults give it on', () => {
  const defaults = defaultTools({ globalDefault: { 'mcp.ok1': true } });
  assert.deepEqual(toolKeysAboveDefault({ 'mcp.ok1': true, 'mcp.no1': true, 'mcp.off1': false }, defaults), ['mcp.no1']);
  assert.deepEqual(toolKeysAboveDefault({ 'mcp.no1': true, relay_tool: true }, defaultTools({ globalDefault: { relay_tool: false } })), ['relay_tool', 'mcp.no1']);
  assert.deepEqual(toolKeysIgnored('cursor', { 'mcp.no1': true }), [], 'an MCP key is never stored and ignored');
});

test('an agent write: null is the default (off for a server), "default" drops servers the defaults do not turn on', () => {
  const defaults = defaultTools({ globalDefault: { 'mcp.dflt': true } });
  const stored = JSON.stringify({ 'mcp.mine': true, relay_tool: false });
  assert.equal(applyAgentTools(stored, { 'mcp.mine': null }, defaults)['mcp.mine'], false);
  assert.equal(applyAgentTools(stored, { 'mcp.dflt': null }, defaults)['mcp.dflt'], true);
  const reset = applyAgentTools(stored, SESSION_TOOLS_DEFAULT, defaults);
  assert.equal(reset['mcp.mine'], undefined);
  assert.equal(reset['mcp.dflt'], true);
  assert.equal(reset.relay_tool, true);
});

test('sameToolsMap sees a server switched on or off; a stored false equals no key', () => {
  assert.equal(sameToolsMap(null, ''), true);
  assert.equal(sameToolsMap({ 'mcp.a1': false }, {}), true);
  assert.equal(sameToolsMap({ 'mcp.a1': true }, {}), false);
  assert.equal(sameToolsMap({ 'mcp.a1': true, relay_tool: true }, JSON.stringify({ 'mcp.a1': true })), true);
});
