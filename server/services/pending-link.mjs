// The one test for "this session's link is inherited and the project's relay
// has not answered for it yet". It stands alone, with no service behind it,
// so every reading that can leave this relay can take it: the lists of a
// project's sessions and cards (project-filings.mjs), the usage rows and the
// sessions counted for them (project-contributors.mjs), the count of links
// (project-usage-links.mjs) and the answer about a moved project
// (project-usage-move.mjs). session-project-ref.mjs, which sets and settles
// the link, hands both forms on.

import { PROJECT_REF_COLUMN } from '../migrations/0045-session-project-ref.mjs';

/**
 * The one test for "this session's link is inherited and its home has not
 * answered for it", as SQL over a stored ref (`column`, the conversations
 * column, qualified where the query needs it): 1 or 0, never NULL, also on
 * a ref that is no JSON.
 */
export function pendingLinkSql(column = PROJECT_REF_COLUMN) {
  return `(CASE WHEN json_valid(${column}) THEN json_extract(${column}, '$.inherited') END IS 1)`;
}

/** The same test on a ref as readProjectRef gives it. */
export function isPendingLink(ref) {
  return ref?.unverified === true && ref?.inherited === true;
}

/**
 * The origin of the one question a pending link's settle asks the project's
 * relay (project-remote.mjs settleSessionRef): this relay's identity, the
 * hop count and the session's bare id. Nothing else of the session goes
 * along: no title, provider or model, and no line of the sessions that
 * created it.
 */
export function settleOrigin(built, session) {
  const origin = {};
  for (const key of ['relayId', 'relayName', 'relayUrl']) {
    if (typeof built?.[key] === 'string' && built[key]) origin[key] = built[key];
  }
  if (Number.isInteger(built?.hops)) origin.hops = built.hops;
  origin.conversationId = String(session || '');
  return origin;
}
