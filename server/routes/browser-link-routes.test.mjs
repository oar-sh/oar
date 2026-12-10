import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import Database from 'better-sqlite3';

import { migrateBrowserLinks } from '../migrations/0051-browser-links.mjs';
import { createBrowserLinkService, BROWSER_LINK_LOCKOUT_LIMIT } from '../services/browser-link-service.mjs';
import { BROWSER_LINK_AGENTS_SETTING_KEY, browserLinkAgentsEnabled, registerBrowserLinkRoutes } from './browser-link-routes.mjs';
import { BROWSER_LINK_LOCKED_CODE } from '../../shared/browser-link-protocol.mjs';

// The pair route over a real loopback socket (the strict-local check reads
// the peer address), the person's routes behind a stand-in `auth`.

const EXT = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER_EXT = 'ponmlkjihgfedcbaponmlkjihgfedcba';

async function startApp({ isTrulyLocal, relayEvents = null, logger = { log() {}, warn() {} } } = {}) {
  const db = new Database(':memory:');
  migrateBrowserLinks(db);
  const settings = new Map();
  const service = createBrowserLinkService({ db, logger, relayEvents, agentsEnabled: () => settings.get(BROWSER_LINK_AGENTS_SETTING_KEY) === '1' });
  const app = express();
  app.use(express.json());
  const authed = [];
  const auth = (req, _res, next) => { authed.push(`${req.method} ${req.path}`); next(); };
  registerBrowserLinkRoutes(app, {
    auth,
    browserLinkService: service,
    readSetting: (key) => settings.get(key) ?? '',
    writeSetting: (key, value) => settings.set(key, value),
    ...(isTrulyLocal ? { isTrulyLocal } : {}),
    relayIdentity: () => ({ id: 'relay-a-id', name: 'relay A' }),
    loopbackUrl: () => 'http://127.0.0.1:3333',
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, port, service, settings, authed, close: () => new Promise((resolve) => server.close(resolve)) };
}

function request(port, method, path, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: { ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const pairFrom = (port, code, { extensionId = EXT, origin = `chrome-extension://${EXT}`, headers = {} } = {}) => request(port, 'POST', '/api/browser-link/pair', {
  body: { code, extensionId, userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0', label: 'Test browser' },
  headers: { ...(origin ? { origin } : {}), ...headers },
});

test('pair: over loopback from the extension\'s own Origin → key, link, relay; no auth involved', async (t) => {
  const ctx = await startApp();
  t.after(ctx.close);
  const { code } = ctx.service.createPairingCode();
  const answer = await pairFrom(ctx.port, code);
  assert.equal(answer.status, 200);
  assert.match(answer.body.key, /^oarb1_/);
  assert.match(answer.body.linkId, /^bl_/);
  assert.deepEqual(answer.body.relay, { id: 'relay-a-id', name: 'relay A' });
  assert.deepEqual(ctx.authed, []);
  assert.equal(ctx.service.list()[0].label, 'Test browser');
});

test('pair: the Origin must be the extension that pairs', async (t) => {
  const ctx = await startApp();
  t.after(ctx.close);
  const { code } = ctx.service.createPairingCode();
  for (const origin of [null, 'http://127.0.0.1:3333', `chrome-extension://${OTHER_EXT}`, 'null']) {
    const answer = await pairFrom(ctx.port, code, { origin });
    assert.equal(answer.status, 403, String(origin));
    assert.equal(answer.body.code, 'BROWSER_LINK_ORIGIN');
  }
  assert.equal((await pairFrom(ctx.port, code)).status, 200, 'the code was not spent by the refusals');
});

test('pair: strictly local; a proxy header (X-Forwarded-Proto included) or a non-local peer is 403', async (t) => {
  const ctx = await startApp();
  t.after(ctx.close);
  const { code } = ctx.service.createPairingCode();
  for (const header of ['x-forwarded-proto', 'x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-ray']) {
    const answer = await pairFrom(ctx.port, code, { headers: { [header]: header === 'x-forwarded-proto' ? 'https' : '203.0.113.9' } });
    assert.equal(answer.status, 403, header);
    assert.equal(answer.body.code, 'BROWSER_LINK_NOT_LOCAL', header);
  }
  const remote = await startApp({ isTrulyLocal: () => false });
  t.after(remote.close);
  const answer = await pairFrom(remote.port, remote.service.createPairingCode().code);
  assert.equal(answer.status, 403);
  assert.equal(answer.body.code, 'BROWSER_LINK_NOT_LOCAL');
});

test('pair: a wrong code is 401; 10 a minute lock it: 429 BROWSER_LINK_LOCKED with Retry-After', async (t) => {
  const ctx = await startApp();
  t.after(ctx.close);
  const { code } = ctx.service.createPairingCode();
  for (let i = 0; i < BROWSER_LINK_LOCKOUT_LIMIT - 1; i += 1) {
    assert.equal((await pairFrom(ctx.port, `oarbc1_wrong-${i}`)).status, 401);
  }
  const locked = await pairFrom(ctx.port, 'oarbc1_wrong-last');
  assert.equal(locked.status, 429);
  assert.equal(locked.body.code, BROWSER_LINK_LOCKED_CODE);
  assert.ok(Number(locked.headers['retry-after']) >= 1);
  const right = await pairFrom(ctx.port, code);
  assert.equal(right.status, 429);
  assert.equal(right.body.code, BROWSER_LINK_LOCKED_CODE);
});

test('the person\'s routes: list with the setting and URL, a code, revoke, the setting', async (t) => {
  const ctx = await startApp();
  t.after(ctx.close);
  const made = await request(ctx.port, 'POST', '/api/browser-link/codes', { body: {} });
  assert.equal(made.status, 200);
  assert.match(made.body.code, /^oarbc1_/);
  assert.equal(made.body.relayUrl, 'http://127.0.0.1:3333');
  const paired = await pairFrom(ctx.port, made.body.code);
  assert.equal(paired.status, 200);

  const listed = await request(ctx.port, 'GET', '/api/browser-link');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.agentsEnabled, false);
  assert.equal(listed.body.relayUrl, 'http://127.0.0.1:3333');
  assert.deepEqual(listed.body.links.map((link) => [link.id, link.extensionId, link.connected]), [[paired.body.linkId, EXT, false]]);
  assert.equal(JSON.stringify(listed.body).includes(paired.body.key), false);

  assert.equal((await request(ctx.port, 'POST', '/api/settings/browser-link', { body: { enabled: 'yes' } })).status, 400);
  const on = await request(ctx.port, 'POST', '/api/settings/browser-link', { body: { enabled: true } });
  assert.deepEqual(on.body, { enabled: true, default: false });
  assert.equal(ctx.settings.get(BROWSER_LINK_AGENTS_SETTING_KEY), '1');
  assert.equal(browserLinkAgentsEnabled((key) => ctx.settings.get(key)), true);
  await request(ctx.port, 'POST', '/api/settings/browser-link', { body: { enabled: false } });
  assert.equal(ctx.settings.get(BROWSER_LINK_AGENTS_SETTING_KEY), '0');

  assert.equal((await request(ctx.port, 'DELETE', `/api/browser-link/${paired.body.linkId}`)).status, 200);
  assert.equal((await request(ctx.port, 'DELETE', `/api/browser-link/${paired.body.linkId}`)).status, 404);
  assert.deepEqual((await request(ctx.port, 'GET', '/api/browser-link')).body.links, []);
  assert.deepEqual(ctx.authed, [
    'POST /api/browser-link/codes',
    'GET /api/browser-link',
    'POST /api/settings/browser-link',
    'POST /api/settings/browser-link',
    'POST /api/settings/browser-link',
    'DELETE /api/browser-link/' + paired.body.linkId,
    'DELETE /api/browser-link/' + paired.body.linkId,
    'GET /api/browser-link',
  ]);
});

test('the setting stored off drops the tab events still held for agents; a failing drop is logged, the setting still goes off', async (t) => {
  const drops = [];
  const warnings = [];
  let fail = false;
  const relayEvents = {
    useBrowserTabs() {},
    recordBrowserTab() { return 0; },
    dropHeldBrowserTabs() {
      drops.push(browserLinkAgentsEnabled((key) => ctx.settings.get(key)));
      if (fail) throw new Error('database is locked');
      return 2;
    },
  };
  const ctx = await startApp({ relayEvents, logger: { log() {}, warn: (line) => warnings.push(line) } });
  t.after(ctx.close);
  assert.equal((await request(ctx.port, 'POST', '/api/settings/browser-link', { body: { enabled: true } })).status, 200);
  assert.deepEqual(drops, [], 'switched on: nothing dropped');
  assert.deepEqual((await request(ctx.port, 'POST', '/api/settings/browser-link', { body: { enabled: false } })).body, { enabled: false, default: false });
  assert.deepEqual(drops, [false], 'dropped once, after the setting reads off');
  fail = true;
  await request(ctx.port, 'POST', '/api/settings/browser-link', { body: { enabled: true } });
  const off = await request(ctx.port, 'POST', '/api/settings/browser-link', { body: { enabled: false } });
  assert.equal(off.status, 200);
  assert.deepEqual(off.body, { enabled: false, default: false });
  assert.equal(ctx.settings.get(BROWSER_LINK_AGENTS_SETTING_KEY), '0');
  assert.equal(drops.length, 2);
  assert.ok(warnings.some((line) => /held tab events could not be dropped: database is locked/.test(line)), warnings.join('\n'));
});

test('browserLinkAgentsEnabled: on only for "1"; a failing read is off', () => {
  assert.equal(browserLinkAgentsEnabled(() => '1'), true);
  for (const value of ['', '0', 'true', null, undefined]) assert.equal(browserLinkAgentsEnabled(() => value), false, String(value));
  assert.equal(browserLinkAgentsEnabled(() => { throw new Error('db gone'); }), false);
});
