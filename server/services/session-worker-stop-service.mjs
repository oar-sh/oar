// ---------------------------------------------------------------------------
// Deterministic session-worker stop
//
// Kills every process belonging to a session and then *verifies* it is gone,
// escalating once if the graceful pass did not take. Callers must be able to
// distinguish "the old CLI is definitely dead" from "we asked it to die" —
// relaunching into a still-live process is how a session ends up with two CLIs,
// or with one CLI silently still in the old working directory.
//
// Never throws: the caller decides what a timeout means.
// ---------------------------------------------------------------------------

import { checkKillTarget } from '../../shared/process-kill-guard.mjs';
import { collectProcessDescendants } from '../../shared/worker-runtime/process-tree.mjs';
import { createProcessIdentityReader, isOtherSessionWorker, isSameProcess, judgeSessionWorkerProcess } from './session-worker-process-service.mjs';
import { normalizeWorkerStopGraceMs } from '../public/app/idle-worker-stop-setting.mjs';

// The control a worker ends itself on (worker-websocket-link.mjs calls its
// onStopRequested, which runs the worker's own shutdown and dispose hooks).
export const STOP_WORKER_CONTROL_TYPE = 'stop_worker';

// The grace period before the force path: the runtime sets how the stop
// message is sent (sid → true when a worker socket took it) and where the
// setting is read (worker-socket-wiring.mjs). Unset, as in tests and tools,
// nothing is asked and the stop is today's force path alone.
let stopDefaults = { requestStop: null, getGraceMs: null };

export function configureSessionWorkerStop({ requestStop = null, getGraceMs = null } = {}) {
  stopDefaults = {
    requestStop: typeof requestStop === 'function' ? requestStop : null,
    getGraceMs: typeof getGraceMs === 'function' ? getGraceMs : null,
  };
}

// While a shutdown waits for its session workers to stop
// (relay-restart-control.mjs), the primer starts no new worker
// (pending-worker-priming.mjs).
let relayStoppingWorkers = false;
export function setRelayStoppingWorkers(value) { relayStoppingWorkers = value === true; }
export function isRelayStoppingWorkers() { return relayStoppingWorkers; }

/** The grace period a stop gets now: the setting, or 0 when none is set up. */
export function currentWorkerStopGraceMs() {
  if (!stopDefaults.getGraceMs) return 0;
  try {
    return normalizeWorkerStopGraceMs(stopDefaults.getGraceMs());
  } catch {
    return normalizeWorkerStopGraceMs(null);
  }
}

/**
 * Stops several sessions' workers at once: every stop starts together, and
 * their grace periods share one deadline, so N workers wait the grace period
 * once, not N times. `stopOne(item, { stopGraceMs })` is called for each item
 * with what is left of the shared wait when it gets to its stop message.
 * Resolves to the results in the items' order (a rejection is `{ ok: false }`).
 */
export async function stopSessionWorkersTogether(items, stopOne, {
  graceMs = currentWorkerStopGraceMs(),
  nowMs = Date.now,
} = {}) {
  const list = Array.isArray(items) ? items : [];
  const deadline = nowMs() + normalizeWorkerStopGraceMs(graceMs, 0);
  const remainingGrace = () => Math.max(0, deadline - nowMs());
  return Promise.all(list.map(async (item) => {
    try {
      return await stopOne(item, { stopGraceMs: remainingGrace });
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }));
}

const DEFAULT_GRACEFUL_TIMEOUT_MS = 3_000;
const DEFAULT_ESCALATION_TIMEOUT_MS = 2_000;
const DEFAULT_POLL_INTERVAL_MS = 50;

function toPidList(rows, extraPid) {
  const fromRows = (Array.isArray(rows) ? rows : []).map((row) => Number(row?.processId));
  return [...new Set([...fromRows, Number(extraPid)])]
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

// The process list is read off the relay's thread, fresh (a stop must see
// the children started a moment ago). Throws when the list could not be
// read: the caller must not pretend it stopped what it could not see. The
// registry's pid counts only while that process is alive: a worker that is
// gone is stopped already (on Windows its stop call alone could fail).
//
// On Windows the registry's pid that is alive but not in the session's tree
// is stopped only when what runs under it is still the session's worker: its
// command line names the session, and its start time is the one the caller
// read before the stop (`workerIdentity`), when it has one. Windows hands a
// pid out again within seconds; an unverified pid is never killed.
//
// On POSIX the list is every process with its command line, and the
// registry's pid is signalled only when the list shows it as the session's.
// A pid that is alive but not listed is never signalled here, since it is
// usually no worker of this session: the old worker's pid handed to another
// process (another user's, which no signal reaches, or one of the relay
// user's own, which the stop would kill), or a worker that ended and whose
// parent has not reaped it yet (a zombie answers signal 0 and has no command
// line left). It can also be the session's worker under a command line the
// list does not take for a worker's, or cut past the session id (procps-ng
// cuts `args` at 128 KiB even with -ww). The stop does not tell these apart;
// the worker replacement (worker-replacement.mjs) does, by the process's
// start time and command line, and counts only the last as a failed stop.
async function enumeratePids(options) {
  return (await enumerateSession(options)).pids;
}

// The same, with the list's rows (their parent pids) next to the pids.
async function enumerateSession({ sdkSessionId, worker, processInspector, platform, isPidAliveImpl, readIdentity, workerIdentity }) {
  const found = platform === 'win32'
    ? await processInspector?.findWindowsProcessTreeForSessionAsync?.(sdkSessionId, { fresh: true })
    : await processInspector?.findProcessesForSessionAsync?.(sdkSessionId, { fresh: true });
  const rows = Array.isArray(found) ? found : [];
  const pids = await listedWorkerPids({ rows, sdkSessionId, worker, platform, isPidAliveImpl, readIdentity, workerIdentity });
  return { pids, rows };
}

async function listedWorkerPids({ rows, sdkSessionId, worker, platform, isPidAliveImpl, readIdentity, workerIdentity }) {
  const listed = toPidList(rows || []);
  const workerPid = Number(worker?.pid);
  if (!Number.isInteger(workerPid) || workerPid <= 0 || listed.includes(workerPid)) return listed;
  if (platform !== 'win32' || !isPidAliveImpl(workerPid)) return listed;
  let current;
  try {
    // The list the tree came from, a moment old at most.
    current = await readIdentity(workerPid);
  } catch {
    current = { pid: workerPid, startTime: null, commandLine: null };
  }
  const verdict = judgeSessionWorkerProcess(current, { sdkSessionId, before: workerIdentity });
  return verdict === 'ours' ? toPidList(rows || [], workerPid) : listed;
}

async function stopWindowsPids(processInspector, pids) {
  await processInspector?.stopWindowsPidsAsync?.(pids);
}

export const PROCESS_LIST_UNREADABLE = 'process-list-unreadable';
// After the grace: a listed pid whose start time could not be read.
export const PROCESS_IDENTITY_UNREADABLE = 'process-identity-unreadable';

/**
 * Whether `pid` is a live process: signal 0 reaches it. EPERM means it
 * exists but belongs to someone else: alive. The default for every stop
 * that is given no check of its own.
 */
export function isProcessAlive(pid, { killImpl = (target, signal) => process.kill(target, signal) } = {}) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    killImpl(value, 0);
    return true;
  } catch (error) {
    return String(error?.code || '').toUpperCase() === 'EPERM';
  }
}

export async function stopSessionWorkerProcesses({
  sdkSessionId,
  worker = null,
  processInspector = null,
  platform = process.platform,
  killImpl = (pid, signal) => process.kill(pid, signal),
  isPidAliveImpl = isProcessAlive,
  // (pid) → { pid, startTime, commandLine } | null; by default from the
  // inspector's process list (session-worker-process-service.mjs).
  readProcessIdentityImpl = null,
  // The worker's identity as the caller read it before the stop, or null.
  workerIdentity = null,
  killTmuxSessionImpl = null,
  // sid → true when the worker was asked to stop (its socket took the
  // stop_worker control); undefined: the runtime's (configureSessionWorkerStop).
  requestStopImpl = undefined,
  // How long the asked worker may take to end on its own before the force
  // path, in ms, or a function read when the message goes out (a shared
  // deadline, stopSessionWorkersTogether); undefined: the setting.
  stopGraceMs = undefined,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowMs = Date.now,
  gracefulTimeoutMs = DEFAULT_GRACEFUL_TIMEOUT_MS,
  escalationTimeoutMs = DEFAULT_ESCALATION_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  const sid = String(sdkSessionId || '').trim();
  const startedAt = nowMs();
  const done = (extra) => ({
    ok: true,
    pids: [],
    remainingPids: [],
    escalated: false,
    timedOut: false,
    durationMs: nowMs() - startedAt,
    error: null,
    ...extra,
  });

  if (!sid) return done({ ok: false, error: 'Missing session id' });

  const readIdentity = typeof readProcessIdentityImpl === 'function'
    ? readProcessIdentityImpl
    : createProcessIdentityReader({
      platform,
      readProcessSnapshot: typeof processInspector?.readProcessSnapshot === 'function'
        ? (options) => processInspector.readProcessSnapshot(options)
        : null,
    });
  const listOptions = { sdkSessionId: sid, worker, processInspector, platform, isPidAliveImpl, readIdentity, workerIdentity };
  const enumerate = () => enumeratePids(listOptions);

  let pids;
  let firstRows = [];
  try {
    ({ pids, rows: firstRows } = await enumerateSession(listOptions));
  } catch (error) {
    // Nothing is stopped blind: the known pid alone would leave the tree
    // running, and the caller would relaunch next to it.
    return done({ ok: false, pids: [], remainingPids: [], error: `${PROCESS_LIST_UNREADABLE}: ${error?.message || error}` });
  }
  if (!pids.length) return done({ pids: [] });

  const survivors = (list) => list.filter((pid) => isPidAliveImpl(pid));

  // POSIX: a signal no process takes (ESRCH) is ignored; one it is not ours
  // to send (EPERM: another user's process) is remembered and the others
  // still get theirs; the re-check below decides about that pid.
  const refused = new Map();
  const signal = (pid, name) => {
    // Never the relay itself or its supervisor, whatever the list says.
    if (!checkKillTarget(pid, { by: 'session-worker-stop' })) return;
    try {
      killImpl(pid, name);
    } catch (error) {
      const code = String(error?.code || '');
      if (code === 'EPERM') refused.set(pid, error);
      else if (code !== 'ESRCH') throw error;
    }
  };

  // POSIX: a pid that outlived the stop counts only while a fresh list still
  // shows it as the session's. The list matches command lines, so a match
  // can be a process that was ending anyway (a shell that carried the
  // session's arguments, another user's one included), and a process that
  // ended but is not reaped yet (a zombie) still answers signal 0 with no
  // command line left. A list that cannot be read changes nothing.
  const stillListed = async (list) => {
    if (platform === 'win32' || !list.length) return list;
    try {
      const fresh = await enumerate();
      return list.filter((pid) => fresh.includes(pid) && isPidAliveImpl(pid));
    } catch {
      return list;
    }
  };

  const waitFor = async (list, timeoutMs) => {
    const deadline = nowMs() + Math.max(0, Number(timeoutMs) || 0);
    let remaining = survivors(list);
    while (remaining.length && nowMs() < deadline) {
      await sleepImpl(pollIntervalMs);
      remaining = survivors(list);
    }
    return remaining;
  };

  // pid → { pid, startTime } (null: no such process or not readable). The
  // start time is the Windows CreationDate or field 22 of /proc/<pid>/stat.
  const readIdentities = async (list, fresh) => new Map(await Promise.all(list.map(async (pid) => {
    try {
      return [pid, await readIdentity(pid, { fresh })];
    } catch {
      return [pid, null];
    }
  })));

  // The whole process list, for what a worker that ended in the grace left
  // running: its children are on no session list (that list starts from
  // command lines naming the session). One that cannot be read leaves the
  // session's list alone to go by. A read begun after `notBefore` (the end
  // of the grace) is taken as it is.
  const readAllRows = async (notBefore) => {
    if (typeof processInspector?.readProcessSnapshot !== 'function') return [];
    try {
      const rows = await processInspector.readProcessSnapshot({ notBefore });
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  };

  const stillTheSessions = async ({ pids: listed, rows }, first, graceEndedAt) => {
    const firstPids = [...(first?.keys() || [])];
    const alive = [...new Set([...firstPids, ...listed])].filter((pid) => isPidAliveImpl(pid));
    const now = await readIdentities(alive, true);
    // (a) Every process of the first list that is still the same one, on the
    // session's list now or not.
    const same = new Set(alive.filter((pid) => isSameProcess(first?.get(pid), now.get(pid))));
    const all = [...rows, ...(await readAllRows(graceEndedAt))];
    const createdAt = (list, pid) => Number(list.find((row) => Number(row?.processId) === pid)?.createdAt) || 0;
    // (b) What those started. On Windows, where a child keeps the pid of its
    // parent, also what a process of the first list that has ended since
    // started; when its pid has been handed out again, only a child older
    // than the process that has it now is the ended one's. The worker of
    // another session (a relay run from this session's tool shell starts
    // its own) is left out with everything below it.
    const roots = [...same].map((pid) => ({ processId: pid, createdAt: createdAt(all, pid), replacedAt: 0 }));
    if (platform === 'win32') {
      for (const pid of firstPids) {
        const startedAt = createdAt(firstRows, pid);
        if (same.has(pid) || !(startedAt > 0)) continue;
        const replacedAt = alive.includes(pid) ? createdAt(all, pid) : 0;
        if (alive.includes(pid) && !(replacedAt > 0)) continue;
        roots.push({ processId: pid, createdAt: startedAt, replacedAt });
      }
    }
    const found = new Set();
    for (const root of roots) {
      const below = collectProcessDescendants(all, root, {
        accept: (child, parent) => !isOtherSessionWorker(child, sid) && (parent !== root || !(root.replacedAt > 0)
          || (Number(child.createdAt) > 0 && Number(child.createdAt) < root.replacedAt)),
      });
      for (const child of below) found.add(Number(child.processId));
    }
    // A pid of the first list whose start time could not be read either time
    // is neither stopped nor taken for ended.
    const unknown = alive.filter((pid) => first?.has(pid) && !(first.get(pid)?.startTime && now.get(pid)?.startTime));
    const targets = [...new Set([...same, ...found])].filter((pid) => !unknown.includes(pid) && isPidAliveImpl(pid));
    return { targets, unknown };
  };

  // The grace period: the worker is asked to stop over its socket and runs
  // its own shutdown (dispose hooks, a turn's usage booked); the force path
  // below then meets only what is still alive. No socket took the message:
  // no wait, the force path at once.
  let targets = pids;
  let graceMs = 0;
  try {
    const value = typeof stopGraceMs === 'function' ? stopGraceMs() : stopGraceMs;
    graceMs = value === undefined ? currentWorkerStopGraceMs() : normalizeWorkerStopGraceMs(value, 0);
  } catch {
    graceMs = 0;
  }
  const requestStop = requestStopImpl === undefined ? stopDefaults.requestStop : requestStopImpl;
  let asked = false;
  let before = null;
  // Pids of the first list whose start time could not be read after the
  // grace: neither stopped nor taken for ended, so no stop that leaves them
  // is a success.
  let unknownPids = [];
  const finish = (result) => {
    if (!unknownPids.length) return done(result);
    const remainingPids = [...new Set([...(result.remainingPids || []), ...unknownPids])];
    const error = result.ok === false ? result.error : `${PROCESS_IDENTITY_UNREADABLE}: ${unknownPids.join(', ')}`;
    return done({ ...result, ok: false, remainingPids, error });
  };
  if (graceMs > 0 && typeof requestStop === 'function') {
    // What each listed pid is (its start time), read before the grace.
    before = await readIdentities(pids, false);
    try {
      asked = requestStop(sid) === true;
    } catch {
      asked = false;
    }
  }
  if (asked) {
    const endedOnItsOwn = () => {
      // The tmux session can outlive its child.
      if (platform !== 'win32') {
        try { killTmuxSessionImpl?.(sid); } catch {}
      }
      return done({ pids, graceful: true });
    };
    let allEnded = false;
    if (!(await waitFor(pids, graceMs)).length) {
      // Windows: a child the worker started in the grace keeps its pid as
      // its parent and can outlive it; it is looked for below.
      if (platform !== 'win32') return endedOnItsOwn();
      allEnded = true;
    }
    const graceEndedAt = Date.now();
    // The list read before the grace is up to 30 s old: a pid that ended in
    // it can belong to another process now, and children started in it are
    // not on it. A fresh list is read (one that cannot be read stops nothing
    // blind), and the force path takes only (a) the processes of the first
    // list that are still the same (same pid, same start time), listed now or
    // not, and (b) their descendants and those of an ended one (see
    // stillTheSessions).
    let fresh;
    try {
      fresh = await enumerateSession(listOptions);
    } catch (error) {
      // Everything listed ended on its own: there is nothing to stop blind.
      if (allEnded) return endedOnItsOwn();
      return done({ ok: false, pids, remainingPids: survivors(pids), error: `${PROCESS_LIST_UNREADABLE}: ${error?.message || error}` });
    }
    const { targets: confirmed, unknown } = await stillTheSessions(fresh, before, graceEndedAt);
    targets = confirmed;
    unknownPids = unknown;
    if (!targets.length && unknown.length) return finish({ pids });
    if (!targets.length) return endedOnItsOwn();
  }

  try {
    if (platform === 'win32') {
      // stopWindowsPids already walks the descendant tree leaf-first and uses
      // Stop-Process -Force: the grace period above is the gentler pass.
      await stopWindowsPids(processInspector, targets);
    } else {
      for (const pid of targets) signal(pid, 'SIGTERM');
      // The tmux session can outlive its child after SIGTERM.
      killTmuxSessionImpl?.(sid);
    }
  } catch (error) {
    return finish({ ok: false, pids, remainingPids: survivors(targets), error: error?.message || 'Failed to stop the CLI' });
  }

  let remainingPids = await waitFor(targets, gracefulTimeoutMs);
  if (!remainingPids.length) return finish({ pids });

  // Escalate once.
  let escalationTargets = remainingPids;
  try {
    if (platform === 'win32') {
      // Re-enumerate: children spawned after the first snapshot are invisible to it.
      const rediscovered = await enumerate();
      escalationTargets = [...new Set([...remainingPids, ...rediscovered.filter((pid) => !unknownPids.includes(pid) && isPidAliveImpl(pid))])];
      await stopWindowsPids(processInspector, escalationTargets);
    } else {
      for (const pid of escalationTargets) signal(pid, 'SIGKILL');
    }
  } catch (error) {
    return finish({
      ok: false,
      pids,
      remainingPids: survivors(escalationTargets),
      escalated: true,
      error: error?.message || 'Failed to force-stop the CLI',
    });
  }

  remainingPids = await stillListed(await waitFor(escalationTargets, escalationTimeoutMs));
  if (remainingPids.length) {
    // A refused signal is the reason only when every survivor refused one;
    // a survivor that took its signals and lives on is a timeout.
    const refusal = remainingPids.every((pid) => refused.has(pid)) ? refused.get(remainingPids[0]) : null;
    return finish({
      ok: false,
      pids,
      remainingPids,
      escalated: true,
      timedOut: !refusal,
      error: refusal ? (refusal.message || 'Failed to stop the CLI') : `worker-stop-timeout:${remainingPids.join(',')}`,
    });
  }
  return finish({ pids, escalated: true });
}
