import assert from 'node:assert/strict';
import { test } from 'node:test';

import { tagPrincipal } from '../services/relay-principal.mjs';
import {
  OPENAI_CODEX_CONTEXT_USAGE_ROUTE,
  OPENAI_CODEX_NATIVE_SESSION_ROUTE,
  openAICodexNativeSessionIdOf,
  registerOpenAICodexWorkerRoutes,
} from './openai-codex-worker-routes.mjs';
import { OPENAI_CODEX_ROUTES } from '../openai-codex-worker/codex-turn-runner.mjs';
import { registerCodexBillingSwitch } from '../services/codex-billing-switch-service.mjs';

const NOW = '2026-12-26T00:00:00.000Z';

function setup(rows = { 'conv-1': { provider_type: 'openai-codex' } }) {
  const routes = new Map();
  const app = { post: (path, auth, handler) => { assert.equal(typeof auth, 'function'); routes.set(path, handler); } };
  const writes = { native: [], context: [] };
  const stmts = {
    getRuntimeSessionByConversation: { get: (id) => rows[id] || undefined },
    updateRuntimeSessionGrokNativeSessionId: { run: (...args) => writes.native.push(args) },
    updateRuntimeSessionContextUsage: { run: (...args) => writes.context.push(args) },
  };
  let touched = 0;
  registerOpenAICodexWorkerRoutes(app, { auth: () => {}, stmts, touchCli: () => { touched += 1; }, now: () => NOW });
  async function call(path, body, principal = { kind: 'agent', conversationId: 'conv-1' }) {
    const req = { body };
    if (principal) tagPrincipal(req, principal);
    let status = 200;
    let json;
    const res = { status(code) { status = code; return this; }, json(value) { json = value; return this; } };
    await routes.get(path)(req, res);
    return { status, json };
  }
  return { routes, writes, call, stmts, touched: () => touched };
}

test('the routes are the ones the worker posts to', () => {
  const { routes } = setup();
  assert.deepEqual([...routes.keys()], [OPENAI_CODEX_ROUTES.nativeSession, OPENAI_CODEX_ROUTES.contextUsage]);
  assert.equal(OPENAI_CODEX_NATIVE_SESSION_ROUTE, OPENAI_CODEX_ROUTES.nativeSession);
  assert.equal(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, OPENAI_CODEX_ROUTES.contextUsage);
});

test('native session: stored for its own Codex conversation, refused otherwise', async () => {
  const rows = { 'conv-1': { provider_type: 'openai-codex' }, 'conv-g': { provider_type: 'grok' } };
  const { writes, call, touched } = setup(rows);
  assert.deepEqual(await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: ' thr-1 ' }), { status: 200, json: { ok: true } });
  assert.deepEqual(writes.native, [['thr-1', NOW, 'conv-1']]);
  assert.equal(touched(), 1);

  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1' })).status, 400);
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'x'.repeat(201) })).status, 400);
  // Another conversation's agent token.
  const other = await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-g', nativeSessionId: 'thr-2' });
  assert.equal(other.status, 403);
  assert.equal(other.json.code, 'AUTH_CONVERSATION_MISMATCH');
  // The person may call it, but a Grok row is not Codex's to write.
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-g', nativeSessionId: 'thr-2' }, null)).status, 409);
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-x', nativeSessionId: 'thr-2' }, null)).status, 404);
  // The cli token is an agent bound to no conversation: refused too.
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'thr-3' }, { kind: 'agent', conversationId: '' })).status, 403);
  assert.deepEqual(writes.native, [['thr-1', NOW, 'conv-1']]);
});

test('context usage: stored as model, contextUsage, modelUsage; needs one of the two', async () => {
  const rows = { 'conv-1': { provider_type: 'OpenAI-Codex' }, 'conv-a': { provider_type: 'openai-api' } };
  const { writes, call } = setup(rows);
  const contextUsage = { usedTokens: 1200, windowTokens: 400000 };
  const reply = await call(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, { conversationId: 'conv-1', model: 'gpt-6.2-sol', contextUsage });
  assert.deepEqual(reply, { status: 200, json: { ok: true } });
  assert.deepEqual(writes.context, [[JSON.stringify({ model: 'gpt-6.2-sol', contextUsage, modelUsage: null }), NOW, 'conv-1']]);

  assert.equal((await call(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, { conversationId: 'conv-1', contextUsage: [1] })).status, 400);
  assert.equal((await call(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, { contextUsage })).status, 400);
  assert.equal((await call(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, { conversationId: 'conv-a', contextUsage }, { kind: 'agent', conversationId: 'conv-a' })).status, 409);
  assert.equal((await call(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, { conversationId: 'conv-a', contextUsage })).status, 403);
  assert.equal(writes.context.length, 1);
});

test('no storage statement: 500, nothing written', async () => {
  const { call, stmts } = setup();
  stmts.updateRuntimeSessionGrokNativeSessionId = null;
  stmts.updateRuntimeSessionContextUsage = null;
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 't' })).status, 500);
  assert.equal((await call(OPENAI_CODEX_CONTEXT_USAGE_ROUTE, { conversationId: 'conv-1', modelUsage: { a: 1 } })).status, 500);
});

test('the stored thread id is handed to a Codex session only', () => {
  assert.equal(openAICodexNativeSessionIdOf({ provider_type: 'openai-codex', grok_native_session_id: ' thr-1 ' }), 'thr-1');
  assert.equal(openAICodexNativeSessionIdOf({ provider_type: 'grok', grok_native_session_id: 'g-1' }), null);
  assert.equal(openAICodexNativeSessionIdOf({ provider_type: 'openai-codex' }), null);
  assert.equal(openAICodexNativeSessionIdOf(null), null);
});

test('native session with billingResume: the waiting billing switch hears it and nothing is stored; with none waiting, 409', async () => {
  const rows = { 'conv-1': { provider_type: 'codex-plan' }, 'conv-g': { provider_type: 'grok' } };
  const { writes, call, stmts } = setup(rows);
  // No switch service on this relay, or none waiting: the worker is told so.
  const none = await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'thr-1', billingResume: 'ok' });
  assert.deepEqual(none, { status: 409, json: { ok: false, error: 'No billing switch waits for this thread' } });
  const heard = [];
  let waiting = true;
  registerCodexBillingSwitch(stmts, { settleResumeCheck: (conversationId, result) => { heard.push({ conversationId, ...result }); return waiting; } });
  assert.deepEqual(await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: ' thr-1 ', billingResume: 'ok' }), { status: 200, json: { ok: true } });
  assert.deepEqual(await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'thr-1', billingResume: 'failed', code: ' openai-codex.thread ' }), { status: 200, json: { ok: true } });
  // Any word but "ok" is a failure.
  await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'thr-1', billingResume: 'yes' });
  assert.deepEqual(heard, [
    { conversationId: 'conv-1', ok: true, threadId: 'thr-1', code: '' },
    { conversationId: 'conv-1', ok: false, threadId: 'thr-1', code: 'openai-codex.thread' },
    { conversationId: 'conv-1', ok: false, threadId: 'thr-1', code: '' },
  ]);
  waiting = false;
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'thr-1', billingResume: 'ok' })).status, 409);
  // Only the chat's own worker: another conversation's token, the cli token and a chat that is not Codex's are refused before the switch hears anything.
  const before = heard.length;
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'thr-1', billingResume: 'ok' }, { kind: 'agent', conversationId: 'conv-2' })).status, 403);
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-1', nativeSessionId: 'thr-1', billingResume: 'ok' }, { kind: 'agent', conversationId: '' })).status, 403);
  assert.equal((await call(OPENAI_CODEX_NATIVE_SESSION_ROUTE, { conversationId: 'conv-g', nativeSessionId: 'thr-1', billingResume: 'ok' }, { kind: 'agent', conversationId: 'conv-g' })).status, 409);
  assert.equal(heard.length, before);
  assert.deepEqual(writes.native, [], 'a billing word stores no thread id');
});
