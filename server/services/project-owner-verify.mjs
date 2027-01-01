'use strict';

// The owner's "Mark verified…" of a slice (project-owner-ops.mjs
// slice.verify): the person's alone, from implemented, and from in_progress
// or ready (no implementer handed it in; the page asks first). The agents'
// rules (another session than the implementer's line, a check note) are not
// the owner's: the note is optional.
//
// On a project with a repo the commit (the implemented one unless the owner
// names another) takes this relay's commit check, run by the op before the
// write (opts.commitCheck, never the body). ok and pending are stored as an
// agent's verify stores them; missing and not_on_target refuse with
// PROJECT_COMMIT_CHECK_FAILED, unless the body says `force: true` (the
// page's "Verify anyway"): then the failed check is stored with
// `overridden: true`, and history says so.
//
// A verification an agent asked of the owner on that slice (an "owner
// verifies" card) is answered verified by the same write. A slice verified
// before its dependencies answers with the note an agent's verify gets.

export const OWNER_VERIFY_FROM = Object.freeze(['implemented', 'in_progress', 'ready']);
const FAILED = new Set(['missing', 'not_on_target']);
/** A JSON.parse reviver: a session's stored line (the verifier's input) is never read back out. */
export const lineless = (key, value) => (key === 'lineage' ? undefined : value);

/**
 * The service's helpers (project-service.mjs): `write`, `findSlice`,
 * `checkVersion`, `applySliceState`, `autoMerged` and the parse helpers.
 */
export function createOwnerVerify({
  repo, self, fail, errors, limits, normalizeActor, needPerson, write, findSlice, checkVersion, limited, normalizeCommit, parseJson, json, clipValue,
  readCommitCheck, checkOnSliceBranch, sliceCheckRepo, applySliceState, autoMerged, openDependencies, verifiedBeforeDependencyNote,
}) {
  /**
   * Input: { note?, commit?, force? }; opts: { version, commitCheck, writeId? }.
   * Answers applySliceState's answer with { projectId, projectKey, sliceKey,
   * commitCheck, overridden?, verificationId? }.
   */
  function verifyByOwner(actorInput, ref, sliceRef, input = {}, opts = {}) {
    needPerson(normalizeActor(actorInput), 'marking a slice verified by hand');
    return write(actorInput, ref, opts, (ctx) => {
      const { project } = ctx;
      const slice = findSlice(project.id, sliceRef);
      checkVersion(opts.version, slice, 'slice', ctx);
      const where = { sliceId: slice.id, state: slice.state, version: slice.version };
      if (!OWNER_VERIFY_FROM.includes(slice.state)) {
        fail(errors.transition, `only an implemented, in-progress or ready slice is marked verified, not a ${slice.state} one`, where);
      }
      if (input.force !== undefined && typeof input.force !== 'boolean') fail(errors.invalid, 'force is true or false', { field: 'force' });
      const note = limited(input.note, limits.checkNote, 'note');
      const implemented = parseJson(slice.implemented_json);
      const commit = normalizeCommit(input.commit) || normalizeCommit(implemented?.commit);
      const repoValue = parseJson(project.repo_json);
      let check = null;
      if (repoValue) {
        if (!commit) fail(errors.evidenceRequired, 'the project has a repo: name the commit that is verified', { fields: ['commit'], ...where });
        check = readCommitCheck(opts.commitCheck, { relayId: self, commit });
        if (!check) fail(errors.evidenceRequired, 'the commit check of this relay is missing', { fields: ['commitCheck'], ...where });
        if (!checkOnSliceBranch(check, repoValue, slice)) {
          const branch = sliceCheckRepo(repoValue, slice).branch || '';
          fail(errors.evidenceRequired, `the commit check ran against another branch than the slice's target ${branch}: try again`, { fields: ['commitCheck'], ...where });
        }
      }
      const overridden = !!check && FAILED.has(check.result);
      if (overridden && input.force !== true) {
        fail(errors.commitCheckFailed, `the commit check failed: ${check.evidence}`, { ...where, check });
      }
      const milestone = repo.milestoneById(project.id, slice.milestone_id);
      // The owner's own verify answers a card waiting on the owner for this slice.
      const waiting = repo.pendingVerificationsOfProject(project.id).find((row) => row.slice_id === slice.id) || null;
      if (waiting) repo.decideVerification(project.id, waiting.id, 'verified', ctx.at, json(ctx.record));
      const next = {
        state: 'verified',
        verified_json: json({
          by: ctx.record,
          byOwner: true,
          ...(waiting ? { proposedBy: parseJson(waiting.requested_by_json, null, lineless), verificationId: waiting.id } : {}),
          commit: commit || null,
          note,
          ...(check ? { check } : {}),
          ...(overridden ? { overridden: true } : {}),
          at: ctx.at,
        }),
        commit_check: check ? check.result : 'none',
        commit_checked_at: check ? check.checkedAt : null,
      };
      const merged = autoMerged(slice, check, repoValue, ctx.at);
      if (merged !== undefined) next.merged_json = merged;
      const extra = {
        byOwner: true,
        ...(note ? { note: clipValue(note) } : {}),
        ...(overridden ? { checkOverridden: check.result } : {}),
        ...(waiting ? { verificationId: waiting.id, decision: 'verify' } : {}),
      };
      const answer = {
        ...applySliceState(ctx, slice, milestone, next, extra),
        projectId: project.id,
        projectKey: project.key,
        sliceKey: slice.key,
        commitCheck: check ? check.result : 'none',
        ...(overridden ? { overridden: true } : {}),
        ...(waiting ? { verificationId: waiting.id } : {}),
      };
      const byId = new Map(repo.slicesOfProject(project.id).map((row) => [row.id, row]));
      const open = openDependencies(parseJson(slice.depends_on_json, []), (id) => byId.get(id) || null);
      return open.length ? { ...answer, note: verifiedBeforeDependencyNote(open) } : answer;
    });
  }

  return { verifyByOwner };
}
