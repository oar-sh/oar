import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import { registerSessionsRoutes } from './sessions-routes.mjs';
import { createGrokProviderSettings } from '../services/grok-provider-settings.mjs';
import { createProviderModelStateStore } from '../services/provider-model-state.mjs';

// The saved xAI API key through the real Grok settings and the real routes:
// no answer, broadcast or console line carries it, also when the model
// discovery fails with an error that quotes it. Every key here is fake, and
// no Grok CLI runs: the CLI named is a path that is not there.

const SAVED_KEY = 'xai-test-0000000000000000';
const ENV_KEY = 'xai-test-env-1111111111111111';

function createHarness({ env = {} } = {}) {
  const table = new Map();
  const readAppSettingValue = (key) => table.get(key) ?? '';
  const writeSetting = (key, value) => table.set(key, String(value));
  const stmts = {
    upsertAppSetting: { run: (key, value) => writeSetting(key, value) },
    deleteAppSetting: { run: (key) => table.delete(key) },
  };
  const grok = createGrokProviderSettings({
    readAppSettingValue,
    stmts,
    db: { transaction: (fn) => fn },
    providerModelState: createProviderModelStateStore({ readSetting: readAppSettingValue, writeSetting }),
    planUsageService: {},
    noteSavedSetting: () => {},
    env,
    readCliAuthKey: () => null,
  });
  const routes = new Map();
  const register = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  const app = { get: register('GET'), post: register('POST'), patch: register('PATCH'), put: register('PUT'), delete: register('DELETE') };
  const events = [];
  registerSessionsRoutes(app, {
    auth: (_req, _res, next) => next(),
    io: { emit: (event, payload) => events.push({ event, payload }) },
    db: { prepare: () => ({ run() {}, get: () => null, all: () => [] }), transaction: (fn) => (...args) => fn(...args) },
    stmts,
    getModelCatalogState: () => ({ models: [], reasoningByModel: {}, providersByModel: {}, modelMetadataByModel: {} }),
    getGrokProviderSettings: grok.getGrokProviderSettings,
    setGrokProviderSettings: grok.setGrokProviderSettings,
    refreshGrokProviderModels: grok.refreshGrokProviderModels,
  });
  const call = async (method, routePath, body) => {
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await routes.get(`${method} ${routePath}`)({ headers: {}, query: {}, params: {}, body }, res);
    return captured;
  };
  return { call, events, table, grok };
}

// Runs fn with the console's lines collected, and GROK_CLI_COMMAND pointing
// at a CLI that is not there, in a folder named after the keys: the spawn
// error the discovery gets quotes that path, and so the keys.
async function withMissingCliAndConsole(keys, fn) {
  const saved = { GROK_CLI_COMMAND: process.env.GROK_CLI_COMMAND, GROK_COMMAND: process.env.GROK_COMMAND };
  const lines = [];
  const originals = {};
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    originals[name] = console[name];
    console[name] = (...args) => { lines.push(args.map(String).join(' ')); };
  }
  process.env.GROK_CLI_COMMAND = path.join(os.tmpdir(), 'oar-test-no-such-grok', ...keys, 'grok');
  delete process.env.GROK_COMMAND;
  try {
    return await fn(lines);
  } finally {
    Object.assign(console, originals);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test('saving an xAI key: no answer, broadcast or console line carries it, the discovery failure included', async () => {
  const { call, events, grok } = createHarness({ env: { XAI_API_KEY: ENV_KEY } });
  // While the key is saved, the CLI may hold both keys and quote either.
  const savedStep = await withMissingCliAndConsole([SAVED_KEY, ENV_KEY], async (lines) => {
    const saved = await call('POST', '/api/settings/grok', { enabled: true, apiKey: `  ${SAVED_KEY}  ` });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(grok.readGrokApiKey(), SAVED_KEY, 'stored, trimmed');
    assert.equal(saved.body.apiKeyConfigured, true);
    assert.equal(saved.body.credentialSource, 'saved');
    // The new key starts a discovery, which fails on the missing CLI.
    assert.match(String(saved.body.warning), /^Grok model discovery failed: /);
    assert.match(String(saved.body.warning), /\[redacted\]/, 'the error quoted the keys, and they were cut out');
    const read = await call('GET', '/api/settings/grok');
    return { saved, read, lines };
  });
  // Removing the key starts another discovery. The removed key no longer
  // reaches the CLI, so that one can quote only XAI_API_KEY.
  const removedStep = await withMissingCliAndConsole([ENV_KEY], async (lines) => {
    const removed = await call('POST', '/api/settings/grok', { remove: true });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(removed.body.apiKeyConfigured, false);
    assert.equal(removed.body.credentialSource, 'env');
    assert.match(String(removed.body.warning), /\[redacted\]/, 'the error quoted XAI_API_KEY, and it was cut out');
    return { removed, lines };
  });

  const everything = JSON.stringify({ savedStep, removedStep, events });
  assert.ok(events.some((entry) => entry.event === 'grok_settings_updated'), 'the settings were broadcast');
  for (const key of [SAVED_KEY, ENV_KEY]) assert.equal(everything.includes(key), false, 'a key got out');
  assert.doesNotMatch(everything, /"apiKey"/);
});

test('a refused xAI key is not echoed in the error, nor stored', async () => {
  const { call, table } = createHarness();
  for (const apiKey of ['xai-te', 'xai-test 0000000000000000', `${SAVED_KEY}\u00e9`]) {
    const refused = await call('POST', '/api/settings/grok', { apiKey });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, 'The xAI API key has an invalid format');
    assert.equal(JSON.stringify(refused.body).includes(apiKey), false);
  }
  const notText = await call('POST', '/api/settings/grok', { apiKey: 12345678 });
  assert.equal(notText.status, 400);
  assert.equal(notText.body.error, 'apiKey must be a string');
  assert.equal(table.has('grok_api_key'), false);
});
