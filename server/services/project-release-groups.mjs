'use strict';

// Release groups of a project (migration 0084): a group collects whole
// milestones (open, closed or parked, which keep their state) and single
// slices for one release. Closing the group is the release step: it records
// the version, the release commit (as given, unchecked, with who gave it),
// an optional tag, the shipped slices and release notes drafted from the
// slice titles. Publishing (npm, GitHub) stays outside the project.
//
// Membership: one row per item (project_release_members), so a milestone or
// slice sits in one group at most and adding it to another group moves it.
// A slice's own row wins over its milestone's row; a slice row whose group
// is NULL keeps the slice out of its milestone's group. A slice's group is
// its `effective` group.
//
// A slice counts as merged when its merged mark says so: a mark with a
// commit check that answered ok, or the owner's mark without a check. A
// mark whose check is pending is not merged yet. The mark stays when the
// slice moves on, so it counts only on an implemented or verified slice
// whose implemented commit is the one the mark was set for; else it is stale.
//
// Rights: creating, changing, filling and closing a group need the agent
// right `slices` (the plan right; a peer agent with it too). The safe
// defaults beyond that: only the owner closes a group with no slices, and
// only the owner reopens a released group. A released group takes no new
// items; its items may move out (its record of what shipped stays).

export const RELEASE_GROUP_ID_PREFIX = 'rel_';
export const RELEASE_STATES = Object.freeze(['open', 'released']);
export const RELEASE_LIMITS = Object.freeze({ releaseVersion: 40, notes: 20_000, items: 200 });
export const RELEASE_ERRORS = Object.freeze({
  notFound: 'PROJECT_RELEASE_NOT_FOUND',
  notDone: 'PROJECT_RELEASE_NOT_DONE',
  closed: 'PROJECT_RELEASE_CLOSED',
});
// The same codes under PROJECT_ERRORS' names, spread into it.
export const RELEASE_PROJECT_ERRORS = Object.freeze({
  releaseNotFound: RELEASE_ERRORS.notFound,
  releaseNotDone: RELEASE_ERRORS.notDone,
  releaseClosed: RELEASE_ERRORS.closed,
});
export const RELEASE_ACTIONS = Object.freeze({
  add: 'release.add',
  update: 'release.update',
  members: 'release.members',
  remove: 'release.delete',
  close: 'release.close',
  notes: 'release.notes',
  reopen: 'release.reopen',
});

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

const text = (value) => (typeof value === 'string' ? value.trim() : (value == null ? '' : String(value).trim()));

const markOf = (slice) => slice?.merged ?? parseJson(slice?.merged_json);
const implementedOf = (slice) => slice?.implemented ?? parseJson(slice?.implemented_json);
const MARKED_STATES = Object.freeze(['implemented', 'verified']);

// What a mark says by itself: 'merged', 'pending' or null.
function markState(merged) {
  if (!merged || typeof merged !== 'object' || !merged.commit) return null;
  if (!merged.check) return 'merged';
  if (merged.check.result === 'ok') return 'merged';
  if (merged.check.result === 'pending') return 'pending';
  return null;
}

/** What a mark keeps as `implemented`: the slice's implemented { commit, branch, at }, or null. */
export function mergedMarkEvidence(slice) {
  const implemented = implementedOf(slice);
  if (!implemented || typeof implemented !== 'object') return null;
  return { commit: implemented.commit || null, branch: implemented.branch || null, at: implemented.at || null };
}

/**
 * Whether the slice was not implemented again with another commit since the
 * mark. The marked commit may be a merge commit, so it is not compared: the
 * evidence the mark kept is (without a commit, its branch and time). A mark
 * from before 0.9.51 kept none and goes by the order of events: it holds
 * unless the implemented record changed after it, to another commit.
 */
export function mergedMarkCurrent(mark, slice) {
  if (!mark || typeof mark !== 'object') return false;
  const now = mergedMarkEvidence(slice);
  if (mark.implemented === undefined) {
    const implemented = implementedOf(slice);
    const changedAt = Math.max(Date.parse(implemented?.at) || 0, Date.parse(implemented?.correctedAt) || 0);
    if (!now || !(changedAt > Date.parse(mark.at))) return true;
    return !!now.commit && now.commit === mark.commit;
  }
  const then = mark.implemented;
  if (!then || !now) return !then && !now;
  if (then.commit || now.commit) return then.commit === now.commit;
  return then.branch === now.branch && then.at === now.at;
}

/**
 * A slice's merged state from its row or read view: 'merged' (an ok check,
 * or the owner's mark without a check), 'pending' (the check could not tell
 * yet) or null (no mark, a check that did not answer ok, or a stale mark).
 */
export function releaseMergedState(slice) {
  const merged = markOf(slice);
  const state = markState(merged);
  if (!state || !MARKED_STATES.includes(slice?.state) || !mergedMarkCurrent(merged, slice)) return null;
  return state;
}

/** A mark that no longer counts: the slice was sent back, or implemented again with another commit. */
export function releaseMergedStale(slice) {
  return !!markState(markOf(slice)) && releaseMergedState(slice) === null;
}

/**
 * Where each slice belongs: Map(sliceId → groupId | null), from the
 * project's member rows ({ group_id, kind, item_id }) and slices
 * ({ id, milestone_id }). Also the parts: milestoneGroup, sliceOwn.
 */
export function releaseMembership(members, slices) {
  const milestoneGroup = new Map();
  const sliceOwn = new Map();
  for (const row of members || []) {
    if (row.kind === 'milestone' && row.group_id) milestoneGroup.set(row.item_id, row.group_id);
    else if (row.kind === 'slice') sliceOwn.set(row.item_id, row.group_id || null);
  }
  const effective = new Map();
  for (const slice of slices || []) {
    const milestoneId = slice.milestone_id ?? slice.milestoneId;
    effective.set(slice.id, sliceOwn.has(slice.id) ? sliceOwn.get(slice.id) : (milestoneGroup.get(milestoneId) || null));
  }
  return { effective, milestoneGroup, sliceOwn };
}

/**
 * Release notes to start from: a heading with the version (else the group's
 * key), then per milestone in project order its merged slices as
 * "- Title (KEY)". Dropped and unmerged slices are left out. Pure.
 */
export function releaseNotesDraft({ heading, milestones = [], slices = [] }) {
  const lines = [`## ${text(heading) || 'Release'}`];
  const byMilestone = new Map();
  for (const slice of slices) {
    if (slice.state === 'dropped' || releaseMergedState(slice) !== 'merged') continue;
    const milestoneId = slice.milestone_id ?? slice.milestoneId;
    if (!byMilestone.has(milestoneId)) byMilestone.set(milestoneId, []);
    byMilestone.get(milestoneId).push(slice);
  }
  for (const milestone of milestones) {
    const shipped = byMilestone.get(milestone.id);
    if (!shipped?.length) continue;
    lines.push('', `### ${milestone.title}`);
    for (const slice of shipped) lines.push(`- ${slice.title} (${slice.key})`);
  }
  if (lines.length === 1) lines.push('', 'Nothing merged yet.');
  return `${lines.join('\n')}\n`;
}

/**
 * The service's release-group writes and reads, given its frame: `repo`,
 * `write`, `fail(code, message, details)`, `errors` (PROJECT_ERRORS),
 * `needRight`, `needPerson`, `rights` (PROJECT_RIGHTS), `findMilestone`,
 * `findSlice`, `newId`, `checkVersion` (the project's), `limited`,
 * `normalizeItemKey`, `normalizeCommit`, `isValidBranchName`, `placeAfter`,
 * `progressOf`, `clipValue`, `json`.
 */
export function createReleaseGroups(frame) {
  const {
    repo, write, fail, errors, needRight, needPerson, rights, findMilestone, findSlice, newId, checkVersion,
    limited, normalizeItemKey, normalizeCommit, isValidBranchName, placeAfter, progressOf, clipValue, json, limits,
  } = frame;
  const planRight = rights.slices;

  function needTables() {
    if (!repo.hasReleaseTables()) fail(errors.invalid, 'release groups need migration 0084, which has not run on this relay yet', { field: 'release' });
  }

  function findRelease(projectId, ref) {
    const wanted = text(ref);
    if (!wanted) fail(errors.invalid, 'release is required: the release group\'s key or id', { field: 'release' });
    const row = wanted.toLowerCase().startsWith(RELEASE_GROUP_ID_PREFIX)
      ? repo.releaseGroupById(projectId, wanted)
      : repo.releaseGroupByKey(projectId, wanted);
    if (!row) fail(RELEASE_ERRORS.notFound, 'no such release group in this project', { release: wanted });
    return row;
  }

  function releaseKey(value) {
    const key = normalizeItemKey(value, 'release key');
    if (key.toLowerCase().startsWith(RELEASE_GROUP_ID_PREFIX)) fail(errors.invalid, 'release key may not start with an id prefix (rel_)', { field: 'release key' });
    return key;
  }

  function groupVersion(expected, group) {
    if (expected == null) return;
    const wanted = Number(expected);
    if (!Number.isInteger(wanted)) fail(errors.invalid, 'version must be an integer', { field: 'version' });
    if (wanted === group.version) return;
    fail(errors.conflict, `the release group changed since it was read: version ${group.version} now, not ${wanted}; read it again`, {
      releaseGroupId: group.id, state: group.state, version: group.version,
    });
  }

  function renumber(projectId, orderedIds) {
    const rows = repo.releaseGroupsOf(projectId);
    const current = new Map(rows.map((row) => [row.id, row.position]));
    orderedIds.forEach((id, index) => { if (current.get(id) !== index + 1) repo.setReleaseGroupPosition(id, index + 1); });
  }

  const bump = (ctx, group, fields = {}) => {
    const version = group.version + 1;
    repo.updateReleaseGroup(group.id, { ...fields, version, updated_at: ctx.at });
    return version;
  };

  const short = (group) => ({ id: group.id, key: group.key, title: group.title, state: group.state });

  // -- writes -----------------------------------------------------------------

  /** A new open group { key, title, goal?, after? } (after: a group to place it after). */
  function addReleaseGroup(actorInput, ref, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      needRight(ctx.actor, planRight, 'adding a release group');
      needTables();
      checkVersion(opts.version, project, 'project', ctx);
      const key = releaseKey(input.key);
      if (repo.releaseGroupByKey(project.id, key)) fail(errors.keyTaken, `a release group with the key "${key}" exists`, { key });
      const title = limited(input.title, limits.title, 'title') || key;
      const goal = limited(input.goal, limits.goal, 'goal');
      const existing = repo.releaseGroupsOf(project.id).map((row) => row.id);
      const afterId = input.after ? findRelease(project.id, input.after).id : null;
      const id = newId(RELEASE_GROUP_ID_PREFIX, (candidate) => repo.releaseGroupIdTaken(candidate));
      repo.insertReleaseGroup({
        id, project_id: project.id, position: existing.length + 1, key, title, goal,
        created_by_json: json(ctx.record), created_at: ctx.at, updated_at: ctx.at,
      });
      renumber(project.id, placeAfter([...existing, id], id, afterId, 'release group'));
      const projectVersion = project.version + 1;
      ctx.touchProject({ version: projectVersion });
      ctx.log({ action: RELEASE_ACTIONS.add, after: clipValue({ releaseGroupId: id, key, title, goal }) });
      return { projectId: project.id, releaseGroupId: id, key, state: 'open', version: 1, projectVersion };
    });
  }

  /**
   * Change a group's { key, title, goal } or its place (`after`: a group to
   * follow, or "" for the top). A released group keeps its key.
   */
  function updateReleaseGroup(actorInput, ref, releaseRef, changes = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      needRight(ctx.actor, planRight, 'changing a release group');
      needTables();
      const unknown = Object.keys(changes).filter((name) => !['key', 'title', 'goal', 'after'].includes(name));
      if (unknown.length) fail(errors.invalid, `unknown fields: ${unknown.join(', ')}`, { fields: unknown });
      const group = findRelease(project.id, releaseRef);
      groupVersion(opts.version, group);
      const next = {};
      if ('key' in changes) {
        next.key = releaseKey(changes.key);
        const other = repo.releaseGroupByKey(project.id, next.key);
        if (other && other.id !== group.id) fail(errors.keyTaken, `a release group with the key "${next.key}" exists`, { key: next.key });
        if (group.state === 'released' && next.key !== group.key) {
          fail(RELEASE_ERRORS.closed, 'the release group is released: its key stays (title and goal may change)', { releaseGroupId: group.id, field: 'key' });
        }
      }
      if ('title' in changes) next.title = limited(changes.title, limits.title, 'title', { required: true });
      if ('goal' in changes) next.goal = limited(changes.goal, limits.goal, 'goal');
      const before = {};
      const after = {};
      for (const [name, value] of Object.entries(next)) {
        if ((group[name] ?? '') === (value ?? '')) continue;
        before[name] = group[name] ?? null;
        after[name] = value;
      }
      let order = null;
      if ('after' in changes) {
        const ids = repo.releaseGroupsOf(project.id).map((row) => row.id);
        const target = text(changes.after);
        const afterId = target ? findRelease(project.id, target).id : null;
        if (afterId === group.id) fail(errors.invalid, 'after names another release group', { field: 'after' });
        const rest = ids.filter((id) => id !== group.id);
        const moved = afterId ? placeAfter(ids, group.id, afterId, 'release group') : [group.id, ...rest];
        if (moved.join() !== ids.join()) {
          renumber(project.id, moved);
          order = moved;
          before.order = ids;
          after.order = moved;
        }
      }
      if (!Object.keys(after).length) return { releaseGroupId: group.id, state: group.state, version: group.version, unchanged: true };
      const columns = Object.fromEntries(Object.entries(next).filter(([name]) => name in after));
      const version = bump(ctx, group, columns);
      ctx.log({ action: RELEASE_ACTIONS.update, before: clipValue({ releaseGroupId: group.id, ...before }), after: clipValue({ releaseGroupId: group.id, ...after }) });
      return { releaseGroupId: group.id, state: group.state, version, ...(order ? { order } : {}) };
    });
  }

  function refList(value, field) {
    if (value == null) return [];
    const list = Array.isArray(value) ? value : [value];
    if (list.length > RELEASE_LIMITS.items) fail(errors.tooLong, `at most ${RELEASE_LIMITS.items} items in ${field}`, { field });
    return list;
  }

  /**
   * Fill a group or take items out: { add: { milestones, slices }, remove:
   * { milestones, slices } } (keys or ids). Adding moves an item out of the
   * group it was in; adding a milestone leaves the slices with their own row
   * where they are (the answer lists them). Removing a slice that belongs by
   * its milestone keeps it out of the group. A released group takes nothing
   * new; items may leave it (what it shipped stays recorded).
   */
  function setReleaseMembers(actorInput, ref, releaseRef, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      needRight(ctx.actor, planRight, 'filling a release group');
      needTables();
      const unknownTop = Object.keys(input || {}).filter((name) => !['add', 'remove'].includes(name));
      if (unknownTop.length) fail(errors.invalid, `unknown fields: ${unknownTop.join(', ')}`, { fields: unknownTop });
      const group = findRelease(project.id, releaseRef);
      groupVersion(opts.version, group);
      const add = input.add || {};
      const remove = input.remove || {};
      for (const [name, part] of [['add', add], ['remove', remove]]) {
        if (typeof part !== 'object' || Array.isArray(part)) fail(errors.invalid, `${name} is { milestones, slices }`, { field: name });
        const unknown = Object.keys(part).filter((field) => !['milestones', 'slices'].includes(field));
        if (unknown.length) fail(errors.invalid, `unknown fields in ${name}: ${unknown.join(', ')}`, { fields: unknown });
      }
      const addMilestones = [...new Map(refList(add.milestones, 'add.milestones').map((item) => findMilestone(project.id, item)).map((row) => [row.id, row])).values()];
      const addSlices = [...new Map(refList(add.slices, 'add.slices').map((item) => findSlice(project.id, item)).map((row) => [row.id, row])).values()];
      const removeMilestones = [...new Map(refList(remove.milestones, 'remove.milestones').map((item) => findMilestone(project.id, item)).map((row) => [row.id, row])).values()];
      const removeSlices = [...new Map(refList(remove.slices, 'remove.slices').map((item) => findSlice(project.id, item)).map((row) => [row.id, row])).values()];
      if (!addMilestones.length && !addSlices.length && !removeMilestones.length && !removeSlices.length) {
        fail(errors.invalid, 'name milestones or slices to add or remove', { field: 'add' });
      }
      const both = [...addMilestones.filter((m) => removeMilestones.some((r) => r.id === m.id)), ...addSlices.filter((s) => removeSlices.some((r) => r.id === s.id))];
      if (both.length) fail(errors.invalid, `added and removed at once: ${both.map((row) => row.key).join(', ')}`, { field: 'remove' });
      if ((addMilestones.length || addSlices.length) && group.state === 'released') {
        fail(RELEASE_ERRORS.closed, 'the release group is released: it takes no new items (reopen it first)', { releaseGroupId: group.id, state: group.state });
      }

      const groups = new Map(repo.releaseGroupsOf(project.id).map((row) => [row.id, row]));
      const slices = repo.slicesOfProject(project.id);
      const { milestoneGroup, sliceOwn, effective } = releaseMembership(repo.releaseMembersOf(project.id), slices);
      const touched = new Set();
      const moved = [];
      const added = { milestones: [], slices: [] };
      const removed = { milestones: [], slices: [] };
      const keptOut = [];
      const put = (kind, itemId, groupId) => repo.putReleaseMember({ project_id: project.id, group_id: groupId, kind, item_id: itemId, added_by_json: json(ctx.record), added_at: ctx.at });
      const from = (kind, row, groupId) => {
        if (!groupId || groupId === group.id) return;
        touched.add(groupId);
        moved.push({ kind, id: row.id, key: row.key, from: groupId, fromKey: groups.get(groupId)?.key || null });
      };

      for (const milestone of addMilestones) {
        if (milestoneGroup.get(milestone.id) === group.id) continue;
        from('milestone', milestone, milestoneGroup.get(milestone.id));
        put('milestone', milestone.id, group.id);
        milestoneGroup.set(milestone.id, group.id);
        added.milestones.push(milestone.id);
      }
      for (const slice of addSlices) {
        if (sliceOwn.get(slice.id) === group.id) continue;
        if (!sliceOwn.has(slice.id) && milestoneGroup.get(slice.milestone_id) === group.id && !addMilestones.some((m) => m.id === slice.milestone_id)) continue;
        from('slice', slice, sliceOwn.has(slice.id) ? sliceOwn.get(slice.id) : milestoneGroup.get(slice.milestone_id));
        put('slice', slice.id, group.id);
        sliceOwn.set(slice.id, group.id);
        added.slices.push(slice.id);
      }
      for (const milestone of removeMilestones) {
        if (milestoneGroup.get(milestone.id) !== group.id) continue;
        repo.deleteReleaseMember(project.id, 'milestone', milestone.id);
        milestoneGroup.delete(milestone.id);
        removed.milestones.push(milestone.id);
        // A slice kept out of this milestone's group has nothing to be kept out of now.
        for (const slice of slices) {
          if (slice.milestone_id === milestone.id && sliceOwn.has(slice.id) && sliceOwn.get(slice.id) === null) {
            repo.deleteReleaseMember(project.id, 'slice', slice.id);
            sliceOwn.delete(slice.id);
          }
        }
      }
      for (const slice of removeSlices) {
        const now = sliceOwn.has(slice.id) ? sliceOwn.get(slice.id) : (milestoneGroup.get(slice.milestone_id) || null);
        if (now !== group.id) continue;
        if (milestoneGroup.get(slice.milestone_id) === group.id) {
          put('slice', slice.id, null);
          sliceOwn.set(slice.id, null);
          keptOut.push(slice.id);
        } else {
          repo.deleteReleaseMember(project.id, 'slice', slice.id);
          sliceOwn.delete(slice.id);
        }
        removed.slices.push(slice.id);
      }

      // Slices of an added milestone that stay where their own row puts them.
      const stayElsewhere = [];
      for (const milestone of addMilestones) {
        for (const slice of slices) {
          if (slice.milestone_id !== milestone.id || !sliceOwn.has(slice.id) || sliceOwn.get(slice.id) === group.id) continue;
          const other = sliceOwn.get(slice.id);
          stayElsewhere.push({ sliceId: slice.id, key: slice.key, releaseGroupId: other, releaseKey: other ? groups.get(other)?.key || null : null });
        }
      }
      const changed = added.milestones.length + added.slices.length + removed.milestones.length + removed.slices.length;
      if (!changed) return { releaseGroupId: group.id, state: group.state, version: group.version, unchanged: true, stayElsewhere };
      for (const otherId of touched) {
        const other = groups.get(otherId);
        if (other) bump(ctx, other);
      }
      const version = bump(ctx, group);
      const nowIn = slices.filter((slice) => (sliceOwn.has(slice.id) ? sliceOwn.get(slice.id) : (milestoneGroup.get(slice.milestone_id) || null)) === group.id).length;
      const wasIn = slices.filter((slice) => effective.get(slice.id) === group.id).length;
      ctx.log({
        action: RELEASE_ACTIONS.members,
        before: { releaseGroupId: group.id, key: group.key, slices: wasIn },
        after: clipValue({ releaseGroupId: group.id, key: group.key, slices: nowIn, added, removed, ...(moved.length ? { moved } : {}), ...(keptOut.length ? { keptOut } : {}) }),
      });
      return { releaseGroupId: group.id, state: group.state, version, added, removed, moved, keptOut, stayElsewhere, slices: nowIn };
    });
  }

  /** Delete an open group; its items belong nowhere then. A released group is reopened first. */
  function deleteReleaseGroup(actorInput, ref, releaseRef, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      needRight(ctx.actor, planRight, 'deleting a release group');
      needTables();
      const group = findRelease(project.id, releaseRef);
      groupVersion(opts.version, group);
      if (group.state === 'released') fail(RELEASE_ERRORS.closed, 'the release group is released: the owner reopens it before it is deleted', { releaseGroupId: group.id, state: group.state });
      const members = repo.releaseMembersOf(project.id);
      const milestones = new Set(members.filter((row) => row.kind === 'milestone' && row.group_id === group.id).map((row) => row.item_id));
      const items = members.filter((row) => row.group_id === group.id).length;
      repo.deleteReleaseMembersOfGroup(project.id, group.id);
      // Slices kept out of this group's milestones are kept out of nothing now.
      const slicesOf = new Map(repo.slicesOfProject(project.id).map((row) => [row.id, row.milestone_id]));
      for (const row of members) {
        if (row.kind === 'slice' && row.group_id == null && milestones.has(slicesOf.get(row.item_id))) repo.deleteReleaseMember(project.id, 'slice', row.item_id);
      }
      repo.deleteReleaseGroup(project.id, group.id);
      renumber(project.id, repo.releaseGroupsOf(project.id).map((row) => row.id));
      const projectVersion = project.version + 1;
      ctx.touchProject({ version: projectVersion });
      ctx.log({ action: RELEASE_ACTIONS.remove, before: clipValue({ releaseGroupId: group.id, key: group.key, title: group.title, items }) });
      return { releaseGroupId: group.id, deleted: true, projectVersion };
    });
  }

  function groupSlices(projectId, groupId) {
    const slices = repo.slicesOfProject(projectId);
    const { effective } = releaseMembership(repo.releaseMembersOf(projectId), slices);
    return slices.filter((slice) => effective.get(slice.id) === groupId);
  }

  function openOf(slices) {
    return slices
      .filter((slice) => slice.state !== 'dropped' && releaseMergedState(slice) !== 'merged')
      .map((slice) => ({ id: slice.id, key: slice.key, title: slice.title, state: slice.state, merged: releaseMergedState(slice), ...(releaseMergedStale(slice) ? { stale: true } : {}) }));
  }

  function notesText(value) {
    const notes = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
    if (notes.length > RELEASE_LIMITS.notes) fail(errors.tooLong, `notes is longer than ${RELEASE_LIMITS.notes} characters`, { field: 'notes', max: RELEASE_LIMITS.notes });
    return notes;
  }

  /**
   * Close a group as a release: { releaseVersion (default: the group's key),
   * commit (the release commit, full id, stored as given), tag?, notes?
   * (default: the drafted notes) }. Refused while a slice of the group is
   * neither merged nor dropped; the refusal lists them. A group with no
   * slices only the owner closes; a draft project closes none.
   */
  function closeRelease(actorInput, ref, releaseRef, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      needRight(ctx.actor, planRight, 'closing a release');
      needTables();
      const unknown = Object.keys(input || {}).filter((name) => !['releaseVersion', 'commit', 'tag', 'notes'].includes(name));
      if (unknown.length) fail(errors.invalid, `unknown fields: ${unknown.join(', ')}`, { fields: unknown });
      if (project.state === 'draft') fail(errors.draft, 'the project is a draft: confirm it before a release is closed', { projectId: project.id });
      const group = findRelease(project.id, releaseRef);
      groupVersion(opts.version, group);
      if (group.state === 'released') fail(RELEASE_ERRORS.closed, 'the release group is released already (the owner may reopen it)', { releaseGroupId: group.id, state: group.state, release: parseJson(group.release_json) });
      const releaseVersion = limited(input.releaseVersion, RELEASE_LIMITS.releaseVersion, 'releaseVersion') || group.key;
      const commit = normalizeCommit(input.commit);
      if (!commit) fail(errors.invalid, 'commit is required: the release commit, as its full id', { field: 'commit' });
      const tag = text(input.tag);
      if (tag && !isValidBranchName(tag)) fail(errors.invalid, 'tag is not a valid git ref name', { field: 'tag' });
      const slices = groupSlices(project.id, group.id);
      if (!slices.length) needPerson(ctx.actor, 'closing a release group with no slices');
      const open = openOf(slices);
      if (open.length) {
        const held = (slice) => (slice.merged === 'pending' ? 'merge pending' : (slice.stale ? 'not merged: its merged mark is of earlier work' : 'not merged'));
        const names = open.map((slice) => `${slice.key} (${slice.state}, ${held(slice)})`).join(', ');
        fail(RELEASE_ERRORS.notDone, `not merged or dropped: ${names}`, { releaseGroupId: group.id, open });
      }
      const milestones = repo.milestonesOf(project.id);
      const milestoneOf = new Map(milestones.map((row) => [row.id, row]));
      const draft = releaseNotesDraft({ heading: releaseVersion, milestones, slices });
      const notes = input.notes == null ? draft.trim() : notesText(input.notes);
      const release = {
        releaseVersion,
        commit,
        tag: tag || null,
        notes,
        shipped: slices.filter((slice) => slice.state !== 'dropped').map((slice) => ({
          sliceId: slice.id,
          key: slice.key,
          title: slice.title,
          milestoneId: slice.milestone_id,
          milestoneKey: milestoneOf.get(slice.milestone_id)?.key || null,
          commit: parseJson(slice.merged_json)?.commit || null,
        })),
        dropped: slices.filter((slice) => slice.state === 'dropped').map((slice) => ({ sliceId: slice.id, key: slice.key, title: slice.title })),
        at: ctx.at,
        by: { ...ctx.record },
      };
      const version = bump(ctx, group, { state: 'released', release_json: json(release) });
      ctx.log({
        action: RELEASE_ACTIONS.close,
        before: { releaseGroupId: group.id, key: group.key, state: 'open' },
        after: clipValue({ releaseGroupId: group.id, key: group.key, state: 'released', releaseVersion, commit, tag: tag || null, shipped: release.shipped.length, dropped: release.dropped.length }),
      });
      return { releaseGroupId: group.id, key: group.key, state: 'released', version, release };
    });
  }

  /** The notes of a released group, edited: { notes }. */
  function setReleaseNotes(actorInput, ref, releaseRef, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      needRight(ctx.actor, planRight, 'editing release notes');
      needTables();
      const group = findRelease(project.id, releaseRef);
      groupVersion(opts.version, group);
      if (group.state !== 'released') fail(errors.invalid, 'an open release group has no notes yet: closing it takes them (its draft shows on the group)', { field: 'notes', releaseGroupId: group.id });
      if (typeof input.notes !== 'string') fail(errors.invalid, 'notes is required (text)', { field: 'notes' });
      const notes = notesText(input.notes);
      const release = parseJson(group.release_json, {});
      if ((release.notes || '') === notes) return { releaseGroupId: group.id, state: group.state, version: group.version, unchanged: true };
      const version = bump(ctx, group, { release_json: json({ ...release, notes }) });
      ctx.log({ action: RELEASE_ACTIONS.notes, before: clipValue({ releaseGroupId: group.id, notes: release.notes || '' }), after: clipValue({ releaseGroupId: group.id, notes }) });
      return { releaseGroupId: group.id, state: group.state, version, notes };
    });
  }

  /** Reopen a released group (the owner's alone); the release it had is in its history. */
  function reopenRelease(actorInput, ref, releaseRef, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      needPerson(ctx.actor, 'reopening a release');
      needTables();
      const group = findRelease(ctx.project.id, releaseRef);
      groupVersion(opts.version, group);
      if (group.state !== 'released') return { releaseGroupId: group.id, state: group.state, version: group.version, unchanged: true };
      const release = parseJson(group.release_json);
      const version = bump(ctx, group, { state: 'open', release_json: null });
      ctx.log({ action: RELEASE_ACTIONS.reopen, before: clipValue({ releaseGroupId: group.id, key: group.key, state: 'released', release }), after: { releaseGroupId: group.id, state: 'open' } });
      return { releaseGroupId: group.id, state: 'open', version };
    });
  }

  // -- reads ------------------------------------------------------------------

  /**
   * The project's release groups for a read: each with its items, its
   * effective slices, progress, merged counts, the slices that hold a close
   * (`open`), the release (released) or the notes draft (open); and the
   * slice → group map the slice views take (`effective`).
   */
  function releaseRead(projectId, milestones, slices, { parked = new Set() } = {}) {
    const groups = repo.releaseGroupsOf(projectId);
    const { effective, milestoneGroup, sliceOwn } = releaseMembership(repo.releaseMembersOf(projectId), slices);
    const views = groups.map((group) => {
      const own = slices.filter((slice) => effective.get(slice.id) === group.id);
      const mergedCount = own.filter((slice) => slice.state !== 'dropped' && releaseMergedState(slice) === 'merged').length;
      const pending = own.filter((slice) => slice.state !== 'dropped' && releaseMergedState(slice) === 'pending').length;
      const dropped = own.filter((slice) => slice.state === 'dropped').length;
      const groupMilestones = milestones.filter((m) => milestoneGroup.get(m.id) === group.id).map((m) => m.id);
      return {
        id: group.id,
        key: group.key,
        title: group.title,
        goal: group.goal || '',
        state: group.state,
        position: group.position,
        version: group.version,
        createdBy: parseJson(group.created_by_json),
        createdAt: group.created_at,
        milestones: groupMilestones,
        slices: slices.filter((slice) => sliceOwn.get(slice.id) === group.id).map((slice) => slice.id),
        keptOut: slices.filter((slice) => sliceOwn.has(slice.id) && sliceOwn.get(slice.id) === null && groupMilestones.includes(slice.milestone_id)).map((slice) => slice.id),
        effective: own.map((slice) => slice.id),
        progress: progressOf(own.filter((slice) => !parked.has(slice.milestone_id))),
        merged: { merged: mergedCount, pending, dropped, total: own.length },
        open: openOf(own),
        release: group.state === 'released' ? parseJson(group.release_json) : null,
        notesDraft: group.state === 'open' ? releaseNotesDraft({ heading: group.key, milestones, slices: own }) : null,
      };
    });
    return { groups: views, effective, byId: new Map(groups.map((group) => [group.id, group])) };
  }

  /** What a slice view says of its group: { id, key, state } or null. */
  function sliceGroupRef(read, sliceId) {
    const groupId = read.effective.get(sliceId);
    const group = groupId ? read.byId.get(groupId) : null;
    return group ? { id: group.id, key: group.key, state: group.state } : null;
  }

  /**
   * next_slice's order: Map(sliceId → rank), the open groups' slices by the
   * group's position (lower first); slices of no open group are not in it.
   */
  function nextSliceRanks(projectId, slices) {
    const groups = repo.releaseGroupsOf(projectId).filter((group) => group.state === 'open');
    if (!groups.length) return { rank: new Map(), groups: new Map() };
    const position = new Map(groups.map((group, index) => [group.id, index]));
    const { effective } = releaseMembership(repo.releaseMembersOf(projectId), slices);
    const rank = new Map();
    for (const slice of slices) {
      const groupId = effective.get(slice.id);
      if (groupId && position.has(groupId)) rank.set(slice.id, position.get(groupId));
    }
    return { rank, groups: new Map(groups.map((group) => [group.id, group])), effective };
  }

  /**
   * The slices in next_slice's order: the open groups' slices first (by the
   * group's place, then the project's order), then the rest as before; and
   * groupOf(slice), the found slice's group ({ id, key, title }) or null.
   */
  function nextSliceOrder(projectId, all) {
    const ranks = nextSliceRanks(projectId, all);
    if (!ranks.rank.size) return { slices: all, groupOf: () => null };
    const rankOf = (slice) => (ranks.rank.has(slice.id) ? ranks.rank.get(slice.id) : Infinity);
    // A stable sort: the project's order within each rank.
    const slices = all.map((slice, index) => ({ slice, index }))
      .sort((a, b) => rankOf(a.slice) - rankOf(b.slice) || a.index - b.index).map((item) => item.slice);
    const groupOf = (slice) => {
      const group = ranks.rank.has(slice.id) ? ranks.groups.get(ranks.effective.get(slice.id)) : null;
      return group ? { id: group.id, key: group.key, title: group.title } : null;
    };
    return { slices, groupOf };
  }

  // A project move carries the groups: the rows of the export, the id clash
  // check on the target and the insert there.
  const moveRows = (projectId) => ({ releaseGroups: repo.releaseGroupsOf(projectId), releaseMembers: repo.releaseMembersOf(projectId) });
  function moveClash(rows, repository) {
    const release = (rows.releaseGroups || []).find((row) => repository.releaseGroupIdTaken(row.id));
    return release ? { field: 'releaseGroup', id: release.id } : null;
  }
  function moveInsert(rows) {
    for (const row of rows.releaseGroups || []) repo.insertReleaseGroup(row);
    for (const row of rows.releaseMembers || []) repo.putReleaseMember(row);
  }

  // The service's own release methods, spread into its return.
  const serviceOps = { addReleaseGroup, updateReleaseGroup, setReleaseMembers, deleteReleaseGroup, closeRelease, setReleaseNotes, reopenRelease };

  return {
    serviceOps,
    nextSliceOrder,
    moveRows,
    moveClash,
    moveInsert,
    addReleaseGroup,
    updateReleaseGroup,
    setReleaseMembers,
    deleteReleaseGroup,
    closeRelease,
    setReleaseNotes,
    reopenRelease,
    releaseRead,
    sliceGroupRef,
    nextSliceRanks,
    findRelease,
    short,
  };
}
