// The storage hold as the relay wires it (storage-hold.mjs): the thresholds
// through to isHeld(), what a held relay refuses and keeps, the check route
// behind "Check now and resume", the 503 for a write that meets a storage
// error, the timer guard, the last-resort net, the stop of a start on a
// failing migration, and the resume order. Real express and a scratch
// SQLite database; statfs and the clock are fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import Database from 'better-sqlite3';
import http from 'node:http';
import express from 'express';

import { applySchema } from '../db-schema.mjs';
import { tagPrincipal } from './relay-principal.mjs';
import { HOLD_BELOW_BYTES, RESUME_AT_BYTES, guardedDb } from './storage-health-service.mjs';
import { fakeClock, fakeStatfs, scratchDataDir, sqliteError, withStorageFaults } from './storage-fault-test-harness.mjs';
import { STORAGE_HOLD_CHECK_PATH, STORAGE_HOLD_CODE, createStorageHold, isNewWorkRequest } from './storage-hold.mjs';
import { listenOnFetchablePort } from '../../tests/helpers/fetchable-port.mjs';

const GiB = 1024 ** 3;
const quietLogger = () => {
  const lines = [];
  const push = (level) => (line) => lines.push({ level, line: String(line) });
  return { lines, log: push('log'), warn: push('warn'), error: push('error') };
};

// `fsFor(dir, statfs)`: the fs the hold reads, for a tmp/ that leads elsewhere.
function setup({ free = 100 * GiB, fsFor = null } = {}) {
  const scratch = scratchDataDir();
  const clock = fakeClock();
  const statfs = fakeStatfs(free);
  const logger = quietLogger();
  const raw = scratch.keep(new Database(path.join(scratch.dir, 'oar.db')));
  raw.pragma('synchronous = OFF');
  applySchema(raw);
  const faults = withStorageFaults(raw, [], { clock: clock.now });
  const db = guardedDb(raw);
  const proc = new EventEmitter();
  const exits = [];
  const stderr = [];
  const released = [];
  const hold = createStorageHold({
    db,
    dataDir: scratch.dir,
    logger,
    clock: clock.now,
    processImpl: proc,
    exit: (code) => exits.push(code),
    writeStderr: (text) => stderr.push(text),
    release: () => released.push(1),
    stopCode: 78,
    health: { fsImpl: fsFor ? fsFor(scratch.dir, statfs) : statfs, timers: clock.timers },
  });
  return {
    db, faults, hold, clock, statfs, logger, proc, exits, stderr, released, dir: scratch.dir,
    cleanup: () => { hold.stop(); scratch.cleanup(); },
  };
}

// A relay-shaped app: auth tags the principal from a test header (`none`:
// not signed in, 401), the hold mounts before the routes, the 503 mapper after them.
async function withApp(hold, routes, fn) {
  const app = express();
  app.use(express.json());
  const auth = (req, res, next) => {
    const kind = String(req.headers['x-test-principal'] || 'owner');
    if (kind === 'none') return res.status(401).json({ error: 'unauthorized' });
    tagPrincipal(req, kind === 'cli' ? { kind: 'agent', agentKind: 'c' } : kind === 'agent' ? { kind: 'agent', agentKind: 's', conversationId: 'conv-fixture-a' } : { kind });
    next();
  };
  hold.mount(app, { auth });
  routes(app, auth);
  app.use(hold.storageErrorMiddleware);
  const server = http.createServer(app);
  await listenOnFetchablePort(server, '127.0.0.1');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, principal = 'owner') => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Test-Principal': principal },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: response.status, body: json, retryAfter: response.headers.get('retry-after'), cache: response.headers.get('cache-control'), nosniff: response.headers.get('x-content-type-options') };
  };
  try {
    return await fn(call);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const ok = (_req, res) => res.json({ ok: true });
function relayRoutes(app, auth) {
  app.post('/api/message', auth, ok);
  app.post('/api/conversation/bootstrap', auth, ok);
  app.post('/api/upload', auth, ok);
  app.post('/api/pipelines/:id/runs', auth, ok);
  app.get('/api/pending', auth, ok);
  app.post('/api/requeue', auth, ok);
  app.post('/api/remote-relays/tool', auth, ok);
  app.post('/api/remote-pipelines/call', auth, ok);
  app.post('/api/pipelines/hooks/:hookId', ok);
  app.get('/api/conversations', auth, ok);
  app.get('/api/status', auth, ok);
  app.post('/api/relay-question/:id/answer', auth, ok);
  app.post('/api/conversation/:id/cancel-turn', auth, ok);
  app.post('/api/auth/session', auth, ok);
}

test('below 512 MiB free the relay holds; isHeld() says so; two good probes at 1 GiB or more resume it', () => {
  const t = setup();
  try {
    t.hold.startWith({});
    assert.equal(t.hold.isHeld(), false);
    t.statfs.set(HOLD_BELOW_BYTES); // exactly the threshold: not below it
    t.clock.advance(60_000);
    assert.equal(t.hold.isHeld(), false);
    t.statfs.set(HOLD_BELOW_BYTES - 1);
    t.clock.advance(60_000);
    assert.equal(t.hold.isHeld(), true);
    assert.equal(t.hold.state().cause, 'low-space');

    // Between the thresholds: the probe refuses, the hold stays.
    t.statfs.set(RESUME_AT_BYTES - 1);
    t.clock.advance(5 * 30_000);
    assert.equal(t.hold.isHeld(), true);

    t.statfs.set(RESUME_AT_BYTES);
    t.clock.advance(30_000);
    assert.equal(t.hold.isHeld(), true, 'one good probe is not enough');
    t.clock.advance(30_000);
    assert.equal(t.hold.isHeld(), false);
    assert.equal(t.hold.state(), null);
  } finally {
    t.cleanup();
  }
});

test('the first storage error from any statement holds the relay', () => {
  const t = setup();
  try {
    t.faults.add({ sql: 'INSERT INTO app_settings', times: 1 });
    assert.throws(() => t.db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('k', 'v', 'now')`).run(), { code: 'SQLITE_FULL' });
    assert.equal(t.hold.isHeld(), true);
    assert.equal(t.hold.state().cause, 'sqlite-full');
  } finally {
    t.cleanup();
  }
});

test('the preflight starts the relay in the hold when the probe write fails, and not otherwise', () => {
  const good = setup();
  try {
    assert.equal(good.hold.preflight().ok, true);
    assert.equal(good.hold.isHeld(), false);
  } finally {
    good.cleanup();
  }
  const bad = setup();
  try {
    bad.faults.add({ sql: 'app_settings', code: 'SQLITE_CANTOPEN' });
    assert.equal(bad.hold.preflight().ok, false);
    assert.equal(bad.hold.isHeld(), true);
    assert.equal(bad.hold.state().cause, 'preflight');
  } finally {
    bad.cleanup();
  }
});

test('while held: new work answers 503 RELAY_STORAGE_HOLD; reads, answers, stop and sign-in go on', async () => {
  const t = setup();
  try {
    await withApp(t.hold, relayRoutes, async (call) => {
      // Not held: everything passes.
      assert.equal((await call('POST', '/api/message', { text: 'hi' })).status, 200);
      assert.equal((await call('GET', '/api/pending')).status, 200);

      t.hold.noteError(sqliteError('SQLITE_FULL'), 'test');
      assert.equal(t.hold.isHeld(), true);
      for (const [method, url, body] of [
        ['POST', '/api/message', { text: 'hi' }],
        ['POST', '/api/conversation/bootstrap', {}],
        ['POST', '/api/upload', {}],
        ['POST', '/api/pipelines/pl_fixture/runs', {}],
        ['GET', '/api/pending', undefined],
        ['POST', '/api/requeue', { messageId: 'm1' }],
        ['POST', '/api/remote-relays/tool', { action: 'send', args: {} }],
        ['POST', '/api/remote-relays/tool', { action: 'create_session', args: {} }],
        ['POST', '/api/remote-relays/tool', { action: 'subscribe', args: {} }],
        ['POST', '/api/remote-pipelines/call', { action: 'run_pipeline', args: {} }],
        ['POST', '/api/pipelines/hooks/hook_fixture', {}],
      ]) {
        const answer = await call(method, url, body);
        assert.equal(answer.status, 503, `${method} ${url} ${body?.action || ''}`);
        // Only that it holds: the cause and the folder are for the log and /api/status.
        assert.deepEqual(Object.keys(answer.body).sort(), ['code', 'error', 'message', 'retryAfter']);
        assert.equal(answer.body.error, STORAGE_HOLD_CODE);
        assert.equal(answer.body.code, STORAGE_HOLD_CODE);
        assert.match(answer.body.message, /storage is on hold/);
        assert.equal(answer.retryAfter, '30');
        assert.deepEqual([answer.cache, answer.nosniff], ['no-store', 'nosniff'], 'the 503 is never cached or sniffed');
      }
      // Not signed in: 401 as always, never word of the hold.
      for (const url of ['/api/message', '/api/remote-pipelines/call']) {
        const stranger = await call('POST', url, { action: 'run_pipeline' }, 'none');
        assert.deepEqual([stranger.status, stranger.body], [401, { error: 'unauthorized' }], url);
      }
      for (const [method, url, body] of [
        ['GET', '/api/conversations', undefined],
        ['GET', '/api/status', undefined],
        ['POST', '/api/remote-relays/tool', { action: 'read_session', args: {} }],
        // A paired relay's pipeline reads, stops and step results go on, like the local routes.
        ['POST', '/api/remote-pipelines/call', { action: 'read_run', args: {} }],
        ['POST', '/api/remote-pipelines/call', { action: 'control_run', args: {} }],
        ['POST', '/api/remote-pipelines/call', { action: 'step_result', args: {} }],
        ['POST', '/api/relay-question/q1/answer', { answer: 'yes' }],
        ['POST', '/api/conversation/c1/cancel-turn', {}],
        ['POST', '/api/auth/session', {}],
      ]) {
        assert.equal((await call(method, url, body)).status, 200, `${method} ${url} is kept`);
      }
    });
  } finally {
    t.cleanup();
  }
});

test('isNewWorkRequest: a billing switch is new work only with a message; trailing slashes count', () => {
  assert.equal(isNewWorkRequest({ method: 'POST', path: '/api/conversation/c1/billing', body: { to: 'claude' } }), false);
  assert.equal(isNewWorkRequest({ method: 'POST', path: '/api/conversation/c1/billing', body: { to: 'claude', message: { text: 'x' } } }), true);
  assert.equal(isNewWorkRequest({ method: 'POST', path: '/api/message/', body: {} }), true);
  assert.equal(isNewWorkRequest({ method: 'GET', path: '/api/message', body: {} }), false);
});

test('"Check now and resume": resumes only on a passing probe, for the person or the oar command', async () => {
  const t = setup();
  try {
    const order = [];
    t.hold.startWith({
      recover: () => order.push('recover'),
      flushEvents: () => order.push('flushEvents'),
      tickSchedules: () => order.push('tickSchedules'),
      pokePipelines: () => order.push('pokePipelines'),
      wakeQueue: () => order.push('wakeQueue'),
      announce: () => order.push('announce'),
    });
    await withApp(t.hold, relayRoutes, async (call) => {
      const notHeld = await call('POST', STORAGE_HOLD_CHECK_PATH, {});
      assert.deepEqual(notHeld.body, { ok: true, held: false, resumed: false, hold: null });

      t.statfs.set(HOLD_BELOW_BYTES - 1);
      t.hold.service.checkFreeSpace();
      assert.equal(t.hold.isHeld(), true);
      assert.equal((await call('POST', STORAGE_HOLD_CHECK_PATH, {}, 'agent')).status, 403, 'a session\'s agent token may not');

      const failing = await call('POST', STORAGE_HOLD_CHECK_PATH, {});
      assert.equal(failing.status, 503);
      assert.equal(failing.body.resumed, false);
      assert.equal(failing.body.reason, 'low-space');
      assert.equal(failing.body.code, STORAGE_HOLD_CODE);
      assert.equal(t.hold.isHeld(), true);
      assert.deepEqual(order, []);

      t.statfs.set(RESUME_AT_BYTES);
      const passing = await call('POST', STORAGE_HOLD_CHECK_PATH, {}, 'cli');
      assert.equal(passing.status, 200);
      assert.equal(passing.body.resumed, true);
      assert.equal(passing.body.hold, null);
      assert.equal(t.hold.isHeld(), false);
      assert.deepEqual(order, ['recover', 'flushEvents', 'tickSchedules', 'pokePipelines', 'wakeQueue', 'announce'], 'the resume order');
      assert.equal((await call('POST', '/api/message', { text: 'hi' })).status, 200, 'new work again');
    });
  } finally {
    t.cleanup();
  }
});

test('a tmp/ linked to a volume with less room: the resume tells that room, and a stopped start names that volume', () => {
  const target = '/mnt/scratch-disk/oar-tmp';
  const targetFree = fakeStatfs(RESUME_AT_BYTES + 7 * 1024 * 1024);
  const t = setup({
    fsFor: (dir, statfs) => ({
      realpathSync: (at) => {
        if (at === path.join(dir, 'tmp')) return target;
        throw Object.assign(new Error('no such folder'), { code: 'ENOENT' });
      },
      statfsSync: (at) => (at === target ? targetFree : statfs).statfsSync(at),
    }),
  });
  try {
    const emitted = [];
    t.hold.startWith({}, { emit: (name, payload) => emitted.push(payload) });
    t.hold.service.noteError(sqliteError('SQLITE_FULL'), 'a write');
    assert.equal(t.hold.service.checkNow().resumed, true);
    assert.equal(emitted.at(-1).resumed.freeBytes, RESUME_AT_BYTES + 7 * 1024 * 1024, 'the room of tmp/\'s volume, not the data folder\'s');

    assert.equal(t.hold.stopStartOnStorageError(sqliteError('SQLITE_FULL'), 'the schema migration'), true);
    const errors = t.logger.lines.filter(({ level }) => level === 'error');
    assert.match(errors.at(-1).line, new RegExp(`\\(${Math.floor(RESUME_AT_BYTES / (1024 * 1024)) + 7} MB free on the volume of ${target}\\)`));
  } finally {
    t.cleanup();
  }
});

test('a resume before the steps exist (a held boot) runs them once they are handed in; a failing step does not stop the next', () => {
  const t = setup({ free: HOLD_BELOW_BYTES - 1 });
  try {
    t.hold.preflight();
    assert.equal(t.hold.isHeld(), true);
    t.statfs.set(RESUME_AT_BYTES);
    assert.equal(t.hold.service.checkNow().resumed, true);
    const order = [];
    t.hold.startWith({
      recover: () => { order.push('recover'); throw new Error('boom'); },
      wakeQueue: () => order.push('wakeQueue'),
    });
    assert.deepEqual(order, ['recover', 'wakeQueue']);
    assert.ok(t.logger.lines.some(({ line }) => /resume step recover failed: boom/.test(line)));
  } finally {
    t.cleanup();
  }
});

test('a route whose write meets a storage error answers 503 with retryAfter and holds the relay', async () => {
  const t = setup();
  try {
    const routes = (app, auth) => {
      app.post('/api/response', auth, async () => { throw sqliteError('SQLITE_FULL'); });
      app.post('/api/other', auth, async () => { throw new Error('not the disk'); });
    };
    await withApp(t.hold, routes, async (call) => {
      const other = await call('POST', '/api/other', {});
      assert.equal(other.status, 500);
      assert.equal(t.hold.isHeld(), false);
      const answer = await call('POST', '/api/response', { messageId: 'm1' });
      assert.equal(answer.status, 503);
      assert.equal(answer.body.code, STORAGE_HOLD_CODE);
      assert.equal(answer.body.retryAfter, 30);
      assert.ok(!JSON.stringify(answer.body).includes(path.basename(t.dir)), 'no folder in the answer');
      assert.equal(t.hold.isHeld(), true);
    });
  } finally {
    t.cleanup();
  }
});

test('guard(): waits while held, holds on a storage throw or rejection, logs another error once a minute, never throws', async () => {
  const t = setup();
  try {
    let runs = 0;
    const tick = t.hold.guard('the test sweep', () => { runs += 1; throw new Error('flaky'); });
    tick();
    tick();
    assert.equal(runs, 2);
    assert.equal(t.logger.lines.filter(({ line }) => /the test sweep failed: flaky/.test(line)).length, 1, 'once a minute');
    t.clock.advance(60_000);
    tick();
    assert.equal(t.logger.lines.filter(({ line }) => /the test sweep failed: flaky/.test(line)).length, 2);
    assert.equal(t.hold.isHeld(), false);

    await t.hold.guard('the async sweep', async () => { throw sqliteError('SQLITE_IOERR_WRITE'); })();
    assert.equal(t.hold.isHeld(), true);
    assert.equal(t.hold.state().cause, 'sqlite-ioerr');
    tick();
    assert.equal(runs, 3, 'not run while held');
  } finally {
    t.cleanup();
  }
});

test('the last-resort net, before the relay listens: a storage error stops the start (one line, lock let go, 78)', () => {
  const t = setup();
  try {
    t.proc.emit('uncaughtException', sqliteError('SQLITE_FULL'), 'unhandledRejection');
    assert.deepEqual(t.exits, [78]);
    assert.deepEqual(t.released, [1]);
    assert.equal(t.hold.isHeld(), false, 'no hold: there is no relay to hold');
    const errors = t.logger.lines.filter(({ level }) => level === 'error');
    assert.equal(errors.length, 1);
    assert.match(errors[0].line, /Not starting: the start \(unhandledRejection\) failed with SQLITE_FULL/);
  } finally {
    t.cleanup();
  }
});

test('the last-resort net, once armed: an uncaught storage error holds the relay and does not exit; any other exits 1', () => {
  const t = setup();
  try {
    t.hold.armNet();
    t.proc.emit('uncaughtException', sqliteError('SQLITE_FULL'), 'unhandledRejection');
    assert.equal(t.hold.isHeld(), true);
    assert.deepEqual(t.exits, []);
    t.proc.emit('uncaughtException', new TypeError('a bug'), 'uncaughtException');
    assert.deepEqual(t.exits, [1]);
    assert.match(t.stderr.join(''), /uncaughtException: TypeError: a bug/);
  } finally {
    t.cleanup();
  }
  assert.equal(t.proc.listenerCount('uncaughtException'), 0, 'stop() takes the net off');
});

test('a storage error in the migration stops the start with 78 after releasing the lock; any other is not its business', () => {
  const t = setup();
  try {
    assert.equal(t.hold.stopStartOnStorageError(new Error('syntax'), 'the schema migration'), false);
    assert.deepEqual(t.exits, []);
    assert.equal(t.hold.stopStartOnStorageError(sqliteError('SQLITE_FULL'), 'the schema migration'), true);
    assert.deepEqual(t.released, [1]);
    assert.deepEqual(t.exits, [78]);
    const errors = t.logger.lines.filter(({ level }) => level === 'error');
    assert.equal(errors.length, 1);
    assert.match(errors[0].line, /Not starting: the schema migration failed with SQLITE_FULL .* on the volume of /);
  } finally {
    t.cleanup();
  }
});

// ─── the maintenance hold (relay-maintenance-hold.mjs), kept beside the storage hold ───

test('the maintenance hold: schedules and other runs wait, the holder\'s run goes on, and its end starts what waited', () => {
  const t = setup();
  try {
    const order = [];
    const emitted = [];
    t.hold.startWith({
      recover: () => order.push('recover'),
      tickSchedules: () => order.push('tickSchedules'),
      pokePipelines: () => order.push('pokePipelines'),
      wakeQueue: () => order.push('wakeQueue'),
      announce: () => order.push('announce'),
    }, { emit: (event, payload) => emitted.push([event, payload]) });
    assert.equal(t.hold.holdsNewWork(), false);
    assert.equal(t.hold.holdsRun('run_fixture_a'), false);

    const begun = t.hold.maintenance.begin({ runId: 'run_fixture_a', pipeline: 'night-maintenance', seq: 7, waitMs: 60_000 });
    assert.equal(begun.ok, true);
    assert.equal(t.hold.isHeld(), false, 'not the storage hold: no request is refused');
    assert.equal(t.hold.holdsNewWork(), true, 'no schedule fires');
    assert.equal(t.hold.holdsRun('run_fixture_b'), true, 'no step of another run starts');
    assert.equal(t.hold.holdsRun('run_fixture_a'), false, 'the run that holds the relay goes on');
    assert.equal(t.hold.holdsRun(undefined), false, 'only the storage hold stops the engine as a whole');
    assert.deepEqual(order, []);
    const shown = emitted.filter(([event]) => event === 'relay_maintenance_hold');
    assert.equal(shown.length, 1);
    assert.equal(shown[0][1].held, true);
    assert.deepEqual(shown[0][1].hold.by, { pipeline: 'night-maintenance', run: 7 });
    assert.equal(JSON.stringify(emitted).includes(begun.holdId), false, 'the hold id goes to no page');

    assert.equal(t.hold.maintenance.release('owner'), true);
    assert.deepEqual(order, ['tickSchedules', 'pokePipelines', 'wakeQueue'], 'what waited starts: schedules due, the runs, the queue');
    assert.deepEqual(emitted.filter(([event]) => event === 'relay_maintenance_hold').at(-1)[1], { held: false, hold: null });
    assert.equal(t.hold.holdsNewWork(), false);
    assert.equal(t.hold.holdsRun('run_fixture_b'), false);
  } finally {
    t.cleanup();
  }
});

test('the maintenance hold under a storage hold: its end starts nothing; the storage hold\'s resume does', () => {
  const t = setup();
  try {
    const order = [];
    t.hold.startWith({ tickSchedules: () => order.push('tickSchedules'), pokePipelines: () => order.push('pokePipelines'), wakeQueue: () => order.push('wakeQueue') });
    t.hold.maintenance.begin({ runId: 'run_fixture_a', pipeline: 'night-maintenance', waitMs: 60_000 });
    t.statfs.set(HOLD_BELOW_BYTES - 1);
    t.clock.advance(60_000);
    assert.equal(t.hold.isHeld(), true);
    assert.equal(t.hold.holdsRun('run_fixture_a'), true, 'the storage hold stops the holder\'s run too');
    t.hold.maintenance.release('owner');
    assert.deepEqual(order, [], 'still on storage hold');
    assert.equal(t.hold.holdsNewWork(), true);
  } finally {
    t.cleanup();
  }
});

test('the maintenance hold\'s routes are mounted with the check route; a restart of the runtime holds nothing', async () => {
  const t = setup();
  try {
    const begun = t.hold.maintenance.begin({ runId: 'run_fixture_a', pipeline: 'night-maintenance', waitMs: 60_000 });
    await withApp(t.hold, relayRoutes, async (call) => {
      // While held for maintenance every request goes on as before.
      assert.equal((await call('POST', '/api/message', {})).status, 200);
      const refused = await call('POST', '/api/relay/maintenance-hold/release', {}, 'agent');
      assert.equal(refused.status, 403);
      const peer = await call('POST', '/api/relay/maintenance-hold/reboot', { hold_id: begun.holdId, dry_run: true }, 'peer');
      assert.equal(peer.status, 403);
      const early = await call('POST', '/api/relay/maintenance-hold/reboot', { hold_id: begun.holdId, dry_run: true });
      assert.equal(early.status, 409, 'not idle yet');
      const released = await call('POST', '/api/relay/maintenance-hold/release', {});
      assert.deepEqual(released.body, { ok: true, released: true, hold: null });
    });
    assert.equal(t.hold.maintenance.isHeld(), false);
  } finally {
    t.cleanup();
  }
  // The hold is in memory only: the next runtime starts without one.
  const next = setup();
  try {
    assert.equal(next.hold.maintenance.isHeld(), false);
    assert.equal(next.hold.holdsNewWork(), false);
  } finally {
    next.cleanup();
  }
});
