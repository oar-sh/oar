import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { OPENAI_CODEX_CODES } from '../../shared/openai-codex.mjs';
import { modelBridgeOfferedModels } from '../../shared/model-bridge-catalogs.mjs';
import { codexHomeFor, codexPlanHome } from './codex-paths.mjs';
import { OPENAI_CODEX_DISABLED_CODE } from './codex-settings-state.mjs';
import {
  OPENAI_BRIDGE_CHATS_OFF_CODE,
  OPENAI_CODEX_BOOTSTRAP_PROVIDER,
  codexPlanTurnRunning,
  createOpenAICodexProvider,
  isOpenAICodexProviderType,
  openAIBridgeChatRefusal,
  openAICodexBootstrapSettings,
} from './codex-provider.mjs';

const KEY = ['sk', 'test', 'provider'].join('-');

function provider(values = {}, bridge = { configured: true, enabled: true, models: [] }) {
  const rows = { openai_api_key: KEY, openai_api_enabled: 'true', ...values };
  const writes = [];
  const made = createOpenAICodexProvider({
    readAppSettingValue: (key) => rows[key] ?? '',
    writeAppSetting: (key, value) => { writes.push([key, value]); rows[key] = value; },
    getModelBridgeSettings: (kind) => (kind === 'openai-api' ? bridge : null),
    stateOptions: { findSdkDir: () => '/home/dev/sdk/codex', resolveBinary: () => ({ ok: true, command: '/home/dev/codex' }) },
  });
  return { made, writes };
}

test('the state is Settings → Providers → OpenAI API\'s: ready, the openai-api catalog\'s models, never the key', () => {
  const { made } = provider();
  const state = made.state();
  assert.equal(state.ready, true);
  assert.equal(state.keyConfigured, true);
  assert.equal(state.bridgeChats, false, 'the flag is off by default');
  assert.deepEqual(state.models, modelBridgeOfferedModels('openai-api', []));
  assert.ok(state.models.length > 0);
  assert.ok(!JSON.stringify(state).includes(KEY));
});

test('the Features flag is saved as text and read back; a relay without a writer refuses', () => {
  const { made, writes } = provider();
  made.setBridgeChats(true);
  assert.deepEqual(writes, [['openai_bridge_chats', 'true']]);
  assert.equal(made.bridgeChatsEnabled(), true);
  assert.equal(made.state().bridgeChats, true);
  made.setBridgeChats('yes');
  assert.deepEqual(writes.at(-1), ['openai_bridge_chats', 'false'], 'only a strict true turns it on');
  assert.equal(made.bridgeChatsEnabled(), false);
  const readOnly = createOpenAICodexProvider({ readAppSettingValue: () => '' });
  assert.throws(() => readOnly.setBridgeChats(true), /cannot be saved/);
});

test('OpenAI API chats\' own switch: written as text, on needs the key; a chat follows it, not the bridge\'s', () => {
  const { made, writes } = provider();
  made.setEnabled(true);
  made.setEnabled('yes');
  assert.deepEqual(writes, [['openai_codex_enabled', 'true'], ['openai_codex_enabled', 'false']]);
  const keyless = provider({}, { configured: false, enabled: false, models: [] });
  assert.throws(() => keyless.made.setEnabled(true), /Set the API key first/);
  keyless.made.setEnabled(false);
  assert.deepEqual(keyless.writes, [['openai_codex_enabled', 'false']], 'off needs no key');
  assert.throws(() => createOpenAICodexProvider({ readAppSettingValue: () => '' }).setEnabled(false), /cannot be saved/);
  // The settings service answers codexEnabled; it wins over the bridge's switch both ways.
  const on = openAICodexBootstrapSettings(() => ({ configured: true, enabled: false, codexEnabled: true }));
  assert.equal(on.enabled, true);
  const off = openAICodexBootstrapSettings(() => ({ configured: true, enabled: true, codexEnabled: false }));
  assert.equal(off.code, OPENAI_CODEX_DISABLED_CODE);
  assert.match(off.refusal, /OpenAI API chats are switched off for new conversations in Settings → Providers → OpenAI API\./);
});

test('a new Codex chat is checked on the openai-api settings: the key first, then the switch', () => {
  assert.deepEqual(openAICodexBootstrapSettings(() => ({ configured: true, enabled: true, models: ['m'] })), { configured: true, models: ['m'], enabled: true });
  const keyless = openAICodexBootstrapSettings(() => ({ configured: false, enabled: true }));
  assert.equal(keyless.enabled, false);
  assert.equal(keyless.code, OPENAI_CODEX_CODES.keyMissing);
  assert.match(keyless.refusal, /Set the API key in Settings → Providers → OpenAI API/);
  const off = openAICodexBootstrapSettings(() => ({ configured: true, enabled: false }));
  assert.equal(off.code, OPENAI_CODEX_DISABLED_CODE);
  // Unreadable settings read as no key.
  assert.equal(openAICodexBootstrapSettings(() => { throw new Error('db'); }).code, OPENAI_CODEX_CODES.keyMissing);
  assert.equal(openAICodexBootstrapSettings(null).code, OPENAI_CODEX_CODES.keyMissing);
});

test('the named provider and the bridge refusal', () => {
  assert.deepEqual({ ...OPENAI_CODEX_BOOTSTRAP_PROVIDER }, { id: 'openai-codex', label: OPENAI_CODEX_BOOTSTRAP_PROVIDER.label, settingsPath: 'Settings → Providers → OpenAI API' });
  assert.equal(isOpenAICodexProviderType(' OpenAI-Codex '), true);
  assert.equal(isOpenAICodexProviderType('openai-api'), false);
  assert.equal(openAIBridgeChatRefusal(true), null);
  for (const off of [false, 'true', undefined]) assert.equal(openAIBridgeChatRefusal(off).code, OPENAI_BRIDGE_CHATS_OFF_CODE);
});

test('Select Models → Codex: every offered model, those on (all while none are stored), saved through the setter', () => {
  const saved = [];
  const bridge = { configured: true, enabled: true, models: ['gpt-6.2-sol', 'gpt-6-luna'], codexEnabledModels: ['gpt-6-luna'] };
  const made = createOpenAICodexProvider({
    readAppSettingValue: () => '',
    getModelBridgeSettings: (kind) => (kind === 'openai-api' ? bridge : null),
    setCodexEnabledModels: (ids) => { saved.push(ids); return ids; },
    stateOptions: { findSdkDir: () => '/home/dev/sdk/codex', resolveBinary: () => ({ ok: true, command: '/home/dev/codex' }) },
  });
  assert.deepEqual(made.selection(), { enabled: true, availableModels: ['gpt-6.2-sol', 'gpt-6-luna'], enabledModels: ['gpt-6-luna'] });
  // New Chat lists `models`: the ones on.
  assert.deepEqual(made.state().models, ['gpt-6-luna']);
  assert.deepEqual(made.state().availableModels, ['gpt-6.2-sol', 'gpt-6-luna']);
  bridge.codexEnabledModels = [];
  assert.deepEqual(made.selection().enabledModels, ['gpt-6.2-sol', 'gpt-6-luna']);
  made.setEnabledModels(['gpt-6.2-sol']);
  assert.deepEqual(saved, [['gpt-6.2-sol']]);
  bridge.enabled = false;
  assert.equal(made.selection().enabled, false, 'off with the openai-api switch');
  const readOnly = createOpenAICodexProvider({ readAppSettingValue: () => '' });
  assert.throws(() => readOnly.setEnabledModels([]), /cannot be saved/);
});

test('codexPlanTurnRunning: only a processing or queued codex-plan worker defers the refresh; an idle one does not', () => {
  assert.equal(codexPlanTurnRunning([{ kind: 'codex-plan', status: 'ready', queueDepth: 0 }]), false);
  assert.equal(codexPlanTurnRunning([{ kind: 'codex-plan', status: 'stopped' }]), false);
  assert.equal(codexPlanTurnRunning([{ kind: 'openai-codex', status: 'processing' }]), false);
  assert.equal(codexPlanTurnRunning([{ kind: 'codex-plan', status: 'processing', queueDepth: 0 }]), true);
  assert.equal(codexPlanTurnRunning([{ kind: 'codex-plan', status: 'ready', queueDepth: 1 }]), true);
  assert.equal(codexPlanTurnRunning(null), false);
});

test('account events: a sign-out and a change reach each listener, a throwing one stops no other, unsubscribe stops delivery', () => {
  let hooks = null;
  let refreshes = 0;
  const made = createOpenAICodexProvider({
    readAppSettingValue: () => '',
    dataDir: '/home/dev/data',
    createAccount: (options) => { hooks = options; return { startDailyRefresh: () => { refreshes += 1; } }; },
  });
  assert.equal(hooks.dataDir, '/home/dev/data');
  assert.equal(refreshes, 1);
  const heard = [];
  made.onAccountEvent(() => { throw new Error('listener broke'); });
  const off = made.onAccountEvent((event) => heard.push(event));
  hooks.onSignedOut({ reason: 'refresh_failed' });
  hooks.onSignedOut();
  hooks.onChange();
  assert.deepEqual(heard, [{ type: 'signed_out', reason: 'refresh_failed' }, { type: 'signed_out', reason: null }, { type: 'changed' }]);
  off();
  hooks.onChange();
  assert.equal(heard.length, 3);
});

test('copyThreadRollout copies a chat\'s thread between the two homes of this relay\'s data folder, and nowhere else', (t) => {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-codex-provider-')));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const thread = '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0002';
  const dated = ['sessions', '2026', '10', '25'];
  const name = `rollout-2026-10-25T12-00-00-${thread}.jsonl`;
  const keyHome = codexHomeFor(dataDir, 'conv-1');
  fs.mkdirSync(path.join(keyHome, ...dated), { recursive: true });
  fs.writeFileSync(path.join(keyHome, ...dated, name), '{"type":"session_meta"}\n');
  const made = createOpenAICodexProvider({
    readAppSettingValue: () => '',
    dataDir,
    // No account host: nothing of Codex starts in this test.
    createAccount: () => ({ startDailyRefresh() {} }),
    stateOptions: { findSdkDir: () => null, resolveBinary: () => ({ ok: false }) },
  });
  // A caller cannot name another data folder: the provider's own is used.
  const elsewhere = path.join(dataDir, 'elsewhere');
  const copy = made.copyThreadRollout({ conversationId: 'conv-1', threadId: thread, from: 'openai-codex', to: 'codex-plan', dataDir: elsewhere });
  const arrived = path.join(codexPlanHome(dataDir), ...dated, name);
  assert.equal(fs.readFileSync(arrived, 'utf8'), '{"type":"session_meta"}\n');
  assert.equal(fs.existsSync(elsewhere), false);
  copy.remove();
  assert.equal(fs.existsSync(arrived), false);
  assert.throws(() => made.copyThreadRollout({ conversationId: 'conv-1', threadId: '../auth', from: 'openai-codex', to: 'codex-plan' }));
});
