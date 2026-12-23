import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { REMOTE_RELAY_ERROR_CODES as CODES } from '../../shared/remote-relay-contract.mjs';
import { routePolicyFor, ROUTE_ACCESS } from '../../shared/relay-route-policy.mjs';
import { applySchema } from '../db-schema.mjs';
import { createPipelineService } from '../services/pipeline-service.mjs';
import { agentPrincipal, peerPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { PIPELINE_ROUTE_PATHS } from './pipeline-routes.mjs';
import { PIPELINE_STORED_SCRIPT_ROUTE_PATHS as P, registerScriptProgramsRoute } from './pipeline-stored-script-routes.mjs';
import { registerPipelineRoutes } from './pipeline-routes.mjs';

// A pipeline's own scripts in the Pipelines view: the person's routes over the
// real service on an in-memory database, with the answers the editor and the
// agents' actions build on.

const lines = (...parts) => parts.join('\n');
const TEXT = lines('---', 'pipeline: demo', 'segments:', '  room:', '    type: script', '    script: room.py', '---', '');

function setup() {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  const service = createPipelineService({
    db,
    selfRelayId: 'relay-a',
    now: () => (clock += 1000),
    randomId: (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`,
    platform: 'linux',
    logger: { warn() {} },
  });
  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'delete', 'patch']) app[method] = (path, ...handlers) => routes.set(`${method.toUpperCase()} ${path}`, handlers.at(-1));
  registerPipelineRoutes(app, { auth: (_req, _res, next) => next(), service: () => service, logger: { warn() {} } });
  async function call(method, path, { body = {}, params = {}, query = {}, principal } = {}) {
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `${method} ${path} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params, query }, principal), res);
    return captured;
  }
  service.create({ kind: 'person' }, { text: TEXT });
  return { service, routes, call, pipelineId: service.read('demo').id };
}

test('every script route is registered, listed in the route policy and person-only', () => {
  const { routes } = setup();
  const mine = [...routes.keys()].filter((key) => key.includes('/scripts'));
  assert.deepEqual(mine.sort(), [
    `DELETE ${P.one}`,
    `GET ${P.list}`,
    `GET ${P.one}`,
    `GET ${P.revision}`,
    `GET ${P.revisions}`,
    `PATCH ${P.one}`,
    `POST ${P.list}`,
    `POST ${P.rename}`,
    `POST ${P.restore}`,
    `POST ${P.revert}`,
  ].sort());
  for (const key of mine) {
    const [method, path] = key.split(' ');
    const policy = routePolicyFor(method, path);
    assert.equal(policy.listed, true, `${key} is listed`);
    assert.equal(policy.agent, ROUTE_ACCESS.deny, `${key}: agents denied`);
    assert.equal(policy.peer, ROUTE_ACCESS.deny, `${key}: peers denied`);
  }
});

test('an agent token and a paired relay are refused on every script route; nothing changes', async () => {
  const { routes, call, service } = setup();
  service.scripts.create({ kind: 'person' }, 'demo', { name: 'room.py', code: 'x\n' });
  for (const key of [...routes.keys()].filter((entry) => entry.includes('/scripts'))) {
    const [method, path] = key.split(' ');
    for (const principal of [agentPrincipal('conv-1'), peerPrincipal({ id: 'r-b', relayId: 'relay-b', name: 'b' }), null]) {
      const answer = await call(method, path, { params: { pipelineId: 'demo', script: 'room.py', rev: '1' }, body: { name: 'new.py', code: 'y\n', version: 1, pipelineVersion: 1, rev: 1 }, principal });
      assert.equal(answer.status, 403, `${key} refused for ${principal?.kind || 'nobody'}`);
      assert.equal(answer.body.code, CODES.forbidden);
    }
  }
  assert.equal(service.scripts.read('demo', 'room.py').version, 1);
});

test('create, list, read, update: the answers', async () => {
  const { call, pipelineId } = setup();
  const created = await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'room.py', code: 'print(1)\n', note: 'first' } });
  assert.equal(created.status, 200);
  assert.deepEqual(created.body, { ok: true, pipelineId, scriptId: 'psc_0002', name: 'room.py', version: 1, rev: 1, pipeline: { version: 1, problems: 0, usable: true } });

  const list = await call('GET', P.list, { params: { pipelineId: 'demo' } });
  assert.deepEqual(Object.keys(list.body).sort(), ['key', 'ok', 'pipelineId', 'scripts']);
  assert.deepEqual(Object.keys(list.body.scripts[0]).sort(), ['createdAt', 'createdBy', 'empty', 'id', 'lines', 'name', 'pipelineId', 'size', 'updatedAt', 'usedBy', 'version']);
  assert.deepEqual(list.body.scripts.map(({ name, version, size, lines: count, empty, usedBy }) => ({ name, version, size, lines: count, empty, usedBy })), [
    { name: 'room.py', version: 1, size: 9, lines: 1, empty: false, usedBy: ['room'] },
  ]);

  const read = await call('GET', P.one, { params: { pipelineId: 'demo', script: 'room.py' } });
  assert.equal(read.body.ok, true);
  assert.equal(read.body.script.code, 'print(1)\n');
  assert.equal((await call('GET', P.one, { params: { pipelineId: 'demo', script: 'psc_0002' } })).body.script.name, 'room.py');

  const saved = await call('PATCH', P.one, { params: { pipelineId: 'demo', script: 'room.py' }, body: { code: 'print(2)\n', version: 1 } });
  assert.deepEqual(saved.body, { ok: true, pipelineId, scriptId: 'psc_0002', name: 'room.py', version: 2, rev: 2, pipeline: { version: 1, problems: 0, usable: true } });
  const same = await call('PATCH', P.one, { params: { pipelineId: 'demo', script: 'room.py' }, body: { code: 'print(2)\n', version: 2 } });
  assert.deepEqual(same.body, { ok: true, pipelineId, scriptId: 'psc_0002', name: 'room.py', version: 2, unchanged: true });
});

test('refusals: { ok: false, error, code, details } with the service\'s status', async () => {
  const { call, pipelineId } = setup();
  await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'room.py', code: 'x\n' } });
  const noVersion = await call('PATCH', P.one, { params: { pipelineId: 'demo', script: 'room.py' }, body: { code: 'y\n' } });
  assert.deepEqual([noVersion.status, noVersion.body.ok, noVersion.body.code, noVersion.body.details], [400, false, 'PIPELINE_INVALID', { field: 'version' }]);
  const stale = await call('PATCH', P.one, { params: { pipelineId: 'demo', script: 'room.py' }, body: { code: 'y\n', version: 7 } });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'PIPELINE_CONFLICT');
  assert.deepEqual(Object.keys(stale.body.details).sort(), ['at', 'by', 'name', 'pipelineId', 'scriptId', 'version']);
  const taken = await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'ROOM.PY' } });
  assert.deepEqual([taken.status, taken.body.code], [409, 'script_name_taken']);
  const badName = await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'a..b' } });
  assert.deepEqual([badName.status, badName.body.code, badName.body.details.field], [400, 'script_name', 'name']);
  for (const name of ['psc_x', 'PSC_x']) {
    const idLike = await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name } });
    assert.deepEqual([idLike.status, idLike.body.code], [400, 'script_name']);
    const renamed = await call('POST', P.rename, { params: { pipelineId: 'demo', script: 'room.py' }, body: { name, version: 1, pipelineVersion: 1 } });
    assert.deepEqual([renamed.status, renamed.body.code], [400, 'script_name']);
  }
  const inUse = await call('DELETE', P.one, { params: { pipelineId: 'demo', script: 'room.py' }, query: { version: '1' } });
  assert.deepEqual([inUse.status, inUse.body.code, inUse.body.details], [409, 'script_in_use', { pipelineId, scriptId: 'psc_0002', name: 'room.py', segments: ['room'] }]);
  const missing = await call('GET', P.one, { params: { pipelineId: 'demo', script: 'none.py' } });
  assert.deepEqual([missing.status, missing.body.code], [404, 'script_not_found']);
  const noPipeline = await call('GET', P.list, { params: { pipelineId: 'none' } });
  assert.deepEqual([noPipeline.status, noPipeline.body.code], [404, 'PIPELINE_NOT_FOUND']);
  const large = await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'big.py', code: 'x'.repeat(256 * 1024 + 1) } });
  assert.deepEqual([large.status, large.body.code], [400, 'script_too_large']);
});

test('rename, delete, restore, revert, history', async () => {
  const { call, service, pipelineId } = setup();
  await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'room.py', code: 'one\n' } });
  const noPipelineVersion = await call('POST', P.rename, { params: { pipelineId: 'demo', script: 'room.py' }, body: { name: 'machine.py', version: 1 } });
  assert.deepEqual([noPipelineVersion.status, noPipelineVersion.body.details], [400, { field: 'pipelineVersion' }]);
  const renamed = await call('POST', P.rename, { params: { pipelineId: 'demo', script: 'room.py' }, body: { name: 'machine.py', version: 1, pipelineVersion: 1 } });
  assert.deepEqual(renamed.body, { ok: true, pipelineId, scriptId: 'psc_0002', name: 'machine.py', version: 2, rev: 2, pipeline: { version: 2, problems: 0, usable: true }, pipelineRev: 2 });
  assert.match(service.read('demo').text, /script: machine\.py/);

  await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'spare.py', code: 'a\n' } });
  const gone = await call('DELETE', P.one, { params: { pipelineId: 'demo', script: 'spare.py' }, body: { version: 1, note: 'unused' } });
  assert.equal(gone.status, 200);
  assert.equal(gone.body.version, 2);
  assert.equal(typeof gone.body.deletedAt, 'string');
  const deletedList = await call('GET', P.list, { params: { pipelineId: 'demo' }, query: { deleted: '1' } });
  assert.deepEqual(deletedList.body.scripts.map((entry) => [entry.name, typeof entry.deletedAt]), [['machine.py', 'undefined'], ['spare.py', 'string']]);
  const back = await call('POST', P.restore, { params: { pipelineId: 'demo', script: 'spare.py' }, body: { version: 2 } });
  assert.deepEqual([back.status, back.body.version, back.body.deletedAt], [200, 3, undefined]);

  await call('PATCH', P.one, { params: { pipelineId: 'demo', script: 'machine.py' }, body: { code: 'two\n', version: 2 } });
  const reverted = await call('POST', P.revert, { params: { pipelineId: 'demo', script: 'machine.py' }, body: { rev: 1, version: 3 } });
  assert.equal(reverted.body.version, 4);

  const history = await call('GET', P.revisions, { params: { pipelineId: 'demo', script: 'machine.py' }, query: { limit: '2' } });
  assert.deepEqual(Object.keys(history.body).sort(), ['name', 'nextBefore', 'ok', 'pipelineId', 'revisions', 'scriptId', 'version']);
  assert.deepEqual(history.body.revisions.map((entry) => [entry.rev, entry.action]), [[4, 'revert'], [3, 'update']]);
  assert.deepEqual(Object.keys(history.body.revisions[0]).sort(), ['action', 'actor', 'at', 'changed', 'name', 'note', 'rev']);
  assert.equal(history.body.nextBefore, 3);
  const older = await call('GET', P.revisions, { params: { pipelineId: 'demo', script: 'machine.py' }, query: { before: '3' } });
  assert.deepEqual(older.body.revisions.map((entry) => [entry.rev, entry.action, entry.name]), [[2, 'rename', 'machine.py'], [1, 'create', 'room.py']]);
  const one = await call('GET', P.revision, { params: { pipelineId: 'demo', script: 'machine.py', rev: '4' } });
  assert.deepEqual(Object.keys(one.body.revision).sort(), ['action', 'actor', 'at', 'code', 'diff', 'name', 'note', 'pipelineId', 'rev', 'scriptId']);
  assert.equal(one.body.revision.code, 'one\n');
});

test('check: with `pipeline` the script steps are checked against its scripts; without, those checks are left out', async () => {
  const { call } = setup();
  const alone = await call('POST', PIPELINE_ROUTE_PATHS.check, { body: { text: TEXT } });
  assert.deepEqual(alone.body.problems, []);
  const withScripts = await call('POST', PIPELINE_ROUTE_PATHS.check, { body: { text: TEXT, pipeline: 'demo' } });
  assert.deepEqual(withScripts.body.problems.map((problem) => problem.code), ['script_unknown']);
  await call('POST', P.list, { params: { pipelineId: 'demo' }, body: { name: 'room.py', code: 'x\n' } });
  assert.deepEqual((await call('POST', PIPELINE_ROUTE_PATHS.check, { body: { text: TEXT, pipeline: 'demo' } })).body.problems, []);
  // The read view carries the scripts with the pipeline.
  const view = await call('GET', PIPELINE_ROUTE_PATHS.one, { params: { pipelineId: 'demo' } });
  assert.deepEqual(view.body.pipeline.scripts.map((entry) => entry.name), ['room.py']);
});

test('GET /api/pipelines/script-programs: before /:pipelineId, person-only, one entry per program with what this relay finds', { skip: process.platform === 'win32' }, async (t) => {
  const { routes, call } = setup();
  const keys = [...routes.keys()];
  assert.ok(keys.indexOf(`GET ${P.programs}`) !== -1 && keys.indexOf(`GET ${P.programs}`) < keys.indexOf(`GET ${PIPELINE_ROUTE_PATHS.one}`), 'registered before /:pipelineId');
  const policy = routePolicyFor('GET', P.programs);
  assert.deepEqual([policy.listed, policy.agent, policy.peer], [true, ROUTE_ACCESS.deny, ROUTE_ACCESS.deny]);
  const answer = await call('GET', P.programs);
  assert.equal(answer.body.ok, true);
  assert.equal(answer.body.platform, process.platform); // host-platform: the registered route answers for the relay it runs on
  assert.deepEqual(Object.keys(answer.body.programs), ['auto', 'python', 'bash', 'node', 'powershell', 'cmd']);

  // A fake PATH: python3 and bash found, the rest not.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-programs-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  for (const name of ['python3', 'bash']) fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
  const own = new Map();
  const app = { get: (route, ...handlers) => own.set(route, handlers.at(-1)) };
  const handle = (_what, run) => async (req, res) => res.json(await run(req));
  registerScriptProgramsRoute(app, { auth: () => {}, handle, platform: 'linux', envSource: { PATH: bin, OAR_SECRET: 'x' } });
  let body = null;
  await own.get(P.programs)({}, { json: (payload) => { body = payload; } });
  assert.deepEqual(body, {
    ok: true,
    platform: 'linux',
    programs: {
      auto: { found: null },
      python: { found: 'python3' },
      bash: { found: 'bash' },
      node: { found: path.basename(process.execPath).replace(/\.exe$/i, '') },
      powershell: { found: null },
      cmd: { found: null },
    },
  });
});
