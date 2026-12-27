import test from 'node:test';
import assert from 'node:assert/strict';

import { OPENAI_CODEX_SETTINGS_ROUTE, registerOpenAICodexSettingsRoutes } from './openai-codex-settings-routes.mjs';

function fakeApp() {
  const routes = new Map();
  const add = (method) => (path, _auth, handler) => routes.set(`${method} ${path}`, handler);
  return { routes, get: add('GET'), post: add('POST') };
}

function call(handler, body) {
  const res = { statusCode: 200, headers: {}, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.setHeader = (key, value) => { res.headers[key] = value; };
  res.json = (value) => { res.body = value; return res; };
  handler({ body }, res);
  return res;
}

function setup(openAICodexProvider) {
  const app = fakeApp();
  const emitted = [];
  const catalogs = [];
  registerOpenAICodexSettingsRoutes(app, { auth: () => {}, io: { emit: (...args) => emitted.push(args) }, openAICodexProvider, onModelsChanged: () => catalogs.push('models_updated') });
  return { get: app.routes.get(`GET ${OPENAI_CODEX_SETTINGS_ROUTE}`), post: app.routes.get(`POST ${OPENAI_CODEX_SETTINGS_ROUTE}`), emitted, catalogs };
}

test('GET answers the Codex state, uncached', () => {
  const state = { ready: true, keyConfigured: true, bridgeChats: false, models: ['m'] };
  const { get } = setup({ state: () => state, setBridgeChats: () => {} });
  assert.equal(OPENAI_CODEX_SETTINGS_ROUTE, '/api/settings/openai-codex');
  const res = call(get);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, state);
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('POST sets the flag from a boolean only, answers the new state and tells the browsers', () => {
  let flag = false;
  const { post, emitted } = setup({ state: () => ({ ready: true, enabled: false, bridgeChats: flag }), setBridgeChats: (on) => { flag = on; } });
  for (const bad of [undefined, 'true', 1, null]) assert.equal(call(post, { bridgeChats: bad }).statusCode, 400, String(bad));
  assert.equal(flag, false);
  assert.deepEqual(emitted, []);
  const res = call(post, { bridgeChats: true });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { ok: true, ready: true, enabled: false, bridgeChats: true });
  assert.deepEqual(emitted, [['openai_codex_settings_updated', { bridgeChats: true, enabled: false }]]);
});

test('POST enabled switches OpenAI API chats from a boolean only; the provider\'s refusal (no key) is a 400', () => {
  let on = false;
  let keyed = false;
  const provider = {
    state: () => ({ ready: true, enabled: on, bridgeChats: false }),
    setBridgeChats: () => { throw new Error('not asked'); },
    setEnabled: (value) => { if (value && !keyed) throw new Error('Set the API key first.'); on = value; },
  };
  const { post, emitted, catalogs } = setup(provider);
  for (const bad of ['true', 1, null]) assert.equal(call(post, { enabled: bad }).statusCode, 400, String(bad));
  const refused = call(post, { enabled: true });
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.body.error, 'Set the API key first.');
  assert.equal(on, false);
  assert.deepEqual(emitted, []);
  assert.deepEqual(catalogs, [], 'a refused switch announces nothing');
  keyed = true;
  const res = call(post, { enabled: true });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.enabled, true);
  assert.deepEqual(emitted, [['openai_codex_settings_updated', { bridgeChats: false, enabled: true }]]);
  // The catalog lists Codex's rows by the switch: the composers hear of it at once.
  assert.deepEqual(catalogs, ['models_updated']);
  assert.equal(call(post, { enabled: false }).statusCode, 200);
  assert.deepEqual(catalogs, ['models_updated', 'models_updated']);
  // A relay whose provider has no switch answers 501, not a silent ok.
  const { post: oldPost } = setup({ state: () => ({}), setBridgeChats: () => {} });
  assert.equal(call(oldPost, { enabled: true }).statusCode, 501);
});

test('a relay without the provider answers 501', () => {
  const { get, post } = setup(null);
  assert.equal(call(get).statusCode, 501);
  assert.equal(call(post, { bridgeChats: true }).statusCode, 501);
});

test('POST saves the Codex model selection from a list of ids and re-announces the catalog', () => {
  const saved = [];
  let announced = 0;
  const app = fakeApp();
  const provider = { state: () => ({ ready: true, bridgeChats: false, models: ['m'] }), setBridgeChats: () => { throw new Error('not asked'); }, setEnabledModels: (ids) => saved.push(ids) };
  registerOpenAICodexSettingsRoutes(app, { auth: () => {}, io: { emit: () => {} }, openAICodexProvider: provider, onModelsChanged: () => { announced += 1; } });
  const post = app.routes.get(`POST ${OPENAI_CODEX_SETTINGS_ROUTE}`);
  for (const bad of ['m', [1], null]) assert.equal(call(post, { enabledModels: bad }).statusCode, 400, String(bad));
  assert.deepEqual(saved, []);
  const res = call(post, { enabledModels: ['m'] });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(saved, [['m']]);
  assert.equal(announced, 1);
  assert.deepEqual(res.body.models, ['m']);
});
