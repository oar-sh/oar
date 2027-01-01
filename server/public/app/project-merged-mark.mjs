// Whether a slice's merged mark counts, in one place for the relay (the
// release close gate, services/project-release-groups.mjs) and the project
// page (the slice row, project-page-view.mjs), so the two always agree. Pure,
// loaded by the browser too.
//
// A slice counts as merged when its merged mark says so: a mark with a
// commit check that answered ok, or the owner's mark without a check. A
// mark whose check is pending is not merged yet. The mark stays when the
// slice moves on, so it counts only on an implemented or verified slice
// whose implemented commit is the one the mark was set for; else it is stale.

function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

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
 * the owner's mark without a check, or external evidence), 'pending' (the check could not tell
 * yet) or null (no mark, a check that did not answer ok, or a stale mark).
 * checkedOnly: external evidence counts only if checked or the owner's.
 */
export function releaseMergedState(slice, { checkedOnly = false } = {}) {
  const counts = (b) => !!b?.external && (!checkedOnly || b.external.checked === 'ok' || b.by?.kind === 'person');
  // A verified slice with external evidence is live in its own repo.
  if (slice?.state === 'verified' && counts(slice.verified ?? parseJson(slice.verified_json))) return 'merged';
  const merged = markOf(slice);
  if (merged?.external && !counts(merged)) return null;
  const state = markState(merged);
  if (!state || !MARKED_STATES.includes(slice?.state) || !mergedMarkCurrent(merged, slice)) return null;
  return state;
}

/** A mark that no longer counts: the slice was sent back, or implemented again with another commit. */
export function releaseMergedStale(slice) {
  return !!markState(markOf(slice)) && releaseMergedState(slice) === null;
}
