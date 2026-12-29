/**
 * The `relay_hold` gate and the `relay_reboot` step (docs/host-maintenance.md).
 *
 * relay_hold: on entry the relay is held for maintenance
 * (relay-maintenance-hold.mjs), then the step waits until the relay is idle
 * (relay-idle-wait.mjs), read every poll_seconds. Idle must last for the
 * settle time without a break. Then the hold becomes a lease and the step
 * ends with idle true and the hold_id. At the deadline the hold is released
 * and the step ends with idle false and the last blockers. The step never
 * asks the owner anything: what follows is the pipeline's.
 *
 * Every reading whose decisions differ from the one before is written to the
 * step's log, one line per blocker and per background task.
 *
 * The hold ends with the run (onRunEnded), with the step when it is ended
 * from outside (cancel, onStepEnded), and with the relay: after a restart
 * the step ends with idle false.
 *
 * A run that a paired relay started, directly or through a calling run, never
 * holds this relay: its gate fails, and so does its reboot step.
 *
 * relay_reboot: takes the gate's hold_id as input and asks the hold for the
 * reboot under the step's own run. `dry_run: true` calls nothing. A real
 * reboot ends this runtime; the start after the host came up ends the step
 * (rebooted true). When the relay is back and the host did not reboot within
 * the grace, the step fails.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RELAY_HOLD_DEFAULTS, RELAY_HOLD_ID_INPUT } from '../../shared/pipeline-local-segments.mjs';
import { MAINTENANCE_HOLD_LIMITS } from './relay-maintenance-hold.mjs';
import { blockersText, readRelayBlockers } from './relay-idle-wait.mjs';
import { startScript } from './pipeline-script-runner.mjs';

export const RELAY_HOLD_REFUSED_CODE = 'relay_hold_refused';
export const RELAY_REBOOT_FAILED_CODE = 'reboot_failed';
// How long the relay may be back without the host having rebooted before the step fails.
export const REBOOT_GRACE_MS = 3 * 60_000;
const HOOK_TIMEOUT_MS = 60_000;
// The most runs of one pipeline read for where a run came from; more refuses.
const CHAIN_RUNS_MAX = 200;
const HOOK_STEP_SUFFIX = '-busy';

const text = (value) => String(value ?? '').trim();
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function numberOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value)) return Number(value);
  return null;
}

function within(value, fallback, min, max) {
  const number = numberOf(value);
  if (number === null) return fallback;
  return Math.min(Math.max(number, min), max);
}

/**
 * The deadline as milliseconds from `now`: a number is minutes, a text an
 * ISO time. `{ ok, ms }` or `{ ok: false, message }`.
 */
export function deadlineMs(value, now) {
  const minutes = numberOf(value);
  if (minutes !== null) return { ok: true, ms: Math.min(Math.max(0, minutes * 60_000), MAINTENANCE_HOLD_LIMITS.waitMaxMs) };
  const at = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value.trim()) ? Date.parse(value.trim()) : NaN;
  if (!Number.isFinite(at)) return { ok: false, message: 'deadline must be a number of minutes or an ISO time (e.g. 2030-01-01T03:30:00Z)' };
  return { ok: true, ms: Math.min(Math.max(0, at - now), MAINTENANCE_HOLD_LIMITS.waitMaxMs) };
}

/** The gate's settings: the wired inputs first, then the segment's properties, then the defaults. */
export function relayHoldSettings(segment = {}, inputs = {}, now = Date.now()) {
  const pick = (name) => (isMap(inputs) && inputs[name] !== undefined && inputs[name] !== null && inputs[name] !== '' ? inputs[name] : segment?.[name]);
  const wired = isMap(inputs) ? inputs.deadline : undefined;
  const deadline = wired !== undefined && wired !== null && wired !== ''
    ? deadlineMs(wired, now)
    : deadlineMs(numberOf(segment?.deadline_minutes) ?? RELAY_HOLD_DEFAULTS.deadline_minutes, now);
  if (!deadline.ok) return deadline;
  return {
    ok: true,
    waitMs: deadline.ms,
    settleMs: within(pick('settle_seconds'), RELAY_HOLD_DEFAULTS.settle_seconds, 0, 3600) * 1000,
    leaseMs: within(pick('lease_minutes'), RELAY_HOLD_DEFAULTS.lease_minutes, 1, MAINTENANCE_HOLD_LIMITS.leaseMaxMs / 60_000) * 60_000,
    watcherMs: within(pick('watcher_hours'), RELAY_HOLD_DEFAULTS.watcher_hours, 0, 24 * 365) * 3_600_000,
    pollMs: within(segment?.poll_seconds, RELAY_HOLD_DEFAULTS.poll_seconds, 1, 600) * 1000,
    command: Array.isArray(segment?.busy_command) && segment.busy_command.length ? segment.busy_command.map((part) => String(part)) : null,
  };
}

/**
 * Whether a run's trigger came from a paired relay: its pipeline call
 * (calledBy), its agent's tool call (actor kind peer, or an actor whose
 * relay id is not this relay's).
 */
export function triggerIsFromPeer(trigger, selfRelayId = '') {
  if (!isMap(trigger)) return false;
  if (trigger.calledBy) return true;
  const actor = isMap(trigger.actor) ? trigger.actor : null;
  if (!actor) return false;
  if (actor.kind === 'peer' || actor.kind === 'relay') return true;
  // An actor of a relay id that is not known to be this relay's is not this relay's.
  const relayId = text(actor.relayId);
  return Boolean(relayId) && relayId !== text(selfRelayId);
}

/**
 * Runs a gate's busy_command once, as a script step runs a command (its log
 * is `<step>-busy.log` of the run). It answers in its outputs file:
 * `{ "busy": false }` is not busy; anything else, a failure or a timeout
 * counts as busy. `{ done, kill }`.
 */
export function startBusyCheck({ dataDir, workspaceRoot, runId, stepId, command, timeoutMs = HOOK_TIMEOUT_MS, start = startScript } = {}) {
  let kill = null;
  let killed = false;
  const done = (async () => {
    const started = await start({ dataDir, workspaceRoot, runId, stepId, command, timeoutMs, relay: 'this' });
    if (!started?.ok) return { busy: true, reason: `the check did not start (${text(started?.code) || 'error'})` };
    kill = started.kill;
    if (killed) try { kill('cancelled'); } catch {}
    const result = await started.done;
    if (!result?.ok) return { busy: true, reason: `the check failed (${text(result?.code) || 'error'})` };
    const outputs = isMap(result.outputs) ? result.outputs : {};
    return { busy: outputs.busy !== false, reason: typeof outputs.reason === 'string' ? outputs.reason.slice(0, 500) : '' };
  })();
  return {
    done,
    kill() {
      killed = true;
      try { kill?.('cancelled'); } catch {}
    },
  };
}

/**
 * The parts the two handlers and the engine hooks share.
 *
 * @param {object} options
 * @param {object} options.hold       relay-maintenance-hold.mjs
 * @param {object} [options.db]       the relay database (the run chain, other runs' steps)
 * @param {Function} [options.activity] () => ({ host, tasks }): the collector's answer and the task list
 * @param {Function} [options.typeOf] (runId, segment) => the segment's type
 * @param {Function} [options.runCheck] ({ runId, stepId, command }) => Promise<{ busy, reason }> and its kill
 * @param {Function} [options.selfRelayId]
 * @param {string}  [options.dataDir] the step logs go below it
 */
export function createRelayHoldSegments({
  hold,
  db = null,
  activity = () => ({ host: null, tasks: null }),
  typeOf = () => '',
  runCheck = null,
  selfRelayId = () => '',
  dataDir = '',
  clock = Date.now,
  timers = { setTimeout, clearTimeout },
  uptime = () => os.uptime(),
  fsImpl = fs,
  logger = console,
} = {}) {
  if (!hold) throw new Error('the relay_hold segment needs the maintenance hold');
  // step id → the wait of a gate step that has not ended yet.
  const waits = new Map();
  const sql = db ? {
    run: db.prepare('SELECT trigger_json, parent_run_id, created_at FROM pipeline_runs WHERE id = ?'),
    chainRuns: db.prepare(`SELECT trigger_json FROM pipeline_runs WHERE pipeline_id = ? AND created_at >= ? ORDER BY created_at LIMIT ${CHAIN_RUNS_MAX}`),
    busySteps: db.prepare(`SELECT s.run_id, s.segment, r.seq, r.pipeline_id FROM pipeline_steps s JOIN pipeline_runs r ON r.id = s.run_id
      WHERE s.state = 'running' AND s.superseded_at IS NULL AND r.state IN ('running', 'holding') AND s.run_id != ? ORDER BY s.started_at LIMIT 50`),
    pipelineKey: db.prepare('SELECT key FROM pipelines WHERE id = ?'),
  } : null;

  function logLine(runId, stepId, line) {
    if (!text(dataDir)) return;
    try {
      const dir = path.join(dataDir, 'pipelines', 'runs', runId);
      fsImpl.mkdirSync(dir, { recursive: true });
      fsImpl.appendFileSync(path.join(dir, `${stepId}.log`), `${new Date(clock()).toISOString()} ${line}\n`);
    } catch (error) {
      logger?.warn?.(`[maintenance-hold] the gate's log was not written: ${error?.message || error}`);
    }
  }

  /**
   * Why this run may not hold the relay, or null: a paired relay started it,
   * a run that called it, or a run it was started from (`trigger.chainRoot`,
   * and every run since then of a pipeline in `trigger.chain`: an agent step's
   * session or an event of such a run started this one). What cannot be read
   * refuses.
   */
  function peerRefusal(run) {
    const self = text(selfRelayId());
    if (triggerIsFromPeer(run?.trigger, self)) return 'a paired relay started this run';
    const unread = 'a run this one came from could not be read';
    const seen = new Set();
    const todo = [];
    // The runs a trigger and a parent lead back to; false when the chain has no root to read.
    const follow = (trigger, parentRunId) => {
      if (text(parentRunId)) todo.push(text(parentRunId));
      const chain = Array.isArray(trigger?.chain) ? trigger.chain.map(text).filter(Boolean) : [];
      const root = text(trigger?.chainRoot);
      if (root) todo.push(root);
      if (!chain.length) return null;
      if (!root || !sql) return unread;
      try {
        const since = text(sql.run.get(root)?.created_at);
        if (!since) return unread;
        for (const pipelineId of chain) {
          const rows = sql.chainRuns.all(pipelineId, since);
          if (rows.length >= CHAIN_RUNS_MAX) return 'the run came through too many runs';
          for (const row of rows) if (triggerIsFromPeer(JSON.parse(row.trigger_json || 'null'), self)) return 'a paired relay started a run this one came from';
        }
      } catch { return unread; }
      return null;
    };
    let refusal = follow(run?.trigger, run?.parentRunId);
    while (!refusal && todo.length) {
      const id = todo.shift();
      if (seen.has(id)) continue;
      if (!sql) return unread;
      if (seen.size >= 20) return 'the run came through too many runs';
      seen.add(id);
      let row = null;
      let trigger = null;
      try {
        row = sql.run.get(id);
        trigger = row ? JSON.parse(row.trigger_json || 'null') : null;
      } catch { return unread; }
      if (!row) return unread;
      if (triggerIsFromPeer(trigger, self)) return 'a paired relay started a run this one came from';
      refusal = follow(trigger, row.parent_run_id);
    }
    return refusal;
  }

  function otherRunsSteps(runId) {
    if (!sql) return [];
    try {
      return sql.busySteps.all(runId).map((row) => {
        let pipeline = '';
        try { pipeline = text(sql.pipelineKey.get(row.pipeline_id)?.key); } catch {}
        let type = '';
        try { type = text(typeOf(row.run_id, row.segment)); } catch {}
        return { pipeline, seq: row.seq, segment: row.segment, type };
      });
    } catch (error) {
      // Not readable: not known to be idle.
      return [{ pipeline: '', seq: null, segment: `unreadable (${text(error?.message).slice(0, 80)})`, type: '' }];
    }
  }

  function stop(wait) {
    wait.stopped = true;
    if (wait.timer) timers.clearTimeout(wait.timer);
    wait.timer = null;
    try { wait.killCheck?.(); } catch {}
    waits.delete(wait.stepId);
  }

  function waitedSeconds(wait) {
    return Math.max(0, Math.round((clock() - wait.startedAt) / 1000));
  }

  /** Ends the gate step as not idle; the hold is released first. */
  function endNotIdle(wait, ctx, reason, releaseReason) {
    stop(wait);
    hold.release(releaseReason, { holdId: wait.holdId });
    logLine(wait.runId, wait.stepId, `not idle: ${reason}; the hold is released`);
    ctx.complete({ idle: false, reason, waited_s: waitedSeconds(wait) });
  }

  async function read(wait) {
    let hook = null;
    if (wait.settings.command) {
      hook = { busy: true, reason: 'the check could not run' };
      if (typeof runCheck === 'function') {
        try {
          const started = runCheck({ runId: wait.runId, stepId: `${wait.stepId}${HOOK_STEP_SUFFIX}`, command: wait.settings.command, timeoutMs: HOOK_TIMEOUT_MS });
          wait.killCheck = started?.kill || null;
          const answer = await started.done;
          hook = { busy: answer?.busy !== false, reason: text(answer?.reason) };
        } catch (error) {
          hook = { busy: true, reason: `the check failed (${text(error?.message).slice(0, 120)})` };
        }
        wait.killCheck = null;
      }
    }
    let seen = { host: null, tasks: null };
    let unreadable = null;
    try { seen = activity() || seen; } catch (error) { unreadable = text(error?.message).slice(0, 120) || 'error'; }
    const reading = readRelayBlockers({ host: seen.host, tasks: seen.tasks, steps: otherRunsSteps(wait.runId), hook, watcherMs: wait.settings.watcherMs, now: clock() });
    if (unreadable !== null || !seen.host) {
      const detail = `the relay's activity could not be read${unreadable ? ` (${unreadable})` : ''}`;
      reading.blockers.push({ kind: 'unknown', detail });
      reading.decisions.push(`blocks: ${detail}`);
    }
    return reading;
  }

  async function tick(wait, ctx) {
    wait.timer = null;
    if (wait.stopped) return;
    const reading = await read(wait);
    if (wait.stopped) return;
    const now = clock();
    const signature = reading.decisions.join('\n');
    if (signature !== wait.lastSignature) {
      wait.lastSignature = signature;
      for (const line of reading.decisions) logLine(wait.runId, wait.stepId, line);
      if (!reading.blockers.length) logLine(wait.runId, wait.stepId, `nothing blocks; idle must hold for ${Math.round(wait.settings.settleMs / 1000)} s`);
    }
    if (reading.blockers.length) {
      wait.idleSince = null;
      wait.lastBlockers = reading.blockers;
    } else if (wait.idleSince === null) {
      wait.idleSince = now;
    }
    if (wait.idleSince !== null && now - wait.idleSince >= wait.settings.settleMs) {
      stop(wait);
      if (!hold.markIdle(wait.holdId, wait.settings.leaseMs)) {
        logLine(wait.runId, wait.stepId, 'not idle: the hold ended before the relay was idle');
        ctx.complete({ idle: false, reason: 'the hold ended before the relay was idle', waited_s: waitedSeconds(wait) });
        return;
      }
      const reason = `idle for ${Math.round((now - wait.idleSince) / 1000)} s`;
      logLine(wait.runId, wait.stepId, `idle: ${reason}; the hold stays for ${Math.round(wait.settings.leaseMs / 60_000)} min`);
      if (ctx.complete({ idle: true, reason, waited_s: waitedSeconds(wait), hold_id: wait.holdId }) === false) {
        hold.release('step-ended', { holdId: wait.holdId });
      }
      return;
    }
    if (now >= wait.deadlineAt) {
      const last = blockersText(wait.lastBlockers);
      const reason = reading.blockers.length || !last
        ? `deadline: ${blockersText(reading.blockers) || `the relay was not idle for ${Math.round(wait.settings.settleMs / 1000)} s without a break`}`
        : `deadline: not idle long enough after ${last}`;
      endNotIdle(wait, ctx, reason.slice(0, 2000), 'deadline');
      return;
    }
    const settleLeft = wait.idleSince === null ? Infinity : wait.settings.settleMs - (now - wait.idleSince);
    const delay = Math.max(50, Math.min(wait.settings.pollMs, wait.deadlineAt - now, settleLeft));
    wait.timer = timers.setTimeout(() => { void tick(wait, ctx).catch((error) => failWait(wait, ctx, error)); }, delay);
    wait.timer?.unref?.();
  }

  function failWait(wait, ctx, error) {
    stop(wait);
    hold.release('gate-error', { holdId: wait.holdId });
    ctx.fail({ code: 'handler_error', message: String(error?.message || error).slice(0, 2000) });
  }

  // The hold ended under a waiting gate (the owner's release, its own end): the step ends not idle.
  hold.onChange((change) => {
    if (!change?.released) return;
    for (const wait of [...waits.values()]) {
      if (wait.stopped || hold.live(wait.holdId)) continue;
      const why = change.reason === 'owner' ? 'released by the owner' : `the hold ended (${text(change.reason) || 'released'})`;
      stop(wait);
      logLine(wait.runId, wait.stepId, `not idle: ${why}`);
      wait.ctx.complete({ idle: false, reason: why, waited_s: waitedSeconds(wait) });
    }
  });

  const gate = Object.freeze({
    async start(ctx) {
      const refusal = peerRefusal(ctx.run);
      if (refusal) {
        ctx.fail({ code: RELAY_HOLD_REFUSED_CODE, message: `This relay is not held: ${refusal}. Only a run started on this relay may hold it.` });
        return;
      }
      const settings = relayHoldSettings(ctx.segment, ctx.inputs, clock());
      if (!settings.ok) {
        ctx.fail({ code: 'input_check', message: settings.message });
        return;
      }
      const begun = hold.begin({ runId: ctx.run.id, stepId: ctx.step.id, pipeline: ctx.pipeline?.key || ctx.run.pipelineKey, seq: ctx.run.seq, waitMs: settings.waitMs });
      if (!begun.ok) {
        logLine(ctx.run.id, ctx.step.id, `not held: ${begun.message}`);
        ctx.complete({ idle: false, reason: begun.message, waited_s: 0 });
        return;
      }
      const startedAt = clock();
      const wait = {
        runId: ctx.run.id, stepId: ctx.step.id, holdId: begun.holdId, ctx, settings, startedAt,
        deadlineAt: startedAt + settings.waitMs, idleSince: null, lastBlockers: [], lastSignature: null, timer: null, stopped: false, killCheck: null,
      };
      waits.set(wait.stepId, wait);
      // Never the hold's id: it is the key to the reboot and lives in memory only.
      ctx.setState({ heldSince: new Date(startedAt).toISOString() });
      logLine(wait.runId, wait.stepId, `the relay is held; waiting for idle until ${new Date(wait.deadlineAt).toISOString()}`);
      try {
        await tick(wait, ctx);
      } catch (error) {
        failWait(wait, ctx, error);
      }
    },
    // The hold lived in the runtime before: the relay is not held any more.
    restore(ctx) {
      if (ctx.step?.state !== 'running') return;
      const since = Date.parse(text(ctx.state()?.heldSince));
      logLine(ctx.run.id, ctx.step.id, 'not idle: the relay restarted, the hold ended');
      ctx.complete({ idle: false, reason: 'the relay restarted; the hold ended', waited_s: Number.isFinite(since) ? Math.max(0, Math.round((clock() - since) / 1000)) : 0 });
    },
    cancel(ctx) {
      const wait = waits.get(ctx.step.id);
      if (!wait) return;
      stop(wait);
      hold.release('cancelled', { holdId: wait.holdId });
      logLine(wait.runId, wait.stepId, 'cancelled; the hold is released');
    },
  });

  // -- relay_reboot ---------------------------------------------------------------

  // step id → the timer of a reboot step that waits for the host to go down.
  const rebootWaits = new Map();

  function hostBootedAfter(askedAt) {
    return clock() - Number(uptime()) * 1000 > askedAt;
  }

  const reboot = Object.freeze({
    async start(ctx) {
      const refusal = peerRefusal(ctx.run);
      if (refusal) {
        ctx.fail({ code: RELAY_HOLD_REFUSED_CODE, message: `No reboot: ${refusal}. Only a run started on this relay may reboot its host.` });
        return;
      }
      const holdId = text(ctx.inputs?.[RELAY_HOLD_ID_INPUT]);
      const dryRun = ctx.segment?.dry_run === true;
      const live = hold.live(holdId);
      // Before the runtime ends: the start after the reboot reads when it was asked for.
      if (!dryRun && live && live.runId === ctx.run.id && live.phase === 'idle') ctx.setState({ rebootAsked: new Date(clock()).toISOString() });
      const answer = await hold.reboot({ holdId, runId: ctx.run.id, dryRun });
      if (!answer.ok) {
        ctx.fail({ code: text(answer.code) || RELAY_REBOOT_FAILED_CODE, message: answer.message });
        return;
      }
      if (answer.dryRun) ctx.complete({ rebooted: false, dry_run: true, reason: `dry run: ${answer.command} was not called` });
      // A real reboot: this runtime ends now; restore() ends the step.
    },
    restore(ctx) {
      if (ctx.step?.state !== 'running') return;
      const askedAt = Date.parse(text(ctx.state()?.rebootAsked));
      if (!Number.isFinite(askedAt)) {
        ctx.fail({ code: RELAY_REBOOT_FAILED_CODE, message: 'The relay restarted before the reboot was asked for. The host was not rebooted.' });
        return;
      }
      if (hostBootedAfter(askedAt)) {
        ctx.complete({ rebooted: true, dry_run: false, reason: 'the host rebooted' });
        return;
      }
      // The relay may come up once more while the host goes down: wait out the grace.
      const left = askedAt + REBOOT_GRACE_MS - clock();
      const giveUp = () => {
        rebootWaits.delete(ctx.step.id);
        ctx.fail({ code: RELAY_REBOOT_FAILED_CODE, message: 'The relay is back, but the host did not reboot.' });
      };
      if (left <= 0) return giveUp();
      const timer = timers.setTimeout(giveUp, left);
      timer?.unref?.();
      rebootWaits.set(ctx.step.id, timer);
    },
    cancel(ctx) {
      const timer = rebootWaits.get(ctx.step.id);
      if (timer) timers.clearTimeout(timer);
      rebootWaits.delete(ctx.step.id);
    },
  });

  const hooks = Object.freeze({
    // The run that holds the relay ended (done, failed, cancelled): so does the hold.
    onRunEnded(run) {
      if (run?.id) hold.release('run-ended', { runId: run.id });
    },
    // A gate step ended from outside while it waited: its hold goes with it.
    // A step of the run that holds the relay failed: the run does not go on by itself, so the hold ends.
    onStepEnded(step) {
      if (step?.state === 'failed' && step.runId) hold.release('step-failed', { runId: step.runId });
      const wait = waits.get(text(step?.id));
      if (!wait) return;
      stop(wait);
      hold.release('step-ended', { holdId: wait.holdId });
    },
  });

  return Object.freeze({
    gate,
    reboot,
    hooks,
    stop() {
      for (const wait of [...waits.values()]) stop(wait);
      for (const timer of rebootWaits.values()) timers.clearTimeout(timer);
      rebootWaits.clear();
    },
  });
}
