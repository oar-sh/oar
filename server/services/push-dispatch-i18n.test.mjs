import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { createPushDispatchService, normalizePushPreferences, pushText, renderPushNotification } from './push-dispatch-service.mjs';
import { createAppSettings } from './app-settings.mjs';
import { PUSH_SUBSCRIPTIONS_SCHEMA } from '../migrations/0003-push-subscriptions.mjs';
import { tServer } from '../i18n.mjs';
import { TRANSLATED_LOCALES } from '../public/app/i18n-core.mjs';
import { englishCatalog, tEn } from '../public/app/i18n-test-helper.mjs';

// Push in the device's language (SRV-PUSH, R3): the locale kept in the
// subscription's preferences, else the last active device's, else English.
// The webpush here is a recorder: nothing is sent.

const en = (key) => englishCatalog()[key];

function makeService({ uiLocaleLast = () => '' } = {}) {
  const db = new Database(':memory:');
  db.exec(PUSH_SUBSCRIPTIONS_SCHEMA);
  db.exec('CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, created TEXT, updated TEXT);');
  const sent = [];
  let n = 0;
  const service = createPushDispatchService({
    db,
    webpush: { sendNotification: async (subscription, payload) => { sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) }); return { statusCode: 201 }; } },
    hasActiveDevice: () => false,
    recordStatusEvent: () => {},
    uuid: () => `sub-${++n}`,
    logger: { warn: () => {} },
    uiLocaleLast,
  });
  const subscribe = (deviceId, preferences = {}) => service.upsertSubscription({
    deviceId, label: deviceId, endpoint: `https://push.example/${deviceId}`, keys: { p256dh: 'p', auth: 'a' }, preferences,
  }).device;
  return { db, service, sent, subscribe };
}

test('the preferences keep a supported locale, and only then', () => {
  assert.equal(Object.hasOwn(normalizePushPreferences({}), 'locale'), false, 'no locale: the shape as before');
  assert.equal(normalizePushPreferences({ locale: 'zh-tw' }).locale, 'zh-TW');
  assert.equal(Object.hasOwn(normalizePushPreferences({ locale: 'xx' }), 'locale'), false);
  assert.equal(Object.hasOwn(normalizePushPreferences({ locale: 'en-XA' }), 'locale'), false);
});

test('a device\'s locale: set by its report, kept by preferences saved without one', () => {
  const { service, subscribe } = makeService();
  const phone = subscribe('device-phone');
  subscribe('device-laptop');
  assert.equal(service.setDeviceLocale('device-phone', 'ja'), 1);
  assert.equal(service.getDevice(phone.id).preferences.locale, 'ja');
  assert.equal(service.listDevices().find((device) => device.deviceId === 'device-laptop').preferences.locale, undefined);
  // The push settings save what their controls show (no locale): the locale stays.
  const saved = service.updateDevice(phone.id, { preferences: { enabled: true, content: { preview: 'full' } } }).device;
  assert.equal(saved.preferences.locale, 'ja');
  assert.equal(saved.preferences.content.preview, 'full');
  // A re-subscribe of the same endpoint keeps it too; one with a locale sets it.
  assert.equal(subscribe('device-phone').preferences.locale, 'ja');
  assert.equal(subscribe('device-phone', { locale: 'fr' }).preferences.locale, 'fr');
  // Unknown device or locale: nothing changes.
  assert.equal(service.setDeviceLocale('device-none', 'de'), 0);
  assert.equal(service.setDeviceLocale('device-phone', 'xx'), 0);
  assert.equal(service.setDeviceLocale('device-phone', 'fr'), 0, 'the same locale again changes nothing');
});

test('each locale: titles and fixed bodies from the catalog, the agent\'s text and titles as written', () => {
  for (const locale of ['en', ...TRANSLATED_LOCALES]) {
    const prefs = normalizePushPreferences({ locale, content: { includeTitle: true, preview: 'full' } });
    const done = renderPushNotification({ type: 'turnComplete', conversationTitle: 'Parser work', body: 'All tests pass.' }, prefs);
    assert.equal(done.title, `${tServer(locale, 'push.turnComplete.title', en('push.turnComplete.title'))} — Parser work`, locale);
    assert.equal(done.body, 'All tests pass.', `${locale}: the preview as the agent wrote it`);
    const hidden = renderPushNotification({ type: 'question', providerName: 'Claude', body: 'Which colour?' }, normalizePushPreferences({ locale }));
    assert.equal(hidden.title, tServer(locale, 'push.question.providerTitle', en('push.question.providerTitle'), { name: 'Claude' }), locale);
    assert.equal(hidden.body, tServer(locale, 'push.question.generic', en('push.question.generic')), locale);
    const remote = renderPushNotification({ type: 'question', relayName: 'example', remoteKind: 'approval', variant: 'agent_right' }, normalizePushPreferences({ locale }));
    assert.equal(remote.title, tServer(locale, 'push.remote.approvalTitle', en('push.remote.approvalTitle'), { relay: 'example' }), locale);
    assert.equal(remote.body, tServer(locale, 'push.remote.sessionWaits', en('push.remote.sessionWaits'), { kind: tServer(locale, 'serverCommon.approval.agentRight', en('serverCommon.approval.agentRight')) }), locale);
    // A caller's own text is a function of the locale; finished English stays as it is.
    const hold = renderPushNotification({ type: 'hostSuspend', body: (l) => tServer(l, 'push.hostSuspend.now', en('push.hostSuspend.now')) }, normalizePushPreferences({ locale }));
    assert.equal(hold.body, tServer(locale, 'push.hostSuspend.now', en('push.hostSuspend.now')), locale);
    assert.equal(pushText('As given', locale), 'As given');
  }
});

test('the subscription\'s locale wins; without one the last active device\'s; else English', async () => {
  let last = 'de';
  const { service, sent, subscribe } = makeService({ uiLocaleLast: () => last });
  subscribe('device-a', { locale: 'ja' });
  subscribe('device-b');
  await service.notifyTurnFailed({ conversationId: null, text: 'boom' });
  const byEndpoint = Object.fromEntries(sent.map(({ endpoint, payload }) => [endpoint, payload.title]));
  assert.equal(byEndpoint['https://push.example/device-a'], tServer('ja', 'push.turnFailed.title', en('push.turnFailed.title')));
  assert.equal(byEndpoint['https://push.example/device-b'], tServer('de', 'push.turnFailed.title', en('push.turnFailed.title')));
  last = '';
  sent.length = 0;
  await service.notifyCliOffline();
  // cliOffline is off by default: turn it on for device-b only.
  service.updateDevice(service.listDevices().find((device) => device.deviceId === 'device-b').id, { preferences: { events: { cliOffline: true } } });
  await service.notifyCliOffline();
  assert.deepEqual(sent.map(({ payload }) => payload.title), [tEn('push.cliOffline.title')]);
});

test('POST /api/settings/ui-locale with the device id gives that device\'s subscriptions the locale', () => {
  const values = new Map();
  const told = [];
  const settings = createAppSettings({
    readAppSettingValue: (key) => values.get(key) ?? '',
    stmts: { upsertAppSetting: { run: (key, value) => values.set(key, value) } },
    getSubagentRecordRetention: () => null,
    getRemoteRelayRegistry: () => null,
    onDeviceUiLocale: (deviceId, locale) => told.push([deviceId, locale]),
  });
  assert.equal(settings.setUiLocaleLast('es', { deviceId: 'device-a' }).ok, true);
  assert.equal(settings.setUiLocaleLast('fr').ok, true);
  assert.equal(settings.setUiLocaleLast('xx', { deviceId: 'device-a' }).ok, false);
  assert.deepEqual(told, [['device-a', 'es']]);
  assert.equal(settings.getUiLocaleLast(), 'fr');
});
