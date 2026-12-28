import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CODEX_GIT_CONFIG_ENV,
  CODEX_SHELL_EXCLUDES,
  buildCodexConfig,
  codexConfigToml,
  codexUntrustedProjects,
} from './codex-config.mjs';
import { buildCodexThreadConfig } from '../openai-codex-worker/codex-session-worker.mjs';

const PROJECT = '/home/dev/projects/demo.app';

test('every command Codex runs gets git\'s fsmonitor, diff.external, pager and log.showSignature off, in key and plan mode', () => {
  assert.deepEqual(CODEX_GIT_CONFIG_ENV, {
    GIT_CONFIG_COUNT: '4',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'diff.external',
    GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'core.pager',
    GIT_CONFIG_VALUE_2: 'cat',
    GIT_CONFIG_KEY_3: 'log.showSignature',
    GIT_CONFIG_VALUE_3: 'false',
  });
  for (const config of [buildCodexConfig({ tapPort: 4100 }), buildCodexConfig({ mode: 'plan' })]) {
    const policy = config.shell_environment_policy;
    assert.deepEqual(policy.set, CODEX_GIT_CONFIG_ENV);
    assert.equal(policy.set.GIT_CONFIG_KEY_0, 'core.fsmonitor');
    assert.equal(policy.set.GIT_CONFIG_KEY_1, 'diff.external');
    assert.equal(policy.inherit, 'core');
    assert.equal(policy.ignore_default_excludes, false);
    assert.equal(policy.include_only, undefined, 'nothing filters the set block away');
    // Nothing inherited overrides the block.
    for (const name of ['GIT_CONFIG_*', 'GIT_EXTERNAL_DIFF']) assert.ok(policy.exclude.includes(name), name);
  }
  assert.deepEqual(CODEX_SHELL_EXCLUDES, ['OAR_*', 'OPENAI_*', 'CODEX_*', 'GIT_CONFIG_*', 'GIT_EXTERNAL_DIFF']);
  const toml = codexConfigToml({ tapPort: 4100 });
  assert.match(toml, /\[shell_environment_policy\.set\]\nGIT_CONFIG_COUNT = "4"\nGIT_CONFIG_KEY_0 = "core\.fsmonitor"\nGIT_CONFIG_VALUE_0 = ""\nGIT_CONFIG_KEY_1 = "diff\.external"\nGIT_CONFIG_VALUE_1 = ""\nGIT_CONFIG_KEY_2 = "core\.pager"\nGIT_CONFIG_VALUE_2 = "cat"\nGIT_CONFIG_KEY_3 = "log\.showSignature"\nGIT_CONFIG_VALUE_3 = "false"\n/);
});

test('the session\'s folder is an untrusted project, so a repository\'s own .codex/ never loads', () => {
  assert.deepEqual(codexUntrustedProjects(PROJECT), { [PROJECT]: { trust_level: 'untrusted' } });
  assert.deepEqual(codexUntrustedProjects(''), {});
  const key = buildCodexConfig({ tapPort: 4100, projectDir: PROJECT });
  assert.deepEqual(key.projects, { [PROJECT]: { trust_level: 'untrusted' } });
  assert.match(codexConfigToml({ tapPort: 4100, projectDir: PROJECT }), /\n\[projects\."\/home\/dev\/projects\/demo\.app"\]\ntrust_level = "untrusted"\n/);
  // A Windows folder is quoted as one key (platform-agnostic: the folder is an opaque TOML key here).
  assert.match(codexConfigToml({ tapPort: 4100, projectDir: 'D:\\work\\demo' }), /\n\[projects\."D:\\\\work\\\\demo"\]\ntrust_level = "untrusted"\n/);
  assert.equal(buildCodexConfig({ tapPort: 4100 }).projects, undefined, 'no folder, no entry');
  // The shared plan file holds no chat's folder; a plan chat sends its own in thread/start's config.
  assert.equal(buildCodexConfig({ mode: 'plan', projectDir: PROJECT }).projects, undefined);
  assert.deepEqual(buildCodexThreadConfig({ mode: 'plan', projectDir: PROJECT }).projects, { [PROJECT]: { trust_level: 'untrusted' } });
  assert.equal(buildCodexThreadConfig({ tapToken: 'tap-token-0000000000000000', projectDir: PROJECT }).projects, undefined, 'key mode: in config.toml');
});
