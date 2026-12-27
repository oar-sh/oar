import test from 'node:test';
import assert from 'node:assert/strict';

import { agyMcpToolOf, createGeminiPlanNormalizer } from './gemini-plan-normalizer.mjs';

const chunk = (text) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

test('message and thought chunks stream, and finish closes both', () => {
  const n = createGeminiPlanNormalizer();
  const actions = [
    ...n.normalizeAcpUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Hmm.' } }),
    ...n.normalizeAcpUpdate(chunk('Hello ')),
    ...n.normalizeAcpUpdate(chunk('world.')),
  ];
  assert.ok(actions.some((a) => a.channel === 'thought' && a.payload.text === 'Hmm.'));
  assert.ok(actions.some((a) => a.channel === 'stream'));
  const done = n.finish();
  assert.deepEqual(done.map((a) => a.channel), ['thought', 'stream']);
  assert.equal(done[1].payload.text, 'Hello world.');
  assert.equal(done[1].payload.done, true);
  assert.equal(n.text(), 'Hello world.');
});

test('tool calls give one activity line each, the relay tool by its own name', () => {
  const n = createGeminiPlanNormalizer();
  const first = n.normalizeAcpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'mcp_oar_relay_tool', kind: 'other', status: 'pending', rawInput: { action: 'list_relays' } });
  assert.equal(first.length, 1);
  assert.equal(first[0].channel, 'activity');
  assert.match(first[0].payload.text, /^Tool \(relay_tool\)/);
  assert.equal(first[0].payload.toolCall, true);
  // Its completion adds no line; the same frame twice adds nothing.
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }), []);
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'mcp_oar_relay_tool', status: 'pending' }), []);
  const failed = n.normalizeAcpUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'failed' });
  assert.match(failed[0].payload.text, /\(failed\)$/);
  const shell = n.normalizeAcpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't3', title: 'run_command', kind: 'execute', rawInput: { command: 'ls' } });
  assert.equal(shell[0].payload.text, 'Tool (run_command): ls');
});

test('both agy MCP tool shapes are read: mcp_<server>_<tool> and call_mcp_tool', () => {
  assert.deepEqual(agyMcpToolOf('mcp_oar_relay_tool'), { server: 'oar', tool: 'relay_tool' });
  assert.deepEqual(agyMcpToolOf('mcp_preview_preview'), { server: 'preview', tool: 'preview' });
  assert.deepEqual(agyMcpToolOf('call_mcp_tool', { server: 'oar', tool: 'relay_tool' }), { server: 'oar', tool: 'relay_tool' });
  assert.equal(agyMcpToolOf('call_mcp_tool', {}), null);
  assert.equal(agyMcpToolOf('run_command'), null);
  const n = createGeminiPlanNormalizer();
  const lazy = n.normalizeAcpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't9', title: 'call_mcp_tool', rawInput: { server: 'oar', tool: 'relay_tool', arguments: { action: 'list_relays' } } });
  assert.match(lazy[0].payload.text, /^Tool \(relay_tool\)/);
});

test('usage, title and commands go to their own channels; the user echo is dropped', () => {
  const n = createGeminiPlanNormalizer();
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'usage_update', used: 1200, size: 1048576 }), [
    { channel: 'context', payload: { used: 1200, size: 1048576 } },
  ]);
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'session_info_update', title: 'A chat' }), [
    { channel: 'title', payload: { title: 'A chat' } },
  ]);
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }, { name: '/help' }] }), [
    { channel: 'commands', payload: { names: ['compact', 'help'] } },
  ]);
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } }), []);
  assert.equal(n.text(), '');
});

test('an unknown kind is dropped with one log line per kind', () => {
  const lines = [];
  const seen = new Set();
  const n = createGeminiPlanNormalizer({ seenUnknownKinds: seen, dbg: (...parts) => lines.push(parts.join(' ')) });
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'mystery_update' }), []);
  assert.deepEqual(n.normalizeAcpUpdate({ sessionUpdate: 'mystery_update' }), []);
  // A later turn's normalizer shares the worker's set.
  createGeminiPlanNormalizer({ seenUnknownKinds: seen, dbg: (...parts) => lines.push(parts.join(' ')) })
    .normalizeAcpUpdate({ sessionUpdate: 'mystery_update' });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /unknown session\/update kind dropped mystery_update/);
});

test('a text run after a tool call is joined with a blank line', () => {
  const n = createGeminiPlanNormalizer();
  n.normalizeAcpUpdate(chunk('Before.'));
  n.normalizeAcpUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read_file', rawInput: { path: '/home/dev/work/a.md' } });
  n.normalizeAcpUpdate(chunk('After.'));
  assert.equal(n.text(), 'Before.\n\nAfter.');
});
