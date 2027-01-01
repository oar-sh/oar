'use strict';

// Projects on their home relay (migration 0044): plain statements, no rules.
// The rules (who may write what, the slice states, versions, history) are in
// services/project-service.mjs, which runs every write through one
// transaction of its own and calls only these.
//
// History is append-only: this file has an INSERT for it and one DELETE,
// the one that removes a whole project. `PROJECT_SQL` is the full statement
// list (a test reads it); the row updates below build their SET clause from
// `UPDATABLE_COLUMNS`, which has no history table.

const DAY_MS = 24 * 60 * 60_000;
export const WRITE_RESULT_KEEP_MS = 30 * DAY_MS;

export const PROJECT_SQL = Object.freeze({
  projectById: `SELECT * FROM projects WHERE id = ?`,
  projectByKey: `SELECT * FROM projects WHERE key = ? COLLATE NOCASE`,
  listProjects: `SELECT * FROM projects ORDER BY created_at, id`,
  insertProject: `
    INSERT INTO projects (id, key, name, goal, state, paused_until, pause_note, rules_md, repo_json,
      stale_days, created_by_json, created_at, updated_at, archived_at, moving_at, version)
    VALUES (@id, @key, @name, @goal, @state, @paused_until, @pause_note, @rules_md, @repo_json,
      @stale_days, @created_by_json, @created_at, @updated_at, NULL, NULL, 1)`,

  tombstoneById: `SELECT * FROM project_tombstones WHERE id = ?`,
  tombstoneByKey: `SELECT * FROM project_tombstones WHERE key = ? COLLATE NOCASE ORDER BY deleted_at DESC LIMIT 1`,
  insertTombstone: `INSERT OR REPLACE INTO project_tombstones (id, key, deleted_at) VALUES (?, ?, ?)`,
  redirectById: `SELECT * FROM project_redirects WHERE id = ?`,
  redirectByKey: `SELECT * FROM project_redirects WHERE key = ? COLLATE NOCASE ORDER BY moved_at DESC LIMIT 1`,

  milestonesOf: `SELECT * FROM project_milestones WHERE project_id = ? ORDER BY position, created_at, id`,
  milestoneById: `SELECT * FROM project_milestones WHERE id = ? AND project_id = ?`,
  milestoneByKey: `SELECT * FROM project_milestones WHERE project_id = ? AND key = ? COLLATE NOCASE`,
  insertMilestone: `
    INSERT INTO project_milestones (id, project_id, position, key, title, goal, state, closed_by_json,
      closed_at, version, created_at, updated_at)
    VALUES (@id, @project_id, @position, @key, @title, @goal, 'open', NULL, NULL, 1, @created_at, @updated_at)`,
  setMilestonePosition: `UPDATE project_milestones SET position = ? WHERE id = ?`,

  slicesOfProject: `
    SELECT s.* FROM project_slices s JOIN project_milestones m ON m.id = s.milestone_id
    WHERE s.project_id = ? ORDER BY m.position, s.position, s.created_at, s.id`,
  slicesOfMilestone: `SELECT * FROM project_slices WHERE milestone_id = ? ORDER BY position, created_at, id`,
  sliceById: `SELECT * FROM project_slices WHERE id = ? AND project_id = ?`,
  sliceByKey: `SELECT * FROM project_slices WHERE project_id = ? AND key = ? COLLATE NOCASE`,
  // Plan stubs (migration 0053): the relay's counter, the stub keys of all
  // its projects, and the stub slice of an ask card.
  stubCounter: `SELECT last FROM project_stub_counter WHERE id = 1`,
  setStubCounter: `INSERT INTO project_stub_counter (id, last) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last = excluded.last`,
  stubKeys: `SELECT key FROM project_slices WHERE key LIKE 'ps-%'`,
  sliceOfStubAsk: `
    SELECT * FROM project_slices
    WHERE stub_json IS NOT NULL AND json_valid(stub_json) AND json_extract(stub_json, '$.askId') = ?
    ORDER BY created_at LIMIT 1`,
  insertSlice: `
    INSERT INTO project_slices (id, project_id, milestone_id, position, key, title, state, owner_verifies,
      depends_on_json, notes_md, spec_ref, implemented_json, verified_json, commit_check, commit_checked_at,
      claimed_json, implementers_json, version, created_at, updated_at)
    VALUES (@id, @project_id, @milestone_id, @position, @key, @title, @state, @owner_verifies,
      @depends_on_json, @notes_md, @spec_ref, NULL, NULL, 'none', NULL, NULL, '[]', 1, @created_at, @updated_at)`,
  setSlicePosition: `UPDATE project_slices SET position = ? WHERE id = ?`,

  linksOf: `SELECT * FROM project_links WHERE project_id = ? ORDER BY id`,
  linkById: `SELECT * FROM project_links WHERE id = ? AND project_id = ?`,
  insertLink: `
    INSERT INTO project_links (project_id, slice_id, kind, relay_id, ref, title, added_by_json, added_at)
    VALUES (@project_id, @slice_id, @kind, @relay_id, @ref, @title, @added_by_json, @added_at)`,
  deleteLink: `DELETE FROM project_links WHERE id = ? AND project_id = ?`,

  groupsOf: `SELECT * FROM project_groups WHERE project_id = ? ORDER BY added_at, relay_id, group_id`,
  insertGroup: `
    INSERT OR IGNORE INTO project_groups (project_id, relay_id, group_id, added_by_json, added_at)
    VALUES (?, ?, ?, ?, ?)`,
  deleteGroup: `DELETE FROM project_groups WHERE project_id = ? AND relay_id = ? AND group_id = ?`,
  projectsWithGroup: `SELECT project_id FROM project_groups WHERE relay_id = ? AND group_id = ? ORDER BY project_id`,

  insertHistory: `
    INSERT INTO project_history (project_id, at, actor_json, action, milestone_id, slice_id, before_json,
      after_json, write_id, queued_at)
    VALUES (@project_id, @at, @actor_json, @action, @milestone_id, @slice_id, @before_json, @after_json,
      @write_id, @queued_at)`,
  historyLatest: `SELECT * FROM project_history WHERE project_id = ? ORDER BY seq DESC LIMIT ?`,
  historyBefore: `SELECT * FROM project_history WHERE project_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
  historyAfter: `SELECT * FROM project_history WHERE project_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
  lastHistoryOfProject: `SELECT * FROM project_history WHERE project_id = ? ORDER BY seq DESC LIMIT 1`,
  lastHistoryOfMilestone: `SELECT * FROM project_history WHERE project_id = ? AND milestone_id = ? ORDER BY seq DESC LIMIT 1`,
  lastHistoryOfSlice: `SELECT * FROM project_history WHERE project_id = ? AND slice_id = ? ORDER BY seq DESC LIMIT 1`,
  lastRepoChangeAt: `
    SELECT MAX(at) AS at FROM project_history
    WHERE project_id = ? AND action = 'project.update' AND json_valid(after_json)
      AND json_type(after_json, '$.repo_json') IS NOT NULL`,
  // The rows of one project's standing rules' proposals, oldest first.
  ruleHistoryOfProject: `
    SELECT * FROM project_history
    WHERE project_id = ? AND action IN ('rule.propose', 'rule.add', 'rule.dismiss') ORDER BY seq`,
  // The Inbox's: the proposals no add or dismiss decided, of projects
  // neither archived nor drafts, newest first, at most ? of them. The
  // decided ids are read once (a list, not a lookup per proposal).
  pendingRuleProposalsForInbox: `
    SELECT h.*, p.key AS project_key, p.name AS project_name
    FROM project_history h JOIN projects p ON p.id = h.project_id
    WHERE h.action = 'rule.propose' AND p.archived_at IS NULL AND p.state <> 'draft'
      AND (h.project_id, json_extract(h.after_json, '$.proposalId')) NOT IN (
        SELECT d.project_id, json_extract(d.after_json, '$.proposalId') FROM project_history d
        WHERE d.action IN ('rule.add', 'rule.dismiss') AND json_extract(d.after_json, '$.proposalId') IS NOT NULL)
    ORDER BY h.at DESC, h.seq DESC LIMIT ?`,
  // The rows of one project's repository proposals, oldest first: the
  // proposals, and every row that ends one (a dismiss, a supersede, or a
  // project change with the proposal's id).
  repoHistoryOfProject: `
    SELECT * FROM project_history
    WHERE project_id = ? AND (action IN ('repo.propose', 'repo.dismiss', 'repo.supersede')
      OR (action LIKE 'project.%' AND json_extract(after_json, '$.proposalId') IS NOT NULL))
    ORDER BY seq`,
  // The Inbox's: per project its newest proposal, when no later row ended
  // it, of projects neither archived nor drafts, newest first, at most ? of them.
  pendingRepoProposalsForInbox: `
    SELECT h.*, p.key AS project_key, p.name AS project_name, p.repo_json AS project_repo_json
    FROM project_history h JOIN projects p ON p.id = h.project_id
    WHERE h.action = 'repo.propose' AND p.archived_at IS NULL AND p.state <> 'draft'
      AND h.seq = (SELECT MAX(x.seq) FROM project_history x WHERE x.project_id = h.project_id AND x.action = 'repo.propose')
      AND NOT EXISTS (
        SELECT 1 FROM project_history d
        WHERE d.project_id = h.project_id AND d.seq > h.seq
          AND (d.action IN ('repo.dismiss', 'repo.supersede') OR d.action LIKE 'project.%')
          AND json_extract(d.after_json, '$.proposalId') = json_extract(h.after_json, '$.proposalId'))
    ORDER BY h.seq DESC LIMIT ?`,

  writeResult: `SELECT * FROM project_write_results WHERE project_id = ? AND write_id = ?`,
  writeResultsByWriteId: `SELECT * FROM project_write_results WHERE write_id = ? ORDER BY at, project_id`,
  insertWriteResult: `
    INSERT OR IGNORE INTO project_write_results (project_id, write_id, outcome_json, at) VALUES (?, ?, ?, ?)`,
  pruneWriteResults: `DELETE FROM project_write_results WHERE at < ?`,

  pendingVerificationsOfProject: `
    SELECT * FROM project_verifications WHERE project_id = ? AND state = 'pending' ORDER BY created_at, id`,
  pendingVerificationsForInbox: `
    SELECT v.*, p.key AS project_key, p.name AS project_name, s.key AS slice_key, s.title AS slice_title,
      s.version AS slice_current_version
    FROM project_verifications v
    JOIN projects p ON p.id = v.project_id
    JOIN project_slices s ON s.id = v.slice_id
    WHERE v.state = 'pending' AND p.archived_at IS NULL
    ORDER BY v.created_at DESC, v.id LIMIT ?`,
  withdrawVerifications: `
    UPDATE project_verifications SET state = 'withdrawn', decided_at = ?
    WHERE project_id = ? AND slice_id = ? AND state = 'pending'`,
  withdrawProjectVerifications: `
    UPDATE project_verifications SET state = 'withdrawn', decided_at = ?
    WHERE project_id = ? AND state = 'pending'`,
  verificationById: `SELECT * FROM project_verifications WHERE id = ? AND project_id = ?`,
  verificationExists: `SELECT 1 AS found FROM project_verifications WHERE id = ?`,
  insertVerification: `
    INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json,
      state, created_at)
    VALUES (@id, @project_id, @slice_id, @slice_version, @evidence_json, @requested_by_json, 'pending', @created_at)`,
  decideVerification: `
    UPDATE project_verifications SET state = ?, decided_at = ?, decided_by_json = ?
    WHERE id = ? AND project_id = ? AND state = 'pending'`,
  updateVerificationEvidence: `
    UPDATE project_verifications SET evidence_json = ?
    WHERE id = ? AND project_id = ? AND state = 'pending'`,

  // A move to another relay (services/project-move.mjs): every row out, in
  // order; every row in as it was, but history renumbered and link ids new.
  historyOfProject: `SELECT * FROM project_history WHERE project_id = ? ORDER BY seq`,
  writeResultsOfProject: `SELECT * FROM project_write_results WHERE project_id = ? ORDER BY at, write_id`,
  verificationsOfProject: `SELECT * FROM project_verifications WHERE project_id = ? ORDER BY created_at, id`,
  importProject: `
    INSERT INTO projects (id, key, name, goal, state, paused_until, pause_note, rules_md, repo_json,
      stale_days, stub_floor, created_by_json, created_at, updated_at, archived_at, moving_at, version)
    VALUES (@id, @key, @name, @goal, @state, @paused_until, @pause_note, @rules_md, @repo_json,
      @stale_days, @stub_floor, @created_by_json, @created_at, @updated_at, @archived_at, NULL, @version)`,
  importMilestone: `
    INSERT INTO project_milestones (id, project_id, position, key, title, goal, state, closed_by_json,
      closed_at, version, created_at, updated_at)
    VALUES (@id, @project_id, @position, @key, @title, @goal, @state, @closed_by_json, @closed_at, @version,
      @created_at, @updated_at)`,
  importSlice: `
    INSERT INTO project_slices (id, project_id, milestone_id, position, key, title, state, owner_verifies,
      depends_on_json, notes_md, spec_ref, implemented_json, verified_json, commit_check, commit_checked_at,
      claimed_json, implementers_json, merged_json, stub_json, target_branch, version, created_at, updated_at)
    VALUES (@id, @project_id, @milestone_id, @position, @key, @title, @state, @owner_verifies,
      @depends_on_json, @notes_md, @spec_ref, @implemented_json, @verified_json, @commit_check, @commit_checked_at,
      @claimed_json, @implementers_json, @merged_json, @stub_json, @target_branch, @version, @created_at, @updated_at)`,
  importVerification: `
    INSERT INTO project_verifications (id, project_id, slice_id, slice_version, evidence_json, requested_by_json,
      state, created_at, decided_at, decided_by_json)
    VALUES (@id, @project_id, @slice_id, @slice_version, @evidence_json, @requested_by_json, @state, @created_at,
      @decided_at, @decided_by_json)`,
  milestoneIdTaken: `SELECT 1 AS found FROM project_milestones WHERE id = ?`,
  sliceIdTaken: `SELECT 1 AS found FROM project_slices WHERE id = ?`,
  releaseGroupIdTaken: `SELECT 1 AS found FROM project_release_groups WHERE id = ?`,
  insertRedirect: `INSERT OR REPLACE INTO project_redirects (id, key, home_relay_id, moved_at) VALUES (?, ?, ?, ?)`,
  deleteRedirect: `DELETE FROM project_redirects WHERE id = ?`,
  deleteTombstone: `DELETE FROM project_tombstones WHERE id = ?`,

  deleteProjectVerifications: `DELETE FROM project_verifications WHERE project_id = ?`,
  deleteProjectWriteResults: `DELETE FROM project_write_results WHERE project_id = ?`,
  deleteProjectHistory: `DELETE FROM project_history WHERE project_id = ?`,
  deleteProjectGroups: `DELETE FROM project_groups WHERE project_id = ?`,
  deleteProjectLinks: `DELETE FROM project_links WHERE project_id = ?`,
  deleteProjectSlices: `DELETE FROM project_slices WHERE project_id = ?`,
  deleteProjectMilestones: `DELETE FROM project_milestones WHERE project_id = ?`,
  deleteProject: `DELETE FROM projects WHERE id = ?`,

  // Release groups (migration 0084).
  releaseGroupsOf: `SELECT * FROM project_release_groups WHERE project_id = ? ORDER BY position, created_at, id`,
  releaseGroupById: `SELECT * FROM project_release_groups WHERE id = ? AND project_id = ?`,
  releaseGroupByKey: `SELECT * FROM project_release_groups WHERE project_id = ? AND key = ? COLLATE NOCASE`,
  insertReleaseGroup: `
    INSERT INTO project_release_groups (id, project_id, position, key, title, goal, state, version, release_json,
      created_by_json, created_at, updated_at)
    VALUES (@id, @project_id, @position, @key, @title, @goal, @state, @version, @release_json,
      @created_by_json, @created_at, @updated_at)`,
  setReleaseGroupPosition: `UPDATE project_release_groups SET position = ? WHERE id = ?`,
  deleteReleaseGroup: `DELETE FROM project_release_groups WHERE id = ? AND project_id = ?`,
  releaseMembersOf: `SELECT * FROM project_release_members WHERE project_id = ? ORDER BY added_at, kind, item_id`,
  putReleaseMember: `
    INSERT INTO project_release_members (project_id, group_id, kind, item_id, added_by_json, added_at)
    VALUES (@project_id, @group_id, @kind, @item_id, @added_by_json, @added_at)
    ON CONFLICT(project_id, kind, item_id) DO UPDATE SET group_id = excluded.group_id,
      added_by_json = excluded.added_by_json, added_at = excluded.added_at`,
  deleteReleaseMember: `DELETE FROM project_release_members WHERE project_id = ? AND kind = ? AND item_id = ?`,
  deleteReleaseMembersOfGroup: `DELETE FROM project_release_members WHERE project_id = ? AND group_id = ?`,
  deleteProjectReleaseMembers: `DELETE FROM project_release_members WHERE project_id = ?`,
  deleteProjectReleaseGroups: `DELETE FROM project_release_groups WHERE project_id = ?`,
});

// The columns a write may set, per table. The history table is not here.
export const UPDATABLE_COLUMNS = Object.freeze({
  projects: Object.freeze(['key', 'name', 'goal', 'state', 'paused_until', 'pause_note', 'rules_md', 'repo_json',
    'stale_days', 'stub_floor', 'updated_at', 'archived_at', 'moving_at', 'version']),
  project_milestones: Object.freeze(['key', 'title', 'goal', 'state', 'closed_by_json', 'closed_at', 'version',
    'updated_at']),
  project_slices: Object.freeze(['milestone_id', 'key', 'title', 'state', 'owner_verifies', 'depends_on_json',
    'notes_md', 'spec_ref', 'implemented_json', 'verified_json', 'commit_check', 'commit_checked_at',
    'claimed_json', 'implementers_json', 'merged_json', 'stub_json', 'target_branch', 'version', 'updated_at']),
  project_release_groups: Object.freeze(['key', 'title', 'goal', 'state', 'version', 'release_json', 'updated_at']),
});

export function createProjectRepository(db) {
  const prepared = new Map();
  const stmt = (name) => {
    let found = prepared.get(name);
    if (!found) {
      found = db.prepare(PROJECT_SQL[name]);
      prepared.set(name, found);
    }
    return found;
  };
  const updates = new Map();
  const updateRow = (table, id, fields) => {
    const allowed = UPDATABLE_COLUMNS[table];
    if (!allowed) throw new Error(`no updates on ${table}`);
    const names = Object.keys(fields);
    if (!names.length) return 0;
    for (const name of names) {
      if (!allowed.includes(name)) throw new Error(`${table}.${name} is not updatable`);
    }
    const sql = `UPDATE ${table} SET ${names.map((name) => `${name} = @${name}`).join(', ')} WHERE id = @__id`;
    let found = updates.get(sql);
    if (!found) {
      found = db.prepare(sql);
      updates.set(sql, found);
    }
    return found.run({ ...fields, __id: id }).changes;
  };
  // Checked until found: a database where 0084 failed gets the tables on a
  // later boot, and tests build databases with some migrations only.
  let releaseTables = false;
  const hasReleaseTables = () => {
    if (!releaseTables) {
      releaseTables = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'
        AND name IN ('project_release_groups', 'project_release_members')`).get().n === 2;
    }
    return releaseTables;
  };
  return {
    projectById: (id) => stmt('projectById').get(id) || null,
    projectByKey: (key) => stmt('projectByKey').get(key) || null,
    listProjects: () => stmt('listProjects').all(),
    insertProject: (row) => stmt('insertProject').run(row),
    updateProject: (id, fields) => updateRow('projects', id, fields),

    tombstoneById: (id) => stmt('tombstoneById').get(id) || null,
    tombstoneByKey: (key) => stmt('tombstoneByKey').get(key) || null,
    redirectById: (id) => stmt('redirectById').get(id) || null,
    redirectByKey: (key) => stmt('redirectByKey').get(key) || null,

    milestonesOf: (projectId) => stmt('milestonesOf').all(projectId),
    milestoneById: (projectId, id) => stmt('milestoneById').get(id, projectId) || null,
    milestoneByKey: (projectId, key) => stmt('milestoneByKey').get(projectId, key) || null,
    insertMilestone: (row) => stmt('insertMilestone').run(row),
    updateMilestone: (id, fields) => updateRow('project_milestones', id, fields),
    setMilestonePosition: (id, position) => stmt('setMilestonePosition').run(position, id),

    slicesOfProject: (projectId) => stmt('slicesOfProject').all(projectId),
    slicesOfMilestone: (milestoneId) => stmt('slicesOfMilestone').all(milestoneId),
    sliceById: (projectId, id) => stmt('sliceById').get(id, projectId) || null,
    sliceByKey: (projectId, key) => stmt('sliceByKey').get(projectId, key) || null,
    stubCounter: () => Number(stmt('stubCounter').get()?.last || 0),
    setStubCounter: (last) => stmt('setStubCounter').run(last),
    stubKeys: () => stmt('stubKeys').all().map((row) => row.key),
    sliceOfStubAsk: (askId) => stmt('sliceOfStubAsk').get(askId) || null,
    insertSlice: (row) => stmt('insertSlice').run(row),
    updateSlice: (id, fields) => updateRow('project_slices', id, fields),
    setSlicePosition: (id, position) => stmt('setSlicePosition').run(position, id),

    linksOf: (projectId) => stmt('linksOf').all(projectId),
    linkById: (projectId, id) => stmt('linkById').get(id, projectId) || null,
    insertLink: (row) => Number(stmt('insertLink').run(row).lastInsertRowid),
    deleteLink: (projectId, id) => stmt('deleteLink').run(id, projectId).changes,

    groupsOf: (projectId) => stmt('groupsOf').all(projectId),
    insertGroup: (projectId, relayId, groupId, addedByJson, addedAt) =>
      stmt('insertGroup').run(projectId, relayId, groupId, addedByJson, addedAt).changes,
    deleteGroup: (projectId, relayId, groupId) => stmt('deleteGroup').run(projectId, relayId, groupId).changes,
    /** The ids of the projects a group is attached to. */
    projectsWithGroup: (relayId, groupId) => stmt('projectsWithGroup').all(relayId, groupId).map((row) => row.project_id),

    insertHistory: (row) => Number(stmt('insertHistory').run(row).lastInsertRowid),
    historyLatest: (projectId, limit) => stmt('historyLatest').all(projectId, limit),
    historyBefore: (projectId, beforeSeq, limit) => stmt('historyBefore').all(projectId, beforeSeq, limit),
    historyAfter: (projectId, afterSeq, limit) => stmt('historyAfter').all(projectId, afterSeq, limit),
    lastHistoryOfProject: (projectId) => stmt('lastHistoryOfProject').get(projectId) || null,
    lastHistoryOfMilestone: (projectId, milestoneId) => stmt('lastHistoryOfMilestone').get(projectId, milestoneId) || null,
    lastHistoryOfSlice: (projectId, sliceId) => stmt('lastHistoryOfSlice').get(projectId, sliceId) || null,
    /** When the project's repo was last changed, as its history says; null when never. */
    lastRepoChangeAt: (projectId) => stmt('lastRepoChangeAt').get(projectId)?.at || null,
    ruleHistoryOfProject: (projectId) => stmt('ruleHistoryOfProject').all(projectId),
    pendingRuleProposalsForInbox: (limit) => stmt('pendingRuleProposalsForInbox').all(limit),
    repoHistoryOfProject: (projectId) => stmt('repoHistoryOfProject').all(projectId),
    pendingRepoProposalsForInbox: (limit) => stmt('pendingRepoProposalsForInbox').all(limit),

    writeResult: (projectId, writeId) => stmt('writeResult').get(projectId, writeId) || null,
    /** Every stored outcome under `writeId`, whatever the project (a create has no project yet). */
    writeResultsByWriteId: (writeId) => stmt('writeResultsByWriteId').all(writeId),
    insertWriteResult: (projectId, writeId, outcomeJson, at) =>
      stmt('insertWriteResult').run(projectId, writeId, outcomeJson, at).changes,
    /** Drops write outcomes older than `olderThanMs` (default 30 days); answers how many went. */
    pruneWriteResults: (olderThanMs = WRITE_RESULT_KEEP_MS, nowMs = Date.now()) =>
      stmt('pruneWriteResults').run(new Date(nowMs - olderThanMs).toISOString()).changes,

    pendingVerificationsOfProject: (projectId) => stmt('pendingVerificationsOfProject').all(projectId),
    /** Pending verifications of every project not archived, newest first, with names. */
    pendingVerificationsForInbox: (limit) => stmt('pendingVerificationsForInbox').all(limit),
    withdrawVerifications: (projectId, sliceId, at) => stmt('withdrawVerifications').run(at, projectId, sliceId).changes,
    withdrawProjectVerifications: (projectId, at) => stmt('withdrawProjectVerifications').run(at, projectId).changes,
    verificationById: (projectId, id) => stmt('verificationById').get(id, projectId) || null,
    verificationExists: (id) => !!stmt('verificationExists').get(id),
    insertVerification: (row) => stmt('insertVerification').run(row),
    /** Ends one pending verification as `state` (verified, rejected, withdrawn); answers whether it was pending. */
    decideVerification: (projectId, id, state, at, decidedByJson = null) =>
      stmt('decideVerification').run(state, at, decidedByJson, id, projectId).changes,
    /** A pending verification's evidence (a later commit check); its slice version stays. */
    updateVerificationEvidence: (projectId, id, evidenceJson) =>
      stmt('updateVerificationEvidence').run(evidenceJson, id, projectId).changes,

    historyOfProject: (projectId) => stmt('historyOfProject').all(projectId),
    writeResultsOfProject: (projectId) => stmt('writeResultsOfProject').all(projectId),
    verificationsOfProject: (projectId) => stmt('verificationsOfProject').all(projectId),
    importProject: (row) => stmt('importProject').run({ ...row, stub_floor: row.stub_floor ?? 0 }),
    importMilestone: (row) => stmt('importMilestone').run(row),
    importSlice: (row) => stmt('importSlice').run({ merged_json: null, stub_json: null, target_branch: null, ...row }),
    importVerification: (row) => stmt('importVerification').run(row),
    milestoneIdTaken: (id) => !!stmt('milestoneIdTaken').get(id),
    sliceIdTaken: (id) => !!stmt('sliceIdTaken').get(id),
    releaseGroupIdTaken: (id) => hasReleaseTables() && !!stmt('releaseGroupIdTaken').get(id),
    /** The project lives on `homeRelayId` now; a later move replaces the row. */
    insertRedirect: (id, key, homeRelayId, movedAt) => stmt('insertRedirect').run(id, key, homeRelayId, movedAt),
    deleteRedirect: (id) => stmt('deleteRedirect').run(id).changes,
    deleteTombstone: (id) => stmt('deleteTombstone').run(id).changes,

    /** Whether migration 0084 has run; without it a project has no release groups. */
    hasReleaseTables,
    releaseGroupsOf: (projectId) => (hasReleaseTables() ? stmt('releaseGroupsOf').all(projectId) : []),
    releaseGroupById: (projectId, id) => (hasReleaseTables() ? stmt('releaseGroupById').get(id, projectId) || null : null),
    releaseGroupByKey: (projectId, key) => (hasReleaseTables() ? stmt('releaseGroupByKey').get(projectId, key) || null : null),
    insertReleaseGroup: (row) => stmt('insertReleaseGroup').run({ goal: null, state: 'open', version: 1, release_json: null,
      created_by_json: null, ...row }),
    updateReleaseGroup: (id, fields) => updateRow('project_release_groups', id, fields),
    setReleaseGroupPosition: (id, position) => stmt('setReleaseGroupPosition').run(position, id),
    deleteReleaseGroup: (projectId, id) => stmt('deleteReleaseGroup').run(id, projectId).changes,
    releaseMembersOf: (projectId) => (hasReleaseTables() ? stmt('releaseMembersOf').all(projectId) : []),
    /** One row per item: a put moves the item out of the group it was in. */
    putReleaseMember: (row) => stmt('putReleaseMember').run({ added_by_json: null, ...row }).changes,
    deleteReleaseMember: (projectId, kind, itemId) => stmt('deleteReleaseMember').run(projectId, kind, itemId).changes,
    deleteReleaseMembersOfGroup: (projectId, groupId) => stmt('deleteReleaseMembersOfGroup').run(projectId, groupId).changes,

    /** Every row of the project, its history included; the caller runs it in its transaction. */
    deleteProjectRows: (projectId) => {
      if (hasReleaseTables()) {
        stmt('deleteProjectReleaseMembers').run(projectId);
        stmt('deleteProjectReleaseGroups').run(projectId);
      }
      // A pending backfill (migration 0094) goes with its project.
      if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_backfills'`).get()) {
        db.prepare(`DELETE FROM project_backfills WHERE project_id = ?`).run(projectId);
      }
      for (const name of ['deleteProjectVerifications', 'deleteProjectWriteResults', 'deleteProjectHistory',
        'deleteProjectGroups', 'deleteProjectLinks', 'deleteProjectSlices', 'deleteProjectMilestones']) {
        stmt(name).run(projectId);
      }
      return stmt('deleteProject').run(projectId).changes;
    },
    insertTombstone: (id, key, deletedAt) => stmt('insertTombstone').run(id, key, deletedAt),
  };
}
