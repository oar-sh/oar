import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRelayStallClock,
  STALL_THRESHOLD_MS,
  STALL_GRACE_MS,
  STALL_SERIES_CAP_MS,
  STALL_SERIES_QUIET_MS,
  STALE_RECOVERY_INTERVAL_MS,
  UNSEEN_STALL_MAX_MS,
} from './relay-stall-clock.mjs';

// The clock over fake time: `mono` and `wall` move together unless a test
// steps the wall clock alone; setImmediate callbacks wait in `immediates`
// until checkPhase() runs them.
function harness() {
  const t = { mono: 1_000_000, wall: Date.parse('2026-01-01T00:00:00Z') };
  const immediates = [];
  const logs = [];
  const clock = createRelayStallClock({
    nowMono: () => t.mono,
    nowWall: () => t.wall,
    setImmediateImpl: (fn) => immediates.push(fn),
    log: (line) => logs.push(line),
  });
  return {
    t,
    clock,
    logs,
    pass(ms) { t.mono += ms; t.wall += ms; },
    checkPhase() { while (immediates.length) immediates.shift()(); },
  };
}

test('the values: 5 s threshold, 30 s grace, a 5 min cap per series, 5 quiet min end one; the cutoff is the sweep interval plus the threshold', () => {
  assert.equal(STALL_THRESHOLD_MS, 5_000);
  assert.equal(STALL_GRACE_MS, 30_000);
  assert.equal(STALL_SERIES_CAP_MS, 300_000);
  assert.equal(STALL_SERIES_QUIET_MS, 300_000);
  assert.equal(STALE_RECOVERY_INTERVAL_MS, 15_000);
  assert.equal(UNSEEN_STALL_MAX_MS, 20_000);
});

test('a timer up to the threshold late is no stall; one past it opens a grace of 30 s', () => {
  const h = harness();
  const onTime = h.clock.plan(10_000);
  h.pass(15_000);
  assert.equal(h.clock.noteLate(onTime), 5_000);
  assert.equal(h.clock.inGrace(), false);
  const late = h.clock.plan(10_000);
  h.pass(15_001);
  h.clock.noteLate(late);
  assert.equal(h.clock.inGrace(), true);
  assert.equal(h.clock.graceRemainingMs(), 30_000);
  h.pass(29_999);
  assert.equal(h.clock.inGrace(), true);
  h.pass(1);
  assert.equal(h.clock.inGrace(), false);
  assert.deepEqual(h.logs, ['Relay stalled: a timer ran 5s late; workers are not judged by their silence for 30s']);
});

test('lateness is the larger of the monotonic and the wall gap: a host asleep moves only the wall clock', () => {
  const h = harness();
  const due = h.clock.plan(10_000);
  h.t.mono += 10_000;
  h.t.wall += 6 * 3600_000;
  assert.equal(h.clock.noteLate(due), 6 * 3600_000 - 10_000);
  assert.equal(h.clock.inGrace(), true);
});

test('a wall clock that steps back neither opens nor prolongs a grace; the grace runs on the monotonic clock', () => {
  const h = harness();
  const due = h.clock.plan(10_000);
  h.t.wall -= 3600_000;
  h.pass(10_000);
  assert.equal(h.clock.noteLate(due), 0, 'a step back is no stall');
  assert.equal(h.clock.inGrace(), false);
  // A stall, then the wall steps back inside its grace: the grace ends on time.
  const stalled = h.clock.plan(10_000);
  h.pass(40_000);
  h.clock.noteLate(stalled);
  h.t.wall -= 3600_000;
  h.t.mono += 30_000;
  assert.equal(h.clock.inGrace(), false);
  // And forward: counted as a stall, like a resume.
  const next = h.clock.plan(10_000);
  h.t.wall += 3600_000;
  h.t.mono += 1_000;
  h.clock.noteLate(next);
  assert.equal(h.clock.inGrace(), true);
});

test('a series gives at most 5 min of grace from its first stall; after that a stall opens none', () => {
  const h = harness();
  const firstAt = h.t.mono;
  let lastGraceEnd = 0;
  // A 20 s stall every 21 s, endlessly.
  for (let i = 0; i < 40; i += 1) {
    const due = h.clock.plan(0);
    h.pass(20_000);
    h.clock.noteLate(due);
    if (h.clock.inGrace()) lastGraceEnd = h.t.mono + h.clock.graceRemainingMs();
    h.pass(1_000);
    h.checkPhase();
  }
  assert.equal(lastGraceEnd, firstAt + 20_000 + STALL_SERIES_CAP_MS);
  const due = h.clock.plan(0);
  h.pass(20_000);
  h.clock.noteLate(due);
  assert.equal(h.clock.inGrace(), false);
  // One line at the start and one for the cap, not one per stall.
  assert.deepEqual(h.logs, [
    'Relay stalled: a timer ran 20s late; workers are not judged by their silence for 30s',
    'Relay stalls: the 300s of grace of this series are used up; a late timer judges again once the waiting reports are read',
  ]);
});

test('a series ends after 5 min without a stall, with one line naming its stalls and the longest; the next stall begins a new one', () => {
  const h = harness();
  for (const ms of [20_000, 50_000, 7_000]) {
    const due = h.clock.plan(0);
    h.pass(ms);
    h.clock.noteLate(due);
    h.checkPhase();
  }
  h.pass(STALL_SERIES_QUIET_MS - 1);
  h.clock.inGrace();
  assert.equal(h.logs.length, 1);
  h.pass(1);
  h.clock.inGrace();
  assert.equal(h.logs[1], 'Relay stalls over: 3 stall(s), the longest 50s; none for 300s');
  const due = h.clock.plan(0);
  h.pass(20_000);
  h.clock.noteLate(due);
  assert.equal(h.clock.inGrace(), true, 'a full grace again');
  assert.equal(h.clock.graceRemainingMs(), STALL_GRACE_MS);
  assert.equal(h.logs.length, 3);
});

test('verdict: grace inside the grace; past the cap a late tick defers until the check phase, and so does any tick of that phase', () => {
  const h = harness();
  const a = h.clock.plan(0);
  h.pass(20_000);
  assert.equal(h.clock.verdict(a), 'grace');
  h.checkPhase();
  // Spend the cap.
  for (let i = 0; i < 20; i += 1) {
    const due = h.clock.plan(0);
    h.pass(20_000);
    h.clock.noteLate(due);
    h.checkPhase();
  }
  h.pass(STALL_GRACE_MS);
  const late = h.clock.plan(0);
  const onTime = h.clock.plan(20_000);
  h.pass(20_000);
  assert.equal(h.clock.verdict(late), 'defer');
  assert.equal(h.clock.verdict(onTime), 'defer', 'a tick in the same timers phase waits too');
  assert.equal(h.clock.holdsJudgment(), true, 'a report read in that phase does not decide');
  h.checkPhase();
  assert.equal(h.clock.holdsJudgment(), false);
  const later = h.clock.plan(1_000);
  h.pass(1_000);
  assert.equal(h.clock.verdict(later), 'now');
});

test('catchUp counts an overdue timer once; when it fires afterwards it is not a second stall', () => {
  const h = harness();
  const key = Symbol('timer');
  const due = h.clock.plan(15_000);
  h.clock.expect(key, due);
  h.pass(15_000 + STALL_THRESHOLD_MS);
  h.clock.catchUp();
  assert.equal(h.clock.inGrace(), false, 'at the threshold: not yet');
  h.pass(10_000);
  h.clock.catchUp();
  assert.equal(h.clock.inGrace(), true);
  assert.equal(h.clock.holdsJudgment(), true);
  h.checkPhase();
  h.clock.catchUp();
  h.clock.forget(key);
  h.clock.noteLate(due);
  // Past the quiet spell the series line counts the stalls.
  h.pass(STALL_SERIES_QUIET_MS);
  h.clock.inGrace();
  assert.equal(h.logs.at(-1), 'Relay stalls over: 1 stall(s), the longest 15s; none for 300s');
  assert.equal(h.logs.length, 2);
});

test('a forgotten timer is not caught up', () => {
  const h = harness();
  const key = Symbol('timer');
  h.clock.expect(key, h.clock.plan(1_000));
  h.clock.forget(key);
  h.pass(60_000);
  h.clock.catchUp();
  assert.equal(h.clock.inGrace(), false);
});
