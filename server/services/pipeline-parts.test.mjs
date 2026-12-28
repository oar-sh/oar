import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { withPrincipal } from './relay-principal-test-harness.mjs';
import { PIPELINE_ROUTE_PATHS as P } from '../routes/pipeline-routes.mjs';
import { PIPELINE_RUN_ROUTE_PATHS as R, stepLogPath } from '../routes/pipeline-run-routes.mjs';
import { RELAY_SECRET_ROUTE_PATHS as S } from '../routes/relay-secret-routes.mjs';
import { PIPELINE_FILE_ROUTE_PATH } from '../routes/pipeline-file-routes.mjs';
import { createPipelineParts, registerPipelinePartRoutes, stepInputPorts } from './pipeline-parts.mjs';
import { toolFingerprints } from './mcp-gateway/pinning.mjs';
import { PIPELINE_PAIRED_POLL_MS } from './pipeline-executors.mjs';
import { createPipelineFileCopy, pipelinePeerRunDir } from './pipeline-file-copy.mjs';
import { createPipelineFiles, pipelineRunDir } from './pipeline-files.mjs';
import { confineCwd } from './pipeline-script-runner.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_PIPELINE_FILE_PATHS } from '../../shared/remote-relay-contract.mjs';

// The Pipelines view's routes on the one pipeline service of the parts, as
// server-runtime wires them: an editor save reaches the run engine and the
// browsers, and the mirror is written under the parts' workspace root.

const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const CHAIN = lines(
  '---',
  'pipeline: chain',
  'version: 1',
  'mirror: pipelines/chain.pipeline.md',
  'inputs:',
  '  - { name: id, type: text }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { id: inputs.id }',
  '    outputs: [{ name: x, type: text }]',
  '  b:',
  '    type: agent',
  '    inputs: { x: a.x }',
  '---',
  '',
);

function setup({ relayEvents = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-')));
  const told = [];
  const parts = createPipelineParts({
    db,
    selfRelayId: () => 'relay-a',
    emit: () => {},
    mirrorRoot: () => root,
    dataDir: root,
    onPipelinesChanged: (change) => told.push(change),
    relayEvents,
    logger: QUIET,
  });
  const started = [];
  parts.engine().registerHandler('agent', { start(ctx) { started.push(ctx); }, onEvent() {}, cancel() {} });

  const routes = new Map();
  const app = {};
  for (const method of ['get', 'post', 'put', 'delete', 'patch']) app[method] = (route, ...handlers) => routes.set(`${method.toUpperCase()} ${route}`, handlers.at(-1));
  registerPipelinePartRoutes(app, { auth: (_req, _res, next) => next(), parts, logger: QUIET });
  async function call(method, route, { body = {}, params = {}, query = {} } = {}) {
    const handler = routes.get(`${method} ${route}`);
    assert.ok(handler, `${method} ${route} is registered`);
    const captured = { status: 200, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await handler(withPrincipal({ body, headers: {}, params, query }), res);
    return captured;
  }
  const done = () => {
    parts.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { parts, root, told, started, routes, call, done };
}

test('registerPipelinePartRoutes mounts the Pipelines routes, the Settings → Secrets routes and a run\'s file route', () => {
  const { routes, done } = setup();
  try {
    for (const key of [`GET ${P.list}`, `POST ${P.list}`, `PATCH ${P.one}`, `GET ${S.list}`, `PUT ${S.one}`, `DELETE ${S.one}`, `GET ${PIPELINE_FILE_ROUTE_PATH}`]) assert.ok(routes.has(key), key);
  } finally {
    done();
  }
});

test('the run viewer\'s routes read the parts\' engine, and a step\'s log under the parts\' data directory', async () => {
  const { parts, root, call, done } = setup();
  try {
    await call('POST', P.list, { body: { text: CHAIN, state: 'active' } });
    const { runId } = parts.engine().trigger({ pipeline: 'chain', source: { kind: 'manual', actor: { kind: 'person' } }, inputs: { id: 'one' } });
    await parts.engine().idle();
    const runs = await call('GET', R.runs, { params: { pipelineId: 'chain' } });
    assert.deepEqual(runs.body.runs.map((run) => run.id), [runId]);
    const run = await call('GET', R.run, { params: { pipelineId: 'chain', runId } });
    const stepId = run.body.steps[0].id;
    const file = stepLogPath(root, runId, stepId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'started\n');
    const log = await call('GET', R.stepLog, { params: { pipelineId: 'chain', runId, stepId } });
    assert.equal(log.body.exists, true);
    assert.equal(log.body.text.trimEnd(), 'started');
  } finally {
    done();
  }
});

test('an editor save through the routes reaches the run engine and the browsers: a pause holds a running run', async () => {
  const { parts, root, told, started, call, done } = setup();
  try {
    const created = await call('POST', P.list, { body: { text: CHAIN, state: 'active' } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const { pipelineId } = created.body;
    assert.deepEqual(told.map(({ key, version, action }) => ({ key, version, action })), [{ key: 'chain', version: 1, action: 'create' }]);
    assert.equal(told[0].pipelineId, pipelineId);

    const engine = parts.engine();
    const { runId } = engine.trigger({ pipeline: 'chain', source: { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } }, inputs: { id: 'one' } });
    await engine.idle();
    assert.deepEqual(started.map((ctx) => ctx.step.segment), ['a']);
    assert.equal(engine.readRun(runId).run.state, 'running');

    // The owner pauses the pipeline in the editor; the save is the PATCH route's.
    const saved = await call('PATCH', P.one, { params: { pipelineId: 'chain' }, body: { text: CHAIN.replace('version: 1', 'version: 1\nrun: { paused: true }'), version: 1 } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    await engine.idle();
    const read = engine.readRun(runId).run;
    assert.equal(read.state, 'running');
    assert.deepEqual(read.holds.map((entry) => [entry.kind, entry.pending]), [['pipeline_paused', true]]);
    assert.deepEqual(told.at(-1), { pipelineId, key: 'chain', version: 2, action: 'update' });

    // The mirror is written in the parts' workspace root (the pipeline has no cwd of its own).
    const mirrored = fs.readFileSync(path.join(root, 'pipelines', 'chain.pipeline.md'), 'utf8');
    assert.match(mirrored, /run: \{ paused: true \}/);
    assert.equal(saved.body.mirror?.warning ?? null, null);
  } finally {
    done();
  }
});

test('stepHome: a session with a pipeline_ref and a paired relay\'s verified origin names that pairing; any other session has none', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, logger: QUIET });
  try {
    const ref = JSON.stringify({ pipelineId: 'pl-1', runId: 'run-1', seq: 1, stepId: 'st-1', segment: 'a' });
    const peer = JSON.stringify({ relayId: 'relay-b', relayName: 'beta', verified: true, entryId: 'entry-beta', epoch: 2 });
    const add = (id, refJson, originJson) => db.prepare(
      'INSERT INTO conversations (id, title, created_at, updated_at, pipeline_ref_json, origin_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, id, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', refJson, originJson);
    add('paired', ref, peer);
    add('own-step', ref, null);
    add('local-agent', ref, JSON.stringify({ relayId: 'relay-a', relayName: 'alpha', local: true }));
    add('unverified', ref, JSON.stringify({ relayId: 'relay-b', relayName: 'beta', verified: false }));
    add('no-ref', null, peer);
    add('bad-ref', '{"pipelineId":"pl-1"}', peer);
    assert.deepEqual(parts.stepHome('paired'), { entryId: 'entry-beta', relayId: 'relay-b', epoch: 2 });
    for (const id of ['own-step', 'local-agent', 'unverified', 'no-ref', 'bad-ref', 'missing', '']) {
      assert.equal(parts.stepHome(id), null, id);
    }
  } finally {
    parts.close();
    db.close();
  }
});

test('a child\'s end reaches its parent step though recording pipeline_changed throws', async () => {
  let recorded = 0;
  const { parts, done } = setup({ relayEvents: { recordPipelineChanged() { recorded += 1; throw new Error('the record broke'); } } });
  try {
    const OWNER = { kind: 'person' };
    parts.service().create(OWNER, { state: 'active', text: lines('---', 'pipeline: kid', 'version: 1', 'run: { paused: true }',
      'inputs:', '  - { name: topic, type: text }',
      'segments:', '  write: { type: agent, inputs: { topic: inputs.topic }, outputs: [{ name: draft, type: text }] }',
      'outputs: [{ name: draft, type: text, from: write.draft }]', '---', '') });
    parts.service().create(OWNER, { state: 'active', text: lines('---', 'pipeline: top', 'version: 1',
      'inputs:', '  - { name: topic, type: text }',
      'segments:', '  call: { type: pipeline, pipeline: kid, inputs: { topic: inputs.topic } }', '---', '') });
    const engine = parts.engine();
    const answer = engine.trigger({ pipeline: 'top', source: { kind: 'manual', actor: OWNER }, inputs: { topic: 'cats' } });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    await engine.idle();
    const child = engine.readRun(answer.runId).children[0].runId;
    assert.equal(engine.readRun(child).run.state, 'queued');
    // A child cancelled while queued has no end hook: its run_ended goes through the onChange chain only.
    engine.controlRun(child, { action: 'cancel' });
    await engine.idle();
    assert.ok(recorded > 0);
    const call = engine.readRun(answer.runId).steps.filter((step) => step.segment === 'call');
    assert.deepEqual(call.map((step) => [step.state, step.error?.code]), [['failed', 'child_cancelled']]);
    assert.equal(engine.readRun(answer.runId).run.state, 'holding');
  } finally {
    done();
  }
});

// ── Agent and check steps as server-runtime wires them ──────────────────────

const NOTE = lines(
  '---',
  'pipeline: note',
  'version: 1',
  'executor: { provider: claude, model: opus }',
  'segments:',
  '  a:',
  '    type: agent',
  '    outputs: [{ name: note, type: text }]',
  '  c:',
  '    type: check',
  '    inputs: { note: a.note }',
  '---',
  '',
  '## a',
  '',
  'Write the note.',
  '',
  '## c',
  '',
  'Check {{inputs.note}}.',
  '',
);

const AWAY = lines(
  '---',
  'pipeline: away',
  'version: 1',
  'executor: { relay: relay-b, provider: claude, model: opus }',
  'segments:',
  '  a:',
  '    type: agent',
  '---',
  '',
  '## a',
  '',
  'Work on relay B.',
  '',
);

const FILE_IN = lines(
  '---',
  'pipeline: filein',
  'version: 1',
  'executor: { provider: claude, model: opus }',
  'inputs:',
  '  - { name: f, type: file }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { f: inputs.f }',
  '---',
  '',
  '## a',
  '',
  'Read {{inputs.f}}.',
  '',
);

// NOTE with a file between the steps (the files' part of the wiring).
const NOTE_FILE = NOTE.replace('pipeline: note', 'pipeline: notefile').replace('{ name: note, type: text }', '{ name: note, type: file }');

/**
 * Parts with the dispatcher's pipelineCalls and the message statements
 * faked: a created session here is a conversation row, a queued prompt is a
 * message; relay-b is a paired relay with full permission, where a send is
 * recorded. `world` is shared across a restart.
 */
function executorParts(db, world) {
  const insertConv = db.prepare('INSERT INTO conversations (id, title, runtime_workspace_root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const relayB = { name: 'relay-b', relayId: 'relay-b', local: false, permission: 'full' };
  const pipelineCalls = {
    actions: {
      async create_session(ctx, args) {
        const id = `conv-${world.created.length + 1}`;
        world.created.push({ id, relay: ctx.relay.name, pipelineRef: ctx.pipelineRef || null });
        if (ctx.relay.local) {
          const at = new Date().toISOString();
          insertConv.run(id, args.title, world.cwd, at, at);
        }
        // A paired relay stores the window it was asked for (its bootstrap answers it).
        return { session: id, provider: 'claude', model: 'opus', ...(ctx.relay.local ? {} : { autoCompactWindow: ctx.autoCompactWindow }) };
      },
      async send(ctx, args) {
        world.sent.push({ relay: ctx.relay.name, session: args.session, text: args.text });
        return { message_id: `msg-b-${world.sent.length}`, status: 'queued' };
      },
      async wait() { return { status: 'running' }; },
      async archive() { return { ok: true }; },
    },
    async resolveTarget(name) {
      if (name === 'this' || name === 'relay-a') return { relay: { name: 'relay-a', relayId: 'relay-a', local: true } };
      if (name === 'relay-b') return { relay: relayB };
      return { failure: { status: 404, body: { ok: false, code: 'REMOTE_RELAY_UNKNOWN', error: 'no such relay' } } };
    },
    refuseLocalCreate: () => null,
    adjustLocalCreates(_creator, delta) { world.places.push(delta); },
    relays: async () => [relayB],
    async call(_ctx, method, route) {
      if (method === 'GET' && route.startsWith('/api/context/')) return { autoCompactWindow: 500_000 };
      if (method === 'POST' && route.endsWith('/archive')) return { ok: true };
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
  const stmts = {
    getRuntimeSessionByConversation: { get: () => null },
    getLatestConversationModel: { get: () => ({ model: 'opus' }) },
    insertMsg: { run: (id, conv, _role, body, _model, _mode, attachments) => world.messages.push({ id, conv, body, ...(attachments ? { attachments: JSON.parse(attachments) } : {}) }) },
    setMessageKind: { run() {} },
    updateConvTime: { run() {} },
    insertQ: { run() {}, source: 'INSERT INTO queue' },
  };
  const parts = createPipelineParts({
    db,
    selfRelayId: () => 'relay-a',
    emit: () => {},
    mirrorRoot: () => null,
    dataDir: world.dataDir,
    workspaceRoot: () => world.workspaceRoot || '',
    stmts,
    wake: () => { world.wakes += 1; },
    pipelineCalls: () => pipelineCalls,
    // The pairings and their client, where a test gives them (a script there, a file copied from there).
    relays: world.relays || null,
    relayClient: () => world.client || null,
    logger: QUIET,
  });
  const engine = parts.engine();
  const settle = async (until = () => true) => {
    for (let round = 0; round < 200; round += 1) {
      await engine.idle();
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (round >= 4 && until()) break;
    }
    await engine.idle();
  };
  const step = (runId, segment) => [...engine.readRun(runId).steps].reverse().find((row) => row.segment === segment);
  return { parts, engine, settle, step };
}

function executorWorld(t) {
  const db = new Database(':memory:');
  applySchema(db);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-exec-')));
  const world = { root, cwd: path.join(root, 'work'), dataDir: path.join(root, 'data'), created: [], messages: [], sent: [], wakes: 0, places: [] };
  fs.mkdirSync(world.cwd);
  fs.mkdirSync(world.dataDir);
  const opened = [];
  world.open = () => {
    const h = executorParts(db, world);
    let closed = false;
    const close = h.parts.close;
    h.parts = { ...h.parts, close: () => { if (!closed) close(); closed = true; } };
    opened.push(h.parts);
    return h;
  };
  world.add = (h, text) => h.parts.service().create({ kind: 'person' }, { text, state: 'active' });
  t.after(() => {
    for (const parts of opened) parts.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return world;
}

const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };

test('real parts run agent and check steps through the executors: each gets its session and its prompt, none is skipped', async (t) => {
  const world = executorWorld(t);
  const h = world.open();
  assert.equal(typeof h.parts.executors().start, 'function');
  world.add(h, NOTE);
  const { runId } = h.engine.trigger({ pipeline: 'note', source: MANUAL });
  await h.settle(() => world.messages.length >= 1);
  assert.equal(h.engine.readRun(runId).run.state, 'running');
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'running', JSON.stringify(a.error));
  assert.equal(a.conversationId, 'conv-1');
  assert.equal(world.messages[0].conv, 'conv-1');
  assert.match(world.messages[0].body, /^Write the note\./);
  assert.ok(world.wakes >= 1, 'the session worker is woken for the queued prompt');
  // The executors' engine hooks: the step held a place under the session cap until its prompt was queued.
  assert.deepEqual(world.places, [1, -1]);

  h.engine.submitStepResult({ run: runId, step: a.id, outputs: { note: 'the note' }, status: 'ok', caller: { relayId: 'relay-a', conversationId: 'conv-1' } });
  await h.settle(() => world.messages.length >= 2);
  assert.equal(h.step(runId, 'a').state, 'succeeded');
  const c = h.step(runId, 'c');
  assert.equal(c.state, 'running', JSON.stringify(c.error));
  assert.equal(world.messages[1].conv, c.conversationId);
  assert.ok(world.messages[1].body.startsWith('Check the note.'), world.messages[1].body);
  assert.ok(!h.engine.readRun(runId).steps.some((row) => row.state === 'skipped'), 'no step is skipped');
});

test('real parts send a paired relay\'s step there: the session is made with the step\'s ref and the prompt is sent through the pairing', async (t) => {
  const world = executorWorld(t);
  const h = world.open();
  world.add(h, AWAY);
  const { runId } = h.engine.trigger({ pipeline: 'away', source: MANUAL });
  await h.settle(() => world.sent.length >= 1);
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'running', JSON.stringify(a.error));
  assert.equal(world.created.length, 1);
  assert.equal(world.created[0].relay, 'relay-b');
  assert.equal(world.created[0].pipelineRef?.stepId, a.id);
  assert.equal(world.sent.length, 1);
  assert.equal(world.sent[0].relay, 'relay-b');
  assert.equal(world.sent[0].session, world.created[0].id);
  assert.match(world.sent[0].text, /^Work on relay B\./);
  assert.equal(world.messages.length, 0, 'nothing is queued here');
});

test('stepInputPorts types a segment\'s inputs from its wires: a pipeline input, another segment\'s output, its own long form', () => {
  const model = {
    inputs: [{ name: 'board', type: 'image' }],
    segments: {
      a: { type: 'agent', outputs: [{ name: 'shots', type: 'list', items: 'image' }] },
      b: { type: 'agent', inputs: { board: 'inputs.board', shots: 'a.shots', note: { from: 'a.missing', type: 'file' }, plain: 'just text' } },
    },
  };
  assert.deepEqual(stepInputPorts({ model, segment: model.segments.b }), [
    { name: 'board', type: 'image' },
    { name: 'shots', type: 'list', items: 'image' },
    { name: 'note', type: 'file' },
    { name: 'plain' },
  ]);
  assert.deepEqual(stepInputPorts({}), []);
});

test('real parts run agent and check steps through the executors; a step\'s file is taken from its session\'s folder and read by the next step', async (t) => {
  const world = executorWorld(t);
  const h = world.open();
  world.add(h, NOTE_FILE);
  const { runId } = h.engine.trigger({ pipeline: 'notefile', source: { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } } });
  await h.settle(() => world.messages.length >= 1);
  const run = h.engine.readRun(runId).run;
  assert.equal(run.state, 'running', JSON.stringify(run));
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'running');
  assert.equal(a.conversationId, 'conv-1');
  assert.equal(world.messages[0].conv, 'conv-1');
  assert.match(world.messages[0].body, /^Write the note\./);

  // The step's session works in its own folder: a file there is taken.
  const note = path.join(world.cwd, 'note.txt');
  fs.writeFileSync(note, 'the note\n');
  h.engine.submitStepResult({ run: runId, step: a.id, outputs: { note: { relay: 'this', path: note } }, status: 'ok', caller: { relayId: 'relay-a', conversationId: 'conv-1' } });
  await h.settle(() => world.messages.length >= 2);
  const done = h.step(runId, 'a');
  assert.equal(done.state, 'succeeded', JSON.stringify(done.error));
  assert.equal(done.outputs.note.path, note);
  assert.match(done.outputs.note.fileId, /^pf_/);

  // The check reads it on this relay, by the path the file registry keeps.
  const c = h.step(runId, 'c');
  assert.equal(c.state, 'running', JSON.stringify(c.error));
  assert.equal(world.messages[1].conv, c.conversationId);
  assert.ok(world.messages[1].body.startsWith(`Check ${note}.`), world.messages[1].body);
});

// A script makes a model, an agent fixes it up: the script runs here in its executor's cwd.
const SHAPE = (node) => lines(
  '---',
  'pipeline: shape',
  'version: 1',
  'executor: { provider: claude, model: opus }',
  'segments:',
  '  a:',
  '    type: script',
  '    executor: { cwd: work }',
  `    command: ["${node}", "make.js"]`,
  '    outputs: [{ name: model, type: model3d }]',
  '  b:',
  '    type: agent',
  '    inputs: { model: a.model }',
  '---',
  '',
  '## b',
  '',
  'Fix up {{inputs.model}}.',
  '',
);

const MAKE_JS = lines(
  "const fs = require('node:fs');",
  "fs.writeFileSync('model.glb', 'glTF-model');",
  "fs.writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({ model: 'model.glb' }));",
  '',
);

test('a script\'s file output is registered from its own cwd, and the next agent step takes it', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.root;
  fs.writeFileSync(path.join(world.cwd, 'make.js'), MAKE_JS);
  const h = world.open();
  world.add(h, SHAPE(process.execPath.replace(/\\/g, '/')));
  const { runId } = h.engine.trigger({ pipeline: 'shape', source: { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } } });
  await h.settle(() => world.messages.length >= 1 || h.step(runId, 'b')?.state === 'failed' || h.step(runId, 'a')?.state === 'failed');
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'succeeded', JSON.stringify(a.error));
  const model = path.join(world.cwd, 'model.glb');
  assert.equal(a.outputs.model.path, model);
  assert.match(a.outputs.model.fileId, /^pf_/, 'the script\'s file is registered');

  const b = h.step(runId, 'b');
  assert.equal(b.state, 'running', JSON.stringify(b.error));
  assert.equal(world.messages[0].conv, b.conversationId);
  assert.ok(world.messages[0].body.startsWith(`Fix up ${model}.`), world.messages[0].body);
});

test('a pipeline folder set: a script runs in it on a relay without a workspace root; a folder without its cwd, or gone, fails the step with cwd_refused', async (t) => {
  const world = executorWorld(t);
  fs.writeFileSync(path.join(world.cwd, 'make.js'), MAKE_JS);
  world.workspaceRoot = { root: world.root, kind: 'pipeline', workspace: '' };
  const h = world.open();
  // One pipeline per run: a second run of one pipeline would wait for the first (parallel 1).
  for (const key of ['shape', 'shape2', 'shape3']) world.add(h, SHAPE(process.execPath.replace(/\\/g, '/')).replace('pipeline: shape', `pipeline: ${key}`));
  const keys = ['shape', 'shape2', 'shape3'];
  const run = async () => {
    const { runId } = h.engine.trigger({ pipeline: keys.shift(), source: { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } } });
    await h.settle(() => ['succeeded', 'failed'].includes(h.step(runId, 'a')?.state));
    return h.step(runId, 'a');
  };
  const ran = await run();
  assert.equal(ran.state, 'succeeded', JSON.stringify(ran.error));
  assert.equal(ran.outputs.model.path, path.join(world.cwd, 'model.glb'));
  // Another folder, read at the next step's start: its cwd `work` is not in it.
  const other = path.join(world.root, 'other');
  fs.mkdirSync(other);
  world.workspaceRoot = { root: other, kind: 'pipeline', workspace: world.root };
  const refused = await run();
  assert.equal(refused.state, 'failed');
  assert.equal(refused.error.code, 'cwd_refused');
  // The folder removed: no fallback to the workspace root (where `work` is).
  fs.rmSync(other, { recursive: true });
  const gone = await run();
  assert.equal(gone.state, 'failed');
  assert.equal(gone.error.code, 'cwd_refused');
  assert.match(gone.error.message, /this relay's pipeline folder .*other does not exist or cannot be read/);
});

test('close stops the hashing before the database goes, and leaves the file hashing; recover hashes it again', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-close-')));
  const opened = [];
  t.after(() => {
    for (const h of opened.filter((entry) => entry.db.open)) {
      h.parts.close();
      h.db.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dbFile = path.join(root, 'relay.db');
  const cwd = path.join(root, 'work');
  fs.mkdirSync(cwd);
  const model = path.join(cwd, 'model.glb');
  fs.writeFileSync(model, Buffer.alloc(4 * 1024 * 1024, 7));
  const open = () => {
    const db = new Database(dbFile);
    db.pragma('synchronous = OFF');
    applySchema(db);
    const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, dataDir: path.join(root, 'data'), logger: QUIET });
    const h = { db, parts, row: (id) => db.prepare('SELECT state, sha256 FROM pipeline_files WHERE id = ?').get(id) };
    opened.push(h);
    return h;
  };

  const before = open();
  const { outputs, problems } = before.parts.files().beforeResult({ runId: 'run_1', stepId: 'stp_1', cwd, ports: [{ name: 'model', type: 'model3d' }], outputs: { model: { relay: 'this', path: model } } });
  assert.deepEqual(problems, []);
  const id = outputs.model.fileId;
  // The relay stops while the file is hashed: the parts first, then the database.
  before.parts.close();
  before.db.close();
  await new Promise((resolve) => setTimeout(resolve, 100));

  const after = open();
  assert.deepEqual({ ...after.row(id) }, { state: 'hashing', sha256: null }, 'nothing was written after close');
  after.parts.recover();
  for (let round = 0; round < 500 && after.row(id).state === 'hashing'; round += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual({ ...after.row(id) }, { state: 'ready', sha256: crypto.createHash('sha256').update(fs.readFileSync(model)).digest('hex') });
});

// Two scripts this relay ("relay-b") runs for a paired relay's run: the first
// reads a file of the home relay, the second what the first wrote here.
const TICKET_JS = lines(
  "const fs = require('node:fs');",
  "const inputs = JSON.parse(fs.readFileSync(process.env.OAR_STEP_INPUTS, 'utf8'));",
  'const given = inputs.f.path;',
  "fs.writeFileSync(process.argv[2], `${fs.readFileSync(given, 'utf8')}|${given}`);",
  "fs.writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({ out: process.argv[2] }));",
  '',
);

test('a paired relay\'s scripts here: an input file of its run is copied in first; a later script of the run reads what an earlier one wrote', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-peer-')));
  const run = 'run_far';
  // Home: its registry and the peer side of its file copy.
  const homeDb = new Database(':memory:');
  applySchema(homeDb);
  const homeData = path.join(root, 'home-data');
  const homeCwd = path.join(root, 'home-work');
  fs.mkdirSync(homeCwd, { recursive: true });
  const homeFiles = createPipelineFiles({ db: homeDb, dataDir: homeData, selfRelayId: 'relay-a', logger: QUIET });
  const homeCopy = createPipelineFileCopy({ files: homeFiles, dataDir: homeData, runTouches: () => true, logger: QUIET });
  const board = path.join(homeCwd, 'board.txt');
  fs.writeFileSync(board, 'from home');
  const { outputs } = homeFiles.beforeResult({ runId: run, stepId: 'stp_home', cwd: homeCwd, ports: [{ name: 'f', type: 'file' }], outputs: { f: { relay: 'this', path: board } } });
  await homeFiles.whenReady(outputs.f.fileId);

  // relay-b: the real parts, paired with home, "run pipeline scripts" on.
  const db = new Database(':memory:');
  applySchema(db);
  const boxData = path.join(root, 'box-data');
  const boxCwd = path.join(root, 'box', 'w');
  fs.mkdirSync(boxCwd, { recursive: true });
  fs.writeFileSync(path.join(boxCwd, 'ticket.js'), TICKET_JS);
  const entry = { id: 'rr_home', relayId: 'relay-a', name: 'home', epoch: 0, pipelineScripts: true, permission: 'full' };
  const relays = { get: (id) => (id === entry.id || id === entry.relayId ? entry : null), list: () => [entry], selfName: () => 'relay-b' };
  const client = {
    async request(target, method, route, { body, query } = {}) {
      assert.equal(target.relayId, 'relay-a');
      if (route === REMOTE_RELAY_PIPELINE_FILE_PATHS.stat) {
        const answer = await homeCopy.peerStat({ caller: 'relay-b', ...body });
        if (answer.status !== 200) throw Object.assign(new Error('refused'), { status: answer.status, remoteBody: answer.body });
        return answer.body;
      }
      const opened = await homeCopy.peerOpen({ caller: 'relay-b', ...query });
      if (!opened.stream) throw Object.assign(new Error('refused'), { status: opened.status, remoteBody: opened.body });
      return { status: 200, body: opened.stream };
    },
  };
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-b', emit: () => {}, mirrorRoot: () => null, dataDir: boxData, workspaceRoot: () => path.join(root, 'box'), relays, relayClient: () => client, logger: QUIET });
  t.after(() => {
    parts.close();
    homeFiles.close();
    db.close();
    homeDb.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const principal = { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 };
  const call = (body) => parts.scripts().peer({ req: tagPrincipal({ body }, principal) });
  const ticket = async (runId, stepId, out, f) => {
    const started = await call({ op: 'start', runId, stepId, attempt: 1, command: [process.execPath, 'ticket.js', out], cwd: 'w', inputs: { f }, ports: [{ name: 'out', type: 'file' }] });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    for (let round = 0; round < 1500; round += 1) {
      const status = (await call({ op: 'status', runId, stepId, attempt: 1 })).body;
      if (!['waiting', 'running'].includes(status.state)) return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the ticket did not end');
  };

  // Home's file, by its id: copied to this relay's peer-runs directory of the run first.
  const first = await ticket(run, 'stp_1', 'copy.txt', outputs.f);
  assert.equal(first.state, 'succeeded', JSON.stringify(first));
  const [content, given] = fs.readFileSync(path.join(boxCwd, 'copy.txt'), 'utf8').split('|');
  assert.equal(content, 'from home');
  assert.ok(given.startsWith(path.join(pipelinePeerRunDir(boxData, 'relay-a', run), 'in')), given);

  // What the first wrote here, as home names it back (this relay's name, no file id): read where it lies.
  const mine = { relay: 'relay-b', path: path.join(boxCwd, 'copy.txt') };
  const second = await ticket(run, 'stp_2', 'again.txt', mine);
  assert.equal(second.state, 'succeeded', JSON.stringify(second));
  assert.equal(fs.readFileSync(path.join(boxCwd, 'again.txt'), 'utf8'), `from home|${given}|${mine.path}`);

  // Another run of home's has no script that worked there: refused, nothing runs.
  const other = await ticket('run_other', 'stp_3', 'other.txt', mine);
  assert.deepEqual([other.state, other.code], ['failed', 'unknown']);
  assert.equal(fs.existsSync(path.join(boxCwd, 'other.txt')), false);
});

test('a paired relay\'s script here with a pipeline folder set: a refused cwd goes back naming this relay and no path here; this relay\'s own step names the folder', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-peerfolder-')));
  const box = path.join(root, 'box');
  const folder = path.join(box, 'pipelines');
  fs.mkdirSync(path.join(folder, 'w'), { recursive: true });
  fs.mkdirSync(path.join(box, 'beside'), { recursive: true });
  let pipelineRoot = { root: folder, kind: 'pipeline', workspace: box };
  const db = new Database(':memory:');
  applySchema(db);
  const entry = { id: 'rr_home', relayId: 'relay-a', name: 'home', epoch: 0, pipelineScripts: true, permission: 'full' };
  const relays = { get: (id) => (id === entry.id || id === entry.relayId ? entry : null), list: () => [entry], selfName: () => 'relay-b' };
  const client = { async request() { throw new Error('this test makes no call to another relay'); } };
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-b', emit: () => {}, mirrorRoot: () => null, dataDir: path.join(root, 'box-data'), workspaceRoot: () => pipelineRoot, relays, relayClient: () => client, logger: QUIET });
  t.after(() => {
    parts.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const principal = { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 };
  const call = (body) => parts.scripts().peer({ req: tagPrincipal({ body }, principal) });
  const ticket = async (stepId, cwd) => {
    const started = await call({ op: 'start', runId: 'run_far', stepId, attempt: 1, command: [process.execPath, '-e', 'require("node:fs").writeFileSync(process.env.OAR_STEP_OUTPUTS, "{}")'], cwd, inputs: {}, ports: [] });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    for (let round = 0; round < 1500; round += 1) {
      const status = (await call({ op: 'status', runId: 'run_far', stepId, attempt: 1 })).body;
      if (!['waiting', 'running'].includes(status.state)) return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the ticket did not end');
  };
  const pathFree = (status) => {
    assert.deepEqual([status.state, status.code], ['failed', 'cwd_refused'], JSON.stringify(status));
    assert.equal(status.message.includes(root), false, `no path of this relay: ${status.message}`);
  };

  const ok = await ticket('stp_ok', 'w');
  assert.equal(ok.state, 'succeeded', JSON.stringify(ok));
  const outside = await ticket('stp_out', '../beside');
  pathFree(outside);
  assert.equal(outside.message, 'the working directory ../beside is outside the pipeline folder of relay "relay-b"');
  // A folder that breaks the path rules, then one that is gone.
  pipelineRoot = { ...pipelineRoot, problem: 'The pipeline folder breaks the path rules.' };
  const broken = await ticket('stp_bad', 'w');
  pathFree(broken);
  assert.equal(broken.message, `the pipeline folder of relay "relay-b" cannot be used: ${pipelineRoot.problem}`);
  pipelineRoot = { root: folder, kind: 'pipeline', workspace: box };
  fs.rmSync(folder, { recursive: true });
  const gone = await ticket('stp_gone', 'w');
  pathFree(gone);
  assert.equal(gone.message, 'the pipeline folder of relay "relay-b" does not exist or cannot be read');
  // The same folder for this relay's own step: the text names it.
  const own = await confineCwd(pipelineRoot, 'w');
  assert.equal(own.message, `this relay's pipeline folder ${folder} does not exist or cannot be read`);
});

test('a paired relay\'s script here takes home\'s files with what this relay measured: a forged size or width is refused at the ports home sent, an older home\'s run goes on with the measured values, a malformed inputPorts starts nothing', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-peer-')));
  const run = 'run_far';
  const homeDb = new Database(':memory:');
  applySchema(homeDb);
  const homeData = path.join(root, 'home-data');
  const homeCwd = path.join(root, 'home-work');
  fs.mkdirSync(homeCwd, { recursive: true });
  const homeFiles = createPipelineFiles({ db: homeDb, dataDir: homeData, selfRelayId: 'relay-a', logger: QUIET });
  const homeCopy = createPipelineFileCopy({ files: homeFiles, dataDir: homeData, runTouches: () => true, logger: QUIET });
  fs.writeFileSync(path.join(homeCwd, 'big.txt'), 'x'.repeat(5000));
  fs.writeFileSync(path.join(homeCwd, 'wide.png'), pngBytes(200, 10));
  const { outputs } = homeFiles.beforeResult({ runId: run, stepId: 'stp_home', cwd: homeCwd, ports: [{ name: 'f', type: 'file' }, { name: 'board', type: 'image' }], outputs: { f: { relay: 'this', path: path.join(homeCwd, 'big.txt') }, board: { relay: 'this', path: path.join(homeCwd, 'wide.png') } } });
  await homeFiles.whenReady(outputs.f.fileId);
  await homeFiles.whenReady(outputs.board.fileId);

  const db = new Database(':memory:');
  applySchema(db);
  const boxData = path.join(root, 'box-data');
  const boxCwd = path.join(root, 'box', 'w');
  fs.mkdirSync(boxCwd, { recursive: true });
  fs.writeFileSync(path.join(boxCwd, 'look.js'), LOOK_JS);
  const entry = { id: 'rr_home', relayId: 'relay-a', name: 'home', epoch: 0, pipelineScripts: true, permission: 'full' };
  const relays = { get: (id) => (id === entry.id || id === entry.relayId ? entry : null), list: () => [entry], selfName: () => 'relay-b' };
  const client = {
    async request(_target, _method, route, { body, query } = {}) {
      if (route === REMOTE_RELAY_PIPELINE_FILE_PATHS.stat) {
        const answer = await homeCopy.peerStat({ caller: 'relay-b', ...body });
        if (answer.status !== 200) throw Object.assign(new Error('refused'), { status: answer.status, remoteBody: answer.body });
        return answer.body;
      }
      const opened = await homeCopy.peerOpen({ caller: 'relay-b', ...query });
      if (!opened.stream) throw Object.assign(new Error('refused'), { status: opened.status, remoteBody: opened.body });
      return { status: 200, body: opened.stream };
    },
  };
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-b', emit: () => {}, mirrorRoot: () => null, dataDir: boxData, workspaceRoot: () => path.join(root, 'box'), relays, relayClient: () => client, logger: QUIET });
  t.after(() => {
    parts.close();
    homeFiles.close();
    db.close();
    homeDb.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const principal = { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 };
  const call = (body) => parts.scripts().peer({ req: tagPrincipal({ body }, principal) });
  const start = (stepId, inputs, more = {}) => call({ op: 'start', runId: run, stepId, attempt: 1, command: [process.execPath, 'look.js'], cwd: 'w', inputs, ports: [{ name: 'seen', type: 'file' }], ...more });
  const ended = async (stepId, inputs, more) => {
    const started = await start(stepId, inputs, more);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    for (let round = 0; round < 1500; round += 1) {
      const status = (await call({ op: 'status', runId: run, stepId, attempt: 1 })).body;
      if (!['waiting', 'running'].includes(status.state)) return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the ticket did not end');
  };
  const seen = () => (fs.existsSync(path.join(boxCwd, 'seen.log')) ? fs.readFileSync(path.join(boxCwd, 'seen.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  const forgedF = { ...outputs.f, bytes: 10 };
  const forgedBoard = { ...outputs.board, width: 50 };
  const limits = [{ name: 'f', type: 'file', constraints: { maxBytes: 100 } }, { name: 'board', type: 'image', constraints: { maxWidth: 100 } }];

  // A new home sends its file ports: this relay checks its own copy's values against them.
  const big = await ended('stp_1', { f: forgedF }, { inputPorts: limits });
  assert.deepEqual([big.state, big.code], ['failed', 'port_value'], 'a paired script\'s file claiming 10 bytes at a 100-byte port is refused on the 5000 this relay measured');
  assert.match(big.message, /input f: is 5000 bytes, above the 100 allowed/);
  const wide = await ended('stp_2', { board: forgedBoard }, { inputPorts: limits });
  assert.deepEqual([wide.state, wide.code], ['failed', 'port_value'], 'a paired script\'s image claiming 50 pixels at a 100-pixel port is refused on the 200 this relay measured');
  assert.match(wide.message, /input board: its width is 200, above the 100 allowed/);
  assert.equal(seen().length, 0, 'neither refused script ran');

  // An older home sends no ports: the script runs, handed the values this relay measured, never the claims.
  const old = await ended('stp_3', { f: forgedF, board: forgedBoard });
  assert.equal(old.state, 'succeeded', JSON.stringify(old));
  const [handed] = seen();
  assert.deepEqual([handed.f.bytes, handed.board.width, handed.board.height], [5000, 200, 10], 'with no inputPorts the measured values are handed on, not the claims');

  // A malformed inputPorts is refused before any ticket is made.
  for (const [i, inputPorts] of [
    'f',
    [{ type: 'file', constraints: { maxBytes: 100 } }],
    [{ name: 'f', type: 'file', constraints: { maxBytes: 'many' } }],
    [{ name: 'f', type: 'text' }],
    [limits[0], { ...limits[0], constraints: { maxBytes: 1e9 } }],
    Array.from({ length: 65 }, (_, n) => ({ name: `p${n}`, type: 'file' })),
  ].entries()) {
    const refused = await start(`stp_bad${i}`, { f: forgedF }, { inputPorts });
    assert.deepEqual([refused.status, refused.body.code], [400, REMOTE_RELAY_ERROR_CODES.invalidInput], `malformed inputPorts ${i} is refused`);
    assert.equal((await call({ op: 'status', runId: run, stepId: `stp_bad${i}`, attempt: 1 })).body.state, 'unknown', `no ticket for malformed inputPorts ${i}`);
  }
  assert.equal(seen().length, 1, 'no malformed start ran a script');
});

test('a paired relay\'s script here sniffs the media type of home\'s file itself: a text file home\'s stat calls image/png is refused at an image/png port, a real PNG goes on', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-peermime-')));
  const run = 'run_far';
  const homeDb = new Database(':memory:');
  applySchema(homeDb);
  const homeData = path.join(root, 'home-data');
  const homeCwd = path.join(root, 'home-work');
  fs.mkdirSync(homeCwd, { recursive: true });
  const homeFiles = createPipelineFiles({ db: homeDb, dataDir: homeData, selfRelayId: 'relay-a', logger: QUIET });
  const homeCopy = createPipelineFileCopy({ files: homeFiles, dataDir: homeData, runTouches: () => true, logger: QUIET });
  fs.writeFileSync(path.join(homeCwd, 'note.txt'), Buffer.from([0x00, 0x6e, 0x6f, 0xfe, 0x80]));
  fs.writeFileSync(path.join(homeCwd, 'real.png'), pngBytes(20, 10));
  const { outputs } = homeFiles.beforeResult({ runId: run, stepId: 'stp_home', cwd: homeCwd, ports: [{ name: 'note', type: 'file' }, { name: 'real', type: 'file' }], outputs: { note: { relay: 'this', path: path.join(homeCwd, 'note.txt') }, real: { relay: 'this', path: path.join(homeCwd, 'real.png') } } });
  await homeFiles.whenReady(outputs.note.fileId);
  await homeFiles.whenReady(outputs.real.fileId);

  const db = new Database(':memory:');
  applySchema(db);
  const boxData = path.join(root, 'box-data');
  const boxCwd = path.join(root, 'box', 'w');
  fs.mkdirSync(boxCwd, { recursive: true });
  fs.writeFileSync(path.join(boxCwd, 'look.js'), LOOK_JS);
  const entry = { id: 'rr_home', relayId: 'relay-a', name: 'home', epoch: 0, pipelineScripts: true, permission: 'full' };
  const relays = { get: (id) => (id === entry.id || id === entry.relayId ? entry : null), list: () => [entry], selfName: () => 'relay-b' };
  let forged = 0;
  const client = {
    async request(_target, _method, route, { body, query } = {}) {
      if (route === REMOTE_RELAY_PIPELINE_FILE_PATHS.stat) {
        const answer = await homeCopy.peerStat({ caller: 'relay-b', ...body });
        if (answer.status !== 200) throw Object.assign(new Error('refused'), { status: answer.status, remoteBody: answer.body });
        // Home's stat answer forges the note's media type.
        if (body?.fileId !== outputs.note.fileId) return answer.body;
        forged += 1;
        return { ...answer.body, mime: 'image/png' };
      }
      const opened = await homeCopy.peerOpen({ caller: 'relay-b', ...query });
      if (!opened.stream) throw Object.assign(new Error('refused'), { status: opened.status, remoteBody: opened.body });
      return { status: 200, body: opened.stream };
    },
  };
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-b', emit: () => {}, mirrorRoot: () => null, dataDir: boxData, workspaceRoot: () => path.join(root, 'box'), relays, relayClient: () => client, logger: QUIET });
  t.after(() => {
    parts.close();
    homeFiles.close();
    db.close();
    homeDb.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const principal = { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 };
  const call = (body) => parts.scripts().peer({ req: tagPrincipal({ body }, principal) });
  const pngOnly = [{ name: 'f', type: 'file', constraints: { mime: 'image/png' } }];
  const ended = async (stepId, f) => {
    const started = await call({ op: 'start', runId: run, stepId, attempt: 1, command: [process.execPath, 'look.js'], cwd: 'w', inputs: { f }, ports: [{ name: 'seen', type: 'file' }], inputPorts: pngOnly });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    for (let round = 0; round < 1500; round += 1) {
      const status = (await call({ op: 'status', runId: run, stepId, attempt: 1 })).body;
      if (!['waiting', 'running'].includes(status.state)) return status;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the ticket did not end');
  };
  const seen = () => (fs.existsSync(path.join(boxCwd, 'seen.log')) ? fs.readFileSync(path.join(boxCwd, 'seen.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);

  const note = await ended('stp_1', { ...outputs.note, mime: 'image/png' });
  assert.ok(forged >= 1, 'home\'s stat answer for the note was forged');
  assert.deepEqual([note.state, note.code], ['failed', 'file_unmeasured'], 'a paired script\'s text file that home\'s stat calls image/png is refused at an image/png port on the media type this relay sniffed');
  assert.equal(note.message, 'input f: its media type is not known to this relay');
  assert.equal(seen().length, 0, 'the refused script did not run');

  const real = await ended('stp_2', outputs.real);
  assert.equal(real.state, 'succeeded', JSON.stringify(real));
  const [handed] = seen();
  assert.equal(handed.f.mime, 'image/png', 'a real PNG goes on with the media type this relay sniffed');
});

test('a file input the file copy refuses fails the step with the refusal\'s code', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  world.add(h, FILE_IN);
  const missing = path.join(world.cwd, 'never-handed-on.txt');
  const { runId } = h.engine.trigger({ pipeline: 'filein', source: { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } }, inputs: { f: { relay: 'this', path: missing } } });
  await h.settle(() => h.step(runId, 'a')?.state === 'failed');
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'failed');
  assert.equal(a.error.code, 'missing');
  assert.ok(a.error.message.startsWith(`input f: ${missing} does not exist`), a.error.message);
  assert.equal(world.messages.length, 0, 'no prompt is queued');
});

test('an agent step survives a restart: after recover, its turn ending on a refused result fails it with port_check', async (t) => {
  const world = executorWorld(t);
  const before = world.open();
  world.add(before, NOTE);
  const { runId } = before.engine.trigger({ pipeline: 'note', source: MANUAL });
  await before.settle(() => world.messages.length >= 1);
  const a = before.step(runId, 'a');
  assert.equal(a.state, 'running');
  assert.throws(() => before.engine.submitStepResult({ run: runId, step: a.id, outputs: { note: 5 }, status: 'ok', caller: { relayId: 'relay-a', conversationId: 'conv-1' } }), /do not fit the ports/);
  assert.ok(before.step(runId, 'a').refusal, 'the refusal is kept on the step');
  before.parts.close();

  // The relay starts again on the same database.
  const after = world.open();
  after.parts.recover();
  await after.settle();
  assert.equal(after.step(runId, 'a').state, 'running', JSON.stringify(after.step(runId, 'a').error));
  after.parts.bus().emit({ kind: 'turn_end', conversationId: 'conv-1', queueMessageId: world.messages[0].id, status: 'completed', replyText: 'done' });
  await after.settle(() => after.step(runId, 'a').state === 'failed');
  const failed = after.step(runId, 'a');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.error.code, 'port_check');
});

// ─── Run inputs (item 13) and the call tree (item 14) ───────────────────────

const IMAGE_IN = lines(
  '---',
  'pipeline: imagein',
  'version: 1',
  'executor: { provider: claude, model: opus }',
  'inputs:',
  '  - { name: board, type: image }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { board: inputs.board }',
  '---',
  '',
  '## a',
  '',
  'Look at {{inputs.board}}.',
  '',
);

function pngBytes(width, height) {
  const head = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'latin1');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return head;
}

test('an image run input in the step\'s working directory is registered and attached to the agent step\'s prompt', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  world.add(h, IMAGE_IN);
  const board = path.join(world.cwd, 'board.png');
  fs.writeFileSync(board, pngBytes(40, 30));
  const { runId } = h.engine.trigger({ pipeline: 'imagein', source: MANUAL, inputs: { board: { relay: 'this', path: board } } });
  await h.settle(() => world.messages.length >= 1 || h.step(runId, 'a')?.state === 'failed');
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'running', JSON.stringify(a.error));
  assert.deepEqual(world.messages[0].attachments, [{ name: 'board.png', type: 'image/png', size: 64, path: board, source: 'pipeline' }]);
  const row = h.parts.files().repo.fileByKey(a.id, 'input:board', 0);
  assert.deepEqual([row.run_id, row.path, row.kind], [runId, board, 'image']);
});

test('an image step fails with the refusal\'s own code: a run input that is no image, one outside the step\'s roots', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  world.add(h, IMAGE_IN);
  const fake = path.join(world.cwd, 'fake.png');
  fs.writeFileSync(fake, 'not a picture');
  const outside = path.join(world.root, 'away.png');
  fs.writeFileSync(outside, pngBytes(4, 4));
  // One pipeline each: a failed step holds its run, and the next run of that pipeline would queue behind it.
  world.add(h, IMAGE_IN.replace('pipeline: imagein', 'pipeline: imagein2'));
  const failed = async (filePath, pipeline = 'imagein') => {
    const { runId } = h.engine.trigger({ pipeline, source: MANUAL, inputs: { board: { relay: 'this', path: filePath } } });
    await h.settle(() => h.step(runId, 'a')?.state === 'failed');
    return h.step(runId, 'a');
  };
  const notImage = await failed(fake);
  assert.equal(notImage.state, 'failed');
  assert.equal(notImage.error.code, 'not_image');
  assert.match(notImage.error.message, /^board /);
  const away = await failed(outside, 'imagein2');
  assert.equal(away.error.code, 'outside');
  assert.ok(away.error.message.startsWith(`input board: ${outside} lies outside`), away.error.message);
  assert.ok(away.error.message.includes(world.cwd), 'the refusal names where it may lie');
  assert.equal(world.messages.length, 0, 'no prompt is queued');
});

test('a child run reads a file its parent run registered; a run of another tree is refused', async (t) => {
  const world = executorWorld(t);
  const h = world.open();
  world.add(h, NOTE_FILE);
  world.add(h, FILE_IN);
  const parent = h.engine.trigger({ pipeline: 'notefile', source: MANUAL }).runId;
  await h.settle(() => world.messages.length >= 1);
  const a = h.step(parent, 'a');
  const note = path.join(world.cwd, 'note.txt');
  fs.writeFileSync(note, 'the note\n');
  h.engine.submitStepResult({ run: parent, step: a.id, outputs: { note: { relay: 'this', path: note } }, status: 'ok', caller: { relayId: 'relay-a', conversationId: 'conv-1' } });
  await h.settle(() => h.step(parent, 'a')?.state === 'succeeded');
  const ref = h.step(parent, 'a').outputs.note;
  assert.match(ref.fileId, /^pf_/);

  // The child run of the same tree: the parent's file is read as it is.
  const child = h.engine.trigger({ pipeline: 'filein', source: MANUAL, inputs: { f: ref }, parent: { runId: parent, stepId: a.id } }).runId;
  assert.equal(h.engine.readRun(child).run.rootRunId, parent);
  const prompted = () => world.messages.find((message) => message.conv === h.step(child, 'a')?.conversationId);
  await h.settle(() => prompted() || h.step(child, 'a')?.state === 'failed');
  const read = h.step(child, 'a');
  assert.equal(read.state, 'running', JSON.stringify(read.error));
  assert.ok(prompted().body.startsWith(`Read ${note}.`), prompted().body);

  // Another top run names the same file by its id: not a file of its tree (another pipeline: the child's run holds filein's slot).
  world.add(h, FILE_IN.replace('pipeline: filein', 'pipeline: filein2'));
  const stranger = h.engine.trigger({ pipeline: 'filein2', source: MANUAL, inputs: { f: ref } }).runId;
  await h.settle(() => h.step(stranger, 'a')?.state === 'failed');
  assert.equal(h.step(stranger, 'a').error.code, 'unknown');
});

// A run input under limits: 100 bytes at most; an image 100 pixels wide at most.
const SMALL_IN = FILE_IN.replace('pipeline: filein', 'pipeline: smallin').replace('{ name: f, type: file }', '{ name: f, type: file, constraints: { maxBytes: 100 } }');
const NARROW_IN = IMAGE_IN.replace('pipeline: imagein', 'pipeline: narrowin').replace('{ name: board, type: image }', '{ name: board, type: image, constraints: { maxWidth: 100 } }');

test('a run input\'s file of this relay is checked on what the relay measured, never its claims: a forged size, an image with no width or a wider one, a list\'s forged item are refused at the run\'s start; a file id no row has, at its step', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  // One pipeline each: a failed step holds its run, and the next run of that pipeline would queue behind it.
  for (const n of ['', '2']) {
    world.add(h, SMALL_IN.replace('pipeline: smallin', `pipeline: smallin${n}`));
    world.add(h, NARROW_IN.replace('pipeline: narrowin', `pipeline: narrowin${n}`));
  }
  // Refused at the start: a skipped run with the input check's reason, and no step.
  const refusedAtStart = (pipeline, inputs) => {
    const started = h.engine.trigger({ pipeline, source: MANUAL, inputs });
    assert.deepEqual([started.state, started.code], ['skipped', 'input_check'], JSON.stringify(started));
    assert.equal(h.engine.readRun(started.runId).steps.length, 0, 'no step started');
    return started.reason;
  };
  const big = path.join(world.cwd, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(5000));
  const small = path.join(world.cwd, 'small.txt');
  fs.writeFileSync(small, 'x'.repeat(50));

  assert.equal(refusedAtStart('smallin', { f: { relay: 'this', path: big, bytes: 10 } }), 'input f: is 5000 bytes, above the 100 allowed',
    'a file claiming 10 bytes at a 100-byte port is refused on its 5000 measured');

  // A file id no row has: the size fits, so the start lets it through, and the step's registry check refuses it.
  const { runId } = h.engine.trigger({ pipeline: 'smallin2', source: MANUAL, inputs: { f: { relay: 'this', path: small, bytes: 50, fileId: 'pf_nope' } } });
  await h.settle(() => h.step(runId, 'a')?.state === 'failed' || world.messages.length > 0);
  assert.equal(h.step(runId, 'a').state, 'failed', 'a file id no row has is refused');
  assert.equal(h.step(runId, 'a').error.code, 'unknown');

  const fake = path.join(world.cwd, 'fake.png');
  fs.writeFileSync(fake, 'not a picture');
  assert.equal(refusedAtStart('narrowin', { board: { relay: 'this', path: fake, mime: 'image/png', width: 4, height: 4 } }), 'input board: its width is not known',
    'a claimed width the relay did not measure is refused at a port with a maximum width');

  const wide = path.join(world.cwd, 'wide.png');
  fs.writeFileSync(wide, pngBytes(200, 10));
  assert.equal(refusedAtStart('narrowin2', { board: { relay: 'this', path: wide, width: 50, height: 10 } }), 'input board: its width is 200, above the 100 allowed',
    'an image claiming 50 pixels is refused on its 200 measured');

  // A list's items, each against the list's item port.
  world.add(h, SMALL_IN.replace('pipeline: smallin', 'pipeline: listin').replace('{ name: f, type: file, constraints: { maxBytes: 100 } }', '{ name: f, type: list, items: { type: file, constraints: { maxBytes: 100 } } }'));
  assert.equal(refusedAtStart('listin', { f: [{ relay: 'this', path: small, bytes: 50 }, { relay: 'this', path: big, bytes: 10 }] }), 'input f: item 2: is 5000 bytes, above the 100 allowed',
    'a list item claiming 10 bytes is refused on its 5000 measured');
  assert.equal(world.messages.length, 0, 'no prompt is queued');
});

// A run input with a media type and a size limit.
const PNG_IN = IMAGE_IN.replace('pipeline: imagein', 'pipeline: pngin').replace('{ name: board, type: image }', '{ name: board, type: image, constraints: { mime: image/png, maxBytes: 1000 } }');

test('run start: a plain {relay, path} PNG of this relay (no claimed type or size) starts at a port with mime and maxBytes limits, and its step gets it', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  world.add(h, PNG_IN);
  const board = path.join(world.cwd, 'board.png');
  fs.writeFileSync(board, pngBytes(40, 30));
  const started = h.engine.trigger({ pipeline: 'pngin', source: MANUAL, inputs: { board: { relay: 'this', path: board } } });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.notEqual(started.state, 'skipped', `${started.code}: ${started.reason}`);
  await h.settle(() => world.messages.length >= 1 || h.step(started.runId, 'a')?.state === 'failed');
  assert.equal(h.step(started.runId, 'a').state, 'running', JSON.stringify(h.step(started.runId, 'a').error));
  assert.equal(world.messages[0].attachments[0].path, board);
});

test('run start refuses a file of this relay on what it measured: another type, one too big, and a claimed image/png that is no PNG; the claim never wins', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  world.add(h, PNG_IN);
  const refused = (ref) => {
    const started = h.engine.trigger({ pipeline: 'pngin', source: MANUAL, inputs: { board: { relay: 'this', ...ref } } });
    assert.deepEqual([started.state, started.code], ['skipped', 'input_check'], JSON.stringify(started));
    return started.reason;
  };
  const gif = path.join(world.cwd, 'board.gif');
  fs.writeFileSync(gif, Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from([16, 0, 16, 0]), Buffer.alloc(20)]));
  assert.equal(refused({ path: gif }), 'input board: is image/gif; allowed: image/png', 'a GIF at a PNG port');
  const big = path.join(world.cwd, 'big.png');
  fs.writeFileSync(big, Buffer.concat([pngBytes(40, 30), Buffer.alloc(5000)]));
  assert.equal(refused({ path: big, bytes: 64 }), 'input board: is 5064 bytes, above the 1000 allowed', 'a PNG over maxBytes, whatever size it claims');
  const text = path.join(world.cwd, 'note.png');
  fs.writeFileSync(text, Buffer.from([0x00, 0x6e, 0x6f, 0x74, 0x20, 0x61, 0x20, 0x70, 0x69, 0x63, 0x74, 0x75, 0x72]));
  assert.equal(refused({ path: text, mime: 'image/png', bytes: 13 }), 'input board: is of an unknown media type; allowed: image/png', 'a claimed image/png that is text');
  assert.equal(refused({ path: gif, mime: 'image/png' }), 'input board: is image/gif; allowed: image/png', 'a claimed image/png that is a GIF');
  assert.equal(world.messages.length, 0, 'no prompt is queued');
});

test('run start: another relay\'s file ref keeps today\'s check on its claims; this relay\'s file outside its folders waits for its step', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  world.add(h, PNG_IN);
  world.add(h, PNG_IN.replace('pipeline: pngin', 'pipeline: pngin2'));
  world.add(h, PNG_IN.replace('pipeline: pngin', 'pipeline: pngin3'));
  const far = '/home/dev/pictures/board.png';
  // No claimed type: refused at the start as before; a claimed one is taken (that relay measured it).
  const bare = h.engine.trigger({ pipeline: 'pngin', source: MANUAL, inputs: { board: { relay: 'relay-b', path: far } } });
  assert.deepEqual([bare.state, bare.reason], ['skipped', 'input board: its size is not known; input board: is of an unknown media type; allowed: image/png']);
  const claimed = h.engine.trigger({ pipeline: 'pngin2', source: MANUAL, inputs: { board: { relay: 'relay-b', path: far, mime: 'image/png', bytes: 64 } } });
  assert.notEqual(claimed.state, 'skipped', `${claimed.code}: ${claimed.reason}`);
  // This relay's file outside the pipeline folder is not read at the start; its step measures it (and refuses it there, outside its roots).
  const away = path.join(world.root, 'away.png');
  fs.writeFileSync(away, 'not a picture');
  const outside = h.engine.trigger({ pipeline: 'pngin3', source: MANUAL, inputs: { board: { relay: 'this', path: away, mime: 'image/png' } } });
  assert.notEqual(outside.state, 'skipped', `${outside.code}: ${outside.reason}`);
  await h.settle(() => h.step(outside.runId, 'a')?.state === 'failed');
  assert.equal(h.step(outside.runId, 'a').error.code, 'outside');
  assert.ok(String(h.step(outside.runId, 'a').error.message).startsWith(`input board: ${away} lies outside`), h.step(outside.runId, 'a').error.message);
});

test('a file written into the step with no port type goes on with what this relay measured, not its claimed size', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  const big = path.join(world.cwd, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(5000));
  // A literal file ref: no port of its own and no source port, so no type (a constraint would need one).
  world.add(h, FILE_IN.replace('pipeline: filein', 'pipeline: typeless')
    .replace('    inputs: { f: inputs.f }', `    inputs: { f: { value: { relay: this, path: ${JSON.stringify(big)}, bytes: 10 } } }`)
    .replace('Read {{inputs.f}}.', 'Read {{inputs.f.path}}, {{inputs.f.bytes}} bytes.'));
  const { runId } = h.engine.trigger({ pipeline: 'typeless', source: MANUAL, inputs: { f: { relay: 'this', path: big } } });
  const prompted = () => world.messages.find((message) => message.conv === h.step(runId, 'a')?.conversationId);
  await h.settle(() => prompted() || h.step(runId, 'a')?.state === 'failed');
  assert.equal(h.step(runId, 'a').state, 'running', JSON.stringify(h.step(runId, 'a').error));
  assert.equal(prompted().body.split('\n')[0], `Read ${big}, 5000 bytes.`, 'the file goes on with its 5000 measured bytes, not the 10 it claimed');
});

// A script step under limits, its files run inputs: it logs the inputs it was handed.
const LOOK_JS = lines(
  "const fs = require('node:fs');",
  "fs.appendFileSync('seen.log', `${JSON.stringify(JSON.parse(fs.readFileSync(process.env.OAR_STEP_INPUTS, 'utf8')))}\\n`);",
  "fs.writeFileSync(process.env.OAR_STEP_OUTPUTS, JSON.stringify({ seen: 'seen.log' }));",
  '',
);
const LOOKS = (key, node) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'inputs:',
  '  - { name: f, type: file, constraints: { maxBytes: 100 } }',
  '  - { name: board, type: image, constraints: { maxWidth: 100 } }',
  'segments:',
  '  a:',
  '    type: script',
  '    executor: { cwd: work }',
  `    command: ["${node}", "look.js"]`,
  '    inputs: { f: inputs.f, board: inputs.board }',
  '    outputs: [{ name: seen, type: file }]',
  '---',
  '',
);

test('a script step here takes its files with what this relay measured: a forged size or width at a limited port or a missing file is refused at the run\'s start, one outside its roots before it runs, a legit run goes on with the measured values', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.root;
  fs.writeFileSync(path.join(world.cwd, 'look.js'), LOOK_JS);
  const h = world.open();
  const node = process.execPath.replace(/\\/g, '/');
  // One pipeline each: a failed step holds its run.
  for (const key of ['looks', 'looks2', 'looks3', 'looks4', 'looks5']) world.add(h, LOOKS(key, node));
  const ended = async (pipeline, inputs) => {
    const { runId } = h.engine.trigger({ pipeline, source: MANUAL, inputs });
    await h.settle(() => ['failed', 'succeeded'].includes(h.step(runId, 'a')?.state));
    return h.step(runId, 'a');
  };
  const seen = () => (fs.existsSync(path.join(world.cwd, 'seen.log')) ? fs.readFileSync(path.join(world.cwd, 'seen.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  const small = path.join(world.cwd, 'small.txt');
  fs.writeFileSync(small, 'x'.repeat(50));
  const big = path.join(world.cwd, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(5000));
  const board = path.join(world.cwd, 'board.png');
  fs.writeFileSync(board, pngBytes(40, 30));
  const wide = path.join(world.cwd, 'wide.png');
  fs.writeFileSync(wide, pngBytes(200, 10));

  const legit = await ended('looks', { f: { relay: 'this', path: small, bytes: 10 }, board: { relay: 'this', path: board, width: 4, height: 3 } });
  assert.equal(legit.state, 'succeeded', `a legit run of the script still passes: ${JSON.stringify(legit.error)}`);
  const [handed] = seen();
  assert.deepEqual([handed.f.path, handed.f.bytes, handed.board.width, handed.board.height], [small, 50, 40, 30], 'the script is handed the measured values, not the claims');

  // Inside the pipeline folder the run's start measures them: a skipped run with the reason, no step.
  const refusedAtStart = (pipeline, inputs) => {
    const started = h.engine.trigger({ pipeline, source: MANUAL, inputs });
    assert.deepEqual([started.state, started.code], ['skipped', 'input_check'], JSON.stringify(started));
    assert.equal(h.engine.readRun(started.runId).steps.length, 0, 'no step started');
    return started.reason;
  };
  assert.equal(refusedAtStart('looks2', { f: { relay: 'this', path: big, bytes: 10 }, board: { relay: 'this', path: board, width: 40, height: 30 } }), 'input f: is 5000 bytes, above the 100 allowed',
    'a local script\'s file claiming 10 bytes at a 100-byte port is refused on its 5000 measured');
  assert.equal(refusedAtStart('looks3', { f: { relay: 'this', path: small, bytes: 50 }, board: { relay: 'this', path: wide, width: 50, height: 10 } }), 'input board: its width is 200, above the 100 allowed',
    'a local script\'s image claiming 50 pixels at a 100-pixel port is refused on its 200 measured');

  // A file inside the pipeline folder but outside the script's cwd and the run's directory passes the start and is refused at its step.
  const away = path.join(world.root, 'away.txt');
  fs.writeFileSync(away, 'x');
  const outside = await ended('looks4', { f: { relay: 'this', path: away, bytes: 1 }, board: { relay: 'this', path: board, width: 40, height: 30 } });
  assert.deepEqual([outside.state, outside.error.code], ['failed', 'outside'], 'a local script\'s file outside its roots is refused');
  const gone = path.join(world.cwd, 'never-there.txt');
  assert.equal(refusedAtStart('looks5', { f: { relay: 'this', path: gone, bytes: 1 }, board: { relay: 'this', path: board, width: 40, height: 30 } }), `input f: ${gone} does not exist`,
    'a local script\'s missing file is refused');
  assert.equal(seen().length, 1, 'no refused script ran');
});

// A step on relay-b hands its file to a script here; a run input names a file of a third relay.
const FEEDS = (node) => lines(
  '---',
  'pipeline: feeds',
  'version: 1',
  'executor: { provider: claude, model: opus }',
  'inputs:',
  '  - { name: far, type: file }',
  'segments:',
  '  draw:',
  '    type: agent',
  '    executor: { relay: relay-b }',
  '    outputs: [{ name: shot, type: file }]',
  '  a:',
  '    type: script',
  '    executor: { cwd: work }',
  `    command: ["${node}", "look.js"]`,
  '    inputs: { shot: draw.shot, far: inputs.far }',
  '    outputs: [{ name: seen, type: file }]',
  '---',
  '',
  '## draw',
  '',
  'Draw on relay B.',
  '',
);

// relay-b paired with full permission: its files by path through a fake pairing client, its script tickets recorded.
function pairRelayB(world, served) {
  const entry = { id: 'rr_b', relayId: 'relay-b', name: 'relay-b', epoch: 0, permission: 'full' };
  world.relays = {
    get: (id) => (id === entry.id || id === entry.relayId ? entry : null),
    list: () => [entry],
    resolve: (name) => (name === 'relay-b' ? { relay: entry } : { error: 'unknown' }),
    selfName: () => 'relay-a',
  };
  world.asked = [];
  world.client = {
    async request(target, method, route, { body, query } = {}) {
      assert.equal(target.relayId, 'relay-b');
      world.asked.push({ route, body, query });
      if (route === REMOTE_RELAY_PIPELINE_FILE_PATHS.stat || route === REMOTE_RELAY_PIPELINE_FILE_PATHS.content) {
        const bytes = served[body?.path ?? query?.path];
        if (!bytes) throw Object.assign(new Error('gone'), { status: 404 });
        if (route === REMOTE_RELAY_PIPELINE_FILE_PATHS.stat) return { bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), mime: 'application/octet-stream' };
        return { status: 200, body: (async function* chunks() { yield bytes; })() };
      }
      return { state: 'running' };
    },
  };
}

test('a script step here takes another relay\'s files as copies: a peer step\'s output and a run input of that relay are fetched through the pairing, checked, and the script reads the copies', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.root;
  pairRelayB(world, { '/b/shot.txt': Buffer.from('shot bytes'), '/b/data.bin': Buffer.from('data!!!') });
  fs.writeFileSync(path.join(world.cwd, 'look.js'), LOOK_JS);
  const h = world.open();
  world.add(h, FEEDS(process.execPath.replace(/\\/g, '/')));
  const far = { relay: 'relay-b', path: '/b/data.bin', bytes: 7 };
  const { runId } = h.engine.trigger({ pipeline: 'feeds', source: MANUAL, inputs: { far } });
  await h.settle(() => world.sent.length >= 1 || h.step(runId, 'draw')?.state === 'failed');
  const draw = h.step(runId, 'draw');
  assert.equal(draw.state, 'running', JSON.stringify(draw.error));
  const shot = { relay: 'relay-b', path: '/b/shot.txt', fileId: 'pf_b1', bytes: 10 };
  h.engine.submitStepResult({ run: runId, step: draw.id, outputs: { shot }, status: 'ok', caller: { relayId: 'relay-b', conversationId: draw.conversationId } });
  await h.settle(() => ['failed', 'succeeded'].includes(h.step(runId, 'a')?.state));
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'succeeded', `a paired relay's files are copied for a script here: ${JSON.stringify(a.error)}`);
  const handed = JSON.parse(fs.readFileSync(path.join(world.cwd, 'seen.log'), 'utf8').trim());
  const copies = path.join(pipelineRunDir(world.dataDir, runId), 'in');
  for (const [port, content] of [['shot', 'shot bytes'], ['far', 'data!!!']]) {
    assert.ok(path.resolve(handed[port].path).startsWith(fs.realpathSync(copies) + path.sep), `${port}: the script reads the copy, not relay B's path: ${handed[port].path}`);
    assert.equal(fs.readFileSync(handed[port].path, 'utf8'), content, `${port}: the copy holds relay B's bytes`);
  }
  assert.deepEqual(world.asked.filter((ask) => ask.route === REMOTE_RELAY_PIPELINE_FILE_PATHS.stat).map((ask) => ask.body.path).sort(), ['/b/data.bin', '/b/shot.txt'], 'both files were asked of relay B by its paths');
});

// A script on relay-b with a run input of a third relay.
const FARTHER = (key) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'inputs:',
  '  - { name: far, type: file }',
  'segments:',
  '  a:',
  '    type: script',
  '    executor: { relay: relay-b }',
  '    command: ["node", "look.js"]',
  '    inputs: { far: inputs.far }',
  '    outputs: [{ name: seen, type: file }]',
  '---',
  '',
);

test('a script step on a paired relay gets another relay\'s file unchanged: that relay places and checks it', async (t) => {
  const world = executorWorld(t);
  pairRelayB(world, {});
  const h = world.open();
  world.add(h, FARTHER('bfar'));
  const far = { relay: 'relay-c', path: '/far/data.bin', fileId: 'pf_far', bytes: 7 };
  const { runId } = h.engine.trigger({ pipeline: 'bfar', source: MANUAL, inputs: { far } });
  await h.settle(() => world.asked.some((ask) => ask.body?.op === 'start') || h.step(runId, 'a')?.state === 'failed');
  const a = h.step(runId, 'a');
  assert.equal(a?.state, 'running', JSON.stringify(a?.error));
  const start = world.asked.find((ask) => ask.body?.op === 'start');
  assert.ok(start, 'the script was started on relay B');
  const sent = start.body.inputs.far;
  assert.deepEqual([sent.relay, sent.path, sent.fileId], [far.relay, far.path, far.fileId], 'the third relay\'s file goes to relay B as named');
  assert.equal(world.asked.filter((ask) => ask.route !== start.route).length, 0, 'nothing was copied here for a script there');
});

// A script step here takes a folder as a run input.
const FOLDS = (key, node) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'inputs:',
  '  - { name: dir, type: folder }',
  'segments:',
  '  a:',
  '    type: script',
  '    executor: { cwd: work }',
  `    command: ["${node}", "look.js"]`,
  '    inputs: { dir: inputs.dir }',
  '    outputs: [{ name: seen, type: file }]',
  '---',
  '',
);

test('a script step here checks a folder named by its file id against that row: one of another call tree or at another path is refused with file_unknown, the row\'s own folder goes on', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.root;
  fs.writeFileSync(path.join(world.cwd, 'look.js'), LOOK_JS);
  const h = world.open();
  const node = process.execPath.replace(/\\/g, '/');
  // One pipeline each: a failed step holds its run.
  for (const key of ['folds', 'folds2', 'folds3', 'folds4']) world.add(h, FOLDS(key, node));
  const ended = async (pipeline, inputs, parent = null) => {
    const { runId } = h.engine.trigger({ pipeline, source: MANUAL, inputs, ...(parent ? { parent } : {}) });
    await h.settle(() => ['failed', 'succeeded'].includes(h.step(runId, 'a')?.state));
    return { runId, a: h.step(runId, 'a') };
  };
  const kept = path.join(world.cwd, 'kept');
  fs.mkdirSync(kept);
  fs.writeFileSync(path.join(kept, 'a.txt'), 'a');
  const other = path.join(world.cwd, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'b.txt'), 'b');
  fs.writeFileSync(path.join(other, 'c.txt'), 'c');

  // A run of its own call tree, and a folder row of that run.
  const owner = await ended('folds', { dir: { relay: 'this', path: kept } });
  assert.equal(owner.a.state, 'succeeded', JSON.stringify(owner.a.error));
  const { outputs, problems } = h.parts.files().beforeResult({ runId: owner.runId, stepId: owner.a.id, cwd: world.cwd, ports: [{ name: 'dir', type: 'folder' }], outputs: { dir: { relay: 'this', path: kept } } });
  assert.deepEqual(problems, []);
  const fileId = outputs.dir.fileId;
  assert.ok(fileId, 'the folder has a row');
  const parent = { runId: owner.runId, stepId: owner.a.id };

  const foreign = await ended('folds2', { dir: { relay: 'this', path: kept, fileId, files: 1 } });
  assert.equal(foreign.a?.state, 'failed', 'a script\'s folder named by the file id of another call tree is refused');
  assert.equal(foreign.a.error.code, 'file_unknown');

  const moved = await ended('folds3', { dir: { relay: 'this', path: other, fileId, files: 2 } }, parent);
  assert.equal(moved.a?.state, 'failed', 'a script\'s folder at another path than its row\'s is refused');
  assert.equal(moved.a.error.code, 'file_unknown');

  const own = await ended('folds4', { dir: { relay: 'this', path: kept, fileId, files: 1 } }, parent);
  assert.equal(own.a?.state, 'succeeded', `the row's own folder in its call tree goes on: ${JSON.stringify(own.a?.error)}`);
  const handed = fs.readFileSync(path.join(world.cwd, 'seen.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(handed.length, 2, 'no refused script ran');
  assert.deepEqual([handed[1].dir.path, handed[1].dir.fileId], [kept, fileId]);
});

// An agent step takes a folder as a run input (the plan's refs folder of an intake step).
const AGENT_DIR = (key, cwd = '') => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  `executor: { provider: claude, model: opus${cwd ? `, cwd: ${cwd}` : ''} }`,
  'inputs:',
  '  - { name: refs, type: folder }',
  'segments:',
  '  a:',
  '    type: agent',
  '    inputs: { refs: inputs.refs }',
  '---',
  '',
  '## a',
  '',
  'Read the folder {{inputs.refs}}.',
  '',
);

test('an agent step takes a folder run input: one by path reaches the prompt and the step succeeds, one named by the file id of another call tree is refused with file_unknown', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  for (const key of ['agentdir', 'agentdir2']) world.add(h, AGENT_DIR(key));
  const refs = path.join(world.cwd, 'refs');
  fs.mkdirSync(refs);
  fs.writeFileSync(path.join(refs, 'a.md'), 'a');

  const { runId } = h.engine.trigger({ pipeline: 'agentdir', source: MANUAL, inputs: { refs: { relay: 'this', path: refs } } });
  await h.settle(() => world.messages.length >= 1 || h.step(runId, 'a')?.state === 'failed');
  const a = h.step(runId, 'a');
  assert.equal(a.state, 'running', `an agent step's folder by path goes on: ${JSON.stringify(a.error)}`);
  assert.ok(world.messages[0].body.includes(refs), world.messages[0].body);
  h.engine.submitStepResult({ run: runId, step: a.id, outputs: {}, status: 'ok', caller: { relayId: 'relay-a', conversationId: a.conversationId } });
  await h.settle(() => h.step(runId, 'a')?.state !== 'running');
  assert.equal(h.step(runId, 'a').state, 'succeeded', JSON.stringify(h.step(runId, 'a').error));

  // A folder row of that run, named by a run of another call tree.
  const { outputs } = h.parts.files().beforeResult({ runId, stepId: a.id, cwd: world.cwd, ports: [{ name: 'refs', type: 'folder' }], outputs: { refs: { relay: 'this', path: refs } } });
  assert.ok(outputs.refs.fileId, 'the folder has a row');
  const other = h.engine.trigger({ pipeline: 'agentdir2', source: MANUAL, inputs: { refs: { relay: 'this', path: refs, fileId: outputs.refs.fileId, files: 1 } } });
  await h.settle(() => h.step(other.runId, 'a')?.state === 'failed');
  const foreign = h.step(other.runId, 'a');
  assert.deepEqual([foreign.state, foreign.error?.code], ['failed', 'file_unknown'], 'a folder of another call tree is refused');
  assert.equal(world.messages.length, 1, 'no prompt for the refused step');
});

test('a folder named by path is read inside the step\'s roots only, at its real path: outside them, behind a link, a network path or a file is refused for a script and an agent step', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.root;
  fs.writeFileSync(path.join(world.cwd, 'look.js'), LOOK_JS);
  const h = world.open();
  const node = process.execPath.replace(/\\/g, '/');
  const keys = ['dirs1', 'dirs2', 'dirs3', 'dirs4', 'dirs5', 'dirs6'];
  for (const key of keys) world.add(h, AGENT_DIR(key, 'work'));
  world.add(h, FOLDS('sdirs', node));
  // Outside the roots (the step's cwd and the run's directory), in the test's own temp folder.
  const away = path.join(world.root, 'away');
  fs.mkdirSync(path.join(away, 'inner'), { recursive: true });
  fs.writeFileSync(path.join(away, 'inner', 'secret.txt'), 'secret');
  // Inside the cwd by its name, outside by its real path: a junction (Windows) or a symbolic link (POSIX) to `away`;
  // and one inside the cwd to another folder inside it: a link on the way all the same.
  const link = path.join(world.cwd, 'link');
  const hop = path.join(world.cwd, 'hop');
  fs.mkdirSync(path.join(world.cwd, 'target', 'inner'), { recursive: true });
  fs.symlinkSync(away, link, 'junction');
  fs.symlinkSync(path.join(world.cwd, 'target'), hop, 'junction');
  const unlink = () => { for (const made of [link, hop]) { try { fs.unlinkSync(made); } catch {} } };
  t.after(unlink);
  const ended = async (pipeline, folderPath, port = 'refs') => {
    const before = world.messages.length;
    const { runId } = h.engine.trigger({ pipeline, source: MANUAL, inputs: { [port]: { relay: 'this', path: folderPath } } });
    await h.settle(() => ['failed', 'succeeded'].includes(h.step(runId, 'a')?.state) || world.messages.length > before);
    return h.step(runId, 'a');
  };
  try {
    const cases = [
      ['sdirs', away, 'dir'], // a script's folder outside its roots
      ['dirs1', away], // an agent's folder outside its roots
      ['dirs2', path.join(link, 'inner')], // behind a link out of the roots: refused on its real path
      ['dirs3', link], // a link to a folder outside
      ['dirs4', '\\\\host\\share\\refs'], // a network path, by its text
      ['dirs5', path.join(world.cwd, 'look.js')], // a file at a folder port
      ['dirs6', path.join(hop, 'inner')], // behind a link that stays inside the roots
    ];
    const steps = [];
    for (const [pipeline, folderPath, port] of cases) steps.push(await ended(pipeline, folderPath, port));
    assert.deepEqual(steps.map((step, i) => [cases[i][0], step?.state, step?.error?.code]), [
      ['sdirs', 'failed', 'outside'], ['dirs1', 'failed', 'outside'], ['dirs2', 'failed', 'symlink'], ['dirs3', 'failed', 'symlink'],
      ['dirs4', 'failed', 'not_local'], ['dirs5', 'failed', 'not_folder'], ['dirs6', 'failed', 'symlink'],
    ], 'a folder outside the roots, behind a link, on the network or a file is refused, for a script and an agent step');
    assert.ok(steps[1].error.message.startsWith(`input refs: ${away} lies outside`), steps[1].error.message);
    assert.equal(world.messages.length, 0, 'no prompt for a refused folder');
    assert.equal(fs.existsSync(path.join(world.cwd, 'seen.log')), false, 'no refused script ran');
  } finally {
    unlink();
  }
});

// A script step here with another relay's file.
const FARS = (key, node) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'inputs:',
  '  - { name: far, type: file }',
  'segments:',
  '  a:',
  '    type: script',
  '    executor: { cwd: work }',
  `    command: ["${node}", "look.js"]`,
  '    inputs: { far: inputs.far }',
  '    outputs: [{ name: seen, type: file }]',
  '---',
  '',
);

test('a folder of another relay at a step here is refused for a script and an agent step before its path is read', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.root;
  fs.writeFileSync(path.join(world.cwd, 'look.js'), LOOK_JS);
  const h = world.open();
  const node = process.execPath.replace(/\\/g, '/');
  world.add(h, FOLDS('rdirs', node));
  world.add(h, AGENT_DIR('rdira', 'work'));
  // A real folder of this machine outside the roots, named as another relay's.
  const away = path.join(world.root, 'away');
  fs.mkdirSync(away);
  const ended = async (pipeline, inputs) => {
    const { runId } = h.engine.trigger({ pipeline, source: MANUAL, inputs });
    await h.settle(() => ['failed', 'succeeded'].includes(h.step(runId, 'a')?.state) || world.messages.length > 0);
    return h.step(runId, 'a');
  };
  const script = await ended('rdirs', { dir: { relay: 'elsewhere', path: away } });
  const agent = await ended('rdira', { refs: { relay: 'elsewhere', path: away } });
  assert.deepEqual([['script', script?.state, script?.error?.code], ['agent', agent?.state, agent?.error?.code]], [['script', 'failed', 'folder'], ['agent', 'failed', 'folder']], 'another relay\'s folder is refused at a script and an agent step here');
  assert.equal(agent.error.message, `input refs: ${away} of relay elsewhere is a folder; only files are copied`);
  assert.equal(world.messages.length, 0, 'no prompt for another relay\'s folder');
  assert.equal(fs.existsSync(path.join(world.cwd, 'seen.log')), false, 'no script ran on another relay\'s folder');
});

test('a file named as another relay\'s at a script step here is never read where it is named: a relay this one is not paired with is relay_unknown and the script does not start', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.root;
  fs.writeFileSync(path.join(world.cwd, 'look.js'), LOOK_JS);
  const h = world.open();
  world.add(h, FARS('xfar', process.execPath.replace(/\\/g, '/')));
  // A real file of this machine outside the roots, named as another relay's.
  const forged = path.join(world.root, 'secret.txt');
  fs.writeFileSync(forged, 'not for the script');
  const { runId } = h.engine.trigger({ pipeline: 'xfar', source: MANUAL, inputs: { far: { relay: 'x', path: forged, bytes: 18 } } });
  await h.settle(() => ['failed', 'succeeded'].includes(h.step(runId, 'a')?.state));
  const a = h.step(runId, 'a');
  assert.deepEqual([a?.state, a?.error?.code], ['failed', 'relay_unknown'], `a forged ref of an unpaired relay is refused: ${JSON.stringify(a?.error)}`);
  assert.equal(fs.existsSync(path.join(world.cwd, 'seen.log')), false, 'nothing is handed to the script');
});

// ─── A file's values are the relay's: its registry row, never the claims ────

const agentPipeline = (key, front, ...body) => lines('---', `pipeline: ${key}`, 'version: 1', 'executor: { provider: claude, model: opus }', 'segments:', ...front, '---', '', ...body, '');
// One step whose file may be 100 bytes at most.
const SIZED = agentPipeline('sized', ['  a: { type: agent, outputs: [{ name: note, type: file, constraints: { maxBytes: 100 } }] }'], '## a', '', 'Write the note.');
// a makes a file of any size; c hands it on under a limit of 100 bytes.
const HANDON = agentPipeline('handon', [
  '  a: { type: agent, outputs: [{ name: note, type: file }] }',
  '  c: { type: agent, inputs: { note: a.note }, outputs: [{ name: kept, type: file, constraints: { maxBytes: 100 } }] }',
], '## a', '', 'Write the note.', '', '## c', '', 'Keep {{inputs.note}}.');
// A child pipeline draws a picture; its parent's next step looks at it.
const KID_SHOT = agentPipeline('kidshot', ['  draw: { type: agent, outputs: [{ name: shot, type: image }] }', 'outputs: [{ name: shot, type: image, from: draw.shot }]'], '## draw', '', 'Draw the shot.');
const CALLS_SHOT = agentPipeline('callsshot', ['  call: { type: pipeline, pipeline: kidshot }', '  look: { type: agent, inputs: { shot: call.shot } }'], '## look', '', 'Look at {{inputs.shot}}.');

/** The error `fn` throws; fails where it throws none. */
function thrown(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return assert.fail('nothing was thrown');
}

test('a step\'s file goes on with the size this relay measured: a fresh file and a handed-on one claiming 10 bytes at a 100-byte port are refused', async (t) => {
  const world = executorWorld(t);
  const h = world.open();
  world.add(h, SIZED);
  world.add(h, HANDON);
  const big = path.join(world.cwd, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(5000));
  const prompted = (runId, segment) => world.messages.some((message) => message.conv === h.step(runId, segment)?.conversationId);
  const submit = (runId, segment, outputs) => {
    const step = h.step(runId, segment);
    return h.engine.submitStepResult({ run: runId, step: step.id, outputs, status: 'ok', caller: { relayId: 'relay-a', conversationId: step.conversationId } });
  };

  const sized = h.engine.trigger({ pipeline: 'sized', source: MANUAL }).runId;
  await h.settle(() => prompted(sized, 'a'));
  const fresh = thrown(() => submit(sized, 'a', { note: { relay: 'this', path: big, bytes: 10 } }));
  assert.match(fresh.message, /do not fit the ports/);
  assert.match(JSON.stringify(fresh.details), /output note: is 5000 bytes, above the 100 allowed/);
  assert.equal(h.step(sized, 'a').state, 'running');

  const handon = h.engine.trigger({ pipeline: 'handon', source: MANUAL }).runId;
  await h.settle(() => prompted(handon, 'a'));
  submit(handon, 'a', { note: { relay: 'this', path: big, bytes: 10 } });
  await h.settle(() => prompted(handon, 'c'));
  const made = h.step(handon, 'a').outputs.note;
  assert.deepEqual([made.path, made.bytes], [big, 5000], 'a\'s file goes on with its measured size');
  const handed = thrown(() => submit(handon, 'c', { kept: { ...made, bytes: 10 } }));
  assert.match(handed.message, /do not fit the ports/);
  assert.match(JSON.stringify(handed.details), /output kept: is 5000 bytes, above the 100 allowed/);
  assert.equal(h.step(handon, 'c').state, 'running');
});

test('a child pipeline\'s file reaches its parent\'s next step with the values this relay measured, not the ones the child\'s step claimed', async (t) => {
  const world = executorWorld(t);
  world.workspaceRoot = world.cwd;
  const h = world.open();
  world.add(h, KID_SHOT);
  world.add(h, CALLS_SHOT);
  const parent = h.engine.trigger({ pipeline: 'callsshot', source: MANUAL }).runId;
  const child = () => h.engine.readRun(parent).children?.at(-1)?.runId;
  await h.settle(() => child() && world.messages.some((message) => message.conv === h.step(child(), 'draw')?.conversationId));
  const draw = h.step(child(), 'draw');
  const shot = path.join(world.cwd, 'shot.png');
  fs.writeFileSync(shot, pngBytes(40, 30));
  h.engine.submitStepResult({ run: child(), step: draw.id, outputs: { shot: { relay: 'this', path: shot, bytes: 10, mime: 'image/gif', width: 4, height: 3 } }, status: 'ok', caller: { relayId: 'relay-a', conversationId: draw.conversationId } });
  const look = () => h.step(parent, 'look');
  const prompt = () => world.messages.find((message) => message.conv === look()?.conversationId);
  await h.settle(() => prompt() || look()?.state === 'failed');
  assert.equal(look().state, 'running', JSON.stringify(look().error));
  const handed = h.step(parent, 'call').outputs.shot;
  assert.deepEqual([handed.path, handed.bytes, handed.mime, handed.width, handed.height], [shot, 64, 'image/png', 40, 30]);
  assert.ok(prompt().body.startsWith(`Look at ${shot}.`), prompt().body);
});

test('the server runtime hands the parts the dispatcher\'s pipelineCalls, read when a step starts, and the dispatcher returns it by that name', () => {
  const runtime = fs.readFileSync(new URL('../server-runtime.mjs', import.meta.url), 'utf8');
  const from = runtime.indexOf('createPipelineParts({');
  assert.ok(from > 0, 'the runtime builds the parts');
  const call = runtime.slice(from, runtime.indexOf('});', from));
  assert.ok(call.includes('pipelineCalls: () => remoteRelayDispatcher?.pipelineCalls || null'), 'the getter reads the dispatcher\'s pipelineCalls');
  const dispatcher = fs.readFileSync(new URL('./remote-relay-dispatcher.mjs', import.meta.url), 'utf8');
  assert.match(dispatcher, /\n\s+pipelineCalls: \{ actions: ACTIONS, resolveTarget, refuseLocalCreate, adjustLocalCreates, call, relays: /);
});

test('the server runtime sends every pipeline card\'s answer to the parts, a pipeline_maintainer answer to the maintainer, and only the loop guard\'s card to the loop guard', () => {
  const runtime = fs.readFileSync(new URL('../server-runtime.mjs', import.meta.url), 'utf8');
  const line = runtime.match(/\n\s+onSystemAnswer: (\(ask\) => .+),\n/);
  assert.ok(line, 'the runtime wires onSystemAnswer');
  const seen = [];
  const pipelineParts = { cardAnswered: (ask) => seen.push(['parts', ask.system]) };
  const remoteRelayDispatcher = { loopGuardCardAnswered: (ask) => seen.push(['loop_guard', ask.system]) };
  const onSystemAnswer = new Function('pipelineParts', 'remoteRelayDispatcher', `return ${line[1]};`)(pipelineParts, remoteRelayDispatcher);
  for (const system of ['pipeline_hold', 'pipeline_gate', 'pipeline_maintainer', 'pipeline_access', 'loop_guard']) onSystemAnswer({ system });
  assert.deepEqual(seen, [['parts', 'pipeline_hold'], ['parts', 'pipeline_gate'], ['parts', 'pipeline_maintainer'], ['parts', 'pipeline_access'], ['loop_guard', 'loop_guard']]);

  // The parts hand a maintainer card to the maintainer, never to the run engine.
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, logger: QUIET });
  const maintainer = parts.maintainer();
  const got = [];
  maintainer.answerCard = (ask) => { got.push(['answer', ask.id]); return true; };
  maintainer.cardClosed = (ask) => { got.push(['closed', ask.id]); return true; };
  assert.equal(parts.cardAnswered({ id: 'ask_one', system: 'pipeline_maintainer' }), true);
  assert.equal(parts.cardClosed({ id: 'ask_two', system: 'pipeline_maintainer' }), true);
  assert.deepEqual(got, [['answer', 'ask_one'], ['closed', 'ask_two']]);
  // A switch-off card goes to the pipeline service, never to the run engine or the maintainer.
  const service = parts.service();
  service.accessCardAnswered = (ask) => { got.push(['access answer', ask.id]); return true; };
  service.accessCardClosed = (ask) => { got.push(['access closed', ask.id]); return true; };
  assert.equal(parts.cardAnswered({ id: 'ask_three', system: 'pipeline_access' }), true);
  assert.equal(parts.cardClosed({ id: 'ask_four', system: 'pipeline_access' }), true);
  assert.deepEqual(got.slice(2), [['access answer', 'ask_three'], ['access closed', 'ask_four']]);
  parts.close();
});

test('the server runtime hands the parts the session-state root the read route gets, and the parts hand it to the image step', () => {
  const runtime = fs.readFileSync(new URL('../server-runtime.mjs', import.meta.url), 'utf8');
  const from = runtime.indexOf('createPipelineParts({');
  const call = runtime.slice(from, runtime.indexOf('});', from) + 3);
  assert.match(call, /[{,]\s*resolveSessionStateRoot\s*[,}]/, 'the runtime\'s resolveSessionStateRoot');
  const parts = fs.readFileSync(new URL('./pipeline-parts.mjs', import.meta.url), 'utf8');
  assert.match(parts, /image: \{[^}]*\bresolveSessionStateRoot\b[^}]*\}/, 'the image deps carry it');
});

test('given the relay\'s config, the parts keep Settings → Pipeline folder: the routes save it, the runtime hands the config in', async () => {
  const runtime = fs.readFileSync(new URL('../server-runtime.mjs', import.meta.url), 'utf8');
  const from = runtime.indexOf('createPipelineParts({');
  const call = runtime.slice(from, runtime.indexOf('});', from));
  assert.ok(call.includes('config: () => config, configPath: CONFIG_PATH'), 'the runtime hands the parts its config');
  const db = new Database(':memory:');
  applySchema(db);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-folder-')));
  const workspace = path.join(root, 'ws');
  const folder = path.join(root, 'pipelines');
  for (const dir of [workspace, folder]) fs.mkdirSync(dir);
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, '{}');
  const config = {};
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, dataDir: path.join(root, 'data'), workspaceRoot: () => workspace, config: () => config, configPath, env: {}, logger: QUIET });
  try {
    assert.deepEqual(parts.pipelineRoot().resolve(), { root: workspace, kind: 'workspace', workspace });
    const routes = new Map();
    const app = {};
    for (const method of ['get', 'put', 'post', 'patch', 'delete']) app[method] = (route, ...handlers) => routes.set(`${method.toUpperCase()} ${route}`, handlers.at(-1));
    registerPipelinePartRoutes(app, { auth: (_req, _res, next) => next(), parts, logger: QUIET });
    const captured = { status: 0, body: null };
    const res = { setHeader() {}, status(code) { captured.status = code; return res; }, json(payload) { captured.body = payload; return res; } };
    await routes.get('PUT /api/settings/pipeline-root')(withPrincipal({ body: { value: folder }, headers: {}, params: {}, query: {} }), res);
    assert.deepEqual([captured.status, captured.body.source, captured.body.value], [200, 'config', folder]);
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).pipelineRoot, folder);
    assert.deepEqual(parts.pipelineRoot().resolve(), { root: folder, kind: 'pipeline', workspace });
    // Without a config the parts keep no setting (and read workspaceRoot as given).
    const bare = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, logger: QUIET });
    assert.equal(bare.pipelineRoot(), null);
    bare.close();
  } finally {
    parts.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parts.close() stops the executors: a paired relay step\'s poll leaves no timer behind', async (t) => {
  // The executors' polls use the global timers: count the poll timers armed and cleared.
  const live = new Set();
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...rest) => {
    const handle = realSet(fn, ms, ...rest);
    if (ms === PIPELINE_PAIRED_POLL_MS) live.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => {
    live.delete(handle);
    return realClear(handle);
  });
  const world = executorWorld(t);
  const h = world.open();
  world.add(h, AWAY);
  const { runId } = h.engine.trigger({ pipeline: 'away', source: MANUAL });
  await h.settle(() => world.sent.length >= 1 && live.size >= 1);
  assert.equal(h.step(runId, 'a').state, 'running');
  assert.equal(live.size, 1, 'the paired step is polled');
  h.parts.close();
  assert.equal(live.size, 0, 'no poll is left after close');
});

test('the MCP gateway runs only while a registry server is enabled: none at boot, the first enable starts it, the last disable stops it', async (t) => {
  // The gateway's idle sweeper is a 60 s setInterval: count those armed and cleared.
  const live = new Set();
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...rest) => {
    const handle = realSet(fn, ms, ...rest);
    if (ms === 60_000) live.add(handle);
    return handle;
  });
  t.mock.method(globalThis, 'clearInterval', (handle) => {
    live.delete(handle);
    return realClear(handle);
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-parts-mcp-'));
  const db = new Database(':memory:');
  applySchema(db);
  const dataDir = path.join(root, 'data');
  const portFile = path.join(dataDir, 'mcp-gateway.json');
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, dataDir, verifyGatewayToken: () => null, logger: QUIET });
  t.after(() => {
    parts.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  // A registry change starts or stops the gateway on its own; wait for it without a new sync.
  const until = async (check) => {
    for (let i = 0; i < 300 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    return check();
  };
  const at = (port) => 'http://127.0.0.1:' + port + '/s/docs';

  // Boot with an empty registry, then with a server that is off.
  assert.equal(await parts.startMcpGateway(), 0, 'no port at boot');
  assert.equal(parts.mcpGateway(), null, 'no gateway at boot');
  assert.equal(fs.existsSync(portFile), false, 'no port file at boot');
  assert.equal(live.size, 0, 'no sweeper at boot');
  assert.equal(parts.mcpHealthOf('docs'), null, 'no health without a gateway');
  assert.doesNotThrow(() => parts.dropMcpConversation('c1'), 'a drop without a gateway is nothing');
  const registry = parts.mcpServers();
  // Tools seen and accepted, as a Test and the owner's accept leave them: only then may a server be on.
  const accepted = (name) => {
    db.prepare('UPDATE mcp_servers SET tools_seen_json = ? WHERE name = ?').run(JSON.stringify(toolFingerprints([{ name: 'search', inputSchema: { type: 'object' } }])), name);
    registry.acceptTools(name, registry.get(name).tools.digest);
  };
  registry.create({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp' });
  assert.equal(await parts.startMcpGateway(), 0, 'a server that is off starts nothing');
  assert.equal(parts.mcpGateway(), null);
  assert.equal(fs.existsSync(portFile), false);
  assert.equal(live.size, 0);

  // The first enable starts it.
  accepted('docs');
  registry.update('docs', { enabled: true });
  assert.ok(await until(() => parts.mcpGateway()?.port() > 0), 'the enable started the gateway');
  const port = parts.mcpGateway().port();
  assert.equal(JSON.parse(fs.readFileSync(portFile, 'utf8')).port, port, 'the port file is written');
  assert.equal(live.size, 1, 'one sweeper while it runs');
  assert.equal(parts.mcpHealthOf('docs'), 'unknown', 'the running gateway answers for its health');
  // The relay's archive, delete and cache-rebuild drop (server-runtime.mjs's dropMcpConversation) reaches the running gateway.
  const drop = t.mock.method(parts.mcpGateway(), 'dropConversation');
  parts.dropMcpConversation('c1');
  assert.deepEqual(drop.mock.calls.map((call) => call.arguments), [['c1']]);
  const reply = await fetch(at(port), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(reply.status, 401, 'it listens (and wants a token)');
  // A second enabled server, removed again, leaves it running.
  registry.create({ name: 'wiki', transport: 'http', url: 'https://wiki.example.com/mcp' });
  accepted('wiki');
  registry.update('wiki', { enabled: true });
  registry.remove('wiki');
  assert.equal(await parts.startMcpGateway(), port, 'the same gateway runs on');
  assert.equal(live.size, 1);

  // The last disable stops it: the listener closes and the sweeper is cleared.
  registry.update('docs', { enabled: false });
  assert.ok(await until(() => parts.mcpGateway() === null), 'the disable stopped the gateway');
  assert.equal(await parts.startMcpGateway(), 0);
  assert.equal(live.size, 0, 'the sweeper is cleared');
  await assert.rejects(fetch(at(port), { method: 'POST', body: '{}' }), 'the listener is closed');

  // Enabled again, then removed: it starts and stops once more.
  registry.update('docs', { enabled: true });
  assert.ok(await until(() => parts.mcpGateway()?.port() > 0), 'it starts again');
  registry.remove('docs');
  assert.ok(await until(() => parts.mcpGateway() === null), 'removing the last enabled server stops it');
  assert.equal(await parts.startMcpGateway(), 0);
  assert.equal(live.size, 0);
});

test('real parts fill {{ run.relay }} in a step\'s prompt with this relay\'s name', async (t) => {
  const world = executorWorld(t);
  world.relays = { selfName: () => 'relay A', list: () => [], get: () => null, resolve: () => ({ error: 'not_found' }) };
  const h = world.open();
  world.add(h, NOTE.replace('Write the note.', 'Write the note on {{ run.relay }}.'));
  h.engine.trigger({ pipeline: 'note', source: MANUAL });
  await h.settle(() => world.messages.length >= 1);
  assert.match(world.messages[0]?.body || '', /^Write the note on relay A\./);
});

test('the relay stops (close): the running MCP gateway is closed with it and none starts after', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oar-parts-mcp-stop-'));
  const db = new Database(':memory:');
  applySchema(db);
  const parts = createPipelineParts({ db, selfRelayId: () => 'relay-a', emit: () => {}, mirrorRoot: () => null, dataDir: path.join(root, 'data'), verifyGatewayToken: () => null, logger: QUIET });
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const registry = parts.mcpServers();
  registry.create({ name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp' });
  db.prepare('UPDATE mcp_servers SET tools_seen_json = ? WHERE name = ?').run(JSON.stringify(toolFingerprints([{ name: 'search', inputSchema: { type: 'object' } }])), 'docs');
  registry.acceptTools('docs', registry.get('docs').tools.digest);
  registry.update('docs', { enabled: true });
  const port = await parts.startMcpGateway();
  assert.ok(port > 0, 'it runs');
  const running = parts.mcpGateway();
  const closed = t.mock.method(running, 'close');
  parts.close();
  assert.equal(closed.mock.callCount(), 1, 'close() closes the gateway (its core kills the stdio children)');
  assert.equal(parts.mcpGateway(), null);
  await closed.mock.calls[0].result;
  await assert.rejects(fetch('http://127.0.0.1:' + port + '/s/docs', { method: 'POST', body: '{}' }), 'the listener is closed');
  // A registry change or a boot sync after the stop starts nothing.
  registry.update('docs', { title: 'Docs' });
  assert.equal(await parts.startMcpGateway(), 0);
  assert.equal(parts.mcpGateway(), null, 'no gateway after the stop');
});
