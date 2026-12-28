import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { registerCacheRoutes } from './cache-routes.mjs';

// POST /api/cache/rebuild through the route as the runtime registers it: the
// conversations it archives or purges end their MCP gateway sessions
// (dropMcpConversation), beside their schedules, asks and claims, and a
// gateway that throws fails neither the rebuild nor the other hooks.

function setup(deps = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const insert = db.prepare(`
    INSERT INTO conversations (id, sdk_session_id, title, title_source, created_at, updated_at)
    VALUES (?, ?, ?, ?, '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:00.000Z')
  `);
  insert.run('conv-legacy', null, 'Legacy', 'auto');
  insert.run('conv-busy', null, 'Busy legacy', 'auto');
  insert.run('conv-bound', 'sdk-bound', 'Bound', 'auto');
  db.prepare(`
    INSERT INTO queue (conversation_id, text, status, timestamp)
    VALUES ('conv-busy', 'still queued', 'pending', '2026-10-01T10:00:00.000Z')
  `).run();
  const routes = {};
  const app = { post: (route, _auth, handler) => { routes[`POST ${route}`] = handler; } };
  const emitted = [];
  registerCacheRoutes(app, {
    auth: () => {},
    io: { emit: (event, payload) => emitted.push([event, payload]) },
    db,
    stmts: {},
    fs: null,
    path: null,
    uploadsDir: '',
    bootstrapRuntimeSessionBindings: () => 0,
    collectOrphanedUploadsFromConversation: () => [],
    deleteOrphanedUploads: () => {},
    closeConversationPreviews: () => {},
    ...deps,
  });
  async function rebuild(mode) {
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await routes['POST /api/cache/rebuild']({ body: { mode } }, res);
    return res;
  }
  return { db, rebuild, emitted };
}

function captureWarnings(t) {
  const warnings = [];
  t.mock.method(console, 'warn', (line) => { warnings.push(String(line)); });
  return warnings;
}

test('a reconcile drops the conversations it archives and purges from the MCP gateway', async (t) => {
  const warnings = captureWarnings(t);
  const dropped = [];
  const fx = setup({ dropMcpConversation: (id) => { dropped.push(id); } });
  const res = await fx.rebuild('reconcile');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.summary.purgedConversationIds, ['conv-legacy']);
  assert.deepEqual(res.body.summary.archivedConversationIds, ['conv-busy']);
  assert.deepEqual(dropped.sort(), ['conv-busy', 'conv-legacy']);
  assert.deepEqual(warnings, []);
});

test('a full wipe drops every conversation it removes', async () => {
  const dropped = [];
  const fx = setup({ dropMcpConversation: (id) => { dropped.push(id); } });
  assert.equal((await fx.rebuild('full')).statusCode, 200);
  assert.deepEqual(dropped.sort(), ['conv-bound', 'conv-busy', 'conv-legacy']);
  assert.equal(fx.db.prepare('SELECT COUNT(*) AS n FROM conversations').get().n, 0);
});

test('a gateway that throws fails neither the rebuild nor the other hooks, and logs nothing', async (t) => {
  const warnings = captureWarnings(t);
  const schedules = [];
  const asks = [];
  const claims = [];
  const fx = setup({
    relayScheduleService: { noteConversationGone: (id, options) => schedules.push([id, options.deleted]) },
    relayAskService: { noteConversationGone: (id) => asks.push(id) },
    projectClaims: { noteConversationGone: (id) => claims.push(id) },
    dropMcpConversation: () => { throw new Error('gateway gone'); },
  });
  const res = await fx.rebuild('reconcile');
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.summary.purgedConversationIds, ['conv-legacy']);
  assert.deepEqual(schedules.sort(), [['conv-busy', false], ['conv-legacy', true]]);
  assert.deepEqual(asks.sort(), ['conv-busy', 'conv-legacy']);
  assert.deepEqual(claims.sort(), ['conv-busy', 'conv-legacy']);
  assert.ok(fx.emitted.some(([event]) => event === 'cache_rebuilt'));
  // The route's own guard holds it: the service's "not passed on" warning never comes.
  assert.deepEqual(warnings, []);
});

test('without a gateway (older wiring) a rebuild runs as before', async () => {
  const fx = setup();
  const res = await fx.rebuild('reconcile');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.summary.purgedConversationIds, ['conv-legacy']);
});

// server-runtime.mjs boots a live server on import, so its wiring is pinned by
// reading the source: the shared route deps (cache, archive and delete routes)
// get the pipeline parts' drop, which pipeline-parts.test.mjs checks reaches
// the running gateway.
test('the runtime hands the cache and lifecycle routes the pipeline parts\' MCP drop', () => {
  const runtimeSource = fs.readFileSync(new URL('../server-runtime.mjs', import.meta.url), 'utf8');
  assert.match(runtimeSource, /dropMcpConversation: \(id\) => pipelineParts\.dropMcpConversation\(id\),/);
  assert.match(runtimeSource, /registerCacheRoutes\(app, sharedRouteDeps\);/);
});
