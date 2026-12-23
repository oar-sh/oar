import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createSdkMessageNormalizer,
  formatToolActivityText,
  shouldEmitStreamUpdate,
  summarizeToolInput,
} from './sdk-message-normalizer.mjs';
import { MAX_THOUGHT_CHARS } from '../../shared/thought-cap.mjs';

function delta(update) {
  return { source: 'delta', update };
}

function stream(message) {
  return { source: 'stream', message };
}

function assistantText(text) {
  return stream({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
}

test('init message yields init action and records the model', () => {
  const normalizer = createSdkMessageNormalizer();
  const actions = normalizer.normalize(stream({ type: 'system', subtype: 'init', model: 'cursor-composer-1' }));
  assert.deepEqual(actions, [{ channel: 'init', payload: { sessionId: '', model: 'cursor-composer-1' } }]);
  assert.equal(normalizer.model, 'cursor-composer-1');
});

test('text deltas accumulate into cumulative stream snapshots with emit gating', () => {
  const normalizer = createSdkMessageNormalizer();
  const first = normalizer.normalize(delta({ type: 'text-delta', text: 'Hello' }));
  assert.equal(first.length, 1);
  assert.equal(first[0].channel, 'stream');
  assert.deepEqual(first[0].payload, { text: 'Hello', done: false, subagentRunId: null });

  // Tiny delta with no terminal punctuation is suppressed.
  const second = normalizer.normalize(delta({ type: 'text-delta', text: ' wor' }));
  assert.equal(second.length, 0);

  // Punctuation flushes the accumulated snapshot.
  const third = normalizer.normalize(delta({ type: 'text-delta', text: 'ld.' }));
  assert.equal(third.length, 1);
  assert.equal(third[0].payload.text, 'Hello world.');
  assert.equal(normalizer.finalStreamText(), 'Hello world.');
});

test('first text-delta latches ownership; stream assistant text is fallback only', () => {
  const normalizer = createSdkMessageNormalizer();
  normalizer.normalize(delta({ type: 'text-delta', text: 'Streamed answer.' }));
  const suppressed = normalizer.normalize(assistantText('Full text from the stream surface.'));
  assert.deepEqual(suppressed, []);
  assert.equal(normalizer.finalStreamText(), 'Streamed answer.');
});

test('degraded mode: assistant text blocks become cumulative stream snapshots', () => {
  const normalizer = createSdkMessageNormalizer();
  const first = normalizer.normalize(assistantText('First paragraph of the answer.'));
  assert.equal(first.length, 1);
  assert.equal(first[0].channel, 'stream');
  assert.equal(first[0].payload.text, 'First paragraph of the answer.');
  assert.equal(first[0].payload.subagentRunId, null);

  const second = normalizer.normalize(assistantText(' Second paragraph, still cumulative.'));
  assert.equal(second.length, 1);
  assert.equal(second[0].payload.text, 'First paragraph of the answer. Second paragraph, still cumulative.');
  assert.equal(normalizer.finalStreamText(), 'First paragraph of the answer. Second paragraph, still cumulative.');
});

test('thinking deltas coalesce into one thought with a stable reasoningId', () => {
  const normalizer = createSdkMessageNormalizer();
  const first = normalizer.normalize(delta({ type: 'thinking-delta', text: 'ponder' }));
  assert.equal(first.length, 1);
  assert.equal(first[0].channel, 'thought');
  const reasoningId = first[0].payload.reasoningId;
  assert.equal(reasoningId, 'cursor-thought-main-0-0');
  assert.deepEqual(first[0].payload, { reasoningId, text: 'ponder', done: false, subagentRunId: null });

  // Gated as stream text: a short delta without a boundary waits.
  assert.deepEqual(normalizer.normalize(delta({ type: 'thinking-delta', text: 'ing more' })), []);
  const second = normalizer.normalize(delta({ type: 'thinking-delta', text: '.' }));
  assert.equal(second[0].payload.reasoningId, reasoningId);
  assert.equal(second[0].payload.text, 'pondering more.');

  const done = normalizer.normalize(delta({ type: 'thinking-completed', thinkingDurationMs: 1200 }));
  assert.equal(done.length, 1);
  assert.deepEqual(done[0].payload, { reasoningId, text: 'pondering more.', done: true, subagentRunId: null });

  // The next delta opens a new thought with a distinct id.
  const next = normalizer.normalize(delta({ type: 'thinking-delta', text: 'fresh thought' }));
  assert.equal(next[0].payload.reasoningId, 'cursor-thought-main-0-1');
});

test('step-completed force-closes an open thought; step-started bumps the step index', () => {
  const normalizer = createSdkMessageNormalizer();
  const open = normalizer.normalize(delta({ type: 'thinking-delta', text: 'half-done thought' }));
  const closed = normalizer.normalize(delta({ type: 'step-completed', stepId: 's1' }));
  assert.equal(closed.length, 1);
  assert.equal(closed[0].payload.reasoningId, open[0].payload.reasoningId);
  assert.equal(closed[0].payload.done, true);

  normalizer.normalize(delta({ type: 'step-started', stepId: 's2' }));
  const nextStep = normalizer.normalize(delta({ type: 'thinking-delta', text: 'next step thought' }));
  assert.equal(nextStep[0].payload.reasoningId, 'cursor-thought-main-1-1');
});

test('degraded mode: stream thinking messages become single done thoughts', () => {
  const normalizer = createSdkMessageNormalizer();
  const first = normalizer.normalize(stream({ type: 'thinking', text: 'stream-surface pondering', thinking_duration_ms: 800 }));
  assert.equal(first.length, 1);
  assert.equal(first[0].channel, 'thought');
  assert.equal(first[0].payload.text, 'stream-surface pondering');
  assert.equal(first[0].payload.done, true);

  const second = normalizer.normalize(stream({ type: 'thinking', text: 'a later thought' }));
  assert.notEqual(second[0].payload.reasoningId, first[0].payload.reasoningId);
});

test('first thinking-delta latches ownership; stream thinking messages are suppressed', () => {
  const normalizer = createSdkMessageNormalizer();
  normalizer.normalize(delta({ type: 'thinking-delta', text: 'delta-owned thought' }));
  const suppressed = normalizer.normalize(stream({ type: 'thinking', text: 'delta-owned thought, complete' }));
  assert.deepEqual(suppressed, []);
});

test('tool_call running frames emit one activity line and de-dupe by (call_id, status)', () => {
  const normalizer = createSdkMessageNormalizer();
  const first = normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_1', name: 'Bash', status: 'running', args: { command: 'npm test' },
  }));
  assert.equal(first.length, 1);
  assert.equal(first[0].channel, 'activity');
  assert.equal(first[0].payload.text, 'Tool (Bash): npm test');
  assert.equal(first[0].payload.subagentRunId, null);

  const repeat = normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_1', name: 'Bash', status: 'running', args: { command: 'npm test' },
  }));
  assert.deepEqual(repeat, []);

  // A non-subagent completion emits nothing.
  const completed = normalizer.normalize(stream({ type: 'tool_call', call_id: 'call_1', name: 'Bash', status: 'completed' }));
  assert.deepEqual(completed, []);
});

test('tool_call error frames surface a truncated failure activity', () => {
  const normalizer = createSdkMessageNormalizer();
  normalizer.normalize(stream({ type: 'tool_call', call_id: 'call_2', name: 'Read', status: 'running', args: { path: '/home/dev/a' } }));
  const failed = normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_2', name: 'Read', status: 'error', result: `ENOENT ${'x'.repeat(400)}`,
  }));
  assert.equal(failed.length, 1);
  assert.equal(failed[0].channel, 'activity');
  assert.match(failed[0].payload.text, /^Tool failed: ENOENT/);
  assert.ok(failed[0].payload.text.length <= 140);
  assert.ok(failed[0].payload.text.endsWith('…'));
});

test('subagent tool_call lifecycle is keyed by call_id', () => {
  const normalizer = createSdkMessageNormalizer();
  const start = normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_task_1', name: 'task', status: 'running', args: { description: 'Explore repo' },
  }));
  const subagentStart = start.find((action) => action.channel === 'subagent');
  assert.ok(subagentStart);
  assert.deepEqual(subagentStart.payload, {
    subagentRunId: 'call_task_1',
    parentSubagentId: null,
    displayName: 'Explore repo',
    status: 'running',
  });
  assert.ok(start.some((action) => action.channel === 'activity'));

  const complete = normalizer.normalize(stream({ type: 'tool_call', call_id: 'call_task_1', name: 'task', status: 'completed' }));
  assert.equal(complete.length, 1);
  assert.equal(complete[0].channel, 'subagent');
  assert.equal(complete[0].payload.status, 'completed');

  // Completion for a call_id we never opened opens no run; it only says a tool ran.
  const unknown = normalizer.normalize(stream({ type: 'tool_call', call_id: 'call_other', name: 'task', status: 'completed' }));
  assert.equal(unknown.some((action) => action.channel === 'subagent'), false);
  assert.deepEqual(unknown.map((action) => action.payload.toolCall), [true]);
});

test('a tool call seen first as completed or failed counts as a tool start once', () => {
  const normalizer = createSdkMessageNormalizer();
  const completed = normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_late_1', name: 'Bash', status: 'completed', args: { command: 'make' },
  }));
  assert.deepEqual(completed.map((action) => [action.channel, action.payload.text, action.payload.toolCall]), [
    ['activity', 'Tool (Bash): make', true],
  ]);
  // A late running frame for the same call does not count it again.
  assert.deepEqual(normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_late_1', name: 'Bash', status: 'running', args: { command: 'make' },
  })), []);

  const failed = normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_late_2', name: 'Read', status: 'error', result: 'ENOENT',
  }));
  assert.deepEqual(failed.map((action) => action.payload.toolCall === true), [true, false]);
  assert.match(failed[1].payload.text, /^Tool failed: ENOENT/);
});

test('a nested tool call seen first as completed counts as a tool start once', () => {
  const normalizer = createSdkMessageNormalizer();
  normalizer.normalize(stream({ type: 'tool_call', call_id: 'call_task_9', name: 'task', status: 'running', args: { description: 'Look' } }));
  const nested = (update) => normalizer.normalize(delta({ type: 'tool-call-delta', callId: 'call_task_9', taskUpdate: update }));
  const starts = (actions) => actions.filter((action) => action.payload.toolCall === true).length;
  assert.equal(starts(nested({ type: 'tool-call-completed', callId: 'inner_1', name: 'shell' })), 1);
  assert.equal(starts(nested({ type: 'tool-call-completed', callId: 'inner_1', name: 'shell' })), 0);
  assert.equal(starts(nested({ type: 'tool-call-started', callId: 'inner_2', name: 'shell' })), 1);
  assert.equal(starts(nested({ type: 'tool-call-completed', callId: 'inner_2', name: 'shell' })), 0);
  // Without ids: a completion with no open start counts.
  assert.equal(starts(nested({ type: 'tool-call-started', name: 'shell' })), 1);
  assert.equal(starts(nested({ type: 'tool-call-completed', name: 'shell' })), 0);
  assert.equal(starts(nested({ type: 'tool-call-completed', name: 'shell' })), 1);
});

test('subagent tool_call error frames mark the run failed', () => {
  const normalizer = createSdkMessageNormalizer();
  normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_agent_1', name: 'agent', status: 'running', args: { subagent_type: 'Explore' },
  }));
  const failed = normalizer.normalize(stream({
    type: 'tool_call', call_id: 'call_agent_1', name: 'agent', status: 'error', result: 'agent crashed',
  }));
  const subagent = failed.find((action) => action.channel === 'subagent');
  assert.ok(subagent);
  assert.equal(subagent.payload.status, 'failed');
  assert.equal(subagent.payload.displayName, 'Explore');
  const activity = failed.find((action) => action.channel === 'activity');
  assert.match(activity.payload.text, /Tool failed: agent crashed/);
});

test('terminal statuses map onto result subtypes', () => {
  const cases = [
    { status: 'FINISHED', isError: false, subtype: 'finished' },
    { status: 'ERROR', isError: true, subtype: 'error' },
    { status: 'EXPIRED', isError: true, subtype: 'expired' },
    { status: 'CANCELLED', isError: false, subtype: 'cancelled' },
  ];
  for (const { status, isError, subtype } of cases) {
    const normalizer = createSdkMessageNormalizer();
    normalizer.normalize(delta({ type: 'text-delta', text: 'Answer text.' }));
    const actions = normalizer.normalize(stream({ type: 'status', status }));
    assert.equal(actions.length, 1, status);
    assert.equal(actions[0].channel, 'result');
    assert.deepEqual(actions[0].payload, {
      text: 'Answer text.',
      isError,
      subtype,
      errorMessage: null,
      usage: null,
      totalCostUsd: null,
    });
  }
});

test('error status without streamed text falls back to the status message', () => {
  const normalizer = createSdkMessageNormalizer();
  const actions = normalizer.normalize(stream({ type: 'status', status: 'ERROR', message: 'model overloaded' }));
  assert.equal(actions[0].payload.text, 'model overloaded');
  assert.equal(actions[0].payload.isError, true);
});

test('the raw status message survives on errorMessage even when streamed text shadows text', () => {
  const normalizer = createSdkMessageNormalizer();
  normalizer.normalize(delta({ type: 'text-delta', text: 'Partial prose.' }));
  const actions = normalizer.normalize(
    stream({ type: 'status', status: 'ERROR', message: 'Authentication error If you are logged in, try logging out and back in.' }),
  );
  assert.equal(actions[0].payload.text, 'Partial prose.');
  assert.equal(
    actions[0].payload.errorMessage,
    'Authentication error If you are logged in, try logging out and back in.',
  );
});

test('usage is captured last-wins from both surfaces and exposed on the result', () => {
  const normalizer = createSdkMessageNormalizer();
  const first = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 };
  const second = { inputTokens: 120, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 30, totalTokens: 1090 };
  assert.deepEqual(normalizer.normalize(delta({ type: 'turn-ended', usage: first })), []);
  assert.deepEqual(normalizer.normalize(stream({ type: 'usage', usage: second })), []);
  const result = normalizer.normalize(stream({ type: 'status', status: 'FINISHED' }));
  assert.deepEqual(result[0].payload.usage, second);
});

test('init model accepts the SDK ModelSelection object shape', () => {
  const normalizer = createSdkMessageNormalizer();
  const actions = normalizer.normalize(stream({
    type: 'system',
    subtype: 'init',
    model: { id: 'grok-4.5', params: [{ id: 'effort', value: 'high' }] },
  }));
  assert.equal(actions[0].payload.model, 'grok-4.5');
  assert.equal(normalizer.model, 'grok-4.5');
});

test('lastUsage is exposed even when no terminal status message arrives', () => {
  const normalizer = createSdkMessageNormalizer();
  assert.equal(normalizer.lastUsage, null);
  const usage = { inputTokens: 120, outputTokens: 40, cacheReadTokens: 900, cacheWriteTokens: 30 };
  normalizer.normalize(delta({ type: 'turn-ended', usage }));
  assert.deepEqual(normalizer.lastUsage, usage);
});

test('modelCallCount tracks step boundaries, assistant messages in degraded mode', () => {
  const withSteps = createSdkMessageNormalizer();
  assert.equal(withSteps.modelCallCount, 1);
  withSteps.normalize(delta({ type: 'step-started', stepId: 1 }));
  withSteps.normalize(delta({ type: 'step-started', stepId: 2 }));
  withSteps.normalize(delta({ type: 'step-started', stepId: 3 }));
  assert.equal(withSteps.modelCallCount, 3);

  const degraded = createSdkMessageNormalizer();
  degraded.normalize(assistantText('First model call.'));
  degraded.normalize(assistantText('Second model call.'));
  assert.equal(degraded.modelCallCount, 2);
});

test('thought text is capped at 16KiB per thought', () => {
  const normalizer = createSdkMessageNormalizer();
  const first = normalizer.normalize(delta({ type: 'thinking-delta', text: 'y'.repeat(20 * 1024) }));
  assert.equal(first[0].payload.text.length, 16 * 1024);
  // Past the cap the text no longer changes, so no update goes out.
  const second = normalizer.normalize(delta({ type: 'thinking-delta', text: 'overflow' }));
  assert.deepEqual(second, []);
  const done = normalizer.normalize(delta({ type: 'thinking-completed' }));
  assert.equal(done[0].payload.text.length, 16 * 1024);
});

test('a relay_tool custom-tool call reads as its action and target', () => {
  const normalizer = createSdkMessageNormalizer();
  // The SDK reports a custom tool as its generic MCP call.
  const actions = normalizer.normalize(stream({
    type: 'tool_call',
    call_id: 'call_rr_1',
    name: 'mcp',
    status: 'running',
    args: {
      providerIdentifier: 'custom-user-tools',
      toolName: 'relay_tool',
      args: { action: 'send', relay: 'linux-test', session: '0123456789abcdef', text: 'run the tests' },
    },
  }));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].payload.text, 'Tool (relay_tool): send → linux-test session 01234567: “run the tests”');

  // Bare name, arguments not streamed yet, and an unrelated MCP tool.
  assert.equal(formatToolActivityText('relay_tool', { action: 'list_relays' }), 'Tool (relay_tool): list_relays');
  assert.equal(formatToolActivityText('remote_relay', { action: 'list_relays' }), 'Tool (relay_tool): list_relays', 'the old name');
  assert.equal(formatToolActivityText('mcp', { toolName: 'relay_tool' }), 'Tool (relay_tool)');
  assert.equal(
    formatToolActivityText('mcp', { providerIdentifier: 'custom-user-tools', toolName: 'remote_relay', args: { action: 'list_relays' } }),
    'Tool (relay_tool): list_relays',
    'the old name inside the generic MCP call',
  );
  assert.equal(
    formatToolActivityText('mcp', { providerIdentifier: 'custom-user-tools', toolName: 'preview', args: { action: 'list' } }),
    'Tool (mcp): {"providerIdentifier":"custom-user-tools","toolName":"preview","args":{"action":"list"}}',
  );
});

test('activity text is capped at 140 characters', () => {
  const text = formatToolActivityText('Bash', { command: 'x'.repeat(400) });
  assert.ok(text.length <= 140);
  assert.ok(text.endsWith('…'));
});

test('summarizeToolInput prefers meaningful fields and falls back to JSON', () => {
  assert.equal(summarizeToolInput('Bash', { command: 'npm test', prompt: 'ignored' }), 'npm test');
  assert.equal(summarizeToolInput('Read', { file_path: '/home/dev/x' }), '/home/dev/x');
  assert.equal(summarizeToolInput('Custom', { foo: 'bar' }), '{"foo":"bar"}');
  assert.equal(summarizeToolInput('Empty', {}), '');
});

test('shouldEmitStreamUpdate mirrors the copilot gating', () => {
  assert.equal(shouldEmitStreamUpdate('a', ''), true);
  assert.equal(shouldEmitStreamUpdate('ab', 'a'), false);
  assert.equal(shouldEmitStreamUpdate('a'.repeat(30), 'a'), true);
  assert.equal(shouldEmitStreamUpdate('ab.', 'a'), true);
  assert.equal(shouldEmitStreamUpdate('same', 'same'), false);
  assert.equal(shouldEmitStreamUpdate('', 'prev'), false);
});

test('task messages surface as truncated activity lines', () => {
  const normalizer = createSdkMessageNormalizer();
  const actions = normalizer.normalize(stream({ type: 'task', status: 'stopped', text: 'Background shell exited.' }));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].channel, 'activity');
  assert.equal(actions[0].payload.text, 'Background task stopped: Background shell exited.');
});

test('non-actionable events are ignored', () => {
  const normalizer = createSdkMessageNormalizer();
  const ignored = [
    delta({ type: 'tool-call-started', toolCallId: 'call_9' }),
    delta({ type: 'tool-call-completed', toolCallId: 'call_9' }),
    delta({ type: 'partial-tool-call', toolCallId: 'call_9' }),
    delta({ type: 'token-delta' }),
    delta({ type: 'summary' }),
    delta({ type: 'summary-started' }),
    delta({ type: 'user-message-appended' }),
    delta({ type: 'shell-output-delta' }),
    stream({ type: 'user' }),
    stream({ type: 'request', request_id: 'req-1' }),
    stream({ type: 'status', status: 'CREATING' }),
    stream({ type: 'status', status: 'RUNNING' }),
    null,
    { source: 'other' },
  ];
  for (const event of ignored) {
    assert.deepEqual(normalizer.normalize(event), []);
  }
});

test('tool-call-delta frames attribute subagent text and thinking to their run', () => {
  const normalizer = createSdkMessageNormalizer();
  // The task tool call opens the run (stream surface)…
  normalizer.normalize({
    source: 'stream',
    message: { type: 'tool_call', call_id: 'tool_probe-1', name: 'task', status: 'running', args: { description: 'echo probe' } },
  });
  // …and the delta surface streams the subagent's own frames under the same id
  // (the live-probed shape: callId === call_id, nested taskUpdate).
  const thinking = normalizer.normalize({
    source: 'delta',
    update: { type: 'tool-call-delta', callId: 'tool_probe-1', taskUpdate: { type: 'thinking-delta', text: 'The user wants PING.' } },
  });
  const thought = thinking.find((a) => a.channel === 'thought');
  assert.ok(thought, 'nested thinking must surface as a thought');
  assert.equal(thought.payload.subagentRunId, 'tool_probe-1');

  const texted = normalizer.normalize({
    source: 'delta',
    update: { type: 'tool-call-delta', callId: 'tool_probe-1', taskUpdate: { type: 'text-delta', text: 'PING — the probe answered fine.' } },
  });
  const stream = texted.find((a) => a.channel === 'stream');
  assert.ok(stream, 'nested text streams into the subagent bubble');
  assert.equal(stream.payload.subagentRunId, 'tool_probe-1');
  assert.match(stream.payload.text, /PING/);

  // A short trailing fragment below the emit gate is flushed by the step end.
  normalizer.normalize({
    source: 'delta',
    update: { type: 'tool-call-delta', callId: 'tool_probe-1', taskUpdate: { type: 'text-delta', text: ' ok' } },
  });
  const flushed = normalizer.normalize({
    source: 'delta',
    update: { type: 'tool-call-delta', callId: 'tool_probe-1', taskUpdate: { type: 'step-completed', stepId: 2 } },
  });
  const finalStream = flushed.find((a) => a.channel === 'stream');
  assert.ok(finalStream, 'step completion flushes unemitted subagent text');
  assert.match(finalStream.payload.text, /PING.*ok/s);
  // The main thread's accumulators are untouched by subagent frames.
  assert.equal(normalizer.finalStreamText(), '');
});

test('a long thought streamed one token at a time is gated and stops at the cap', () => {
  const normalizer = createSdkMessageNormalizer();
  const run = (wrap) => {
    let interim = 0;
    let afterCap = 0;
    for (let i = 0; i < 2 * MAX_THOUGHT_CHARS; i += 1) {
      const out = normalizer.normalize(wrap({ type: 'thinking-delta', text: '考' }));
      interim += out.length;
      if (i >= MAX_THOUGHT_CHARS) afterCap += out.length;
    }
    assert.ok(interim <= Math.ceil(MAX_THOUGHT_CHARS / 24) + 1, `${interim} interim thoughts`);
    assert.equal(afterCap, 0, 'no update once the capped text stops changing');
    const done = normalizer.normalize(wrap({ type: 'thinking-completed' }));
    assert.equal(done[0].payload.done, true);
    assert.equal(done[0].payload.text.length, MAX_THOUGHT_CHARS);
  };
  run((update) => delta(update));
  // A subagent's thought, nested in its task tool call.
  run((taskUpdate) => delta({ type: 'tool-call-delta', callId: 'toolu_flood_run', taskUpdate }));
});

test('a thought the turn left open sends its held-back tail when the turn ends', () => {
  const normalizer = createSdkMessageNormalizer();
  normalizer.normalize(delta({ type: 'thinking-delta', text: 'Weighing' }));
  assert.deepEqual(normalizer.normalize(delta({ type: 'thinking-delta', text: ' it' })), []);
  const ended = normalizer.normalize(delta({ type: 'turn-ended' }));
  assert.equal(ended.length, 1);
  assert.equal(ended[0].payload.text, 'Weighing it');
  assert.deepEqual(normalizer.normalize(delta({ type: 'turn-ended' })), []);
});
