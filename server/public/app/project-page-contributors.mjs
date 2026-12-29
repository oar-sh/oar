// Who worked on a slice, on the project page (project-page-view.mjs draws
// it): the contributors list of a slice (project-contributors.mjs) as a model
// and as nodes, its CSS, and whether a slice is being verified now, which
// compares sessions by the root of their compaction chain.

function toText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function shortId(id) {
  const text = toText(id);
  return text.length > 8 ? text.slice(0, 8) : text;
}

// Being verified: implemented, not waiting on the owner's Verify, and a
// working session carries it that neither implemented nor claimed it (a
// checker). Both sides are compared by the root of their compaction chain
// (`roots`: session id → root, from the activity), so the session an
// implementer was compacted into is still the implementer. Conversation ids
// are unique across relays. A session's ref names one slice, so a checker of
// two slices spins only the one its ref names.
export function isVerifying(slice, workingSessions, roots = new Map()) {
  if (slice?.state !== 'implemented' || slice?.awaitingOwner === true) return false;
  const id = toText(slice?.id);
  const key = toText(slice?.key);
  const rootOf = (sessionId) => roots.get(sessionId) || sessionId;
  const makers = new Set([...list(slice?.implementers).map((who) => toText(obj(who).conversationId)), toText(obj(slice?.claimed).conversationId)].filter(Boolean).map(rootOf));
  return workingSessions.some((session) => ((id && session.sliceId === id) || (key && session.sliceKey === key)) && !makers.has(rootOf(session.id)));
}

// The contributors a slice shows: none when they are only the session that
// holds its claim (its owner line names it already), else all of them, the
// owner too. Sessions compare by relay and the root of their compaction chain
// (`roots`, as for isVerifying); one without a session id is never the owner.
export function shownContributors(slice, roots = new Map()) {
  const contributors = list(slice?.contributors);
  const claimed = obj(slice?.claimed);
  const ownerId = toText(claimed.conversationId);
  if (!contributors.length || !ownerId) return contributors;
  const rootOf = (sessionId) => roots.get(sessionId) || sessionId;
  const ownerRelay = toText(claimed.relayId);
  const isOwner = (who) => {
    const entry = obj(who);
    const id = toText(entry.conversationId);
    const relay = toText(entry.relayId);
    return !!id && rootOf(id) === rootOf(ownerId) && (!ownerRelay || !relay || relay === ownerRelay);
  };
  return contributors.every(isOwner) ? [] : contributors;
}

// Who worked on a slice (project-contributors.mjs): the session by its title
// here, by its relay and the start of its id elsewhere, and its role.
export function contributorModel(who) {
  const entry = obj(who);
  const id = toText(entry.conversationId);
  const role = toText(entry.role) || 'helper';
  if (entry.local === true && id) return { role, text: toText(entry.title) || 'Untitled session', sessionId: id };
  // `here`: a session of this relay that is no longer in its list.
  const where = toText(entry.relayName) || (entry.here === true ? 'this relay' : 'another relay');
  return { role, text: id ? `${where} · ${shortId(id)}` : where, sessionId: '' };
}

// A slice's contributors: one line each, the role first. `el` and
// `actionButton` are the page's node builders.
export function contributorsNode(doc, contributors, { el, actionButton }) {
  const box = el(doc, 'div', 'project-slice-contributors');
  box.append(el(doc, 'div', 'project-slice-contributors-title', 'Contributors'));
  const rows = el(doc, 'ul', 'project-slice-contributor-list');
  for (const who of contributors) {
    const row = el(doc, 'li', 'project-slice-contributor');
    row.append(el(doc, 'span', 'project-slice-contributor-role', who.role));
    if (who.sessionId) row.append(actionButton(doc, 'project-page-session', who.text, { pageAction: 'open', sessionId: who.sessionId }));
    else row.append(el(doc, 'span', 'project-slice-contributor-who', who.text));
    rows.append(row);
  }
  box.append(rows);
  return box;
}

export const CONTRIBUTORS_CSS = `
  .project-slice-contributors { display: grid; gap: calc(2px * var(--ui-scale)); min-width: 0; color: var(--muted); font-size: var(--fs-meta-sm); }
  .project-slice-contributors-title { font-weight: 600; }
  .project-slice-contributor-list { list-style: none; margin: 0; padding: 0; display: grid; gap: calc(2px * var(--ui-scale)); min-width: 0; }
  .project-slice-contributor { display: flex; flex-wrap: wrap; gap: calc(6px * var(--ui-scale)); align-items: baseline; min-width: 0; }
  .project-slice-contributor-role { padding: 0 calc(6px * var(--ui-scale)); border: 1px solid var(--border); border-radius: 999px; font-size: var(--fs-meta-xs); white-space: nowrap; }
  .project-slice-contributor-who { min-width: 0; overflow-wrap: anywhere; }
`.trim();
