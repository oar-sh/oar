import test from 'node:test';
import assert from 'node:assert/strict';

import { CODEX_NOTE_TAIL_LINES, codexCommandNote, codexSubagentNote, createCodexLingering } from './codex-lingering.mjs';
import { createGrokTaskPublisher } from '../grok-worker/grok-background-tasks.mjs';
import { recordingApi, waitFor } from '../gemini-plan-worker/gemini-plan-test-harness.mjs';

function fakeSpool() {
  const files = new Map();
  return {
    files,
    append(taskId, text) { files.set(taskId, (files.get(taskId) || '') + text); },
    end() {},
    sweep() {},
    pathFor: (taskId) => `/home/dev/spool/${taskId}.log`,
  };
}

function setup({ active = 'turn-1', compacting = false, steerOk = true, continued = true, terminate = async () => ({ terminated: true }), publishAfterMs = 0 } = {}) {
  const api = recordingApi();
  const spool = fakeSpool();
  const publisher = createGrokTaskPublisher({ api, sdkSessionId: 'conv-1', spool, publishAfterMs, activeTurnId: () => 'm1' });
  const view = {
    active, compacting, steered: [], continued: [],
    mainThreadId: () => 'thr_main',
    activeTurnId: () => view.active,
    isCompacting: () => view.compacting,
    steerNote: async (text) => { if (!steerOk) return false; view.steered.push(text); return true; },
    startContinuation: async (text) => { view.continued.push(text); return continued; },
    terminateTerminal: async (threadId, processId) => { view.terminates.push([threadId, processId]); return terminate(threadId, processId); },
    terminates: [],
  };
  // The kill each row hands the publisher, to reach it past the publisher's guards.
  const kills = new Map();
  const started = publisher.started;
  publisher.started = (row) => { kills.set(row.terminalId, row.kill); return started(row); };
  const lingering = createCodexLingering({ taskPublisher: publisher, runner: view, batchMs: 5 });
  return { api, spool, publisher, view, lingering, kills };
}

const command = (extra = {}) => ({ type: 'commandExecution', id: 'call_bg', command: '/bin/bash -lc "sleep 5; echo done"', processId: '4242', status: 'inProgress', ...extra });
const rows = (api) => api.posts('/api/background-tasks');
const settles = (api) => api.posts('/api/background-task-settled');
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function startBackground(t, turnId = 'turn-1') {
  t.lingering.observe('item/started', { threadId: 'thr_main', turnId, item: command() });
  await waitFor(() => t.publisher.backgroundTaskIds().includes('call_bg'), { label: 'row' });
}

test('a background command: a row, its output spooled, the late completion settles it and wakes the idle chat with a continuation', async () => {
  const t = setup();
  await startBackground(t);
  assert.equal(t.lingering.openCount(), 1);
  assert.ok(rows(t.api).at(-1).tasks.some((task) => task.taskId === 'call_bg'));
  // The turn ends with the command still running; output and the exit come later.
  t.view.active = '';
  t.lingering.observe('item/commandExecution/outputDelta', { threadId: 'thr_main', turnId: 'turn-1', itemId: 'call_bg', delta: 'done\n' });
  assert.equal(t.spool.files.get('call_bg'), 'done\n');
  t.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 0, aggregatedOutput: 'start\ndone\n' }) });
  await waitFor(() => t.view.continued.length === 1, { label: 'continuation' });
  assert.equal(t.spool.files.get('call_bg'), 'done\n\n--- output before it ran in the background ---\nstart\n');
  assert.equal(settles(t.api).length, 1);
  assert.equal(settles(t.api)[0].exitCode, 0);
  assert.deepEqual(t.publisher.backgroundTaskIds(), []);
  assert.equal(t.lingering.openCount(), 0);
  assert.equal(t.view.steered.length, 0);
  assert.match(t.view.continued[0], /<task-id>call_bg<\/task-id>\n<status>completed<\/status>/);
  assert.match(t.view.continued[0], /Last lines of its output:\nstart\ndone$/);
});

// Codex's processId is its terminal id, not an OS pid (CHK-CODEX H1): Stop
// asks Codex to terminate it and never signals any process.
function spyOnKill(t) {
  const kills = [];
  t.mock.method(process, 'kill', (...args) => { kills.push(args); return true; });
  return kills;
}

test('Stop asks Codex to terminate its terminal, signals no process, and the row is stopped once Codex confirms', async (t) => {
  const kills = spyOnKill(t);
  const run = setup();
  await startBackground(run);
  assert.equal(run.publisher.stop('call_bg'), true);
  await waitFor(() => run.view.terminates.length === 1, { label: 'terminate' });
  assert.deepEqual(run.view.terminates, [['thr_main', '4242']]);
  // Codex ends the item after it terminated it.
  run.view.active = '';
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'failed', exitCode: null }) });
  await waitFor(() => settles(run.api).length === 1, { label: 'settled' });
  assert.equal(settles(run.api)[0].status, 'stopped');
  assert.deepEqual(kills, [], 'no process.kill at all');
});

test('Stop that Codex does not confirm (false, or an error) leaves the row running and signals nothing; its later end is a failure', async (t) => {
  const kills = spyOnKill(t);
  for (const terminate of [async () => ({ terminated: false }), async () => { throw new Error('codex is not running'); }]) {
    const run = setup({ terminate });
    await startBackground(run);
    run.publisher.stop('call_bg');
    await waitFor(() => run.view.terminates.length === 1, { label: 'terminate' });
    await settle();
    assert.deepEqual(run.publisher.backgroundTaskIds(), ['call_bg'], 'still running');
    run.view.active = '';
    run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 1 }) });
    await waitFor(() => settles(run.api).length === 1, { label: 'settled' });
    assert.equal(settles(run.api)[0].status, 'failed');
  }
  assert.deepEqual(kills, []);
});

test('an exit that races the Stop waits for Codex\'s answer: confirmed means stopped', async () => {
  let answer;
  const run = setup({ terminate: () => new Promise((resolve) => { answer = resolve; }) });
  await startBackground(run);
  run.publisher.stop('call_bg');
  await waitFor(() => run.view.terminates.length === 1, { label: 'terminate' });
  run.view.active = '';
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'failed', exitCode: null }) });
  await settle();
  assert.equal(settles(run.api).length, 0, 'held for the answer');
  answer({ terminated: true });
  await waitFor(() => settles(run.api).length === 1, { label: 'settled' });
  assert.equal(settles(run.api)[0].status, 'stopped');
});

test('Stop after the command ended does nothing and sends no terminate', async () => {
  const run = setup();
  await startBackground(run);
  run.view.active = '';
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 0 }) });
  await waitFor(() => settles(run.api).length === 1, { label: 'settled' });
  assert.equal(run.publisher.stop('call_bg'), false);
  // The kill itself, reached past the publisher's own guard: still nothing.
  assert.equal(await run.kills.get('call_bg')(), false);
  await settle();
  assert.deepEqual(run.view.terminates, []);
});

test('a command item without a process id gets no row (nothing Stop could address)', async () => {
  const run = setup();
  run.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: command({ processId: null }) });
  run.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: command({ id: 'c2', processId: '  ' }) });
  await settle();
  assert.deepEqual(run.publisher.backgroundTaskIds(), []);
});

// A command Codex asked OAR about (OAR's prompt rule): the frames of a
// fake-upstream run, the same on 0.174.0 and 0.180.0. item/started has
// processId null, the turn ends, a late outputDelta (no processId), then
// item/completed with the process id and the exit code.
const askedCommand = (extra = {}) => ({
  type: 'commandExecution', id: 'call_asked', pluginId: null, scriptPath: null,
  command: "/bin/bash -lc 'echo early; sleep 3; echo late; exit 7'", cwd: '/home/dev/work', processId: null,
  source: 'agent', status: 'inProgress', commandActions: [{ type: 'unknown', command: 'echo early; sleep 3; echo late; exit 7' }],
  aggregatedOutput: null, exitCode: null, durationMs: null, startedAtMs: 1_000, completedAtMs: null, ...extra,
});

for (const [release, processId] of [['0.174.0', '90791'], ['0.180.0', '84836']]) {
  test(`an asked command (no process id until its end, Codex ${release}) that outlives its turn: a row at its end, settled with the exit code, and the note wakes the idle chat`, async () => {
    // The publisher's real delay: the row must not wait for it.
    const run = setup({ publishAfterMs: 2_000 });
    run.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', startedAtMs: 1_000, item: askedCommand() });
    await settle();
    assert.deepEqual(run.publisher.backgroundTaskIds(), [], 'no row while it runs: nothing a Stop could address');
    run.view.active = '';
    run.lingering.observe('turn/completed', { threadId: 'thr_main', turn: { id: 'turn-1', status: 'completed' } });
    run.lingering.observe('item/commandExecution/outputDelta', { threadId: 'thr_main', turnId: 'turn-1', itemId: 'call_asked', delta: 'late\n' });
    run.lingering.observe('item/completed', {
      threadId: 'thr_main', turnId: 'turn-1', contentTokenCount: 4, completedAtMs: 4_100,
      item: askedCommand({ processId, status: 'failed', exitCode: 7, aggregatedOutput: 'early\nlate\n', durationMs: 3_100, completedAtMs: 4_100 }),
    });
    await waitFor(() => run.view.continued.length === 1, { label: 'continuation' });
    assert.ok(rows(run.api).some((post) => post.tasks.some((task) => task.taskId === 'call_asked')), 'a row was posted');
    assert.equal(settles(run.api).length, 1);
    assert.equal(settles(run.api)[0].taskId, 'call_asked');
    assert.equal(settles(run.api)[0].status, 'failed');
    assert.equal(settles(run.api)[0].exitCode, 7);
    assert.equal(settles(run.api)[0].startedAt, 1_000);
    assert.equal(run.spool.files.get('call_asked'), 'early\nlate\n');
    assert.deepEqual(run.publisher.backgroundTaskIds(), []);
    assert.match(run.view.continued[0], /<task-id>call_asked<\/task-id>\n<status>failed<\/status>/);
    assert.match(run.view.continued[0], /failed with exit code 7/);
    assert.match(run.view.continued[0], /Last lines of its output:\nearly\nlate$/);
    assert.deepEqual(run.view.terminates, []);
  });
}

test('an asked command that ends inside its own turn, or is declined, gets no row and no note; its row\'s Stop at the end does nothing', async () => {
  const run = setup({ publishAfterMs: 2_000 });
  run.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand() });
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ processId: '501', status: 'completed', exitCode: 0, aggregatedOutput: 'ok\n' }) });
  run.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ id: 'call_no' }) });
  run.view.active = '';
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ id: 'call_no', status: 'declined' }) });
  await settle();
  await settle();
  assert.equal(rows(run.api).length, 0);
  assert.equal(settles(run.api).length, 0);
  assert.equal(run.view.continued.length + run.view.steered.length, 0);

  const late = setup({ publishAfterMs: 2_000 });
  late.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand() });
  late.view.active = '';
  late.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ processId: '502', status: 'completed', exitCode: 0 }) });
  await waitFor(() => settles(late.api).length === 1, { label: 'settled' });
  assert.equal(settles(late.api)[0].status, 'completed');
  assert.equal(await late.kills.get('call_asked')(), false);
  await settle();
  assert.deepEqual(late.view.terminates, []);
});

test('a sub-agent thread\'s command never wakes the idle main chat (no row, no settle, no turn); the main chat\'s command still continues it', async () => {
  const child = setup({ publishAfterMs: 2_000 });
  child.view.active = '';
  // An asked command (no process id until its end) and one with a process id, both on the child thread.
  child.lingering.observe('item/started', { threadId: 'thr_child', turnId: 'turn-child', item: askedCommand() });
  child.lingering.observe('item/started', { threadId: 'thr_child', turnId: 'turn-child', item: command({ id: 'call_child_bg' }) });
  child.lingering.observe('turn/completed', { threadId: 'thr_child', turn: { id: 'turn-child', status: 'completed' } });
  child.lingering.observe('item/completed', { threadId: 'thr_child', turnId: 'turn-child', item: askedCommand({ processId: '601', status: 'completed', exitCode: 0, aggregatedOutput: 'child\n' }) });
  child.lingering.observe('item/completed', { threadId: 'thr_child', turnId: 'turn-child', item: command({ id: 'call_child_bg', status: 'completed', exitCode: 0 }) });
  await settle();
  await settle();
  assert.equal(rows(child.api).length, 0, 'no row');
  assert.equal(settles(child.api).length, 0, 'no settle');
  assert.deepEqual(child.publisher.backgroundTaskIds(), []);
  assert.equal(child.lingering.openCount(), 0);
  assert.deepEqual([child.view.continued, child.view.steered], [[], []], 'no turn, no steer');

  // The same asked command on the main thread, main idle: a row and the continuation, as before.
  const main = setup({ publishAfterMs: 2_000 });
  main.view.active = '';
  main.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand() });
  main.lingering.observe('turn/completed', { threadId: 'thr_main', turn: { id: 'turn-1', status: 'completed' } });
  main.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ processId: '602', status: 'completed', exitCode: 0, aggregatedOutput: 'main\n' }) });
  await waitFor(() => main.view.continued.length === 1, { label: 'continuation' });
  assert.equal(settles(main.api).length, 1);
  assert.equal(settles(main.api)[0].taskId, 'call_asked');
});

test('the asked-command map is capped: the oldest entry falls out first, the newest still gets its row', async () => {
  const run = setup({ publishAfterMs: 2_000 });
  for (let n = 0; n <= 200; n += 1) run.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ id: `call_${n}` }) });
  run.view.active = '';
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ id: 'call_0', processId: '700', status: 'completed', exitCode: 0 }) });
  await settle();
  assert.equal(settles(run.api).length, 0, 'the oldest was dropped');
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: askedCommand({ id: 'call_200', processId: '701', status: 'completed', exitCode: 0 }) });
  await waitFor(() => settles(run.api).length === 1, { label: 'settled' });
  assert.equal(settles(run.api)[0].taskId, 'call_200');
});

test('a continuation the relay gives no row keeps its notes for the next turn\'s end (CHK-CODEX L1)', async () => {
  const run = setup({ continued: false });
  await startBackground(run);
  run.view.active = '';
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 0 }) });
  await waitFor(() => run.view.continued.length === 1, { label: 'continuation tried' });
  await run.lingering.flush();
  assert.equal(run.lingering.pendingNotes() >= 1, true, 'the note is kept');
  assert.match(run.view.continued.at(-1), /<task-id>call_bg<\/task-id>/);
});

test('a sub-agent whose turn was interrupted ends as cancelled', async () => {
  const run = setup();
  run.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: { type: 'collabAgentToolCall', id: 's', tool: 'spawnAgent', prompt: 'x', receiverThreadIds: ['thr_ci'] } });
  await waitFor(() => run.publisher.backgroundTaskIds().length === 1, { label: 'agent row' });
  run.lingering.observe('turn/completed', { threadId: 'thr_ci', turn: { id: 't', status: 'interrupted', items: [] } });
  await waitFor(() => run.api.posts('/api/subagent-run').some((body) => body.status === 'cancelled'), { label: 'cancelled' });
});

test('a command that ends while another turn runs is steered into it; one that ends in its own turn leaves no note', async () => {
  const t = setup();
  await startBackground(t);
  t.view.active = 'turn-2';
  t.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'failed', exitCode: 3, aggregatedOutput: 'boom\n' }) });
  await waitFor(() => t.view.steered.length === 1, { label: 'steer' });
  assert.match(t.view.steered[0], /failed with exit code 3/);
  assert.equal(t.view.continued.length, 0);

  const own = setup();
  await startBackground(own);
  own.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 0 }) });
  await settle();
  assert.equal(own.lingering.pendingNotes(), 0);
  assert.deepEqual([own.view.steered.length, own.view.continued.length], [0, 0]);
  assert.equal(settles(own.api).length, 1);
});

test('a note during a compaction waits for its end; a refused steer keeps the note for the turn\'s end', async () => {
  const t = setup();
  await startBackground(t);
  t.view.active = 'turn-c';
  t.view.compacting = true;
  t.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 0 }) });
  await settle();
  assert.equal(t.lingering.pendingNotes(), 1);
  assert.deepEqual([t.view.steered.length, t.view.continued.length], [0, 0]);
  t.view.active = '';
  t.view.compacting = false;
  t.lingering.turnSettled();
  await waitFor(() => t.view.continued.length === 1, { label: 'continuation after compaction' });
  assert.equal(t.lingering.pendingNotes(), 0);

  const refused = setup({ steerOk: false });
  await startBackground(refused);
  refused.view.active = 'turn-2';
  refused.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 0 }) });
  await settle();
  assert.equal(refused.lingering.pendingNotes(), 1);
  refused.view.active = '';
  refused.lingering.turnSettled();
  await waitFor(() => refused.view.continued.length === 1, { label: 'continuation after refused steer' });
});

test('sub-agents: a row per child thread from the spawn to the child\'s turn/completed, with its last message; a note once its turn is over', async () => {
  const t = setup();
  t.lingering.observe('item/completed', {
    threadId: 'thr_main', turnId: 'turn-1',
    item: { type: 'collabAgentToolCall', id: 'call_spawn', tool: 'spawnAgent', status: 'completed', prompt: 'Count the files', receiverThreadIds: ['thr_child'], model: 'gpt-6.2-sol' },
  });
  await waitFor(() => t.publisher.backgroundTaskIds().length === 1, { label: 'agent row' });
  assert.equal(t.lingering.openCount(), 1);
  t.lingering.observe('item/completed', { threadId: 'thr_child', turnId: 'turn-child', item: { type: 'agentMessage', id: 'msg', text: 'There are 12 files.' } });
  t.view.active = '';
  t.lingering.observe('turn/completed', { threadId: 'thr_child', turn: { id: 'turn-child', status: 'completed', items: [] } });
  await waitFor(() => t.view.continued.length === 1, { label: 'sub-agent note' });
  assert.deepEqual(t.publisher.backgroundTaskIds(), []);
  assert.equal(t.lingering.openCount(), 0);
  const run = t.api.posts('/api/subagent-run').at(-1);
  assert.equal(run.status, 'completed');
  assert.match(t.view.continued[0], /Sub-agent "Count the files" completed[\s\S]*Its last message:\nThere are 12 files\.$/);

  // Ended while the spawning turn still runs: the model reads it there.
  const inTurn = setup();
  inTurn.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: { type: 'collabAgentToolCall', id: 's', tool: 'spawnAgent', prompt: 'x', receiverThreadIds: ['thr_c2'] } });
  inTurn.lingering.observe('turn/completed', { threadId: 'thr_c2', turn: { id: 't', status: 'completed', items: [{ type: 'agentMessage', text: 'ok' }] } });
  await settle();
  assert.equal(inTurn.lingering.pendingNotes() + inTurn.view.continued.length + inTurn.view.steered.length, 0);
});

test('Codex exiting ends every open row as failed and wakes nobody', async () => {
  const t = setup();
  await startBackground(t);
  t.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: { type: 'collabAgentToolCall', id: 's', tool: 'spawnAgent', prompt: 'x', receiverThreadIds: ['thr_c3'] } });
  await waitFor(() => t.publisher.backgroundTaskIds().length === 2, { label: 'two rows' });
  t.view.active = '';
  await t.lingering.codexExited();
  await settle();
  assert.deepEqual(t.publisher.backgroundTaskIds(), []);
  assert.equal(t.lingering.openCount(), 0);
  assert.equal(settles(t.api)[0].status, 'failed');
  assert.equal('exitCode' in settles(t.api)[0], false);
  assert.equal(t.api.posts('/api/subagent-run').at(-1).status, 'failed');
  // A late completion after the exit changes nothing.
  t.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ status: 'completed', exitCode: 0 }) });
  await settle();
  assert.deepEqual([t.lingering.pendingNotes(), t.view.continued.length, t.view.steered.length], [0, 0, 0]);
});

test('notes: notes that come together go as one; the tail is cut to the last lines', async () => {
  const lines = Array.from({ length: 60 }, (_, index) => `line ${index}`).join('\n');
  const text = codexCommandNote({ taskId: 'c', command: 'make', exitCode: 2, output: lines });
  assert.equal(text.split('Last lines of its output:\n')[1].split('\n').length, CODEX_NOTE_TAIL_LINES);
  assert.match(text, /line 59$/);
  assert.match(codexSubagentNote({ taskId: 'a', description: 'd', status: 'failed' }), /<status>failed<\/status>[\s\S]*It left no message\.$/);

  const t = setup();
  for (const id of ['call_a', 'call_b']) t.lingering.observe('item/started', { threadId: 'thr_main', turnId: 'turn-1', item: command({ id }) });
  await waitFor(() => t.publisher.backgroundTaskIds().length === 2, { label: 'rows' });
  t.view.active = '';
  for (const id of ['call_a', 'call_b']) t.lingering.observe('item/completed', { threadId: 'thr_main', turnId: 'turn-1', item: command({ id, status: 'completed', exitCode: 0 }) });
  await waitFor(() => t.view.continued.length === 1, { label: 'one continuation' });
  await settle();
  assert.equal(t.view.continued.length, 1);
  assert.match(t.view.continued[0], /call_a[\s\S]*call_b/);
});
