'use strict';

import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyClaudeProviderEnvironment,
  applyCursorProviderEnvironment,
  applyDeepSeekProviderEnvironment,
  applyGrokProviderEnvironment,
  buildTmuxWorkerShellCommand,
  createWorkerSecretEnvFile,
  isGrokWorkerEnvironment,
  launchSessionCli,
  resolveGrokWorkerScriptPath,
  resolveWorkerKind,
  withoutForeignWorkerSecrets,
  workerSecretEnvVarsFor,
} from './session-worker-launch-service.mjs';

const SAVED_XAI_KEY = 'xai-test-saved-1111111111111111';
const ENV_XAI_KEY = 'xai-test-env-2222222222222222';

test('applyGrokProviderEnvironment sets the worker kind and model when enabled', () => {
  const env = applyGrokProviderEnvironment({ PATH: '/bin' }, { enabled: true, model: 'grok-4.5' });
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'grok');
  assert.equal(env.GROK_RELAY_MODEL, 'grok-4.5');
  assert.equal(env.PATH, '/bin');
  assert.equal(isGrokWorkerEnvironment(env), true);
  assert.equal(resolveWorkerKind(env), 'grok');
});

test('applyGrokProviderEnvironment clears grok keys when disabled', () => {
  const env = applyGrokProviderEnvironment({
    COPILOT_WEB_RELAY_WORKER_KIND: 'grok',
    GROK_RELAY_MODEL: 'grok-4.5',
    GROK_CLI_COMMAND: 'grok',
    PATH: '/bin',
  });
  assert.equal('COPILOT_WEB_RELAY_WORKER_KIND' in env, false);
  assert.equal('GROK_RELAY_MODEL' in env, false);
  assert.equal('GROK_CLI_COMMAND' in env, false);
  assert.equal(isGrokWorkerEnvironment(env), false);
});

test('resolveGrokWorkerScriptPath prefers explicit path, then repo root, then server dir', () => {
  assert.equal(
    resolveGrokWorkerScriptPath({ COPILOT_WEB_RELAY_GROK_WORKER_PATH: '/custom/worker.mjs' }),
    '/custom/worker.mjs',
  );
  assert.equal(
    resolveGrokWorkerScriptPath({ COPILOT_WEB_RELAY_ROOT: '/repo' }),
    path.join('/repo', 'server', 'grok-worker', 'grok-session-worker.mjs'),
  );
  assert.equal(
    resolveGrokWorkerScriptPath({ COPILOT_WEB_RELAY_SERVER_DIR: '/repo/server' }),
    path.join('/repo/server', 'grok-worker', 'grok-session-worker.mjs'),
  );
});

test('tmux shell command for grok workers runs node without the script PTY wrapper', () => {
  const env = {
    COPILOT_WEB_RELAY_WORKER_KIND: 'grok',
    GROK_RELAY_MODEL: 'grok-4.5',
    COPILOT_WEB_RELAY_ROOT: '/repo',
    COPILOT_WEB_RELAY_CONFIG: '/repo/server/config.json',
  };
  const command = buildTmuxWorkerShellCommand('session-1', env);
  const workerScript = path.join('/repo', 'server', 'grok-worker', 'grok-session-worker.mjs')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(command, new RegExp(`exec '${process.execPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}' '${workerScript}' --session-id 'session-1'$`));
  assert.doesNotMatch(command, /script -q/);
  assert.match(command, /export COPILOT_WEB_RELAY_WORKER_KIND='grok';/);
  assert.match(command, /export GROK_RELAY_MODEL='grok-4.5';/);
});

test('launchSessionCli spawns node for grok workers when tmux is unavailable', async () => {
  const spawnCalls = [];
  const launched = await launchSessionCli({
    targetSessionId: 'session-3',
    cwd: '/workspace',
    env: {
      COPILOT_WEB_RELAY_WORKER_KIND: 'grok',
      COPILOT_WEB_RELAY_ROOT: '/repo',
    },
    platform: 'linux',
    spawnImpl: (command, args, options) => {
      spawnCalls.push({ command, args, options });
      return { pid: 4242, unref: () => {} };
    },
    execFileSyncImpl: () => { throw new Error('tmux missing'); },
    processInspector: { findProcessForSessionAsync: () => null },
    allowProcessReuse: false,
  });
  assert.equal(launched.pid, 4242);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].command, process.execPath);
  assert.deepEqual(spawnCalls[0].args, [
    path.join('/repo', 'server', 'grok-worker', 'grok-session-worker.mjs'),
    '--session-id',
    'session-3',
  ]);
});

test('applyGrokProviderEnvironment: a saved xAI key overrides the relay environment\'s', () => {
  const env = applyGrokProviderEnvironment({ PATH: '/bin', XAI_API_KEY: ENV_XAI_KEY }, {
    enabled: true,
    model: 'grok-4.5',
    apiKey: `  ${SAVED_XAI_KEY}  `,
  });
  assert.equal(env.XAI_API_KEY, SAVED_XAI_KEY);
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'grok');
});

test('applyGrokProviderEnvironment: with no saved key the relay environment\'s passes through', () => {
  const withEnv = applyGrokProviderEnvironment({ XAI_API_KEY: ENV_XAI_KEY }, { enabled: true, model: 'grok-4.5', apiKey: '' });
  assert.equal(withEnv.XAI_API_KEY, ENV_XAI_KEY);
  const withNone = applyGrokProviderEnvironment({ PATH: '/bin' }, { enabled: true, model: 'grok-4.5' });
  assert.equal('XAI_API_KEY' in withNone, false, 'no key is made up: the host\'s grok login is used');
});

test('applyGrokProviderEnvironment: the clear leaves XAI_API_KEY for a Grok launch later in the chain', () => {
  const cleared = applyGrokProviderEnvironment({ XAI_API_KEY: ENV_XAI_KEY, COPILOT_WEB_RELAY_WORKER_KIND: 'grok' });
  assert.equal(cleared.XAI_API_KEY, ENV_XAI_KEY);
  assert.equal('COPILOT_WEB_RELAY_WORKER_KIND' in cleared, false);
});

test('withoutForeignWorkerSecrets: XAI_API_KEY is the Grok worker\'s alone', () => {
  const grok = applyGrokProviderEnvironment({ XAI_API_KEY: ENV_XAI_KEY }, { enabled: true, model: 'grok-4.5', apiKey: SAVED_XAI_KEY });
  assert.ok(workerSecretEnvVarsFor(grok).includes('XAI_API_KEY'));
  assert.equal(withoutForeignWorkerSecrets(grok).XAI_API_KEY, SAVED_XAI_KEY);

  const host = { PATH: '/bin', XAI_API_KEY: ENV_XAI_KEY };
  const others = {
    claude: applyClaudeProviderEnvironment(host, { enabled: true, model: 'claude-sonnet-5' }),
    cursor: applyCursorProviderEnvironment(host, { enabled: true, model: 'composer-2.5', apiKey: 'crsr-test-key' }),
    deepseek: applyDeepSeekProviderEnvironment(host, {
      enabled: true,
      model: 'deepseek-flash',
      apiKey: 'sk-test-5555555555555555',
      configDir: path.join('/srv', 'oar', 'deepseek-claude'),
    }),
    // A Copilot launch names no kind.
    copilot: { ...host },
  };
  for (const [kind, env] of Object.entries(others)) {
    assert.equal(workerSecretEnvVarsFor(env).includes('XAI_API_KEY'), false, kind);
    assert.equal('XAI_API_KEY' in withoutForeignWorkerSecrets(env), false, kind);
  }
});

test('the secret file of a Grok launch carries the xAI key, owner-only; the tmux command never names its value', () => {
  const calls = [];
  const fsImpl = {
    mkdtempSync: () => '/tmp/copilot-relay-worker-test',
    chmodSync: (target, mode) => calls.push(['chmod', target, mode]),
    writeFileSync: (target, contents, options) => calls.push(['write', target, contents, options]),
    rmSync() {},
    rmdirSync() {},
  };
  const env = {
    ...applyGrokProviderEnvironment({ PATH: '/bin' }, { enabled: true, model: 'grok-4.5', apiKey: SAVED_XAI_KEY }),
    COPILOT_WEB_RELAY_ROOT: '/repo',
  };
  createWorkerSecretEnvFile(env, { fsImpl, tempRoot: '/tmp' });
  const write = calls.find((call) => call[0] === 'write');
  assert.equal(write[2], `export XAI_API_KEY='${SAVED_XAI_KEY}'\n`);
  assert.deepEqual(write[3], { encoding: 'utf8', mode: 0o600 });

  const command = buildTmuxWorkerShellCommand('session-1', env, { secretEnvFilePath: '/tmp/copilot-relay-worker-test/provider.env' });
  assert.equal(command.includes(SAVED_XAI_KEY), false);
  assert.equal(command.includes('XAI_API_KEY'), false, 'neither exported nor unset: the secret file sets it');
});

test('tmux: a Grok launch without a key keeps the shell\'s XAI_API_KEY; every other kind has it unset', () => {
  const grok = { ...applyGrokProviderEnvironment({ PATH: '/bin' }, { enabled: true, model: 'grok-4.5' }), COPILOT_WEB_RELAY_ROOT: '/repo' };
  const grokCommand = buildTmuxWorkerShellCommand('session-1', grok);
  assert.doesNotMatch(grokCommand, /unset [^;]*\bXAI_API_KEY\b/);

  const claude = { ...applyClaudeProviderEnvironment({ PATH: '/bin' }, { enabled: true, model: 'claude-sonnet-5' }), COPILOT_WEB_RELAY_ROOT: '/repo' };
  const claudeCommand = buildTmuxWorkerShellCommand('session-2', claude);
  assert.match(claudeCommand, /unset [^;]*\bXAI_API_KEY\b/);
});
