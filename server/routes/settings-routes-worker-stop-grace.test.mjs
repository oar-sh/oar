import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from '../public/app/i18n-test-helper.mjs';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createRelaySettingAccessors } from '../services/relay-setting-accessors.mjs';
import { registerSettingsRoutes } from './settings-routes.mjs';
import {
  WORKER_STOP_GRACE_SETTING_KEY,
  formatWorkerStopGraceLabel,
  normalizeWorkerStopGraceMs,
  readWorkerStopGraceSetting,
} from '../public/app/idle-worker-stop-setting.mjs';

// "Grace period when the relay stops a worker" (app_settings
// worker_stop_grace_ms): GET/POST /api/settings/worker-stop-grace, 3000 ms by
// default, 0 … 30000, stored in the relay's database and read back through a
// fresh set of accessors (a reload) and the statement the worker stop reads
// (worker-socket-wiring.mjs).

function relay(db) {
  const stmts = createSessionRepository(db);
  const readSetting = (key) => String(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? '').trim();
  const accessors = createRelaySettingAccessors({ readSetting, getStmts: () => stmts });
  const routes = new Map();
  const app = new Proxy({}, { get: (_target, method) => (path, ...handlers) => routes.set(`${String(method).toUpperCase()} ${path}`, handlers) });
  const auth = (_req, _res, next) => next();
  registerSettingsRoutes(app, { auth, db, stmts, getWorkerStopGraceMs: accessors.getWorkerStopGraceMs, setWorkerStopGraceMs: accessors.setWorkerStopGraceMs }, {});
  return { routes, auth, accessors, stmts };
}

async function call(handlers, req = {}) {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  for (const handler of handlers) {
    let next = false;
    await handler(req, res, () => { next = true; });
    if (!next) break;
  }
  return res;
}

const PAYLOAD = { min: 0, max: 30_000, step: 500, default: 3_000 };

test('3000 ms by default; a saved value survives a reload and is what the worker stop reads', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const first = relay(db);
  const get = first.routes.get('GET /api/settings/worker-stop-grace');
  const post = first.routes.get('POST /api/settings/worker-stop-grace');
  assert.equal(get[0], first.auth);
  assert.equal(post[0], first.auth);
  assert.deepEqual((await call(get)).body, { ms: 3_000, ...PAYLOAD });
  assert.deepEqual((await call(post, { body: { ms: 0 } })).body, { ms: 0, ...PAYLOAD });
  assert.equal(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WORKER_STOP_GRACE_SETTING_KEY).value, '0');
  assert.deepEqual((await call(post, { body: { ms: 30_000 } })).body, { ms: 30_000, ...PAYLOAD });
  const second = relay(db);
  assert.equal((await call(second.routes.get('GET /api/settings/worker-stop-grace'))).body.ms, 30_000);
  assert.equal(second.accessors.getWorkerStopGraceMs(), 30_000);
  assert.equal(readWorkerStopGraceSetting(second.stmts.getAppSetting.get(WORKER_STOP_GRACE_SETTING_KEY)?.value), 30_000);
});

test('a value outside 0 … 30000, or no number, is refused and nothing is stored', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const { routes } = relay(db);
  for (const ms of ['', null, 'soon', undefined, true, -1, 30_001]) {
    assert.equal((await call(routes.get('POST /api/settings/worker-stop-grace'), { body: { ms } })).statusCode, 400, String(ms));
  }
  assert.equal(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(WORKER_STOP_GRACE_SETTING_KEY), undefined);
});

test('the setting reads and labels', () => {
  assert.equal(readWorkerStopGraceSetting(''), 3_000);
  assert.equal(readWorkerStopGraceSetting('garbage'), 3_000);
  assert.equal(readWorkerStopGraceSetting('99999'), 30_000);
  assert.equal(normalizeWorkerStopGraceMs(1234.6), 1235);
  assert.equal(formatWorkerStopGraceLabel(0), tEn('bots.stopGrace.none'));
  assert.equal(formatWorkerStopGraceLabel(3_000), tEn('bots.stopGrace.seconds', { seconds: 3 }));
  assert.equal(formatWorkerStopGraceLabel(2_500), tEn('bots.stopGrace.seconds', { seconds: '2.5' }));
});
