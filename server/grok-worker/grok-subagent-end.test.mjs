// A Grok background sub-agent the agent waits for, in a session the worker
// reopened with session/load: its panel row (the background-tasks publisher)
// and its run in the bubble (the turn's normalizer) end with it, by every
// way Grok reports that end.
import test from 'node:test';
import assert from 'node:assert/strict';

import { AcpClient } from './acp-client.mjs';
import { createGrokAgentHandle } from './grok-sdk-adapter.mjs';
import { createGrokTaskPublisher } from './grok-background-tasks.mjs';
import { createSdkMessageNormalizer } from './sdk-message-normalizer.mjs';
import { createGrokSubagentTracker, subagentIdFromText } from './grok-subagents.mjs';
import { PARENT_SESSION, waitedBackgroundSubagentMessages } from './grok-subagent-test-fixtures.mjs';

const SPAWN_CALL = 'call-spawn-0002-101';

function makeApi() {
  const calls = [];
  return {
    calls,
    posts: (routePath) => calls.filter((call) => call.routePath === routePath).map((call) => call.body),
    api: async (method, routePath, body) => {
      calls.push({ method, routePath, body });
      return { ok: true };
    },
  };
}

const memorySpool = () => ({ sweep() {}, pathFor: () => '', append() {}, end() {} });
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * The real client's line reader and the real adapter, over a client that
 * reopens PARENT_SESSION with session/load instead of spawning the CLI.
 */
async function openLoadedSession(t, { logs = [] } = {}) {
  const stub = makeApi();
  const publisher = createGrokTaskPublisher({ api: stub.api, sdkSessionId: 'conv-grok', spool: memorySpool(), publishAfterMs: 0 });
  t.after(() => publisher.close());
  let client = null;
  class LoadedClient extends AcpClient {
    constructor(opts) {
      super(opts);
      client = this;
    }
    async initialize() {
      this.initializeResult = { agentCapabilities: { loadSession: true } };
      return this.initializeResult;
    }
    async sessionLoad() { return {}; }
    async dispose() { this.dead = true; }
  }
  const handle = await createGrokAgentHandle({
    AcpClientImpl: LoadedClient,
    nativeSessionId: PARENT_SESSION,
    taskObserver: publisher,
    createHostServicesImpl: () => ({ attach() {}, disposeAll() {} }),
    mcpReadyTimeoutMs: 0,
    dbg: (...parts) => logs.push(parts.join(' ')),
  });
  const feed = async (messages) => {
    for (const message of messages) {
      client._onLine(JSON.stringify(message));
      await flush();
    }
    await flush();
  };
  return { stub, publisher, handle, feed };
}

function assertRowEnded(stub, publisher) {
  assert.deepEqual(publisher.backgroundTaskIds(), []);
  const settles = stub.posts('/api/background-task-settled');
  assert.equal(settles.length, 1);
  assert.equal(settles[0].taskId, SPAWN_CALL);
  assert.equal(settles[0].status, 'completed');
  assert.deepEqual(stub.posts('/api/background-tasks').at(-1).tasks, []);
  assert.deepEqual(
    stub.posts('/api/subagent-run').map((body) => [body.subagentRunId, body.status]),
    [[SPAWN_CALL, 'completed']],
  );
}

test('a loaded session: subagent_finished ends the panel row (settle, empty set, run closed)', async (t) => {
  const logs = [];
  const { stub, publisher, handle, feed } = await openLoadedSession(t, { logs });
  assert.equal(handle.sessionId, PARENT_SESSION);
  await feed(waitedBackgroundSubagentMessages());
  assertRowEnded(stub, publisher);
  // One log line per Grok sub-agent frame, its kind only.
  assert.deepEqual(logs.filter((line) => line.startsWith('grok frame')), ['grok frame subagent_spawned', 'grok frame subagent_finished']);
});

test('a loaded session without the _x.ai frames: the wait call\'s retitled TaskOutput answer without _meta ends the row', async (t) => {
  const { stub, publisher, feed } = await openLoadedSession(t);
  const messages = waitedBackgroundSubagentMessages({ withXai: false });
  await feed(messages.slice(0, -1));
  assert.deepEqual(publisher.backgroundTaskIds(), [SPAWN_CALL]);
  await feed(messages.slice(-1));
  assertRowEnded(stub, publisher);
});

test('closing the agent handle ends a sub-agent still running', async (t) => {
  const { stub, publisher, handle, feed } = await openLoadedSession(t);
  await feed(waitedBackgroundSubagentMessages({ withXai: false }).slice(0, 4));
  assert.deepEqual(publisher.backgroundTaskIds(), [SPAWN_CALL]);
  await handle.close();
  assert.deepEqual(publisher.backgroundTaskIds(), []);
  assert.equal(stub.posts('/api/background-task-settled')[0].status, 'failed');
});

test('the publisher ends a row the turn saw end, once', async (t) => {
  const { stub, publisher, feed } = await openLoadedSession(t);
  await feed(waitedBackgroundSubagentMessages({ withXai: false }).slice(0, 4));
  await publisher.subagentRunEnded(SPAWN_CALL, 'completed');
  await publisher.subagentRunEnded(SPAWN_CALL, 'completed');
  await publisher.subagentRunEnded('call-unknown', 'completed');
  assertRowEnded(stub, publisher);
});

function subagentStatuses(messages) {
  const normalizer = createSdkMessageNormalizer({});
  return messages
    .flatMap((message) => normalizer.normalizeAcpUpdate(message.params.update))
    .filter((action) => action.channel === 'subagent')
    .map((action) => [action.payload.subagentRunId, action.payload.status]);
}

test('the bubble\'s run ends by subagent_finished, and by the TaskOutput answer when that frame never came', () => {
  assert.deepEqual(subagentStatuses(waitedBackgroundSubagentMessages()), [[SPAWN_CALL, 'running'], [SPAWN_CALL, 'completed']]);
  assert.deepEqual(subagentStatuses(waitedBackgroundSubagentMessages({ withXai: false })), [[SPAWN_CALL, 'running'], [SPAWN_CALL, 'completed']]);
});

test('a TaskOutput answer read by its rawOutput type alone ends the sub-agent it names', () => {
  const tracker = createGrokSubagentTracker();
  const messages = waitedBackgroundSubagentMessages({ withXai: false });
  for (const message of messages.slice(0, 3)) tracker.read(message.params.update);
  // The wait call's first frame was not seen (another reader's turn).
  const events = tracker.read(messages.at(-1).params.update);
  assert.deepEqual(events.map((event) => [event.type, event.run.runId, event.status]), [['ended', SPAWN_CALL, 'completed']]);
});

test('the subagent_id of an answer is its own line, the last one, not a quote in the prose', () => {
  assert.equal(subagentIdFromText('It said "subagent_id: sub-quoted" twice.\nsubagent_id: sub-real'), 'sub-real');
  assert.equal(subagentIdFromText('Subagent started in background.\nsubagent_id: sub-0003\ndescription: x'), 'sub-0003');
  assert.equal(subagentIdFromText('no id here'), '');
});
