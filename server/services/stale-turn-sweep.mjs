// The stale-turn sweep, as the runtime wires it: a processing row whose
// worker went silent is recovered (recoverProcessingOlderThan), behind the
// clock guard, and the relay questions past their time are timed out. The
// runtime makes one, where the sweep stood, and keeps the timers and the
// start-up calls. What it reads is set when it is made and never changes, so
// it is read then; whether the CLI is online is read from deps at each call.
// The clock guard has one instance, made here. The interval's timer calls
// noteSweepTimer before each tick, also when the storage hold skips the tick,
// so the sweep knows when the next one is due and a late one shows a stall
// (services/relay-stall-clock.mjs).

import { turnCeilingMinutesToMs } from '../../shared/turn-ceiling.mjs';
import { createStaleRecoveryClockGuard } from './stale-recovery-clock-guard.mjs';
import { relayStallClock, STALE_RECOVERY_INTERVAL_MS } from './relay-stall-clock.mjs';

export { STALE_RECOVERY_INTERVAL_MS };

export function createStaleTurnSweep(deps) {
  const {
    stmts,
    io,
    processingTimeoutMs,
    OFFLINE_STALE_RECOVER_MS,
    getTurnCeilingMinutes,
    addMsIso,
    recoverProcessingOlderThan,
    restartResumeService,
    runtimeLogPrefix,
    stallClock = relayStallClock,
    now = () => Date.now(),
  } = deps;

  // Auto-recover messages whose worker has gone silent (e.g. after a CLI crash).
  //
  // The window is measured from the last heartbeat that named the message, not
  // from when the turn began, so a turn stays alive for as long as its worker
  // keeps reporting it — however many minutes of tool calls and subagents that
  // takes. The separate, user-configurable ceiling is the only elapsed-time cap;
  // it counts from the last answered question rather than from the start, and
  // both exempt a turn that is waiting on an unanswered question (continuation
  // rows included — an interview hangs its cards on one).
  //
  // After a wall-clock jump (the host slept, the event loop was blocked) every
  // heartbeat looks old at once although the workers may be alive: the guard
  // skips recovery for a full inactivity window, so a live worker can report.
  const staleRecoveryClockGuard = createStaleRecoveryClockGuard({
    now,
    intervalMs: STALE_RECOVERY_INTERVAL_MS,
    graceMs: Math.max(processingTimeoutMs, 60_000),
    log: (line) => console.log(`${runtimeLogPrefix()}${line}`),
  });
  // Within a relay stall's grace nothing is recovered; a tick of a phase in
  // which a timer ran late sweeps after the waiting reports were read.
  const stallKey = Symbol('stale sweep interval');
  let sweepDue = null;
  function noteSweepTimer() {
    const due = sweepDue;
    sweepDue = stallClock.plan(STALE_RECOVERY_INTERVAL_MS);
    stallClock.expect(stallKey, sweepDue);
    if (due) stallClock.noteLate(due);
  }

  function recoverStaleMessages() {
    if (staleRecoveryClockGuard.tick().skip) return;
    // The tick itself stays: the guard reads the gaps between ticks, and a timer
    // that slept while nothing ran would look like a clock jump. Only the work
    // is skipped while no row is processing and no restart outcome is open.
    if (!stmts.hasProcessingRow.get() && !restartResumeService.pending().length) return;
    const verdict = stallClock.verdict(null);
    if (verdict === 'grace') return;
    if (verdict === 'defer') stallClock.defer(sweep);
    else sweep();
  }

  function sweep() {
    const staleWindowMs = deps.cliOnline
      ? processingTimeoutMs
      : Math.min(processingTimeoutMs, OFFLINE_STALE_RECOVER_MS);
    const cutoff = new Date(now() - staleWindowMs).toISOString();
    const ceilingMs = turnCeilingMinutesToMs(getTurnCeilingMinutes());
    const ceilingBeforeIso = ceilingMs > 0 ? new Date(now() - ceilingMs).toISOString() : null;
    const requeueAt = addMsIso(deps.cliOnline ? 30_000 : 2_000);
    const recoveredRows = recoverProcessingOlderThan(cutoff, requeueAt, { ceilingBeforeIso });
    // Turns of the start that ended on their own decide their session's note.
    try { restartResumeService.tick(); } catch {}
    if (recoveredRows.length > 0) {
      const ceilingNote = ceilingBeforeIso ? `, ceiling ${Math.round(ceilingMs / 60_000)}min` : '';
      console.log(
        `${runtimeLogPrefix()}Recovered ${recoveredRows.length} stale message(s) after ${Math.round(staleWindowMs / 1000)}s without worker activity${ceilingNote} (cliOnline=${deps.cliOnline})`
      );
    }
  }

  function expirePendingQuestions() {
    const now = new Date().toISOString();
    const expired = stmts.expireQuestions.all(now);
    if (expired.length > 0) {
      // Log id + age: a question timing out seconds after creation is a bug (a
      // zero timeout), not a user walking away, and the age is what shows that.
      const nowMs = Date.parse(now);
      const detail = expired
        .map((row) => {
          const ageMs = nowMs - new Date(row.created_at || now).getTime();
          return `${String(row.id || '').slice(0, 8)} age=${Math.max(0, Math.round(ageMs / 1000))}s`;
        })
        .join(', ');
      console.log(`${runtimeLogPrefix()}Timed out ${expired.length} relay question(s): ${detail}`);
      io.emit('relay_question_changed', { expired: expired.length, ids: expired.map((row) => row.id) });
    }
  }

  return { recoverStaleMessages, expirePendingQuestions, noteSweepTimer };
}
