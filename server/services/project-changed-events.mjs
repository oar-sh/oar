'use strict';

/**
 * The project_changed event: what of a project's writes a watcher is told,
 * and the subscription that asks for it.
 *
 * The feed (createProjectChangedFeed) is the project service's onChange: it
 * reads exactly the history rows of that write (`fromSeq..historySeq` of the
 * project, never rows found by time) and makes one event per row that is
 * a source: a slice's state changed, a slice moved to another milestone
 * (`slice_moved`: from and to are the milestones' keys; a move within one
 * milestone is none), a milestone closed, the project paused or resumed. The
 * event's detail is keys, ids, the old and the new state and the actor class
 * (owner, home_agent, paired_agent); never a title, a note or a name.
 * `warning` events come from project-warnings.mjs, actor `relay`.
 *
 * The hooks (createProjectEventHooks) are what relay-event-service.mjs wires
 * in: the subscribe check (`project` goes with project_changed and nothing
 * else: no sessions, no "all", no heartbeat), the stored project id, the
 * filter by project, the record of an event, and the end of a deleted
 * project's subscriptions (`project-deleted`; a paired relay learns it on
 * its next fetch), each told first in a last event (change `deleted`; a
 * project that moved to another relay ends them the same way, `project-moved`,
 * with change `moved` naming that relay's id). A project the subscriber could not list (a draft, an
 * archived one) answers notFound, as one that is not there.
 *
 * The event line itself is shared/relay-events.mjs's (the browser formats
 * event messages too).
 */

import {
  PROJECT_CHANGED_ACTORS,
  RELAY_EVENT_PROJECT_CHANGED_TYPE,
  RELAY_EVENT_PROJECT_LEVEL_TYPES,
  isProjectLevelOnly,
} from '../../shared/relay-events.mjs';
import { hasSubscriptionProjectColumn } from '../migrations/0047-project-filings.mjs';

// How an actor record names this relay (as relay-event-service does).
const SELF_RELAY_ID = 'self';

// What of a project_changed detail a paired relay's copy keeps (its
// cleanRemoteDetail allow-list): every field is plain text, the seq a number.
export const PROJECT_CHANGED_DETAIL_FIELDS = Object.freeze({
  projectId: 'text',
  projectKey: 'text',
  milestoneId: 'text',
  milestoneKey: 'text',
  sliceId: 'text',
  sliceKey: 'text',
  change: 'text',
  from: 'text',
  to: 'text',
  actor: 'text',
  historySeq: 'int',
  toRelayId: 'text',
  warning: 'text',
  count: 'int',
  // The relay the owner wrote from (a paired relay's page), when not here.
  via: 'text',
});

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function parseJson(value, fallback = null) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The class of a history row's actor: one of PROJECT_CHANGED_ACTORS. The
 * person and the owner's CLI token are the owner; a paired relay's agent
 * writes as `peer` (project-peer.mjs), or as an agent of another relay. A
 * group's relay detaching a group that is gone is `relay`
 * (project-group-system.mjs).
 */
export function actorClass(actor, selfRelayId) {
  const record = actor && typeof actor === 'object' ? actor : {};
  if (record.kind === 'relay') return PROJECT_CHANGED_ACTORS[3];
  if (record.kind === 'peer') return PROJECT_CHANGED_ACTORS[2];
  if (record.kind !== 'agent') return PROJECT_CHANGED_ACTORS[0];
  const relay = text(record.relayId);
  return !relay || relay === SELF_RELAY_ID || relay === text(selfRelayId) ? PROJECT_CHANGED_ACTORS[1] : PROJECT_CHANGED_ACTORS[2];
}

/** `{ actorSessionId }` when an agent of this relay made the change, else {}. */
export function actorSessionOf(actor, selfRelayId) {
  if (actorClass(actor, selfRelayId) !== PROJECT_CHANGED_ACTORS[1]) return {};
  const id = text(actor.conversationId);
  return id ? { actorSessionId: id } : {};
}

/**
 * The last event of a deleted project's watchers: its id and key, the
 * change `deleted` and the actor class of whoever deleted it. A project that
 * moved to another relay (`movedTo`, that relay's id) tells `moved` with
 * `toRelayId` instead.
 */
export function projectDeletedDetail({ projectId, projectKey, actor, movedTo = '' } = {}, selfRelayId = '') {
  const key = text(projectKey);
  const to = text(movedTo);
  return {
    projectId: text(projectId),
    ...(key ? { projectKey: key } : {}),
    ...(to ? { change: 'moved', toRelayId: to } : { change: 'deleted' }),
    actor: actorClass(actor, selfRelayId),
  };
}

/**
 * What one history row tells a watcher, or null: `{ change, from?, to?,
 * sliceId?, milestoneId?, fromMilestoneId? }` (the last a move's source;
 * the feed turns it and the target into keys).
 */
export function projectChangeOf(row) {
  const before = parseJson(row?.before_json, {});
  const after = parseJson(row?.after_json, {});
  const from = text(before.state);
  const to = text(after.state);
  switch (row?.action) {
    case 'slice.state':
      return from && to && from !== to ? { change: 'slice_state', from, to, sliceId: text(row.slice_id), milestoneId: text(row.milestone_id) } : null;
    case 'slice.move': {
      // The row keeps the target in milestone_id; the source is in before.
      const source = text(before.milestoneId);
      const target = text(after.milestoneId) || text(row.milestone_id);
      return source && target && source !== target ? { change: 'slice_moved', sliceId: text(row.slice_id), milestoneId: target, fromMilestoneId: source } : null;
    }
    case 'milestone.close':
      return { change: 'milestone_closed', milestoneId: text(row.milestone_id) };
    case 'release.close':
      return text(after.releaseGroupId) ? { change: 'release_closed', releaseGroupId: text(after.releaseGroupId), releaseKey: text(after.key), releaseVersion: text(after.releaseVersion) } : null;
    case 'project.update':
      if (to === 'paused' && from && from !== 'paused') return { change: 'paused', from, to };
      if (from === 'paused' && to && to !== 'paused') return { change: 'resumed', from, to };
      return null;
    default:
      return null;
  }
}

/**
 * The project service's onChange. `record(detail)` writes one event (the
 * hooks' recordProjectChanged); `selfRelayId()` is this relay's id now.
 * Returns the number of events made. Never throws: the write is committed.
 */
export function createProjectChangedFeed({ db, selfRelayId = () => '', record, logger = null } = {}) {
  let sql = null;
  const prepare = () => {
    sql ??= {
      rows: db.prepare(`SELECT seq, action, actor_json, milestone_id, slice_id, before_json, after_json
        FROM project_history WHERE project_id = ? AND seq BETWEEN ? AND ? ORDER BY seq`),
      project: db.prepare('SELECT key FROM projects WHERE id = ?'),
      milestone: db.prepare('SELECT key FROM project_milestones WHERE project_id = ? AND id = ?'),
      slice: db.prepare('SELECT key FROM project_slices WHERE project_id = ? AND id = ?'),
    };
    return sql;
  };

  return function feed({ projectId, historySeq, fromSeq = null, deleted = false } = {}) {
    const project = text(projectId);
    const last = Number(historySeq);
    if (deleted || !project || !Number.isInteger(last) || typeof record !== 'function') return 0;
    const first = Number.isInteger(Number(fromSeq)) && fromSeq !== null ? Number(fromSeq) : last;
    let made = 0;
    try {
      const q = prepare();
      const projectKey = q.project.get(project)?.key || '';
      for (const row of q.rows.all(project, first, last)) {
        const change = projectChangeOf(row);
        if (!change) continue;
        const milestoneKey = (id) => q.milestone.get(project, id)?.key || '';
        const actor = parseJson(row.actor_json, {});
        // A move's from and to are the milestones' keys (their ids when a key is gone).
        if (change.fromMilestoneId) {
          change.from = milestoneKey(change.fromMilestoneId) || change.fromMilestoneId;
          change.to = milestoneKey(change.milestoneId) || change.milestoneId;
        }
        const detail = {
          projectId: project,
          ...(projectKey ? { projectKey } : {}),
          ...(change.milestoneId ? { milestoneId: change.milestoneId, milestoneKey: milestoneKey(change.milestoneId) } : {}),
          ...(change.sliceId ? { sliceId: change.sliceId, sliceKey: q.slice.get(project, change.sliceId)?.key || '' } : {}),
          ...(change.releaseGroupId ? { releaseGroupId: change.releaseGroupId, releaseKey: change.releaseKey, releaseVersion: change.releaseVersion } : {}),
          change: change.change,
          ...(change.from ? { from: change.from, to: change.to } : {}),
          actor: actorClass(actor, selfRelayId()),
          ...(text(actor.via) ? { via: text(actor.via) } : {}),
          historySeq: Number(row.seq),
        };
        // The agent of this relay that made the change: for the pipelines'
        // self check (relay-event-observers.mjs), never in the detail.
        made += record(detail, actorSessionOf(parseJson(row.actor_json, {}), selfRelayId())) ? 1 : 0;
      }
    } catch (error) {
      logger?.warn?.(`[projects] project_changed feed failed: ${error?.message || error}`);
    }
    return made;
  };
}

/**
 * relay-event-service's side. `error(code, message)` makes its error.
 * `use({ resolve })` sets how a `project` (id or key) resolves to
 * `{ id, state, archived }` (null when there is none); until then a
 * project subscription is unavailable.
 */
export function createProjectEventHooks({ db, error }) {
  let resolve = null;
  let storeSql = null;
  const column = () => {
    try {
      return hasSubscriptionProjectColumn(db);
    } catch {
      return false;
    }
  };

  /**
   * The subscribe check: the project id a subscription watches, or null
   * when it names no project. Throws `invalid`, `notFound`, `unavailable`.
   */
  function check({ project = null, named = [], all = false, ids = [], heartbeatMinutes = null } = {}) {
    const wanted = text(typeof project === 'string' ? project : '');
    const projectLevel = named.some((type) => RELAY_EVENT_PROJECT_LEVEL_TYPES.includes(type));
    if (!wanted && !projectLevel) return null;
    if (!wanted) throw error('invalid', `${RELAY_EVENT_PROJECT_CHANGED_TYPE} needs project (its id or key).`);
    if (!isProjectLevelOnly(named)) {
      throw error('invalid', `project goes with events ["${RELAY_EVENT_PROJECT_CHANGED_TYPE}"] only; subscribe to other events separately.`);
    }
    if (all || ids.length) throw error('invalid', `a ${RELAY_EVENT_PROJECT_CHANGED_TYPE} subscription watches the project, not sessions: leave sessions out.`);
    if (heartbeatMinutes !== null && heartbeatMinutes !== undefined && heartbeatMinutes !== '') {
      throw error('invalid', `heartbeat_minutes needs sessions to watch; ${RELAY_EVENT_PROJECT_CHANGED_TYPE} has none.`);
    }
    if (typeof resolve !== 'function' || !column()) {
      throw error('unavailable', 'Project subscriptions are not available on this relay right now (its storage is missing; see the server log).');
    }
    let found = null;
    try {
      found = resolve(wanted.slice(0, 200));
    } catch {
      found = null;
    }
    if (!found?.id || found.state === 'draft' || found.archived) throw error('notFound', `No project ${wanted.slice(0, 80)} on this relay.`);
    return found.id;
  }

  function store(id, projectId) {
    const value = text(typeof projectId === 'string' ? projectId : '').slice(0, 200);
    if (!value || !column()) return;
    storeSql ??= db.prepare('UPDATE relay_event_subscriptions SET project_id = ? WHERE id = ?');
    storeSql.run(value, id);
  }

  const shape = (row) => (text(row?.project_id) ? { project: row.project_id } : {});

  /**
   * The service's entries: `useProjects`, `recordProjectChanged(detail,
   * { paired })` (one event for every subscription of this relay that
   * watches that project, a paired relay's included while `paired`: it
   * waits for that relay's fetch),
   * `endProjectSubscriptions(projectId, { detail, paired, reason })` (the
   * project was deleted, or moved with reason `project-moved`: `detail`, its
   * last event, goes to each first, a paired relay's subscriptions included
   * while `paired`).
   */
  function api({ isAvailable, localWatchRows, wants, buildEvent, enqueueForRows, endSubscription, broadcast, log }) {
    const watching = (projectId) => {
      const id = text(projectId);
      return id && isAvailable() ? localWatchRows().filter((row) => text(row.project_id) === id) : [];
    };
    const served = (row) => !!text(row.subscriber_relay_id);
    const tell = (rows, detail, paired) => {
      const event = { type: RELAY_EVENT_PROJECT_CHANGED_TYPE, detail };
      const told = rows.filter((row) => (paired !== false || !served(row)) && wants(row, event));
      return told.length ? enqueueForRows(told, buildEvent(RELAY_EVENT_PROJECT_CHANGED_TYPE, '', detail), '') : 0;
    };
    return {
      useProjects(options = {}) {
        resolve = typeof options.resolve === 'function' ? options.resolve : null;
      },
      // `paired: false` (the switch for other relays' agents is off): a paired
      // relay's subscriptions get nothing; they do not end.
      recordProjectChanged(detail = {}, { paired = true } = {}) {
        return tell(watching(detail.projectId), detail, paired);
      },
      endProjectSubscriptions(projectId, { detail = null, paired = true, reason = 'project-deleted' } = {}) {
        const rows = watching(projectId);
        // The last line goes before the end (a one-shot subscription ends with it).
        if (detail && typeof detail === 'object') tell(rows, detail, paired);
        const why = reason === 'project-moved' ? reason : 'project-deleted';
        const ended = rows.filter((row) => endSubscription(row.id, why)).map((row) => row.id);
        if (ended.length) {
          log(`project ${text(projectId)} ${why === 'project-moved' ? 'moved' : 'deleted'}: subscription${ended.length === 1 ? '' : 's'} ${ended.join(', ')} ended`);
          broadcast();
        }
        return ended;
      },
    };
  }

  return { check, store, shape, api };
}
