import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { createPipelineParts } from './pipeline-parts.mjs';
import { IMAGE_HOLD_STOP } from './pipeline-image-hold.mjs';
import { createRelayAskService } from './relay-ask-service.mjs';
import { OPENAI_IMAGE_PRESETS_SETTING_KEY } from '../../shared/openai-image-presets.mjs';

// The image segment as server-runtime wires it: the real parts, the real
// relay asks (their system answers go to parts.cardAnswered, as in the
// runtime), and the dispatcher's pipelineCalls faked, so an image turn is a
// recorded send to this relay: no image call and no network.

const QUIET = { warn() {}, log() {} };
const lines = (...parts) => parts.join('\n');
const MANUAL = { kind: 'manual', actor: { kind: 'person' } };

const IMAGE_PIPE = (key, { limits = '', segment = [] } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'executor: { provider: openai, model: gpt-image-2 }',
  ...(limits ? [`limits: ${limits}`] : []),
  'segments:',
  '  draw:',
  '    type: image',
  ...segment,
  '    outputs: [{ name: pic, type: image }]',
  '---',
  '',
  '## draw',
  '',
  'Draw a lighthouse.',
  '',
);

/** One relay's database and the fakes around it, kept across a restart (`open` again). */
function imageWorld(t, { imageSpend = null } = {}) {
  const db = new Database(':memory:');
  applySchema(db);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oar-pipeline-parts-image-')));
  const world = { db, root, cwd: path.join(root, 'work'), dataDir: path.join(root, 'data'), created: [], sent: [], changes: [], imageSpend };
  fs.mkdirSync(world.cwd);
  fs.mkdirSync(world.dataDir);
  const insertConv = db.prepare('INSERT INTO conversations (id, title, runtime_workspace_root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const pipelineCalls = {
    actions: {
      async create_session(ctx, args) {
        const id = `conv-${world.created.length + 1}`;
        world.created.push({ id, relay: ctx.relay.name, provider: args.provider, model: args.model });
        const at = new Date().toISOString();
        insertConv.run(id, args.title || id, world.cwd, at, at);
        return { session: id, provider: 'openai', model: 'gpt-image-2' };
      },
      // The image turn: relay_tool send to this relay, recorded here.
      async send(ctx, args) {
        world.sent.push({ relay: ctx.relay.name, local: ctx.relay.local, args });
        return { message_id: `msg-${world.sent.length}`, status: 'queued' };
      },
      async wait() { return { status: 'running' }; },
      async archive() { return { ok: true }; },
    },
    async resolveTarget(name) {
      if (name === 'this' || name === 'relay-a') return { relay: { name: 'relay-a', relayId: 'relay-a', local: true } };
      return { failure: { status: 404, body: { ok: false, code: 'REMOTE_RELAY_UNKNOWN', error: 'no such relay' } } };
    },
    refuseLocalCreate: () => null,
    adjustLocalCreates() {},
    relays: async () => [],
    async call(_ctx, method, route) {
      if (method === 'GET' && route.startsWith('/api/context/')) return { autoCompactWindow: 500_000 };
      throw new Error(`unexpected ${method} ${route}`);
    },
  };
  const stmts = {
    // The relay's own image presets are read from here, as a send by hand reads them.
    getAppSetting: db.prepare('SELECT key, value, updated_at FROM app_settings WHERE key = ? LIMIT 1'),
    getRuntimeSessionByConversation: { get: () => null },
    getLatestConversationModel: { get: () => ({ model: 'gpt-image-2' }) },
    insertMsg: { run() {} },
    setMessageKind: { run() {} },
    updateConvTime: { run() {} },
    insertQ: { run() {}, source: 'INSERT INTO queue' },
  };
  const opened = [];
  world.open = () => {
    const h = {};
    h.asks = createRelayAskService({
      db,
      onSystemAnswer: (ask) => h.parts.cardAnswered(ask),
      onSystemClosed: (ask) => h.parts.cardClosed(ask),
      logger: QUIET,
    });
    h.parts = createPipelineParts({
      db,
      selfRelayId: () => 'relay-a',
      relayAsks: () => h.asks,
      // The engine's run and step changes, as the relay events record them.
      relayEvents: { recordPipelineChanged: (detail) => world.changes.push(detail) },
      emit: () => {},
      mirrorRoot: () => null,
      dataDir: world.dataDir,
      workspaceRoot: () => world.cwd,
      stmts,
      pipelineCalls: () => pipelineCalls,
      imageSpend: world.imageSpend,
      logger: QUIET,
    });
    h.engine = h.parts.engine();
    h.settle = async (until = () => true) => {
      for (let round = 0; round < 200; round += 1) {
        await h.engine.idle();
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (round >= 4 && until()) break;
      }
      await h.engine.idle();
    };
    h.step = (runId, segment = 'draw') => [...h.engine.readRun(runId).steps].reverse().find((row) => row.segment === segment);
    h.card = (runId) => db.prepare(`SELECT id, status, options_json AS options, creator_json AS creator FROM relay_asks
      WHERE json_extract(creator_json, '$.runId') = ? ORDER BY rowid DESC LIMIT 1`).get(runId);
    opened.push(h);
    return h;
  };
  world.add = (h, text) => h.parts.service().create({ kind: 'person' }, { text, state: 'active' });
  t.after(() => {
    for (const h of opened) h.parts.close();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return world;
}

test('real parts run an image step: the run is not skipped with no_handler, and the step reaches the image executor (a send to this relay with its options)', async (t) => {
  const world = imageWorld(t, { imageSpend: { sendRefusal: () => null } });
  const h = world.open();
  world.add(h, IMAGE_PIPE('lighthouse', { segment: ['    size: 1024x1024'] }));
  const started = h.engine.trigger({ pipeline: 'lighthouse', source: MANUAL });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.notEqual(started.state, 'skipped', `the run is not skipped: ${started.code} ${started.reason}`);
  await h.settle(() => world.sent.length >= 1 || h.step(started.runId)?.state === 'failed');
  const draw = h.step(started.runId);
  assert.equal(draw.state, 'running', JSON.stringify(draw.error));
  assert.equal(world.created.length, 1, 'the step got its session');
  assert.equal(world.sent.length, 1, 'one image turn');
  const [{ relay, local, args }] = world.sent;
  assert.deepEqual([relay, local], ['relay-a', true], 'sent to this relay');
  assert.equal(args.session, draw.conversationId);
  assert.equal(args.text, 'Draw a lighthouse.');
  assert.deepEqual(args.image, { size: '1024x1024' });
});

test('real parts hold an image step at a reached limit with its card: an Allow answered here resumes it into the image executor, one from another relay keeps it held', async (t) => {
  const world = imageWorld(t, { imageSpend: { sendRefusal: () => null } });
  const h = world.open();
  world.add(h, IMAGE_PIPE('capped', { limits: '{ images_per_run: 0 }' }));
  const { runId } = h.engine.trigger({ pipeline: 'capped', source: MANUAL });
  await h.settle(() => h.step(runId)?.state === 'held' || h.step(runId)?.state === 'failed');
  assert.equal(h.step(runId).state, 'held', JSON.stringify(h.step(runId).error));
  assert.equal(world.sent.length, 0, 'nothing is sent past the limit');
  const card = h.card(runId);
  assert.equal(card.status, 'pending');
  assert.equal(JSON.parse(card.creator).system, 'pipeline_hold');
  const options = JSON.parse(card.options);
  assert.deepEqual(options, ['Allow 1 more image for this run', 'Raise the pipeline limit to 1 image', IMAGE_HOLD_STOP]);

  // An Allow from another relay's Inbox does not count: the step holds again with the same card.
  h.asks.answer(card.id, { choice: options[0], via: 'relay-b' });
  await h.settle(() => h.card(runId).id !== card.id);
  assert.equal(h.step(runId).state, 'held');
  assert.equal(world.sent.length, 0, 'another relay\'s Allow sends nothing');
  const again = h.card(runId);
  assert.notEqual(again.id, card.id, 'held again with a new card');
  assert.deepEqual(JSON.parse(again.options), options);

  // An Allow naming this relay's own id is this relay's own: the step checks again and goes on.
  h.asks.answer(again.id, { choice: options[0], via: 'relay-a' });
  await h.settle(() => world.sent.length >= 1 || h.step(runId)?.state === 'failed');
  assert.equal(h.step(runId).state, 'running', JSON.stringify(h.step(runId).error));
  assert.equal(world.sent.length, 1, 'the image turn is sent after the Allow');
  assert.equal(h.engine.readRun(runId).run.state, 'running');
});

test('real parts: Raise on an image step\'s hold card saves a new revision with the raised limit through the pipeline service, and the step goes on', async (t) => {
  const world = imageWorld(t, { imageSpend: { sendRefusal: () => null } });
  const h = world.open();
  world.add(h, IMAGE_PIPE('raised', { limits: '{ images_per_run: 0 }' }));
  const { runId } = h.engine.trigger({ pipeline: 'raised', source: MANUAL });
  await h.settle(() => h.step(runId)?.state === 'held');
  h.asks.answer(h.card(runId).id, { choice: 'Raise the pipeline limit to 1 image' });
  await h.settle(() => world.sent.length >= 1 || h.step(runId)?.state === 'failed');
  assert.equal(h.step(runId).state, 'running', JSON.stringify(h.step(runId).error));
  assert.equal(world.sent.length, 1);
  const head = h.parts.service().read('raised');
  assert.equal(head.version, 2, 'a new revision');
  assert.equal(head.model.limits.images_per_run, 1);
});

test('real parts: Stop run on an image step\'s hold card stops the run through the engine, as the person', async (t) => {
  const world = imageWorld(t, { imageSpend: { sendRefusal: () => null } });
  const h = world.open();
  world.add(h, IMAGE_PIPE('stopped', { limits: '{ images_per_run: 0 }' }));
  const { runId } = h.engine.trigger({ pipeline: 'stopped', source: MANUAL });
  await h.settle(() => h.step(runId)?.state === 'held');
  const card = h.card(runId);
  h.asks.answer(card.id, { choice: IMAGE_HOLD_STOP });
  await h.settle(() => h.engine.readRun(runId).run.state !== 'holding' && h.engine.readRun(runId).run.state !== 'running');
  const { run } = h.engine.readRun(runId);
  assert.equal(run.state, 'failed');
  assert.equal(run.error?.code, 'stopped', JSON.stringify(run.error));
  assert.equal(h.step(runId).state, 'cancelled');
  assert.equal(world.sent.length, 0);
  const ended = world.changes.filter((detail) => detail.runId === runId && detail.to === 'failed');
  assert.equal(ended.length, 1, JSON.stringify(world.changes));
  assert.equal(ended[0].actor, 'person', 'stopped as the person');
});

test('real parts read the owner\'s image presets as the step starts: a preset saved after boot sets the images the limit counts', async (t) => {
  const world = imageWorld(t, { imageSpend: { sendRefusal: () => null } });
  const h = world.open();
  // Built and booted first; the preset is saved afterwards.
  h.parts.recover();
  world.db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)').run(OPENAI_IMAGE_PRESETS_SETTING_KEY, JSON.stringify([{ name: 'Poster draft', size: '1024x1536', quality: 'low', count: 3 }]), new Date().toISOString());
  world.add(h, IMAGE_PIPE('poster', { limits: '{ images_per_run: 1 }', segment: ['    preset: Poster draft'] }));
  const { runId } = h.engine.trigger({ pipeline: 'poster', source: MANUAL });
  await h.settle(() => h.step(runId)?.state === 'held' || world.sent.length >= 1);
  assert.equal(h.step(runId).state, 'held', 'the preset\'s 3 images pass the limit of 1');
  assert.deepEqual(JSON.parse(h.card(runId).options).slice(0, 2), ['Allow 2 more images for this run', 'Raise the pipeline limit to 3 images']);
});

test('real parts after a restart: a held image step is picked up again by its handler, and its card\'s Allow resumes it', async (t) => {
  const world = imageWorld(t, { imageSpend: { sendRefusal: () => null } });
  const before = world.open();
  world.add(before, IMAGE_PIPE('restarted', { limits: '{ images_per_run: 0 }' }));
  const { runId } = before.engine.trigger({ pipeline: 'restarted', source: MANUAL });
  await before.settle(() => before.step(runId)?.state === 'held');
  const card = before.card(runId);
  before.parts.close();

  // The relay starts again on the same database: recover() builds the parts, the image handler with them.
  const after = world.open();
  after.parts.recover();
  await after.settle();
  assert.equal(after.step(runId).state, 'held', `not lost on the restart: ${JSON.stringify(after.step(runId).error)}`);
  after.asks.answer(card.id, { choice: 'Allow 1 more image for this run' });
  await after.settle(() => world.sent.length >= 1 || after.step(runId)?.state === 'failed');
  assert.equal(after.step(runId).state, 'running', JSON.stringify(after.step(runId).error));
  assert.equal(world.sent.length, 1);
});

test('without an image spend the image segment is still registered: no relay cap to stop at, the run\'s limits hold, the step reaches the executor; boot does not throw', async (t) => {
  const world = imageWorld(t, { imageSpend: null });
  const h = world.open();
  assert.doesNotThrow(() => h.parts.recover());
  world.add(h, IMAGE_PIPE('nospend'));
  world.add(h, IMAGE_PIPE('nospendcapped', { limits: '{ images_per_run: 0 }' }));
  const free = h.engine.trigger({ pipeline: 'nospend', source: MANUAL });
  assert.notEqual(free.state, 'skipped', `${free.code} ${free.reason}`);
  await h.settle(() => world.sent.length >= 1 || h.step(free.runId)?.state === 'failed');
  assert.equal(h.step(free.runId).state, 'running', JSON.stringify(h.step(free.runId).error));
  assert.equal(world.sent.length, 1);
  const capped = h.engine.trigger({ pipeline: 'nospendcapped', source: MANUAL });
  await h.settle(() => h.step(capped.runId)?.state === 'held' || h.step(capped.runId)?.state === 'failed');
  assert.equal(h.step(capped.runId).state, 'held', 'the run\'s own limit still holds');
  assert.equal(world.sent.length, 1);
});

test('with an image spend, its daily cap fails the image step with the cap\'s own code before anything is held or sent', async (t) => {
  const refusal = { code: 'OPENAI_IMAGE_DAILY_CAP_REACHED', error: 'The daily image cap of this relay is reached.' };
  const world = imageWorld(t, { imageSpend: { sendRefusal: () => refusal } });
  const h = world.open();
  world.add(h, IMAGE_PIPE('overcap'));
  const { runId } = h.engine.trigger({ pipeline: 'overcap', source: MANUAL });
  await h.settle(() => h.step(runId)?.state === 'failed');
  const draw = h.step(runId);
  assert.equal(draw.state, 'failed');
  assert.deepEqual([draw.error.code, draw.error.message], [refusal.code, refusal.error]);
  assert.equal(world.sent.length, 0);
});
