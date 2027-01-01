'use strict';

/**
 * Pipeline triggers: every way a run of a pipeline starts, turned
 * into one engine.trigger call (pipeline-engine.mjs), which records a run or
 * a skipped row with its reason.
 *
 * - Manual: `run({ kind: 'manual' })` for the owner's Run button,
 *   `run({ kind: 'agent', actor })` for relay_tool run_pipeline (its
 *   action calls it), `start(runId)` for the manual Start of a run that
 *   waits for one (autostart off). A `manual` entry in `triggers:` is
 *   documentation only; both always work.
 * - Schedules: the schedule entries of `triggers:` are rows of
 *   relay_schedules (target kind pipeline, migration 0066). `sync(pipeline)`
 *   makes the rows match the text on every save, pause and delete, and
 *   `syncAll()` at boot; a pipeline that is a draft, unusable or deleted has
 *   none, so it never fires. `fireSchedule` is the schedule service's
 *   firePipeline.
 * - Paused: a paused pipeline keeps its
 *   schedule rows (on their grid) and its event entries. The first slot or
 *   event of an entry in a pause is a skipped row with code `paused` (dedupe
 *   key `paused:<entry>:<version>`); the later ones of that pause are counted
 *   under `<entry>#paused`, not rowed. An edit while paused is a new version,
 *   so at most one more row per entry. The owner's pause switch makes no
 *   version: while it pauses, the key ends in `:s<epoch>` (one more each
 *   time it is switched on), so each switch pause rows its first skip. Resuming replays nothing: a schedule
 *   fires at its next slot; a once schedule due while paused ends with its skip.
 * - Webhooks: hooks the owner makes (`createHook`, `rotateHook`,
 *   `deleteHook`; the secret is shown once, only its SHA-256 is kept), and
 *   `acceptHook` behind POST /api/pipelines/hooks/:hookId
 *   (routes/pipeline-trigger-routes.mjs). Its 202 answer carries the run's
 *   token; `readHookRun` and `settleHookRun` take it (pipeline-hook-runs.mjs).
 * - OAR events: `observe(event)` gets every event the relay records
 *   (relay-event-service's observeEvents) and starts a run of each pipeline
 *   whose `event` entry matches.
 *
 * Loop protection for events:
 * - An event the pipeline caused itself is dropped WITHOUT a run row, and
 *   counted per trigger entry in `pipeline_trigger_counts` (so the owner
 *   sees "N self-caused events ignored", across restarts). Self-caused is
 *   exactly: its own pipeline_changed, or an event of a session that holds a
 *   step of one of its runs (a live run, or a step that ended within
 *   SELF_WINDOW_MS, as the event can come after the step's end). For a
 *   project_changed that session is the acting agent's (`actorSessionId`,
 *   which the observers get and no subscriber does).
 * - An event about a run whose code is trigger_loop or trigger_chain (the
 *   guard's skipped row, or a run that ended as a loop) starts nothing and is
 *   counted the same way: the guard's own rows never feed the loop. Other
 *   skipped runs (paused, queue cap, unusable, a missing input) are heard.
 * - Every run started by an event, or by an agent or event from inside
 *   another run, carries `trigger.chain`: the pipeline ids of the runs that
 *   led to it. An event trigger whose pipeline is already in the chain, or
 *   whose chain would grow past MAX_CHAIN, gets a skipped row with the reason,
 *   one per trigger entry and chain (`trigger.chainRoot`, the run the chain
 *   began with): the next events of the same chain write no row and are
 *   counted like self-caused ones.
 *
 * Event triggers are also held to EVENT_RATE per entry per minute; events
 * beyond it drop without a row and are counted (key `<entry>#rate`).
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { EVENT_TRIGGER_TYPES, TRIGGER_LIMITS, triggerEntry } from '../../shared/pipeline-properties.mjs';
import { compileRelayEventMatch, relayEventMatchText } from '../../shared/relay-events.mjs';
import { createFixedWindowRateLimiter } from './rate-limit-service.mjs';
import { createPipelineHookRuns } from './pipeline-hook-runs.mjs';

export const PIPELINE_HOOK_ID_PREFIX = 'hk_';
export const PIPELINE_HOOK_SECRET_HEADER = 'x-oar-hook-secret';
export const PIPELINE_HOOK_DELIVERY_HEADER = 'x-oar-delivery';
export const PIPELINE_TRIGGER_LIMITS = Object.freeze({
  hookBodyBytes: 256 * 1024,
  hookCallsPerMinute: 30,
  // Hook ids whose failed calls are counted at most (unknown ids too); past
  // it the least recent bucket goes.
  hookBuckets: 4096,
  // Wrong secrets per client address per minute before the relay notes it
  // (the answer stays the same 401; a right secret always goes through).
  hookFailuresPerMinute: 10,
  hooksPerPipeline: 10,
  eventsPerMinute: 30,
  maxChain: 3,
  selfWindowMs: 2 * 60_000,
  deliveryKeyChars: 200,
});

const HOOK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const LIVE_RUN_STATES = ['queued', 'running', 'holding'];
const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const sha256 = (value) => createHash('sha256').update(String(value ?? ''), 'utf8').digest();
// Compared when no hook row is found, so an unknown hook costs the same as a wrong secret.
const DUMMY_HASH = sha256('no hook');

export class PipelineTriggerError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function parseJson(value, fallback = null) {
  try {
    return value === null || value === undefined || value === '' ? fallback : JSON.parse(value);
  } catch {
    return fallback;
  }
}

/** The value at a dotted path (`body.a.b`, `event.detail.x`, `items.0`) of `root`, or undefined. */
export function valueAtPath(root, path) {
  let current = root;
  for (const part of String(path || '').split('.').filter(Boolean)) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

/**
 * A trigger's `map:` onto the pipeline's inputs. With a map, each input
 * reads its path of `root` (a path that names nothing leaves the input out,
 * so its default or the required check speaks). Without one, `fallback`
 * (the webhook body, or the event detail) gives the inputs: all its keys
 * (`strict`, a webhook: an unknown key is the port check's problem) or only
 * the keys that are inputs (an event).
 */
export function mapTriggerInputs({ map, root, fallback, inputNames = [], strict = false }) {
  if (isMap(map)) {
    const out = {};
    for (const [name, path] of Object.entries(map)) {
      const value = valueAtPath(root, path);
      if (value !== undefined) out[name] = value;
    }
    return out;
  }
  if (!isMap(fallback)) return {};
  if (strict) return { ...fallback };
  return Object.fromEntries(Object.entries(fallback).filter(([key]) => inputNames.includes(key)));
}

/** A schedule entry's row key: its name, else a hash of what it says. */
export function scheduleEntryKey(spec) {
  if (text(spec?.name)) return text(spec.name);
  const canon = JSON.stringify([spec?.at ?? null, spec?.every_minutes ?? null, spec?.once ?? null, spec?.inputs ?? {}]);
  return `h:${createHash('sha256').update(canon).digest('hex').slice(0, 16)}`;
}

/**
 * @param {object} options
 * @param {object} options.db
 * @param {Function} options.engine     () => the pipeline engine
 * @param {Function} options.pipelines  () => the pipeline service
 * @param {Function} [options.schedules] () => the relay schedule service
 * @param {Function} [options.liveConversationId] follows compactions
 */
export function createPipelineTriggers({
  db,
  engine,
  pipelines,
  schedules = () => null,
  liveConversationId = (id) => id,
  now = () => Date.now(),
  newSecret = () => randomBytes(32).toString('base64url'),
  newHookId = () => `${PIPELINE_HOOK_ID_PREFIX}${randomBytes(12).toString('base64url')}`,
  newRunToken = null,
  logger = console,
} = {}) {
  if (!db) throw new Error('createPipelineTriggers needs db');
  const iso = () => new Date(now()).toISOString();
  const warn = (line) => { try { logger?.warn?.(`[pipeline-triggers] ${line}`); } catch {} };
  const sql = {};
  const prep = (name, query) => (sql[name] ??= db.prepare(query));

  const hookCalls = createFixedWindowRateLimiter({ windowMs: 60_000, limit: PIPELINE_TRIGGER_LIMITS.hookCallsPerMinute, bucketTtlMs: 60_000, maxBuckets: 4096, nowMs: now });
  // Failed calls per hook id from the path, per minute: counted only. The Map
  // keeps its keys in order of the last failure, so the first key is the
  // least recent one and goes past hookBuckets.
  const hookFailedCalls = new Map();
  const failedCallsOf = (key) => {
    const bucket = hookFailedCalls.get(key);
    return bucket && now() - bucket.windowStartAt < 60_000 ? bucket.count : 0;
  };
  // Every failed call goes through here, whatever made it fail, so the 31st
  // in a window writes the one line (no hook id in it).
  function countFailedCall(key) {
    const count = failedCallsOf(key) + 1;
    const bucket = count === 1 ? { windowStartAt: now(), count } : { ...hookFailedCalls.get(key), count };
    hookFailedCalls.delete(key);
    hookFailedCalls.set(key, bucket);
    while (hookFailedCalls.size > PIPELINE_TRIGGER_LIMITS.hookBuckets) hookFailedCalls.delete(hookFailedCalls.keys().next().value);
    if (count === PIPELINE_TRIGGER_LIMITS.hookCallsPerMinute + 1) {
      warn(`webhook: more than ${PIPELINE_TRIGGER_LIMITS.hookCallsPerMinute} failed calls in a minute on one hook`);
    }
    return count;
  }
  const hookFailures = createFixedWindowRateLimiter({ windowMs: 60_000, limit: PIPELINE_TRIGGER_LIMITS.hookFailuresPerMinute, bucketTtlMs: 60_000, maxBuckets: 4096, nowMs: now });
  const hookFailureNotes = createFixedWindowRateLimiter({ windowMs: 60_000, limit: 1, bucketTtlMs: 60_000, maxBuckets: 4096, nowMs: now });
  const eventRate = createFixedWindowRateLimiter({ windowMs: 60_000, limit: PIPELINE_TRIGGER_LIMITS.eventsPerMinute, bucketTtlMs: 60_000, maxBuckets: 4096, nowMs: now });
  // The run tokens of webhook runs: read the run, settle its gates open to hooks.
  const hookRuns = createPipelineHookRuns({ db, engine, now, ...(newRunToken ? { newToken: newRunToken } : {}), logger });

  function readPipeline(ref, { deleted = false } = {}) {
    try {
      return pipelines().read(ref, { deleted });
    } catch {
      return null;
    }
  }

  const entriesOf = (model) => (Array.isArray(model?.triggers) ? model.triggers.map(triggerEntry).filter(Boolean) : []);
  const inputNames = (model) => (Array.isArray(model?.inputs) ? model.inputs.map((port) => text(port?.name)).filter(Boolean) : []);
  // A pipeline whose schedule and event triggers are kept: active, usable, not
  // deleted. A paused one keeps them too; they record a skip instead of a run.
  const armed = (view) => !!view && !view.deletedAt && view.state === 'active' && view.usable;

  // -- chains ---------------------------------------------------------------

  /** The live runs a session holds a step of: [{ runId, pipelineId, chain }]. */
  function runsOfSession(conversationId, { since = null } = {}) {
    const id = text(liveConversationId(conversationId)) || text(conversationId);
    if (!id) return [];
    const rows = prep('sessionRuns', `
      SELECT DISTINCT r.id, r.pipeline_id, r.trigger_json, r.created_at FROM pipeline_steps s JOIN pipeline_runs r ON r.id = s.run_id
      WHERE s.conversation_id = ? AND (r.state IN ('queued', 'running', 'holding') OR (s.ended_at IS NOT NULL AND s.ended_at >= ?))
      ORDER BY r.created_at, r.id
    `).all(id, since || iso());
    return rows.map((row) => {
      const trigger = parseJson(row.trigger_json, {});
      return { runId: row.id, pipelineId: row.pipeline_id, chain: chainOfTrigger(trigger), chainRoot: text(trigger?.chainRoot) };
    });
  }

  const chainOfTrigger = (trigger) => (Array.isArray(trigger?.chain) ? trigger.chain.map(text).filter(Boolean) : []);

  /** The chain a run started from inside `runs` carries: their chains plus their pipelines. */
  function chainFrom(runs) {
    const out = [];
    for (const run of runs) for (const id of [...run.chain, run.pipelineId]) if (!out.includes(id)) out.push(id);
    return out;
  }

  /** The run that chain began with: the first run's own root, else that run. */
  const chainRootOf = (runs) => (runs.length ? runs[0].chainRoot || runs[0].runId : '');

  const LOOP_CODES = Object.freeze(['trigger_loop', 'trigger_chain']);

  function runOf(runId) {
    const row = text(runId) ? prep('runOf', 'SELECT id, pipeline_id, trigger_json, state, error_json FROM pipeline_runs WHERE id = ?').get(text(runId)) : null;
    if (!row) return null;
    const trigger = parseJson(row.trigger_json, {});
    return { runId: row.id, pipelineId: row.pipeline_id, chain: chainOfTrigger(trigger), chainRoot: text(trigger?.chainRoot), state: row.state, code: text(parseJson(row.error_json, {})?.code) };
  }

  /**
   * Whether the guard already wrote the skipped row of this key (a skipped row
   * keeps it in trigger_json only). Only rows since the chain's root run are
   * read: the key names that root, so no older row can hold it.
   */
  const loopSkipped = (pipelineId, dedupeKey, chainRoot) => !!prep('loopSkipped', `
    SELECT 1 FROM pipeline_runs WHERE pipeline_id = ? AND state = 'skipped'
      AND created_at >= COALESCE((SELECT created_at FROM pipeline_runs WHERE id = ?), '')
      AND json_extract(trigger_json, '$.dedupeKey') = ? LIMIT 1
  `).get(pipelineId, chainRoot, dedupeKey);

  // -- the one answer shape -------------------------------------------------

  function answerOf(result) {
    const run = { id: result.runId, seq: result.seq, state: result.state };
    return {
      ok: result.ok !== false,
      run,
      ...(result.duplicate ? { duplicate: true } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.code ? { code: result.code } : {}),
      ...(Array.isArray(result.problems) ? { problems: result.problems } : {}),
    };
  }

  function fire({ pipeline, inputs = {}, source, dedupeKey = null, skip = null }) {
    return answerOf(engine().trigger({ pipeline, source, inputs, dedupeKey, ...(skip ? { skip } : {}) }));
  }

  /** The skipped row (with this dedupe key in its trigger) of a pipeline, or null. */
  const skippedRowOf = (pipelineId, dedupeKey) => prep('skippedRowOf', `
    SELECT id FROM pipeline_runs WHERE pipeline_id = ? AND state = 'skipped'
      AND json_extract(trigger_json, '$.dedupeKey') = ? ORDER BY seq LIMIT 1
  `).get(pipelineId, dedupeKey) || null;

  /**
   * A schedule slot or an event of a paused pipeline's entry `entryKey`: the
   * first one of a pause is a skipped row with code `paused` (the engine's
   * own); the later ones of the same pause and version are counted under
   * `<entryKey>#paused`.
   * Answers { runId, made }: the row, and whether this call wrote it.
   */
  function pausedTrigger(view, entryKey, { inputs = {}, source }) {
    // The owner's pause switch makes no new version: its epoch tells one switch pause from the next.
    const epoch = Array.isArray(view.pausedBy) && view.pausedBy.includes('switch') ? `:s${Number(view.pauseEpoch) || 0}` : '';
    const dedupeKey = `paused:${entryKey}:${view.version}${epoch}`;
    const existing = skippedRowOf(view.id, dedupeKey);
    if (existing) {
      countIgnored(view.id, `${entryKey}#paused`);
      return { runId: existing.id, made: false };
    }
    const answer = fire({ pipeline: view.id, inputs, source, dedupeKey });
    return { runId: answer.run.id, made: true };
  }

  // -- manual ----------------------------------------------------------------

  /**
   * A run now: `kind` manual (the owner's Run; it ignores autostart) or agent
   * (run_pipeline; it obeys autostart). `actor` is
   * { kind, relayId?, conversationId? }; an agent inside a run passes its chain on.
   */
  function run({ pipeline, inputs = {}, kind = 'manual', actor = null, dedupeKey = null } = {}) {
    if (kind !== 'manual' && kind !== 'agent') throw new PipelineTriggerError('PIPELINE_TRIGGER_INVALID', 'kind must be manual or agent');
    const from = actor?.conversationId ? runsOfSession(actor.conversationId) : [];
    const chain = chainFrom(from);
    const source = { kind, ...(isMap(actor) ? { actor } : {}), ...(chain.length ? { chain, chainRoot: chainRootOf(from) } : {}) };
    return fire({ pipeline, inputs: isMap(inputs) ? inputs : {}, source, dedupeKey });
  }

  /** The manual Start of a queued run that waits for one (autostart off): re-pin and input check as any start. */
  function start(pipelineRef, runId, actor = { kind: 'person' }) {
    const view = readPipeline(pipelineRef);
    const found = runOf(runId);
    if (!view || !found || found.pipelineId !== view.id) throw new PipelineTriggerError('PIPELINE_RUN_NOT_FOUND', 'no such run of this pipeline', 404);
    return engine().startRun(found.runId, actor);
  }

  // -- schedules --------------------------------------------------------------

  function scheduleEntries(view) {
    return entriesOf(view?.model).filter((entry) => entry.kind === 'schedule').slice(0, TRIGGER_LIMITS.schedules).map(({ spec }) => ({
      key: scheduleEntryKey(spec),
      title: text(spec.name) || null,
      at: text(spec.at) || null,
      everyMinutes: Number.isInteger(spec.every_minutes) ? spec.every_minutes : null,
      once: typeof spec.once === 'boolean' ? spec.once : null,
      inputs: isMap(spec.inputs) ? spec.inputs : {},
    }));
  }

  /** Make a pipeline's schedule rows match its text (idempotent). */
  function sync(pipelineId) {
    const service = schedules();
    if (!service?.syncPipeline) return null;
    const view = readPipeline(pipelineId, { deleted: true });
    const id = view?.id || text(pipelineId);
    if (!armed(view)) return service.syncPipeline(id, [], { reason: !view || view.deletedAt ? 'deleted' : 'inactive' });
    return service.syncPipeline(id, scheduleEntries(view));
  }

  /** Boot: every pipeline's rows, and the rows of pipelines no longer there. */
  function syncAll() {
    const ids = new Set();
    try {
      for (const one of pipelines().list({ deleted: false })) ids.add(one.id);
    } catch (error) {
      warn(`pipelines not listed: ${error?.message || error}`);
    }
    for (const id of schedules()?.scheduledPipelines?.() || []) ids.add(id);
    let synced = 0;
    for (const id of ids) {
      try {
        sync(id);
        synced += 1;
      } catch (error) {
        warn(`schedules of ${id} not synced: ${error?.message || error}`);
      }
    }
    return synced;
  }

  /** The schedule service's firePipeline: one run for a slot (its dedupe key is the slot). */
  function fireSchedule({ scheduleId, pipelineId, inputs, title, dueAt }) {
    const view = readPipeline(pipelineId);
    if (!view) return { gone: true };
    if (view.paused) {
      const row = prep('scheduleKey', 'SELECT trigger_key FROM relay_schedules WHERE id = ?').get(scheduleId);
      const answer = pausedTrigger(view, text(row?.trigger_key) || scheduleId, {
        inputs,
        source: { kind: 'schedule', scheduleId, ...(title ? { name: title } : {}), dueAt },
      });
      return { runId: answer.runId, state: 'skipped' };
    }
    const answer = fire({
      pipeline: view.id,
      inputs,
      source: { kind: 'schedule', scheduleId, ...(title ? { name: title } : {}), dueAt },
      dedupeKey: `schedule:${scheduleId}:${dueAt}`,
    });
    return { runId: answer.run.id, state: answer.run.state };
  }

  const runState = (runId) => runOf(runId)?.state || '';

  // -- webhooks ---------------------------------------------------------------

  const hookView = (row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.created_at,
    rotatedAt: row.rotated_at || null,
    lastUsedAt: row.last_used_at || null,
  });

  function listHooks(pipelineRef) {
    const view = readPipeline(pipelineRef);
    if (!view) throw new PipelineTriggerError('PIPELINE_NOT_FOUND', 'no such pipeline', 404);
    const named = new Set(entriesOf(view.model).filter((entry) => entry.kind === 'webhook').map((entry) => entry.spec.hook));
    return prep('hooksOf', 'SELECT * FROM pipeline_hooks WHERE pipeline_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, rowid ASC').all(view.id)
      .map((row) => ({ ...hookView(row), inUse: named.has(row.name) }));
  }

  /** A new hook: answers the hook and its secret, which is never shown again. */
  function createHook(pipelineRef, name) {
    const view = readPipeline(pipelineRef);
    if (!view) throw new PipelineTriggerError('PIPELINE_NOT_FOUND', 'no such pipeline', 404);
    const wanted = text(name);
    if (!HOOK_NAME_RE.test(wanted)) throw new PipelineTriggerError('PIPELINE_HOOK_INVALID', `name must match ${HOOK_NAME_RE.source}`);
    const secret = newSecret();
    const id = newHookId();
    db.transaction(() => {
      const count = prep('hookCount', 'SELECT COUNT(*) AS n FROM pipeline_hooks WHERE pipeline_id = ? AND deleted_at IS NULL').get(view.id).n;
      if (count >= PIPELINE_TRIGGER_LIMITS.hooksPerPipeline) throw new PipelineTriggerError('PIPELINE_HOOK_LIMIT', `a pipeline holds at most ${PIPELINE_TRIGGER_LIMITS.hooksPerPipeline} hooks`, 409);
      if (prep('hookByName', 'SELECT id FROM pipeline_hooks WHERE pipeline_id = ? AND name = ? AND deleted_at IS NULL').get(view.id, wanted)) {
        throw new PipelineTriggerError('PIPELINE_HOOK_EXISTS', `the pipeline has a hook ${wanted} already; rotate its secret instead`, 409);
      }
      prep('hookInsert', 'INSERT INTO pipeline_hooks (id, pipeline_id, name, secret_sha256, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, view.id, wanted, sha256(secret).toString('hex'), iso());
    })();
    return { hook: hookView(prep('hookById', 'SELECT * FROM pipeline_hooks WHERE id = ?').get(id)), secret };
  }

  function ownHook(pipelineRef, hookId) {
    const view = readPipeline(pipelineRef);
    const row = view ? prep('hookById', 'SELECT * FROM pipeline_hooks WHERE id = ?').get(text(hookId)) : null;
    if (!row || row.deleted_at || row.pipeline_id !== view.id) throw new PipelineTriggerError('PIPELINE_HOOK_NOT_FOUND', 'no such hook of this pipeline', 404);
    return row;
  }

  /** A new secret for a hook; the old one stops working at once. */
  function rotateHook(pipelineRef, hookId) {
    const row = ownHook(pipelineRef, hookId);
    const secret = newSecret();
    prep('hookRotate', 'UPDATE pipeline_hooks SET secret_sha256 = ?, rotated_at = ? WHERE id = ? AND deleted_at IS NULL').run(sha256(secret).toString('hex'), iso(), row.id);
    // The run tokens its old secret's calls got die with it.
    hookRuns.revokeHook(row.id);
    return { hook: hookView(prep('hookById', 'SELECT * FROM pipeline_hooks WHERE id = ?').get(row.id)), secret };
  }

  /** A hook deleted: its row stays with deleted_at; calls get the 401. */
  function deleteHook(pipelineRef, hookId) {
    const row = ownHook(pipelineRef, hookId);
    prep('hookDelete', 'UPDATE pipeline_hooks SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').run(iso(), row.id);
    hookRuns.revokeHook(row.id);
    return { ok: true, id: row.id };
  }

  const refuse = () => ({ status: 401 });

  /**
   * A webhook call: `body` the raw bytes (the route already refused more
   * than 256 KB with 413). Answers { status, json? }. Order:
   * the secret (every failure the same bodiless 401), then the rate (429),
   * then parse, map and the port check (422).
   *
   * The rate is 30 calls a minute per hook, counting only calls whose
   * secret matched; 429 comes only after the match. A failed call never takes
   * from that budget, so knowing a hook's URL does not let anyone block it.
   * Failed calls are counted on their own, per hook id
   * from the path (at most 64 chars, in at most hookBuckets buckets, so
   * unknown ids cannot grow them), and always answer the same bodiless 401;
   * past 30 in a minute the relay notes it once (no hook id in the line).
   */
  function acceptHook({ hookId, secret, body, delivery = '', clientKey = '' } = {}) {
    const row = text(hookId).startsWith(PIPELINE_HOOK_ID_PREFIX)
      ? prep('hookById', 'SELECT * FROM pipeline_hooks WHERE id = ?').get(text(hookId))
      : null;
    const stored = row && !row.deleted_at && /^[0-9a-f]{64}$/.test(row.secret_sha256) ? Buffer.from(row.secret_sha256, 'hex') : null;
    const presented = sha256(typeof secret === 'string' ? secret : '');
    // Always one compare of two 32-byte hashes, also for no hook at all.
    const matches = timingSafeEqual(presented, stored || DUMMY_HASH) && !!stored && typeof secret === 'string' && secret.length > 0;
    const client = text(clientKey).slice(0, 128) || 'unknown';
    const hookKey = text(hookId).slice(0, 64) || 'none';
    if (!matches) {
      // Counted per hook id; the answer stays 401, however many.
      countFailedCall(hookKey);
      // The failure budget per client address: every wrong
      // secret is the same bodiless 401, under the budget or past it, so the
      // budget tells a caller nothing, and it never stops a call whose secret
      // is right. Past it the relay notes the client once per window (no
      // secret, no hook id in the line). What bounds guessing is the 256-bit
      // secret; refusing right secrets from a busy address would be the only
      // stronger limit, and it would let anyone behind that address block the
      // hook, so right secrets keep working.
      if (!hookFailures.consume(client).ok && hookFailureNotes.consume(client).ok) {
        warn(`webhook: more than ${PIPELINE_TRIGGER_LIMITS.hookFailuresPerMinute} wrong secrets in a minute from one client`);
      }
      return refuse();
    }
    const view = readPipeline(row.pipeline_id);
    const entry = view ? entriesOf(view.model).find((one) => one.kind === 'webhook' && one.spec.hook === row.name) : null;
    if (!view || !entry) {
      // A right secret on a hook its pipeline no longer names: a failed call.
      countFailedCall(hookKey);
      return refuse();
    }
    if (!hookCalls.consume(row.id).ok) return { status: 429 };
    prep('hookUsed', 'UPDATE pipeline_hooks SET last_used_at = ? WHERE id = ?').run(iso(), row.id);
    let parsed;
    const raw = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : '';
    try {
      parsed = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return { status: 422, json: { ok: false, code: 'body_not_json', problems: [{ code: 'body_not_json', message: 'the body is not JSON' }] } };
    }
    const inputs = mapTriggerInputs({ map: entry.spec.map, root: { body: parsed }, fallback: parsed, strict: true });
    const deliveryKey = text(delivery).slice(0, PIPELINE_TRIGGER_LIMITS.deliveryKeyChars);
    const answer = fire({
      pipeline: view.id,
      inputs,
      source: { kind: 'webhook', hookId: row.id, hook: row.name, ...(deliveryKey ? { delivery: deliveryKey } : {}) },
      dedupeKey: deliveryKey ? `hook:${row.id}:${deliveryKey}` : null,
    });
    if (answer.duplicate) return { status: 200, json: { ok: true, duplicate: true, run: answer.run } };
    if (answer.ok) {
      // Shown here once: only its hash is kept. A duplicate delivery gets none.
      const runToken = hookRuns.issue(answer.run.id, row.id);
      return { status: 202, json: { ok: true, run: answer.run, ...(runToken ? { runToken } : {}) } };
    }
    if (answer.code === 'input_check') return { status: 422, json: { ok: false, run: answer.run, code: answer.code, reason: answer.reason, problems: answer.problems || [] } };
    return { status: 409, json: { ok: false, run: answer.run, code: answer.code || 'skipped', reason: answer.reason || 'skipped' } };
  }

  // -- OAR events -------------------------------------------------------------

  function countIgnored(pipelineId, key) {
    try {
      prep('countIgnored', `
        INSERT INTO pipeline_trigger_counts (pipeline_id, trigger_key, ignored_count, last_ignored_at) VALUES (?, ?, 1, ?)
        ON CONFLICT (pipeline_id, trigger_key) DO UPDATE SET ignored_count = ignored_count + 1, last_ignored_at = excluded.last_ignored_at
      `).run(pipelineId, key, iso());
    } catch (error) {
      warn(`ignored event not counted: ${error?.message || error}`);
    }
  }

  /** "N self-caused events ignored" per trigger entry: { <key>: { count, lastAt } }. */
  function ignoredCounts(pipelineRef) {
    const view = readPipeline(pipelineRef, { deleted: true });
    if (!view) return {};
    return Object.fromEntries(prep('countsOf', 'SELECT * FROM pipeline_trigger_counts WHERE pipeline_id = ?').all(view.id)
      .map((row) => [row.trigger_key, { count: row.ignored_count, lastAt: row.last_ignored_at }]));
  }

  const eventKey = (spec, index) => text(spec.name) || `event#${index}`;

  function eventMatches(spec, event) {
    if (spec.type !== event.type) return false;
    const detail = isMap(event.detail) ? event.detail : {};
    if (spec.session && text(liveConversationId(spec.session)) !== text(event.sessionId) && spec.session !== event.sessionId) return false;
    if (spec.project && spec.project !== detail.projectKey && spec.project !== detail.projectId) return false;
    if (spec.slice_state && !(detail.change === 'slice_state' && detail.to === spec.slice_state)) return false;
    if (spec.pipeline && spec.pipeline !== detail.pipelineKey && spec.pipeline !== detail.pipelineId) return false;
    if (spec.bot && spec.bot !== detail.botId && spec.bot !== detail.botName) return false;
    if (spec.match) {
      const compiled = compileRelayEventMatch(spec.match);
      const matchText = relayEventMatchText({ type: event.type, detail });
      if (!compiled.ok || !compiled.regex || matchText === null || !compiled.regex.test(matchText)) return false;
    }
    return true;
  }

  /**
   * An event the relay recorded: `{ type, sessionId, detail }` (sessionId ''
   * for project and pipeline events; `actorSessionId`, a project_changed's
   * acting agent, counts only for where the event came from). Starts a run
   * of every pipeline with a matching `event` entry, minus the self-caused
   * ones and those about the loop guard's own rows. Answers the number of
   * runs (or skipped rows) made.
   */
  function observe({ type, sessionId = '', detail = {}, actorSessionId = '' } = {}) {
    if (!EVENT_TRIGGER_TYPES.includes(type)) return 0;
    const event = { type, sessionId: text(sessionId), detail: isMap(detail) ? detail : {} };
    const fromSession = event.sessionId || text(actorSessionId);
    let candidates;
    try {
      candidates = pipelines().list({ deleted: false }).filter((one) => one.state === 'active');
    } catch {
      return 0;
    }
    if (!candidates.length) return 0;
    // Where the event came from: the runs whose steps the session holds, or
    // the run a pipeline event is about.
    const since = new Date(now() - PIPELINE_TRIGGER_LIMITS.selfWindowMs).toISOString();
    const fromRuns = fromSession ? runsOfSession(fromSession, { since }) : [];
    const aboutRun = type === 'pipeline_changed' ? runOf(event.detail.runId) : null;
    // A run the loop guard skipped, or one that ended as a loop, is the guard's own row: no
    // trigger hears it. Other skips (paused, queue cap, unusable, a missing input) are heard.
    const guardRow = !!aboutRun && LOOP_CODES.includes(aboutRun.code);
    const origin = [...fromRuns, ...(aboutRun ? [aboutRun] : [])];
    const chain = chainFrom(origin);
    const chainRoot = chainRootOf(origin);
    let made = 0;
    for (const summary of candidates) {
      const view = readPipeline(summary.id);
      if (!armed(view)) continue;
      entriesOf(view.model).forEach((entry, index) => {
        if (entry.kind !== 'event' || !eventMatches(entry.spec, event)) return;
        const key = eventKey(entry.spec, index);
        // Self-caused: dropped without a row, counted.
        const own = (type === 'pipeline_changed' && text(event.detail.pipelineId) === view.id)
          || fromRuns.some((one) => one.pipelineId === view.id);
        const loop = chain.includes(view.id)
          ? { code: 'trigger_loop', message: `an event of a run this pipeline led to (through ${chain.length} pipeline${chain.length === 1 ? '' : 's'})` }
          : chain.length >= PIPELINE_TRIGGER_LIMITS.maxChain
            ? { code: 'trigger_chain', message: `the event comes at the end of a chain of ${chain.length} pipelines started by events (at most ${PIPELINE_TRIGGER_LIMITS.maxChain})` }
            : null;
        // One skipped row per entry and chain; later events of that chain are counted like self-caused ones.
        const loopKey = loop && chainRoot ? `trigger-loop:${key}:${chainRoot}` : null;
        if (own || guardRow || (loopKey && loopSkipped(view.id, loopKey, chainRoot))) {
          countIgnored(view.id, key);
          return;
        }
        if (!eventRate.consume(`${view.id}\n${key}`).ok) {
          countIgnored(view.id, `${key}#rate`);
          return;
        }
        const inputs = mapTriggerInputs({
          map: entry.spec.map,
          root: { event: { type, session: event.sessionId ? { id: event.sessionId } : null, detail: event.detail } },
          fallback: event.detail,
          inputNames: inputNames(view.model),
        });
        const source = {
          kind: 'event',
          event: type,
          ...(entry.spec.name ? { name: entry.spec.name } : {}),
          ...(event.sessionId ? { sessionId: event.sessionId } : {}),
          ...(chain.length ? { chain, chainRoot } : {}),
        };
        try {
          // Paused: one skipped row per entry and pause, then counts (a loop keeps its own row).
          if (view.paused && !loop) {
            if (pausedTrigger(view, key, { inputs, source }).made) made += 1;
            return;
          }
          fire({ pipeline: view.id, inputs, source, dedupeKey: loopKey, skip: loop });
          made += 1;
        } catch (error) {
          warn(`event ${type} did not reach pipeline ${view.key}: ${error?.message || error}`);
        }
      });
    }
    return made;
  }

  /** A pipeline changed (pipeline-service onChange): its schedules follow its text. */
  function pipelineChanged(change = {}) {
    if (!change?.pipelineId) return;
    try {
      sync(change.pipelineId);
    } catch (error) {
      warn(`schedules of ${change.pipelineId} not synced: ${error?.message || error}`);
    }
  }

  /** What read views show of a pipeline's triggers: its schedule rows, hooks and ignored counts. */
  function describe(pipelineRef) {
    const view = readPipeline(pipelineRef, { deleted: true });
    if (!view) return null;
    return {
      schedules: schedules()?.listPipeline?.(view.id) || [],
      hooks: view.deletedAt ? [] : listHooks(view.id),
      ignored: ignoredCounts(view.id),
    };
  }

  return {
    run,
    start,
    sync,
    syncAll,
    fireSchedule,
    runState,
    listHooks,
    createHook,
    rotateHook,
    deleteHook,
    acceptHook,
    readHookRun: (call) => hookRuns.read(call),
    settleHookRun: (call) => hookRuns.settle(call),
    observe,
    ignoredCounts,
    pipelineChanged,
    describe,
    // For tests: whether a client is past its failure budget.
    hookBudgetSpent: (client) => !hookFailures.peek(text(client).slice(0, 128) || 'unknown').ok,
    // For tests: a hook's failed calls this minute, and how many hook ids are counted.
    hookFailedCalls: (hookId) => failedCallsOf(text(hookId).slice(0, 64) || 'none'),
    hookFailureBuckets: () => hookFailedCalls.size,
  };
}
