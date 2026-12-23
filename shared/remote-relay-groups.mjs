// Session groups as relay_tool names them: the lookup of a create_session or
// update_session `group` and the list a refusal names. The relay that makes
// the session and the relay that asks both decide with these; the contract
// re-exports them.

function toText(value) {
  return String(value ?? '').trim();
}

// How many groups relay_info lists, and how many an unknown-group refusal names.
export const REMOTE_RELAY_GROUP_LIMITS = Object.freeze({ listMax: 50, refusalMax: 20 });

function groupNameKey(value) {
  return toText(value).replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The group a create_session `group` names among `groups` (`[{ id, name }]`,
 * `name` being what the owner's sidebar shows): the id itself, else the one
 * group with that name (case-insensitive). The relay that creates the session
 * and the relay that asks both decide with this. Returns
 * `{ status: 'found', group }`, `{ status: 'unknown' }` or
 * `{ status: 'ambiguous', matches }`.
 */
export function resolveSessionGroupReference(groups, reference) {
  const list = (Array.isArray(groups) ? groups : []).filter((group) => toText(group?.id));
  const wanted = toText(reference);
  if (!wanted) return { status: 'unknown' };
  const byId = list.find((group) => toText(group.id) === wanted);
  if (byId) return { status: 'found', group: byId };
  const key = groupNameKey(wanted);
  const matches = list.filter((group) => groupNameKey(group.name) === key);
  if (matches.length === 1) return { status: 'found', group: matches[0] };
  return matches.length ? { status: 'ambiguous', matches } : { status: 'unknown' };
}

/**
 * `Alpha (grp_…), Beta (grp_…) and 3 more`, at most `max` named. `total` is
 * how many there are when `groups` is already a capped list.
 */
export function formatSessionGroupList(groups, max = REMOTE_RELAY_GROUP_LIMITS.refusalMax, total = null) {
  const list = Array.isArray(groups) ? groups : [];
  const named = list.slice(0, max).map((group) => `${toText(group?.name).replace(/[\r\n]+/g, ' ') || 'Group'} (${toText(group?.id)})`);
  const count = Number.isInteger(total) && total > list.length ? total : list.length;
  const more = count - named.length;
  return `${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}
