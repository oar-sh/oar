'use strict';

// A backfill: shipped history an agent books in one call (update_project
// backfill), up to BACKFILL_MAX slices, each implemented or merged with its
// full commit id, branch and a note. It waits in project_backfills
// (migration 0094) until the owner answers its one Inbox card; until then
// its slices are not in project_slices, so they count nowhere (progress,
// next_slice, release groups). Discard deletes it. Confirm adds the slices
// and books them implemented by the proposing session (its implementer, so
// it never verifies them), with the merged mark where the commit check
// allows it. A backfill never sets verified.
//
// One pending backfill per project, its proposer's: a later call by the same
// session adds to it (one card), another session's is refused until the
// owner answered. Commit checks: a proposer on this relay gets them after the
// owner's Confirm, batched, in its checkout (checkJobs, then decide with
// opts.checks); a proposer on a paired relay brings them with its call, run
// by its own relay as for its other bookings (opts.backfillChecks).

export const BACKFILL_MAX = 50;
export const BACKFILL_STATES = Object.freeze(['implemented', 'merged']);
export const BACKFILL_DECISIONS = Object.freeze(['confirm', 'discard']);
const BACKFILL_ID_PREFIX = 'bfl_';
const TABLE = 'project_backfills';

function text(value) {
  return typeof value === 'string' ? value.trim() : (value == null ? '' : String(value).trim());
}

const sameSession = (a, b) => text(a?.relayId) === text(b?.relayId) && text(a?.conversationId) === text(b?.conversationId);

export function createProjectBackfill({
  db, self, fail, errors, limits, rights, write, needRight, needPerson, isPersonActor, findMilestone, normalizeItemKey,
  limited, normalizeCommit, normalizeBranch, normalizeTargetBranch, addSlice, addedAs, applySliceState, readCommitCheck,
  mergedCheck, checkOnSliceBranch, sliceCheckRepo, mergedMarkEvidence, repo, newId, parseJson, json, clipValue,
}) {
  let table = false;
  const hasTable = () => {
    table ||= !!db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(TABLE);
    return table;
  };
  const pendingOf = (projectId) => (hasTable() ? db.prepare(`SELECT * FROM ${TABLE} WHERE project_id = ?`).get(projectId) || null : null);
  const itemsOf = (row) => (row ? parseJson(row.slices_json, []) || [] : []);
  const decidedBefore = (projectId, id) => !!db.prepare(`SELECT 1 FROM project_history WHERE project_id = ?
    AND action IN ('backfill.confirm', 'backfill.discard') AND json_extract(after_json, '$.backfillId') = ? LIMIT 1`).get(projectId, id);

  // One filed slice, checked as addSlice and an implemented booking would.
  function readItem(project, item, index, taken, repoValue) {
    const at = `backfill.slices[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail(errors.invalid, `${at} must be an object`, { field: 'backfill' });
    const state = text(item.state) || 'implemented';
    if (state === 'verified') fail(errors.invalid, 'a backfill never sets verified: the owner or another session verifies a slice once it is booked', { field: `${at}.state` });
    if (!BACKFILL_STATES.includes(state)) fail(errors.invalid, `${at}.state is implemented or merged`, { field: `${at}.state` });
    const milestone = findMilestone(project.id, item.milestone);
    if (milestone.state === 'closed') fail(errors.milestoneClosed, 'the milestone is closed', { milestoneId: milestone.id });
    const key = normalizeItemKey(item.key, 'slice key');
    if (repo.sliceByKey(project.id, key) || taken.has(key.toLowerCase())) fail(errors.keyTaken, `a slice with the key "${key}" exists`, { key });
    taken.add(key.toLowerCase());
    const commit = normalizeCommit(item.commit);
    if (!commit) fail(errors.evidenceRequired, `${at} needs the full commit id`, { fields: ['commit'] });
    if (state === 'merged' && !repoValue) fail(errors.evidenceRequired, 'the project has no repo: a merged slice names a commit on its target branch', { fields: ['repo'] });
    const targetBranch = normalizeTargetBranch(item.targetBranch ?? null);
    return {
      milestoneId: milestone.id,
      milestoneKey: milestone.key,
      key,
      title: limited(item.title, limits.title, `${at}.title`, { required: true }),
      state,
      commit,
      branch: normalizeBranch(item.branch) || null,
      note: limited(item.note, limits.note, `${at}.note`),
      ...(targetBranch ? { targetBranch } : {}),
    };
  }

  /**
   * An agent's backfill (`input.slices`), filed for the owner. Answers
   * { backfillId, status: 'pending', added, count, version }.
   */
  function proposeBackfill(actorInput, ref, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      if (isPersonActor(actor)) fail(errors.invalid, 'a backfill is an agent\'s: the owner adds and books slices on the project page', { field: 'actor' });
      needRight(actor, rights.slices, 'backfilling slices');
      if (!hasTable()) fail(errors.invalid, 'this relay cannot keep a backfill yet (its database misses migration 0094)', { field: 'backfill' });
      const given = Array.isArray(input.slices) ? input.slices : [];
      if (!given.length) fail(errors.invalid, 'backfill.slices lists the slices to book', { field: 'backfill' });
      const pending = pendingOf(project.id);
      const by = pending ? parseJson(pending.by_json, {}) : ctx.record;
      if (pending && !sameSession(by, actor)) {
        fail(errors.proposalsFull, 'another session\'s backfill waits for the owner in this project; book yours once the owner answered it', { backfillId: pending.id });
      }
      const before = itemsOf(pending);
      if (before.length + given.length > BACKFILL_MAX) {
        fail(errors.invalid, `a backfill holds at most ${BACKFILL_MAX} slices (${before.length} wait already); book the rest once the owner answered it`, { field: 'backfill', max: BACKFILL_MAX, pending: before.length });
      }
      const repoValue = parseJson(project.repo_json);
      const taken = new Set(before.map((item) => item.key.toLowerCase()));
      const carried = Array.isArray(opts.backfillChecks) ? opts.backfillChecks : [];
      const items = given.map((item, index) => {
        const read = readItem(project, item, index, taken, repoValue);
        // A paired proposer's own relay checked it at the call; this relay's run at the Confirm.
        const check = read.state === 'merged' && actor.relayId !== self ? readCommitCheck(carried[index], { relayId: actor.relayId, commit: read.commit }) : null;
        return check ? { ...read, check } : read;
      });
      const all = [...before, ...items];
      const version = pending ? pending.version + 1 : 1;
      const id = pending ? pending.id : newId(BACKFILL_ID_PREFIX, (candidate) => decidedBefore(project.id, candidate));
      if (pending) {
        db.prepare(`UPDATE ${TABLE} SET slices_json = ?, version = ?, updated_at = ? WHERE id = ?`).run(json(all), version, ctx.at, id);
      } else {
        db.prepare(`INSERT INTO ${TABLE} (id, project_id, by_json, slices_json, version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)`)
          .run(id, project.id, json(ctx.record), json(all), ctx.at, ctx.at);
      }
      ctx.log({ action: 'backfill.propose', after: { backfillId: id, added: items.length, count: all.length } });
      return { backfillId: id, status: 'pending', added: items.length, count: all.length, version };
    });
  }

  /** The pending backfill of a project as the card shows it, or null. */
  function backfillView(row, project = null) {
    if (!row) return null;
    const by = parseJson(row.by_json, {}) || {};
    return {
      backfillId: row.id,
      projectId: row.project_id,
      ...(project ? { projectKey: project.key, projectName: project.name } : {}),
      version: row.version,
      proposedBy: { relayId: text(by.relayId) || null, relayName: text(by.relayName) || null, conversationId: text(by.conversationId) || null },
      proposedAt: row.created_at,
      updatedAt: row.updated_at,
      slices: itemsOf(row).map((item) => ({
        milestone: item.milestoneKey, key: item.key, title: item.title, state: item.state, commit: item.commit,
        branch: item.branch, note: item.note, ...(item.targetBranch ? { targetBranch: item.targetBranch } : {}),
      })),
    };
  }

  /** The pending backfills for this relay's Inbox: projects neither archived nor drafts, newest first. */
  function inboxBackfills({ limit = 100 } = {}) {
    if (!hasTable()) return [];
    return db.prepare(`SELECT b.*, p.key AS project_key, p.name AS project_name FROM ${TABLE} b JOIN projects p ON p.id = b.project_id
      WHERE p.archived_at IS NULL AND p.state != 'draft' ORDER BY b.updated_at DESC LIMIT ?`).all(limit)
      .map((row) => backfillView(row, { key: row.project_key, name: row.project_name }));
  }

  /**
   * The commit checks a Confirm runs first: the merged slices of a proposer
   * on this relay, on a project with a repo; [] otherwise (a paired
   * proposer's came with its call). { conversationId, jobs: [{ index, repo, targetBranch, commit }] }.
   */
  function checkJobs(projectId, backfillId) {
    const row = pendingOf(text(projectId));
    if (!row || row.id !== text(backfillId)) return { conversationId: null, jobs: [] };
    const by = parseJson(row.by_json, {}) || {};
    const project = repo.projectById(row.project_id);
    const repoValue = parseJson(project?.repo_json);
    if (text(by.relayId) !== self || !repoValue) return { conversationId: null, jobs: [] };
    const jobs = itemsOf(row).flatMap((item, index) => (item.state === 'merged'
      ? [{ index, repo: repoValue, targetBranch: item.targetBranch || null, commit: item.commit }] : []));
    return { conversationId: text(by.conversationId) || null, jobs };
  }

  // The merged mark a backfilled slice gets: a check that is ok, or pending
  // (stored as pending, as markMerged does), on its target branch.
  function mergedMarkOf(slice, check, repoValue, by, at) {
    if (!check || !['ok', 'pending'].includes(check.result) || !checkOnSliceBranch(check, repoValue, slice)) return null;
    return { commit: check.commit, implemented: mergedMarkEvidence(slice), branch: text(sliceCheckRepo(repoValue, slice)?.branch) || null, at, by, check: mergedCheck(check) };
  }

  /**
   * The owner's answer to a pending backfill: `decision` confirm or discard,
   * `input.version` the one the card was drawn with, required (a positive
   * integer; none or another type is invalid, a backfill grown since is a
   * conflict), so an answer never takes slices its card did not show.
   * `opts.checks`: this relay's checks of checkJobs, by index. One write
   * either way. A backfill answered before answers `{ alreadyDecided }`.
   * Confirm's slices: `{ key, sliceId, state, filed, merged, check? }`,
   * `filed` the state the agent filed (implemented or merged).
   */
  function decideBackfill(actorInput, ref, backfillId, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      const { actor, project } = ctx;
      needPerson(actor, 'answering a backfill');
      const id = text(backfillId);
      const decision = text(input.decision);
      if (!BACKFILL_DECISIONS.includes(decision)) fail(errors.invalid, `decision is one of ${BACKFILL_DECISIONS.join(', ')}`, { field: 'decision' });
      const version = input.version;
      if (!Number.isSafeInteger(version) || version < 1) fail(errors.invalid, 'version is required: the backfill\'s version as the card showed it', { field: 'version' });
      const row = pendingOf(project.id);
      const base = { projectId: project.id, backfillId: id, decision };
      if (row?.id !== id) {
        if (id && decidedBefore(project.id, id)) return { ...base, alreadyDecided: true };
        fail(errors.invalid, 'no such backfill waits in this project', { backfillId: id });
      }
      if (version !== row.version) {
        fail(errors.conflict, 'the backfill grew since this card was drawn; look at it again', { backfillId: id, version: row.version });
      }
      const items = itemsOf(row);
      db.prepare(`DELETE FROM ${TABLE} WHERE id = ?`).run(id);
      if (decision === 'discard') {
        ctx.log({ action: 'backfill.discard', after: { backfillId: id, count: items.length } });
        return { ...base, count: items.length };
      }
      const by = parseJson(row.by_json, {}) || {};
      const proposer = { relayId: by.relayId, conversationId: by.conversationId || null, kind: 'agent', ...(by.run ? { run: by.run } : {}) };
      const repoValue = parseJson(project.repo_json);
      const local = Array.isArray(opts.checks) ? opts.checks : [];
      const counts = { ok: 0, pending: 0, missing: 0, not_on_target: 0 };
      // Each slice.add row names the proposer as the one who added it, the owner as who confirmed it.
      const addedBy = { [addedAs]: { by, after: { backfill: id, confirmedBy: 'owner' } } };
      const slices = items.map((item, index) => {
        const added = addSlice(actorInput, project.id, { milestone: item.milestoneId, key: item.key, title: item.title, notes: item.note, ...(item.targetBranch ? { targetBranch: item.targetBranch } : {}) }, addedBy);
        const slice = repo.sliceById(project.id, added.sliceId);
        const milestone = repo.milestoneById(project.id, slice.milestone_id);
        const implemented = { ...proposer, commit: item.commit, branch: item.branch, at: ctx.at, backfill: id };
        const booked = { ...slice, implemented_json: json(implemented) };
        const check = item.state !== 'merged' ? null
          : text(by.relayId) === self ? readCommitCheck(local[index], { relayId: self, commit: item.commit }) || null
            : item.check || null;
        if (check && counts[check.result] !== undefined) counts[check.result] += 1;
        const mark = item.state === 'merged' ? mergedMarkOf(booked, check, repoValue, { ...proposer }, ctx.at) : null;
        applySliceState(ctx, slice, milestone, {
          state: 'implemented',
          implemented_json: json(implemented),
          implementers_json: json(proposer.relayId && proposer.conversationId ? [{ relayId: proposer.relayId, conversationId: proposer.conversationId }] : []),
          ...(mark ? { merged_json: json(mark) } : {}),
        }, { ...(item.note ? { note: clipValue(item.note) } : {}), backfill: id, ...(mark ? { merged: true } : {}), ...(check ? { check: check.result } : {}) });
        return { key: item.key, sliceId: slice.id, state: 'implemented', filed: item.state, merged: !!mark, ...(check ? { check: check.result } : {}) };
      });
      const checked = Object.fromEntries(Object.entries(counts).filter(([, n]) => n));
      ctx.log({ action: 'backfill.confirm', after: { backfillId: id, count: slices.length, merged: slices.filter((item) => item.merged).length, ...(Object.keys(checked).length ? { checks: checked } : {}) } });
      return { ...base, count: slices.length, slices };
    });
  }

  /** The pending backfill of a project (read_project), or null. */
  const pendingBackfill = (projectId) => backfillView(pendingOf(projectId));
  return { proposeBackfill, decideBackfill, inboxBackfills, checkJobs, pendingBackfill };
}
