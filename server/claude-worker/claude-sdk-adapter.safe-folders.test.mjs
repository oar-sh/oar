import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { createCanUseTool, PERSON_ONLY_ALLOW_CHOICE } from './claude-sdk-adapter.mjs';

// The safe folders (Settings → Security) at the card: a person-only delete
// whose every path lies below one runs without the Safety check card; every
// other ask keeps its card. Paths invented; realpath is the identity here
// (shared/claude-safe-folders.test.mjs covers symlinks and Windows).

const RM_ASK = {
  suggestions: [],
  decisionReason: 'Dangerous rm operation on working directory or its ancestor: /srv/sample-app/work',
  decisionReasonType: 'safetyCheck',
  displayName: 'Bash',
  suppressAlwaysAllowRule: true,
  toolUseID: 'toolu_sample_1',
  requestId: 'req-sample-1',
};
const GIT_HOOK_EDIT_ASK = {
  suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
  blockedPath: '/srv/sample-app/work/.git/hooks/pre-commit',
  decisionReason: 'Claude requested permissions to edit /srv/sample-app/work/.git/hooks/pre-commit which is a sensitive file.',
  decisionReasonType: 'safetyCheck',
  displayName: 'Edit',
  toolUseID: 'toolu_sample_7',
  requestId: 'req-sample-7',
};
const SAFE = Object.freeze({
  folders: [{ path: '/srv/sample-app', label: 'Sample' }],
  homeDir: '/home/dev',
  dataDir: '/var/lib/oar-sample/data',
  configDir: '/etc/oar-sample',
});

function setup(initial = SAFE) {
  const calls = [];
  const logs = [];
  let safe = initial;
  const canUseTool = createCanUseTool({
    askUserBridge: {
      handleAskUserQuestion: async (input) => {
        calls.push(input);
        return { answers: { [input.questions[0].question]: PERSON_ONLY_ALLOW_CHOICE } };
      },
    },
    getSafeFolders: () => safe,
    platform: 'linux',
    realpath: (target) => path.posix.resolve(target),
    dbg: (...parts) => logs.push(parts.join(' ')),
  });
  return { canUseTool, calls, logs, setSafe: (next) => { safe = next; } };
}

test('a person-only rm below a safe folder runs without the card, and the worker log says why', async () => {
  const fx = setup();
  const input = { command: 'rm -rf /srv/sample-app/work/build', description: 'clean' };
  const result = await fx.canUseTool('Bash', input, RM_ASK);
  assert.deepEqual(result, { behavior: 'allow', updatedInput: input });
  assert.equal(fx.calls.length, 0, 'no card');
  assert.ok(fx.logs.some((line) => line.includes('allowed by safe folder Sample')), fx.logs.join('\n'));
});

test('the same delete keeps its card with no safe folders, outside them, or on the folder itself', async () => {
  for (const [safe, command] of [
    [null, 'rm -rf /srv/sample-app/work/build'],
    [{ ...SAFE, folders: [] }, 'rm -rf /srv/sample-app/work/build'],
    [SAFE, 'rm -rf /srv/other/build'],
    [SAFE, 'rm -rf /srv/sample-app'],
    [SAFE, 'rm -rf work/build'],
    [SAFE, 'rm -rf /srv/sample-app/work/build && rm -rf /srv/other'],
  ]) {
    const fx = setup(safe);
    const result = await fx.canUseTool('Bash', { command }, RM_ASK);
    assert.equal(fx.calls.length, 1, `${command} with ${JSON.stringify(safe)}`);
    assert.equal(fx.calls[0].questions[0].header, 'Safety check');
    assert.equal(result.behavior, 'allow', 'allowed by the card, not by the folder');
  }
});

test('a folder the owner removed stops counting at the next ask', async () => {
  const fx = setup();
  const input = { command: 'rm -rf /srv/sample-app/work/build' };
  await fx.canUseTool('Bash', input, RM_ASK);
  assert.equal(fx.calls.length, 0);
  fx.setSafe({ ...SAFE, folders: [] });
  await fx.canUseTool('Bash', input, RM_ASK);
  assert.equal(fx.calls.length, 1);
});

test('a sensitive-file ask inside a safe folder keeps its card', async () => {
  const fx = setup();
  await fx.canUseTool('Edit', { file_path: '/srv/sample-app/work/.git/hooks/pre-commit', old_string: 'a', new_string: 'b' }, GIT_HOOK_EDIT_ASK);
  assert.equal(fx.calls.length, 1);
});

test('a realpath that fails keeps the card', async () => {
  const calls = [];
  const canUseTool = createCanUseTool({
    askUserBridge: { handleAskUserQuestion: async (input) => { calls.push(input); return { answers: {} }; } },
    getSafeFolders: () => SAFE,
    platform: 'linux',
    realpath: () => { throw new Error('boom'); },
  });
  const result = await canUseTool('Bash', { command: 'rm -rf /srv/sample-app/work/build' }, RM_ASK);
  assert.equal(calls.length, 1);
  assert.equal(result.behavior, 'deny');
});
