import test from 'node:test';
import assert from 'node:assert/strict';
import { pushText } from './push-dispatch-service.mjs';
import { tEn } from '../public/app/i18n-test-helper.mjs';

import { createHostActivity, hostActivityPidAlive, hostSuspendDropReasonText } from './host-activity.mjs';
import { tServer } from '../i18n.mjs';

// The suspend service here runs the real command (host-suspend-command.mjs):
// off Windows it refuses, and on Windows this makes it log instead. No test
// below lets it fire anyway.
process.env.OAR_HOST_SUSPEND_DRY_RUN = '1';

// The activity over fakes: the statements, the usage-limit pauses, the
// background-work view and a workspace lookup that names no root, so the CI
// service never runs a command.
function harness({ turns = [], pauses = {}, background = [], workers = {}, runningSubagents = 0 } = {}) {
  const calls = [];
  const deps = {
    stmts: {
      listActiveQueueCountsByConversation: { all: () => turns },
      countRunningSubagentRuns: { get: () => ({ cnt: runningSubagents }) },
      getConv: { get: (id) => (id === 'conv-1' ? { title: 'First chat' } : undefined) },
    },
    usageLimitPauseService: { getPause: (conversationId) => pauses[conversationId] || null },
    backgroundWorkView: { blockers: () => background },
    resolveConversationWorkspaceState: () => ({ currentWorkspaceRootPath: '' }),
    sessionWorkerRegistry: {
      getWorker: (key) => workers[key] || null,
      getWorkerByConversationId: () => null,
    },
    io: { emit: (event, state) => calls.push(['emit', event, state.status]) },
    pushDispatchService: { notifyHostSuspend: async ({ body }) => { calls.push(['notifyHostSuspend', pushText(body)]); } },
  };
  return { activity: createHostActivity(deps), deps, calls };
}

test('a turn, a turn paused for the user and background work', () => {
  const { activity } = harness({
    turns: [
      { conversation_id: 'conv-1', cnt: 2, title: '' },
      { conversation_id: 'conv-2', cnt: 1, title: 'Second chat' },
    ],
    pauses: { 'conv-2': { auto: false, label: 'usage limit', resumeAt: '2026-01-01T00:00:00.000Z' } },
    background: [{ kind: 'background', conversationId: 'conv-3', title: 'Third chat', detail: 'one task' }],
    runningSubagents: 3,
  });
  const result = activity.collectHostActivity();
  assert.deepEqual(result.blockers, [
    { kind: 'turn', conversationId: 'conv-1', title: 'First chat', count: 2, detail: '2 turns running' },
    { kind: 'background', conversationId: 'conv-3', title: 'Third chat', detail: 'one task' },
  ]);
  assert.equal(result.runningSubagents, 3);
  assert.deepEqual(result.ci, { repos: [], unknown: [], blockers: [] });
});

test('a turn paused until it resumes by itself still holds the host', () => {
  const { activity } = harness({
    turns: [{ conversation_id: 'conv-1', cnt: 1, title: 'First chat' }],
    pauses: { 'conv-1': { auto: true, label: 'usage limit', resumeAt: '2026-01-01T00:00:00.000Z' } },
  });
  const [blocker] = activity.collectHostActivity().blockers;
  assert.equal(blocker.detail, 'turn paused at the Claude usage limit until 2026-01-01T00:00:00.000Z');
  // The browser words the line from these; detail stays English for agents.
  assert.equal(blocker.pauseLabel, 'usage limit');
  assert.equal(blocker.resumeAt, '2026-01-01T00:00:00.000Z');
  assert.equal(blocker.count, 1);
});

test('a title falls back to the start of the conversation id', () => {
  const { activity } = harness();
  assert.equal(activity.hostActivityTitle('conv-1'), 'First chat');
  assert.equal(activity.hostActivityTitle('abcdef0123456789'), 'abcdef01');
  assert.equal(activity.hostActivityTitle('abcdef0123456789', 'Given'), 'Given');
});

test('a worker is alive while it runs and its process does', () => {
  const { activity } = harness({
    workers: {
      'sid-ready': { status: 'ready', pid: process.pid },
      'sid-stopped': { status: 'stopped', pid: process.pid },
    },
  });
  assert.equal(activity.hostActivityWorkerAlive('sid-ready'), true);
  assert.equal(activity.hostActivityWorkerAlive('sid-stopped'), false);
  assert.equal(activity.hostActivityWorkerAlive('sid-none'), false);
  assert.equal(hostActivityPidAlive(process.pid), true);
  assert.equal(hostActivityPidAlive(null), true);
});

test('the suspend service reads this activity and starts idle', () => {
  const { activity, calls } = harness();
  const state = activity.hostSuspendService.getState();
  assert.equal(state.pending, false);
  assert.equal(state.status, 'idle');
  assert.equal(activity.hostSuspendService.cancel().cancelled, false);
  assert.deepEqual(calls, []);
});

test('a suspend queued behind a turn is announced and its drop is pushed', () => {
  const { activity, calls } = harness({ turns: [{ conversation_id: 'conv-1', cnt: 1, title: 'First chat' }] });
  const result = activity.hostSuspendService.request({ reason: 'test' });
  assert.equal(result.accepted, true);
  assert.equal(result.state.status, 'queued');
  assert.equal(result.state.blockers[0].conversationId, 'conv-1');
  activity.hostSuspendService.dispose({ reason: 'restarting' });
  assert.equal(activity.hostSuspendService.getState().status, 'idle');
  assert.deepEqual(calls, [
    ['emit', 'host_suspend_state', 'queued'],
    ['notifyHostSuspend', tEn('push.hostSuspend.dropped', { reason: 'restarting' })],
  ]);
});

test('the dropped push names the relay\'s stop reason in ja by a key (push.hostSuspend.reason.*); English keeps it as it comes', async () => {
  for (const reason of ['api-restart:manual-request', 'SIGTERM', 'host-reboot', 'owner-pid-missing:42']) {
    assert.equal(hostSuspendDropReasonText(reason, 'en'), reason);
  }
  assert.equal(hostSuspendDropReasonText('', 'en'), 'restarting');
  assert.equal(hostSuspendDropReasonText('api-restart:manual-request', 'ja'), tServer('ja', 'push.hostSuspend.reason.restart', tEn('push.hostSuspend.reason.restart')));
  assert.equal(hostSuspendDropReasonText('api-shutdown:manual-request', 'ja'), tServer('ja', 'push.hostSuspend.reason.shutdown', tEn('push.hostSuspend.reason.shutdown')));
  assert.equal(hostSuspendDropReasonText('SIGINT', 'ja'), tServer('ja', 'push.hostSuspend.reason.stopped', tEn('push.hostSuspend.reason.stopped')));
  assert.equal(hostSuspendDropReasonText('host-reboot', 'ja'), tServer('ja', 'push.hostSuspend.reason.hostReboot', tEn('push.hostSuspend.reason.hostReboot')));
  assert.equal(hostSuspendDropReasonText('owner-pid-missing:42', 'ja'), 'owner-pid-missing:42', 'an unknown reason as it comes');
  const { deps } = harness({ turns: [{ conversation_id: 'conv-1', cnt: 1, title: 'First chat' }] });
  let body = null;
  deps.pushDispatchService = { notifyHostSuspend: async (payload) => { body = payload.body; } };
  const activity = createHostActivity(deps);
  activity.hostSuspendService.request({ reason: 'test' });
  activity.hostSuspendService.dispose({ reason: 'api-restart:manual-request' });
  assert.equal(body('en'), tEn('push.hostSuspend.dropped', { reason: 'api-restart:manual-request' }));
  assert.equal(body('ja'), tServer('ja', 'push.hostSuspend.dropped', tEn('push.hostSuspend.dropped'), { reason: hostSuspendDropReasonText('api-restart:manual-request', 'ja') }));
});
