import test from 'node:test';
import assert from 'node:assert/strict';

import { clearGitConfigEnv, isGitConfigEnvName } from './git-env.mjs';

test('the git settings in the environment are known by name, in either case; other git variables are not', () => {
  for (const name of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_KEY_12', 'git_config_value_3',
    'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM']) {
    assert.equal(isGitConfigEnvName(name), true, name);
  }
  for (const name of ['GIT_CONFIG', 'GIT_CONFIG_KEY_', 'GIT_CONFIG_KEY_X', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR', 'PATH', 'MY_GIT_CONFIG_COUNT']) {
    assert.equal(isGitConfigEnvName(name), false, name);
  }
});

test('clearing takes out only the git settings', () => {
  const env = {
    PATH: '/usr/bin',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.bareRepository',
    GIT_CONFIG_VALUE_0: 'explicit',
    GIT_CONFIG_PARAMETERS: "'core.pager'='cat'",
    GIT_CONFIG_GLOBAL: '/home/dev/.gitconfig',
    GIT_CONFIG_SYSTEM: '/etc/gitconfig',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  clearGitConfigEnv(env);
  assert.deepEqual(env, { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1' });
});
