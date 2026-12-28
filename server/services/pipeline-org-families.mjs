'use strict';

// Families and groups of the pipelines overview (pipeline-organizer.mjs).
//
// A family is computed, never stored: the connected parts of the "calls /
// called by" graph over the pipelines that are not deleted, two or more
// each. Its name suggestion is the key of its root (the one no other member
// calls); with several roots their common key prefix, else "family of
// <first key>".
//
// Groups are the owner's, over the tables of migration 0089: named, with one
// level of sub-groups, one group per pipeline. Deleting a group deletes its
// sub-groups too; their pipelines go to "Not in a group", none is lost.
// Without the tables (0089 failed) the overview lists ungrouped and a group
// write answers PIPELINE_ORG_UNAVAILABLE.

import { callKeys } from '../../shared/pipeline-calls.mjs';
import { PIPELINE_ORG_GROUPS_TABLE, PIPELINE_ORG_MEMBERS_TABLE, hasPipelineOrgGroups } from '../migrations/0089-pipeline-org-groups.mjs';

export const PIPELINE_ORG_GROUP_LIMITS = Object.freeze({ groups: 50, nameLength: 40 });

/** The common prefix of keys, cut back to a whole word ("asset-a", "asset-b" → "asset"). */
function commonPrefix(keys) {
  let prefix = keys[0] || '';
  for (const key of keys) while (!key.startsWith(prefix)) prefix = prefix.slice(0, -1);
  if (!keys.every((key) => key === prefix || /[-_.]/.test(key[prefix.length] || ''))) prefix = prefix.replace(/[^-_.]*$/, '');
  return prefix.replace(/[-_.]+$/, '');
}

/**
 * The families of `heads` ([{ id, key, model }]): [{ id, name, ids }], each of
 * two or more pipelines, `id` the first member key ("fam:<key>"), members in
 * key order. A call to a key that is not among the heads is left out.
 */
export function pipelineFamilies(heads) {
  const byKey = new Map(heads.map((head) => [head.key, head]));
  const parent = new Map(heads.map((head) => [head.key, head.key]));
  const root = (key) => {
    while (parent.get(key) !== key) key = parent.get(key);
    return key;
  };
  const called = new Set();
  for (const head of heads) {
    for (const key of callKeys(head.model)) {
      if (!byKey.has(key) || key === head.key) continue;
      called.add(key);
      const [a, b] = [root(head.key), root(key)].sort();
      parent.set(b, a);
    }
  }
  const parts = new Map();
  for (const head of heads) {
    const top = root(head.key);
    if (!parts.has(top)) parts.set(top, []);
    parts.get(top).push(head.key);
  }
  const out = [];
  for (const keys of parts.values()) {
    if (keys.length < 2) continue;
    keys.sort();
    const roots = keys.filter((key) => !called.has(key));
    const name = roots.length === 1 ? roots[0] : commonPrefix(roots.length ? roots : keys) || `family of ${keys[0]}`;
    out.push({ id: `fam:${keys[0]}`, name, ids: keys.map((key) => byKey.get(key).id) });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** The group store. `fail(code, message, details)` throws; the caller checks who writes and holds the pipeline rows. */
export function createPipelineOrgGroups({ db, iso, randomId, fail, errors }) {
  let sql = null;

  function available() {
    if (sql) return true;
    try {
      if (!hasPipelineOrgGroups(db)) return false;
    } catch {
      return false;
    }
    const G = PIPELINE_ORG_GROUPS_TABLE;
    const M = PIPELINE_ORG_MEMBERS_TABLE;
    sql = {
      all: db.prepare(`SELECT id, name, parent_id AS parentId, position, collapsed, created_by_json AS byJson FROM ${G} ORDER BY position, created_at`),
      one: db.prepare(`SELECT id, name, parent_id AS parentId, created_by_json AS byJson FROM ${G} WHERE id = ?`),
      count: db.prepare(`SELECT COUNT(*) AS n FROM ${G}`),
      siblings: db.prepare(`SELECT id, name FROM ${G} WHERE parent_id IS ? ORDER BY position, created_at`),
      children: db.prepare(`SELECT id FROM ${G} WHERE parent_id = ?`),
      add: db.prepare(`INSERT INTO ${G} (id, name, parent_id, position, collapsed, created_by_json, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`),
      rename: db.prepare(`UPDATE ${G} SET name = ?, updated_at = ? WHERE id = ?`),
      collapse: db.prepare(`UPDATE ${G} SET collapsed = ?, updated_at = ? WHERE id = ?`),
      move: db.prepare(`UPDATE ${G} SET position = ? WHERE id = ?`),
      drop: db.prepare(`DELETE FROM ${G} WHERE id = ?`),
      members: db.prepare(`SELECT ${M}.pipeline_id AS id, group_id AS groupId FROM ${M} JOIN pipelines p ON p.id = ${M}.pipeline_id AND p.deleted_at IS NULL ORDER BY position`),
      live: db.prepare('SELECT id FROM pipelines WHERE id = ? AND deleted_at IS NULL'),
      membersOf: db.prepare(`SELECT pipeline_id AS id FROM ${M} WHERE group_id = ? ORDER BY position`),
      memberOf: db.prepare(`SELECT group_id AS groupId FROM ${M} WHERE pipeline_id = ?`),
      setMember: db.prepare(`INSERT INTO ${M} (pipeline_id, group_id, position) VALUES (?, ?, ?)
        ON CONFLICT (pipeline_id) DO UPDATE SET group_id = excluded.group_id, position = excluded.position`),
      dropMember: db.prepare(`DELETE FROM ${M} WHERE pipeline_id = ?`),
      dropMembersOf: db.prepare(`DELETE FROM ${M} WHERE group_id = ?`),
      moveMember: db.prepare(`UPDATE ${M} SET position = ? WHERE pipeline_id = ?`),
    };
    return true;
  }

  function need() {
    if (!available()) fail(errors.unavailable, 'pipeline groups are not set up on this relay (migration 0089); see the server log', {});
  }

  const byAgent = (json) => {
    try {
      return JSON.parse(json)?.kind !== 'person';
    } catch {
      return false;
    }
  };

  /** The groups in order, each top group followed by its sub-groups: [{ id, name, parentId, position, collapsed, members, byAgent? }], `members` the live pipeline ids in order. */
  function list() {
    if (!available()) return null;
    const rows = sql.all.all();
    const members = new Map(rows.map((row) => [row.id, []]));
    for (const row of sql.members.all()) members.get(row.groupId)?.push(row.id);
    const tree = rows.filter((row) => !row.parentId).flatMap((top) => [top, ...rows.filter((row) => row.parentId === top.id)]);
    return tree.map((row) => ({ id: row.id, name: row.name, parentId: row.parentId || null, position: row.position, collapsed: row.collapsed === 1, members: members.get(row.id), ...(byAgent(row.byJson) ? { byAgent: true } : {}) }));
  }

  /** Map pipeline id → group id, live pipelines only. */
  function memberById() {
    const out = new Map();
    if (available()) for (const row of sql.members.all()) out.set(row.id, row.groupId);
    return out;
  }

  function group(id) {
    const row = typeof id === 'string' ? sql.one.get(id) : null;
    if (!row) fail(errors.invalid, 'no such group (reload: it may be gone)', { field: 'groupId' });
    return { ...row, byAgent: byAgent(row.byJson) };
  }

  function nameOf(raw, parentId, except = null) {
    const name = String(raw ?? '').trim().replace(/\s+/g, ' ');
    if (!name) fail(errors.invalid, 'a group needs a name', { field: 'name' });
    if (name.length > PIPELINE_ORG_GROUP_LIMITS.nameLength) fail(errors.limit, `a group name has at most ${PIPELINE_ORG_GROUP_LIMITS.nameLength} characters`, { field: 'name', limit: 'nameLength', max: PIPELINE_ORG_GROUP_LIMITS.nameLength });
    if (sql.siblings.all(parentId).some((row) => row.id !== except && row.name.toLowerCase() === name.toLowerCase())) fail(errors.invalid, `there is a group "${name}" there already`, { field: 'name' });
    return name;
  }

  const renumber = (parentId) => sql.siblings.all(parentId).forEach((row, index) => sql.move.run(index, row.id));
  const renumberMembers = (groupId) => sql.membersOf.all(groupId).forEach((row, index) => sql.moveMember.run(index, row.id));

  /** A new group at the end of its level ({ name, parentId?, members? }: pipeline ids moved into it, as "Make a group from this family"). Answers its id. */
  function create({ name, parentId = null, members = [] } = {}, by) {
    need();
    const parent = parentId == null ? null : group(parentId);
    if (parent?.parentId) fail(errors.invalid, 'groups have one level of sub-groups: a sub-group has none', { field: 'parentId' });
    if (sql.count.get().n >= PIPELINE_ORG_GROUP_LIMITS.groups) fail(errors.limit, `this relay has at most ${PIPELINE_ORG_GROUP_LIMITS.groups} groups`, { field: 'create', limit: 'groups', max: PIPELINE_ORG_GROUP_LIMITS.groups });
    const id = randomId('pg_');
    const at = iso();
    sql.add.run(id, nameOf(name, parent?.id ?? null), parent?.id ?? null, sql.siblings.all(parent?.id ?? null).length, JSON.stringify(by), at, at);
    if (!Array.isArray(members) || members.some((one) => typeof one !== 'string' || !sql.live.get(one))) fail(errors.invalid, 'members are the ids of pipelines on this relay', { field: 'members' });
    for (const one of members) setMember(one, id);
    return id;
  }

  function rename({ id, name } = {}) {
    need();
    const row = group(id);
    sql.rename.run(nameOf(name, row.parentId, row.id), iso(), row.id);
  }

  /** Deletes a group and its sub-groups; their pipelines are then in no group. */
  function remove(id) {
    need();
    const row = group(id);
    for (const child of [...sql.children.all(row.id).map((entry) => entry.id), row.id]) {
      sql.dropMembersOf.run(child);
      sql.drop.run(child);
    }
    renumber(row.parentId);
  }

  function collapse({ id, collapsed } = {}) {
    need();
    if (typeof collapsed !== 'boolean') fail(errors.invalid, 'collapsed must be true or false', { field: 'collapsed' });
    sql.collapse.run(collapsed ? 1 : 0, iso(), group(id).id);
  }

  /** Puts a pipeline at the end of a group, or in none (null). True when it moved. */
  function setMember(pipelineId, groupId) {
    need();
    const was = sql.memberOf.get(pipelineId)?.groupId ?? null;
    if (groupId !== null && typeof groupId !== 'string') fail(errors.invalid, 'groupId must be a group id or null', { field: 'groupId' });
    if (was === groupId) return false;
    if (groupId === null) sql.dropMember.run(pipelineId);
    else sql.setMember.run(pipelineId, group(groupId).id, sql.membersOf.all(groupId).length);
    if (was) renumberMembers(was);
    return true;
  }

  /** The group of a pipeline, or null. */
  function groupOf(pipelineId) {
    return available() ? sql.memberOf.get(pipelineId)?.groupId ?? null : null;
  }

  /** New orders (inside the caller's transaction): `groups` every group id; `members` { groupId: every member id }. */
  function setOrder({ groups, members }, sameSet) {
    need();
    if (groups !== undefined) {
      if (!sameSet(groups, sql.all.all().map((row) => row.id))) fail(errors.stale, 'the groups changed elsewhere; reload and try again', { field: 'groups' });
      const next = new Map();
      for (const id of groups) {
        const parentId = sql.one.get(id).parentId || null;
        next.set(parentId, (next.get(parentId) ?? -1) + 1);
        sql.move.run(next.get(parentId), id);
      }
    }
    if (members !== undefined) {
      if (!members || typeof members !== 'object' || Array.isArray(members)) fail(errors.invalid, 'members maps a group id to its pipeline ids', { field: 'members' });
      for (const [groupId, ids] of Object.entries(members)) {
        group(groupId);
        if (!sameSet(ids, sql.membersOf.all(groupId).map((row) => row.id))) fail(errors.stale, 'the group changed elsewhere; reload and try again', { field: 'members' });
        ids.forEach((id, index) => sql.moveMember.run(index, id));
      }
    }
  }

  /** A soft delete: the pipeline leaves its group. */
  function dropFor(pipelineId) {
    if (!available()) return;
    const was = sql.memberOf.get(pipelineId)?.groupId;
    sql.dropMember.run(pipelineId);
    if (was) renumberMembers(was);
  }

  return { available, list, memberById, group, create, rename, remove, collapse, setMember, groupOf, setOrder, dropFor };
}
