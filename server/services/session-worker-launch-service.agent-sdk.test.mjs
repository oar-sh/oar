// The agent SDK folder a worker is launched with (agent-sdk-store.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';

import { agentSdkForWorkerKind, buildTmuxWorkerShellCommand, TMUX_WORKER_EXPORTED_ENV_VARS } from './session-worker-launch-service.mjs';

test('each worker kind runs on its agent SDK, or on none', () => {
  assert.equal(agentSdkForWorkerKind('claude'), 'claude');
  assert.equal(agentSdkForWorkerKind('claude-api'), 'claude');
  assert.equal(agentSdkForWorkerKind('DeepSeek'), 'claude');
  assert.equal(agentSdkForWorkerKind('cursor'), 'cursor');
  for (const kind of ['copilot', 'copilot-sdk', 'grok', 'claude-cloud', 'image', '', null, 'toString']) {
    assert.equal(agentSdkForWorkerKind(kind), null, String(kind));
  }
});

test('a tmux worker gets its agent SDK folder exported', () => {
  for (const name of ['OAR_AGENT_SDK_DIR_CLAUDE', 'OAR_AGENT_SDK_DIR_CURSOR', 'OAR_AGENT_SDK_DIR_OPENAI', 'OAR_AGENT_SDK_DIR_GEMINI']) assert.ok(TMUX_WORKER_EXPORTED_ENV_VARS.includes(name), name);
  const command = buildTmuxWorkerShellCommand('session-7', {
    COPILOT_WEB_RELAY_WORKER_KIND: 'cursor',
    COPILOT_WEB_RELAY_ROOT: '/repo',
    OAR_AGENT_SDK_DIR_CURSOR: '/home/dev/.oar/sdks/cursor/1.3.1-0a1b2c3d',
  }, { secretEnvFilePath: '/tmp/relay-worker-test/provider.env' });
  assert.match(command, /OAR_AGENT_SDK_DIR_CURSOR=.*\/home\/dev\/\.oar\/sdks\/cursor\/1\.3\.1-0a1b2c3d/);
});

test('a tmux worker of the Gemini API gets the Claude and the Gemini SDK folders exported', () => {
  const command = buildTmuxWorkerShellCommand('session-8', {
    COPILOT_WEB_RELAY_WORKER_KIND: 'gemini',
    COPILOT_WEB_RELAY_ROOT: '/repo',
    OAR_AGENT_SDK_DIR_CLAUDE: '/home/dev/.oar/sdks/claude/0.3.1-0a1b2c3d',
    OAR_AGENT_SDK_DIR_GEMINI: '/home/dev/.oar/sdks/gemini/3.12.0-0a1b2c3d',
  }, { secretEnvFilePath: '/tmp/relay-worker-test/provider.env' });
  assert.match(command, /export OAR_AGENT_SDK_DIR_CLAUDE='\/home\/dev\/\.oar\/sdks\/claude\/0\.3\.1-0a1b2c3d';/);
  assert.match(command, /export OAR_AGENT_SDK_DIR_GEMINI='\/home\/dev\/\.oar\/sdks\/gemini\/3\.12\.0-0a1b2c3d';/);
  const unset = command.match(/^unset ([^;]*);/)[1].split(' ');
  assert.ok(!unset.includes('OAR_AGENT_SDK_DIR_GEMINI'));
});

// A tmux server keeps the environment it was started with, so a folder an
// earlier launch left there must not reach a worker that exports none.
test('a tmux worker unsets every agent SDK folder it exports no value for', () => {
  const command = buildTmuxWorkerShellCommand('session-9', {
    COPILOT_WEB_RELAY_WORKER_KIND: 'cursor',
    COPILOT_WEB_RELAY_ROOT: '/repo',
    OAR_AGENT_SDK_DIR_CURSOR: '/home/dev/.oar/sdks/cursor/1.3.1-0a1b2c3d',
  }, { secretEnvFilePath: '/tmp/relay-worker-test/provider.env' });
  const unset = command.match(/^unset ([^;]*);/)[1].split(' ');
  for (const name of ['OAR_AGENT_SDK_DIR_CLAUDE', 'OAR_AGENT_SDK_DIR_OPENAI', 'OAR_AGENT_SDK_DIR_GEMINI']) assert.ok(unset.includes(name), name);
  assert.ok(!unset.includes('OAR_AGENT_SDK_DIR_CURSOR'));
});
