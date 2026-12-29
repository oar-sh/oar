// The slice state machine's rules, and who holds a slice's claim. Shared by
// the project service (which applies them) and the peer side (which plans a
// paired relay's write with them).

/**
 * The slice states, row by row. `who`:
 * - any: any agent with a session, or the person;
 * - claimer: the lineage that claimed the slice, or the person;
 * - same_implementer: only the lineage recorded in `implemented_json`;
 * - slices: an agent with the `slices` right, or the person;
 * - person: the person on this relay only;
 * - verify: the verification rules (different lineage than every
 *   implementer; the person may verify directly).
 * `note`: the write needs a note. `claims`: the caller claims the slice.
 * `evidence`: 'repo' needs a commit or branch when the project has a repo;
 * 'update' is a new commit or branch. `reopen`: an owner reopen of verified.
 * A pair not listed is refused (PROJECT_TRANSITION); verified → dropped is
 * refused with PROJECT_REOPEN_FIRST; X → X is unchanged (no history row),
 * except implemented → implemented with new evidence.
 */
export const SLICE_TRANSITIONS = Object.freeze([
  { from: ['planned'], to: 'ready', who: 'any' },
  { from: ['ready'], to: 'planned', who: 'any' },
  { from: ['planned', 'ready'], to: 'in_progress', who: 'any', claims: true },
  { from: ['in_progress'], to: 'ready', who: 'claimer', note: true },
  { from: ['in_progress'], to: 'implemented', who: 'any', evidence: 'repo' },
  { from: ['implemented'], to: 'implemented', who: 'same_implementer', evidence: 'update' },
  { from: ['implemented'], to: 'in_progress', who: 'any', note: true, claims: true },
  { from: ['implemented'], to: 'verified', who: 'verify' },
  { from: ['planned', 'ready', 'in_progress', 'implemented'], to: 'dropped', who: 'slices', note: true },
  { from: ['dropped'], to: 'planned', who: 'slices' },
  { from: ['verified'], to: 'in_progress', who: 'person', note: true, claims: true, reopen: true },
  { from: ['verified'], to: 'implemented', who: 'person', note: true, reopen: true },
].map((row) => Object.freeze({ ...row, from: Object.freeze(row.from) })));

export function sliceTransitionRule(from, to) {
  return SLICE_TRANSITIONS.find((row) => row.to === to && row.from.includes(from)) || null;
}

// A move the person alone makes (who: person: reopening a verified slice),
// and the words an agent's is refused with (PROJECT_OWNER_ONLY). The service
// refuses it so, and so does a paired relay before such a move would wait.
export const OWNER_ONLY_MOVE_TEXT = 'only the owner reopens a verified slice';

export function ownerOnlyMove(from, to) {
  return from !== to && sliceTransitionRule(from, to)?.who === 'person';
}

// The creator this relay's pipeline engine names in the origin of a session
// it makes (pipeline-executors.mjs): no conversation, so the line of such a
// session ends there, as a person's own session's does (project-verifier.mjs).
export const PIPELINE_ENGINE_CREATOR = 'pipelines';
// No conversation may take that id: a session the engine made would name it
// as its creator (session-repository.mjs, the conversation routes).
export const reservedConversationId = (id) => String(id ?? '').trim() === PIPELINE_ENGINE_CREATOR;

// One session line: the same relay and the same conversation.
export function sameLineage(a, b) {
  return !!(a && b && a.relayId && a.conversationId
    && a.relayId === b.relayId && a.conversationId === b.conversationId);
}

// The session that holds an in_progress slice: its claim record
// ({ relayId, conversationId, kind, at }), or null when nobody does.
export function claimHolder(slice) {
  if (slice?.state !== 'in_progress' || !slice.claimed_json) return null;
  try {
    const holder = JSON.parse(slice.claimed_json);
    return holder && typeof holder === 'object' && holder.conversationId ? holder : null;
  } catch {
    return null;
  }
}

// An agent's claim of a slice another session holds: the holder, so the
// claim is refused (PROJECT_CLAIMED); null when the claim may go on (no
// holder, or the caller's own line re-claiming).
export function claimTakenBy(actor, slice) {
  const holder = claimHolder(slice);
  if (!holder || sameLineage(actor, holder)) return null;
  return { relayId: holder.relayId || null, conversationId: holder.conversationId, since: holder.at || null };
}

// PROJECT_CONFLICT's text: what changed, who changed it, and how to retry
// (a slice's refusal carries the slice as it is now in details.slice). The
// person reads it on the projects page, in plain words; the page reloads on
// it by itself, so the text does not ask for a reload.
export function versionConflictText(kind, wanted, now, who, at, person = false) {
  if (person) return `the ${kind} was changed by ${who}${at ? ` at ${at}` : ''} after this page showed it, so your change was not saved: the page now shows it as it is; make your change again if it still holds`;
  const retry = kind === 'slice'
    ? `the slice as it is now is in details.slice: if your change still holds, retry with version ${now}`
    : 're-read and retry if still valid';
  return `the ${kind} changed since version ${wanted} (now ${now}): changed by ${who}${at ? ` at ${at}` : ''}; ${retry}`;
}
