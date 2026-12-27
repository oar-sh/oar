import test from 'node:test';
import assert from 'node:assert/strict';

import { createOpenAIProviderSettings, OPENAI_LAST_CALL_SETTING_KEY, openAILastCallView } from './openai-provider-settings.mjs';

// An obviously fake key.
const KEY = 'sk-proj-FAKE0123456789WXYZ';

function setup(initial = {}) {
  const values = new Map(Object.entries(initial));
  const stmts = {
    upsertAppSetting: { run: (key, value) => values.set(key, String(value)) },
    deleteAppSetting: { run: (key) => values.delete(key) },
  };
  const providerModelState = {
    resolve: (_provider, { availableModels }) => ({ models: availableModels, autoEnableNew: true, fallback: false, unseen: [] }),
    reconcile: () => ({ added: [] }),
    select: () => {},
  };
  const settings = createOpenAIProviderSettings({ readAppSettingValue: (key) => values.get(key) ?? '', stmts, providerModelState });
  const lastCall = () => (values.has(OPENAI_LAST_CALL_SETTING_KEY) ? JSON.parse(values.get(OPENAI_LAST_CALL_SETTING_KEY)) : undefined);
  return { values, settings, lastCall };
}

async function withFetch(fake, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('a saved key is untested until a real call; the call\'s result is what the settings show', async () => {
  const fx = setup();
  assert.deepEqual(fx.settings.getOpenAIProviderSettings().lastCall, { state: 'none', at: null, source: null, error: null });
  assert.equal(fx.settings.setOpenAIProviderSettings({ apiKey: KEY, baseUrl: 'https://api.example.com/v1' }).ok, true);
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.state, 'untested');

  // A wrong key: OpenAI's answer quotes it masked; the stored error does not.
  const wrong = await withFetch(async () => new Response('{"error":{"message":"Incorrect API key provided: sk-proj-************WXYZ.","code":"invalid_api_key"}}', { status: 401 }),
    () => fx.settings.refreshOpenAIProviderModels());
  assert.equal(wrong.ok, false);
  assert.doesNotMatch(wrong.error, /sk-proj|WXYZ/);
  const failed = fx.settings.getOpenAIProviderSettings().lastCall;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.source, 'models');
  assert.match(failed.error, /^OpenAI model discovery failed \(401\): .*Incorrect API key provided: \[key\]\./);
  assert.doesNotMatch(JSON.stringify(fx.lastCall()), /sk-proj|WXYZ/);

  // A base URL that never answers: the fetch gives up.
  await withFetch(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); },
    () => fx.settings.refreshOpenAIProviderModels());
  assert.deepEqual([fx.settings.getOpenAIProviderSettings().lastCall.state, fx.settings.getOpenAIProviderSettings().lastCall.error], ['failed', 'The operation was aborted due to timeout']);

  // An image turn or audio step notes its own result.
  fx.settings.getOpenAIProviderSettings().noteCall({ ok: true, source: 'audio' });
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.state, 'ok');
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.source, 'audio');
  fx.settings.noteOpenAICall({ ok: false, source: 'image', error: `refused ${KEY}` });
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.error, 'refused [key]');

  // The same key again keeps the result; a new key or another base URL is untested again.
  fx.settings.setOpenAIProviderSettings({ apiKey: KEY });
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.state, 'failed');
  fx.settings.setOpenAIProviderSettings({ baseUrl: 'https://other.example.com/v1' });
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.state, 'untested');
  fx.settings.noteOpenAICall({ ok: true, source: 'models' });
  fx.settings.setOpenAIProviderSettings({ apiKey: 'sk-proj-otherFAKE0123' });
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.state, 'untested');
});

test('a model list that answers marks the key working; removing the key forgets the result', async () => {
  const fx = setup();
  fx.settings.setOpenAIProviderSettings({ apiKey: KEY });
  const listed = await withFetch(async () => new Response(JSON.stringify({ data: [{ id: 'gpt-image-2' }] }), { status: 200 }),
    () => fx.settings.refreshOpenAIProviderModels());
  assert.equal(listed.ok, true);
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.state, 'ok');
  assert.equal(fx.settings.setOpenAIProviderSettings({ remove: true }).ok, true);
  assert.equal(fx.lastCall(), undefined);
  assert.equal(fx.settings.getOpenAIProviderSettings().lastCall.state, 'none');
  // Without a key nothing is noted.
  fx.settings.noteOpenAICall({ ok: true, source: 'image' });
  assert.equal(fx.lastCall(), undefined);
});

test('removing the key here switches the OpenAI API chats off too', () => {
  const fx = setup({ openai_api_key: KEY, openai_enabled: 'true', openai_codex_enabled: 'true' });
  assert.equal(fx.settings.setOpenAIProviderSettings({ remove: true }).ok, true);
  assert.equal(fx.values.has('openai_api_key'), false);
  assert.equal(fx.values.get('openai_codex_enabled'), 'false');
});

test('openAILastCallView reads what was stored, and nothing it cannot read', () => {
  assert.equal(openAILastCallView('', true).state, 'untested');
  assert.equal(openAILastCallView('not json', true).state, 'untested');
  assert.equal(openAILastCallView('{"ok":"yes"}', true).state, 'untested');
  assert.deepEqual(openAILastCallView('{"ok":true,"at":"2026-12-21T10:00:00.000Z","source":"weird"}', true), { state: 'ok', at: '2026-12-21T10:00:00.000Z', source: null, error: null });
  assert.equal(openAILastCallView('{"ok":false,"error":""}', true).error, 'failed');
  assert.equal(openAILastCallView('{"ok":true}', false).state, 'none');
});
