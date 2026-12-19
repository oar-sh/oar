import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { applySchema } from '../db-schema.mjs';
import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { validatePipelineText } from '../../shared/pipeline-format.mjs';
import { segmentRelayName } from '../../shared/pipeline-relay-rules.mjs';
import { createPipelineEngine } from './pipeline-engine.mjs';
import { createPipelineEventBus } from './pipeline-events.mjs';
import { createPipelineResources } from './pipeline-resources.mjs';
import { OFFLINE_SKIP_AFTER_MS, PIPELINE_SCRIPT_LIMITS, createPipelineScripts } from './pipeline-scripts.mjs';
import { createPipelineService } from './pipeline-service.mjs';
import { RELAY_OFFLINE_CODE, RELAY_OFFLINE_LIMITS, createLaterCancels, offlineSkipAfterMs, createRelaySeen, createRelayStates, isRelayOfflineError } from './pipeline-relay-offline.mjs';
import { createRelayNameCheck } from './pipeline-relay-names.mjs';
import { tagPrincipal } from './relay-principal.mjs';

const OWNER = { kind: 'person' };
const QUIET = { warn() {}, log() {} };
const MANUAL = { kind: 'manual', actor: { kind: 'person', conversationId: 'conv-owner' } };
const lines = (...parts) => parts.join('\n');
const LAST_SEEN = '2026-12-18T07:55:00.000Z';

// a runs on build-box; b reads a's output, c reads nothing of a.
const farText = (key, { offline = '', retries = 0 } = {}) => lines(
  '---',
  `pipeline: ${key}`,
  'version: 1',
  'segments:',
  '  a:',
  '    type: script',
  '    relay: build-box',
  ...(offline ? [`    offline: ${offline}`] : []),
  ...(retries ? ['    failure:', `      retries: ${retries}`] : []),
  '    command: ["make"]',
  '    outputs: [{ name: n, type: number }]',
  '  b:',
  '    type: script',
  '    inputs: { n: a.n }',
  '    command: ["echo", "{{inputs.n}}"]',
  '---',
  '',
);

const flush = async (engine) => {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    await engine?.idle();
  }
};

function fakeClock() {
  let now = Date.parse('2026-12-18T08:00:00.000Z');
  const due = [];
  return {
    now: () => now,
    timers: {
      setTimeout: (fn, ms) => {
        const entry = { fn, at: now + ms, done: false };
        due.push(entry);
        return entry;
      },
      clearTimeout: (entry) => { if (entry) entry.done = true; },
    },
    async tick(ms, ...relays) {
      const until = now + ms;
      for (;;) {
        const next = due.filter((entry) => !entry.done && entry.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = Math.max(now, next.at);
        next.done = true;
        next.fn();
        for (const r of relays) await flush(r.engine);
      }
      now = until;
      for (const r of relays) await flush(r.engine);
    },
  };
}

function fakeRunner() {
  const calls = [];
  const runScript = async (options) => {
    const call = { options, killed: null };
    let resolve;
    call.done = new Promise((ok) => { resolve = ok; });
    call.end = (result) => resolve(result);
    calls.push(call);
    return { ok: true, pid: 5000 + calls.length, cwd: '/ws', paths: {}, done: call.done, kill: (reason) => { call.killed = reason; call.end({ ok: false, code: 'cancelled', message: 'stopped' }); } };
  };
  const probe = { alive: () => false, startedAt: async () => null, killTree: async () => true };
  return { calls, runScript, probe, last: () => calls.at(-1) };
}

function memoryFs() {
  const files = new Map();
  return {
    mkdirSync() {},
    writeFileSync: (file, data) => { files.set(String(file), String(data)); },
    readFileSync: (file) => {
      if (!files.has(String(file))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(String(file));
    },
    rmSync: (file) => { files.delete(String(file)); },
    readdirSync: () => [],
  };
}

function relay({ name, selfRelayId, clock, registry, client = () => null, texts = [] }) {
  const db = new Database(':memory:');
  applySchema(db);
  let serial = 0;
  const randomId = (prefix) => `${prefix}${String(serial += 1).padStart(4, '0')}`;
  const pipelines = createPipelineService({ db, selfRelayId, now: clock.now, randomId, logger: QUIET });
  for (const text of texts) pipelines.create(OWNER, { text, state: 'active' });
  const bus = createPipelineEventBus({ now: clock.now, logger: QUIET });
  const engine = createPipelineEngine({ db, pipelines, selfRelayId, bus, cards: null, emit: () => {}, onChange: () => {}, now: clock.now, randomId, timers: clock.timers, logger: QUIET });
  let scripts = null;
  const resources = createPipelineResources({ db, relayKey: () => selfRelayId, now: clock.now, logger: QUIET, onFreed: () => { engine.poke(); scripts?.serveTickets(); } });
  const runner = fakeRunner();
  const disk = memoryFs();
  const r = { db, pipelines, engine, runner, name };
  r.rebuildScripts = () => {
    scripts = createPipelineScripts({
      db, engine, resources, dataDir: '/data', workspaceRoot: () => '/ws', registry, client, selfName: () => name,
      timers: clock.timers, now: clock.now, logger: QUIET, runScript: runner.runScript, processProbe: runner.probe, holdoverFs: disk,
    });
    engine.registerHandler('script', scripts.handler);
    r.scripts = scripts;
  };
  r.rebuildScripts();
  engine.use(scripts.hooks);
  r.start = async (pipeline) => {
    const answer = engine.trigger({ pipeline, source: MANUAL, inputs: {} });
    await flush(engine);
    return answer.runId;
  };
  r.step = (runId, segment) => [...engine.readRun(runId).steps].reverse().find((step) => step.segment === segment);
  r.steps = (runId, segment) => engine.readRun(runId).steps.filter((step) => step.segment === segment);
  return r;
}

const offlineError = () => Object.assign(new Error('Relay "build-box" is not reachable (ECONNREFUSED)'), { code: REMOTE_RELAY_ERROR_CODES.offline });

// home runs the pipelines; build-box runs a's script. `link.down` cuts the line both ways.
function pair({ texts }) {
  const clock = fakeClock();
  const entry = { id: 'rr_home', relayId: 'relay-a', name: 'home', epoch: 0, pipelineScripts: true };
  const box = relay({ name: 'build-box', selfRelayId: 'relay-b', clock, registry: { get: (id) => (id === entry.id ? entry : null) } });
  const link = { down: false, calls: [] };
  const client = {
    async request(target, method, path, { body } = {}) {
      link.calls.push({ op: body?.op, down: link.down, body });
      if (link.down) throw offlineError();
      const req = tagPrincipal({ body: JSON.parse(JSON.stringify(body)) }, { kind: 'peer', entryId: entry.id, relayId: entry.relayId, epoch: 0 });
      const answer = await box.scripts.peer({ req });
      if (answer.status >= 400) throw Object.assign(new Error(answer.body?.error || 'refused'), { status: answer.status, remoteBody: answer.body, code: answer.body?.code });
      if (body?.op === 'start' && typeof link.afterStart === 'function') {
        const after = link.afterStart;
        link.afterStart = null;
        after();
      }
      return answer.body;
    },
  };
  const target = { id: 'rr_box', name: 'build-box', permission: 'full', inboundOnly: false, lastSeenAt: LAST_SEEN, lastStatus: 'online' };
  const listeners = new Set();
  const registry = {
    resolve: (name) => (name === 'build-box' ? { relay: target } : { error: 'unknown' }),
    onOnline: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    cameOnline: () => { for (const listener of listeners) listener(target); },
  };
  const home = relay({ name: 'home', selfRelayId: 'relay-a', clock, registry, client: () => client, texts });
  return { clock, home, box, link, registry, target };
}

test('offline means no answer from that relay: a network error or timeout, or a gateway in front of it; its own refusals are not', () => {
  assert.equal(isRelayOfflineError(offlineError()), true);
  assert.equal(isRelayOfflineError({ code: REMOTE_RELAY_ERROR_CODES.offline, status: 0 }), true);
  for (const status of [502, 503, 504, 522, 530]) assert.equal(isRelayOfflineError({ status, code: 'x' }), true, `${status}`);
  for (const status of [400, 401, 403, 404, 429, 500]) assert.equal(isRelayOfflineError({ status, code: REMOTE_RELAY_ERROR_CODES.offline }), false, `${status}`);
  assert.equal(isRelayOfflineError({ code: REMOTE_RELAY_ERROR_CODES.unauthorized }), false);
  for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH']) {
    assert.equal(isRelayOfflineError(Object.assign(new Error('any text'), { code })), true, code);
    assert.equal(isRelayOfflineError(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code }) })), true, `${code} as the cause`);
  }
  assert.equal(isRelayOfflineError(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isRelayOfflineError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true);
  // The text never counts: a message that reads like a network error, without a code, is not offline.
  assert.equal(isRelayOfflineError(new Error('connect ECONNREFUSED 127.0.0.1:1')), false);
  assert.equal(isRelayOfflineError(null), false);
});

test('offline: skip, the relay offline at the start: the step is skipped with relay_offline, the relay and lastSeenAt; no retry, no hold; its dependent skips; the run ends', async () => {
  const { home, link } = pair({ texts: [farText('far', { offline: 'skip', retries: 2 })] });
  link.down = true;
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  assert.equal(a.state, 'skipped');
  assert.equal(a.error.code, RELAY_OFFLINE_CODE);
  assert.equal(a.error.relay, 'build-box');
  assert.equal(a.error.lastSeenAt, LAST_SEEN);
  assert.match(a.error.message, /relay "build-box" is offline \(last seen 2026-12-18T07:55:00.000Z\)/);
  assert.equal(home.steps(runId, 'a').length, 1, 'no retry');
  assert.equal(home.step(runId, 'b').state, 'skipped', 'b needs a.n: skipped as for any skipped segment');
  const { run } = home.engine.readRun(runId);
  assert.equal(run.state, 'succeeded');
  assert.equal(run.holds?.length || 0, 0, 'no hold, no card');
});

test('without offline (the default fail) the same start fails, and its retries run', async () => {
  const { home, link } = pair({ texts: [farText('far', { retries: 1 })] });
  link.down = true;
  const runId = await home.start('far');
  const attempts = home.steps(runId, 'a');
  assert.deepEqual(attempts.map((step) => step.state), ['failed', 'failed']);
  assert.equal(attempts[0].error.code, 'script_relay');
});

test('offline: skip does not skip a refusal of the relay itself: it still fails', async () => {
  const { home, box } = pair({ texts: [farText('far', { offline: 'skip' })] });
  // build-box's owner has not turned on "run pipeline scripts": a 403 from the relay, not offline.
  box.scripts.peer = async () => ({ status: 403, body: { ok: false, code: 'PIPELINE_SCRIPTS_OFF', error: 'not turned on' } });
  const runId = await home.start('far');
  assert.deepEqual([home.step(runId, 'a').state, home.step(runId, 'a').error.code], ['failed', 'PIPELINE_SCRIPTS_OFF']);
});

test('offline: skip, the link drops while the script runs there: one lost poll only waits; after OFFLINE_SKIP_AFTER_MS of failed polls the step is skipped (phase running); the work there is cancelled once the relay is back; a late result changes nothing', async () => {
  const { clock, home, box, link, registry } = pair({ texts: [farText('far', { offline: 'skip' })] });
  const runId = await home.start('far');
  assert.equal(home.step(runId, 'a').state, 'running');
  const ticket = box.runner.last();
  assert.ok(ticket, 'it runs there');
  await clock.tick(5_000, home, box);
  const lastGood = new Date(clock.now()).toISOString();
  link.down = true;
  await clock.tick(10_000, home, box);
  let a = home.step(runId, 'a');
  assert.equal(a.state, 'running', 'one lost poll is not enough');
  assert.match(a.waitReason, /relay "build-box" does not answer/);
  // The first poll at or past the mark (polls come at most every 30 s).
  await clock.tick(OFFLINE_SKIP_AFTER_MS + 30_000, home, box);
  a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code, a.error.relay, a.error.phase], ['skipped', RELAY_OFFLINE_CODE, 'build-box', 'running']);
  assert.equal(a.error.lastSeenAt, lastGood, 'the last good call to it, later than the pairing\'s stored time');
  assert.equal(home.step(runId, 'b').state, 'skipped');
  assert.equal(home.engine.readRun(runId).run.state, 'succeeded', 'the caller does not wait');
  assert.equal(ticket.killed, null, 'nothing reached it yet');
  const before = link.calls.length;
  await clock.tick(60_000, home, box);
  assert.equal(link.calls.slice(before).filter((call) => call.op === 'status').length, 0, 'no more polls');
  // The relay answers again: its online edge sends the cancel at once, and the step's record of it goes.
  link.down = false;
  registry.cameOnline();
  await flush(home.engine);
  await flush(box.engine);
  assert.equal(ticket.killed, 'cancelled');
  assert.ok(link.calls.some((call) => call.op === 'cancel' && !call.down));
  assert.equal(JSON.parse(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(a.id).handler_json).cancelThere, undefined);
  // A late result there changes nothing here.
  await clock.tick(60_000, home, box);
  assert.deepEqual([home.step(runId, 'a').state, home.step(runId, 'a').outputs], ['skipped', null]);
});

test('offline: skip while running: a pairing the health loop already reads offline skips at the first failed poll', async () => {
  const { clock, home, box, link, target } = pair({ texts: [farText('far', { offline: 'skip' })] });
  const runId = await home.start('far');
  link.down = true;
  target.lastStatus = 'offline';
  await clock.tick(5_000, home, box);
  assert.deepEqual([home.step(runId, 'a').state, home.step(runId, 'a').error.phase], ['skipped', 'running']);
});

test('the cancel of a skipped step survives a restart: kept in the step\'s state and sent once the relay answers', async () => {
  const { clock, home, box, link, registry } = pair({ texts: [farText('far', { offline: 'skip' })] });
  // The start reaches build-box, then the link drops before its answer: an unclear start, skipped and never started again.
  link.afterStart = () => { link.down = true; throw offlineError(); };
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.phase], ['skipped', 'start']);
  const ticket = box.runner.last();
  assert.ok(ticket && ticket.killed === null, 'the cancel tried at once did not get through');
  const cancel = JSON.parse(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(a.id).handler_json).cancelThere;
  assert.deepEqual([cancel.kind, cancel.relay, cancel.runId, cancel.stepId, cancel.attempt], ['script', 'build-box', runId, a.id, 1]);
  // Home restarts before build-box answers again: the cancel is read back from the step.
  home.scripts.close();
  home.rebuildScripts();
  await flush(home.engine);
  link.down = false;
  registry.cameOnline();
  await flush(home.engine);
  await flush(box.engine);
  assert.equal(ticket.killed, 'cancelled');
  assert.equal(box.runner.calls.length, 1, 'the attempt was started once');
  assert.equal(JSON.parse(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(a.id).handler_json).cancelThere, undefined);
  void clock;
});

test('without offline (fail) too: a start that got no answer fails, keeps its cancel in the step across a restart and sends it once when the relay answers', async () => {
  const { clock, home, box, link, registry } = pair({ texts: [farText('far')] });
  link.afterStart = () => { link.down = true; throw offlineError(); };
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  assert.deepEqual([a.state, a.error.code], ['failed', 'script_relay']);
  const ticket = box.runner.last();
  assert.ok(ticket && ticket.killed === null, 'it runs there; the cancel did not get through yet');
  const kept = () => JSON.parse(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(a.id).handler_json).cancelThere;
  const cancel = kept();
  assert.deepEqual([cancel.kind, cancel.relay, cancel.runId, cancel.stepId, cancel.attempt], ['script', 'build-box', runId, a.id, 1]);
  assert.equal(cancel.since, new Date(clock.now()).toISOString());
  home.scripts.close();
  home.rebuildScripts();
  await flush(home.engine);
  link.down = false;
  registry.cameOnline();
  await flush(home.engine);
  await flush(box.engine);
  assert.equal(ticket.killed, 'cancelled');
  assert.equal(link.calls.filter((call) => call.op === 'cancel' && !call.down).length, 1, 'sent once');
  assert.equal(kept(), undefined);
  await clock.tick(10 * 60_000, home, box);
  assert.equal(link.calls.filter((call) => call.op === 'cancel' && !call.down).length, 1, 'and never again');
});

test('the cancel there is in the step from its start on: an owner cancel while the relay is offline (PROBE-4c) and a step ended with no handler left (a crash here) reach it once after a restart here, then go', async () => {
  const { clock, home, box, link, registry } = pair({ texts: [farText('far'), farText('other')] });
  const cancelledRun = await home.start('far');
  const crashedRun = await home.start('other');
  const [cancelled, crashed] = [home.step(cancelledRun, 'a'), home.step(crashedRun, 'a')];
  const kept = (stepId) => JSON.parse(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(stepId).handler_json).cancelThere;
  assert.equal(home.step(cancelledRun, 'a').state, 'running');
  assert.deepEqual(kept(cancelled.id), { kind: 'script', relay: 'build-box', runId: cancelledRun, stepId: cancelled.id, attempt: 1 }, 'written with the start, before any end');
  const tickets = box.runner.calls.length;
  assert.equal(tickets, 2);
  link.down = true;
  home.engine.controlRun(cancelledRun, { action: 'cancel' });
  await flush(home.engine);
  assert.equal(home.step(cancelledRun, 'a').state, 'cancelled');
  assert.ok(Date.parse(kept(cancelled.id).since), 'the cancel that did not get through is kept with its time');
  home.db.prepare(`UPDATE pipeline_steps SET state = 'cancelled' WHERE id = ?`).run(crashed.id);
  home.db.prepare(`UPDATE pipeline_runs SET state = 'cancelled' WHERE id = ?`).run(crashedRun);
  // The restart comes before build-box is back; a retry while it is down reaches nothing.
  home.scripts.close();
  home.rebuildScripts();
  await flush(home.engine);
  await clock.tick(5 * 60_000, home, box);
  const delivered = () => link.calls.filter((call) => call.op === 'cancel' && !call.down).map((call) => call.body.stepId).sort();
  assert.deepEqual(delivered(), []);
  assert.deepEqual([kept(cancelled.id)?.relay, kept(crashed.id)?.relay], ['build-box', 'build-box']);
  link.down = false;
  registry.cameOnline();
  await flush(home.engine);
  await flush(box.engine);
  assert.deepEqual(delivered(), [cancelled.id, crashed.id].sort(), 'each sent once');
  assert.deepEqual([kept(cancelled.id), kept(crashed.id)], [undefined, undefined]);
  await clock.tick(10 * 60_000, home, box);
  assert.deepEqual(delivered(), [cancelled.id, crashed.id].sort(), 'and never again');
});

test('a script there that ends leaves nothing to cancel: its record goes with the end', async () => {
  const { clock, home, box } = pair({ texts: [farText('far')] });
  const runId = await home.start('far');
  const a = home.step(runId, 'a');
  box.runner.last().end({ ok: true, outputs: { n: 3 } });
  await clock.tick(30_000, home, box);
  assert.equal(home.step(runId, 'a').state, 'succeeded');
  assert.equal(JSON.parse(home.db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?').get(a.id).handler_json).cancelThere, null);
});

test('a fanout item whose step is skipped as offline does not fail the join: it is listed in skipped', async () => {
  const text = lines(
    '---',
    'pipeline: many',
    'version: 1',
    'inputs:',
    '  - { name: ids, type: list, items: { type: text } }',
    'segments:',
    '  split:',
    '    type: fanout',
    '    inputs: { items: inputs.ids }',
    '  far:',
    '    type: script',
    '    relay: build-box',
    '    offline: skip',
    '    inputs: { id: split.item }',
    '    command: ["make", "{{inputs.id}}"]',
    '    outputs: [{ name: n, type: number }]',
    '  collect:',
    '    type: join',
    '    fanout: split',
    '    inputs: { ns: far.n }',
    '---',
    '',
  );
  const { home, link } = pair({ texts: [text] });
  link.down = true;
  const answer = home.engine.trigger({ pipeline: 'many', source: MANUAL, inputs: { ids: ['x', 'y'] } });
  await flush(home.engine);
  const { run } = home.engine.readRun(answer.runId);
  assert.equal(run.state, 'succeeded');
  assert.deepEqual(home.step(answer.runId, 'collect').outputs, { ns: [], dropped: [], skipped: [0, 1] });
});

test('a run output read from a segment skipped as offline is left out, optional or required: the run succeeds', async () => {
  const withOutput = (required) => farText(required ? 'need' : 'may', { offline: 'skip' })
    .replace('version: 1\n', `version: 1\noutputs:\n  - { name: n, type: number, from: a.n${required ? '' : ', required: false'} }\n`);
  const { home, link } = pair({ texts: [withOutput(false), withOutput(true)] });
  link.down = true;
  const may = home.engine.readRun(await home.start('may')).run;
  assert.deepEqual([may.state, may.outputs], ['succeeded', {}]);
  const need = home.engine.readRun(await home.start('need')).run;
  assert.deepEqual([need.state, need.outputs], ['succeeded', {}]);
});

test('without offline, a drop mid-run keeps the step waiting and polling as before', async () => {
  const { clock, home, box, link } = pair({ texts: [farText('far')] });
  const runId = await home.start('far');
  link.down = true;
  await clock.tick(5_000 + 2 * OFFLINE_SKIP_AFTER_MS, home, box);
  const a = home.step(runId, 'a');
  assert.equal(a.state, 'running');
  assert.match(a.waitReason, /does not answer/);
});

test('later cancels: tried at once, again every 5 minutes and on the online edge, kept for 24 h at most; a refusal stays as well', async () => {
  const clock = fakeClock();
  const listeners = new Set();
  const registry = { resolve: (name) => ({ relay: { name } }), onOnline: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
  const later = createLaterCancels({ registry, timers: clock.timers, now: clock.now, logger: QUIET });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  let down = true;
  let refused = true;
  const sent = [];
  const done = [];
  later.add('k1', 'build-box', async () => { sent.push('k1'); if (down) throw offlineError(); }, { onDone: () => done.push('k1') });
  later.add('k2', 'build-box', async () => { sent.push('k2'); if (refused) throw Object.assign(new Error('gone'), { status: 404 }); }, { onDone: () => done.push('k2') });
  await settle();
  assert.deepEqual(later.pending().sort(), ['k1', 'k2'], 'a failed cancel stays, offline or refused');
  assert.equal(later.waitsFor('BUILD-BOX'), true);
  await clock.tick(5 * 60_000);
  await settle();
  assert.deepEqual([sent.filter((key) => key === 'k1').length, sent.filter((key) => key === 'k2').length], [2, 2], 'both tried again after 5 minutes');
  assert.deepEqual(later.pending().sort(), ['k1', 'k2']);
  down = false;
  refused = false;
  for (const fn of listeners) fn({ name: 'build-box' });
  await settle();
  assert.deepEqual(later.pending(), []);
  assert.deepEqual(done.sort(), ['k1', 'k2'], 'each record is cleared once it is through');
  // One that never gets through is given up 24 h after it was kept (`since`: its step's record).
  let tries = 0;
  later.add('k3', 'build-box', async () => { tries += 1; throw offlineError(); }, { since: clock.now() - 23 * 60 * 60_000 });
  for (let step = 0; step < 13; step += 1) {
    await clock.tick(5 * 60_000);
    await settle();
  }
  assert.deepEqual(later.pending(), []);
  assert.ok(tries >= 11 && tries <= 13, `about every 5 minutes (${tries})`);
  later.close();
});

test('later cancels: the caps, 24 h after since and 500 at once (the oldest goes at the cap); the skip of a running step waits three of the longest poll gaps', async () => {
  assert.deepEqual([RELAY_OFFLINE_LIMITS.cancelKeepMs, RELAY_OFFLINE_LIMITS.cancelsMax, RELAY_OFFLINE_LIMITS.cancelRetryMs], [24 * 60 * 60_000, 500, 5 * 60_000]);
  assert.equal(OFFLINE_SKIP_AFTER_MS, 3 * PIPELINE_SCRIPT_LIMITS.pollMaxMs);
  assert.equal(offlineSkipAfterMs(10_000), 30_000);
  const clock = fakeClock();
  const registry = { resolve: (name) => ({ relay: { name } }), onOnline: () => () => {} };
  const later = createLaterCancels({ registry, timers: clock.timers, now: clock.now, logger: QUIET });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const done = [];
  const never = async () => { throw offlineError(); };
  // Kept 23 h 58 min ago: still tried now; at the next try (5 min on) it is past 24 h and given up.
  later.add('old', 'build-box', never, { since: clock.now() - (24 * 60 - 2) * 60_000, onDone: () => done.push('old') });
  await settle();
  assert.deepEqual([later.pending(), done], [['old'], []], 'within 24 h it stays');
  await clock.tick(5 * 60_000);
  await settle();
  assert.deepEqual([later.pending(), done], [[], ['old']], 'past 24 h it goes, its record cleared');
  // 500 kept at once; the 501st finishes the oldest (its record cleared), the rest stay.
  for (let i = 0; i < 500; i += 1) later.add(`k${i}`, 'build-box', never, { onDone: () => done.push(`k${i}`) });
  await settle();
  assert.equal(later.pending().length, 500);
  later.add('k500', 'build-box', never, { onDone: () => done.push('k500') });
  await settle();
  assert.equal(later.pending().length, 500);
  assert.deepEqual([later.pending()[0], later.pending().at(-1), done.at(-1)], ['k1', 'k500', 'k0']);
  later.add('k1', 'build-box', never);
  assert.equal(later.pending().length, 500, 'the same key again replaces itself, nothing else goes');
  later.close();
});

test('relay states for conditions: this relay is online; an unknown name is not known (offline); a fresh online pairing needs no probe; else one probe of at most 3 s, kept 10 s and shared', async () => {
  const clock = fakeClock();
  const asked = [];
  const box = { id: 'rr_b', name: 'build-box', lastStatus: 'unknown', lastSeenAt: LAST_SEEN };
  const registry = {
    resolve: (name) => (name.toLowerCase() === 'build-box' ? { relay: box } : name === 'inbound' ? { relay: { id: 'rr_i', inboundOnly: true } } : { error: 'unknown' }),
    check: async (id, { timeoutMs }) => { asked.push([id, timeoutMs]); return { ...box, lastStatus: 'online', lastSeenAt: new Date(clock.now()).toISOString() }; },
  };
  const seen = createRelaySeen({ now: clock.now });
  const states = createRelayStates({ registry, seen, selfName: () => 'relay-a', now: clock.now });
  assert.equal((await states.stateOf('this')).online, true);
  assert.equal((await states.stateOf('Relay-A')).online, true, 'its own name, any case');
  assert.deepEqual(await states.stateOf('nope'), { known: false, online: false, relay: 'nope', lastSeenAt: null });
  assert.equal((await states.stateOf('inbound')).known, false);
  const many = await Promise.all(Array.from({ length: 50 }, () => states.stateOf('BUILD-BOX')));
  assert.ok(many.every((state) => state.online === true && state.probed === true), 'a probe says so');
  assert.deepEqual(asked, [['rr_b', 3000]], '50 branches at once, one probe');
  await clock.tick(5_000);
  await states.stateOf('build-box');
  assert.equal(asked.length, 1, 'kept 10 s');
  // A good call 2 s ago and an online status: fresh, no probe.
  await clock.tick(20_000);
  box.lastStatus = 'online';
  seen.note('build-box');
  await clock.tick(2_000);
  const fresh = await states.stateOf('build-box');
  assert.deepEqual([fresh.online, fresh.probed], [true, undefined], 'fresh: no probe');
  assert.equal(asked.length, 1);
  // Stale: probed again; a probe that throws reads offline.
  await clock.tick(20_000);
  registry.check = async () => { throw offlineError(); };
  assert.equal((await states.stateOf('build-box')).online, false);
  const map = await states.statesOf(['build-box', 'this', 'build-box']);
  assert.deepEqual([...map.keys()], ['build-box', 'this']);
});

test('the save check: offline is fail or skip, and only on a segment that runs on a paired relay', () => {
  const problems = (text) => validatePipelineText(text).problems.map((problem) => problem.code);
  assert.deepEqual(problems(farText('far', { offline: 'skip' })), []);
  assert.deepEqual(problems(farText('far', { offline: 'fail' })), []);
  assert.deepEqual(problems(farText('far', { offline: 'maybe' })), ['property_value']);
  const local = farText('far', { offline: 'skip' }).replace('    relay: build-box\n', '');
  assert.deepEqual(problems(local), ['offline_without_relay']);
  assert.deepEqual(problems(farText('far', { offline: 'skip' }).replace('relay: build-box', 'relay: this')), ['offline_without_relay']);
  // The pipeline's executor relay counts for a script.
  const viaExecutor = local.replace('version: 1\n', 'version: 1\nexecutor:\n  relay: build-box\n');
  assert.deepEqual(problems(viaExecutor), []);
  assert.equal(segmentRelayName(validatePipelineText(viaExecutor).model, 'a'), 'build-box');
  assert.equal(segmentRelayName(validatePipelineText(viaExecutor).model, 'missing'), '');
  // The relay's own name is this relay too: the save check of the pairings says so, with its line.
  const check = createRelayNameCheck({ selfName: () => 'home' });
  const own = farText('far', { offline: 'skip' }).replace('relay: build-box', 'relay: HOME');
  const found = check({ model: validatePipelineText(own).model, text: own });
  assert.deepEqual(found.problems.map((problem) => [problem.code, problem.line]), [['offline_without_relay', 8]]);
  assert.deepEqual(check({ model: validatePipelineText(farText('far', { offline: 'skip' })).model, text: '' }).problems, []);
});

test('a save through the service: an offline problem of the pairings check keeps a draft, refuses an active save', () => {
  const db = new Database(':memory:');
  applySchema(db);
  const service = createPipelineService({ db, selfRelayId: 'relay-a', logger: QUIET, relayCheck: createRelayNameCheck({ selfName: () => 'home' }) });
  const own = farText('far', { offline: 'skip' }).replace('relay: build-box', 'relay: home');
  assert.throws(() => service.create(OWNER, { text: own, state: 'active' }), /offline applies only/);
  const draft = service.create(OWNER, { text: own, state: 'draft' });
  assert.deepEqual(service.read(draft.pipelineId).problems.map((problem) => problem.code), ['offline_without_relay']);
});

