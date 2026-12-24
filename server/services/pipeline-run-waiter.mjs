'use strict';

/**
 * run_pipeline's wait (`wait_seconds`): the caller hears how a run went
 * without asking again, as long as it ends or holds inside the wait.
 *
 * - `runOutcome(read)`: a run as read_run's full view answers it (`{ run }`)
 *   mapped to what the agent reads at once: `{ status: ok|failed|cancelled|
 *   skipped, outputs, skippedAfterFailure? }` for an ended run (the count of
 *   steps failure.skip ended as skipped, when there are any), `{ status: 'held', cards }` for one
 *   that waits on the owner's cards, `{ status: 'paused', reason }` for one
 *   held without a card, null while it is queued or running (when the wait
 *   runs out: `unsettledStatus(state)`, queued or running).
 * - `createPipelineRunWaiter()`: `notify(detail)` takes every run or step
 *   change of the engine (its onChange); `wait({ runId, seconds, settled,
 *   signal })` resolves with `settled()`'s first answer that is not null,
 *   asked at once and after each change of that run (on a later microtask,
 *   so the engine's write is done), or null when the time runs out or
 *   `signal` aborts. Nothing polls: one timer per wait, no loop.
 */

import { Buffer } from 'node:buffer';

export const RUN_OUTCOME_STATUSES = Object.freeze({ succeeded: 'ok', failed: 'failed', cancelled: 'cancelled', skipped: 'skipped' });
// The most the answer carries of a run's outputs (a step's result may be as large).
export const RUN_OUTPUTS_MAX_BYTES = 64 * 1024;
// A paired relay's run_pipeline waits there at most this long, inside the
// peer client's request timeout (15 s); the caller goes on reading the run.
export const PEER_HOP_WAIT_MAX_SECONDS = 10;
// The caller's reads of a paired relay's run after that hop: the first pause,
// doubled after each read up to the last (2, 4, 8, 10, 10, ... s).
export const PEER_READ_FIRST_MS = 2_000;
export const PEER_READ_MAX_MS = 10_000;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The outputs as the answer carries them: as read_run has them (a file is
 * its ref), left out past RUN_OUTPUTS_MAX_BYTES (read_run reads them).
 */
function outputsOf(run) {
  const outputs = isPlainObject(run.outputs) ? run.outputs : {};
  const bytes = Buffer.byteLength(JSON.stringify(outputs), 'utf8');
  if (bytes <= RUN_OUTPUTS_MAX_BYTES) return { outputs };
  return { outputs: null, outputsOmitted: { bytes, max: RUN_OUTPUTS_MAX_BYTES, note: 'larger than the answer carries; read_run {run} reads them' } };
}

/**
 * read_run's full answer → the outcome a wait answers at once: an ended run
 * (ok, failed, cancelled, skipped, with its outputs), a held one (held, with
 * every card it waits on: { id, text, options }; id is the card's, else the
 * hold's), a paused one (paused, with why), or null while it goes on.
 */
export function runOutcome(read) {
  const run = isPlainObject(read?.run) ? read.run : null;
  if (!run) return null;
  const status = RUN_OUTCOME_STATUSES[run.state];
  if (status) {
    // Steps failure.skip ended as skipped: an ok run can say it went on past failures.
    const skipped = Number.isInteger(run.skippedAfterFailure) && run.skippedAfterFailure > 0 ? { skippedAfterFailure: run.skippedAfterFailure } : {};
    return { status, ...outputsOf(run), ...(status === 'failed' && run.error ? { error: run.error } : {}), ...skipped };
  }
  if (run.state !== 'holding') return null;
  const holds = Array.isArray(run.holds) ? run.holds : [];
  const cards = holds.filter((entry) => isPlainObject(entry?.ask) && text(entry.ask.question)).map((entry) => ({
    id: text(entry.cardId) || text(entry.id) || null,
    text: text(entry.ask.question),
    ...(Array.isArray(entry.ask.options) && entry.ask.options.length ? { options: entry.ask.options } : {}),
  }));
  if (cards.length) return { status: 'held', cards };
  return { status: 'paused', reason: text(run.waitReason) || 'paused' };
}

/** A run the wait ran out on: queued (autostart false, or behind others) or running. */
export const unsettledStatus = (state) => (state === 'queued' ? 'queued' : 'running');

export function createPipelineRunWaiter({
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle) },
  logger = console,
} = {}) {
  // runId → the checks of the waits on it.
  const waits = new Map();

  function notify(detail) {
    const set = waits.get(text(detail?.runId));
    if (!set) return;
    for (const check of [...set]) Promise.resolve().then(check);
  }

  function wait({ runId, seconds, settled, signal = null } = {}) {
    const id = text(runId);
    const ms = Math.max(0, Number(seconds) || 0) * 1000;
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (timer) timers.clearTimeout(timer);
        const set = waits.get(id);
        set?.delete(check);
        if (set && !set.size) waits.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
        resolve(value);
      };
      function check() {
        if (done) return;
        let outcome = null;
        try {
          outcome = settled();
        } catch (error) {
          logger?.warn?.(`[pipelines] a run_pipeline wait could not read run ${id}: ${error?.code || error?.message || error}`);
          return finish(null);
        }
        if (outcome) finish(outcome);
      }
      function onAbort() { finish(null); }
      if (!id || typeof settled !== 'function' || signal?.aborted) return finish(null);
      // Registered before the first look: a change on the next tick is heard.
      if (!waits.has(id)) waits.set(id, new Set());
      waits.get(id).add(check);
      check();
      if (done) return;
      if (!ms) return finish(null);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = timers.setTimeout(() => finish(null), ms);
      timer?.unref?.();
    });
  }

  /** How many waits are open (tests). */
  const open = () => [...waits.values()].reduce((sum, set) => sum + set.size, 0);

  return { notify, wait, open };
}
