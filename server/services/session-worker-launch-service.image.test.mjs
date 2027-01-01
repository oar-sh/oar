// The image-only worker kind (`image`, server/image-worker/): a Qwen Image
// chat's worker. One descriptor entry, no agent SDK, no provider key.
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  NODE_WORKER_DESCRIPTORS,
  agentSdkForWorkerKind,
  agentSdksForWorkerKind,
  applyImageWorkerEnvironment,
  buildTmuxWorkerShellCommand,
  isCopilotSdkWorkerEnvironment,
  isImageWorkerEnvironment,
  resolveImageWorkerScriptPath,
  resolveWorkerKind,
  workerSecretEnvVarsFor,
} from './session-worker-launch-service.mjs';

test('the image kind is a node worker descriptor and runs on no agent SDK', () => {
  assert.ok(Object.hasOwn(NODE_WORKER_DESCRIPTORS, 'image'));
  assert.equal(NODE_WORKER_DESCRIPTORS.image.resolveScriptPath, resolveImageWorkerScriptPath);
  assert.equal(agentSdkForWorkerKind('image'), null);
  assert.deepEqual(agentSdksForWorkerKind('image'), []);
});

test('applyImageWorkerEnvironment names the kind when enabled and clears only its own kind', () => {
  const env = applyImageWorkerEnvironment({ PATH: '/bin' }, { enabled: true });
  assert.equal(env.COPILOT_WEB_RELAY_WORKER_KIND, 'image');
  assert.equal(resolveWorkerKind(env), 'image');
  assert.equal(isImageWorkerEnvironment(env), true);
  assert.equal(isCopilotSdkWorkerEnvironment(env), false);
  assert.equal(env.PATH, '/bin');
  assert.equal('COPILOT_WEB_RELAY_WORKER_KIND' in applyImageWorkerEnvironment(env), false);
  assert.equal(applyImageWorkerEnvironment({ COPILOT_WEB_RELAY_WORKER_KIND: 'grok' }).COPILOT_WEB_RELAY_WORKER_KIND, 'grok');
});

test('the image worker is handed no provider key, only its agent token', () => {
  const secrets = workerSecretEnvVarsFor({ COPILOT_WEB_RELAY_WORKER_KIND: 'image' });
  assert.ok(secrets.includes('OAR_AGENT_TOKEN'));
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'DEEPSEEK_API_KEY', 'OAR_CLAUDE_API_KEY', 'XAI_API_KEY', 'ANTHROPIC_API_KEY']) {
    assert.equal(secrets.includes(key), false, key);
  }
});

test('resolveImageWorkerScriptPath prefers explicit path, then repo root, then server dir', () => {
  assert.equal(resolveImageWorkerScriptPath({ COPILOT_WEB_RELAY_IMAGE_WORKER_PATH: '/custom/worker.mjs' }), '/custom/worker.mjs');
  assert.equal(
    resolveImageWorkerScriptPath({ COPILOT_WEB_RELAY_ROOT: '/repo' }),
    path.join('/repo', 'server', 'image-worker', 'image-session-worker.mjs'),
  );
  assert.equal(
    resolveImageWorkerScriptPath({ COPILOT_WEB_RELAY_SERVER_DIR: '/repo/server' }),
    path.join('/repo/server', 'image-worker', 'image-session-worker.mjs'),
  );
});

test('the tmux command of an image worker runs node on the image worker script', () => {
  const command = buildTmuxWorkerShellCommand('session-1', {
    COPILOT_WEB_RELAY_WORKER_KIND: 'image',
    COPILOT_WEB_RELAY_ROOT: '/repo',
  });
  const script = path.join('/repo', 'server', 'image-worker', 'image-session-worker.mjs').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(command, new RegExp(`'${script}' --session-id 'session-1'$`));
  assert.match(command, /export COPILOT_WEB_RELAY_WORKER_KIND='image';/);
  assert.doesNotMatch(command, /copilot-sdk-session-worker/);
});
