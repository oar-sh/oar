import test from 'node:test';
import assert from 'node:assert/strict';

import { tEn } from './i18n-test-helper.mjs';

import {
  OPENAI_CODEX_PICKER_LABEL,
  OPENAI_CODEX_PROVIDER,
  openAIBridgeChatsOn,
  openAICodexListed,
  openAICodexNotReadyText,
  openAICodexPickerOption,
  openAICodexReady,
  openAICodexStatusText,
} from './openai-codex-picker.mjs';

test('Codex is listed once enabled (key set, switched on), as "OpenAI API"; ready only when the state says so', () => {
  assert.equal(OPENAI_CODEX_PROVIDER, 'openai-codex');
  assert.equal(OPENAI_CODEX_PICKER_LABEL, 'OpenAI API');
  for (const none of [null, undefined, 'x', 1]) {
    assert.equal(openAICodexListed(none), false);
    assert.equal(openAICodexReady(none), false);
    assert.equal(openAICodexPickerOption(none), null);
    assert.equal(openAICodexNotReadyText(none), '');
  }
  assert.equal(openAICodexReady({ ready: 'true' }), false, 'only a strict true');
  for (const off of [{}, { enabled: false, code: 'openai-codex.key_missing' }, { enabled: 'true' }]) {
    assert.equal(openAICodexListed(off), false);
    assert.equal(openAICodexPickerOption(off), null);
  }
  assert.deepEqual(openAICodexPickerOption({ ready: true, keyConfigured: true, enabled: true }), { value: 'openai-codex', label: 'OpenAI API' });
});

test('not ready says why: the key, the switch, then the install', () => {
  assert.equal(openAICodexNotReadyText({ ready: false, keyConfigured: false, code: 'openai-codex.key_missing' }), tEn('newChat.codex.setKey'));
  assert.equal(openAICodexNotReadyText({ ready: false, keyConfigured: true, enabled: false, code: 'openai-codex-disabled' }), tEn('newChat.codex.switchOn'));
  assert.equal(openAICodexNotReadyText({ ready: false, keyConfigured: true, enabled: true, code: 'openai-codex.sdk_missing' }), tEn('newChat.codex.install'));
  assert.deepEqual(openAICodexPickerOption({ ready: false, keyConfigured: true, enabled: true, code: 'openai-codex.hash' }),
    { value: 'openai-codex', label: tEn('newChat.picker.notReady', { name: 'OpenAI API', why: tEn('newChat.codex.install') }) });
});

test('the bridge flag: strict true on a payload only', () => {
  assert.equal(openAIBridgeChatsOn({ bridgeChats: true }), true);
  for (const off of [{ bridgeChats: false }, { bridgeChats: 'true' }, {}, null]) assert.equal(openAIBridgeChatsOn(off), false);
});

test('the status line names the install once: the install\'s own reason, else the hint', () => {
  const base = { keyConfigured: true, enabled: true, ready: false };
  const missing = 'The Codex engine is not installed; install it in Settings → Providers → OpenAI API';
  const { text } = openAICodexStatusText({ ...base, install: { installed: false, verified: false, message: missing } });
  assert.equal(text, tEn('newChat.codex.notReady', { why: missing }));
  assert.equal(text.match(/install/gi).length, 2, 'one "not installed", one "install it"');
  assert.equal(openAICodexStatusText({ ...base, install: { installed: false, verified: false, message: null } }).text,
    tEn('newChat.codex.notReady', { why: tEn('newChat.codex.install') }));
  // Without the key the key comes first; the install reason follows.
  assert.equal(openAICodexStatusText({ ...base, keyConfigured: false, install: { message: missing } }).text,
    tEn('newChat.codex.notReadyDetail', { why: tEn('newChat.codex.setKey'), detail: missing }));
});

test('the status line takes the install reason as the caller shows it, by its reasonCode', () => {
  const base = { keyConfigured: true, enabled: true, ready: false };
  const install = { installed: false, verified: false, code: 'openai-codex.sdk_missing', reasonCode: 'OPENAI_CODEX_NOT_INSTALLED', message: 'The engine is missing' };
  const seen = [];
  const { text } = openAICodexStatusText({ ...base, install }, (given) => { seen.push(given.reasonCode); return 'Translated reason.'; });
  assert.equal(text, 'Not ready: Translated reason.');
  assert.deepEqual(seen, ['OPENAI_CODEX_NOT_INSTALLED']);
  assert.equal(openAICodexStatusText({ ...base, install: { ...install, message: null } }, () => 'never').text,
    'Not ready: Install the Codex engine in Settings → Providers → OpenAI API.', 'no message, no reason text');
});

test('the one Codex plan name: words title-cased, raw usage-based ids by their plan, none for unknown', async () => {
  const { codexPlanLabel } = await import('./openai-codex-picker.mjs');
  assert.equal(codexPlanLabel('plus'), 'Plus');
  assert.equal(codexPlanLabel('edu_plus'), 'Edu Plus');
  assert.equal(codexPlanLabel('self_serve_business_usage_based'), 'Business');
  assert.equal(codexPlanLabel('Self Serve Business Usage Based'), 'Business');
  assert.equal(codexPlanLabel('enterprise_cbp_usage_based'), 'Enterprise');
  assert.equal(codexPlanLabel('ent26'), 'Enterprise');
  assert.equal(codexPlanLabel('Pro'), 'Pro');
  for (const none of ['unknown', 'UNKNOWN', '', '  ', null, undefined, 3]) assert.equal(codexPlanLabel(none), '');
});
