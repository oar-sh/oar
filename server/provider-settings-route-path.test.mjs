// The provider settings and the relay's app settings reach the routes only
// through the runtime's deps objects, and the route tests pass fakes for them.
// This test starts the real runtime (tests/helpers/runtime-boot.mjs, a scratch
// state root with its own HOME and temp folders, no agent CLI) and calls
// through the settings routes: the OpenAI key saved, its model discovery run
// against a fake /models on this machine, the models picked, the key removed;
// the Claude settings changed while Claude stays off (no SDK query, no CLI);
// the Claude Cloud settings read from the empty scratch HOME, with the Claude
// models that are on; the Cursor, Grok and DeepSeek settings saved while each
// stays off (no discovery, no SDK install, no CLI), with the Cursor and Grok
// allowances and the Cursor dashboard token; the Qwen Image key, workspace,
// region and scope saved and removed (no key test: it would call out); the turn ceiling, the sub-agent
// record retention, the shared-path privacy and the app name. Every key and
// token is obviously fake, and no answer carries one.

import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';

import { listenOnFetchablePort } from '../tests/helpers/fetchable-port.mjs';
import { bootRuntime } from '../tests/helpers/runtime-boot.mjs';

const FAKE_OPENAI_KEY = 'sk-fake-route-path-test';
const FAKE_CURSOR_KEY = 'crsr-fake-route-path-test';
const FAKE_CURSOR_TOKEN = 'fake-cursor-dashboard-token-route-path-test';
const FAKE_DEEPSEEK_KEY = 'sk-fake-deepseek-test';
const FAKE_XAI_KEY = 'xai-fake-grok-route-path-test';
const FAKE_QWEN_KEY = 'fake-qwen-key-route-path-test';
const FAKE_SECRETS = [FAKE_OPENAI_KEY, FAKE_CURSOR_KEY, FAKE_CURSOR_TOKEN, FAKE_DEEPSEEK_KEY, FAKE_XAI_KEY, FAKE_QWEN_KEY];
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

    // Cursor: switched off throughout, so a saved key runs no discovery and
    // installs no SDK.
    seen.cursorInitial = await get('/api/settings/cursor');
    seen.cursorNoKey = await post('/api/settings/cursor', { enabled: true });
    seen.cursorSave = await post('/api/settings/cursor', { apiKey: FAKE_CURSOR_KEY, enabled: false, model: 'composer-test-route' });
    seen.cursorAfterSave = await get('/api/settings/cursor');
    seen.cursorRemove = await post('/api/settings/cursor', { remove: true });
    seen.cursorAfterRemove = await get('/api/settings/cursor');
    seen.cursorAllowanceInitial = await get('/api/settings/cursor-allowance');
    seen.cursorAllowanceSave = await post('/api/settings/cursor-allowance', { cursorModelsUsd: 20, otherModelsUsd: 12.345, resetDay: 9 });
    // The second field is refused, so the first is not written either.
    seen.cursorAllowanceBad = await post('/api/settings/cursor-allowance', { cursorModelsUsd: 1, otherModelsUsd: -1 });
    seen.cursorAllowanceAfter = await get('/api/settings/cursor-allowance');
    seen.cursorTokenInitial = await get('/api/settings/cursor-dashboard-token');
    seen.cursorTokenBad = await post('/api/settings/cursor-dashboard-token', { sessionToken: 'not a cookie value' });
    seen.cursorTokenSave = await post('/api/settings/cursor-dashboard-token', { sessionToken: FAKE_CURSOR_TOKEN });
    seen.cursorTokenAfterSave = await get('/api/settings/cursor-dashboard-token');
    seen.cursorTokenRemove = await post('/api/settings/cursor-dashboard-token', { remove: true });
    seen.cursorTokenAfterRemove = await get('/api/settings/cursor-dashboard-token');

    // Grok: switched off throughout (no ACP handshake, no CLI).
    seen.grokInitial = await get('/api/settings/grok');
    seen.grokSave = await post('/api/settings/grok', {
      enabled: false,
      model: 'grok-test-route',
      models: ['grok-test-route', 'grok-test-route-b', 'grok-test-route-c'],
    });
    seen.grokPick = await post('/api/settings/grok', { enabledModels: ['grok-test-route-c'] });
    seen.grokAfter = await get('/api/settings/grok');
    // The xAI API key, saved and removed while Grok stays off.
    seen.grokKeySave = await post('/api/settings/grok', { apiKey: `  ${FAKE_XAI_KEY}  ` });
    seen.grokAfterKeySave = await get('/api/settings/grok');
    seen.grokKeyRemove = await post('/api/settings/grok', { remove: true });
    seen.grokAfterKeyRemove = await get('/api/settings/grok');
    seen.grokAllowanceInitial = await get('/api/settings/grok-allowance');
    seen.grokAllowanceSave = await post('/api/settings/grok-allowance', { monthlyUsd: 30.456, resetDay: 15 });
    seen.grokAllowanceBad = await post('/api/settings/grok-allowance', { resetDay: 40 });
    seen.grokAllowanceAfter = await get('/api/settings/grok-allowance');

    // DeepSeek: the key saved switched off (no discovery, no SDK install), then removed.
    seen.deepseekInitial = await get('/api/settings/deepseek');
    seen.deepseekSave = await post('/api/settings/deepseek', { apiKey: FAKE_DEEPSEEK_KEY, enabled: false });
    seen.deepseekAfterSave = await get('/api/settings/deepseek');
    seen.deepseekRemove = await post('/api/settings/deepseek', { remove: true });
    seen.deepseekAfterRemove = await get('/api/settings/deepseek');

    // Qwen Image: the key, workspace, region and scope saved, a bad region refused, the key removed.
    seen.qwenInitial = await get('/api/settings/qwen');
    seen.qwenSave = await post('/api/settings/qwen', { apiKey: FAKE_QWEN_KEY, workspaceId: 'ws-example0001', region: 'eu-central-1', scope: 'global' });
    seen.qwenAfterSave = await get('/api/settings/qwen');
    seen.qwenBadRegion = await post('/api/settings/qwen', { region: 'eu-west-1' });
    seen.qwenRemove = await post('/api/settings/qwen', { remove: true });
    seen.qwenAfterRemove = await get('/api/settings/qwen');

    // The relay's app settings.
    seen.ceilingInitial = await get('/api/settings/turn-ceiling');
    seen.ceilingSave = await post('/api/settings/turn-ceiling', { ceilingMinutes: 125 });
    seen.ceilingBad = await post('/api/settings/turn-ceiling', { ceilingMinutes: 'soon' });
    seen.ceilingAfter = await get('/api/settings/turn-ceiling');
    seen.retentionInitial = await get('/api/settings/subagent-record-retention');
    seen.retentionSave = await post('/api/settings/subagent-record-retention', { retentionDays: 14 });
    seen.retentionBad = await post('/api/settings/subagent-record-retention', { retentionDays: 5 });
    seen.retentionAfter = await get('/api/settings/subagent-record-retention');
    seen.privacyInitial = await get('/api/settings/share-path-privacy');
    seen.privacySave = await post('/api/settings/share-path-privacy', { mode: 'hide' });
    seen.privacyBad = await post('/api/settings/share-path-privacy', { mode: 'not-a-mode' });
    seen.privacyAfter = await get('/api/settings/share-path-privacy');
    seen.appNameInitial = await get('/api/settings/pwa-app-name');
    seen.appNameSave = await post('/api/settings/pwa-app-name', { appName: 'Route Test Relay' });
    seen.appNameBad = await post('/api/settings/pwa-app-name', { appName: 'x'.repeat(61) });
    seen.appNameAfter = await get('/api/settings/pwa-app-name');
    seen.appNameClear = await post('/api/settings/pwa-app-name', { appName: '' });
    seen.appNameAfterClear = await get('/api/settings/pwa-app-name');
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

  it('never answers with a key or token', () => {
    for (const [name, answer] of Object.entries(seen)) {
      for (const secret of FAKE_SECRETS) assert.ok(!answer.text.includes(secret), `${name} carries a fake secret`);
      assert.ok(!/"apiKey"/.test(answer.text), `${name} names an apiKey field`);
      assert.ok(!/"sessionToken"/.test(answer.text), `${name} names a sessionToken field`);
    }
  });

  it('OpenAI: saving the key turns it on and discovers its models on the given endpoint', () => {
    assert.equal(seen.openaiInitial.status, 200);
    assert.equal(seen.openaiInitial.body.configured, false);
    assert.equal(seen.openaiInitial.body.enabled, false);
    assert.equal('model' in seen.openaiInitial.body, false, 'no default model');
    assert.equal('imageDefaultModel' in seen.openaiInitial.body, false, 'no image default model');
    assert.equal(seen.openaiInitial.body.baseUrl, 'https://api.openai.com/v1');

    assert.equal(seen.openaiNoKey.status, 400);
    assert.match(seen.openaiNoKey.body.error, /OpenAI API key is not configured/);

    assert.equal(seen.openaiSave.status, 200, seen.openaiSave.text);
    assert.equal(seen.openaiSave.body.ok, true);
    assert.equal(seen.openaiSave.body.configured, true);
    assert.equal(seen.openaiSave.body.enabled, true);
    assert.equal('model' in seen.openaiSave.body, false, 'a posted model is ignored');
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

  it('Claude: models, attribution and the background limit are saved while it stays off; a model is ignored', () => {
    assert.equal(seen.claudeInitial.status, 200);
    assert.equal(seen.claudeInitial.body.enabled, false);
    assert.equal('model' in seen.claudeInitial.body, false, 'no default model');
    assert.deepEqual(seen.claudeInitial.body.availableModels, ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5']);

    assert.equal(seen.claudeSave.status, 200, seen.claudeSave.text);
    assert.equal(seen.claudeSave.body.enabled, false);
    assert.equal('model' in seen.claudeSave.body, false, 'a posted model is ignored');
    assert.equal(seen.claudeSave.body.attributionMode, 'off');
    assert.equal(seen.claudeSave.body.warning, null, 'no discovery while Claude is off');
    assert.deepEqual(seen.claudeSave.body.availableModels, ['claude-opus-5', 'claude-sonnet-5', 'claude-test-route-x']);

    assert.equal(seen.claudePick.status, 200, seen.claudePick.text);
    assert.equal('model' in seen.claudeAfter.body, false);
    assert.equal(seen.claudeAfter.body.attributionMode, 'off');
    assert.equal(seen.claudeAfter.body.backgroundCommandLimitMinutes, 240);
    // Only the model ticked is on: no default model is kept on beside it.
    assert.deepEqual(seen.claudeAfter.body.models, ['claude-test-route-x']);

    assert.equal(seen.claudeBadMode.status, 400);
  });

  it('Claude Cloud: off, and no login is found in the scratch HOME', () => {
    assert.equal(seen.cloud.status, 200, seen.cloud.text);
    assert.equal(seen.cloud.body.enabled, false);
    assert.equal(seen.cloud.body.token.hasToken, false);
    assert.equal(seen.cloud.body.environments, null);
    // The Claude models that are on after the Claude save and pick above, and
    // no cloud default; the one not picked is not offered.
    assert.equal('defaultModel' in seen.cloud.body, false);
    assert.deepEqual(seen.cloud.body.models, seen.claudeAfter.body.models);
    assert.ok(seen.cloud.body.models.includes('claude-test-route-x'));
    assert.ok(!seen.cloud.body.models.includes('claude-sonnet-5'));
  });

  it('Cursor: a key saved while off is stored, not used, and removed', () => {
    assert.equal(seen.cursorInitial.status, 200);
    assert.equal(seen.cursorInitial.body.configured, false);
    assert.equal(seen.cursorInitial.body.enabled, false);
    assert.equal('model' in seen.cursorInitial.body, false, 'no default model');
    assert.deepEqual(seen.cursorInitial.body.availableModels, ['composer-2.5']);

    assert.equal(seen.cursorNoKey.status, 400);
    assert.match(seen.cursorNoKey.body.error, /Cursor API key is not configured/);

    assert.equal(seen.cursorSave.status, 200, seen.cursorSave.text);
    assert.equal(seen.cursorSave.body.configured, true);
    assert.equal(seen.cursorSave.body.enabled, false);
    assert.equal('model' in seen.cursorSave.body, false, 'a posted model is ignored');
    assert.equal(seen.cursorSave.body.warning, null, 'no discovery while Cursor is off');
    assert.equal(seen.cursorAfterSave.body.configured, true);
    assert.equal(seen.cursorAfterSave.body.enabled, false);
    assert.deepEqual(seen.cursorAfterSave.body.availableModels, ['composer-2.5'], 'the posted model is not listed');

    assert.equal(seen.cursorRemove.status, 200, seen.cursorRemove.text);
    assert.equal(seen.cursorRemove.body.configured, false);
    assert.equal(seen.cursorAfterRemove.body.configured, false);
    assert.equal(seen.cursorAfterRemove.body.enabled, false);
    assert.equal('model' in seen.cursorAfterRemove.body, false);
  });

  it('Cursor: the plan allowances are saved together or not at all', () => {
    assert.equal(seen.cursorAllowanceInitial.status, 200);
    assert.equal(seen.cursorAllowanceInitial.body.cursorModelsUsd, null);
    assert.equal(seen.cursorAllowanceInitial.body.otherModelsUsd, null);
    assert.equal(seen.cursorAllowanceSave.status, 200, seen.cursorAllowanceSave.text);
    assert.equal(seen.cursorAllowanceSave.body.cursorModelsUsd, 20);
    assert.equal(seen.cursorAllowanceSave.body.otherModelsUsd, 12.35);
    assert.equal(seen.cursorAllowanceSave.body.resetDay, 9);
    assert.equal(seen.cursorAllowanceBad.status, 400);
    assert.match(seen.cursorAllowanceBad.body.error, /Invalid Other Models allowance/);
    assert.equal(seen.cursorAllowanceAfter.body.cursorModelsUsd, 20);
    assert.equal(seen.cursorAllowanceAfter.body.otherModelsUsd, 12.35);
    assert.equal(seen.cursorAllowanceAfter.body.resetDay, 9);
  });

  it('Cursor: the dashboard token is saved and removed, and only its source is told', () => {
    assert.equal(seen.cursorTokenInitial.status, 200);
    assert.equal(seen.cursorTokenInitial.body.configured, false);
    assert.equal(seen.cursorTokenBad.status, 400);
    assert.equal(seen.cursorTokenSave.status, 200, seen.cursorTokenSave.text);
    assert.equal(seen.cursorTokenSave.body.configured, true);
    assert.equal(seen.cursorTokenAfterSave.body.configured, true);
    assert.equal(seen.cursorTokenAfterSave.body.source, 'manual');
    assert.equal(seen.cursorTokenRemove.status, 200, seen.cursorTokenRemove.text);
    assert.equal(seen.cursorTokenAfterRemove.body.configured, false);
    assert.equal(seen.cursorTokenAfterRemove.body.source, null);
  });

  it('Grok: models and the pick are saved while it stays off; a model is ignored', () => {
    assert.equal(seen.grokInitial.status, 200);
    assert.equal(seen.grokInitial.body.enabled, false);
    assert.equal(seen.grokInitial.body.configured, false);
    assert.equal('model' in seen.grokInitial.body, false, 'no default model');
    assert.deepEqual(seen.grokInitial.body.availableModels, ['grok-4.5']);

    assert.equal(seen.grokSave.status, 200, seen.grokSave.text);
    assert.equal(seen.grokSave.body.enabled, false);
    assert.equal('model' in seen.grokSave.body, false, 'a posted model is ignored');
    assert.equal(seen.grokSave.body.warning, null, 'no discovery while Grok is off');
    assert.deepEqual(seen.grokSave.body.availableModels, ['grok-test-route', 'grok-test-route-b', 'grok-test-route-c']);

    assert.equal(seen.grokPick.status, 200, seen.grokPick.text);
    // Only the model ticked is on: no default model is kept on beside it.
    assert.deepEqual(seen.grokAfter.body.models, ['grok-test-route-c']);
    assert.equal(seen.grokAfter.body.enabled, false);
  });

  it('Grok: an xAI API key is saved and removed, and never sent back', () => {
    assert.equal(seen.grokInitial.body.apiKeyConfigured, false);
    assert.notEqual(seen.grokInitial.body.credentialSource, 'saved');

    assert.equal(seen.grokKeySave.status, 200, seen.grokKeySave.text);
    assert.equal(seen.grokKeySave.body.apiKeyConfigured, true);
    assert.equal(seen.grokKeySave.body.credentialSource, 'saved');
    assert.equal(seen.grokKeySave.body.enabled, false, 'a key save leaves Grok off');
    assert.equal(seen.grokKeySave.body.warning, null, 'no discovery while Grok is off');
    assert.equal(seen.grokAfterKeySave.body.apiKeyConfigured, true);
    assert.equal(seen.grokAfterKeySave.body.credentialSource, 'saved');
    assert.deepEqual(seen.grokAfterKeySave.body.models, ['grok-test-route-c'], 'the models that are on stay');
    for (const answer of [seen.grokKeySave, seen.grokAfterKeySave]) {
      assert.equal(answer.text.includes(FAKE_XAI_KEY), false);
    }

    assert.equal(seen.grokKeyRemove.status, 200, seen.grokKeyRemove.text);
    assert.equal(seen.grokKeyRemove.body.apiKeyConfigured, false);
    assert.equal(seen.grokAfterKeyRemove.body.apiKeyConfigured, false);
    assert.notEqual(seen.grokAfterKeyRemove.body.credentialSource, 'saved');
  });

  it('Grok: the monthly allowance is saved, a bad reset day refused', () => {
    assert.equal(seen.grokAllowanceInitial.status, 200);
    assert.equal(seen.grokAllowanceInitial.body.monthlyUsd, null);
    assert.equal(seen.grokAllowanceSave.status, 200, seen.grokAllowanceSave.text);
    assert.equal(seen.grokAllowanceSave.body.monthlyUsd, 30.46);
    assert.equal(seen.grokAllowanceSave.body.resetDay, 15);
    assert.equal(seen.grokAllowanceBad.status, 400);
    assert.match(seen.grokAllowanceBad.body.error, /Reset day must be between 1 and 31/);
    assert.equal(seen.grokAllowanceAfter.body.monthlyUsd, 30.46);
    assert.equal(seen.grokAllowanceAfter.body.resetDay, 15);
  });

  it('DeepSeek: a key saved while off is stored, not used, and removed', () => {
    assert.equal(seen.deepseekInitial.status, 200);
    assert.equal(seen.deepseekInitial.body.configured, false);
    assert.equal(seen.deepseekInitial.body.enabled, false);
    assert.equal(seen.deepseekSave.status, 200, seen.deepseekSave.text);
    assert.equal(seen.deepseekSave.body.configured, true);
    assert.equal(seen.deepseekSave.body.enabled, false);
    assert.equal(seen.deepseekSave.body.warning, null, 'no discovery while DeepSeek is off');
    assert.equal(seen.deepseekAfterSave.body.configured, true);
    assert.equal(seen.deepseekAfterSave.body.enabled, false);
    assert.equal(seen.deepseekRemove.status, 200, seen.deepseekRemove.text);
    assert.equal(seen.deepseekAfterRemove.body.configured, false);
  });

  it('Qwen Image: the key, workspace, region and scope round-trip; GET says configured, never the key', () => {
    assert.equal(seen.qwenInitial.status, 200, seen.qwenInitial.text);
    assert.equal(seen.qwenInitial.body.configured, false);
    assert.equal(seen.qwenInitial.body.keyStatus, 'not set');
    assert.equal(seen.qwenInitial.body.region, 'ap-southeast-1');
    assert.equal(seen.qwenInitial.body.scope, 'international');
    assert.equal(seen.qwenSave.status, 200, seen.qwenSave.text);
    assert.equal(seen.qwenAfterSave.body.configured, true);
    assert.equal(seen.qwenAfterSave.body.keyStatus, 'configured');
    assert.equal(seen.qwenAfterSave.body.workspaceId, 'ws-example0001');
    assert.equal(seen.qwenAfterSave.body.region, 'eu-central-1');
    assert.equal(seen.qwenAfterSave.body.scope, 'global');
    assert.equal(seen.qwenAfterSave.body.enabled, false);
    assert.equal(seen.qwenBadRegion.status, 400);
    for (const id of ['ap-southeast-1', 'us-east-1', 'cn-beijing', 'cn-hongkong', 'eu-central-1', 'ap-northeast-1']) {
      assert.ok(seen.qwenBadRegion.body.error.includes(id), `${id} named`);
    }
    assert.equal(seen.qwenRemove.status, 200, seen.qwenRemove.text);
    assert.equal(seen.qwenAfterRemove.body.configured, false);
    assert.equal(seen.qwenAfterRemove.body.workspaceId, 'ws-example0001', 'the workspace stays');
  });

  it('app settings: the turn ceiling, the record retention, the path privacy and the app name', () => {
    assert.equal(seen.ceilingInitial.status, 200);
    assert.equal(seen.ceilingInitial.body.ceilingMinutes, 60);
    assert.equal(seen.ceilingSave.status, 200, seen.ceilingSave.text);
    assert.equal(seen.ceilingSave.body.ceilingMinutes, 125);
    assert.equal(seen.ceilingBad.status, 400);
    assert.equal(seen.ceilingAfter.body.ceilingMinutes, 125);

    assert.equal(seen.retentionInitial.status, 200);
    assert.equal(seen.retentionInitial.body.retentionDays, 90);
    assert.equal(seen.retentionSave.status, 200, seen.retentionSave.text);
    assert.equal(seen.retentionSave.body.retentionDays, 14);
    assert.equal(seen.retentionBad.status, 400);
    assert.equal(seen.retentionAfter.body.retentionDays, 14);

    assert.equal(seen.privacyInitial.status, 200);
    assert.equal(seen.privacyInitial.body.mode, 'filename');
    assert.equal(seen.privacySave.status, 200, seen.privacySave.text);
    assert.equal(seen.privacySave.body.mode, 'hide');
    assert.equal(seen.privacyBad.status, 400);
    assert.equal(seen.privacyAfter.body.mode, 'hide');

    assert.equal(seen.appNameInitial.status, 200);
    assert.equal(seen.appNameInitial.body.appName, '');
    assert.equal(seen.appNameSave.status, 200, seen.appNameSave.text);
    assert.equal(seen.appNameSave.body.appName, 'Route Test Relay');
    assert.equal(seen.appNameBad.status, 400);
    assert.equal(seen.appNameAfter.body.appName, 'Route Test Relay');
    assert.equal(seen.appNameClear.status, 200, seen.appNameClear.text);
    assert.equal(seen.appNameAfterClear.body.appName, '');
  });
});
