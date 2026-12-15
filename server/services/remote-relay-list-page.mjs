'use strict';

// list_sessions: where a page of the target's conversation rows is cut.

import { toText } from './remote-relay-info.mjs';

/**
 * Takes `rows` (one /api/conversations page, in order) into `sessions` until
 * it holds `limit`: each row not in `seen` that `keep(row)` keeps, as
 * `map(row)`. Returns how many rows it consumed; the last consumed row is
 * the next cursor. The relay pages on after the whole group of the cursor's
 * row, so scope all ends a page at the end of a group, never inside one,
 * even past `limit`: a cut there would skip the rest of the group.
 */
export function consumeListRows(rows, { limit, scope, seen, sessions, keep, map }) {
  let consumed = 0;
  for (const row of rows) {
    if (sessions.length >= limit) {
      const group = toText(rows[consumed - 1]?.groupId);
      if (scope !== 'all' || !group || toText(row?.groupId) !== group) break;
    }
    consumed += 1;
    // A group served again whole (its cursor row vanished) repeats rows.
    if (seen.has(toText(row?.id))) continue;
    seen.add(toText(row?.id));
    if (keep(row)) sessions.push(map(row));
  }
  return consumed;
}
