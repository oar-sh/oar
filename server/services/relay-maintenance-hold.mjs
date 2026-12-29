/**
 * The maintenance hold: a pipeline's `relay_hold` gate keeps the relay from
 * starting new work until it is idle, so that a planned host reboot can go
 * (docs/host-maintenance.md).
 *
 * While it holds, no pending turn is handed to a worker (the rows stay in the
 * database, as for a queued restart: relay-shutdown-gate.mjs), no schedule
 * fires and no pipeline run but the holder's own starts a step. Messages are
 * still accepted: nothing is refused, it waits.
 *
 * The hold is a lease kept in memory only, so a relay that restarts is never
 * held. It always has an end: while the gate waits, the gate's deadline plus
 * a grace; once idle, the lease. The run that holds it ending (done, failed,
 * cancelled) ends it, the owner ends it at once (release), and so does a
 * reboot that could not be asked for.
 *
 * The hold's id is the key to the reboot action. It is never part of state():
 * only the gate's own output carries it, into its own run.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn as nodeSpawn } from 'node:child_process';
import os from 'node:os';

export const MAINTENANCE_HOLD_SOCKET_EVENT = 'relay_maintenance_hold';
export const MAINTENANCE_HOLD_ID_PREFIX = 'hold_';
/** How the runtime's end is recorded when the host reboots (relay-event-service.mjs noteRelayExit). */
export const HOST_REBOOT_REASON = 'host-reboot';
// app_settings: when this relay asked for a host reboot. The start after the
// host came up again takes it; a start before that (the host still going
// down) leaves it.
export const HOST_REBOOT_ASKED_SETTING_KEY = 'relay_host_reboot_asked';
// A reboot that was asked for longer ago than this is not the start that follows it.
const REBOOT_RECORD_MAX_AGE_MS = 60 * 60_000;

export const MAINTENANCE_HOLD_LIMITS = Object.freeze({
  // Past the gate's deadline the hold ends by itself, should the gate not have ended it.
  waitGraceMs: 60_000,
  waitMaxMs: 24 * 60 * 60_000,
  leaseDefaultMs: 10 * 60_000,
  leaseMaxMs: 60 * 60_000,
});

export const MAINTENANCE_HOLD_CODES = Object.freeze({
  active: 'RELAY_HOLD_ACTIVE',
  none: 'RELAY_HOLD_REQUIRED',
  notIdle: 'RELAY_HOLD_NOT_IDLE',
  unsupported: 'RELAY_REBOOT_UNSUPPORTED',
  failed: 'RELAY_REBOOT_FAILED',
});

/**
 * The reboot command: fixed words, never built from an input. systemctl asks
 * polkit; where that is not allowed, sudo without a password prompt.
 */
export const HOST_REBOOT_COMMAND = Object.freeze(['/bin/sh', '-c', 'systemctl reboot || sudo -n systemctl reboot']);
export const HOST_REBOOT_COMMAND_TEXT = 'systemctl reboot';

function text(value) {
  return String(value ?? '').trim();
}

function sameId(a, b) {
  const left = Buffer.from(text(a));
  const right = Buffer.from(text(b));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

/** Starts the reboot command detached: resolves { ok } once it is started, or { ok: false, message }. */
export function startHostReboot({ spawnImpl = nodeSpawn } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(HOST_REBOOT_COMMAND[0], HOST_REBOOT_COMMAND.slice(1), { detached: true, stdio: 'ignore', windowsHide: true });
    } catch (error) {
      resolve({ ok: false, message: String(error?.message || error) });
      return;
    }
    child.once?.('error', (error) => resolve({ ok: false, message: String(error?.message || error) }));
    child.once?.('spawn', () => {
      try { child.unref?.(); } catch {}
      resolve({ ok: true });
    });
  });
}

/** Writes when the reboot was asked for; false when the database did not take it. */
export function noteHostRebootAsked(db, { clock = Date.now } = {}) {
  try {
    const at = new Date(clock()).toISOString();
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(HOST_REBOOT_ASKED_SETTING_KEY, at, at);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this start follows a host reboot the relay asked for: the host came
 * up after the request (its uptime says so). The record is taken then, and
 * dropped when it is too old to be of this start.
 */
export function takeHostRebootAsked(db, { clock = Date.now, uptime = () => os.uptime() } = {}) {
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(HOST_REBOOT_ASKED_SETTING_KEY);
    const askedAt = Date.parse(text(row?.value));
    if (!Number.isFinite(askedAt)) return false;
    const now = clock();
    const fresh = now - askedAt <= REBOOT_RECORD_MAX_AGE_MS;
    const rebooted = fresh && now - Number(uptime()) * 1000 > askedAt;
    if (rebooted || !fresh) db.prepare('DELETE FROM app_settings WHERE key = ?').run(HOST_REBOOT_ASKED_SETTING_KEY);
    return rebooted;
  } catch {
    return false;
  }
}

/**
 * @param {object} [options]
 * @param {object} [options.db] keeps when a reboot was asked for (afterReboot)
 * @param {() => number} [options.clock]
 * @param {{ setTimeout: Function, clearTimeout: Function }} [options.timers]
 * @param {string} [options.platform]
 * @param {() => Promise<{ ok: boolean, message?: string }>} [options.runReboot] starts the reboot command
 */
export function createRelayMaintenanceHold({
  db = null,
  clock = Date.now,
  timers = { setTimeout, clearTimeout },
  platform = process.platform,
  runReboot = () => startHostReboot(),
  uptime = () => os.uptime(),
  newId = () => `${MAINTENANCE_HOLD_ID_PREFIX}${randomBytes(16).toString('hex')}`,
  logger = console,
} = {}) {
  let hold = null;
  let timer = null;
  // The runtime's clean exit (shutdownRuntime), given when the routes are mounted.
  let shutdown = null;
  const listeners = new Set();
  const rebootedBefore = db ? takeHostRebootAsked(db, { clock, uptime }) : false;

  const log = (line) => { try { logger?.log?.(`[maintenance-hold] ${line}`); } catch {} };

  function publicState() {
    if (!hold) return null;
    return {
      since: new Date(hold.since).toISOString(),
      phase: hold.phase,
      until: new Date(hold.expiresAt).toISOString(),
      by: { pipeline: hold.pipeline, run: hold.seq },
    };
  }

  function tell(change) {
    const state = publicState();
    for (const listener of listeners) {
      try { listener({ held: !!state, hold: state, ...change }); } catch (error) { logger?.warn?.(`[maintenance-hold] a listener failed: ${error?.message || error}`); }
    }
  }

  function arm() {
    if (timer) timers.clearTimeout(timer);
    timer = null;
    if (!hold) return;
    const id = hold.id;
    timer = timers.setTimeout(() => {
      timer = null;
      if (hold?.id === id) release(hold.phase === 'waiting' ? 'deadline' : 'lease-expired');
    }, Math.max(0, hold.expiresAt - clock()));
    timer?.unref?.();
  }

  /**
   * Starts the hold for a run's gate step. `waitMs`: how long the gate may
   * wait for idle. Refused while another hold stands.
   */
  function begin({ runId, stepId = '', pipeline = '', seq = null, waitMs } = {}) {
    const run = text(runId);
    if (!run) return { ok: false, code: MAINTENANCE_HOLD_CODES.none, message: 'a hold needs the run that holds it' };
    if (hold) {
      return { ok: false, code: MAINTENANCE_HOLD_CODES.active, message: `the relay is already held for maintenance by pipeline ${hold.pipeline || '?'}` };
    }
    const wait = Math.min(Math.max(0, Number(waitMs) || 0), MAINTENANCE_HOLD_LIMITS.waitMaxMs);
    const at = clock();
    hold = {
      id: newId(),
      runId: run,
      stepId: text(stepId),
      pipeline: text(pipeline).slice(0, 120),
      seq: Number.isInteger(seq) ? seq : null,
      since: at,
      phase: 'waiting',
      expiresAt: at + wait + MAINTENANCE_HOLD_LIMITS.waitGraceMs,
    };
    arm();
    log(`held by pipeline ${hold.pipeline || '?'} (run ${hold.seq ?? '?'}), waiting for idle`);
    tell({ entered: true });
    return { ok: true, holdId: hold.id };
  }

  /** The hold with this id, while it stands and has not run out; else null. */
  function live(holdId) {
    if (!hold || !sameId(hold.id, holdId)) return null;
    if (clock() >= hold.expiresAt) return null;
    return hold;
  }

  /** The relay is idle: from now the hold is a lease of `leaseMs`. */
  function markIdle(holdId, leaseMs = MAINTENANCE_HOLD_LIMITS.leaseDefaultMs) {
    const found = live(holdId);
    if (!found || found.phase !== 'waiting') return false;
    const lease = Math.min(Math.max(1000, Number(leaseMs) || MAINTENANCE_HOLD_LIMITS.leaseDefaultMs), MAINTENANCE_HOLD_LIMITS.leaseMaxMs);
    found.phase = 'idle';
    found.expiresAt = clock() + lease;
    arm();
    tell({});
    return true;
  }

  /** Ends the hold. `holdId` or `runId`, when given, must be the hold's. */
  function release(reason = 'released', { holdId = null, runId = null } = {}) {
    if (!hold) return false;
    if (holdId !== null && !sameId(hold.id, holdId)) return false;
    if (runId !== null && text(runId) !== hold.runId) return false;
    const ended = hold;
    hold = null;
    arm();
    log(`released (${text(reason) || 'released'}) after ${Math.round((clock() - ended.since) / 1000)} s`);
    tell({ released: true, reason: text(reason) || 'released' });
    return true;
  }

  /**
   * The reboot action. Refused without a live hold that reached idle; where
   * `runId` is given the hold must be that run's. A dry run calls nothing.
   * Otherwise: the runtime's clean, recorded exit starts, then the reboot
   * command, detached. A reboot that cannot be asked for ends the hold.
   */
  async function reboot({ holdId, runId = null, dryRun = false } = {}) {
    const found = live(holdId);
    if (!found || (runId !== null && text(runId) !== found.runId)) {
      return { ok: false, code: MAINTENANCE_HOLD_CODES.none, message: 'No live maintenance hold with this hold_id: the reboot needs the hold_id of a relay_hold gate that reached idle, before its lease runs out. Nothing was done.' };
    }
    if (found.phase !== 'idle') {
      return { ok: false, code: MAINTENANCE_HOLD_CODES.notIdle, message: 'The hold has not reached idle yet. Nothing was done.' };
    }
    if (dryRun === true) {
      log('reboot asked as a dry run: nothing was called');
      return { ok: true, dryRun: true, command: HOST_REBOOT_COMMAND_TEXT };
    }
    const fail = (code, message) => {
      release('reboot-failed', { holdId: found.id });
      logger?.warn?.(`[maintenance-hold] reboot not started: ${message}`);
      return { ok: false, code, message: `${message} The hold was released.` };
    };
    if (platform !== 'linux') return fail(MAINTENANCE_HOLD_CODES.unsupported, 'The reboot action runs on Linux hosts only.');
    if (typeof shutdown !== 'function') return fail(MAINTENANCE_HOLD_CODES.failed, 'This relay cannot end its runtime from here.');
    found.phase = 'rebooting';
    tell({});
    log('rebooting the host: the runtime ends, then systemctl reboot');
    if (db) noteHostRebootAsked(db, { clock });
    try {
      // Synchronous up to the exit record; the process ends moments later.
      void shutdown(HOST_REBOOT_REASON);
    } catch (error) {
      return fail(MAINTENANCE_HOLD_CODES.failed, `The runtime did not end cleanly (${String(error?.message || error).slice(0, 200)}).`);
    }
    let started;
    try {
      started = await runReboot();
    } catch (error) {
      started = { ok: false, message: String(error?.message || error) };
    }
    if (!started?.ok) return fail(MAINTENANCE_HOLD_CODES.failed, `The reboot command did not start (${text(started?.message).slice(0, 200) || 'unknown'}).`);
    return { ok: true, dryRun: false, command: HOST_REBOOT_COMMAND_TEXT };
  }

  return Object.freeze({
    begin,
    live,
    markIdle,
    release,
    reboot,
    isHeld: () => hold !== null,
    /** Whether the hold keeps `runId` from starting steps: every run but the holder's. */
    blocks: (runId) => hold !== null && text(runId) !== hold.runId,
    holderRunId: () => hold?.runId || null,
    state: publicState,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setShutdown(fn) { shutdown = typeof fn === 'function' ? fn : null; },
    /** This runtime is the start after a host reboot the relay asked for. */
    afterReboot: () => rebootedBefore,
    stop() {
      if (timer) timers.clearTimeout(timer);
      timer = null;
    },
  });
}

/** What relay_info, list_relays and /api/status show of a hold: null, or since, phase, until and by. */
export function publicMaintenanceHold(state) {
  if (!state || typeof state !== 'object') return null;
  const by = state.by && typeof state.by === 'object' ? state.by : {};
  return {
    since: text(state.since) || null,
    phase: ['waiting', 'idle', 'rebooting'].includes(state.phase) ? state.phase : 'waiting',
    until: text(state.until) || null,
    by: { pipeline: text(by.pipeline).slice(0, 120) || null, run: Number.isInteger(by.run) ? by.run : null },
  };
}
