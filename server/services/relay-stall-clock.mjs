'use strict';

// The relay's own stalls. A worker is judged by how long it has been silent:
// the CLI presence deadline, the stale-turn sweep and the heartbeat's
// recovery of the rows a worker no longer names. When the relay itself was
// stalled (a blocked event loop, a frozen process, a host asleep) the timers
// that judge fire late, all at once, and before the reports that waited in
// the sockets meanwhile are read: live workers look silent (live: a minute's
// freeze, then CLI OFFLINE, the running turn recovered, the worker's writes
// refused as stale attempts and its finished turn lost).
//
// A judging timer knows when it was due. One that fires more than the
// threshold late is a stall: for a grace period no worker is judged by its
// silence, so a live one can report. A series of stalls (it ends after a
// quiet spell without one) gives at most the cap of grace, counted from its
// first stall; after that the judges work as before, but a late tick still
// waits for one poll phase first, so the reports already waiting are read
// before it judges. Lateness is the larger of the monotonic and the
// wall-clock gap (a host asleep stops the one, a stalled loop moves both); the
// grace itself is kept on the monotonic clock, so a wall clock that steps
// back neither opens nor prolongs one.

export const STALL_THRESHOLD_MS = 5_000;
export const STALL_GRACE_MS = 30_000;
export const STALL_SERIES_CAP_MS = 5 * 60_000;
export const STALL_SERIES_QUIET_MS = 5 * 60_000;
// The stale sweep's interval. Its timer always runs, so a stall longer than
// the interval and the threshold together is always seen by it before the
// reports that waited are read; a shorter one may pass unseen.
export const STALE_RECOVERY_INTERVAL_MS = 15_000;
export const UNSEEN_STALL_MAX_MS = STALE_RECOVERY_INTERVAL_MS + STALL_THRESHOLD_MS;

const seconds = (ms) => Math.round(ms / 1000);

export function createRelayStallClock({
  nowMono = () => performance.now(),
  nowWall = () => Date.now(),
  thresholdMs = STALL_THRESHOLD_MS,
  graceMs = STALL_GRACE_MS,
  capMs = STALL_SERIES_CAP_MS,
  quietMs = STALL_SERIES_QUIET_MS,
  setImmediateImpl = setImmediate,
  log = (line) => console.log(line),
} = {}) {
  // The planned times of the armed judging timers, for catchUp.
  const expected = new Map();
  let graceUntilMono = -Infinity;
  // { startMono, lastMono, stalls, longestMs, capUsed, logged } while a
  // series runs.
  let series = null;
  // From a late tick until the next check phase: the poll phase between reads
  // the reports that waited, and none of them decides on its own.
  let latePhase = false;
  let latePhaseEnding = false;

  /** A timer armed now for `delayMs`: its planned time. */
  function plan(delayMs) {
    const delay = Math.max(0, Number(delayMs) || 0);
    return { mono: nowMono() + delay, wall: nowWall() + delay, counted: false };
  }

  function lateBy(due) {
    if (!due) return 0;
    return Math.max(0, nowMono() - due.mono, nowWall() - due.wall);
  }

  function endSeriesIfQuiet(atMono) {
    if (!series || atMono - series.lastMono < quietMs) return;
    log(`Relay stalls over: ${series.stalls} stall(s), the longest ${seconds(series.longestMs)}s; none for ${seconds(quietMs)}s`);
    series = null;
  }

  /**
   * A timer planned at `due` fires (or is overdue): how late, in ms. Past the
   * threshold it is a stall, counted once per planned time.
   */
  function noteLate(due) {
    const late = lateBy(due);
    if (late <= thresholdMs) return late;
    latePhase = true;
    if (!latePhaseEnding) {
      latePhaseEnding = true;
      setImmediateImpl(() => { latePhaseEnding = false; latePhase = false; });
    }
    if (due.counted) return late;
    due.counted = true;
    const at = nowMono();
    endSeriesIfQuiet(at);
    if (!series) series = { startMono: at, lastMono: at, stalls: 0, longestMs: 0, capUsed: false, logged: false };
    series.stalls += 1;
    series.lastMono = at;
    series.longestMs = Math.max(series.longestMs, late);
    const until = Math.min(at + graceMs, series.startMono + capMs);
    if (!series.logged) {
      series.logged = true;
      log(`Relay stalled: a timer ran ${seconds(late)}s late; workers are not judged by their silence for ${seconds(Math.max(0, until - at))}s`);
    }
    if (until < at + graceMs && !series.capUsed) {
      series.capUsed = true;
      log(`Relay stalls: the ${seconds(capMs)}s of grace of this series are used up; a late timer judges again once the waiting reports are read`);
    }
    graceUntilMono = Math.max(graceUntilMono, until);
    return late;
  }

  function inGrace() {
    const at = nowMono();
    endSeriesIfQuiet(at);
    return at < graceUntilMono;
  }

  /**
   * The armed timers already overdue count as stalls now, each once: a
   * report read before them in the poll phase. When such a timer fires it is
   * still late (its tick waits for a poll phase) but no second stall.
   */
  function catchUp() {
    for (const due of expected.values()) {
      if (!due.counted && lateBy(due) > thresholdMs) noteLate(due);
    }
  }

  /**
   * What a judging timer planned at `due` does now: 'grace' (judge nothing;
   * look again when the grace is over), 'defer' (it or another timer of this
   * phase ran late: judge after the next poll phase, through defer(), late or
   * not) or 'now'.
   */
  function verdict(due) {
    catchUp();
    noteLate(due);
    if (inGrace()) return 'grace';
    return latePhase ? 'defer' : 'now';
  }

  return {
    plan,
    lateBy,
    noteLate,
    verdict,
    inGrace,
    // A report must not decide now: within a grace, or read in a late phase.
    holdsJudgment: () => latePhase || inGrace(),
    graceRemainingMs: () => Math.max(0, graceUntilMono - nowMono()),
    defer: (fn) => setImmediateImpl(fn),
    expect: (key, due) => { expected.set(key, due); },
    forget: (key) => { expected.delete(key); },
    catchUp,
    thresholdMs,
  };
}

// The runtime's one clock: the presence, the sweep and the heartbeat route
// share it unless they are given their own.
export const relayStallClock = createRelayStallClock();
