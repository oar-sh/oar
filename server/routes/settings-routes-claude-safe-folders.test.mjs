import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createSessionRepository } from '../repositories/session-repository.mjs';
import { createMessageRepository } from '../repositories/message-repository.mjs';
import { createClaudeProviderSettings } from '../services/claude-provider-settings.mjs';
import { parseClaudeSettingsUpdateRequest } from './settings-routes.mjs';
import { registerSessionsRoutes } from './sessions-routes.mjs';
import { asAgent, asOwner } from '../services/relay-principal-test-harness.mjs';

// The safe folders on GET and POST /api/settings/claude: the owner saves
// them (each checked, 400 for one that cannot be a safe folder), an agent of
// this relay or a paired one never changes them (403, nothing applied), and
// the worker's delivery copy carries them with the folders they may not touch.

const PAIRED = Object.freeze({ 'x-oar-remote-origin': 'relay-id-harbour', 'x-oar-remote-hops': '1' });
const DATA_DIR = '/var/lib/oar-sample/data';
const CONFIG_DIR = '/etc/oar-sample';
const HOME = '/home/dev';

function createMockApp() {
  const routes = new Map();
  const record = (method) => (routePath, ...handlers) => routes.set(`${method} ${routePath}`, handlers[handlers.length - 1]);
  return { routes, get: record('GET'), post: record('POST'), patch: record('PATCH'), put: record('PUT'), delete: record('DELETE'), use() {} };
}

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  const stmts = { ...createSessionRepository(db), ...createMessageRepository(db) };
  const readAppSettingValue = (key) => stmts.getAppSetting.get(key)?.value ?? '';
  const providerModelState = {
    resolve: () => ({ models: [], autoEnableNew: true, fallback: false, unseen: [] }),
    select() {},
    reconcile: () => ({ added: [] }),
  };
  const claude = createClaudeProviderSettings({
    readAppSettingValue,
    stmts,
    providerModelState,
    workspaceRootAttributionMode: () => null,
    currentWorkspaceRootPath: () => '',
    dataDir: DATA_DIR,
    configDir: CONFIG_DIR,
    realpath: (target) => path.posix.resolve(target),
    platform: 'linux',
    homeDir: HOME,
  });
  const app = createMockApp();
  const emitted = [];
  registerSessionsRoutes(app, {
    auth: (_req, _res, next) => next(),
    io: { emit: (event, payload) => emitted.push({ event, payload }) },
    db,
    stmts,
    runtimeState: {},
    config: {},
    getClaudeProviderSettings: claude.getClaudeProviderSettings,
    setClaudeProviderSettings: claude.setClaudeProviderSettings,
    refreshClaudeProviderModels: async () => ({ ok: true, models: [] }),
    getModelCatalogState: () => ({ models: [] }),
    remoteRelayInbound: {},
  });
  const call = async (key, { body = {}, headers = {}, principal = asOwner } = {}) => {
    const handler = app.routes.get(key);
    assert.ok(handler, `${key} should be registered`);
    const captured = { status: 200, body: null };
    const res = {
      setHeader() {},
      set() {},
      status(code) { captured.status = code; return res; },
      json(payload) { captured.body = payload; return res; },
    };
    await handler(principal({ body, headers, query: {}, params: {}, socket: {} }), res);
    return captured;
  };
  return { call, claude, emitted, stored: () => stmts.getAppSetting.get('claude_safe_folders')?.value };
}

test('the owner saves safe folders; GET, the answer, the socket event and the delivery carry them', async () => {
  const fx = setup();
  assert.deepEqual((await fx.call('GET /api/settings/claude')).body.safeFolders, []);
  const saved = await fx.call('POST /api/settings/claude', { body: { safeFolders: [{ path: '/srv/trees/', label: 'Trees' }] } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.safeFolders, [{ path: '/srv/trees', label: 'Trees' }]);
  assert.deepEqual(JSON.parse(fx.stored()), [{ path: '/srv/trees', label: 'Trees' }]);
  assert.deepEqual((await fx.call('GET /api/settings/claude')).body.safeFolders, [{ path: '/srv/trees', label: 'Trees' }]);
  assert.deepEqual(fx.emitted.find((entry) => entry.event === 'claude_settings_updated').payload.safeFolders, [{ path: '/srv/trees', label: 'Trees' }]);
  assert.deepEqual(fx.claude.getClaudeSafeFolders(), {
    folders: [{ path: '/srv/trees', label: 'Trees' }],
    homeDir: HOME,
    dataDir: DATA_DIR,
    configDir: CONFIG_DIR,
  });
  // An empty list removes them all.
  const cleared = await fx.call('POST /api/settings/claude', { body: { safeFolders: [] } });
  assert.deepEqual(cleared.body.safeFolders, []);
  assert.equal(fx.stored(), undefined);
});

test('a folder that is or holds home, a root or the data folder answers 400 and changes nothing', async () => {
  const fx = setup();
  await fx.call('POST /api/settings/claude', { body: { safeFolders: ['/srv/trees'] } });
  for (const folder of ['/', HOME, '/home', DATA_DIR, path.posix.dirname(DATA_DIR), `${CONFIG_DIR}/x`, 'relative/path', '/srv/repo/.git']) {
    const refused = await fx.call('POST /api/settings/claude', { body: { enabled: true, safeFolders: ['/srv/other', folder] } });
    assert.equal(refused.status, 400, folder);
    assert.ok(refused.body.error.length > 0);
  }
  assert.deepEqual(JSON.parse(fx.stored()), [{ path: '/srv/trees', label: '' }]);
  assert.equal(fx.claude.getClaudeProviderSettings().enabled, false, 'nothing else of the request was applied');
});

test('an agent of this relay or a paired relay gets 403 and nothing of the request applied', async () => {
  const fx = setup();
  await fx.call('POST /api/settings/claude', { body: { safeFolders: ['/srv/trees'] } });
  for (const [who, options] of [
    ['agent', { principal: (req) => asAgent(req, 'agent-conversation') }],
    ['paired relay', { headers: PAIRED }],
  ]) {
    const refused = await fx.call('POST /api/settings/claude', { ...options, body: { enabled: true, safeFolders: ['/srv/everything'] } });
    assert.equal(refused.status, 403, who);
    assert.match(refused.body.error, /owner/);
    // A malformed list from an agent is refused as an agent's, not parsed.
    assert.equal((await fx.call('POST /api/settings/claude', { ...options, body: { safeFolders: 'nope' } })).status, 403, who);
  }
  assert.deepEqual(JSON.parse(fx.stored()), [{ path: '/srv/trees', label: '' }]);
  assert.equal(fx.claude.getClaudeProviderSettings().enabled, false);
  // The rest of the Claude settings stay open to them as before.
  assert.equal((await fx.call('POST /api/settings/claude', { headers: PAIRED, body: { attributionMode: 'off' } })).status, 200);
});

for (const [who, options] of [
  ['agent', { principal: (req) => asAgent(req, 'agent-conversation') }],
  ['paired relay', { headers: PAIRED }],
]) {
  test(`${who === 'agent' ? 'an agent' : 'a paired relay'} reads the Claude settings without the safe folders, the rest unchanged`, async () => {
    const fx = setup();
    await fx.call('POST /api/settings/claude', { body: { safeFolders: [{ path: '/srv/trees', label: 'Trees' }] } });
    const owner = (await fx.call('GET /api/settings/claude')).body;
    assert.deepEqual(owner.safeFolders, [{ path: '/srv/trees', label: 'Trees' }]);
    const { safeFolders: _list, safeFoldersMax: _max, ...rest } = owner;
    const read = (await fx.call('GET /api/settings/claude', options)).body;
    assert.equal('safeFolders' in read, false);
    assert.equal('safeFoldersMax' in read, false);
    assert.deepEqual(read, rest);
    // The answer to a change they may make carries none either; the owner's
    // browsers still get them on the socket, and the owner in the answer.
    fx.emitted.length = 0;
    const changed = await fx.call('POST /api/settings/claude', { ...options, body: { attributionMode: 'off' } });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.attributionMode, 'off');
    assert.equal('safeFolders' in changed.body, false);
    assert.deepEqual(fx.emitted.find((entry) => entry.event === 'claude_settings_updated').payload.safeFolders, [{ path: '/srv/trees', label: 'Trees' }]);
    const ownerAnswer = await fx.call('POST /api/settings/claude', { body: { attributionMode: 'oar' } });
    assert.deepEqual(ownerAnswer.body.safeFolders, [{ path: '/srv/trees', label: 'Trees' }]);
  });
}

test('the Safety check timeout: the owner saves it, everyone reads it, an agent or a paired relay gets 403', async () => {
  const fx = setup();
  assert.equal((await fx.call('GET /api/settings/claude')).body.safetyCheckTimeoutMinutes, 10);
  const saved = await fx.call('POST /api/settings/claude', { body: { safetyCheckTimeoutMinutes: 3 } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.safetyCheckTimeoutMinutes, 3);
  assert.equal(fx.emitted.find((entry) => entry.event === 'claude_settings_updated').payload.safetyCheckTimeoutMinutes, 3);
  assert.equal(fx.claude.getClaudeSafetyCheckTimeoutMinutes(), 3);
  assert.equal((await fx.call('POST /api/settings/claude', { body: { safetyCheckTimeoutMinutes: 'soon' } })).status, 400);
  for (const [who, options] of [
    ['agent', { principal: (req) => asAgent(req, 'agent-conversation') }],
    ['paired relay', { headers: PAIRED }],
  ]) {
    const refused = await fx.call('POST /api/settings/claude', { ...options, body: { safetyCheckTimeoutMinutes: 480 } });
    assert.equal(refused.status, 403, who);
    assert.match(refused.body.error, /owner/);
    assert.equal((await fx.call('GET /api/settings/claude', options)).body.safetyCheckTimeoutMinutes, 3, who);
  }
  assert.equal(fx.claude.getClaudeSafetyCheckTimeoutMinutes(), 3);
});

test('parseClaudeSettingsUpdateRequest passes safeFolders on for the service to check', () => {
  assert.deepEqual(parseClaudeSettingsUpdateRequest({ safeFolders: [] }), { ok: true, safeFolders: [] });
  assert.equal('safeFolders' in parseClaudeSettingsUpdateRequest({ enabled: true }), false);
});
