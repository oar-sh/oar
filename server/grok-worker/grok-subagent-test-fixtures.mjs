// Grok ACP frames of a spawn_subagent call, shaped like the ones the CLI sends
// (sanitized: neutral ids, texts and paths). The `session/update` payloads
// and the `_x.ai/session/update` ones, in the order they arrive.

export const PARENT_SESSION = 'sess-parent-0001';
export const CHILD_SESSION = 'sess-child-0001';

const spawnMeta = {
  'x.ai/tool': { name: 'spawn_subagent', kind: 'task', namespace: 'grok_build', label: 'Subagent' },
};

/** The spawn call's three frames; `background` true answers at once. */
export function spawnFrames({ toolCallId = 'call-spawn-1', subagentId = 'sub-0001', description = 'Survey the widget parser', background = true } = {}) {
  return [
    {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'spawn_subagent',
      kind: 'other',
      status: 'pending',
      rawInput: { description, prompt: 'Read src/widget and list the parser entry points.', background },
      _meta: { ...spawnMeta, subagentBackground: background },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      title: description,
      kind: 'other',
      status: 'in_progress',
      rawInput: { variant: 'Task', run_in_background: background },
    },
    {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'completed',
      rawOutput: {
        type: 'Text',
        text: background
          ? `Subagent started in background.\nsubagent_id: ${subagentId}\nUse get_command_or_subagent_output to read its result.`
          : `The parser has two entry points: parse() and parseStream().\nsubagent_id: ${subagentId}`,
      },
    },
  ];
}

export function spawnedFrame({ subagentId = 'sub-0001', description = 'Survey the widget parser' } = {}) {
  return {
    sessionUpdate: 'subagent_spawned',
    subagent_id: subagentId,
    attempt_id: 'attempt-0001',
    parent_session_id: PARENT_SESSION,
    parent_prompt_id: 'prompt-0001',
    child_session_id: CHILD_SESSION,
    subagent_type: 'general',
    description,
    model: 'grok-fixture-model',
  };
}

export function finishedFrame({ subagentId = 'sub-0001', status = 'completed', output = 'The parser has two entry points: parse() and parseStream().' } = {}) {
  return {
    sessionUpdate: 'subagent_finished',
    subagent_id: subagentId,
    child_session_id: CHILD_SESSION,
    status,
    tool_calls: 4,
    turns: 2,
    duration_ms: 12_400,
    tokens_used: 3_200,
    output,
    will_wake: false,
  };
}

export function turnCompletedFrame() {
  return { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' };
}

/** get_command_or_subagent_output: waiting for `ids`, answered with `results`. */
export function outputCallFrames({ toolCallId = 'call-output-1', ids = ['sub-0001'], results = null } = {}) {
  const meta = { 'x.ai/tool': { name: 'get_command_or_subagent_output', kind: 'background_task_action', namespace: 'grok_build' } };
  const frames = [
    {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'get_command_or_subagent_output',
      kind: 'other',
      status: 'pending',
      rawInput: { task_ids: ids, timeout_ms: 60_000 },
      _meta: meta,
    },
  ];
  if (results) {
    const rawOutput = results.length === 1
      ? { type: 'TaskOutput', Result: results[0] }
      : { type: 'TaskOutput', MultiResult: { mode: 'wait_all', results } };
    frames.push({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput, _meta: meta });
  }
  return frames;
}

/**
 * A background sub-agent the agent then waits for, as whole ACP messages in
 * the order a resumed (session/load) session sends them: the spawn call (its
 * first frame named by `_meta`, the next retitled, the last answering at
 * once), `subagent_spawned`, the wait call, `subagent_finished`, and the wait
 * call's end, retitled and without `_meta`. `withXai: false` leaves out the
 * two `_x.ai/session/update` frames.
 */
export function waitedBackgroundSubagentMessages({
  sessionId = PARENT_SESSION,
  spawnCallId = 'call-spawn-0002-101',
  outputCallId = 'call-output-0002-102',
  subagentId = 'sub-0002',
  description = 'Idle wait test',
  output = 'Finished the wait.',
  withXai = true,
} = {}) {
  const spawnMeta = { 'x.ai/tool': { version: 1, name: 'spawn_subagent', kind: 'task', namespace: 'grok_build', label: 'Subagent', read_only: false } };
  const outputMeta = { 'x.ai/tool': { version: 1, name: 'get_command_or_subagent_output', kind: 'background_task_action', namespace: 'grok_build', label: 'Background Task', read_only: true } };
  const update = (body, method = 'session/update') => ({ jsonrpc: '2.0', method, params: { sessionId, update: body } });
  const answer = `Subagent started in background.\nsubagent_id: ${subagentId}\ndescription: ${description}\n\nWhen you need its result, use get_command_or_subagent_output.`;
  const messages = [
    update({ sessionUpdate: 'tool_call', toolCallId: spawnCallId, title: 'spawn_subagent', rawInput: { description, prompt: 'Wait, then stop.', background: true }, _meta: { ...spawnMeta, subagentBackground: true } }),
    update({ sessionUpdate: 'tool_call_update', toolCallId: spawnCallId, kind: 'other', title: description, locations: [], rawInput: { variant: 'Task', prompt: 'Wait, then stop.', description, run_in_background: true, task_id: null }, _meta: spawnMeta }),
    withXai && update({ sessionUpdate: 'subagent_spawned', subagent_id: subagentId, attempt_id: 'attempt-0002', parent_session_id: sessionId, parent_prompt_id: 'prompt-0002', child_session_id: subagentId, subagent_type: 'general-purpose', description, effective_context_source: 'new', model: 'grok-fixture-model' }, '_x.ai/session/update'),
    update({ sessionUpdate: 'tool_call_update', toolCallId: spawnCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: answer } }], rawOutput: { type: 'Text', text: answer } }),
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Waiting for the sub-agent.' } }),
    update({ sessionUpdate: 'tool_call', toolCallId: outputCallId, title: 'get_command_or_subagent_output', rawInput: { task_ids: [subagentId], timeout_ms: 180_000 }, _meta: outputMeta }),
    withXai && update({ sessionUpdate: 'subagent_finished', subagent_id: subagentId, attempt_id: 'attempt-0002', child_session_id: subagentId, status: 'completed', tool_calls: 1, turns: 1, duration_ms: 126_000, tokens_used: 1_000, output, will_wake: false }, '_x.ai/session/update'),
    update({ sessionUpdate: 'tool_call_update', toolCallId: outputCallId, kind: 'other', title: `Get task output: ${subagentId}`, locations: [], rawInput: { variant: 'TaskOutput', task_ids: [subagentId], timeout_ms: 180_000 }, _meta: outputMeta }),
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: outputCallId,
      status: 'completed',
      title: `[subagent:general-purpose] ${description} (${subagentId})`,
      rawOutput: {
        type: 'TaskOutput',
        Result: { task_id: subagentId, command: `[subagent:general-purpose] ${description}`, status: 'completed', exit_code: 0, started: '2026-01-01T10:00:00Z', ended: '2026-01-01T10:02:06Z', duration_secs: 126, output, output_file: '', truncated: false },
      },
    }),
  ];
  return messages.filter(Boolean);
}

export function taskOutputResult({ taskId = 'sub-0001', status = 'completed', exitCode = 0, output = 'Done: two entry points.' } = {}) {
  return {
    task_id: taskId,
    command: '[subagent:general] Survey the widget parser',
    status,
    exit_code: exitCode,
    started: '2026-01-01T10:00:00Z',
    ended: status === 'running' ? null : '2026-01-01T10:00:12Z',
    duration_secs: 12,
    output,
  };
}
