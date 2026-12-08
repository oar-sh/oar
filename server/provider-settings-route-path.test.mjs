// The OpenAI, Claude and Claude Cloud provider settings reach the routes only
// through the runtime's deps objects, and the route tests pass fakes for them.
// This test starts the real runtime (tests/helpers/runtime-boot.mjs, a scratch
// state root with its own HOME and temp folders, no agent CLI) and calls
// through the settings routes: the OpenAI key saved, its model discovery run
// against a fake /models on this machine, the models picked, the key removed;
// the Claude settings changed while Claude stays off (no SDK query, no CLI);
// the Claude Cloud settings read from the empty scratch HOME. The key is
// obviously fake, and no answer carries it.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

import { listenOnFetchablePort } from '../tests/helpers/fetchable-port.mjs';
import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';

const FAKE_OPENAI_KEY = 'sk-fake-route-path-test';
const FAKE_MODELS = ['gpt-test-route-a', 'gpt-test-route-b'];

function startFakeOpenAI() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization || '' });
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [...FAKE_MODELS.map((id) => ({ id })), { id: 'not-an-openai-model' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return listenOnFetchablePort(server, '127.0.0.1')
    .then((port) => ({ server, requests, baseUrl: `http://127.0.0.1:${port}/v1` }));
}

describe('provider settings through the real runtime routes', () => {
  let handle;
  let fake;
  const seen = {};

  before(async () => {
    fake = await startFakeOpenAI();
    handle = await bootRuntime();
    const auth = { Authorization: `Bearer ${handle.token}` };
    const call = async (method, route, body) => {
      const response = await fetch(`${handle.baseUrl}${route}`, {
        method,
        headers: body === undefined ? auth : { ...auth, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      return { status: response.status, text, body: json };
    };
    const get = (route) => call('GET', route);
    const post = (route, body) => call('POST', route, body);

    // OpenAI.
    seen.openaiInitial = await get('/api/settings/openai');
    seen.openaiNoKey = await post('/api/settings/openai', { enabled: true });
    seen.openaiSave = await post('/api/settings/openai', { apiKey: FAKE_OPENAI_KEY, baseUrl: fake.baseUrl, model: 'gpt-test-route-a' });
    seen.openaiAfterSave = await get('/api/settings/openai');
    seen.catalogAfterSave = await get('/api/models');
    seen.openaiPick = await post('/api/settings/openai', {
      enabledModels: ['gpt-test-route-a'],
      shownModels: FAKE_MODELS,
    });
    seen.catalogAfterPick = await get('/api/models');
    seen.openaiRemove = await post('/api/settings/openai', { remove: true });
    seen.openaiAfterRemove = await get('/api/settings/openai');

    // Claude, switched off throughout.
    seen.claudeInitial = await get('/api/settings/claude');
    seen.claudeSave = await post('/api/settings/claude', {
      model: 'claude-opus-5',
      models: ['claude-opus-5', 'claude-sonnet-5', 'claude-test-route-x'],
      attributionMode: 'off',
      backgroundCommandLimitMinutes: 240,
    });
    seen.claudePick = await post('/api/settings/claude', {
      enabledModels: ['claude-test-route-x'],
      shownModels: ['claude-opus-5', 'claude-sonnet-5', 'claude-test-route-x'],
    });
    seen.claudeAfter = await get('/api/settings/claude');
    seen.claudeBadMode = await post('/api/settings/claude', { attributionMode: 'not-a-mode' });

    // Claude Cloud: off, no login in the scratch HOME.
    seen.cloud = await get('/api/settings/claude-cloud');
  });

  after(async () => {
    if (handle) {
      try { await handle.shutdown(); } finally {
        await handle.kill();
        handle.cleanup();
      }
    }
    if (fake) await new Promise((resolve) => fake.server.close(resolve));
  });

  it('never answers with the OpenAI key', () => {
    for (const [name, answer] of Object.entries(seen)) {
      assert.ok(!answer.text.includes(FAKE_OPENAI_KEY), `${name} carries the key`);
      assert.ok(!/"apiKey"/.test(answer.text), `${name} names an apiKey field`);
    }
  });

  it('OpenAI: saving the key turns it on and discovers its models on the given endpoint', () => {
    assert.equal(seen.openaiInitial.status, 200);
    assert.equal(seen.openaiInitial.body.configured, false);
    assert.equal(seen.openaiInitial.body.enabled, false);
    assert.equal(seen.openaiInitial.body.model, 'gpt-4o');
    assert.equal(seen.openaiInitial.body.baseUrl, 'https://api.openai.com/v1');

    assert.equal(seen.openaiNoKey.status, 400);
    assert.match(seen.openaiNoKey.body.error, /OpenAI API key is not configured/);

    assert.equal(seen.openaiSave.status, 200, seen.openaiSave.text);
    assert.equal(seen.openaiSave.body.ok, true);
    assert.equal(seen.openaiSave.body.configured, true);
    assert.equal(seen.openaiSave.body.enabled, true);
    assert.equal(seen.openaiSave.body.model, 'gpt-test-route-a');
    assert.equal(seen.openaiSave.body.baseUrl, fake.baseUrl);
    assert.deepEqual(seen.openaiSave.body.models, FAKE_MODELS);
    assert.equal(seen.openaiSave.body.warning, null);
    // The discovery sent the saved key to the endpoint, and nowhere else.
    const discovery = fake.requests.filter((request) => request.url === '/v1/models');
    assert.equal(discovery.length, 1);
    assert.equal(discovery[0].authorization, `Bearer ${FAKE_OPENAI_KEY}`);

    assert.equal(seen.openaiAfterSave.body.configured, true);
    assert.equal(seen.openaiAfterSave.body.enabled, true);
    assert.equal(seen.openaiAfterSave.body.baseUrl, fake.baseUrl);
  });

  it('OpenAI: the catalog offers the models that are on', () => {
    const before = seen.catalogAfterSave.body.providersByModel || {};
    assert.equal(seen.catalogAfterSave.status, 200);
    for (const model of FAKE_MODELS) assert.ok(Object.keys(before).some((key) => key.includes(model)), `${model} in the catalog after the save`);
    assert.equal(seen.openaiPick.status, 200, seen.openaiPick.text);
    const after = Object.keys(seen.catalogAfterPick.body.providersByModel || {});
    assert.ok(after.some((key) => key.includes('gpt-test-route-a')), 'the picked model stays');
    assert.ok(!after.some((key) => key.includes('gpt-test-route-b')), 'the model not picked leaves');
  });

  it('OpenAI: removing the key with no chat on it turns it off', () => {
    assert.equal(seen.openaiRemove.status, 200, seen.openaiRemove.text);
    assert.equal(seen.openaiRemove.body.configured, false);
    assert.equal(seen.openaiRemove.body.enabled, false);
    assert.equal(seen.openaiAfterRemove.body.configured, false);
    assert.equal(seen.openaiAfterRemove.body.enabled, false);
  });

  it('Claude: model, models, attribution and the background limit are saved while it stays off', () => {
    assert.equal(seen.claudeInitial.status, 200);
    assert.equal(seen.claudeInitial.body.enabled, false);
    assert.equal(seen.claudeInitial.body.model, 'claude-sonnet-5');
    assert.deepEqual(seen.claudeInitial.body.availableModels, ['claude-sonnet-5', 'claude-opus-5', 'claude-haiku-4-5']);

    assert.equal(seen.claudeSave.status, 200, seen.claudeSave.text);
    assert.equal(seen.claudeSave.body.enabled, false);
    assert.equal(seen.claudeSave.body.model, 'claude-opus-5');
    assert.equal(seen.claudeSave.body.attributionMode, 'off');
    assert.equal(seen.claudeSave.body.warning, null, 'no discovery while Claude is off');
    assert.deepEqual(seen.claudeSave.body.availableModels, ['claude-opus-5', 'claude-sonnet-5', 'claude-test-route-x']);

    assert.equal(seen.claudePick.status, 200, seen.claudePick.text);
    assert.equal(seen.claudeAfter.body.model, 'claude-opus-5');
    assert.equal(seen.claudeAfter.body.attributionMode, 'off');
    assert.equal(seen.claudeAfter.body.backgroundCommandLimitMinutes, 240);
    // The default model is always on; the pick adds the one ticked.
    assert.deepEqual([...seen.claudeAfter.body.models].sort(), ['claude-opus-5', 'claude-test-route-x']);

    assert.equal(seen.claudeBadMode.status, 400);
  });

  it('Claude Cloud: off, and no login is found in the scratch HOME', () => {
    assert.equal(seen.cloud.status, 200, seen.cloud.text);
    assert.equal(seen.cloud.body.enabled, false);
    assert.equal(seen.cloud.body.token.hasToken, false);
    assert.equal(seen.cloud.body.environments, null);
  });
});
