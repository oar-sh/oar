import test from 'node:test';
import assert from 'node:assert/strict';

import { GEMINI_PLAN_NO_COMPACT_NOTE, GEMINI_PLAN_RESUME_FAILED_NOTE, GEMINI_PLAN_ROUTES, createGeminiPlanTurnRunner } from './gemini-plan-turn-runner.mjs';
import { buildGeminiPlanSteeringState } from './gemini-plan-steering.mjs';
import { createGeminiPlanAgent } from './gemini-plan-agent.mjs';
import { STEER_FOLDED_TEXT, STEER_STOPPED_TEXT } from '../../shared/steer-settle-markers.mjs';
import { STEERED_MESSAGE_NOTE } from '../../shared/steer-note.mjs';
import { fakeAgyInstall, fakeAgySpawn, fakeLaunchOptions, makeScratch, readFakeLog, recordingApi, waitFor } from './gemini-plan-test-harness.mjs';

const CONVERSATION = 'conv-fake-0001';
let seq = 0;
function message(text, extra = {}) {
  seq += 1;
  return { id: `msg-${seq}`, attemptId: `att-${seq}`, conversationId: CONVERSATION, text, relayMode: 'agent', ...extra };
}

function setup(t, { scenarios = 'plain', version = '', ...options } = {}) {
  const { log } = makeScratch(t);
  const calls = [];
  const api = recordingApi();
  const lines = [];
  let abort = null;
  const runner = createGeminiPlanTurnRunner({
    api,
    sdkSessionId: CONVERSATION,
    cwd: process.cwd(),
    launchOptions: fakeLaunchOptions(),
    spawnImpl: fakeAgySpawn({ scenarios, log, version, calls }),
    controlPoller: { start: ({ onAbortTurn }) => { abort = onAbortTurn; return {}; }, stop: () => {} },
    dbg: (...parts) => lines.push(parts.join(' ')),
    ...options,
  });
  t.after(() => runner.dispose());
  const responses = () => api.posts('/api/response');
  const responseOf = (msg) => responses().find((body) => body.messageId === msg.id);
  return { runner, api, calls, log, lines, responses, responseOf, abort: () => abort?.() };
}

test('a plain turn streams, answers, and books tokens and context as gemini-plan', async (t) => {
  const s = setup(t);
  const msg = message('Say hello');
  assert.equal(await s.runner.handlePendingPayload({ message: msg }), true);
  assert.equal(s.responseOf(msg).text, 'Hello from the fake agent.');
  assert.ok(s.api.posts('/api/thought').some((body) => body.text === 'Thinking about it.'));
  await waitFor(() => s.api.posts(GEMINI_PLAN_ROUTES.turnTokens).length === 1, { label: 'tokens' });
  const tokens = s.api.posts(GEMINI_PLAN_ROUTES.turnTokens)[0];
  assert.equal(tokens.provider, 'gemini-plan');
  assert.equal(tokens.turnId, msg.id);
  assert.equal(tokens.models[0].inputTokens, 1000);
  assert.equal(tokens.models[0].model, 'gemini-helium-high');
  await waitFor(() => s.api.posts(GEMINI_PLAN_ROUTES.contextUsage).length === 1, { label: 'context' });
  assert.equal(s.api.posts(GEMINI_PLAN_ROUTES.contextUsage)[0].contextUsage.totalTokens, 1200);
  assert.deepEqual(s.api.posts(GEMINI_PLAN_ROUTES.nativeSession), [{ conversationId: CONVERSATION, nativeSessionId: 'sess-fake-0001' }]);
  assert.equal(s.api.posts(GEMINI_PLAN_ROUTES.models).length, 1);
  assert.deepEqual(s.api.posts(GEMINI_PLAN_ROUTES.sessionInfo), [{ conversationId: CONVERSATION, title: 'Fake chat' }]);
  // Nothing goes into Grok's routes or rows.
  assert.equal(s.api.calls.some((call) => /grok/i.test(call.route) || call.body?.provider === 'grok'), false);
  // A second turn reuses the process.
  await s.runner.handlePendingPayload({ message: message('Again') });
  assert.equal(s.calls.length, 1);
});

test('Hidden thinking text: agy still answers, its thought chunks stay out; read per turn', async (t) => {
  let thinking = { enabled: true, display: 'omitted' };
  const s = setup(t, { getThinking: () => thinking });
  const hidden = message('Say hello');
  await s.runner.handlePendingPayload({ message: hidden });
  assert.equal(s.responseOf(hidden).text, 'Hello from the fake agent.');
  assert.equal(s.api.posts('/api/thought').length, 0);
  thinking = { enabled: true, display: 'summarized' };
  const shown = message('Again');
  await s.runner.handlePendingPayload({ message: shown });
  assert.ok(s.api.posts('/api/thought').some((body) => body.messageId === shown.id && body.text === 'Thinking about it.'));
});

test('Hidden is read once per turn: a switch mid-thought leaves no thought open', async (t) => {
  let reads = 0;
  // Shown for the first read, hidden for every later one.
  const s = setup(t, { getThinking: () => { reads += 1; return { enabled: true, display: reads === 1 ? 'summarized' : 'omitted' }; } });
  const msg = message('Say hello');
  await s.runner.handlePendingPayload({ message: msg });
  const thoughts = s.api.posts('/api/thought').filter((body) => body.messageId === msg.id);
  assert.ok(thoughts.length >= 1);
  assert.equal(reads, 1);
  assert.equal(thoughts.at(-1).done, true);
});

test('a steer is a second prompt: the early end_turn does not end the turn', async (t) => {
  const s = setup(t, { scenarios: 'steer' });
  const primary = message('Do the long thing');
  const steer = message('Also this');
  const first = s.runner.handlePendingPayload({ message: primary });
  await waitFor(() => s.runner.canSteer(), { label: 'steerable' });
  assert.equal(buildGeminiPlanSteeringState(s.runner).canSteer, true);
  const second = s.runner.handlePendingPayload({ message: steer });
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  const reply = s.responseOf(primary);
  assert.equal(reply.text, 'Working on it. Steered answer.');
  assert.deepEqual(reply.consumedSteerIds, [{ id: steer.id, attemptId: steer.attemptId }]);
  const marker = s.responseOf(steer);
  assert.equal(marker.kind, 'folded');
  assert.equal(marker.text, STEER_FOLDED_TEXT);
  assert.deepEqual(s.api.posts('/api/queue-consumed')[0].entries, [{ id: steer.id, attemptId: steer.attemptId }]);
  const prompts = readFakeLog(s.log).filter((frame) => frame.method === 'session/prompt');
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].params.prompt[0].text.startsWith(STEERED_MESSAGE_NOTE));
  // Both prompts' tokens, once.
  await waitFor(() => s.api.posts(GEMINI_PLAN_ROUTES.turnTokens).length === 1, { label: 'tokens' });
  assert.equal(s.api.posts(GEMINI_PLAN_ROUTES.turnTokens)[0].models[0].inputTokens, 300);
  assert.equal(s.responses().length, 2);
});

test('a stop answers the open permission request cancelled before session/cancel', async (t) => {
  const s = setup(t, { scenarios: 'cancel-permission', permissionPolicy: () => new Promise(() => {}) });
  const msg = message('Use the tool');
  const steer = message('And this');
  const run = s.runner.handlePendingPayload({ message: msg });
  await waitFor(() => s.runner.agent?.openPermissionCount() === 1, { label: 'open permission' });
  const steered = s.runner.handlePendingPayload({ message: steer });
  await waitFor(() => readFakeLog(s.log).filter((frame) => frame.method === 'session/prompt').length === 2, { label: 'steer sent' });
  await s.abort();
  assert.equal(buildGeminiPlanSteeringState(s.runner).holdReason, 'other');
  await Promise.all([run, steered]);
  const frames = readFakeLog(s.log);
  const answered = frames.findIndex((frame) => frame.id === 9000 && !frame.method);
  const cancelled = frames.findIndex((frame) => frame.method === 'session/cancel');
  assert.ok(answered > 0, 'the permission request was answered');
  assert.deepEqual(frames[answered].result, { outcome: { outcome: 'cancelled' } });
  assert.ok(answered < cancelled, 'answered before session/cancel');
  assert.equal(frames.filter((frame) => frame.method === 'session/cancel').length, 1);
  // The stop's own acknowledgement settles the primary; the steer is stopped.
  assert.equal(s.responseOf(msg), undefined);
  assert.equal(s.responseOf(steer).text, STEER_STOPPED_TEXT);
});

test('no prompt result after a stop kills agy; the next delivery respawns and loads', async (t) => {
  const s = setup(t, { scenarios: ['cancel-hang', 'plain'], cancelKillMs: 150 });
  const run = s.runner.handlePendingPayload({ message: message('Hang') });
  await waitFor(() => readFakeLog(s.log).some((frame) => frame.method === 'session/prompt'), { label: 'prompt' });
  await s.abort();
  await run;
  assert.equal(s.runner.agent, null);
  const next = message('Hello again');
  await s.runner.handlePendingPayload({ message: next });
  assert.equal(s.calls.filter((call) => call.command.includes('agy')).length, 2);
  const loads = readFakeLog(s.log).filter((frame) => frame.method === 'session/load');
  assert.deepEqual(loads.map((frame) => frame.params.sessionId), ['sess-fake-0001']);
  assert.equal(s.responseOf(next).text, 'Hello from the fake agent.');
});

test('a resumed session shows and books none of the replayed history', async (t) => {
  const s = setup(t);
  const msg = message('After the restart', { geminiPlanNativeSessionId: 'sess-fake-0001' });
  await s.runner.handlePendingPayload({ message: msg });
  assert.ok(readFakeLog(s.log).some((frame) => frame.method === 'session/load'));
  const texts = [...s.api.posts('/api/stream'), ...s.api.posts('/api/activity')].map((body) => body.text).join('\n');
  assert.doesNotMatch(texts, /An earlier reply|earlier question|notes\.md/);
  assert.equal(s.responseOf(msg).text, 'Hello from the fake agent.');
  await waitFor(() => s.api.posts(GEMINI_PLAN_ROUTES.turnTokens).length === 1, { label: 'tokens' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(s.api.posts(GEMINI_PLAN_ROUTES.turnTokens).length, 1);
  assert.equal(s.api.posts(GEMINI_PLAN_ROUTES.turnTokens)[0].models[0].inputTokens, 1000);
  assert.deepEqual(s.api.posts(GEMINI_PLAN_ROUTES.contextUsage).map((body) => body.contextUsage.totalTokens), [1200]);
  assert.equal(s.api.posts('/api/activity').some((body) => body.text === GEMINI_PLAN_RESUME_FAILED_NOTE), false);
});

test('a session agy cannot load starts fresh with a note', async (t) => {
  const s = setup(t, { scenarios: 'load-not-found' });
  const msg = message('Hi', { geminiPlanNativeSessionId: 'sess-gone-0001' });
  await s.runner.handlePendingPayload({ message: msg });
  assert.ok(s.api.posts('/api/activity').some((body) => body.text === GEMINI_PLAN_RESUME_FAILED_NOTE));
  assert.equal(s.responseOf(msg).text, 'Hello from the fake agent.');
});

test('an unsupported agy build fails the turn with its stable code', async (t) => {
  const s = setup(t, { scenarios: 'version-mismatch' });
  const msg = message('Hi');
  await s.runner.handlePendingPayload({ message: msg });
  const reply = s.responseOf(msg);
  assert.equal(reply.terminalError.code, 'gemini-plan.agy_unsupported');
  assert.match(reply.text, /1\.6\.4/);
});

test('an agy with a wrong hash is never spawned, on a fresh start or a resume', async (t) => {
  const wrong = [{ ...fakeAgyInstall().allowList[0], binarySha256: 'f'.repeat(64) }];
  const s = setup(t, { launchOptions: fakeLaunchOptions({}, { allowList: wrong }) });
  const fresh = message('Hi');
  await s.runner.handlePendingPayload({ message: fresh });
  const resumed = message('Again', { nativeSessionId: 'sess-fake-0001' });
  await s.runner.handlePendingPayload({ message: resumed });
  assert.equal(s.calls.length, 0);
  for (const msg of [fresh, resumed]) assert.equal(s.responseOf(msg).terminalError.code, 'gemini-plan.agy_hash');
});

test('every agy the runner starts goes through the host\'s launch: launch inputs only, never a launch', async (t) => {
  const seen = [];
  const createAgentImpl = (options) => { seen.push(options); return createGeminiPlanAgent(options); };
  const s = setup(t, { scenarios: ['exit-after-turn', 'plain'], createAgentImpl });
  await s.runner.handlePendingPayload({ message: message('Hi') });
  // The first agy exits after its turn; the next turn starts a new one.
  await new Promise((resolve) => setTimeout(resolve, 200));
  await s.runner.handlePendingPayload({ message: message('Again', { nativeSessionId: 'sess-fake-0001' }) });
  assert.equal(seen.length, 2, 'a fresh start and a restart after exit');
  for (const options of seen) {
    assert.equal('launch' in options, false);
    assert.deepEqual(Object.keys(options.launchOptions).sort(), ['binaryOptions', 'dataDir', 'env', 'settings']);
  }
  // Each agy spawn is the verified file with the host's args.
  const agySpawns = s.calls.filter((call) => !/taskkill/i.test(call.command));
  assert.equal(agySpawns.length, 2);
  for (const call of agySpawns) {
    assert.equal(call.command, fakeAgyInstall().file);
    assert.deepEqual(call.args.slice(0, 3), ['acp', '--disable-telemetry', '--gemini-dir']);
    assert.match(call.args[3], /[\\/]gemini-plan[\\/]home$/);
    assert.equal(call.args.length, 4);
  }
});

test('-32000 in a turn fails it as signed out and calls the sign-out hook', async (t) => {
  let signedOut = 0;
  const s = setup(t, { scenarios: 'prompt-auth', onSignedOut: () => { signedOut += 1; } });
  const msg = message('Hi');
  await s.runner.handlePendingPayload({ message: msg });
  assert.equal(s.responseOf(msg).terminalError.code, 'gemini-plan.authentication_required');
  assert.equal(signedOut, 1);
  assert.equal(s.runner.agent, null);
});

test('an exhaustion-looking failure ends as the plan-limit failure the relay pauses, with what was written', async (t) => {
  let signedOut = 0;
  const s = setup(t, { scenarios: 'prompt-quota', onSignedOut: () => { signedOut += 1; } });
  const msg = message('Hi');
  await s.runner.handlePendingPayload({ message: msg });
  const reply = s.responseOf(msg);
  assert.equal(reply.terminalError.kind, 'gemini-plan-usage-limit');
  assert.equal(reply.terminalError.code, 'gemini-plan.quota');
  assert.equal(reply.terminalError.stableCode, 'gemini-plan.quota');
  assert.match(reply.terminalError.message, /RESOURCE_EXHAUSTED/);
  assert.equal(reply.partialText, 'Half way.');
  assert.equal(signedOut, 0);
});

test('an ordinary failure is no plan-limit failure and carries no partial text', async (t) => {
  const s = setup(t, { scenarios: ['exit-mid-turn'] });
  const msg = message('Hi');
  await s.runner.handlePendingPayload({ message: msg });
  const reply = s.responseOf(msg);
  assert.notEqual(reply.terminalError.kind, 'gemini-plan-usage-limit');
  assert.equal(reply.partialText, undefined);
});

test('agy dying mid-turn fails the turn; the next delivery starts it again', async (t) => {
  const s = setup(t, { scenarios: ['exit-mid-turn', 'plain'] });
  const msg = message('Hi');
  await s.runner.handlePendingPayload({ message: msg });
  const reply = s.responseOf(msg);
  assert.ok(reply.terminalError);
  assert.equal(reply.text, 'Partial answer');
  const next = message('Again');
  await s.runner.handlePendingPayload({ message: next });
  assert.equal(s.responseOf(next).text, 'Hello from the fake agent.');
  assert.equal(s.calls.filter((call) => call.command.includes('agy')).length, 2);
});

test('an unknown update kind is dropped with one warning', async (t) => {
  const s = setup(t, { scenarios: 'unknown-kind' });
  const msg = message('Hi');
  await s.runner.handlePendingPayload({ message: msg });
  await s.runner.handlePendingPayload({ message: message('Again') });
  assert.equal(s.responseOf(msg).text, 'Hello from the fake agent.');
  assert.equal(s.lines.filter((line) => /unknown session\/update kind dropped mystery_update/.test(line)).length, 1);
});

test('/compact goes to agy as it is, only when agy listed the command', async (t) => {
  const s = setup(t);
  await s.runner.handlePendingPayload({ message: message('Hi') });
  const msg = message('/compact', { relayMode: 'plan' });
  await s.runner.handlePendingPayload({ message: msg });
  const prompts = readFakeLog(s.log).filter((frame) => frame.method === 'session/prompt');
  assert.equal(prompts.at(-1).params.prompt[0].text, '/compact');
  assert.ok(s.responseOf(msg));

  const n = setup(t, { scenarios: 'no-compact' });
  const refused = message('/compact');
  await n.runner.handlePendingPayload({ message: refused });
  assert.equal(n.responseOf(refused).text, GEMINI_PLAN_NO_COMPACT_NOTE);
  assert.equal(readFakeLog(n.log).some((frame) => frame.method === 'session/prompt'), false);
});

test('the base model and effort join to the agy id the session switches to', async (t) => {
  const s = setup(t);
  const msg = message('Hi', { model: 'gemini-helium', reasoningEffort: 'low' });
  await s.runner.handlePendingPayload({ message: msg });
  const switches = readFakeLog(s.log).filter((frame) => frame.method === 'session/set_model');
  assert.deepEqual(switches.map((frame) => frame.params.modelId), ['gemini-helium-low']);
  assert.equal(s.responseOf(msg).model, 'gemini-helium-low');
});

test('the steering snapshot: steerable mid-turn, releasable when idle', () => {
  const idle = buildGeminiPlanSteeringState({ getActiveQueueAttempt: () => null, isTurnActive: () => false, canSteer: () => false });
  assert.deepEqual(idle, { turnActive: false, canSteer: false, holdReason: null, messageId: null, supported: true, cancellableIds: [], releasable: true, releaseHold: null, backgroundTaskCount: 0 });
  const held = buildGeminiPlanSteeringState({ getActiveQueueAttempt: () => ({ id: 'm1' }), isTurnActive: () => true, canSteer: () => false, steeringHold: () => 'compaction' });
  assert.equal(held.holdReason, 'compaction');
  assert.equal(held.releasable, false);
  assert.equal(held.releaseHold, 'turn');
});

test('a steer agy refuses is a visible failure, never folded, and its row is given back', async (t) => {
  const s = setup(t, { scenarios: 'steer-reject' });
  const primary = message('Do the long thing');
  const steer = message('Also this, please');
  const first = s.runner.handlePendingPayload({ message: primary });
  await waitFor(() => s.runner.canSteer(), { label: 'steerable' });
  await Promise.all([first, s.runner.handlePendingPayload({ message: steer })]);
  const reply = s.responseOf(primary);
  assert.equal(reply.text, 'Working on it. Done.');
  assert.equal(reply.terminalError, undefined);
  assert.equal(reply.consumedSteerIds, undefined);
  const failed = s.responseOf(steer);
  assert.notEqual(failed.kind, 'folded');
  assert.notEqual(failed.text, STEER_FOLDED_TEXT);
  assert.equal(failed.terminalError.stableCode, 'relay.steer-settle-failed');
  assert.match(failed.terminalError.guidance, /Resend/);
  assert.match(failed.text, /not answered/);
  // The row is not consumed after all; the user's message stays to resend.
  const consumed = s.api.posts('/api/queue-consumed');
  assert.deepEqual(consumed.map((body) => body.consumed), [undefined, false]);
  assert.deepEqual(consumed[1].entries, [{ id: steer.id, attemptId: steer.attemptId }]);
  // agy's error text reaches the transcript only scrubbed.
  assert.doesNotMatch(JSON.stringify(s.api.calls), /fake-secret-value/);
});

for (const [scenario, what] of [['steer-exit', 'agy exits'], ['steer-error-last', 'agy answers a quota error']]) {
  test(`a steer that carries the turn and fails last fails the turn (${what})`, async (t) => {
    const s = setup(t, { scenarios: [scenario, 'plain'] });
    const primary = message('Do the long thing');
    const steer = message('Also this, please');
    const first = s.runner.handlePendingPayload({ message: primary });
    await waitFor(() => s.runner.canSteer(), { label: 'steerable' });
    await Promise.all([first, s.runner.handlePendingPayload({ message: steer })]);
    // The primary shows the failure, never success.
    const reply = s.responseOf(primary);
    assert.ok(reply.terminalError, 'the primary carries the turn failure');
    // A quota error is the plan-limit failure the relay pauses (G5); an exit is not.
    assert.equal(reply.terminalError.stableCode, scenario === 'steer-error-last' ? 'gemini-plan.quota' : 'gemini-plan.turn-error');
    assert.equal(reply.text, 'Working on it. Half an ans');
    if (scenario === 'steer-error-last') {
      assert.match(reply.terminalError.message, /quota hit/);
      // agy's error text reaches the row with its links removed.
      assert.doesNotMatch(JSON.stringify(reply), /https?:\/\/|quota\.example\.com/);
      assert.match(reply.terminalError.message, /\[link removed\]/);
    }
    // The steer was answered inside the failed turn: turnFailed, not refused.
    assert.deepEqual(reply.consumedSteerIds, [{ id: steer.id, attemptId: steer.attemptId }]);
    const marker = s.responseOf(steer);
    assert.equal(marker.kind, 'stopped');
    assert.notEqual(marker.text, STEER_FOLDED_TEXT);
    assert.deepEqual(s.api.posts('/api/queue-consumed').map((body) => body.consumed), [undefined]);
    assert.doesNotMatch(JSON.stringify(s.api.calls), /fake-secret-value/);
  });
}

test('-32000 on a steer signs out once', async (t) => {
  let signedOut = 0;
  const s = setup(t, { scenarios: 'steer-reject-auth', onSignedOut: () => { signedOut += 1; } });
  const primary = message('Do the long thing');
  const steer = message('Also this');
  const first = s.runner.handlePendingPayload({ message: primary });
  await waitFor(() => s.runner.canSteer(), { label: 'steerable' });
  await Promise.all([first, s.runner.handlePendingPayload({ message: steer })]);
  assert.equal(signedOut, 1);
  assert.equal(s.responseOf(steer).terminalError.stableCode, 'relay.steer-settle-failed');
});

test('a delivery while the turn is ending runs after it, not handed back', async (t) => {
  const api = recordingApi();
  const slow = async (method, route, body) => {
    if (route === '/api/stream' && body?.done === true) await new Promise((resolve) => setTimeout(resolve, 300));
    return api(method, route, body);
  };
  slow.calls = api.calls;
  slow.posts = api.posts;
  const s = setup(t, { api: slow });
  const first = message('First');
  const second = message('Second');
  const run = s.runner.handlePendingPayload({ message: first });
  await waitFor(() => s.runner.isTurnEnding(), { label: 'turn ending' });
  const next = s.runner.handlePendingPayload({ message: second });
  await Promise.all([run, next]);
  assert.deepEqual(api.posts('/api/requeue'), []);
  const order = api.posts('/api/response').map((body) => body.messageId);
  assert.deepEqual(order, [first.id, second.id]);
  assert.equal(api.posts('/api/response')[1].text, 'Hello from the fake agent.');
});

test('an agy that exited between turns is never reused', async (t) => {
  const s = setup(t, { scenarios: ['exit-after-turn', 'plain'] });
  await s.runner.handlePendingPayload({ message: message('First') });
  await waitFor(() => s.runner.agent === null || s.runner.agent.exited, { label: 'agy exited' });
  const next = message('Second');
  await s.runner.handlePendingPayload({ message: next });
  assert.equal(s.responseOf(next).text, 'Hello from the fake agent.');
  assert.equal(s.calls.filter((call) => call.command.includes('agy')).length, 2);
});

test('a stop while agy loads kills it at once and sends no prompt', async (t) => {
  const s = setup(t, { scenarios: 'slow-load' });
  const msg = message('Hi', { geminiPlanNativeSessionId: 'sess-fake-0001' });
  const started = Date.now();
  const run = s.runner.handlePendingPayload({ message: msg });
  await waitFor(() => readFakeLog(s.log).some((frame) => frame.method === 'session/load'), { label: 'load sent' });
  await s.abort();
  assert.equal(await run, true);
  assert.ok(Date.now() - started < 5_000);
  assert.equal(readFakeLog(s.log).some((frame) => frame.method === 'session/prompt'), false);
  assert.equal(s.responseOf(msg), undefined);
  assert.equal(s.runner.agent, null);
});

test('a stop before the first prompt sends none and leaves agy ready for the next turn', async (t) => {
  let hold = null;
  const sinks = [];
  const createAgentImpl = async (options) => {
    const created = await createGeminiPlanAgent(options);
    const setUpdateSink = created.setUpdateSink;
    created.setUpdateSink = (fn) => { sinks.push(fn); return setUpdateSink(fn); };
    return created;
  };
  const s = setup(t, { createAgentImpl, promptPrefix: () => new Promise((resolve) => { hold = resolve; }) });
  const msg = message('Hi');
  const run = s.runner.handlePendingPayload({ message: msg });
  await waitFor(() => hold !== null, { label: 'prompt being built' });
  await s.abort();
  hold('');
  await run;
  assert.equal(readFakeLog(s.log).some((frame) => frame.method === 'session/prompt'), false);
  assert.equal(s.responseOf(msg), undefined);
  // The stopped turn took its sink with it: no later frame lands on its row.
  assert.ok(sinks.length >= 2);
  assert.equal(sinks.at(-1), null);
  hold = null;
  const next = message('Again');
  const second = s.runner.handlePendingPayload({ message: next });
  await waitFor(() => hold !== null, { label: 'second prompt being built' });
  hold('');
  await second;
  assert.equal(s.responseOf(next).text, 'Hello from the fake agent.');
});

test('a worker stopping mid-turn leaves the row to the relay, not failed', async (t) => {
  const s = setup(t, { scenarios: 'cancel-hang' });
  const msg = message('Hang');
  const run = s.runner.handlePendingPayload({ message: msg });
  await waitFor(() => readFakeLog(s.log).some((frame) => frame.method === 'session/prompt'), { label: 'prompt' });
  await s.runner.dispose();
  await run;
  assert.equal(s.responseOf(msg), undefined);
  assert.deepEqual(s.api.posts('/api/requeue'), []);
});

// Lingering: frames agy sends outside a turn become a continuation row.
function lingerSetup(t, { gapMs, quietMs, ...options }) {
  const registrations = [];
  const registerContinuationImpl = async ({ body }) => {
    registrations.push(body);
    const n = registrations.length;
    return { outcome: 'registered', response: { messageId: `cont-${n}`, attemptId: `cont-att-${n}` } };
  };
  const { log } = makeScratch(t);
  const s = setup(t, {
    spawnImpl: fakeAgySpawn({ scenarios: 'linger', log, extraEnv: { FAKE_AGY_LINGER_GAP_MS: String(gapMs) } }),
    lingerQuietMs: quietMs,
    registerContinuationImpl,
    ...options,
  });
  return { ...s, registrations };
}

test('lingering: a second frame inside the quiet window stays in the same continuation turn', async (t) => {
  const s = lingerSetup(t, { gapMs: 120, quietMs: 400 });
  const msg = message('Start the job in the background');
  await s.runner.handlePendingPayload({ message: msg });
  assert.equal(s.responseOf(msg).text, 'Hello from the fake agent.');
  await waitFor(() => s.responseOf({ id: 'cont-1' }), { label: 'continuation reply' });
  assert.equal(s.registrations.length, 1);
  assert.deepEqual(s.registrations[0], { conversationId: CONVERSATION, sdkSessionId: CONVERSATION, relayMode: 'agent', trigger: 'gemini_plan_background' });
  const reply = s.responseOf({ id: 'cont-1' });
  assert.equal(reply.text, 'Background job done. Tests pass.');
  assert.equal(reply.attemptId, 'cont-att-1');
  assert.equal(s.runner.isTurnActive(), false);
});

test('lingering: a frame after the quiet window opens a new continuation turn', async (t) => {
  const s = lingerSetup(t, { gapMs: 400, quietMs: 80 });
  await s.runner.handlePendingPayload({ message: message('Start it') });
  await waitFor(() => s.responseOf({ id: 'cont-2' }), { label: 'second continuation reply' });
  assert.equal(s.responseOf({ id: 'cont-1' }).text, 'Background job done.');
  assert.equal(s.responseOf({ id: 'cont-2' }).text, 'Tests pass.');
});

// The runner's quiet-window timer, held until the test lets it run: the
// continuation stays open however slow a loaded host is. Other timers run.
function heldQuietTimer(quietMs) {
  const held = new Set();
  return {
    setTimeoutImpl: (fn, ms, ...rest) => {
      if (ms !== quietMs) return setTimeout(fn, ms, ...rest);
      const handle = { fn, unref() {} };
      held.add(handle);
      return handle;
    },
    clearTimeoutImpl: (handle) => { if (!held.delete(handle)) clearTimeout(handle); },
    release: () => { for (const handle of [...held]) { held.delete(handle); handle.fn(); } },
  };
}

test('lingering: a delivery while agy runs on its own is handed back, then runs as its own turn', async (t) => {
  const quiet = heldQuietTimer(300);
  const s = lingerSetup(t, { gapMs: 120, quietMs: 300, setTimeoutImpl: quiet.setTimeoutImpl, clearTimeoutImpl: quiet.clearTimeoutImpl });
  await s.runner.handlePendingPayload({ message: message('Start it') });
  await waitFor(() => s.runner.isTurnActive(), { label: 'continuation open' });
  assert.equal(s.runner.canSteer(), false);
  const late = message('Next question');
  assert.equal(await s.runner.handlePendingPayload({ message: late }), false);
  assert.deepEqual(s.api.posts('/api/requeue').map((body) => body.messageId), [late.id]);
  // Both of agy's frames are in before its quiet window ends.
  await waitFor(() => s.lines.filter((line) => line.startsWith('agy frame outside a turn')).length === 2, { label: 'both frames' });
  quiet.release();
  await waitFor(() => s.responseOf({ id: 'cont-1' }), { label: 'continuation reply' });
  assert.equal(await s.runner.handlePendingPayload({ message: late }), true);
  assert.equal(s.responseOf(late).text, 'Hello from the fake agent.');
});

test('session state outside a turn (the command list after session/new) opens no continuation; a turn frame does', async (t) => {
  let idle = null;
  const createAgentImpl = (options) => { idle = options.onIdleUpdate; return createGeminiPlanAgent(options); };
  const registrations = [];
  const registerContinuationImpl = async ({ body }) => {
    registrations.push(body);
    return { outcome: 'registered', response: { messageId: `cont-${registrations.length}`, attemptId: null } };
  };
  const s = { ...setup(t, { createAgentImpl, registerContinuationImpl, lingerQuietMs: 50 }), registrations };
  await s.runner.handlePendingPayload({ message: message('Say hello') });
  idle({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact' }] });
  idle({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
  assert.equal(s.registrations.length, 0);
  assert.equal(s.runner.isTurnActive(), false);
  // The next delivery runs at once, on the same agy.
  const next = message('Again');
  assert.equal(await s.runner.handlePendingPayload({ message: next }), true);
  assert.equal(s.responseOf(next).text, 'Hello from the fake agent.');
  assert.equal(s.calls.length, 1);
  // A frame of a turn agy runs by itself still opens one.
  idle({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on my own.' } });
  assert.equal(s.registrations.length, 1);
  await waitFor(() => s.responseOf({ id: 'cont-1' }), { label: 'continuation reply' });
  assert.equal(s.responseOf({ id: 'cont-1' }).text, 'Working on my own.');
});

test('a turn on a model that needs telemetry is refused with its code: first start and mid-session', async (t) => {
  const s = setup(t);
  const first = message('Hi', { model: 'claude-fable-5-1-high' });
  await s.runner.handlePendingPayload({ message: first });
  assert.equal(s.responseOf(first).terminalError.code, 'gemini-plan.model_needs_telemetry');
  assert.match(s.responseOf(first).text, /needs agy's telemetry on/);
  assert.equal(s.calls.length, 0, 'agy never started for it');
  // An open session: the switch is refused, and the turn is not run on the old model.
  const ok = message('Hello', { model: 'gemini-helium-high' });
  await s.runner.handlePendingPayload({ message: ok });
  assert.equal(s.responseOf(ok).text, 'Hello from the fake agent.');
  const later = message('Now this', { model: 'claude-fable-5-1-high' });
  await s.runner.handlePendingPayload({ message: later });
  assert.equal(s.responseOf(later).terminalError.code, 'gemini-plan.model_needs_telemetry');
  assert.equal(readFakeLog(s.log).filter((frame) => frame.method === 'session/prompt').length, 1);
});

test('the agy_hash refusal reaches the transcript with its release links and install command', async (t) => {
  const wrong = [{ ...fakeAgyInstall().allowList[0], binarySha256: '0'.repeat(64) }];
  const s = setup(t, { launchOptions: fakeLaunchOptions({}, { allowList: wrong }) });
  const msg = message('Hi');
  await s.runner.handlePendingPayload({ message: msg });
  const { terminalError } = s.responseOf(msg);
  assert.equal(terminalError.code, 'gemini-plan.agy_hash');
  assert.match(terminalError.message, /https:\/\/github\.com\/google-antigravity\/antigravity-cli\/releases\/tag\/1\.6\.4/);
  assert.match(terminalError.message, /https:\/\/antigravity\.google\/cli\/install\.(?:sh|ps1)/);
  assert.doesNotMatch(terminalError.message, /\[link removed\]/);
});
