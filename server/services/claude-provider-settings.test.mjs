import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeProviderSettings } from './claude-provider-settings.mjs';
import { assertSystemTemp, pointedWindowsEnv, SYSTEM_TEMP } from './sqlite-temp-test-harness.mjs';

// A relay with Claude on and an SDK whose query() keeps what it was given.
function discoveryWith({ env, platform }) {
  const asked = [];
  const settings = createClaudeProviderSettings({
    readAppSettingValue: (key) => (key === 'claude_enabled' ? 'true' : ''),
    stmts: { upsertAppSetting: { run() {} } },
    providerModelState: { resolve: () => ({ models: [], autoEnableNew: true }), reconcile: () => ({ added: [] }) },
    workspaceRootAttributionMode: () => null,
    currentWorkspaceRootPath: () => '',
    env,
    platform,
    loadAgentSdk: async () => ({
      query: ({ options }) => {
        asked.push(options);
        return { supportedModels: async () => [{ value: 'claude-opus-5' }], close() {} };
      },
    }),
  });
  return { settings, asked };
}

test('model discovery on Windows: the CLI gets the system TEMP back and works there, not in the data folder\'s tmp/', async () => {
  const env = pointedWindowsEnv({ ANTHROPIC_API_KEY: 'sk-test-not-real' });
  const { settings, asked } = discoveryWith({ env, platform: 'win32' });
  assert.equal((await settings.refreshClaudeProviderModels()).ok, true);
  assert.equal(asked.length, 1);
  assertSystemTemp(asked[0].env, 'the discovery CLI');
  assert.equal(asked[0].cwd, SYSTEM_TEMP);
  // options.env replaces the CLI's environment: the rest is all there.
  assert.equal(asked[0].env.Path, 'C:\\Windows');
  assert.equal(asked[0].env.ANTHROPIC_API_KEY, 'sk-test-not-real');
  assert.notEqual(asked[0].env, env, 'a copy: the relay keeps its pointing');
  assert.match(env.TEMP, /oar-data/);
});

test('model discovery elsewhere: the environment goes to the CLI whole', async () => {
  const env = { PATH: '/usr/bin', HOME: '/home/dev', SQLITE_TMPDIR: '/srv/oar-data/tmp' };
  const { settings, asked } = discoveryWith({ env, platform: 'linux' });
  assert.equal((await settings.refreshClaudeProviderModels()).ok, true);
  assert.deepEqual(asked[0].env, env);
  assert.equal(typeof asked[0].cwd, 'string');
});
