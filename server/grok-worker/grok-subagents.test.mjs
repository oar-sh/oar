// Grok's spawn_subagent runs: the frame reader both the turn's normalizer
// and the background-tasks publisher hold, and what the normalizer makes of
// the frames for the turn bubble.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createGrokSubagentTracker,
  normalizeSubagentEndStatus,
  isSubagentOutputFrame,
  subagentIdFromText,
  taskOutputResults,
  withoutSubagentIdLine,
} from './grok-subagents.mjs';
import { createSdkMessageNormalizer } from './sdk-message-normalizer.mjs';
import { ACP_XAI_SESSION_UPDATE_METHOD, sessionUpdateOf } from './acp-client.mjs';
import {
  CHILD_SESSION,
  PARENT_SESSION,
  finishedFrame,
  outputCallFrames,
  spawnFrames,
  spawnedFrame,
  taskOutputResult,
  turnCompletedFrame,
} from './grok-subagent-test-fixtures.mjs';

const subagentActions = (actions) => actions.filter((action) => action.channel === 'subagent').map((action) => action.payload);
const feed = (normalizer, frames) => frames.flatMap((frame) => normalizer.normalizeAcpUpdate(frame));

test('the small readers: subagent id, TaskOutput results, end status', () => {
  assert.equal(subagentIdFromText('Subagent started in background.\nsubagent_id: sub-0001\nmore'), 'sub-0001');
  assert.equal(subagentIdFromText('nothing here'), '');
  assert.deepEqual(taskOutputResults({ type: 'TaskOutput', Result: taskOutputResult() }).map((entry) => [entry.taskId, entry.status, entry.exitCode]), [['sub-0001', 'completed', 0]]);
  const multi = { type: 'TaskOutput', MultiResult: { mode: 'wait_all', results: [taskOutputResult(), taskOutputResult({ taskId: 'sub-0002', status: 'running' })] } };
  assert.deepEqual(taskOutputResults(multi).map((entry) => entry.taskId), ['sub-0001', 'sub-0002']);
  assert.deepEqual(taskOutputResults({ type: 'Text', text: 'x' }), []);
  assert.equal(normalizeSubagentEndStatus('completed'), 'completed');
  assert.equal(normalizeSubagentEndStatus('failed'), 'failed');
  assert.equal(normalizeSubagentEndStatus('cancelled'), 'cancelled');
  assert.equal(normalizeSubagentEndStatus('completed', 2), 'failed');
});

test('a background spawn starts a run that its immediate "completed" does not end; subagent_finished does', () => {
  const tracker = createGrokSubagentTracker({ now: () => 1000 });
  const started = spawnFrames().flatMap((frame) => tracker.read(frame));
  assert.equal(started.length, 1);
  assert.equal(started[0].type, 'started');
  assert.equal(started[0].run.runId, 'call-spawn-1');
  assert.equal(started[0].run.description, 'Survey the widget parser');
  assert.equal(started[0].run.background, true);
  assert.equal(tracker.openRuns().length, 1);
  assert.equal(tracker.isSubagentId('sub-0001'), true);

  assert.deepEqual(tracker.read(spawnedFrame()), []);
  assert.deepEqual(tracker.read(turnCompletedFrame()), []);
  const ended = tracker.read(finishedFrame());
  assert.equal(ended.length, 1);
  assert.equal(ended[0].type, 'ended');
  assert.equal(ended[0].status, 'completed');
  assert.equal(ended[0].run.runId, 'call-spawn-1');
  assert.equal(ended[0].run.subagentType, 'general');
  assert.equal(ended[0].run.steps, 4);
  assert.match(ended[0].output, /two entry points/);
  assert.equal(ended[0].summary, '4 tool calls, 12 s');
  // Once only.
  assert.deepEqual(tracker.read(finishedFrame()), []);
  assert.equal(tracker.openRuns().length, 0);
});

test('subagent_spawned before the spawn call answers is tied to the call by its description', () => {
  const tracker = createGrokSubagentTracker();
  const [first, second, answer] = spawnFrames();
  tracker.read(first);
  tracker.read(second);
  assert.deepEqual(tracker.read(spawnedFrame()), []);
  assert.deepEqual(tracker.read(answer), []);
  const ended = tracker.read(finishedFrame({ status: 'failed', output: 'The folder was empty.' }));
  assert.equal(ended[0].run.runId, 'call-spawn-1');
  assert.equal(ended[0].status, 'failed');
});

test('a sub-agent announced without a spawn call it can be tied to is its own run', () => {
  const tracker = createGrokSubagentTracker();
  const events = tracker.read(spawnedFrame({ subagentId: 'sub-0009', description: 'Check the docs' }));
  assert.equal(events[0].type, 'started');
  assert.equal(events[0].run.runId, 'sub-0009');
  assert.equal(events[0].run.background, true);
  assert.equal(tracker.read(finishedFrame({ subagentId: 'sub-0009' }))[0].run.runId, 'sub-0009');
  // An end of a sub-agent never seen is ignored.
  assert.deepEqual(tracker.read(finishedFrame({ subagentId: 'sub-unknown' })), []);
});

test('a final TaskOutput status ends a sub-agent whose subagent_finished never came', () => {
  const tracker = createGrokSubagentTracker();
  spawnFrames().forEach((frame) => tracker.read(frame));
  const running = outputCallFrames({ results: [taskOutputResult({ status: 'running', output: '' })] });
  assert.deepEqual(running.flatMap((frame) => tracker.read(frame)), []);
  const done = outputCallFrames({ toolCallId: 'call-output-2', results: [taskOutputResult({ status: 'completed', exitCode: 1, output: 'Gave up.' })] });
  const ended = done.flatMap((frame) => tracker.read(frame));
  assert.equal(ended.length, 1);
  assert.equal(ended[0].status, 'failed');
  assert.equal(ended[0].output, 'Gave up.');
});

test('endAll ends every open run', () => {
  const tracker = createGrokSubagentTracker();
  spawnFrames().forEach((frame) => tracker.read(frame));
  spawnFrames({ toolCallId: 'call-spawn-2', subagentId: 'sub-0002', description: 'Second look' }).forEach((frame) => tracker.read(frame));
  const ended = tracker.endAll('failed');
  assert.deepEqual(ended.map((event) => [event.run.runId, event.status]), [['call-spawn-1', 'failed'], ['call-spawn-2', 'failed']]);
  assert.deepEqual(tracker.endAll(), []);
});

test('normalizer: a background sub-agent is a running background run until subagent_finished', () => {
  const normalizer = createSdkMessageNormalizer();
  const spawnActions = feed(normalizer, spawnFrames());
  assert.deepEqual(subagentActions(spawnActions), [{
    subagentRunId: 'call-spawn-1',
    displayName: 'Survey the widget parser',
    status: 'running',
    parentSubagentId: null,
    background: true,
  }]);
  // Every frame of the call reads as the spawn, never as raw input.
  const activity = spawnActions.filter((action) => action.channel === 'activity').map((action) => action.payload.text);
  assert.ok(activity.length >= 1);
  for (const line of activity) assert.equal(line, 'Tool (spawn_subagent): Survey the widget parser');

  assert.deepEqual(subagentActions(feed(normalizer, [spawnedFrame(), turnCompletedFrame()])), []);
  const endActions = feed(normalizer, [finishedFrame()]);
  assert.deepEqual(subagentActions(endActions), [{
    subagentRunId: 'call-spawn-1',
    displayName: 'Survey the widget parser',
    status: 'completed',
    parentSubagentId: null,
    subagentType: 'general',
  }]);
  // Its final output is the run's text.
  const runText = endActions.find((action) => action.channel === 'stream');
  assert.equal(runText.payload.subagentRunId, 'call-spawn-1');
  assert.equal(runText.payload.done, true);
  assert.match(runText.payload.text, /two entry points/);
  // Not the turn's own text.
  assert.equal(normalizer.finalStreamText(), '');
});

test('normalizer: a foreground sub-agent closes with its tool call', () => {
  const normalizer = createSdkMessageNormalizer();
  const actions = feed(normalizer, spawnFrames({ background: false }));
  assert.deepEqual(subagentActions(actions).map((payload) => [payload.subagentRunId, payload.status, payload.background]), [
    ['call-spawn-1', 'running', undefined],
    ['call-spawn-1', 'completed', undefined],
  ]);
  // A late subagent_finished changes nothing.
  assert.deepEqual(subagentActions(feed(normalizer, [spawnedFrame(), finishedFrame()])), []);
});

test('normalizer: get_command_or_subagent_output reads as a wait, and a final TaskOutput closes the run', () => {
  const normalizer = createSdkMessageNormalizer();
  feed(normalizer, spawnFrames());
  feed(normalizer, spawnFrames({ toolCallId: 'call-spawn-2', subagentId: 'sub-0002', description: 'Second look' }));
  const waitActions = feed(normalizer, outputCallFrames({
    ids: ['sub-0001', 'sub-0002'],
    results: [taskOutputResult(), taskOutputResult({ taskId: 'sub-0002', status: 'running', output: '' })],
  }));
  const lines = waitActions.filter((action) => action.channel === 'activity').map((action) => action.payload.text);
  assert.ok(lines.length >= 1);
  for (const line of lines) assert.equal(line, 'Waiting for 2 sub-agents');
  assert.deepEqual(subagentActions(waitActions).map((payload) => [payload.subagentRunId, payload.status]), [['call-spawn-1', 'completed']]);
  // Ids it does not know as sub-agents are background tasks.
  const other = feed(createSdkMessageNormalizer(), outputCallFrames({ toolCallId: 'call-output-9', ids: ['term-1'] }));
  assert.equal(other.find((action) => action.channel === 'activity').payload.text, 'Waiting for 1 background task');
});

test('normalizer: the spawn is found by its tool meta, also under another title', () => {
  const normalizer = createSdkMessageNormalizer();
  const [first] = spawnFrames();
  const actions = normalizer.normalizeAcpUpdate({ ...first, title: 'Subagent' });
  assert.equal(subagentActions(actions)[0].subagentRunId, 'call-spawn-1');
});

test('normalizer: unknown _x.ai session updates are ignored quietly', () => {
  const normalizer = createSdkMessageNormalizer();
  assert.deepEqual(normalizer.normalizeAcpUpdate(turnCompletedFrame()), []);
  assert.deepEqual(normalizer.normalizeAcpUpdate({ sessionUpdate: 'something_new', value: 1 }), []);
});

test('sessionUpdateOf takes both update methods for the session, and a sub-agent frame naming its parent', () => {
  const update = spawnedFrame();
  assert.equal(sessionUpdateOf({ method: ACP_XAI_SESSION_UPDATE_METHOD, params: { sessionId: PARENT_SESSION, update } }, PARENT_SESSION), update);
  assert.equal(sessionUpdateOf({ method: ACP_XAI_SESSION_UPDATE_METHOD, params: { sessionId: CHILD_SESSION, update } }, PARENT_SESSION), update);
  const toolFrame = spawnFrames()[0];
  assert.equal(sessionUpdateOf({ method: 'session/update', params: { sessionId: PARENT_SESSION, update: toolFrame } }, PARENT_SESSION), toolFrame);
  // The child session's own tool calls are not the parent's.
  assert.equal(sessionUpdateOf({ method: 'session/update', params: { sessionId: CHILD_SESSION, update: toolFrame } }, PARENT_SESSION), null);
  assert.equal(sessionUpdateOf({ method: '_x.ai/mcp_initialized', params: {} }, PARENT_SESSION), null);
});

test('sessionUpdateOf: a child frame passes only as a subagent_* frame, by its parent or by an id already known', () => {
  const known = new Set();
  const onChild = (update, method = ACP_XAI_SESSION_UPDATE_METHOD) => ({ method, params: { sessionId: CHILD_SESSION, update } });
  // Other kinds of the child session stay out, even when they name the parent.
  const childTurnEnd = { sessionUpdate: 'turn_completed', parent_session_id: PARENT_SESSION, child_session_id: CHILD_SESSION };
  assert.equal(sessionUpdateOf(onChild(childTurnEnd), PARENT_SESSION, known), null);
  // A finished frame naming no parent, before its spawn is known: not ours.
  const { child_session_id: _unused, ...bareFinished } = finishedFrame();
  assert.equal(sessionUpdateOf(onChild(bareFinished), PARENT_SESSION, known), null);
  // The spawned frame (by its parent) teaches the set its ids…
  const spawned = spawnedFrame();
  assert.equal(sessionUpdateOf(onChild(spawned), PARENT_SESSION, known), spawned);
  assert.ok(known.has('sub-0001') && known.has(CHILD_SESSION));
  // …and then the finished frame passes by its subagent id, or by the child session it came on.
  assert.equal(sessionUpdateOf(onChild(bareFinished), PARENT_SESSION, known), bareFinished);
  const byChildOnly = { sessionUpdate: 'subagent_finished', subagent_id: 'sub-other', status: 'completed' };
  assert.equal(sessionUpdateOf(onChild(byChildOnly), PARENT_SESSION, known), byChildOnly);
  // The child's other frames still do not.
  assert.equal(sessionUpdateOf(onChild(childTurnEnd), PARENT_SESSION, known), null);
  assert.equal(sessionUpdateOf(onChild(spawnFrames()[0], 'session/update'), PARENT_SESSION, known), null);
  // Without a set only the parent rule holds.
  assert.equal(sessionUpdateOf(onChild(bareFinished), PARENT_SESSION), null);
});

test('two spawns with one description, spawned frames in reverse order: each call keeps its own sub-agent', () => {
  for (const make of [() => createGrokSubagentTracker(), () => null]) {
    const tracker = make();
    const normalizer = tracker ? null : createSdkMessageNormalizer();
    const read = (frame) => (tracker ? tracker.read(frame) : normalizer.normalizeAcpUpdate(frame));
    const a = spawnFrames({ toolCallId: 'call-a', subagentId: 'sub-a', description: 'Same task' });
    const b = spawnFrames({ toolCallId: 'call-b', subagentId: 'sub-b', description: 'Same task' });
    // Both calls open, then b's spawned frame first: the guess ties it to call-a.
    read(a[0]);
    read(b[0]);
    read({ ...spawnedFrame({ subagentId: 'sub-b', description: 'Same task' }), subagent_type: 'type-b' });
    read({ ...spawnedFrame({ subagentId: 'sub-a', description: 'Same task' }), subagent_type: 'type-a' });
    // The answers name the true sub-agent of each call.
    [a[1], a[2], b[1], b[2]].forEach(read);
    if (tracker) {
      const endedB = tracker.read(finishedFrame({ subagentId: 'sub-b', output: 'Output of b.' }));
      assert.equal(endedB[0].run.runId, 'call-b');
      assert.equal(endedB[0].run.subagentType, 'type-b');
      assert.equal(endedB[0].output, 'Output of b.');
      const endedA = tracker.read(finishedFrame({ subagentId: 'sub-a', output: 'Output of a.' }));
      assert.equal(endedA[0].run.runId, 'call-a');
      assert.equal(endedA[0].run.subagentType, 'type-a');
    } else {
      const actions = read(finishedFrame({ subagentId: 'sub-b', output: 'Output of b.' }));
      const runText = actions.find((action) => action.channel === 'stream');
      assert.equal(runText.payload.subagentRunId, 'call-b');
      assert.equal(runText.payload.text, 'Output of b.');
    }
  }
});

test('a subagent_spawned before its spawn call: the call joins its run, nothing is left open', () => {
  const tracker = createGrokSubagentTracker();
  const started = tracker.read(spawnedFrame());
  assert.equal(started[0].run.runId, 'sub-0001');
  // The call's frames start no second run.
  assert.deepEqual(spawnFrames().flatMap((frame) => tracker.read(frame)), []);
  assert.equal(tracker.runOfToolCall('call-spawn-1').runId, 'sub-0001');
  assert.equal(tracker.openRuns().length, 1);
  const ended = tracker.read(finishedFrame());
  assert.equal(ended[0].run.runId, 'sub-0001');
  assert.deepEqual(tracker.openRuns(), []);

  // A foreground call that joins an early run ends it with the call.
  const foreground = createGrokSubagentTracker();
  foreground.read(spawnedFrame());
  const events = spawnFrames({ background: false }).flatMap((frame) => foreground.read(frame));
  assert.deepEqual(events.map((event) => [event.type, event.run.runId]), [['ended', 'sub-0001']]);
  assert.deepEqual(foreground.openRuns(), []);

  // The normalizer labels the call by that run and opens one run only.
  const normalizer = createSdkMessageNormalizer();
  const actions = feed(normalizer, [spawnedFrame(), ...spawnFrames()]);
  assert.deepEqual(subagentActions(actions).map((payload) => payload.subagentRunId), ['sub-0001']);
  assert.ok(actions.some((action) => action.channel === 'activity' && action.payload.text === 'Tool (spawn_subagent): Survey the widget parser'));
});

test('a foreground sub-agent\'s text has no trailing subagent_id line', () => {
  assert.equal(withoutSubagentIdLine('Answer.\nsubagent_id: sub-0001\n'), 'Answer.');
  assert.equal(withoutSubagentIdLine('subagent_id: sub-0001'), '');
  assert.equal(withoutSubagentIdLine('Answer.\nsubagent_id: x\nmore'), 'Answer.\nsubagent_id: x\nmore');
  const actions = feed(createSdkMessageNormalizer(), spawnFrames({ background: false }));
  const runText = actions.find((action) => action.channel === 'stream' && action.payload.subagentRunId === 'call-spawn-1');
  assert.equal(runText.payload.text, 'The parser has two entry points: parse() and parseStream().');
});

test('labels: only get_command_or_subagent_output is the output wait; an earlier turn\'s sub-agent reads as a sub-agent', () => {
  const killFrame = {
    sessionUpdate: 'tool_call',
    toolCallId: 'call-kill-1',
    title: 'kill_background_task',
    kind: 'other',
    status: 'pending',
    rawInput: { task_ids: ['term-1'] },
    _meta: { 'x.ai/tool': { name: 'kill_background_task', kind: 'background_task_action', namespace: 'grok_build' } },
  };
  assert.equal(isSubagentOutputFrame(killFrame), false);
  assert.equal(isSubagentOutputFrame(outputCallFrames()[0]), true);
  const killLine = createSdkMessageNormalizer().normalizeAcpUpdate(killFrame).find((action) => action.channel === 'activity');
  assert.doesNotMatch(killLine.payload.text, /background task|sub-agent/);

  // A later turn's normalizer knows the session's sub-agents through the hook.
  const later = createSdkMessageNormalizer({ isKnownSubagentId: (id) => id === 'sub-0001' });
  const line = later.normalizeAcpUpdate(outputCallFrames()[0]).find((action) => action.channel === 'activity');
  assert.equal(line.payload.text, 'Waiting for 1 sub-agent');
});
