import test from 'node:test';
import assert from 'node:assert/strict';

import { PIPELINE_HOLDOVER_SUFFIX, PIPELINE_HOLDOVER_WAIT, createScriptHoldover } from './pipeline-script-holdover.mjs';

// The records on a disk in memory.
function memoryFs() {
  const files = new Map();
  const key = (file) => String(file).replaceAll('\\', '/');
  return {
    files,
    mkdirSync() {},
    writeFileSync: (file, data) => { files.set(key(file), String(data)); },
    readFileSync: (file) => {
      if (!files.has(key(file))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files.get(key(file));
    },
    rmSync: (file) => { files.delete(key(file)); },
    readdirSync: (dir) => {
      const names = [...files.keys()].filter((file) => file.startsWith(`${key(dir)}/`)).map((file) => file.slice(key(dir).length + 1));
      if (!names.length) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return names;
    },
  };
}

function setup({ disk = memoryFs(), procs = new Map(), killEnds = true, ...options } = {}) {
  const killed = [];
  const warnings = [];
  const holds = [];
  const released = [];
  const due = [];
  let freed = 0;
  const probe = {
    alive: (pid) => !!procs.get(pid)?.alive,
    startedAt: async (pid) => (procs.get(pid)?.alive ? procs.get(pid).at : null),
    killTree: async (pid) => {
      killed.push(pid);
      if (killEnds && procs.get(pid)) procs.get(pid).alive = false;
      return true;
    },
  };
  const resources = {
    hold: ({ holdId, resource }) => {
      holds.push([holdId, resource]);
      return { granted: resource !== 'busy-elsewhere' };
    },
    release: (id) => { released.push(id); return 1; },
  };
  const timers = {
    setTimeout: (fn, ms) => { const entry = { fn, ms, done: false }; due.push(entry); return entry; },
    clearTimeout: (entry) => { if (entry) entry.done = true; },
  };
  const holdover = createScriptHoldover({
    dataDir: '/data', resources, processProbe: probe, timers, pollMs: 30_000, onReleased: () => { freed += 1; },
    logger: { warn: (message) => warnings.push(message) }, fsImpl: disk, ...options,
  });
  const fire = () => {
    for (const entry of due.splice(0)) if (!entry.done) entry.fn();
  };
  return { holdover, disk, procs, killed, warnings, holds, released, due, fire, freed: () => freed };
}

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const ticketOf = (extra = {}) => ({
  id: 'peer:relay-a:stp_1', lineId: 'peer:relay-a:run_1:stp_1:1', relayId: 'relay-a', runId: 'run_1', stepId: 'stp_1', attempt: 1, needs: ['gpu'], ...extra,
});
const records = (disk) => [...disk.files.entries()].map(([file, data]) => [file.split('/').slice(-4).join('/'), JSON.parse(data)]);

test('a running ticket has a record with its start time; its end removes it; a ticket that never recorded leaves records alone', async () => {
  const one = setup();
  one.procs.set(41, { at: 't41', alive: true });
  const ticket = ticketOf();
  const started = { pid: 41 };
  ticket.handle = started;
  one.holdover.record(ticket, started);
  await settle();
  const [[file, record]] = records(one.disk);
  assert.match(file, /^pipelines\/peer-runs\/live\/[0-9a-f]{16}\.json$/);
  assert.deepEqual(record, {
    id: 'peer:relay-a:stp_1', lineId: 'peer:relay-a:run_1:stp_1:1', relayId: 'relay-a', runId: 'run_1', stepId: 'stp_1', attempt: 1, needs: ['gpu'], pid: 41, startedAt: 't41',
  });
  // A later ticket of the same step that never ran does not remove it.
  one.holdover.forget(ticketOf({ attempt: 2 }));
  assert.equal(one.disk.files.size, 1);
  one.holdover.forget(ticket);
  assert.equal(one.disk.files.size, 0);
  one.holdover.forget(ticket);
  // No pid, no record.
  one.holdover.record(ticketOf(), { pid: 0 });
  assert.equal(one.disk.files.size, 0);
});

test('two attempts of a step: the old one ending after the new one started removes only its own record; the new one is held over at boot', async () => {
  const one = setup();
  one.procs.set(41, { at: 't41', alive: true });
  one.procs.set(42, { at: 't42', alive: true });
  const old = ticketOf();
  old.handle = { pid: 41 };
  one.holdover.record(old, old.handle);
  const next = ticketOf({ lineId: 'peer:relay-a:run_1:stp_1:2', attempt: 2 });
  next.handle = { pid: 42 };
  one.holdover.record(next, next.handle);
  await settle();
  assert.equal(one.disk.files.size, 2);
  // The old attempt's process exits now, after the new one started.
  old.endedAt = 1;
  one.holdover.forget(old);
  assert.deepEqual(records(one.disk).map(([, record]) => [record.lineId, record.pid, record.startedAt]), [['peer:relay-a:run_1:stp_1:2', 42, 't42']]);
  one.procs.get(41).alive = false;

  const after = setup({ disk: one.disk, procs: one.procs });
  assert.equal(after.holdover.restore(), 1);
  assert.deepEqual(after.holds, [[`peer:relay-a:stp_1${PIPELINE_HOLDOVER_SUFFIX}`, 'gpu']]);
  assert.deepEqual(after.holdover.held(), ['peer:relay-a:stp_1']);
  await settle();
  assert.deepEqual([after.killed, after.released, after.disk.files.size], [[42], ['peer:relay-a:stp_1#restart'], 0]);
});

test('boot: two attempts of a step both still running: the step stays held until the last of them has ended', async () => {
  const before = setup();
  before.procs.set(41, { at: 't41', alive: true });
  before.procs.set(42, { at: 't42', alive: true });
  for (const [attempt, pid] of [[1, 41], [2, 42]]) {
    const ticket = ticketOf({ lineId: `peer:relay-a:run_1:stp_1:${attempt}`, attempt });
    ticket.handle = { pid };
    before.holdover.record(ticket, ticket.handle);
  }
  await settle();
  // Neither start time matches any more: nothing is ended, both are watched.
  before.procs.set(41, { at: 'another start', alive: true });
  before.procs.set(42, { at: 'another start', alive: true });

  const after = setup({ disk: before.disk, procs: before.procs });
  assert.equal(after.holdover.restore(), 2);
  await settle();
  after.procs.get(41).alive = false;
  after.fire();
  assert.deepEqual([after.released, after.holdover.held(), after.disk.files.size], [[], ['peer:relay-a:stp_1'], 1]);
  assert.equal(after.holdover.heldOver(ticketOf({ lineId: 'peer:relay-a:run_1:stp_1:3', attempt: 3 })), true);
  after.procs.get(42).alive = false;
  after.fire();
  assert.deepEqual([after.released, after.holdover.held(), after.disk.files.size], [['peer:relay-a:stp_1#restart'], [], 0]);
});

test('a ticket that ends before its start time is read leaves no record behind', async () => {
  const one = setup();
  one.procs.set(41, { at: 't41', alive: true });
  const ticket = ticketOf();
  const started = { pid: 41 };
  ticket.handle = started;
  one.holdover.record(ticket, started);
  ticket.endedAt = 1;
  one.holdover.forget(ticket);
  await settle();
  assert.equal(one.disk.files.size, 0);
});

test('boot: a record whose pid is gone, or that is not one, is removed and nothing is held', async () => {
  const before = setup();
  before.procs.set(41, { at: 't41', alive: true });
  const ticket = ticketOf();
  ticket.handle = { pid: 41 };
  before.holdover.record(ticket, ticket.handle);
  await settle();
  before.disk.files.set('/data/pipelines/peer-runs/live/junk.json', '{not json');
  before.disk.files.set('/data/pipelines/peer-runs/live/0000000000000000.json', JSON.stringify({ id: 'peer:relay-a:stp_9', pid: 7 }));
  before.procs.get(41).alive = false;

  const after = setup({ disk: before.disk, procs: before.procs });
  assert.equal(after.holdover.restore(), 0);
  assert.equal(after.disk.files.size, 0);
  assert.deepEqual([after.holds, after.killed, after.holdover.held()], [[], [], []]);
  // No records at all.
  assert.equal(setup().holdover.restore(), 0);
});

test('boot: a record whose pid and start time match: held at once, the tree ended, then released and its record removed', async () => {
  const before = setup();
  before.procs.set(41, { at: 't41', alive: true });
  const ticket = ticketOf();
  ticket.handle = { pid: 41 };
  before.holdover.record(ticket, ticket.handle);
  await settle();

  const after = setup({ disk: before.disk, procs: before.procs });
  assert.equal(after.holdover.restore(), 1);
  assert.deepEqual(after.holds, [[`peer:relay-a:stp_1${PIPELINE_HOLDOVER_SUFFIX}`, 'gpu']]);
  const next = ticketOf({ attempt: 2 });
  assert.equal(after.holdover.heldOver(next), true);
  assert.equal(next.waitReason, PIPELINE_HOLDOVER_WAIT);
  assert.equal(after.holdover.heldOver(ticketOf({ id: 'peer:relay-a:stp_2' })), false, 'another step is not held over');
  await settle();
  assert.deepEqual(after.killed, [41]);
  assert.deepEqual(after.released, ['peer:relay-a:stp_1#restart']);
  assert.equal(after.freed(), 1);
  assert.equal(after.disk.files.size, 0);
  assert.equal(after.holdover.heldOver(ticketOf({ attempt: 3 })), false);
});

test('boot: the pid now runs a process that started at another time: nothing is ended, the hold lasts until that pid ends', async () => {
  const before = setup();
  before.procs.set(41, { at: 't41', alive: true });
  const ticket = ticketOf();
  ticket.handle = { pid: 41 };
  before.holdover.record(ticket, ticket.handle);
  await settle();
  before.procs.set(41, { at: 'another start', alive: true });

  const after = setup({ disk: before.disk, procs: before.procs });
  assert.equal(after.holdover.restore(), 1);
  await settle();
  assert.deepEqual(after.killed, []);
  assert.match(after.warnings.join('\n'), /pid 41 not ended after the restart, it now belongs to a process that started at another time; held until it ends/);
  assert.deepEqual(after.holdover.held(), ['peer:relay-a:stp_1']);
  assert.deepEqual(after.due.map((entry) => entry.ms), [30_000]);
  after.fire();
  assert.deepEqual([after.released, after.holdover.held(), after.due.length], [[], ['peer:relay-a:stp_1'], 1], 'still alive: watched on');
  after.procs.get(41).alive = false;
  after.fire();
  assert.deepEqual(after.released, ['peer:relay-a:stp_1#restart']);
  assert.deepEqual(after.holdover.held(), []);
  assert.equal(after.disk.files.size, 0);
  assert.equal(after.freed(), 1);
});

test('boot: a record without a start time is never ended; another holder of the GPU is told; a shutdown keeps the record for the next boot', async () => {
  const disk = memoryFs();
  const procs = new Map([[41, { at: 't41', alive: true }]]);
  const before = setup({ disk, procs });
  const ticket = ticketOf({ needs: ['busy-elsewhere'] });
  const started = { pid: 41 };
  ticket.handle = started;
  before.holdover.record(ticket, started);
  // The relay ends before the start time is read: the record has none.
  const [[file]] = [...disk.files.entries()];
  disk.files.set(file, JSON.stringify({ ...JSON.parse(disk.files.get(file)), startedAt: null }));
  ticket.endedAt = 1;
  await settle();
  assert.equal(JSON.parse(disk.files.get(file)).startedAt, null);

  const after = setup({ disk, procs });
  assert.equal(after.holdover.restore(), 1);
  await settle();
  assert.deepEqual(after.killed, []);
  const told = after.warnings.join('\n');
  assert.match(told, /the busy-elsewhere is held by another step since the restart/);
  assert.match(told, /its start time cannot be confirmed; held until it ends/);
  after.holdover.close();
  assert.deepEqual([after.holdover.held(), after.released], [[], []]);
  assert.equal(after.due.every((entry) => entry.done), true);
  assert.equal(disk.files.size, 1, 'the next boot reads it again');
});

// A record written for pid 41 (start time t41) and a boot that reads it, the process still there.
async function bootWith41(options = {}, { startedAt } = {}) {
  const before = setup();
  before.procs.set(41, { at: 't41', alive: true });
  const ticket = ticketOf();
  ticket.handle = { pid: 41 };
  before.holdover.record(ticket, ticket.handle);
  await settle();
  if (startedAt !== undefined) {
    const [[file, data]] = [...before.disk.files.entries()];
    before.disk.files.set(file, JSON.stringify({ ...JSON.parse(data), startedAt }));
  }
  const after = setup({ disk: before.disk, procs: before.procs, ...options });
  assert.equal(after.holdover.restore(), 1);
  await settle();
  return after;
}

test('boot: an ended tree whose pid stays: looked at every exitPollMs for exitWaitMs, then every pollMs', async () => {
  const after = await bootWith41({ killEnds: false, exitWaitMs: 500, exitPollMs: 100 });
  assert.deepEqual(after.killed, [41]);
  const looks = [];
  for (let i = 0; i < 6; i += 1) {
    looks.push(after.due.at(-1).ms);
    after.fire();
  }
  assert.deepEqual(looks, [100, 100, 100, 100, 100, 30_000]);
  assert.deepEqual(after.holdover.held(), ['peer:relay-a:stp_1'], 'still alive: watched on');
});

test('boot: a record without a start time gets no quick looks, only the one every pollMs', async () => {
  const after = await bootWith41({ exitWaitMs: 500, exitPollMs: 100 }, { startedAt: null });
  assert.deepEqual(after.killed, []);
  assert.deepEqual(after.due.map((entry) => entry.ms), [30_000]);
});

test('exitPollMs 0: the quick looks come every 1 ms, never at once', async () => {
  const after = await bootWith41({ killEnds: false, exitWaitMs: 2, exitPollMs: 0 });
  const looks = [];
  for (let i = 0; i < 3; i += 1) {
    looks.push(after.due.at(-1).ms);
    after.fire();
  }
  assert.deepEqual(looks, [1, 1, 30_000]);
});
