'use strict';

// The sends into an agent or check step's session and the stop of its turn
// (pipeline-executors.mjs; the engine's side is pipeline-turn-stop.mjs). Each
// send's message id is chosen and noted on the step before the send goes out,
// so a stop always has it. A stop waits up to one grace in all: for the sends
// still out, then for the step's prompts to end. A send still out after that
// is not taken for ended: once it lands, the turn it started is stopped and
// the step's turnStop says what came of it. A nudge into a step that no longer
// runs is refused before it goes out.

import { randomUUID } from 'node:crypto';

import { REMOTE_RELAY_ERROR_CODES } from '../../shared/remote-relay-contract.mjs';
import { PIPELINE_RUN_ERRORS, PipelineRunError } from './pipeline-engine.mjs';

const FINAL_TURN = new Set(['done', 'failed', 'stopped', 'cancelled']);
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const clip = (value, max = 300) => text(String(value ?? '')).slice(0, max);

/**
 * `runs`: the run repository; `calls()`: the dispatcher's pipelineCalls;
 * `stopCtxOf(stored, local)`: the call context toward the step's relay;
 * `liveConversationId`, `isLocal`, `queueStatus(id)` (this relay's queue row
 * status), `stopPoll(stepId)`, `timers`, `now`, `iso`, `stopGraceMs`, `stopCheckMs`.
 */
export function createStepStop({ runs, calls, stopCtxOf, liveConversationId, isLocal, queueStatus, stopPoll, timers, now, iso, stopGraceMs, stopCheckMs }) {
  const sending = new Map(); // step id -> Map(send promise -> its chosen id) of the sends not answered yet

  const stillRunning = (stepId) => {
    const row = runs.stepById(stepId);
    return Boolean(row && !row.superseded_at && row.state === 'running');
  };

  /** A nudge into a step that no longer runs (its run cancelled or stopped meanwhile) does not go out. */
  function refuseEnded(stepId) {
    if (stillRunning(stepId)) return;
    throw new PipelineRunError(PIPELINE_RUN_ERRORS.runState, 'the step no longer runs: the nudge was not sent', { state: text(runs.stepById(stepId)?.state) });
  }

  /**
   * Adds `ids` to the step's `key` list in its stored state (queueMessageIds:
   * its own prompts and reminders; stopMessageIds: a maintainer's nudges),
   * also when the step ended while the send was out: its stopTurn acts on them.
   * `instead`: a chosen id the session did not take; the taken one stands in its place.
   */
  function noteStopIds(stepId, key, ids, instead = '') {
    const row = runs.stepById(stepId);
    const add = ids.map((id) => text(id)).filter(Boolean);
    if (!row || !add.length) return;
    let state = {};
    try { state = JSON.parse(row.handler_json || '{}') || {}; } catch {}
    const kept = isMap(state.__executor) ? state.__executor : {};
    const had = Array.isArray(kept[key]) ? kept[key] : [];
    const at = instead ? had.indexOf(instead) : -1;
    const base = at < 0 ? had : [...had.slice(0, at), ...add, ...had.slice(at + 1)];
    const merged = [...new Set([...base, ...add])].slice(-50);
    if (at < 0 && merged.length === had.length) return;
    runs.updateStep(row.id, { handler_json: JSON.stringify({ ...state, __executor: { ...kept, [key]: merged } }) }, iso());
  }

  /**
   * One send into a step's session, its id chosen before it goes out (a paired
   * relay's dispatcher queues it under that id): `send(id)` answers the id the
   * session took. Until it answers, the step's stopTurn waits for it; an id the
   * session took that differs from the chosen one replaces it in the step's `key` list.
   */
  async function sendTracked(stepId, key, send) {
    const chosen = randomUUID();
    const out = Promise.resolve().then(() => send(chosen));
    const open = sending.get(stepId) || new Map();
    sending.set(stepId, open.set(out, chosen));
    try {
      const messageId = text(await out);
      if (messageId && messageId !== chosen) noteStopIds(stepId, key, [messageId], chosen);
      return messageId;
    } finally {
      open.delete(out);
      if (!open.size && sending.get(stepId) === open) sending.delete(stepId);
    }
  }

  /** Waits for `promises` to settle or `ms` to pass, whichever is first; the timer is cleared either way. */
  async function settledOrAfter(promises, ms) {
    let handle = null;
    try {
      await Promise.race([Promise.allSettled(promises), new Promise((resolve) => { handle = timers.setTimeout(resolve, ms); handle?.unref?.(); })]);
    } finally {
      timers.clearTimeout?.(handle);
    }
  }

  /**
   * The engine's stopTurn of an agent or check step that ended. Only the
   * step's own prompts are acted on, each by its message id, so another turn
   * in the session (the owner's, another run's) is never stopped: a prompt
   * still queued is withdrawn (cancel-queued-turn), the turn it runs is
   * stopped (cancel-turn with its messageId, as relay_tool stop), one steered
   * into another turn is pulled back out. Here with the step scope, toward
   * that session alone; on a paired relay through the pairing, which may stop
   * but not withdraw. Until the step's prompts have ended or `stopGraceMs`
   * passed, the wait for its sends still out included. { outcome: stopped |
   * idle | ignored | not_withdrawn | failed, acknowledgement, message?, after? };
   * null when the step queued no prompt. `after`: with a send still out, what
   * the stop of its turn came to once it landed.
   */
  async function stopTurn(ctx) {
    const stepId = ctx.step.id;
    if (!text(runs.stepById(stepId)?.conversation_id)) return null;
    const grace = Math.max(0, Number(stopGraceMs) || 0);
    const until = now() + grace;
    // A send still out (its id is noted already): its prompt is acted on once it landed, within the grace.
    const out = [...(sending.get(stepId)?.keys() || [])];
    if (out.length) await settledOrAfter(out, grace);
    const row = runs.stepById(stepId);
    const recorded = text(row?.conversation_id);
    const kept = ctx.state().__executor || {};
    // Sends still out now: their chosen ids are unknown to the session yet, so no answer about them means "ended".
    const late = new Map(sending.get(stepId) || []);
    const unsent = new Set(late.values());
    // Its prompts and reminders, and the maintainer's nudges into its session.
    const ids = [...new Set([...(kept.queueMessageIds || []), ...(kept.stopMessageIds || [])].map((id) => text(id)).filter(Boolean))].filter((id) => !unsent.has(id));
    if (!recorded || (!ids.length && !late.size)) return null;
    stopPoll(stepId);
    const stored = text(row.relay);
    const local = !stored || isLocal(stored);
    const session = local ? text(liveConversationId(recorded)) || recorded : recorded;
    const secs = Math.round(grace / 1000);
    const first = ids.length ? await act({ ctx, stored, local, session, ids, until, secs }) : { outcome: 'idle', acknowledgement: 'already-finished' };
    if (!late.size) return first;
    const after = Promise.allSettled([...late.keys()]).then((sent) => {
      const taken = [...new Set(sent.filter((one) => one.status === 'fulfilled').map((one) => text(one.value)).filter(Boolean))];
      if (!taken.length) return first;
      return act({ ctx, stored, local, session, ids: taken, until: now() + grace, secs });
    });
    const waiting = `a send into its session was still out ${secs} s after the stop: its turn is stopped once the send lands`;
    if (['stopped', 'idle'].includes(first.outcome)) return { outcome: 'failed', acknowledgement: first.acknowledgement, message: waiting, after };
    return { ...first, message: `${first.message ? `${first.message}; ` : ''}${waiting}`, after };
  }

  /** Acts on the step's prompts `ids` until they have ended or `until` passed: the stop's result. */
  async function act({ ctx, stored, local, session, ids, until, secs }) {
    const path = (action) => `/api/conversation/${encodeURIComponent(session)}/${action}`;
    let acknowledgement = '';
    let acted = false;
    try {
      const stopCtx = await stopCtxOf(stored, local, ctx);
      if (local) stopCtx.callerAuth = { internal: true, pipelineStep: { conversationId: session } };
      // queued (no worker took it), running (its own turn, or steered into one) or ended.
      const stateOf = async (id) => {
        if (local) {
          const status = text(queueStatus(id));
          return ['pending', 'parked'].includes(status) ? 'queued' : status === 'processing' ? 'running' : 'ended';
        }
        // One the peer never took (a reminder whose send failed) runs no turn there.
        const status = text((await calls().actions.wait(stopCtx, { session, message_id: id, wait_seconds: 0 }).catch((error) => {
          if (error?.code === REMOTE_RELAY_ERROR_CODES.notFound) return { status: 'done' };
          throw error;
        }))?.status);
        return FINAL_TURN.has(status) ? 'ended' : status === 'queued' ? 'queued' : 'running';
      };
      const ask = async (action, id) => {
        const answer = await calls().call(stopCtx, 'POST', path(action), { body: { messageId: id } });
        acknowledgement = text(answer?.acknowledgement) || acknowledgement;
        if (answer?.queued === true || answer?.cancelled === true || ['already-requested', 'cancel-requested'].includes(acknowledgement)) acted = true;
        return acknowledgement;
      };
      const open = async () => {
        const left = [];
        for (const id of ids) {
          const state = await stateOf(id);
          if (state !== 'ended') left.push({ id, state });
        }
        return left;
      };
      let left = await open();
      if (!left.length) return { outcome: 'idle', acknowledgement: 'already-finished' };
      const asked = new Map(); // message id -> the state it was last acted on in
      for (;;) {
        for (const { id, state } of left) {
          if (asked.get(id) === state) continue;
          asked.set(id, state);
          if (state === 'queued' && local) await ask('cancel-queued-turn', id);
          // A peer's wait may say queued for a prompt its turn runs: the stop by id is sent there
          // too, and stops nothing but that prompt's own turn.
          if (state !== 'running' && local) continue;
          const said = await ask('cancel-turn', id);
          if (said === 'active-turn-unbound') return { outcome: 'ignored', acknowledgement, message: 'the turn is bound to no worker the relay can stop' };
          // Steered into a turn that is not its own: pulled back out here, that turn left running.
          if (said === 'message-mismatch' && local) await ask('cancel-queued-turn', id);
        }
        left = await open();
        if (!left.length) return { outcome: acted ? 'stopped' : 'idle', acknowledgement };
        if (now() >= until) {
          if (!local && left.every((entry) => entry.state === 'queued')) return { outcome: 'not_withdrawn', acknowledgement, message: `queued prompt not withdrawn (paired relay): still queued ${secs} s after the stop` };
          if (left.every((entry) => entry.state === 'queued')) return { outcome: 'ignored', acknowledgement, message: `its prompt was still queued ${secs} s after the withdraw` };
          return { outcome: 'ignored', acknowledgement, message: `the turn still ran ${secs} s after the stop` };
        }
        await new Promise((resolve) => { timers.setTimeout(resolve, stopCheckMs)?.unref?.(); });
      }
    } catch (error) {
      return { outcome: 'failed', acknowledgement, message: clip(error?.message || error, 300) };
    }
  }

  return { stillRunning, refuseEnded, noteStopIds, sendTracked, stopTurn };
}
