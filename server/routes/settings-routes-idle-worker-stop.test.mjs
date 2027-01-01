import test from 'node:test';
import assert from 'node:assert/strict';
import { tEn } from '../public/app/i18n-test-helper.mjs';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createRelaySettingAccessors } from '../services/relay-setting-accessors.mjs';
import { registerSettingsRoutes } from './settings-routes.mjs';
import {
  IDLE_WORKER_STOP_SETTING_KEY,
  formatIdleWorkerStopLabel,
  idleWorkerStopHoursFromSlider,
  idleWorkerStopMs,
  idleWorkerStopSliderValue,
  normalizeIdleWorkerStopHours,
} from '../public/app/idle-worker-stop-setting.mjs';

// "Stop idle session workers after" (app_settings idle_worker_stop_hours):
// GET/POST /api/settings/idle-worker-stop, stored in the relay's database and
// read back through a fresh set of accessors (a reload).

function relay(db) {
  const stmts = createSessionRepository(db);
  const readSetting = (key) => String(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? '').trim();
  const accessors = createRelaySettingAccessors({ readSetting, getStmts: () => stmts });
  const routes = new Map();
  const app = new Proxy({}, { get: (_target, method) => (path, ...handlers) => routes.set(`${String(method).toUpperCase()} ${path}`, handlers) });
  const auth = (_req, _res, next) => next();
  registerSettingsRoutes(app, { auth, db, stmts, getIdleStopHours: accessors.getIdleStopHours, setIdleStopHours: accessors.setIdleStopHours }, {});
  return { routes, auth, accessors };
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

test('Never by default; a saved value survives a reload and reads back', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const first = relay(db);
  const get = first.routes.get('GET /api/settings/idle-worker-stop');
  const post = first.routes.get('POST /api/settings/idle-worker-stop');
  assert.equal(get[0], first.auth);
  assert.equal(post[0], first.auth);
  assert.deepEqual((await call(get)).body, { hours: 0, min: 1, max: 24, never: 0, default: 0 });
  assert.deepEqual((await call(post, { body: { hours: 6 } })).body, { hours: 6, min: 1, max: 24, never: 0, default: 0 });
  assert.equal(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(IDLE_WORKER_STOP_SETTING_KEY).value, '6');
  // A reload: new accessors and routes over the same database.
  const second = relay(db);
  assert.equal((await call(second.routes.get('GET /api/settings/idle-worker-stop'))).body.hours, 6);
  assert.equal(second.accessors.getIdleStopHours(), 6);
  // Back to Never.
  assert.equal((await call(second.routes.get('POST /api/settings/idle-worker-stop'), { body: { hours: 0 } })).body.hours, 0);
  assert.equal(relay(db).accessors.getIdleStopHours(), 0);
});

test('anything but a number is refused and nothing is stored', async () => {
  const db = new Database(':memory:');
  applySchema(db);
  const { routes } = relay(db);
  for (const hours of ['', null, 'soon', undefined, true]) {
    assert.equal((await call(routes.get('POST /api/settings/idle-worker-stop'), { body: { hours } })).statusCode, 400, String(hours));
  }
  assert.equal(db.prepare('SELECT value FROM app_settings WHERE key = ?').get(IDLE_WORKER_STOP_SETTING_KEY), undefined);
});

test('hours: 1 … 24, anything at or below 0 or past 24 is Never; the slider puts Never one step past 24', () => {
  assert.deepEqual([0, 1, 7.4, 24, 25, -3, 'x', null].map((value) => normalizeIdleWorkerStopHours(value)), [0, 1, 7, 24, 0, 0, 0, 0]);
  assert.equal(idleWorkerStopMs(2), 2 * 60 * 60_000);
  assert.equal(idleWorkerStopMs(0), 0);
  assert.equal(idleWorkerStopSliderValue(0), 25);
  assert.equal(idleWorkerStopSliderValue(5), 5);
  assert.equal(idleWorkerStopHoursFromSlider('25'), 0);
  assert.equal(idleWorkerStopHoursFromSlider('1'), 1);
  assert.deepEqual([0, 1, 2].map(formatIdleWorkerStopLabel), [tEn('bots.idleStop.never'), tEn('bots.idleStop.hours', { count: 1 }), tEn('bots.idleStop.hours', { count: 2 })]);
});
