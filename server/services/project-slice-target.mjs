'use strict';

// A slice's own target branch (migration 0079): the branch its commit checks
// run against instead of the project's. Every check of a slice's commit
// (verified, merged, a re-check of a pending verified check, the drift
// watch) and the branch its merged mark names resolve it here, so all of
// them agree. Unset (null or empty) is the project's target, as before.
//
// `slice` is a row (`target_branch`) or a slice as read_project shows it
// (`targetBranch`); `repoValue` the project's repo line { url, branch }.

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** The slice's own target branch, or '' when it has none. */
export function sliceTargetBranch(slice) {
  if (!slice || typeof slice !== 'object') return '';
  return text(slice.target_branch ?? slice.targetBranch);
}

/**
 * The repo line a slice's commit is checked against: the project's, with the
 * slice's own branch when it names one. Null without a project repo.
 */
export function sliceCheckRepo(repoValue, slice) {
  if (!repoValue || typeof repoValue !== 'object') return null;
  const branch = sliceTargetBranch(slice);
  return branch ? { ...repoValue, branch } : repoValue;
}

/**
 * The branch a check's ref names: `refs/remotes/<remote>/<branch>` as the
 * checker writes it, or `<remote>/<branch>`; the whole rest after its
 * remote (the check's own, else the first part), so release/main is never
 * main. '' when the ref names no remote branch.
 */
export function checkRefBranch(check) {
  const ref = text(check?.ref);
  const rest = ref.startsWith('refs/remotes/') ? ref.slice('refs/remotes/'.length) : ref;
  const remote = text(check?.remote);
  if (remote) return rest.startsWith(`${remote}/`) ? rest.slice(remote.length + 1) : '';
  const cut = rest.indexOf('/');
  return cut > 0 ? rest.slice(cut + 1) : '';
}

/**
 * Whether a commit check speaks of the slice's target branch: ok and
 * not_on_target only count when their ref names exactly that branch. A check
 * from a relay that resolved another branch (an older caller, a re-check
 * job queued before the target changed) does not. A check without a ref
 * passes only on the project's own branch, as before.
 */
export function checkOnSliceBranch(check, repoValue, slice) {
  if (!['ok', 'not_on_target'].includes(check?.result)) return true;
  const branch = text(sliceCheckRepo(repoValue, slice)?.branch);
  const ref = text(check.ref);
  if (!ref) return !sliceTargetBranch(slice);
  return !branch || checkRefBranch(check) === branch;
}
