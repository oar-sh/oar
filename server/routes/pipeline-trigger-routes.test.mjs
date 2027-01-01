import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import Database from 'better-sqlite3';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

import { applySchema } from '../db-schema.mjs';
import { createPipelineParts } from '../services/pipeline-parts.mjs';
import { createRelayScheduleService } from '../services/relay-schedule-service.mjs';
import { agentPrincipal, withPrincipal } from '../services/relay-principal-test-harness.mjs';
import { createHash } from 'node:crypto';
import { PIPELINE_HOOK_SECRET_HEADER, PIPELINE_TRIGGER_LIMITS } from '../services/pipeline-triggers.mjs';
import { PIPELINE_HOOK_RUN_TOKEN_HEADER } from '../services/pipeline-hook-runs.mjs';
import { PIPELINE_TRIGGER_ROUTE_PATHS, pipelineHookBodyParser, registerPipelineTriggerRoutes } from './pipeline-trigger-routes.mjs';

// The routes over a loopback socket, mounted as the runtime mounts them: the
// hook body parser before the relay's 20 MB JSON parser. The test auth says
// who calls from a header (owner, agent), as relay-auth would tag it.
const QUIET = { warn() {}, log() {} };
const GATED = [
  '---',
  'pipeline: gated',
  'version: 1',
  'triggers:',
  '  - { webhook: { hook: form } }',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  ok:',
  '    type: owner_gate',
  '    inputs: { id: inputs.id }',
  '    options: [Yes, No]',
  '    hook_settle: true',
  '---',
  '',
].join('\n');
const TEXT = [
  '---',
  'pipeline: demo',
  'version: 1',
  'triggers:',
  '  - manual',
  '  - { webhook: { hook: inbox, map: { id: body.id } } }',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '---',
  '',
].join('\n');

async function startApp({ logger = QUIET } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const schedules = createRelayScheduleService({ db, stmts: {}, logger, setTimer: () => ({}), clearTimer: () => {} });
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', schedules: () => schedules, later: (fn) => fn(), logger });
  parts.engine().registerHandler('agent', { start() {} });
  parts.service().create({ kind: 'person' }, { text: TEXT, state: 'active' });
  parts.service().create({ kind: 'person' }, { text: GATED, state: 'active' });
  const app = express();
  app.use(pipelineHookBodyParser(express.raw), express.json({ limit: '20mb' }));
  const authed = [];
  const auth = (req, res, next) => {
    authed.push(`${req.method} ${req.path}`);
    const who = req.get('x-test-who');
    if (who === 'owner') withPrincipal(req, undefined);
    else if (who === 'agent') withPrincipal(req, agentPrincipal('conv-1'));
    else return res.status(401).json({ error: 'Unauthorized' });
    return next();
  };
  registerPipelineTriggerRoutes(app, { auth, triggers: () => parts.triggers(), logger });
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (method, path, { body, headers = {}, raw = null } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await response.text();
    return { status: response.status, text, json: text ? JSON.parse(text) : null, cache: response.headers.get('cache-control') };
  };
  return { db, parts, send, authed, close: () => new Promise((resolve) => server.close(resolve)) };
}

const OWNER = { 'x-test-who': 'owner' };

test('the owner makes a hook (secret once), runs, and starts; an agent and nobody are refused', async () => {
  const t = await startApp();
  try {
    const made = await t.send('POST', '/api/pipelines/demo/hooks', { body: { name: 'inbox' }, headers: OWNER });
    assert.equal(made.status, 200);
    assert.match(made.json.hook.id, /^hk_/);
    assert.ok(made.json.secret);
    const listed = await t.send('GET', '/api/pipelines/demo/triggers', { headers: OWNER });
    assert.equal(listed.json.hooks.length, 1);
    assert.ok(!listed.text.includes(made.json.secret));
    const run = await t.send('POST', '/api/pipelines/demo/runs', { body: { inputs: { id: 'one' } }, headers: OWNER });
    assert.deepEqual({ status: run.status, ok: run.json.ok, state: run.json.run.state }, { status: 200, ok: true, state: 'running' });
    const agent = await t.send('POST', '/api/pipelines/demo/runs', { body: { inputs: { id: 'one' } }, headers: { 'x-test-who': 'agent' } });
    assert.equal(agent.status, 403);
    assert.equal((await t.send('POST', '/api/pipelines/demo/runs', { body: {} })).status, 401);
    const wrongInputs = await t.send('POST', '/api/pipelines/demo/runs', { body: { inputs: 'x' }, headers: OWNER });
    assert.equal(wrongInputs.status, 400);
    const start = await t.send('POST', `/api/pipelines/demo/runs/${run.json.run.id}/start`, { headers: OWNER });
    assert.equal(start.status, 409, 'a running run has no manual Start');
    const rotated = await t.send('POST', `/api/pipelines/demo/hooks/${made.json.hook.id}/rotate`, { headers: OWNER });
    assert.notEqual(rotated.json.secret, made.json.secret);
    const gone = await t.send('DELETE', `/api/pipelines/demo/hooks/${made.json.hook.id}`, { headers: OWNER });
    assert.equal(gone.json.ok, true);
  } finally {
    await t.close();
  }
});

test('the hook route: no auth, the secret header, the same empty 401, 202 with the run, 413 past 256 KB before the secret', async () => {
  const t = await startApp();
  try {
    const made = (await t.send('POST', '/api/pipelines/demo/hooks', { body: { name: 'inbox' }, headers: OWNER })).json;
    const path = PIPELINE_TRIGGER_ROUTE_PATHS.hook.replace(':hookId', made.hook.id);
    const ok = await t.send('POST', path, { body: { id: 'h1' }, headers: { [PIPELINE_HOOK_SECRET_HEADER]: made.secret } });
    assert.equal(ok.status, 202);
    assert.equal(ok.json.run.state, 'running');
    for (const [hookPath, headers] of [
      [path, { [PIPELINE_HOOK_SECRET_HEADER]: 'wrong' }],
      [path, {}],
      [PIPELINE_TRIGGER_ROUTE_PATHS.hook.replace(':hookId', 'hk_nothere'), { [PIPELINE_HOOK_SECRET_HEADER]: made.secret }],
    ]) {
      const refused = await t.send('POST', hookPath, { body: { id: 'x' }, headers });
      assert.deepEqual({ status: refused.status, text: refused.text }, { status: 401, text: '' });
    }
    // Over the cap: 413 while it streams, whatever the secret.
    const big = JSON.stringify({ id: 'x'.repeat(PIPELINE_TRIGGER_LIMITS.hookBodyBytes) });
    for (const secret of [made.secret, 'wrong']) {
      const tooBig = await t.send('POST', path, { raw: big, headers: { [PIPELINE_HOOK_SECRET_HEADER]: secret } });
      assert.deepEqual({ status: tooBig.status, text: tooBig.text }, { status: 413, text: '' });
    }
    // Not JSON at all (any content type): the body is read raw, then 422.
    const notJson = await t.send('POST', path, { raw: 'id=1', headers: { [PIPELINE_HOOK_SECRET_HEADER]: made.secret, 'content-type': 'text/plain' } });
    assert.equal(notJson.status, 422);
    // The route never went through auth.
    assert.ok(!t.authed.some((line) => line.includes('/hooks/hk_')));
    // Other JSON routes still take the 20 MB parser: a 300 KB body is read
    // and reaches the engine, whose own 256 KB inputs limit answers.
    const run = await t.send('POST', '/api/pipelines/demo/runs', { raw: JSON.stringify({ inputs: { id: 'y'.repeat(300 * 1024) } }), headers: OWNER });
    assert.deepEqual({ status: run.status, code: run.json.code }, { status: 400, code: 'PIPELINE_RUN_INVALID' });
  } finally {
    await t.close();
  }
});

test('the run token routes: no auth, the X-OAR-Run-Token header, the same empty 401, the route\'s hook checked too, the cap, and no token or hash in any log line', async () => {
  const logged = [];
  const capture = { warn: (line) => logged.push(String(line)), log: (line) => logged.push(String(line)) };
  const t = await startApp({ logger: capture });
  try {
    const made = (await t.send('POST', '/api/pipelines/gated/hooks', { body: { name: 'form' }, headers: OWNER })).json;
    const spare = (await t.send('POST', '/api/pipelines/demo/hooks', { body: { name: 'inbox' }, headers: OWNER })).json;
    const started = await t.send('POST', PIPELINE_TRIGGER_ROUTE_PATHS.hook.replace(':hookId', made.hook.id), { body: { id: 'f1' }, headers: { [PIPELINE_HOOK_SECRET_HEADER]: made.secret } });
    assert.equal(started.status, 202);
    assert.equal(started.cache, 'no-store', 'the 202 that carries the run token is never cached');
    const token = started.json.runToken;
    assert.match(token, /^hrt_/);
    const runPath = (hookId = made.hook.id, runId = started.json.run.id) => PIPELINE_TRIGGER_ROUTE_PATHS.hookRun.replace(':hookId', hookId).replace(':runId', runId);
    const read = await t.send('GET', runPath(), { headers: { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: token } });
    assert.equal(read.status, 200);
    assert.equal(read.cache, 'no-store');
    assert.deepEqual(read.json.gates.map((gate) => [gate.segment, gate.settle]), [['ok', true]]);
    for (const [path, headers] of [
      [runPath(), {}],
      [runPath(), { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: 'hrt_wrong' }],
      [runPath(), { [PIPELINE_HOOK_SECRET_HEADER]: made.secret }],
      [runPath(spare.hook.id), { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: token }],
      [runPath('hk_nothere'), { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: token }],
      [runPath(made.hook.id, 'run_nothere'), { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: token }],
    ]) {
      const refused = await t.send('GET', path, { headers });
      assert.deepEqual({ status: refused.status, text: refused.text }, { status: 401, text: '' }, path);
    }
    const settlePath = PIPELINE_TRIGGER_ROUTE_PATHS.hookSettle.replace(':hookId', made.hook.id).replace(':runId', started.json.run.id);
    // Over the hook's cap: 413 while it streams, whatever the token.
    const big = JSON.stringify({ choice: 'Yes', note: 'x'.repeat(PIPELINE_TRIGGER_LIMITS.hookBodyBytes) });
    const tooBig = await t.send('POST', settlePath, { raw: big, headers: { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: token } });
    assert.deepEqual({ status: tooBig.status, text: tooBig.text }, { status: 413, text: '' });
    const wrongHook = await t.send('POST', settlePath.replace(made.hook.id, spare.hook.id), { body: { choice: 'Yes' }, headers: { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: token } });
    assert.deepEqual({ status: wrongHook.status, text: wrongHook.text }, { status: 401, text: '' });
    // Two settles at once: one is taken, the other is the same 401.
    const both = await Promise.all(['Yes', 'No'].map((choice) => t.send('POST', settlePath, { body: { choice }, headers: { [PIPELINE_HOOK_RUN_TOKEN_HEADER]: token } })));
    assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 401]);
    assert.equal(both.find((answer) => answer.status === 401).text, '');
    assert.ok(!t.authed.some((line) => line.includes('/hooks/hk_')), 'no auth on the token routes');
    const hash = createHash('sha256').update(token, 'utf8').digest('hex');
    assert.ok(!logged.some((line) => line.includes(token) || line.includes(hash)), 'no token or hash in a log line');
    assert.ok(!JSON.stringify(read.json).includes(token), 'nor in the read');
  } finally {
    await t.close();
  }
});
