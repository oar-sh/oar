import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCursorProviderSettings } from './services/cursor-provider-settings.mjs';
import { createProviderModelStateStore } from './services/provider-model-state.mjs';

// The Cursor provider's getter and setter, the module server-runtime.mjs
// builds them from (services/cursor-provider-settings.mjs), run against an
// in-memory settings table. server-runtime.mjs boots a server on import, so
// its one call of the factory is read as text.
const source = fs.readFileSync(fileURLToPath(new URL('./server-runtime.mjs', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

test('runtime Cursor: the runtime builds the settings once, over its one model map', () => {
  assert.equal(source.split('createCursorProviderSettings(').length - 1, 1);
  assert.match(source, /\nconst \{ getCursorProviderSettings, [^\n]*\} = createCursorProviderSettings\(\{ readAppSettingValue, stmts, db, providerModelState, planUsageService \}\);\n/);
  assert.match(source, /\nconst providerModelState = createProviderModelStateStore\(\{/);
});

function createCursorProvider(initial = {}) {
  const values = new Map(Object.entries(initial));
  const readAppSettingValue = (key) => String(values.get(String(key || '').trim()) ?? '').trim();
  const stmts = {
    upsertAppSetting: { run: (key, value) => { values.set(key, String(value)); } },
    deleteAppSetting: { run: (key) => { values.delete(key); } },
    listRuntimeSessionProviderCandidates: { all: () => [] },
  };
  const providerModelState = createProviderModelStateStore({
    readSetting: readAppSettingValue,
    writeSetting: (key, value, stamp) => stmts.upsertAppSetting.run(key, value, stamp),
    now: () => new Date('2026-11-01T10:00:00Z'),
  });
  const { getCursorProviderSettings, setCursorProviderSettings } = createCursorProviderSettings({ readAppSettingValue, stmts, providerModelState });
  return { values, getCursorProviderSettings, setCursorProviderSettings };
}

const DISCOVERED = JSON.stringify(['composer-2.5', 'gpt-test-a', 'gpt-test-b', 'gpt-test-c']);

test('runtime Cursor: the upgrade through the getter shows what the old allowlist showed', () => {
  const cursor = createCursorProvider({
    cursor_api_key: 'crsr_test_1111111111',
    cursor_models: DISCOVERED,
    cursor_enabled_models: JSON.stringify(['gpt-test-b', 'gpt-test-retired']),
  });
  const settings = cursor.getCursorProviderSettings();
  assert.deepEqual(settings.models, ['gpt-test-b']);
  assert.equal('model' in settings, false, 'no default model');
  assert.equal(settings.autoEnableNew, true);
  assert.equal(settings.fallback, false);
  assert.deepEqual(settings.unseenModels, []);
  const stored = JSON.parse(cursor.values.get('cursor_model_state'));
  assert.equal(stored.models['gpt-test-a'].on, false);
  assert.equal(stored.models['composer-2.5'].on, false, 'no model is kept on as a default');
  assert.equal(stored.models['gpt-test-retired'].on, true);
  // The old key is left for a downgrade.
  assert.equal(cursor.values.get('cursor_enabled_models'), JSON.stringify(['gpt-test-b', 'gpt-test-retired']));
});

test('runtime Cursor: an empty save turns every model off; a save changes only what it showed', () => {
  const cursor = createCursorProvider({ cursor_api_key: 'crsr_test_1111111111', cursor_models: DISCOVERED });
  assert.deepEqual(cursor.getCursorProviderSettings().models, ['composer-2.5', 'gpt-test-a', 'gpt-test-b', 'gpt-test-c']);
  assert.equal(cursor.setCursorProviderSettings({ enabledModels: [] }).ok, true);
  assert.deepEqual(cursor.getCursorProviderSettings().models, []);
  // A model found after the modal was drawn (it showed a and b only) stays as it is.
  cursor.values.set('cursor_models', JSON.stringify([...JSON.parse(DISCOVERED), 'gpt-test-new']));
  cursor.setCursorProviderSettings({ enabledModels: ['gpt-test-a'], shownModels: ['composer-2.5', 'gpt-test-a', 'gpt-test-b'] });
  assert.deepEqual(cursor.getCursorProviderSettings().models, ['gpt-test-a', 'gpt-test-new']);
});

test('runtime Cursor: no default model is read, written or added to the list', () => {
  // A default model an older version stored stays in the table, unread.
  const cursor = createCursorProvider({ cursor_api_key: 'crsr_test_1111111111', cursor_models: JSON.stringify(['gpt-test-a']), cursor_model: 'gpt-test-old' });
  const settings = cursor.getCursorProviderSettings();
  assert.equal('model' in settings, false);
  assert.deepEqual(settings.availableModels, ['gpt-test-a']);
  const saved = cursor.setCursorProviderSettings({ model: 'gpt-test-other', enabled: true });
  assert.equal(saved.ok, true);
  assert.equal('model' in saved, false);
  assert.equal(cursor.values.get('cursor_model'), 'gpt-test-old', 'the stored key is left as it was');
  assert.deepEqual(cursor.getCursorProviderSettings().availableModels, ['gpt-test-a']);
});

test('runtime Cursor: removing the key keeps the map, a key added again finds it', () => {
  const cursor = createCursorProvider({ cursor_api_key: 'crsr_test_1111111111', cursor_models: DISCOVERED });
  cursor.setCursorProviderSettings({ enabledModels: ['gpt-test-c'] });
  assert.equal(cursor.setCursorProviderSettings({ remove: true }).ok, true);
  assert.equal(cursor.values.has('cursor_api_key'), false);
  assert.ok(cursor.values.has('cursor_model_state'));
  cursor.setCursorProviderSettings({ apiKey: 'crsr_test_2222222222' });
  // Discovery lists the models again.
  cursor.values.set('cursor_models', DISCOVERED);
  assert.deepEqual(cursor.getCursorProviderSettings().models, ['gpt-test-c']);
});
