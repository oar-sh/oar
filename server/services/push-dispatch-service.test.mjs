import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import {
  createPushDispatchService,
  ensurePushVapidKeys,
  normalizePushPreferences,
  renderPushNotification,
  PUSH_EVENT_TYPES,
  PUSH_SEND_TIMEOUT_MS,
  NEW_SIGNIN_COALESCE_MS,
  NEW_SIGNIN_TAG,
} from './push-dispatch-service.mjs';
import { PUSH_SUBSCRIPTIONS_SCHEMA } from '../migrations/0003-push-subscriptions.mjs';
import { questionCardHeadLabel } from '../public/app/conversation-provider-indicator.mjs';
import { tServer } from '../i18n.mjs';
import { escapeRe, tEn } from '../public/app/i18n-test-helper.mjs';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(PUSH_SUBSCRIPTIONS_SCHEMA);
  db.exec(`
    CREATE TABLE conversations (
      id TEXT PRIMARY KEY,
      title TEXT,
      created TEXT,
      updated TEXT
    );
  `);
  return db;
}

let uuidCounter = 0;
function nextUuid() {
  uuidCounter += 1;
  return `sub-${uuidCounter}`;
}

function makeService(db, {
  hasActiveDevice = () => false,
  webpush = { sendNotification: async () => ({ statusCode: 201 }) },
  recordStatusEvent,
  now,
} = {}) {
  const statusEvents = [];
  const service = createPushDispatchService({
    db,
    webpush,
    hasActiveDevice,
    ...(now ? { now } : {}),
    recordStatusEvent: recordStatusEvent || ((type, details) => statusEvents.push({ type, details })),
    uuid: nextUuid,
    logger: { warn: () => {} },
  });
  return { service, statusEvents };
}

function subscribeDevice(service, { deviceId = 'device-1', endpoint = `https://push.example/${deviceId}`, preferences } = {}) {
  const result = service.upsertSubscription({
    deviceId,
    label: deviceId,
    endpoint,
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
    preferences,
  });
  assert.equal(result.ok, true);
  return result.device;
}

// ── Preference normalization ───────────────────────────────────────────────

test('normalizePushPreferences fills safe defaults', () => {
  const prefs = normalizePushPreferences(null);
  assert.equal(prefs.enabled, true);
  assert.deepEqual(prefs.events, {
    question: true,
    turnComplete: true,
    turnFailed: true,
    board: true,
    cliOffline: false,
    hostSuspend: true,
    relayRestart: true,
    newSignIn: true,
    storageHold: true,
  });
  assert.deepEqual(prefs.content, { includeTitle: false, preview: 'none', previewChars: 80 });
});

test('normalizePushPreferences clamps preview chars and rejects unknown preview modes', () => {
  const prefs = normalizePushPreferences({
    content: { preview: 'everything', previewChars: 99999 },
  });
  assert.equal(prefs.content.preview, 'none');
  assert.equal(prefs.content.previewChars, 500);
  assert.equal(normalizePushPreferences({ content: { previewChars: 1 } }).content.previewChars, 20);
});

// ── Payload rendering per content-preference combination ──────────────────

const RENDER_EVENT = {
  type: 'question',
  conversationTitle: 'Fix the login flow',
  body: 'Should I use bcrypt or argon2 for password hashing in the new auth module?',
  data: { questionId: 'q-1', conversationId: 'conv-1' },
};

test('render: generic body and no title by default', () => {
  const payload = renderPushNotification(RENDER_EVENT, normalizePushPreferences(null));
  assert.equal(payload.title, tEn('push.question.title'));
  assert.equal(payload.body, tEn('push.question.generic'));
  assert.equal(payload.data.type, 'question');
  assert.equal(payload.data.questionId, 'q-1');
  assert.ok(payload.tag.includes('question'));
  assert.ok(Number.isFinite(payload.timestamp));
});

test('render: conversation title is appended when includeTitle is on', () => {
  const payload = renderPushNotification(RENDER_EVENT, {
    content: { includeTitle: true, preview: 'none' },
  });
  assert.equal(payload.title, `${tEn('push.question.title')} — Fix the login flow`);
  assert.equal(payload.body, tEn('push.question.generic'));
});

test('render: truncated preview honors previewChars and adds an ellipsis', () => {
  const payload = renderPushNotification(RENDER_EVENT, {
    content: { preview: 'truncated', previewChars: 24 },
  });
  assert.equal(payload.body, `${RENDER_EVENT.body.slice(0, 24)}…`);
});

test('render: truncated preview shorter than the limit is untouched', () => {
  const payload = renderPushNotification(
    { ...RENDER_EVENT, body: 'Short question?' },
    { content: { preview: 'truncated', previewChars: 80 } },
  );
  assert.equal(payload.body, 'Short question?');
});

test('render: full preview carries the whole text', () => {
  const payload = renderPushNotification(RENDER_EVENT, { content: { preview: 'full' } });
  assert.equal(payload.body, RENDER_EVENT.body);
});

test('render: full preview is capped below the push payload limit', () => {
  const payload = renderPushNotification(
    { ...RENDER_EVENT, body: 'x'.repeat(10_000) },
    { content: { preview: 'full' } },
  );
  assert.ok(payload.body.length <= 2000);
});

test('render: title and full preview combine', () => {
  const payload = renderPushNotification(RENDER_EVENT, {
    content: { includeTitle: true, preview: 'full' },
  });
  assert.equal(payload.title, `${tEn('push.question.title')} — Fix the login flow`);
  assert.equal(payload.body, RENDER_EVENT.body);
});

test('render: cliOffline keeps its fixed body regardless of preview mode', () => {
  const payload = renderPushNotification(
    { type: 'cliOffline', body: 'should be ignored' },
    { content: { preview: 'full' } },
  );
  assert.equal(payload.body, tEn('push.cliOffline.generic'));
});

test('render: distinct tags per event so notifications stack', () => {
  const first = renderPushNotification({ type: 'question', data: { questionId: 'q-1' } }, null);
  const second = renderPushNotification({ type: 'question', data: { questionId: 'q-2' } }, null);
  assert.notEqual(first.tag, second.tag);
});

test('render: a question names the provider that asks, or no provider at all', () => {
  const prefs = normalizePushPreferences(null);
  for (const [providerName, title] of [
    ['Claude', tEn('push.question.providerTitle', { name: 'Claude' })],
    ['Cursor', tEn('push.question.providerTitle', { name: 'Cursor' })],
    ['Copilot', tEn('push.question.providerTitle', { name: 'Copilot' })],
    [null, tEn('push.question.title')],
  ]) {
    assert.equal(renderPushNotification({ ...RENDER_EVENT, providerName }, prefs).title, title);
  }
  const titled = renderPushNotification({ ...RENDER_EVENT, providerName: 'Grok' }, { content: { includeTitle: true } });
  assert.equal(titled.title, `${tEn('push.question.providerTitle', { name: 'Grok' })} — Fix the login flow`);
  // The tag names the relay, not one provider.
  assert.match(renderPushNotification(RENDER_EVENT, prefs).tag, /^oar-question-q-1$/);
});

test('render: every event type has a label', () => {
  for (const type of PUSH_EVENT_TYPES) {
    const payload = renderPushNotification({ type }, null);
    assert.ok(payload.title.length > 0, `title for ${type}`);
    assert.ok(payload.body.length > 0, `body for ${type}`);
    assert.equal(payload.data.type, type);
  }
});

// ── VAPID key persistence ──────────────────────────────────────────────────

test('ensurePushVapidKeys generates once and is stable afterwards', () => {
  const settings = new Map();
  const stmts = {
    getAppSetting: { get: (key) => (settings.has(key) ? { value: settings.get(key) } : undefined) },
    upsertAppSetting: { run: (key, value) => settings.set(key, value) },
  };
  let generateCalls = 0;
  const generateVapidKeys = () => {
    generateCalls += 1;
    return { publicKey: `pub-${generateCalls}`, privateKey: `priv-${generateCalls}` };
  };
  const first = ensurePushVapidKeys(stmts, { generateVapidKeys });
  assert.equal(first.generated, true);
  assert.equal(first.publicKey, 'pub-1');
  const second = ensurePushVapidKeys(stmts, { generateVapidKeys });
  assert.equal(second.generated, false);
  assert.equal(second.publicKey, 'pub-1');
  assert.equal(generateCalls, 1);
});

// ── Suppression ────────────────────────────────────────────────────────────

test('deleteDevicesForDevice removes every subscription of one device (a signed-out browser), and only those', () => {
  const db = makeDb();
  const { service } = makeService(db);
  subscribeDevice(service, { deviceId: 'phone', endpoint: 'https://push.example/phone-a' });
  subscribeDevice(service, { deviceId: 'phone', endpoint: 'https://push.example/phone-b' });
  subscribeDevice(service, { deviceId: 'laptop' });
  assert.equal(service.deleteDevicesForDevice('phone'), 2);
  assert.deepEqual(service.listDevices().map((device) => device.deviceId), ['laptop']);
  assert.equal(service.deleteDevicesForDevice(''), 0);
  assert.equal(service.deleteDevicesForDevice('phone'), 0);
});

test('dispatch is suppressed while any device is active', async () => {
  const db = makeDb();
  const sends = [];
  const { service, statusEvents } = makeService(db, {
    hasActiveDevice: () => true,
    webpush: { sendNotification: async (...args) => { sends.push(args); } },
  });
  subscribeDevice(service);
  const result = await service.dispatch({ type: 'question', body: 'hello' });
  assert.equal(result.outcome, 'suppressed');
  assert.equal(sends.length, 0);
  assert.equal(statusEvents[0]?.type, 'push-suppressed');
});

test('dispatch fails closed (suppresses) when active-device state is unknown', async () => {
  const db = makeDb();
  const sends = [];
  const { service } = makeService(db, {
    hasActiveDevice: () => { throw new Error('io not ready'); },
    webpush: { sendNotification: async (...args) => { sends.push(args); } },
  });
  subscribeDevice(service);
  const result = await service.dispatch({ type: 'question', body: 'hello' });
  assert.equal(result.outcome, 'suppressed');
  assert.equal(sends.length, 0);
});

// ── Per-event filtering ────────────────────────────────────────────────────

test('dispatch honors per-event toggles and the enabled flag per device', async () => {
  const db = makeDb();
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (subscription) => { sends.push(subscription.endpoint); } },
  });
  subscribeDevice(service, { deviceId: 'wants-questions', preferences: { events: { question: true, turnComplete: false } } });
  subscribeDevice(service, { deviceId: 'no-questions', preferences: { events: { question: false, turnComplete: true } } });
  subscribeDevice(service, { deviceId: 'disabled', preferences: { enabled: false, events: { question: true } } });

  await service.dispatch({ type: 'question', body: 'q' });
  assert.deepEqual(sends, ['https://push.example/wants-questions']);

  sends.length = 0;
  await service.dispatch({ type: 'turnComplete', body: 'done' });
  assert.deepEqual(sends, ['https://push.example/no-questions']);
});

test('a queued relay restart that waited its maximum pushes its own text, on by default', async () => {
  const db = makeDb();
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (subscription, payload) => { sends.push(JSON.parse(payload)); } },
  });
  subscribeDevice(service, { deviceId: 'defaults' });
  await service.notifyRelayRestart({ body: 'The queued relay restart has waited 30 min for 1 session. Restart now, keep waiting or cancel it.' });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].title, tEn('push.relayRestart.title'));
  assert.match(sends[0].body, /waited 30 min for 1 session/);
  assert.equal(sends[0].data.type, 'relayRestart');
});

test('cliOffline is opt-in: default preferences do not receive it', async () => {
  const db = makeDb();
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (subscription) => { sends.push(subscription.endpoint); } },
  });
  subscribeDevice(service, { deviceId: 'defaults' });
  const result = await service.dispatch({ type: 'cliOffline' });
  assert.equal(result.outcome, 'no-subscribers');
  assert.equal(sends.length, 0);
});

// ── Per-device content rendering ───────────────────────────────────────────

test('the same event renders differently per device content preferences', async () => {
  const db = makeDb();
  db.prepare(`INSERT INTO conversations (id, title, created, updated) VALUES (?, ?, ?, ?)`)
    .run('conv-1', 'Refactor auth', '2026-01-01', '2026-01-01');
  const payloads = new Map();
  const { service } = makeService(db, {
    webpush: {
      sendNotification: async (subscription, body) => {
        payloads.set(subscription.endpoint, JSON.parse(body));
      },
    },
  });
  subscribeDevice(service, { deviceId: 'generic' });
  subscribeDevice(service, {
    deviceId: 'full',
    preferences: { content: { includeTitle: true, preview: 'full' } },
  });

  await service.dispatch({ type: 'question', conversationId: 'conv-1', body: 'Which database should I use?' });

  const generic = payloads.get('https://push.example/generic');
  assert.equal(generic.title, tEn('push.question.title'));
  assert.equal(generic.body, tEn('push.question.generic'));

  const full = payloads.get('https://push.example/full');
  assert.equal(full.title, `${tEn('push.question.title')} — Refactor auth`);
  assert.equal(full.body, 'Which database should I use?');
});

// ── Subscription pruning ───────────────────────────────────────────────────

function webPushError(statusCode) {
  const error = new Error(`push failed ${statusCode}`);
  error.statusCode = statusCode;
  return error;
}

test('a 410 Gone deletes the subscription row', async () => {
  const db = makeDb();
  const { service, statusEvents } = makeService(db, {
    webpush: { sendNotification: async () => { throw webPushError(410); } },
  });
  subscribeDevice(service, { deviceId: 'gone' });
  await service.dispatch({ type: 'question', body: 'q' });
  assert.equal(service.listDevices().length, 0);
  assert.ok(statusEvents.some((event) => event.type === 'push-subscription-pruned'));
});

test('a 404 deletes the subscription row', async () => {
  const db = makeDb();
  const { service } = makeService(db, {
    webpush: { sendNotification: async () => { throw webPushError(404); } },
  });
  subscribeDevice(service, { deviceId: 'gone' });
  await service.dispatch({ type: 'question', body: 'q' });
  assert.equal(service.listDevices().length, 0);
});

test('other errors increment failure_count and record last_error, keeping the row', async () => {
  const db = makeDb();
  const { service } = makeService(db, {
    webpush: { sendNotification: async () => { throw webPushError(500); } },
  });
  subscribeDevice(service, { deviceId: 'flaky' });
  await service.dispatch({ type: 'question', body: 'q' });
  const [device] = service.listDevices();
  assert.equal(device.failureCount, 1);
  assert.match(device.lastError, /push failed 500/);
});

test('a subscription is pruned after repeated non-410 failures', async () => {
  const db = makeDb();
  const { service } = makeService(db, {
    webpush: { sendNotification: async () => { throw webPushError(500); } },
  });
  subscribeDevice(service, { deviceId: 'dead' });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await service.dispatch({ type: 'question', body: 'q' });
  }
  assert.equal(service.listDevices().length, 0);
});

test('a successful send resets the failure counter', async () => {
  const db = makeDb();
  let fail = true;
  const { service } = makeService(db, {
    webpush: {
      sendNotification: async () => {
        if (fail) throw webPushError(500);
      },
    },
  });
  subscribeDevice(service, { deviceId: 'recovering' });
  await service.dispatch({ type: 'question', body: 'q' });
  assert.equal(service.listDevices()[0].failureCount, 1);
  fail = false;
  await service.dispatch({ type: 'question', body: 'q' });
  const [device] = service.listDevices();
  assert.equal(device.failureCount, 0);
  assert.equal(device.lastError, null);
  assert.ok(device.lastSuccessAt);
});

// ── Robustness ─────────────────────────────────────────────────────────────

test('dispatch never throws, even when webpush throws synchronously', async () => {
  const db = makeDb();
  const { service } = makeService(db, {
    webpush: { sendNotification: () => { throw new Error('sync boom'); } },
  });
  subscribeDevice(service);
  const result = await service.dispatch({ type: 'question', body: 'q' });
  assert.equal(result.outcome, 'dispatched');
  assert.equal(result.sent, 0);
});

test('dispatch rejects unknown event types without touching subscriptions', async () => {
  const db = makeDb();
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (...args) => { sends.push(args); } },
  });
  subscribeDevice(service);
  const result = await service.dispatch({ type: 'not-a-type', body: 'q' });
  assert.equal(result.outcome, 'invalid-type');
  assert.equal(sends.length, 0);
});

// ── Turns another relay's agent started (remote relays) ──────

function addMessagesTable(db) {
  db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, text TEXT, origin_json TEXT)`);
  db.prepare(`INSERT INTO messages (id, conversation_id, role, text, origin_json) VALUES (?, ?, 'user', ?, ?)`)
    .run('msg-agent', 'conv-1', 'from an agent', JSON.stringify({ kind: 'agent', relayId: 'relay-id-win', relayName: 'win-test', hops: 1 }));
  db.prepare(`INSERT INTO messages (id, conversation_id, role, text, origin_json) VALUES (?, ?, 'user', ?, NULL)`)
    .run('msg-user', 'conv-1', 'from the user');
}

test('an agent-started turn pushes neither "reply ready" nor "failed"; the user\'s turns still do', async () => {
  const db = makeDb();
  addMessagesTable(db);
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { sends.push(JSON.parse(body).data.type); } },
  });
  subscribeDevice(service);

  assert.deepEqual(
    await service.notifyTurnComplete({ conversationId: 'conv-1', messageId: 'reply-1', sourceMessageId: 'msg-agent', text: 'done' }),
    { outcome: 'remote-agent' },
  );
  assert.deepEqual(
    await service.notifyTurnFailed({ conversationId: 'conv-1', messageId: 'reply-2', sourceMessageId: 'msg-agent', text: 'failed' }),
    { outcome: 'remote-agent' },
  );
  assert.deepEqual(sends, []);

  await service.notifyTurnComplete({ conversationId: 'conv-1', messageId: 'reply-3', sourceMessageId: 'msg-user', text: 'done' });
  await service.notifyTurnFailed({ conversationId: 'conv-1', messageId: 'reply-4', sourceMessageId: 'msg-user', text: 'failed' });
  // Callers that do not name the turn's message keep the old behaviour.
  await service.notifyTurnComplete({ conversationId: 'conv-1', messageId: 'reply-5', text: 'done' });
  assert.deepEqual(sends, ['turnComplete', 'turnFailed', 'turnComplete']);
});

test('a turn that answers relay events pushes neither "reply ready" nor "failed"; its questions still do', async () => {
  const db = makeDb();
  db.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, text TEXT, origin_json TEXT, kind TEXT)`);
  db.prepare(`INSERT INTO messages (id, conversation_id, role, text, kind) VALUES ('msg-event', 'conv-watcher', 'user', '[relay event · automated message from OAR]', 'relay-event')`).run();
  db.prepare(`INSERT INTO messages (id, conversation_id, role, text) VALUES ('msg-user', 'conv-watcher', 'user', 'from the user')`).run();
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { sends.push(JSON.parse(body).data.type); } },
  });
  subscribeDevice(service);
  assert.deepEqual(
    await service.notifyTurnComplete({ conversationId: 'conv-watcher', messageId: 'reply-1', sourceMessageId: 'msg-event', text: 'noted' }),
    { outcome: 'relay-event' },
  );
  assert.deepEqual(
    await service.notifyTurnFailed({ conversationId: 'conv-watcher', messageId: 'reply-2', sourceMessageId: 'msg-event', text: 'failed' }),
    { outcome: 'relay-event' },
  );
  assert.deepEqual(sends, []);
  await service.notifyTurnComplete({ conversationId: 'conv-watcher', messageId: 'reply-3', sourceMessageId: 'msg-user', text: 'done' });
  await service.notifyQuestion({ id: 'q-1', conversationId: 'conv-watcher', prompt: 'Merge now?', choices: ['Yes'] });
  assert.deepEqual(sends, ['turnComplete', 'question']);
});

test('question pushes from an agent-started turn are unchanged', async () => {
  const db = makeDb();
  addMessagesTable(db);
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { sends.push(JSON.parse(body).data.type); } },
  });
  subscribeDevice(service);
  const result = await service.notifyQuestion({ id: 'q-1', conversationId: 'conv-1', prompt: 'Which report?', choices: ['A', 'B'] });
  assert.equal(result.outcome, 'dispatched');
  assert.deepEqual(sends, ['question']);
});

test('a question push carries the card\'s session for its choice buttons; a paired relay\'s card carries none', async () => {
  const db = makeDb();
  const payloads = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { payloads.push(JSON.parse(body)); } },
  });
  subscribeDevice(service);
  await service.notifyQuestion({ id: 'q-s1', conversationId: 'conv-1', prompt: 'Ship it?', choices: ['Ship', 'Hold'], sdkSessionId: 'sdk-fixture-9a0' });
  await service.notifyQuestion({ id: 'q-s2', conversationId: 'conv-1', prompt: 'Ship it?', choices: ['Ship'] });
  assert.equal(payloads[0].data.sdkSessionId, 'sdk-fixture-9a0');
  assert.equal('sdkSessionId' in payloads[1].data, false, 'a card without a session names none');
  const remote = renderPushNotification({ type: 'question', relayName: 'lab-relay', remoteKind: 'ask_user', data: { questionId: 'q-r', choices: ['A'], sdkSessionId: 'sdk-fixture-9a0' } }, null);
  assert.equal('sdkSessionId' in remote.data, false);
  assert.equal('questionId' in remote.data, false);
});

test('an approval, a Safety check or a tool permission pushes without buttons or session; an ask and a question keep them', async () => {
  const db = makeDb();
  const payloads = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { payloads.push(JSON.parse(body).data); } },
  });
  subscribeDevice(service);
  const card = (id, context) => ({ id, conversationId: 'conv-1', prompt: 'Go?', choices: ['Allow', 'Deny'], sdkSessionId: 'sdk-fixture-77', context });
  await service.notifyQuestion(card('q-relay', { source: 'remote_relay' }));
  await service.notifyQuestion(card('q-safety', { source: 'ClaudeSafetyCheck', personOnly: true }));
  await service.notifyQuestion(card('q-cloud', { source: 'ClaudeCloudPermission' }));
  await service.notifyQuestion(card('q-tool', { source: 'onPermissionRequest' }));
  await service.notifyQuestion(card('q-input', { source: 'onUserInputRequest' }));
  await service.notifyQuestion({ id: 'ask_fixture01', conversationId: 'conv-1', prompt: 'Which?', choices: ['A', 'B'] });
  assert.deepEqual(payloads.map((data) => [data.questionId, data.choices ?? null, data.sdkSessionId ?? null]), [
    ['q-relay', null, null],
    ['q-safety', null, null],
    ['q-cloud', null, null],
    ['q-tool', null, null],
    ['q-input', ['Allow', 'Deny'], 'sdk-fixture-77'],
    ['ask_fixture01', ['A', 'B'], null],
  ]);
});

test('without the origin column (before migration 0005) every turn pushes as before', async () => {
  const db = makeDb();
  const sends = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { sends.push(JSON.parse(body).data.type); } },
  });
  subscribeDevice(service);
  const result = await service.notifyTurnComplete({ conversationId: 'conv-1', messageId: 'reply-1', sourceMessageId: 'msg-agent', text: 'done' });
  assert.equal(result.outcome, 'dispatched');
  assert.deepEqual(sends, ['turnComplete']);
});

// ── Subscription upsert semantics ──────────────────────────────────────────

test('re-subscribing the same endpoint updates in place', () => {
  const db = makeDb();
  const { service } = makeService(db);
  subscribeDevice(service, { deviceId: 'device-1', endpoint: 'https://push.example/same' });
  const updated = service.upsertSubscription({
    deviceId: 'device-1',
    label: 'Renamed',
    endpoint: 'https://push.example/same',
    keys: { p256dh: 'new-p', auth: 'new-a' },
    preferences: { content: { preview: 'full' } },
  });
  assert.equal(updated.ok, true);
  const devices = service.listDevices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].label, 'Renamed');
  assert.equal(devices[0].preferences.content.preview, 'full');
});

test('updateDevice renames and updates preferences; deleteDevice revokes', () => {
  const db = makeDb();
  const { service } = makeService(db);
  const device = subscribeDevice(service, { deviceId: 'device-1' });
  const renamed = service.updateDevice(device.id, { label: 'Kitchen tablet' });
  assert.equal(renamed.device.label, 'Kitchen tablet');
  const reconfigured = service.updateDevice(device.id, { preferences: { events: { question: false } } });
  assert.equal(reconfigured.device.preferences.events.question, false);
  assert.equal(service.deleteDevice(device.id).ok, true);
  assert.equal(service.listDevices().length, 0);
  assert.equal(service.deleteDevice(device.id).ok, false);
});

test('a question push names the conversation\'s provider, and stays neutral without one', async () => {
  const db = makeDb();
  db.exec(`CREATE TABLE runtime_sessions (conversation_id TEXT PRIMARY KEY, provider_type TEXT)`);
  db.prepare(`INSERT INTO runtime_sessions (conversation_id, provider_type) VALUES ('conv-claude', 'claude'), ('conv-cloud', 'claude-cloud'), ('conv-copilot', 'github')`).run();
  const titles = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { titles.push(JSON.parse(body).title); } },
  });
  subscribeDevice(service);
  for (const conversationId of ['conv-claude', 'conv-cloud', 'conv-copilot', 'conv-unbound']) {
    await service.notifyQuestion({ id: `q-${conversationId}`, conversationId, prompt: 'Which one?', choices: [] });
  }
  assert.deepEqual(titles, [
    tEn('push.question.providerTitle', { name: 'Claude' }),
    tEn('push.question.providerTitle', { name: 'Claude Cloud' }),
    tEn('push.question.providerTitle', { name: 'Copilot' }),
    tEn('push.question.title'),
  ]);
});

test('a question push names each provider as its question card does', async () => {
  const providers = ['github', 'openai', 'claude', 'claude-cloud', 'cursor', 'grok'];
  const db = makeDb();
  db.exec(`CREATE TABLE runtime_sessions (conversation_id TEXT PRIMARY KEY, provider_type TEXT)`);
  const insert = db.prepare(`INSERT INTO runtime_sessions (conversation_id, provider_type) VALUES (?, ?)`);
  for (const provider of providers) insert.run(`conv-${provider}`, provider);
  const titles = [];
  const { service } = makeService(db, {
    webpush: { sendNotification: async (_subscription, body) => { titles.push(JSON.parse(body).title); } },
  });
  subscribeDevice(service);
  for (const provider of providers) {
    await service.notifyQuestion({ id: `q-${provider}`, conversationId: `conv-${provider}`, prompt: 'Which one?', choices: [] });
  }
  assert.deepEqual(
    titles,
    providers.map((provider) => tEn('push.question.providerTitle', { name: questionCardHeadLabel({ runtimeProviderType: provider }).replace(/ question$/, '') })),
  );
});

// ── The notice ledger ────────────────────────────────────────────

function makeLedgerService(db, options = {}) {
  let clock = Date.parse('2026-03-02T10:00:00.000Z');
  const service = createPushDispatchService({
    db,
    webpush: options.webpush || { sendNotification: async () => ({ statusCode: 201 }) },
    hasActiveDevice: options.hasActiveDevice || (() => false),
    uuid: nextUuid,
    logger: { warn: () => {} },
    now: () => clock,
  });
  return { service, advance: (ms) => { clock += ms; } };
}

test('the ledger: a push that reached a device, or an active device here, is reached; anything else is missed', async () => {
  const sent = makeLedgerService(makeDb());
  subscribeDevice(sent.service);
  assert.equal(sent.service.questionNotice('q-sent'), null, 'never pushed: no entry');
  const pushing = sent.service.notifyQuestion({ id: 'q-sent', conversationId: 'c', prompt: 'Go?' });
  assert.equal(sent.service.questionNotice('q-sent'), 'pending', 'not settled while the push runs');
  await pushing;
  assert.equal(sent.service.questionNotice('q-sent'), 'reached');

  const suppressed = makeLedgerService(makeDb(), { hasActiveDevice: () => true });
  subscribeDevice(suppressed.service);
  await suppressed.service.notifyQuestion({ id: 'q-active', prompt: 'Go?' });
  assert.equal(suppressed.service.questionNotice('q-active'), 'reached');

  const nobody = makeLedgerService(makeDb());
  assert.deepEqual(await nobody.service.notifyQuestion({ id: 'q-none', prompt: 'Go?' }), { outcome: 'no-subscribers' });
  assert.equal(nobody.service.questionNotice('q-none'), 'missed');

  const failing = makeLedgerService(makeDb(), { webpush: { sendNotification: async () => { throw Object.assign(new Error('boom'), { statusCode: 500 }); } } });
  subscribeDevice(failing.service);
  assert.equal((await failing.service.notifyQuestion({ id: 'q-failed', prompt: 'Go?' })).sent, 0);
  assert.equal(failing.service.questionNotice('q-failed'), 'missed');

  const db = makeDb();
  const broken = makeLedgerService(db);
  db.exec('DROP TABLE push_subscriptions');
  assert.deepEqual(await broken.service.notifyQuestion({ id: 'q-error', prompt: 'Go?' }), { outcome: 'error' });
  assert.equal(broken.service.questionNotice('q-error'), 'missed');
});

test('the ledger: a push stuck pending counts as missed after two minutes; entries go after the question lifetime', async () => {
  let release;
  const { service, advance } = makeLedgerService(makeDb(), { webpush: { sendNotification: () => new Promise((resolve) => { release = resolve; }) } });
  subscribeDevice(service);
  const pushing = service.notifyQuestion({ id: 'q-stuck', prompt: 'Go?' });
  advance(119_000);
  assert.equal(service.questionNotice('q-stuck'), 'pending');
  advance(2_000);
  assert.equal(service.questionNotice('q-stuck'), 'missed');
  release({ statusCode: 201 });
  await pushing;
  assert.equal(service.questionNotice('q-stuck'), 'reached');
  advance(8 * 60 * 60_000 + 1_000);
  assert.equal(service.questionNotice('q-stuck'), null);
});

test('question subscribers: an enabled device with questions on', () => {
  const { service } = makeLedgerService(makeDb());
  assert.equal(service.hasQuestionSubscribers(), false);
  const off = subscribeDevice(service, { deviceId: 'off', preferences: { events: { question: false } } });
  assert.equal(service.hasQuestionSubscribers(), false);
  subscribeDevice(service, { deviceId: 'disabled', preferences: { enabled: false } });
  assert.equal(service.hasQuestionSubscribers(), false);
  service.updateDevice(off.id, { preferences: { events: { question: true } } });
  assert.equal(service.hasQuestionSubscribers(), true);
});

// ── A card on a paired relay ─────────────────────────────────────

test('a paired relay\'s card is titled by that relay; an approval\'s body is its summary; no question id, no choices', () => {
  const approval = renderPushNotification({
    type: 'question', relayName: 'relay-b', remoteKind: 'approval', summary: 'New session requested by \'Lead\': Docs pass',
    data: { url: 'https://relay-b.example.test/?conv=conv-1', remoteRelayId: 'r-b', tag: 'remote-r-b-q1', questionId: 'q1', choices: ['Allow', 'Deny'] },
  }, normalizePushPreferences({ content: { preview: 'full' } }));
  assert.equal(approval.title, tEn('push.remote.approvalTitle', { relay: 'relay-b' }));
  assert.equal(approval.body, 'New session requested by \'Lead\': Docs pass');
  assert.equal(approval.tag, 'oar-question-remote-r-b-q1');
  assert.equal('questionId' in approval.data, false);
  assert.equal('choices' in approval.data, false);
  assert.equal(approval.data.url, 'https://relay-b.example.test/?conv=conv-1');

  const question = { type: 'question', relayName: 'relay-b', remoteKind: 'ask_user', body: 'Which theme should the docs use?', data: { tag: 'remote-r-b-q2' } };
  const hidden = renderPushNotification(question, normalizePushPreferences({}));
  assert.equal(hidden.title, tEn('push.remote.questionTitle', { relay: 'relay-b' }));
  assert.equal(hidden.body, tEn('push.question.generic'), 'the question text goes through the preview preference');
  assert.equal(renderPushNotification(question, normalizePushPreferences({ content: { preview: 'truncated', previewChars: 20 } })).body, 'Which theme should t…');
});

test('an approval\'s push body follows the preview preference: its summary when previews are on, its kind label alone when off', () => {
  const event = { type: 'question', relayName: 'relay-b', remoteKind: 'approval', variant: 'create_session', summary: 'New session requested by \'Lead\': Docs pass, claude-sonnet-5', body: 'NOT THE CARD TEXT', data: {} };
  assert.equal(renderPushNotification(event, normalizePushPreferences({ content: { preview: 'full' } })).body, 'New session requested by \'Lead\': Docs pass, claude-sonnet-5');
  assert.equal(renderPushNotification(event, normalizePushPreferences({ content: { preview: 'truncated', previewChars: 24 } })).body, 'New session requested by…');
  const off = renderPushNotification(event, normalizePushPreferences({ content: { preview: 'none' } }));
  assert.equal(off.body, tEn('push.remote.sessionWaits', { kind: tEn('serverCommon.approval.newSession') }), 'no session title against the device\'s setting');
  assert.equal(renderPushNotification({ ...event, variant: 'loop_guard' }, normalizePushPreferences({})).body, tEn('push.remote.sessionWaits', { kind: tEn('serverCommon.approval.loopGuard') }));
  assert.equal(renderPushNotification({ ...event, variant: 'something_new' }, normalizePushPreferences({})).body, tEn('push.remote.genericApproval'));
  assert.equal(renderPushNotification({ ...event, variant: null, summary: null }, normalizePushPreferences({ content: { preview: 'full' } })).body, tEn('push.remote.genericApproval'));
});

test('notifyRemoteCard pushes through the questions toggle and the active-device rule, with the link to the session there', async () => {
  const sent = [];
  let active = false;
  const { service } = makeService(makeDb(), {
    hasActiveDevice: () => active,
    webpush: { sendNotification: async (subscription, payload) => { sent.push(JSON.parse(payload)); return { statusCode: 201 }; } },
  });
  subscribeDevice(service, { deviceId: 'phone', preferences: { content: { includeTitle: true, preview: 'full' } } });
  subscribeDevice(service, { deviceId: 'quiet', preferences: { events: { question: false } } });
  const relay = { id: 'r-b', name: 'relay-b', url: 'https://relay-b.example.test/' };
  const item = { id: 'q1', kind: 'approval', session: { id: 'conv-1', title: 'Lead' }, question: '', variant: 'loop_guard', summary: 'Loop guard: 30 prompts by \'Lead\'' };
  assert.deepEqual(await service.notifyRemoteCard({ relay, item }), { outcome: 'dispatched', sent: 1, failed: 0 });
  assert.equal(sent.length, 1, 'the device with questions off gets none');
  assert.equal(sent[0].title, `${tEn('push.remote.approvalTitle', { relay: 'relay-b' })} — Lead`);
  assert.equal(sent[0].body, 'Loop guard: 30 prompts by \'Lead\'');
  assert.deepEqual(sent[0].data, { url: 'https://relay-b.example.test/?conv=conv-1', remoteRelayId: 'r-b', tag: 'remote-r-b-q1', type: 'question' });
  assert.equal(service.questionNotice('q1'), null, 'another relay\'s card is not in this relay\'s ledger');
  active = true;
  assert.deepEqual(await service.notifyRemoteCard({ relay, item }), { outcome: 'suppressed' });
  active = false;
  await service.notifyRemoteCard({ relay: { ...relay, url: 'javascript:alert(1)' }, item });
  assert.equal(sent[1].data.url, undefined, 'only an http(s) link');
});

test('every send has a 30 s timeout; a send that timed out counts as missed, so the card is claimable', async () => {
  const options = [];
  const { service } = makeLedgerService(makeDb(), {
    webpush: {
      sendNotification: async (_subscription, _payload, sendOptions) => {
        options.push(sendOptions);
        // What web-push rejects with when the push service stops answering.
        throw new Error('Socket timeout');
      },
    },
  });
  subscribeDevice(service);
  const result = await service.notifyQuestion({ id: 'q-timeout', prompt: 'Go?' });
  assert.equal(PUSH_SEND_TIMEOUT_MS, 30_000);
  assert.equal(options[0].timeout, PUSH_SEND_TIMEOUT_MS);
  assert.deepEqual({ outcome: result.outcome, sent: result.sent }, { outcome: 'dispatched', sent: 0 });
  assert.equal(service.questionNotice('q-timeout'), 'missed', 'settled long before the 2-minute guard');
});

test('a variant that is no listed one gets no label, whatever its name', () => {
  for (const variant of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const payload = renderPushNotification({ type: 'question', relayName: 'relay-b', remoteKind: 'approval', variant, summary: 'S', data: {} }, normalizePushPreferences({}));
    assert.equal(payload.body, tEn('push.remote.genericApproval'), variant);
  }
});

// ── New sign-in (agent auth §13.2, 2d) ───────────────────────────────────────

function recordingWebpush() {
  const sent = [];
  return {
    sent,
    webpush: {
      sendNotification: async (subscription, payload) => {
        sent.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload) });
        return { statusCode: 201 };
      },
    },
  };
}

test('newSignIn: on by default, past the active-device suppression, started before notifyNewSignIn returns', async () => {
  const db = makeDb();
  const { sent, webpush } = recordingWebpush();
  // A device is in the foreground: the new browser itself, typically.
  const { service } = makeService(db, { webpush, hasActiveDevice: () => true });
  subscribeDevice(service, { deviceId: 'phone' });
  const pending = service.notifyNewSignIn({ noticeId: 'signin-abc', sessionId: 'bs_new', deviceId: 'tablet', label: 'Firefox on Linux', address: '198.51.100.7', via: 'terminal' });
  assert.equal(sent.length, 1, 'the send is under way before the promise is awaited');
  const result = await pending;
  assert.equal(result.outcome, 'dispatched');
  const { payload } = sent[0];
  assert.equal(payload.tag, NEW_SIGNIN_TAG);
  assert.equal(payload.title, tEn('push.newSignIn.title'));
  assert.ok(payload.body.startsWith(`Firefox on Linux, 198.51.100.7, via ${tEn('push.signIn.viaTerminal')}.`), payload.body);
  assert.deepEqual(payload.data, { noticeId: 'signin-abc', count: 1, quiet: false, open: '?settings=security', signOutSessionId: 'bs_new', type: 'newSignIn' });
});

test('newSignIn via browser_link: "Browser linked", opens Settings → Browser link, no sign-out', async () => {
  const db = makeDb();
  const { sent, webpush } = recordingWebpush();
  const { service } = makeService(db, { webpush });
  subscribeDevice(service, { deviceId: 'phone' });
  const result = await service.notifyNewSignIn({ noticeId: 'signin-bl', label: 'Chrome on Linux', address: '127.0.0.1', via: 'browser_link' });
  assert.equal(result.outcome, 'dispatched');
  const { payload } = sent[0];
  assert.equal(payload.tag, NEW_SIGNIN_TAG);
  assert.equal(payload.title, tEn('push.browserLinked.title'));
  assert.equal(payload.body, tEn('push.browserLinked.body', { who: 'Chrome on Linux, 127.0.0.1' }));
  assert.deepEqual(payload.data, { noticeId: 'signin-bl', count: 1, quiet: false, open: '?settings=browser-link', type: 'newSignIn' });
});

test('newSignIn in ja: the browser and address joined by the locale\'s list separator (common.sep.list)', async () => {
  const db = makeDb();
  const { sent, webpush } = recordingWebpush();
  const { service } = makeService(db, { webpush });
  subscribeDevice(service, { deviceId: 'phone', preferences: { locale: 'ja' } });
  await service.notifyNewSignIn({ noticeId: 'signin-ja', label: 'Chrome on Linux', address: '127.0.0.1', via: 'browser_link' });
  const { payload } = sent[0];
  assert.equal(payload.body, tServer('ja', 'push.browserLinked.body', tEn('push.browserLinked.body'), { who: 'Chrome on Linux、127.0.0.1' }));
});

test('newSignIn: never to a device with no live session but the new one', async () => {
  const db = makeDb();
  const { sent, webpush } = recordingWebpush();
  const { service } = makeService(db, { webpush });
  subscribeDevice(service, { deviceId: 'phone' });
  subscribeDevice(service, { deviceId: 'new-laptop' });
  subscribeDevice(service, { deviceId: 'old-tablet' });
  // Devices with a live session other than the new one.
  const live = new Set(['phone']);
  await service.notifyNewSignIn({ sessionId: 'bs_new', deviceId: 'new-laptop', via: 'code', isLiveDevice: (deviceId) => live.has(deviceId) });
  assert.deepEqual(sent.map((entry) => entry.endpoint), ['https://push.example/phone']);
  // Its own toggle still applies.
  sent.length = 0;
  service.updateDevice(service.listDevices().find((row) => row.deviceId === 'phone').id, { preferences: { events: { newSignIn: false } } });
  assert.equal((await service.notifyNewSignIn({ sessionId: 'bs_two', deviceId: 'new-laptop', via: 'code', isLiveDevice: (deviceId) => live.has(deviceId) })).outcome, 'no-subscribers');
});

test('newSignIn: a new browser that claims the phone\'s device id does not silence the phone', async () => {
  const db = makeDb();
  const { sent, webpush } = recordingWebpush();
  const { service } = makeService(db, { webpush });
  subscribeDevice(service, { deviceId: 'phone' });
  // The phone's own session, and the new one that copied its device id.
  const sessions = [{ id: 'bs_phone', deviceId: 'phone' }, { id: 'bs_new', deviceId: 'phone' }];
  const hasLiveDevice = (deviceId, exceptId) => sessions.some((row) => row.deviceId === deviceId && row.id !== exceptId);
  const result = await service.notifyNewSignIn({
    sessionId: 'bs_new',
    deviceId: 'phone',
    via: 'code',
    isLiveDevice: (deviceId) => hasLiveDevice(deviceId, 'bs_new'),
  });
  assert.equal(result.outcome, 'dispatched');
  assert.deepEqual(sent.map((entry) => entry.endpoint), ['https://push.example/phone']);
});

test('newSignIn: coalesced per 5 minutes under one tag; later ones replace it quietly, then a new window alerts again', async () => {
  const db = makeDb();
  const { sent, webpush } = recordingWebpush();
  const clock = { now: 10_000_000 };
  const { service } = makeService(db, { webpush, now: () => clock.now });
  subscribeDevice(service, { deviceId: 'phone' });
  await service.notifyNewSignIn({ sessionId: 'bs_a', label: 'Chrome on Android', via: 'token' });
  clock.now += 60_000;
  await service.notifyNewSignIn({ sessionId: 'bs_b', label: 'Safari on iPhone', via: 'code' });
  clock.now += 60_000;
  await service.notifyNewSignIn({ sessionId: 'bs_c', label: 'Edge on Windows', via: 'terminal' });
  assert.deepEqual(sent.map((entry) => [entry.payload.tag, entry.payload.data.count, entry.payload.data.quiet]), [
    [NEW_SIGNIN_TAG, 1, false],
    [NEW_SIGNIN_TAG, 2, true],
    [NEW_SIGNIN_TAG, 3, true],
  ]);
  assert.equal(sent[2].payload.title, tEn('push.signIn.manyTitle', { count: 3 }));
  assert.match(sent[2].payload.body, new RegExp(escapeRe(`Edge on Windows, via ${tEn('push.signIn.viaTerminal')}`)));
  assert.equal(sent[2].payload.data.signOutSessionId, undefined, 'no single session to sign out');
  clock.now += NEW_SIGNIN_COALESCE_MS;
  await service.notifyNewSignIn({ sessionId: 'bs_d', via: 'token' });
  assert.deepEqual([sent[3].payload.data.count, sent[3].payload.data.quiet, sent[3].payload.data.signOutSessionId], [1, false, 'bs_d']);
});

test('newSignIn: the rows are read at once, so a sign-out that deletes them afterwards does not drop the push', async () => {
  const db = makeDb();
  const sent = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const webpush = { sendNotification: async (subscription) => { sent.push(subscription.endpoint); await gate; return { statusCode: 201 }; } };
  const { service } = makeService(db, { webpush });
  subscribeDevice(service, { deviceId: 'phone' });
  const pending = service.notifyNewSignIn({ sessionId: 'bs_new', via: 'terminal' });
  // "Sign out all other browsers" removes the phone's push rows.
  assert.equal(service.deleteDevicesForDevice('phone'), 1);
  release();
  const result = await pending;
  assert.deepEqual(sent, ['https://push.example/phone']);
  assert.equal(result.sent, 1);
});

test('newSignIn: a sign-in no device hears of opens no window, so the next one still alerts with "Sign it out"', async () => {
  const db = makeDb();
  const { sent, webpush } = recordingWebpush();
  const { service } = makeService(db, { webpush });
  subscribeDevice(service, { deviceId: 'phone' });
  // The phone's own sign-in: no other live session on it, nobody else to tell.
  assert.equal((await service.notifyNewSignIn({ sessionId: 'bs_phone', deviceId: 'phone', via: 'token', isLiveDevice: () => false })).outcome, 'no-subscribers');
  await service.notifyNewSignIn({ sessionId: 'bs_other', deviceId: 'laptop', via: 'terminal', isLiveDevice: (deviceId) => deviceId === 'phone' });
  assert.deepEqual([sent[0].payload.data.count, sent[0].payload.data.quiet, sent[0].payload.data.signOutSessionId], [1, false, 'bs_other']);
});

test('a loop guard card pushes with a device active; another approval stays suppressed', async () => {
  const db = makeDb();
  const sends = [];
  const { service } = makeService(db, {
    hasActiveDevice: () => true,
    webpush: { sendNotification: async (...args) => { sends.push(args); return { statusCode: 201 }; } },
  });
  subscribeDevice(service);
  // A formatted approval question carries its context directly …
  const loop = await service.notifyQuestion({ id: 'q-loop', conversationId: 'conv-1', prompt: 'Let it go on?', choices: ['Allow', 'Allow for this session', 'Deny'], context: { source: 'remote_relay', variant: 'loop_guard' } });
  assert.equal(loop.outcome, 'dispatched');
  assert.equal(sends.length, 1);
  assert.equal(service.questionNotice('q-loop'), 'reached', 'reached only because a device got it');
  // … a stored row in its request envelope, and the held-firing ask likewise.
  await service.notifyQuestion({ id: 'q-row', conversationId: 'conv-1', prompt: 'Go on?', request: JSON.stringify({ context: { source: 'remote_relay', variant: 'loop_guard' } }) });
  await service.notifyQuestion({ id: 'ask_fixture01', conversationId: 'conv-1', prompt: 'Held', choices: ['Allow once'], context: { variant: 'loop_guard' } });
  assert.equal(sends.length, 3);

  const write = await service.notifyQuestion({ id: 'q-write', conversationId: 'conv-1', prompt: 'Allow?', context: { source: 'remote_relay', variant: 'write' } });
  assert.equal(write.outcome, 'suppressed');
  assert.equal(sends.length, 3);
});

// ── relay_tool asks (notifyAsk) ───────────────────────────────────────────────

test('notifyAsk: a normal-urgency ask makes no web push; urgency "now" pushes the same payload notifyQuestion does', async () => {
  const sends = [];
  const db = makeDb();
  const { service } = makeService(db, { webpush: { sendNotification: async (_sub, body) => { sends.push(JSON.parse(body)); return { statusCode: 201 }; } } });
  subscribeDevice(service);
  const ask = { id: 'ask_fixture01', conversationId: 'conv-1', prompt: 'Which database?', choices: ['Postgres', 'SQLite'] };

  assert.deepEqual(await service.notifyAsk({ ...ask, urgency: 'normal' }), { outcome: 'not-urgent' });
  assert.deepEqual(await service.notifyAsk({ ...ask }), { outcome: 'not-urgent' }, 'no urgency is not urgent');
  assert.equal(sends.length, 0, 'no web push for a normal ask');
  assert.equal(service.questionNotice(ask.id), null, 'and no notice entry');

  await service.notifyAsk({ ...ask, urgency: 'now' });
  await service.notifyQuestion({ ...ask });
  assert.equal(sends.length, 2);
  const strip = ({ timestamp: _t, ...rest }) => rest;
  assert.deepEqual(strip(sends[0]), strip(sends[1]), 'the same payload as a question');
  assert.equal('urgency' in sends[0].data, false);
  assert.equal(service.questionNotice(ask.id), 'reached');
});

test('notifyAsk: the loop guard\'s card still pushes past an active device', async () => {
  const sends = [];
  const db = makeDb();
  const { service } = makeService(db, { hasActiveDevice: () => true, webpush: { sendNotification: async (_sub, body) => { sends.push(JSON.parse(body)); return { statusCode: 201 }; } } });
  subscribeDevice(service);
  const card = { id: 'ask_fixture02', conversationId: 'conv-1', prompt: 'Held.', choices: ['Allow once'], urgency: 'now' };
  assert.equal((await service.notifyAsk({ ...card, urgency: 'now', context: { variant: 'loop_guard' } })).outcome, 'dispatched');
  assert.equal((await service.notifyAsk(card)).outcome, 'suppressed', 'an ordinary urgent ask is suppressed while a device is active');
  assert.equal(sends.length, 1);
});