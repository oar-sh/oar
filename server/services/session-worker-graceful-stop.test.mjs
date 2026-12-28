import assert from 'node:assert/strict';
import test from 'node:test';

import {
  STOP_WORKER_CONTROL_TYPE,
  configureSessionWorkerStop,
  currentWorkerStopGraceMs,
  stopSessionWorkerProcesses,
  stopSessionWorkersTogether,
} from './session-worker-stop-service.mjs';
import { DEFAULT_WORKER_STOP_GRACE_MS } from '../public/app/idle-worker-stop-setting.mjs';

// The grace period before the force path (SESSION-WORKER-GRACEFUL-STOP): a
// stub worker whose dispose takes `disposeMs` once it is asked to stop. The
// process list, the signals and Stop-Process are injected, so nothing real is
// signalled; the clock is the real one, with short times.

const PLATFORMS = ['linux', 'win32'];

function stubWorker(sid, pid, { disposeMs = 500, socket = true } = {}) {
  const worker = { sid, pid, alive: true, asked: 0, disposed: false, cut: false, events: [] };
  worker.requestStop = () => {
    worker.events.push('ask');
    if (!socket) return false;
    worker.asked += 1;
    const timer = setTimeout(() => {
      if (!worker.alive) return;
      worker.disposed = true;
      worker.alive = false;
      worker.events.push('disposed');
    }, disposeMs);
    timer.unref?.();
    return true;
  };
  worker.cut = false;
  worker.forceStop = (how) => {
    worker.events.push(how);
    if (!worker.alive) return;
    worker.alive = false;
    worker.cut = true;
  };
  return worker;
}

// The process ops for a set of stub workers, keyed by session id.
function processOps(workers, platform) {
  const bySid = new Map(workers.map((worker) => [worker.sid, worker]));
  const byPid = new Map(workers.map((worker) => [worker.pid, worker]));
  const rows = (sid) => {
    const worker = bySid.get(sid);
    return worker && worker.alive ? [{ processId: worker.pid }] : [];
  };
  return {
    platform,
    processInspector: {
      findProcessesForSessionAsync: async (sid) => rows(sid),
      findWindowsProcessTreeForSessionAsync: async (sid) => rows(sid),
      stopWindowsPidsAsync: async (pids) => { for (const pid of pids) byPid.get(pid)?.forceStop('Stop-Process -Force'); },
    },
    isPidAliveImpl: (pid) => byPid.get(pid)?.alive === true,
    killImpl: (pid, signal) => {
      if (signal === 0) return;
      byPid.get(pid)?.forceStop(signal);
    },
    killTmuxSessionImpl: (sid) => { bySid.get(sid)?.events.push('tmux kill-session'); },
    requestStopImpl: (sid) => bySid.get(sid)?.requestStop() === true,
    readProcessIdentityImpl: async (pid) => (byPid.get(pid)?.alive ? { pid, startTime: `start-${pid}`, commandLine: null } : null),
    pollIntervalMs: 10,
    gracefulTimeoutMs: 200,
    escalationTimeoutMs: 200,
  };
}

for (const platform of PLATFORMS) {
  test(`${platform}: with the default grace a 500 ms dispose completes before any force stop`, async () => {
    const worker = stubWorker('sess-a', 4101, { disposeMs: 500 });
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-a', ...processOps([worker], platform), stopGraceMs: DEFAULT_WORKER_STOP_GRACE_MS });
    assert.equal(result.ok, true);
    assert.equal(result.graceful, true);
    assert.equal(worker.asked, 1, 'the worker was asked to stop');
    assert.equal(worker.disposed, true, 'its dispose ran to the end');
    assert.equal(worker.cut, false, 'nothing cut it off');
    assert.deepEqual(worker.events.filter((event) => /SIG|Stop-Process/.test(event)), [], 'no signal and no Stop-Process');
    if (platform === 'linux') assert.deepEqual(worker.events, ['ask', 'disposed', 'tmux kill-session']);
    else assert.deepEqual(worker.events, ['ask', 'disposed']);
  });

  test(`${platform}: with grace 0 the 500 ms dispose is cut by the force path, unasked`, async () => {
    const worker = stubWorker('sess-b', 4102, { disposeMs: 500 });
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-b', ...processOps([worker], platform), stopGraceMs: 0 });
    assert.equal(result.ok, true);
    assert.equal(result.graceful, undefined);
    assert.equal(worker.asked, 0, 'grace 0 asks nothing');
    assert.equal(worker.disposed, false);
    assert.equal(worker.cut, true);
    assert.equal(worker.events[0], platform === 'win32' ? 'Stop-Process -Force' : 'SIGTERM');
  });

  test(`${platform}: a worker with no socket gets no wait: the force path at once`, async () => {
    const worker = stubWorker('sess-c', 4103, { disposeMs: 500, socket: false });
    const started = performance.now();
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-c', ...processOps([worker], platform), stopGraceMs: 5_000 });
    const elapsed = Math.round(performance.now() - started);
    assert.equal(result.ok, true);
    assert.equal(worker.cut, true);
    assert.equal(worker.events[0], 'ask', 'the relay tried the socket');
    assert.equal(worker.events[1], platform === 'win32' ? 'Stop-Process -Force' : 'SIGTERM', 'and stopped it right after');
    assert.ok(elapsed < 2_000, `no grace wait (${elapsed} ms)`);
  });

  test(`${platform}: a worker that does not end within the grace is stopped by force after it`, async () => {
    const worker = stubWorker('sess-d', 4104, { disposeMs: 60_000 });
    const started = performance.now();
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-d', ...processOps([worker], platform), stopGraceMs: 300, nowMs: () => performance.now() });
    const elapsed = Math.round(performance.now() - started);
    assert.equal(result.ok, true);
    assert.equal(worker.asked, 1);
    assert.equal(worker.cut, true);
    assert.ok(elapsed >= 280, `the force path waited for the grace (${elapsed} ms)`);
  });
}

// A process table for the force path after the grace: pid → { pid, ppid,
// start, createdAt, alive, listed }. `listed`: the session's process list
// shows it (its command line carries the session's arguments); `cmd`: its
// command line. `allRows()` is every live process, for a full-list reader.
function processTable(platform, entries) {
  const table = new Map(entries.map((entry) => [entry.pid, { alive: true, listed: true, ...entry }]));
  const killed = [];
  const row = (proc) => ({ processId: proc.pid, parentProcessId: proc.ppid, createdAt: proc.createdAt, commandLine: proc.cmd || '' });
  const rows = () => [...table.values()].filter((proc) => proc.alive && proc.listed).map(row);
  const allRows = () => [...table.values()].filter((proc) => proc.alive).map(row);
  const force = (pid, how) => {
    const proc = table.get(pid);
    killed.push([pid, how, proc?.start]);
    if (proc) proc.alive = false;
  };
  return {
    table,
    killed,
    allRows,
    ops: {
      platform,
      processInspector: {
        findProcessesForSessionAsync: async () => rows(),
        findWindowsProcessTreeForSessionAsync: async () => rows(),
        stopWindowsPidsAsync: async (pids) => { for (const pid of pids) force(pid, 'Stop-Process -Force'); },
      },
      isPidAliveImpl: (pid) => table.get(pid)?.alive === true,
      killImpl: (pid, signal) => { if (signal !== 0) force(pid, signal); },
      killTmuxSessionImpl: () => {},
      readProcessIdentityImpl: async (pid) => {
        const proc = table.get(pid);
        return proc?.alive ? { pid, startTime: proc.start, commandLine: null } : null;
      },
      requestStopImpl: () => true,
      pollIntervalMs: 10,
      gracefulTimeoutMs: 200,
      escalationTimeoutMs: 200,
    },
  };
}

for (const platform of PLATFORMS) {
  test(`${platform}: after the grace a pid another process took is left alone, a child started in the grace is stopped`, async () => {
    // The worker 4601 hangs; its child 4602 ends in the grace and an
    // unrelated process (another start time, not the worker's descendant,
    // but on the session's list) gets pid 4602; the worker starts 4603.
    const { table, killed, ops } = processTable(platform, [
      { pid: 4601, ppid: 1, start: 'w-1', createdAt: 1_000 },
      { pid: 4602, ppid: 4601, start: 'c-1', createdAt: 1_100 },
    ]);
    const swap = setTimeout(() => {
      table.set(4602, { pid: 4602, ppid: 77, start: 'other-9', createdAt: 9_000, alive: true, listed: true });
      table.set(4603, { pid: 4603, ppid: 4601, start: 'n-2', createdAt: 2_000, alive: true, listed: true });
    }, 100);
    swap.unref?.();
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-r', ...ops, stopGraceMs: 400 });
    assert.equal(result.ok, true);
    assert.equal(table.get(4602).alive, true, 'the process that took pid 4602 is not stopped');
    assert.equal(killed.some(([pid]) => pid === 4602), false, `nothing was sent to 4602 (${JSON.stringify(killed)})`);
    assert.equal(table.get(4601).alive, false, 'the hung worker is stopped by force');
    assert.equal(table.get(4603).alive, false, 'the child it started in the grace is stopped too');
  });

  test(`${platform}: a listed pid whose start time cannot be read after the grace is neither stopped nor taken for ended`, async () => {
    const { table, killed, ops } = processTable(platform, [{ pid: 4701, ppid: 1, start: 'w-1', createdAt: 1_000 }]);
    const read = ops.readProcessIdentityImpl;
    let reads = 0;
    ops.readProcessIdentityImpl = async (pid) => (reads++ === 0 ? read(pid) : { pid, startTime: null, commandLine: null });
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-u', ...ops, stopGraceMs: 100 });
    assert.equal(result.ok, false);
    assert.deepEqual(result.remainingPids, [4701]);
    assert.match(result.error, /process-identity-unreadable/);
    assert.deepEqual(killed, []);
    assert.equal(table.get(4701).alive, true);
  });

  test(`${platform}: one hung pid is stopped by force and one whose start time cannot be read is reported: no success`, async () => {
    const { table, killed, ops } = processTable(platform, [
      { pid: 4801, ppid: 1, start: 'w-1', createdAt: 1_000 },
      { pid: 4802, ppid: 1, start: 'x-1', createdAt: 1_050 },
    ]);
    const read = ops.readProcessIdentityImpl;
    ops.readProcessIdentityImpl = async (pid, { fresh } = {}) => (fresh && pid === 4802 ? { pid, startTime: null, commandLine: null } : read(pid));
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-m', ...ops, stopGraceMs: 100 });
    assert.equal(table.get(4801).alive, false, 'the readable one is stopped by force');
    assert.equal(result.ok, false, 'a stop that leaves an unreadable pid is no success');
    assert.ok(result.remainingPids.includes(4802), `4802 is named as left (${JSON.stringify(result.remainingPids)})`);
    assert.match(result.error, /process-identity-unreadable/);
    assert.equal(table.get(4802).alive, true);
    assert.equal(killed.some(([pid]) => pid === 4802), false, `nothing was sent to 4802 (${JSON.stringify(killed)})`);
  });

  test(`${platform}: a child of the first list that runs on after its worker ended in the grace is stopped, listed or not`, async () => {
    // The worker 4901 ends in the grace; its child 4902 runs on and drops off
    // the session's list (which starts from the worker's command line).
    const { table, killed, ops } = processTable(platform, [
      { pid: 4901, ppid: 1, start: 'w-1', createdAt: 1_000 },
      { pid: 4902, ppid: 4901, start: 'c-1', createdAt: 1_100 },
    ]);
    const end = setTimeout(() => {
      table.get(4901).alive = false;
      table.get(4902).listed = false;
    }, 100);
    end.unref?.();
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-o', ...ops, stopGraceMs: 400 });
    assert.equal(result.ok, true);
    assert.equal(result.graceful, undefined, 'not taken for a stop that ended on its own');
    assert.equal(table.get(4902).alive, false, 'the child that ran on is stopped by force');
    assert.deepEqual(killed.map(([pid]) => pid), [4902]);
  });

  test(`${platform}: after the grace a listed process older than the worker it names as parent is left alone`, async () => {
    // 5002 names the hung worker 5001 as its parent but is older than it: the
    // pid it names was another process's (Windows hands pids out again).
    const { table, killed, ops } = processTable(platform, [{ pid: 5001, ppid: 1, start: 'w-1', createdAt: 1_000 }]);
    const appear = setTimeout(() => {
      table.set(5002, { pid: 5002, ppid: 5001, start: 'old-1', createdAt: 500, alive: true, listed: true });
    }, 100);
    appear.unref?.();
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-l', ...ops, stopGraceMs: 400 });
    assert.equal(result.ok, true);
    assert.equal(table.get(5001).alive, false, 'the hung worker is stopped by force');
    assert.equal(table.get(5002).alive, true, 'the older process is no child of it');
    assert.equal(killed.some(([pid]) => pid === 5002), false, `nothing was sent to 5002 (${JSON.stringify(killed)})`);
  });

  // Session A's worker hangs; its tool shell runs a second relay, whose
  // worker for session B (and B's own tool) sits below A's tree.
  const twoSessions = (bStartsAt, bCmd = 'node claude-session-worker.mjs --session-id sess-b2') => {
    const { table, killed, allRows, ops } = processTable(platform, [
      { pid: 5201, ppid: 1, start: 'w-a', createdAt: 1_000, cmd: 'node claude-session-worker.mjs --session-id sess-a2' },
      { pid: 5202, ppid: 5201, start: 'sh-a', createdAt: 1_100, cmd: 'bash -c "node server.js"' },
    ]);
    ops.processInspector.readProcessSnapshot = async () => allRows();
    const startB = () => {
      table.set(5203, { pid: 5203, ppid: 5202, start: 'w-b', createdAt: 1_200, listed: false, alive: true, cmd: bCmd });
      table.set(5204, { pid: 5204, ppid: 5203, start: 't-b', createdAt: 1_300, listed: false, alive: true, cmd: 'bash -c "npm test"' });
    };
    if (bStartsAt === null) startB();
    else setTimeout(startB, bStartsAt).unref?.();
    return { table, killed, ops };
  };
  const assertBLeftAlone = (result, table, killed) => {
    assert.equal(table.get(5201).alive, false, 'A\'s hung worker is stopped by force');
    assert.equal(table.get(5202).alive, false, 'and its tool shell');
    assert.equal(table.get(5203).alive, true, 'B\'s worker below A\'s tree is left alone');
    assert.equal(table.get(5204).alive, true, 'and what it started');
    assert.deepEqual(killed.map(([pid]) => pid).filter((pid) => pid > 5202), [], `nothing was sent to B's tree (${JSON.stringify(killed)})`);
    assert.equal(result.ok, true);
  };

  test(`${platform}: another session's worker below the hung worker's tree is not stopped with it`, async () => {
    const { table, killed, ops } = twoSessions(null);
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-a2', ...ops, stopGraceMs: 200 });
    assertBLeftAlone(result, table, killed);
  });

  test(`${platform}: another session's worker started below the hung worker's tree in the grace is not stopped with it`, async () => {
    const { table, killed, ops } = twoSessions(80);
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-a2', ...ops, stopGraceMs: 300 });
    assert.ok(table.has(5203), 'B\'s worker was started in the grace');
    assertBLeftAlone(result, table, killed);
  });

  test(`${platform}: a session worker that names no session below the hung worker's tree is not stopped with it`, async () => {
    const { table, killed, ops } = twoSessions(null, 'node claude-session-worker.mjs');
    const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-a2', ...ops, stopGraceMs: 200 });
    assertBLeftAlone(result, table, killed);
  });
}

test('win32: a pid handed out again in the grace: only children older than its new process are the ended worker\'s', async () => {
  // The worker 5401 starts 5402 in the grace and ends; pid 5401 goes to an
  // unrelated process (created at 3000) whose child 5403 names it as parent.
  const { table, killed, allRows, ops } = processTable('win32', [{ pid: 5401, ppid: 1, start: 'w-1', createdAt: 1_000 }]);
  ops.processInspector.readProcessSnapshot = async () => allRows();
  const swap = setTimeout(() => {
    table.set(5402, { pid: 5402, ppid: 5401, start: 'c-1', createdAt: 2_000, alive: true, listed: false });
    table.set(5401, { pid: 5401, ppid: 77, start: 'other-1', createdAt: 3_000, alive: true, listed: false });
    table.set(5403, { pid: 5403, ppid: 5401, start: 'oc-1', createdAt: 3_500, alive: true, listed: false });
  }, 100);
  swap.unref?.();
  const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-p', ...ops, stopGraceMs: 300 });
  assert.equal(result.ok, true);
  assert.equal(table.get(5402).alive, false, 'the ended worker\'s child is stopped');
  assert.equal(table.get(5401).alive, true, 'the process that took its pid is left alone');
  assert.equal(table.get(5403).alive, true, 'and so is that process\'s child');
  assert.deepEqual(killed.map(([pid]) => pid), [5402]);
});

test('win32: a pid whose start time cannot be read is left out of the escalation\'s second list too', async () => {
  // 5501 hangs and takes the first Stop-Process; 5502's start time cannot be
  // read after the grace, and the escalation's fresh list still shows it.
  const { table, ops } = processTable('win32', [
    { pid: 5501, ppid: 1, start: 'w-1', createdAt: 1_000 },
    { pid: 5502, ppid: 1, start: 'x-1', createdAt: 1_050 },
  ]);
  const read = ops.readProcessIdentityImpl;
  ops.readProcessIdentityImpl = async (pid, { fresh } = {}) => (fresh && pid === 5502 ? { pid, startTime: null, commandLine: null } : read(pid));
  const sent = [];
  ops.processInspector.stopWindowsPidsAsync = async (pids) => {
    sent.push([...pids]);
    if (sent.length === 1) return;
    for (const pid of pids) table.get(pid).alive = false;
  };
  const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-e', ...ops, stopGraceMs: 100 });
  assert.equal(sent.length, 2, `the stop escalated (${JSON.stringify(sent)})`);
  assert.equal(result.escalated, true);
  assert.equal(table.get(5501).alive, false, 'the hung one is stopped');
  assert.equal(sent.flat().includes(5502), false, `5502 is in no Stop-Process (${JSON.stringify(sent)})`);
  assert.equal(table.get(5502).alive, true);
  assert.equal(result.ok, false);
  assert.match(result.error, /process-identity-unreadable/);
  assert.ok(result.remainingPids.includes(5502));
});

test('win32: a worker that ends in the grace and leaves a hung child it started there: the child is stopped', async () => {
  // Everything on the first list (the worker 5101 alone) ends in the grace;
  // the child 5103 it started there hangs on, on no session list.
  const { table, killed, ops } = processTable('win32', [{ pid: 5101, ppid: 1, start: 'w-1', createdAt: 1_000 }]);
  ops.processInspector.readProcessSnapshot = async () => [...table.values()]
    .filter((proc) => proc.alive)
    .map((proc) => ({ processId: proc.pid, parentProcessId: proc.ppid, createdAt: proc.createdAt }));
  const spawn = setTimeout(() => {
    table.set(5103, { pid: 5103, ppid: 5101, start: 'n-1', createdAt: 2_000, alive: true, listed: false });
  }, 50);
  const end = setTimeout(() => { table.get(5101).alive = false; }, 100);
  spawn.unref?.();
  end.unref?.();
  const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-h', ...ops, stopGraceMs: 400 });
  assert.equal(result.ok, true);
  assert.notEqual(result.graceful, true, 'not taken for a stop that ended on its own');
  assert.equal(table.get(5103).alive, false, 'the hung child is stopped by force');
  assert.deepEqual(killed.map(([pid]) => pid), [5103]);
});

test('win32: a child started in the grace by a worker that has ended since is found in the process list and stopped', async () => {
  // The worker 4911 starts 4913 in the grace and ends; neither 4913 nor the
  // first list's 4912, which runs on, is on the session's list then. 4914
  // names 4911 as parent but is older than the worker: none of its.
  const { table, killed, ops } = processTable('win32', [
    { pid: 4911, ppid: 1, start: 'w-1', createdAt: 1_000 },
    { pid: 4912, ppid: 4911, start: 'c-1', createdAt: 1_100 },
    { pid: 4914, ppid: 4911, start: 'old-1', createdAt: 500, listed: false },
  ]);
  ops.processInspector.readProcessSnapshot = async () => [...table.values()]
    .filter((proc) => proc.alive)
    .map((proc) => ({ processId: proc.pid, parentProcessId: proc.ppid, createdAt: proc.createdAt }));
  const spawn = setTimeout(() => {
    table.set(4913, { pid: 4913, ppid: 4911, start: 'n-1', createdAt: 2_000, alive: true, listed: false });
    table.get(4911).alive = false;
    table.get(4912).listed = false;
  }, 100);
  spawn.unref?.();
  const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-g', ...ops, stopGraceMs: 400 });
  assert.equal(result.ok, true);
  assert.equal(table.get(4912).alive, false, 'the first list\'s child that ran on is stopped');
  assert.equal(table.get(4913).alive, false, 'the child started in the grace is stopped');
  assert.equal(table.get(4914).alive, true, 'the older process is left alone');
  assert.deepEqual(killed.map(([pid]) => pid).sort(), [4912, 4913]);
});

test('several workers stopped together share one grace deadline, and each dispose completes', async () => {
  for (const platform of PLATFORMS) {
    // 900 ms disposes in a 2000 ms grace: together they all end, 1100 ms
    // early; one after another the third would get 200 ms of it and be cut.
    const workers = [4201, 4202, 4203].map((pid, index) => stubWorker(`sess-t${index}`, pid, { disposeMs: 900 }));
    const ops = processOps(workers, platform);
    // A steady clock: the wall clock can jump (a WSL resync) and cut the grace short.
    const nowMs = () => performance.now();
    const results = await stopSessionWorkersTogether(workers, (worker, { stopGraceMs }) => stopSessionWorkerProcesses({
      sdkSessionId: worker.sid,
      ...ops,
      stopGraceMs,
      nowMs,
    }), { graceMs: 2_000, nowMs });
    assert.deepEqual(results.map((result) => result.ok), [true, true, true], platform);
    assert.deepEqual(workers.map((worker) => worker.disposed), [true, true, true], `${platform}: every dispose completed`);
    assert.deepEqual(workers.map((worker) => worker.cut), [false, false, false], platform);
  }
});

test('the total wait of a stop together is capped at one grace period', async () => {
  for (const platform of PLATFORMS) {
    const workers = [4301, 4302, 4303].map((pid, index) => stubWorker(`sess-h${index}`, pid, { disposeMs: 60_000 }));
    const ops = processOps(workers, platform);
    // A steady clock: the wall clock can jump (a WSL resync) mid-test.
    const nowMs = () => performance.now();
    const started = nowMs();
    await stopSessionWorkersTogether(workers, (worker, { stopGraceMs }) => stopSessionWorkerProcesses({
      sdkSessionId: worker.sid,
      ...ops,
      stopGraceMs,
      nowMs,
    }), { graceMs: 400, nowMs });
    const elapsed = Math.round(nowMs() - started);
    assert.deepEqual(workers.map((worker) => worker.asked), [1, 1, 1], platform);
    assert.deepEqual(workers.map((worker) => worker.cut), [true, true, true], platform);
    // Three waits one after another take 1200 ms at least.
    assert.ok(elapsed < 1_150,`${platform}: one shared wait, not three (${elapsed} ms)`);
  }
});

test('a stop together hands each stop what is left of the deadline, and a rejection is a failed result', async () => {
  let now = 1_000;
  const seen = [];
  const results = await stopSessionWorkersTogether(['a', 'b'], async (item, { stopGraceMs }) => {
    seen.push([item, stopGraceMs()]);
    now += 700;
    seen.push([item, stopGraceMs()]);
    if (item === 'b') throw new Error('boom');
    return { ok: true };
  }, { graceMs: 1_000, nowMs: () => now });
  assert.deepEqual(seen, [['a', 1000], ['a', 300], ['b', 300], ['b', 0]]);
  assert.deepEqual(results, [{ ok: true }, { ok: false, error: 'boom' }]);
});

test('the runtime configuration: the stop message and the setting are used when a stop names neither', async (t) => {
  t.after(() => configureSessionWorkerStop());
  const worker = stubWorker('sess-cfg', 4401, { disposeMs: 50 });
  const ops = processOps([worker], 'linux');
  delete ops.requestStopImpl;
  const sent = [];
  configureSessionWorkerStop({
    requestStop: (sid) => { sent.push(sid); return worker.requestStop(); },
    getGraceMs: () => '2000',
  });
  assert.equal(currentWorkerStopGraceMs(), 2_000);
  const result = await stopSessionWorkerProcesses({ sdkSessionId: 'sess-cfg', ...ops });
  assert.equal(result.graceful, true);
  assert.deepEqual(sent, ['sess-cfg']);
  assert.equal(worker.disposed, true);

  // Not set up (tests, tools): no grace, nothing asked.
  configureSessionWorkerStop();
  assert.equal(currentWorkerStopGraceMs(), 0);
  // A setting that cannot be read is the default.
  configureSessionWorkerStop({ requestStop: () => false, getGraceMs: () => { throw new Error('db'); } });
  assert.equal(currentWorkerStopGraceMs(), DEFAULT_WORKER_STOP_GRACE_MS);
  assert.equal(STOP_WORKER_CONTROL_TYPE, 'stop_worker');
});
