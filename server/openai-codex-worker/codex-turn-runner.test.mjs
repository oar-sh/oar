import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CODEX_MODE_INSTRUCTIONS, CODEX_PLAN_RESUME_FAILED_NOTE, CODEX_RESUME_FAILED_NOTE, codexEngineNotes, CODEX_SUMMARY_REFUSED_GUIDANCE, CODEX_SUMMARY_REFUSED_NOTE, OPENAI_CODEX_ROUTES, buildCodexInput, codexEffortOf, codexKeyFingerprint, codexReasoningSummaryOf, createCodexSummaryGate, createCodexTurnRunner, isReasoningSummaryRefusal, withoutReasoningSummary } from './codex-turn-runner.mjs';
import { createCodexUsageLedger, createSpendCapCheck } from './codex-usage.mjs';
import { CODEX_TURN_CODES } from './codex-errors.mjs';
import { recordingApi, waitFor } from '../gemini-plan-worker/gemini-plan-test-harness.mjs';
import { createFakeCodexAppServer } from '../../tests/fixtures/fake-codex-app-server.mjs';
import { STEER_FOLDED_TEXT } from '../../shared/steer-settle-markers.mjs';
import { buildCodexThreadConfig } from './codex-session-worker.mjs';
import { PLAN_GIT_FORMS_INSTRUCTION } from './codex-plan-commands.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CWD = process.cwd();

function setup({ handlers, tools = null, toolsPolicy = '', ledger = null, timers = null, threadConfigFor, api: apiOverride = null, getThinking, summaryGate, provider } = {}) {
  const api = apiOverride || recordingApi();
  const fake = createFakeCodexAppServer({ handlers });
  let sessionTools = tools;
  const runner = createCodexTurnRunner({
    api,
    sdkSessionId: 'conv-1',
    cwd: CWD,
    defaultModel: 'gpt-6.2-sol',
    startAppServer: fake.start,
    threadConfigFor: threadConfigFor || ((selection) => ({ 'model_providers.oar.experimental_bearer_token': 'tok', selection: JSON.stringify(selection) })),
    getSessionTools: () => sessionTools,
    toolsPolicy,
    usageLedger: ledger,
    checkWorkingDirectoryImpl: () => null,
    settleRetryDelaysMs: [],
    platform: 'linux',
    getSandboxState: () => ({ available: true }),
    ...(getThinking ? { getThinking } : {}),
    ...(summaryGate ? { summaryGate } : {}),
    ...(provider ? { provider } : {}),
    ...(timers || {}),
  });
  return { api, fake, runner, setTools: (next) => { sessionTools = next; } };
}

const message = (id, extra = {}) => ({ id, conversationId: 'conv-1', text: `prompt ${id}`, relayMode: 'agent', ...extra });
const requests = (fake, method) => fake.calls.filter((call) => call.method === method && !call.notification).map((call) => call.params);
const responses = (api) => api.posts('/api/response');

async function turnStarted(fake, count = 1) {
  await waitFor(() => requests(fake, 'turn/start').length >= count, { label: 'turn/start' });
  await new Promise((resolve) => setImmediate(resolve));
}

test('a turn: thread/start with OAR as the approvals reviewer and the thread config, the native session id, turn/start per §3.1, the reply', async () => {
  const ledger = createCodexUsageLedger({ now: () => new Date('2026-12-26T00:00:00Z') });
  const { api, fake, runner } = setup({ ledger });
  const done = runner.handlePendingPayload({ message: message('m1', { reasoningEffort: 'high' }) });
  await turnStarted(fake);
  assert.deepEqual(requests(fake, 'thread/start'), [{
    cwd: CWD, model: 'gpt-6.2-sol', approvalPolicy: 'on-request', sandbox: 'danger-full-access', approvalsReviewer: 'user',
    developerInstructions: PLAN_GIT_FORMS_INSTRUCTION,
    config: { 'model_providers.oar.experimental_bearer_token': 'tok', selection: 'null' },
  }]);
  const start = requests(fake, 'turn/start')[0];
  assert.deepEqual(start.input, [{ type: 'text', text: 'prompt m1' }]);
  assert.equal(start.threadId, 'thr_fake_1');
  assert.equal(start.effort, 'high');
  assert.equal(start.approvalPolicy, 'on-request');
  assert.deepEqual(start.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(start.approvalsReviewer, 'user');
  assert.deepEqual(start.collaborationMode, { mode: 'default', settings: { model: 'gpt-6.2-sol', developer_instructions: null, reasoning_effort: 'high' } });
  assert.equal(runner.canSteer(), true);
  ledger.record({ model: 'gpt-6.2-sol', usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10 } });
  fake.completeTurn({ text: 'All done.', usage: { last: { inputTokens: 100, outputTokens: 10 }, total: {}, modelContextWindow: 272000 } });
  assert.equal(await done, true);
  await waitFor(() => api.posts(OPENAI_CODEX_ROUTES.turnTokens).length === 1, { label: 'tokens' });
  assert.deepEqual(api.posts(OPENAI_CODEX_ROUTES.nativeSession), [{ conversationId: 'conv-1', nativeSessionId: 'thr_fake_1' }]);
  const [reply] = responses(api);
  assert.equal(reply.text, 'All done.');
  assert.equal(reply.terminalError, undefined);
  const [tokens] = api.posts(OPENAI_CODEX_ROUTES.turnTokens);
  assert.equal(tokens.provider, 'openai-codex');
  assert.equal(tokens.models[0].inputTokens, 80);
  assert.equal(tokens.models[0].costSource, 'oar-bridge-table');
  await waitFor(() => api.posts(OPENAI_CODEX_ROUTES.contextUsage).length === 1, { label: 'context' });
  assert.equal(api.posts(OPENAI_CODEX_ROUTES.contextUsage)[0].contextUsage.maxTokens, 272000);
  assert.equal(runner.isTurnActive(), false);
  // The next turn reuses the thread: no second thread/start, no second app-server.
  const second = runner.handlePendingPayload({ message: message('m2', { relayMode: 'ask' }) });
  await turnStarted(fake, 2);
  assert.equal(requests(fake, 'thread/start').length, 1);
  assert.equal(fake.starts.length, 1);
  assert.equal(requests(fake, 'turn/start')[1].collaborationMode.settings.developer_instructions, CODEX_MODE_INSTRUCTIONS.ask);
  fake.completeTurn({ text: 'ok' });
  await second;
});

test('a failed token booking is sent again as it was; each turn books the calls since the last one', async () => {
  const ledger = createCodexUsageLedger({ now: () => new Date('2026-12-26T00:00:00Z') });
  const base = recordingApi();
  let failures = 1;
  const api = async (method, route, body) => {
    if (route === OPENAI_CODEX_ROUTES.turnTokens && failures > 0) {
      failures -= 1;
      base.calls.push({ method, route: 'failed', body });
      throw new Error('relay restarting');
    }
    return base(method, route, body);
  };
  api.posts = base.posts;
  const { fake, runner } = setup({ ledger, api, timers: { settleRetryDelaysMs: [1] } });
  const first = runner.handlePendingPayload({ message: message('t1', { attemptId: 'a1' }) });
  await turnStarted(fake);
  for (const input of [90, 95, 100]) ledger.record({ model: 'gpt-6.2-sol', usage: { inputTokens: input, cachedInputTokens: 80, outputTokens: 5 } });
  assert.ok(ledger.unbookedUsd() > 0);
  fake.completeTurn({ text: 'one' });
  await first;
  await waitFor(() => api.posts(OPENAI_CODEX_ROUTES.turnTokens).length === 1, { label: 'retried tokens' });
  const failed = base.calls.find((call) => call.route === 'failed').body;
  const [booked] = api.posts(OPENAI_CODEX_ROUTES.turnTokens);
  assert.deepEqual(booked, failed, 'the retry is the same report, so the relay books it once');
  assert.deepEqual([booked.turnId, booked.runId, booked.models[0].inputTokens, booked.models[0].cacheReadTokens, booked.models[0].outputTokens], ['t1', 'a1', 45, 240, 15]);
  const second = runner.handlePendingPayload({ message: message('t2', { attemptId: 'a2' }) });
  await turnStarted(fake, 2);
  ledger.record({ model: 'gpt-6.2-sol', usage: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 7 } });
  fake.completeTurn({ text: 'two' });
  await second;
  await waitFor(() => api.posts(OPENAI_CODEX_ROUTES.turnTokens).length === 2, { label: 'second tokens' });
  const next = api.posts(OPENAI_CODEX_ROUTES.turnTokens)[1];
  assert.deepEqual([next.turnId, next.models[0].inputTokens, next.models[0].outputTokens], ['t2', 200, 7]);
  // Booked at the relay, the turns no longer count in the worker as well.
  await waitFor(() => ledger.unbookedUsd() === 0, { label: 'booked turns released' });
  assert.equal(ledger.unbookedUsd(), 0);
});

test('a booking whose every post fails still counts toward the cap: the next call is refused there, until the month turns', async () => {
  const ledger = createCodexUsageLedger({ estimate: () => 0.5 });
  const base = recordingApi();
  let tries = 0;
  const api = async (method, route, body) => {
    if (route === OPENAI_CODEX_ROUTES.turnTokens) {
      tries += 1;
      throw new Error('404 conversation not found');
    }
    return base(method, route, body);
  };
  api.posts = base.posts;
  const { fake, runner } = setup({ ledger, api, timers: { settleRetryDelaysMs: [1, 1] } });
  const done = runner.handlePendingPayload({ message: message('c1') });
  await turnStarted(fake);
  ledger.record({ model: 'gpt-6.2-sol', usage: { inputTokens: 100, outputTokens: 10 } });
  fake.completeTurn({ text: 'spent' });
  await done;
  await waitFor(() => tries === 3, { label: 'every booking post failed' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(api.posts(OPENAI_CODEX_ROUTES.turnTokens).length, 0);
  assert.equal(ledger.size(), 0, 'the take emptied the per-model ledger');
  let month = '2026-12';
  const relayApi = async () => ({ kind: 'openai-api', capUsd: 10, spentUsd: 9.75, month, reached: false });
  const check = createSpendCapCheck({ workerKind: 'openai-codex', api: relayApi, unbookedUsd: (at) => ledger.unbookedUsd(at) });
  assert.equal((await check()).allowed, false, 'booked 9.75 + the unbooked 0.50 is over the cap');
  month = '2027-01';
  assert.deepEqual(await check(), { allowed: true }, 'the old month\'s unbooked cost no longer counts');
});

test('a worker stopped mid-turn books the calls the turn already made, once, before dispose returns; the rows are left to the relay', async () => {
  const ledger = createCodexUsageLedger({ now: () => new Date('2026-12-26T00:00:00Z') });
  const base = recordingApi();
  // The booking post is held open: dispose must not resolve before it lands.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let tokenCalls = 0;
  const api = async (method, route, body) => {
    if (route === OPENAI_CODEX_ROUTES.turnTokens) {
      tokenCalls += 1;
      await held;
    }
    return base(method, route, body);
  };
  api.posts = base.posts;
  const { fake, runner } = setup({ ledger, api });
  const done = runner.handlePendingPayload({ message: message('d1', { attemptId: 'a1' }) });
  await turnStarted(fake);
  ledger.record({ model: 'gpt-6.2-sol', usage: { inputTokens: 120, cachedInputTokens: 20, outputTokens: 9 } });
  let disposed = false;
  const disposal = runner.dispose().then(() => { disposed = true; });
  await waitFor(() => tokenCalls === 1, { label: 'booking post sent' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(disposed, false, 'dispose waits for the booking post');
  release();
  await disposal;
  const posted = api.posts(OPENAI_CODEX_ROUTES.turnTokens);
  assert.equal(posted.length, 1, 'booked by the time dispose returns');
  assert.equal(tokenCalls, 1);
  assert.deepEqual([posted[0].turnId, posted[0].runId, posted[0].models[0].inputTokens, posted[0].models[0].outputTokens], ['d1', 'a1', 100, 9]);
  await done;
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(api.posts(OPENAI_CODEX_ROUTES.turnTokens).length, 1, 'settle does not book the turn again');
  assert.equal(responses(api).length, 0);
  assert.equal(ledger.unbookedUsd(), 0);
});

test('plan mode: read-only, on-request, Codex\'s plan collaboration mode, and OAR declines an edit and a write command (6b condition 4)', async () => {
  const { fake, runner } = setup();
  const done = runner.handlePendingPayload({ message: message('p1', { relayMode: 'plan' }) });
  await turnStarted(fake);
  const start = requests(fake, 'turn/start')[0];
  assert.equal(start.approvalPolicy, 'on-request');
  assert.deepEqual(start.sandboxPolicy, { type: 'readOnly', networkAccess: false });
  assert.deepEqual(start.collaborationMode, { mode: 'plan', settings: { model: 'gpt-6.2-sol', developer_instructions: null, reasoning_effort: null } });
  assert.equal(requests(fake, 'thread/start')[0].sandbox, 'read-only');
  assert.deepEqual(await fake.ask('item/fileChange/requestApproval', { threadId: 'thr_fake_1', turnId: 'turn_1', itemId: 'f' }), { decision: 'decline' });
  assert.deepEqual(await fake.ask('item/commandExecution/requestApproval', { command: "/bin/bash -lc 'rm -rf src'", commandActions: [{ type: 'unknown', command: 'rm -rf src' }] }), { decision: 'decline' });
  assert.deepEqual(await fake.ask('item/commandExecution/requestApproval', { command: '/bin/bash -lc ls', commandActions: [{ type: 'listFiles', command: 'ls' }] }), { decision: 'accept' });
  fake.completeTurn({ text: '1. Read the code\n2. Change it' });
  await done;
  // The next agent turn gets agent settings; the server's answers follow the turn's mode.
  const next = runner.handlePendingPayload({ message: message('a1') });
  await turnStarted(fake, 2);
  assert.deepEqual(await fake.ask('item/fileChange/requestApproval', {}), { decision: 'accept' });
  fake.completeTurn();
  await next;
});

test('steer: turn/steer with expectedTurnId folds the delivery in; a refused steer is handed back to run as the next turn', async () => {
  let refuse = false;
  const { api, fake, runner } = setup({
    handlers: {
      'turn/steer': (params) => {
        if (refuse) throw Object.assign(new Error('ActiveTurnNotSteerable'), { code: -32600 });
        return { turnId: params.expectedTurnId };
      },
    },
  });
  const first = runner.handlePendingPayload({ message: message('m1') });
  await turnStarted(fake);
  const steered = runner.handlePendingPayload({ message: message('s1') });
  await waitFor(() => requests(fake, 'turn/steer').length === 1, { label: 'steer' });
  const steer = requests(fake, 'turn/steer')[0];
  assert.equal(steer.expectedTurnId, 'turn_1');
  assert.equal(steer.threadId, 'thr_fake_1');
  assert.match(steer.input[0].text, /prompt s1/);
  refuse = true;
  const refused = await runner.handlePendingPayload({ message: message('s2') });
  assert.equal(refused, false);
  assert.deepEqual(api.posts('/api/requeue').map((body) => [body.messageId, body.class]), [['s2', 'steering-held']]);
  // Another relay mode is never steered in.
  refuse = false;
  assert.equal(await runner.handlePendingPayload({ message: message('p9', { relayMode: 'plan' }) }), false);
  assert.equal(requests(fake, 'turn/steer').length, 2, 'the plan delivery was not sent as a steer');
  fake.completeTurn({ text: 'answer to both' });
  await first;
  assert.equal(await steered, true);
  const all = responses(api);
  assert.equal(all.find((body) => body.messageId === 'm1').consumedSteerIds[0].id, 's1');
  assert.equal(all.find((body) => body.messageId === 's1').text, STEER_FOLDED_TEXT);
  assert.deepEqual(api.posts('/api/queue-consumed').map((body) => body.entries[0].id), ['s1']);
});

test('stop: turn/interrupt; no turn/completed within the grace kills Codex, and the next delivery resumes the thread', async () => {
  const timers = [];
  const poller = { aborts: [], start({ onAbortTurn }) { poller.aborts.push(onAbortTurn); return {}; }, stop() {} };
  const { api, fake, runner } = setup({
    handlers: { 'turn/interrupt': () => ({}) },
    timers: {
      controlPoller: poller,
      cancelKillMs: 15_000,
      setTimeoutImpl: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
      clearTimeoutImpl: () => {},
    },
  });
  const done = runner.handlePendingPayload({ message: message('m1') });
  await turnStarted(fake);
  fake.notify('item/agentMessage/delta', { threadId: 'thr_fake_1', turnId: 'turn_1', itemId: 'x', delta: 'partial' });
  await poller.aborts.at(-1)();
  assert.equal(runner.canSteer(), false, 'no steering into a turn that is stopping');
  assert.deepEqual(requests(fake, 'turn/interrupt'), [{ threadId: 'thr_fake_1', turnId: 'turn_1' }]);
  const kill = timers.find((timer) => timer.ms === 15_000);
  assert.ok(kill, 'the kill timer is set at 15 s');
  kill.fn();
  await done;
  assert.equal(fake.starts[0].killed, 1, 'Codex was killed');
  const streams = api.posts('/api/stream');
  assert.deepEqual([streams.at(-1).text, streams.at(-1).done], ['partial', true], 'the stop settles with what streamed');
  assert.equal(responses(api).length, 0, 'a stop answers no reply of its own');
  const next = runner.handlePendingPayload({ message: message('m2') });
  await turnStarted(fake, 2);
  assert.equal(fake.starts.length, 2);
  assert.deepEqual(requests(fake, 'thread/resume').map((params) => params.threadId), ['thr_fake_1']);
  fake.completeTurn({ text: 'back' });
  await next;
});

test('a stop that Codex answers: turn/completed interrupted settles the turn as stopped, no kill', async () => {
  const poller = { aborts: [], start({ onAbortTurn }) { poller.aborts.push(onAbortTurn); return {}; }, stop() {} };
  const { api, fake, runner } = setup({ timers: { controlPoller: poller } });
  const done = runner.handlePendingPayload({ message: message('m1') });
  await turnStarted(fake);
  await poller.aborts.at(-1)();
  await done;
  assert.equal(fake.starts[0].killed, 0);
  assert.equal(responses(api).length, 0);
  assert.equal(api.posts('/api/stream').at(-1).done, true);
});

test('Codex exiting mid-turn ends the turn with "The OpenAI API Codex engine stopped"; a failed resume starts a new thread with a note', async () => {
  let failResume = true;
  const { api, fake, runner } = setup({
    handlers: { 'thread/resume': (params) => { if (failResume) throw new Error('no rollout'); return { thread: { id: params.threadId } }; } },
  });
  const first = runner.handlePendingPayload({ message: message('m1') });
  await turnStarted(fake);
  fake.exit({ code: 101, signal: null });
  await first;
  const [failed] = responses(api);
  assert.equal(failed.terminalError.code, CODEX_TURN_CODES.stopped);
  assert.match(failed.text, /The OpenAI API Codex engine stopped \(exit 101\)/);
  const second = runner.handlePendingPayload({ message: message('m2') });
  await turnStarted(fake, 2);
  assert.deepEqual(requests(fake, 'thread/resume').map((params) => params.threadId), ['thr_fake_1']);
  assert.equal(requests(fake, 'thread/start').length, 2);
  assert.ok(api.posts('/api/activity').some((body) => body.text === CODEX_RESUME_FAILED_NOTE));
  fake.completeTurn({ turnId: fake.lastTurnId, thread: runner.threadId });
  await second;
  assert.equal(runner.threadId, 'thr_fake_1_2');
  assert.deepEqual(api.posts(OPENAI_CODEX_ROUTES.nativeSession).map((body) => body.nativeSessionId), ['thr_fake_1', 'thr_fake_1_2']);
});

// Naming: "Codex" alone is the ChatGPT plan's (codex-plan); an OpenAI API
// chat (openai-codex) names the OpenAI API's Codex engine.
test('the engine notes name Codex in a codex-plan chat and the OpenAI API Codex engine in an OpenAI API chat', async () => {
  assert.deepEqual(codexEngineNotes('codex-plan'), { resumeFailed: CODEX_PLAN_RESUME_FAILED_NOTE, stopped: 'Codex stopped', retrying: 'Codex is retrying' });
  assert.deepEqual(codexEngineNotes('openai-codex'), { resumeFailed: CODEX_RESUME_FAILED_NOTE, stopped: 'The OpenAI API Codex engine stopped', retrying: 'The OpenAI API Codex engine is retrying' });
  assert.equal(CODEX_PLAN_RESUME_FAILED_NOTE, 'System note: Codex could not resume its thread; the agent starts without its earlier context.');
  assert.equal(CODEX_RESUME_FAILED_NOTE, 'System note: the OpenAI API Codex engine could not resume its thread; the agent starts without its earlier context.');
  for (const [provider, stopped, retrying, resumeNote] of [
    ['codex-plan', /System note: Codex stopped \(exit 101\)/, /^Codex is retrying: Reconnecting/, CODEX_PLAN_RESUME_FAILED_NOTE],
    ['openai-codex', /The OpenAI API Codex engine stopped \(exit 101\)/, /^The OpenAI API Codex engine is retrying: Reconnecting/, CODEX_RESUME_FAILED_NOTE],
  ]) {
    let failResume = true;
    const { api, fake, runner } = setup({
      provider,
      handlers: { 'thread/resume': (params) => { if (failResume) throw new Error('no rollout'); return { thread: { id: params.threadId } }; } },
    });
    const first = runner.handlePendingPayload({ message: message('m1') });
    await turnStarted(fake);
    fake.notify('error', { threadId: 'thr_fake_1', turnId: 'turn_1', willRetry: true, error: { message: 'Reconnecting... 1/2', codexErrorInfo: null } });
    await waitFor(() => api.posts('/api/activity').some((body) => /retrying/.test(body.text)), { label: `${provider} retrying` });
    fake.exit({ code: 101, signal: null });
    await first;
    const activity = api.posts('/api/activity').map((body) => body.text);
    assert.ok(activity.some((text) => retrying.test(text)), `${provider}: ${activity.join(' | ')}`);
    const [failed] = responses(api);
    assert.match(failed.text, stopped, provider);
    const second = runner.handlePendingPayload({ message: message('m2') });
    await turnStarted(fake, 2);
    assert.ok(api.posts('/api/activity').some((body) => body.text === resumeNote), provider);
    fake.completeTurn({ turnId: fake.lastTurnId, thread: runner.threadId });
    await second;
    if (provider === 'codex-plan') {
      const texts = [...api.posts('/api/activity').map((body) => body.text), failed.text].join('\n');
      assert.doesNotMatch(texts, /Codex engine|OpenAI API/, 'a codex-plan chat never says "Codex engine" or "OpenAI API"');
    }
  }
});

test('a failed turn carries the stable code; /compact runs thread/compact/start; a changed tool selection restarts Codex and resumes', async () => {
  const { api, fake, runner, setTools } = setup();
  const failing = runner.handlePendingPayload({ message: message('m1') });
  await turnStarted(fake);
  fake.notify('error', { threadId: 'thr_fake_1', turnId: 'turn_1', willRetry: true, error: { message: 'Reconnecting... 1/2', codexErrorInfo: null } });
  fake.notify('error', { threadId: 'thr_fake_1', turnId: 'turn_1', willRetry: false, error: { message: 'Quota exceeded', codexErrorInfo: 'usageLimitExceeded' } });
  fake.completeTurn({ text: '', status: 'failed', error: { message: 'Quota exceeded', codexErrorInfo: 'usageLimitExceeded' } });
  await failing;
  assert.equal(responses(api)[0].terminalError.stableCode, 'openai-quota');
  assert.ok(api.posts('/api/activity').some((body) => /retrying/.test(body.text)));
  const compact = runner.handlePendingPayload({ message: message('c1', { text: '/compact' }) });
  await waitFor(() => requests(fake, 'thread/compact/start').length === 1, { label: 'compact' });
  assert.equal(runner.canSteer(), false, 'no steering into a compaction');
  await compact;
  assert.equal(requests(fake, 'turn/start').length, 1);
  assert.ok(api.posts('/api/activity').some((body) => body.text === 'Context compacted'));
  setTools({ relay_tool: false });
  const after = runner.handlePendingPayload({ message: message('m3') });
  await turnStarted(fake, 2);
  assert.equal(fake.starts.length, 2, 'a new app-server for the new selection');
  assert.equal(fake.starts[0].closed, 1);
  assert.deepEqual(requests(fake, 'thread/resume')[0].config, { 'model_providers.oar.experimental_bearer_token': 'tok', selection: '{"relay_tool":false}' });
  fake.completeTurn();
  await after;
});

test('key mode: sub-agents switched off and back on mid-chat restart Codex each time (agents.enabled is in the thread config)', async () => {
  const threadConfigFor = (selection) => buildCodexThreadConfig({ tapToken: ['tap', 'token', 'for', 'tests', 'only', '0123456789'].join('-'), tools: selection });
  const { fake, runner, setTools } = setup({ threadConfigFor });
  const turn = async (id, count) => {
    const done = runner.handlePendingPayload({ message: message(id) });
    await turnStarted(fake, count);
    fake.completeTurn();
    await done;
  };
  await turn('m1', 1);
  assert.equal(requests(fake, 'thread/start')[0].config['agents.enabled'], true, 'on by default');
  setTools({ 'builtin.subagents': false });
  await turn('m2', 2);
  assert.equal(fake.starts.length, 2, 'switching off starts a new app-server');
  assert.equal(fake.starts[0].closed, 1);
  assert.equal(requests(fake, 'thread/resume')[0].config['agents.enabled'], false);
  setTools({ 'builtin.subagents': true });
  await turn('m3', 3);
  assert.equal(fake.starts.length, 3, 'switching back on starts a new app-server');
  assert.equal(requests(fake, 'thread/resume')[1].config['agents.enabled'], true);
});

test('images go as localImage items; efforts Codex does not name are left out', () => {
  assert.deepEqual(buildCodexInput('look', { attachments: [{ path: '/w/a.png' }, { path: '/w/notes.txt' }, { path: '/w/photo', mimeType: 'image/jpeg' }, { name: 'nopath.png' }] }), [
    { type: 'text', text: 'look' }, { type: 'localImage', path: '/w/a.png' }, { type: 'localImage', path: '/w/photo' },
  ]);
  assert.equal(codexEffortOf('HIGH'), 'high');
  assert.equal(codexEffortOf('ultra'), null);
  assert.equal(codexEffortOf(''), null);
});

test('the mode texts are Claude\'s own', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'claude-worker', 'claude-sdk-adapter.mjs'), 'utf8');
  for (const [mode, text] of Object.entries(CODEX_MODE_INSTRUCTIONS)) {
    assert.ok(source.includes(`${mode}: '${text.replaceAll("'", "\\'")}'`) || source.includes(text), mode);
  }
});

test('lingering hooks: every notification is observed first, steerNote steers the running turn, startContinuation registers a row and runs it as a turn', async () => {
  const recorded = recordingApi();
  const activeAtReply = [];
  const api = async (method, route, body) => {
    await recorded(method, route, body);
    if (route === '/api/response') activeAtReply.push(runner.activeTurnId());
    return route === '/api/continuation-turn' ? { messageId: 'cont-1', attemptId: 'att-1', conversationId: 'conv-1' } : { ok: true };
  };
  api.posts = recorded.posts;
  const observed = [];
  const settled = [];
  let runner = null;
  let fake = null;
  ({ fake, runner } = setup({
    api,
    timers: {
      observeNotification: (method) => observed.push(method),
      onTurnSettled: ({ message: settledMessage }) => settled.push(settledMessage.id),
      getBackgroundTaskCount: () => 2,
      continuationRetryDelayMs: 1,
    },
  }));
  assert.equal(await runner.steerNote('nothing runs'), false);
  const first = runner.handlePendingPayload({ message: message('m1', { relayMode: 'ask' }) });
  await turnStarted(fake);
  assert.equal(runner.activeTurnId(), 'turn_1');
  assert.equal(runner.mainThreadId(), 'thr_fake_1');
  assert.equal(runner.backgroundTaskCount(), 2);
  assert.equal(await runner.steerNote('<task-notification>a</task-notification>'), true);
  assert.deepEqual(requests(fake, 'turn/steer').at(-1), { threadId: 'thr_fake_1', input: [{ type: 'text', text: '<task-notification>a</task-notification>' }], expectedTurnId: 'turn_1' });
  fake.completeTurn();
  await first;
  assert.equal(runner.activeTurnId(), '');
  assert.deepEqual(activeAtReply, [''], 'a turn Codex completed is not active while it settles');
  assert.ok(observed.includes('turn/completed'));
  assert.deepEqual(settled, ['m1']);

  const continued = runner.startContinuation('<task-notification>b</task-notification>');
  await turnStarted(fake, 2);
  const [registration] = api.posts('/api/continuation-turn');
  assert.deepEqual({ ...registration, operationId: typeof registration.operationId }, {
    conversationId: 'conv-1', sdkSessionId: 'conv-1', relayMode: 'ask', trigger: 'background_task', operationId: 'string',
  });
  assert.deepEqual(requests(fake, 'turn/start')[1].input, [{ type: 'text', text: '<task-notification>b</task-notification>' }]);
  fake.completeTurn({ text: 'seen' });
  assert.equal(await continued, true);
  assert.deepEqual(responses(api).map((body) => [body.messageId, body.text]).at(-1), ['cont-1', 'seen']);
  assert.deepEqual(settled, ['m1', 'cont-1']);
});

test('a continuation the relay gives no row runs no turn', async () => {
  const { api, fake, runner } = setup({ timers: { continuationRetryDelayMs: 1 } });
  // The registration's retry pauses are unref'd timers: with nothing else
  // holding the event loop, plain node --test would drop this test (and
  // cancel the ones after it) with the promise still pending.
  const hold = setInterval(() => {}, 1_000);
  let started;
  try {
    started = await runner.startContinuation('<task-notification>c</task-notification>');
  } finally {
    clearInterval(hold);
  }
  assert.equal(started, false);
  assert.ok(api.posts('/api/continuation-turn').length >= 1);
  assert.equal(requests(fake, 'turn/start').length, 0);
  assert.equal(fake.starts.length, 0);
});

test('late frames of a settled turn, even before the next turn\'s id is known, stay out of the next turn; its requests are declined', async () => {
  let seq = 0;
  const idle = [];
  let lateAnswer = null;
  const handlers = {
    'turn/start': (params, fake) => {
      seq += 1;
      if (seq === 2) {
        fake.notify('item/started', { threadId: params.threadId, turnId: 'turn_1', item: { type: 'agentMessage', id: 'late', text: '' } });
        fake.notify('item/completed', { threadId: params.threadId, turnId: 'turn_1', item: { type: 'agentMessage', id: 'late', text: 'LATE FROM TURN 1' } });
        lateAnswer = fake.ask('item/commandExecution/requestApproval', { threadId: params.threadId, turnId: 'turn_1', command: 'touch x', commandActions: [{ type: 'unknown', command: 'touch x' }] });
        // The new turn's own frame, before its id is known: held, then its own.
        fake.notify('item/completed', { threadId: params.threadId, turnId: 'turn_2', item: { type: 'agentMessage', id: 'early', text: 'EARLY OF TURN 2' } });
      }
      return { turn: { id: `turn_${seq}`, status: 'inProgress', items: [] } };
    },
  };
  const { api, fake, runner } = setup({ handlers, timers: { onIdleNotification: (method, params) => idle.push([method, params?.turnId]) } });
  const first = runner.handlePendingPayload({ message: message('m1') });
  await turnStarted(fake);
  fake.completeTurn({ text: 'one', turnId: 'turn_1' });
  await first;
  const second = runner.handlePendingPayload({ message: message('m2') });
  await turnStarted(fake, 2);
  // A frame of the new turn sent before turn/start answered is its own.
  fake.completeTurn({ text: 'two', turnId: 'turn_2' });
  await second;
  assert.deepEqual(responses(api).map((body) => [body.messageId, body.text]), [['m1', 'one'], ['m2', 'EARLY OF TURN 2\n\ntwo']]);
  assert.ok(idle.some(([method, turnId]) => method === 'item/completed' && turnId === 'turn_1'), 'the late frame went to the idle handler');
  assert.deepEqual(await lateAnswer, { decision: 'decline' });
});

test('a delivery in another relay mode is never steered into the running turn: it is handed back to run as its own turn', async () => {
  const { api, fake, runner } = setup();
  const planTurn = runner.handlePendingPayload({ message: message('p1', { relayMode: 'plan' }) });
  await turnStarted(fake);
  const handed = runner.handlePendingPayload({ message: message('a1', { relayMode: 'agent' }) });
  const timeout = new Promise((resolve) => { const timer = setTimeout(() => resolve('still waiting'), 2_000); timer.unref?.(); });
  assert.equal(await Promise.race([handed, timeout]), false);
  assert.equal(requests(fake, 'turn/steer').length, 0, 'never steered');
  assert.deepEqual(api.posts('/api/requeue').map((body) => body.messageId), ['a1']);
  fake.completeTurn();
  await planTurn;
});

test('plan mode without Codex\'s sandbox (self-test failed, not yet passed, win32): approval policy untrusted, one note in the chat, and every command is declined, reads too', async () => {
  for (const [label, timers] of [
    ['self-test failed', { getSandboxState: () => ({ available: false, reason: 'bwrap failed' }) }],
    ['self-test not yet passed', { getSandboxState: () => null }],
    ['win32', { platform: 'win32' }],
  ]) {
    const { api, fake, runner } = setup({ timers });
    const first = runner.handlePendingPayload({ message: message('p1', { relayMode: 'plan' }) });
    await turnStarted(fake);
    assert.equal(requests(fake, 'turn/start')[0].approvalPolicy, 'untrusted', label);
    assert.equal(requests(fake, 'thread/start')[0].approvalPolicy, 'untrusted', label);
    for (const [command, actions] of [['/bin/bash -lc ls', [{ type: 'listFiles', command: 'ls' }]], ['/bin/bash -lc \'touch made.txt\'', [{ type: 'unknown', command: 'touch made.txt' }]]]) {
      assert.deepEqual(await fake.ask('item/commandExecution/requestApproval', { command, commandActions: actions }), { decision: 'decline' }, `${label} ${command}`);
    }
    fake.completeTurn();
    await first;
    const second = runner.handlePendingPayload({ message: message('p2', { relayMode: 'plan' }) });
    await turnStarted(fake, 2);
    fake.completeTurn();
    await second;
    const notes = api.posts('/api/activity').filter((body) => /^Plan mode: .*every command is declined\.$/.test(body.text));
    assert.equal(notes.length, 1, label);
    assert.equal(notes[0].messageId, 'p1');
  }
});

// The thread id shares runtime_sessions.grok_native_session_id: a chat that
// switched from Grok hands Codex Grok's session id (CODEX-C4 ruling).
test('a Grok session id from a Grok → Codex switch: resume fails, a fresh thread with the note, no crash', async () => {
  const { api, fake, runner } = setup({
    handlers: { 'thread/resume': (params) => { throw new Error(`no rollout for ${params.threadId}`); } },
  });
  const done = runner.handlePendingPayload({ message: message('m1', { openaiCodexNativeSessionId: 'grok-session-1' }) });
  await turnStarted(fake);
  assert.deepEqual(requests(fake, 'thread/resume').map((params) => params.threadId), ['grok-session-1']);
  assert.equal(requests(fake, 'thread/start').length, 1);
  assert.ok(api.posts('/api/activity').some((body) => body.text === CODEX_RESUME_FAILED_NOTE));
  fake.completeTurn({ text: 'fresh' });
  await done;
  assert.equal(runner.threadId, 'thr_fake_1');
  // The new thread replaces Grok's id in the shared column.
  assert.deepEqual(api.posts(OPENAI_CODEX_ROUTES.nativeSession).map((body) => body.nativeSessionId), ['thr_fake_1']);
  assert.equal(responses(api).at(-1).terminalError, undefined);
});

test('codexReasoningSummaryOf: auto unless the thoughts are hidden; thinking off alone does not hide them', () => {
  assert.equal(codexReasoningSummaryOf(null), 'auto');
  assert.equal(codexReasoningSummaryOf({ enabled: true, display: 'summarized' }), 'auto');
  assert.equal(codexReasoningSummaryOf({ enabled: false, display: 'summarized' }), 'auto');
  assert.equal(codexReasoningSummaryOf({ enabled: true, display: 'omitted' }), 'none');
  assert.equal(codexReasoningSummaryOf({ display: 'junk' }), 'auto');
});

test('turn/start carries the reasoning summary from the thinking state, read per turn', async () => {
  let thinking = null;
  const { fake, runner } = setup({ getThinking: () => thinking });
  const first = runner.handlePendingPayload({ message: message('s1') });
  await turnStarted(fake);
  assert.equal(requests(fake, 'turn/start')[0].summary, 'auto');
  fake.completeTurn({ text: 'ok' });
  await first;
  thinking = { enabled: true, display: 'omitted' };
  const second = runner.handlePendingPayload({ message: message('s2') });
  await turnStarted(fake, 2);
  assert.equal(requests(fake, 'turn/start')[1].summary, 'none');
  fake.completeTurn({ text: 'ok' });
  await second;
});

const REFUSAL = 'Your organization must be verified to generate reasoning summaries. Please go to: https://platform.openai.com/settings/organization/general and click on Verify Organization.';
const noteCount = (api) => api.posts('/api/activity').filter((post) => post.text === CODEX_SUMMARY_REFUSED_NOTE).length;

test('a reasoning summary becomes a thought; no note while nothing was refused, even for reasoning without a summary', async () => {
  const { api, fake, runner } = setup();
  const first = runner.handlePendingPayload({ message: message('n1') });
  await turnStarted(fake);
  fake.notify('item/completed', { threadId: 'thr_fake_1', turnId: 'turn_1', item: { type: 'reasoning', id: 'rs_n1', summary: [], content: [] } });
  fake.completeTurn({ text: 'ok' });
  await first;
  const second = runner.handlePendingPayload({ message: message('n2') });
  await turnStarted(fake, 2);
  fake.notify('item/reasoning/summaryTextDelta', { threadId: 'thr_fake_1', turnId: 'turn_2', itemId: 'rs_n2', summaryIndex: 0, delta: 'Counting the multiples of three and seven first.' });
  fake.notify('item/completed', { threadId: 'thr_fake_1', turnId: 'turn_2', item: { type: 'reasoning', id: 'rs_n2', summary: [], content: [] } });
  fake.completeTurn({ text: 'ok' });
  await second;
  const thoughts = api.posts('/api/thought');
  assert.equal(thoughts.at(-1).text, 'Counting the multiples of three and seven first.');
  assert.equal(thoughts.at(-1).done, true);
  assert.equal(noteCount(api), 0);
});

test('isReasoningSummaryRefusal: only the 400 "organization must be verified" for summaries', () => {
  assert.equal(isReasoningSummaryRefusal({ status: 400, message: REFUSAL }), true);
  assert.equal(isReasoningSummaryRefusal({ message: `unexpected status 400 Bad Request: ${REFUSAL}` }), true, 'Codex\'s turn error carries no status');
  assert.equal(isReasoningSummaryRefusal({ status: 400, message: 'Unsupported value: reasoning.effort' }), false);
  assert.equal(isReasoningSummaryRefusal({ status: 400, message: 'Your organization must be verified to stream this model.' }), false);
  assert.equal(isReasoningSummaryRefusal({ status: 500, message: REFUSAL }), false);
  assert.equal(isReasoningSummaryRefusal({ status: 401, message: REFUSAL }), false);
  assert.equal(isReasoningSummaryRefusal(null), false);
});

test('the refusal note says a new key is needed after verifying (the refusal is kept per key)', () => {
  assert.ok(CODEX_SUMMARY_REFUSED_NOTE.endsWith(' After verifying, create a new API key; the old key keeps the refusal.'), CODEX_SUMMARY_REFUSED_NOTE);
});

test('withoutReasoningSummary: drops reasoning.summary only, keeps the rest', () => {
  const body = Buffer.from(JSON.stringify({ model: 'gpt-6.2-sol', reasoning: { effort: 'high', summary: 'auto' }, input: [] }));
  assert.deepEqual(JSON.parse(withoutReasoningSummary(body).toString('utf8')), { model: 'gpt-6.2-sol', reasoning: { effort: 'high' }, input: [] });
  assert.equal(withoutReasoningSummary(Buffer.from('{"reasoning":{"effort":"high"}}')), null);
  assert.equal(withoutReasoningSummary(Buffer.from('not json "summary"')), null);
  assert.equal(withoutReasoningSummary(Buffer.from('{"summary":"text","reasoning":null}')), null);
});

test('the summary gate: a refusal is stored per key fingerprint, never the key; another key asks again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-summary-gate-'));
  try {
    const file = path.join(dir, 'openai-codex', 'summary-refused.json');
    const key = ['sk', 'proj', 'FAKEfakeFAKEfake0123456789'].join('-');
    const fingerprint = codexKeyFingerprint(key);
    assert.match(fingerprint, /^[0-9a-f]{32}$/);
    assert.notEqual(fingerprint, codexKeyFingerprint(`${key}x`));
    const gate = createCodexSummaryGate({ fingerprint, file });
    assert.equal(gate.summaryFor(null), 'auto');
    const hooks = gate.tapHooks();
    const body = Buffer.from(JSON.stringify({ reasoning: { summary: 'auto' } }));
    assert.equal(hooks.rewriteBody('/v1/responses', body), null, 'nothing rewritten before a refusal');
    assert.equal(hooks.retryOnce({ status: 400, message: 'Invalid input' }, body), null, 'another 400 is not retried');
    assert.deepEqual(JSON.parse(hooks.retryOnce({ status: 400, message: REFUSAL }, body).toString('utf8')), { reasoning: {} });
    assert.equal(gate.refused(), true);
    assert.equal(gate.summaryFor(null), 'none');
    assert.deepEqual(JSON.parse(hooks.rewriteBody('/v1/responses', body).toString('utf8')), { reasoning: {} });
    assert.equal(gate.takeNote(), true);
    assert.equal(gate.takeNote(), false, 'the note once');
    const stored = fs.readFileSync(file, 'utf8');
    assert.ok(!stored.includes(key), 'the key is never stored');
    assert.equal(JSON.parse(stored).keyFingerprint, fingerprint);
    const again = createCodexSummaryGate({ fingerprint, file });
    assert.equal(again.summaryFor(null), 'none', 'remembered across workers');
    assert.equal(again.takeNote(), false, 'no second note after a restart');
    assert.equal(createCodexSummaryGate({ fingerprint: codexKeyFingerprint(`${key}x`), file }).summaryFor(null), 'auto', 'a new key asks again');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the tap retried a refused summary mid-turn: the turn succeeds, the note once, later turns ask for none', async () => {
  const summaryGate = createCodexSummaryGate();
  const { api, fake, runner } = setup({ summaryGate });
  const first = runner.handlePendingPayload({ message: message('r1') });
  await turnStarted(fake);
  assert.equal(requests(fake, 'turn/start')[0].summary, 'auto');
  const resent = summaryGate.tapHooks().retryOnce({ status: 400, message: REFUSAL }, Buffer.from('{"reasoning":{"summary":"auto"}}'));
  assert.ok(resent);
  fake.completeTurn({ text: 'ok' });
  await first;
  assert.equal(responses(api)[0].terminalError, undefined);
  assert.equal(noteCount(api), 1);
  const second = runner.handlePendingPayload({ message: message('r2') });
  await turnStarted(fake, 2);
  assert.equal(requests(fake, 'turn/start')[1].summary, 'none');
  fake.completeTurn({ text: 'ok' });
  await second;
  assert.equal(noteCount(api), 1, 'not repeated');
});

test('no tap to retry: a turn failed by the refusal gets the note and "send again", the next turn asks for none; other failures change nothing', async () => {
  const { api, fake, runner } = setup();
  const other = runner.handlePendingPayload({ message: message('f0') });
  await turnStarted(fake);
  fake.completeTurn({ text: '', status: 'failed', error: { message: 'unexpected status 400 Bad Request: Invalid input', codexErrorInfo: null } });
  await other;
  assert.equal(noteCount(api), 0);
  const failing = runner.handlePendingPayload({ message: message('f1') });
  await turnStarted(fake, 2);
  assert.equal(requests(fake, 'turn/start')[1].summary, 'auto');
  fake.notify('error', { threadId: 'thr_fake_1', turnId: 'turn_2', willRetry: false, error: { message: `unexpected status 400 Bad Request: ${REFUSAL}`, codexErrorInfo: null } });
  fake.completeTurn({ text: '', status: 'failed', error: { message: `unexpected status 400 Bad Request: ${REFUSAL}`, codexErrorInfo: null } });
  await failing;
  assert.equal(responses(api)[1].terminalError.guidance, CODEX_SUMMARY_REFUSED_GUIDANCE);
  assert.equal(noteCount(api), 1);
  const next = runner.handlePendingPayload({ message: message('f2') });
  await turnStarted(fake, 3);
  assert.equal(requests(fake, 'turn/start')[2].summary, 'none');
  fake.completeTurn({ text: 'ok' });
  await next;
  assert.equal(noteCount(api), 1);
});

test('account/rateLimits/updated is forwarded to the relay as it comes, in a turn and between turns', async () => {
  const { api, fake, runner } = setup();
  const done = runner.handlePendingPayload({ message: message('m1') });
  await turnStarted(fake);
  const rateLimits = { limitId: 'codex', primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1780000000 }, secondary: null, planType: 'plus', credits: null, rateLimitReachedType: null };
  fake.notify('account/rateLimits/updated', { rateLimits });
  await waitFor(() => api.posts(OPENAI_CODEX_ROUTES.rateLimits).length === 1, { label: 'rate limits' });
  assert.deepEqual(api.posts(OPENAI_CODEX_ROUTES.rateLimits)[0], { conversationId: 'conv-1', rateLimits });
  fake.completeTurn({ text: 'ok' });
  assert.equal(await done, true);
  assert.equal(responses(api)[0].text, 'ok');
  fake.notify('account/rateLimits/updated', { rateLimits: { ...rateLimits, primary: { usedPercent: 41, windowDurationMins: null, resetsAt: null } } });
  fake.notify('account/rateLimits/updated', {});
  await waitFor(() => api.posts(OPENAI_CODEX_ROUTES.rateLimits).length === 2, { label: 'between turns' });
  assert.equal(api.posts(OPENAI_CODEX_ROUTES.rateLimits)[1].rateLimits.primary.usedPercent, 41);
});

test('a codex-plan chat refused as signed out: the Codex settings code, and the relay is told to check the sign-in; a key chat tells nothing', async () => {
  for (const provider of ['codex-plan', 'openai-codex']) {
    const { api, fake, runner } = setup({ provider });
    const done = runner.handlePendingPayload({ message: message('u1') });
    await turnStarted(fake);
    fake.completeTurn({ text: '', status: 'failed', error: { message: 'unexpected status 401 Unauthorized', codexErrorInfo: 'unauthorized' } });
    await done;
    const failure = responses(api).at(-1).terminalError;
    if (provider === 'codex-plan') {
      assert.equal(failure.code, 'codex-plan.signed-out');
      assert.match(failure.guidance, /Settings → Providers → Codex/);
      await waitFor(() => api.posts(OPENAI_CODEX_ROUTES.planSignedOut).length === 1, { label: 'signed out told' });
      assert.deepEqual(api.posts(OPENAI_CODEX_ROUTES.planSignedOut)[0], { conversationId: 'conv-1' });
    } else {
      assert.equal(failure.code, 'openai-api-key');
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(api.posts(OPENAI_CODEX_ROUTES.planSignedOut).length, 0);
    }
  }
});

test('resumeThread (a billing switch\'s check): thread/resume with the id before any turn, never a new thread; the first turn then runs on it', async () => {
  const { api, fake, runner } = setup({});
  assert.equal(await runner.resumeThread('thr-switched-1'), 'thr-switched-1');
  assert.deepEqual(requests(fake, 'thread/resume').map((params) => params.threadId), ['thr-switched-1']);
  assert.equal(requests(fake, 'thread/resume')[0].cwd, CWD);
  assert.equal(requests(fake, 'thread/start').length, 0);
  assert.equal(requests(fake, 'turn/start').length, 0, 'the check runs no turn');
  assert.equal(api.posts(OPENAI_CODEX_ROUTES.nativeSession).length, 0, 'the check stores nothing by itself');
  const done = runner.handlePendingPayload({ message: message('m1', { openaiCodexNativeSessionId: 'thr-switched-1' }) });
  await turnStarted(fake);
  assert.equal(requests(fake, 'thread/start').length, 0, 'no new thread after the check');
  assert.equal(requests(fake, 'turn/start')[0].threadId, 'thr-switched-1');
  fake.completeTurn({ text: 'on the other billing', thread: 'thr-switched-1' });
  await done;
  assert.equal(runner.threadId, 'thr-switched-1');
  assert.equal(responses(api).at(-1).terminalError, undefined);
});

test('resumeThread: a refused resume throws and starts no thread; another thread\'s id is handed back as it is', async () => {
  const refused = setup({ handlers: { 'thread/resume': () => { throw new Error('no rollout found'); } } });
  await assert.rejects(() => refused.runner.resumeThread('thr-switched-2'), /no rollout found/);
  assert.equal(requests(refused.fake, 'thread/start').length, 0);
  assert.equal(requests(refused.fake, 'turn/start').length, 0);
  assert.equal(refused.api.posts('/api/activity').length, 0, 'no note in the chat: the relay puts the billing back');
  const other = setup({ handlers: { 'thread/resume': () => ({ thread: { id: 'thr-another' } }) } });
  assert.equal(await other.runner.resumeThread('thr-switched-3'), 'thr-another');
  const empty = setup({ handlers: { 'thread/resume': () => ({ thread: {} }) } });
  await assert.rejects(() => empty.runner.resumeThread('thr-switched-4'), (error) => error.code === 'openai-codex.thread');
});
