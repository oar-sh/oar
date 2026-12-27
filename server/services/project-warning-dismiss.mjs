'use strict';

// The owner's dismissal of a commit-check warning (project-warnings.mjs):
// "Dismiss" or "Mark confirmed", with a note. No table of its own: a
// dismissal is a history row of the slice, `slice.warning_dismiss` with
// after { kind, commit, mode, note }; "Undo" is `slice.warning_undismiss`
// with before = the dismissal it takes back. Who and when are the row's
// actor and time. The newest of the two rows per slice and kind counts.
//
// A dismissal covers one warning kind on one commit: the warnings leave out
// that kind while the slice's commit is still the one dismissed. A new
// commit, or another kind, raises its warning again. Only the owner writes
// one (needPerson); agents read them on the slice (`dismissedWarnings`).

export const DISMISSABLE_WARNING_KINDS = Object.freeze(['commit_check', 'commit_pending', 'commit_drift']);
export const WARNING_DISMISS_MODES = Object.freeze(['dismissed', 'confirmed']);
export const WARNING_DISMISS_ACTIONS = Object.freeze({ dismiss: 'slice.warning_dismiss', undo: 'slice.warning_undismiss' });
export const WARNING_DISMISS_NOTE_MAX = 500;

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function parseJson(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The commit a slice's commit-check warnings are about: the verified commit,
 * or the implemented one while its verification waits; '' for none. Takes a
 * read view's slice ({ state, verified, implemented }) or a stored row.
 */
export function sliceWarningCommit(slice) {
  if (!slice) return '';
  const verified = slice.verified ?? parseJson(slice.verified_json);
  const implemented = slice.implemented ?? parseJson(slice.implemented_json);
  if (slice.state === 'verified') return text(verified?.commit).toLowerCase();
  if (slice.state === 'implemented') return text(implemented?.commit).toLowerCase();
  return '';
}

/**
 * The live dismissals from a project's dismiss and undo rows in seq order
 * ({ action, at, actor_json, slice_id, before_json, after_json }):
 * Map(sliceId → Map(kind → { kind, commit, mode, note, at, by })).
 */
export function dismissalsFrom(rows) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const sliceId = text(row?.slice_id);
    if (!sliceId) continue;
    if (row.action === WARNING_DISMISS_ACTIONS.dismiss) {
      const after = parseJson(row.after_json) || {};
      const kind = text(after.kind);
      if (!DISMISSABLE_WARNING_KINDS.includes(kind)) continue;
      const kinds = out.get(sliceId) || new Map();
      kinds.set(kind, {
        kind,
        commit: text(after.commit).toLowerCase(),
        mode: WARNING_DISMISS_MODES.includes(after.mode) ? after.mode : 'dismissed',
        note: text(after.note),
        at: text(row.at) || null,
        by: parseJson(row.actor_json),
      });
      out.set(sliceId, kinds);
    } else if (row.action === WARNING_DISMISS_ACTIONS.undo) {
      const kind = text(parseJson(row.before_json)?.kind);
      out.get(sliceId)?.delete(kind);
    }
  }
  return out;
}

/** Whether `dismissals` (dismissalsFrom's) leave out a warning of `kind` on `slice` now. */
export function isWarningDismissed(dismissals, slice, kind) {
  const found = dismissals?.get?.(slice?.id)?.get(kind);
  const commit = sliceWarningCommit(slice);
  return !!found && !!commit && found.commit === commit;
}

/**
 * The service's dismiss and undo, given its frame: `db`, `write` (one write
 * as the service runs it), `findSlice`, `needPerson`, `invalid(message,
 * field)` (a refusal of the input) and `conflict(message, details)` (the
 * slice is not what the caller saw).
 */
export function createWarningDismiss({ db, write, findSlice, needPerson, invalid, conflict }) {
  let rows = null;
  const rowsOf = (projectId, sliceId) => {
    rows ??= db.prepare(`SELECT seq, at, actor_json, action, slice_id, before_json, after_json FROM project_history
      WHERE project_id = ? AND slice_id = ? AND action IN (?, ?) ORDER BY seq`);
    return rows.all(projectId, sliceId, WARNING_DISMISS_ACTIONS.dismiss, WARNING_DISMISS_ACTIONS.undo);
  };

  /**
   * `{ kind, mode?, note, commit, undo? }` on the slice `sliceRef`, as the
   * owner. `commit` (required: the one the page showed) must still be the
   * slice's, else a conflict. A dismissal records it; undo takes back the
   * live one of that kind on that commit (none: refused).
   */
  function dismissWarning(actorInput, ref, sliceRef, input = {}, opts = {}) {
    return write(actorInput, ref, opts, (ctx) => {
      needPerson(ctx.actor, 'dismissing a warning');
      const kind = text(input.kind);
      if (!DISMISSABLE_WARNING_KINDS.includes(kind)) throw invalid(`kind is one of ${DISMISSABLE_WARNING_KINDS.join(', ')}`, 'kind');
      // The commit the owner saw: another one since is the page's to read again.
      const seen = text(input.commit).toLowerCase();
      if (!seen) throw invalid('commit is required: the slice\'s commit as the page shows it', 'commit');
      const slice = findSlice(ctx.project.id, sliceRef);
      const live = dismissalsFrom(rowsOf(ctx.project.id, slice.id)).get(slice.id)?.get(kind) || null;
      const base = { sliceId: slice.id, state: slice.state, version: slice.version, kind };
      const commit = sliceWarningCommit(slice);
      const stale = () => conflict('the slice\'s commit changed since the page was drawn; read it again', { sliceId: slice.id, state: slice.state, version: slice.version, commit });
      if (input.undo === true) {
        if (!live) throw invalid(`there is no dismissal of ${kind} on this slice to undo`, 'kind');
        if (seen !== commit || live.commit !== commit) throw stale();
        const { at: _at, by: _by, ...dismissal } = live;
        ctx.log({ action: WARNING_DISMISS_ACTIONS.undo, milestoneId: slice.milestone_id, sliceId: slice.id, before: dismissal });
        return { ...base, undone: true };
      }
      const mode = input.mode === undefined ? 'dismissed' : text(input.mode);
      if (!WARNING_DISMISS_MODES.includes(mode)) throw invalid(`mode is ${WARNING_DISMISS_MODES.join(' or ')}`, 'mode');
      const note = text(input.note);
      if (!note) throw invalid('note is required: why the warning is dismissed', 'note');
      if (note.length > WARNING_DISMISS_NOTE_MAX) throw invalid(`note is at most ${WARNING_DISMISS_NOTE_MAX} characters`, 'note');
      if (!commit) throw invalid('the slice has no commit whose warning could be dismissed', 'kind');
      if (seen !== commit) throw stale();
      const dismissal = { kind, commit, mode, note };
      ctx.log({ action: WARNING_DISMISS_ACTIONS.dismiss, milestoneId: slice.milestone_id, sliceId: slice.id, before: live ? { kind, commit: live.commit, mode: live.mode, note: live.note } : null, after: dismissal });
      return { ...base, dismissal };
    });
  }

  return { dismissWarning };
}
