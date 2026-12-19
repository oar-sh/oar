'use strict';

// The groups in a project's `project_activity` call (tracker level
// PROJECTS_WITH_GROUP_LINKS): what "Running now" shows of the groups
// attached to a project, and the heal of the group relay's mirror.
//
// - The home sends a level-5 relay `groups` (the full list of that relay's
//   groups attached to the project, [] when none), `seq` (the project's
//   history seq on the home now) and the project's key and name. A relay
//   below 5 gets the call as before, and its group sessions are not shown:
//   the home notes so when it has attached groups there.
// - The relay heals its mirror from it (project-group-links.mjs `heal`,
//   the caller's rows only) and answers those groups' sessions
//   (`via: 'group'`, `groupId`), their names (`groupNames`), the named groups
//   it read and does not have (`missingGroups`), or `groupsUnknown: true`
//   when it could not read its groups.
// - The home detaches the `missingGroups` it named, through the service's
//   system detach (reason `group_missing`), and only rows of that relay.
//   With `groupsUnknown` it detaches nothing.

import { PROJECT_ERRORS, PROJECT_LIMITS, ProjectError } from './project-service.mjs';
import { PROJECTS_WITH_GROUP_LINKS } from './project-group-links.mjs';

// Groups named in one call at most.
export const ACTIVITY_GROUPS_MAX = 200;

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** The note for a relay below level 5 with groups attached there. */
export function olderGroupsNote(name) {
  return `${text(name) || 'This relay'} runs an older OAR: its group sessions are not shown`;
}

/**
 * The group part of a `project_activity` call's args: null when it has none
 * (an older home, or an older call), else `{ groups, seq, projectKey,
 * projectName }`. Throws PROJECT_INVALID on a malformed one.
 */
export function readActivityGroups(args) {
  if (args?.groups === undefined) return null;
  const invalid = (message, field) => new ProjectError(PROJECT_ERRORS.invalid, message, { field });
  if (!Array.isArray(args.groups) || args.groups.length > ACTIVITY_GROUPS_MAX) {
    throw invalid(`groups is a list of at most ${ACTIVITY_GROUPS_MAX} group ids`, 'groups');
  }
  const groups = [];
  for (const value of args.groups) {
    const id = text(value);
    if (typeof value !== 'string' || !id || id.length > PROJECT_LIMITS.groupId) {
      throw invalid(`a group id is a text of at most ${PROJECT_LIMITS.groupId} characters`, 'groups');
    }
    if (!groups.includes(id)) groups.push(id);
  }
  if (!Number.isSafeInteger(args.seq) || args.seq < 1) throw invalid('seq is the home\'s history seq, a whole number from 1', 'seq');
  return { groups, seq: args.seq, projectKey: text(args.projectKey), projectName: text(args.projectName) };
}

/**
 * The relay's side, past the activity handler's checks: the mirror healed
 * for `homeRelayId` (the caller), and which groups to read. Never throws.
 * Answers `{ groupIds, extra }`: `extra` goes into the answer.
 */
export function healActivityGroups(parts, homeRelayId, projectId, call, { logger = console } = {}) {
  if (!call) return { groupIds: [], extra: {} };
  try {
    const mirror = parts.groupLinks?.()?.mirror?.() || null;
    if (!mirror) return { groupIds: [], extra: { groupsUnknown: true } };
    const healed = mirror.heal(homeRelayId, { projectId, ...call });
    if (healed.groupsUnknown) return { groupIds: [], extra: { groupsUnknown: true } };
    return { groupIds: healed.present, extra: healed.missingGroups.length ? { missingGroups: healed.missingGroups } : {} };
  } catch (error) {
    try { logger?.warn?.(`[projects] activity group heal failed: ${String(error?.code || error?.name || 'error')}`); } catch {}
    return { groupIds: [], extra: { groupsUnknown: true } };
  }
}

/**
 * The home's side. `database()` the open database, `service()` the project
 * service (its system detach). `of(projectId)`: `{ seq, projectKey,
 * projectName, byRelay }` (relay id → its attached group ids), or null for
 * a project this relay does not keep. `missing(projectId, relay, groupIds)`
 * detaches what the relay answered missing. Neither throws.
 */
export function createHomeGroupView({ database, service, logger = console } = {}) {
  const log = (line) => {
    try { logger?.warn?.(`[projects] ${line}`); } catch {}
  };

  function of(projectId) {
    try {
      const db = database?.() || null;
      if (!db) return null;
      const project = db.prepare('SELECT id, key, name FROM projects WHERE id = ?').get(text(projectId));
      if (!project) return null;
      const seq = Number(db.prepare('SELECT MAX(seq) AS seq FROM project_history WHERE project_id = ?').get(project.id)?.seq) || 0;
      const byRelay = new Map();
      for (const row of db.prepare('SELECT relay_id, group_id FROM project_groups WHERE project_id = ? ORDER BY added_at, group_id').all(project.id)) {
        const list = byRelay.get(row.relay_id) || [];
        if (list.length < ACTIVITY_GROUPS_MAX) list.push(row.group_id);
        byRelay.set(row.relay_id, list);
      }
      return { seq, projectKey: project.key, projectName: project.name, byRelay };
    } catch (error) {
      log(`activity groups unread: ${String(error?.code || error?.name || 'error')}`);
      return null;
    }
  }

  function missing(projectId, relay, groupIds) {
    let detached = 0;
    const relayId = text(relay?.relayId);
    if (!relayId) return 0;
    for (const groupId of groupIds) {
      try {
        const result = service().detachGroupBySystem(projectId, { relayId, groupId, reason: 'group_missing', relayName: text(relay?.name) });
        if (!result?.unchanged) detached += 1;
      } catch (error) {
        log(`group missing detach failed: ${String(error?.code || error?.name || 'error')}`);
      }
    }
    return detached;
  }

  return { of, missing };
}

/**
 * What the home sends one relay, and what it notes: `{ args, named, note }`.
 * `args` is null for the old call (below level 5, or no view).
 */
export function activityGroupsFor(view, relay) {
  const named = view?.byRelay?.get(text(relay?.relayId)) || [];
  const level = Number(relay?.projectsLevel) || 0;
  if (!view || view.seq < 1 || level < PROJECTS_WITH_GROUP_LINKS) {
    return { args: null, named: [], note: view && named.length ? olderGroupsNote(relay?.name || relay?.id) : null };
  }
  return { args: { groups: [...named], seq: view.seq, projectKey: view.projectKey, projectName: view.projectName }, named, note: null };
}
