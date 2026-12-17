// The message search's query language and its mapping onto SQLite FTS5
// (messages_fts, db-schema.mjs: the default unicode61 tokenizer).
//
// Several words: each must occur (AND). Text in "double quotes" is an exact
// phrase: its words whole, next to each other, in that order. Words and
// phrases mix freely. There is no OR, NOT or NEAR: every term reaches FTS5 as
// a quoted string, so FTS5 operators typed by the user are only text.
//
// A word matches the start of a word in the message ("lang" finds
// "language", not "metalanguage"). Case, umlauts and accents do not matter:
// the tokenizer folds them in the index and in the query alike, so "schon"
// finds "schön" and "Über" finds "uber". A quote left open
// while typing ("target lang) is a phrase whose last word still matches as a
// word start, until the quote is closed.

export const MESSAGE_SEARCH_MAX_TERMS = 12;

// FTS5's unicode61 tokenizer makes tokens of letters, digits and marks; a
// term with none of them holds no token and could never match.
const TOKEN_CHAR = /[\p{L}\p{N}]/u;

/**
 * The terms of a search query, in order: `{ kind: 'word' | 'phrase', text,
 * open }` (`open`: a phrase whose closing quote is missing). At most
 * MESSAGE_SEARCH_MAX_TERMS; terms without a letter or digit are left out.
 */
export function parseMessageSearchQuery(rawQuery = '') {
  const query = String(rawQuery ?? '').normalize('NFC');
  const terms = [];
  const pushTerm = (kind, text, open = false) => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean || !TOKEN_CHAR.test(clean)) return;
    terms.push(kind === 'phrase' ? { kind, text: clean, open } : { kind, text: clean });
  };
  let index = 0;
  while (index < query.length) {
    const quoteAt = query.indexOf('"', index);
    const plain = quoteAt === -1 ? query.slice(index) : query.slice(index, quoteAt);
    for (const word of plain.split(/\s+/)) pushTerm('word', word);
    if (quoteAt === -1) break;
    const closeAt = query.indexOf('"', quoteAt + 1);
    if (closeAt === -1) {
      pushTerm('phrase', query.slice(quoteAt + 1), true);
      break;
    }
    pushTerm('phrase', query.slice(quoteAt + 1, closeAt));
    index = closeAt + 1;
  }
  return terms.slice(0, MESSAGE_SEARCH_MAX_TERMS);
}

/**
 * The FTS5 MATCH expression for the query: each word a prefix string, each
 * phrase an exact string (an open phrase a prefix one), joined with AND.
 * Empty when the query holds no term.
 */
export function buildMessageSearchMatchQuery(rawQuery = '') {
  return parseMessageSearchQuery(rawQuery)
    .map((term) => {
      // No term holds a double quote, but FTS5 would read one doubled.
      const literal = `"${term.text.replace(/"/g, '""')}"`;
      return term.kind === 'phrase' && !term.open ? literal : `${literal}*`;
    })
    .join(' AND ');
}
