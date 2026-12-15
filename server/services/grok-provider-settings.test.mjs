'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import { GROK_API_KEY_SETTING_KEY, createGrokProviderSettings, grokSettingsPayload } from './grok-provider-settings.mjs';
import { createProviderModelStateStore } from './provider-model-state.mjs';

const SAVED_KEY = 'xai-test-saved-3333333333333333';
const OTHER_KEY = 'xai-test-other-4444444444444444';
const ENV_KEY = 'xai-test-env-5555555555555555';

function makeGrokSettings({ env = {}, cliAuthKey = null } = {}) {
  const table = new Map();
  const noted = [];
  const readAppSettingValue = (key) => table.get(key) ?? '';
  const writeSetting = (key, value) => table.set(key, String(value));
  const stmts = {
    upsertAppSetting: { run: (key, value) => writeSetting(key, value) },
    deleteAppSetting: { run: (key) => table.delete(key) },
  };
  const settings = createGrokProviderSettings({
    readAppSettingValue,
    stmts,
    db: { transaction: (fn) => fn },
    providerModelState: createProviderModelStateStore({ readSetting: readAppSettingValue, writeSetting }),
    planUsageService: {},
    noteSavedSetting: (key, value) => noted.push([key, value]),
    env,
    readCliAuthKey: () => cliAuthKey,
  });
  return { settings, table, noted };
}

test('a saved xAI key is stored, noted for redaction and reported as configured, never returned', () => {
  const { settings, table, noted } = makeGrokSettings();
  assert.equal(settings.getGrokProviderSettings().apiKeyConfigured, false);

  const result = settings.setGrokProviderSettings({ apiKey: `  ${SAVED_KEY}\n` });
  assert.equal(result.ok, true);
  assert.equal(result.keyChanged, true);
  assert.equal(result.apiKeyConfigured, true);
  assert.equal(result.credentialSource, 'saved');
  assert.equal(table.get(GROK_API_KEY_SETTING_KEY), SAVED_KEY, 'stored trimmed');
  assert.deepEqual(noted, [[GROK_API_KEY_SETTING_KEY, SAVED_KEY]]);
  assert.equal(settings.readGrokApiKey(), SAVED_KEY);

  // Neither the setter's answer nor the settings carry the key.
  assert.equal(JSON.stringify(result).includes(SAVED_KEY), false);
  assert.equal(JSON.stringify(settings.getGrokProviderSettings()).includes(SAVED_KEY), false);
});

test('saving the same key again changes nothing; another key replaces it', () => {
  const { settings, noted } = makeGrokSettings();
  settings.setGrokProviderSettings({ apiKey: SAVED_KEY });
  assert.equal(settings.setGrokProviderSettings({ apiKey: SAVED_KEY }).keyChanged, false);
  const replaced = settings.setGrokProviderSettings({ apiKey: OTHER_KEY });
  assert.equal(replaced.keyChanged, true);
  assert.equal(settings.readGrokApiKey(), OTHER_KEY);
  assert.deepEqual(noted.map(([, value]) => value), [SAVED_KEY, OTHER_KEY]);
});

test('remove clears the saved key; removing none is no change', () => {
  const { settings, table } = makeGrokSettings();
  assert.equal(settings.setGrokProviderSettings({ remove: true }).keyChanged, false);
  settings.setGrokProviderSettings({ apiKey: SAVED_KEY });
  const removed = settings.setGrokProviderSettings({ remove: true, apiKey: OTHER_KEY });
  assert.equal(removed.ok, true);
  assert.equal(removed.keyChanged, true);
  assert.equal(removed.apiKeyConfigured, false);
  assert.equal(table.has(GROK_API_KEY_SETTING_KEY), false);
  assert.equal(settings.readGrokApiKey(), '');
});

test('a key save leaves the switch as it was', () => {
  const { settings } = makeGrokSettings();
  settings.setGrokProviderSettings({ enabled: true });
  const result = settings.setGrokProviderSettings({ apiKey: SAVED_KEY });
  assert.equal(result.enabled, true);
});

test('no default model: none is read, a saved one is ignored, the stored key is left alone', () => {
  const { settings, table } = makeGrokSettings();
  // What an older version stored.
  table.set('grok_model', 'grok-test-old');
  table.set('grok_models', JSON.stringify(['grok-test-a', 'grok-test-b']));
  const read = settings.getGrokProviderSettings();
  assert.equal('model' in read, false);
  assert.deepEqual(read.availableModels, ['grok-test-a', 'grok-test-b'], 'the old default is not added to the list');
  const saved = settings.setGrokProviderSettings({ enabled: true, model: 'grok-test-other' });
  assert.equal(saved.ok, true);
  assert.equal('model' in saved, false);
  assert.equal(table.get('grok_model'), 'grok-test-old');
  assert.equal('model' in grokSettingsPayload(settings.getGrokProviderSettings()), false);
});

test('the credential in use: saved key, then XAI_API_KEY, then the host\'s grok login', () => {
  const both = makeGrokSettings({ env: { XAI_API_KEY: ENV_KEY }, cliAuthKey: { key: 'login-test-key' } });
  assert.equal(both.settings.getGrokProviderSettings().credentialSource, 'env');
  both.settings.setGrokProviderSettings({ apiKey: SAVED_KEY });
  assert.equal(both.settings.getGrokProviderSettings().credentialSource, 'saved');
  both.settings.setGrokProviderSettings({ remove: true });
  assert.equal(both.settings.getGrokProviderSettings().credentialSource, 'env');

  const loginOnly = makeGrokSettings({ env: { XAI_API_KEY: '  ' }, cliAuthKey: { key: 'login-test-key' } });
  assert.equal(loginOnly.settings.getGrokProviderSettings().credentialSource, 'login');

  const none = makeGrokSettings();
  assert.equal(none.settings.getGrokProviderSettings().credentialSource, null);
});

test('the model refresh is set up by a named or installed CLI, a saved key or the host\'s login', () => {
  assert.equal(makeGrokSettings().settings.isGrokModelRefreshSetUp(), false);
  assert.equal(makeGrokSettings({ env: { GROK_CLI_COMMAND: '/opt/grok/bin/grok' } }).settings.isGrokModelRefreshSetUp(), true);
  assert.equal(makeGrokSettings({ cliAuthKey: { key: 'login-test-key' } }).settings.isGrokModelRefreshSetUp(), true);
  const saved = makeGrokSettings();
  saved.settings.setGrokProviderSettings({ apiKey: SAVED_KEY });
  assert.equal(saved.settings.isGrokModelRefreshSetUp(), true);
});

test('the browser payload names the credential in use and drops anything else', () => {
  const payload = grokSettingsPayload({ enabled: true, apiKeyConfigured: true, credentialSource: 'saved', apiKey: SAVED_KEY });
  assert.equal(payload.credentialSource, 'saved');
  assert.equal(payload.apiKeyConfigured, true);
  assert.equal('model' in payload, false, 'no default model');
  assert.equal(JSON.stringify(payload).includes(SAVED_KEY), false);
  assert.equal(grokSettingsPayload({ credentialSource: 'elsewhere' }).credentialSource, null);
  assert.equal(grokSettingsPayload(null).credentialSource, null);
});

test('a failed model discovery answers without any xAI key: the saved one, XAI_API_KEY or the login\'s', async () => {
  const loginKey = 'xai-test-login-7777777777777777';
  const { settings, table } = makeGrokSettings({ env: { XAI_API_KEY: ENV_KEY }, cliAuthKey: { key: loginKey } });
  settings.setGrokProviderSettings({ enabled: true, apiKey: SAVED_KEY });
  table.set('grok_models', JSON.stringify(['grok-test-a']));
  table.set('grok_model', 'grok-test-old');
  const before = { GROK_CLI_COMMAND: process.env.GROK_CLI_COMMAND, GROK_COMMAND: process.env.GROK_COMMAND };
  // A CLI that is not there, in a folder named after each key: the spawn
  // error quotes the path, as a CLI or the API could quote a key.
  process.env.GROK_CLI_COMMAND = path.join(os.tmpdir(), 'oar-test-no-such-grok', SAVED_KEY, ENV_KEY, loginKey, 'grok');
  delete process.env.GROK_COMMAND;
  try {
    const result = await settings.refreshGrokProviderModels();
    assert.equal(result.ok, false);
    assert.match(result.error, /^Grok model discovery failed: /);
    assert.match(result.error, /\[redacted\]/);
    for (const key of [SAVED_KEY, ENV_KEY, loginKey]) assert.equal(result.error.includes(key), false);
    // The stored list stays, without the old default model.
    assert.deepEqual(result.models, ['grok-test-a']);
    assert.equal(table.get('grok_models'), JSON.stringify(['grok-test-a']));
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
