import test from 'node:test';
import assert from 'node:assert/strict';

import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';
import { OPENAI_BRIDGE_CHATS_SETTING, openAIBridgeChatAllowed, openAIBridgeChatsEnabled } from '../../shared/openai-bridge-chats.mjs';
import { OPENAI_CODEX_DISABLED_CODE, describeOpenAICodexState } from './codex-settings-state.mjs';
import { OPENAI_CODEX_DISABLED_MESSAGE } from './codex-worker-launch.mjs';

const KEY = ['sk', 'test', 'short'].join('-');
const reader = (values) => (key) => values[key] ?? '';
const ok = () => ({ ok: true, command: '/home/dev/codex' });

test('Codex state: ready with key, switch and a verified install; the key never comes back', () => {
  const state = describeOpenAICodexState({
    readSetting: reader({ openai_api_key: KEY, openai_api_enabled: 'true' }),
    findSdkDir: () => '/home/dev/sdk/codex',
    resolveBinary: ok,
  });
  assert.deepEqual(state, {
    keyConfigured: true,
    enabled: true,
    baseUrl: 'https://api.openai.com/v1',
    install: { installed: true, verified: true, code: null, message: null },
    ready: true,
    code: null,
    bridgeChats: false,
  });
  assert.ok(!JSON.stringify(state).includes(KEY));
});

test('Codex state: refusals in send order (key, switch, install)', () => {
  const missing = (storeDir) => ({ ok: false, code: storeDir ? OPENAI_CODEX_CODES.hash : OPENAI_CODEX_CODES.sdkMissing, message: 'm' });
  let state = describeOpenAICodexState({ readSetting: reader({}), findSdkDir: () => null, resolveBinary: missing });
  assert.equal(state.code, OPENAI_CODEX_CODES.keyMissing);
  assert.equal(state.ready, false);
  assert.deepEqual(state.install, { installed: false, verified: false, code: OPENAI_CODEX_CODES.sdkMissing, message: 'm' });
  state = describeOpenAICodexState({ readSetting: reader({ openai_api_key: KEY }), findSdkDir: () => null, resolveBinary: missing });
  assert.equal(state.code, OPENAI_CODEX_DISABLED_CODE);
  assert.ok(OPENAI_CODEX_DISABLED_MESSAGE.startsWith(`${OPENAI_CODEX_DISABLED_CODE}:`));
  state = describeOpenAICodexState({ readSetting: reader({ openai_api_key: KEY, openai_api_enabled: 'true' }), findSdkDir: () => '/home/dev/sdk/codex', resolveBinary: missing });
  assert.equal(state.code, OPENAI_CODEX_CODES.hash);
  assert.equal(state.install.installed, true);
  // A throwing store lookup or verifier fails closed, without a throw.
  state = describeOpenAICodexState({
    readSetting: reader({ openai_api_key: KEY, openai_api_enabled: 'true' }),
    findSdkDir: () => { throw new Error('boom'); },
    resolveBinary: () => { throw new Error('bad'); },
  });
  assert.equal(state.ready, false);
  assert.equal(state.code, OPENAI_CODEX_CODES.hash);
  assert.equal(state.install.installed, false);
});

test('openai_bridge_chats: off by default, on only for "true"; an existing bridge chat stays allowed', () => {
  assert.equal(OPENAI_BRIDGE_CHATS_SETTING, 'openai_bridge_chats');
  assert.equal(openAIBridgeChatsEnabled(), false);
  for (const value of ['', 'false', '1', 'yes', null, undefined]) {
    assert.equal(openAIBridgeChatsEnabled(() => value), false, String(value));
  }
  assert.equal(openAIBridgeChatsEnabled(() => { throw new Error('db'); }), false);
  assert.equal(openAIBridgeChatsEnabled(reader({ openai_bridge_chats: ' TRUE ' })), true);
  assert.equal(openAIBridgeChatAllowed({ readSetting: reader({}) }), false);
  assert.equal(openAIBridgeChatAllowed({ readSetting: reader({}), existing: true }), true);
  assert.equal(openAIBridgeChatAllowed({ readSetting: reader({ openai_bridge_chats: 'true' }) }), true);
  assert.equal(describeOpenAICodexState({ readSetting: reader({ openai_bridge_chats: 'true' }), findSdkDir: () => null, resolveBinary: ok }).bridgeChats, true);
});
