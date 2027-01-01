import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

import { registerGeminiPlanSettingsRoutes } from './gemini-plan-settings-routes.mjs';
import { GEMINI_PLAN_WORKER_ROUTES, registerGeminiPlanWorkerRoutes } from './gemini-plan-worker-routes.mjs';
import { buildDequeuedRelayMessage } from './messages-worker-claim-routes.mjs';
import { agentTargetGuard } from '../services/relay-principal.mjs';
import { PERSON_ONLY_ROUTES, ROUTE_ACCESS, isInternalRoute, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { REMOTE_RELAY_PEER_ROUTES } from '../../shared/remote-relay-contract.mjs';

// The gemini-plan routes over a loopback socket behind a stand-in `auth`,
// with a fake settings service (no agy, no network). Every code and id here
// is made up.

const FAKE_CODE = '4/0Afake-code-for-the-route-test-QWERTY123';

function fakeService() {
  const calls = [];
  let flow = { state: 'idle', url: null };
  return {
    calls,
    async payload({ probe = false } = {}) {
      calls.push(['payload', probe]);
      return { enabled: true, agyPath: '', pinCopy: false, agy: { state: 'ok', version: '1.6.4' }, install: {}, login: { state: 'signed_out', account: null, flow }, models: [], availableModels: [] };
    },
    readSettings: () => ({ enabled: true, models: [{ modelId: 'gemini-helium-high' }, { modelId: 'gemini-helium-low' }], enabledModels: [] }),
    update: (patch) => { calls.push(['update', patch]); return patch.enabled === 'yes' ? { ok: false, status: 400, error: 'bad_enabled', message: 'enabled must be true or false' } : { ok: true }; },
    invalidateStatus: () => calls.push(['invalidate']),
    status: async () => ({ state: 'signed_out' }),
    loginState: () => flow,
    async startLogin() { flow = { state: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/auth?fake=1' }; return { ok: true }; },
    async submitLoginCode(code) {
      calls.push(['code', code.length]);
      // A refusal as the real service words it: about the code, never quoting it.
      if (code.includes('refuse')) return { ok: false, status: 400, error: 'bad_code', message: 'That code was not accepted. Paste the code Google showed, or the whole address.' };
      flow = { state: 'exchanging', url: null };
      return { ok: true, state: 'exchanging' };
    },
    async cancelLogin() { flow = { state: 'idle', url: null }; },
    async logout() { return { ok: true, login: { state: 'signed_out' } }; },
    markSignedOut: () => calls.push(['signedOut']),
    saveWorkerModels: (models) => { calls.push(['models', models]); return true; },
    async checkQuota() {
      calls.push(['checkQuota']);
      return calls.filter(([name]) => name === 'checkQuota').length === 1
        ? { ok: true, buckets: [], note: '', checkedAt: '2031-01-01T10:00:00.000Z' }
        : { ok: false, code: 'gemini-plan.quota_check_failed', message: 'agy usage ended with code 1', checkedAt: '2031-01-01T10:01:00.000Z' };
    },
  };
}

function fakeStmts(rows) {
  const writes = [];
  return {
    writes,
    getRuntimeSessionByConversation: { get: (id) => rows[id] },
    updateRuntimeSessionGrokNativeSessionId: { run: (...args) => writes.push(['native', ...args]) },
    updateRuntimeSessionContextUsage: { run: (...args) => writes.push(['context', ...args]) },
    getConvAnyStatus: { get: (id) => ({ id, title: 'New conversation', title_source: 'auto', updated_at: null }) },
    updateConvAutoTitle: { run: (...args) => writes.push(['title', ...args]) },
  };
}

async function startApp(t, { service = fakeService(), rows = {} } = {}) {
  const app = express();
  app.use(express.json());
  const auth = (_req, _res, next) => next();
  const stmts = fakeStmts(rows);
  const emitted = [];
  registerGeminiPlanSettingsRoutes(app, { auth, geminiPlanSettingsService: service });
  registerGeminiPlanWorkerRoutes(app, { auth, stmts, io: { emit: (...args) => emitted.push(args) }, geminiPlanSettingsService: service, bind: agentTargetGuard(null, stmts) });
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  return { call, service, stmts, emitted };
}

test('route policy: settings and sign-in POSTs are the person\'s; the GETs read like Claude API\'s; worker routes agents only', () => {
  const personOnly = [
    ['POST', '/api/settings/gemini-plan'],
    ['POST', '/api/settings/gemini-plan/status'],
    ['POST', '/api/gemini-plan/auth/login/start'],
    ['POST', '/api/gemini-plan/auth/login/code'],
    ['POST', '/api/gemini-plan/auth/login/cancel'],
    ['POST', '/api/gemini-plan/auth/logout'],
    // "Check quota now": an agy usage call (it sends Google telemetry), the person's click only.
    ['POST', '/api/gemini-plan/usage/check'],
  ];
  for (const [method, path] of personOnly) {
    // Written down in the central person-only list, not only guarded in the handler.
    assert.ok(PERSON_ONLY_ROUTES.includes(`${method} ${path}`), `${method} ${path} in PERSON_ONLY_ROUTES`);
    const policy = routePolicyFor(method, path);
    assert.equal(policy.listed, true, `${method} ${path} listed`);
    assert.equal(policy.agent, ROUTE_ACCESS.deny, `${method} ${path}: no agent`);
    assert.equal(policy.peer, ROUTE_ACCESS.deny, `${method} ${path}: no peer`);
  }
  assert.deepEqual(routePolicyFor('GET', '/api/settings/gemini-plan'), routePolicyFor('GET', '/api/settings/claude-api'));
  assert.equal(isInternalRoute('GET', '/api/settings/gemini-plan'), isInternalRoute('GET', '/api/settings/claude-api'));
  assert.ok(REMOTE_RELAY_PEER_ROUTES.includes('GET /api/settings/gemini-plan'), 'a paired relay reads it like any provider\'s');
  assert.equal(routePolicyFor('GET', '/api/gemini-plan/auth/status').peer, ROUTE_ACCESS.deny);
  for (const path of GEMINI_PLAN_WORKER_ROUTES) {
    const policy = routePolicyFor('POST', path);
    assert.equal(policy.agent, ROUTE_ACCESS.allow, path);
    assert.equal(policy.peer, ROUTE_ACCESS.deny, path);
  }
});

test('settings: the payload with configured and the offered models; probe only when asked; a bad field refused', async (t) => {
  const { call, service } = await startApp(t);
  const read = await call('GET', '/api/settings/gemini-plan');
  assert.equal(read.status, 200);
  assert.equal(read.body.configured, true);
  assert.deepEqual(read.body.offeredModels, ['gemini-helium', 'gemini-helium-high', 'gemini-helium-low']);
  await call('GET', '/api/settings/gemini-plan?probe=1');
  assert.deepEqual(service.calls.filter(([name]) => name === 'payload').map(([, probe]) => probe), [false, true]);
  const saved = await call('POST', '/api/settings/gemini-plan', { enabled: false });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.ok, true);
  const refused = await call('POST', '/api/settings/gemini-plan', { enabled: 'yes' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'bad_enabled');
});

test('Check quota now: one service check per POST, none from the settings reads; a failure answers 502 with the reason', async (t) => {
  const { call, service } = await startApp(t);
  await call('GET', '/api/settings/gemini-plan');
  await call('GET', '/api/settings/gemini-plan?probe=1');
  await call('GET', '/api/gemini-plan/auth/status');
  assert.equal(service.calls.filter(([name]) => name === 'checkQuota').length, 0);
  const first = await call('POST', '/api/gemini-plan/usage/check', {});
  assert.deepEqual([first.status, first.body.ok, first.body.quota.checkedAt], [200, true, '2031-01-01T10:00:00.000Z']);
  assert.equal(service.calls.filter(([name]) => name === 'checkQuota').length, 1);
  const second = await call('POST', '/api/gemini-plan/usage/check', {});
  assert.deepEqual([second.status, second.body.ok, second.body.quota.code], [502, false, 'gemini-plan.quota_check_failed']);
  assert.equal(service.calls.filter(([name]) => name === 'checkQuota').length, 2);
});

test('the sign-in code is never echoed, logged or put into an error', async (t) => {
  const logged = [];
  const originals = {};
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    originals[name] = console[name];
    console[name] = (...args) => { logged.push(args.map(String).join(' ')); };
  }
  t.after(() => { for (const [name, fn] of Object.entries(originals)) console[name] = fn; });
  const { call, service } = await startApp(t);
  const started = await call('POST', '/api/gemini-plan/auth/login/start');
  assert.equal(started.body.login.state, 'awaiting_code');
  assert.match(started.body.login.url, /^https:\/\/accounts\.google\.com\//);
  const answers = [
    await call('POST', '/api/gemini-plan/auth/login/code', { code: FAKE_CODE }),
    await call('POST', '/api/gemini-plan/auth/login/code', { code: `${FAKE_CODE}-refuse` }),
    await call('GET', '/api/gemini-plan/auth/status'),
  ];
  assert.equal(answers[0].status, 200);
  assert.equal(answers[0].body.login.state, 'exchanging');
  assert.equal(answers[1].status, 400);
  assert.equal(answers[1].body.code, 'bad_code');
  assert.deepEqual(service.calls.filter(([name]) => name === 'code').map(([, length]) => length), [FAKE_CODE.length, FAKE_CODE.length + 7]);
  for (const answer of answers) assert.equal(answer.text.includes(FAKE_CODE), false, answer.text);
  assert.equal(logged.some((line) => line.includes(FAKE_CODE)), false, 'nothing logged holds the code');
});

test('worker routes: 409 unless the conversation is bound to gemini-plan; the native id stored, models cached, title proposed', async (t) => {
  const rows = { 'conv-g': { provider_type: 'gemini-plan' }, 'conv-x': { provider_type: 'grok' } };
  const { call, service, stmts, emitted } = await startApp(t, { rows });
  for (const path of GEMINI_PLAN_WORKER_ROUTES) {
    const answer = await call('POST', path, { conversationId: 'conv-x', nativeSessionId: 'sess-1', models: [], title: 'x', contextUsage: {} });
    assert.equal(answer.status, 409, path);
    assert.equal((await call('POST', path, { conversationId: 'conv-none' })).status, 404, path);
  }
  assert.deepEqual(stmts.writes, [], 'a grok row is never written through these routes');
  assert.equal((await call('POST', '/api/gemini-plan-native-session', { conversationId: 'conv-g', nativeSessionId: 'sess-fake-1' })).status, 200);
  assert.deepEqual(stmts.writes[0].slice(0, 2), ['native', 'sess-fake-1']);
  assert.equal(stmts.writes[0][3], 'conv-g');
  const models = await call('POST', '/api/gemini-plan-models', { conversationId: 'conv-g', models: [{ id: 'gemini-helium-high', name: 'Gemini Helium (High)' }] });
  assert.equal(models.body.saved, true);
  assert.deepEqual(service.calls.find(([name]) => name === 'models')[1], [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }]);
  const titled = await call('POST', '/api/gemini-plan-session-info', { conversationId: 'conv-g', title: 'A fake title' });
  assert.equal(titled.body.applied, true);
  assert.equal(emitted[0][0], 'conversation_title_updated');
  await call('POST', '/api/gemini-plan-signed-out', { conversationId: 'conv-g' });
  assert.ok(service.calls.some(([name]) => name === 'signedOut'));
});

function claimFor(providerType) {
  const runtimeSession = { id: 'rs-1', provider_type: providerType, provider_model: 'model-x', grok_native_session_id: 'acp-sess-1' };
  return buildDequeuedRelayMessage({
    msg: { id: 'msg-1', conversation_id: 'conv-1', runtime_session_id: 'rs-1', text: 'hi', model: 'model-x', attachments: '[]' },
    stmts: new Proxy({ getRuntimeSessionById: { get: () => runtimeSession } }, {
      get: (target, name) => target[name] || { get: () => undefined, all: () => [], run: () => ({}) },
    }),
    ensureRuntimeSessionBinding: () => runtimeSession,
    configuredConversationSessionMode: () => 'agent',
    normalizeRelayMode: (value) => value || 'agent',
    defaultRelayMode: 'agent',
  });
}

test('the shared ACP id column: a gemini-plan row is never handed to Grok, nor a Grok row to gemini-plan', () => {
  const gemini = claimFor('gemini-plan');
  assert.equal(gemini.grokNativeSessionId, null);
  assert.equal(gemini.geminiPlanNativeSessionId, 'acp-sess-1');
  const grok = claimFor('grok');
  assert.equal(grok.grokNativeSessionId, 'acp-sess-1');
  assert.equal('geminiPlanNativeSessionId' in grok, false);
});
