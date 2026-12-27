'use strict';

/**
 * The pipeline_changed and pipeline_step_changed events: what of a
 * pipeline's runs a watcher is told, and the subscription that asks for it.
 *
 * The engine (pipeline-engine.mjs) calls `recordPipelineChanged(detail,
 * { level })` on each edge it tells: level `run` (a run started, held,
 * resumed, ended) is a pipeline_changed event, level `step` (a step's edge)
 * a pipeline_step_changed one, so a watcher gets step edges only when it
 * names that type. The detail is ids, keys, the old and the new state and
 * the actor class; never a prompt, a result or a name.
 *
 * The hooks (createPipelineEventHooks) are what relay-event-service.mjs wires
 * in, as for project_changed: the subscribe check (`pipeline` goes with the
 * pipeline types and nothing else: no sessions, no "all", no heartbeat), the
 * stored pipeline id, the filter by pipeline, the record of an event, and the
 * end of a deleted pipeline's subscriptions (`pipeline-deleted`), each told
 * first in a last event (change `deleted`). Only this relay's own
 * subscriptions watch a pipeline.
 */

import {
  RELAY_EVENT_PIPELINE_CHANGED_TYPE,
  RELAY_EVENT_PIPELINE_LEVEL_TYPES,
  RELAY_EVENT_PIPELINE_STEP_CHANGED_TYPE,
  isPipelineLevelOnly,
} from '../../shared/relay-events.mjs';
import { hasSubscriptionPipelineColumn } from '../migrations/0062-pipeline-runs.mjs';

// The fields of a pipeline event's detail: every field is plain text, the seq a number.
export const PIPELINE_CHANGED_DETAIL_FIELDS = Object.freeze({
  pipelineId: 'text',
  pipelineKey: 'text',
  runId: 'text',
  runSeq: 'int',
  rootRunId: 'text',
  stepId: 'text',
  segment: 'text',
  itemKey: 'text',
  change: 'text',
  from: 'text',
  to: 'text',
  actor: 'text',
  // A child run's parent run.
  parentRun: 'text',
  // A maintainer case (case_opened, case_closed): its id and state.
  caseId: 'text',
  caseState: 'text',
});

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** A detail kept to PIPELINE_CHANGED_DETAIL_FIELDS (text ≤ 200 chars, ints whole). */
export function cleanPipelineDetail(detail = {}) {
  const out = {};
  for (const [field, kind] of Object.entries(PIPELINE_CHANGED_DETAIL_FIELDS)) {
    const value = detail?.[field];
    if (kind === 'int') {
      if (Number.isInteger(value)) out[field] = value;
    } else {
      const clean = text(value).slice(0, 200);
      if (clean) out[field] = clean;
    }
  }
  return out;
}

/**
 * relay-event-service's side. `error(code, message)` makes its error.
 * `use({ resolve })` (the api's usePipelines) sets how a `pipeline` (id or
 * key) resolves to `{ id }` (null when there is none, or the subscriber may
 * not see it); until then a pipeline subscription is unavailable.
 */
export function createPipelineEventHooks({ db, error }) {
  let resolve = null;
  let storeSql = null;
  const column = () => {
    try {
      return hasSubscriptionPipelineColumn(db);
    } catch {
      return false;
    }
  };

  /**
   * The subscribe check: the pipeline id a subscription watches, or null
   * when it names no pipeline. Throws `invalid`, `notFound`, `unavailable`.
   * A paired relay's subscription (`local` false) cannot watch one.
   */
  function check({ pipeline = null, named = [], all = false, ids = [], heartbeatMinutes = null, local = true } = {}) {
    const wanted = text(typeof pipeline === 'string' ? pipeline : '');
    const pipelineLevel = named.some((type) => RELAY_EVENT_PIPELINE_LEVEL_TYPES.includes(type));
    if (!wanted && !pipelineLevel) return null;
    if (!wanted) throw error('invalid', `${RELAY_EVENT_PIPELINE_CHANGED_TYPE} needs pipeline (its id or key).`);
    if (!isPipelineLevelOnly(named)) {
      throw error('invalid', `pipeline goes with events ["${RELAY_EVENT_PIPELINE_CHANGED_TYPE}", "${RELAY_EVENT_PIPELINE_STEP_CHANGED_TYPE}"] only; subscribe to other events separately.`);
    }
    if (all || ids.length) throw error('invalid', `a ${RELAY_EVENT_PIPELINE_CHANGED_TYPE} subscription watches the pipeline, not sessions: leave sessions out.`);
    if (heartbeatMinutes !== null && heartbeatMinutes !== undefined && heartbeatMinutes !== '') {
      throw error('invalid', `heartbeat_minutes needs sessions to watch; ${RELAY_EVENT_PIPELINE_CHANGED_TYPE} has none.`);
    }
    if (local === false) throw error('invalid', 'A pipeline is watched on its own relay only.');
    if (typeof resolve !== 'function' || !column()) {
      throw error('unavailable', 'Pipeline subscriptions are not available on this relay right now (its storage is missing; see the server log).');
    }
    let found = null;
    try {
      found = resolve(wanted.slice(0, 200));
    } catch {
      found = null;
    }
    if (!found?.id) throw error('notFound', `No pipeline ${wanted.slice(0, 80)} on this relay.`);
    return found.id;
  }

  function store(id, pipelineId) {
    const value = text(typeof pipelineId === 'string' ? pipelineId : '').slice(0, 200);
    if (!value || !column()) return;
    storeSql ??= db.prepare('UPDATE relay_event_subscriptions SET pipeline_id = ? WHERE id = ?');
    storeSql.run(value, id);
  }

  const shape = (row) => (text(row?.pipeline_id) ? { pipeline: row.pipeline_id } : {});

  /**
   * The service's entries: `usePipelines({ resolve })`,
   * `recordPipelineChanged(detail, { level })` (one event for every
   * subscription that watches that pipeline and wants the level's type),
   * `endPipelineSubscriptions(pipelineId, { detail })` (the pipeline was
   * deleted: `detail`, its last event, goes to each first).
   */
  function api({ isAvailable, localWatchRows, wants, buildEvent, enqueueForRows, endSubscription, broadcast, log }) {
    const watching = (pipelineId) => {
      const id = text(pipelineId);
      return id && isAvailable() ? localWatchRows().filter((row) => text(row.pipeline_id) === id && !text(row.subscriber_relay_id)) : [];
    };
    const tell = (rows, type, detail) => {
      const clean = cleanPipelineDetail(detail);
      const event = { type, detail: clean };
      const told = rows.filter((row) => wants(row, event));
      return told.length ? enqueueForRows(told, buildEvent(type, '', clean), '') : 0;
    };
    return {
      usePipelines(options = {}) {
        resolve = typeof options.resolve === 'function' ? options.resolve : null;
      },
      // Never throws: the engine's write is committed.
      recordPipelineChanged(detail = {}, { level = 'run' } = {}) {
        try {
          const type = level === 'step' ? RELAY_EVENT_PIPELINE_STEP_CHANGED_TYPE : RELAY_EVENT_PIPELINE_CHANGED_TYPE;
          return tell(watching(detail?.pipelineId), type, detail);
        } catch (err) {
          log(`pipeline event not recorded: ${err?.message || err}`);
          return 0;
        }
      },
      endPipelineSubscriptions(pipelineId, { detail = null } = {}) {
        const rows = watching(pipelineId);
        // The last line goes before the end (a one-shot subscription ends with it).
        if (detail && typeof detail === 'object') tell(rows, RELAY_EVENT_PIPELINE_CHANGED_TYPE, { pipelineId, change: 'deleted', ...detail });
        const ended = rows.filter((row) => endSubscription(row.id, 'pipeline-deleted')).map((row) => row.id);
        if (ended.length) {
          log(`pipeline ${text(pipelineId)} deleted: subscription${ended.length === 1 ? '' : 's'} ${ended.join(', ')} ended`);
          broadcast();
        }
        return ended;
      },
    };
  }

  return { check, store, shape, api };
}
