'use strict';

// Steps on a paired relay that cannot be reached (`offline: skip`), the
// live state of a pairing for a branch's `relay <name> online|offline`, and
// the other skip by a step's own policy, `failure: { skip: true }` (at the end).
//
// - A step whose segment says `offline: skip` (a script with `relay:`, a
//   `pipeline` call with `relay:`) ends as skipped when its relay cannot be
//   reached at the start (phase `start`; a start that timed out counts), or
//   stops answering before the result came (phase `running`): code
//   relay_offline, with the relay's name and lastSeenAt beside it. No retry,
//   no hold, no card; its dependents skip as for any skipped step. Without
//   it (`offline: fail`, the default) such a step fails as before.
// - While running, one lost poll is not enough: the step skips once the
//   pairing's status is offline, or its polls kept failing for
//   offlineSkipAfterMs (three of its longest poll gaps). Until then it
//   waits with the usual "does not answer" reason.
// - Offline means the call never got an answer from that relay, told by
//   codes only: the client's REMOTE_RELAY_OFFLINE without a status (its
//   network errors and timeouts), a raw network code (ECONNREFUSED,
//   ECONNRESET, ENOTFOUND, EAI_AGAIN, ETIMEDOUT, EHOSTUNREACH, ENETUNREACH),
//   an abort or timeout, or a gateway answer (502, 503, 504, 52x, 530) of a
//   proxy in front of it. A refusal of the relay itself (401, 403, 404, 429,
//   other 4xx) is not offline: it still fails (or, for 429, waits).
// - The caller does not wait for a lost relay. What it had started there is
//   cancelled best effort once the relay answers again: createLaterCancels
//   keeps each cancel in the step's own state (`cancelThere`), so the list
//   survives a restart, and tries it on the relay's online edge, after any
//   good call to it, and on a slow timer, for 24 h at most. The same holds for
//   any step there whose cancel did not go through: a start that got no
//   answer (offline: fail too), a cancel or timeout the relay did not take.
//   The record is in the step's state from the moment its start goes out, so
//   any end (a cancel, a timeout, a restart here midway) finds it; it goes
//   once nothing is left to cancel there (that relay ended the work or never
//   started it, or the pairing is gone).
// - lastSeenAt: the later of the pairing's stored time and the last good
//   call this relay made to it (createRelaySeen, in memory).
// - createRelayStates answers relays' live state for branch conditions: the
//   stored state when it is fresh, else one probe (≤ 3 s), kept 10 s.

import { REMOTE_RELAY_ERROR_CODES, REMOTE_RELAY_LOCAL_ALIAS } from '../../shared/remote-relay-contract.mjs';
import { GATEWAY_STATUSES } from './remote-relay-registry-service.mjs';
import { RELAY_HOLD_REFUSED_CODE, RELAY_REBOOT_FAILED_CODE } from './pipeline-relay-hold-segment.mjs';
import { MAINTENANCE_HOLD_CODES } from './relay-maintenance-hold.mjs';

export const RELAY_OFFLINE_CODE = 'relay_offline';
export const RELAY_OFFLINE_LIMITS = Object.freeze({
  // The probe of a branch's relay condition, and how long its answer and a good call count as fresh.
  probeTimeoutMs: 3_000,
  freshMs: 10_000,
  // A cancel a lost relay did not take yet: tried this often, kept this long, at most this many.
  cancelRetryMs: 5 * 60_000,
  cancelKeepMs: 24 * 60 * 60_000,
  cancelsMax: 500,
});
/**
 * How long a running step's polls may keep failing before offline: skip skips it: three of its
 * longest poll gaps (the owner's pollMaxMs; OFFLINE_SKIP_AFTER_MS in pipeline-scripts.mjs).
 */
export const offlineSkipAfterMs = (pollMaxMs) => 3 * pollMaxMs;

// Network codes of Node's sockets, DNS and fetch (undici); the same on Linux and Windows.
const NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ABORT_ERR',
]);
const ABORT_NAMES = new Set(['AbortError', 'TimeoutError']);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** True when a call to a paired relay got no answer from that relay itself (see above). Codes only, never message text. */
export function isRelayOfflineError(error) {
  if (!error || typeof error !== 'object') return false;
  const status = Number(error.status) || 0;
  if (GATEWAY_STATUSES.has(status)) return true;
  if (status) return false;
  if (text(error.code) === REMOTE_RELAY_ERROR_CODES.offline) return true;
  if (NETWORK_CODES.has(text(error.code)) || NETWORK_CODES.has(text(error.cause?.code))) return true;
  return ABORT_NAMES.has(text(error.name)) || ABORT_NAMES.has(text(error.cause?.name));
}

/** Does this segment skip (instead of fail) when its relay is offline? */
export const skipsWhenOffline = (segment) => segment?.offline === 'skip';

/** Is `name` this relay (empty, `this`, `self`, or `selfName`, any case)? */
export function isLocalRelayName(name, selfName = '') {
  const query = text(name).replace(/^@/, '').toLowerCase();
  return !query || query === REMOTE_RELAY_LOCAL_ALIAS || query === 'self' || (!!text(selfName) && query === text(selfName).toLowerCase());
}

/** The last good call to each paired relay, in memory: note(name) after one, at(name) → ISO or null. */
export function createRelaySeen({ now = () => Date.now() } = {}) {
  const seen = new Map();
  return {
    note(name) {
      if (text(name)) seen.set(text(name).toLowerCase(), now());
    },
    at(name) {
      const at = seen.get(text(name).toLowerCase());
      return at === undefined ? null : new Date(at).toISOString();
    },
  };
}

/** The later of two ISO times (either may be null). */
function later(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** A relay's lastSeenAt: the pairing's stored time or this relay's last good call to it, whichever is later; null when neither. */
export function relayLastSeen(name, entry = null, seen = null) {
  return later(text(entry?.lastSeenAt) || null, seen?.at?.(name) || null);
}

/**
 * The skip reason of a step whose relay is offline, for ctx.skip: { code,
 * message, detail: { relay, lastSeenAt, phase } }. `phase`: start or running.
 */
export function relayOfflineReason(name, { entry = null, seen = null, phase = 'start', error = null } = {}) {
  const lastSeenAt = relayLastSeen(name, entry, seen);
  const why = text(error?.message);
  return {
    code: RELAY_OFFLINE_CODE,
    message: `relay "${name}" is offline (${lastSeenAt ? `last seen ${lastSeenAt}` : 'not seen yet'}); the step was skipped (offline: skip)${why ? `: ${why}` : ''}`.slice(0, 2000),
    detail: { relay: name, lastSeenAt, phase: phase === 'running' ? 'running' : 'start' },
  };
}

/** The pairing behind `name` as the registry has it now, or null. */
export function pairingOf(registry, name) {
  try {
    const entry = registry?.resolve?.(name)?.relay || null;
    return entry && !entry.inboundOnly ? entry : null;
  } catch {
    return null;
  }
}

/**
 * Should a running step on relay `name` give up now (offline: skip)? Its polls
 * have failed since `lostSince` (ms); true once the pairing's status is
 * offline or that is skipAfterMs (offlineSkipAfterMs of its poll gap) ago.
 */
export function lostLongEnough({ registry, name, lostSince, now = Date.now(), skipAfterMs }) {
  if (pairingOf(registry, name)?.lastStatus === 'offline') return true;
  return Number.isFinite(lostSince) && now - lostSince >= skipAfterMs;
}

/**
 * Cancels a lost relay could not take yet. add(key, relayName, send, {
 * since, onDone }) keeps `send(relay)` (the registry entry, resolved again
 * each time) until it resolves, or cancelKeepMs after `since`, or the
 * pairing is gone; then `onDone` (the owner clears its step state). Tried at
 * once, on that relay's online edge, on tryAll(relayName) (after a good call
 * to it) and every cancelRetryMs. A failed cancel (no answer or a refusal)
 * stays; nobody waits on it.
 */
export function createLaterCancels({
  registry = null,
  timers = { setTimeout, clearTimeout },
  now = () => Date.now(),
  limits = RELAY_OFFLINE_LIMITS,
  logger = console,
} = {}) {
  const pending = new Map();
  let timer = null;
  let unsubscribe = null;
  const warn = (message) => {
    try { logger?.warn?.(`[pipelines] ${message}`); } catch {}
  };

  function arm() {
    if (timer || !pending.size) return;
    timer = timers.setTimeout(() => {
      timer = null;
      tryAll().finally(arm);
    }, limits.cancelRetryMs);
    timer?.unref?.();
  }

  function finish(key, entry) {
    if (pending.get(key) !== entry) return;
    pending.delete(key);
    try { entry.onDone?.(); } catch (error) { warn(`a cancel's record was not cleared: ${error?.message || error}`); }
  }

  async function tryOne(key, entry) {
    if (pending.get(key) !== entry || entry.trying) return;
    if (now() - entry.since > limits.cancelKeepMs) {
      warn(`gave up cancelling ${key} on relay "${entry.relayName}": it did not take the cancel for ${Math.round(limits.cancelKeepMs / 3_600_000)} h`);
      finish(key, entry);
      return;
    }
    const relay = pairingOf(registry, entry.relayName);
    if (!relay) {
      finish(key, entry);
      return;
    }
    entry.trying = true;
    try {
      await entry.send(relay);
      entry.trying = false;
      finish(key, entry);
    } catch {
      // A cancel that failed (no answer, or any refusal) stays until cancelKeepMs.
      entry.trying = false;
    }
  }

  /** Tries the kept cancels (of `relayName` only, when given). */
  function tryAll(relayName = '') {
    const wanted = text(relayName).toLowerCase();
    const all = [...pending].filter(([, entry]) => !wanted || entry.relayName.toLowerCase() === wanted);
    return Promise.all(all.map(([key, entry]) => tryOne(key, entry))).then(() => undefined);
  }

  function listen() {
    if (unsubscribe || typeof registry?.onOnline !== 'function') return;
    unsubscribe = registry.onOnline((relay) => {
      tryAll(text(relay?.name)).catch(() => {});
    });
  }

  /** Keeps a cancel for a relay that does not answer now; the first try is at once. */
  function add(key, relayName, send, { since = now(), onDone = null } = {}) {
    if (!text(key) || !text(relayName) || typeof send !== 'function') return;
    if (pending.size >= limits.cancelsMax && !pending.has(key)) finish(...pending.entries().next().value);
    const entry = { relayName: text(relayName), send, since: Number.isFinite(since) ? since : now(), onDone, trying: false };
    pending.set(key, entry);
    listen();
    arm();
    tryOne(key, entry).catch(() => {});
  }

  /** True when a cancel for `relayName` waits (a good call to it may then tryAll). */
  const waitsFor = (relayName) => [...pending.values()].some((entry) => entry.relayName.toLowerCase() === text(relayName).toLowerCase());

  function close() {
    if (timer) timers.clearTimeout(timer);
    timer = null;
    try { unsubscribe?.(); } catch {}
    unsubscribe = null;
    pending.clear();
  }

  return { add, tryAll, waitsFor, close, pending: () => [...pending.keys()] };
}

/**
 * The ended steps whose `cancelThere` (handler state: { kind, relay, runId,
 * stepId, attempt, since? }) still waits, of one kind (`script`, `call`):
 * list() → [{ stepId, cancel }]; keep(stepId, cancel) writes it into an
 * ended step's state (a step a cancel or timeout ended, a start that got no
 * answer); clear(stepId) drops it. The owner writes it (without since) when
 * the start goes out, so a step that ended any way still has it; one read at
 * boot without since counts from then. Read at boot, so the list survives a restart.
 */
export function stepCancelStore(db, kind) {
  const rows = db.prepare(`SELECT id, handler_json FROM pipeline_steps WHERE state IN ('skipped', 'failed', 'cancelled') AND handler_json LIKE '%"cancelThere"%'`);
  const read = db.prepare('SELECT handler_json FROM pipeline_steps WHERE id = ?');
  const write = db.prepare('UPDATE pipeline_steps SET handler_json = ? WHERE id = ?');
  const parse = (value) => {
    try {
      const parsed = JSON.parse(value || '{}');
      return isMap(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  return {
    list() {
      return rows.all().map((row) => ({ stepId: row.id, cancel: parse(row.handler_json).cancelThere }))
        .filter((row) => isMap(row.cancel) && row.cancel.kind === kind && text(row.cancel.relay));
    },
    keep(stepId, cancel) {
      const state = parse(read.get(stepId)?.handler_json);
      write.run(JSON.stringify({ ...state, cancelThere: { ...cancel, kind } }), stepId);
    },
    clear(stepId) {
      const state = parse(read.get(stepId)?.handler_json);
      if (!Object.hasOwn(state, 'cancelThere')) return;
      delete state.cancelThere;
      write.run(JSON.stringify(state), stepId);
    },
  };
}

/**
 * Relays' live state for branch conditions: stateOf(name) → { known, online,
 * relay, lastSeenAt, local?, probed? }. This relay is always online; a name no
 * pairing has is not known (offline at run time). A pairing whose stored
 * status is online and that answered within freshMs counts as is; else one
 * probe (≤ probeTimeoutMs), its answer kept freshMs, shared by the branches
 * that ask meanwhile.
 */
export function createRelayStates({
  registry = null,
  seen = null,
  selfName = () => '',
  now = () => Date.now(),
  limits = RELAY_OFFLINE_LIMITS,
} = {}) {
  const cache = new Map();

  async function probe(entry, name) {
    let checked = entry;
    if (typeof registry?.check === 'function') {
      try {
        checked = (await registry.check(entry.id, { timeoutMs: Math.min(limits.probeTimeoutMs, 3_000) })) || { ...entry, lastStatus: 'offline' };
      } catch {
        checked = { ...entry, lastStatus: 'offline' };
      }
    }
    const online = checked.lastStatus === 'online';
    if (online) seen?.note?.(entry.name);
    return { known: true, online, relay: text(entry.name) || name, lastSeenAt: relayLastSeen(entry.name, checked, seen), probed: true };
  }

  function stateOf(name) {
    if (isLocalRelayName(name, selfName())) return Promise.resolve({ known: true, online: true, relay: text(name) || REMOTE_RELAY_LOCAL_ALIAS, lastSeenAt: null, local: true });
    const entry = pairingOf(registry, name);
    if (!entry) return Promise.resolve({ known: false, online: false, relay: text(name), lastSeenAt: null });
    const key = entry.id || text(entry.name).toLowerCase();
    const kept = cache.get(key);
    if (kept && now() - kept.at < limits.freshMs) return kept.answer;
    const lastSeenAt = relayLastSeen(entry.name, entry, seen);
    const fresh = entry.lastStatus === 'online' && lastSeenAt && now() - Date.parse(lastSeenAt) < limits.freshMs;
    const answer = fresh
      ? Promise.resolve({ known: true, online: true, relay: text(entry.name) || name, lastSeenAt })
      : probe(entry, name);
    cache.set(key, { at: now(), answer });
    return answer;
  }

  /** The states of several names: Map lower-cased name → state. */
  async function statesOf(names) {
    const list = [...new Set((Array.isArray(names) ? names : []).map((name) => text(name)).filter(Boolean))];
    const answers = await Promise.all(list.map((name) => stateOf(name)));
    return new Map(list.map((name, index) => [name.toLowerCase(), answers[index]]));
  }

  return { stateOf, statesOf };
}

/** A state as a step keeps what it read (`relays` of a branch or a pick): { name, state online|offline|unknown, probed, lastSeenAt }. */
export const relayRead = (state) => ({
  name: state.relay, state: !state.known ? 'unknown' : state.online ? 'online' : 'offline', probed: !!state.probed, lastSeenAt: state.lastSeenAt || null,
});

// -- failure.skip -----------------------------------------------------------
//
// `failure: { skip: true }`: a step that failed and has no retries left ends
// as skipped instead of holding the run, its error kept with the marker
// `after: 'failure'` (set by the engine only); what needs its outputs is
// skipped as for any skipped step. Not together with `failure.then`.
//
// Some failures are never skipped: they hold as without the key. Every code
// a step can fail with stands in exactly one of the two lists below, so a new
// code is judged on purpose (pipeline-failure-skip.test.mjs walks the fail
// sites). A code in neither list (a script's own code, a file error) skips.

/** The marker in a skipped step's error_json: { ...error, after: 'failure' }. */
export const SKIPPED_AFTER_FAILURE = 'failure';

/** The child run's own error code when its owner stopped it (controlRun stop). */
export const CHILD_STOPPED_CODE = 'child_stopped';

/** Failures that hold even with failure.skip: a decision of a person or an agent, a relay restart, a bug. */
export const FAILURE_SKIP_EXEMPT_CODES = Object.freeze([
  // Cancelled or stopped on purpose (cancel_step; a child cancelled by hand, by an agent, on the paired relay; a child stopped by its owner).
  'cancelled_by_control',
  'child_cancelled',
  CHILD_STOPPED_CODE,
  // A finally step a stop or cancel cut short (cutFinally): the owner or the maintainer ended the run; a skip would let later steps run.
  'stopped_by_control',
  // A relay hold that was refused or a reboot that failed: a deliberate stop or a host problem, never swallowed.
  RELAY_HOLD_REFUSED_CODE,
  RELAY_REBOOT_FAILED_CODE,
  MAINTENANCE_HOLD_CODES.none,
  MAINTENANCE_HOLD_CODES.notIdle,
  MAINTENANCE_HOLD_CODES.unsupported,
  MAINTENANCE_HOLD_CODES.failed,
  // Stopped at a card when the stop itself did not go through.
  'executor_window',
  'image_limit',
  'audio_limit',
  // A relay restart: retried always, or work that may have happened and is not sent again.
  'lost_on_restart',
  'interrupted_not_resent',
  'audio_interrupted',
  // A placeholder with no value: the pipeline text is at fault, the run holds.
  'placeholder',
  'executor_placeholder',
  // An executor model or effort read from untrusted text: refused, the pipeline text is at fault, the run holds.
  'executor_untrusted',
  // A bug, or a relay that cannot run the segment type: never swallowed.
  'handler_error',
  'no_handler',
  // The relay could not read the run, so it does not know which values are untrusted.
  'run_unreadable',
]);

/** Failures a step with failure.skip ends as skipped for, once its retries are spent. */
export const FAILURE_SKIPPED_CODES = Object.freeze([
  'failed',
  'agent_failed',
  'port_check',
  'input_check',
  'input_file',
  'timeout',
  'control_unknown',
  // Calls: the child failed or did not start; mistakes in the file, kept and shown (cycle, too deep, tree full).
  'call_missing',
  'call_failed',
  'call_missing_remote',
  'call_relay',
  'PIPELINE_RUN_INVALID',
  'PIPELINE_NOT_FOUND',
  'PIPELINE_DELETED',
  'child_failed',
  'child_skipped',
  'CALL_TOO_DEEP',
  'CALL_CYCLE',
  'CALL_TREE_FULL',
  'fanout_too_many',
  // Scripts.
  'script_exit',
  'script_start',
  'script_unknown',
  'script_args_cmd',
  'cancelled', // a script ticket the paired relay ended (idle, stopped there)
  'script_relay',
  'script_ref_relay',
  'PIPELINE_SCRIPTS_OFF',
  // Segments: branch, check, secrets, http.
  'branch_no_match',
  'branch_condition',
  'secret_missing',
  'secret_store_unavailable',
  'check_failed',
  'check_verdict',
  'http_failed',
  'bad_request',
  'private_address',
  'dns_failed',
  'response_too_large',
  'http_status',
  'network_error',
  // Images and audio.
  'image_prompt',
  'image_input',
  'image_turn',
  'image_none',
  'image_limits',
  'audio_prompt',
  'audio_provider',
  'audio_request',
  'audio_refused',
  'audio_none',
  'audio_limits',
  'OPENAI_IMAGE_DAILY_CAP_REACHED',
  'OPENAI_AUDIO_DAILY_CAP_REACHED',
  // Executors: the session could not be made, reached or used.
  'executor_failed',
  'executor_cwd_refused',
  'executor_ended',
  'executor_not_built',
  'executor_refused',
  'executor_relay',
  'executor_relay_permission',
  'executor_session_gone',
  'executor_type',
  'executor_unavailable',
  'checker_same_session',
]);

const EXEMPT = new Set(FAILURE_SKIP_EXEMPT_CODES);

/** Whether a failure with this code may end its step as skipped (failure.skip). */
export function failureMaySkip(code) {
  return !EXEMPT.has(String(code || ''));
}

/** Whether a segment's failure policy asks to skip: skip true, no then. */
export function skipsOnFailure(policy) {
  return policy !== null && typeof policy === 'object' && policy.skip === true && policy.then === undefined;
}

/** Whether a skipped step's error says it was skipped after it failed. */
export function skippedAfterFailure(error) {
  return error?.after === SKIPPED_AFTER_FAILURE;
}

/** Whether a skipped step was skipped by its own policy (offline: skip, failure.skip), not by a branch. */
export function skippedByPolicy(error) {
  return error?.code === RELAY_OFFLINE_CODE || skippedAfterFailure(error);
}
