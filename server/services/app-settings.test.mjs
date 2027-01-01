import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createAppSettings } from './app-settings.mjs';

// A settings table in memory, written through the same statements the relay uses.
function fakeTable() {
  const values = new Map();
  const stmts = {
    upsertAppSetting: { run: (key, value) => { values.set(key, value); } },
    deleteAppSetting: { run: (key) => { values.delete(key); } },
  };
  return { values, stmts, readAppSettingValue: (key) => values.get(key) ?? '' };
}

function build(table, extra = {}) {
  return createAppSettings({
    readAppSettingValue: table.readAppSettingValue,
    stmts: table.stmts,
    getSubagentRecordRetention: () => null,
    getRemoteRelayRegistry: () => null,
    ...extra,
  });
}

test('the app settings read their defaults while nothing is stored', () => {
  const settings = build(fakeTable());
  assert.equal(settings.getTurnCeilingMinutes(), 60);
  assert.equal(settings.getSubagentRecordRetentionDays(), 90);
  assert.equal(settings.getSharePathPrivacyMode(), 'filename');
  assert.equal(settings.getPwaAppName(), '');
});

test('the setters write the settings table and the getters read it back', () => {
  const table = fakeTable();
  const settings = build(table);
  assert.deepEqual(settings.setTurnCeilingMinutes(30), { ok: true, ceilingMinutes: 30 });
  assert.equal(table.values.get('turn_ceiling_minutes'), '30');
  assert.equal(settings.getTurnCeilingMinutes(), 30);
  assert.deepEqual(settings.setSharePathPrivacyMode('hide'), { ok: true, mode: 'hide' });
  assert.equal(table.values.get('share_path_privacy'), 'hide');
  assert.equal(settings.getSharePathPrivacyMode(), 'hide');
  assert.equal(settings.setSharePathPrivacyMode('nope').ok, false);
  assert.equal(table.values.get('share_path_privacy'), 'hide');
});

test('a new record retention schedules a sweep through the getter, once the sweep exists', () => {
  const table = fakeTable();
  let retention = null;
  const settings = build(table, { getSubagentRecordRetention: () => retention });
  assert.deepEqual(settings.setSubagentRecordRetentionDays(7), { ok: true, retentionDays: 7 });
  const sweeps = [];
  retention = { scheduleSweep: (ms) => sweeps.push(ms) };
  assert.deepEqual(settings.setSubagentRecordRetentionDays(14), { ok: true, retentionDays: 14 });
  assert.deepEqual(sweeps, [5_000]);
  assert.equal(table.values.get('subagent_record_retention_days'), '14');
  assert.equal(settings.getSubagentRecordRetentionDays(), 14);
});

test('a new app name tells the remote relay registry, once it exists', () => {
  const table = fakeTable();
  let registry = null;
  const settings = build(table, { getRemoteRelayRegistry: () => registry });
  assert.deepEqual(settings.setPwaAppName('  Relay   A '), { ok: true, appName: 'Relay A' });
  assert.equal(table.values.get('pwa_app_name'), 'Relay A');
  assert.equal(settings.getPwaAppName(), 'Relay A');
  let notified = 0;
  registry = { notifySelfChanged: () => { notified += 1; } };
  assert.deepEqual(settings.setPwaAppName(''), { ok: true, appName: '' });
  assert.equal(table.values.has('pwa_app_name'), false);
  assert.equal(notified, 1);
});

test('without the statements the setters answer that the settings are unavailable', () => {
  const settings = build(fakeTable(), { stmts: null });
  assert.deepEqual(settings.setTurnCeilingMinutes(30), { ok: false, error: 'Turn ceiling settings are unavailable' });
  assert.deepEqual(settings.setPwaAppName('Relay A'), { ok: false, status: 500, error: 'App name settings are unavailable' });
});

test('the last active device\'s locale: a supported locale or nothing', () => {
  const table = fakeTable();
  const settings = build(table);
  assert.equal(settings.getUiLocaleLast(), '');
  assert.deepEqual(settings.setUiLocaleLast('de'), { ok: true, locale: 'de' });
  assert.equal(table.values.get('ui_locale_last'), 'de');
  assert.deepEqual(settings.setUiLocaleLast('pt-BR'), { ok: false, status: 400, error: 'locale must be one of the supported locales' });
  assert.equal(settings.getUiLocaleLast(), 'de');
  table.values.set('ui_locale_last', 'nonsense');
  assert.equal(settings.getUiLocaleLast(), '');
  assert.deepEqual(build(fakeTable(), { stmts: null }).setUiLocaleLast('de'), { ok: false, status: 500, error: 'Locale settings are unavailable' });
});

test('the runtime builds the app settings once and reads the later state through getters', () => {
  const runtimeSource = fs.readFileSync(fileURLToPath(new URL('../server-runtime.mjs', import.meta.url)), 'utf8');
  assert.equal(runtimeSource.split('createAppSettings(').length - 1, 1);
  assert.match(runtimeSource, /\nconst \{ getTurnCeilingMinutes, setTurnCeilingMinutes, getSubagentRecordRetentionDays, setSubagentRecordRetentionDays, getSharePathPrivacyMode, setSharePathPrivacyMode, getPwaAppName, setPwaAppName, getUiLocaleLast, setUiLocaleLast \} = createAppSettings\(\{ readAppSettingValue, stmts, getSubagentRecordRetention: \(\) => subagentRecordRetention, getRemoteRelayRegistry: \(\) => remoteRelayRegistry, onDeviceUiLocale: \(deviceId, locale\) => pushDispatchService\.setDeviceLocale\(deviceId, locale\) \}\);\n/);
});
