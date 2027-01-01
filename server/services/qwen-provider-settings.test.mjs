// The Qwen Image settings (provider `qwen`): the service on an in-memory
// settings table, and its routes over a loopback socket behind a stand-in
// `auth`. The key test's fetch is a fake: no test calls Model Studio. Every
// key and workspace id is obviously fake, and no answer may carry the key.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';
import { QWEN_REGION_IDS } from '../../shared/qwen-image.mjs';
import { INTERNAL_API_ROUTES, PERSON_ONLY_ROUTES, ROUTE_ACCESS, routePolicyFor } from '../../shared/relay-route-policy.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { registerQwenSettingsRoutes } from '../routes/qwen-settings-routes.mjs';
import {
  QWEN_API_KEY_SETTING_KEY,
  QWEN_KEY_TEST_TASK_ID,
  QWEN_SETTING_KEYS,
  createQwenProviderSettings,
  createQwenSettingsService,
  parseQwenSettingsUpdate,
} from './qwen-provider-settings.mjs';
import { SAVED_PROVIDER_KEY_SETTINGS, createWorkerPostRedaction } from './worker-secret-redaction.mjs';

const FAKE_KEY = 'fake-qwen-key-settings-test-0000';
const OTHER_FAKE_KEY = 'fake-qwen-key-settings-test-1111';
const WORKSPACE = 'ws-example0001';

function memorySettings(initial = {}) {
  const table = new Map(Object.entries(initial));
  return {
    table,
    readSetting: (key) => table.get(key) ?? '',
    writeSetting: (key, value) => table.set(key, String(value)),
    deleteSetting: (key) => table.delete(key),
  };
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, type: 'basic', json: async () => body, body: null };
}

function makeService({ initial, fetchImpl } = {}) {
  const store = memorySettings(initial);
  const calls = [];
  const service = createQwenSettingsService({
    ...store,
    fetchImpl: async (url, opts) => {
      calls.push({ url: String(url), opts });
      return fetchImpl ? fetchImpl(url, opts) : jsonResponse(200, { output: { task_status: 'UNKNOWN' } });
    },
  });
  return { service, store, calls };
}

const saved = (store) => Object.fromEntries(store.table);

test('the defaults: Singapore, International, off, no key', () => {
  const { service } = makeService();
  const described = service.describe();
  assert.equal(described.provider, 'qwen');
  assert.equal(described.label, 'Qwen Image');
  assert.equal(described.configured, false);
  assert.equal(described.keyStatus, 'not set');
  assert.equal(described.enabled, false);
  assert.equal(described.region, 'ap-southeast-1');
  assert.equal(described.scope, 'international');
  assert.equal(described.host, null);
  assert.deepEqual(described.regions.map((region) => region.id), QWEN_REGION_IDS);
  assert.equal(described.frankfurtNote, 'Frankfurt runs under the Global scope; it is not an EU-only option.'); // i18n-ignore: the relay's own constant (shared/qwen-image.mjs), not a catalog text
  assert.equal('apiKey' in described, false);
});

test('saving the key, workspace, region and scope round-trips into app_settings; describe shows configured and no key', () => {
  const { service, store } = makeService();
  const result = service.update(parseQwenSettingsUpdate({ apiKey: `  ${FAKE_KEY}  `, workspaceId: 'WS-Example0001', region: 'cn-hongkong', scope: 'global' }));
  assert.equal(result.ok, true);
  assert.equal(result.keyChanged, true);
  assert.deepEqual(saved(store), {
    [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY,
    [QWEN_SETTING_KEYS.workspaceId]: WORKSPACE,
    [QWEN_SETTING_KEYS.region]: 'cn-hongkong',
    [QWEN_SETTING_KEYS.scope]: 'global',
    [QWEN_SETTING_KEYS.enabled]: 'false',
  });
  const described = service.describe();
  assert.equal(described.configured, true);
  assert.equal(described.keyStatus, 'configured');
  assert.equal(described.workspaceId, WORKSPACE);
  assert.equal(described.region, 'cn-hongkong');
  assert.equal(described.scope, 'global');
  assert.equal(described.host, `https://${WORKSPACE}.cn-hongkong.maas.aliyuncs.com`);
  assert.ok(!JSON.stringify(described).includes(FAKE_KEY));
  assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
  // The relay's own read has the key.
  assert.equal(service.getSettings().apiKey, FAKE_KEY);
});

test('the app_settings keys are the plan\'s', () => {
  assert.deepEqual(QWEN_SETTING_KEYS, {
    enabled: 'qwen_enabled',
    apiKey: 'qwen_api_key',
    region: 'qwen_region',
    scope: 'qwen_scope',
    workspaceId: 'qwen_workspace_id',
  });
});

test('an unknown region is refused with the six region ids, and nothing is written', () => {
  const parsed = parseQwenSettingsUpdate({ apiKey: FAKE_KEY, region: 'eu-west-1' });
  assert.equal(parsed.ok, false);
  for (const id of QWEN_REGION_IDS) assert.ok(parsed.error.includes(id), `${id} named`);
  const { service, store } = makeService();
  assert.equal(service.update(parsed).ok, false);
  assert.equal(store.table.size, 0);
});

test('a scope the region does not offer is refused before any write; a region change alone moves to an offered scope', () => {
  const { service, store } = makeService({ initial: { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY } });
  const refused = service.update(parseQwenSettingsUpdate({ region: 'eu-central-1', scope: 'international', workspaceId: WORKSPACE }));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /does not offer the scope/);
  assert.deepEqual(saved(store), { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY });

  assert.equal(service.update(parseQwenSettingsUpdate({ region: 'eu-central-1' })).ok, true);
  assert.equal(service.describe().scope, 'global');
  assert.equal(service.update(parseQwenSettingsUpdate({ region: 'cn-beijing' })).ok, true);
  assert.equal(service.describe().scope, 'china');
  // Back to Singapore: China is not offered there, International is its first.
  assert.equal(service.update(parseQwenSettingsUpdate({ region: 'ap-southeast-1' })).ok, true);
  assert.equal(service.describe().scope, 'international');
});

test('the switch needs a key and a workspace id; removing the key switches it off and keeps the rest', () => {
  const { service, store } = makeService();
  const early = service.update(parseQwenSettingsUpdate({ enabled: true }));
  assert.equal(early.ok, false);
  assert.equal(early.code, 'qwen-not-ready');
  service.update(parseQwenSettingsUpdate({ apiKey: FAKE_KEY }));
  assert.equal(service.update(parseQwenSettingsUpdate({ enabled: true })).ok, false, 'no workspace yet');
  service.update(parseQwenSettingsUpdate({ workspaceId: WORKSPACE }));
  assert.equal(service.update(parseQwenSettingsUpdate({ enabled: true })).settings.enabled, true);
  assert.equal(service.resolveImageSettings().ok, true);
  assert.equal(service.resolveImageSettings().settings.host, `https://${WORKSPACE}.ap-southeast-1.maas.aliyuncs.com`);

  const removed = service.update(parseQwenSettingsUpdate({ remove: true, apiKey: OTHER_FAKE_KEY }));
  assert.equal(removed.ok, true);
  assert.equal(removed.keyChanged, true);
  assert.equal(removed.settings.configured, false);
  assert.equal(removed.settings.enabled, false);
  assert.equal(store.table.has(QWEN_SETTING_KEYS.apiKey), false, 'remove wins over a key in the same post');
  assert.equal(store.table.get(QWEN_SETTING_KEYS.workspaceId), WORKSPACE);
  assert.equal(service.resolveImageSettings().code, 'IMAGE_PROVIDER_NOT_CONFIGURED');
});

test('clearing the workspace id switches it off', () => {
  const { service } = makeService({ initial: { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY, [QWEN_SETTING_KEYS.workspaceId]: WORKSPACE, [QWEN_SETTING_KEYS.enabled]: 'true' } });
  assert.equal(service.describe().enabled, true);
  const result = service.update(parseQwenSettingsUpdate({ workspaceId: null }));
  assert.equal(result.ok, true);
  assert.equal(result.settings.enabled, false);
  assert.equal(result.settings.workspaceId, '');
});

test('bad inputs are refused without quoting the key', () => {
  assert.equal(parseQwenSettingsUpdate({}).ok, false);
  assert.equal(parseQwenSettingsUpdate(null).ok, false);
  assert.equal(parseQwenSettingsUpdate({ apiKey: 42 }).ok, false);
  const short = parseQwenSettingsUpdate({ apiKey: 'sk-1' });
  assert.equal(short.ok, false);
  const spaced = parseQwenSettingsUpdate({ apiKey: 'fake qwen key with spaces' });
  assert.equal(spaced.ok, false);
  assert.ok(!spaced.error.includes('fake qwen'));
  assert.equal(parseQwenSettingsUpdate({ enabled: 'yes' }).ok, false);
  assert.equal(parseQwenSettingsUpdate({ workspaceId: 'ws.example' }).ok, false);
  assert.equal(parseQwenSettingsUpdate({ scope: 3 }).ok, false);
  const listRegion = parseQwenSettingsUpdate({ region: ['eu-central-1'] });
  assert.equal(listRegion.ok, false);
  assert.equal(listRegion.error, 'region must be a string');
  assert.equal(parseQwenSettingsUpdate({ region: 42 }).ok, false);
  assert.equal(parseQwenSettingsUpdate({ scope: ['global'] }).ok, false);
});

test('Test key: a GET of a task id that cannot exist on the workspace host, with the key', async () => {
  const { service, calls } = makeService({ initial: { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY, [QWEN_SETTING_KEYS.workspaceId]: WORKSPACE, [QWEN_SETTING_KEYS.region]: 'eu-central-1' } });
  const result = await service.testKey();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://${WORKSPACE}.eu-central-1.maas.aliyuncs.com/api/v1/tasks/${QWEN_KEY_TEST_TASK_ID}`);
  assert.equal(calls[0].opts.method, 'GET');
  assert.equal(calls[0].opts.headers.authorization, `Bearer ${FAKE_KEY}`);
  assert.equal(calls[0].opts.redirect, 'manual');
  assert.equal(result.ok, true);
  assert.equal(result.verdict, 'accepted');
  assert.equal(result.probe, 'unconfirmed');
});

test('Test key: InvalidApiKey means a bad key; another JSON answer below 500 means it works; a 5xx or a non-JSON body is unclear', async () => {
  const bad = makeService({
    initial: { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY, [QWEN_SETTING_KEYS.workspaceId]: WORKSPACE },
    fetchImpl: async () => jsonResponse(401, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' }),
  });
  const refused = await bad.service.testKey();
  assert.equal(refused.ok, false);
  assert.equal(refused.verdict, 'invalid-key');
  assert.equal(refused.status, 401);

  const initial = { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY, [QWEN_SETTING_KEYS.workspaceId]: WORKSPACE };
  for (const [status, body] of [[404, { code: 'InvalidParameter', message: 'task not found' }], [400, { code: 'InvalidParameter' }]]) {
    const answer = await makeService({ initial, fetchImpl: async () => jsonResponse(status, body) }).service.testKey();
    assert.equal(answer.ok, true, `HTTP ${status}`);
    assert.equal(answer.verdict, 'accepted');
    assert.equal(answer.status, status);
    assert.equal(answer.code, 'InvalidParameter');
  }

  const htmlPage = {
    status: 502, ok: false, type: 'basic', body: null,
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
  };
  for (const [label, response] of [
    ['a 500 with a code', jsonResponse(500, { code: 'InternalError' })],
    ['a 503 without a body', jsonResponse(503, null)],
    ['an HTML error page', htmlPage],
    ['a 400 without a body', jsonResponse(400, null)],
    ['a 200 with a JSON string', jsonResponse(200, 'ok')],
  ]) {
    const answer = await makeService({ initial, fetchImpl: async () => response }).service.testKey();
    assert.equal(answer.ok, false, label);
    assert.equal(answer.verdict, 'unclear', label);
    assert.equal(answer.probe, 'unconfirmed', label);
    assert.match(answer.error, /could not be checked/, label);
  }
});

test('Test key: the remote code is capped to 64 safe characters and never carries the key', async () => {
  const initial = { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY, [QWEN_SETTING_KEYS.workspaceId]: WORKSPACE };
  const run = (body, status = 404) => makeService({ initial, fetchImpl: async () => jsonResponse(status, body) }).service.testKey();

  const echoed = await run({ code: `NotFound-${FAKE_KEY}`, message: `no task for ${FAKE_KEY}` });
  assert.equal(echoed.verdict, 'accepted');
  assert.equal(echoed.code, null);
  assert.ok(!JSON.stringify(echoed).includes(FAKE_KEY), 'no field carries the key');

  const spaced = await run({ code: `Bad code ${FAKE_KEY}` });
  assert.equal(spaced.code, null);
  assert.ok(!JSON.stringify(spaced).includes(FAKE_KEY));

  const failing = await run({ code: `Err${FAKE_KEY}` }, 500);
  assert.equal(failing.verdict, 'unclear');
  assert.ok(!JSON.stringify(failing).includes(FAKE_KEY));

  assert.equal((await run({ code: 'A'.repeat(65) })).code, null, 'longer than 64');
  assert.equal((await run({ code: 'A'.repeat(64) })).code, 'A'.repeat(64));
  assert.equal((await run({ code: '<script>' })).code, null, 'unsafe characters');
  assert.equal((await run({ code: { nested: true } })).code, null, 'not a string');
  assert.equal((await run({ output: { code: 'Task.NotFound' } })).code, 'Task.NotFound');
});

test('Test key: no answer, a redirect, a timeout, or nothing saved; no error carries the key', async () => {
  const initial = { [QWEN_SETTING_KEYS.apiKey]: FAKE_KEY, [QWEN_SETTING_KEYS.workspaceId]: WORKSPACE };
  const unreachable = await makeService({ initial, fetchImpl: async () => { throw new Error(`getaddrinfo ENOTFOUND (sent ${FAKE_KEY})`); } }).service.testKey();
  assert.equal(unreachable.verdict, 'unreachable');
  assert.ok(!unreachable.error.includes(FAKE_KEY));

  const redirected = await makeService({ initial, fetchImpl: async () => jsonResponse(302, null) }).service.testKey();
  assert.equal(redirected.ok, false);
  assert.equal(redirected.verdict, 'redirect');

  const slow = makeService({
    initial,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted')))),
  });
  const timedOut = await slow.service.testKey({ timeoutMs: 10 });
  assert.equal(timedOut.verdict, 'unreachable');
  assert.match(timedOut.error, /did not answer in time/);

  const empty = makeService();
  const notReady = await empty.service.testKey();
  assert.equal(notReady.verdict, 'not-ready');
  assert.equal(empty.calls.length, 0);
});

test('the key is redacted from worker posts (qwen_api_key is a registered provider key)', () => {
  assert.ok(SAVED_PROVIDER_KEY_SETTINGS.some((entry) => entry.provider === 'qwen' && entry.settingKey === QWEN_API_KEY_SETTING_KEY));
  const store = memorySettings({ [QWEN_API_KEY_SETTING_KEY]: FAKE_KEY });
  const redaction = createWorkerPostRedaction({ readSetting: store.readSetting, log: () => {} });
  const req = { method: 'POST', path: '/api/response', headers: { 'x-relay-session-id': 's1' }, body: { text: `the key is ${FAKE_KEY}` } };
  redaction(req, null, () => {});
  assert.equal(req.body.text, 'the key is [redacted]');
});

test('the relay wiring writes the app_settings table and notes the key with the worker-post redaction', () => {
  const rows = new Map();
  const noted = [];
  const service = createQwenProviderSettings({
    readAppSettingValue: (key) => rows.get(key) ?? '',
    stmts: {
      upsertAppSetting: { run: (key, value) => rows.set(key, value) },
      deleteAppSetting: { run: (key) => rows.delete(key) },
    },
    workerPostRedaction: { noteSavedSetting: (key, value) => noted.push([key, value]) },
  });
  service.update(parseQwenSettingsUpdate({ apiKey: FAKE_KEY }));
  assert.equal(rows.get('qwen_api_key'), FAKE_KEY);
  assert.deepEqual(noted.find(([key]) => key === 'qwen_api_key'), ['qwen_api_key', FAKE_KEY]);
});

async function startApp(t, service, redact, { principal = { kind: 'owner' } } = {}) {
  const app = express();
  app.use(express.json());
  const emitted = [];
  const auth = (req, _res, next) => { if (principal) tagPrincipal(req, principal); next(); };
  registerQwenSettingsRoutes(app, { auth, io: { emit: (...args) => emitted.push(args) }, qwenSettingsService: service, ...(redact ? { redact } : {}) });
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
  return { call, emitted };
}

test('routes: save, read back, a bad region, Test key; no answer carries the key', async (t) => {
  const { service, calls } = makeService({ fetchImpl: async () => jsonResponse(401, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' }) });
  const { call, emitted } = await startApp(t, service);
  const answers = [];
  const keep = (answer) => { answers.push(answer); return answer; };

  const initial = keep(await call('GET', '/api/settings/qwen'));
  assert.equal(initial.status, 200);
  assert.equal(initial.body.configured, false);
  assert.equal(initial.body.keyStatus, 'not set');

  const saveResult = keep(await call('POST', '/api/settings/qwen', { apiKey: FAKE_KEY, workspaceId: WORKSPACE, region: 'ap-northeast-1', scope: 'global', enabled: true }));
  assert.equal(saveResult.status, 200, saveResult.text);
  assert.equal(saveResult.body.ok, true);
  assert.equal(saveResult.body.enabled, true);
  assert.equal(emitted[0][0], 'qwen_settings_updated');

  const after = keep(await call('GET', '/api/settings/qwen'));
  assert.equal(after.body.configured, true);
  assert.equal(after.body.keyStatus, 'configured');
  assert.equal(after.body.workspaceId, WORKSPACE);
  assert.equal(after.body.region, 'ap-northeast-1');
  assert.equal(after.body.scope, 'global');

  const badRegion = keep(await call('POST', '/api/settings/qwen', { region: 'mars-1' }));
  assert.equal(badRegion.status, 400);
  for (const id of QWEN_REGION_IDS) assert.ok(badRegion.body.error.includes(id));

  const tested = keep(await call('POST', '/api/settings/qwen/test', {}));
  assert.equal(tested.status, 200);
  assert.equal(tested.body.ok, false);
  assert.equal(tested.body.verdict, 'invalid-key');
  assert.equal(calls.length, 1);

  const removed = keep(await call('POST', '/api/settings/qwen', { remove: true }));
  assert.equal(removed.body.configured, false);
  const notReady = keep(await call('POST', '/api/settings/qwen/test', {}));
  assert.equal(notReady.status, 400);

  for (const answer of answers) {
    assert.ok(!answer.text.includes(FAKE_KEY), 'no answer carries the key');
    assert.ok(!/"apiKey"/.test(answer.text), 'no answer names an apiKey field');
  }
  for (const [, payload] of emitted) assert.ok(!JSON.stringify(payload).includes(FAKE_KEY));
});

test('routes: Test key redacts every string field of the verdict', async (t) => {
  const leaky = {
    describe: () => ({}),
    testKey: async () => ({ ok: true, verdict: 'accepted', status: 404, code: `Code-${FAKE_KEY}`, error: null, note: `saw ${FAKE_KEY}`, probe: 'unconfirmed' }),
  };
  const { call } = await startApp(t, leaky, (text) => String(text).split(FAKE_KEY).join('[redacted]'));
  const tested = await call('POST', '/api/settings/qwen/test', {});
  assert.equal(tested.status, 200);
  assert.ok(!tested.text.includes(FAKE_KEY), tested.text);
  assert.equal(tested.body.code, 'Code-[redacted]');
  assert.equal(tested.body.note, 'saw [redacted]');
  assert.equal(tested.body.error, null);
});

test('routes: a relay without the service answers 501', async (t) => {
  const { call } = await startApp(t, null);
  assert.equal((await call('GET', '/api/settings/qwen')).status, 501);
  assert.equal((await call('POST', '/api/settings/qwen', { region: 'us-east-1' })).status, 501);
});

test('route policy: the POSTs are the person\'s; an agent and a paired relay may read the settings (a paired relay only whether it is on)', () => {
  for (const path of ['/api/settings/qwen', '/api/settings/qwen/test']) {
    assert.ok(PERSON_ONLY_ROUTES.includes(`POST ${path}`), `POST ${path} person-only`);
    assert.equal(routePolicyFor('POST', path).agent, ROUTE_ACCESS.deny);
  }
  const read = routePolicyFor('GET', '/api/settings/qwen');
  assert.equal(read.agent, ROUTE_ACCESS.allow);
  assert.equal(read.peer, ROUTE_ACCESS.allow);
  assert.ok(INTERNAL_API_ROUTES.includes('GET /api/settings/qwen'), 'relay_info on this relay (the loopback) reads it');
  assert.equal(INTERNAL_API_ROUTES.includes('POST /api/settings/qwen'), false);
});

test('routes: an agent token and a paired relay read whether Qwen Image is on, never the workspace, region, scope, host or cap', async (t) => {
  for (const principal of [{ kind: 'agent', conversationId: 'conv-example-1' }, { kind: 'peer', entryId: 'entry-1', relayId: 'relay-peer-1', epoch: 1 }, null]) {
    const { service } = makeService();
    assert.equal(service.update(parseQwenSettingsUpdate({ apiKey: FAKE_KEY, workspaceId: 'ws-example-2', region: 'ap-southeast-1', enabled: true })).ok, true);
    const { call } = await startApp(t, service, undefined, { principal });
    const read = await call('GET', '/api/settings/qwen');
    assert.equal(read.status, 200);
    assert.deepEqual(Object.keys(read.body).sort(), ['configured', 'enabled', 'label', 'provider', 'ready'], principal?.kind || 'untagged');
    for (const secret of [FAKE_KEY, 'ws-example-2', 'ap-southeast-1', 'workspaceId', 'region', 'scope', 'host', 'cap']) {
      assert.equal(read.text.includes(secret), false, `${principal?.kind || 'untagged'}: ${secret}`);
    }
  }
});

test('routes: a paired relay reads whether Qwen Image is on, never the workspace, region, scope or host', async (t) => {
  const { service } = makeService();
  assert.equal(service.update(parseQwenSettingsUpdate({ apiKey: FAKE_KEY, workspaceId: 'ws-example-1', region: 'ap-southeast-1', enabled: true })).ok, true);
  const { call } = await startApp(t, service, undefined, { principal: { kind: 'peer', entryId: 'entry-1', relayId: 'relay-peer-1', epoch: 1 } });
  const read = await call('GET', '/api/settings/qwen');
  assert.equal(read.status, 200);
  assert.deepEqual(read.body, { provider: 'qwen', label: read.body.label, configured: true, ready: true, enabled: true });
  assert.equal(typeof read.body.label, 'string');
  for (const secret of [FAKE_KEY, 'ws-example-1', 'ap-southeast-1', 'maas.aliyuncs.com']) assert.equal(read.text.includes(secret), false, secret);
});
