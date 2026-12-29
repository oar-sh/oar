// What keeps a held relay from being idle (relay-idle-wait.mjs): each
// blocker, the watcher exemption, and the line each decision gets in the
// gate's log.
import test from 'node:test';
import assert from 'node:assert/strict';

import { blockersText, decideTask, readRelayBlockers, stepTypeIsWork } from './relay-idle-wait.mjs';

const NOW = Date.parse('2030-01-01T02:00:00.000Z');
const HOUR = 3_600_000;
const ago = (ms) => new Date(NOW - ms).toISOString();
const shell = (over = {}) => ({ conversationId: 'conv-fixture-a', title: 'Orbit camera', taskId: 'task_fixture_1', kind: 'task', type: 'local_bash', description: 'npm run soak', startedAt: ago(60_000), ...over });
const read = (args) => readRelayBlockers({ host: { blockers: [] }, tasks: [], watcherMs: 6 * HOUR, now: NOW, ...args });
const kinds = (reading) => reading.blockers.map((blocker) => blocker.kind);

test('nothing running: no blocker, no decision', () => {
  assert.deepEqual(read({}), { blockers: [], decisions: [] });
});

test('a running turn, a starting relay and open CI block, each with its line', () => {
  const reading = read({ host: { blockers: [
    { kind: 'turn', conversationId: 'conv-fixture-a', title: 'Orbit camera', detail: 'turn running' },
    { kind: 'boot', detail: 'the relay just started, sessions are still reporting' },
    { kind: 'ci', title: 'example-org/demo', detail: '2 runs open' },
    { kind: 'ci-unknown', title: 'example-org/demo', detail: 'CI state of example-org/demo unknown' },
    { kind: 'ci-checking', detail: 'Checking CI state' },
  ] } });
  assert.deepEqual(kinds(reading), ['turn', 'boot', 'ci', 'ci-unknown', 'ci-checking']);
  assert.deepEqual(reading.decisions, [
    'blocks: turn running in "Orbit camera"',
    'blocks: the relay just started, sessions are still reporting',
    'blocks: 2 runs open',
    'blocks: CI state of example-org/demo unknown',
    'blocks: Checking CI state',
  ]);
});

test('a background sub-agent always blocks, however long it runs', () => {
  const agent = shell({ kind: 'subagent', type: 'general-purpose', description: 'review the diff', startedAt: ago(9 * HOUR) });
  assert.deepEqual(decideTask(agent, { watcherMs: 6 * HOUR, now: NOW }), { blocks: true, why: 'a background sub-agent' });
  const reading = read({ tasks: [agent] });
  assert.deepEqual(kinds(reading), ['subagent']);
  assert.deepEqual(reading.decisions, ['blocks: task "review the diff" in "Orbit camera": a background sub-agent']);
});

test('a shell background task blocks while it is younger than the watcher threshold', () => {
  const reading = read({ tasks: [shell()] });
  assert.deepEqual(kinds(reading), ['background']);
  assert.deepEqual(reading.decisions, ['blocks: task "npm run soak" in "Orbit camera": a background task']);
  assert.equal(decideTask(shell({ startedAt: ago(6 * HOUR - 1) }), { watcherMs: 6 * HOUR, now: NOW }).blocks, true);
  assert.equal(decideTask(shell({ startedAt: null }), { watcherMs: 6 * HOUR, now: NOW }).blocks, true, 'a start that is not known is no watcher');
});

test('the watcher exemption: Monitor tasks, and old tasks whose session has no running turn', () => {
  for (const type of ['monitor', 'local_monitor', 'Monitor']) {
    assert.deepEqual(decideTask(shell({ type }), { turnRunning: true, watcherMs: 6 * HOUR, now: NOW }), { blocks: false, why: 'a Monitor task (a watcher)' });
  }
  const old = shell({ description: 'tail -f build.log', startedAt: ago(7 * HOUR) });
  assert.deepEqual(decideTask(old, { watcherMs: 6 * HOUR, now: NOW }), { blocks: false, why: 'running for 7 h with no running turn in its session (a watcher)' });
  assert.equal(decideTask(shell({ startedAt: ago(6 * HOUR) }), { watcherMs: 6 * HOUR, now: NOW }).blocks, false, 'at the threshold');
  // The same task while its session works: real work may hang on it.
  assert.deepEqual(decideTask(old, { turnRunning: true, watcherMs: 6 * HOUR, now: NOW }), { blocks: true, why: 'a background task running for 7 h, and its session has a running turn' });
  // Threshold 0: no age makes a watcher.
  assert.equal(decideTask(old, { watcherMs: 0, now: NOW }).blocks, true);

  const reading = read({
    host: { blockers: [{ kind: 'turn', conversationId: 'conv-fixture-b', title: 'Docs pass', detail: 'turn running' }] },
    tasks: [old, shell({ conversationId: 'conv-fixture-b', title: 'Docs pass', taskId: 'task_fixture_2', description: 'watch the queue', startedAt: ago(8 * HOUR) }), shell({ taskId: 'task_fixture_3', type: 'monitor', description: 'CI watch' })],
  });
  assert.deepEqual(kinds(reading), ['turn', 'background']);
  assert.deepEqual(reading.decisions, [
    'blocks: turn running in "Docs pass"',
    'does not block: task "tail -f build.log" in "Orbit camera": running for 7 h with no running turn in its session (a watcher)',
    'blocks: task "watch the queue" in "Docs pass": a background task running for 8 h, and its session has a running turn',
    'does not block: task "CI watch" in "Orbit camera": a Monitor task (a watcher)',
  ]);
});

test('with the tasks one by one the collector\'s session-wide background line is left out; without them it blocks', () => {
  const host = { blockers: [{ kind: 'background', title: 'Orbit camera', detail: '1 background task running' }] };
  assert.deepEqual(kinds(read({ host, tasks: [shell({ type: 'monitor' })] })), []);
  assert.deepEqual(kinds(read({ host, tasks: null })), ['background']);
});

test('running script and agent steps of other runs block; steps that only wait or route do not', () => {
  for (const type of ['agent', 'script', 'check', 'image', 'audio', 'http', '', 'something_new']) assert.equal(stepTypeIsWork(type), true, type);
  for (const type of ['owner_gate', 'maintainer_gate', 'wait_control', 'fanout', 'join', 'pipeline', 'branch', 'pick', 'resources', 'relay_hold', 'relay_reboot']) assert.equal(stepTypeIsWork(type), false, type);
  const reading = read({ steps: [
    { pipeline: 'demo-build', seq: 12, segment: 'compile', type: 'script' },
    { pipeline: 'demo-build', seq: 12, segment: 'ask', type: 'owner_gate' },
    { pipeline: 'demo-review', seq: 3, segment: 'review', type: 'agent' },
  ] });
  assert.deepEqual(kinds(reading), ['pipeline-step', 'pipeline-step']);
  assert.deepEqual(reading.decisions, [
    'blocks: step compile (script) of pipeline demo-build, run 12',
    'blocks: step review (agent) of pipeline demo-review, run 3',
  ]);
});

test('the pipeline\'s own check: busy unless it says not busy', () => {
  assert.deepEqual(read({ hook: { busy: true, reason: 'the build lock is taken' } }).decisions, ["blocks: the pipeline's own check says busy: the build lock is taken"]);
  assert.deepEqual(kinds(read({ hook: { busy: true } })), ['hook']);
  assert.deepEqual(kinds(read({ hook: {} })), ['hook'], 'no answer counts as busy');
  assert.deepEqual(read({ hook: { busy: false } }), { blockers: [], decisions: ["does not block: the pipeline's own check says not busy"] });
  assert.deepEqual(read({ hook: null }), { blockers: [], decisions: [] });
});

test('blockersText joins the blockers into one clipped line', () => {
  assert.equal(blockersText([{ detail: 'turn running in "Orbit camera"' }, { detail: 'step compile (script) of pipeline demo-build, run 12' }]), 'turn running in "Orbit camera"; step compile (script) of pipeline demo-build, run 12');
  assert.equal(blockersText([]), '');
  assert.equal(blockersText([{ detail: 'x'.repeat(50) }], 20).length, 20);
});
