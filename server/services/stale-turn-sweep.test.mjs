import test from 'node:test';
import assert from 'node:assert/strict';

import { createStaleTurnSweep } from './stale-turn-sweep.mjs';

// The sweep over fakes. Whether the CLI is online is the runtime's let: it
// throws if read while the sweep is made; afterwards it is read at each call.
function harness({ processing = true, expired = [] } = {}) {
  let made = false;
  const state = { cliOnline: true };
  const recovered = [];
  const emitted = [];
  const deps = {
    stmts: {
      hasProcessingRow: { get: () => processing },
      expireQuestions: { all: () => expired },
    },
    io: { emit: (event, payload) => emitted.push([event, payload]) },
    processingTimeoutMs: 600_000,
    OFFLINE_STALE_RECOVER_MS: 45_000,
    getTurnCeilingMinutes: () => 0,
    addMsIso: (ms) => new Date(Date.now() + ms).toISOString(),
    recoverProcessingOlderThan: (cutoff, requeueAt) => { recovered.push({ cutoff, requeueAt }); return []; },
    restartResumeService: { pending: () => [], tick: () => {} },
    runtimeLogPrefix: () => '',
  };
  Object.defineProperty(deps, 'cliOnline', {
    get() {
      if (!made) throw new Error('cliOnline read while the sweep was made');
      return state.cliOnline;
    },
  });
  const sweep = createStaleTurnSweep(deps);
  made = true;
  return { sweep, state, recovered, emitted };
}

test('hands back the stale recovery, the question expiry and the note for its interval timer', () => {
  assert.deepEqual(Object.keys(harness().sweep).sort(), ['expirePendingQuestions', 'noteSweepTimer', 'recoverStaleMessages']);
});

test('the window follows whether the CLI is online, read at each tick', () => {
  const { sweep, state, recovered } = harness();
  sweep.recoverStaleMessages();
  state.cliOnline = false;
  sweep.recoverStaleMessages();
  assert.equal(recovered.length, 2);
  const windowOf = ({ cutoff }) => Date.now() - Date.parse(cutoff);
  assert.ok(windowOf(recovered[0]) > 500_000, 'online: the processing timeout');
  assert.ok(windowOf(recovered[1]) < 60_000, 'offline: the shorter window');
});

test('nothing is recovered while no row is processing', () => {
  const { sweep, recovered } = harness({ processing: false });
  sweep.recoverStaleMessages();
  assert.deepEqual(recovered, []);
});

test('expired questions are announced once', () => {
  const log = console.log;
  console.log = () => {};
  try {
    const { sweep, emitted } = harness({ expired: [{ id: 'question-1', created_at: new Date().toISOString() }] });
    sweep.expirePendingQuestions();
    assert.deepEqual(emitted, [['relay_question_changed', { expired: 1, ids: ['question-1'] }]]);
  } finally {
    console.log = log;
  }
});
