import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createQwenImageSpendService } from '../services/openai-image-spend-service.mjs';
import { QWEN_IMAGE_DAILY_CAP_DEFAULT_USD, QWEN_IMAGE_SPEND_SETTING_KEYS } from '../../shared/qwen-image-spend.mjs';
import { OPENAI_IMAGE_SPEND_SETTING_KEYS } from '../../shared/openai-image-spend.mjs';
import { parseOpenAIImageSpendSettingsRequest, registerSettingsRoutes } from './settings-routes.mjs';
import { registerQwenSettingsRoutes } from './qwen-settings-routes.mjs';
import { createQwenSettingsService } from '../services/qwen-provider-settings.mjs';
import { tagPrincipal } from '../services/relay-principal.mjs';

// Settings → Providers → Qwen Image: the daily cap and "allow for today",
// saved by POST /api/settings/qwen under QWEN-5's keys and read back by GET
// and by the Qwen spend service. The OpenAI image cap's keys stay untouched.

function relay(db, { updateFails = () => false } = {}) {
  const stmts = createSessionRepository(db);
  const readSetting = (key) => String(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? '');
  const qwenImageSpend = createQwenImageSpendService({ readSetting });
  let notified = 0;
  const notify = qwenImageSpend.notifyImageSpendChanged;
  qwenImageSpend.notifyImageSpendChanged = () => { notified += 1; return notify(); };
  const updates = [];
  const qwenSettingsService = {
    describe: () => ({ configured: true, keyStatus: 'configured', enabled: true }),
    update: (parsed) => {
      if (updateFails()) throw new Error('disk full');
      updates.push(parsed);
      return { ok: true, settings: { configured: true, keyStatus: 'configured', enabled: parsed.enabled !== false } };
    },
    getSettings: () => ({ configured: true }),
  };
  const routes = new Map();
  const app = new Proxy({}, { get: (_target, method) => (path, ...handlers) => routes.set(`${String(method).toUpperCase()} ${path}`, handlers) });
  // The person's browser: anyone else reads the GET trimmed, without the cap.
  const auth = (req, _res, next) => { tagPrincipal(req, { kind: 'owner' }); next(); };
  const emitted = [];
  registerSettingsRoutes(app, { auth, db, stmts, io: { emit: (...args) => emitted.push(args) }, qwenSettingsService, qwenImageSpend }, {});
  return { routes, qwenImageSpend, updates, emitted, notified: () => notified, readSetting };
}

async function call(handlers, req = {}) {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader() {},
  };
  for (const handler of handlers) {
    let next = false;
    await handler(req, res, () => { next = true; });
    if (!next) break;
  }
  return res;
}

test('the Qwen cap: the default, a saved cap, allow for today and stop allowing, read back by GET and by the spend service', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const r = relay(db);
  const get = r.routes.get('GET /api/settings/qwen');
  const post = r.routes.get('POST /api/settings/qwen');

  const initial = await call(get);
  assert.equal(initial.body.imageDailyCapUsd, QWEN_IMAGE_DAILY_CAP_DEFAULT_USD);
  assert.equal(initial.body.imagesAllowedToday, false);
  assert.equal(initial.body.imagesAllowedAt, null);
  assert.equal(initial.body.keyStatus, 'configured');

  // The cap alone: the provider settings are not updated.
  const saved = await call(post, { body: { imageDailyCapUsd: 12.5 } });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.imageDailyCapUsd, 12.5);
  assert.equal(r.updates.length, 0);
  assert.equal(r.readSetting(QWEN_IMAGE_SPEND_SETTING_KEYS.dailyCapUsd), '12.5');
  assert.equal(r.readSetting(OPENAI_IMAGE_SPEND_SETTING_KEYS.dailyCapUsd), '', 'the OpenAI cap is not touched');
  assert.equal(r.qwenImageSpend.buildState().capUsd, 12.5);
  assert.equal(r.notified(), 1);
  assert.equal(r.emitted.at(-1)[0], 'qwen_settings_updated');
  assert.equal(r.emitted.at(-1)[1].imageDailyCapUsd, 12.5);

  const allowed = await call(post, { body: { allowImagesToday: true } });
  assert.equal(allowed.body.imagesAllowedToday, true);
  assert.equal(typeof allowed.body.imagesAllowedAt, 'string');
  assert.equal(r.qwenImageSpend.buildState().allowedToday, true);
  assert.equal(r.readSetting(OPENAI_IMAGE_SPEND_SETTING_KEYS.overrideDay), '', 'the OpenAI override is not touched');

  const stopped = await call(post, { body: { allowImagesToday: false } });
  assert.equal(stopped.body.imagesAllowedToday, false);
  assert.equal(r.qwenImageSpend.buildState().allowedToday, false);

  // 0 is no cap.
  const off = await call(post, { body: { imageDailyCapUsd: 0 } });
  assert.equal(off.body.imageDailyCapUsd, 0);
  assert.equal(r.qwenImageSpend.buildState().capUsd, null);

  // A reload reads the same.
  const again = relay(db);
  assert.equal((await call(again.routes.get('GET /api/settings/qwen'))).body.imageDailyCapUsd, 0);
});

test('the Qwen cap: a bad amount is refused and nothing is written; cap fields ride along with a settings change', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const r = relay(db);
  const post = r.routes.get('POST /api/settings/qwen');
  const bad = await call(post, { body: { imageDailyCapUsd: -1, enabled: false } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body.error, /imageDailyCapUsd/);
  assert.equal(r.updates.length, 0);
  assert.equal(r.readSetting(QWEN_IMAGE_SPEND_SETTING_KEYS.dailyCapUsd), '');
  const notBool = await call(post, { body: { allowImagesToday: 'yes' } });
  assert.equal(notBool.statusCode, 400);

  const both = await call(post, { body: { enabled: false, imageDailyCapUsd: 3 } });
  assert.equal(both.statusCode, 200);
  assert.equal(r.updates.length, 1);
  assert.equal(both.body.enabled, false);
  assert.equal(both.body.imageDailyCapUsd, 3);

  // Nothing at all is still refused.
  const empty = await call(post, { body: {} });
  assert.equal(empty.statusCode, 400);
});

test('a settings change with cap fields is all or nothing: a refused switch writes no cap, a cap that fails to save writes no settings', async () => {
  const table = new Map();
  const service = createQwenSettingsService({
    readSetting: (key) => table.get(key) ?? '',
    writeSetting: (key, value) => table.set(key, String(value)),
    deleteSetting: (key) => table.delete(key),
  });
  const capWrites = [];
  let capFails = false;
  const qwenImageCap = {
    parse: (body) => parseOpenAIImageSpendSettingsRequest(body),
    read: () => ({ imageDailyCapUsd: capWrites.at(-1)?.dailyCapUsd ?? 5 }),
    write: (change) => {
      if (capFails) throw new Error('disk full');
      capWrites.push(change);
    },
  };
  const routes = new Map();
  const app = new Proxy({}, { get: (_target, method) => (path, ...handlers) => routes.set(`${String(method).toUpperCase()} ${path}`, handlers) });
  const auth = (req, _res, next) => { tagPrincipal(req, { kind: 'owner' }); next(); };
  registerQwenSettingsRoutes(app, { auth, qwenSettingsService: service, qwenImageCap });
  const post = routes.get('POST /api/settings/qwen');

  // Switching on without a key is refused: the cap beside it is not saved.
  const refused = await call(post, { body: { enabled: true, imageDailyCapUsd: 7 } });
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.body.code, 'qwen-not-ready');
  assert.equal(capWrites.length, 0);
  assert.equal(table.size, 0);

  // The cap fails to save: the workspace id beside it is not saved either.
  capFails = true;
  const failed = await call(post, { body: { workspaceId: 'ws-example0001', imageDailyCapUsd: 7 } });
  assert.equal(failed.statusCode, 500);
  assert.match(failed.body.error, /not saved, nor the other settings/);
  assert.equal(table.size, 0);

  // Both good: both saved.
  capFails = false;
  const saved = await call(post, { body: { workspaceId: 'ws-example0001', imageDailyCapUsd: 7 } });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
  assert.equal(table.get('qwen_workspace_id'), 'ws-example0001');
  assert.equal(capWrites.at(-1).dailyCapUsd, 7);
});

test('an update that fails after the cap was written puts the cap back as it was', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  let fails = false;
  const r = relay(db, { updateFails: () => fails });
  const post = r.routes.get('POST /api/settings/qwen');
  assert.equal((await call(post, { body: { imageDailyCapUsd: 4 } })).statusCode, 200);
  fails = true;
  const failed = await call(post, { body: { workspaceId: 'ws-example0001', imageDailyCapUsd: 9, allowImagesToday: true } });
  assert.equal(failed.statusCode, 400);
  assert.match(failed.body.error, /disk full/);
  assert.equal(r.readSetting(QWEN_IMAGE_SPEND_SETTING_KEYS.dailyCapUsd), '4');
  assert.equal(r.qwenImageSpend.buildState().allowedToday, false);
  assert.equal(r.updates.length, 0);
});
