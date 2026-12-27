import test from 'node:test';
import assert from 'node:assert/strict';

import { codexCommandText, codexContextFill, createCodexNormalizer } from './codex-normalizer.mjs';

const T = { threadId: 't', turnId: 'u' };

function run(frames) {
  const normalizer = createCodexNormalizer();
  const actions = [];
  for (const [method, params] of frames) actions.push(...normalizer.normalize(method, { ...T, ...params }));
  return { normalizer, actions, finish: normalizer.finish() };
}

test('a turn\'s frames (the real 0.174.0 shapes) → stream, thought, activity and context', () => {
  const { actions, finish, normalizer } = run([
    ['turn/started', { turn: { id: 'u' } }],
    ['item/started', { item: { type: 'userMessage', id: 'um', content: [{ type: 'text', text: 'go' }] } }],
    ['item/started', { item: { type: 'reasoning', id: 'rs_1', summary: [], content: [] } }],
    ['item/reasoning/summaryTextDelta', { itemId: 'rs_1', delta: 'Looking at the files.', summaryIndex: 0 }],
    ['item/reasoning/summaryTextDelta', { itemId: 'rs_1', delta: 'Then the tests.', summaryIndex: 1 }],
    ['item/completed', { item: { type: 'reasoning', id: 'rs_1', summary: ['Looking at the files.', 'Then the tests.'], content: [] } }],
    ['item/started', { item: { type: 'commandExecution', id: 'call_1', command: "/bin/bash -lc 'ls -la'", commandActions: [{ type: 'listFiles', command: 'ls -la' }], status: 'inProgress', processId: null } }],
    ['item/commandExecution/outputDelta', { itemId: 'call_1', delta: 'a\nb\n' }],
    ['item/completed', { item: { type: 'commandExecution', id: 'call_1', command: "/bin/bash -lc 'ls -la'", commandActions: [{ type: 'listFiles', command: 'ls -la' }], status: 'completed', exitCode: 0 } }],
    ['item/started', { item: { type: 'commandExecution', id: 'call_2', command: "/bin/bash -lc 'touch x'", commandActions: [{ type: 'unknown', command: 'touch x' }], status: 'inProgress' } }],
    ['item/completed', { item: { type: 'commandExecution', id: 'call_2', command: "/bin/bash -lc 'touch x'", commandActions: [{ type: 'unknown', command: 'touch x' }], status: 'declined' } }],
    ['item/started', { item: { type: 'mcpToolCall', id: 'call_3', server: 'oar', tool: 'relay_tool', arguments: { action: 'list_relays' }, status: 'inProgress' } }],
    ['item/started', { item: { type: 'fileChange', id: 'fc_1', changes: [{ path: '/w/a.mjs', kind: { type: 'update' }, diff: '' }], status: 'inProgress' } }],
    ['item/started', { item: { type: 'webSearch', id: 'ws_1', query: 'codex app-server' } }],
    ['item/started', { item: { type: 'agentMessage', id: 'msg_1', text: '' } }],
    ['item/agentMessage/delta', { itemId: 'msg_1', delta: 'Hello ' }],
    ['item/agentMessage/delta', { itemId: 'msg_1', delta: 'there.' }],
    ['item/completed', { item: { type: 'agentMessage', id: 'msg_1', text: 'Hello there.' } }],
    ['item/started', { item: { type: 'agentMessage', id: 'msg_2', text: '' } }],
    ['item/completed', { item: { type: 'agentMessage', id: 'msg_2', text: 'Second part.' } }],
    ['thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 900, cachedInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 0, totalTokens: 940 }, last: { inputTokens: 500, cachedInputTokens: 100, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 520 }, modelContextWindow: 272000 } }],
    ['account/rateLimits/updated', {}],
    ['turn/completed', { turn: { id: 'u', status: 'completed' } }],
  ]);
  const by = (channel) => actions.filter((a) => a.channel === channel).map((a) => a.payload);
  assert.deepEqual(by('activity').map((p) => p.text), [
    'Tool (Bash): ls -la',
    'Tool (Bash): touch x',
    'Tool (Bash): touch x (declined)',
    'Tool (relay_tool): list_relays',
    'Tool (Edit): /w/a.mjs',
    'Tool (web_search): codex app-server',
  ]);
  const thoughts = by('thought');
  assert.equal(thoughts.at(-1).done, true);
  assert.equal(thoughts.at(-1).text, 'Looking at the files.\n\nThen the tests.');
  assert.equal(by('stream').at(-1).text, 'Hello there.\n\nSecond part.');
  assert.deepEqual(by('context'), [{ used: 520, size: 272000 }]);
  assert.deepEqual(finish, [{ channel: 'stream', payload: { text: 'Hello there.\n\nSecond part.', done: true } }]);
  assert.equal(normalizer.text(), 'Hello there.\n\nSecond part.');
});

test('unknown notifications are dropped with one log line per method; quiet ones without', () => {
  const logs = [];
  const seen = new Set();
  const normalizer = createCodexNormalizer({ seenUnknown: seen, dbg: (...parts) => logs.push(parts.join(' ')) });
  assert.deepEqual(normalizer.normalize('thread/realtime/started', {}), []);
  assert.deepEqual(normalizer.normalize('thread/realtime/started', {}), []);
  assert.deepEqual(normalizer.normalize('serverRequest/resolved', {}), []);
  assert.equal(logs.length, 1);
});

test('compaction and plan items; a thought left open is closed at finish; the command text without the shell wrapper', () => {
  const { actions, finish } = run([
    ['item/completed', { item: { type: 'contextCompaction', id: 'cc' } }],
    ['turn/plan/updated', { plan: [{ step: 'Read', status: 'completed' }, { step: 'Write', status: 'pending' }] }],
    ['item/reasoning/textDelta', { itemId: 'r', delta: 'raw thinking' }],
  ]);
  assert.deepEqual(actions.filter((a) => a.channel === 'activity').map((a) => a.payload.text), ['Context compacted', 'Plan: Read · Write']);
  assert.deepEqual(finish, [{ channel: 'thought', payload: { reasoningId: 'codex-thought-0', text: 'raw thinking', done: true } }]);
  assert.equal(codexCommandText({ command: "/bin/bash -lc 'git status'", commandActions: [] }), 'git status');
  assert.equal(codexCommandText({ command: '/bin/zsh -lc ls' }), 'ls');
  assert.equal(codexCommandText({ command: ['powershell.exe', '-Command', 'dir'] }), 'powershell.exe -Command dir');
  assert.equal(codexContextFill({ tokenUsage: { last: { inputTokens: 10, outputTokens: 2 } } }).size, null);
  assert.equal(codexContextFill({}), null);
});
