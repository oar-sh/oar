// Settings → Codex: the ChatGPT plan's sign-in routes (openai-codex-settings-routes.mjs)
// over a fake account host, and their place in the route policy: the person's
// only, an agent token or a paired relay gets 403. Every code and id is made up.
import test from 'node:test';
import assert from 'node:assert/strict';

import { CODEX_PLAN_AUTH_ROUTES, registerOpenAICodexSettingsRoutes } from './openai-codex-settings-routes.mjs';
import { PERSON_ONLY_ROUTES, ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';

function fakeApp() {
  const routes = new Map();
  const add = (method) => (path, _auth, handler) => routes.set(`${method} ${path}`, handler);
  return { routes, get: add('GET'), post: add('POST') };
}

async function call(handler, body, req = {}) {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.json = (value) => { res.body = value; return res; };
  await handler({ body, ...req }, res);
  return res;
}

function fakeAccount() {
  const calls = [];
  let state = { state: 'signed_out' };
  return {
    calls,
    async status() { calls.push(['status']); return state; },
    async startLogin({ variant }) {
      calls.push(['start', variant]);
      state = { state: 'login_pending', loginId: 'login-1', variant, userCode: 'FAKE-0000', verificationUrl: 'https://auth.openai.com/codex/device', expiresAt: 1 };
      return { ok: true, ...state };
    },
    async cancelLogin(loginId) {
      calls.push(['cancel', loginId]);
      if (loginId && loginId !== 'login-1') return { ok: false, code: 'codex-plan.no_login', message: 'That sign-in is not the one waiting' };
      state = { state: 'signed_out' };
      return { ok: true, status: 'canceled' };
    },
    async signOut() { calls.push(['logout']); state = { state: 'signed_out' }; return { ok: true, revoked: true, state: 'signed_out' }; },
  };
}

function setup({ account = fakeAccount(), local = false } = {}) {
  const app = fakeApp();
  registerOpenAICodexSettingsRoutes(app, {
    auth: () => {},
    openAICodexProvider: account ? { state: () => ({}), setBridgeChats: () => {}, account: () => account } : null,
    isLocalRequest: () => local,
  });
  const route = (method, path) => app.routes.get(`${method} ${path}`);
  return {
    account,
    status: route('GET', CODEX_PLAN_AUTH_ROUTES.status),
    start: route('POST', CODEX_PLAN_AUTH_ROUTES.start),
    cancel: route('POST', CODEX_PLAN_AUTH_ROUTES.cancel),
    logout: route('POST', CODEX_PLAN_AUTH_ROUTES.logout),
  };
}

test('the sign-in routes: status, device start with code and link, cancel, sign-out', async () => {
  const routes = setup();
  const status = await call(routes.status);
  assert.deepEqual(status.body, { account: { state: 'signed_out' }, browserSignIn: false });
  assert.equal(status.headers['Cache-Control'], 'no-store');
  const started = await call(routes.start, {});
  assert.equal(started.statusCode, 200);
  assert.equal(started.body.account.userCode, 'FAKE-0000');
  assert.equal(started.headers['Cache-Control'], 'no-store');
  assert.equal((await call(routes.start, { variant: 'apiKey' })).statusCode, 400, 'only device or browser');
  assert.equal((await call(routes.cancel, { loginId: 'login-9' })).statusCode, 409);
  const cancelled = await call(routes.cancel, { loginId: 'login-1' });
  assert.deepEqual(cancelled.body, { ok: true, status: 'canceled', account: { state: 'signed_out' } });
  const out = await call(routes.logout);
  assert.deepEqual(out.body, { ok: true, revoked: true, account: { state: 'signed_out' } });
  assert.deepEqual(routes.account.calls.filter(([name]) => name !== 'status'), [['start', 'device'], ['cancel', 'login-9'], ['cancel', 'login-1'], ['logout']]);
});

test('"Sign in on this machine" only from a browser on the relay host', async () => {
  const remote = setup({ local: false });
  const refused = await call(remote.start, { variant: 'browser' });
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.body.code, 'codex-plan.browser_not_local');
  assert.deepEqual(remote.account.calls, [], 'Codex was not asked');
  const local = setup({ local: true });
  assert.equal((await call(local.status)).body.browserSignIn, true);
  assert.equal((await call(local.start, { variant: 'browser' })).statusCode, 200);
  assert.deepEqual(local.account.calls.filter(([name]) => name === 'start'), [['start', 'browser']]);
});

test('a relay without the account host answers 501', async () => {
  const routes = setup({ account: null });
  for (const handler of [routes.status, routes.start, routes.cancel, routes.logout]) assert.equal((await call(handler, {})).statusCode, 501);
});

test('R7: every sign-in route is the person\'s only; an agent token and a paired relay are refused', () => {
  const keys = [
    `GET ${CODEX_PLAN_AUTH_ROUTES.status}`,
    `POST ${CODEX_PLAN_AUTH_ROUTES.start}`,
    `POST ${CODEX_PLAN_AUTH_ROUTES.cancel}`,
    `POST ${CODEX_PLAN_AUTH_ROUTES.logout}`,
  ];
  for (const key of keys) {
    assert.ok(PERSON_ONLY_ROUTES.includes(key), `${key} in PERSON_ONLY_ROUTES`);
    const [method, path] = key.split(' ');
    const policy = routePolicyFor(method, path);
    assert.equal(policy.agent, ROUTE_ACCESS.deny, `${key}: agent`);
    assert.equal(policy.peer, ROUTE_ACCESS.deny, `${key}: peer`);
  }
});
