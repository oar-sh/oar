'use strict';

/**
 * A paired relay's script ticket that outlives a restart of this relay
 * (pipeline-scripts.mjs keeps tickets in memory only).
 *
 * While a ticket's script runs, a small record of it lies under
 * <data>/pipelines/peer-runs/live/, one per run, step and attempt (the
 * ticket's GPU line id): its ticket id, relay, run, step, attempt, needs, pid
 * and the process's start time. The ticket's end removes its own record only.
 *
 * At boot every record is read again:
 * - its pid is gone: the record is removed;
 * - its pid lives: what the ticket needed is held under `<ticket id>#restart`
 *   (resources.hold), so no other step takes the GPU it still uses, and a new
 *   ticket of the same step (the home relay's next attempt) waits; then, as
 *   for a script of this relay (restoreHere), the process is ended only when
 *   its pid and start time both match; otherwise nothing is killed and the
 *   hold lasts until that pid ends.
 * When the pid is gone, the hold is released and the record removed.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0;

export const PIPELINE_HOLDOVER_SUFFIX = '#restart';
export const PIPELINE_HOLDOVER_WAIT = 'an earlier run of this script step is still running here since the restart';

export function createScriptHoldover({
  dataDir,
  resources,
  processProbe,
  timers = { setTimeout, clearTimeout },
  pollMs = 30_000,
  exitWaitMs = 5_000,
  exitPollMs = 100,
  onReleased = null,
  logger = console,
  fsImpl = fs,
} = {}) {
  const warn = (message) => logger?.warn?.(`[pipelines] ${message}`);
  // The quick looks after a tree ended: 1 ms at the least, so 0 never spins.
  const soonLookMs = Math.max(1, Number(exitPollMs) || 0);
  const dir = dataDir ? path.join(dataDir, 'pipelines', 'peer-runs', 'live') : '';
  // A record is kept per run, step and attempt (the ticket's GPU line id), so
  // the end of one attempt never removes the record of the next.
  const keyOf = (entry) => text(entry?.lineId) || text(entry?.id);
  const fileOf = (key) => path.join(dir, `${createHash('sha256').update(String(key)).digest('hex').slice(0, 16)}.json`);
  // line id → { id: ticket id, pid, timer } of a process left from before the restart.
  const held = new Map();
  // Tickets whose record was written (only theirs is removed at their end).
  const recorded = new WeakSet();

  function write(record) {
    if (!dir) return;
    try {
      fsImpl.mkdirSync(dir, { recursive: true });
      fsImpl.writeFileSync(fileOf(keyOf(record)), JSON.stringify(record));
    } catch (error) {
      warn(`the restart record of script ticket ${record.id} was not written: ${error?.message || error}`);
    }
  }

  function remove(key) {
    if (!dir) return;
    try {
      fsImpl.rmSync(fileOf(key), { force: true });
    } catch (error) {
      warn(`the restart record of script ticket ${key} was not removed: ${error?.message || error}`);
    }
  }

  /** The ticket's script started (`started.pid`): its record, then its start time once read. */
  function record(ticket, started) {
    const pid = Number(started?.pid);
    if (!validPid(pid)) return;
    const base = {
      id: ticket.id,
      lineId: ticket.lineId,
      relayId: ticket.relayId,
      runId: ticket.runId,
      stepId: ticket.stepId,
      attempt: ticket.attempt,
      needs: [...(ticket.needs || [])],
      pid,
      startedAt: null,
    };
    recorded.add(ticket);
    write(base);
    Promise.resolve()
      .then(() => processProbe.startedAt(pid))
      .then((startedAt) => {
        // Not after the ticket ended: its record is gone and stays gone.
        if (startedAt && !ticket.endedAt && ticket.handle === started) write({ ...base, startedAt });
      }, () => {});
  }

  /** The ticket ended: its record goes (a ticket that never ran has none, and leaves a held-over one alone). */
  function forget(ticket) {
    if (recorded.delete(ticket)) remove(keyOf(ticket));
  }

  const heldStep = (ticketId) => [...held.values()].some((entry) => entry.id === ticketId);

  /** A new ticket of a step whose earlier process still runs here waits (true) with the reason. */
  function heldOver(ticket) {
    if (!heldStep(ticket.id)) return false;
    ticket.waitReason = PIPELINE_HOLDOVER_WAIT;
    return true;
  }

  function released(key) {
    const entry = held.get(key);
    if (!entry) return;
    if (entry.timer) timers.clearTimeout(entry.timer);
    held.delete(key);
    // The step's hold goes once no process of it is held over any more.
    if (!heldStep(entry.id)) {
      try {
        resources.release(`${entry.id}${PIPELINE_HOLDOVER_SUFFIX}`);
      } catch (error) {
        warn(`the hold of script ticket ${entry.id} was not released: ${error?.message || error}`);
      }
    }
    remove(key);
    try {
      onReleased?.();
    } catch {}
  }

  // Every pollMs until that pid is gone; `soonMs` first every soonLookMs (a tree just ended).
  function watch(key, pid, soonMs = 0) {
    const entry = held.get(key);
    if (!entry) return;
    entry.timer = timers.setTimeout(() => {
      if (!held.has(key)) return;
      entry.timer = null;
      if (processProbe.alive(pid)) watch(key, pid, soonMs - soonLookMs);
      else released(key);
    }, soonMs > 0 ? soonLookMs : pollMs);
    entry.timer?.unref?.();
  }

  async function settle(record) {
    const pid = record.pid;
    const key = keyOf(record);
    let actual = null;
    try {
      actual = await processProbe.startedAt(pid);
    } catch {}
    if (!held.has(key)) return;
    const expected = text(record.startedAt);
    const ending = !!(expected && actual && expected === actual);
    if (ending) {
      try {
        await processProbe.killTree(pid);
      } catch (error) {
        warn(`script ticket ${record.id}: pid ${pid} was not ended after the restart: ${error?.message || error}`);
      }
    } else {
      const why = !expected || !actual ? 'its start time cannot be confirmed' : 'it now belongs to a process that started at another time';
      warn(`script ticket ${record.id}: pid ${pid} not ended after the restart, ${why}; held until it ends`);
    }
    if (!held.has(key)) return;
    if (processProbe.alive(pid)) watch(key, pid, ending ? exitWaitMs : 0);
    else released(key);
  }

  /**
   * Boot, after the GPU line's sweep: the records of tickets whose processes
   * may still run. Holds are taken at once; the rest goes on in the background.
   * Answers the number of processes held over.
   */
  function restore() {
    if (!dir) return 0;
    let names = [];
    try {
      names = fsImpl.readdirSync(dir).filter((name) => name.endsWith('.json'));
    } catch (error) {
      if (error?.code !== 'ENOENT') warn(`the restart records of script tickets were not read: ${error?.message || error}`);
      return 0;
    }
    let count = 0;
    for (const name of names) {
      const file = path.join(dir, name);
      let record = null;
      try {
        record = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      } catch {}
      const id = text(record?.id);
      const key = keyOf(record);
      const pid = Number(record?.pid);
      if (!id || fileOf(key) !== file || !validPid(pid) || !processProbe.alive(pid)) {
        try { fsImpl.rmSync(file, { force: true }); } catch {}
        continue;
      }
      held.set(key, { id, pid, timer: null });
      for (const resource of Array.isArray(record.needs) ? record.needs : []) {
        try {
          const answer = resources.hold({ holdId: `${id}${PIPELINE_HOLDOVER_SUFFIX}`, resource });
          if (!answer.granted) warn(`script ticket ${id}: the ${resource} is held by another step since the restart`);
        } catch (error) {
          warn(`script ticket ${id}: the ${resource} was not held after the restart: ${error?.message || error}`);
        }
      }
      count += 1;
      settle({ ...record, id, pid }).catch((error) => warn(`script ticket ${id} was not settled after the restart: ${error?.message || error}`));
    }
    return count;
  }

  /** Relay shutdown: the watches stop; the records and holds stay for the next boot. */
  function close() {
    for (const entry of held.values()) if (entry.timer) timers.clearTimeout(entry.timer);
    held.clear();
  }

  return { record, forget, heldOver, restore, close, held: () => [...held.values()].map((entry) => entry.id) };
}
