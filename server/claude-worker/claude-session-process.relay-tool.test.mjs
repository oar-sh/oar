import test from 'node:test';
import assert from 'node:assert/strict';

import { RELAY_MCP_SERVER_NAME, startClaudeSession } from './claude-sdk-adapter.mjs';
import { REMOTE_RELAY_TOOL_ENDPOINT } from '../../shared/remote-relay-contract.mjs';
import { createDeepSeekClaudeBackend } from '../deepseek-worker/deepseek-claude-backend.mjs';
import {
  assistantText,
  baseMessage,
  initMessage,
  makeApiStub,
  makeRunner,
  resultMessage,
  scriptedTurn,
  settled,
  waitFor,
} from './claude-session-test-harness.mjs';

// Every CLI the runner starts carries relay_tool, whatever the relay answers
// while it starts: a model or mode change, a new compaction window, an idle
// wind-down or a fresh worker never takes the tool away, and a slow or failing
// summary route is never asked.

const SUMMARY_PATH = '/api/remote-relays/summary';

const backend = createDeepSeekClaudeBackend({
  env: { DEEPSEEK_API_KEY: 'sk-test-7777777777777777', DEEPSEEK_CLAUDE_CONFIG_DIR: '/srv/oar/data/deepseek-claude' },
});

const deepseekMessage = Object.freeze({
  ...baseMessage,
  model: 'deepseek-flash',
  providerType: 'deepseek',
  providerModel: 'deepseek-flash',
});

// The relay: its summary route fails or hangs (down, booting, busy host), and
// a paired "relay B" answers through the tool endpoint.
function relayStub({ summary = 'throws' } = {}) {
  return makeApiStub({
    routeResponses: {
      [SUMMARY_PATH]: summary === 'hangs'
        ? () => new Promise(() => {})
        : () => { throw new Error(`HTTP 503 ${SUMMARY_PATH}`); },
      [REMOTE_RELAY_TOOL_ENDPOINT]: (body) => (body.action === 'list_relays'
        ? { ok: true, relays: [{ name: 'relay B', online: true, unlocked: true }] }
        : { ok: true, relay: 'relay B', session: body.args.session, messages: [{ role: 'assistant', text: 'built on relay B' }] }),
    },
  });
}

// The adapter builds each CLI's options as it would for the SDK; only the
// query is a stand-in, so `options.mcpServers` is the tool list that CLI gets.
function spawningStart() {
  const spawns = [];
  const startImpl = (params) => {
    let options = null;
    startClaudeSession({ ...params, content: null, queryImpl: (query) => { options = query.options; return {}; } });
    const turn = scriptedTurn();
    turn.models = [];
    turn.applyFlagSettings = async () => {};
    turn.setModel = async (model) => { turn.models.push(model); };
    turn.setPermissionMode = async () => {};
    spawns.push({ params, options, turn });
    return turn;
  };
  return { spawns, startImpl };
}

const pushedReplay = (content) => ({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content } });
const totalPushes = (spawns) => spawns.reduce((sum, spawn) => sum + spawn.turn.pushed.length, 0);

async function answerTurn(runner, spawns, message, { init = null } = {}) {
  const before = totalPushes(spawns);
  const done = runner.handlePendingPayload({ message });
  await waitFor(() => totalPushes(spawns) > before, { label: `${message.id} pushed` });
  const { turn } = spawns[spawns.length - 1];
  if (init) turn.emit(init);
  turn.emit(pushedReplay(turn.pushed[turn.pushed.length - 1]));
  turn.emit(assistantText(`answer to ${message.id}`));
  turn.emit(resultMessage(`answer to ${message.id}`, 'native-1'));
  assert.equal(await done, true);
}

/** The CLI's relay_tool lists relay B and reads a session there; the summary is never asked. */
async function relayToolReachesRelayB(spawn, stub) {
  const tools = spawn.options.mcpServers[RELAY_MCP_SERVER_NAME].instance._registeredTools;
  assert.deepEqual(Object.keys(tools), ['preview', 'relay_tool']);
  const listed = JSON.parse((await tools.relay_tool.handler({ action: 'list_relays' }, {})).content[0].text);
  assert.deepEqual(listed.relays.map((relay) => relay.name), ['relay B']);
  const read = JSON.parse((await tools.relay_tool.handler({ action: 'read_session', relay: 'relay B', session: 'b-1' }, {})).content[0].text);
  assert.equal(read.session, 'b-1');
  assert.equal(read.messages[0].text, 'built on relay B');
  const forwarded = stub.calls
    .filter((call) => call.routePath === REMOTE_RELAY_TOOL_ENDPOINT)
    .map((call) => [call.body.conversationId, call.body.action]);
  assert.deepEqual(forwarded.slice(-2), [['conv-1', 'list_relays'], ['conv-1', 'read_session']]);
  assert.equal(stub.calls.some((call) => call.routePath === SUMMARY_PATH), false, 'the summary is never asked');
}

test('a fresh worker\'s first CLI carries relay_tool while the summary route hangs or fails', async () => {
  for (const summary of ['hangs', 'throws']) {
    const stub = relayStub({ summary });
    const { spawns, startImpl } = spawningStart();
    const runner = makeRunner({ stub, startImpl });
    await answerTurn(runner, spawns, { ...baseMessage }, { init: initMessage('native-1') });
    assert.equal(spawns.length, 1);
    assert.equal('remoteRelayTool' in spawns[0].params, false, 'no registration decision rides the spawn');
    await relayToolReachesRelayB(spawns[0], stub);
    spawns[0].turn.endInput();
    await settled(runner);
  }
});

test('a model change on the idle session (live setModel) keeps relay_tool on the same CLI', async () => {
  const stub = relayStub();
  const { spawns, startImpl } = spawningStart();
  const runner = makeRunner({ stub, startImpl });
  await answerTurn(runner, spawns, { ...baseMessage }, { init: initMessage('native-1') });
  await answerTurn(runner, spawns, { ...baseMessage, id: 'q-2', text: 'go on', model: 'claude-opus-5' });
  assert.equal(spawns.length, 1, 'no respawn');
  assert.deepEqual(spawns[0].turn.models, ['claude-opus-5']);
  await relayToolReachesRelayB(spawns[0], stub);
  spawns[0].turn.endInput();
  await settled(runner);
});

test('a DeepSeek model change (backend-spawn respawn) starts a CLI that carries relay_tool', async () => {
  const stub = relayStub({ summary: 'hangs' });
  const { spawns, startImpl } = spawningStart();
  const runner = makeRunner({ stub, startImpl, backend, defaultModel: 'deepseek-flash' });
  const deepseekInit = { type: 'system', subtype: 'init', session_id: 'native-1', model: 'deepseek-flash[1m]' };
  await answerTurn(runner, spawns, { ...deepseekMessage }, { init: deepseekInit });
  await answerTurn(runner, spawns, { ...deepseekMessage, id: 'q-2', text: 'harder', model: 'deepseek-v4-pro' }, {
    init: { ...deepseekInit, model: 'deepseek-v4-pro[1m]' },
  });
  assert.equal(spawns.length, 2, 'one respawn');
  assert.ok(spawns[0].turn.endInputCalls > 0, 'the old CLI was released');
  await relayToolReachesRelayB(spawns[1], stub);
  spawns[1].turn.endInput();
  await settled(runner);
});

test('a mode change (mode-change respawn) starts a CLI that carries relay_tool', async () => {
  const stub = relayStub();
  const { spawns, startImpl } = spawningStart();
  const runner = makeRunner({ stub, startImpl });
  await answerTurn(runner, spawns, { ...baseMessage }, { init: initMessage('native-1') });
  await answerTurn(runner, spawns, { ...baseMessage, id: 'q-2', text: 'carry on', relayMode: 'autopilot' }, { init: initMessage('native-1') });
  assert.equal(spawns.length, 2, 'one respawn');
  assert.equal(spawns[1].params.relayMode, 'autopilot');
  await relayToolReachesRelayB(spawns[1], stub);
  spawns[1].turn.endInput();
  await settled(runner);
});

test('a new compaction window (compact-window respawn) starts a CLI that carries relay_tool', async () => {
  const stub = relayStub({ summary: 'hangs' });
  const { spawns, startImpl } = spawningStart();
  let window = 150000;
  const runner = makeRunner({ stub, startImpl, getAutoCompactWindow: () => window });
  await answerTurn(runner, spawns, { ...baseMessage }, { init: initMessage('native-1') });
  window = 500000;
  await answerTurn(runner, spawns, { ...baseMessage, id: 'q-2', text: 'second' }, { init: initMessage('native-1') });
  assert.equal(spawns.length, 2, 'one respawn');
  assert.equal(spawns[1].params.autoCompactWindow, 500000);
  await relayToolReachesRelayB(spawns[1], stub);
  spawns[1].turn.endInput();
  await settled(runner);
});

test('the CLI after an idle wind-down carries relay_tool', async () => {
  const stub = relayStub();
  const { spawns, startImpl } = spawningStart();
  const runner = makeRunner({ stub, startImpl, idleShutdownMs: 40, lifecyclePollMs: 10 });
  await answerTurn(runner, spawns, { ...baseMessage }, { init: initMessage('native-1') });
  await waitFor(() => !runner._getProcess(), { label: 'idle wind-down' });
  await answerTurn(runner, spawns, { ...baseMessage, id: 'q-2', text: 'back again' }, { init: initMessage('native-1') });
  assert.equal(spawns.length, 2);
  await relayToolReachesRelayB(spawns[1], stub);
  spawns[1].turn.endInput();
  await settled(runner);
});
