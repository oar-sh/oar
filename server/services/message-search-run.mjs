'use strict';

// One message search: its statements and how a page of hits becomes the
// answer's results. The relay's own connection (message-repository.mjs) and
// the search worker's read-only one (message-search-worker.mjs) prepare the
// same statements from here, so both answer alike.
//
// Message search stays in FTS5 until the page is known. A common word hits
// nearly every message, so nothing per hit may read a message row, join a
// conversation or build a snippet: counting reads the index alone, ranking
// keeps only rowid and bm25 for the page, and the page's rows and snippets
// are read afterwards. Every rowid list is kept out of FTS5 with a unary +:
// given to it, FTS5 would run the whole MATCH once per rowid of the list.
export const MESSAGE_SEARCH_SQL = Object.freeze({
  // The whole relay: hits in deleted conversations are dropped by rowid (a
  // deleted chat's messages, found through an index).
  searchMessagesCount: `
          SELECT COUNT(*) AS cnt
          FROM messages_fts fts
          WHERE fts.text MATCH ?
            AND +fts.rowid NOT IN (
              SELECT dm.rowid FROM conversations dc
              INNER JOIN messages dm ON dm.conversation_id = dc.id
              WHERE dc.status = 'deleted'
            )
        `,
  // One page, best first; equal scores newest first. The ranked subquery is
  // never flattened into the join (it has a LIMIT), so only the page's
  // message rows are read.
  searchMessagesPage: `
          SELECT
            ranked.rid AS rid,
            m.id AS message_id,
            m.conversation_id AS conversation_id,
            c.title AS conversation_title,
            m.role AS role,
            m.timestamp AS timestamp,
            m.text AS raw_text,
            ranked.score AS score
          FROM (
            SELECT fts.rowid AS rid, bm25(messages_fts) AS score
            FROM messages_fts fts
            WHERE fts.text MATCH ?
              AND +fts.rowid NOT IN (
                SELECT dm.rowid FROM conversations dc
                INNER JOIN messages dm ON dm.conversation_id = dc.id
                WHERE dc.status = 'deleted'
              )
            ORDER BY score ASC, fts.rowid DESC
            LIMIT ? OFFSET ?
          ) ranked
          INNER JOIN messages m
            ON m.rowid = ranked.rid
          INNER JOIN conversations c
            ON c.id = m.conversation_id
          ORDER BY ranked.score ASC, ranked.rid DESC
        `,
  // One conversation: its rowids come from an index.
  searchConversationMessagesCount: `
          SELECT COUNT(*) AS cnt
          FROM messages_fts fts
          WHERE fts.text MATCH ?
            AND +fts.rowid IN (SELECT rowid FROM messages WHERE conversation_id = ?)
        `,
  searchConversationMessagesPage: `
          SELECT
            ranked.rid AS rid,
            m.id AS message_id,
            m.conversation_id AS conversation_id,
            c.title AS conversation_title,
            m.role AS role,
            m.timestamp AS timestamp,
            m.text AS raw_text,
            ranked.score AS score
          FROM (
            SELECT fts.rowid AS rid, bm25(messages_fts) AS score
            FROM messages_fts fts
            WHERE fts.text MATCH ?
              AND +fts.rowid IN (SELECT rowid FROM messages WHERE conversation_id = ?)
            ORDER BY score ASC, fts.rowid DESC
            LIMIT ? OFFSET ?
          ) ranked
          INNER JOIN messages m
            ON m.rowid = ranked.rid
          INNER JOIN conversations c
            ON c.id = m.conversation_id
          ORDER BY ranked.score ASC, ranked.rid DESC
        `,
  // The marked snippets of one page's hits (rowids as a JSON array): one
  // more MATCH, a snippet only for the rowids listed.
  searchMessageSnippets: `
          SELECT fts.rowid AS rid, snippet(messages_fts, 0, '<mark>', '</mark>', '…', 18) AS snippet
          FROM messages_fts fts
          WHERE fts.text MATCH ?
            AND +fts.rowid IN (SELECT value FROM json_each(?))
        `,
});

/** The search statements of MESSAGE_SEARCH_SQL, prepared on `db`. */
export function prepareMessageSearchStatements(db) {
  return Object.fromEntries(Object.entries(MESSAGE_SEARCH_SQL).map(([name, sql]) => [name, db.prepare(sql)]));
}

/**
 * One search: `{ matchQuery, conversationId, limit, offset }` (the FTS5 query
 * of buildMessageSearchMatchQuery, the conversation's id or '' for the whole
 * relay) → `{ total, results }`, the route's results as it answers them.
 * `stmts` holds the statements of prepareMessageSearchStatements.
 */
export function runMessageSearch(stmts, { matchQuery, conversationId = '', limit, offset }) {
  const total = Number((conversationId
    ? stmts.searchConversationMessagesCount.get(matchQuery, conversationId)
    : stmts.searchMessagesCount.get(matchQuery))?.cnt || 0);
  const rows = conversationId
    ? stmts.searchConversationMessagesPage.all(matchQuery, conversationId, limit, offset)
    : stmts.searchMessagesPage.all(matchQuery, limit, offset);
  const snippets = new Map(rows.length
    ? stmts.searchMessageSnippets.all(matchQuery, JSON.stringify(rows.map((row) => row.rid)))
      .map((row) => [row.rid, row.snippet])
    : []);
  const results = rows.map((row) => ({
    conversationId: String(row?.conversation_id || '').trim(),
    conversationTitle: String(row?.conversation_title || '').trim() || 'Conversation',
    messageId: String(row?.message_id || '').trim(),
    role: String(row?.role || '').trim(),
    timestamp: String(row?.timestamp || '').trim() || null,
    score: Number.isFinite(Number(row?.score)) ? Number(row.score) : null,
    snippet: String(snippets.get(row?.rid) || '').trim() || String(row?.raw_text || '').trim().slice(0, 240),
  })).filter((item) => item.conversationId && item.messageId);
  return { total, results };
}
