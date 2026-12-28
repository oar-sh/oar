'use strict';

/**
 * Remote pipeline calls: a `pipeline` segment with `relay: <paired relay>`
 * runs the pipeline of that key on that relay. Without `relay:` (or with
 * this relay's own name) the segment is the local call of pipeline-calls.mjs,
 * which this handler hands it to.
 *
 * - The way there is the one of `relay:` scripts: POST
 *   /api/remote-pipeline-script/call with the ops REMOTE_CALL_OPS, so the
 *   same checks hold: permission "full" here for that relay, and there its
 *   owner's "run pipeline scripts for <this relay>" (pipelineScripts), both
 *   read by that relay on every call (pipeline-scripts.mjs peer()).
 * - There: the key must name a pipeline of that relay (else
 *   call_missing_remote, no retry). The child is a top-level run there,
 *   trigger kind `agent` with `calledBy` { relay, relayId, run, step,
 *   attempt } and `chain`; it is started once per step attempt (dedupe key
 *   `<caller relay id>:<run>:<step>:<attempt>`). Its autostart, queue, pause,
 *   holds and cards stay there; the step here waits with the reason
 *   ("waiting for start on relay X", "held on relay X: <question>"). A run
 *   skipped at its trigger (paused, queue_full, input_check,
 *   pipeline_unusable, ...) fails the step with that code and message.
 * - Depth and cycles count across relays: `chain` is the calls above the
 *   child, [{ relayId, pipelineKey }], the caller's local parents included.
 *   That relay refuses a chain longer than CALL_LIMITS.maxDepth
 *   (CALL_TOO_DEEP) and one that has its own id with this key (CALL_CYCLE);
 *   its own calls under the child count the chain too (pipeline-calls.mjs
 *   callGuard). The size of a call tree (CALL_LIMITS.treeRuns) counts per relay.
 * - Polls as scripts do: every 5 s, then less often up to every 30 s. A
 *   child that succeeded gives its outputs; that relay's file refs carry its
 *   name here and are copied by the paired file copy when a step takes them
 *   (that relay serves the files its child named to this run: calleeFiles).
 * - timeout_minutes, a cancel and the step's other ends cancel the child
 *   there; a cancel the relay cannot take now is sent when it answers again.
 * - offline: skip as for scripts (pipeline-relay-offline.mjs).
 * - A restart here polls again from the step's state; that relay keeps its
 *   runs across its restarts. A child it no longer knows is lost_on_restart.
 * - At most REMOTE_CALL_LIMITS.callsPerRelay open calls per calling relay
 *   there; over it the start is answered 429 and the step waits and asks again.
 * - The save check asks that relay for the key's ports in the background and
 *   warns from its last answer (pipeline-relay-names.mjs); it never refuses.
 */

import path from 'node:path';

import { CALL_ERRORS, CALL_LIMITS, pipelineOutputPorts } from '../../shared/pipeline-calls.mjs';
import { PORT_NAME_RE } from '../../shared/pipeline-ports.mjs';
import { CALL_CHAIN_MAX, readCallChain as readChain, remoteChainOf } from '../../shared/pipeline-relay-rules.mjs';
import { UNTRUSTED_OUTPUTS_STATE } from '../../shared/pipeline-untrusted.mjs';
import {
  REMOTE_RELAY_ERROR_CODES,
  REMOTE_RELAY_LOCAL_ALIAS,
  REMOTE_RELAY_PIPELINE_SCRIPT_PATH,
  normalizeRemoteRelayPermission,
} from '../../shared/remote-relay-contract.mjs';
import { createPipelineRunRepository } from '../repositories/pipeline-run-repository.mjs';
import { childMarkedOutputs, childMarksOf } from './pipeline-calls.mjs';
import {
  CHILD_STOPPED_CODE,
  createLaterCancels,
  createRelaySeen,
  isLocalRelayName,
  isRelayOfflineError,
  lostLongEnough,
  offlineSkipAfterMs,
  pairingOf,
  relayOfflineReason,
  skipsWhenOffline,
  stepCancelStore,
} from './pipeline-relay-offline.mjs';
import { PIPELINE_SCRIPTS_OFF } from './pipeline-scripts.mjs';
import { PIPELINE_ERRORS } from './pipeline-service.mjs';

export const REMOTE_CALL_OPS = Object.freeze(['call_start', 'call_status', 'call_cancel', 'call_check']);
export const REMOTE_CALL_CODES = Object.freeze({
  missing: 'call_missing_remote',
  relay: 'call_relay',
});
export const REMOTE_CALL_LIMITS = Object.freeze({
  pollFirstMs: 5_000,
  pollMaxMs: 30_000,
  callTimeoutMs: 30_000,
  // Open calls (queued, running, holding) one calling relay may have here.
  callsPerRelay: 20,
  // A start answered 429 is asked again after this.
  busyRetryMs: 30_000,
  chainMax: CALL_CHAIN_MAX,
  // The save check's answers of other relays: kept this long, asked at most this often.
  factsKeepMs: 10 * 60_000,
  factsAskMs: 60_000,
  factsTimeoutMs: 5_000,
});

const ENDED = Object.freeze(['succeeded', 'failed', 'cancelled', 'skipped']);
const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// At most this many names in a call's `untrusted` list or an answer's `untrustedOutputs`.
export const MARKED_NAMES_MAX = 200;
/**
 * The port names of a peer's list (`untrusted`, `untrustedOutputs`), or
 * null when it is not a list. A longer list than MARKED_NAMES_MAX is not
 * cut: then every name of `all` counts as marked.
 */
const markedNames = (value, all) => {
  if (!Array.isArray(value)) return null;
  if (value.length > MARKED_NAMES_MAX) return [...new Set(all)];
  return [...new Set(value.filter((name) => typeof name === 'string' && PORT_NAME_RE.test(name)))];
};
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseJson = (value, fallback = null) => {
  try {
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
};
const reply = (status, body) => ({ status, body });
const refusal = (status, code, error) => reply(status, { ok: false, code, error });
const isRef = (value) => isMap(value) && typeof value.path === 'string' && typeof value.relay === 'string';
const mapRefs = (outputs, mark) => {
  if (!isMap(outputs)) return {};
  return Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, Array.isArray(value) ? value.map(mark) : mark(value)]));
};
const HOLD_WORDS = Object.freeze({
  failure: 'a step failed and waits for its owner',
  route_loop: 'a route loop waits for its owner',
  step: 'a step waits for its owner',
  paused: 'the run is paused',
  pipeline_paused: 'the pipeline is paused',
  stall: 'a step stalled',
});

/**
 * @param {object} options
 * @param {object}   options.db
 * @param {object|Function} options.engine  the engine, or a function answering it
 * @param {Function} options.pipelines      () => the pipeline service (read)
 * @param {object}   [options.localHandler] the local `pipeline` handler (pipeline-calls.mjs)
 * @param {object}   [options.registry]     the paired relays (resolve, onOnline)
 * @param {Function} [options.client]       () => the relay client (request)
 * @param {Function} [options.selfName]
 * @param {Function} [options.selfRelayId]
 * @param {Function} [options.isLocalRef]   (relay) => is a file ref's relay this one
 */
export function createRemoteCalls({
  db,
  engine,
  pipelines,
  localHandler = null,
  registry = null,
  client = () => null,
  selfName = () => '',
  selfRelayId = () => '',
  relaySeen = null,
  laterCancels = null,
  isLocalRef = null,
  timers = { setTimeout, clearTimeout },
  now = () => Date.now(),
  limits = REMOTE_CALL_LIMITS,
  logger = console,
} = {}) {
  if (!db) throw new Error('createRemoteCalls needs db');
  const engineOf = () => (typeof engine === 'function' ? engine() : engine);
  const readRunOf = (runId, options) => engineOf().readRun(runId, options);
  const runs = createPipelineRunRepository(db);
  const seen = relaySeen || createRelaySeen({ now });
  const cancelsLater = laterCancels || createLaterCancels({ registry, timers, now, logger });
  const cancelStore = stepCancelStore(db, 'call');
  const warn = (message) => {
    try { logger?.warn?.(`[pipelines] remote calls: ${message}`); } catch {}
  };
  const sql = {
    keyOf: db.prepare('SELECT key FROM pipelines WHERE id = ?'),
    byDedupe: db.prepare(`SELECT * FROM pipeline_runs WHERE dedupe_key = ? AND json_extract(trigger_json, '$.calledBy.relayId') = ? ORDER BY created_at DESC LIMIT 1`),
    open: db.prepare(`SELECT COUNT(*) AS n FROM pipeline_runs WHERE state IN ('queued', 'running', 'holding') AND json_extract(trigger_json, '$.calledBy.relayId') = ?`),
    called: db.prepare(`SELECT outputs_json FROM pipeline_runs WHERE state = 'succeeded' AND json_extract(trigger_json, '$.calledBy.relayId') = ? AND json_extract(trigger_json, '$.calledBy.run') = ?`),
  };
  const localRef = (relay) => (typeof isLocalRef === 'function' ? isLocalRef(relay) : isLocalRelayName(relay, selfName()));
  const polls = new Map();
  const lostSince = new Map();
  const lastWait = new Map();

  // -- the caller ---------------------------------------------------------------------

  const isRemote = (ctx) => !isLocalRelayName(text(ctx.segment?.relay), selfName());

  function resolveRelay(name) {
    const resolved = registry?.resolve?.(name);
    if (resolved?.relay && !resolved.relay.inboundOnly) return { relay: resolved.relay };
    return { failure: { code: REMOTE_CALL_CODES.relay, message: resolved?.error === 'ambiguous' ? `"${name}" names more than one paired relay` : `no paired relay is called "${name}"` } };
  }

  const callPeerRaw = (relay, body) => client()?.request(relay, 'POST', REMOTE_RELAY_PIPELINE_SCRIPT_PATH, { body, timeoutMs: limits.callTimeoutMs });
  const callPeer = async (relay, body) => {
    const answer = await callPeerRaw(relay, body);
    seen.note(relay?.name);
    if (cancelsLater.waitsFor(relay?.name)) cancelsLater.tryAll(relay.name).catch(() => {});
    return answer;
  };

  /** A refusal or failure of the other relay as a step error; `lasting` when asking again will not help, `busy` for its 429. */
  function peerFailure(relayName, error) {
    const body = isMap(error?.remoteBody) ? error.remoteBody : null;
    const code = text(body?.code) || text(error?.code);
    const status = Number(error?.status) || 0;
    if (code === PIPELINE_SCRIPTS_OFF) return { lasting: true, retry: false, code, message: text(body?.error) || `relay "${relayName}" does not take pipeline calls from this relay` };
    if ([REMOTE_CALL_CODES.missing, CALL_ERRORS.tooDeep, CALL_ERRORS.cycle].includes(code)) {
      return { lasting: true, retry: false, code, message: text(body?.error) || code };
    }
    if (status === 429) return { busy: true, code: REMOTE_CALL_CODES.relay, message: text(body?.error) || `relay "${relayName}" has too many open calls from this relay` };
    if (status === 404) return { lasting: true, retry: false, code: REMOTE_CALL_CODES.relay, message: `relay "${relayName}" runs an OAR without remote pipeline calls` };
    if (status === 400) return { lasting: true, retry: false, code: REMOTE_CALL_CODES.relay, message: `relay "${relayName}" refused the call: ${text(body?.error) || 'invalid'}` };
    const lasting = status >= 400 && status < 500 && status !== 408;
    return { lasting, code: REMOTE_CALL_CODES.relay, message: text(body?.error) || text(error?.message) || `relay "${relayName}" did not answer as expected` };
  }

  const stepLive = (ctx) => {
    const row = runs.stepById(ctx.step.id);
    return !!row && !row.superseded_at && row.attempt === ctx.step.attempt && ['running', 'held'].includes(row.state);
  };

  function stopPolling(stepId) {
    const handle = polls.get(stepId);
    if (handle) timers.clearTimeout(handle);
    polls.delete(stepId);
    lostSince.delete(stepId);
    lastWait.delete(stepId);
  }

  const cancelBody = (ctx) => ({ op: 'call_cancel', runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt });

  // A cancel the relay could not take now: kept in the step's state (cancelThere) and sent when it answers again.
  function keepCancel(stepId, cancel) {
    const body = { op: 'call_cancel', runId: cancel.runId, stepId: cancel.stepId, attempt: cancel.attempt };
    cancelsLater.add(`call:${cancel.stepId}:${cancel.attempt}`, cancel.relay, (relay) => callPeerRaw(relay, body), {
      since: Date.parse(cancel.since) || now(),
      onDone: () => cancelStore.clear(stepId),
    });
  }
  // The step's cancel there is written when its start goes out, before the step can end any way
  // (a cancel, a timeout, a failure, a restart here); it goes once nothing is left to cancel there.
  const armedCancel = (ctx, relayName) => ({ kind: 'call', relay: relayName, runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt });
  const disarm = (ctx) => { ctx.setState({ cancelThere: null }); };
  /** The child of an ended step that the relay did not cancel (yet): written into the step's state, then kept. */
  function cancelLater(ctx, relayName) {
    const cancel = { kind: 'call', relay: relayName, runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt, since: new Date(now()).toISOString() };
    try {
      cancelStore.keep(ctx.step.id, cancel);
    } catch (error) {
      warn(`the cancel of step ${ctx.step.id} was not written: ${error?.message || error}`);
    }
    keepCancel(ctx.step.id, cancel);
  }
  try {
    for (const { stepId, cancel } of cancelStore.list()) keepCancel(stepId, cancel);
  } catch (error) {
    warn(`the cancels of lost relays were not read: ${error?.message || error}`);
  }

  /** offline: skip with the relay lost, as for scripts (pipeline-scripts.mjs skipLost). True when skipped. */
  function skipLost(ctx, relayName, error, phase) {
    if (!skipsWhenOffline(ctx.segment) || !isRelayOfflineError(error)) return false;
    if (phase === 'running') {
      let lost = lostSince.get(ctx.step.id);
      if (!lost || lost.attempt !== ctx.step.attempt) {
        lost = { attempt: ctx.step.attempt, since: now() };
        lostSince.set(ctx.step.id, lost);
      }
      if (!lostLongEnough({ registry, name: relayName, lostSince: lost.since, now: now(), skipAfterMs: offlineSkipAfterMs(limits.pollMaxMs) })) return false;
    }
    stopPolling(ctx.step.id);
    const cancel = { kind: 'call', relay: relayName, runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt, since: new Date(now()).toISOString() };
    ctx.setState({ cancelThere: cancel });
    if (!ctx.skip(relayOfflineReason(relayName, { entry: pairingOf(registry, relayName), seen, phase, error }))) return true;
    keepCancel(ctx.step.id, cancel);
    return true;
  }

  /** The calls above a new child of run `runId`: the chain its root came with, then this relay's runs down to it. */
  function chainOf(runId) {
    const local = [];
    const visited = new Set();
    let at = runs.runById(runId);
    let root = at;
    while (at && !visited.has(at.id)) {
      visited.add(at.id);
      local.unshift({ relayId: text(selfRelayId()), pipelineKey: sql.keyOf.get(at.pipeline_id)?.key || '' });
      root = at;
      at = at.parent_run_id ? runs.runById(at.parent_run_id) : null;
    }
    return [...remoteChainOf(root), ...local];
  }

  const wait = (ctx, reason) => {
    if (lastWait.get(ctx.step.id) === reason) return;
    lastWait.set(ctx.step.id, reason);
    ctx.wait(reason);
  };

  /** Applies the child's status there to the step; true when the step ended with it. */
  function applyStatus(ctx, relayName, status) {
    const state = text(status?.state);
    const key = text(ctx.state().childKey) || text(ctx.segment?.pipeline);
    const child = `child run ${Number.isInteger(status?.seq) ? status.seq : '?'} of ${key} on relay "${relayName}"`;
    // The child ended there (or that relay no longer knows it): nothing to cancel.
    if (state === 'succeeded' || state === 'unknown' || ENDED.includes(state)) disarm(ctx);
    if (state === 'succeeded') {
      // The outputs the child there took from a marked value stay marked here. An older
      // relay does not say them (no `untrustedOutputs`): then every output counts as marked.
      const names = Object.keys(isMap(status.outputs) ? status.outputs : {});
      ctx.setState({ [UNTRUSTED_OUTPUTS_STATE]: markedNames(status.untrustedOutputs, names) ?? names });
      // That relay's own files carry its name here; their ids are its registry's, not this one's.
      ctx.complete(mapRefs(status.outputs, (value) => (isRef(value) && value.relay === REMOTE_RELAY_LOCAL_ALIAS ? (({ fileId, ...ref }) => ({ ...ref, relay: relayName }))(value) : value)));
      return true;
    }
    if (state === 'skipped' && status.trigger === true) {
      ctx.fail({ code: text(status.code) || 'child_skipped', message: `the child run of ${key} on relay "${relayName}" did not start: ${text(status.reason) || 'skipped'}` });
      return true;
    }
    if (ENDED.includes(state)) {
      const why = text(status.error?.message) || text(status.error?.code);
      if (state === 'cancelled') ctx.fail({ code: 'child_cancelled', message: `${child} was cancelled${why ? `: ${why}` : ''}`, retry: false });
      else if (text(status.error?.code) === 'stopped') ctx.fail({ code: CHILD_STOPPED_CODE, message: `${child} was stopped${why ? `: ${why}` : ''}` });
      else ctx.fail({ code: state === 'skipped' ? 'child_skipped' : 'child_failed', message: `${child} ${state}${why ? `: ${why}` : ''}` });
      return true;
    }
    if (state === 'unknown') {
      ctx.fail({ code: 'lost_on_restart', message: `relay "${relayName}" no longer knows the child run of ${key}` });
      return true;
    }
    if (state === 'queued') {
      wait(ctx, status.manual ? `waiting for start on relay "${relayName}"` : `${child} queued${text(status.waitReason) ? `: ${text(status.waitReason)}` : ''}`);
      return false;
    }
    if (state === 'holding') {
      wait(ctx, `held on relay "${relayName}": ${text(status.hold) || 'waiting for its owner'}`);
      return false;
    }
    if (state === 'running') {
      wait(ctx, `${child} running`);
      return false;
    }
    ctx.fail({ code: REMOTE_CALL_CODES.relay, message: `relay "${relayName}" answered the call with no known state` });
    cancelLater(ctx, relayName);
    return true;
  }

  function poll(ctx, relayName, delay, lastState = '') {
    const old = polls.get(ctx.step.id);
    if (old) timers.clearTimeout(old);
    const handle = timers.setTimeout(async () => {
      polls.delete(ctx.step.id);
      if (!stepLive(ctx)) return;
      const where = resolveRelay(relayName);
      if (!where.relay) {
        disarm(ctx);
        ctx.fail({ code: REMOTE_CALL_CODES.relay, message: `relay "${relayName}" is no longer paired with this one` });
        return;
      }
      const next = Math.min(Math.max(delay * 2, limits.pollFirstMs), limits.pollMaxMs);
      let status;
      try {
        status = await callPeer(where.relay, { op: 'call_status', runId: ctx.run.id, stepId: ctx.step.id, attempt: ctx.step.attempt });
      } catch (error) {
        const failure = peerFailure(relayName, error);
        if (failure.lasting) {
          // That relay refuses this relay's calls now: a cancel would be refused as well.
          disarm(ctx);
          ctx.fail(failure);
          return;
        }
        if (!stepLive(ctx) || skipLost(ctx, relayName, error, 'running')) return;
        wait(ctx, `relay "${relayName}" does not answer: ${failure.message}`.slice(0, 300));
        poll(ctx, relayName, next, 'offline');
        return;
      }
      lostSince.delete(ctx.step.id);
      if (!stepLive(ctx) || applyStatus(ctx, relayName, status)) {
        lastWait.delete(ctx.step.id);
        return;
      }
      const state = text(status?.state);
      poll(ctx, relayName, state === lastState ? next : limits.pollFirstMs, state);
    }, delay);
    handle?.unref?.();
    polls.set(ctx.step.id, handle);
  }

  async function sendStart(ctx, relayName) {
    if (!stepLive(ctx)) return;
    const where = resolveRelay(relayName);
    if (!where.relay) {
      disarm(ctx);
      return ctx.fail(where.failure);
    }
    const key = text(ctx.segment.pipeline);
    let status;
    try {
      status = await callPeer(where.relay, {
        op: 'call_start',
        runId: ctx.run.id,
        stepId: ctx.step.id,
        attempt: ctx.step.attempt,
        pipeline: key,
        inputs: isMap(ctx.inputs) ? ctx.inputs : {},
        chain: chainOf(ctx.run.id),
        // The inputs fed from a marked value: marked in the child there (an older relay ignores it).
        untrusted: childMarksOf(readRunOf, ctx).untrusted || [],
      });
    } catch (error) {
      // A start that timed out may have reached it: skipLost cancels it there later.
      if (skipLost(ctx, relayName, error, 'start')) return;
      const failure = peerFailure(relayName, error);
      if (failure.busy) {
        if (!stepLive(ctx)) return;
        wait(ctx, `${failure.message}; asking again`.slice(0, 300));
        const handle = timers.setTimeout(() => { polls.delete(ctx.step.id); sendStart(ctx, relayName).catch((e) => warn(`a start failed: ${e?.message || e}`)); }, limits.busyRetryMs);
        handle?.unref?.();
        polls.set(ctx.step.id, handle);
        return;
      }
      const live = stepLive(ctx);
      // A refusal started nothing there; a start without an answer may have reached it, and its child
      // there is cancelled once it answers.
      const unclear = isRelayOfflineError(error);
      if (live && !unclear) disarm(ctx);
      ctx.fail(failure);
      if (live && unclear) cancelLater(ctx, relayName);
      return;
    }
    if (!stepLive(ctx)) {
      // Cancelled while the start was on its way: the child there goes too.
      Promise.resolve(callPeer(where.relay, cancelBody(ctx))).then(() => cancelStore.clear(ctx.step.id), () => cancelLater(ctx, relayName));
      return;
    }
    if (applyStatus(ctx, relayName, status)) return;
    poll(ctx, relayName, limits.pollFirstMs, text(status?.state));
  }

  async function startRemote(ctx) {
    const name = text(ctx.segment.relay);
    const where = resolveRelay(name);
    if (where.failure) return ctx.fail(where.failure);
    const permission = normalizeRemoteRelayPermission(where.relay.permission);
    if (permission !== 'full') {
      return ctx.fail({
        code: PIPELINE_SCRIPTS_OFF,
        retry: false,
        message: `relay "${name}" lets this relay do less than everything (permission "${permission}"); a pipeline call there needs "full" here and "run pipeline scripts" for this relay there`,
      });
    }
    if (!client()?.request) return ctx.fail({ code: REMOTE_CALL_CODES.relay, message: 'paired relays cannot be reached from this relay right now' });
    const chain = chainOf(ctx.run.id);
    if (chain.length > CALL_LIMITS.maxDepth) {
      return ctx.fail({ code: CALL_ERRORS.tooDeep, retry: false, message: `a call from run ${ctx.run.seq} would be level ${chain.length + 1}; at most ${CALL_LIMITS.levels} levels, relays counted together` });
    }
    ctx.setSession({ relay: name });
    ctx.setState({ where: 'there', relay: name, childKey: text(ctx.segment.pipeline), cancelThere: armedCancel(ctx, name) });
    return sendStart(ctx, name);
  }

  async function cancelRemote(ctx) {
    stopPolling(ctx.step.id);
    const state = ctx.state();
    if (state?.where !== 'there' || !text(state.relay)) return;
    const where = resolveRelay(state.relay);
    if (!where.relay) {
      cancelStore.clear(ctx.step.id);
      return;
    }
    try {
      await callPeer(where.relay, cancelBody(ctx));
      cancelStore.clear(ctx.step.id);
    } catch (error) {
      if (!isRelayOfflineError(error)) warn(`the child run of step ${ctx.step.id} on relay "${state.relay}" was not cancelled there yet: ${error?.message || error}`);
      cancelLater(ctx, text(state.relay));
    }
  }

  const minutesOf = (ctx) => Number(ctx.segment?.timeout_minutes) || 0;

  const handler = {
    start(ctx) {
      if (isRemote(ctx)) return startRemote(ctx);
      return localHandler?.start?.(ctx);
    },
    async onEvent(ctx, event) {
      if (!isRemote(ctx)) {
        if (event?.kind !== 'timeout') return localHandler?.onEvent?.(ctx, event);
        // A local call's timeout: its child run here is cancelled.
        ctx.fail({ code: 'timeout', message: `the call ran past its ${minutesOf(ctx)} min timeout; its child run was cancelled` });
        return localHandler?.cancel?.(ctx);
      }
      if (event?.kind !== 'timeout') return undefined;
      const relayName = text(ctx.state()?.relay) || text(ctx.segment.relay);
      ctx.fail({ code: 'timeout', message: `the call ran past its ${minutesOf(ctx)} min timeout; its child run on relay "${relayName}" is cancelled there` });
      return cancelRemote(ctx);
    },
    cancel(ctx) {
      if (isRemote(ctx) || ctx.state()?.where === 'there') return cancelRemote(ctx);
      return localHandler?.cancel?.(ctx);
    },
    restore(ctx) {
      if (!isRemote(ctx)) return localHandler?.restore?.(ctx);
      const state = ctx.state();
      // The start may not have gone out: sent again, that relay starts the child once (dedupe key).
      if (state?.where !== 'there' || !text(state.relay)) return startRemote(ctx);
      poll(ctx, text(state.relay), 0, '');
      return undefined;
    },
  };

  // -- the save check's answers of other relays -----------------------------------

  const facts = new Map();
  /**
   * What `relay` last said of its pipeline `key` (call_check): null when it has not answered
   * yet; { at, refused } | { at, found: false } | { at, found: true, state, usable, inputs, outputs }.
   * An answer older than factsAskMs is asked again in the background.
   */
  function factsOf(relayName, key) {
    const id = `${text(relayName).toLowerCase()}\n${key}`;
    const known = facts.get(id);
    const fresh = known?.value && now() - known.value.at < limits.factsKeepMs ? known.value : null;
    if (!known?.asking && (!known || now() - (known.askedAt || 0) >= limits.factsAskMs)) {
      const entry = known || {};
      entry.asking = true;
      entry.askedAt = now();
      facts.set(id, entry);
      askFacts(relayName, key)
        .then((value) => { if (value) entry.value = value; })
        .catch(() => {})
        .finally(() => { entry.asking = false; });
    }
    return fresh;
  }

  async function askFacts(relayName, key) {
    const where = resolveRelay(relayName);
    if (!where.relay || !client()?.request) return null;
    try {
      const answer = await client().request(where.relay, 'POST', REMOTE_RELAY_PIPELINE_SCRIPT_PATH, {
        body: { op: 'call_check', runId: 'check', stepId: 'check', pipeline: key },
        timeoutMs: limits.factsTimeoutMs,
      });
      seen.note(where.relay.name);
      if (answer?.found !== true) return { at: now(), found: false };
      return {
        at: now(),
        found: true,
        state: text(answer.state),
        usable: answer.usable !== false,
        inputs: Array.isArray(answer.inputs) ? answer.inputs.filter(isMap) : [],
        outputs: Array.isArray(answer.outputs) ? answer.outputs.filter(isMap) : [],
      };
    } catch (error) {
      if (isRelayOfflineError(error)) return null;
      return { at: now(), refused: peerFailure(relayName, error).message };
    }
  }

  // -- the called relay -------------------------------------------------------------

  function holdText(row) {
    const holds = parseJson(row.hold_json, []);
    const list = Array.isArray(holds) ? holds.filter(isMap) : [];
    const asked = list.find((entry) => text(entry.question));
    if (asked) return text(asked.question).slice(0, 200);
    return HOLD_WORDS[text(list[0]?.kind)] || 'waiting for its owner';
  }

  function statusOfRun(row) {
    if (!row) return { ok: true, state: 'unknown' };
    const base = { ok: true, state: row.state, seq: row.seq };
    if (row.state === 'queued') return { ...base, manual: !!row.manual_start, waitReason: text(row.wait_reason) };
    if (row.state === 'holding') return { ...base, hold: holdText(row) };
    if (row.state === 'succeeded') {
      // This relay's files as `this`, the way the caller names its pairings' files.
      const outputs = mapRefs(parseJson(row.outputs_json, {}), (value) => (isRef(value) && localRef(value.relay) ? { ...value, relay: REMOTE_RELAY_LOCAL_ALIAS } : value));
      // The outputs taken from a marked value (all of them when that cannot be read).
      return { ...base, outputs, untrustedOutputs: childMarkedOutputs(readRunOf, row.id, outputs) };
    }
    if (ENDED.includes(row.state)) {
      const error = parseJson(row.error_json, {}) || {};
      return { ...base, error: { code: text(error.code), message: text(error.message).slice(0, 2000) } };
    }
    return base;
  }

  function readHead(key) {
    try {
      const head = pipelines().read(key);
      return head?.key === key ? head : null;
    } catch (error) {
      if (error?.code === PIPELINE_ERRORS.notFound || error?.code === PIPELINE_ERRORS.deleted) return null;
      throw error;
    }
  }

  function startHere(pairing, from, body) {
    const key = text(body.pipeline);
    const self = text(selfName()) || REMOTE_RELAY_LOCAL_ALIAS;
    if (!KEY_RE.test(key)) return refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, 'pipeline must be a pipeline key');
    const chain = readChain(body.chain, { max: limits.chainMax });
    if (!chain) return refusal(400, REMOTE_RELAY_ERROR_CODES.invalidInput, `chain must be a list of at most ${limits.chainMax} { relayId, pipelineKey }`);
    const attempt = Number.isSafeInteger(body.attempt) && body.attempt > 0 ? body.attempt : 1;
    const dedupe = `${pairing.relayId}:${body.runId}:${body.stepId}:${attempt}`;
    const started = sql.byDedupe.get(dedupe, pairing.relayId);
    if (started) return reply(200, statusOfRun(started));
    const head = readHead(key);
    if (!head) return refusal(404, REMOTE_CALL_CODES.missing, `relay "${self}" has no pipeline named ${key}`);
    if (chain.length > CALL_LIMITS.maxDepth) {
      return refusal(409, CALL_ERRORS.tooDeep, `the call of ${key} on relay "${self}" would be level ${chain.length + 1}; at most ${CALL_LIMITS.levels} levels, relays counted together`);
    }
    if (chain.some((entry) => entry.relayId === text(selfRelayId()) && entry.pipelineKey === key)) {
      return refusal(409, CALL_ERRORS.cycle, `pipeline ${key} of relay "${self}" is already among the calling runs`);
    }
    if (sql.open.get(pairing.relayId).n >= limits.callsPerRelay) {
      return refusal(429, REMOTE_RELAY_ERROR_CODES.rateLimited, `relay "${from}" already has ${limits.callsPerRelay} pipeline calls open on relay "${self}"`);
    }
    // The caller's own files carry its name here.
    const inputs = mapRefs(isMap(body.inputs) ? body.inputs : {}, (value) => (isRef(value) && value.relay === REMOTE_RELAY_LOCAL_ALIAS ? { ...value, relay: from } : value));
    // The inputs the caller fed from a marked value are marked in this run too.
    const untrusted = markedNames(body.untrusted, Object.keys(inputs)) || [];
    let answer;
    try {
      answer = engineOf().trigger({
        pipeline: head.id,
        source: { kind: 'agent', calledBy: { relay: from, relayId: pairing.relayId, run: body.runId, step: body.stepId, attempt }, chain, ...(untrusted.length ? { untrusted } : {}) },
        inputs,
        dedupeKey: dedupe,
      });
    } catch (error) {
      return reply(200, { ok: true, state: 'skipped', trigger: true, code: text(error?.code) || 'child_skipped', reason: text(error?.message).slice(0, 2000) || 'refused' });
    }
    if (!answer?.ok || answer.state === 'skipped' || !answer.runId) {
      return reply(200, { ok: true, state: 'skipped', trigger: true, ...(Number.isInteger(answer?.seq) ? { seq: answer.seq } : {}), code: text(answer?.code) || 'child_skipped', reason: text(answer?.reason).slice(0, 2000) || 'skipped' });
    }
    return reply(200, statusOfRun(runs.runById(answer.runId)));
  }

  /**
   * A paired relay's call op, after pipeline-scripts.mjs peer() checked the
   * pairing, the switch, the permission and the run and step ids.
   * Resolves { status, body }.
   */
  async function peer({ pairing, from, op, body }) {
    if (op === 'call_check') {
      const key = text(body.pipeline);
      const head = KEY_RE.test(key) ? readHead(key) : null;
      if (!head) return reply(200, { ok: true, found: false });
      return reply(200, {
        ok: true,
        found: true,
        state: head.state,
        usable: head.usable !== false,
        inputs: Array.isArray(head.model?.inputs) ? head.model.inputs.filter(isMap) : [],
        outputs: pipelineOutputPorts(head.model),
      });
    }
    if (op === 'call_start') return startHere(pairing, from, body);
    const attempt = Number.isSafeInteger(body.attempt) && body.attempt > 0 ? body.attempt : 1;
    const row = sql.byDedupe.get(`${pairing.relayId}:${body.runId}:${body.stepId}:${attempt}`, pairing.relayId) || null;
    if (op === 'call_cancel' && row && !ENDED.includes(row.state)) {
      try {
        engineOf().controlRun(row.id, { action: 'cancel', actor: { kind: 'relay', relayId: pairing.relayId } });
      } catch (error) {
        warn(`the run ${row.id} relay "${from}" called was not cancelled: ${error?.message || error}`);
      }
      return reply(200, statusOfRun(runs.runById(row.id)));
    }
    return reply(200, statusOfRun(row));
  }

  /** The files the runs relay `caller` called here for its run `runId` named in their outputs (absolute paths of this relay). */
  function calleeFiles({ caller, runId } = {}) {
    if (!text(caller) || !text(runId)) return [];
    const out = new Set();
    for (const row of sql.called.all(text(caller), text(runId))) {
      for (const value of Object.values(parseJson(row.outputs_json, {}) || {})) {
        for (const ref of Array.isArray(value) ? value : [value]) {
          if (isRef(ref) && localRef(ref.relay) && path.isAbsolute(ref.path)) out.add(ref.path);
        }
      }
    }
    return [...out];
  }

  function close() {
    for (const handle of polls.values()) timers.clearTimeout(handle);
    polls.clear();
    if (!laterCancels) cancelsLater.close();
  }

  return { handler, peerOps: { ops: REMOTE_CALL_OPS, peer }, factsOf, calleeFiles, chainOf, close };
}
