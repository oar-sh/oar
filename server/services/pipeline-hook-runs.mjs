'use strict';

/**
 * Webhook runs followed by their caller (docs/pipelines.md, Triggers →
 * Webhook): the 202 answer of a webhook call carries a run token, and with it
 * the caller reads its run's state and settles the gates the pipeline opens
 * to hooks, by polling.
 *
 * - The token: `hrt_` and 32 random bytes (randomBytes, base64url), shown
 *   once in the 202 answer. Only its SHA-256 (hex) is kept, in
 *   pipeline_hook_run_tokens (migration 0096), one row per run, with the
 *   hook that started it.
 * - A call names the hook and the run in its path and the token in the
 *   X-OAR-Run-Token header. Every refusal of its authority is the same
 *   bodiless 401: no such run or token, a wrong token, another hook's path,
 *   a deleted hook, a run that ended more than 24 hours ago, and for a settle
 *   a run that ended, a gate that is not open to hooks, or one answered
 *   already. The token and the hook id are each compared as two 32-byte
 *   hashes in constant time, also when there is no row.
 * - Rotating a hook's secret or deleting the hook deletes its tokens at once
 *   (revokeHook). A token's row goes 24 hours after its run ended.
 * - What a read shows: the run's id, number, state and times (an error by
 *   its code only), each current step's segment, attempt and state (its
 *   fanout item key only where the segment says `hook_visible`), the
 *   outputs of steps whose segment says `hook_visible` (true: all, a list:
 *   those ports), and the gates the run waits at: an owner_gate with
 *   `hook_settle: true` with its question, options, inputs and the ports a
 *   settle may fill; any other only by its segment. A file ref shows only its
 *   file name. Nothing else: no logs, no session, no card detail.
 * - A settle ({ step, choice, note?, edits? }) answers such a gate as the
 *   owner's card would: `edits` fill the gate's own declared output ports
 *   (text, number, boolean or json), each checked as the port declares it.
 *   The owner's card is withdrawn; the step records the hook's name as who
 *   settled it. The check and the answer run in one turn, so of two settles
 *   the second finds the gate answered (401).
 * - A gate whose card this relay cannot take back (missing, or not its own
 *   card) is never settled by a hook: the read lists it as settle: false, and
 *   a settle that comes anyway answers 409 { code: 'owner_only' }, nothing
 *   answered; the owner still answers it.
 * - Calls whose token matched are held to HOOK_RUN_LIMITS.callsPerMinute per
 *   hook (429); failed calls take nothing from that budget.
 *
 * No line this module writes holds a token, a hash or an id.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { checkPortValue, segmentOutputPorts } from '../../shared/pipeline-ports.mjs';
import { PIPELINE_HOOK_RUN_TOKENS_TABLE } from '../migrations/0096-pipeline-hook-run-tokens.mjs';
import { createFixedWindowRateLimiter } from './rate-limit-service.mjs';

export const PIPELINE_HOOK_RUN_TOKEN_HEADER = 'x-oar-run-token';
export const PIPELINE_HOOK_RUN_TOKEN_PREFIX = 'hrt_';
export const HOOK_RUN_LIMITS = Object.freeze({
  // How long after its run ended a token still reads it.
  readAfterEndMs: 24 * 60 * 60_000,
  callsPerMinute: 120,
  // Wrong tokens per client address per minute before the relay notes it (the answer stays 401).
  failuresPerMinute: 30,
  editPorts: 32,
  tokenChars: 200,
});

// The port types a settle may fill: never a file, folder or list of them (no caller names a path here).
const EDITABLE_TYPES = Object.freeze(['text', 'number', 'boolean', 'json']);
const GATE_PORTS = Object.freeze(['choice', 'note']);
const ENDED_STATES = Object.freeze(['succeeded', 'failed', 'cancelled', 'skipped']);
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const sha256 = (value) => createHash('sha256').update(String(value ?? ''), 'utf8').digest();
const DUMMY_HASH = sha256('no run token');
const DUMMY_HOOK = sha256('no hook');

/** A value as a caller may see it: each file ref (a map with a path) by its file name only. */
export function publicValue(value, depth = 0) {
  if (depth > 20) return null;
  if (Array.isArray(value)) return value.map((entry) => publicValue(entry, depth + 1));
  if (!isMap(value)) return value;
  if (typeof value.path === 'string') return { name: value.path.split(/[\\/]/).filter(Boolean).pop() || '' };
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, publicValue(entry, depth + 1)]));
}

/** The ports a settle of `segment` may fill: its declared outputs of an editable type. */
export function gateEditPorts(segment) {
  return segmentOutputPorts(segment).filter((port) => !GATE_PORTS.includes(port.name) && EDITABLE_TYPES.includes(port.type));
}

export function createPipelineHookRuns({
  db,
  engine = () => null,
  now = () => Date.now(),
  newToken = () => `${PIPELINE_HOOK_RUN_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`,
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineHookRuns needs db');
  const iso = (ms = now()) => new Date(ms).toISOString();
  const warn = (line) => { try { logger?.warn?.(`[pipeline-hook-runs] ${line}`); } catch {} };
  const sql = {};
  const prep = (name, query) => (sql[name] ??= db.prepare(query));
  const calls = createFixedWindowRateLimiter({ windowMs: 60_000, limit: HOOK_RUN_LIMITS.callsPerMinute, bucketTtlMs: 60_000, maxBuckets: 4096, nowMs: now });
  const failures = createFixedWindowRateLimiter({ windowMs: 60_000, limit: HOOK_RUN_LIMITS.failuresPerMinute, bucketTtlMs: 60_000, maxBuckets: 4096, nowMs: now });
  const failureNotes = createFixedWindowRateLimiter({ windowMs: 60_000, limit: 1, bucketTtlMs: 60_000, maxBuckets: 4096, nowMs: now });

  /** Rows whose run ended over 24 hours ago, or is gone. */
  function purge() {
    prep('purge', `
      DELETE FROM ${PIPELINE_HOOK_RUN_TOKENS_TABLE} WHERE run_id NOT IN (SELECT id FROM pipeline_runs)
        OR run_id IN (SELECT id FROM pipeline_runs WHERE ended_at IS NOT NULL AND ended_at <= ?)
    `).run(iso(now() - HOOK_RUN_LIMITS.readAfterEndMs));
  }

  /** A new token for run `runId` that hook `hookId` started; null when it cannot be kept. */
  function issue(runId, hookId) {
    try {
      purge();
      const token = newToken();
      prep('insert', `INSERT OR REPLACE INTO ${PIPELINE_HOOK_RUN_TOKENS_TABLE} (run_id, hook_id, token_sha256, created_at) VALUES (?, ?, ?, ?)`)
        .run(text(runId), text(hookId), sha256(token).toString('hex'), iso());
      return token;
    } catch (error) {
      warn(`a run token could not be kept: ${error?.code || 'error'}`);
      return null;
    }
  }

  /** The hook's secret was rotated or the hook deleted: its tokens die at once. */
  function revokeHook(hookId) {
    try {
      return prep('revoke', `DELETE FROM ${PIPELINE_HOOK_RUN_TOKENS_TABLE} WHERE hook_id = ?`).run(text(hookId)).changes;
    } catch (error) {
      warn(`run tokens could not be revoked: ${error?.code || 'error'}`);
      return 0;
    }
  }

  function failed(clientKey) {
    const client = text(clientKey).slice(0, 128) || 'unknown';
    if (!failures.consume(client).ok && failureNotes.consume(client).ok) {
      warn(`more than ${HOOK_RUN_LIMITS.failuresPerMinute} refused run token calls in a minute from one client`);
    }
    return { status: 401 };
  }

  /**
   * The run and hook a call may act on, or null. Always one compare of the
   * token's hash and one of the hook id's, both 32 bytes, row or not.
   */
  function authorize({ hookId, runId, token }) {
    let row = null;
    try {
      row = text(runId) ? prep('byRun', `SELECT * FROM ${PIPELINE_HOOK_RUN_TOKENS_TABLE} WHERE run_id = ?`).get(text(runId)) : null;
    } catch {
      row = null;
    }
    const stored = row && /^[0-9a-f]{64}$/.test(row.token_sha256) ? Buffer.from(row.token_sha256, 'hex') : null;
    const presented = typeof token === 'string' && token.length <= HOOK_RUN_LIMITS.tokenChars ? token : '';
    const tokenOk = timingSafeEqual(sha256(presented), stored || DUMMY_HASH);
    const hookOk = timingSafeEqual(sha256(text(hookId)), row ? sha256(row.hook_id) : DUMMY_HOOK);
    if (!tokenOk || !hookOk || !stored || !presented) return null;
    const hook = prep('hook', 'SELECT id, pipeline_id, name, deleted_at FROM pipeline_hooks WHERE id = ?').get(row.hook_id);
    if (!hook || hook.deleted_at) return null;
    let read = null;
    try {
      read = engine()?.readRun(row.run_id);
    } catch {
      read = null;
    }
    const run = read?.run;
    if (!run || run.trigger?.kind !== 'webhook' || run.trigger?.hookId !== hook.id || run.pipelineId !== hook.pipeline_id) return null;
    const endedAt = ENDED_STATES.includes(run.state) ? Date.parse(run.endedAt || '') || 0 : null;
    if (endedAt !== null && now() >= endedAt + HOOK_RUN_LIMITS.readAfterEndMs) {
      try { prep('drop', `DELETE FROM ${PIPELINE_HOOK_RUN_TOKENS_TABLE} WHERE run_id = ?`).run(row.run_id); } catch {}
      return null;
    }
    return { hook, read, ended: endedAt !== null };
  }

  function segmentOf(stepId) {
    return engine()?.stepSegment?.(stepId) || null;
  }

  /** The open owner_gate holds of the run, each with its step and segment. */
  function openGates(read) {
    if (ENDED_STATES.includes(read.run.state)) return [];
    const steps = new Map(read.steps.map((step) => [step.id, step]));
    return (read.run.holds || [])
      .filter((entry) => entry.kind === 'step' && entry.gate && !entry.pending && !entry.answeredAt && steps.get(entry.stepId)?.state === 'held')
      .map((entry) => {
        const step = steps.get(entry.stepId);
        const found = segmentOf(step.id);
        const segment = found?.segment || {};
        const optedIn = segment.type === 'owner_gate' && segment.hook_settle === true;
        // A card this relay cannot take back: a settle can only be refused (409 owner_only), so the read says settle: false.
        const ownerOnly = optedIn && engine()?.cardOwnerOnly?.(entry.cardId) !== false;
        return { entry, step, segment, schemas: found?.schemas || {}, optedIn, settle: optedIn && !ownerOnly };
      });
  }

  /** The step's segment's hook_visible: true, a list of port names, or null (the default: nothing shown). */
  function visibleFlag(step) {
    const flag = segmentOf(step.id)?.segment?.hook_visible;
    return flag === true || Array.isArray(flag) ? flag : null;
  }

  // A fanout item's key can come from input values: shown only where the segment says hook_visible.
  function itemKeyOf(step) {
    return visibleFlag(step) ? { itemKey: step.itemKey || null } : {};
  }

  function visibleOutputs(step) {
    const flag = visibleFlag(step);
    if (!isMap(step.outputs) || !flag) return null;
    const names = flag === true ? Object.keys(step.outputs) : flag.filter((name) => Object.hasOwn(step.outputs, name));
    return Object.fromEntries(names.map((name) => [name, publicValue(step.outputs[name])]));
  }

  function runFacts(run) {
    const code = isMap(run.error) ? text(run.error.code) : '';
    return {
      id: run.id, seq: run.seq, state: run.state, createdAt: run.createdAt, startedAt: run.startedAt || null, endedAt: run.endedAt || null,
      ...(code ? { error: { code } } : {}),
    };
  }

  /** GET: the run's state as its caller may see it. */
  function read({ hookId, runId, token, clientKey = '' } = {}) {
    const found = authorize({ hookId, runId, token });
    if (!found) return failed(clientKey);
    if (!calls.consume(found.hook.id).ok) return { status: 429 };
    const { read: view } = found;
    const steps = view.steps.filter((step) => !step.superseded).map((step) => {
      const outputs = visibleOutputs(step);
      return {
        segment: step.segment, ...itemKeyOf(step), attempt: step.attempt, state: step.state,
        ...(outputs ? { outputs } : {}),
        ...(isMap(step.settledBy) ? { settledBy: step.settledBy } : {}),
      };
    });
    const gates = openGates(view).map(({ entry, step, segment, settle }) => (settle
      ? {
        step: step.id, segment: step.segment, ...itemKeyOf(step), settle: true,
        question: entry.ask?.question || entry.question || '',
        options: (entry.options || []).map(String),
        inputs: publicValue(isMap(step.inputs) ? step.inputs : {}),
        edits: gateEditPorts(segment).map((port) => ({ name: port.name, type: port.type, ...(port.required === false || port.default !== undefined ? {} : { required: true }) })),
      }
      : { segment: step.segment, ...itemKeyOf(step), settle: false }));
    return { status: 200, json: { ok: true, run: runFacts(view.run), steps, gates } };
  }

  const invalid = (code, message, extra = {}) => ({ status: 422, json: { ok: false, code, problems: [{ code, message }], ...extra } });

  /** POST: one of the gate's options (and its edits) for a gate open to hooks. */
  function settle({ hookId, runId, token, body, clientKey = '' } = {}) {
    const found = authorize({ hookId, runId, token });
    if (!found || found.ended) return failed(clientKey);
    if (!calls.consume(found.hook.id).ok) return { status: 429 };
    let parsed;
    const raw = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : '';
    try {
      parsed = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return invalid('body_not_json', 'the body is not JSON');
    }
    if (!isMap(parsed)) return invalid('body_not_map', 'the body is not a JSON object');
    // Every gate the segment opens to hooks: one whose card this relay cannot take back answers 409 owner_only below.
    const gates = openGates(found.read).filter((gate) => gate.optedIn);
    const wanted = text(parsed.step);
    const gate = wanted ? gates.find((one) => one.step.id === wanted) : (gates.length === 1 ? gates[0] : null);
    // Not open, not open to hooks, or answered already: the same 401.
    if (!gate) return failed(clientKey);
    const options = (gate.entry.options || []).map(String);
    const choice = text(parsed.choice);
    if (!options.includes(choice)) return invalid('choice', 'the choice is none of the gate\'s options', { options });
    if (parsed.note !== undefined && typeof parsed.note !== 'string') return invalid('note', 'note must be text');
    let edits = null;
    if (parsed.edits !== undefined) {
      if (!isMap(parsed.edits)) return invalid('edits', 'edits must be a map of port: value');
      const ports = new Map(gateEditPorts(gate.segment).map((port) => [port.name, port]));
      const keys = Object.keys(parsed.edits);
      if (keys.length > HOOK_RUN_LIMITS.editPorts) return invalid('edits', `edits fill at most ${HOOK_RUN_LIMITS.editPorts} ports`);
      const problems = [];
      for (const key of keys) {
        const port = ports.get(key);
        if (!port) {
          problems.push({ code: 'port_unknown', message: `edits ${key}: the gate has no such port to fill (ports: ${[...ports.keys()].join(', ') || 'none'})` });
          continue;
        }
        problems.push(...checkPortValue(port, parsed.edits[key], { schemas: gate.schemas, at: `edits ${key}` }));
      }
      if (problems.length) return { status: 422, json: { ok: false, code: 'edits', problems } };
      edits = keys.length ? { ...parsed.edits } : null;
    }
    try {
      engine().answerHold(found.read.run.id, gate.entry.id, {
        choice, answer: typeof parsed.note === 'string' ? parsed.note : '', edits, by: { kind: 'hook', name: found.hook.name },
      });
    } catch (error) {
      if (error?.code === 'PIPELINE_RUN_INVALID') return invalid('choice', 'the answer does not fit the gate', { options });
      // The gate's card is missing or not this relay's: nothing is answered; only the owner can.
      if (error?.code === 'PIPELINE_HOLD_OWNER_ONLY') return { status: 409, json: { ok: false, code: 'owner_only' } };
      // Answered or ended meanwhile.
      return failed(clientKey);
    }
    return { status: 200, json: { ok: true, step: gate.step.id, choice } };
  }

  return { issue, revokeHook, read, settle };
}
