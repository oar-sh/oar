import nodeTest from 'node:test';

// Every test has its own deadline: a hang fails it instead of stalling the run.
const test = (name, fn) => nodeTest(name, { timeout: 30000 }, fn);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createGeminiPlanTurnRunner } from './gemini-plan-turn-runner.mjs';
import { createGeminiPlanToolHooks, prepareGeminiPlanWorkerEnv, takeGeminiPlanToolsPolicy } from './gemini-plan-tool-hooks.mjs';
import { buildGeminiPlanSteeringState } from './gemini-plan-steering.mjs';
import { createGeminiPlanPromptPrefix } from './gemini-plan-tools.mjs';
import { fakeAgySpawn, fakeLaunchOptions, makeScratch, readFakeLog, recordingApi, waitFor } from './gemini-plan-test-harness.mjs';

/** `promise`, or a failure after `ms`: an awaited turn never hangs the test. */
function within(promise, label, ms = 5_000) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), ms); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
import { AGY_TOOL_CALLS as C } from '../../tests/fixtures/agy-tool-calls.mjs';

const CONVERSATION = 'conv-tools-0001';
let seq = 0;
function message(text, extra = {}) {
  seq += 1;
  return { id: `msg-t${seq}`, attemptId: `att-t${seq}`, conversationId: CONVERSATION, text, relayMode: 'agent', ...extra };
}

function setup(t, { scenarios = 'tool-calls', toolCalls = [], toolsPolicy = '', tools = null, permissionPolicy = null, wrapPolicy = null, api: apiOption = null } = {}) {
  const { log } = makeScratch(t);
  const calls = [];
  const api = apiOption || recordingApi();
  const state = { tools };
  let abort = null;
  const hooks = createGeminiPlanToolHooks({
    conversationId: CONVERSATION,
    env: { COPILOT_WEB_RELAY_SERVER_URL: 'http://127.0.0.1:9' },
    nodePath: '/usr/bin/node',
    getSessionTools: () => state.tools,
    toolsPolicy,
  });
  const runner = createGeminiPlanTurnRunner({
    api,
    sdkSessionId: CONVERSATION,
    cwd: process.cwd(),
    launchOptions: fakeLaunchOptions(),
    spawnImpl: fakeAgySpawn({ scenarios, log, calls, extraEnv: { FAKE_AGY_TOOL_CALLS: JSON.stringify(toolCalls) } }),
    controlPoller: { start: ({ onAbortTurn }) => { abort = onAbortTurn; return {}; }, stop: () => {} },
    getSessionTools: () => state.tools,
    ...hooks.runnerOptions,
    ...(permissionPolicy ? { permissionPolicy } : {}),
    ...(wrapPolicy ? { permissionPolicy: wrapPolicy(hooks.permissionPolicy) } : {}),
  });
  t.after(() => runner.dispose());
  const frames = () => readFakeLog(log);
  const replyOf = (msg) => api.posts('/api/response').find((body) => body.messageId === msg.id);
  return { runner, api, hooks, calls, frames, replyOf, state, abort: () => abort?.() };
}

const answersOf = (reply) => Object.fromEntries(String(reply?.text || '').split(' ').filter(Boolean).map((pair) => pair.split('=')));

test('agent mode: OAR tools in both shapes and built-ins are allowed once; foreign and unknown MCP shapes are rejected', async (t) => {
  const s = setup(t, { toolCalls: [C.relayToolPrefixed, C.relayToolLazy, C.runCommand, C.browserByName, C.foreignServerLazy, C.lazyWithoutTool, C.unknownKind] });
  const msg = message('Use the tools');
  await within(s.runner.handlePendingPayload({ message: msg }), 'delivery');
  assert.deepEqual(answersOf(s.replyOf(msg)), {
    'tc-1': 'allow_once', 'tc-5': 'allow_once', 'tc-20': 'allow_once', 'tc-30': 'allow_once',
    'tc-11': 'reject_once', 'tc-8': 'reject_once', 'tc-13': 'reject_once',
  });
  const opened = s.frames().find((frame) => frame.method === 'session/new');
  assert.equal(opened.params.mcpServers.length, 1);
  const [entry] = opened.params.mcpServers;
  assert.equal(entry.name, 'oar');
  assert.deepEqual(entry.args.slice(-4), ['--conversation-id', 'conv-tools-0001', '--tools', 'relay_tool,preview']);
  assert.deepEqual(entry.env.find((pair) => pair.name === 'OAR_MCP_CALLER_KIND'), { name: 'OAR_MCP_CALLER_KIND', value: 'gemini-plan' });
  assert.equal(entry.env.some((pair) => /TOKEN/.test(pair.name)), false);
  // The first prompt names the tools as agy lists them.
  const prompt = s.frames().find((frame) => frame.method === 'session/prompt');
  assert.match(prompt.params.prompt[0].text, /`mcp_oar_relay_tool` and `mcp_oar_preview`/);
  // agy declares image input, but OAR sends none until G6 verifies it.
  assert.equal(s.runner.agent.promptCapabilities.image, true);
  assert.equal(prompt.params.prompt.length, 1);
  assert.deepEqual(s.runner.agent.availableModeIds, ['default', 'plan']);
});

test('plan mode: agy goes to its plan mode, commands and edits are rejected, reads pass; back to default after', async (t) => {
  const s = setup(t, { toolCalls: [C.runCommand, C.writeFile, C.deleteFile, C.readFile, C.relayToolPrefixed] });
  const planned = message('Plan it', { relayMode: 'plan' });
  await within(s.runner.handlePendingPayload({ message: planned }), 'delivery');
  assert.deepEqual(answersOf(s.replyOf(planned)), { 'tc-20': 'reject_once', 'tc-21': 'reject_once', 'tc-22': 'reject_once', 'tc-24': 'allow_once', 'tc-1': 'allow_once' });
  const acted = message('Now do it', { relayMode: 'autopilot' });
  await within(s.runner.handlePendingPayload({ message: acted }), 'delivery');
  assert.equal(answersOf(s.replyOf(acted))['tc-20'], 'allow_once');
  const methods = s.frames().filter((frame) => frame.method).map((frame) => (frame.method === 'session/set_mode' ? `set_mode:${frame.params.modeId}` : frame.method));
  const sequence = methods.filter((name) => name.startsWith('set_mode') || name === 'session/prompt');
  assert.deepEqual(sequence, ['set_mode:plan', 'session/prompt', 'set_mode:default', 'session/prompt']);
});

test('a key the session has off is rejected', async (t) => {
  const s = setup(t, { toolCalls: [C.runCommand, C.readFile, C.fetchUrl], tools: { 'builtin.shell': false, 'builtin.web': false } });
  const msg = message('Try');
  await within(s.runner.handlePendingPayload({ message: msg }), 'delivery');
  assert.deepEqual(answersOf(s.replyOf(msg)), { 'tc-20': 'reject_once', 'tc-24': 'allow_once', 'tc-26': 'reject_once' });
});

test('a step_result-only session: relay_tool alone in mcpServers, step_result allowed, everything else rejected', async (t) => {
  const s = setup(t, { toolsPolicy: 'decision', toolCalls: [C.stepResultLazy, C.relayToolPrefixed, C.think, C.readFile, C.previewPrefixed] });
  const msg = message('Decide');
  await within(s.runner.handlePendingPayload({ message: msg }), 'delivery');
  assert.deepEqual(answersOf(s.replyOf(msg)), { 'tc-7': 'allow_once', 'tc-1': 'reject_once', 'tc-27': 'reject_once', 'tc-24': 'reject_once', 'tc-2': 'reject_once' });
  const opened = s.frames().find((frame) => frame.method === 'session/new');
  assert.deepEqual(opened.params.mcpServers[0].args.slice(-2), ['--tools', 'relay_tool']);
});

test('a changed tool selection restarts agy; the session loads with the new list, and its replay is never answered by the policy', async (t) => {
  // An allow-everything policy: the replay's permission request must still be cancelled.
  const s = setup(t, { scenarios: ['plain', 'load-replay'], permissionPolicy: () => 'allow_once' });
  // agy spawns only: on Windows the old agy is ended with taskkill, which
  // comes through the same spawn (as in gemini-plan-turn-runner.test.mjs).
  const isKill = (call) => /taskkill/i.test(call.command);
  const agySpawns = () => s.calls.filter((call) => !isKill(call)).length;
  await within(s.runner.handlePendingPayload({ message: message('First') }), 'delivery');
  const before = agySpawns();
  await within(s.runner.handlePendingPayload({ message: message('Same tools') }), 'delivery');
  assert.equal(agySpawns(), before, 'same selection: same process');
  assert.equal(s.calls.some(isKill), false, 'same selection: nothing ended');
  s.state.tools = { preview: false };
  const msg = message('Fewer tools');
  await within(s.runner.handlePendingPayload({ message: msg }), 'delivery');
  assert.equal(agySpawns(), before + 1, 'agy restarted');
  const kills = s.calls.map((call, index) => (isKill(call) ? index : -1)).filter((index) => index >= 0);
  if (process.platform === 'win32') { // host-platform: the runner ends agy's tree with taskkill on a real Windows host only
    assert.equal(kills.length, 1, 'exactly one taskkill');
    assert.ok(kills[0] > 0 && kills[0] < s.calls.length - 1 && !isKill(s.calls.at(-1)), 'the taskkill comes between the two agy spawns');
  }
  const loaded = s.frames().find((frame) => frame.method === 'session/load');
  assert.equal(loaded.params.sessionId, 'sess-fake-0001');
  assert.deepEqual(loaded.params.mcpServers[0].args.slice(-2), ['--tools', 'relay_tool']);
  const answers = s.frames().filter((frame) => frame.id >= 9000 && !frame.method);
  assert.ok(answers.length >= 1);
  for (const answer of answers) assert.deepEqual(answer.result, { outcome: { outcome: 'cancelled' } });
  assert.equal(s.replyOf(msg).text, 'Hello from the fake agent.');
  // The restarted agy is told the tool names again, now only relay_tool.
  const prompts = s.frames().filter((frame) => frame.method === 'session/prompt');
  assert.match(prompts.at(-1).params.prompt[0].text, /`mcp_oar_relay_tool`\./);
});

test('cancel while a slow policy is still deciding: the request is answered cancelled once, before session/cancel', async (t) => {
  let release;
  const slow = () => new Promise((resolve) => { release = () => resolve('allow_once'); });
  const s = setup(t, { scenarios: 'cancel-permission', permissionPolicy: slow });
  const msg = message('Ask then stop');
  const done = s.runner.handlePendingPayload({ message: msg });
  await waitFor(() => typeof release === 'function', { label: 'permission asked' });
  s.abort();
  await within(done, 'done');
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const frames = s.frames();
  const answers = frames.filter((frame) => frame.id >= 9000 && !frame.method);
  assert.equal(answers.length, 1, 'answered exactly once');
  assert.deepEqual(answers[0].result, { outcome: { outcome: 'cancelled' } });
  const answerIndex = frames.indexOf(answers[0]);
  const cancelIndex = frames.findIndex((frame) => frame.method === 'session/cancel');
  assert.ok(answerIndex >= 0 && cancelIndex > answerIndex, 'the answer goes before session/cancel');
});

// ─── an in-process agent: prompts stay open until the test settles them ─────

function inProcessAgent() {
  const prompts = [];
  const modes = [];
  const agent = {
    sessionId: 'sess-inproc-1',
    exited: false,
    resumeFailed: false,
    models: { models: [] },
    currentModelId: '',
    availableModeIds: ['default', 'plan'],
    currentModeId: 'default',
    commands: [],
    promptCapabilities: {},
    setCommands() {},
    async setModel() { return { ok: true, changed: false }; },
    async setMode(id) { modes.push(id); agent.currentModeId = id; return { ok: true, modeId: id, changed: true }; },
    setUpdateSink() {},
    setPermissionPolicy() {},
    prompt(blocks) { return new Promise((resolve, reject) => { prompts.push({ blocks, resolve, reject }); }); },
    cancel() {},
    async kill() {},
    async close() {},
  };
  return { agent, prompts, modes };
}

function inProcessSetup(t, { tools = null, wrapPrepareTurn = null } = {}) {
  const fake = inProcessAgent();
  const api = recordingApi();
  const state = { tools };
  let abort = null;
  const hooks = createGeminiPlanToolHooks({ conversationId: CONVERSATION, mcpLaunch: null, getSessionTools: () => state.tools });
  const runner = createGeminiPlanTurnRunner({
    api,
    sdkSessionId: CONVERSATION,
    cwd: process.cwd(),
    launchOptions: fakeLaunchOptions(),
    createAgentImpl: async () => fake.agent,
    getSessionTools: () => state.tools,
    controlPoller: { start: ({ onAbortTurn }) => { abort = onAbortTurn; return {}; }, stop: () => {} },
    cancelKillMs: 60_000,
    ...hooks.runnerOptions,
    ...(wrapPrepareTurn ? { prepareTurn: wrapPrepareTurn(hooks.prepareTurn) } : {}),
  });
  t.after(() => runner.dispose());
  const decide = (toolCall) => hooks.permissionPolicy({ toolCall, options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }] });
  const requeues = () => api.posts('/api/requeue');
  const replyOf = (msg) => api.posts('/api/response').find((body) => body.messageId === msg.id);
  return { ...fake, api, hooks, runner, state, decide, requeues, replyOf, abort: () => abort?.() };
}

test('a delivery in another relay mode is handed back, never parked: the plan turn keeps its permissions', async (t) => {
  const s = inProcessSetup(t);
  const plan = message('Plan the change', { relayMode: 'plan' });
  const first = s.runner.handlePendingPayload({ message: plan });
  await waitFor(() => s.prompts.length === 1, { label: 'plan prompt' });
  assert.deepEqual(s.modes, ['plan']);
  const other = message('Just run it', { relayMode: 'autopilot' });
  // Handed back at once: the worker does not hold the row.
  assert.equal(await within(s.runner.handlePendingPayload({ message: other }), 'delivery'), false);
  assert.deepEqual(s.requeues(), [{ messageId: other.id, class: 'steering-held', attemptId: other.attemptId }]);
  assert.equal(s.api.posts('/api/queue-consumed').length, 0);
  // While the plan turn runs: nothing sent into it, the hold is reported, and
  // only the running turn is the worker's (a crash requeues that one alone;
  // the handed-back row is in the relay's queue already).
  assert.equal(s.prompts.length, 1);
  assert.equal(s.runner.canSteer(), false);
  assert.equal(buildGeminiPlanSteeringState(s.runner).canSteer, false);
  assert.deepEqual(s.runner.getActiveQueueAttempt(), { id: plan.id, attemptId: plan.attemptId });
  assert.equal(s.hooks.context.mode, 'plan');
  assert.equal(s.decide(C.runCommand), 'reject_once', 'commands stay refused in the plan turn');
  s.prompts[0].resolve({ stopReason: 'end_turn' });
  await within(first, 'first');
  // Nothing runs by itself afterwards: a relay cancel of the row (no new
  // delivery) means it never runs.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(s.prompts.length, 1);
  assert.equal(s.replyOf(other), undefined);
  assert.equal(s.runner.canSteer(), false, 'no turn: ready for the next delivery, nothing held');
  // The relay delivers it again (a new attempt): it runs once, as its own turn.
  const again = { ...other, attemptId: `${other.attemptId}-2` };
  const second = s.runner.handlePendingPayload({ message: again });
  await waitFor(() => s.prompts.length === 2, { label: 'own turn' });
  assert.equal(s.hooks.context.mode, 'autopilot');
  assert.deepEqual(s.modes, ['plan', 'default']);
  assert.equal(s.decide(C.runCommand), 'allow_once');
  s.prompts[1].resolve({ stopReason: 'end_turn' });
  assert.equal(await within(second, 'second'), true);
  assert.equal(s.api.posts('/api/response').filter((body) => body.messageId === other.id).length, 1, 'answered exactly once');
  assert.equal(s.requeues().length, 1, 'handed back once, no further requeue');
});

test('a delivery in another mode while the turn holds it: a second one is handed back too, the turn ends normally', async (t) => {
  const s = inProcessSetup(t);
  const plan = message('Plan', { relayMode: 'plan' });
  const first = s.runner.handlePendingPayload({ message: plan });
  await waitFor(() => s.prompts.length === 1, { label: 'plan prompt' });
  await within(s.runner.handlePendingPayload({ message: message('Run', { relayMode: 'agent' }) }), 'delivery');
  const sameMode = message('Plan more', { relayMode: 'plan' });
  assert.equal(await within(s.runner.handlePendingPayload({ message: sameMode }), 'delivery'), false, 'held: not steered in either');
  assert.equal(s.requeues().length, 2);
  s.prompts[0].resolve({ stopReason: 'end_turn' });
  await within(first, 'first');
  assert.ok(s.replyOf(plan));
});

test('a steer whose turn ended while its preparation ran starts the next turn, never lost', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let steerId = '';
  const s = inProcessSetup(t, { wrapPrepareTurn: (prepare) => async (args) => { if (args.message.id === steerId) await gate; return prepare(args); } });
  const plan = message('Plan', { relayMode: 'plan' });
  const first = s.runner.handlePendingPayload({ message: plan });
  await waitFor(() => s.prompts.length === 1, { label: 'plan prompt' });
  const steer = message('And this', { relayMode: 'plan' });
  steerId = steer.id;
  const second = s.runner.handlePendingPayload({ message: steer });
  await new Promise((resolve) => setTimeout(resolve, 10));
  s.prompts[0].resolve({ stopReason: 'end_turn' });
  await within(first, 'first');
  steerId = '';
  release();
  await waitFor(() => s.prompts.length === 2, { label: 'next turn' });
  assert.doesNotMatch(s.prompts[1].blocks[0].text, /steer/i, 'a turn of its own, not a steer');
  s.prompts[1].resolve({ stopReason: 'end_turn' });
  assert.equal(await within(second, 'second'), true);
  assert.ok(s.replyOf(steer), 'the message got its reply');
  assert.equal(s.replyOf(plan).consumedSteerIds, undefined, 'not folded into the ended turn');
});

test('a steer whose turn was stopped while its preparation ran is handed back, never lost', async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let steerId = '';
  const s = inProcessSetup(t, { wrapPrepareTurn: (prepare) => async (args) => { if (args.message.id === steerId) await gate; return prepare(args); } });
  const plan = message('Plan', { relayMode: 'plan' });
  const first = s.runner.handlePendingPayload({ message: plan });
  await waitFor(() => s.prompts.length === 1, { label: 'plan prompt' });
  const steer = message('And this', { relayMode: 'plan' });
  steerId = steer.id;
  const second = s.runner.handlePendingPayload({ message: steer });
  await new Promise((resolve) => setTimeout(resolve, 10));
  s.abort();
  release();
  assert.equal(await within(second, 'second'), false);
  assert.deepEqual(s.requeues(), [{ messageId: steer.id, class: 'steering-held', attemptId: steer.attemptId }]);
  assert.equal(s.prompts.length, 1, 'nothing sent into the stopped turn');
  assert.equal(s.api.posts('/api/queue-consumed').length, 0);
  s.prompts[0].resolve({ stopReason: 'cancelled' });
  await within(first, 'first');
});

test('a steer in the same mode runs the turn preparation: it reads the live selection and cannot widen it', async (t) => {
  const s = inProcessSetup(t);
  const plan = message('Plan', { relayMode: 'plan' });
  const first = s.runner.handlePendingPayload({ message: plan });
  await waitFor(() => s.prompts.length === 1, { label: 'plan prompt' });
  s.state.tools = { 'builtin.read': false };
  const steer = message('Also look at this', { relayMode: 'plan' });
  const second = s.runner.handlePendingPayload({ message: steer });
  await waitFor(() => s.prompts.length === 2, { label: 'steer prompt' });
  assert.deepEqual(s.hooks.context.tools, { 'builtin.read': false });
  assert.equal(s.hooks.context.mode, 'plan');
  assert.equal(s.decide(C.readFile), 'reject_once');
  assert.equal(s.decide(C.writeFile), 'reject_once');
  s.prompts[0].resolve({ stopReason: 'end_turn' });
  s.prompts[1].resolve({ stopReason: 'end_turn' });
  await Promise.all([first, second]);
});

test('the policy reads the live selection, even between turns', async (t) => {
  const s = inProcessSetup(t);
  assert.equal(s.decide(C.readFile), 'allow_once');
  s.state.tools = { 'builtin.read': false };
  assert.equal(s.decide(C.readFile), 'reject_once');
  s.state.tools = null;
  assert.equal(s.decide(C.readFile), 'allow_once');
});

test('the tool note counts as told only once agy answered a prompt that carried it', () => {
  const prefix = createGeminiPlanPromptPrefix({ getSessionTools: () => null });
  const agent = {};
  assert.match(prefix({}, { agent }), /mcp_oar_relay_tool/);
  // The prompt failed (or was never sent): the note comes again.
  assert.match(prefix({}, { agent }), /mcp_oar_relay_tool/);
  prefix.promptDelivered({ agent });
  assert.equal(prefix({}, { agent }), '');
  const other = {};
  prefix.promptDelivered({ agent: other });
  assert.match(prefix({}, { agent: other }), /mcp_oar_relay_tool/, 'delivered without the note: not told');
});

test('a failed first prompt leaves the note for the next turn', async (t) => {
  const s = inProcessSetup(t);
  const first = s.runner.handlePendingPayload({ message: message('One') });
  await waitFor(() => s.prompts.length === 1, { label: 'first' });
  assert.match(s.prompts[0].blocks[0].text, /mcp_oar_relay_tool/);
  s.prompts[0].reject(new Error('agy hiccup'));
  await within(first, 'first');
  const second = s.runner.handlePendingPayload({ message: message('Two') });
  await waitFor(() => s.prompts.length === 2, { label: 'second' });
  assert.match(s.prompts[1].blocks[0].text, /mcp_oar_relay_tool/);
  s.prompts[1].resolve({ stopReason: 'end_turn' });
  await within(second, 'second');
  const third = s.runner.handlePendingPayload({ message: message('Three') });
  await waitFor(() => s.prompts.length === 3, { label: 'third' });
  assert.doesNotMatch(s.prompts[2].blocks[0].text, /mcp_oar_relay_tool/);
  s.prompts[2].resolve({ stopReason: 'end_turn' });
  await within(third, 'third');
});

test('a selection restart loads the same agy session even when the relay did not take its id', async (t) => {
  const api = recordingApi();
  const failing = async (method, route, body) => {
    if (route === '/api/gemini-plan-native-session') throw new Error('relay busy');
    return api(method, route, body);
  };
  failing.calls = api.calls;
  failing.posts = api.posts;
  const s = setup(t, { scenarios: ['plain', 'load-replay'], api: failing });
  await within(s.runner.handlePendingPayload({ message: message('First') }), 'delivery');
  s.state.tools = { preview: false };
  await within(s.runner.handlePendingPayload({ message: message('Restart') }), 'delivery');
  const loaded = s.frames().find((frame) => frame.method === 'session/load');
  assert.ok(loaded, 'loaded, not a new session');
  assert.equal(loaded.params.sessionId, 'sess-fake-0001');
  assert.equal(s.frames().filter((frame) => frame.method === 'session/new').length, 1);
});

test('the worker takes the step token out of its env and keeps only a known policy', () => {
  const env = { OAR_TOOLS_POLICY: 'decision', OAR_STEP_TOKEN: 'oart1_ZmFrZQ.ZmFrZS1tYWM', PATH: '/usr/bin' };
  assert.equal(takeGeminiPlanToolsPolicy(env), 'decision');
  assert.equal('OAR_STEP_TOKEN' in env, false);
  assert.equal(takeGeminiPlanToolsPolicy({ OAR_TOOLS_POLICY: 'all' }), '');
  assert.equal(takeGeminiPlanToolsPolicy({}), '');
});

test('wiring: the session worker hands every hook to the runner, and agy and the MCP entry get the env without the step token', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, 'gemini-plan-session-worker.mjs'), 'utf8');
  const runnerCall = source.slice(source.indexOf('createGeminiPlanTurnRunner({'), source.indexOf('});', source.indexOf('createGeminiPlanTurnRunner({')));
  assert.match(runnerCall, /\.\.\.toolHooks\.runnerOptions/);
  assert.doesNotMatch(runnerCall, /permissionPolicy:/, 'no override of the policy');
  const prepared = source.indexOf('prepareGeminiPlanWorkerEnv(process.env)');
  assert.ok(prepared > 0 && prepared < source.indexOf('const launchOptions'), 'the env is prepared before the launch options');
  const launch = source.slice(source.indexOf('const launchOptions'), source.indexOf('};', source.indexOf('const launchOptions')));
  assert.match(launch, /\benv: launchEnv\b/);
  const hooksCall = source.slice(source.indexOf('createGeminiPlanToolHooks({'), source.indexOf('});', source.indexOf('createGeminiPlanToolHooks({')));
  assert.match(hooksCall, /\benv: launchEnv\b/);
  // process.env reaches only the relay token's loader, never a launch.
  assert.deepEqual(source.match(/env: process\.env/g), ['env: process.env']);
  assert.match(source, /loadAgentToken\(\{ env: process\.env,/);
  const hooks = createGeminiPlanToolHooks({ conversationId: 'conv-1', mcpLaunch: null });
  assert.deepEqual(Object.keys(hooks.runnerOptions).sort(), ['mcpServersFor', 'permissionPolicy', 'prepareTurn', 'promptBlocks', 'promptDelivered', 'promptPrefix']);
});

test('the step token never reaches agy: prepared env, process env and the spawned agy env', async (t) => {
  const workerEnv = { ...fakeLaunchOptions().env, OAR_TOOLS_POLICY: 'decision', OAR_STEP_TOKEN: 'oart1_ZmFrZQ.ZmFrZS1tYWM' };
  const { toolsPolicy, launchEnv } = prepareGeminiPlanWorkerEnv(workerEnv);
  assert.equal(toolsPolicy, 'decision');
  assert.equal('OAR_STEP_TOKEN' in workerEnv, false, 'gone from the worker env itself');
  assert.equal('OAR_STEP_TOKEN' in launchEnv, false, 'and from the launch env');
  assert.equal('OAR_TOOLS_POLICY' in launchEnv, false, 'the launch env (agy and the MCP entry) carries no policy either');
  const { log } = makeScratch(t);
  const calls = [];
  const runner = createGeminiPlanTurnRunner({
    api: recordingApi(),
    sdkSessionId: CONVERSATION,
    cwd: process.cwd(),
    launchOptions: { ...fakeLaunchOptions(), env: launchEnv },
    spawnImpl: fakeAgySpawn({ scenarios: 'plain', log, calls }),
  });
  t.after(() => runner.dispose());
  await within(runner.handlePendingPayload({ message: message('Hello') }), 'delivery');
  const spawned = calls.find((call) => String(call.command).includes('agy'));
  assert.ok(spawned);
  assert.equal(Object.keys(spawned.env).some((name) => /STEP_TOKEN|TOOLS_POLICY|AGENT_TOKEN/.test(name)), false, Object.keys(spawned.env).join(','));
  assert.doesNotMatch(JSON.stringify(spawned.env), /oart1_|oara1_/);
});

test('a permission request that arrives after the cancel is answered cancelled, though the real policy would allow it', async (t) => {
  const asked = [];
  const s = setup(t, { scenarios: 'permission-after-cancel', wrapPolicy: (policy) => (params, ctx) => { asked.push(params?.toolCall?.toolCallId); return policy(params, ctx); } });
  // The policy itself would allow the call (OAR's relay_tool, agent mode).
  assert.equal(s.hooks.permissionPolicy({ toolCall: C.relayToolPrefixed, options: [{ optionId: 'allow_once', kind: 'allow_once' }] }), 'allow_once');
  const msg = message('Start, then stop');
  const done = s.runner.handlePendingPayload({ message: msg });
  await waitFor(() => s.frames().some((frame) => frame.method === 'session/prompt'), { label: 'prompt sent' });
  s.abort();
  await within(done, 'done');
  const frames = s.frames();
  const cancelIndex = frames.findIndex((frame) => frame.method === 'session/cancel');
  const answers = frames.filter((frame) => frame.id >= 9000 && !frame.method);
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0].result, { outcome: { outcome: 'cancelled' } });
  assert.ok(frames.indexOf(answers[0]) > cancelIndex, 'the request came after session/cancel');
  assert.deepEqual(asked, [], 'the policy was never asked after the cancel');
});

test('agy\'s gateway shims find their one-time codes when it starts: prepare runs before the CLI', async (t) => {
  const order = [];
  const fake = inProcessAgent();
  const mcpServersFor = () => [];
  mcpServersFor.prepare = (tools) => { order.push(['prepare', tools]); };
  const runner = createGeminiPlanTurnRunner({
    api: recordingApi(),
    sdkSessionId: CONVERSATION,
    cwd: process.cwd(),
    launchOptions: fakeLaunchOptions(),
    createAgentImpl: async () => { order.push(['start']); return fake.agent; },
    getSessionTools: () => ({ 'mcp.docs': true }),
    mcpServersFor,
    controlPoller: { start: () => ({}), stop: () => {} },
    cancelKillMs: 60_000,
  });
  t.after(() => runner.dispose());
  runner.handlePendingPayload({ message: message('hi') });
  await waitFor(() => fake.prompts.length === 1, { label: 'prompt' });
  assert.deepEqual(order, [['prepare', { 'mcp.docs': true }], ['start']]);
});
